//! Filesystem service.
//!
//! Port of `packages/server/src/local/file-service.ts`. Every action returns
//! the `{ type: "file-service", success, data | message }` envelope, and the
//! HTTP layer answers `200` even for failures — exactly like the TS version
//! (only a missing `path` yields `400`).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::local::resolve::normalize;

/// Actions rejected while the server runs in read-only mode.
const WRITE_ACTIONS: [&str; 5] = [
    "writeFile",
    "deleteFile",
    "createFile",
    "createDir",
    "rename",
];

/// How long a single Windows drive probe may take.
const DRIVE_PROBE_TIMEOUT: Duration = Duration::from_millis(1000);

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRequest {
    pub action: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub new_name: Option<String>,
    #[serde(default)]
    pub depth: Option<i64>,
    #[serde(default)]
    pub ignore: Option<Vec<String>>,
    #[serde(default)]
    pub show_hidden: Option<bool>,
    #[serde(default)]
    pub search: Option<SearchOptions>,
    #[serde(default)]
    pub request_id: Option<String>,
}

/// Options for the `search` file action.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchOptions {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub max_results: Option<usize>,
    #[serde(default)]
    pub max_file_size: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct FileResponse {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub success: bool,
    #[serde(rename = "requestId", skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl FileResponse {
    fn ok(data: Value) -> Self {
        Self {
            kind: "file-service",
            success: true,
            request_id: None,
            data: Some(data),
            message: None,
        }
    }

    fn failed(message: impl Into<String>) -> Self {
        Self {
            kind: "file-service",
            success: false,
            request_id: None,
            data: None,
            message: Some(message.into()),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct FileService {
    readonly: bool,
}

impl FileService {
    pub fn new(readonly: bool) -> Self {
        Self { readonly }
    }

    pub fn readonly(&self) -> bool {
        self.readonly
    }

    /// Never fails: errors travel inside the envelope, like the TS version.
    pub async fn handle(&self, request: FileRequest) -> FileResponse {
        let request_id = request.request_id.clone();
        let mut response = match self.execute(&request).await {
            Ok(data) => FileResponse::ok(data),
            Err(error) => FileResponse::failed(error.to_string()),
        };
        response.request_id = request_id;
        response
    }

    async fn execute(&self, request: &FileRequest) -> anyhow::Result<Value> {
        let action = request.action.as_str();

        if self.readonly && WRITE_ACTIONS.contains(&action) {
            anyhow::bail!("Server is running in read-only mode");
        }

        let path = request.path.as_str();
        match action {
            "listDir" => self.list_dir(path).await,
            "readFile" => self.read_file(path).await,
            "writeFile" => {
                self.write_file(path, request.content.as_deref().unwrap_or(""))
                    .await
            }
            "deleteFile" => self.delete_file(path).await,
            "createFile" => self.create_file(path).await,
            "createDir" => self.create_dir(path).await,
            "rename" => {
                let new_name = request
                    .new_name
                    .as_deref()
                    .filter(|value| !value.is_empty())
                    .ok_or_else(|| anyhow::anyhow!("newName is required for rename"))?;
                self.rename(path, new_name).await
            }
            "stat" => self.stat(path).await,
            "exists" => Ok(json!({ "exists": self.exists(path).await })),
            "scan" => {
                let depth = request.depth.unwrap_or(1);
                let ignore = request.ignore.clone().unwrap_or_default();
                let show_hidden = request.show_hidden.unwrap_or(false);
                Self::scan(path, depth, ignore, show_hidden).await
            }
            "search" => {
                let options = request.search.clone().unwrap_or_default();
                self.search(path, options).await
            }
            "roots" => Self::roots().await,
            "openInFileExplorer" => self.open_in_file_explorer(path).await,
            other => anyhow::bail!("Unknown action: {other}"),
        }
    }

    // ------------------------------------------------------------------
    // Read operations
    // ------------------------------------------------------------------

    async fn list_dir(&self, dir_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(dir_path)?);
        let mut items = Vec::new();

        // `readdir` on a file reports ENOTDIR, on a missing path ENOENT; the
        // Windows OS messages differ, so name the operations like Node does.
        match tokio::fs::metadata(&resolved).await {
            Ok(metadata) if !metadata.is_dir() => {
                anyhow::bail!(
                    "ENOTDIR: not a directory, scandir '{}'",
                    resolved.display()
                );
            }
            Ok(_) => {}
            Err(error) => return Err(node_fs_error("scandir", &resolved, &error)),
        }

        let mut entries = tokio::fs::read_dir(&resolved)
            .await
            .map_err(|error| node_fs_error("scandir", &resolved, &error))?;
        while let Some(entry) = entries
            .next_entry()
            .await
            .map_err(|error| node_fs_error("scandir", &resolved, &error))?
        {
            let name = entry.file_name().to_string_lossy().to_string();
            let full_path = resolved.join(&name);
            let metadata = tokio::fs::metadata(&full_path).await.ok();

            items.push(json!({
                "name": name,
                "kind": if metadata.as_ref().is_some_and(|m| m.is_dir()) { "directory" } else { "file" },
                "size": metadata.as_ref().map(|m| m.len()).unwrap_or(0),
                "mtime": metadata
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .map(iso_millis),
            }));
        }

        items.sort_by(compare_entries);
        Ok(Value::Array(items))
    }

    async fn read_file(&self, file_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        let metadata = tokio::fs::metadata(&resolved)
            .await
            .map_err(|error| node_fs_error("open", &resolved, &error))?;
        if metadata.is_dir() {
            // Node's `fs.readFile` on a directory fails with EISDIR.
            anyhow::bail!("EISDIR: illegal operation on a directory, read");
        }
        let bytes = tokio::fs::read(&resolved)
            .await
            .map_err(|error| node_fs_error("open", &resolved, &error))?;
        Ok(json!({
            "content": String::from_utf8_lossy(&bytes),
            "size": metadata.len(),
            "contentType": "text/plain",
        }))
    }

    /// Full-text search under a directory.
    ///
    /// The walk runs on a blocking thread: directory traversal plus reading
    /// every candidate file is CPU / IO bound and would otherwise stall the
    /// async runtime.
    async fn search(&self, dir_path: &str, options: SearchOptions) -> anyhow::Result<Value> {
        if options.query.trim().is_empty() {
            return Ok(json!({
                "files": [],
                "truncated": false,
                "scannedFiles": 0,
                "matchCount": 0,
            }));
        }

        let resolved = normalize(&std::path::absolute(dir_path)?);
        let metadata = tokio::fs::metadata(&resolved)
            .await
            .map_err(|error| node_fs_error("open", &resolved, &error))?;
        if !metadata.is_dir() {
            anyhow::bail!("ENOTDIR: not a directory, search '{}'", resolved.display());
        }

        tokio::task::spawn_blocking(move || search_directory(&resolved, &options)).await?
    }

    async fn stat(&self, file_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        let metadata = tokio::fs::metadata(&resolved)
            .await
            .map_err(|error| node_fs_error("stat", &resolved, &error))?;
        Ok(json!({
            "name": file_name_of(&resolved),
            "kind": if metadata.is_dir() { "directory" } else { "file" },
            "size": metadata.len(),
            "mtime": metadata.modified().ok().map(iso_millis),
        }))
    }

    async fn exists(&self, file_path: &str) -> bool {
        match std::path::absolute(file_path) {
            Ok(resolved) => normalize(&resolved).exists(),
            Err(_) => false,
        }
    }

    // ------------------------------------------------------------------
    // Write operations (read-only mode already rejected above)
    // ------------------------------------------------------------------

    async fn write_file(&self, file_path: &str, content: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        tokio::fs::write(&resolved, content)
            .await
            .map_err(|error| node_fs_error("open", &resolved, &error))?;
        let metadata = tokio::fs::metadata(&resolved)
            .await
            .map_err(|error| node_fs_error("stat", &resolved, &error))?;
        Ok(json!({ "size": metadata.len() }))
    }

    async fn delete_file(&self, file_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        let metadata = tokio::fs::metadata(&resolved).await;
        match metadata {
            Ok(meta) if meta.is_dir() => {
                if let Err(error) = tokio::fs::remove_dir_all(&resolved).await
                    && error.kind() != std::io::ErrorKind::NotFound
                {
                    return Err(node_fs_error("rm", &resolved, &error));
                }
            }
            _ => {
                if let Err(error) = tokio::fs::remove_file(&resolved).await
                    && error.kind() != std::io::ErrorKind::NotFound
                {
                    return Err(node_fs_error("rm", &resolved, &error));
                }
            }
        }
        Ok(json!({ "deleted": true }))
    }

    async fn create_file(&self, file_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        tokio::fs::write(&resolved, "")
            .await
            .map_err(|error| node_fs_error("open", &resolved, &error))?;
        Ok(json!({ "created": true }))
    }

    async fn create_dir(&self, dir_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(dir_path)?);
        tokio::fs::create_dir_all(&resolved)
            .await
            .map_err(|error| node_fs_error("mkdir", &resolved, &error))?;
        Ok(json!({ "created": true }))
    }

    async fn rename(&self, old_path: &str, new_name: &str) -> anyhow::Result<Value> {
        let resolved_old = normalize(&std::path::absolute(old_path)?);
        let dir = resolved_old
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        // `join` yields the absolute name as-is when `new_name` is absolute,
        // which is what `path.resolve(dir, newName)` does in Node.
        let resolved_new = normalize(&dir.join(new_name));
        tokio::fs::rename(&resolved_old, &resolved_new)
            .await
            .map_err(|error| rename_error(&resolved_old, &resolved_new, &error))?;
        Ok(json!({ "renamed": true, "newPath": resolved_new.to_string_lossy() }))
    }

    async fn open_in_file_explorer(&self, file_path: &str) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(file_path)?);
        let metadata = tokio::fs::metadata(&resolved).await.map_err(|_| {
            anyhow::anyhow!("Path does not exist: {}", resolved.to_string_lossy())
        })?;

        let is_dir = metadata.is_dir();
        let path = resolved.to_string_lossy().to_string();

        #[cfg(target_os = "windows")]
        {
            let mut command = tokio::process::Command::new("explorer.exe");
            if is_dir {
                command.arg(&path);
            } else {
                command.raw_arg(format!("/select,\"{path}\""));
            }
            command.spawn()?;
        }

        #[cfg(target_os = "macos")]
        {
            let mut command = tokio::process::Command::new("open");
            if !is_dir {
                command.arg("-R");
            }
            command.arg(&path).spawn()?;
        }

        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let target = if is_dir {
                path.clone()
            } else {
                resolved
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or(path.clone())
            };
            tokio::process::Command::new("xdg-open")
                .arg(target)
                .spawn()?;
        }

        Ok(json!({ "opened": true, "path": path }))
    }

    // ------------------------------------------------------------------
    // Tree scan / roots
    // ------------------------------------------------------------------

    async fn scan(dir_path: &str, depth: i64, ignore: Vec<String>, show_hidden: bool) -> anyhow::Result<Value> {
        let resolved = normalize(&std::path::absolute(dir_path)?);
        let ignore: HashSet<String> = ignore.into_iter().collect();

        // Directory walking is blocking: keep it off the async workers.
        let mut root = tokio::task::spawn_blocking(move || {
            scan_recursive(&resolved, depth, 0, &ignore, show_hidden)
        })
        .await?;

        root["platform"] = Value::String(node_platform().to_string());
        root["separator"] = Value::String(std::path::MAIN_SEPARATOR.to_string());
        if root["name"].as_str().unwrap_or_default().is_empty() {
            root["name"] = Value::String(root_label(root["absolutePath"].as_str().unwrap_or_default()));
        }
        Ok(root)
    }

    async fn roots() -> anyhow::Result<Value> {
        let mut roots: Vec<Value> = Vec::new();

        #[cfg(target_os = "windows")]
        {
            let mut probes = Vec::new();
            for letter in b'A'..=b'Z' {
                let letter = letter as char;
                let drive = format!("{letter}:\\");
                probes.push(tokio::spawn(async move {
                    let available = tokio::time::timeout(
                        DRIVE_PROBE_TIMEOUT,
                        tokio::fs::metadata(&drive),
                    )
                    .await
                    .map(|result| result.is_ok())
                    .unwrap_or(false);
                    available.then(|| json!({ "name": format!("{letter}:"), "path": drive }))
                }));
            }
            for probe in probes {
                if let Ok(Some(entry)) = probe.await {
                    roots.push(entry);
                }
            }
        }

        #[cfg(not(target_os = "windows"))]
        {
            roots.push(json!({ "name": "/", "path": "/" }));
        }

        Ok(json!({
            "platform": node_platform(),
            "separator": std::path::MAIN_SEPARATOR.to_string(),
            "roots": roots,
        }))
    }
}

