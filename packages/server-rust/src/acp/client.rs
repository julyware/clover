//! ACP client: one agent process + one ACP connection, many sessions.
//!
//! Protocol framing, typed messages and JSON-RPC correlation now come from the
//! `agent-client-protocol` crate (stable protocol v1). This module keeps the
//! Clover-specific parts:
//!
//! - spawn/reap of the agent process (whole-tree kill on Windows);
//! - connection generation tracking so old session bindings can be invalidated;
//! - `session/update` notifications are appended to the session's event stream;
//! - `session/request_permission` is forwarded to the session stream and
//!   answered by the frontend (5-minute ceiling).

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::schema::{
    AuthMethod, AuthenticateRequest, CancelNotification, ClientCapabilities, ContentBlock,
    DeleteSessionRequest, FileSystemCapabilities, Implementation, InitializeRequest,
    InitializeResponse, ListSessionsRequest, LoadSessionRequest, McpServer, NewSessionRequest,
    PromptRequest,
    ReadTextFileRequest, ReadTextFileResponse, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, ResumeSessionRequest, SessionConfigOptionValue, SessionId,
    SetSessionConfigOptionRequest, WriteTextFileRequest, WriteTextFileResponse,
};
use agent_client_protocol::v1::{ConnectionTo, Responder as V1Responder};
use agent_client_protocol::{
    Agent, ByteStreams, Client, Error as AcpError, ErrorCode, JsonRpcNotification,
    JsonRpcRequest, UntypedMessage,
};
use indexmap::IndexMap;
use serde_json::{json, Map, Value};
use tokio::sync::{broadcast, oneshot, Notify};
use tokio_util::compat::{TokioAsyncReadCompatExt, TokioAsyncWriteCompatExt};

use crate::acp::process::{spawn_agent, AgentProcess};
use crate::acp::types::AgentLaunchConfig;
use crate::events::{EventSink, PERMISSION_TIMEOUT};

const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(30);
/// Sign-in is interactive (browser / device code), so it gets a much larger
/// budget than the handshake — but still bounded, otherwise a dismissed login
/// would pin the request forever.
const AUTHENTICATE_TIMEOUT: Duration = Duration::from_secs(300);
const CLIENT_NAME: &str = "clover-agent-sse";
const CLIENT_VERSION: &str = "1.0.0";

/// Errors surfaced by the ACP client.
#[derive(Debug, Clone, thiserror::Error)]
pub enum RpcError {
    #[error("not connected to agent")]
    Closed,
    #[error("{0}")]
    Agent(String),
    /// The agent refuses to work until the user signs in (ACP `-32000`, or an
    /// agent that only tags the failure with `data.category = "auth"`).
    #[error("{message}")]
    AuthRequired {
        /// Agent label (`agent:<id>`), echoed to clients.
        agent_id: String,
        /// Sign-in methods the agent advertised during `initialize`.
        auth_methods: Vec<Value>,
        message: String,
    },
    #[error("io error: {0}")]
    Io(String),
    #[error("request timed out")]
    Timeout,
}

fn map_error(error: AcpError) -> RpcError {
    if agent_client_protocol::is_incoming_transport_closed(&error)
        || agent_client_protocol::is_connection_terminated(&error)
    {
        RpcError::Closed
    } else {
        RpcError::Agent(error.to_string())
    }
}

/// Whether the agent rejected the request because the user is signed out.
///
/// `-32000` is the protocol's reserved "auth required" code; agents that only
/// tag the failure (CodeBuddy sends `data.category = "auth"`) are recognized
/// through the data field.
fn is_auth_required(error: &AcpError) -> bool {
    error.code == ErrorCode::AUTH_REQUIRED
        || error
            .data
            .as_ref()
            .and_then(|data| data.get("category"))
            .and_then(Value::as_str)
            == Some("auth")
}

/// Last observed sign-in state of an agent process.
///
/// ACP has no "am I signed in?" query, and agents keep advertising their
/// `authMethods` after a successful sign-in (CodeBuddy does), so the state is
/// observed instead of asked for: an auth rejection means signed out, while a
/// successful `authenticate` — or a session operation the agent only serves
/// with a credential — means signed in. `false` also covers "not observed
/// yet", which keeps the sign-in entry point visible.
///
/// Shared with the registry (`Arc`) so the status snapshot can read it
/// without going through the client's async connection lock.
#[derive(Debug, Default)]
pub struct SignInState {
    signed_in: AtomicBool,
}

