//! 本地素材库导入包（local packs）的桌面持久存储。
//!
//! 浏览器只上传原始 ZIP 字节；本模块不解包、不执行、不提供任何静态目录访问。
//! 每个包固定保存为 `<app_data>/local/imports/<kind>/<sha256>.zip`，并在
//! 同目录写入 `<sha256>.json` 元数据。ZIP 与元数据分别经临时文件 + rename
//! 原子发布；发布失败时旧包保持不变。
//!
//! 安全边界：
//! * 只接受 `textures|blocks|create` 三种类型和 64 位小写 SHA-256 id。
//! * 服务端重新计算 ZIP SHA-256，并与 URL 中的 id 核对。
//! * `name` 只用于展示，限长并拒绝路径分隔符/控制字符。
//! * 目录与文件均拒绝符号链接、目录联接和其他重解析点。
//! * 单包上限 128 MiB；总量上限存在时不自动删除任何已有包。

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tiny_http::{Header, Method, Request, Response, StatusCode};

use crate::mod_workspace::ApiError;
use crate::server;

pub const MAX_PACK_BYTES: u64 = 128 * 1024 * 1024;

const MAX_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 128;
const MAX_NAME_BYTES: usize = 1024;
const MAX_META_BYTES: u64 = 64 * 1024;
const META_VERSION: u32 = 1;
const MAX_TEMP_ATTEMPTS: usize = 16;
const READ_CHUNK: usize = 64 * 1024;

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

const KINDS: [Kind; 3] = [Kind::Textures, Kind::Blocks, Kind::Create];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Textures,
    Blocks,
    Create,
}

impl Kind {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "textures" => Some(Kind::Textures),
            "blocks" => Some(Kind::Blocks),
            "create" => Some(Kind::Create),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Kind::Textures => "textures",
            Kind::Blocks => "blocks",
            Kind::Create => "create",
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPack {
    version: u32,
    id: String,
    name: String,
    size: u64,
    updated_at: u64,
}

impl StoredPack {
    fn to_json(&self) -> Value {
        json!({
            "id": &self.id,
            "name": &self.name,
            "size": self.size,
            "updatedAt": self.updated_at,
        })
    }
}

pub struct LocalPacks {
    app_data_dir: PathBuf,
    write_lock: Mutex<()>,
}

impl LocalPacks {
    pub fn new(app_data_dir: PathBuf) -> Self {
        Self {
            app_data_dir,
            write_lock: Mutex::new(()),
        }
    }

    /// 确保 `<app_data>/local/imports/<kind>` 存在，且我们控制的各层目录
    /// 都是普通目录而非链接/目录联接。
    fn ensure_storage_dir(&self, kind: Kind) -> Result<PathBuf, ApiError> {
        if !self.app_data_dir.is_dir() {
            fs::create_dir_all(&self.app_data_dir).map_err(|_| internal("无法创建应用数据目录"))?;
        }
        let local = self.app_data_dir.join("local");
        ensure_real_dir(&local)?;
        let imports = local.join("imports");
        ensure_real_dir(&imports)?;
        let dir = imports.join(kind.as_str());
        ensure_real_dir(&dir)?;
        Ok(dir)
    }

    /// 只读路径：任何一层不存在都返回 None，绝不创建目录。
    fn existing_kind_dir(&self, kind: Kind) -> Result<Option<PathBuf>, ApiError> {
        let local = self.app_data_dir.join("local");
        if !dir_is_real(&local)? {
            return Ok(None);
        }
        let imports = local.join("imports");
        if !dir_is_real(&imports)? {
            return Ok(None);
        }
        let dir = imports.join(kind.as_str());
        if !dir_is_real(&dir)? {
            return Ok(None);
        }
        Ok(Some(dir))
    }

