//! Build helper for the `web-ui` feature.
//!
//! `rust-embed` reads `web/` at compile time, so the folder must exist even in
//! a fresh checkout that has never run `stage-web.mjs`. Two things happen here:
//!
//! 1. create `web/` when it is missing, so `cargo build --features web-ui`
//!    never fails just because nothing was staged yet;
//! 2. when a production Angular build exists at
//!    `packages/assistant/dist/clover/browser`, stage it into `web/` so a plain
//!    `cargo build` produces a CLI that actually serves the UI.
//!
//! `scripts/stage-web.mjs` remains the explicit path for the npm packages: it
//! also strips source maps and accepts an alternative source directory. With no
//! source build and nothing staged, the runtime serves a short "not embedded"
//! page instead of an empty 404.

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    println!("cargo:rerun-if-changed=build.rs");

    if env::var_os("CARGO_FEATURE_WEB_UI").is_none() {
        return;
    }

    let manifest_dir = PathBuf::from(
        env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set by cargo"),
    );
    let web = manifest_dir.join("web");
    if let Err(error) = fs::create_dir_all(&web) {
        println!("cargo:warning=could not create {}: {error}", web.display());
    }
    println!("cargo:rerun-if-changed={}", web.display());

    stage_web(&manifest_dir, &web);
}

/// Copy `packages/assistant/dist/clover/browser` into `web/` when the staged
/// copy is not there yet. Never clobbers an explicit `stage-web.mjs` run.
fn stage_web(manifest_dir: &Path, web: &Path) {
    let source = manifest_dir.join("../../packages/assistant/dist/clover/browser");
    if web.join("index.html").is_file() || !source.join("index.html").is_file() {
        return;
    }

    println!(
        "cargo:warning=staging the web UI from {} into {}",
        source.display(),
        web.display()
    );
    println!("cargo:rerun-if-changed={}", source.display());

    if let Err(error) = fs::remove_dir_all(web).or_else(|error| {
        // A missing directory is fine; anything else is reported below.
        if error.kind() == std::io::ErrorKind::NotFound {
            Ok(())
        } else {
            Err(error)
        }
    }) {
        println!("cargo:warning=could not clear {}: {error}", web.display());
        return;
    }

    if let Err(error) = copy_dir(&source, web) {
        println!("cargo:warning=could not stage the web UI: {error}");
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let path = entry.path();
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&path, &target)?;
        } else if path.extension().is_none_or(|ext| ext != "map") {
            fs::copy(&path, &target)?;
        }
    }
    Ok(())
}
