// 内嵌回环 HTTP 服务：静态文件 + /api/llm 代理。
// 安全模型与 serve.py 对齐：host 白名单、Origin 校验、限流、体积上限、不记录密钥。
use std::collections::HashMap;
use std::io::Read;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};
use tiny_http::{Header, Method, Response, Server, StatusCode};

use crate::collab;
use crate::collab_host;
use crate::download_settings;
use crate::local_packs;
use crate::mod_workspace::{self, Action, ApiError, Workspace};

const ALLOWED_HOSTS: &[&str] = &[
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.deepseek.com",
    "api.moonshot.cn",
    "api.siliconflow.cn",
    "open.bigmodel.cn",
    "dashscope.aliyuncs.com",
    "localhost",
    "127.0.0.1",
    "::1",
];
const LOOPBACK: &[&str] = &["localhost", "127.0.0.1", "::1"];
const MAX_DOWNLOAD_SETTINGS_BODY: usize = 16 * 1024;
const MAX_BODY: usize = 8 * 1024 * 1024;
const RATE_LIMIT: usize = 120;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(180);

type RateMap = Mutex<HashMap<String, Vec<Instant>>>;

const PREFERRED_PORTS: &[u16] = &[28766, 28767, 28768, 28769, 28770];

fn bind_loopback_listener() -> Result<TcpListener, std::io::Error> {
    if let Ok(raw) = std::env::var("CLASTAR_DESKTOP_PORT") {
        if let Ok(p) = raw.trim().parse::<u16>() {
            if p > 0 {
                if let Ok(l) = TcpListener::bind(("127.0.0.1", p)) {
                    return Ok(l);
                }
            }
        }
    }
    for &p in PREFERRED_PORTS {
        if let Ok(l) = TcpListener::bind(("127.0.0.1", p)) {
            return Ok(l);
        }
    }
    TcpListener::bind("127.0.0.1:0")
}

enum FolderPicker {
    ModWorkspace,
    DownloadSettings,
}

type FolderPickRequest = (FolderPicker, tiny_http::Request);

pub fn start(
    dist: PathBuf,
    app_data_dir: PathBuf,
    download_settings: Arc<download_settings::Store>,
) -> Result<(u16, String, std::thread::JoinHandle<()>), Box<dyn std::error::Error + Send + Sync>> {
    let listener = bind_loopback_listener()?;
    start_with_listener(listener, dist, app_data_dir, download_settings)
}

pub(crate) fn start_with_listener(
    listener: TcpListener,
    dist: PathBuf,
    app_data_dir: PathBuf,
    download_settings: Arc<download_settings::Store>,
) -> Result<(u16, String, std::thread::JoinHandle<()>), Box<dyn std::error::Error + Send + Sync>> {
    let port = listener.local_addr()?.port();
    let server = Server::from_listener(listener, None)?;
    let rate: RateMap = Mutex::new(HashMap::new());

    // 每次启动生成新的应用会话令牌。token 只由 Tauri initialization_script
    // 注入可信顶级窗口，并为同源工作区请求添加 X-Clastar-Session header；
    // 普通浏览器标签页或 DSH 插件即使能访问回环端口，也无法直接获得写回能力。
    let session_token = new_session_token();
    let expected_host = format!("127.0.0.1:{port}");
    let expected_origin = format!("http://127.0.0.1:{port}");
    let desktop_collab = Arc::new(collab::DesktopCollab::new(app_data_dir.clone()));
    let embedded_host = Arc::new(collab_host::EmbeddedCollabHost::new(dist.clone(), app_data_dir.clone()));
    let local_packs = Arc::new(local_packs::LocalPacks::new(app_data_dir.clone()));
    let workspace = Arc::new(Workspace::new(app_data_dir));

    // 原生文件夹选择器在独立线程中串行执行；请求通过 channel 交给它，
    // tiny_http 的接收循环不会因为对话框打开而停摆。
    let (pick_tx, pick_rx) = std::sync::mpsc::channel::<FolderPickRequest>();
    let pick_workspace = Arc::clone(&workspace);
    std::thread::Builder::new()
        .name("clastar-mod-picker".to_string())
        .spawn(move || {
            while let Ok((picker, req)) = pick_rx.recv() {
                let result = match picker {
                    FolderPicker::ModWorkspace => pick_workspace.pick(),
                    FolderPicker::DownloadSettings => {
                        mod_workspace::pick_native_folder("选择下载保存文件夹").map(|folder| {
                            serde_json::json!({"folder": folder.map(|p| p.to_string_lossy().into_owned())})
                        })
                    }
                };
                let (status, body) = match result {
                    Ok(value) => (200, value),
                    Err(err) => (err.status, err.body()),
                };
                let _ = req.respond(json_response(status, &body));
            }
        })?;

    let session_for_api = session_token.clone();
    let handle = std::thread::spawn(move || {
        for req in server.incoming_requests() {
            let path = req.url().split('?').next().unwrap_or("/").to_string();
            let method = req.method().clone();
            if path == "/api/llm/health" && method == Method::Get {
                health(req);
            } else if path == "/api/llm" && method == Method::Post {
                proxy(req, &rate);
            } else if path == "/api/llm" && method == Method::Options {
                preflight(req);
            } else if path == "/api/mod-workspace/health" && method == Method::Get {
                mod_workspace_health(req, &expected_host, &expected_origin, &session_for_api);
            } else if path == "/api/mod-workspace" && method == Method::Post {
                mod_workspace_action(
                    req,
                    Arc::clone(&workspace),
                    &pick_tx,
                    &expected_host,
                    &expected_origin,
                    &session_for_api,
                );
            } else if path == "/api/mod-workspace" {
                let _ = req.respond(json_response(
                    405,
                    &serde_json::json!({"error": "不支持的请求方法"}),
                ));
            } else if path == "/api/download-settings" || path == "/api/download-settings/pick-folder" {
                handle_download_settings(
                    req,
                    &path,
                    &download_settings,
                    &pick_tx,
                    &expected_host,
                    &expected_origin,
                    &session_for_api,
                );
            } else if path == "/api/local-packs" || path.starts_with("/api/local-packs/") {
                local_packs::handle(
                    req,
                    Arc::clone(&local_packs),
                    &expected_host,
                    &expected_origin,
                    &session_for_api,
                );
            } else if path == "/api/desktop-collab" || path.starts_with("/api/desktop-collab/") {
                collab::handle_desktop_control(
                    req,
                    &path,
                    Arc::clone(&desktop_collab),
                    Arc::clone(&embedded_host),
                    &expected_host,
                    &expected_origin,
                    &session_for_api,
                );
            } else if path.starts_with("/api/collab/v1/") {
                collab::handle_proxy(
                    req,
                    Arc::clone(&desktop_collab),
                    &expected_host,
                    &expected_origin,
                    &session_for_api,
                );
            } else if path == "/api/dsh/health" && method == Method::Get {
                dsh_health(req);
            } else if path == "/api/dsh/assets" && method == Method::Get {
                dsh_get(req);
            } else if path == "/api/dsh/assets" && method == Method::Post {
                dsh_sync(req);
            } else if path == "/api/dsh/assets" && method == Method::Options {
                preflight(req);
            } else if method == Method::Get || method == Method::Head {
                serve_static(req, &dist, &path);
            } else {
                let _ = req.respond(Response::from_string("not found").with_status_code(404));
            }
        }
    });
    Ok((port, session_token, handle))
}

