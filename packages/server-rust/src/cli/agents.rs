//! Agent management commands:
//!
//! ```text
//! clover registry              # list the ACP registry (id / name / version / type)
//! clover install | i <id>      # install a registry agent
//! clover install --disk <path> [id] # add an existing executable from disk
//! clover uninstall <id>        # uninstall an installed agent
//! clover agents               # list installed agents (~/.clover/acp.json)
//! ```
//!
//! These deliberately do **not** start the HTTP server. The CLI links the same
//! crate as the server, so it reuses the exact code behind
//! `POST /api/acp/agents/install`, `DELETE /api/acp/agents/:id/uninstall` and
//! `GET /api/acp/agents`: [`AgentInstaller`], [`uninstall_agent`] and
//! [`read_acp_config`]. That keeps `acp.json` and `~/.clover/agents/` identical
//! to what the web UI produces.
//!
//! stdout carries the machine-readable result; progress and errors go to
//! stderr. Exit codes: `0` success, `1` usage/install error, `130` interrupted.

use std::io::Write;
use std::sync::Arc;
use std::time::{Duration, Instant};

use clap::Args;
use indexmap::IndexMap;
use serde_json::{json, Value};

use crate::acp::install::{
    install_dir, uninstall_agent, AgentDistribution, AgentInstaller, InstallStatus, StepStatus,
};
use crate::acp::registry_catalog::{fetch_registry, RegistryAgent};
use crate::acp::stores::read_acp_config;
use crate::acp::types::AgentConfig;
use crate::acp::AgentRegistry;
use crate::events::EventSink;
use crate::paths::clover_dir;

/// Poll cadence, matching the settings page's install progress polling.
const POLL_INTERVAL: Duration = Duration::from_millis(1500);
/// Ceiling for a stuck install job (archive downloads allow up to 10 min).
const INSTALL_TIMEOUT: Duration = Duration::from_secs(1800);

#[derive(Debug, Default, Args)]
pub struct RegistryArgs {
    /// Print the catalog as a JSON array instead of aligned columns
    #[arg(long)]
    pub json: bool,
}

#[derive(Debug, Args)]
pub struct InstallArgs {
    /// Agent id as printed by `clover registry`, or an explicit id for --disk
    #[arg(value_name = "ID", required_unless_present = "disk")]
    pub agent_id: Option<String>,

    /// Add an existing executable from disk instead of installing from the registry
    #[arg(short = 'd', long, value_name = "PATH")]
    pub disk: Option<String>,

    /// Display name for --disk (default: the executable's file name)
    #[arg(long, value_name = "NAME", requires = "disk")]
    pub name: Option<String>,

    /// Arguments for --disk, shell-style quoted (e.g. --args '--acp "--flag a"')
    #[arg(long, value_name = "ARGS", requires = "disk", allow_hyphen_values = true)]
    pub args: Option<String>,

    /// Environment variable for --disk; repeatable as KEY=VALUE
    #[arg(long, value_name = "KEY=VALUE", requires = "disk")]
    pub env: Vec<String>,

    /// Description for --disk (default: "Agent added from disk")
    #[arg(long, value_name = "TEXT", requires = "disk")]
    pub description: Option<String>,

    /// Reinstall even when this id is already in `~/.clover/acp.json`
    #[arg(long)]
    pub force: bool,
}

#[derive(Debug, Args)]
pub struct UninstallArgs {
    /// Agent id as printed by `clover agents`
    #[arg(value_name = "ID")]
    pub agent_id: String,
}

#[derive(Debug, Default, Args)]
pub struct ListArgs {
    /// Show name, version, source and command in aligned columns
    #[arg(long)]
    pub long: bool,
    /// Print the installed agents as a JSON array
    #[arg(long)]
    pub json: bool,
}

// ==========================================================================
// registry
// ==========================================================================