// ----------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------

// ----------------------------------------------------------------------
// Workspace search
// ----------------------------------------------------------------------

const DEFAULT_MAX_RESULTS: usize = 2000;
const DEFAULT_MAX_FILE_SIZE: u64 = 2 * 1024 * 1024;
const BINARY_SNIFF_BYTES: usize = 8192;

/// Directories that are never searched by default (hidden directories are also
/// skipped separately). Keep this list in sync with the Node server.
const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "target",
    "out",
    "coverage",
    "logs",
    "log",
    "tmp",
    "temp",
    "cache",
    "bin",
    "obj",
    "vendor",
    "third_party",
    "jspm_packages",
    "bower_components",
    "__pycache__",
    "venv",
];

struct SearchState {
    regex: Regex,
    include: Vec<GlobMatcher>,
    exclude: Vec<GlobMatcher>,
    root: PathBuf,
    max_results: usize,
    max_file_size: u64,
    match_count: usize,
    scanned_files: usize,
    truncated: bool,
    files: Vec<Value>,
}

/// A tiny glob matcher: "*" and "?" never cross "/", "**" does, and a pattern
/// without "/" matches a file name at any depth (like VS Code's include box).
struct GlobMatcher {
    regex: Regex,
}

impl GlobMatcher {
    fn new(pattern: &str) -> anyhow::Result<Self> {
        let normalized = pattern.trim().replace('\\', "/");
        if normalized.is_empty() {
            return Ok(Self {
                regex: Regex::new("$^").expect("empty glob compiles"),
            });
        }

        let body = glob_body(&normalized);
        let source = if normalized.contains('/') {
            format!("^{body}$")
        } else {
            format!("(^|/){body}$")
        };
        let source = if cfg!(windows) {
            format!("(?i){source}")
        } else {
            source
        };

        let regex = Regex::new(&source)
            .map_err(|error| anyhow::anyhow!("Invalid glob pattern {pattern:?}: {error}"))?;
        Ok(Self { regex })
    }