pub fn set_owner_hwnd(raw: isize) {
    mod_workspace::set_owner_hwnd(raw);
}

fn new_session_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let mut first = RandomState::new().build_hasher();
    first.write_u128(now.as_nanos());
    first.write_u32(std::process::id());
    first.write_usize(&now as *const _ as usize);
    let mut second = RandomState::new().build_hasher();
    second.write_u64(first.finish());
    second.write_u128(now.as_nanos());

    let mut hasher = Sha256::new();
    hasher.update(b"clastar-studio-session-v1\0");
    hasher.update(first.finish().to_le_bytes());
    hasher.update(second.finish().to_le_bytes());
    hasher.update(now.as_nanos().to_le_bytes());
    hex_lower(&hasher.finalize()[..24])
}

fn hex_lower(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0F) as usize] as char);
    }
    out
}

// ── Static files ────────────────────────────────────────────────────────
fn serve_static(req: tiny_http::Request, dist: &Path, path: &str) {
    let rel = if path == "/" {
        "index.html"
    } else {
        path.trim_start_matches('/')
    };
    // 防路径穿越
    let file = dist.join(rel);
    let canon = match file.canonicalize() {
        Ok(c) => c,
        Err(_) => {
            let _ = req.respond(Response::from_string("not found").with_status_code(404));
            return;
        }
    };
    let dist_canon = dist.canonicalize().unwrap_or_else(|_| dist.to_path_buf());
    if !canon.starts_with(&dist_canon) || !canon.is_file() {
        let _ = req.respond(Response::from_string("not found").with_status_code(404));
        return;
    }
    let mime = mime_for(&canon);
    let data = match std::fs::read(&canon) {
        Ok(d) => d,
        Err(_) => {
            let _ = req.respond(Response::from_string("read error").with_status_code(500));
            return;
        }
    };
    let len = data.len();
    let resp = Response::from_data(data)
        .with_header(Header::from_bytes("Content-Type", mime).unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
        .with_header(Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap())
        .with_header(Header::from_bytes("Referrer-Policy", "no-referrer").unwrap())
        .with_header(Header::from_bytes("Content-Length", len.to_string()).unwrap());
    let _ = req.respond(resp);
}

fn constant_time_eq(left: &str, right: &str) -> bool {
    let left = left.as_bytes();
    let right = right.as_bytes();
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for index in 0..left.len() {
        diff |= left[index] ^ right[index];
    }
    diff == 0
}

fn mime_for(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "webp" => "image/webp",
        "zip" => "application/zip",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "mcmeta" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

// ── /api/llm/health ─────────────────────────────────────────────────────
fn health(req: tiny_http::Request) {
    let hosts = allowed_hosts();
    let body = serde_json::json!({
        "ok": true,
        "desktop": true,
        "proxy": true,
        "loopback": true,
        "allowHosts": hosts,
        "lanEnabled": false,
    });
    let _ = req.respond(json_response(200, &body));
}

// ── /api/mod-workspace ──────────────────────────────────────────────────
fn mod_workspace_health(
    req: tiny_http::Request,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    if let Err(err) = check_api_security(&req, expected_host, expected_origin, "", false) {
        let _ = req.respond(json_response(err.status, &err.body()));
        return;
    }
    // 普通浏览器直接访问回环端口时没有初始化脚本注入的 header，只报告
    // 只读可用性，不提供 pick/read/apply 入口。
    let authorized = header_val(&req, "x-clastar-session")
        .map(|value| constant_time_eq(&value, session_token))
        .unwrap_or(false);
    let _ = req.respond(json_response(
        200,
        &serde_json::json!({"available": authorized}),
    ));
}

fn mod_workspace_action(
    mut req: tiny_http::Request,
    workspace: Arc<Workspace>,
    pick_tx: &std::sync::mpsc::Sender<FolderPickRequest>,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    if let Err(err) = check_api_security(&req, expected_host, expected_origin, session_token, true)
    {
        let _ = req.respond(json_response(err.status, &err.body()));
        return;
    }
    if !has_json_content_type(&req) {
        let _ = req.respond(json_response(
            415,
            &serde_json::json!({"error": "Content-Type 必须是 application/json"}),
        ));
        return;
    }
    if let Some(raw_len) = header_val(&req, "content-length") {
        if let Ok(len) = raw_len.trim().parse::<usize>() {
            if len > mod_workspace::MAX_REQUEST_BODY {
                let _ = req.respond(json_response(
                    413,
                    &serde_json::json!({"error": "请求体超过大小上限"}),
                ));
                return;
            }
        }
    }

    let mut raw = Vec::new();
    if req
        .as_reader()
        .take(mod_workspace::MAX_REQUEST_BODY as u64 + 1)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() > mod_workspace::MAX_REQUEST_BODY
    {
        let _ = req.respond(json_response(
            413,
            &serde_json::json!({"error": "请求体超过大小上限"}),
        ));
        return;
    }

    let action = match mod_workspace::parse_action(&raw) {
        Ok(action) => action,
        Err(err) => {
            let _ = req.respond(json_response(err.status, &err.body()));
            return;
        }
    };

    if matches!(action, Action::Pick) {
        enqueue_folder_picker(req, FolderPicker::ModWorkspace, pick_tx);
        return;
    }

    let (status, body) = match mod_workspace::execute(&workspace, action) {
        Ok(value) => (200, value),
        Err(err) => (err.status, err.body()),
    };
    let _ = req.respond(json_response(status, &body));
}

fn enqueue_folder_picker(
    req: tiny_http::Request,
    picker: FolderPicker,
    pick_tx: &std::sync::mpsc::Sender<FolderPickRequest>,
) {
    // 原生选择器在专用线程运行；这里只投递，不阻塞 tiny_http 循环。
    if let Err(err) = pick_tx.send((picker, req)) {
        let (_, req) = err.0;
        let _ = req.respond(json_response(
            500,
            &serde_json::json!({"error": "系统文件夹选择器不可用，请重启应用"}),
        ));
    }
}

fn handle_download_settings(
    mut req: tiny_http::Request,
    path: &str,
    store: &download_settings::Store,
    pick_tx: &std::sync::mpsc::Sender<FolderPickRequest>,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    let security = if req.method() == &Method::Get {
        check_api_get_security(&req, expected_host, expected_origin, session_token)
    } else {
        check_api_security(&req, expected_host, expected_origin, session_token, true)
    };
    if let Err(err) = security {
        let _ = req.respond(json_response(err.status, &err.body()));
        return;
    }

    let result = match (path, req.method()) {
        ("/api/download-settings", Method::Get) => Ok(store.snapshot()),
        ("/api/download-settings", Method::Put) => put_download_settings(&mut req, store),
        ("/api/download-settings/pick-folder", Method::Post) => {
            enqueue_folder_picker(req, FolderPicker::DownloadSettings, pick_tx);
            return;
        }
        _ => Err(ApiError::new(405, "不支持的请求方法")),
    };
    let (status, body) = match result {
        Ok(settings) => (200, serde_json::json!({
            "mode": settings.mode,
            "folder": settings.folder,
            "defaultFolder": download_settings::downloads_dir().to_string_lossy(),
        })),
        Err(err) => (err.status, err.body()),
    };
    let _ = req.respond(json_response(status, &body));
}

fn put_download_settings(
    req: &mut tiny_http::Request,
    store: &download_settings::Store,
) -> Result<download_settings::DownloadSettings, ApiError> {
    if !has_json_content_type(req) {
        return Err(ApiError::new(415, "Content-Type 必须是 application/json"));
    }
    if req.body_length().is_some_and(|len| len > MAX_DOWNLOAD_SETTINGS_BODY) {
        return Err(ApiError::new(413, "请求体超过大小上限"));
    }
    let mut raw = Vec::new();
    req.as_reader()
        .take(MAX_DOWNLOAD_SETTINGS_BODY as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|_| ApiError::new(400, "无法读取下载设置请求体"))?;
    if raw.len() > MAX_DOWNLOAD_SETTINGS_BODY {
        return Err(ApiError::new(413, "请求体超过大小上限"));
    }
    let settings: download_settings::DownloadSettings = serde_json::from_slice(&raw)
        .map_err(|_| ApiError::new(400, "请求体必须包含字符串 mode 和 folder"))?;
    store.update(&settings.mode, &settings.folder)
        .map_err(|err| ApiError::new(400, err))
}

/// 回环端口本身不足以区分「应用窗口」和「普通网页/本地进程」。
/// 严格校验 Host、Origin、Sec-Fetch-Site、Referer，并要求 Tauri
/// initialization_script 注入的 X-Clastar-Session；缺失该 header 返回 401。
fn check_api_security(
    req: &tiny_http::Request,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
    require_session: bool,
) -> Result<(), ApiError> {
    let actual_host = header_val(req, "host").unwrap_or_default();
    if !constant_time_eq(
        &actual_host.to_ascii_lowercase(),
        &expected_host.to_ascii_lowercase(),
    ) {
        return Err(ApiError::new(403, "Host 校验失败，已拒绝请求"));
    }

    match header_val(req, "origin").as_deref() {
        Some(value)
            if constant_time_eq(
                &value.to_ascii_lowercase(),
                &expected_origin.to_ascii_lowercase(),
            ) => {}
        Some(_) => return Err(ApiError::new(403, "跨来源请求已拒绝")),
        None if require_session => return Err(ApiError::new(403, "缺少 Origin，已拒绝跨来源请求")),
        None => {}
    }

    if let Some(site) = header_val(req, "sec-fetch-site") {
        let allowed = site.eq_ignore_ascii_case("same-origin")
            || (!require_session && site.eq_ignore_ascii_case("none"));
        if !allowed {
            return Err(ApiError::new(403, "跨站请求已拒绝"));
        }
    }

    if let Some(referer) = header_val(req, "referer") {
        let lower = referer.to_ascii_lowercase();
        let base = expected_origin.to_ascii_lowercase();
        let allowed = lower == base || lower.starts_with(&format!("{base}/"));
        if !allowed {
            return Err(ApiError::new(403, "Referer 校验失败，已拒绝请求"));
        }
    }

    if require_session {
        match header_val(req, "x-clastar-session") {
            None => {
                return Err(ApiError::new(
                    401,
                    "仅限像素工坊桌面窗口内使用（缺少应用会话）",
                ))
            }
            Some(value) if constant_time_eq(&value, session_token) => {}
            Some(_) => return Err(ApiError::new(403, "应用会话无效，请从桌面窗口重新打开")),
        }
    }
    Ok(())
}

/// 本地素材库健康检查：普通浏览器只拿到 `available:false`。
pub(crate) fn check_local_packs_health_security(
    req: &tiny_http::Request,
    expected_host: &str,
    expected_origin: &str,
) -> Result<(), ApiError> {
    check_api_security(req, expected_host, expected_origin, "", false)
}

/// 仅供 local-packs health 判断是否由可信窗口发起；常量时间比较。
pub(crate) fn session_token_matches(req: &tiny_http::Request, session_token: &str) -> bool {
    header_val(req, "x-clastar-session")
        .map(|value| constant_time_eq(&value, session_token))
        .unwrap_or(false)
}

/// local-packs 操作授权：GET 允许浏览器省略 Origin，PUT/DELETE 使用与
/// mod-workspace POST 完全相同的严格校验（Host + Origin + Session）。
pub(crate) fn check_local_packs_security(
    req: &tiny_http::Request,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
    method: &Method,
) -> Result<(), ApiError> {
    if method == &Method::Get {
        check_api_get_security(req, expected_host, expected_origin, session_token)
    } else {
        check_api_security(req, expected_host, expected_origin, session_token, true)
    }
}

/// GET 专用：浏览器同源 GET 通常不发送 Origin；Origin 缺失时以
/// `X-Clastar-Session` 作为同源能力凭据。Origin 若存在必须严格同源，
/// Sec-Fetch-Site / Referer 若存在也必须同源；会话始终必需。
/// 该函数不会放宽既有 mod-workspace POST 的 check_api_security。
fn check_api_get_security(
    req: &tiny_http::Request,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) -> Result<(), ApiError> {
    let actual_host = header_val(req, "host").unwrap_or_default();
    if !constant_time_eq(
        &actual_host.to_ascii_lowercase(),
        &expected_host.to_ascii_lowercase(),
    ) {
        return Err(ApiError::new(403, "Host 校验失败，已拒绝请求"));
    }

    let origin = header_val(req, "origin");
    let site = header_val(req, "sec-fetch-site");
    let referer = header_val(req, "referer");
    let same_origin_referer = |value: &str| {
        let lower = value.to_ascii_lowercase();
        let base = expected_origin.to_ascii_lowercase();
        lower == base || lower.starts_with(&format!("{base}/"))
    };

    if let Some(value) = origin.as_deref() {
        if !constant_time_eq(
            &value.to_ascii_lowercase(),
            &expected_origin.to_ascii_lowercase(),
        ) {
            return Err(ApiError::new(403, "跨来源请求已拒绝"));
        }
    }
    if let Some(value) = site.as_deref() {
        if !value.eq_ignore_ascii_case("same-origin") {
            return Err(ApiError::new(403, "跨站请求已拒绝"));
        }
    }
    if let Some(value) = referer.as_deref() {
        if !same_origin_referer(value) {
            return Err(ApiError::new(403, "Referer 校验失败，已拒绝请求"));
        }
    }

    match header_val(req, "x-clastar-session") {
        None => Err(ApiError::new(
            401,
            "仅限像素工坊桌面窗口内使用（缺少应用会话）",
        )),
        Some(value) if constant_time_eq(&value, session_token) => Ok(()),
        Some(_) => Err(ApiError::new(403, "应用会话无效，请从桌面窗口重新打开")),
    }
}

fn has_json_content_type(req: &tiny_http::Request) -> bool {
    header_val(req, "content-type")
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        })
        .unwrap_or(false)
}

