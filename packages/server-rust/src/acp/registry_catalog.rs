//! ACP registry catalog.
//!
//! The web UI reads `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`
//! directly (see `packages/clover/src/app/shared/acp/acp-registry-dialog.component.ts`);
//! the CLI needs the same data to list installable ids and to recover the
//! `distribution` block for `clover install`. Only the fields Clover actually
//! consumes are modelled — unknown registry fields are ignored by serde.
//!
//! `AgentDistribution` is shared with the install engine so the CLI hands the
//! exact same shape to `AgentInstaller` as `POST /api/acp/agents/install` does.

use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;

use crate::acp::install::AgentDistribution;

pub const REGISTRY_URL: &str =
    "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

/// Override for tests / mirrors; unset means [`REGISTRY_URL`].
pub const REGISTRY_URL_ENV: &str = "CLOVER_REGISTRY_URL";

/// Whole-request timeout, including the download of the ~80 KB catalog.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RegistryFile {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub agents: Vec<RegistryAgent>,
}

impl RegistryFile {
    /// Exact, case-sensitive id lookup (ids are the CLI's install handle).
    pub fn find(&self, agent_id: &str) -> Option<&RegistryAgent> {
        self.agents.iter().find(|agent| agent.id == agent_id)
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct RegistryAgent {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    /// `npx` / `uvx` / `binary` targets, in the same format the installer uses.
    #[serde(default)]
    pub distribution: Option<AgentDistribution>,
}

impl RegistryAgent {
    /// `npx` / `uvx` / `binary`, using the installer's precedence when an
    /// entry declares more than one. `None` means "not installable".
    pub fn distribution_type(&self) -> Option<&'static str> {
        self.distribution
            .as_ref()
            .and_then(AgentDistribution::install_kind)
    }

    /// JSON shape used by `clover registry --json`.
    pub fn to_json(&self) -> Value {
        let mut entry = serde_json::json!({
            "id": self.id,
            "name": self.name,
        });
        if let Value::Object(map) = &mut entry {
            if let Some(version) = &self.version {
                map.insert("version".to_string(), Value::String(version.clone()));
            }
            if let Some(description) = &self.description {
                map.insert("description".to_string(), Value::String(description.clone()));
            }
            if let Some(kind) = self.distribution_type() {
                map.insert("distributionType".to_string(), Value::String(kind.to_string()));
            }
        }
        entry
    }
}

/// Effective catalog URL, honoring the test/mirror override.
pub fn registry_url() -> String {
    std::env::var(REGISTRY_URL_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| REGISTRY_URL.to_string())
}

/// Parse a catalog payload (also used by the fixture-driven CLI tests).
pub fn parse_registry(raw: &str) -> Result<RegistryFile, String> {
    serde_json::from_str::<RegistryFile>(raw)
        .map_err(|error| format!("Invalid ACP registry JSON: {error}"))
}

/// Fetch and parse the latest catalog.
pub async fn fetch_registry() -> Result<RegistryFile, String> {
    let url = registry_url();
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|error| format!("Cannot create HTTP client: {error}"))?;

    let response = client
        .get(&url)
        .send()
        .await
        .map_err(|error| format!("Failed to load ACP registry ({url}): {error}"))?;

    let status = response.status();
    if !status.is_success() {
        return Err(format!("Failed to load ACP registry ({url}): HTTP {status}"));
    }

    let raw = response
        .text()
        .await
        .map_err(|error| format!("Failed to read ACP registry ({url}): {error}"))?;
    parse_registry(&raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_distribution_shapes() {
        let catalog = parse_registry(
            r#"{
                "version": "1.0.0",
                "agents": [
                    { "id": "n", "name": "Npx", "version": "1.0.0",
                      "distribution": { "npx": { "package": "pkg@1", "args": ["--acp"] } } },
                    { "id": "u", "name": "Uvx", "version": "2.0.0",
                      "distribution": { "uvx": { "package": "pkg" } } },
                    { "id": "b", "name": "Binary", "version": "3.0.0",
                      "distribution": { "binary": { "windows-x86_64": {
                          "archive": "https://example.test/a.zip", "cmd": "./a" } } } },
                    { "id": "none", "name": "None" }
                ],
                "extensions": []
            }"#,
        )
        .expect("parse");

        assert_eq!(catalog.version, "1.0.0");
        assert_eq!(catalog.agents.len(), 4);
        let dist = |id: &str| catalog.find(id).expect("agent").distribution.clone().expect("dist");
        assert_eq!(dist("n").npx.expect("npx").package, "pkg@1");
        assert_eq!(dist("u").uvx.expect("uvx").package, "pkg");
        assert_eq!(
            dist("b").binary.expect("binary")["windows-x86_64"].cmd,
            "./a"
        );
        assert!(catalog.find("none").expect("agent").distribution.is_none());
        assert!(catalog.find("missing").is_none());
        assert_eq!(catalog.find("n").expect("agent").version.as_deref(), Some("1.0.0"));
    }

    #[test]
    fn distribution_type_follows_install_precedence() {
        let catalog = parse_registry(
            r#"{
                "agents": [
                    { "id": "n", "distribution": { "npx": { "package": "pkg" } } },
                    { "id": "u", "distribution": { "uvx": { "package": "pkg" } } },
                    { "id": "b", "distribution": { "binary": { "linux-x86_64": {
                        "archive": "https://example.test/a.zip", "cmd": "./a" } } } },
                    { "id": "bn", "distribution": {
                        "binary": { "linux-x86_64": {
                            "archive": "https://example.test/a.zip", "cmd": "./a" } },
                        "npx": { "package": "pkg" } } },
                    { "id": "empty", "distribution": {} },
                    { "id": "none" }
                ]
            }"#,
        )
        .expect("parse");

        let kind = |id: &str| catalog.find(id).expect("agent").distribution_type();
        assert_eq!(kind("n"), Some("npx"));
        assert_eq!(kind("u"), Some("uvx"));
        assert_eq!(kind("b"), Some("binary"));
        assert_eq!(kind("bn"), Some("npx"));
        assert_eq!(kind("empty"), None);
        assert_eq!(kind("none"), None);
        assert_eq!(
            catalog.find("n").expect("agent").to_json()["distributionType"],
            "npx"
        );
        assert!(catalog.find("none").expect("agent").to_json().get("distributionType").is_none());
    }

    #[test]
    fn json_shape_is_stable() {
        let agent: RegistryAgent = serde_json::from_value(serde_json::json!({
            "id": "codex-acp", "name": "Codex", "version": "1.2.3",
            "description": "ACP wrapper", "distribution": null
        }))
        .expect("parse");
        assert_eq!(
            agent.to_json(),
            serde_json::json!({
                "id": "codex-acp", "name": "Codex", "version": "1.2.3",
                "description": "ACP wrapper"
            })
        );
    }

    #[test]
    fn malformed_payload_has_a_readable_error() {
        assert!(parse_registry("not json").unwrap_err().contains("Invalid ACP registry JSON"));
    }
}