/// `clover registry`: id + name + version + distribution type, aligned.
pub async fn registry(args: RegistryArgs) -> u8 {
    let catalog = match fetch_registry().await {
        Ok(catalog) => catalog,
        Err(error) => {
            eprintln!("✗ {error}");
            return 1;
        }
    };

    let mut agents: Vec<&RegistryAgent> = catalog
        .agents
        .iter()
        .filter(|agent| !agent.id.trim().is_empty())
        .collect();
    agents.sort_by(|a, b| a.id.cmp(&b.id));

    if args.json {
        let entries: Vec<Value> = agents.iter().map(|agent| agent.to_json()).collect();
        println!(
            "{}",
            serde_json::to_string_pretty(&Value::Array(entries)).unwrap_or_default()
        );
        return 0;
    }

    let id_width = column_width("ID", agents.iter().map(|agent| agent.id.len()));
    let name_width = column_width("NAME", agents.iter().map(|agent| agent.name.len()));
    let version_width = column_width(
        "VERSION",
        agents
            .iter()
            .map(|agent| agent.version.as_deref().unwrap_or("-").len()),
    );
    println!(
        "{:<id_width$}  {:<name_width$}  {:<version_width$}  TYPE",
        "ID", "NAME", "VERSION"
    );
    for agent in agents {
        println!(
            "{:<id_width$}  {:<name_width$}  {:<version_width$}  {}",
            agent.id,
            agent.name,
            agent.version.as_deref().unwrap_or("-"),
            agent.distribution_type().unwrap_or("-")
        );
    }
    0
}

fn column_width(header: &str, lengths: impl Iterator<Item = usize>) -> usize {
    lengths.fold(header.len(), usize::max)
}

// ==========================================================================
// install
// ==========================================================================

/// `clover install <id>` (alias `i`) and `clover install --disk <path> [id]`:
/// the CLI equivalents of `Settings → Agents → Install` and
/// `Settings → Agents → Add from disk`, plus the job polling in `onAgentInstalled`.
pub async fn install(args: InstallArgs) -> u8 {
    let state_dir = clover_dir();

    // Same id validation the installer applies to its managed directory.
    // Derived disk ids only contain ASCII alphanumerics and dashes, so check
    // explicitly supplied ids before doing any network or disk work.
    if let Some(id) = args.agent_id.as_deref().map(str::trim)
        && install_dir(&state_dir, id).is_none()
    {
        eprintln!("✗ Invalid agent id: {id}");
        return 1;
    }

    let installed = read_acp_config(&state_dir).agents;
    let (config, distribution) = if let Some(path) = args.disk.as_deref() {
        match build_disk_config(&args, path, &installed) {
            Ok(config) => (config, None),
            Err(error) => {
                eprintln!("✗ {error}");
                return 1;
            }
        }
    } else {
        match build_registry_config(&args, &installed).await {
            Ok(result) => result,
            Err(error) => {
                eprintln!("✗ {error}");
                return 1;
            }
        }
    };

    let agent_id = config.id.clone();
    if install_dir(&state_dir, &agent_id).is_none() {
        eprintln!("✗ Invalid agent id: {agent_id}");
        return 1;
    }

    // No live agent registry in a short-lived CLI process, and no post-install
    // probe/connect: the CLI must not launch the agent it just installed.
    let registry = AgentRegistry::new(vec![], Arc::new(EventSink::default()));
    let installs = AgentInstaller::without_registration(state_dir, Arc::clone(&registry));
    let Some(job) = installs.start(config, distribution).await else {
        eprintln!("✗ No installable distribution for agent: {agent_id}");
        return 1;
    };

    eprintln!("→ installing {agent_id}: {}", job.command);
    let code = poll_job(&installs, &job.id, &agent_id).await;
    registry.destroy().await;
    let _ = std::io::stdout().flush();
    code
}

/// Mirrors `onAgentInstall` in settings.component.ts: a full AgentConfig plus
/// the registry distribution block. The installer derives `command`
/// (npx / uvx / binary path) and persists it to acp.json on success.
async fn build_registry_config(
    args: &InstallArgs,
    installed: &[AgentConfig],
) -> Result<(AgentConfig, Option<AgentDistribution>), String> {
    let agent_id = args.agent_id.as_deref().unwrap_or_default().trim().to_string();
    if !args.force && installed.iter().any(|agent| agent.id == agent_id) {
        return Err(format!(
            "Agent \"{agent_id}\" is already installed. Use --force to reinstall, or run `clover uninstall {agent_id}` first."
        ));
    }

    let catalog = fetch_registry().await?;
    let agent = catalog.find(&agent_id).cloned().ok_or_else(|| {
        format!("Unknown registry agent: {agent_id}. Run `clover registry` to see installable ids.")
    })?;
    if agent.distribution.is_none() {
        return Err(format!(
            "Agent \"{agent_id}\" has no installable distribution in the registry."
        ));
    }

    let config = AgentConfig {
        id: agent.id.clone(),
        name: agent.name.clone(),
        command: agent.id.clone(),
        description: agent.description.clone(),
        source: Some("registry".to_string()),
        version: agent.version.clone(),
        installed: Some(false),
        ..Default::default()
    };
    Ok((config, agent.distribution.clone()))
}