// ── /api/llm OPTIONS ────────────────────────────────────────────────────
fn preflight(req: tiny_http::Request) {
    let origin = req
        .headers()
        .iter()
        .find(|h| h.field.equiv("origin"))
        .map(|h| h.value.as_str().to_string());
    let mut resp = Response::empty(204)
        .with_header(Header::from_bytes("Allow", "GET, POST, OPTIONS").unwrap());
    if let Some(o) = origin {
        resp = resp.with_header(Header::from_bytes("Access-Control-Allow-Origin", o).unwrap());
    }
    let _ = req.respond(resp);
}

// ── /api/llm POST proxy ─────────────────────────────────────────────────
fn proxy(mut req: tiny_http::Request, rate: &RateMap) {
    let ip = req
        .remote_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_default();
    if !rate_ok(rate, &ip) {
        let _ = req.respond(json_response(
            429,
            &serde_json::json!({"error": "rate limit exceeded"}),
        ));
        return;
    }
    // Origin 校验（与 serve.py 一致：缺失 Origin 放行，否则须等于 http://Host）
    let origin = header_val(&req, "origin");
    let host = header_val(&req, "host");
    if let Some(o) = &origin {
        let expected = format!("http://{}", host.unwrap_or_default());
        if o.trim_end_matches('/').to_lowercase() != expected.to_lowercase() {
            let _ = req.respond(json_response(
                403,
                &serde_json::json!({"error": "origin mismatch"}),
            ));
            return;
        }
    }
    // 读取并解析请求体
    let mut raw = Vec::new();
    if req
        .as_reader()
        .take(MAX_BODY as u64 + 1)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() > MAX_BODY
    {
        let _ = req.respond(json_response(
            413,
            &serde_json::json!({"error": "request body too large"}),
        ));
        return;
    }
    let payload: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(_) => {
            let _ = req.respond(json_response(
                400,
                &serde_json::json!({"error": "invalid json"}),
            ));
            return;
        }
    };
    let target = match payload.get("url").and_then(|v| v.as_str()) {
        Some(u) if !u.is_empty() => u.to_string(),
        _ => {
            let _ = req.respond(json_response(
                400,
                &serde_json::json!({"error": "invalid url"}),
            ));
            return;
        }
    };
    // 解析目标 URL，校验 scheme 与 host 白名单
    let parsed = match url::Url::parse(&target) {
        Ok(u) => u,
        Err(_) => {
            let _ = req.respond(json_response(
                400,
                &serde_json::json!({"error": "invalid url"}),
            ));
            return;
        }
    };
    let hostname = parsed.host_str().unwrap_or("").to_lowercase();
    let scheme = parsed.scheme();
    let loopback_target = LOOPBACK.contains(&hostname.as_str());
    if hostname.is_empty()
        || (scheme != "https" && !(scheme == "http" && loopback_target))
        || !allowed_hosts()
            .iter()
            .any(|h| h.eq_ignore_ascii_case(&hostname))
    {
        let _ = req.respond(json_response(
            403,
            &serde_json::json!({"error": "host not allowed"}),
        ));
        return;
    }
    // 构造上游请求
    let body_bytes = match payload.get("body") {
        None | Some(serde_json::Value::Null) => Vec::new(),
        Some(serde_json::Value::String(s)) => s.as_bytes().to_vec(),
        Some(v) => serde_json::to_vec(v).unwrap_or_default(),
    };
    if body_bytes.len() > MAX_BODY {
        let _ = req.respond(json_response(
            413,
            &serde_json::json!({"error": "request body too large"}),
        ));
        return;
    }
    let mut upstream = ureq::post(&target).timeout(UPSTREAM_TIMEOUT);
    // 转发 headers（丢弃 hop-by-hop 与 proxy-*，拒绝 CR/LF）
    let mut has_ct = false;
    if let Some(headers) = payload.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in headers {
            let kl = k.to_lowercase();
            let vs = match v.as_str() {
                Some(s) => s,
                None => continue,
            };
            if kl == "host"
                || kl == "connection"
                || kl == "content-length"
                || kl == "transfer-encoding"
                || kl == "keep-alive"
                || kl == "te"
                || kl == "trailer"
                || kl == "upgrade"
                || kl.starts_with("proxy-")
                || k.contains('\r')
                || k.contains('\n')
                || vs.contains('\r')
                || vs.contains('\n')
            {
                continue;
            }
            if kl == "content-type" {
                has_ct = true;
            }
            upstream = upstream.set(k, vs);
        }
    }
    if !has_ct {
        upstream = upstream.set("Content-Type", "application/json");
    }

    match upstream.send_bytes(&body_bytes) {
        Ok(resp) => relay(req, resp),
        Err(ureq::Error::Status(code, resp)) => relay_status(req, code, resp),
        Err(e) => {
            let reason = e.to_string().replace(['\r', '\n'], " ");
            let short: String = reason.chars().take(200).collect();
            let _ = req.respond(json_response(
                502,
                &serde_json::json!({"error": format!("upstream unreachable: {}", short)}),
            ));
        }
    }
}

