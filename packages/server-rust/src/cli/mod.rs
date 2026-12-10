//! `clover` CLI.
//!
//! Command surface matches the TypeScript CLI:
//!
//! ```text
//! clover                          # same as `clover serve`
//! clover [options]                # -h / -v / -p, plus --readonly / --static-dir
//! clover run <prompt> [options]    # one task, no HTTP server
//! clover serve [options]          # start the local server
//! ```
//!
//! The serve options are accepted in both positions: bare `clover --readonly`
//! behaves exactly like `clover serve --readonly`, mirroring "no arguments is
//! `serve`". Run options stay scoped to `run`.
//!
//! Exit codes: `0` success, `1` usage/ACP error, `130` interrupted.

mod run;
mod serve;

use std::process::ExitCode;

use clap::{ArgAction, Parser};

use crate::logging::{self, ConsoleTarget};

#[derive(Debug, Parser)]
#[command(
    name = "clover",
    bin_name = "clover",
    version,
    about = "Clover local agent server",
    disable_version_flag = true,
    disable_help_subcommand = true
)]
struct Cli {
    /// Set the server port (default 4200)
    #[arg(short = 'p', long, value_name = "N", global = true)]
    port: Option<u16>,

    /// Serve options, also accepted without the `serve` subcommand
    #[command(flatten)]
    serve: serve::ServeArgs,

    /// Print the clover version
    #[arg(short = 'v', long, action = ArgAction::Version)]
    version: Option<bool>,

    #[command(subcommand)]
    command: Option<Subcommand>,
}

#[derive(Debug, clap::Subcommand)]
enum Subcommand {
    /// Run one task with an installed agent, then exit
    Run(run::RunArgs),
    /// Start the local server (same as no arguments)
    Serve(serve::ServeArgs),
}

/// Parse `argv` and dispatch. Returns the process exit code.
pub async fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(error) => return handle_parse_error(error),
    };

    match cli.command {
        Some(Subcommand::Run(args)) => {
            let _guard = logging::init(ConsoleTarget::Stderr);
            ExitCode::from(run::execute(args).await)
        }
        Some(Subcommand::Serve(args)) => {
            let _guard = logging::init(ConsoleTarget::Stdout);
            serve::execute(args.merged(cli.serve), cli.port).await
        }
        None => {
            let _guard = logging::init(ConsoleTarget::Stdout);
            serve::execute(cli.serve, cli.port).await
        }
    }
}

/// clap exits with 2 on unknown subcommands; the TS CLI used 1 and printed the
/// available commands, so keep that behaviour.
fn handle_parse_error(error: clap::Error) -> ExitCode {
    use clap::error::{ContextKind, ErrorKind};

    match error.kind() {
        // The TS CLI printed the available commands and exited 1; clap's
        // default wording/exit code (2) would be a visible change.
        ErrorKind::InvalidSubcommand => {
            let value = error
                .get(ContextKind::InvalidSubcommand)
                .map(|v| v.to_string())
                .unwrap_or_default();
            eprintln!("Unknown command: {value}");
            eprintln!("Available commands: run, serve");
            ExitCode::from(1)
        }
        ErrorKind::UnknownArgument => {
            let _ = error.print();
            ExitCode::from(1)
        }
        _ => {
            let _ = error.print();
            ExitCode::from(0)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    fn parse(argv: &[&str]) -> Cli {
        Cli::try_parse_from(argv).unwrap_or_else(|error| panic!("{error}"))
    }

    #[test]
    fn serve_options_are_accepted_without_the_subcommand() {
        let cli = parse(&["clover", "--readonly", "-p", "4321"]);
        assert!(cli.command.is_none());
        assert!(cli.serve.readonly);
        assert_eq!(cli.port, Some(4321));
    }

    #[test]
    fn serve_options_are_still_accepted_after_the_subcommand() {
        let cli = parse(&[
            "clover",
            "serve",
            "--readonly",
            "--static-dir",
            "web",
            "-p",
            "4321",
        ]);
        assert_eq!(cli.port, Some(4321));
        match cli.command {
            Some(Subcommand::Serve(args)) => {
                assert!(args.readonly);
                assert_eq!(args.static_dir, Some(PathBuf::from("web")));
            }
            other => panic!("expected serve, got {other:?}"),
        }
    }

    #[test]
    fn serve_options_before_the_subcommand_are_merged() {
        let cli = parse(&[
            "clover",
            "--readonly",
            "--static-dir",
            "outer",
            "serve",
            "--static-dir",
            "inner",
        ]);
        let Some(Subcommand::Serve(args)) = cli.command else {
            panic!("expected serve");
        };
        let merged = args.merged(cli.serve);
        assert!(merged.readonly);
        assert_eq!(merged.static_dir, Some(PathBuf::from("inner")));
    }

    #[test]
    fn run_options_stay_scoped_to_run() {
        let cli = parse(&[
            "clover", "run", "--root", ".", "--json", "--approve", "hello", "world",
        ]);
        match cli.command {
            Some(Subcommand::Run(args)) => {
                assert_eq!(args.root.as_deref(), Some("."));
                assert!(args.json);
                assert!(args.approve);
                assert_eq!(args.prompt_text(), "hello world");
            }
            other => panic!("expected run, got {other:?}"),
        }
        assert!(Cli::try_parse_from(["clover", "run", "--readonly", "hi"]).is_err());
    }
}