    fn list(&self, kind: Kind) -> Result<Value, ApiError> {
        let Some(dir) = self.existing_kind_dir(kind)? else {
            return Ok(json!({ "packs": [] }));
        };
        let mut packs = Vec::new();
        let entries = fs::read_dir(&dir).map_err(|_| internal("无法读取本地素材库"))?;
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(file_name) = file_name.to_str() else {
                continue;
            };
            let Some(id) = file_name.strip_suffix(".json") else {
                continue;
            };
            if !is_sha256_hex(id) {
                continue;
            }
            if let Some(stored) = read_stored_pack(&dir, id) {
                packs.push(stored);
            }
        }
        packs.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then_with(|| left.name.cmp(&right.name))
                .then_with(|| left.id.cmp(&right.id))
        });
        let views: Vec<Value> = packs.iter().map(StoredPack::to_json).collect();
        Ok(json!({ "packs": views }))
    }

    /// 流式读取请求体到临时文件并计算真实 SHA-256，随后原子发布。
    /// 同 id 已存在时先校验旧 ZIP：健康则只更新元数据；损坏则用本次
    /// 已验签的 ZIP 原子修复，失败恢复旧文件。
    fn put(
        &self,
        kind: Kind,
        expected_id: &str,
        name: &str,
        body: &mut dyn Read,
    ) -> Result<Value, ApiError> {
        validate_id(expected_id)?;
        let name = validate_name(name)?;
        let dir = self.ensure_storage_dir(kind)?;
        let (temp_path, mut temp_file) = create_temp_file(&dir, "zip")?;

        let streamed = read_body_to_temp(body, &mut temp_file);
        let (size, actual_id) = match streamed {
            Ok(value) => value,
            Err(err) => {
                drop(temp_file);
                let _ = fs::remove_file(&temp_path);
                return Err(err);
            }
        };
        drop(temp_file);

        if actual_id != expected_id {
            let _ = fs::remove_file(&temp_path);
            return Err(unprocessable("id 与 ZIP 内容的 SHA-256 不一致，已拒绝"));
        }

        let _guard = self
            .write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());

        let zip_path = dir.join(format!("{actual_id}.zip"));
        let meta_path = dir.join(format!("{actual_id}.json"));

        match fs::symlink_metadata(&zip_path) {
            Ok(metadata) => {
                if is_reparse_point(&metadata) || !metadata.is_file() {
                    let _ = fs::remove_file(&temp_path);
                    return Err(forbidden("同 id 的本地文件不是安全的普通文件，已拒绝"));
                }
                // 同尺寸时必须核对旧文件哈希；尺寸不同则直接视为损坏。
                // 健康文件只更新元数据，绝不改写 ZIP。
                let healthy = metadata.len() == size && {
                    match hash_existing_zip(&zip_path) {
                        Ok(hash) => hash == actual_id,
                        Err(err) => {
                            let _ = fs::remove_file(&temp_path);
                            return Err(err);
                        }
                    }
                };
                let stored = StoredPack {
                    version: META_VERSION,
                    id: actual_id,
                    name,
                    size,
                    updated_at: now_ms(),
                };
                if healthy {
                    let _ = fs::remove_file(&temp_path);
                    write_meta_atomic(&dir, &meta_path, &stored)?;
                    Ok(stored.to_json())
                } else {
                    // 旧 ZIP 已损坏：用已验签的传入 ZIP 原子修复；失败时
                    // 恢复旧 ZIP 与旧元数据，不丢失历史文件。
                    replace_existing_pack(&dir, &temp_path, &zip_path, &meta_path, &stored)
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                let total = match self.total_zip_bytes() {
                    Ok(total) => total,
                    Err(err) => {
                        let _ = fs::remove_file(&temp_path);
                        return Err(err);
                    }
                };
                if total.saturating_add(size) > MAX_TOTAL_BYTES {
                    let _ = fs::remove_file(&temp_path);
                    return Err(ApiError::new(
                        507,
                        "本地素材库总量已达上限，请先删除不需要的包",
                    ));
                }
                if let Ok(metadata) = fs::symlink_metadata(&meta_path) {
                    if is_reparse_point(&metadata) || metadata.is_dir() {
                        let _ = fs::remove_file(&temp_path);
                        return Err(forbidden("同 id 的元数据路径不安全，已拒绝"));
                    }
                }
                if fs::rename(&temp_path, &zip_path).is_err() {
                    let _ = fs::remove_file(&temp_path);
                    return Err(internal("发布本地素材包失败"));
                }
                let stored = StoredPack {
                    version: META_VERSION,
                    id: actual_id,
                    name,
                    size,
                    updated_at: now_ms(),
                };
                if let Err(err) = write_meta_atomic(&dir, &meta_path, &stored) {
                    // 元数据未发布成功：移除本次新写入的 ZIP，避免半成品；
                    // 已有旧包从未被触碰。
                    let _ = fs::remove_file(&zip_path);
                    return Err(err);
                }
                Ok(stored.to_json())
            }
            Err(_) => {
                let _ = fs::remove_file(&temp_path);
                Err(internal("无法检查本地素材包目标"))
            }
        }
    }

    fn open(&self, kind: Kind, id: &str) -> Result<(File, u64), ApiError> {
        validate_id(id)?;
        let Some(dir) = self.existing_kind_dir(kind)? else {
            return Err(not_found("素材包不存在"));
        };
        let zip_path = dir.join(format!("{id}.zip"));
        let (file, len) = open_zip_no_follow(&zip_path)?;
        // 只有同时存在可校验的元数据时，才算一个完整、可下载的包。
        if read_stored_pack(&dir, id).is_none() {
            return Err(not_found("素材包不存在"));
        }
        Ok((file, len))
    }

    fn delete(&self, kind: Kind, id: &str) -> Result<Value, ApiError> {
        validate_id(id)?;
        let Some(dir) = self.existing_kind_dir(kind)? else {
            return Err(not_found("素材包不存在"));
        };
        let zip_path = dir.join(format!("{id}.zip"));
        let meta_path = dir.join(format!("{id}.json"));
        let zip_exists = safe_file_exists(&zip_path)?;
        let meta_exists = safe_file_exists(&meta_path)?;
        if !zip_exists && !meta_exists {
            return Err(not_found("素材包不存在"));
        }

        let _guard = self
            .write_lock
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if zip_exists {
            match fs::remove_file(&zip_path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(internal("删除素材包失败")),
            }
        }
        if meta_exists {
            match fs::remove_file(&meta_path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err(internal("删除素材包元数据失败")),
            }
        }
        Ok(json!({ "ok": true }))
    }

    /// 统计所有类型下合法 id 的 .zip 实际字节数（包含未完成发布的孤儿
    /// ZIP，避免总量上限被绕过）。不跟随链接。
    fn total_zip_bytes(&self) -> Result<u64, ApiError> {
        let mut total = 0u64;
        for kind in KINDS {
            let Some(dir) = self.existing_kind_dir(kind)? else {
                continue;
            };
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let file_name = entry.file_name();
                let Some(file_name) = file_name.to_str() else {
                    continue;
                };
                let Some(id) = file_name.strip_suffix(".zip") else {
                    continue;
                };
                if !is_sha256_hex(id) {
                    continue;
                }
                if let Ok(metadata) = fs::symlink_metadata(entry.path()) {
                    if metadata.is_file() && !is_reparse_point(&metadata) {
                        total = total.saturating_add(metadata.len());
                    }
                }
            }
        }
        Ok(total)
    }
}