fn relay(req: tiny_http::Request, resp: ureq::Response) {
    let ct = resp
        .header("Content-Type")
        .unwrap_or("application/json")
        .to_string();
    let status = resp.status();
    let reader = resp.into_reader();
    let r = Response::new(
        StatusCode(status),
        vec![
            Header::from_bytes("Content-Type", ct).unwrap(),
            Header::from_bytes("Cache-Control", "no-store").unwrap(),
        ],
        reader,
        None,
        None,
    );
    let _ = req.respond(r);
}

fn relay_status(req: tiny_http::Request, code: u16, resp: ureq::Response) {
    let ct = resp
        .header("Content-Type")
        .unwrap_or("application/json")
        .to_string();
    let reader = resp.into_reader();
    let r = Response::new(
        StatusCode(code),
        vec![Header::from_bytes("Content-Type", ct).unwrap()],
        reader,
        None,
        None,
    );
    let _ = req.respond(r);
}

// ── Helpers ─────────────────────────────────────────────────────────────
fn allowed_hosts() -> Vec<String> {
    let mut hosts: Vec<String> = ALLOWED_HOSTS.iter().map(|s| s.to_string()).collect();
    if let Ok(extra) = std::env::var("CLASTAR_LLM_ALLOW_HOSTS") {
        for h in extra.split(',') {
            let h = h.trim().to_lowercase();
            if !h.is_empty() {
                hosts.push(h);
            }
        }
    }
    hosts.sort();
    hosts
}

