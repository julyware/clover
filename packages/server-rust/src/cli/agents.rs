//! Agent management commands:
//!
//! ```text
//! clover registry              # list the ACP registry (id / name / version / type)
//! clover install | i <id>      # install a registry agent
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
use serde_json::{json, Value};

use crate::acp::install::{install_dir, uninstall_agent, AgentInstaller, InstallStatus, StepStatus};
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
    /// Agent id as printed by `clover registry`
    #[arg(value_name = "ID")]
    pub agent_id: String,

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

/// `clover install <id>` (alias `i`): the CLI equivalent of
/// `Settings → Agents → Install` + the job polling in `onAgentInstalled`.
pub async fn install(args: InstallArgs) -> u8 {
    let state_dir = clover_dir();
    let agent_id = args.agent_id.trim().to_string();

    // Same id validation the installer applies to the managed directory.
    if install_dir(&state_dir, &agent_id).is_none() {
        eprintln!("✗ Invalid agent id: {agent_id}");
        return 1;
    }

    let installed = read_acp_config(&state_dir).agents;
    if !args.force && installed.iter().any(|agent| agent.id == agent_id) {
        eprintln!(
            "✗ Agent \"{agent_id}\" is already installed. Use --force to reinstall, or run `clover uninstall {agent_id}` first."
        );
        return 1;
    }

    let catalog = match fetch_registry().await {
        Ok(catalog) => catalog,
        Err(error) => {
            eprintln!("✗ {error}");
            return 1;
        }
    };
    let Some(agent) = catalog.find(&agent_id).cloned() else {
        eprintln!("✗ Unknown registry agent: {agent_id}. Run `clover registry` to see installable ids.");
        return 1;
    };
    if agent.distribution.is_none() {
        eprintln!("✗ Agent \"{agent_id}\" has no installable distribution in the registry.");
        return 1;
    }

    // Mirrors `onAgentInstall` in settings.component.ts: a full AgentConfig
    // plus the registry distribution block. The installer derives `command`
    // (npx / uvx / binary path) and persists it to acp.json on success.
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

    // No live agent registry in a short-lived CLI process, and no post-install
    // probe/connect: the CLI must not launch the agent it just installed.
    let registry = AgentRegistry::new(vec![], Arc::new(EventSink::default()));
    let installs = AgentInstaller::without_registration(state_dir, Arc::clone(&registry));
    let Some(job) = installs.start(config, agent.distribution.clone()).await else {
        eprintln!("✗ No installable distribution for agent: {agent_id}");
        return 1;
    };

    eprintln!("→ installing {agent_id}: {}", job.command);
    let code = poll_job(&installs, &job.id, &agent_id).await;
    registry.destroy().await;
    let _ = std::io::stdout().flush();
    code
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
}
