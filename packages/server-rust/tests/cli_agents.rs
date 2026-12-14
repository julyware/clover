//! CLI agent-management tests (`registry` / `install` / `uninstall` /
//! `agents`).
//!
//! Spawns the real `clover` binary with an isolated `CLOVER_STATE_DIR` and a
//! local HTTP fixture for the registry catalog + installer archive, so the
//! tests never touch the developer's `~/.clover` or the public CDN.

use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;

use clover_server::acp::install::binary_platform_target;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct TestHome {
    path: PathBuf,
    registry_url: Option<String>,
}

impl TestHome {
    fn new() -> Self {
        let path = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("clover-cli-agents-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(path.join(".clover")).expect("create temp home");
        Self {
            path,
            registry_url: None,
        }
    }

    fn state_dir(&self) -> PathBuf {
        self.path.join(".clover")
    }

    fn use_registry(&mut self, base: &str) {
        self.registry_url = Some(format!("{base}/registry.json"));
    }

    fn write_acp_config(&self, agents: Value) {
        std::fs::write(
            self.state_dir().join("acp.json"),
            serde_json::to_string_pretty(&json!({ "version": "1.0.0", "agents": agents }))
                .expect("json"),
        )
        .expect("write acp.json");
    }

    fn acp_config(&self) -> Value {
        let raw = std::fs::read_to_string(self.state_dir().join("acp.json")).unwrap_or_default();
        serde_json::from_str(&raw).unwrap_or(Value::Null)
    }
}

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Serves `/registry.json` and `/agent.zip` from memory.
struct FixtureServer {
    base: String,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for FixtureServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn serve_fixture(catalog_template: &str, archive: Vec<u8>) -> FixtureServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind fixture");
    let base = format!("http://{}", listener.local_addr().expect("fixture addr"));
    let catalog = catalog_template.replace("__BASE__", &base).into_bytes();

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let catalog = catalog.clone();
            let archive = archive.clone();
            tokio::spawn(async move {
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 1024];
                loop {
                    match socket.read(&mut chunk).await {
                        Ok(0) => break,
                        Ok(read) => {
                            buffer.extend_from_slice(&chunk[..read]);
                            if buffer.windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => return,
                    }
                }
                let request = String::from_utf8_lossy(&buffer).to_string();
                let body = if request.starts_with("GET /registry.json") {
                    catalog
                } else {
                    archive
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(&body).await;
                let _ = socket.shutdown().await;
            });
        }
    });

    FixtureServer { base, handle }
}

fn catalog_template() -> String {
    serde_json::to_string(&json!({
        "version": "1.0.0",
        "agents": [
            {
                "id": "zip-agent",
                "name": "Zip Agent",
                "version": "1.2.3",
                "description": "Local fixture agent",
                "distribution": { "binary": { (binary_platform_target()): {
                    "archive": "__BASE__/agent.zip",
                    "cmd": "./fake-agent",
                    "args": ["--acp"]
                } } }
            },
            { "id": "uvx-agent", "name": "Uvx Agent", "version": "2.0.0",
              "distribution": { "uvx": { "package": "fake-package" } } },
            { "id": "npx-agent", "name": "Npx Agent", "version": "4.0.0",
              "distribution": { "npx": { "package": "fake-package" } } },
            { "id": "no-dist", "name": "No Distribution", "version": "3.0.0" }
        ]
    }))
    .expect("catalog json")
}

fn zip_archive() -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let options = zip::write::SimpleFileOptions::default();
    writer.start_file("fake-agent", options).expect("zip entry");
    std::io::Write::write_all(&mut writer, b"fake agent binary\n").expect("zip write");
    writer.finish().expect("zip finish").into_inner()
}

async fn clover(home: &TestHome, args: &[&str]) -> Output {
    clover_with(home, args, &[]).await
}

