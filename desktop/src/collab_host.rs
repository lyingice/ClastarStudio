// 像素工坊桌面版内置协作主机（零命令行、零外部依赖）
// 点击「一键开启协作房间」后在局域网端口同时提供：
//   1) 像素工坊静态前端 (dist/)
//   2) 同源协作 API (/api/collab/v1/*)
// 支持 6 位房间口令扫码/链接免配置加入，数据持久化在 app_data_dir/collab-host/。

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{IpAddr, Ipv4Addr, TcpListener, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

const HOST_PORTS: &[u16] = &[28780, 28781, 28782, 28783, 28784, 28785];
const MAX_UPLOAD_BYTES: usize = 32 * 1024 * 1024;
const SESSION_COOKIE_NAME: &str = "clastar_collab_session";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostUser {
    id: String,
    email: String,
    display_name: String,
    role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostSession {
    token: String,
    csrf_token: String,
    user_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostUpload {
    id: String,
    workspace_id: String,
    uploader_id: String,
    kind: String,
    sha256: String,
    size: usize,
    status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostComment {
    id: String,
    card_id: String,
    revision_id: String,
    author_id: String,
    author_name: String,
    audience: String,
    body: String,
    frame_index: Option<i64>,
    x: Option<i64>,
    y: Option<i64>,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostRevision {
    id: String,
    workspace_id: String,
    card_id: String,
    parent_revision_id: Option<String>,
    author_id: String,
    author_name: String,
    manifest: serde_json::Value,
    review_status: String,
    review_note: Option<String>,
    assignee_id: Option<String>,
    released: bool,
    withdrawn: bool,
    published_at: Option<String>,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostCard {
    id: String,
    workspace_id: String,
    kind: String,
    title: String,
    head_revision_id: Option<String>,
    released_revision_id: Option<String>,
    released_resource_location: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostShare {
    id: String,
    workspace_id: String,
    card_id: String,
    revision_id: String,
    invited_email: String,
    allow_comments: bool,
    allow_source_download: bool,
    revoked: bool,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostAgentGrant {
    id: String,
    user_id: String,
    scope_type: String,
    workspace_id: String,
    label: String,
    token_hash: String,
    revoked: bool,
    expires_at: String,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostEvent {
    seq: u64,
    workspace_id: String,
    #[serde(rename = "type")]
    event_type: String,
    actor_id: String,
    payload: serde_json::Value,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostConflictBranch {
    id: String,
    workspace_id: String,
    card_id: String,
    base_revision_id: Option<String>,
    head_revision_id: Option<String>,
    author_id: String,
    author_name: String,
    title: String,
    manifest: serde_json::Value,
    status: String,
    created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostState {
    instance_id: String,
    workspace_id: String,
    workspace_name: String,
    room_code: String,
    default_guest_role: String,
    next_seq: u64,
    users: HashMap<String, HostUser>,
    sessions: HashMap<String, HostSession>,
    uploads: HashMap<String, HostUpload>,
    cards: HashMap<String, HostCard>,
    revisions: HashMap<String, HostRevision>,
    comments: Vec<HostComment>,
    shares: HashMap<String, HostShare>,
    grants: HashMap<String, HostAgentGrant>,
    events: Vec<HostEvent>,
    conflict_branches: HashMap<String, HostConflictBranch>,
}

struct RunningServer {
    port: u16,
    stop: Arc<AtomicBool>,
    server: Arc<Server>,
}

pub struct EmbeddedCollabHost {
    dist_dir: PathBuf,
    blobs_dir: PathBuf,
    state_path: PathBuf,
    state: Arc<Mutex<HostState>>,
    running: Mutex<Option<RunningServer>>,
}

impl EmbeddedCollabHost {
    pub fn new(dist_dir: PathBuf, app_data_dir: PathBuf) -> Self {
        let data_dir = app_data_dir.join("collab-host");
        let blobs_dir = data_dir.join("blobs");
        let _ = fs::create_dir_all(&blobs_dir);
        let state_path = data_dir.join("state.json");
        let loaded: HostState = fs::read_to_string(&state_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(Self::fresh_state);
        Self {
            dist_dir,
            blobs_dir,
            state_path,
            state: Arc::new(Mutex::new(loaded)),
            running: Mutex::new(None),
        }
    }

    fn fresh_state() -> HostState {
        let instance_id = gen_uuid();
        let ws_id = gen_uuid();
        let owner_id = gen_uuid();
        let owner = HostUser {
            id: owner_id.clone(),
            email: "host@local.clastar".to_string(),
            display_name: "房主（本机）".to_string(),
            role: "owner".to_string(),
        };
        let mut users = HashMap::new();
        users.insert(owner_id, owner);
        HostState {
            instance_id,
            workspace_id: ws_id,
            workspace_name: "本机协作房间".to_string(),
            room_code: gen_room_code(),
            default_guest_role: "editor".to_string(),
            next_seq: 1,
            users,
            sessions: HashMap::new(),
            uploads: HashMap::new(),
            cards: HashMap::new(),
            revisions: HashMap::new(),
            comments: Vec::new(),
            shares: HashMap::new(),
            grants: HashMap::new(),
            events: Vec::new(),
            conflict_branches: HashMap::new(),
        }
    }

    fn persist_state(state_path: &Path, st: &HostState) {
        if let Ok(text) = serde_json::to_string_pretty(st) {
            let tmp = state_path.with_extension("json.tmp");
            if fs::write(&tmp, text).is_ok() {
                let _ = fs::rename(&tmp, state_path);
            }
        }
    }

    pub fn status(&self) -> serde_json::Value {
        let guard = self.running.lock().unwrap();
        let st = self.state.lock().unwrap();
        if let Some(ref srv) = *guard {
            let port = srv.port;
            let ips = detect_lan_ipv4s();
            let lan_urls: Vec<String> = ips
                .iter()
                .map(|ip| format!("http://{ip}:{port}/#collab-join?code={}", st.room_code))
                .collect();
            let lan_bases: Vec<String> = ips.iter().map(|ip| format!("http://{ip}:{port}")).collect();
            serde_json::json!({
                "running": true,
                "port": port,
                "localBaseUrl": format!("http://127.0.0.1:{port}"),
                "instanceId": st.instance_id,
                "workspaceId": st.workspace_id,
                "workspaceName": st.workspace_name,
                "roomCode": st.room_code,
                "defaultGuestRole": st.default_guest_role,
                "memberCount": st.users.len(),
                "cardCount": st.cards.len(),
                "lanBases": lan_bases,
                "joinUrls": lan_urls,
            })
        } else {
            serde_json::json!({
                "running": false,
                "instanceId": st.instance_id,
                "workspaceId": st.workspace_id,
                "workspaceName": st.workspace_name,
                "roomCode": st.room_code,
                "memberCount": st.users.len(),
                "cardCount": st.cards.len(),
                "lanBases": [],
                "joinUrls": [],
            })
        }
    }

    pub fn start(
        &self,
        workspace_name: Option<String>,
        host_display_name: Option<String>,
        default_guest_role: Option<String>,
    ) -> Result<(serde_json::Value, String, String), String> {
        let (owner_token, instance_id) = {
            let mut st = self.state.lock().unwrap();
            if let Some(name) = workspace_name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                st.workspace_name = name.chars().take(60).collect();
            }
            if let Some(role) = default_guest_role {
                if matches!(role.as_str(), "editor" | "reviewer" | "viewer") {
                    st.default_guest_role = role;
                }
            }
            let owner_id = st
                .users
                .values()
                .find(|u| u.role == "owner")
                .map(|u| u.id.clone())
                .unwrap_or_else(|| {
                    let id = gen_uuid();
                    st.users.insert(
                        id.clone(),
                        HostUser {
                            id: id.clone(),
                            email: "host@local.clastar".to_string(),
                            display_name: "房主（本机）".to_string(),
                            role: "owner".to_string(),
                        },
                    );
                    id
                });
            if let Some(dn) = host_display_name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                if let Some(u) = st.users.get_mut(&owner_id) {
                    u.display_name = dn.chars().take(40).collect();
                }
            }
            let tok = format!("cs_host_{}", random_hex(24));
            let csrf = random_hex(16);
            st.sessions.insert(
                tok.clone(),
                HostSession {
                    token: tok.clone(),
                    csrf_token: csrf,
                    user_id: owner_id,
                },
            );
            Self::persist_state(&self.state_path, &st);
            (tok, st.instance_id.clone())
        };

        let mut guard = self.running.lock().unwrap();
        if guard.is_some() {
            drop(guard);
            return Ok((self.status(), owner_token, instance_id));
        }

        let listener = bind_lan_listener().map_err(|e| format!("无法绑定局域网协作端口: {e}"))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let server = Arc::new(Server::from_listener(listener, None).map_err(|e| e.to_string())?);
        let stop = Arc::new(AtomicBool::new(false));

        let srv_bg = Arc::clone(&server);
        let stop_bg = Arc::clone(&stop);
        let state_bg = Arc::clone(&self.state);
        let dist_bg = self.dist_dir.clone();
        let blobs_bg = self.blobs_dir.clone();
        let state_path_bg = self.state_path.clone();

        std::thread::Builder::new()
            .name("clastar-embedded-collab-host".to_string())
            .spawn(move || {
                while !stop_bg.load(Ordering::Relaxed) {
                    match srv_bg.recv_timeout(Duration::from_millis(250)) {
                        Ok(Some(req)) => {
                            handle_host_request(req, &dist_bg, &blobs_bg, &state_path_bg, &state_bg);
                        }
                        Ok(None) => {}
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| e.to_string())?;

        *guard = Some(RunningServer { port, stop, server });
        drop(guard);
        Ok((self.status(), owner_token, instance_id))
    }

    pub fn stop(&self) -> serde_json::Value {
        let mut guard = self.running.lock().unwrap();
        if let Some(srv) = guard.take() {
            srv.stop.store(true, Ordering::Relaxed);
            srv.server.unblock();
        }
        drop(guard);
        self.status()
    }

    pub fn rotate_room_code(&self) -> serde_json::Value {
        {
            let mut st = self.state.lock().unwrap();
            st.room_code = gen_room_code();
            Self::persist_state(&self.state_path, &st);
        }
        self.status()
    }
}

fn bind_lan_listener() -> Result<TcpListener, std::io::Error> {
    for &p in HOST_PORTS {
        if let Ok(l) = TcpListener::bind(("0.0.0.0", p)) {
            return Ok(l);
        }
    }
    TcpListener::bind("0.0.0.0:0")
}

pub fn detect_lan_ipv4s() -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    // 1. Primary outbound interface IP via UDP connect trick (no packet sent)
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let IpAddr::V4(v4) = addr.ip() {
                    if is_usable_lan_v4(v4) {
                        found.push(v4.to_string());
                    }
                }
            }
        }
    }
    // 2. On Windows, parse ipconfig output to also catch hotspot / Wi-Fi adapters
    #[cfg(windows)]
    {
        if let Ok(out) = std::process::Command::new("ipconfig").output() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                if line.contains("IPv4") || line.contains("IP Address") {
                    if let Some((_, rhs)) = line.rsplit_once(':') {
                        let cand = rhs.trim().trim_end_matches("(Preferred)").trim();
                        if let Ok(v4) = cand.parse::<Ipv4Addr>() {
                            let s = v4.to_string();
                            if is_usable_lan_v4(v4) && !found.contains(&s) {
                                found.push(s);
                            }
                        }
                    }
                }
            }
        }
    }
    if found.is_empty() {
        found.push("127.0.0.1".to_string());
    }
    found
}

fn is_usable_lan_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    !ip.is_loopback() && !(o[0] == 169 && o[1] == 254) && !ip.is_unspecified()
}

fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Simple UTC ISO-8601 formatter (Howard Hinnant civil_from_days)
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let yr = if m <= 2 { y + 1 } else { y };
    format!("{yr:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn random_hex(nbytes: usize) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    let mut out = String::with_capacity(nbytes * 2);
    let mut counter: u64 = 0;
    while out.len() < nbytes * 2 {
        counter += 1;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let mut h = RandomState::new().build_hasher();
        h.write_u128(now);
        h.write_u64(counter);
        h.write_u32(std::process::id());
        let mut sha = Sha256::new();
        sha.update(h.finish().to_le_bytes());
        sha.update(now.to_le_bytes());
        for b in sha.finalize() {
            if out.len() >= nbytes * 2 {
                break;
            }
            out.push_str(&format!("{b:02x}"));
        }
    }
    out
}

fn gen_uuid() -> String {
    let h = random_hex(16);
    format!("{}-{}-4{}-a{}-{}", &h[0..8], &h[8..12], &h[13..16], &h[17..20], &h[20..32])
}

fn gen_room_code() -> String {
    const ALPH: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw = random_hex(8);
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(6);
    for i in 0..6 {
        let idx = ((bytes[i * 2] as usize) * 17 + (bytes[i * 2 + 1] as usize)) % ALPH.len();
        out.push(ALPH[idx] as char);
    }
    out
}

fn sha256_hex(data: &[u8]) -> String {
    let d = Sha256::digest(data);
    let mut s = String::with_capacity(64);
    for b in d {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn header_of(req: &Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn extract_cookie(req: &Request) -> Option<String> {
    let raw = header_of(req, "Cookie")?;
    for part in raw.split(';') {
        if let Some((k, v)) = part.split_once('=') {
            if k.trim() == SESSION_COOKIE_NAME {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn json_resp(status: u16, body: &serde_json::Value, set_cookie: Option<&str>) -> Response<std::io::Cursor<Vec<u8>>> {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let mut r = Response::from_data(bytes).with_status_code(StatusCode(status));
    if let Ok(h) = Header::from_bytes("Content-Type", "application/json; charset=utf-8") {
        r.add_header(h);
    }
    if let Ok(h) = Header::from_bytes("Cache-Control", "private, no-store") {
        r.add_header(h);
    }
    if let Some(sc) = set_cookie {
        if let Ok(h) = Header::from_bytes("Set-Cookie", sc.as_bytes()) {
            r.add_header(h);
        }
    }
    r
}

fn err_resp(status: u16, code: &str, msg: &str) -> Response<std::io::Cursor<Vec<u8>>> {
    json_resp(status, &serde_json::json!({"code": code, "message": msg, "details": {}}), None)
}

fn read_body(req: &mut Request) -> Result<Vec<u8>, Response<std::io::Cursor<Vec<u8>>>> {
    let mut buf = Vec::new();
    req.as_reader()
        .take((MAX_UPLOAD_BYTES + 1) as u64)
        .read_to_end(&mut buf)
        .map_err(|_| err_resp(400, "BODY_ERROR", "读取请求体失败"))?;
    if buf.len() > MAX_UPLOAD_BYTES {
        return Err(err_resp(413, "PAYLOAD_TOO_LARGE", "上传体积超过 32 MiB 上限"));
    }
    Ok(buf)
}

fn emit_event(st: &mut HostState, event_type: &str, actor_id: &str, payload: serde_json::Value) {
    st.next_seq += 1;
    let seq = st.next_seq;
    st.events.push(HostEvent {
        seq,
        workspace_id: st.workspace_id.clone(),
        event_type: event_type.to_string(),
        actor_id: actor_id.to_string(),
        payload,
        created_at: now_iso(),
    });
    if st.events.len() > 2000 {
        let drop_n = st.events.len() - 1000;
        st.events.drain(0..drop_n);
    }
}

fn handle_host_request(
    mut req: Request,
    dist_dir: &Path,
    blobs_dir: &Path,
    state_path: &Path,
    state: &Arc<Mutex<HostState>>,
) {
    let raw_url = req.url().to_string();
    let (path, query) = raw_url.split_once('?').unwrap_or((&raw_url, ""));
    let method = req.method().clone();

    if !path.starts_with("/api/collab/v1") {
        if method == Method::Get || method == Method::Head {
            serve_static_file(req, dist_dir, path);
        } else {
            let _ = req.respond(err_resp(404, "NOT_FOUND", "Not found"));
        }
        return;
    }

    let sub = path.strip_prefix("/api/collab/v1").unwrap_or("");
    let resp = dispatch_api(&mut req, method, sub, query, blobs_dir, state_path, state);
    let _ = req.respond(resp);
}

fn dispatch_api(
    req: &mut Request,
    method: Method,
    sub: &str,
    query: &str,
    blobs_dir: &Path,
    state_path: &Path,
    state: &Arc<Mutex<HostState>>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    if sub == "/instance" && method == Method::Get {
        let st = state.lock().unwrap();
        return json_resp(
            200,
            &serde_json::json!({
                "instanceId": st.instance_id,
                "apiVersion": "1",
                "hostMode": "embedded",
                "workspaceName": st.workspace_name,
                "authModes": ["room", "dev"],
                "limits": {
                    "maxObjectBytes": MAX_UPLOAD_BYTES,
                    "maxMcmetaBytes": 65536,
                    "maxPngPixels": 16777216,
                    "uploadLeaseHours": 24
                }
            }),
            None,
        );
    }

    if sub == "/session" && method == Method::Get {
        let st = state.lock().unwrap();
        let sess = extract_cookie(req).and_then(|t| st.sessions.get(&t));
        if let Some(s) = sess {
            if let Some(u) = st.users.get(&s.user_id) {
                return json_resp(
                    200,
                    &serde_json::json!({
                        "authenticated": true,
                        "instanceId": st.instance_id,
                        "csrfToken": s.csrf_token,
                        "authModes": ["room", "dev"],
                        "user": {
                            "id": u.id,
                            "email": u.email,
                            "displayName": u.display_name,
                            "issuer": "embedded://local",
                            "subject": u.id
                        }
                    }),
                    None,
                );
            }
        }
        return json_resp(
            200,
            &serde_json::json!({
                "authenticated": false,
                "instanceId": st.instance_id,
                "csrfToken": null,
                "user": null,
                "authModes": ["room", "dev"]
            }),
            None,
        );
    }

    // 6 位房间口令一键加入（新手零门槛入口）
    if (sub == "/auth/room/join" || sub == "/auth/dev/login") && method == Method::Post {
        let raw = match read_body(req) {
            Ok(b) => b,
            Err(r) => return r,
        };
        let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let mut st = state.lock().unwrap();
        if sub == "/auth/room/join" {
            let code = body.get("roomCode").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
            if code != st.room_code {
                return err_resp(403, "INVALID_ROOM_CODE", "房间口令不正确或已刷新，请向房主获取最新口令");
            }
        }
        let name = body
            .get("displayName")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("协作者")
            .chars()
            .take(40)
            .collect::<String>();
        let email = body
            .get("email")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("guest-{}@room.local", &random_hex(4)));

        let user_id = if let Some(existing) = st.users.values().find(|u| u.email == email) {
            existing.id.clone()
        } else {
            let uid = gen_uuid();
            let role = st.default_guest_role.clone();
            st.users.insert(
                uid.clone(),
                HostUser {
                    id: uid.clone(),
                    email: email.clone(),
                    display_name: name.clone(),
                    role: role.clone(),
                },
            );
            emit_event(&mut st, "member.joined", &uid, serde_json::json!({"userId": uid, "role": role}));
            uid
        };
        if let Some(u) = st.users.get_mut(&user_id) {
            u.display_name = name;
        }
        let u = st.users.get(&user_id).unwrap().clone();
        let tok = format!("cs_room_{}", random_hex(24));
        let csrf = random_hex(16);
        st.sessions.insert(
            tok.clone(),
            HostSession {
                token: tok.clone(),
                csrf_token: csrf.clone(),
                user_id: u.id.clone(),
            },
        );
        EmbeddedCollabHost::persist_state(state_path, &st);
        let cookie = format!("{SESSION_COOKIE_NAME}={tok}; Path=/; Max-Age=1209600; HttpOnly; SameSite=Lax");
        return json_resp(
            200,
            &serde_json::json!({
                "authenticated": true,
                "instanceId": st.instance_id,
                "csrfToken": csrf,
                "user": {
                    "id": u.id,
                    "email": u.email,
                    "displayName": u.display_name,
                    "issuer": "embedded://local",
                    "subject": u.id
                }
            }),
            Some(&cookie),
        );
    }

    if sub == "/auth/logout" && method == Method::Post {
        let mut st = state.lock().unwrap();
        if let Some(tok) = extract_cookie(req) {
            st.sessions.remove(&tok);
            EmbeddedCollabHost::persist_state(state_path, &st);
        }
        let clear = format!("{SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax");
        return json_resp(200, &serde_json::json!({"loggedOut": true}), Some(&clear));
    }

    // ── Agent Bearer Token 只读交付接口 ────────────────────────────────
    if sub.starts_with("/agent/assets") && method == Method::Get {
        return handle_agent_routes(req, sub, query, blobs_dir, state);
    }

    // ── 需要登录会话的路由 ──────────────────────────────────────────────
    let (user, csrf_expected) = {
        let st = state.lock().unwrap();
        let Some(tok) = extract_cookie(req) else {
            return err_resp(401, "UNAUTHORIZED", "请先加入房间或登录");
        };
        let Some(sess) = st.sessions.get(&tok) else {
            return err_resp(401, "UNAUTHORIZED", "会话已失效，请重新加入房间");
        };
        let Some(u) = st.users.get(&sess.user_id) else {
            return err_resp(401, "UNAUTHORIZED", "账号已被移出房间");
        };
        (u.clone(), sess.csrf_token.clone())
    };

    if matches!(method, Method::Post | Method::Put | Method::Patch | Method::Delete) {
        let got = header_of(req, "X-CSRF-Token").unwrap_or_default();
        if got != csrf_expected {
            return err_resp(403, "CSRF_INVALID", "缺少或无效的 X-CSRF-Token");
        }
    }

    let segs: Vec<&str> = sub.trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();

    if segs == ["workspaces"] && method == Method::Get {
        let st = state.lock().unwrap();
        return json_resp(
            200,
            &serde_json::json!({
                "workspaces": [{
                    "id": st.workspace_id,
                    "name": st.workspace_name,
                    "role": user.role,
                    "allowSourceDownload": true,
                    "createdAt": now_iso()
                }]
            }),
            None,
        );
    }

    if segs == ["agent-grants"] && method == Method::Get {
        let st = state.lock().unwrap();
        let list: Vec<serde_json::Value> = st
            .grants
            .values()
            .filter(|g| g.user_id == user.id)
            .map(|g| {
                serde_json::json!({
                    "id": g.id,
                    "scopeType": g.scope_type,
                    "workspaceId": g.workspace_id,
                    "label": g.label,
                    "expiresAt": g.expires_at,
                    "revokedAt": if g.revoked { Some(g.created_at.clone()) } else { None },
                    "createdAt": g.created_at
                })
            })
            .collect();
        return json_resp(200, &serde_json::json!({"grants": list}), None);
    }

    if segs == ["agent-grants"] && method == Method::Post {
        let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
        let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let label = body.get("label").and_then(|v| v.as_str()).unwrap_or("PC Agent").trim().to_string();
        let mut st = state.lock().unwrap();
        let tok = format!("cs_ag_{}", random_hex(24));
        let gid = gen_uuid();
        let now = now_iso();
        let grant = HostAgentGrant {
            id: gid.clone(),
            user_id: user.id.clone(),
            scope_type: "workspace".to_string(),
            workspace_id: st.workspace_id.clone(),
            label: label.clone(),
            token_hash: sha256_hex(tok.as_bytes()),
            revoked: false,
            expires_at: "2099-12-31T23:59:59Z".to_string(),
            created_at: now.clone(),
        };
        st.grants.insert(gid.clone(), grant);
        EmbeddedCollabHost::persist_state(state_path, &st);
        return json_resp(
            201,
            &serde_json::json!({
                "grant": { "id": gid, "scopeType": "workspace", "workspaceId": st.workspace_id, "label": label, "expiresAt": "2099-12-31T23:59:59Z", "createdAt": now },
                "token": tok
            }),
            None,
        );
    }

    if segs.len() == 2 && segs[0] == "agent-grants" && method == Method::Delete {
        let mut st = state.lock().unwrap();
        if let Some(g) = st.grants.get_mut(segs[1]) {
            if g.user_id == user.id {
                g.revoked = true;
                EmbeddedCollabHost::persist_state(state_path, &st);
                return json_resp(200, &serde_json::json!({"revoked": true}), None);
            }
        }
        return err_resp(404, "NOT_FOUND", "授权不存在");
    }

    // Single-card shares
    if segs.len() >= 2 && segs[0] == "card-shares" {
        return handle_share_routes(req, method, &segs, &user, blobs_dir, state_path, state);
    }

    // Workspace-scoped routes
    if segs.len() < 3 || segs[0] != "workspaces" {
        return err_resp(404, "NOT_FOUND", "接口不存在");
    }
    let ws_id = segs[1];
    {
        let st = state.lock().unwrap();
        if ws_id != st.workspace_id {
            return err_resp(404, "NOT_FOUND", "工作区不存在");
        }
    }

    // GET /workspaces/{w}/snapshot
    if segs.len() == 3 && segs[2] == "snapshot" && method == Method::Get {
        let st = state.lock().unwrap();
        let members: Vec<serde_json::Value> = st
            .users
            .values()
            .map(|u| {
                serde_json::json!({
                    "userId": u.id,
                    "displayName": u.display_name,
                    "email": u.email,
                    "role": u.role,
                    "allowSourceDownload": true
                })
            })
            .collect();
        let cards: Vec<serde_json::Value> = st
            .cards
            .values()
            .map(|c| {
                let head_rev = c.head_revision_id.as_ref().and_then(|rid| st.revisions.get(rid));
                let manifest = head_rev.map(|r| &r.manifest);
                let rel_ref = c.released_revision_id.as_ref().map(|rid| {
                    format!("clastar://asset/{}/{}/{}/{}", st.instance_id, st.workspace_id, c.id, rid)
                });
                serde_json::json!({
                    "id": c.id,
                    "workspaceId": c.workspace_id,
                    "kind": c.kind,
                    "title": c.title,
                    "resourceLocation": manifest.and_then(|m| m.get("resourceLocation")).cloned().unwrap_or(serde_json::Value::Null),
                    "size": manifest.and_then(|m| m.get("size")).cloned().unwrap_or(serde_json::Value::Null),
                    "animation": manifest.and_then(|m| m.get("animation")).cloned().unwrap_or(serde_json::Value::Null),
                    "headRevisionId": c.head_revision_id,
                    "releasedRevisionId": c.released_revision_id,
                    "releasedResourceLocation": c.released_resource_location,
                    "releasedAssetRef": rel_ref,
                    "headReviewStatus": head_rev.map(|r| r.review_status.clone()),
                    "headReviewNote": head_rev.and_then(|r| r.review_note.clone()),
                    "headAssigneeId": head_rev.and_then(|r| r.assignee_id.clone()),
                    "createdAt": c.created_at,
                    "updatedAt": c.updated_at
                })
            })
            .collect();
        return json_resp(
            200,
            &serde_json::json!({
                "instanceId": st.instance_id,
                "workspace": {
                    "id": st.workspace_id,
                    "name": st.workspace_name,
                    "role": user.role,
                    "allowSourceDownload": true
                },
                "cursor": st.next_seq,
                "members": members,
                "cards": cards
            }),
            None,
        );
    }

    // GET /workspaces/{w}/events
    if segs.len() == 3 && segs[2] == "events" && method == Method::Get {
        let after: u64 = query
            .split('&')
            .find_map(|p| p.strip_prefix("after="))
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        let st = state.lock().unwrap();
        let events: Vec<&HostEvent> = st.events.iter().filter(|e| e.seq > after).take(100).collect();
        let next_cursor = events.last().map(|e| e.seq).unwrap_or(after);
        return json_resp(
            200,
            &serde_json::json!({ "events": events, "nextCursor": next_cursor, "hasMore": false }),
            None,
        );
    }

    // PATCH/DELETE /workspaces/{w}/members/{uid}
    if segs.len() == 4 && segs[2] == "members" {
        if user.role != "owner" {
            return err_resp(403, "FORBIDDEN", "仅房主可以管理成员权限");
        }
        let target_uid = segs[3];
        let mut st = state.lock().unwrap();
        if method == Method::Patch {
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let new_role = body.get("role").and_then(|v| v.as_str()).unwrap_or("editor");
            if !matches!(new_role, "owner" | "reviewer" | "editor" | "viewer") {
                return err_resp(400, "VALIDATION_ERROR", "无效角色");
            }
            if target_uid == user.id && new_role != "owner" {
                return err_resp(409, "LAST_OWNER_PROTECTED", "房间必须保留至少一位房主");
            }
            if let Some(m) = st.users.get_mut(target_uid) {
                m.role = new_role.to_string();
                emit_event(&mut st, "member.updated", &user.id, serde_json::json!({"userId": target_uid, "role": new_role}));
                EmbeddedCollabHost::persist_state(state_path, &st);
                return json_resp(200, &serde_json::json!({"membership": {"userId": target_uid, "role": new_role}}), None);
            }
            return err_resp(404, "NOT_FOUND", "成员不存在");
        }
        if method == Method::Delete {
            if target_uid == user.id {
                return err_resp(409, "LAST_OWNER_PROTECTED", "不能移除房主自己");
            }
            if st.users.remove(target_uid).is_some() {
                st.sessions.retain(|_, s| s.user_id != target_uid);
                emit_event(&mut st, "member.removed", &user.id, serde_json::json!({"userId": target_uid}));
                EmbeddedCollabHost::persist_state(state_path, &st);
                return json_resp(200, &serde_json::json!({"removed": true}), None);
            }
            return err_resp(404, "NOT_FOUND", "成员不存在");
        }
    }

    // POST /workspaces/{w}/uploads
    if segs.len() == 3 && segs[2] == "uploads" && method == Method::Post {
        if !matches!(user.role.as_str(), "owner" | "reviewer" | "editor") {
            return err_resp(403, "FORBIDDEN", "当前角色无上传权限");
        }
        let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
        let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let sha = body.get("sha256").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let size = body.get("size").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        if !matches!(kind.as_str(), "source" | "texture" | "animationMeta") || sha.len() != 64 || size == 0 || size > MAX_UPLOAD_BYTES {
            return err_resp(400, "VALIDATION_ERROR", "上传参数无效");
        }
        let blob_path = blobs_dir.join(&sha);
        let reused = blob_path.is_file() && fs::metadata(&blob_path).map(|m| m.len() as usize == size).unwrap_or(false);
        let up_id = gen_uuid();
        let status = if reused { "validated" } else { "pending" }.to_string();
        let mut st = state.lock().unwrap();
        let ws_id_owned = st.workspace_id.clone();
        st.uploads.insert(
            up_id.clone(),
            HostUpload {
                id: up_id.clone(),
                workspace_id: ws_id_owned.clone(),
                uploader_id: user.id.clone(),
                kind: kind.clone(),
                sha256: sha.clone(),
                size,
                status: status.clone(),
            },
        );
        return json_resp(
            201,
            &serde_json::json!({
                "upload": { "id": up_id, "workspaceId": ws_id_owned, "kind": kind, "sha256": sha, "size": size, "status": status, "reused": reused }
            }),
            None,
        );
    }

    // PUT /workspaces/{w}/uploads/{uploadId}/content
    if segs.len() == 5 && segs[2] == "uploads" && segs[4] == "content" && method == Method::Put {
        let up_id = segs[3];
        let data = match read_body(req) { Ok(b) => b, Err(r) => return r };
        let mut st = state.lock().unwrap();
        let Some(up) = st.uploads.get_mut(up_id) else {
            return err_resp(404, "NOT_FOUND", "上传记录不存在");
        };
        if up.uploader_id != user.id {
            return err_resp(404, "NOT_FOUND", "上传记录不存在");
        }
        if data.len() != up.size || sha256_hex(&data) != up.sha256 {
            return err_resp(400, "UPLOAD_MISMATCH", "文件大小或 SHA-256 与声明不符");
        }
        let dest = blobs_dir.join(&up.sha256);
        if !dest.is_file() {
            if fs::write(&dest, &data).is_err() {
                return err_resp(500, "STORAGE_ERROR", "写入本地对象失败");
            }
        }
        up.status = "validated".to_string();
        return json_resp(200, &serde_json::json!({"upload": {"id": up.id, "status": "validated"}}), None);
    }

    // POST /workspaces/{w}/cards
    if segs.len() == 3 && segs[2] == "cards" && method == Method::Post {
        if !matches!(user.role.as_str(), "owner" | "reviewer" | "editor") {
            return err_resp(403, "FORBIDDEN", "当前角色无建卡权限");
        }
        let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
        let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("未命名纹理").trim().to_string();
        let cid = gen_uuid();
        let now = now_iso();
        let mut st = state.lock().unwrap();
        let card = HostCard {
            id: cid.clone(),
            workspace_id: st.workspace_id.clone(),
            kind: "minecraft.texture".to_string(),
            title: title.clone(),
            head_revision_id: None,
            released_revision_id: None,
            released_resource_location: None,
            created_at: now.clone(),
            updated_at: now.clone(),
        };
        st.cards.insert(cid.clone(), card.clone());
        emit_event(&mut st, "card.created", &user.id, serde_json::json!({"cardId": cid, "kind": "minecraft.texture", "title": title}));
        EmbeddedCollabHost::persist_state(state_path, &st);
        return json_resp(201, &serde_json::json!({"card": card}), None);
    }

    // Card-scoped routes
    if segs.len() >= 5 && segs[2] == "cards" {
        let card_id = segs[3];
        // GET/POST /cards/{c}/revisions
        if segs.len() == 5 && segs[4] == "revisions" {
            if method == Method::Get {
                let st = state.lock().unwrap();
                let mut list: Vec<serde_json::Value> = st
                    .revisions
                    .values()
                    .filter(|r| r.card_id == card_id)
                    .map(|r| format_revision(r, &st))
                    .collect();
                list.sort_by(|a, b| b["createdAt"].as_str().cmp(&a["createdAt"].as_str()));
                return json_resp(200, &serde_json::json!({"revisions": list}), None);
            }
            if method == Method::Post {
                if !matches!(user.role.as_str(), "owner" | "reviewer" | "editor") {
                    return err_resp(403, "FORBIDDEN", "当前角色无提交权限");
                }
                let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
                let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
                let base_rev = body.get("baseRevisionId").and_then(|v| v.as_str()).map(str::to_string);
                let manifest = body.get("manifest").cloned().unwrap_or_default();
                let mut st = state.lock().unwrap();
                let Some(card) = st.cards.get(card_id).cloned() else {
                    return err_resp(404, "NOT_FOUND", "卡片不存在");
                };
                if card.head_revision_id != base_rev {
                    return json_resp(
                        409,
                        &serde_json::json!({
                            "code": "HEAD_CONFLICT",
                            "message": "该卡片已有更新提交，请处理冲突后重试",
                            "details": {"currentHeadRevisionId": card.head_revision_id}
                        }),
                        None,
                    );
                }
                let rev_id = gen_uuid();
                let now = now_iso();
                let title = manifest.get("title").and_then(|v| v.as_str()).unwrap_or(&card.title).to_string();
                let rev = HostRevision {
                    id: rev_id.clone(),
                    workspace_id: st.workspace_id.clone(),
                    card_id: card_id.to_string(),
                    parent_revision_id: base_rev.clone(),
                    author_id: user.id.clone(),
                    author_name: user.display_name.clone(),
                    manifest,
                    review_status: "pending".to_string(),
                    review_note: None,
                    assignee_id: None,
                    released: false,
                    withdrawn: false,
                    published_at: None,
                    created_at: now.clone(),
                };
                st.revisions.insert(rev_id.clone(), rev.clone());
                if let Some(c) = st.cards.get_mut(card_id) {
                    c.head_revision_id = Some(rev_id.clone());
                    c.title = title;
                    c.updated_at = now;
                }
                emit_event(&mut st, "revision.created", &user.id, serde_json::json!({"cardId": card_id, "revisionId": rev_id, "parentRevisionId": base_rev}));
                EmbeddedCollabHost::persist_state(state_path, &st);
                let formatted = format_revision(&rev, &st);
                return json_resp(201, &serde_json::json!({"revision": formatted}), None);
            }
        }

        // GET /cards/{c}/revisions/{r}
        if segs.len() == 6 && segs[4] == "revisions" && method == Method::Get {
            let st = state.lock().unwrap();
            let Some(rev) = st.revisions.get(segs[5]).filter(|r| r.card_id == card_id) else {
                return err_resp(404, "NOT_FOUND", "版本不存在");
            };
            let comments: Vec<&HostComment> = st
                .comments
                .iter()
                .filter(|c| c.revision_id == rev.id && c.audience == "team")
                .collect();
            return json_resp(
                200,
                &serde_json::json!({"revision": format_revision(rev, &st), "comments": comments}),
                None,
            );
        }

        // GET /cards/{c}/revisions/{r}/artifacts/{kind}
        if segs.len() == 8 && segs[4] == "revisions" && segs[6] == "artifacts" && method == Method::Get {
            let st = state.lock().unwrap();
            let Some(rev) = st.revisions.get(segs[5]).filter(|r| r.card_id == card_id) else {
                return err_resp(404, "NOT_FOUND", "版本不存在");
            };
            return serve_revision_blob(rev, segs[7], blobs_dir);
        }

        // POST /cards/{c}/revisions/{r}/comments
        if segs.len() == 7 && segs[4] == "revisions" && segs[6] == "comments" && method == Method::Post {
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let text = body.get("body").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
            if text.is_empty() {
                return err_resp(400, "VALIDATION_ERROR", "留言不能为空");
            }
            let mut st = state.lock().unwrap();
            let cm = HostComment {
                id: gen_uuid(),
                card_id: card_id.to_string(),
                revision_id: segs[5].to_string(),
                author_id: user.id.clone(),
                author_name: user.display_name.clone(),
                audience: "team".to_string(),
                body: text,
                frame_index: body.get("frameIndex").and_then(|v| v.as_i64()),
                x: body.get("x").and_then(|v| v.as_i64()),
                y: body.get("y").and_then(|v| v.as_i64()),
                created_at: now_iso(),
            };
            st.comments.push(cm.clone());
            emit_event(&mut st, "comment.created", &user.id, serde_json::json!({"cardId": card_id, "revisionId": segs[5], "commentId": cm.id}));
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(201, &serde_json::json!({"comment": cm}), None);
        }

        // PUT /cards/{c}/revisions/{r}/review
        if segs.len() == 7 && segs[4] == "revisions" && segs[6] == "review" && method == Method::Put {
            if !matches!(user.role.as_str(), "owner" | "reviewer") {
                return err_resp(403, "FORBIDDEN", "仅负责人或审阅者可批准/打回");
            }
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let decision = body.get("decision").and_then(|v| v.as_str()).unwrap_or("");
            let target = match decision {
                "approve" => "approved",
                "changes_requested" => "changes_requested",
                _ => return err_resp(400, "VALIDATION_ERROR", "无效审阅操作"),
            };
            let note = body.get("note").and_then(|v| v.as_str()).map(str::to_string);
            let mut st = state.lock().unwrap();
            let Some(rev) = st.revisions.get_mut(segs[5]).filter(|r| r.card_id == card_id) else {
                return err_resp(404, "NOT_FOUND", "版本不存在");
            };
            rev.review_status = target.to_string();
            rev.review_note = note.clone();
            emit_event(&mut st, "review.updated", &user.id, serde_json::json!({"cardId": card_id, "revisionId": segs[5], "status": target}));
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(200, &serde_json::json!({"review": {"status": target, "note": note}}), None);
        }

        // PATCH /cards/{c}/revisions/{r}/assignee
        if segs.len() == 7 && segs[4] == "revisions" && segs[6] == "assignee" && method == Method::Patch {
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let assignee_id = body.get("assigneeId").and_then(|v| v.as_str()).map(str::to_string);
            let mut st = state.lock().unwrap();
            let Some(rev) = st.revisions.get_mut(segs[5]).filter(|r| r.card_id == card_id) else {
                return err_resp(404, "NOT_FOUND", "版本不存在");
            };
            rev.assignee_id = assignee_id.clone();
            emit_event(&mut st, "review.assigned", &user.id, serde_json::json!({"cardId": card_id, "revisionId": segs[5], "assigneeId": assignee_id}));
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(200, &serde_json::json!({"review": {"assigneeId": assignee_id}}), None);
        }

        // PUT /cards/{c}/release
        if segs.len() == 5 && segs[4] == "release" && method == Method::Put {
            if !matches!(user.role.as_str(), "owner" | "reviewer") {
                return err_resp(403, "FORBIDDEN", "仅负责人或审阅者可发布");
            }
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let rev_id = body.get("revisionId").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let mut st = state.lock().unwrap();
            let Some(rev) = st.revisions.get(&rev_id).filter(|r| r.card_id == card_id).cloned() else {
                return err_resp(404, "NOT_FOUND", "版本不存在");
            };
            if rev.review_status != "approved" {
                return err_resp(409, "REVIEW_CONFLICT", "版本必须先批准才能发布");
            }
            let rl = rev.manifest.get("resourceLocation").and_then(|v| v.as_str()).map(str::to_string);
            let now = now_iso();
            if let Some(r) = st.revisions.get_mut(&rev_id) {
                r.released = true;
                r.withdrawn = false;
                r.published_at = Some(now.clone());
            }
            if let Some(c) = st.cards.get_mut(card_id) {
                c.released_revision_id = Some(rev_id.clone());
                c.released_resource_location = rl.clone();
                c.updated_at = now.clone();
            }
            let asset_ref = format!("clastar://asset/{}/{}/{}/{}", st.instance_id, st.workspace_id, card_id, rev_id);
            emit_event(&mut st, "release.published", &user.id, serde_json::json!({"cardId": card_id, "revisionId": rev_id, "resourceLocation": rl}));
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(200, &serde_json::json!({"release": {"revisionId": rev_id, "assetRef": asset_ref, "publishedAt": now}}), None);
        }

        // DELETE /cards/{c}/releases/{r}
        if segs.len() == 6 && segs[4] == "releases" && method == Method::Delete {
            if !matches!(user.role.as_str(), "owner" | "reviewer") {
                return err_resp(403, "FORBIDDEN", "仅负责人或审阅者可撤回");
            }
            let rev_id = segs[5];
            let mut st = state.lock().unwrap();
            if let Some(r) = st.revisions.get_mut(rev_id) {
                r.released = false;
                r.withdrawn = true;
            }
            if let Some(c) = st.cards.get_mut(card_id) {
                if c.released_revision_id.as_deref() == Some(rev_id) {
                    c.released_revision_id = None;
                    c.released_resource_location = None;
                }
            }
            emit_event(&mut st, "release.withdrawn", &user.id, serde_json::json!({"cardId": card_id, "revisionId": rev_id}));
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(200, &serde_json::json!({"withdrawn": true}), None);
        }

        // GET/POST/PATCH /cards/{c}/conflict-branches
        if segs.len() >= 5 && segs[4] == "conflict-branches" {
            if segs.len() == 5 && method == Method::Get {
                let st = state.lock().unwrap();
                let list: Vec<&HostConflictBranch> = st.conflict_branches.values().filter(|b| b.card_id == card_id).collect();
                return json_resp(200, &serde_json::json!({"conflictBranches": list}), None);
            }
            if segs.len() == 5 && method == Method::Post {
                let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
                let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
                let mut st = state.lock().unwrap();
                let bid = gen_uuid();
                let head = st.cards.get(card_id).and_then(|c| c.head_revision_id.clone());
                let br = HostConflictBranch {
                    id: bid.clone(),
                    workspace_id: st.workspace_id.clone(),
                    card_id: card_id.to_string(),
                    base_revision_id: body.get("baseRevisionId").and_then(|v| v.as_str()).map(str::to_string),
                    head_revision_id: head,
                    author_id: user.id.clone(),
                    author_name: user.display_name.clone(),
                    title: body.get("title").and_then(|v| v.as_str()).unwrap_or("冲突分支").to_string(),
                    manifest: body.get("manifest").cloned().unwrap_or_default(),
                    status: "open".to_string(),
                    created_at: now_iso(),
                };
                st.conflict_branches.insert(bid, br.clone());
                EmbeddedCollabHost::persist_state(state_path, &st);
                return json_resp(201, &serde_json::json!({"conflictBranch": br}), None);
            }
            if segs.len() == 6 && method == Method::Patch {
                let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
                let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
                let mut st = state.lock().unwrap();
                if let Some(br) = st.conflict_branches.get_mut(segs[5]) {
                    br.status = body.get("status").and_then(|v| v.as_str()).unwrap_or("resolved").to_string();
                    let cloned = br.clone();
                    EmbeddedCollabHost::persist_state(state_path, &st);
                    return json_resp(200, &serde_json::json!({"conflictBranch": cloned}), None);
                }
                return err_resp(404, "NOT_FOUND", "冲突分支不存在");
            }
        }

        // POST /cards/{c}/shares
        if segs.len() == 5 && segs[4] == "shares" && method == Method::Post {
            if user.role != "owner" {
                return err_resp(403, "FORBIDDEN", "仅房主可创建单卡分享");
            }
            let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
            let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
            let mut st = state.lock().unwrap();
            let sid = gen_uuid();
            let share = HostShare {
                id: sid.clone(),
                workspace_id: st.workspace_id.clone(),
                card_id: card_id.to_string(),
                revision_id: body.get("revisionId").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                invited_email: body.get("email").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_lowercase(),
                allow_comments: body.get("allowComments").and_then(|v| v.as_bool()).unwrap_or(true),
                allow_source_download: body.get("allowSourceDownload").and_then(|v| v.as_bool()).unwrap_or(false),
                revoked: false,
                created_at: now_iso(),
            };
            st.shares.insert(sid, share.clone());
            EmbeddedCollabHost::persist_state(state_path, &st);
            return json_resp(201, &serde_json::json!({"share": share}), None);
        }
    }

    err_resp(404, "NOT_FOUND", "内置协作主机不支持该接口")
}

fn format_revision(r: &HostRevision, st: &HostState) -> serde_json::Value {
    let rl = r.manifest.get("resourceLocation").and_then(|v| v.as_str());
    let has_meta = r.manifest.get("artifacts").and_then(|a| a.get("animationMeta")).is_some();
    let suggested = rl.and_then(|v| v.split_once(':')).map(|(ns, p)| {
        let tex = format!("assets/{ns}/textures/{p}.png");
        serde_json::json!({
            "texturePath": tex,
            "animationMetaPath": if has_meta { Some(format!("{tex}.mcmeta")) } else { None }
        })
    });
    let asset_ref = if r.released && !r.withdrawn {
        Some(format!("clastar://asset/{}/{}/{}/{}", st.instance_id, r.workspace_id, r.card_id, r.id))
    } else {
        None
    };
    serde_json::json!({
        "id": r.id,
        "workspaceId": r.workspace_id,
        "cardId": r.card_id,
        "parentRevisionId": r.parent_revision_id,
        "authorId": r.author_id,
        "authorName": r.author_name,
        "manifest": r.manifest,
        "reviewStatus": r.review_status,
        "reviewNote": r.review_note,
        "assigneeId": r.assignee_id,
        "released": r.released && !r.withdrawn,
        "withdrawn": r.withdrawn,
        "publishedAt": r.published_at,
        "assetRef": asset_ref,
        "canDownloadSource": true,
        "suggestedPaths": suggested,
        "createdAt": r.created_at
    })
}

fn serve_revision_blob(rev: &HostRevision, kind: &str, blobs_dir: &Path) -> Response<std::io::Cursor<Vec<u8>>> {
    let Some(sha) = rev
        .manifest
        .get("artifacts")
        .and_then(|a| a.get(kind))
        .and_then(|e| e.get("sha256"))
        .and_then(|v| v.as_str())
    else {
        return err_resp(404, "NOT_FOUND", "附件不存在");
    };
    let path = blobs_dir.join(sha);
    let Ok(bytes) = fs::read(&path) else {
        return err_resp(404, "NOT_FOUND", "对象文件缺失");
    };
    let ctype = if kind == "texture" { "image/png" } else { "application/json; charset=utf-8" };
    let mut r = Response::from_data(bytes).with_status_code(StatusCode(200));
    if let Ok(h) = Header::from_bytes("Content-Type", ctype) { r.add_header(h); }
    if let Ok(h) = Header::from_bytes("X-Content-SHA256", sha.as_bytes()) { r.add_header(h); }
    if let Ok(h) = Header::from_bytes("Cache-Control", "private, no-store") { r.add_header(h); }
    r
}

fn handle_share_routes(
    req: &mut Request,
    method: Method,
    segs: &[&str],
    user: &HostUser,
    blobs_dir: &Path,
    state_path: &Path,
    state: &Arc<Mutex<HostState>>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let sid = segs[1];
    let st = state.lock().unwrap();
    let Some(sh) = st.shares.get(sid).cloned() else {
        return err_resp(404, "NOT_FOUND", "分享不存在");
    };
    if sh.revoked {
        return err_resp(404, "NOT_FOUND", "分享已撤销");
    }
    if user.role != "owner" && !sh.invited_email.is_empty() && user.email != sh.invited_email {
        return err_resp(404, "NOT_FOUND", "分享不存在");
    }
    let Some(rev) = st.revisions.get(&sh.revision_id).cloned() else {
        return err_resp(404, "NOT_FOUND", "版本不存在");
    };
    if segs.len() == 2 && method == Method::Get {
        let audience = format!("share:{sid}");
        let comments: Vec<&HostComment> = st.comments.iter().filter(|c| c.audience == audience).collect();
        return json_resp(
            200,
            &serde_json::json!({
                "share": {
                    "id": sh.id, "workspaceId": sh.workspace_id, "cardId": sh.card_id, "revisionId": sh.revision_id,
                    "allowComments": sh.allow_comments, "allowSourceDownload": sh.allow_source_download,
                    "manifest": rev.manifest, "comments": comments
                }
            }),
            None,
        );
    }
    if segs.len() == 4 && segs[2] == "artifacts" && method == Method::Get {
        if segs[3] == "source" && !sh.allow_source_download {
            return err_resp(403, "FORBIDDEN", "该分享未开放源稿下载");
        }
        return serve_revision_blob(&rev, segs[3], blobs_dir);
    }
    drop(st);
    if segs.len() == 3 && segs[2] == "comments" && method == Method::Post {
        if !sh.allow_comments {
            return err_resp(403, "FORBIDDEN", "该分享已关闭留言");
        }
        let raw = match read_body(req) { Ok(b) => b, Err(r) => return r };
        let body: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let text = body.get("body").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let mut st = state.lock().unwrap();
        let cm = HostComment {
            id: gen_uuid(),
            card_id: sh.card_id,
            revision_id: sh.revision_id,
            author_id: user.id.clone(),
            author_name: user.display_name.clone(),
            audience: format!("share:{sid}"),
            body: text,
            frame_index: None,
            x: None,
            y: None,
            created_at: now_iso(),
        };
        st.comments.push(cm.clone());
        EmbeddedCollabHost::persist_state(state_path, &st);
        return json_resp(201, &serde_json::json!({"comment": cm}), None);
    }
    err_resp(404, "NOT_FOUND", "分享接口不存在")
}

fn handle_agent_routes(
    req: &Request,
    sub: &str,
    query: &str,
    blobs_dir: &Path,
    state: &Arc<Mutex<HostState>>,
) -> Response<std::io::Cursor<Vec<u8>>> {
    let Some(auth) = header_of(req, "Authorization").and_then(|h| h.strip_prefix("Bearer ").map(str::to_string)) else {
        return err_resp(401, "UNAUTHORIZED", "缺少 Agent Bearer 令牌");
    };
    let th = sha256_hex(auth.trim().as_bytes());
    let st = state.lock().unwrap();
    let Some(grant) = st.grants.values().find(|g| g.token_hash == th && !g.revoked) else {
        return err_resp(401, "UNAUTHORIZED", "Agent 令牌无效或已撤销");
    };
    let segs: Vec<&str> = sub.trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();
    if segs == ["agent", "assets"] {
        let q = query.split('&').find_map(|p| p.strip_prefix("q=")).unwrap_or("").to_ascii_lowercase();
        let assets: Vec<serde_json::Value> = st
            .cards
            .values()
            .filter_map(|c| {
                let rid = c.released_revision_id.as_ref()?;
                let r = st.revisions.get(rid)?;
                if r.withdrawn || !r.released { return None; }
                let title = r.manifest.get("title").and_then(|v| v.as_str()).unwrap_or("");
                if !q.is_empty() && !title.to_ascii_lowercase().contains(&q) { return None; }
                Some(serde_json::json!({
                    "assetRef": format!("clastar://asset/{}/{}/{}/{}", st.instance_id, st.workspace_id, c.id, r.id),
                    "workspaceId": st.workspace_id, "cardId": c.id, "revisionId": r.id,
                    "title": title,
                    "resourceLocation": c.released_resource_location,
                    "size": r.manifest.get("size"),
                    "animation": r.manifest.get("animation"),
                    "publishedAt": r.published_at
                }))
            })
            .collect();
        return json_resp(200, &serde_json::json!({"assets": assets, "nextCursor": null, "total": assets.len()}), None);
    }
    if segs.len() >= 5 && segs[0] == "agent" && segs[1] == "assets" && segs[2] == grant.workspace_id {
        let (cid, rid) = (segs[3], segs[4]);
        let Some(rev) = st.revisions.get(rid).filter(|r| r.card_id == cid) else {
            return err_resp(404, "NOT_FOUND", "发布资产不存在");
        };
        if rev.withdrawn {
            return err_resp(410, "RELEASE_WITHDRAWN", "该发布版本已撤回");
        }
        if !rev.released {
            return err_resp(404, "NOT_FOUND", "该版本未发布");
        }
        if segs.len() == 5 {
            let mut arts = serde_json::Map::new();
            if let Some(obj) = rev.manifest.get("artifacts").and_then(|v| v.as_object()) {
                for k in ["texture", "animationMeta"] {
                    if let Some(v) = obj.get(k) { arts.insert(k.to_string(), v.clone()); }
                }
            }
            return json_resp(200, &serde_json::json!({"asset": {
                "assetRef": format!("clastar://asset/{}/{}/{}/{}", st.instance_id, st.workspace_id, cid, rid),
                "instanceId": st.instance_id, "workspaceId": st.workspace_id, "cardId": cid, "revisionId": rid,
                "title": rev.manifest.get("title"), "resourceLocation": rev.manifest.get("resourceLocation"),
                "size": rev.manifest.get("size"), "animation": rev.manifest.get("animation"),
                "artifacts": arts, "publishedAt": rev.published_at
            }}), None);
        }
        if segs.len() == 7 && segs[5] == "artifacts" {
            if segs[6] == "source" {
                return err_resp(403, "FORBIDDEN", "Agent 禁止下载源稿");
            }
            return serve_revision_blob(rev, segs[6], blobs_dir);
        }
    }
    err_resp(404, "NOT_FOUND", "资产不存在")
}

fn serve_static_file(req: Request, dist_dir: &Path, path: &str) {
    let rel = if path == "/" || path.is_empty() { "index.html" } else { path.trim_start_matches('/') };
    let target = dist_dir.join(rel);
    let Ok(canon) = target.canonicalize() else {
        let _ = req.respond(Response::from_string("not found").with_status_code(404));
        return;
    };
    let dist_canon = dist_dir.canonicalize().unwrap_or_else(|_| dist_dir.to_path_buf());
    if !canon.starts_with(&dist_canon) || !canon.is_file() {
        let _ = req.respond(Response::from_string("not found").with_status_code(404));
        return;
    }
    let Ok(bytes) = fs::read(&canon) else {
        let _ = req.respond(Response::from_string("read error").with_status_code(500));
        return;
    };
    let mime = match canon.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    };
    let mut r = Response::from_data(bytes).with_status_code(200);
    if let Ok(h) = Header::from_bytes("Content-Type", mime) { r.add_header(h); }
    let _ = req.respond(r);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_host_start_room_join_and_stop_roundtrip() {
        let tmp = std::env::temp_dir().join(format!("clastar-host-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let dist = tmp.join("dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("index.html"), "<h1>PIXEL WORKSHOP</h1>").unwrap();

        let host = EmbeddedCollabHost::new(dist, tmp.clone());
        let (status, _owner_tok, iid) = host.start(Some("测试房".to_string()), Some("大冰".to_string()), None).unwrap();
        assert_eq!(status["running"], serde_json::json!(true));
        let port = status["port"].as_u64().unwrap();
        let code = status["roomCode"].as_str().unwrap().to_string();
        assert_eq!(code.len(), 6);

        // Verify /instance and room join over real HTTP
        let inst: serde_json::Value = ureq::get(&format!("http://127.0.0.1:{port}/api/collab/v1/instance"))
            .call().unwrap().into_json().unwrap();
        assert_eq!(inst["instanceId"], serde_json::json!(iid));

        let joined: serde_json::Value = ureq::post(&format!("http://127.0.0.1:{port}/api/collab/v1/auth/room/join"))
            .send_json(serde_json::json!({"roomCode": code, "displayName": "安卓美术"}))
            .unwrap().into_json().unwrap();
        assert_eq!(joined["authenticated"], serde_json::json!(true));
        assert_eq!(joined["user"]["displayName"], serde_json::json!("安卓美术"));

        let stopped = host.stop();
        assert_eq!(stopped["running"], serde_json::json!(false));
        let _ = fs::remove_dir_all(&tmp);
    }
}