fn rate_ok(rate: &RateMap, ip: &str) -> bool {
    let now = Instant::now();
    let mut map = rate.lock().unwrap();
    let hits = map.entry(ip.to_string()).or_default();
    hits.retain(|t| now.duration_since(*t) < RATE_WINDOW);
    if hits.len() >= RATE_LIMIT {
        return false;
    }
    hits.push(now);
    if map.len() > 4096 {
        map.retain(|_, v| !v.is_empty());
    }
    true
}

fn header_val(req: &tiny_http::Request, name: &'static str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.as_str().to_string())
}

fn json_response(code: u16, body: &serde_json::Value) -> Response<std::io::Cursor<Vec<u8>>> {
    let data = serde_json::to_vec(body).unwrap_or_default();
    let len = data.len();
    Response::from_data(data)
        .with_status_code(code)
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Content-Length", len.to_string()).unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
}

// ── /api/dsh/* 资产索引本地桥接 ─────────────────────────────────────────────
const DSH_MAX_BODY: usize = 32 * 1024 * 1024;

fn dsh_bridge_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("CLASTAR_DSH_BRIDGE_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".clastar-studio")
        .join("dsh-bridge")
}

fn safe_rel_path(raw: &str) -> Option<PathBuf> {
    let norm = raw.replace('\\', "/");
    let trimmed = norm.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed.contains(':')
        || trimmed.contains('\0')
    {
        return None;
    }
    let mut rel = PathBuf::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return None;
        }
        rel.push(seg);
    }
    if rel.as_os_str().is_empty() {
        None
    } else {
        Some(rel)
    }
}