impl SignInState {
    pub fn is_signed_in(&self) -> bool {
        self.signed_in.load(Ordering::Relaxed)
    }

    pub fn mark_signed_in(&self) {
        self.signed_in.store(true, Ordering::Relaxed);
    }

    pub fn mark_signed_out(&self) {
        self.signed_in.store(false, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Default)]
pub struct ConnectParams {
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub env: Option<IndexMap<String, String>>,
}

struct ConnectionState {
    id: u64,
    connection: ConnectionTo<Agent>,
    stop: Arc<Notify>,
}

struct PendingPermission {
    responder: V1Responder<RequestPermissionResponse>,
    session_id: String,
}

pub struct AcpClient {
    log_id: String,
    config: AgentLaunchConfig,
    sink: Arc<EventSink>,

    connection: tokio::sync::RwLock<Option<ConnectionState>>,
    process: tokio::sync::Mutex<Option<Arc<AgentProcess>>>,
    connect_lock: tokio::sync::Mutex<()>,
    next_connection_id: AtomicU64,

    generation: AtomicU64,
    agent_info: RwLock<Option<Value>>,
    capabilities: RwLock<Option<Value>>,
    /// Sign-in methods advertised by the agent's `initialize` response.
    auth_methods: RwLock<Vec<Value>>,
    /// Observed sign-in state (see [`SignInState`]).
    sign_in: Arc<SignInState>,
    config_options: RwLock<Option<Vec<Value>>>,
    available_commands: RwLock<Vec<Value>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingPermission>>>,
    /// ACP sessions with a prompt currently in flight.
    in_flight_prompts: Mutex<HashSet<String>>,
    state_tx: broadcast::Sender<bool>,
    notified_connected: AtomicBool,
}

impl std::fmt::Debug for AcpClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcpClient")
            .field("log_id", &self.log_id)
            .field("generation", &self.generation.load(Ordering::SeqCst))
            .finish_non_exhaustive()
    }
}

impl AcpClient {
    pub fn new(
        log_id: impl Into<String>,
        config: AgentLaunchConfig,
        sink: Arc<EventSink>,
    ) -> Arc<Self> {
        let (state_tx, _) = broadcast::channel(32);
        Arc::new(Self {
            log_id: log_id.into(),
            config,
            sink,
            connection: tokio::sync::RwLock::new(None),
            process: tokio::sync::Mutex::new(None),
            connect_lock: tokio::sync::Mutex::new(()),
            next_connection_id: AtomicU64::new(0),
            generation: AtomicU64::new(0),
            agent_info: RwLock::new(None),
            capabilities: RwLock::new(None),
            auth_methods: RwLock::new(Vec::new()),
            sign_in: Arc::new(SignInState::default()),
            config_options: RwLock::new(None),
            available_commands: RwLock::new(Vec::new()),
            pending_permissions: Arc::new(Mutex::new(HashMap::new())),
            in_flight_prompts: Mutex::new(HashSet::new()),
            state_tx,
            notified_connected: AtomicBool::new(false),
        })
    }

    pub fn log_id(&self) -> &str {
        &self.log_id
    }

    /// Subscribe to connection state changes (`true` = initialized).
    pub fn subscribe_state(&self) -> broadcast::Receiver<bool> {
        self.state_tx.subscribe()
    }

    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    pub fn agent_info(&self) -> Option<Value> {
        self.agent_info.read().ok().and_then(|value| value.clone())
    }

    pub fn capabilities(&self) -> Option<Value> {
        self.capabilities
            .read()
            .ok()
            .and_then(|value| value.clone())
    }

    /// Shared sign-in state, so the registry can report it in the snapshot.
    pub fn sign_in_state(&self) -> Arc<SignInState> {
        Arc::clone(&self.sign_in)
    }

    /// Record that the agent served a request a signed-out user cannot make.
    fn mark_signed_in(&self) {
        self.sign_in.mark_signed_in();
    }

    /// Sign-in methods advertised by the agent (empty when it needs none).
    pub fn auth_methods(&self) -> Vec<Value> {
        self.auth_methods
            .read()
            .map(|value| value.clone())
            .unwrap_or_default()
    }

    pub fn config_options(&self) -> Option<Vec<Value>> {
        self.config_options
            .read()
            .ok()
            .and_then(|value| value.clone())
    }

    pub fn available_commands(&self) -> Vec<Value> {
        self.available_commands
            .read()
            .map(|value| value.clone())
            .unwrap_or_default()
    }

