//! Agent registry: probe, warm connections and status snapshots.
//!
//! Port of `packages/server/src/acp/agent-registry.ts`. One shared, pre-warmed
//! ACP connection per installed agent; `get_status()` feeds Settings → Agents
//! and the status SSE stream, `check_now()` is the "Check Now" button.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use indexmap::IndexMap;
use serde_json::Value;
use tokio::sync::broadcast;

use crate::acp::client::{AcpClient, ConnectParams, SignInState};
use crate::acp::error::AgentOpError;
use crate::acp::probe::{invalidate_agent_command_cache, probe_agent_version, probe_package_version, probe_path_command};
use crate::acp::types::{AgentConfig, AgentLaunchConfig, AgentRuntimeStatus, AgentStatusInfo};
use crate::events::EventSink;

const CHANNEL_CAPACITY: usize = 256;

struct RuntimeInfo {
    status: AgentRuntimeStatus,
    installed: Option<bool>,
    error: Option<String>,
    cli_path: Option<String>,
    version: Option<String>,
    last_checked: i64,
    agent_info: Option<Value>,
    capabilities: Option<Value>,
    /// Cached sign-in methods (fixed for the lifetime of a connection).
    auth_methods: Option<Vec<Value>>,
    /// Sign-in state shared with the client of the current connection.
    sign_in: Option<Arc<SignInState>>,
}

impl Default for RuntimeInfo {
    fn default() -> Self {
        Self {
            status: AgentRuntimeStatus::Unknown,
            installed: None,
            error: None,
            cli_path: None,
            version: None,
            last_checked: 0,
            agent_info: None,
            capabilities: None,
            auth_methods: None,
            sign_in: None,
        }
    }
}

struct AgentHandle {
    config: RwLock<AgentConfig>,
    info: RwLock<RuntimeInfo>,
    connection: tokio::sync::Mutex<Option<Arc<AcpClient>>>,
    /// Serializes explicit checks so "Check Now" cannot race warmup.
    check_lock: tokio::sync::Mutex<()>,
    status_tx: broadcast::Sender<AgentStatusInfo>,
    sink: Arc<EventSink>,
    /// Normalized `command|args|env` key shared by registered and ad-hoc handles.
    launch_key: String,
    /// Only registered agents appear in `get_status` and the global status stream.
    registered: bool,
    /// Set on uninstall so an in-flight connect cannot resurrect the process.
    retired: AtomicBool,
}

impl AgentHandle {
    fn config(&self) -> AgentConfig {
        self.config.read().map(|config| config.clone()).unwrap_or_default()
    }

    /// Snapshot for the API (config + runtime, no internals).
    fn snapshot(&self) -> AgentStatusInfo {
        let config = self.config();
        let info = self.info.read().expect("agent info poisoned");

        let merged = AgentConfig {
            version: info.version.clone().or(config.version),
            installed: info.installed.or(config.installed),
            ..config
        };

        AgentStatusInfo {
            config: merged,
            status: info.status,
            agent_info: info.agent_info.clone(),
            capabilities: info.capabilities.clone(),
            auth_methods: info.auth_methods.clone(),
            authenticated: info
                .sign_in
                .as_ref()
                .is_some_and(|state| state.is_signed_in()),
            error: info.error.clone(),
            cli_path: info.cli_path.clone(),
            last_checked: info.last_checked,
        }
    }

    fn emit(&self) {
        if self.registered {
            let _ = self.status_tx.send(self.snapshot());
        }
    }

    fn set_status(&self, status: AgentRuntimeStatus, error: Option<String>) {
        {
            let mut info = self.info.write().expect("agent info poisoned");
            info.status = status;
            info.error = error;
            info.last_checked = now_ms();
        }
        self.emit();
    }

    async fn is_connected(&self) -> bool {
        let connection = self.connection.lock().await.clone();
        match connection {
            Some(client) => client.is_connected().await,
            None => false,
        }
    }

    /// Apply a connection state transition reported by the client.
    fn apply_connection_state(&self, client: &AcpClient, connected: bool) {
        {
            let mut info = self.info.write().expect("agent info poisoned");
            if connected {
                info.status = AgentRuntimeStatus::Connected;
                info.error = None;
                info.agent_info = client.agent_info();
                info.capabilities = client.capabilities();
                info.auth_methods = Some(client.auth_methods());
            } else if info.status == AgentRuntimeStatus::Connected {
                info.status = if info.installed == Some(false) {
                    AgentRuntimeStatus::Unavailable
                } else {
                    AgentRuntimeStatus::Offline
                };
                info.error = info
                    .error
                    .clone()
                    .or_else(|| Some("Agent process exited".to_string()));
                info.agent_info = None;
                info.capabilities = None;
                info.auth_methods = None;
            }
            info.last_checked = now_ms();
        }
        self.emit();
    }
}

#[derive(Default)]
struct RegistryInner {
    /// Registered agents by their public id.
    by_id: IndexMap<String, Arc<AgentHandle>>,
    /// All handles (registered + ad-hoc) by normalized launch config.
    /// Multiple handles can share a key (e.g. two registered agents with the
    /// same command/args/env); the first live registered one is preferred for
    /// reuse so registration never overwrites an existing index entry.
    by_key: IndexMap<String, Vec<Arc<AgentHandle>>>,
}