/// Mirrors `onDiskAgentConfirmed` + `AddAgentFromDiskDialogComponent.submit`:
/// derive id/name from the path, then let the installer's disk branch verify
/// the executable and persist the config synchronously.
fn build_disk_config(
    args: &InstallArgs,
    path: &str,
    installed: &[AgentConfig],
) -> Result<AgentConfig, String> {
    let command = path.trim().to_string();
    if command.is_empty() {
        return Err("--disk requires a path to an executable".to_string());
    }

    let id = match args
        .agent_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(explicit) => {
            if !args.force && installed.iter().any(|agent| agent.id == explicit) {
                return Err(format!(
                    "Agent \"{explicit}\" is already installed. Use --force to replace it, or run `clover uninstall {explicit}` first."
                ));
            }
            explicit.to_string()
        }
        None => {
            // Like the dialog's `existingIds` check: suffix -2, -3, ...
            let base = disk_agent_id(&command);
            let mut candidate = base.clone();
            let mut suffix = 2;
            while installed.iter().any(|agent| agent.id == candidate) {
                candidate = format!("{base}-{suffix}");
                suffix += 1;
            }
            candidate
        }
    };

    let name = args
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| file_name(&command).to_string());
    let description = args
        .description
        .as_deref()
        .map(str::to_string)
        .unwrap_or_else(|| "Agent added from disk".to_string());

    Ok(AgentConfig {
        id,
        name,
        command,
        args: Some(parse_disk_args(args.args.as_deref().unwrap_or_default())),
        env: Some(parse_disk_env(&args.env)),
        description: Some(description),
        source: Some("disk".to_string()),
        installed: Some(false),
        ..Default::default()
    })
}

fn file_name(command: &str) -> &str {
    command.rsplit(['/', '\\']).next().unwrap_or("agent")
}

/// Port of `sanitizeId` in add-agent-from-disk-dialog.component.ts.
fn disk_agent_id(command: &str) -> String {
    let name = file_name(command);
    let stem = match name.rfind('.') {
        Some(index) => &name[..index],
        None => name,
    };
    let mut cleaned = String::new();
    let mut previous_dash = true;
    for ch in stem.chars() {
        if ch.is_ascii_alphanumeric() {
            cleaned.push(ch.to_ascii_lowercase());
            previous_dash = false;
        } else if !previous_dash {
            cleaned.push('-');
            previous_dash = true;
        }
    }
    let id = cleaned.trim_matches('-');
    if id.is_empty() {
        "disk-agent".to_string()
    } else {
        id.to_string()
    }
}

/// Port of `parseArguments`: split on whitespace, double quotes keep a chunk
/// together and are stripped.
fn parse_disk_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut started = false;
    for ch in input.trim().chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                started = true;
            }
            ch if ch.is_whitespace() && !in_quotes => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            ch => {
                current.push(ch);
                started = true;
            }
        }
    }
    if started {
        args.push(current);
    }
    args
}

/// Port of `parseEnv`: `KEY=value` chunks split by commas or newlines; chunks
/// without a non-empty key and `=` are ignored (same as the dialog).
fn parse_disk_env(entries: &[String]) -> IndexMap<String, String> {
    let mut env = IndexMap::new();
    for entry in entries {
        for chunk in entry.split([',', '\n', '\r']) {
            let chunk = chunk.trim();
            let Some(eq) = chunk.find('=') else { continue };
            let key = chunk[..eq].trim();
            if key.is_empty() {
                continue;
            }
            env.insert(key.to_string(), chunk[eq + 1..].trim().to_string());
        }
    }
    env
}

