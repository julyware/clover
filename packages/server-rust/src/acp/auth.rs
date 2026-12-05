//! Ephemeral GitHub credentials for Copilot agents.
//!
//! Copilot CLI resolves its own GitHub credentials before it can serve ACP.
//! In some environments its `gh` fallback fails ("GitHub CLI could not provide
//! a token for the selected account"), which makes the process exit before
//! `initialize` is answered.
//!
//! When a Copilot agent is launched without an explicit token, resolve the
//! GitHub CLI token once and hand it to the child through
//! `COPILOT_GITHUB_TOKEN`. Nothing is written to disk and the caller's
//! environment is not modified.

use std::path::Path;
use std::time::Duration;

use indexmap::IndexMap;
use tokio::process::Command;

use crate::subprocess::HideConsole;

const TOKEN_ENV_NAMES: [&str; 3] = ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"];

/// Environment variable used for the ephemeral Copilot token.
pub(crate) const COPILOT_TOKEN_ENV: &str = "COPILOT_GITHUB_TOKEN";

const GH_TIMEOUT: Duration = Duration::from_secs(5);
const GH_ARGS: [&str; 4] = ["auth", "token", "--hostname", "github.com"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CopilotToken {
    /// The launch command is not GitHub Copilot.
    NotCopilot,
    /// One of the token environment variables is already set: respect it.
    AlreadyConfigured,
    /// A token was resolved and should be injected.
    Resolved(String),
    /// The agent is Copilot but `gh auth token` was not usable.
    Unavailable(String),
}

/// Whether a launch command targets GitHub Copilot.
pub(crate) fn is_github_copilot(command: &str, args: &[String]) -> bool {
    let command = command.trim().to_ascii_lowercase();
    let file_name = Path::new(&command)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&command);
    let stem = Path::new(file_name)
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or(file_name);

    if stem == "copilot" || file_name.contains("github-copilot") {
        return true;
    }

    args.iter().any(|arg| {
        let arg = arg.trim().to_ascii_lowercase();
        arg.starts_with("@github/copilot") || arg == "copilot" || arg.starts_with("copilot@")
    })
}

fn has_token_env(env: Option<&IndexMap<String, String>>) -> bool {
    TOKEN_ENV_NAMES.iter().any(|name| {
        let configured = env
            .and_then(|env| env.get(*name))
            .is_some_and(|value| !value.trim().is_empty());
        configured || std::env::var_os(name).is_some_and(|value| !value.is_empty())
    })
}

/// Resolve the ephemeral token for a Copilot launch, or explain why none is
/// injected. Only `Resolved` should be passed to the child process.
pub(crate) async fn resolve_copilot_token(
    command: &str,
    args: &[String],
    env: Option<&IndexMap<String, String>>,
) -> CopilotToken {
    if !is_github_copilot(command, args) {
        return CopilotToken::NotCopilot;
    }
    if has_token_env(env) {
        return CopilotToken::AlreadyConfigured;
    }
    match read_gh_token().await {
        Ok(token) => CopilotToken::Resolved(token),
        Err(error) => CopilotToken::Unavailable(error),
    }
}

async fn read_gh_token() -> Result<String, String> {
    let mut command = Command::new("gh");
    command
        .hide_console()
        .args(GH_ARGS)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    let output = match tokio::time::timeout(GH_TIMEOUT, command.output()).await {
        Ok(Ok(output)) => output,
        Ok(Err(error)) => return Err(format!("could not run gh: {error}")),
        Err(_) => return Err("gh auth token timed out".to_string()),
    };

    if !output.status.success() {
        return Err(format!("gh auth token exited with {}", output.status));
    }

    let token = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if token.is_empty() {
        return Err("gh auth token returned an empty token".to_string());
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn detects_copilot_launches() {
        assert!(is_github_copilot(
            "npx",
            &args(&["@github/copilot@1.0.121", "--acp"])
        ));
        assert!(is_github_copilot("copilot", &[]));
        assert!(is_github_copilot("copilot.exe", &[]));
        assert!(is_github_copilot("github-copilot-cli", &[]));
    }

    #[test]
    fn ignores_other_agents() {
        assert!(!is_github_copilot("opencode", &args(&["acp"])));
        assert!(!is_github_copilot(
            "npx",
            &args(&["@augmentcode/auggie@0.36.0", "--acp"])
        ));
        assert!(!is_github_copilot("node", &args(&["agent.mjs"])));
    }

    #[test]
    fn configured_tokens_are_not_replaced() {
        let mut env = IndexMap::new();
        env.insert("GH_TOKEN".to_string(), "configured".to_string());
        assert!(has_token_env(Some(&env)));

        let mut empty = IndexMap::new();
        empty.insert("GH_TOKEN".to_string(), "   ".to_string());
        assert!(!has_token_env(Some(&empty)));
    }

    #[tokio::test]
    async fn skips_lookup_when_a_token_is_already_configured() {
        let mut env = IndexMap::new();
        env.insert("COPILOT_GITHUB_TOKEN".to_string(), "configured".to_string());
        let result = resolve_copilot_token(
            "npx",
            &args(&["@github/copilot@1.0.121", "--acp"]),
            Some(&env),
        )
        .await;
        assert_eq!(result, CopilotToken::AlreadyConfigured);
    }

    #[tokio::test]
    async fn does_not_look_up_tokens_for_other_agents() {
        let result = resolve_copilot_token("opencode", &args(&["acp"]), None).await;
        assert_eq!(result, CopilotToken::NotCopilot);
    }
}