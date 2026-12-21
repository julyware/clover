//! Auth BFF routes (mirror of the TypeScript server's auth-routes.ts).
//!
//! Web/Desktop talk only to these same-origin endpoints; this server performs
//! the device-flow and proxies /api/auth/profile to julyware.com. The cloud
//! JWT is stored encrypted on disk, so browser SameSite rules never apply.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;

use crate::server::AppState;

const AUTH_ORIGIN: &str = "https://julyware.com";
const SIGN_IN_URL: &str = "https://julyware.com/clover/signin/";

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
struct Pending {
    device_code: String,
    code_verifier: String,
}

#[derive(Clone)]
pub struct AuthState {
    pending: Arc<Mutex<HashMap<String, Pending>>>,
    key: Arc<Vec<u8>>,
    token_path: PathBuf,
}

/// 32 random bytes for the shared auth key. Mirrors the legacy server's
/// `randomBytes(32)` so both sides generate the same key length. Two v4 UUIDs
/// (16 bytes each) avoid adding a new RNG dependency.
fn random_key() -> Vec<u8> {
    let mut bytes = Uuid::new_v4().as_bytes().to_vec();
    bytes.extend_from_slice(Uuid::new_v4().as_bytes());
    bytes
}

impl AuthState {
    pub fn new(state_dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(state_dir);
        let key_path = state_dir.join("auth.key");
        let key: Vec<u8> = if key_path.exists() {
            std::fs::read(&key_path).unwrap_or_else(|_| random_key())
        } else {
            let bytes = random_key();
            let _ = std::fs::write(&key_path, &bytes);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
            }
            bytes
        };
        Self {
            pending: Arc::new(Mutex::new(HashMap::new())),
            key: Arc::new(key),
            token_path: state_dir.join("auth.token.enc"),
        }
    }
}

fn keystream(key: &[u8], nonce: &[u8], len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(len);
    let mut counter = 0u64;
    while out.len() < len {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac accepts any key");
        mac.update(nonce);
        mac.update(&counter.to_le_bytes());
        out.extend_from_slice(&mac.finalize().into_bytes());
        counter += 1;
    }
    out.truncate(len);
    out
}

fn tag_for(key: &[u8], nonce: &[u8], cipher: &[u8]) -> Vec<u8> {
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("hmac accepts any key");
    mac.update(nonce);
    mac.update(cipher);
    mac.finalize().into_bytes().to_vec()
}

fn encrypt(text: &str, key: &[u8]) -> String {
    let nonce = Uuid::new_v4().as_bytes().to_vec();
    let plaintext = text.as_bytes();
    let stream = keystream(key, &nonce, plaintext.len());
    let cipher: Vec<u8> = plaintext.iter().zip(stream).map(|(a, b)| a ^ b).collect();
    format!("{}:{}:{}", hex::encode(&nonce), hex::encode(tag_for(key, &nonce, &cipher)), hex::encode(&cipher))
}

fn decrypt(payload: &str, key: &[u8]) -> Option<String> {
    let parts: Vec<&str> = payload.split(':').collect();
    if parts.len() != 3 { return None; }
    let nonce = hex::decode(parts[0]).ok()?;
    let expected = hex::decode(parts[1]).ok()?;
    let cipher = hex::decode(parts[2]).ok()?;
    if !bool::from(expected.ct_eq(&tag_for(key, &nonce, &cipher))) { return None; }
    let stream = keystream(key, &nonce, cipher.len());
    let plain: Vec<u8> = cipher.iter().zip(stream).map(|(a, b)| a ^ b).collect();
    String::from_utf8(plain).ok()
}

fn read_token(auth: &AuthState) -> Option<String> {
    let raw = std::fs::read_to_string(&auth.token_path).ok()?;
    decrypt(&raw, &auth.key)
}

fn write_token(auth: &AuthState, token: &str) {
    let _ = std::fs::write(&auth.token_path, encrypt(token, &auth.key));
}

fn clear_token(auth: &AuthState) {
    // 登出时删除 token 文件，保留共享的 auth.key（两端共用，删了会破坏互通）。
    let _ = std::fs::remove_file(&auth.token_path);
}

/// RFC 3986 query-component encoding without pulling in an optional crate:
/// the desktop shell builds this crate with `--no-default-features`, where
/// `percent-encoding` is not available. Keep unreserved bytes as-is and
/// percent-encode everything else (e.g. the space in "Desktop Shell").
fn urlencode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", byte));
            }
        }
    }
    out
}