// ── 协议入口 ────────────────────────────────────────────────────────────

pub fn handle(
    mut req: Request,
    packs: Arc<LocalPacks>,
    expected_host: &str,
    expected_origin: &str,
    session_token: &str,
) {
    let raw_url = req.url().to_string();
    let (path, query) = raw_url.split_once('?').unwrap_or((raw_url.as_str(), ""));

    if path == "/api/local-packs/health" {
        if req.method() == &Method::Get {
            health(req, expected_host, expected_origin, session_token);
        } else {
            let _ = req.respond(json_response(405, &json!({ "error": "不支持的请求方法" })));
        }
        return;
    }

    let (kind, id) = match parse_kind_path(path) {
        Ok(value) => value,
        Err(err) => {
            let _ = req.respond(json_response(err.status, &err.body()));
            return;
        }
    };

    let method = req.method().clone();
    if let Err(err) = server::check_local_packs_security(
        &req,
        expected_host,
        expected_origin,
        session_token,
        &method,
    ) {
        let _ = req.respond(json_response(err.status, &err.body()));
        return;
    }

    match (method, id) {
        (Method::Get, None) => match packs.list(kind) {
            Ok(value) => {
                let _ = req.respond(json_response(200, &value));
            }
            Err(err) => {
                let _ = req.respond(json_response(err.status, &err.body()));
            }
        },
        (Method::Get, Some(id)) => match packs.open(kind, &id) {
            Ok((file, len)) => respond_zip(req, file, len),
            Err(err) => {
                let _ = req.respond(json_response(err.status, &err.body()));
            }
        },
        (Method::Put, Some(id)) => {
            if !has_zip_content_type(&req) {
                let _ = req.respond(json_response(
                    415,
                    &json!({ "error": "Content-Type 必须是 application/zip" }),
                ));
                return;
            }
            let name = match query_name(query) {
                Ok(value) => value,
                Err(err) => {
                    let _ = req.respond(json_response(err.status, &err.body()));
                    return;
                }
            };
            if let Some(len) = content_length(&req) {
                if len > MAX_PACK_BYTES {
                    let _ = req.respond(json_response(
                        413,
                        &json!({ "error": "单个素材包超过 128 MiB 上限" }),
                    ));
                    return;
                }
            }
            let result = {
                let reader = req.as_reader();
                packs.put(kind, &id, &name, reader)
            };
            match result {
                Ok(value) => {
                    let _ = req.respond(json_response(200, &value));
                }
                Err(err) => {
                    let _ = req.respond(json_response(err.status, &err.body()));
                }
            }
        }
        (Method::Delete, Some(id)) => match packs.delete(kind, &id) {
            Ok(value) => {
                let _ = req.respond(json_response(200, &value));
            }
            Err(err) => {
                let _ = req.respond(json_response(err.status, &err.body()));
            }
        },
        _ => {
            let _ = req.respond(json_response(405, &json!({ "error": "不支持的请求方法" })));
        }
    }
}

fn health(req: Request, expected_host: &str, expected_origin: &str, session_token: &str) {
    if let Err(err) =
        server::check_local_packs_health_security(&req, expected_host, expected_origin)
    {
        let _ = req.respond(json_response(err.status, &err.body()));
        return;
    }
    let available = server::session_token_matches(&req, session_token);
    let _ = req.respond(json_response(200, &json!({ "available": available })));
}

fn parse_kind_path(path: &str) -> Result<(Kind, Option<String>), ApiError> {
    let Some(rest) = path.strip_prefix("/api/local-packs/") else {
        return Err(not_found("接口不存在"));
    };
    let mut parts = rest.split('/');
    let kind_raw = parts.next().unwrap_or("");
    let id_raw = parts.next();
    if parts.next().is_some() {
        return Err(not_found("接口不存在"));
    }
    let Some(kind) = Kind::parse(kind_raw) else {
        return Err(not_found("未知的素材库类型"));
    };
    match id_raw {
        None => Ok((kind, None)),
        Some("") => Err(bad_request("id 不能为空")),
        Some(value) => Ok((kind, Some(value.to_string()))),
    }
}

fn query_name(query: &str) -> Result<String, ApiError> {
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        if key.as_ref() == "name" {
            return validate_name(value.as_ref());
        }
    }
    Err(bad_request("缺少 name 参数"))
}

fn validate_name(raw: &str) -> Result<String, ApiError> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(bad_request("name 不能为空"));
    }
    if name.chars().count() > MAX_NAME_CHARS || name.len() > MAX_NAME_BYTES {
        return Err(bad_request("name 过长"));
    }
    if name
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':'))
    {
        return Err(bad_request("name 包含非法字符"));
    }
    if name == "." || name == ".." {
        return Err(bad_request("name 不能是 . 或 .."));
    }
    Ok(name.to_string())
}

fn validate_id(value: &str) -> Result<(), ApiError> {
    if is_sha256_hex(value) {
        Ok(())
    } else {
        Err(bad_request("id 必须是 64 位小写 SHA-256 十六进制"))
    }
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn has_zip_content_type(req: &Request) -> bool {
    header_value(req, "content-type")
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/zip")
        })
        .unwrap_or(false)
}