impl RegistryInner {
    /// Index a newly created handle, retiring any ad-hoc handle with the same
    /// launch config. Returns the retired ad-hoc handles for teardown outside
    /// the lock.
    fn insert_handle(&mut self, handle: Arc<AgentHandle>) -> Vec<Arc<AgentHandle>> {
        let mut displaced = Vec::new();
        let entry = self.by_key.entry(handle.launch_key.clone()).or_default();
        entry.retain(|existing| {
            if !existing.registered && !Arc::ptr_eq(existing, &handle) {
                existing.retired.store(true, Ordering::SeqCst);
                displaced.push(Arc::clone(existing));
                false
            } else {
                true
            }
        });
        entry.push(handle);
        displaced
    }

    /// Pick the handle to reuse for a launch key: prefer a live registered
    /// agent, then any live handle.
    fn best_for_key(&self, key: &str) -> Option<Arc<AgentHandle>> {
        let handles = self.by_key.get(key)?;
        handles
            .iter()
            .find(|handle| handle.registered && !handle.retired.load(Ordering::SeqCst))
            .or_else(|| {
                handles
                    .iter()
                    .find(|handle| !handle.retired.load(Ordering::SeqCst))
            })
            .cloned()
    }

    fn remove_handle(&mut self, handle: &Arc<AgentHandle>) {
        if let Some(handles) = self.by_key.get_mut(&handle.launch_key) {
            handles.retain(|entry| !Arc::ptr_eq(entry, handle));
            if handles.is_empty() {
                self.by_key.shift_remove(&handle.launch_key);
            }
        }
    }
}

pub struct AgentRegistry {
    inner: RwLock<RegistryInner>,
    status_tx: broadcast::Sender<AgentStatusInfo>,
    removed_tx: broadcast::Sender<String>,
    sink: Arc<EventSink>,
}

impl AgentRegistry {
    pub fn new(agents: Vec<AgentConfig>, sink: Arc<EventSink>) -> Arc<Self> {
        let (status_tx, _) = broadcast::channel(CHANNEL_CAPACITY);
        let (removed_tx, _) = broadcast::channel(CHANNEL_CAPACITY);

        let registry = Arc::new(Self {
            inner: RwLock::new(RegistryInner::default()),
            status_tx: status_tx.clone(),
            removed_tx,
            sink,
        });

        for config in agents {
            let handle = registry.build_handle(config.clone(), true);
            let mut inner = registry.inner.write().expect("registry poisoned");
            inner.by_id.insert(config.id.clone(), Arc::clone(&handle));
            inner.insert_handle(handle);
        }

        registry
    }

    fn build_handle(&self, config: AgentConfig, registered: bool) -> Arc<AgentHandle> {
        let launch_key = launch_key(&config.command, config.args.as_deref(), config.env.as_ref());
        Arc::new(AgentHandle {
            config: RwLock::new(config),
            info: RwLock::new(RuntimeInfo::default()),
            connection: tokio::sync::Mutex::new(None),
            check_lock: tokio::sync::Mutex::new(()),
            // Status transitions must reach the registry-level subscribers
            // (SSE), not a per-agent channel.
            status_tx: self.status_tx.clone(),
            sink: Arc::clone(&self.sink),
            launch_key,
            registered,
            retired: AtomicBool::new(false),
        })
    }

    fn handle(&self, agent_id: &str) -> Option<Arc<AgentHandle>> {
        self.inner
            .read()
            .ok()
            .and_then(|inner| inner.by_id.get(agent_id).cloned())
    }

    fn handles(&self) -> Vec<Arc<AgentHandle>> {
        self.inner
            .read()
            .map(|inner| inner.by_id.values().cloned().collect())
            .unwrap_or_default()
    }

    // ------------------------------------------------------------------
    // Read API
    // ------------------------------------------------------------------

    pub fn get_status(&self) -> Vec<AgentStatusInfo> {
        self.handles().iter().map(|handle| handle.snapshot()).collect()
    }

    pub fn get_agent_config(&self, agent_id: &str) -> Option<AgentConfig> {
        self.handle(agent_id).map(|handle| handle.config())
    }

    pub fn subscribe_status(&self) -> broadcast::Receiver<AgentStatusInfo> {
        self.status_tx.subscribe()
    }

    pub fn subscribe_removed(&self) -> broadcast::Receiver<String> {
        self.removed_tx.subscribe()
    }