fn err(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

#[derive(Deserialize)]
struct LoginStartBody {
    #[serde(default = "default_platform")]
    platform: String,
    #[serde(default)]
    version: String,
}

fn default_platform() -> String { "Web".to_string() }

#[derive(Deserialize)]
struct StatusQuery { state: String }

async fn login_start(State(state): State<AppState>, Json(body): Json<LoginStartBody>) -> Response {
    let auth = state.auth;
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let client = reqwest::Client::new();
    let Ok(response) = client
        .post(format!("{AUTH_ORIGIN}/api/auth/desktop/transactions"))
        .json(&json!({ "codeChallenge": challenge }))
        .send()
        .await
    else { return err(StatusCode::BAD_GATEWAY, "auth server unreachable"); };
    if !response.status().is_success() {
        return err(StatusCode::BAD_GATEWAY, format!("transaction failed: {}", response.status()));
    }
    let Ok(data) = response.json::<Value>().await else {
        return err(StatusCode::BAD_GATEWAY, "invalid transaction response");
    };
    let state_id = data["transactionId"].as_str().unwrap_or_default().to_string();
    let device_code = data["deviceCode"].as_str().unwrap_or_default().to_string();
    if state_id.is_empty() || device_code.is_empty() {
        return err(StatusCode::BAD_GATEWAY, "transaction response missing fields");
    }
    auth.pending.lock().unwrap().insert(state_id.clone(), Pending { device_code, code_verifier: verifier });
    let url = format!(
        "{}?platform={}&state={}&version={}",
        SIGN_IN_URL,
        urlencode(&body.platform),
        urlencode(&state_id),
        urlencode(&body.version)
    );
    (StatusCode::OK, Json(json!({ "state": state_id, "url": url }))).into_response()
}

async fn login_status(State(state): State<AppState>, Query(query): Query<StatusQuery>) -> Response {
    let auth = state.auth;
    let Some(item) = auth.pending.lock().unwrap().get(&query.state).cloned() else {
        return (StatusCode::OK, Json(json!({ "status": "unknown" }))).into_response();
    };
    let client = reqwest::Client::new();
    let Ok(status_response) = client
        .post(format!("{AUTH_ORIGIN}/api/auth/desktop/transactions/status"))
        .json(&json!({ "deviceCode": item.device_code }))
        .send()
        .await
    else { return err(StatusCode::BAD_GATEWAY, "status server unreachable"); };
    let Ok(status_data) = status_response.json::<Value>().await else {
        return err(StatusCode::BAD_GATEWAY, "invalid status response");
    };
    let status = status_data["status"].as_str().unwrap_or("pending").to_string();
    if status != "approved" {
        return (StatusCode::OK, Json(json!({ "status": status }))).into_response();
    }
    let Ok(token_response) = client
        .post(format!("{AUTH_ORIGIN}/api/auth/desktop/token"))
        .json(&json!({ "deviceCode": item.device_code, "codeVerifier": item.code_verifier }))
        .send()
        .await
    else { return err(StatusCode::BAD_GATEWAY, "token server unreachable"); };
    let Ok(session) = token_response.json::<Value>().await else {
        return err(StatusCode::BAD_GATEWAY, "invalid token response");
    };
    let Some(token) = session["accessToken"].as_str() else {
        return err(StatusCode::BAD_GATEWAY, "token response missing accessToken");
    };
    write_token(&auth, token);
    // /api/auth/desktop/token 只返回 token，不带 profile；用 accessToken 再取一次。
    let user = match client
        .get(format!("{AUTH_ORIGIN}/api/auth/profile"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/json")
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };
    auth.pending.lock().unwrap().remove(&query.state);
    (StatusCode::OK, Json(json!({ "status": "approved", "user": user }))).into_response()
}

async fn profile(State(state): State<AppState>) -> Response {
    let auth = state.auth;
    let Some(token) = read_token(&auth) else {
        return (StatusCode::UNAUTHORIZED, Json(json!({ "message": "Not signed in" }))).into_response();
    };
    let Ok(response) = reqwest::Client::new()
        .get(format!("{AUTH_ORIGIN}/api/auth/profile"))
        .header("Authorization", format!("Bearer {token}"))
        .header("Accept", "application/json")
        .send()
        .await
    else { return err(StatusCode::BAD_GATEWAY, "profile server unreachable"); };
    let status = response.status();
    let body = response.text().await.unwrap_or_default();
    (status, [(axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static("application/json"))], body).into_response()
}

async fn logout(State(state): State<AppState>) -> Response {
    clear_token(&state.auth);
    (StatusCode::OK, Json(json!({ "ok": true }))).into_response()
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/auth/login/start", post(login_start))
        .route("/api/auth/login/status", get(login_status))
        .route("/api/auth/profile", get(profile))
        .route("/api/auth/logout", post(logout))
}