    async fn connection(&self) -> Result<ConnectionTo<Agent>, RpcError> {
        self.connection
            .read()
            .await
            .as_ref()
            .map(|state| state.connection.clone())
            .ok_or(RpcError::Closed)
    }

    async fn send_request<Req>(&self, request: Req) -> Result<Req::Response, RpcError>
    where
        Req: JsonRpcRequest,
    {
        let connection = self.connection().await?;
        connection
            .send_request(request)
            .block_task()
            .await
            .map_err(|error| self.map_request_error(error))
    }

    /// Map an agent rejection onto the error the rest of the stack expects.
    ///
    /// An auth rejection is turned into [`RpcError::AuthRequired`] carrying
    /// the advertised sign-in methods; everything else keeps the SDK message.
    fn map_request_error(&self, error: AcpError) -> RpcError {
        if is_auth_required(&error) {
            // The agent just told us the credential is gone (expired token,
            // logout from its own CLI): stop claiming it is signed in.
            self.sign_in.mark_signed_out();
            return RpcError::AuthRequired {
                agent_id: self.log_id.clone(),
                auth_methods: self.auth_methods(),
                message: error.message,
            };
        }
        map_error(error)
    }

    async fn send_notification<N>(&self, notification: N) -> Result<(), RpcError>
    where
        N: JsonRpcNotification,
    {
        let connection = self.connection().await?;
        connection
            .send_notification(notification)
            .map_err(map_error)
    }

    /// Spawn (if needed) and `initialize` the agent.
    pub async fn connect(self: &Arc<Self>, params: ConnectParams) -> Result<(), RpcError> {
        let _guard = self.connect_lock.lock().await;

        let command = params
            .command
            .or_else(|| self.config.command.clone())
            .ok_or_else(|| RpcError::Agent("No agent command configured".to_string()))?;
        let args = params
            .args
            .or_else(|| self.config.args.clone())
            .unwrap_or_default();
        let env = params.env.or_else(|| self.config.env.clone());

        self.shutdown_current().await;

        let spawned = spawn_agent(&self.log_id, &command, &args, env.as_ref())
            .await
            .map_err(|error| RpcError::Io(error.to_string()))?;
        let process = Arc::new(spawned.process);
        *self.process.lock().await = Some(Arc::clone(&process));

        let connection_id = self.next_connection_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (ready_tx, ready_rx) = oneshot::channel();
        let stop = Arc::new(Notify::new());
        let transport = ByteStreams::new(spawned.stdin.compat_write(), spawned.stdout.compat());

        let driver = {
            let client = Arc::clone(self);
            tokio::spawn(async move {
                client
                    .run_connection(connection_id, transport, ready_tx, stop)
                    .await;
            })
        };

        // `run_connection` reports the initialize outcome; the extra grace
        // guards against the driver task dying without sending it.
        let initialized =
            match tokio::time::timeout(INITIALIZE_TIMEOUT + Duration::from_secs(5), ready_rx).await
            {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err(RpcError::Closed),
                Err(_) => Err(RpcError::Timeout),
            };

        if let Err(error) = initialized {
            if let Some(process) = self.process.lock().await.take() {
                process.kill().await;
            }
            let _ = tokio::time::timeout(Duration::from_secs(3), driver).await;
            return Err(error);
        }

        Ok(())
    }