fn content_length(req: &Request) -> Option<u64> {
    header_value(req, "content-length").and_then(|value| value.trim().parse::<u64>().ok())
}

fn header_value(req: &Request, name: &'static str) -> Option<String> {
    req.headers()
        .iter()
        .find(|header| header.field.equiv(name))
        .map(|header| header.value.as_str().to_string())
}

// ── 文件系统 ────────────────────────────────────────────────────────────

fn ensure_real_dir(path: &Path) -> Result<(), ApiError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                Err(forbidden("本地素材库目录不安全，已拒绝"))
            } else {
                Ok(())
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(|_| internal("无法创建本地素材库目录"))?;
            let metadata =
                fs::symlink_metadata(path).map_err(|_| internal("无法检查本地素材库目录"))?;
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(forbidden("本地素材库目录不安全，已拒绝"));
            }
            Ok(())
        }
        Err(_) => Err(internal("无法检查本地素材库目录")),
    }
}

fn dir_is_real(path: &Path) -> Result<bool, ApiError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_reparse_point(&metadata) || !metadata.is_dir() {
                Err(forbidden("本地素材库路径不是安全的目录，已拒绝"))
            } else {
                Ok(true)
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(internal("无法检查本地素材库目录")),
    }
}

fn safe_file_exists(path: &Path) -> Result<bool, ApiError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_reparse_point(&metadata) || !metadata.is_file() {
                Err(forbidden("素材包路径不是安全的普通文件，已拒绝"))
            } else {
                Ok(true)
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(internal("无法检查素材包")),
    }
}

fn read_stored_pack(dir: &Path, id: &str) -> Option<StoredPack> {
    let zip_path = dir.join(format!("{id}.zip"));
    let zip_metadata = fs::symlink_metadata(&zip_path).ok()?;
    if is_reparse_point(&zip_metadata)
        || !zip_metadata.is_file()
        || zip_metadata.len() == 0
        || zip_metadata.len() > MAX_PACK_BYTES
    {
        return None;
    }
    let meta_path = dir.join(format!("{id}.json"));
    let data = read_small_file(&meta_path, MAX_META_BYTES).ok()?;
    let stored: StoredPack = serde_json::from_slice(&data).ok()?;
    if stored.version != META_VERSION
        || stored.id != id
        || stored.size != zip_metadata.len()
        || stored.updated_at == 0
    {
        return None;
    }
    let name = validate_name(&stored.name).ok()?;
    Some(StoredPack { name, ..stored })
}

fn read_small_file(path: &Path, max: u64) -> Result<Vec<u8>, ApiError> {
    #[cfg(not(windows))]
    {
        if fs::symlink_metadata(path)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(forbidden("本地素材包元数据是链接，已拒绝"));
        }
    }
    let file = open_no_follow(path, false).map_err(|_| not_found("本地素材包元数据不存在"))?;
    let metadata = file
        .metadata()
        .map_err(|_| internal("无法读取本地素材包元数据"))?;
    if is_reparse_point(&metadata) {
        return Err(forbidden("本地素材包元数据是链接，已拒绝"));
    }
    if !metadata.is_file() {
        return Err(not_found("本地素材包元数据不存在"));
    }
    if metadata.len() > max {
        return Err(too_large("本地素材包元数据过大"));
    }
    let mut data = Vec::with_capacity(metadata.len() as usize);
    file.take(max + 1)
        .read_to_end(&mut data)
        .map_err(|_| internal("读取本地素材包元数据失败"))?;
    if data.len() as u64 > max {
        return Err(too_large("本地素材包元数据过大"));
    }
    Ok(data)
}

fn open_zip_no_follow(path: &Path) -> Result<(File, u64), ApiError> {
    #[cfg(not(windows))]
    {
        if fs::symlink_metadata(path)
            .map(|metadata| metadata.file_type().is_symlink())
            .unwrap_or(false)
        {
            return Err(forbidden("素材包是链接，已拒绝"));
        }
    }
    let file = open_no_follow(path, false).map_err(|_| not_found("素材包不存在"))?;
    let metadata = file
        .metadata()
        .map_err(|_| internal("无法读取素材包属性"))?;
    if is_reparse_point(&metadata) {
        return Err(forbidden("素材包是链接/重解析点，已拒绝"));
    }
    if !metadata.is_file() {
        return Err(not_found("素材包不存在"));
    }
    if metadata.len() > MAX_PACK_BYTES {
        return Err(too_large("素材包超过大小上限"));
    }
    Ok((file, metadata.len()))
}

fn open_no_follow(path: &Path, write: bool) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(!write).write(write);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 打开重解析点本身而不是目标；随后 metadata 会再次拒绝链接。
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options.open(path)
}