    pub fn len(&self) -> usize {
        self.inner.read().map(|inner| inner.by_id.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    // ------------------------------------------------------------------
    // Warmup / connections
    // ------------------------------------------------------------------

    /// Probe + connect every known agent in parallel (server startup).
    pub async fn warmup_all(self: &Arc<Self>) {
        let ids: Vec<String> = self.handles().iter().map(|h| h.config().id).collect();
        if ids.is_empty() {
            return;
        }
        tracing::info!("[AgentRegistry] warming up {} agents in parallel", ids.len());

        let mut tasks = Vec::new();
        for id in ids {
            let registry = Arc::clone(self);
            tasks.push(tokio::spawn(async move {
                registry.warmup_one(&id).await;
            }));
        }
        for task in tasks {
            let _ = task.await;
        }

        let summary: Vec<String> = self
            .get_status()
            .iter()
            .map(|agent| format!("{}={:?}", agent.config.id, agent.status))
            .collect();
        tracing::info!("[AgentRegistry] warmup finished: {}", summary.join(", "));
    }

    async fn warmup_one(self: &Arc<Self>, agent_id: &str) {
        let Some(handle) = self.handle(agent_id) else {
            return;
        };
        let config = handle.config();
        let probe = probe_command(&config).await;

        {
            let mut info = handle.info.write().expect("agent info poisoned");
            info.installed = Some(probe.installed);
            info.cli_path = probe.cli_path.clone();
            if let Some(version) = probe.version.clone() {
                info.version = Some(version);
            }
            info.last_checked = now_ms();
        }

        if !probe.installed {
            if handle.is_connected().await {
                handle.set_status(AgentRuntimeStatus::Connected, None);
            } else {
                handle.set_status(
                    AgentRuntimeStatus::Unavailable,
                    Some(
                        probe
                            .error
                            .clone()
                            .unwrap_or_else(|| missing_hint(&config.command)),
                    ),
                );
            }
            return;
        }

        if handle.is_connected().await {
            handle.set_status(AgentRuntimeStatus::Connected, None);
            return;
        }

        handle.set_status(AgentRuntimeStatus::Available, None);
        match self.ensure_connected(agent_id).await {
            Ok(_) => handle.set_status(AgentRuntimeStatus::Connected, None),
            Err(error) => {
                let status = if handle.info.read().ok().and_then(|i| i.installed) == Some(false) {
                    AgentRuntimeStatus::Unavailable
                } else {
                    AgentRuntimeStatus::Offline
                };
                handle.set_status(status, Some(error));
            }
        }
    }

    /// Reuse the warm connection, or spawn + initialize on the spot.
    pub async fn ensure_connected(
        self: &Arc<Self>,
        agent_id: &str,
    ) -> Result<Arc<AcpClient>, String> {
        let handle = self
            .handle(agent_id)
            .ok_or_else(|| format!("Unknown agent: {agent_id}"))?;
        self.connect_handle(&handle).await
    }

    /// Resolve the shared handle for a launch config, reusing an existing
    /// registered agent's warm connection when the config matches, and
    /// creating an ad-hoc handle only for unknown combinations.
    fn resolve_handle_for_command(
        &self,
        command: &str,
        args: Option<Vec<String>>,
        env: Option<IndexMap<String, String>>,
    ) -> Arc<AgentHandle> {
        let mut inner = self.inner.write().expect("registry poisoned");
        let exact_key = launch_key(command, args.as_deref(), env.as_ref());
        if let Some(handle) = inner.best_for_key(&exact_key) {
            return handle;
        }

        // Caller omitted args/env entirely -> inherit the known agent definition.
        if args.is_none()
            && env.is_none()
            && let Some((_, handle)) = inner
                .by_id
                .iter()
                .find(|(_, handle)| handle.config().command == command)
        {
            return Arc::clone(handle);
        }

        let normalized_args = args.unwrap_or_else(|| vec!["acp".to_string()]);
        let key = launch_key(command, Some(&normalized_args), env.as_ref());
        if let Some(handle) = inner.best_for_key(&key) {
            return handle;
        }

        let handle = self.build_handle(
            AgentConfig {
                id: format!("adhoc:{command}"),
                name: command.to_string(),
                command: command.to_string(),
                args: Some(normalized_args),
                env,
                ..Default::default()
            },
            false,
        );
        inner.by_key.entry(key).or_default().push(Arc::clone(&handle));
        handle
    }

    /// Same, but for an agent addressed by command/args/env (session listing by
    /// unregistered launch configs). Shares connections with registered agents.
    pub async fn ensure_connected_by_command(
        self: &Arc<Self>,
        command: &str,
        args: Option<Vec<String>>,
        env: Option<IndexMap<String, String>>,
    ) -> Result<Arc<AcpClient>, String> {
        let handle = self.resolve_handle_for_command(command, args, env);
        self.connect_handle(&handle).await
    }

    async fn connect_handle(
        self: &Arc<Self>,
        handle: &Arc<AgentHandle>,
    ) -> Result<Arc<AcpClient>, String> {
        // An uninstall may have retired this handle while we were waiting for
        // the lock; never spawn a replacement process for a removed agent.
        if handle.retired.load(Ordering::SeqCst) {
            return Err(format!("Agent {} was removed", handle.config().id));
        }

        // Per-agent lock: concurrent callers queue here, so only one process
        // is ever spawned.
        let mut slot = handle.connection.lock().await;
        if let Some(client) = slot.as_ref()
            && client.is_connected().await
        {
            return Ok(Arc::clone(client));
        }

        // Credentials live on the agent's disk, not in its process, so a
        // restarted process stays signed in: keep the last observation
        // instead of asking the user to sign in again.
        let previous_sign_in = slot
            .as_ref()
            .map(|client| client.sign_in_state())
            .filter(|state| state.is_signed_in());

        let config = handle.config();
        let agent_id = config.id.clone();
        let client = AcpClient::new(
            format!("agent:{agent_id}"),
            AgentLaunchConfig::from_config(&config),
            Arc::clone(&handle.sink),
        );
        if previous_sign_in.is_some() {
            client.sign_in_state().mark_signed_in();
        }

        // Track transitions driven by the connection itself.
        let mut state_rx = client.subscribe_state();
        let listener_handle = Arc::clone(handle);
        let listener_client = Arc::clone(&client);
        tokio::spawn(async move {
            while let Ok(connected) = state_rx.recv().await {
                listener_handle.apply_connection_state(&listener_client, connected);
            }
        });

        // The slot is filled only *after* `connect` resolves: the client object
        // exists before its ACP handshake completes, so publishing it early
        // would let a concurrent caller see a not-yet-initialized client and
        // spawn a second process for the same agent.
        let needs_available = handle
            .info
            .read()
            .map(|info| {
                info.status == AgentRuntimeStatus::Unknown && info.installed != Some(false)
            })
            .unwrap_or(false);
        if needs_available {
            handle.set_status(AgentRuntimeStatus::Available, None);
        }

        handle.set_status(AgentRuntimeStatus::Starting, None);
        match client.connect(ConnectParams::default()).await {
            Ok(()) => {
                if let Ok(mut info) = handle.info.write() {
                    info.sign_in = Some(client.sign_in_state());
                }
                *slot = Some(Arc::clone(&client));
                handle.set_status(AgentRuntimeStatus::Connected, None);
                Ok(client)
            }
            Err(error) => {
                let status = if handle.info.read().ok().and_then(|info| info.installed)
                    == Some(false)
                {
                    AgentRuntimeStatus::Unavailable
                } else {
                    AgentRuntimeStatus::Offline
                };
                handle.set_status(status, Some(error.to_string()));
                Err(error.to_string())
            }
        }
    }

    /// Run the agent's ACP `authenticate` handshake.
    ///
    /// Connection-level: one sign-in unblocks every session hosted by the agent
    /// process, so this goes through the shared warm connection instead of a
    /// session. The snapshot is re-emitted because a sign-in can change what
    /// the agent is able to do.
    pub async fn authenticate(
        self: &Arc<Self>,
        agent_id: &str,
        method_id: &str,
    ) -> Result<Value, AgentOpError> {
        let handle = self
            .handle(agent_id)
            .ok_or_else(|| AgentOpError::new(format!("Unknown agent: {agent_id}")))?;

        let client = self
            .connect_handle(&handle)
            .await
            .map_err(AgentOpError::new)?;

        let result = client.authenticate(method_id).await?;

        {
            let mut info = handle.info.write().expect("agent info poisoned");
            info.auth_methods = Some(client.auth_methods());
            info.last_checked = now_ms();
        }
        handle.emit();

        Ok(result)
    }

    /// Check Now: re-probe and try to reach `connected`.
    pub async fn check_now(self: &Arc<Self>, agent_id: &str) -> Result<AgentStatusInfo, String> {
        let handle = self
            .handle(agent_id)
            .ok_or_else(|| format!("Unknown agent: {agent_id}"))?;

        let _guard = handle.check_lock.lock().await;
        invalidate_agent_command_cache();
        self.warmup_one(agent_id).await;
        Ok(handle.snapshot())
    }

    // ------------------------------------------------------------------
    // Mutation (Settings)
    // ------------------------------------------------------------------

    /// Register a new agent (after install) and probe it immediately.
    pub async fn add_config(self: &Arc<Self>, config: AgentConfig) -> bool {
        // Check + insert under one lock: concurrent callers for the same id
        // cannot both pass the existence check and leave an orphan handle.
        let (handle, displaced_ad_hoc) = {
            let mut inner = self.inner.write().expect("registry poisoned");
            if inner.by_id.contains_key(&config.id) {
                return false;
            }
            let handle = self.build_handle(config.clone(), true);
            inner.by_id.insert(config.id.clone(), Arc::clone(&handle));
            let displaced = inner.insert_handle(Arc::clone(&handle));
            (handle, displaced)
        };
        // Ad-hoc connections with the same launch config were retired under the
        // lock; tear them down so they cannot linger as orphan processes.
        for ad_hoc in displaced_ad_hoc {
            if let Some(client) = ad_hoc.connection.lock().await.take() {
                client.disconnect().await;
            }
        }

        let probe = probe_command(&config).await;
        {
            let mut info = handle.info.write().expect("agent info poisoned");
            info.installed = Some(probe.installed);
            info.cli_path = probe.cli_path.clone();
            if let Some(version) = probe.version {
                info.version = Some(version);
            }
            info.last_checked = now_ms();
            info.status = if probe.installed {
                AgentRuntimeStatus::Available
            } else {
                AgentRuntimeStatus::Unavailable
            };
            info.error = Some(
                probe
                    .error
                    .unwrap_or_else(|| missing_hint(&config.command)),
            );
        }
        handle.emit();
        true
    }

    /// Remove an agent (uninstall). Stops the process first so Windows can
    /// delete the install directory afterwards.
    pub async fn remove_config(&self, agent_id: &str) -> bool {
        let handle = {
            let mut inner = self.inner.write().expect("registry poisoned");
            let Some(handle) = inner.by_id.shift_remove(agent_id) else {
                return false;
            };
            // Retire and unindex atomically: no caller can see a handle in the
            // tables that is already retired, and concurrent removals cannot
            // both succeed for the same id.
            handle.retired.store(true, Ordering::SeqCst);
            inner.remove_handle(&handle);
            handle
        };

        if let Some(client) = handle.connection.lock().await.take() {
            client
                .disconnect_and_wait(Duration::from_secs(8))
                .await;
        }
        let _ = self.removed_tx.send(agent_id.to_string());
        true
    }

    /// Tear every connection down (server shutdown), including ad-hoc ones.
    pub async fn destroy(&self) {
        let mut handles: Vec<Arc<AgentHandle>> = self
            .inner
            .read()
            .expect("registry poisoned")
            .by_key
            .values()
            .flatten()
            .cloned()
            .collect();
        for handle in self.handles() {
            if !handles.iter().any(|entry| Arc::ptr_eq(entry, &handle)) {
                handles.push(handle);
            }
        }

        for handle in handles {
            handle.retired.store(true, Ordering::SeqCst);
            let connection = handle.connection.lock().await.take();
            if let Some(client) = connection {
                client.disconnect().await;
            }
            if !handle.registered {
                continue;
            }
            let status = {
                let info = handle.info.read().expect("agent info poisoned");
                match info.installed {
                    Some(false) => AgentRuntimeStatus::Unavailable,
                    Some(true) => AgentRuntimeStatus::Offline,
                    None => AgentRuntimeStatus::Unknown,
                }
            };
            handle.set_status(status, None);
        }
    }
}

struct ProbeOutcome {
    installed: bool,
    error: Option<String>,
    cli_path: Option<String>,
    version: Option<String>,
}

async fn probe_command(config: &AgentConfig) -> ProbeOutcome {
    if config.command == "npx" || config.command == "uvx" {
        let package = config.args_vec().into_iter().next().unwrap_or_default();
        if package.is_empty() {
            return ProbeOutcome {
                installed: false,
                error: Some(format!("No package specified for {} agent", config.command)),
                cli_path: None,
                version: None,
            };
        }

        let runner_path = probe_path_command(&config.command).await.path;
        let result = probe_package_version(&config.command, &package).await;
        return if result.ok {
            ProbeOutcome {
                installed: true,
                error: None,
                cli_path: runner_path,
                version: result.version,
            }
        } else {
            ProbeOutcome {
                installed: false,
                error: Some(result.error.unwrap_or_else(|| {
                    format!("{} package not runnable: {package}", config.command)
                })),
                cli_path: runner_path,
                version: None,
            }
        };
    }

    let probe = probe_path_command(&config.command).await;
    if !probe.found {
        return ProbeOutcome {
            installed: false,
            error: Some(missing_hint(&config.command)),
            cli_path: None,
            version: None,
        };
    }

    let cli_path = probe.path;
    let version = match cli_path.as_deref() {
        Some(path) => probe_agent_version(path).await,
        None => None,
    };

    ProbeOutcome {
        installed: true,
        error: None,
        cli_path,
        version,
    }
}

/// Normalized launch identity shared by registered agents and ad-hoc
/// sessions. `None` and an empty collection describe the same launch config.
fn launch_key(
    command: &str,
    args: Option<&[String]>,
    env: Option<&IndexMap<String, String>>,
) -> String {
    let args = serde_json::to_string(args.unwrap_or_default()).unwrap_or_default();
    let env = serde_json::to_string(env.unwrap_or(&IndexMap::new())).unwrap_or_default();
    format!("{command}|{args}|{env}")
}

fn missing_hint(command: &str) -> String {
    format!("Command not found in PATH: {command}")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// Start time helper used by tests to bound waits.
pub fn elapsed(start: std::time::Instant) -> Duration {
    start.elapsed()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn temp_dir(tag: &str) -> PathBuf {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("test-tmp")
            .join(format!(
                "clover-registry-p4-{tag}-{}",
                uuid::Uuid::new_v4().simple()
            ));
        std::fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    fn agent(id: &str, command: &str, args: Option<Vec<String>>) -> AgentConfig {
        AgentConfig {
            id: id.to_string(),
            name: id.to_string(),
            command: command.to_string(),
            args,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn lists_agents_with_unknown_status_before_probe() {
        let registry = AgentRegistry::new(
            vec![agent("codex", "codex-acp", None)],
            Arc::new(EventSink::default()),
        );
        let status = registry.get_status();
        assert_eq!(status.len(), 1);
        assert_eq!(status[0].status, AgentRuntimeStatus::Unknown);
        assert_eq!(status[0].config.id, "codex");
        assert_eq!(status[0].last_checked, 0);
    }

    #[tokio::test]
    async fn unknown_agents_report_a_clear_error() {
        let registry = AgentRegistry::new(vec![], Arc::new(EventSink::default()));
        let error = registry.ensure_connected("missing").await.unwrap_err();
        assert_eq!(error, "Unknown agent: missing");
        let error = registry.check_now("missing").await.unwrap_err();
        assert_eq!(error, "Unknown agent: missing");
    }

    #[tokio::test]
    async fn missing_command_becomes_unavailable() {
        let registry = AgentRegistry::new(
            vec![agent("ghost", "clover-definitely-missing-binary", None)],
            Arc::new(EventSink::default()),
        );
        let status = registry.check_now("ghost").await.expect("checked");
        assert_eq!(status.status, AgentRuntimeStatus::Unavailable);
        assert_eq!(status.config.installed, Some(false));
        assert!(
            status.error.unwrap_or_default().contains("Command not found"),
            "unexpected error"
        );
    }

    #[tokio::test]
    async fn status_changes_are_broadcast() {
        let registry = AgentRegistry::new(
            vec![agent("ghost", "clover-definitely-missing-binary", None)],
            Arc::new(EventSink::default()),
        );
        let mut rx = registry.subscribe_status();
        registry.check_now("ghost").await.expect("checked");

        let mut saw_unavailable = false;
        while let Ok(event) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            let Ok(event) = event else { break };
            if event.status == AgentRuntimeStatus::Unavailable {
                saw_unavailable = true;
                break;
            }
        }
        assert!(saw_unavailable, "expected an unavailable status event");
    }

    #[tokio::test]
    async fn starting_status_is_broadcast() {
        let registry = AgentRegistry::new(
            vec![agent("codex", "codex-acp", None)],
            Arc::new(EventSink::default()),
        );
        let mut rx = registry.subscribe_status();
        registry
            .handle("codex")
            .expect("agent handle")
            .set_status(AgentRuntimeStatus::Starting, None);

        let event = tokio::time::timeout(Duration::from_millis(500), rx.recv())
            .await
            .expect("starting status event")
            .expect("status event");
        assert_eq!(event.status, AgentRuntimeStatus::Starting);
    }

    #[tokio::test]
    async fn add_and_remove_agents() {
        let dir = temp_dir("crud");
        let registry = AgentRegistry::new(vec![], Arc::new(EventSink::default()));

        assert!(
            registry
                .add_config(agent("ghost", "clover-definitely-missing-binary", None))
                .await
        );
        assert_eq!(registry.len(), 1);
        // Duplicate ids are rejected.
        assert!(
            !registry
                .add_config(agent("ghost", "clover-definitely-missing-binary", None))
                .await
        );

        assert!(registry.get_agent_config("ghost").is_some());
        assert!(registry.remove_config("ghost").await);
        assert!(registry.get_agent_config("ghost").is_none());
        assert!(!registry.remove_config("ghost").await);

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn registry(agents: Vec<AgentConfig>) -> Arc<AgentRegistry> {
        AgentRegistry::new(agents, Arc::new(EventSink::default()))
    }

    #[test]
    fn ad_hoc_lookup_reuses_warm_registered_connection() {
        let registry = registry(vec![agent("codex", "opencode", Some(vec!["acp".to_string()]))]);
        let registered = registry.handle("codex").expect("registered handle");
        let resolved = registry.resolve_handle_for_command(
            "opencode",
            Some(vec!["acp".to_string()]),
            None,
        );
        assert!(Arc::ptr_eq(&registered, &resolved));
    }

    #[test]
    fn launch_key_normalizes_missing_and_empty_args_env() {
        let registry = registry(vec![agent("codex", "opencode", None)]);
        let registered = registry.handle("codex").expect("registered handle");
        let resolved = registry.resolve_handle_for_command(
            "opencode",
            Some(Vec::new()),
            Some(IndexMap::new()),
        );
        assert!(Arc::ptr_eq(&registered, &resolved));
    }

    #[test]
    fn omitted_args_env_inherit_registered_agent_by_command() {
        let registry = registry(vec![agent("codex", "opencode", Some(vec!["acp".to_string()]))]);
        let registered = registry.handle("codex").expect("registered handle");
        let resolved = registry.resolve_handle_for_command("opencode", None, None);
        assert!(Arc::ptr_eq(&registered, &resolved));
    }

    #[test]
    fn ad_hoc_defaults_to_acp_args_and_is_reused() {
        let registry = registry(vec![]);
        let first = registry.resolve_handle_for_command("custom-agent", None, None);
        assert_eq!(first.config().args, Some(vec!["acp".to_string()]));
        assert!(!first.registered);
        assert_eq!(registry.len(), 0);
        let second = registry.resolve_handle_for_command(
            "custom-agent",
            Some(vec!["acp".to_string()]),
            None,
        );
        assert!(Arc::ptr_eq(&first, &second));
    }

    #[tokio::test]
    async fn ad_hoc_status_is_not_broadcast() {
        let registry = registry(vec![agent("codex", "codex-acp", None)]);
        let mut rx = registry.subscribe_status();
        let adhoc = registry.resolve_handle_for_command("custom-agent", None, None);
        adhoc.set_status(AgentRuntimeStatus::Starting, None);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), rx.recv())
                .await
                .is_err(),
            "ad-hoc status leaked to global subscribers"
        );
        registry
            .handle("codex")
            .expect("registered handle")
            .set_status(AgentRuntimeStatus::Starting, None);
        let event = tokio::time::timeout(Duration::from_millis(500), rx.recv())
            .await
            .expect("registered status event")
            .expect("status event");
        assert_eq!(event.config.id, "codex");
    }

    #[tokio::test]
    async fn destroy_tears_down_ad_hoc_connections() {
        use crate::acp::client::AcpClient;
        use crate::acp::types::AgentLaunchConfig;

        let registry = registry(vec![]);
        let adhoc = registry.resolve_handle_for_command("custom-agent", None, None);
        let client = AcpClient::new(
            "agent:adhoc:custom-agent",
            AgentLaunchConfig::from_config(&adhoc.config()),
            Arc::new(EventSink::default()),
        );
        *adhoc.connection.lock().await = Some(Arc::clone(&client));

        registry.destroy().await;

        assert!(adhoc.connection.lock().await.is_none());
        assert!(adhoc.retired.load(Ordering::SeqCst));
        assert!(!client.is_connected().await);
    }

    #[tokio::test]
    async fn remove_config_prevents_inflight_reconnect() {
        let registry = registry(vec![agent("codex", "codex-acp", None)]);
        let stale = registry.handle("codex").expect("registered handle");
        assert!(registry.remove_config("codex").await);
        let error = registry.connect_handle(&stale).await.unwrap_err();
        assert!(error.contains("was removed"), "unexpected error: {error}");
        assert!(stale.connection.lock().await.is_none());
    }

    #[tokio::test]
    async fn failed_connect_keeps_previous_sign_in_state() {
        use crate::acp::client::AcpClient;
        use crate::acp::types::AgentLaunchConfig;

        let registry = registry(vec![agent("ghost", "clover-definitely-missing-binary", None)]);
        let handle = registry.handle("ghost").expect("registered handle");
        let previous = AcpClient::new(
            "agent:ghost",
            AgentLaunchConfig::from_config(&handle.config()),
            Arc::clone(&handle.sink),
        );
        previous.sign_in_state().mark_signed_in();
        *handle.connection.lock().await = Some(Arc::clone(&previous));
        handle.info.write().unwrap().sign_in = Some(previous.sign_in_state());

        let error = registry.ensure_connected("ghost").await.unwrap_err();
        assert!(!error.is_empty());
        assert!(
            handle
                .info
                .read()
                .unwrap()
                .sign_in
                .as_ref()
                .is_some_and(|state| Arc::ptr_eq(state, &previous.sign_in_state())),
            "failed connect replaced previous sign-in state"
        );
    }

    #[tokio::test]
    async fn add_config_disconnects_displaced_ad_hoc_connection() {
        use crate::acp::client::AcpClient;
        use crate::acp::types::AgentLaunchConfig;

        let command = "clover-definitely-missing-binary";
        let args = Some(vec!["acp".to_string()]);
        let registry = registry(vec![]);
        let adhoc = registry.resolve_handle_for_command(command, args.clone(), None);
        let client = AcpClient::new(
            "agent:adhoc:clover-definitely-missing-binary",
            AgentLaunchConfig::from_config(&adhoc.config()),
            Arc::new(EventSink::default()),
        );
        *adhoc.connection.lock().await = Some(Arc::clone(&client));

        assert!(
            registry
                .add_config(agent("codex", command, args.clone()))
                .await
        );

        assert!(adhoc.connection.lock().await.is_none());
        assert!(adhoc.retired.load(Ordering::SeqCst));
        let registered = registry.handle("codex").expect("registered handle");
        let reused = registry.resolve_handle_for_command(command, args, None);
        assert!(Arc::ptr_eq(&registered, &reused));
    }

    #[tokio::test]
    async fn remove_config_keeps_duplicate_launch_key_indexed() {
        let registry = registry(vec![
            agent("first", "codex-acp", None),
            agent("second", "codex-acp", None),
        ]);
        let remaining = registry.handle("second").expect("remaining handle");
        assert!(registry.remove_config("first").await);
        let resolved = registry.resolve_handle_for_command("codex-acp", None, None);
        assert!(Arc::ptr_eq(&remaining, &resolved));
    }

    #[tokio::test]
    async fn concurrent_add_config_same_id_succeeds_once() {
        let command = "clover-definitely-missing-binary";
        let registry = registry(vec![]);
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let registry = Arc::clone(&registry);
            let config = agent("codex", command, Some(vec!["acp".to_string()]));
            tasks.push(tokio::spawn(async move { registry.add_config(config).await }));
        }

        let mut successes = 0;
        for task in tasks {
            if task.await.expect("add_config task") {
                successes += 1;
            }
        }
        assert_eq!(successes, 1);
        assert_eq!(registry.len(), 1);
        let registered = registry.handle("codex").expect("registered handle");
        let resolved = registry.resolve_handle_for_command(
            command,
            Some(vec!["acp".to_string()]),
            None,
        );
        assert!(Arc::ptr_eq(&registered, &resolved));
    }

    #[tokio::test]
    async fn concurrent_add_config_same_id_different_commands_keeps_tables_consistent() {
        let registry = registry(vec![]);
        let mut tasks = Vec::new();
        for command in [
            "clover-definitely-missing-binary-a",
            "clover-definitely-missing-binary-b",
            "clover-definitely-missing-binary-c",
        ] {
            let registry = Arc::clone(&registry);
            let config = agent("codex", command, None);
            tasks.push(tokio::spawn(async move { registry.add_config(config).await }));
        }

        let mut successes = 0;
        for task in tasks {
            if task.await.expect("add_config task") {
                successes += 1;
            }
        }
        assert_eq!(successes, 1);
        let inner = registry.inner.read().expect("inner lock");
        assert_eq!(inner.by_id.len(), 1);
        assert_eq!(inner.by_key.len(), 1);
        for handle in inner.by_key.values().flatten() {
            assert!(handle.registered);
            assert!(Arc::ptr_eq(
                inner.by_id.get(&handle.config().id).expect("id entry"),
                handle,
            ));
        }
    }

    #[tokio::test]
    async fn concurrent_add_config_and_command_lookup_keeps_single_handle() {
        let command = "clover-definitely-missing-binary";
        let args = Some(vec!["acp".to_string()]);
        let registry = registry(vec![]);
        let mut resolve_tasks = Vec::new();
        let mut add_tasks = Vec::new();
        for _ in 0..8 {
            let resolve_registry = Arc::clone(&registry);
            let resolve_args = args.clone();
            resolve_tasks.push(tokio::spawn(async move {
                resolve_registry.resolve_handle_for_command(command, resolve_args, None)
            }));
            let add_registry = Arc::clone(&registry);
            let config = agent("codex", command, args.clone());
            add_tasks.push(tokio::spawn(async move { add_registry.add_config(config).await }));
        }

        let (resolved_list, added_list) = tokio::join!(
            async {
                let mut list = Vec::new();
                for task in resolve_tasks {
                    list.push(task.await.expect("resolve task"));
                }
                list
            },
            async {
                let mut list = Vec::new();
                for task in add_tasks {
                    list.push(task.await.expect("add task"));
                }
                list
            },
        );

        assert_eq!(added_list.into_iter().filter(|ok| *ok).count(), 1);
        let inner = registry.inner.read().expect("inner lock");
        assert_eq!(inner.by_id.len(), 1);
        assert_eq!(inner.by_key.len(), 1);
        let registered = inner.by_id.get("codex").expect("registered handle");
        assert!(Arc::ptr_eq(
            inner
                .by_key
                .get(&registered.launch_key)
                .and_then(|handles| handles.first())
                .expect("key entry"),
            registered,
        ));
        for handle in resolved_list {
            assert!(
                Arc::ptr_eq(&handle, registered) || handle.retired.load(Ordering::SeqCst),
                "unretired ad-hoc handle survived registration"
            );
        }
    }

    #[tokio::test]
    async fn duplicate_launch_key_keeps_both_handles_indexed() {
        let args = Some(vec!["acp".to_string()]);
        let registry = registry(vec![
            agent("first", "codex-acp", args.clone()),
            agent("second", "codex-acp", args),
        ]);
        let first = registry.handle("first").expect("first handle");
        let second = registry.handle("second").expect("second handle");
        let key = first.launch_key.clone();
        assert_eq!(second.launch_key, key);

        {
            let inner = registry.inner.read().expect("inner lock");
            assert_eq!(inner.by_key.get(&key).expect("key entry").len(), 2);
            assert!(Arc::ptr_eq(
                &inner.best_for_key(&key).expect("best handle"),
                &first,
            ));
        }

        assert!(registry.remove_config("first").await);
        assert!(first.retired.load(Ordering::SeqCst));
        {
            let inner = registry.inner.read().expect("inner lock");
            assert_eq!(inner.by_key.get(&key).expect("key entry").len(), 1);
            assert!(Arc::ptr_eq(
                &inner.best_for_key(&key).expect("best handle"),
                &second,
            ));
        }

        assert!(registry.remove_config("second").await);
        assert!(registry
            .inner
            .read()
            .expect("inner lock")
            .by_key
            .get(&key)
            .is_none());
    }

    #[tokio::test]
    async fn concurrent_remove_config_succeeds_once() {
        let registry = registry(vec![agent("codex", "codex-acp", None)]);
        let mut removed_rx = registry.subscribe_removed();
        let mut tasks = Vec::new();
        for _ in 0..8 {
            let registry = Arc::clone(&registry);
            tasks.push(tokio::spawn(async move { registry.remove_config("codex").await }));
        }

        let mut successes = 0;
        for task in tasks {
            if task.await.expect("remove_config task") {
                successes += 1;
            }
        }
        assert_eq!(successes, 1);
        assert_eq!(registry.len(), 0);
        let removed = tokio::time::timeout(Duration::from_millis(100), removed_rx.recv())
            .await
            .expect("one removed event")
            .expect("removed id");
        assert_eq!(removed, "codex");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), removed_rx.recv())
                .await
                .is_err(),
            "duplicate removed event"
        );
    }
}