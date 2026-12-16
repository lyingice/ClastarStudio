// 像素工坊桌面版 P1 原生协作客户端：
// - 保持现有回环 origin 与 IndexedDB / localStorage 不变
// - 允许用户配置并确认团队 HTTPS 服务地址，校验 instanceId 并禁止跨源重定向
// - 凭据仅保存在 Rust 层（不暴露明文会话 Cookie 给前端脚本）
// - 提供固定协作代理、设备授权登录与暂存收据（receipt.json）SHA-256 核验

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tiny_http::{Header, Method, Request, Response, StatusCode};
use url::Url;

const MAX_COLLAB_BODY: usize = 34 * 1024 * 1024;
const MAX_CONFIG_BODY: usize = 64 * 1024;
const SESSION_COOKIE_NAME: &str = "clastar_collab_session";

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CollabConfig {
    pub base_url: Option<String>,
    pub instance_id: Option<String>,
    #[serde(default)]
    pub allow_insecure_loopback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredCreds {
    session_token: Option<String>,
}

pub struct DesktopCollab {
    config_path: PathBuf,
    creds_path: PathBuf,
    config: Mutex<CollabConfig>,
    creds: Mutex<StoredCreds>,
}

impl DesktopCollab {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let dir = app_data_dir.join("collab");
        let _ = fs::create_dir_all(&dir);
        let config_path = dir.join("config.json");
        let creds_path = dir.join("credentials.json");
        let config: CollabConfig = fs::read_to_string(&config_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let creds: StoredCreds = fs::read_to_string(&creds_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self {
            config_path,
            creds_path,
            config: Mutex::new(config),
            creds: Mutex::new(creds),
        }
    }

    pub fn get_config(&self) -> CollabConfig {
        self.config.lock().unwrap().clone()
    }

    pub fn has_session(&self) -> bool {
        self.creds.lock().unwrap().session_token.is_some()
    }

    fn save_config(&self, cfg: &CollabConfig) -> Result<(), String> {
        let data = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
        fs::write(&self.config_path, data).map_err(|e| e.to_string())
    }

    fn save_session_token(&self, token: Option<String>) -> Result<(), String> {
        let mut guard = self.creds.lock().unwrap();
        guard.session_token = token;
        let data = serde_json::to_string_pretty(&*guard).map_err(|e| e.to_string())?;
        fs::write(&self.creds_path, data).map_err(|e| e.to_string())
    }

    fn current_session_token(&self) -> Option<String> {
        self.creds.lock().unwrap().session_token.clone()
    }

    pub fn configure(
        &self,
        raw_url: &str,
        expected_instance_id: Option<&str>,
        allow_insecure_loopback: bool,
    ) -> Result<CollabConfig, (u16, &'static str, String)> {
        let norm_url = validate_base_url(raw_url, allow_insecure_loopback)?;
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(Duration::from_secs(15))
            .build();
        let endpoint = format!("{norm_url}/api/collab/v1/instance");
        let resp = agent.get(&endpoint).call().map_err(|e| {
            (
                502,
                "UPSTREAM_UNREACHABLE",
                format!("无法连接协作服务并验证 instanceId: {e}"),
            )
        })?;
        if resp.status() != 200 {
            return Err((
                502,
                "INSTANCE_CHECK_FAILED",
                format!("协作服务 /instance 返回异常状态 {}", resp.status()),
            ));
        }
        let body: serde_json::Value = resp.into_json().map_err(|e| {
            (
                502,
                "INSTANCE_CHECK_FAILED",
                format!("解析 /instance JSON 失败: {e}"),
            )
        })?;
        let remote_id = body
            .get("instanceId")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                (
                    502,
                    "INSTANCE_CHECK_FAILED",
                    "协作服务未返回有效的 instanceId".to_string(),
                )
            })?;

        if let Some(exp) = expected_instance_id.map(str::trim).filter(|s| !s.is_empty()) {
            if exp != remote_id {
                return Err((
                    409,
                    "INSTANCE_ID_MISMATCH",
                    format!("服务端 instanceId ({remote_id}) 与预期 ({exp}) 不一致"),
                ));
            }
        }

        let cfg = CollabConfig {
            base_url: Some(norm_url),
            instance_id: Some(remote_id),
            allow_insecure_loopback,
        };
        self.save_config(&cfg)
            .map_err(|e| (500, "CONFIG_SAVE_FAILED", e))?;
        *self.config.lock().unwrap() = cfg.clone();
        Ok(cfg)
    }

    pub fn disconnect(&self) {
        let _ = self.save_session_token(None);
        let empty = CollabConfig::default();
        let _ = self.save_config(&empty);
        *self.config.lock().unwrap() = empty;
    }

    pub fn attach_embedded_host(&self, local_base_url: String, instance_id: String, owner_token: String) {
        let cfg = CollabConfig {
            base_url: Some(local_base_url),
            instance_id: Some(instance_id),
            allow_insecure_loopback: true,
        };
        let _ = self.save_config(&cfg);
        *self.config.lock().unwrap() = cfg;
        let _ = self.save_session_token(Some(owner_token));
    }
}