    fn is_match(&self, relative_path: &str) -> bool {
        self.regex.is_match(relative_path)
    }
}

fn compile_globs(patterns: &[String]) -> anyhow::Result<Vec<GlobMatcher>> {
    patterns
        .iter()
        .filter(|pattern| !pattern.trim().is_empty())
        .map(|pattern| GlobMatcher::new(pattern))
        .collect()
}

fn glob_body(glob: &str) -> String {
    let chars: Vec<char> = glob.chars().collect();
    let mut out = String::new();
    let mut index = 0;

    while index < chars.len() {
        match chars[index] {
            '*' if index + 1 < chars.len() && chars[index + 1] == '*' => {
                if index + 2 < chars.len() && chars[index + 2] == '/' {
                    out.push_str("(?:.*/)?");
                    index += 3;
                } else {
                    out.push_str(".*");
                    index += 2;
                }
            }
            '*' => {
                out.push_str("[^/]*");
                index += 1;
            }
            '?' => {
                out.push_str("[^/]");
                index += 1;
            }
            '[' => {
                let mut class = String::from("[");
                index += 1;
                if index < chars.len() && (chars[index] == '!' || chars[index] == '^') {
                    class.push('^');
                    index += 1;
                }
                if index < chars.len() && chars[index] == ']' {
                    class.push_str("\\]");
                    index += 1;
                }
                while index < chars.len() && chars[index] != ']' {
                    let c = chars[index];
                    if c == '\\' {
                        class.push_str("\\\\");
                    } else {
                        class.push(c);
                    }
                    index += 1;
                }
                if index < chars.len() {
                    index += 1;
                }
                class.push(']');
                out.push_str(&class);
            }
            '\\' => {
                index += 1;
                if index < chars.len() {
                    out.push_str(&regex::escape(&chars[index].to_string()));
                    index += 1;
                }
            }
            c => {
                out.push_str(&regex::escape(&c.to_string()));
                index += 1;
            }
        }
    }

    out
}