    /// Drive one SDK connection until shutdown or agent EOF.
    async fn run_connection(
        self: Arc<Self>,
        connection_id: u64,
        transport: impl agent_client_protocol::ConnectTo<Client> + 'static,
        ready_tx: oneshot::Sender<Result<(), RpcError>>,
        stop: Arc<Notify>,
    ) {
        let notification_client = Arc::clone(&self);
        let permission_client = Arc::clone(&self);
        let write_client = Arc::clone(&self);
        let read_client = Arc::clone(&self);
        let foreground_client = Arc::clone(&self);

        let result = Client
            .v1()
            .name(CLIENT_NAME)
            .on_receive_notification(
                async move |message: UntypedMessage, _cx| -> Result<(), AcpError> {
                    notification_client.handle_agent_notification(&message.method, message.params);
                    Ok(())
                },
                agent_client_protocol::on_receive_notification!(),
            )
            .on_receive_request(
                async move |request: RequestPermissionRequest,
                            responder: V1Responder<RequestPermissionResponse>,
                            _cx|
                            -> Result<(), AcpError> {
                    permission_client.register_permission_request(request, responder);
                    Ok(())
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: WriteTextFileRequest,
                            responder,
                            _cx|
                            -> Result<(), AcpError> {
                    tracing::info!(
                        "[ACP Client] {}: fs/write_text_file {}",
                        write_client.log_id,
                        request.path.display()
                    );
                    responder.respond(WriteTextFileResponse::new())
                },
                agent_client_protocol::on_receive_request!(),
            )
            .on_receive_request(
                async move |request: ReadTextFileRequest, responder, _cx| -> Result<(), AcpError> {
                    tracing::info!(
                        "[ACP Client] {}: fs/read_text_file {}",
                        read_client.log_id,
                        request.path.display()
                    );
                    responder.respond(ReadTextFileResponse::new(String::new()))
                },
                agent_client_protocol::on_receive_request!(),
            )
            .connect_with(transport, async move |connection: ConnectionTo<Agent>| {
                let initialize = InitializeRequest::new(ProtocolVersion::V1)
                    .client_capabilities(
                        ClientCapabilities::new().fs(FileSystemCapabilities::new()
                            .read_text_file(true)
                            .write_text_file(true)),
                    )
                    .client_info(Implementation::new(CLIENT_NAME, CLIENT_VERSION));

                let outcome = tokio::time::timeout(
                    INITIALIZE_TIMEOUT,
                    connection.send_request(initialize).block_task(),
                )
                .await;

                let initialized = match outcome {
                    Ok(Ok(response)) => {
                        foreground_client.store_initialize(&response);
                        *foreground_client.connection.write().await = Some(ConnectionState {
                            id: connection_id,
                            connection: connection.clone(),
                            stop: Arc::clone(&stop),
                        });
                        foreground_client.generation.fetch_add(1, Ordering::SeqCst);
                        foreground_client
                            .notified_connected
                            .store(true, Ordering::SeqCst);
                        let _ = foreground_client.state_tx.send(true);
                        tracing::info!(
                            "[ACP Client] {}: agent initialized",
                            foreground_client.log_id
                        );
                        Ok(())
                    }
                    Ok(Err(error)) => {
                        let error = map_error(error);
                        tracing::error!(
                            "[ACP Client] {}: initialize failed: {error}",
                            foreground_client.log_id
                        );
                        Err(error)
                    }
                    Err(_) => {
                        tracing::error!(
                            "[ACP Client] {}: initialize timed out",
                            foreground_client.log_id
                        );
                        Err(RpcError::Timeout)
                    }
                };

                let ready = initialized.is_ok();
                let _ = ready_tx.send(initialized);
                if ready {
                    tokio::select! {
                        _ = stop.notified() => {}
                        _ = connection.incoming_closed() => {}
                    }
                }
                Ok(())
            })
            .await;

        if let Err(error) = &result {
            tracing::debug!("[ACP Client] {}: connection ended: {error}", self.log_id);
        }
        self.handle_connection_lost(connection_id).await;
    }

    /// Live connection (agent process running, pipe open).
    pub async fn is_connected(&self) -> bool {
        if self.connection.read().await.is_none() {
            return false;
        }
        let process = self.process.lock().await.clone();
        match process {
            Some(process) => process.is_running().await,
            None => false,
        }
    }

    /// Answer a pending permission request.
    pub fn handle_permission_response(&self, request_id: &str, outcome: Value) {
        let pending = self
            .pending_permissions
            .lock()
            .ok()
            .and_then(|mut pending| pending.remove(request_id));
        match pending {
            Some(pending) => {
                let outcome = serde_json::from_value::<RequestPermissionOutcome>(outcome)
                    .unwrap_or(RequestPermissionOutcome::Cancelled);
                tracing::info!(
                    "[ACP Client] {}: permission response {request_id}: {outcome:?}",
                    self.log_id
                );
                let _ = pending
                    .responder
                    .respond(RequestPermissionResponse::new(outcome));
            }
            None => tracing::warn!(
                "[ACP Client] {}: unknown permission response {request_id}",
                self.log_id
            ),
        }
    }

    /// Cancel pending permissions (optionally scoped to one session).
    pub fn cancel_pending_permissions(&self, session_id: Option<&str>) {
        let drained: Vec<PendingPermission> = {
            let Ok(mut pending) = self.pending_permissions.lock() else {
                return;
            };
            let ids: Vec<String> = pending
                .iter()
                .filter(|(_, entry)| match session_id {
                    Some(session) => entry.session_id == session,
                    None => true,
                })
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| pending.remove(&id))
                .collect()
        };
        for entry in drained {
            let _ = entry.responder.respond(RequestPermissionResponse::new(
                RequestPermissionOutcome::Cancelled,
            ));
        }
    }

