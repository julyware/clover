//! Errors surfaced by agent/session operations.
//!
//! Agents reject `session/*` and prompts with ACP `-32000` while the user is
//! signed out. That case has to stay distinguishable from a generic failure:
//! the HTTP layer reports it as `428 Precondition Required` and the UI offers
//! the agent's own sign-in methods (mirrors `agent_auth_required` on the
//! TypeScript server).

use std::fmt;

use serde_json::Value;

use crate::acp::client::RpcError;

/// Machine-readable error code reported to clients when the agent requires a
/// sign-in before it can serve the request.
pub const AGENT_AUTH_REQUIRED_CODE: &str = "agent_auth_required";

/// What the client needs to offer the sign-in entry point.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AuthRequiredInfo {
    /// Agent label used for log lines (`agent:<id>`), echoed to clients.
    pub agent_id: String,
    /// Sign-in methods advertised by the agent's `initialize` response.
    pub auth_methods: Vec<Value>,
}

impl AuthRequiredInfo {
    /// Wire payload shared by the HTTP 428 body and the `error` SSE event.
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "code": AGENT_AUTH_REQUIRED_CODE,
            "agentId": self.agent_id,
            "authMethods": self.auth_methods,
        })
    }
}

/// Failure of an agent or session operation.
///
/// Carries the sign-in information alongside the message so callers can branch
/// on `auth_required()` instead of matching error text.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentOpError {
    message: String,
    auth: Option<AuthRequiredInfo>,
}

impl AgentOpError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            auth: None,
        }
    }

    pub fn auth_required(info: AuthRequiredInfo) -> Self {
        let message = "Authentication required".to_string();
        Self {
            message,
            auth: Some(info),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// Sign-in details when the agent refused the request until the user signs in.
    pub fn auth_required_info(&self) -> Option<&AuthRequiredInfo> {
        self.auth.as_ref()
    }

    pub fn is_auth_required(&self) -> bool {
        self.auth.is_some()
    }
}

impl fmt::Display for AgentOpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AgentOpError {}

impl From<String> for AgentOpError {
    fn from(message: String) -> Self {
        Self::new(message)
    }
}

impl From<&str> for AgentOpError {
    fn from(message: &str) -> Self {
        Self::new(message)
    }
}

impl From<RpcError> for AgentOpError {
    fn from(error: RpcError) -> Self {
        match error {
            RpcError::AuthRequired {
                agent_id,
                auth_methods,
                message,
            } => Self {
                message,
                auth: Some(AuthRequiredInfo {
                    agent_id,
                    auth_methods,
                }),
            },
            other => Self::new(other.to_string()),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn auth_error() -> RpcError {
        RpcError::AuthRequired {
            agent_id: "agent:codebuddy-code".to_string(),
            auth_methods: vec![json!({ "id": "external", "name": "Login with Google/Github" })],
            message: "Authentication required".to_string(),
        }
    }

    #[test]
    fn auth_rejections_keep_their_sign_in_methods() {
        let error = AgentOpError::from(auth_error());
        assert!(error.is_auth_required());
        assert_eq!(error.to_string(), "Authentication required");

        let info = error.auth_required_info().expect("auth info");
        assert_eq!(info.agent_id, "agent:codebuddy-code");
        assert_eq!(info.auth_methods.len(), 1);
        assert_eq!(info.auth_methods[0]["id"], "external");
    }

    #[test]
    fn auth_info_matches_the_wire_contract() {
        let info = AuthRequiredInfo {
            agent_id: "agent:codebuddy-code".to_string(),
            auth_methods: vec![json!({ "id": "external", "name": "Login with Google/Github" })],
        };
        assert_eq!(
            info.to_json(),
            json!({
                "code": "agent_auth_required",
                "agentId": "agent:codebuddy-code",
                "authMethods": [{ "id": "external", "name": "Login with Google/Github" }],
            })
        );
    }

    #[test]
    fn other_failures_stay_plain() {
        let error = AgentOpError::from(RpcError::Agent("boom".to_string()));
        assert!(!error.is_auth_required());
        assert_eq!(error.to_string(), "boom");

        let error = AgentOpError::from("Unknown agent: nope".to_string());
        assert!(!error.is_auth_required());
        assert_eq!(error.message(), "Unknown agent: nope");
    }
}