fn search_directory(root: &Path, options: &SearchOptions) -> anyhow::Result<Value> {
    let pattern = if options.regex {
        options.query.clone()
    } else {
        regex::escape(&options.query)
    };
    let pattern = if options.whole_word {
        format!(r"\b(?:{pattern})\b")
    } else {
        pattern
    };

    let regex = RegexBuilder::new(&pattern)
        .case_insensitive(!options.case_sensitive)
        .build()
        .map_err(|error| anyhow::anyhow!("Invalid regular expression: {error}"))?;

    let mut state = SearchState {
        regex,
        include: compile_globs(&options.include)?,
        exclude: compile_globs(&options.exclude)?,
        root: root.to_path_buf(),
        max_results: options.max_results.unwrap_or(DEFAULT_MAX_RESULTS).max(1),
        max_file_size: options.max_file_size.unwrap_or(DEFAULT_MAX_FILE_SIZE),
        match_count: 0,
        scanned_files: 0,
        truncated: false,
        files: Vec::new(),
    };

    walk_search(&mut state, root);

    state.files.sort_by(|a, b| {
        let left = a["relativePath"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase();
        let right = b["relativePath"]
            .as_str()
            .unwrap_or_default()
            .to_lowercase();
        left.cmp(&right)
    });

    Ok(json!({
        "files": state.files,
        "truncated": state.truncated,
        "scannedFiles": state.scanned_files,
        "matchCount": state.match_count,
    }))
}

fn walk_search(state: &mut SearchState, dir: &Path) {
    if state.truncated {
        return;
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    let mut paths: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    paths.sort();

    for path in paths {
        if state.truncated {
            return;
        }

        let Some(name) = path
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
        else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }

        let Ok(file_type) = std::fs::symlink_metadata(&path).map(|meta| meta.file_type()) else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }

        if file_type.is_dir() {
            if !IGNORED_DIRS.contains(&name.as_str()) {
                walk_search(state, &path);
            }
            continue;
        }
        if !file_type.is_file() {
            continue;
        }

        let relative = relative_search_path(&state.root, &path);
        if !state.include.is_empty()
            && !state
                .include
                .iter()
                .any(|matcher| matcher.is_match(&relative))
        {
            continue;
        }
        if state
            .exclude
            .iter()
            .any(|matcher| matcher.is_match(&relative))
        {
            continue;
        }
        if is_binary_name(&name) {
            continue;
        }

        let Ok(metadata) = std::fs::metadata(&path) else {
            continue;
        };
        if metadata.len() > state.max_file_size {
            continue;
        }

        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.iter().take(BINARY_SNIFF_BYTES).any(|byte| *byte == 0) {
            continue;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            continue;
        };

        state.scanned_files += 1;
        let remaining = state.max_results.saturating_sub(state.match_count);
        if remaining == 0 {
            state.truncated = true;
            return;
        }

        let (matches, count, line_truncated) = collect_line_matches(text, &state.regex, remaining);
        if !matches.is_empty() {
            state.match_count += count;
            state.files.push(json!({
                "path": path.to_string_lossy(),
                "relativePath": relative,
                "matches": matches,
            }));
        }

        if line_truncated || state.match_count >= state.max_results {
            state.truncated = true;
        }
    }
}