pub fn validate_base_url(
    raw: &str,
    allow_insecure_loopback: bool,
) -> Result<String, (u16, &'static str, String)> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed)
        .map_err(|_| (400, "INVALID_URL", "团队协作服务地址不是有效的 URL".to_string()))?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    if host.is_empty() {
        return Err((400, "INVALID_URL", "缺少主机名".to_string()));
    }
    let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1");
    match parsed.scheme() {
        "https" => {}
        "http" if allow_insecure_loopback && is_loopback => {}
        _ => {
            return Err((
                400,
                "INSECURE_URL",
                "团队协作地址必须使用 HTTPS（本地回环测试需显式允许）".to_string(),
            ));
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.query().is_some() || parsed.fragment().is_some() {
        return Err((400, "INVALID_URL", "协作地址不能包含凭据、查询参数或锚点".to_string()));
    }
    Ok(trimmed.to_string())
}

fn header_val(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn auth_ok(req: &Request, expected_host: &str, expected_origin: &str, session_token: &str) -> bool {
    let host_ok = header_val(req, "Host")
        .map(|h| h.eq_ignore_ascii_case(expected_host))
        .unwrap_or(false);
    if !host_ok {
        return false;
    }
    if let Some(origin) = header_val(req, "Origin") {
        if !origin.eq_ignore_ascii_case(expected_origin) {
            return false;
        }
    }
    header_val(req, "X-Clastar-Session")
        .map(|tok| tok == session_token)
        .unwrap_or(false)
}

fn json_resp(status: u16, value: &serde_json::Value) -> Response<std::io::Cursor<Vec<u8>>> {
    let bytes = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    let mut r = Response::from_data(bytes).with_status_code(StatusCode(status));
    if let Ok(h) = Header::from_bytes("Content-Type", "application/json; charset=utf-8") {
        r.add_header(h);
    }
    if let Ok(h) = Header::from_bytes("Cache-Control", "private, no-store") {
        r.add_header(h);
    }
    r
}

fn read_body_limited(req: &mut Request, max: usize) -> Result<Vec<u8>, (u16, &'static str, String)> {
    let mut buf = Vec::new();
    req.as_reader()
        .take((max + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|e| (400, "BODY_READ_ERROR", e.to_string()))?;
    if buf.len() > max {
        return Err((413, "PAYLOAD_TOO_LARGE", "请求体超过限制".to_string()));
    }
    Ok(buf)
}

/// 核验暂存收据（receipt.json）及其相邻文件 SHA-256，返回已核验的交付内容。
pub fn verify_staged_receipt(receipt_path: &Path) -> Result<serde_json::Value, (u16, &'static str, String)> {
    if !receipt_path.is_absolute() {
        return Err((400, "INVALID_RECEIPT_PATH", "收据路径必须为绝对路径".to_string()));
    }
    let meta = fs::symlink_metadata(receipt_path)
        .map_err(|_| (404, "RECEIPT_NOT_FOUND", "找不到指定的暂存收据文件".to_string()))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err((400, "UNSAFE_RECEIPT_PATH", "收据路径不能是符号链接".to_string()));
    }
    let raw = fs::read_to_string(receipt_path)
        .map_err(|e| (400, "RECEIPT_READ_ERROR", format!("无法读取收据: {e}")))?;
    let receipt: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|e| (400, "RECEIPT_INVALID", format!("收据 JSON 无效: {e}")))?;
    let dir = receipt_path
        .parent()
        .ok_or_else(|| (400, "INVALID_RECEIPT_PATH", "无效的收据目录".to_string()))?;

    let files = receipt
        .get("files")
        .and_then(|v| v.as_object())
        .ok_or_else(|| (400, "RECEIPT_INVALID", "收据缺少 files 字段".to_string()))?;
    let tex_info = files
        .get("texture")
        .and_then(|v| v.as_object())
        .ok_or_else(|| (400, "RECEIPT_INVALID", "收据缺少 texture 条目".to_string()))?;
    let want_tex_sha = tex_info
        .get("sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| (400, "RECEIPT_INVALID", "收据 texture 缺少 sha256".to_string()))?;

    let png_path = dir.join("texture.png");
    let png_meta = fs::symlink_metadata(&png_path)
        .map_err(|_| (404, "STAGED_FILE_MISSING", "收据目录缺少 texture.png".to_string()))?;
    if png_meta.file_type().is_symlink() || !png_meta.is_file() {
        return Err((400, "UNSAFE_STAGED_FILE", "texture.png 不能是符号链接".to_string()));
    }
    let png_bytes = fs::read(&png_path).map_err(|e| (400, "READ_ERROR", e.to_string()))?;
    let got_tex_sha = sha256_hex(&png_bytes);
    if got_tex_sha != want_tex_sha {
        return Err((
            409,
            "ARTIFACT_DIGEST_MISMATCH",
            format!("texture.png 摘要校验失败（预期 {want_tex_sha}，实际 {got_tex_sha}）"),
        ));
    }

    let mut mcmeta_text: Option<String> = None;
    if let Some(meta_info) = files.get("animationMeta").and_then(|v| v.as_object()) {
        let want_meta_sha = meta_info
            .get("sha256")
            .and_then(|v| v.as_str())
            .ok_or_else(|| (400, "RECEIPT_INVALID", "收据 animationMeta 缺少 sha256".to_string()))?;
        let meta_path = dir.join("texture.png.mcmeta");
        let mm = fs::symlink_metadata(&meta_path)
            .map_err(|_| (404, "STAGED_FILE_MISSING", "收据目录缺少 texture.png.mcmeta".to_string()))?;
        if mm.file_type().is_symlink() || !mm.is_file() {
            return Err((400, "UNSAFE_STAGED_FILE", "texture.png.mcmeta 不能是符号链接".to_string()));
        }
        let meta_bytes = fs::read(&meta_path).map_err(|e| (400, "READ_ERROR", e.to_string()))?;
        let got_meta_sha = sha256_hex(&meta_bytes);
        if got_meta_sha != want_meta_sha {
            return Err((
                409,
                "ARTIFACT_DIGEST_MISMATCH",
                "texture.png.mcmeta 摘要校验失败".to_string(),
            ));
        }
        mcmeta_text = Some(
            String::from_utf8(meta_bytes)
                .map_err(|_| (400, "INVALID_MCMETA", ".mcmeta 不是有效 UTF-8".to_string()))?,
        );
    }

    Ok(serde_json::json!({
        "ok": true,
        "receipt": receipt,
        "pngBase64": base64_encode(&png_bytes),
        "mcmetaText": mcmeta_text,
    }))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(64);
    for b in digest {
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0f) as usize] as char);
    }
    s
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((input.len() + 2) / 3 * 4);
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(TABLE[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if i + 2 < input.len() {
            out.push(TABLE[(b2 & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        i += 3;
    }
    out
}

pub fn handle_desktop_control(
    mut req: Request,
    path: &str,
    collab: Arc<DesktopCollab>,
    host: Arc<crate::collab_host::EmbeddedCollabHost>,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    if !auth_ok(&req, expected_host, expected_origin, session_token) {
        let _ = req.respond(json_resp(
            403,
            &serde_json::json!({"code": "FORBIDDEN", "message": "桌面会话校验失败", "details": {}}),
        ));
        return;
    }

    let method = req.method().clone();
    if path == "/api/desktop-collab/host/status" && method == Method::Get {
        let _ = req.respond(json_resp(200, &host.status()));
        return;
    }
    if path == "/api/desktop-collab/host/start" && method == Method::Post {
        let body = read_body_limited(&mut req, MAX_CONFIG_BODY).unwrap_or_default();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let ws_name = payload.get("workspaceName").and_then(|v| v.as_str()).map(str::to_string);
        let display_name = payload.get("displayName").and_then(|v| v.as_str()).map(str::to_string);
        let guest_role = payload.get("defaultGuestRole").and_then(|v| v.as_str()).map(str::to_string);
        match host.start(ws_name, display_name, guest_role) {
            Ok((status, owner_token, instance_id)) => {
                if let Some(base) = status.get("localBaseUrl").and_then(|v| v.as_str()) {
                    collab.attach_embedded_host(base.to_string(), instance_id, owner_token);
                }
                let _ = req.respond(json_resp(200, &serde_json::json!({"ok": true, "host": status})));
            }
            Err(msg) => {
                let _ = req.respond(json_resp(500, &serde_json::json!({"code": "HOST_START_FAILED", "message": msg, "details": {}})));
            }
        }
        return;
    }
    if path == "/api/desktop-collab/host/stop" && method == Method::Post {
        let st = host.stop();
        collab.disconnect();
        let _ = req.respond(json_resp(200, &serde_json::json!({"ok": true, "host": st})));
        return;
    }
    if path == "/api/desktop-collab/host/rotate-code" && method == Method::Post {
        let st = host.rotate_room_code();
        let _ = req.respond(json_resp(200, &serde_json::json!({"ok": true, "host": st})));
        return;
    }

    if path == "/api/desktop-collab/config" && method == Method::Get {
        let cfg = collab.get_config();
        let _ = req.respond(json_resp(
            200,
            &serde_json::json!({
                "desktop": true,
                "configured": cfg.base_url.is_some(),
                "hasSession": collab.has_session(),
                "config": cfg,
                "host": host.status(),
            }),
        ));
        return;
    }

    if path == "/api/desktop-collab/config" && method == Method::Post {
        let body = match read_body_limited(&mut req, MAX_CONFIG_BODY) {
            Ok(b) => b,
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
                return;
            }
        };
        let payload: serde_json::Value = match serde_json::from_slice(&body) {
            Ok(v) => v,
            Err(_) => {
                let _ = req.respond(json_resp(400, &serde_json::json!({"code": "VALIDATION_ERROR", "message": "无效 JSON", "details": {}})));
                return;
            }
        };
        let base_url = payload.get("baseUrl").and_then(|v| v.as_str()).unwrap_or("");
        let expected_id = payload.get("instanceId").and_then(|v| v.as_str());
        let allow_loopback = payload.get("allowInsecureLoopback").and_then(|v| v.as_bool()).unwrap_or(false);
        match collab.configure(base_url, expected_id, allow_loopback) {
            Ok(cfg) => {
                let _ = req.respond(json_resp(200, &serde_json::json!({"ok": true, "config": cfg})));
            }
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
            }
        }
        return;
    }

    if path == "/api/desktop-collab/config" && method == Method::Delete {
        collab.disconnect();
        let _ = req.respond(json_resp(200, &serde_json::json!({"ok": true})));
        return;
    }

    if path == "/api/desktop-collab/device/poll" && method == Method::Post {
        let cfg = collab.get_config();
        let Some(base_url) = cfg.base_url else {
            let _ = req.respond(json_resp(400, &serde_json::json!({"code": "NOT_CONFIGURED", "message": "请先配置团队协作地址", "details": {}})));
            return;
        };
        let body = match read_body_limited(&mut req, MAX_CONFIG_BODY) {
            Ok(b) => b,
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
                return;
            }
        };
        let agent = ureq::AgentBuilder::new().redirects(0).timeout(Duration::from_secs(15)).build();
        let target = format!("{base_url}/api/collab/v1/auth/device/poll");
        match agent.post(&target).set("Content-Type", "application/json").send_bytes(&body) {
            Ok(resp) => {
                let val: serde_json::Value = resp.into_json().unwrap_or_else(|_| serde_json::json!({}));
                if val.get("status").and_then(|v| v.as_str()) == Some("approved") {
                    if let Some(tok) = val.get("token").and_then(|v| v.as_str()) {
                        let _ = collab.save_session_token(Some(tok.to_string()));
                    }
                    let _ = req.respond(json_resp(200, &serde_json::json!({"status": "approved", "storedInVault": true})));
                } else {
                    let _ = req.respond(json_resp(200, &val));
                }
            }
            Err(ureq::Error::Status(code, resp)) => {
                let val: serde_json::Value = resp.into_json().unwrap_or_else(|_| serde_json::json!({"code": "UPSTREAM_ERROR"}));
                let _ = req.respond(json_resp(code, &val));
            }
            Err(e) => {
                let _ = req.respond(json_resp(502, &serde_json::json!({"code": "UPSTREAM_UNREACHABLE", "message": e.to_string(), "details": {}})));
            }
        }
        return;
    }

    if path == "/api/desktop-collab/stage-receipt/verify" && method == Method::Post {
        let body = match read_body_limited(&mut req, MAX_CONFIG_BODY) {
            Ok(b) => b,
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
                return;
            }
        };
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
        let raw_path = payload.get("receiptPath").and_then(|v| v.as_str()).unwrap_or("");
        match verify_staged_receipt(Path::new(raw_path)) {
            Ok(v) => {
                let _ = req.respond(json_resp(200, &v));
            }
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
            }
        }
        return;
    }

    let _ = req.respond(json_resp(404, &serde_json::json!({"code": "NOT_FOUND", "message": "未知桌面协作接口", "details": {}})));
}