fn decode_b64(input: &str) -> Result<Vec<u8>, ()> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xFF) as u8);
        }
    }
    Ok(out)
}

fn dsh_health(req: tiny_http::Request) {
    let dir = dsh_bridge_dir();
    let idx = dir.join("index.json");
    let mut assets_count = 0usize;
    let mut models_count = 0usize;
    let mut generated_at = serde_json::Value::Null;
    let index_exists = idx.is_file();
    if index_exists {
        if let Ok(text) = std::fs::read_to_string(&idx) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                assets_count = val["counts"]["assets"]
                    .as_u64()
                    .map(|n| n as usize)
                    .unwrap_or_else(|| val["assets"].as_array().map(|a| a.len()).unwrap_or(0));
                models_count = val["counts"]["models"]
                    .as_u64()
                    .map(|n| n as usize)
                    .unwrap_or_else(|| val["models"].as_array().map(|a| a.len()).unwrap_or(0));
                generated_at = val["generatedAt"].clone();
            }
        }
    }
    let body = serde_json::json!({
        "ok": true,
        "dir": dir.to_string_lossy(),
        "indexExists": index_exists,
        "assetsCount": assets_count,
        "modelsCount": models_count,
        "generatedAt": generated_at,
    });
    let _ = req.respond(json_response(200, &body));
}

fn dsh_get(req: tiny_http::Request) {
    let dir = dsh_bridge_dir();
    let idx = dir.join("index.json");
    if !idx.is_file() {
        let _ = req.respond(json_response(
            404,
            &serde_json::json!({"error": "index not synced yet"}),
        ));
        return;
    }
    match std::fs::read_to_string(&idx)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
    {
        Some(val) => {
            let _ = req.respond(json_response(
                200,
                &serde_json::json!({
                    "ok": true,
                    "dir": dir.to_string_lossy(),
                    "index": val,
                }),
            ));
        }
        None => {
            let _ = req.respond(json_response(
                500,
                &serde_json::json!({"error": "failed to read index"}),
            ));
        }
    }
}