fn collect_line_matches(text: &str, regex: &Regex, remaining: usize) -> (Vec<Value>, usize, bool) {
    let mut matches = Vec::new();
    let mut count = 0usize;
    let mut truncated = false;

    for (index, raw_line) in text.split('\n').enumerate() {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        let mut ranges: Vec<Value> = Vec::new();
        let mut first: Option<(usize, usize)> = None;

        for found in regex.find_iter(line) {
            if count >= remaining {
                truncated = true;
                break;
            }
            let start = utf16_len(&line[..found.start()]);
            let length = utf16_len(found.as_str());
            if first.is_none() {
                first = Some((start, length));
            }
            ranges.push(json!({ "start": start, "length": length }));
            count += 1;
        }

        if let Some((start, length)) = first {
            matches.push(json!({
                "line": index + 1,
                "column": start + 1,
                "length": length,
                "text": line,
                "ranges": ranges,
            }));
        }

        if truncated {
            break;
        }
    }

    (matches, count, truncated)
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn relative_search_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_binary_name(name: &str) -> bool {
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase());
    matches!(
        extension.as_deref(),
        Some(
            "exe"
                | "dll"
                | "bin"
                | "dat"
                | "png"
                | "jpg"
                | "jpeg"
                | "gif"
                | "webp"
                | "bmp"
                | "ico"
                | "pdf"
                | "zip"
                | "7z"
                | "rar"
                | "tar"
                | "gz"
                | "bz2"
                | "xz"
                | "iso"
                | "mp3"
                | "mp4"
                | "mov"
                | "avi"
                | "mkv"
                | "wav"
                | "flac"
                | "woff"
                | "woff2"
                | "ttf"
                | "otf"
                | "eot"
                | "keystore"
                | "p12"
                | "jks"
                | "jar"
                | "class"
                | "so"
                | "dylib"
                | "wasm"
                | "sqlite"
                | "db"
        )
    )
}