/// Poll the background install job to a terminal state, echoing new step
/// output to stderr (stdout stays reserved for the result).
async fn poll_job(installs: &Arc<AgentInstaller>, job_id: &str, agent_id: &str) -> u8 {
    let started = Instant::now();
    let mut last_line: Option<String> = None;

    loop {
        let Some(job) = installs.get_job(job_id) else {
            eprintln!("✗ Install job disappeared: {job_id}");
            return 1;
        };

        let current = job
            .steps
            .iter()
            .find(|step| step.status == StepStatus::Running)
            .or_else(|| job.steps.last());
        if let Some(line) = current.and_then(|step| step.output.last())
            && Some(line) != last_line.as_ref()
        {
            eprintln!("  {line}");
            last_line = Some(line.clone());
        }

        match job.status {
            InstallStatus::Succeeded => {
                println!("✓ installed {agent_id}");
                return 0;
            }
            InstallStatus::Failed => {
                eprintln!(
                    "✗ Install failed for {agent_id}: {}",
                    job.error.unwrap_or_else(|| "unknown error".to_string())
                );
                return 1;
            }
            InstallStatus::Running => {}
        }

        if started.elapsed() > INSTALL_TIMEOUT {
            eprintln!("✗ Install timed out for {agent_id}");
            return 1;
        }

        // Ctrl-C aborts the spawned install task with the CLI process.
        tokio::select! {
            _ = tokio::time::sleep(POLL_INTERVAL) => {}
            _ = tokio::signal::ctrl_c() => {
                eprintln!("Interrupted.");
                return 130;
            }
        }
    }
}

// ==========================================================================
// uninstall
// ==========================================================================

/// `clover uninstall <id>`: the CLI equivalent of `uninstallAgent` in Settings.
pub async fn uninstall(args: UninstallArgs) -> u8 {
    let state_dir = clover_dir();
    let agent_id = args.agent_id.trim().to_string();
    let entry = read_acp_config(&state_dir)
        .agents
        .into_iter()
        .find(|agent| agent.id == agent_id);
    let Some(entry) = entry else {
        eprintln!("✗ Agent not found: {agent_id}. Run `clover agents` to see installed agents.");
        return 1;
    };

    // `uninstall_agent` drops the acp.json entry and kills/removes managed
    // artifacts under ~/.clover/agents/<id>. For disk agents (and npx/uvx
    // agents) there is nothing to delete on disk.
    match uninstall_agent(&state_dir, &entry).await {
        Ok(artifacts_removed) => {
            println!("✓ uninstalled {agent_id}");
            if !artifacts_removed {
                eprintln!("  (only the acp.json entry was removed; no files outside ~/.clover/agents were touched)");
            }
            0
        }
        Err(error) => {
            eprintln!("✗ Uninstall failed for {agent_id}: {error}");
            1
        }
    }
}

// ==========================================================================
// agents
// ==========================================================================