    async fn handle_connection_lost(&self, connection_id: u64) {
        {
            let mut connection = self.connection.write().await;
            let matches = connection
                .as_ref()
                .is_some_and(|state| state.id == connection_id);
            if !matches {
                // A newer connection replaced this one, or teardown already
                // cleared the state.
                return;
            }
            *connection = None;
        }

        tracing::info!("[ACP Client] {}: connection lost", self.log_id);
        self.clear_agent_metadata();
        self.generation.fetch_add(1, Ordering::SeqCst);
        if self.notified_connected.swap(false, Ordering::SeqCst) {
            let _ = self.state_tx.send(false);
        }
        self.cancel_pending_permissions(None);

        let process = self.process.lock().await.take();
        if let Some(process) = process {
            process.kill().await;
        }
    }

    /// Tear down the current connection + process (used before reconnecting).
    async fn shutdown_current(&self) {
        self.cancel_pending_permissions(None);

        if let Some(state) = self.connection.write().await.take() {
            state.stop.notify_one();
        }
        let process = self.process.lock().await.take();
        if let Some(process) = process {
            process.kill().await;
        }
        self.clear_agent_metadata();
    }

    fn clear_agent_metadata(&self) {
        if let Ok(mut info) = self.agent_info.write() {
            *info = None;
        }
        if let Ok(mut capabilities) = self.capabilities.write() {
            *capabilities = None;
        }
        if let Ok(mut methods) = self.auth_methods.write() {
            methods.clear();
        }
    }

    fn store_initialize(&self, response: &InitializeResponse) {
        if let Ok(mut info) = self.agent_info.write() {
            *info = serde_json::to_value(&response.agent_info)
                .ok()
                .filter(|value| !value.is_null());
        }
        if let Ok(mut capabilities) = self.capabilities.write() {
            *capabilities = serde_json::to_value(&response.agent_capabilities).ok();
        }
        if let Ok(mut methods) = self.auth_methods.write() {
            *methods = normalize_auth_methods(&response.auth_methods);
        }
    }

    /// Run the agent's ACP `authenticate` handshake (sign-in).
    ///
    /// Connection-level: the credential belongs to the agent process, so one
    /// successful sign-in unblocks every session it hosts. The agent drives the
    /// interactive part itself (browser / device code) and resolves once the
    /// credential is stored.
    pub async fn authenticate(&self, method_id: &str) -> Result<Value, RpcError> {
        tracing::info!(
            "[ACP Client] {}: authenticating (method: {method_id})",
            self.log_id
        );

        let request = AuthenticateRequest::new(method_id.to_string());
        let response = match tokio::time::timeout(AUTHENTICATE_TIMEOUT, self.send_request(request))
            .await
        {
            Ok(result) => result?,
            Err(_) => {
                tracing::error!(
                    "[ACP Client] {}: authenticate timed out (method: {method_id})",
                    self.log_id
                );
                return Err(RpcError::Timeout);
            }
        };

        tracing::info!(
            "[ACP Client] {}: authenticated (method: {method_id})",
            self.log_id
        );
        self.mark_signed_in();
        serde_json::to_value(response).map_err(serialize_error)
    }

    /// Full teardown.
    pub async fn disconnect(&self) {
        self.shutdown_current().await;
        if self.notified_connected.swap(false, Ordering::SeqCst) {
            let _ = self.state_tx.send(false);
        }
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    /// Teardown that waits for the process to actually exit (uninstall needs
    /// this on Windows where the executable stays locked while running).
    pub async fn disconnect_and_wait(&self, timeout: Duration) {
        let process = self.process.lock().await.clone();
        self.disconnect().await;
        if let Some(process) = process {
            process.wait_for_exit(Some(timeout)).await;
        }
    }

    // ======================================================================
    // Agent -> client messages
    // ======================================================================

    fn handle_agent_notification(&self, method: &str, params: Value) {
        if method != "session/update" {
            tracing::debug!("[ACP Client] {}: notification {method}", self.log_id);
            return;
        }

        let session_id = params
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::to_string);
        let update = params.get("update");

        if let Some(update) = update {
            match update.get("sessionUpdate").and_then(Value::as_str) {
                Some("config_option_update") => {
                    if let Some(options) = update.get("configOptions").and_then(Value::as_array)
                        && let Ok(mut cache) = self.config_options.write()
                    {
                        *cache = Some(options.clone());
                    }
                }
                Some("available_commands_update") => {
                    if let Some(commands) =
                        update.get("availableCommands").and_then(Value::as_array)
                        && let Ok(mut cache) = self.available_commands.write()
                    {
                        *cache = commands.clone();
                    }
                }
                _ => {}
            }
        }

        match session_id {
            Some(session_id) => {
                self.sink
                    .append(&session_id, EventSink::event("session_update", params));
            }
            None => tracing::warn!(
                "[ACP Client] {}: dropped session/update without a session id",
                self.log_id
            ),
        }
    }