/// Recursive scan node, mirroring `scanRecursive` in the TS service.
fn scan_recursive(
    dir_path: &Path,
    max_depth: i64,
    current_depth: i64,
    ignore: &HashSet<String>,
    show_hidden: bool,
) -> Value {
    let metadata = std::fs::metadata(dir_path).ok();
    let is_dir = metadata.as_ref().is_some_and(|m| m.is_dir());

    let mut node = json!({
        "name": file_name_of(dir_path),
        "kind": if is_dir { "directory" } else { "file" },
        "absolutePath": dir_path.to_string_lossy(),
    });

    if !is_dir || current_depth >= max_depth {
        return node;
    }

    let Ok(entries) = std::fs::read_dir(dir_path) else {
        return node;
    };

    let mut children: Vec<Value> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if ignore.contains(&name) {
            continue;
        }
        // Dot-prefixed entries are skipped by default, matching the TS scanner.
        if !show_hidden && name.starts_with('.') && name != "." {
            continue;
        }
        children.push(scan_recursive(
            &dir_path.join(&name),
            max_depth,
            current_depth + 1,
            ignore,
            show_hidden,
        ));
    }

    children.sort_by(compare_nodes);
    node["children"] = Value::Array(children);
    node
}

/// Directories first, then case-insensitive name order.
fn compare_nodes(a: &Value, b: &Value) -> std::cmp::Ordering {
    let a_dir = a["kind"] == "directory";
    let b_dir = b["kind"] == "directory";
    match (a_dir, b_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => compare_names(
            a["name"].as_str().unwrap_or_default(),
            b["name"].as_str().unwrap_or_default(),
        ),
    }
}

fn compare_entries(a: &Value, b: &Value) -> std::cmp::Ordering {
    compare_nodes(a, b)
}

fn compare_names(a: &str, b: &str) -> std::cmp::Ordering {
    // `localeCompare` is locale-aware; a case-insensitive ordinal order is the
    // closest deterministic equivalent and keeps the tree stable.
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| a.cmp(b))
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// Node/`libuv` error code and text for an I/O failure.
fn errno(error: &std::io::Error) -> (&'static str, &'static str) {
    match error.kind() {
        std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        std::io::ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        std::io::ErrorKind::InvalidInput | std::io::ErrorKind::InvalidData => {
            ("EINVAL", "invalid argument")
        }
        std::io::ErrorKind::WouldBlock => ("EBUSY", "resource busy or locked"),
        _ => ("EIO", "i/o error"),
    }
}

/// `ENOENT: no such file or directory, open 'C:\…'` — the shape Node puts in
/// `LocalFileResponse.message`, so frontend toasts read the same on both
/// implementations (Windows' own message is localized).
fn node_fs_error(op: &str, path: &Path, error: &std::io::Error) -> anyhow::Error {
    let (code, text) = errno(error);
    anyhow::anyhow!("{code}: {text}, {op} '{}'", path.display())
}

/// `rename` names both paths, like Node: `ENOENT: … rename 'from' -> 'to'`.
fn rename_error(from: &Path, to: &Path, error: &std::io::Error) -> anyhow::Error {
    let (code, text) = errno(error);
    anyhow::anyhow!(
        "{code}: {text}, rename '{}' -> '{}'",
        from.display(),
        to.display()
    )
}

/// Label for a filesystem root (`C:` on Windows, `/` elsewhere).
fn root_label(absolute: &str) -> String {
    let bytes = absolute.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' {
        return absolute[..2].to_string();
    }
    if cfg!(windows) {
        absolute.to_string()
    } else {
        "/".to_string()
    }
}

/// `process.platform` equivalents, so frontend branches keep working.
pub fn node_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