pub fn handle_proxy(
    mut req: Request,
    collab: Arc<DesktopCollab>,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    if !auth_ok(&req, expected_host, expected_origin, session_token) {
        let _ = req.respond(json_resp(
            403,
            &serde_json::json!({"code": "FORBIDDEN", "message": "桌面会话校验失败", "details": {}}),
        ));
        return;
    }
    let cfg = collab.get_config();
    let Some(base_url) = cfg.base_url else {
        let _ = req.respond(json_resp(
            503,
            &serde_json::json!({"code": "DESKTOP_COLLAB_UNCONFIGURED", "message": "尚未配置团队协作服务地址", "details": {}}),
        ));
        return;
    };

    let method_str = req.method().as_str().to_string();
    let target = format!("{base_url}{}", req.url());
    let body = if matches!(req.method(), Method::Post | Method::Put | Method::Patch | Method::Delete) {
        match read_body_limited(&mut req, MAX_COLLAB_BODY) {
            Ok(b) => Some(b),
            Err((st, code, msg)) => {
                let _ = req.respond(json_resp(st, &serde_json::json!({"code": code, "message": msg, "details": {}})));
                return;
            }
        }
    } else {
        None
    };

    let agent = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout(Duration::from_secs(60))
        .build();
    let mut ureq_req = agent.request(&method_str, &target);
    ureq_req = ureq_req.set("Origin", &base_url);
    if let Some(tok) = collab.current_session_token() {
        ureq_req = ureq_req.set("Cookie", &format!("{SESSION_COOKIE_NAME}={tok}"));
    }
    for h in ["Content-Type", "Accept", "X-CSRF-Token", "Idempotency-Key"] {
        if let Some(v) = header_val(&req, h) {
            ureq_req = ureq_req.set(h, &v);
        }
    }

    let result = match body {
        Some(bytes) => ureq_req.send_bytes(&bytes),
        None => ureq_req.call(),
    };

    let upstream = match result {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(e) => {
            let _ = req.respond(json_resp(
                502,
                &serde_json::json!({"code": "UPSTREAM_UNREACHABLE", "message": e.to_string(), "details": {}}),
            ));
            return;
        }
    };

    // 捕获登录或退出时的 Set-Cookie 到 Rust 凭据存储，不向页面暴露明文 Cookie
    for sc in upstream.all("Set-Cookie") {
        if let Some(pair) = sc.split(';').next() {
            if let Some(val) = pair.strip_prefix(&format!("{SESSION_COOKIE_NAME}=")) {
                let trimmed = val.trim();
                if trimmed.is_empty() {
                    let _ = collab.save_session_token(None);
                } else {
                    let _ = collab.save_session_token(Some(trimmed.to_string()));
                }
            }
        }
    }

    let status = upstream.status();
    let content_type = upstream
        .header("Content-Type")
        .unwrap_or("application/octet-stream")
        .to_string();
    let sha_hdr = upstream.header("X-Content-SHA256").map(|s| s.to_string());
    let mut out_bytes = Vec::new();
    let _ = upstream
        .into_reader()
        .take((MAX_COLLAB_BODY + 1) as u64)
        .read_to_end(&mut out_bytes);

    let mut resp = Response::from_data(out_bytes).with_status_code(StatusCode(status));
    if let Ok(h) = Header::from_bytes("Content-Type", content_type.as_bytes()) {
        resp.add_header(h);
    }
    if let Ok(h) = Header::from_bytes("Cache-Control", "private, no-store") {
        resp.add_header(h);
    }
    if let Some(sha) = sha_hdr {
        if let Ok(h) = Header::from_bytes("X-Content-SHA256", sha.as_bytes()) {
            resp.add_header(h);
        }
    }
    let _ = req.respond(resp);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_validation_enforces_https_except_opt_in_loopback() {
        assert!(validate_base_url("https://studio.example.com/", false).is_ok());
        assert!(validate_base_url("http://studio.example.com", false).is_err());
        assert!(validate_base_url("http://127.0.0.1:8780", false).is_err());
        assert!(validate_base_url("http://127.0.0.1:8780", true).is_ok());
        assert!(validate_base_url("https://user:pass@studio.example.com", false).is_err());
    }

    #[test]
    fn verify_staged_receipt_validates_digests_and_rejects_tamper() {
        let dir = std::env::temp_dir().join(format!("clastar-collab-rs-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let png = b"\x89PNG\r\n\x1a\nDEMO";
        let meta = br#"{"animation":{"frametime":2}}"#;
        fs::write(dir.join("texture.png"), png).unwrap();
        fs::write(dir.join("texture.png.mcmeta"), meta).unwrap();
        let receipt = serde_json::json!({
            "schemaVersion": 1,
            "assetRef": "clastar://asset/1/2/3/4",
            "resourceLocation": "examplemod:item/sea_singularity",
            "files": {
                "texture": { "relativePath": "texture.png", "sha256": sha256_hex(png), "size": png.len() },
                "animationMeta": { "relativePath": "texture.png.mcmeta", "sha256": sha256_hex(meta), "size": meta.len() }
            }
        });
        let receipt_path = dir.join("receipt.json");
        fs::write(&receipt_path, serde_json::to_string_pretty(&receipt).unwrap()).unwrap();

        let verified = verify_staged_receipt(&receipt_path).expect("valid receipt should pass");
        assert_eq!(verified["ok"], serde_json::json!(true));
        assert!(verified["mcmetaText"].as_str().unwrap().contains("frametime"));

        // Tamper PNG -> must fail with ARTIFACT_DIGEST_MISMATCH
        fs::write(dir.join("texture.png"), b"\x89PNG\r\n\x1a\nEVIL").unwrap();
        let err = verify_staged_receipt(&receipt_path).unwrap_err();
        assert_eq!(err.1, "ARTIFACT_DIGEST_MISMATCH");

        let _ = fs::remove_dir_all(&dir);
    }
}