async fn clover_with(home: &TestHome, args: &[&str], extra_env: &[(&str, &str)]) -> Output {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_clover"));
    command
        .args(args)
        .env("CLOVER_STATE_DIR", home.state_dir())
        .env("CLOVER_HOME_DIR", &home.path)
        .env("CLOVER_LOG_TO_FILE", "false")
        .env("RUST_LOG", "warn")
        .current_dir(&home.path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(url) = &home.registry_url {
        command.env("CLOVER_REGISTRY_URL", url);
    }
    for &(key, value) in extra_env {
        command.env(key, value);
    }
    tokio::time::timeout(Duration::from_secs(120), command.output())
        .await
        .unwrap_or_else(|_| panic!("clover {args:?} did not finish"))
        .expect("run clover")
}

fn stdout_text(output: &Output) -> String {
    String::from_utf8_lossy(&output.stdout).to_string()
}

fn stderr_text(output: &Output) -> String {
    String::from_utf8_lossy(&output.stderr).to_string()
}

#[tokio::test]
async fn registry_prints_aligned_columns_including_distribution_type() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);

    let output = clover(&home, &["registry"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    let text = stdout_text(&output);
    // Sorted by id; every column starts at the same offset as its header.
    let expected = vec![
        format!("{:<9}  {:<15}  {:<7}  {}", "ID", "NAME", "VERSION", "TYPE"),
        format!("{:<9}  {:<15}  {:<7}  {}", "no-dist", "No Distribution", "3.0.0", "-"),
        format!("{:<9}  {:<15}  {:<7}  {}", "npx-agent", "Npx Agent", "4.0.0", "npx"),
        format!("{:<9}  {:<15}  {:<7}  {}", "uvx-agent", "Uvx Agent", "2.0.0", "uvx"),
        format!("{:<9}  {:<15}  {:<7}  {}", "zip-agent", "Zip Agent", "1.2.3", "binary"),
    ];
    assert_eq!(text.lines().map(str::to_string).collect::<Vec<_>>(), expected, "{text}");
}

#[tokio::test]
async fn registry_json_mode_returns_ids_and_distribution_types() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);

    let output = clover(&home, &["registry", "--json"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    let value: Value = serde_json::from_str(&stdout_text(&output)).expect("valid json");
    let agents = value.as_array().expect("array");
    assert_eq!(agents.len(), 4);
    assert_eq!(agents[3]["id"], "zip-agent");
    assert_eq!(agents[3]["name"], "Zip Agent");
    assert_eq!(agents[3]["version"], "1.2.3");
    assert_eq!(agents[3]["distributionType"], "binary");
    assert_eq!(agents[1]["distributionType"], "npx");
    assert_eq!(agents[2]["distributionType"], "uvx");
    assert!(agents[0].get("distributionType").is_none());
}

#[tokio::test]
async fn agents_includes_registry_and_disk_agents() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);
    home.write_acp_config(json!([
        { "id": "codex-acp", "name": "Codex", "command": "npx",
          "args": ["-y", "@zed-industries/codex-acp"], "source": "registry",
          "version": "1.0.0", "installed": true },
        { "id": "local", "name": "Local Agent", "command": "/tmp/my-agent",
          "source": "disk", "installed": true }
    ]));

    let output = clover(&home, &["agents"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert_eq!(stdout_text(&output), "codex-acp\nlocal\n");

    let output = clover(&home, &["agents", "--long"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    let text = stdout_text(&output);
    assert!(text.contains("SOURCE") && text.contains("COMMAND"), "{text}");
    assert!(text.lines().any(|line| line.contains("disk") && line.contains("/tmp/my-agent")), "{text}");
    assert!(text.lines().any(|line| line.contains("registry") && line.contains("1.0.0")), "{text}");

    let output = clover(&home, &["agents", "--json"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    let value: Value = serde_json::from_str(&stdout_text(&output)).expect("valid json");
    assert_eq!(value.as_array().expect("array").len(), 2);
    assert_eq!(value[1]["source"], "disk");
}

#[tokio::test]
async fn install_then_uninstall_round_trip_and_readonly_is_ignored() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);

    // Decision (2): CLOVER_READONLY only constrains `serve`, not these
    // explicitly requested write commands.
    let output = clover_with(
        &home,
        &["i", "zip-agent"],
        &[("CLOVER_READONLY", "true")],
    )
    .await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert!(stdout_text(&output).contains("✓ installed zip-agent"));

    let config = home.acp_config();
    let agents = config["agents"].as_array().expect("agents");
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["id"], "zip-agent");
    assert_eq!(agents[0]["source"], "registry");
    assert_eq!(agents[0]["version"], "1.2.3");
    assert_eq!(agents[0]["installed"].as_bool(), Some(true));
    let install_dir = home.state_dir().join("agents").join("zip-agent");
    assert!(install_dir.join("fake-agent").exists(), "archive was not extracted");

    let output = clover(&home, &["agents"]).await;
    assert_eq!(stdout_text(&output), "zip-agent\n");

    let output = clover_with(
        &home,
        &["uninstall", "zip-agent"],
        &[("CLOVER_READONLY", "true")],
    )
    .await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert!(stdout_text(&output).contains("✓ uninstalled zip-agent"));
    assert!(home.acp_config()["agents"].as_array().expect("agents").is_empty());
    assert!(!install_dir.exists(), "managed artifacts were not removed");
}

#[tokio::test]
async fn install_rejects_unknown_duplicate_and_invalid_ids() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);

    let output = clover(&home, &["install"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("ID"), "{}", stderr_text(&output));

    let output = clover(&home, &["uninstall"]).await;
    assert_eq!(output.status.code(), Some(1));

    let output = clover(&home, &["install", "not-in-registry"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("Unknown registry agent: not-in-registry"));

    let output = clover(&home, &["install", "no-dist"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("no installable distribution"));

    let output = clover(&home, &["install", "../evil"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("Invalid agent id"));

    // A failed install must not leave an acp.json entry behind.
    assert_eq!(home.acp_config(), Value::Null);

    home.write_acp_config(json!([
        { "id": "zip-agent", "name": "Zip Agent", "command": "npx", "source": "registry" }
    ]));
    let output = clover(&home, &["install", "zip-agent"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("already installed"));
}

#[tokio::test]
async fn uninstall_reports_unknown_agents() {
    let mut home = TestHome::new();
    let server = serve_fixture(&catalog_template(), zip_archive()).await;
    home.use_registry(&server.base);

    let output = clover(&home, &["uninstall", "ghost"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("Agent not found: ghost"));
}

#[tokio::test]
async fn disk_add_then_list_then_uninstall_round_trip() {
    let home = TestHome::new();
    let executable = home.path.join("My Agent.exe");
    std::fs::write(&executable, b"fake agent").expect("seed executable");
    let path = executable.to_string_lossy().to_string();

    // Point the catalog at an unreachable URL: --disk must stay fully offline.
    let output = clover_with(
        &home,
        &[
            "install", "--disk", &path, "--name", "Local Agent",
            "--args", "--acp \"--flag a\"", "--env", "TOKEN=abc", "--env", "MODE=fast",
            "--description", "mine",
        ],
        &[("CLOVER_REGISTRY_URL", "http://127.0.0.1:1/nope.json")],
    )
    .await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert!(stdout_text(&output).contains("✓ installed my-agent"), "{}", stdout_text(&output));

    let config = home.acp_config();
    let agents = config["agents"].as_array().expect("agents");
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0]["id"], "my-agent");
    assert_eq!(agents[0]["name"], "Local Agent");
    assert_eq!(agents[0]["source"], "disk");
    assert_eq!(agents[0]["command"].as_str(), Some(path.as_str()));
    assert_eq!(agents[0]["args"], json!(["--acp", "--flag a"]));
    assert_eq!(agents[0]["env"], json!({ "TOKEN": "abc", "MODE": "fast" }));
    assert_eq!(agents[0]["description"], "mine");
    assert_eq!(agents[0]["installed"], true);
    assert!(agents[0]["installedAt"].as_str().is_some(), "{}", agents[0]);

    let output = clover(&home, &["agents"]).await;
    assert_eq!(stdout_text(&output), "my-agent\n");
    let output = clover(&home, &["agents", "--long"]).await;
    assert!(
        stdout_text(&output).lines().any(|line| line.contains("disk") && line.contains("my-agent")),
        "{}",
        stdout_text(&output)
    );

    let output = clover(&home, &["uninstall", "my-agent"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert!(home.acp_config()["agents"].as_array().expect("agents").is_empty());
    assert!(Path::new(&executable).exists(), "user executable must be untouched");
    assert!(stderr_text(&output).contains("only the acp.json entry was removed"));
}

#[tokio::test]
async fn disk_add_derives_unique_ids_and_requires_force_for_explicit_id() {
    let home = TestHome::new();
    let executable = home.path.join("agent");
    std::fs::write(&executable, b"x").expect("seed executable");
    let path = executable.to_string_lossy().to_string();

    for expected in ["agent", "agent-2", "agent-3"] {
        let output = clover(&home, &["install", "-d", &path]).await;
        assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
        assert!(
            stdout_text(&output).contains(&format!("✓ installed {expected}")),
            "{}",
            stdout_text(&output)
        );
    }
    assert_eq!(home.acp_config()["agents"].as_array().expect("agents").len(), 3);

    let output = clover(&home, &["install", "agent", "--disk", &path]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("already installed"), "{}", stderr_text(&output));

    let output = clover(&home, &["i", "agent", "-d", &path, "--force"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert_eq!(home.acp_config()["agents"].as_array().expect("agents").len(), 3);
}

#[tokio::test]
async fn disk_add_rejects_missing_executable_and_registry_only_flags() {
    let home = TestHome::new();
    let missing = home.path.join("missing.exe");
    let output = clover(&home, &["install", "--disk", missing.to_str().unwrap()]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("Executable not found"), "{}", stderr_text(&output));
    assert_eq!(home.acp_config(), Value::Null);

    let output = clover(&home, &["install", "codex-acp", "--name", "X"]).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(stderr_text(&output).contains("--disk"), "{}", stderr_text(&output));
}

#[tokio::test]
async fn disk_agents_are_uninstalled_without_deleting_user_files() {
    let mut home = TestHome::new();
    let executable = home.path.join("my-agent");
    std::fs::write(&executable, b"#!/bin/sh\n").expect("seed executable");
    home.write_acp_config(json!([
        { "id": "local", "name": "Local Agent",
          "command": executable.to_string_lossy(), "source": "disk", "installed": true }
    ]));

    let output = clover(&home, &["uninstall", "local"]).await;
    assert_eq!(output.status.code(), Some(0), "{}", stderr_text(&output));
    assert!(home.acp_config()["agents"].as_array().expect("agents").is_empty());
    assert!(Path::new(&executable).exists(), "user executable must be untouched");
    assert!(stderr_text(&output).contains("only the acp.json entry was removed"));
}