/// `Date.prototype.toISOString()` equivalent: `2026-11-24T06:22:56.136Z`.
fn iso_millis(time: SystemTime) -> String {
    let datetime: chrono::DateTime<chrono::Utc> = time.into();
    datetime.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_millisecond_utc_timestamps() {
        let epoch = SystemTime::UNIX_EPOCH + Duration::from_millis(1_700_000_000_123);
        assert_eq!(iso_millis(epoch), "2023-11-14T22:13:20.123Z");
    }

    #[test]
    fn root_labels() {
        assert_eq!(root_label("C:\\"), "C:");
        assert_eq!(root_label("/"), "/");
    }

    #[tokio::test]
    async fn read_only_mode_rejects_writes() {
        let service = FileService::new(true);
        let response = service
            .handle(FileRequest {
                action: "writeFile".to_string(),
                path: "x.txt".to_string(),
                content: Some("hi".to_string()),
                ..Default::default()
            })
            .await;
        assert!(!response.success);
        assert_eq!(
            response.message.as_deref(),
            Some("Server is running in read-only mode")
        );
        assert_eq!(response.kind, "file-service");
    }

    #[tokio::test]
    async fn search_finds_text_and_skips_ignored_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.ts"), "const foo = 1;\nlet foo2 = 2;\n").unwrap();
        std::fs::write(dir.path().join("b.md"), "FOO\n").unwrap();
        std::fs::create_dir(dir.path().join("node_modules")).unwrap();
        std::fs::write(dir.path().join("node_modules").join("c.ts"), "foo\n").unwrap();
        std::fs::write(dir.path().join("image.png"), b"foo\0bar").unwrap();

        let service = FileService::new(false);
        let response = service
            .handle(FileRequest {
                action: "search".to_string(),
                path: dir.path().to_string_lossy().into_owned(),
                search: Some(SearchOptions {
                    query: "foo".to_string(),
                    ..Default::default()
                }),
                ..Default::default()
            })
            .await;

        assert!(response.success, "{:?}", response.message);
        let data = response.data.unwrap();
        let files = data["files"].as_array().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(data["matchCount"], 3);
        assert_eq!(data["truncated"], false);

        let source = files
            .iter()
            .find(|file| file["relativePath"] == "a.ts")
            .unwrap();
        assert_eq!(source["matches"].as_array().unwrap().len(), 2);
        assert_eq!(source["matches"][0]["line"], 1);
        assert_eq!(source["matches"][0]["column"], 7);
        assert_eq!(source["matches"][0]["length"], 3);
        assert_eq!(source["matches"][0]["ranges"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn search_respects_include_filters_and_reports_bad_regex() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("a.ts"), "foo\n").unwrap();
        std::fs::write(dir.path().join("b.md"), "foo\n").unwrap();

        let service = FileService::new(false);
        let response = service
            .handle(FileRequest {
                action: "search".to_string(),
                path: dir.path().to_string_lossy().into_owned(),
                search: Some(SearchOptions {
                    query: "foo".to_string(),
                    include: vec!["*.ts".to_string()],
                    ..Default::default()
                }),
                ..Default::default()
            })
            .await;

        assert!(response.success);
        let data = response.data.unwrap();
        let files = data["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["relativePath"], "a.ts");

        let invalid = service
            .handle(FileRequest {
                action: "search".to_string(),
                path: dir.path().to_string_lossy().into_owned(),
                search: Some(SearchOptions {
                    query: "(".to_string(),
                    regex: true,
                    ..Default::default()
                }),
                ..Default::default()
            })
            .await;
        assert!(!invalid.success);
        assert!(
            invalid
                .message
                .as_deref()
                .unwrap_or_default()
                .contains("Invalid regular expression")
        );
    }

    #[tokio::test]
    async fn scan_lists_hidden_entries_only_when_requested() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("visible.txt"), "x").unwrap();
        std::fs::create_dir(dir.path().join(".hidden")).unwrap();
        std::fs::write(dir.path().join(".dotfile"), "d").unwrap();

        let request = |show_hidden| FileRequest {
            action: "scan".to_string(),
            path: dir.path().to_string_lossy().into_owned(),
            depth: Some(1),
            show_hidden: Some(show_hidden),
            ..Default::default()
        };
        let service = FileService::new(false);
        let names = |value: &Value| -> Vec<String> {
            value["children"]
                .as_array()
                .unwrap()
                .iter()
                .map(|node| node["name"].as_str().unwrap().to_string())
                .collect()
        };

        let normal = service.handle(request(false)).await;
        assert!(normal.success, "{:?}", normal.message);
        assert_eq!(names(&normal.data.unwrap()), vec!["visible.txt"]);

        let shown = service.handle(request(true)).await;
        assert!(shown.success, "{:?}", shown.message);
        let shown_names = names(&shown.data.unwrap());
        assert!(shown_names.contains(&".hidden".to_string()));
        assert!(shown_names.contains(&".dotfile".to_string()));
    }
}