/// `clover agents`: read `~/.clover/acp.json` (registry + disk agents).
pub fn list(args: ListArgs) -> u8 {
    let mut agents = read_acp_config(&clover_dir()).agents;
    agents.sort_by(|a, b| a.id.cmp(&b.id));

    if args.json {
        let entries = serde_json::to_value(&agents).unwrap_or_else(|_| json!([]));
        println!("{}", serde_json::to_string_pretty(&entries).unwrap_or_default());
        return 0;
    }

    if !args.long {
        for agent in &agents {
            println!("{}", agent.id);
        }
        return 0;
    }

    let id_width = column_width("ID", agents.iter().map(|agent| agent.id.len()));
    let name_width = column_width("NAME", agents.iter().map(|agent| agent.name.len()));
    let version_width = column_width(
        "VERSION",
        agents
            .iter()
            .map(|agent| agent.version.as_deref().unwrap_or("-").len()),
    );
    let source_width = column_width(
        "SOURCE",
        agents
            .iter()
            .map(|agent| agent.source.as_deref().unwrap_or("-").len()),
    );
    println!(
        "{:<id_width$}  {:<name_width$}  {:<version_width$}  {:<source_width$}  COMMAND",
        "ID", "NAME", "VERSION", "SOURCE"
    );
    for agent in agents {
        println!(
            "{:<id_width$}  {:<name_width$}  {:<version_width$}  {:<source_width$}  {}",
            agent.id,
            agent.name,
            agent.version.as_deref().unwrap_or("-"),
            agent.source.as_deref().unwrap_or("-"),
            agent.command
        );
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn column_widths_include_the_header() {
        assert_eq!(column_width("ID", ["a", "longer-id"].iter().map(|v| v.len())), 9);
        assert_eq!(column_width("NAME", std::iter::empty()), 4);
    }

    fn install_args(disk: Option<&str>, agent_id: Option<&str>) -> InstallArgs {
        InstallArgs {
            agent_id: agent_id.map(str::to_string),
            disk: disk.map(str::to_string),
            name: None,
            args: None,
            env: vec![],
            description: None,
            force: false,
        }
    }

    #[test]
    fn disk_id_matches_the_dialog_sanitizer() {
        assert_eq!(disk_agent_id("C:\\tools\\My Agent.exe"), "my-agent");
        assert_eq!(disk_agent_id("/usr/local/bin/codex_acp"), "codex-acp");
        assert_eq!(disk_agent_id("agent"), "agent");
        assert_eq!(disk_agent_id(".bashrc"), "disk-agent");
    }

    #[test]
    fn disk_args_keep_quoted_chunks_together() {
        assert_eq!(
            parse_disk_args("--acp \"--flag a\" --verbose"),
            vec!["--acp".to_string(), "--flag a".to_string(), "--verbose".to_string()]
        );
        assert!(parse_disk_args("  ").is_empty());
    }

    #[test]
    fn disk_env_parses_repeated_entries_and_ignores_bad_chunks() {
        let entries = vec![
            "A=1, B=two=three".to_string(),
            "bad".to_string(),
            "C=3".to_string(),
        ];
        let env = parse_disk_env(&entries);
        assert_eq!(env.len(), 3);
        assert_eq!(env.get("A").map(String::as_str), Some("1"));
        assert_eq!(env.get("B").map(String::as_str), Some("two=three"));
        assert_eq!(env.get("C").map(String::as_str), Some("3"));
    }

    #[test]
    fn disk_config_uses_the_dialog_defaults() {
        let mut args = install_args(Some("C:\\tools\\My Agent.exe"), None);
        args.args = Some("--acp \"--flag a\"".to_string());
        args.env = vec!["TOKEN=abc".to_string()];
        let config = build_disk_config(&args, args.disk.as_deref().unwrap(), &[]).unwrap();
        assert_eq!(config.id, "my-agent");
        assert_eq!(config.name, "My Agent.exe");
        assert_eq!(config.command, "C:\\tools\\My Agent.exe");
        assert_eq!(config.args_vec(), vec!["--acp".to_string(), "--flag a".to_string()]);
        assert_eq!(config.env.as_ref().unwrap().get("TOKEN").map(String::as_str), Some("abc"));
        assert_eq!(config.description.as_deref(), Some("Agent added from disk"));
        assert_eq!(config.source.as_deref(), Some("disk"));
        assert_eq!(config.installed, Some(false));
        assert!(config.version.is_none());
    }

    #[test]
    fn derived_disk_id_gets_a_unique_suffix() {
        let installed = vec![
            AgentConfig { id: "my-agent".into(), ..Default::default() },
            AgentConfig { id: "my-agent-2".into(), ..Default::default() },
        ];
        let args = install_args(Some("/bin/My Agent.exe"), None);
        let config = build_disk_config(&args, args.disk.as_deref().unwrap(), &installed).unwrap();
        assert_eq!(config.id, "my-agent-3");
    }

    #[test]
    fn explicit_disk_id_requires_force_when_taken() {
        let installed = vec![AgentConfig { id: "local".into(), ..Default::default() }];
        let mut args = install_args(Some("/bin/agent"), Some("local"));
        let error = build_disk_config(&args, args.disk.as_deref().unwrap(), &installed).unwrap_err();
        assert!(error.contains("already installed"), "{error}");
        args.force = true;
        assert_eq!(
            build_disk_config(&args, args.disk.as_deref().unwrap(), &installed)
                .unwrap()
                .id,
            "local"
        );
    }
}