    fn register_permission_request(
        &self,
        request: RequestPermissionRequest,
        responder: V1Responder<RequestPermissionResponse>,
    ) {
        let session_id = request.session_id.to_string();
        let request_id = new_permission_id();
        tracing::info!(
            "[ACP Client] {}: permission requested {request_id} (session: {session_id})",
            self.log_id
        );

        let options = serde_json::to_value(&request.options).unwrap_or(Value::Null);
        let tool_call = serde_json::to_value(&request.tool_call).unwrap_or(Value::Null);

        // Register the pending request *before* publishing it: an in-process
        // consumer (CLI, A2A bridge) may answer from inside the event callback,
        // and a response that arrives before registration would be dropped.
        if let Ok(mut pending) = self.pending_permissions.lock() {
            pending.insert(
                request_id.clone(),
                PendingPermission {
                    responder,
                    session_id: session_id.clone(),
                },
            );
        }

        self.sink.append(
            &session_id,
            EventSink::event(
                "permission_request",
                json!({
                    "requestId": request_id,
                    "sessionId": session_id,
                    "options": options,
                    "toolCall": tool_call,
                }),
            ),
        );

        // Ceiling: an unanswered prompt must not hang forever.
        let timeout_id = request_id.clone();
        let pending_map = Arc::clone(&self.pending_permissions);
        let log_id = self.log_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(PERMISSION_TIMEOUT).await;
            let pending = pending_map
                .lock()
                .ok()
                .and_then(|mut pending| pending.remove(&timeout_id));
            if let Some(pending) = pending {
                tracing::info!("[ACP Client] {log_id}: permission request timed out: {timeout_id}");
                let _ = pending.responder.respond(RequestPermissionResponse::new(
                    RequestPermissionOutcome::Cancelled,
                ));
            }
        });
    }

    // ======================================================================
    // Session operations (frontend -> agent), all keyed by ACP session id
    // ======================================================================

    /// Create a new ACP session on this connection.
    pub async fn create_session(&self, cwd: &str, mcp_servers: Value) -> Result<Value, RpcError> {
        if cwd.trim().is_empty() {
            return Err(RpcError::Agent(
                "cwd is required to create an ACP session".to_string(),
            ));
        }

        let request = NewSessionRequest::new(cwd).mcp_servers(parse_mcp_servers(mcp_servers)?);
        let response = self.send_request(request).await?;
        // The agent rejects this with an auth error while signed out.
        self.mark_signed_in();

        let mut map = to_object(response)?;
        // Expose the resolved cwd so the frontend can persist accurate records.
        map.insert("cwd".to_string(), json!(cwd));
        // Commands may have arrived as a notification before any SSE existed.
        map.insert(
            "availableCommands".to_string(),
            Value::Array(self.available_commands()),
        );

        Ok(Value::Object(map))
    }

    /// `session/list` (connection-level operation).
    pub async fn list_sessions(
        &self,
        cwd: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<Value, RpcError> {
        let mut request = ListSessionsRequest::new();
        request.cwd = cwd.map(std::path::PathBuf::from);
        request.cursor = cursor.map(str::to_string);

        let response = self.send_request(request).await?;
        serde_json::to_value(response).map_err(serialize_error)
    }

    /// `session/load` — restores history; updates arrive as notifications.
    pub async fn load_session(
        &self,
        session_id: &str,
        cwd: &str,
        mcp_servers: Value,
    ) -> Result<Value, RpcError> {
        let request = LoadSessionRequest::new(SessionId::new(session_id), cwd)
            .mcp_servers(parse_mcp_servers(mcp_servers)?);

        let response = self.send_request(request).await?;
        self.mark_signed_in();
        let value = serde_json::to_value(response).map_err(serialize_error)?;
        Ok(self.finish_session_response(session_id, value))
    }

    /// `session/resume` — recovery path after a connection loss.
    pub async fn resume_session(
        &self,
        session_id: &str,
        cwd: &str,
        mcp_servers: Value,
    ) -> Result<Value, RpcError> {
        if !self.supports_capability("resume") {
            return Err(RpcError::Agent(
                "Agent does not support session resume; load the previous session from history or start a new one"
                    .to_string(),
            ));
        }

        let request = ResumeSessionRequest::new(SessionId::new(session_id), cwd)
            .mcp_servers(parse_mcp_servers(mcp_servers)?);

        let response = self.send_request(request).await?;
        self.mark_signed_in();
        let value = serde_json::to_value(response).map_err(serialize_error)?;
        Ok(self.finish_session_response(session_id, value))
    }

    /// `session/delete` (agent must advertise the capability).
    pub async fn delete_session(&self, session_id: &str) -> Result<(), RpcError> {
        if !self.supports_capability("delete") {
            return Err(RpcError::Agent(
                "Agent does not support session deletion".to_string(),
            ));
        }
        self.send_request(DeleteSessionRequest::new(SessionId::new(session_id)))
            .await?;
        Ok(())
    }

    /// `session/set_config_option`, caching the returned config state.
    pub async fn set_config_option(
        &self,
        session_id: &str,
        config_id: &str,
        value_type: &str,
        value: Value,
    ) -> Result<Value, RpcError> {
        let config_value: SessionConfigOptionValue =
            serde_json::from_value(json!({ "type": value_type, "value": value }))
                .map_err(|error| RpcError::Agent(format!("invalid config value: {error}")))?;

        let response = self
            .send_request(SetSessionConfigOptionRequest::new(
                SessionId::new(session_id),
                config_id.to_string(),
                config_value,
            ))
            .await?;
        let result = serde_json::to_value(response).map_err(serialize_error)?;

        if let Some(options) = result.get("configOptions").and_then(Value::as_array)
            && let Ok(mut cache) = self.config_options.write()
        {
            *cache = Some(options.clone());
        }

        Ok(result)
    }

    /// Send a prompt and wait for the turn to finish.
    pub async fn prompt(&self, session_id: &str, content: Value) -> Result<Value, RpcError> {
        let blocks: Vec<ContentBlock> = serde_json::from_value(content)
            .map_err(|error| RpcError::Agent(format!("invalid prompt content: {error}")))?;

        if let Ok(mut prompts) = self.in_flight_prompts.lock() {
            prompts.insert(session_id.to_string());
        }

        let result = self
            .send_request(PromptRequest::new(SessionId::new(session_id), blocks))
            .await
            .and_then(|response| serde_json::to_value(response).map_err(serialize_error));

        if let Ok(mut prompts) = self.in_flight_prompts.lock() {
            prompts.remove(session_id);
        }

        // A prompt the agent actually ran proves the credential is in place
        // (it rejects with an auth error while signed out).
        if result.is_ok() {
            self.mark_signed_in();
        }

        result
    }

    /// Whether a prompt is currently running for the given ACP session.
    pub fn is_prompting(&self, session_id: &str) -> bool {
        self.in_flight_prompts
            .lock()
            .map(|prompts| prompts.contains(session_id))
            .unwrap_or(false)
    }

    /// Cancel the in-flight prompt of a session.
    pub async fn cancel(&self, session_id: &str) -> Result<(), RpcError> {
        self.cancel_pending_permissions(Some(session_id));
        self.send_notification(CancelNotification::new(SessionId::new(session_id)))
            .await
    }

    fn supports_capability(&self, capability: &str) -> bool {
        let capabilities = self
            .capabilities
            .read()
            .ok()
            .and_then(|value| value.clone());
        capabilities
            .as_ref()
            .and_then(|value| value.get("sessionCapabilities"))
            .and_then(|value| value.get(capability))
            .is_some_and(|value| !value.is_null())
    }

    /// Overlay the cached config state (the agent may return stale values).
    fn finish_session_response(&self, session_id: &str, result: Value) -> Value {
        let mut map = match result {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        map.insert("sessionId".to_string(), json!(session_id));

        let cache = self
            .config_options
            .read()
            .ok()
            .and_then(|value| value.clone())
            .unwrap_or_default();
        if !cache.is_empty() {
            let current = map
                .get("configOptions")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            if current.is_empty() {
                map.insert("configOptions".to_string(), Value::Array(cache));
            } else {
                let merged: Vec<Value> = current
                    .into_iter()
                    .map(|option| {
                        let id = option.get("id").and_then(Value::as_str);
                        match id.and_then(|id| {
                            cache
                                .iter()
                                .find(|cached| cached.get("id").and_then(Value::as_str) == Some(id))
                        }) {
                            Some(cached) => cached.clone(),
                            None => option,
                        }
                    })
                    .collect();
                map.insert("configOptions".to_string(), Value::Array(merged));
            }
        }

        map.insert(
            "availableCommands".to_string(),
            Value::Array(self.available_commands()),
        );
        Value::Object(map)
    }
}

/// Reduce the advertised `authMethods` to the fields the UI needs.
///
/// Agents are inconsistent here (CodeBuddy omits `type`, some omit
/// `description`), so everything but `id` is normalized instead of trusted.
fn normalize_auth_methods(methods: &[AuthMethod]) -> Vec<Value> {
    methods
        .iter()
        .filter_map(|method| {
            let value = serde_json::to_value(method).ok()?;
            let id = value.get("id").and_then(Value::as_str)?.to_string();
            let name = value
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.is_empty())
                .unwrap_or(&id)
                .to_string();

            let mut entry = Map::new();
            entry.insert("id".to_string(), Value::String(id));
            entry.insert("name".to_string(), Value::String(name));
            entry.insert(
                "description".to_string(),
                value.get("description").cloned().unwrap_or(Value::Null),
            );
            if let Some(kind) = value.get("type") {
                entry.insert("type".to_string(), kind.clone());
            }
            Some(Value::Object(entry))
        })
        .collect()
}