fn dsh_sync(mut req: tiny_http::Request) {
    let origin = header_val(&req, "origin");
    let host = header_val(&req, "host");
    if let Some(o) = &origin {
        let expected = format!("http://{}", host.unwrap_or_default());
        if o.trim_end_matches('/').to_lowercase() != expected.to_lowercase() {
            let _ = req.respond(json_response(
                403,
                &serde_json::json!({"error": "origin mismatch"}),
            ));
            return;
        }
    }
    let mut raw = Vec::new();
    if req
        .as_reader()
        .take(DSH_MAX_BODY as u64 + 1)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() > DSH_MAX_BODY
    {
        let _ = req.respond(json_response(
            413,
            &serde_json::json!({"error": "request body too large"}),
        ));
        return;
    }
    let payload: serde_json::Value = match serde_json::from_slice(&raw) {
        Ok(v) => v,
        Err(_) => {
            let _ = req.respond(json_response(
                400,
                &serde_json::json!({"error": "invalid json"}),
            ));
            return;
        }
    };
    if !payload["index"].is_object() {
        let _ = req.respond(json_response(
            400,
            &serde_json::json!({"error": "missing index object"}),
        ));
        return;
    }
    let dir = dsh_bridge_dir();
    let files_dir = dir.join("files");
    if std::fs::create_dir_all(&dir).is_err() {
        let _ = req.respond(json_response(
            500,
            &serde_json::json!({"error": "failed to create bridge dir"}),
        ));
        return;
    }
    let prune = payload["prune"].as_bool().unwrap_or(true);
    if prune && files_dir.exists() {
        let _ = std::fs::remove_dir_all(&files_dir);
    }
    if std::fs::create_dir_all(&files_dir).is_err() {
        let _ = req.respond(json_response(
            500,
            &serde_json::json!({"error": "failed to create files dir"}),
        ));
        return;
    }
    let mut written = 0usize;
    if let Some(files) = payload["files"].as_array() {
        for item in files {
            let rel_str = match item["path"].as_str() {
                Some(s) => s,
                None => continue,
            };
            let rel = match safe_rel_path(rel_str) {
                Some(p) => p,
                None => {
                    let _ = req.respond(json_response(
                        400,
                        &serde_json::json!({"error": "invalid file path"}),
                    ));
                    return;
                }
            };
            let dest = files_dir.join(rel);
            if let Some(parent) = dest.parent() {
                if std::fs::create_dir_all(parent).is_err() {
                    let _ = req.respond(json_response(
                        500,
                        &serde_json::json!({"error": "failed to create file parent"}),
                    ));
                    return;
                }
            }
            let enc = item["encoding"].as_str().unwrap_or("utf8");
            let data = item["data"].as_str().unwrap_or("");
            if enc == "base64" {
                let bytes = match decode_b64(data) {
                    Ok(b) => b,
                    Err(_) => {
                        let _ = req.respond(json_response(
                            400,
                            &serde_json::json!({"error": "invalid base64 data"}),
                        ));
                        return;
                    }
                };
                if std::fs::write(&dest, bytes).is_err() {
                    let _ = req.respond(json_response(
                        500,
                        &serde_json::json!({"error": "write failed"}),
                    ));
                    return;
                }
            } else if std::fs::write(&dest, data.as_bytes()).is_err() {
                let _ = req.respond(json_response(
                    500,
                    &serde_json::json!({"error": "write failed"}),
                ));
                return;
            }
            written += 1;
        }
    }
    let index_tmp = dir.join("index.json.tmp");
    let index_final = dir.join("index.json");
    let index_text = match serde_json::to_string_pretty(&payload["index"]) {
        Ok(s) => s,
        Err(_) => {
            let _ = req.respond(json_response(
                500,
                &serde_json::json!({"error": "serialize index failed"}),
            ));
            return;
        }
    };
    if std::fs::write(&index_tmp, index_text).is_err()
        || std::fs::rename(&index_tmp, &index_final).is_err()
    {
        let _ = req.respond(json_response(
            500,
            &serde_json::json!({"error": "write index failed"}),
        ));
        return;
    }
    let assets_count = payload["index"]["counts"]["assets"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or_else(|| {
            payload["index"]["assets"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0)
        });
    let models_count = payload["index"]["counts"]["models"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or_else(|| {
            payload["index"]["models"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0)
        });
    let _ = req.respond(json_response(
        200,
        &serde_json::json!({
            "ok": true,
            "dir": dir.to_string_lossy(),
            "indexFile": index_final.to_string_lossy(),
            "writtenFiles": written,
            "assetsCount": assets_count,
            "modelsCount": models_count,
        }),
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn header(name: &str, value: &str) -> Header {
        Header::from_bytes(name, value).unwrap()
    }

    fn request(headers: Vec<Header>) -> tiny_http::Request {
        let mut mock = tiny_http::TestRequest::new()
            .with_method(Method::Post)
            .with_path("/api/mod-workspace");
        for header in headers {
            mock = mock.with_header(header);
        }
        mock.into()
    }

    fn valid_headers(token: &str) -> Vec<Header> {
        vec![
            header("Host", "127.0.0.1:28766"),
            header("Origin", "http://127.0.0.1:28766"),
            header("Sec-Fetch-Site", "same-origin"),
            header("X-Clastar-Session", token),
        ]
    }

    #[test]
    fn api_security_requires_exact_host_origin_and_session() {
        let host = "127.0.0.1:28766";
        let origin = "http://127.0.0.1:28766";
        let token = "test-token";

        assert!(
            check_api_security(&request(valid_headers(token)), host, origin, token, true).is_ok()
        );

        let mut missing_session = valid_headers(token);
        missing_session.retain(|value| !value.field.equiv("x-clastar-session"));
        assert_eq!(
            check_api_security(&request(missing_session), host, origin, token, true)
                .unwrap_err()
                .status,
            401
        );

        let mut wrong_origin = valid_headers(token);
        wrong_origin.retain(|value| !value.field.equiv("origin"));
        wrong_origin.push(header("Origin", "https://evil.example"));
        assert_eq!(
            check_api_security(&request(wrong_origin), host, origin, token, true)
                .unwrap_err()
                .status,
            403
        );

        let mut missing_origin = valid_headers(token);
        missing_origin.retain(|value| !value.field.equiv("origin"));
        assert_eq!(
            check_api_security(&request(missing_origin), host, origin, token, true)
                .unwrap_err()
                .status,
            403
        );

        let mut wrong_host = valid_headers(token);
        wrong_host.retain(|value| !value.field.equiv("host"));
        wrong_host.push(header("Host", "evil.example:28766"));
        assert_eq!(
            check_api_security(&request(wrong_host), host, origin, token, true)
                .unwrap_err()
                .status,
            403
        );

        let mut cross_site = valid_headers(token);
        cross_site.retain(|value| !value.field.equiv("sec-fetch-site"));
        cross_site.push(header("Sec-Fetch-Site", "cross-site"));
        assert_eq!(
            check_api_security(&request(cross_site), host, origin, token, true)
                .unwrap_err()
                .status,
            403
        );

        let mut wrong_token = valid_headers(token);
        wrong_token.retain(|value| !value.field.equiv("x-clastar-session"));
        wrong_token.push(header("X-Clastar-Session", "wrong"));
        assert_eq!(
            check_api_security(&request(wrong_token), host, origin, token, true)
                .unwrap_err()
                .status,
            403
        );
    }

    #[test]
    fn health_may_omit_session_but_not_mismatch_origin() {
        let host = "127.0.0.1:28766";
        let origin = "http://127.0.0.1:28766";
        let headers = vec![header("Host", host), header("Sec-Fetch-Site", "none")];
        assert!(check_api_security(&request(headers), host, origin, "token", false).is_ok());

        let headers = vec![
            header("Host", host),
            header("Origin", "https://evil.example"),
        ];
        assert_eq!(
            check_api_security(&request(headers), host, origin, "token", false)
                .unwrap_err()
                .status,
            403
        );
    }

    #[test]
    fn local_pack_get_requires_session_and_checks_same_origin_when_present() {
        let host = "127.0.0.1:28766";
        let origin = "http://127.0.0.1:28766";
        let token = "test-token";

        // 完整同源头。
        assert!(
            check_api_get_security(&request(valid_headers(token)), host, origin, token).is_ok()
        );

        // 浏览器 GET 省略 Origin，但 Sec-Fetch-Site 证明同源。
        let headers = vec![
            header("Host", host),
            header("Sec-Fetch-Site", "same-origin"),
            header("X-Clastar-Session", token),
        ];
        assert!(check_api_get_security(&request(headers), host, origin, token).is_ok());

        // 省略 Origin，但 Referer 同源。
        let headers = vec![
            header("Host", host),
            header("Referer", &format!("{origin}/")),
            header("X-Clastar-Session", token),
        ];
        assert!(check_api_get_security(&request(headers), host, origin, token).is_ok());

        // 有效会话令牌本身即可作为同源凭据。
        let headers = vec![header("Host", host), header("X-Clastar-Session", token)];
        assert!(check_api_get_security(&request(headers), host, origin, token).is_ok());

        // 无任何同源信号且无令牌。
        let headers = vec![header("Host", host)];
        assert_eq!(
            check_api_get_security(&request(headers), host, origin, token)
                .unwrap_err()
                .status,
            401
        );

        // 显式跨源 Origin 即使带令牌也拒绝。
        let mut headers = valid_headers(token);
        headers.retain(|header| !header.field.equiv("origin"));
        headers.push(header("Origin", "https://evil.example"));
        assert_eq!(
            check_api_get_security(&request(headers), host, origin, token)
                .unwrap_err()
                .status,
            403
        );

        // 跨站 Sec-Fetch-Site 即使带令牌也拒绝。
        let mut headers = valid_headers(token);
        headers.retain(|header| !header.field.equiv("sec-fetch-site"));
        headers.push(header("Sec-Fetch-Site", "cross-site"));
        assert_eq!(
            check_api_get_security(&request(headers), host, origin, token)
                .unwrap_err()
                .status,
            403
        );

        // 跨源 Referer 拒绝。
        let mut headers = valid_headers(token);
        headers.retain(|header| !header.field.equiv("origin"));
        headers.push(header("Referer", "https://evil.example/page"));
        assert_eq!(
            check_api_get_security(&request(headers), host, origin, token)
                .unwrap_err()
                .status,
            403
        );
    }

    #[test]
    fn content_type_must_be_json() {
        let req = request(vec![header(
            "Content-Type",
            "application/json; charset=utf-8",
        )]);
        assert!(has_json_content_type(&req));

        let req = request(vec![header("Content-Type", "text/plain")]);
        assert!(!has_json_content_type(&req));

        let req = request(Vec::new());
        assert!(!has_json_content_type(&req));
    }
}

#[cfg(test)]
mod http_tests {
    use super::*;
    use std::fs;

    static HTTP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let sequence = HTTP_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "clastar-http-test-{}-{}-{}",
            std::process::id(),
            label,
            sequence
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn status(result: Result<ureq::Response, ureq::Error>) -> u16 {
        match result {
            Ok(response) => response.status(),
            Err(ureq::Error::Status(code, _)) => code,
            Err(err) => panic!("transport error: {err}"),
        }
    }

    #[test]
    fn http_download_settings() {
        let app_data = temp_dir("download-settings");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let store = Arc::new(download_settings::Store::new(app_data.clone()));
        let (port, token, _handle) =
            start_with_listener(listener, temp_dir("dist"), app_data.clone(), store).unwrap();
        let origin = format!("http://127.0.0.1:{port}");
        let url = format!("{origin}/api/download-settings");
        assert_eq!(status(ureq::get(&url).call()), 401);
        let body = ureq::get(&url)
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap()
            .into_json::<serde_json::Value>()
            .unwrap();
        assert_eq!(body["mode"], "auto");
        assert_eq!(body["folder"], "");
        assert!(body["defaultFolder"].is_string());
        assert_eq!(status(ureq::post(&format!("{url}/pick-folder"))
            .set("Origin", &origin)
            .call()), 401);

        let put = || ureq::put(&url)
            .set("Origin", &origin)
            .set("X-Clastar-Session", &token);
        assert_eq!(status(put().set("Content-Type", "text/plain").send_string("{}")), 415);
        let json_put = || put().set("Content-Type", "application/json");
        assert_eq!(status(json_put().send_string(&" ".repeat(MAX_DOWNLOAD_SETTINGS_BODY + 1))), 413);
        assert_eq!(status(json_put().send_string(r#"{"mode":"auto","folder":"relative"}"#)), 400);
        let folder = app_data.to_string_lossy();
        let body = json_put()
            .send_json(serde_json::json!({"mode": "ask", "folder": folder}))
            .unwrap()
            .into_json::<serde_json::Value>()
            .unwrap();
        assert_eq!(body["mode"], "ask");
        assert_eq!(body["folder"], folder.as_ref());
        let reloaded = download_settings::Store::new(app_data.clone());
        assert_eq!(reloaded.snapshot().mode, "ask");
        reloaded.update("auto", &folder).unwrap();
        fs::write(app_data.join("export.png"), b"existing").unwrap();
        assert_eq!(reloaded.resolve(Path::new("export (1).png")), Some(app_data.join("export (1).png")));
    }

    #[test]
    fn http_health_and_session_gate() {
        let dist = temp_dir("dist");
        fs::write(
            dist.join("index.html"),
            "<!doctype html><title>test</title>",
        )
        .unwrap();
        let app_data = temp_dir("data");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let settings = Arc::new(download_settings::Store::new(app_data.clone()));
        let (port, token, _handle) = start_with_listener(listener, dist, app_data, settings).unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let origin = format!("http://127.0.0.1:{port}");

        let body = ureq::get(&format!("{base}/api/mod-workspace/health"))
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(body, r#"{"available":false}"#);

        let body = ureq::get(&format!("{base}/api/mod-workspace/health"))
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(body, r#"{"available":true}"#);

        let payload = r#"{"action":"list","rootId":"mw-0000000000000000"}"#;
        assert_eq!(
            status(
                ureq::post(&format!("{base}/api/mod-workspace"))
                    .set("Content-Type", "application/json")
                    .set("Origin", &origin)
                    .send_string(payload)
            ),
            401
        );

        assert_eq!(
            status(
                ureq::post(&format!("{base}/api/mod-workspace"))
                    .set("Content-Type", "application/json")
                    .set("Origin", "https://evil.example")
                    .set("X-Clastar-Session", &token)
                    .send_string(payload)
            ),
            403
        );

        assert_eq!(
            status(
                ureq::post(&format!("{base}/api/mod-workspace"))
                    .set("Content-Type", "application/json")
                    .set("Origin", &origin)
                    .set("X-Clastar-Session", &token)
                    .send_string(payload)
            ),
            404
        );

        let static_body = ureq::get(&format!("{base}/"))
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert!(static_body.contains("<title>test</title>"));
    }
}
