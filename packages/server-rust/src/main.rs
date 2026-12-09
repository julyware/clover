// The CLI is a console program: it must keep printing to the terminal it was
// started from (`--version`, `--help`, `run` output, logs). Unlike the desktop
// shell, it must not set `windows_subsystem = "windows"` — a GUI subsystem
// binary owns no console, so every write to stdout/stderr is silently dropped.

use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    clover_server::cli::main().await
}