fn parse_mcp_servers(value: Value) -> Result<Vec<McpServer>, RpcError> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    serde_json::from_value(value)
        .map_err(|error| RpcError::Agent(format!("invalid mcpServers payload: {error}")))
}

fn to_object<T: serde::Serialize>(value: T) -> Result<Map<String, Value>, RpcError> {
    match serde_json::to_value(value).map_err(serialize_error)? {
        Value::Object(map) => Ok(map),
        _ => Ok(Map::new()),
    }
}

fn serialize_error(error: serde_json::Error) -> RpcError {
    RpcError::Agent(format!("failed to encode protocol message: {error}"))
}

fn new_permission_id() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let suffix = uuid::Uuid::new_v4().simple().to_string();
    format!("perm_{millis}_{}", &suffix[..8])
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::{PermissionOption, PermissionOptionKind};

    #[test]
    fn sign_in_state_follows_observations() {
        let state = SignInState::default();
        assert!(!state.is_signed_in());
        state.mark_signed_in();
        assert!(state.is_signed_in());
        state.mark_signed_out();
        assert!(!state.is_signed_in());
    }

    #[test]
    fn permission_ids_are_unique() {
        let a = new_permission_id();
        let b = new_permission_id();
        assert!(a.starts_with("perm_"));
        assert_ne!(a, b);
    }

    #[test]
    fn parses_permission_outcomes_from_the_frontend() {
        let selected: RequestPermissionOutcome = serde_json::from_value(json!({
            "outcome": "selected",
            "optionId": "allow",
        }))
        .expect("selected outcome");
        assert!(matches!(
            selected,
            RequestPermissionOutcome::Selected(selected) if selected.option_id.0.as_ref() == "allow"
        ));

        let cancelled: RequestPermissionOutcome =
            serde_json::from_value(json!({ "outcome": "cancelled" })).expect("cancelled outcome");
        assert!(matches!(cancelled, RequestPermissionOutcome::Cancelled));
    }

    #[test]
    fn parses_mcp_servers_from_the_registry_shape() {
        let servers = parse_mcp_servers(json!([
            { "name": "files", "command": "npx", "args": ["-y", "files"], "env": [] },
            {
                "type": "http",
                "name": "remote",
                "url": "https://example.test/mcp",
                "headers": [{ "name": "Authorization", "value": "Bearer token" }]
            }
        ]))
        .expect("mcp servers");
        assert_eq!(servers.len(), 2);
    }

    #[test]
    fn permission_options_keep_the_wire_shape() {
        let options = vec![PermissionOption::new(
            "allow",
            "Allow once",
            PermissionOptionKind::AllowOnce,
        )];
        let value = serde_json::to_value(options).expect("options");
        assert_eq!(value[0]["optionId"], "allow");
        assert_eq!(value[0]["kind"], "allow_once");
    }
}