fn hash_existing_zip(path: &Path) -> Result<String, ApiError> {
    let (file, _len) = open_zip_no_follow(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; READ_CHUNK];
    let mut total = 0u64;
    let mut limited = file.take(MAX_PACK_BYTES + 1);
    loop {
        let read = limited
            .read(&mut buffer)
            .map_err(|_| internal("读取已有素材包失败"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > MAX_PACK_BYTES {
            return Err(too_large("已有素材包超过大小上限"));
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_lower(hasher.finalize().as_slice()))
}

/// 用已验签的传入 ZIP 替换同 id 的损坏文件。先把旧 ZIP 改名为同目录
/// 备份，再发布新 ZIP 与元数据；任一步失败都尽力恢复旧 ZIP，避免丢失
/// 历史文件。成功后才移除备份。
fn replace_existing_pack(
    dir: &Path,
    temp_path: &Path,
    zip_path: &Path,
    meta_path: &Path,
    stored: &StoredPack,
) -> Result<Value, ApiError> {
    let backup_path = unique_temp_path(dir, "repair-backup");
    if fs::rename(zip_path, &backup_path).is_err() {
        let _ = fs::remove_file(temp_path);
        return Err(internal("无法备份损坏的素材包，已保留原文件"));
    }
    if fs::rename(temp_path, zip_path).is_err() {
        let restore_ok = fs::rename(&backup_path, zip_path).is_ok();
        let _ = fs::remove_file(temp_path);
        return Err(if restore_ok {
            internal("发布修复素材包失败，已还原原文件")
        } else {
            internal("发布修复素材包失败，原文件保存在临时备份中")
        });
    }
    if let Err(err) = write_meta_atomic(dir, meta_path, stored) {
        let _ = fs::remove_file(zip_path);
        let restore_ok = fs::rename(&backup_path, zip_path).is_ok();
        let _ = fs::remove_file(temp_path);
        return Err(if restore_ok {
            err
        } else {
            internal("元数据发布失败，原文件保存在临时备份中")
        });
    }
    let _ = fs::remove_file(&backup_path);
    Ok(stored.to_json())
}

fn unique_temp_path(dir: &Path, suffix: &str) -> PathBuf {
    let sequence = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    dir.join(format!(
        ".clastar-tmp-{}-{}-{}-{}",
        std::process::id(),
        sequence,
        nanos,
        suffix
    ))
}

fn create_temp_file(dir: &Path, suffix: &str) -> Result<(PathBuf, File), ApiError> {
    for _ in 0..MAX_TEMP_ATTEMPTS {
        let path = unique_temp_path(dir, suffix);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return Err(internal("无法创建临时文件")),
        }
    }
    Err(internal("无法创建临时文件"))
}

fn read_body_to_temp(reader: &mut dyn Read, file: &mut File) -> Result<(u64, String), ApiError> {
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut buffer = vec![0u8; READ_CHUNK];
    let mut limited = reader.take(MAX_PACK_BYTES + 1);
    loop {
        let read = limited
            .read(&mut buffer)
            .map_err(|_| bad_request("读取请求体失败"))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > MAX_PACK_BYTES {
            return Err(too_large("单个素材包超过 128 MiB 上限"));
        }
        hasher.update(&buffer[..read]);
        file.write_all(&buffer[..read])
            .map_err(|_| internal("写入临时文件失败"))?;
    }
    if total == 0 {
        return Err(bad_request("请求体为空"));
    }
    file.sync_all().map_err(|_| internal("同步临时文件失败"))?;
    let digest = hasher.finalize();
    Ok((total, hex_lower(digest.as_slice())))
}

fn write_meta_atomic(dir: &Path, meta_path: &Path, stored: &StoredPack) -> Result<(), ApiError> {
    let data = serde_json::to_vec(stored).map_err(|_| internal("序列化素材包元数据失败"))?;
    let (temp_path, mut file) = create_temp_file(dir, "json")?;
    let write_result = (|| -> std::io::Result<()> {
        file.write_all(&data)?;
        file.sync_all()
    })();
    drop(file);
    if write_result.is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err(internal("写入素材包元数据失败"));
    }
    if let Ok(metadata) = fs::symlink_metadata(meta_path) {
        if is_reparse_point(&metadata) || metadata.is_dir() {
            let _ = fs::remove_file(&temp_path);
            return Err(forbidden("素材包元数据路径不安全，已拒绝"));
        }
    }
    if fs::rename(&temp_path, meta_path).is_err() {
        let _ = fs::remove_file(&temp_path);
        return Err(internal("发布素材包元数据失败"));
    }
    Ok(())
}

fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

// ── 响应与工具 ──────────────────────────────────────────────────────────

fn respond_zip(req: Request, file: File, len: u64) {
    let response = Response::new(
        StatusCode(200),
        vec![
            Header::from_bytes("Content-Type", "application/zip").unwrap(),
            Header::from_bytes("Content-Length", len.to_string()).unwrap(),
            Header::from_bytes("Cache-Control", "no-store").unwrap(),
            Header::from_bytes("X-Content-Type-Options", "nosniff").unwrap(),
        ],
        file,
        Some(len as usize),
        None,
    );
    let _ = req.respond(response);
}

fn json_response(code: u16, body: &Value) -> Response<std::io::Cursor<Vec<u8>>> {
    let data = serde_json::to_vec(body).unwrap_or_default();
    let len = data.len();
    Response::from_data(data)
        .with_status_code(code)
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Content-Length", len.to_string()).unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u64::MAX as u128) as u64)
        .unwrap_or(1)
        .max(1)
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

fn bad_request(message: impl Into<String>) -> ApiError {
    ApiError::new(400, message)
}

fn forbidden(message: impl Into<String>) -> ApiError {
    ApiError::new(403, message)
}

fn not_found(message: impl Into<String>) -> ApiError {
    ApiError::new(404, message)
}

fn too_large(message: impl Into<String>) -> ApiError {
    ApiError::new(413, message)
}

fn unprocessable(message: impl Into<String>) -> ApiError {
    ApiError::new(422, message)
}

fn internal(message: impl Into<String>) -> ApiError {
    ApiError::new(500, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let sequence = TEST_SEQ.fetch_add(1, AtomicOrdering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "clastar-local-packs-test-{}-{}-{}",
            std::process::id(),
            label,
            sequence
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn start(app_data: &Path) -> (String, String) {
        let dist = temp_dir("dist");
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let (port, token, _handle) =
            crate::server::start_with_listener(
                listener,
                dist,
                app_data.to_path_buf(),
                std::sync::Arc::new(crate::download_settings::Store::new(app_data.to_path_buf())),
            )
            .unwrap();
        (format!("http://127.0.0.1:{port}"), token)
    }

    fn sha_hex(data: &[u8]) -> String {
        let digest = Sha256::digest(data);
        hex_lower(digest.as_slice())
    }

    fn status(result: Result<ureq::Response, ureq::Error>) -> u16 {
        match result {
            Ok(response) => response.status(),
            Err(ureq::Error::Status(code, _)) => code,
            Err(err) => panic!("transport error: {err}"),
        }
    }

    fn query(name: &str) -> String {
        url::form_urlencoded::Serializer::new(String::new())
            .append_pair("name", name)
            .finish()
    }

    fn put(
        base: &str,
        kind: &str,
        id: &str,
        name: &str,
        data: &[u8],
        token: &str,
        origin: &str,
    ) -> Result<ureq::Response, ureq::Error> {
        ureq::put(&format!(
            "{base}/api/local-packs/{kind}/{id}?{}",
            query(name)
        ))
        .set("Content-Type", "application/zip")
        .set("Origin", origin)
        .set("X-Clastar-Session", token)
        .send_bytes(data)
    }

    fn get_authorized(base: &str, path: &str, token: &str) -> Result<ureq::Response, ureq::Error> {
        ureq::get(&format!("{base}{path}"))
            .set("Sec-Fetch-Site", "same-origin")
            .set("X-Clastar-Session", token)
            .call()
    }

    fn count_extension(dir: &Path, extension: &str) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry.path().extension().and_then(|value| value.to_str()) == Some(extension)
            })
            .count()
    }

    fn count_temp_files(dir: &Path) -> usize {
        fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".clastar-tmp-")
            })
            .count()
    }

    #[test]
    fn same_id_put_repairs_corrupted_zip() {
        let app_data = temp_dir("repair-corrupt");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let data = b"verified-repair-bytes";
        let id = sha_hex(data);
        put(
            &base,
            "textures",
            &id,
            "original.zip",
            data,
            &token,
            &origin,
        )
        .unwrap();

        let kind_dir = app_data.join("local").join("imports").join("textures");
        let zip_path = kind_dir.join(format!("{id}.zip"));

        // 同尺寸损坏：旧文件大小与传入包一致，但哈希不同。
        let mut corrupted = data.to_vec();
        corrupted[0] ^= 0xff;
        fs::write(&zip_path, &corrupted).unwrap();
        let response = put(
            &base,
            "textures",
            &id,
            "repaired.zip",
            data,
            &token,
            &origin,
        )
        .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(fs::read(&zip_path).unwrap(), data);
        assert_eq!(count_temp_files(&kind_dir), 0);

        let body = get_authorized(&base, "/api/local-packs/textures", &token)
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        let packs = value["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0]["name"], "repaired.zip");
        let response =
            get_authorized(&base, &format!("/api/local-packs/textures/{id}"), &token).unwrap();
        let mut bytes = Vec::new();
        response.into_reader().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, data);

        // 尺寸不同损坏：直接以验签通过的传入 ZIP 修复。
        fs::write(&zip_path, b"short").unwrap();
        let response = put(
            &base,
            "textures",
            &id,
            "repaired-again.zip",
            data,
            &token,
            &origin,
        )
        .unwrap();
        assert_eq!(response.status(), 200);
        let value: Value = serde_json::from_str(&response.into_string().unwrap()).unwrap();
        assert_eq!(value["id"], id);
        assert_eq!(value["name"], "repaired-again.zip");
        assert_eq!(value["size"], data.len() as u64);
        assert_eq!(fs::read(&zip_path).unwrap(), data);
        assert_eq!(count_temp_files(&kind_dir), 0);
    }

    #[test]
    fn total_bytes_failure_cleans_new_temp() {
        let app_data = temp_dir("total-bytes-failure");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let old = b"old-pack-bytes";
        let old_id = sha_hex(old);
        put(&base, "textures", &old_id, "old.zip", old, &token, &origin).unwrap();

        // 让 total_zip_bytes 在扫描 blocks 类型时失败。
        let imports = app_data.join("local").join("imports");
        fs::write(imports.join("blocks"), b"not a directory").unwrap();

        let new = b"new-pack-bytes";
        let new_id = sha_hex(new);
        let response = put(&base, "textures", &new_id, "new.zip", new, &token, &origin);
        assert_eq!(status(response), 403);

        let kind_dir = imports.join("textures");
        assert!(!kind_dir.join(format!("{new_id}.zip")).exists());
        assert!(!kind_dir.join(format!("{new_id}.json")).exists());
        assert_eq!(count_temp_files(&kind_dir), 0);

        let body = get_authorized(&base, "/api/local-packs/textures", &token)
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        let packs = value["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0]["id"], old_id);
    }

    #[cfg(windows)]
    #[test]
    fn metadata_write_failure_preserves_existing_pack_and_cleans_temp() {
        use std::os::windows::fs::OpenOptionsExt;

        let app_data = temp_dir("meta-write-failure");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let data = b"existing-pack-stays-readable";
        let id = sha_hex(data);
        put(&base, "create", &id, "old.zip", data, &token, &origin).unwrap();

        let kind_dir = app_data.join("local").join("imports").join("create");
        let zip_path = kind_dir.join(format!("{id}.zip"));
        let meta_path = kind_dir.join(format!("{id}.json"));
        let old_zip = fs::read(&zip_path).unwrap();
        let old_meta = fs::read(&meta_path).unwrap();

        // 真实落盘失败：独占打开元数据文件，禁止共享删除；后续 rename
        // 覆盖该路径会被 Windows 拒绝。
        let locked = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&meta_path)
            .unwrap();

        let response = put(&base, "create", &id, "new-name.zip", data, &token, &origin);
        assert_eq!(status(response), 500);
        drop(locked);

        assert_eq!(fs::read(&zip_path).unwrap(), old_zip);
        assert_eq!(fs::read(&meta_path).unwrap(), old_meta);
        assert_eq!(count_extension(&kind_dir, "zip"), 1);
        assert_eq!(count_extension(&kind_dir, "json"), 1);
        assert_eq!(count_temp_files(&kind_dir), 0);

        let body = get_authorized(&base, "/api/local-packs/create", &token)
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        let packs = value["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0]["name"], "old.zip");
        let response =
            get_authorized(&base, &format!("/api/local-packs/create/{id}"), &token).unwrap();
        let mut bytes = Vec::new();
        response.into_reader().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, old_zip);
    }

    #[test]
    fn health_reports_availability_without_operations() {
        let app_data = temp_dir("health");
        let (base, token) = start(&app_data);

        let body = ureq::get(&format!("{base}/api/local-packs/health"))
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(body, r#"{"available":false}"#);

        let body = ureq::get(&format!("{base}/api/local-packs/health"))
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        assert_eq!(body, r#"{"available":true}"#);

        assert_eq!(
            status(
                ureq::get(&format!("{base}/api/local-packs/health"))
                    .set("Origin", "https://evil.example")
                    .call()
            ),
            403
        );
    }

    #[test]
    fn list_sorts_by_updated_at_descending() {
        let app_data = temp_dir("sort");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let first = b"first-pack";
        let second = b"second-pack";
        let first_id = sha_hex(first);
        let second_id = sha_hex(second);

        put(
            &base,
            "blocks",
            &first_id,
            "first.zip",
            first,
            &token,
            &origin,
        )
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(15));
        put(
            &base,
            "blocks",
            &second_id,
            "second.zip",
            second,
            &token,
            &origin,
        )
        .unwrap();

        let body = get_authorized(&base, "/api/local-packs/blocks", &token)
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        let packs = value["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 2);
        assert_eq!(packs[0]["id"], second_id);
        assert_eq!(packs[1]["id"], first_id);
    }

    #[test]
    fn put_list_get_delete_roundtrip_and_disk_restart() {
        let app_data = temp_dir("roundtrip");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let data = b"PK\x03\x04local-pack-test-bytes";
        let id = sha_hex(data);

        let endpoint = format!(
            "{base}/api/local-packs/textures/{id}?{}",
            query("示例 素材包.zip")
        );

        assert_eq!(
            status(
                ureq::put(&endpoint)
                    .set("Content-Type", "application/zip")
                    .set("Origin", &origin)
                    .send_bytes(data)
            ),
            401
        );
        // PUT/DELETE 必须有同源 Origin；只有令牌也不放宽。
        assert_eq!(
            status(
                ureq::put(&endpoint)
                    .set("Content-Type", "application/zip")
                    .set("X-Clastar-Session", &token)
                    .send_bytes(data)
            ),
            403
        );
        assert_eq!(
            status(
                ureq::put(&endpoint)
                    .set("Content-Type", "application/zip")
                    .set("Origin", "https://evil.example")
                    .set("X-Clastar-Session", &token)
                    .send_bytes(data)
            ),
            403
        );

        let response = put(
            &base,
            "textures",
            &id,
            "示例 素材包.zip",
            data,
            &token,
            &origin,
        )
        .unwrap();
        let value: Value = serde_json::from_str(&response.into_string().unwrap()).unwrap();
        assert_eq!(value["id"], id);
        assert_eq!(value["name"], "示例 素材包.zip");
        assert_eq!(value["size"], data.len() as u64);
        assert!(value["updatedAt"].as_u64().unwrap() > 0);

        // 浏览器同源 GET 可能没有 Origin；Sec-Fetch-Site 或 Referer 即可。
        let body = ureq::get(&format!("{base}/api/local-packs/textures"))
            .set("Sec-Fetch-Site", "same-origin")
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        let packs = value["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0]["id"], id);
        assert_eq!(packs[0]["name"], "示例 素材包.zip");

        // 有有效会话时，仅凭令牌也允许 GET。
        assert_eq!(
            status(
                ureq::get(&format!("{base}/api/local-packs/textures"))
                    .set("X-Clastar-Session", &token)
                    .call()
            ),
            200
        );
        assert_eq!(
            status(ureq::get(&format!("{base}/api/local-packs/textures")).call()),
            401
        );
        assert_eq!(
            status(
                ureq::get(&format!("{base}/api/local-packs/textures"))
                    .set("Origin", "https://evil.example")
                    .set("X-Clastar-Session", &token)
                    .call()
            ),
            403
        );

        let response = ureq::get(&format!("{base}/api/local-packs/textures/{id}"))
            .set("Referer", &format!("{origin}/"))
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(response.header("Content-Type"), Some("application/zip"));
        let mut bytes = Vec::new();
        response.into_reader().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, data);

        assert_eq!(
            status(get_authorized(
                &base,
                &format!("/api/local-packs/textures/{}", "0".repeat(64)),
                &token
            )),
            404
        );
        assert_eq!(
            status(get_authorized(&base, "/api/local-packs/models", &token)),
            404
        );

        // 重复 PUT 相同内容：不新增文件，只更新展示名。
        let response = put(&base, "textures", &id, "改名.zip", data, &token, &origin).unwrap();
        let value: Value = serde_json::from_str(&response.into_string().unwrap()).unwrap();
        assert_eq!(value["id"], id);
        assert_eq!(value["name"], "改名.zip");
        assert_eq!(value["size"], data.len() as u64);

        let kind_dir = app_data.join("local").join("imports").join("textures");
        assert_eq!(count_extension(&kind_dir, "zip"), 1);
        assert_eq!(count_extension(&kind_dir, "json"), 1);

        // 新的 store 实例等价于应用重启后重新打开磁盘。
        let reopened = LocalPacks::new(app_data.clone());
        let listed = reopened.list(Kind::Textures).unwrap();
        let packs = listed["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 1);
        assert_eq!(packs[0]["id"], id);
        assert_eq!(packs[0]["name"], "改名.zip");
        let (mut file, len) = reopened.open(Kind::Textures, &id).unwrap();
        assert_eq!(len, data.len() as u64);
        let mut reread = Vec::new();
        file.read_to_end(&mut reread).unwrap();
        assert_eq!(reread, data);

        let response = ureq::delete(&format!("{base}/api/local-packs/textures/{id}"))
            .set("Origin", &origin)
            .set("X-Clastar-Session", &token)
            .call()
            .unwrap();
        let value: Value = serde_json::from_str(&response.into_string().unwrap()).unwrap();
        assert_eq!(value["ok"], true);
        assert_eq!(count_extension(&kind_dir, "zip"), 0);
        assert_eq!(count_extension(&kind_dir, "json"), 0);
        assert_eq!(
            status(get_authorized(
                &base,
                &format!("/api/local-packs/textures/{id}"),
                &token
            )),
            404
        );
        let body = get_authorized(&base, "/api/local-packs/textures", &token)
            .unwrap()
            .into_string()
            .unwrap();
        let value: Value = serde_json::from_str(&body).unwrap();
        assert!(value["packs"].as_array().unwrap().is_empty());
    }

    #[test]
    fn rejects_invalid_methods_content_and_names() {
        let app_data = temp_dir("rejects");
        let (base, token) = start(&app_data);
        let origin = base.clone();
        let data = b"payload";
        let id = sha_hex(data);

        assert_eq!(
            status(
                ureq::put(&format!(
                    "{base}/api/local-packs/blocks/{id}?{}",
                    query("a.zip")
                ))
                .set("Content-Type", "text/plain")
                .set("Origin", &origin)
                .set("X-Clastar-Session", &token)
                .send_bytes(data)
            ),
            415
        );

        assert_eq!(
            status(
                ureq::put(&format!(
                    "{base}/api/local-packs/blocks/{}?{}",
                    "0".repeat(64),
                    query("a.zip")
                ))
                .set("Content-Type", "application/zip")
                .set("Origin", &origin)
                .set("X-Clastar-Session", &token)
                .send_bytes(data)
            ),
            422
        );

        let traversal = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("name", "../evil.zip")
            .finish();
        assert_eq!(
            status(
                ureq::put(&format!("{base}/api/local-packs/blocks/{id}?{traversal}"))
                    .set("Content-Type", "application/zip")
                    .set("Origin", &origin)
                    .set("X-Clastar-Session", &token)
                    .send_bytes(data)
            ),
            400
        );

        let empty_id = sha_hex(b"");
        assert_eq!(
            status(
                ureq::put(&format!(
                    "{base}/api/local-packs/blocks/{empty_id}?{}",
                    query("empty.zip")
                ))
                .set("Content-Type", "application/zip")
                .set("Origin", &origin)
                .set("X-Clastar-Session", &token)
                .send_bytes(&[])
            ),
            400
        );

        assert_eq!(
            status(
                ureq::put(&format!(
                    "{base}/api/local-packs/blocks/nothex?{}",
                    query("a.zip")
                ))
                .set("Content-Type", "application/zip")
                .set("Origin", &origin)
                .set("X-Clastar-Session", &token)
                .send_bytes(data)
            ),
            400
        );

        assert_eq!(
            status(
                ureq::delete(&format!("{base}/api/local-packs/blocks/{id}"))
                    .set("Origin", &origin)
                    .set("X-Clastar-Session", &token)
                    .call()
            ),
            404
        );
        assert_eq!(
            status(
                ureq::post(&format!("{base}/api/local-packs/blocks/{id}"))
                    .set("Origin", &origin)
                    .set("X-Clastar-Session", &token)
                    .send_string("")
            ),
            405
        );
        assert_eq!(
            status(get_authorized(&base, "/api/local-packs/models", &token)),
            404
        );
    }
}
