//! ACP: agent probing, process lifecycle, protocol connection, registry.
//!
//! The protocol itself (JSON-RPC framing, typed v1 messages, request
//! correlation) is implemented by the `agent-client-protocol` crate; the
//! modules here cover process management, probing/installation and the
//! server-side session/event model.

pub mod activity;
mod auth;
pub mod client;
pub mod error;
pub mod install;
pub mod probe;
pub mod process;
pub mod registry;
pub mod registry_catalog;
pub mod sessions;
pub mod sse;
pub mod stores;
pub mod types;

pub use activity::SessionActivityHub;
pub use client::{AcpClient, ConnectParams};
pub use error::{AGENT_AUTH_REQUIRED_CODE, AgentOpError, AuthRequiredInfo};
pub use install::AgentInstaller;
pub use registry::AgentRegistry;
pub use sessions::{SessionManager, SessionStatus};
pub use sse::SessionStreamManager;
pub use types::{AgentConfig, AgentLaunchConfig, AgentRuntimeStatus, AgentStatusInfo};
