//! 模组纹理工作区：系统原生目录授权 + 受约束的纹理读写。
//!
//! 安全模型：
//! * 资源根只能由系统原生文件夹选择器选取；客户端不能提交绝对路径。
//! * 只能访问 `<root>/assets/<namespace>/textures/**.png` 及其同名 `.mcmeta`。
//! * 路径逐段检查，不跟随符号链接、目录联接（junction）或任何重解析点。
//! * `generated/build/run/out/target/node_modules/.gradle` 等明显产物目录标记只读，
//!   且每次请求重新计算。
//! * 写回以「PNG + 同名 sidecar」整体 fingerprint 为乐观锁；先写临时文件，
//!   二次校验后替换；两文件替换中途失败时尽力回滚并报告。
//!
//! 该模块不依赖 Tauri 窗口，只由 `server.rs` 在回环 HTTP 上调用；原生选择器
//! 必须在独立线程运行，避免阻塞 tiny_http 的请求循环。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_REQUEST_BODY: usize = 12 * 1024 * 1024;
const MAX_PNG_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PNG_B64_CHARS: usize = 12 * 1024 * 1024;
const MAX_MCMETA_BYTES: u64 = 256 * 1024;
const MAX_PATH_INPUT: usize = 1024;
const MAX_ROOT_ID: usize = 128;
const MAX_TEXTURES: usize = 20_000;
const MAX_WARNINGS: usize = 200;
const MAX_WALK_DEPTH: usize = 32;

const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// 明显属于构建/运行/依赖产物的目录名（不区分大小写）。
/// 资源根路径中只要出现一段，就视为只读。
const READ_ONLY_SEGMENTS: &[&str] = &[
    "build",
    "generated",
    "run",
    "out",
    "target",
    "node_modules",
    ".gradle",
    ".git",
    "deps",
    "obj",
    "bin",
    "dist",
    ".idea",
    "libs",
];

static OWNER_HWND: AtomicIsize = AtomicIsize::new(0);
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}

impl ApiError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    pub fn body(&self) -> Value {
        json!({ "error": self.message })
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.status, self.message)
    }
}

impl std::error::Error for ApiError {}

fn bad_request(message: impl Into<String>) -> ApiError {
    ApiError::new(400, message)
}

fn forbidden(message: impl Into<String>) -> ApiError {
    ApiError::new(403, message)
}

fn not_found(message: impl Into<String>) -> ApiError {
    ApiError::new(404, message)
}

fn conflict(message: impl Into<String>) -> ApiError {
    ApiError::new(409, message)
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

#[derive(Debug)]
pub enum Action {
    Pick,
    List {
        root_id: String,
    },
    Read {
        root_id: String,
        path: String,
    },
    Apply {
        root_id: String,
        path: String,
        expected: String,
        png_b64: String,
        mcmeta: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootView {
    pub id: String,
    pub name: String,
    pub path: String,
    pub read_only: bool,
}

#[derive(Debug, Serialize)]
struct TextureEntry {
    id: String,
    path: String,
    mcmeta: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredRoot {
    id: String,
    path: String,
    canonical: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct RootsFile {
    version: u32,
    roots: Vec<StoredRoot>,
}

struct ResolvedRoot {
    id: String,
    name: String,
    path: String,
    canonical: PathBuf,
    read_only: bool,
}

impl ResolvedRoot {
    fn view(&self) -> RootView {
        RootView {
            id: self.id.clone(),
            name: self.name.clone(),
            path: self.path.clone(),
            read_only: self.read_only,
        }
    }
}

struct TextureTarget {
    png: PathBuf,
    mcmeta: PathBuf,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LookupMode {
    Read,
    Apply,
}

pub struct Workspace {
    app_data_dir: PathBuf,
    roots_file: PathBuf,
    roots: Mutex<HashMap<String, StoredRoot>>,
    picker_busy: AtomicBool,
    write_lock: Mutex<()>,
}

impl Workspace {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let roots_file = app_data_dir.join("mod-workspace-roots.json");
        let roots = load_roots(&roots_file);
        Self {
            app_data_dir,
            roots_file,
            roots: Mutex::new(roots),
            picker_busy: AtomicBool::new(false),
            write_lock: Mutex::new(()),
        }
    }

    /// 由独立线程调用；内部有并发保护。原生文件夹选择器返回后再授权资源根。
    pub fn pick(&self) -> Result<Value, ApiError> {
        if self.picker_busy.swap(true, Ordering::SeqCst) {
            return Err(conflict("已有一个文件夹选择窗口打开，请先完成或取消"));
        }
        struct BusyGuard<'a>(&'a AtomicBool);
        impl Drop for BusyGuard<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::SeqCst);
            }
        }
        let _busy = BusyGuard(&self.picker_busy);

        let picked = pick_native_folder("选择模组资源根目录（需直接包含 assets 文件夹）")?;
        let Some(path) = picked else {
            return Ok(json!({ "root": Value::Null }));
        };
        let view = self.register_root(&path)?;
        Ok(json!({ "root": view }))
    }

    pub fn list(&self, root_id: &str) -> Result<Value, ApiError> {
        let root = self.resolve_root(root_id)?;
        let assets = root.canonical.join("assets");
        let assets_md = fs::symlink_metadata(&assets)
            .map_err(|_| not_found("资源根下的 assets 目录不存在或已失效，请重新选择"))?;
        if is_reparse_point(&assets_md) {
            return Err(forbidden("assets 目录是符号链接/目录联接/重解析点，已拒绝"));
        }
        if !assets_md.is_dir() {
            return Err(not_found("资源根下的 assets 不是普通目录，请重新选择"));
        }

        let mut warnings = BTreeSet::new();
        let mut textures = Vec::new();

        let namespaces = read_dir_sorted(&assets).map_err(|_| internal("无法读取 assets 目录"))?;
        'namespaces: for ns_entry in namespaces {
            if textures.len() >= MAX_TEXTURES {
                add_warning(&mut warnings, "纹理数量超过上限，列表已截断");
                break;
            }
            let Some(ns) = entry_name(&ns_entry) else {
                add_warning(&mut warnings, "已跳过文件名不是有效 UTF-8 的命名空间目录");
                continue;
            };
            if !valid_namespace(&ns) {
                add_warning(
                    &mut warnings,
                    format!("已跳过不符合 Minecraft 命名规范的命名空间目录：{ns}"),
                );
                continue;
            }
            let ns_path = ns_entry.path();
            let ns_md = match fs::symlink_metadata(&ns_path) {
                Ok(md) => md,
                Err(_) => {
                    add_warning(&mut warnings, format!("无法检查命名空间目录：assets/{ns}"));
                    continue;
                }
            };
            if is_reparse_point(&ns_md) {
                add_warning(
                    &mut warnings,
                    format!("已跳过符号链接/目录联接/重解析点：assets/{ns}"),
                );
                continue;
            }
            if !ns_md.is_dir() {
                add_warning(&mut warnings, format!("已跳过非目录项：assets/{ns}"));
                continue;
            }
            if !canonical_within(&root.canonical, &ns_path) {
                add_warning(
                    &mut warnings,
                    format!("已跳过越界的命名空间目录：assets/{ns}"),
                );
                continue;
            }

            let textures_dir = ns_path.join("textures");
            let tex_md = match fs::symlink_metadata(&textures_dir) {
                Ok(md) => md,
                Err(_) => continue,
            };
            if is_reparse_point(&tex_md) {
                add_warning(
                    &mut warnings,
                    format!("已跳过符号链接/目录联接/重解析点：assets/{ns}/textures"),
                );
                continue;
            }
            if !tex_md.is_dir() || !canonical_within(&root.canonical, &textures_dir) {
                continue;
            }
            walk_textures(
                &textures_dir,
                &root.canonical,
                &mut textures,
                &mut warnings,
                0,
            );
            if textures.len() >= MAX_TEXTURES {
                add_warning(&mut warnings, "纹理数量超过上限，列表已截断");
                break 'namespaces;
            }
        }

        textures.sort_by(|a, b| a.id.cmp(&b.id).then_with(|| a.path.cmp(&b.path)));
        let warnings: Vec<String> = warnings.into_iter().collect();
        Ok(json!({
            "root": root.view(),
            "textures": textures,
            "warnings": warnings,
        }))
    }

    pub fn read(&self, root_id: &str, path: &str) -> Result<Value, ApiError> {
        let root = self.resolve_root(root_id)?;
        let target = resolve_texture(&root, path, LookupMode::Read)?;

        let png = read_plain_file(&target.png, MAX_PNG_BYTES, "纹理文件不存在").map_err(|e| {
            if e.status == 500 {
                not_found("纹理文件不存在")
            } else {
                e
            }
        })?;
        validate_png(&png)?;

        let mcmeta_bytes = match sidecar_bytes(&target.mcmeta, LookupMode::Read)? {
            Some(bytes) => Some(bytes),
            None => None,
        };
        let mcmeta = match &mcmeta_bytes {
            Some(bytes) => {
                let text = String::from_utf8(bytes.clone())
                    .map_err(|_| unprocessable("同名 .mcmeta 不是 UTF-8 文本"))?;
                validate_mcmeta_text(&text)?;
                Some(text)
            }
            None => None,
        };

        let fingerprint = compute_fingerprint(&png, mcmeta_bytes.as_deref());
        Ok(json!({
            "png": encode_b64(&png),
            "mcmeta": mcmeta,
            "fingerprint": fingerprint,
        }))
    }

    pub fn apply(
        &self,
        root_id: &str,
        path: &str,
        expected: &str,
        png_b64: &str,
        mcmeta: Option<String>,
    ) -> Result<Value, ApiError> {
        let root = self.resolve_root(root_id)?;
        if root.read_only {
            return Err(forbidden(
                "该资源根位于 generated/build/run/out/依赖等目录，已只读保护",
            ));
        }
        if !is_fingerprint(expected) {
            return Err(bad_request("expected 必须是 64 位十六进制内容指纹"));
        }

        let target = resolve_texture(&root, path, LookupMode::Apply)?;
        // 串行化本进程内的写回；外部进程的并发修改仍由 fingerprint 检测。
        let _write_guard = self
            .write_lock
            .lock()
            .map_err(|_| internal("写回锁不可用，请稍后重试"))?;
        let current = read_current_state(&target)?;

        if !current.fingerprint.eq_ignore_ascii_case(expected) {
            return Err(conflict(
                "纹理或同名 .mcmeta 已在磁盘上变化，请重新读取后再写入（冲突）",
            ));
        }

        let new_png = decode_b64(png_b64, MAX_PNG_BYTES as usize)?;
        validate_png(&new_png)?;

        let new_meta = match mcmeta {
            None => {
                if current.meta.is_some() {
                    return Err(conflict(
                        "已存在同名 .mcmeta；该接口不接受 null，也不会删除现有 sidecar",
                    ));
                }
                None
            }
            Some(text) => {
                validate_mcmeta_text(&text)?;
                Some(text.into_bytes())
            }
        };

        let png_changed = new_png != current.png;
        let meta_changed = new_meta != current.meta;
        if !png_changed && !meta_changed {
            return Ok(json!({
                "fingerprint": current.fingerprint,
                "changed": false,
            }));
        }

        // 写回前再次确认根、父目录和目标都没有被替换成链接/越界。
        validate_write_target(&root, &target)?;

        let png_permissions = fs::metadata(&target.png).ok().map(|m| m.permissions());
        let meta_permissions = fs::metadata(&target.mcmeta).ok().map(|m| m.permissions());

        let mut staged_png = if png_changed {
            Some(stage_bytes(&target.png, &new_png, png_permissions.clone())?)
        } else {
            None
        };
        let mut staged_meta = if meta_changed {
            let bytes = new_meta
                .as_deref()
                .ok_or_else(|| internal("内部状态错误：sidecar 变更但内容为空"))?;
            Some(stage_bytes(&target.mcmeta, bytes, meta_permissions)?)
        } else {
            None
        };

        // 以整个 PNG + sidecar 的磁盘 fingerprint 为基线做第二次检查。
        let fresh = read_current_state(&target)?;
        if !fresh.fingerprint.eq_ignore_ascii_case(&current.fingerprint) {
            return Err(conflict(
                "写回前检测到磁盘内容变化，请重新读取后再试（冲突）",
            ));
        }

        let meta_was_absent = current.meta.is_none();
        let mut png_replaced = false;
        if let Some(staged) = staged_png.as_mut() {
            if let Err(err) = replace_staged(staged, &target.png) {
                return Err(internal(format!(
                    "写入 PNG 失败，未修改磁盘内容：{}",
                    io_hint(&err)
                )));
            }
            png_replaced = true;
        }

        if let Some(staged) = staged_meta.as_mut() {
            // sidecar 预检时不存在：必须用「不存在才创建」的原子方式，
            // 防止提交前外部创建的同名 .mcmeta 被覆盖。已有 sidecar 才允许替换。
            let write_result = if meta_was_absent {
                create_staged_no_replace(staged, &target.mcmeta)
            } else {
                replace_staged(staged, &target.mcmeta)
            };
            if let Err(err) = write_result {
                let rollback = if png_replaced {
                    rollback_written_png(&target.png, &new_png, &current.png, png_permissions)
                } else {
                    "PNG 未改动".to_string()
                };
                if meta_was_absent && is_already_exists(&err) {
                    return Err(conflict(format!(
                        "提交前发现同名 .mcmeta 已被外部创建，未覆盖外部文件（冲突）；{}",
                        rollback
                    )));
                }
                return Err(internal(format!(
                    "写入 .mcmeta 失败（{}）；{}",
                    io_hint(&err),
                    rollback
                )));
            }
        }

        // 读取磁盘最终状态并验证。
        let after = match read_current_state(&target) {
            Ok(state) => state,
            Err(_) => {
                return Err(internal(
                    "写入已执行，但重新读取校验失败；请重新读取确认当前内容",
                ));
            }
        };
        if after.png != new_png || after.meta != new_meta {
            return Err(internal("写入后内容校验不一致；请重新读取确认当前内容"));
        }

        Ok(json!({
            "fingerprint": after.fingerprint,
            "changed": true,
        }))
    }

    fn resolve_root(&self, root_id: &str) -> Result<ResolvedRoot, ApiError> {
        let stored = {
            let roots = self
                .roots
                .lock()
                .map_err(|_| internal("资源根授权表不可用"))?;
            roots
                .get(root_id)
                .cloned()
                .ok_or_else(|| not_found("资源根未授权或已失效，请重新选择"))?
        };

        let path = PathBuf::from(&stored.path);
        let md = fs::symlink_metadata(&path)
            .map_err(|_| not_found("资源根不存在或已失效，请重新选择"))?;
        if is_reparse_point(&md) {
            return Err(forbidden("资源根是符号链接/目录联接/重解析点，已拒绝访问"));
        }
        if !md.is_dir() {
            return Err(not_found("资源根不是普通目录，请重新选择"));
        }
        let canonical =
            fs::canonicalize(&path).map_err(|_| not_found("无法解析资源根路径，请重新选择"))?;
        if canonical_key(&canonical) != stored.canonical {
            return Err(not_found("资源根路径已变化，请重新选择"));
        }
        check_assets_dir(&canonical).map_err(|e| {
            if e.status == 422 {
                not_found("资源根下的 assets 目录不可用，请重新选择")
            } else {
                e
            }
        })?;

        let display = display_path(&canonical);
        let name = canonical
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| display.clone());
        let read_only = has_read_only_segment(&canonical);
        Ok(ResolvedRoot {
            id: stored.id,
            name,
            path: display,
            canonical,
            read_only,
        })
    }

    fn register_root(&self, picked: &Path) -> Result<RootView, ApiError> {
        if !picked.is_absolute() {
            return Err(bad_request("系统文件夹选择器返回了非绝对路径"));
        }
        let md =
            fs::symlink_metadata(picked).map_err(|_| unprocessable("所选目录不存在或无法访问"))?;
        if is_reparse_point(&md) {
            return Err(unprocessable(
                "所选目录是符号链接/目录联接/重解析点，请选择真实资源目录",
            ));
        }
        if !md.is_dir() {
            return Err(unprocessable("所选路径不是文件夹"));
        }
        let canonical =
            fs::canonicalize(picked).map_err(|_| unprocessable("无法解析所选目录路径"))?;
        check_assets_dir(&canonical)?;

        let id = root_id_for(&canonical);
        let stored = StoredRoot {
            id: id.clone(),
            path: display_path(&canonical),
            canonical: canonical_key(&canonical),
        };
        let view = ResolvedRoot {
            id: stored.id.clone(),
            name: canonical
                .file_name()
                .and_then(|s| s.to_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| stored.path.clone()),
            path: stored.path.clone(),
            canonical: canonical.clone(),
            read_only: has_read_only_segment(&canonical),
        }
        .view();

        {
            let mut roots = self
                .roots
                .lock()
                .map_err(|_| internal("资源根授权表不可用"))?;
            roots.insert(id, stored);
        }
        self.save_roots();
        Ok(view)
    }

    fn save_roots(&self) {
        let roots: Vec<StoredRoot> = match self.roots.lock() {
            Ok(map) => {
                let mut list: Vec<StoredRoot> = map.values().cloned().collect();
                list.sort_by(|a, b| a.id.cmp(&b.id));
                list
            }
            Err(_) => return,
        };
        let payload = RootsFile { version: 1, roots };
        let Ok(bytes) = serde_json::to_vec_pretty(&payload) else {
            return;
        };
        if fs::create_dir_all(&self.app_data_dir).is_err() {
            return;
        }
        let temp = unique_temp_path(&self.app_data_dir, "roots");
        let Ok(mut file) = OpenOptions::new().write(true).create_new(true).open(&temp) else {
            return;
        };
        if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
            let _ = fs::remove_file(&temp);
            return;
        }
        drop(file);
        if fs::rename(&temp, &self.roots_file).is_err() {
            let _ = fs::remove_file(&temp);
        }
    }
}

pub fn set_owner_hwnd(raw: isize) {
    OWNER_HWND.store(raw, Ordering::SeqCst);
}

/// Tauri `initialization_script` 内容：只在可信顶级窗口中保留 token，
/// 并仅为同源的模组工作区、本地素材库与下载设置请求附加 `X-Clastar-Session`。
///
/// token 位于 IIFE 闭包内，不挂到 `window`，不进入 URL/cookie/历史。
/// fetch 与 XMLHttpRequest 都被透明包装；其他请求原样放行。
pub fn session_initialization_script(token: &str, origin: &str) -> String {
    let token_literal = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string());
    let origin_literal = serde_json::to_string(origin).unwrap_or_else(|_| "\"\"".to_string());
    let template = r#"(function () {
  "use strict";
  if (window.top !== window || location.protocol !== "http:" || location.origin !== __CLASTAR_ORIGIN__) return;
  // 只用于选存储后端；原生接口仍以会话请求头授权。
  Object.defineProperty(window, "__CLASTAR_DESKTOP__", { value: true });
  var TOKEN = __CLASTAR_TOKEN__;
  function isWorkspaceRequest(raw) {
    try {
      var url = new URL(String(raw), location.href);
      var path = url.pathname;
      return url.origin === location.origin &&
        (path === "/api/mod-workspace" ||
         path === "/api/mod-workspace/health" ||
         path === "/api/local-packs" ||
         path.indexOf("/api/local-packs/") === 0 ||
         path === "/api/download-settings" ||
         path.indexOf("/api/download-settings/") === 0 ||
         path === "/api/desktop-collab" ||
         path.indexOf("/api/desktop-collab/") === 0 ||
         path.indexOf("/api/collab/v1/") === 0);
    } catch (_) {
      return false;
    }
  }
  var nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function (input, init) {
      try {
        var raw = "";
        if (typeof input === "string") raw = input;
        else if (typeof URL !== "undefined" && input instanceof URL) raw = input.href;
        else if (input && typeof input.url === "string") raw = input.url;
        if (raw && isWorkspaceRequest(raw)) {
          var headers = new Headers(
            (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined));
          if (init && init.headers) {
            new Headers(init.headers).forEach(function (value, key) { headers.set(key, value); });
          }
          headers.set("X-Clastar-Session", TOKEN);
          var mergedInit = Object.assign({}, init || {}, { headers: headers });
          if (typeof Request !== "undefined" && input instanceof Request) {
            return nativeFetch.call(this, new Request(input, mergedInit));
          }
          return nativeFetch.call(this, input, mergedInit);
        }
      } catch (_) {}
      return nativeFetch.apply(this, arguments);
    };
  }
  var XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    var nativeOpen = XHR.prototype.open;
    var nativeSend = XHR.prototype.send;
    var nativeSetHeader = XHR.prototype.setRequestHeader;
    var xhrTargets = new WeakMap();
    XHR.prototype.open = function (method, url) {
      try { xhrTargets.set(this, isWorkspaceRequest(url)); } catch (_) {}
      return nativeOpen.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      try {
        if (xhrTargets.get(this)) {
          nativeSetHeader.call(this, "X-Clastar-Session", TOKEN);
        }
      } catch (_) {}
      return nativeSend.apply(this, arguments);
    };
  }
})();"#;
    template
        .replace("__CLASTAR_ORIGIN__", &origin_literal)
        .replace("__CLASTAR_TOKEN__", &token_literal)
}

#[cfg(windows)]
pub(crate) fn owner_hwnd() -> Option<windows::Win32::Foundation::HWND> {
    let raw = OWNER_HWND.load(Ordering::SeqCst);
    if raw == 0 {
        None
    } else {
        Some(windows::Win32::Foundation::HWND(
            raw as *mut std::ffi::c_void,
        ))
    }
}

#[cfg(windows)]
pub(crate) fn pick_native_folder(title: &str) -> Result<Option<PathBuf>, ApiError> {
    use windows::core::{HRESULT, HSTRING};
    use windows::Win32::Foundation::ERROR_CANCELLED;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, FILEOPENDIALOGOPTIONS, FOS_FORCEFILESYSTEM,
        FOS_NOCHANGEDIR, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };

    unsafe {
        let init = CoInitializeEx(
            None,
            COINIT(COINIT_APARTMENTTHREADED.0 | COINIT_DISABLE_OLE1DDE.0),
        );
        if init.is_err() {
            return Err(internal("无法初始化系统文件夹选择器（COM）"));
        }
        struct ComGuard;
        impl Drop for ComGuard {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        let _com = ComGuard;

        let dialog: IFileOpenDialog = CoCreateInstance(
            &FileOpenDialog,
            None::<&windows::core::IUnknown>,
            CLSCTX_INPROC_SERVER,
        )
        .map_err(|_| internal("无法创建系统文件夹选择器"))?;

        let mut options = dialog.GetOptions().unwrap_or(FILEOPENDIALOGOPTIONS(0));
        options |= FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR;
        dialog
            .SetOptions(options)
            .map_err(|_| internal("无法配置系统文件夹选择器"))?;

        let title = HSTRING::from(title);
        let _ = dialog.SetTitle(&title);
        let ok_label = HSTRING::from("选择此文件夹");
        let _ = dialog.SetOkButtonLabel(&ok_label);

        let cancelled_hresult = HRESULT::from_win32(ERROR_CANCELLED.0);
        let owner = owner_hwnd();
        if let Err(first) = dialog.Show(owner) {
            if first.code() == cancelled_hresult {
                return Ok(None);
            }
            if owner.is_some() {
                // 窗口句柄可能已失效；无 owner 再试一次，仍失败才报错。
                if let Err(second) = dialog.Show(None) {
                    if second.code() == cancelled_hresult {
                        return Ok(None);
                    }
                    return Err(internal(format!(
                        "系统文件夹选择器打开失败（0x{:08X}）",
                        second.code().0
                    )));
                }
            } else {
                return Err(internal(format!(
                    "系统文件夹选择器打开失败（0x{:08X}）",
                    first.code().0
                )));
            }
        }

        let item = dialog
            .GetResult()
            .map_err(|_| internal("系统文件夹选择器没有返回目录"))?;
        let raw_path = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|_| internal("无法读取所选目录路径"))?;
        let text = raw_path.to_string();
        CoTaskMemFree(Some(raw_path.0 as *const std::ffi::c_void));
        let text = text.map_err(|_| internal("所选目录路径不是有效文本"))?;
        if text.is_empty() {
            return Ok(None);
        }
        Ok(Some(PathBuf::from(text)))
    }
}

#[cfg(not(windows))]
pub(crate) fn pick_native_folder(_title: &str) -> Result<Option<PathBuf>, ApiError> {
    Err(ApiError::new(501, "当前平台不支持系统原生文件夹选择器"))
}

pub fn parse_action(raw: &[u8]) -> Result<Action, ApiError> {
    let value: Value =
        serde_json::from_slice(raw).map_err(|_| bad_request("请求体不是有效的 JSON"))?;
    let object = value
        .as_object()
        .ok_or_else(|| bad_request("请求体必须是 JSON 对象"))?;
    let action = object
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| bad_request("缺少 action 字段"))?;

    match action {
        "pick" => {
            if object.contains_key("path") || object.contains_key("rootId") {
                return Err(bad_request(
                    "选择目录只接受系统原生文件夹选择器，不接受客户端路径或 rootId",
                ));
            }
            Ok(Action::Pick)
        }
        "list" => Ok(Action::List {
            root_id: required_string(object, "rootId", MAX_ROOT_ID)?,
        }),
        "read" => Ok(Action::Read {
            root_id: required_string(object, "rootId", MAX_ROOT_ID)?,
            path: required_string(object, "path", MAX_PATH_INPUT)?,
        }),
        "apply" => {
            let root_id = required_string(object, "rootId", MAX_ROOT_ID)?;
            let path = required_string(object, "path", MAX_PATH_INPUT)?;
            let expected = required_string(object, "expected", 128)?;
            let png_b64 = required_string(object, "png", MAX_PNG_B64_CHARS)?;
            let mcmeta = match object.get("mcmeta") {
                None | Some(Value::Null) => None,
                Some(Value::String(text)) => {
                    if text.len() > MAX_MCMETA_BYTES as usize {
                        return Err(too_large("mcmeta 超过大小上限"));
                    }
                    Some(text.clone())
                }
                Some(_) => return Err(bad_request("mcmeta 必须是字符串或 null")),
            };
            Ok(Action::Apply {
                root_id,
                path,
                expected,
                png_b64,
                mcmeta,
            })
        }
        _ => Err(bad_request("不支持的操作")),
    }
}

pub fn execute(workspace: &Workspace, action: Action) -> Result<Value, ApiError> {
    match action {
        Action::Pick => Err(internal("pick 必须在独立线程中执行")),
        Action::List { root_id } => workspace.list(&root_id),
        Action::Read { root_id, path } => workspace.read(&root_id, &path),
        Action::Apply {
            root_id,
            path,
            expected,
            png_b64,
            mcmeta,
        } => workspace.apply(&root_id, &path, &expected, &png_b64, mcmeta),
    }
}

fn required_string(
    object: &serde_json::Map<String, Value>,
    key: &str,
    max_len: usize,
) -> Result<String, ApiError> {
    let text = object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| bad_request(format!("缺少或无效的 {key} 字段")))?;
    if text.is_empty() {
        return Err(bad_request(format!("{key} 不能为空")));
    }
    if text.len() > max_len {
        return Err(bad_request(format!("{key} 过长")));
    }
    if text.contains('\0') {
        return Err(bad_request(format!("{key} 包含非法字符")));
    }
    Ok(text.to_string())
}

// ── 路径与目录规则 ─────────────────────────────────────────────────────

fn parse_texture_rel(raw: &str) -> Result<(String, String), ApiError> {
    if raw.len() > MAX_PATH_INPUT {
        return Err(bad_request("path 过长"));
    }
    if raw.contains('\\') {
        return Err(bad_request("path 必须使用正斜杠，且不能包含反斜杠"));
    }
    if raw.starts_with('/') {
        return Err(bad_request("path 必须是资源根相对路径"));
    }
    if raw.contains('\0') {
        return Err(bad_request("path 包含非法字符"));
    }
    let parts: Vec<&str> = raw.split('/').collect();
    if parts.len() < 4 || parts[0] != "assets" || parts[2] != "textures" {
        return Err(bad_request(
            "path 必须精确匹配 assets/<namespace>/textures/...png",
        ));
    }
    let namespace = parts[1];
    if !valid_namespace(namespace) {
        return Err(bad_request(
            "namespace 必须匹配 [a-z0-9_.-]+ 且不能是 Windows 保留名",
        ));
    }
    for part in &parts[3..] {
        if part.is_empty() || *part == "." || *part == ".." {
            return Err(bad_request("path 包含空段、. 或 .."));
        }
        if !safe_windows_segment(part) {
            return Err(bad_request("path 包含不规范的 Windows 路径段"));
        }
    }
    let relative = parts[3..].join("/");
    let relative_noext = match relative.strip_suffix(".png") {
        Some(value) if !value.is_empty() => value,
        _ => return Err(bad_request("path 必须是 .png 文件")),
    };
    if !valid_texture_rel(relative_noext) {
        return Err(bad_request(
            "纹理相对路径必须匹配 [a-z0-9/._-]+，且不能有 .. 或空段",
        ));
    }
    Ok((namespace.to_string(), relative_noext.to_string()))
}

fn valid_namespace(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.' || b == b'-'
        })
        && !is_reserved_windows_name(value)
}

fn valid_texture_rel(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.contains("//")
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && part.bytes().all(|b| {
                    b.is_ascii_lowercase()
                        || b.is_ascii_digit()
                        || b == b'_'
                        || b == b'.'
                        || b == b'-'
                        || b == b'/'
                })
        })
}

fn safe_windows_segment(value: &str) -> bool {
    value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
        && !value.ends_with('.')
        && !value.ends_with(' ')
        && !is_reserved_windows_name(value)
}

fn is_reserved_windows_name(value: &str) -> bool {
    let stem = value
        .split('.')
        .next()
        .unwrap_or(value)
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn resolve_texture(
    root: &ResolvedRoot,
    raw: &str,
    mode: LookupMode,
) -> Result<TextureTarget, ApiError> {
    parse_texture_rel(raw)?;
    let parts: Vec<&str> = raw.split('/').collect();

    let mut current = root.canonical.clone();
    for (index, part) in parts.iter().enumerate() {
        let parent = current.clone();
        if !entry_name_exists_exact(&parent, part).map_err(|_| internal("无法检查纹理路径"))?
        {
            return Err(match mode {
                LookupMode::Read => not_found("纹理文件不存在"),
                LookupMode::Apply => conflict("纹理文件不存在或已被移动（冲突）"),
            });
        }
        current.push(part);
        let md = match fs::symlink_metadata(&current) {
            Ok(md) => md,
            Err(_) => {
                return Err(match mode {
                    LookupMode::Read => not_found("纹理文件不存在"),
                    LookupMode::Apply => conflict("纹理文件不存在或已被移动（冲突）"),
                });
            }
        };
        if is_reparse_point(&md) {
            return Err(forbidden("路径包含符号链接/目录联接/重解析点，已拒绝访问"));
        }
        let is_last = index + 1 == parts.len();
        if is_last {
            if !md.is_file() {
                return Err(match mode {
                    LookupMode::Read => not_found("纹理文件不存在"),
                    LookupMode::Apply => conflict("纹理文件不存在或已被移动（冲突）"),
                });
            }
        } else if !md.is_dir() {
            return Err(match mode {
                LookupMode::Read => not_found("纹理文件不存在"),
                LookupMode::Apply => conflict("纹理文件不存在或已被移动（冲突）"),
            });
        }
    }

    let canonical = fs::canonicalize(&current).map_err(|_| internal("无法解析纹理文件路径"))?;
    if !path_within(&root.canonical, &canonical) {
        return Err(forbidden("纹理路径越界，已拒绝访问"));
    }

    let mcmeta = append_suffix(&current, ".mcmeta");
    Ok(TextureTarget {
        png: current,
        mcmeta,
    })
}

fn validate_write_target(root: &ResolvedRoot, target: &TextureTarget) -> Result<(), ApiError> {
    // 重新验证资源根与父目录链，防止写回期间被替换为链接或目录联接。
    let root_md =
        fs::symlink_metadata(&root.canonical).map_err(|_| conflict("资源根已失效，请重新选择"))?;
    if is_reparse_point(&root_md) || !root_md.is_dir() {
        return Err(forbidden("资源根已变成链接或非目录，已拒绝写入"));
    }
    let parent = target
        .png
        .parent()
        .ok_or_else(|| internal("纹理路径缺少父目录"))?;
    let mut current = root.canonical.clone();
    if let Ok(rel) = parent.strip_prefix(&root.canonical) {
        for part in rel.components() {
            let Component::Normal(name) = part else {
                return Err(forbidden("纹理父目录路径不规范，已拒绝写入"));
            };
            current.push(name);
            let md = fs::symlink_metadata(&current)
                .map_err(|_| conflict("纹理父目录已失效，请重新读取（冲突）"))?;
            if is_reparse_point(&md) || !md.is_dir() {
                return Err(forbidden("纹理父目录包含链接或已失效，已拒绝写入"));
            }
        }
    } else {
        return Err(forbidden("纹理路径越界，已拒绝写入"));
    }
    let parent_canonical =
        fs::canonicalize(parent).map_err(|_| conflict("纹理父目录已失效，请重新读取（冲突）"))?;
    if !path_within(&root.canonical, &parent_canonical) {
        return Err(forbidden("纹理父目录越界，已拒绝写入"));
    }
    let target_md = fs::symlink_metadata(&target.png)
        .map_err(|_| conflict("纹理文件不存在或已被移动（冲突）"))?;
    if is_reparse_point(&target_md) || !target_md.is_file() {
        return Err(forbidden("纹理目标已变成链接或非普通文件，已拒绝写入"));
    }
    Ok(())
}

fn entry_name_exists_exact(parent: &Path, name: &str) -> std::io::Result<bool> {
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy() == name {
            return Ok(true);
        }
    }
    Ok(false)
}

fn canonical_within(root: &Path, candidate: &Path) -> bool {
    match fs::canonicalize(candidate) {
        Ok(value) => path_within(root, &value),
        Err(_) => false,
    }
}

fn path_within(root: &Path, candidate: &Path) -> bool {
    // 两边都应是 canonicalize 后的路径；按组件比较可避免字符串前缀
    // 误判（例如 root 与 root-evil 共享字符串前缀）。
    candidate.starts_with(root)
}

fn read_dir_sorted(path: &Path) -> std::io::Result<Vec<fs::DirEntry>> {
    let mut entries: Vec<fs::DirEntry> = fs::read_dir(path)?.collect::<Result<_, _>>()?;
    entries.sort_by_key(|entry| entry.file_name());
    Ok(entries)
}

fn entry_name(entry: &fs::DirEntry) -> Option<String> {
    entry.file_name().to_str().map(|s| s.to_string())
}

fn walk_textures(
    directory: &Path,
    root: &Path,
    textures: &mut Vec<TextureEntry>,
    warnings: &mut BTreeSet<String>,
    depth: usize,
) {
    if depth > MAX_WALK_DEPTH {
        add_warning(warnings, "目录层级过深，部分纹理已跳过");
        return;
    }
    let entries = match read_dir_sorted(directory) {
        Ok(entries) => entries,
        Err(_) => {
            if let Some(rel) = relative_posix(root, directory) {
                add_warning(warnings, format!("无法读取目录：{rel}"));
            }
            return;
        }
    };
    for entry in entries {
        if textures.len() >= MAX_TEXTURES {
            return;
        }
        let Some(name) = entry_name(&entry) else {
            add_warning(warnings, "已跳过文件名不是有效 UTF-8 的条目");
            continue;
        };
        let path = entry.path();
        let md = match fs::symlink_metadata(&path) {
            Ok(md) => md,
            Err(_) => continue,
        };
        let rel = relative_posix(root, &path).unwrap_or_else(|| name.clone());
        if is_reparse_point(&md) {
            add_warning(warnings, format!("已跳过符号链接/目录联接/重解析点：{rel}"));
            continue;
        }
        if md.is_dir() {
            if !canonical_within(root, &path) {
                add_warning(warnings, format!("已跳过越界目录：{rel}"));
                continue;
            }
            walk_textures(&path, root, textures, warnings, depth + 1);
            continue;
        }
        if !md.is_file() || !name.ends_with(".png") {
            continue;
        }
        let (namespace, rel_noext) = match parse_texture_rel(&rel) {
            Ok(parsed) => parsed,
            Err(_) => {
                add_warning(
                    warnings,
                    format!("已跳过不符合 Minecraft 纹理命名规范的条目：{rel}"),
                );
                continue;
            }
        };
        let sidecar = append_suffix(&path, ".mcmeta");
        let mcmeta = match fs::symlink_metadata(&sidecar) {
            Ok(meta_md) if is_reparse_point(&meta_md) => {
                add_warning(
                    warnings,
                    format!(
                        "已跳过符号链接/目录联接/重解析点：{}",
                        relative_posix(root, &sidecar).unwrap_or_default()
                    ),
                );
                None
            }
            Ok(meta_md) if meta_md.is_file() => relative_posix(root, &sidecar),
            Ok(_) => {
                add_warning(
                    warnings,
                    format!(
                        "同名 .mcmeta 不是普通文件：{}",
                        relative_posix(root, &sidecar).unwrap_or_default()
                    ),
                );
                None
            }
            Err(_) => None,
        };
        textures.push(TextureEntry {
            id: format!("{namespace}:{rel_noext}"),
            path: rel,
            mcmeta,
        });
    }
}

fn relative_posix(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let mut out = String::new();
    for component in relative.components() {
        let Component::Normal(value) = component else {
            return None;
        };
        let text = value.to_str()?;
        if !out.is_empty() {
            out.push('/');
        }
        out.push_str(text);
    }
    Some(out)
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut value: OsString = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

fn check_assets_dir(canonical_root: &Path) -> Result<(), ApiError> {
    // Windows 路径不区分大小写，但契约要求精确的 `assets` 目录名。
    if !entry_name_exists_exact(canonical_root, "assets")
        .map_err(|_| unprocessable("无法检查所选目录的 assets 文件夹"))?
    {
        return Err(unprocessable(
            "所选目录必须直接包含小写 assets 文件夹（例如 src/main/resources）",
        ));
    }
    let assets = canonical_root.join("assets");
    let md = fs::symlink_metadata(&assets).map_err(|_| {
        unprocessable("所选目录必须直接包含 assets 文件夹（例如 src/main/resources）")
    })?;
    if is_reparse_point(&md) {
        return Err(unprocessable(
            "assets 目录是符号链接/目录联接/重解析点，请选择真实资源目录",
        ));
    }
    if !md.is_dir() {
        return Err(unprocessable("assets 必须是普通文件夹"));
    }
    if !canonical_within(canonical_root, &assets) {
        return Err(unprocessable("assets 目录越界，已拒绝"));
    }
    Ok(())
}

fn has_read_only_segment(path: &Path) -> bool {
    path.components().any(|component| match component {
        Component::Normal(value) => value
            .to_str()
            .map(|text| {
                let lower = text.to_ascii_lowercase();
                READ_ONLY_SEGMENTS.contains(&lower.as_str())
            })
            .unwrap_or(false),
        _ => false,
    })
}

fn canonical_key(path: &Path) -> String {
    display_path(path).to_lowercase()
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = text.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        text.into_owned()
    }
}

fn root_id_for(canonical: &Path) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"clastar-mod-workspace-root-v1\0");
    hasher.update(canonical_key(canonical).as_bytes());
    let digest = hasher.finalize();
    format!("mw-{}", hex(&digest[..8]))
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

// ── 文件内容规则 ───────────────────────────────────────────────────────

fn read_plain_file(path: &Path, max: u64, missing_message: &str) -> Result<Vec<u8>, ApiError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // 打开重解析点本身而不是其目标；随后 metadata 会再次拒绝链接。
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| not_found(missing_message))?;
    let metadata = file.metadata().map_err(|_| internal("无法读取文件属性"))?;
    if is_reparse_point(&metadata) {
        return Err(forbidden("文件是符号链接/目录联接/重解析点，已拒绝"));
    }
    if !metadata.is_file() {
        return Err(not_found(missing_message));
    }
    if metadata.len() > max {
        return Err(too_large("文件超过大小上限"));
    }
    let mut data = Vec::with_capacity(metadata.len().min(max) as usize);
    let mut limited = file.take(max + 1);
    limited
        .read_to_end(&mut data)
        .map_err(|_| internal("读取文件失败"))?;
    if data.len() as u64 > max {
        return Err(too_large("文件超过大小上限"));
    }
    Ok(data)
}

fn sidecar_bytes(path: &Path, mode: LookupMode) -> Result<Option<Vec<u8>>, ApiError> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(internal("无法检查同名 .mcmeta")),
        Ok(md) => {
            if is_reparse_point(&md) {
                return Err(forbidden("同名 .mcmeta 是链接/目录联接/重解析点，已拒绝"));
            }
            if !md.is_file() {
                return Err(match mode {
                    LookupMode::Read => unprocessable("同名 .mcmeta 不是普通文件"),
                    LookupMode::Apply => conflict("同名 .mcmeta 不是普通文件（冲突）"),
                });
            }
            read_plain_file(path, MAX_MCMETA_BYTES, "同名 .mcmeta 不存在")
                .map(Some)
                .map_err(|err| match (mode, err.status) {
                    (LookupMode::Apply, 404) => conflict("同名 .mcmeta 已变化（冲突）"),
                    _ => err,
                })
        }
    }
}

struct CurrentState {
    png: Vec<u8>,
    meta: Option<Vec<u8>>,
    fingerprint: String,
}

fn read_current_state(target: &TextureTarget) -> Result<CurrentState, ApiError> {
    let png =
        read_plain_file(&target.png, MAX_PNG_BYTES, "纹理文件不存在").map_err(|err| {
            match err.status {
                404 => conflict("纹理文件不存在或已被移动（冲突）"),
                _ => err,
            }
        })?;
    if png.len() < PNG_SIGNATURE.len() {
        return Err(conflict("磁盘上的纹理不是有效 PNG（冲突）"));
    }
    let meta = sidecar_bytes(&target.mcmeta, LookupMode::Apply)?;
    let fingerprint = compute_fingerprint(&png, meta.as_deref());
    Ok(CurrentState {
        png,
        meta,
        fingerprint,
    })
}

fn validate_png(data: &[u8]) -> Result<(), ApiError> {
    if data.len() < PNG_SIGNATURE.len() || data[..PNG_SIGNATURE.len()] != PNG_SIGNATURE {
        return Err(unprocessable("PNG 签名无效"));
    }
    Ok(())
}

fn validate_mcmeta_text(text: &str) -> Result<(), ApiError> {
    if text.len() > MAX_MCMETA_BYTES as usize {
        return Err(too_large("mcmeta 超过大小上限"));
    }
    // 与网页端校验保持一致：容忍文件开头的 UTF-8 BOM，其余必须是 JSON 对象。
    let source = text.strip_prefix('\u{feff}').unwrap_or(text);
    let value: Value =
        serde_json::from_str(source).map_err(|_| unprocessable("mcmeta 不是有效的 JSON"))?;
    if !value.is_object() {
        return Err(unprocessable("mcmeta 必须是 JSON 对象"));
    }
    Ok(())
}

pub fn compute_fingerprint(png: &[u8], mcmeta: Option<&[u8]>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"clastar-mod-workspace-fingerprint-v1\0");
    hasher.update((png.len() as u64).to_le_bytes());
    hasher.update(png);
    match mcmeta {
        Some(meta) => {
            hasher.update([1u8]);
            hasher.update((meta.len() as u64).to_le_bytes());
            hasher.update(meta);
        }
        None => hasher.update([0u8]),
    }
    hex(&hasher.finalize())
}

fn is_fingerprint(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(DIGITS[(byte >> 4) as usize] as char);
        out.push(DIGITS[(byte & 0x0F) as usize] as char);
    }
    out
}

// ── base64（严格标准字母表，带填充） ───────────────────────────────────

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn encode_b64(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let value = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHABET[((value >> 18) & 0x3F) as usize] as char);
        out.push(B64_ALPHABET[((value >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((value >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(value & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_b64(input: &str, max_bytes: usize) -> Result<Vec<u8>, ApiError> {
    let bytes = input.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err(bad_request("png 不是有效的 base64（长度必须为 4 的倍数）"));
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let chunks = bytes.len() / 4;
    for (index, chunk) in bytes.chunks(4).enumerate() {
        let last = index + 1 == chunks;
        if !last && chunk.contains(&b'=') {
            return Err(bad_request("png base64 填充位置无效"));
        }
        let values = [
            b64_value(chunk[0])?,
            b64_value(chunk[1])?,
            if chunk[2] == b'=' {
                0
            } else {
                b64_value(chunk[2])?
            },
            if chunk[3] == b'=' {
                0
            } else {
                b64_value(chunk[3])?
            },
        ];
        // 填充只能出现在最后一块的第 3/4 位。
        if chunk[2] == b'=' && chunk[3] != b'=' {
            return Err(bad_request("png base64 填充位置无效"));
        }
        if !last && (chunk[2] == b'=' || chunk[3] == b'=') {
            return Err(bad_request("png base64 填充位置无效"));
        }
        let value = ((values[0] as u32) << 18)
            | ((values[1] as u32) << 12)
            | ((values[2] as u32) << 6)
            | (values[3] as u32);
        out.push((value >> 16) as u8);
        if chunk[2] != b'=' {
            out.push((value >> 8) as u8);
        }
        if chunk[3] != b'=' {
            out.push(value as u8);
        }
        if out.len() > max_bytes {
            return Err(too_large("PNG 超过大小上限"));
        }
    }
    Ok(out)
}

fn b64_value(byte: u8) -> Result<u8, ApiError> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(bad_request("png 包含无效的 base64 字符")),
    }
}

// ── 安全写入 ───────────────────────────────────────────────────────────

struct StagedFile {
    path: PathBuf,
    armed: bool,
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn stage_bytes(
    destination: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
) -> Result<StagedFile, ApiError> {
    let path = stage_bytes_io(destination, bytes, permissions)
        .map_err(|err| internal(format!("创建临时文件失败：{}", io_hint(&err))))?;
    Ok(StagedFile { path, armed: true })
}

fn stage_bytes_io(
    destination: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
) -> std::io::Result<PathBuf> {
    let parent = destination
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing parent"))?;
    let path = unique_temp_path(parent, "write");
    let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(file) => file,
        Err(err) => return Err(err),
    };
    if let Err(err) = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })() {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(err);
    }
    drop(file);
    if let Some(permissions) = permissions {
        if let Err(err) = fs::set_permissions(&path, permissions) {
            let _ = fs::remove_file(&path);
            return Err(err);
        }
    }
    Ok(path)
}

fn replace_staged(staged: &mut StagedFile, destination: &Path) -> std::io::Result<()> {
    fs::rename(&staged.path, destination)?;
    staged.armed = false;
    Ok(())
}

/// 仅当目标不存在时创建。hard_link 在目标已存在时原子失败，不会覆盖
/// 预检之后由外部进程/编辑器创建的同名 sidecar。
fn create_staged_no_replace(staged: &mut StagedFile, destination: &Path) -> std::io::Result<()> {
    fs::hard_link(&staged.path, destination)?;
    if fs::remove_file(&staged.path).is_ok() {
        staged.armed = false;
    }
    Ok(())
}

fn is_already_exists(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::AlreadyExists
        || matches!(error.raw_os_error(), Some(80) | Some(183))
}

/// 回滚已写入的 PNG 前先确认它仍是本次写入的内容；如果外部进程已经
/// 改动，宁可不回滚，也不能覆盖外部的新内容。
fn rollback_written_png(
    destination: &Path,
    written: &[u8],
    original: &[u8],
    permissions: Option<fs::Permissions>,
) -> String {
    match read_plain_file(destination, MAX_PNG_BYTES, "PNG 不存在") {
        Ok(current) if current == written => {
            match restore_original(destination, original, permissions) {
                Ok(()) => "PNG 已恢复为原内容".to_string(),
                Err(error) => format!(
                    "PNG 未能恢复（{}）；当前磁盘可能是新 PNG + 旧 .mcmeta",
                    io_hint(&error)
                ),
            }
        }
        Ok(_) => "PNG 已被外部修改，未回滚以免覆盖外部内容".to_string(),
        Err(_) => "无法确认 PNG 当前内容，未回滚以免覆盖外部内容".to_string(),
    }
}

fn restore_original(
    destination: &Path,
    bytes: &[u8],
    permissions: Option<fs::Permissions>,
) -> std::io::Result<()> {
    let temp = stage_bytes_io(destination, bytes, permissions)?;
    match fs::rename(&temp, destination) {
        Ok(()) => Ok(()),
        Err(err) => {
            let _ = fs::remove_file(&temp);
            Err(err)
        }
    }
}

fn unique_temp_path(directory: &Path, tag: &str) -> PathBuf {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    directory.join(format!(
        ".clastar-mw-{}-{}-{}-{}.tmp",
        std::process::id(),
        counter,
        nanos,
        tag
    ))
}

fn io_hint(error: &std::io::Error) -> String {
    let text = error.to_string().replace(['\r', '\n'], " ");
    let short: String = text.chars().take(160).collect();
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => format!("权限不足或文件只读：{short}"),
        std::io::ErrorKind::NotFound => format!("目标不存在：{short}"),
        _ => short,
    }
}

fn add_warning(warnings: &mut BTreeSet<String>, message: impl Into<String>) {
    if warnings.len() < MAX_WARNINGS {
        warnings.insert(message.into());
    } else {
        warnings.insert("警告过多，后续警告已省略".to_string());
    }
}

fn load_roots(roots_file: &Path) -> HashMap<String, StoredRoot> {
    let mut out = HashMap::new();
    let Ok(text) = fs::read_to_string(roots_file) else {
        return out;
    };
    let Ok(parsed) = serde_json::from_str::<RootsFile>(&text) else {
        return out;
    };
    if parsed.version != 1 {
        return out;
    }
    for root in parsed.roots {
        if root.id.len() > MAX_ROOT_ID || !root.id.starts_with("mw-") {
            continue;
        }
        let path = PathBuf::from(&root.path);
        if !path.is_absolute() {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            continue;
        };
        if canonical_key(&canonical) != root.canonical || root_id_for(&canonical) != root.id {
            continue;
        }
        if check_assets_dir(&canonical).is_err() {
            continue;
        }
        out.insert(root.id.clone(), root);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64 as TestSeq;

    static TEST_SEQ: TestSeq = TestSeq::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let sequence = TEST_SEQ.fetch_add(1, Ordering::SeqCst);
            let path = std::env::temp_dir().join(format!(
                "clastar-mw-test-{}-{}-{}",
                std::process::id(),
                label,
                sequence
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn png_bytes(suffix: &str) -> Vec<u8> {
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(suffix.as_bytes());
        bytes
    }

    fn write_bytes(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).unwrap();
    }

    fn make_workspace(temp: &TempDir) -> (Workspace, PathBuf, RootView) {
        let root = temp.path.join("resources");
        write_bytes(
            &root.join("assets/demo/textures/block/stone.png"),
            &png_bytes("old"),
        );
        write_bytes(
            &root.join("assets/demo/textures/block/stone.png.mcmeta"),
            br#"{"animation":{}}"#,
        );
        let workspace = Workspace::new(temp.path.join("appdata"));
        let view = workspace.register_root(&root).unwrap();
        (workspace, root, view)
    }

    #[test]
    fn texture_path_validation_is_strict() {
        assert_eq!(
            parse_texture_rel("assets/demo/textures/block/a_b.c.png").unwrap(),
            ("demo".to_string(), "block/a_b.c".to_string())
        );
        assert_eq!(
            parse_texture_rel("assets/demo/textures/top.png").unwrap(),
            ("demo".to_string(), "top".to_string())
        );
        let bad = [
            "/assets/demo/textures/a.png",
            "assets\\demo\\textures\\a.png",
            "assets/Demo/textures/a.png",
            "assets/demo/models/a.png",
            "assets/demo/textures/../a.png",
            "assets/demo/textures//a.png",
            "assets/demo/textures/a.jpg",
            "assets/demo/textures/.png",
            "assets/demo/textures/con.png",
            "assets/demo/textures/trailing./a.png",
            "C:/demo/assets/demo/textures/a.png",
        ];
        for value in bad {
            assert!(parse_texture_rel(value).is_err(), "should reject {value:?}");
        }
    }

    #[test]
    fn base64_roundtrip_and_rejects() {
        for data in [
            b"".as_slice(),
            b"a",
            b"ab",
            b"abc",
            b"abcd",
            PNG_SIGNATURE.as_slice(),
        ] {
            let encoded = encode_b64(data);
            assert_eq!(decode_b64(&encoded, 1024).unwrap(), data);
        }
        assert!(decode_b64("a===", 1024).is_err());
        assert!(decode_b64("ab=c", 1024).is_err());
        assert!(decode_b64("ab$d", 1024).is_err());
        assert!(decode_b64("abc", 1024).is_err());
    }

    #[test]
    fn fingerprint_distinguishes_null_sidecar_and_bytes() {
        assert_ne!(
            compute_fingerprint(b"x", None),
            compute_fingerprint(b"x", Some(b""))
        );
        assert_ne!(
            compute_fingerprint(b"x", Some(b"a")),
            compute_fingerprint(b"x", Some(b"b"))
        );
        assert_eq!(compute_fingerprint(b"x", None).len(), 64);
    }

    #[test]
    fn list_read_and_apply_roundtrip() {
        let temp = TempDir::new("roundtrip");
        let (workspace, root, view) = make_workspace(&temp);
        assert!(!view.read_only);

        let list = workspace.list(&view.id).unwrap();
        let textures = list["textures"].as_array().unwrap();
        assert_eq!(textures.len(), 1);
        assert_eq!(textures[0]["id"], "demo:block/stone");
        assert_eq!(textures[0]["path"], "assets/demo/textures/block/stone.png");
        assert_eq!(
            textures[0]["mcmeta"],
            "assets/demo/textures/block/stone.png.mcmeta"
        );
        assert!(list["warnings"].as_array().unwrap().is_empty());

        let path = "assets/demo/textures/block/stone.png";
        let read = workspace.read(&view.id, path).unwrap();
        let old_fingerprint = read["fingerprint"].as_str().unwrap().to_string();
        assert_eq!(read["mcmeta"], "{\"animation\":{}}");
        assert_eq!(
            decode_b64(read["png"].as_str().unwrap(), MAX_PNG_BYTES as usize).unwrap(),
            png_bytes("old")
        );

        // 相同内容：跳过写入。
        let same = workspace
            .apply(
                &view.id,
                path,
                &old_fingerprint,
                read["png"].as_str().unwrap(),
                Some("{\"animation\":{}}".to_string()),
            )
            .unwrap();
        assert_eq!(same["changed"], false);
        assert_eq!(same["fingerprint"], old_fingerprint);

        // 改变 PNG 与 sidecar。
        let new_png = png_bytes("new");
        let new_meta = "{\"animation\":{\"frametime\":2}}";
        let changed = workspace
            .apply(
                &view.id,
                path,
                &old_fingerprint,
                &encode_b64(&new_png),
                Some(new_meta.to_string()),
            )
            .unwrap();
        assert_eq!(changed["changed"], true);
        assert_ne!(changed["fingerprint"], old_fingerprint);
        assert_eq!(
            fs::read(root.join(path)).unwrap(),
            new_png,
            "PNG written to disk"
        );
        assert_eq!(
            fs::read_to_string(root.join(format!("{path}.mcmeta"))).unwrap(),
            new_meta
        );

        let after = workspace.read(&view.id, path).unwrap();
        assert_eq!(after["fingerprint"], changed["fingerprint"]);
    }

    #[test]
    fn apply_rejects_stale_fingerprint() {
        let temp = TempDir::new("stale");
        let (workspace, root, view) = make_workspace(&temp);
        let path = "assets/demo/textures/block/stone.png";
        let read = workspace.read(&view.id, path).unwrap();
        let expected = read["fingerprint"].as_str().unwrap().to_string();

        // 模拟外部改动。
        write_bytes(&root.join(path), &png_bytes("external"));

        let error = workspace
            .apply(
                &view.id,
                path,
                &expected,
                read["png"].as_str().unwrap(),
                Some("{\"animation\":{}}".to_string()),
            )
            .unwrap_err();
        assert_eq!(error.status, 409);
        assert!(error.message.contains("冲突"));
        assert_eq!(fs::read(root.join(path)).unwrap(), png_bytes("external"));
    }

    #[test]
    fn apply_rejects_null_when_sidecar_exists() {
        let temp = TempDir::new("null-sidecar");
        let (workspace, root, view) = make_workspace(&temp);
        let path = "assets/demo/textures/block/stone.png";
        let read = workspace.read(&view.id, path).unwrap();
        let expected = read["fingerprint"].as_str().unwrap();

        let error = workspace
            .apply(
                &view.id,
                path,
                expected,
                read["png"].as_str().unwrap(),
                None,
            )
            .unwrap_err();
        assert_eq!(error.status, 409);
        assert!(root.join(format!("{path}.mcmeta")).is_file());
    }

    #[test]
    fn apply_missing_target_is_conflict() {
        let temp = TempDir::new("missing");
        let (workspace, _root, view) = make_workspace(&temp);
        let error = workspace
            .apply(
                &view.id,
                "assets/demo/textures/block/missing.png",
                &"a".repeat(64),
                &encode_b64(&png_bytes("x")),
                None,
            )
            .unwrap_err();
        assert_eq!(error.status, 409);
    }

    #[test]
    fn apply_validates_png_and_mcmeta() {
        let temp = TempDir::new("validate");
        let (workspace, root, view) = make_workspace(&temp);
        let path = "assets/demo/textures/block/stone.png";
        let read = workspace.read(&view.id, path).unwrap();
        let expected = read["fingerprint"].as_str().unwrap();

        let bad_png = workspace
            .apply(
                &view.id,
                path,
                expected,
                &encode_b64(b"not a png"),
                Some("{}".to_string()),
            )
            .unwrap_err();
        assert_eq!(bad_png.status, 422);
        assert_eq!(fs::read(root.join(path)).unwrap(), png_bytes("old"));

        let bad_meta = workspace
            .apply(
                &view.id,
                path,
                expected,
                &encode_b64(&png_bytes("new")),
                Some("[]".to_string()),
            )
            .unwrap_err();
        assert_eq!(bad_meta.status, 422);

        let bad_json = workspace
            .apply(
                &view.id,
                path,
                expected,
                &encode_b64(&png_bytes("new")),
                Some("{].to_string()}".to_string()),
            )
            .unwrap_err();
        assert_eq!(bad_json.status, 422);
    }

    #[test]
    fn rejects_paths_outside_authorized_root() {
        let temp = TempDir::new("paths");
        let (workspace, _root, view) = make_workspace(&temp);
        for bad in [
            "/etc/passwd",
            "assets/demo/textures/../../outside.png",
            "assets/demo/models/stone.png",
            "assets/demo/textures/block/stone.jpg",
            "assets\\demo\\textures\\block\\stone.png",
        ] {
            let error = workspace.read(&view.id, bad).unwrap_err();
            assert_eq!(error.status, 400, "path {bad:?}");
        }
        assert_eq!(workspace.list("mw-does-not-exist").unwrap_err().status, 404);
    }

    #[test]
    fn generated_build_root_is_read_only() {
        let temp = TempDir::new("readonly");
        let root = temp.path.join("build/resources");
        let relative = "assets/demo/textures/block/a.png";
        write_bytes(&root.join(relative), &png_bytes("a"));
        let workspace = Workspace::new(temp.path.join("appdata"));
        let view = workspace.register_root(&root).unwrap();
        assert!(view.read_only);

        let list = workspace.list(&view.id).unwrap();
        assert_eq!(list["root"]["readOnly"], true);
        let read = workspace.read(&view.id, relative).unwrap();
        let error = workspace
            .apply(
                &view.id,
                relative,
                read["fingerprint"].as_str().unwrap(),
                &encode_b64(&png_bytes("b")),
                None,
            )
            .unwrap_err();
        assert_eq!(error.status, 403);
        assert_eq!(fs::read(root.join(relative)).unwrap(), png_bytes("a"));
    }

    #[test]
    fn authorized_root_persists_across_restart() {
        let temp = TempDir::new("persist");
        let (workspace, _root, view) = make_workspace(&temp);
        drop(workspace);

        let reopened = Workspace::new(temp.path.join("appdata"));
        let list = reopened.list(&view.id).unwrap();
        assert_eq!(list["root"]["id"], view.id);
        assert_eq!(list["textures"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn list_skips_invalid_namespace_entries() {
        let temp = TempDir::new("warnings");
        let (workspace, root, view) = make_workspace(&temp);
        write_bytes(
            &root.join("assets/BadNamespace/textures/a.png"),
            &png_bytes("x"),
        );
        let list = workspace.list(&view.id).unwrap();
        assert_eq!(list["textures"].as_array().unwrap().len(), 1);
        let warnings = list["warnings"].as_array().unwrap();
        assert!(warnings.iter().any(|w| {
            w.as_str()
                .map(|text| text.contains("命名空间"))
                .unwrap_or(false)
        }));
    }

    #[test]
    fn apply_creates_sidecar_when_absent() {
        let temp = TempDir::new("create-sidecar");
        let root = temp.path.join("resources");
        let relative = "assets/demo/textures/block/stone.png";
        write_bytes(&root.join(relative), &png_bytes("old"));
        let workspace = Workspace::new(temp.path.join("appdata"));
        let view = workspace.register_root(&root).unwrap();

        let read = workspace.read(&view.id, relative).unwrap();
        assert_eq!(read["mcmeta"], Value::Null);
        let new_png = png_bytes("new");
        let meta = "{\"animation\":{\"frametime\":2}}";
        let result = workspace
            .apply(
                &view.id,
                relative,
                read["fingerprint"].as_str().unwrap(),
                &encode_b64(&new_png),
                Some(meta.to_string()),
            )
            .unwrap();
        assert_eq!(result["changed"], true);
        assert_eq!(
            fs::read(root.join(relative)).unwrap(),
            new_png,
            "PNG written"
        );
        assert_eq!(
            fs::read_to_string(root.join(format!("{relative}.mcmeta"))).unwrap(),
            meta
        );
    }

    #[test]
    fn supports_textures_directly_under_textures_dir() {
        let temp = TempDir::new("top-level");
        let root = temp.path.join("resources");
        let relative = "assets/demo/textures/top.png";
        write_bytes(&root.join(relative), &png_bytes("top"));
        let workspace = Workspace::new(temp.path.join("appdata"));
        let view = workspace.register_root(&root).unwrap();

        let list = workspace.list(&view.id).unwrap();
        assert_eq!(list["textures"][0]["id"], "demo:top");
        let read = workspace.read(&view.id, relative).unwrap();
        assert_eq!(
            decode_b64(read["png"].as_str().unwrap(), MAX_PNG_BYTES as usize).unwrap(),
            png_bytes("top")
        );
    }

    #[test]
    fn session_script_embeds_header_without_window_global() {
        let script = session_initialization_script("deadbeef", "http://127.0.0.1:28766");
        assert!(script.contains("X-Clastar-Session"));
        assert!(script.contains("\"deadbeef\""));
        assert!(script.contains("http://127.0.0.1:28766"));
        assert!(script.contains("location.origin"));
        assert!(script.contains("path === \"/api/local-packs\""));
        assert!(script.contains("path.indexOf(\"/api/local-packs/\") === 0"));
        assert!(!script.contains("window.TOKEN"));
        assert!(!script.contains("__CLASTAR_TOKEN__"));
        assert!(!script.contains("__CLASTAR_ORIGIN__"));
    }

    #[test]
    fn folder_without_assets_is_rejected() {
        let temp = TempDir::new("no-assets");
        let root = temp.path.join("not-a-resource-root");
        fs::create_dir_all(root.join("models")).unwrap();
        let workspace = Workspace::new(temp.path.join("appdata"));
        let error = workspace.register_root(&root).unwrap_err();
        assert_eq!(error.status, 422);
        assert!(error.message.contains("assets"));
    }

    #[test]
    fn assets_directory_name_must_be_exact_lowercase() {
        let temp = TempDir::new("assets-case");
        let root = temp.path.join("resources");
        fs::create_dir_all(root.join("Assets/demo/textures")).unwrap();
        let workspace = Workspace::new(temp.path.join("appdata"));
        let error = workspace.register_root(&root).unwrap_err();
        assert_eq!(error.status, 422);
    }

    #[test]
    fn restore_original_rewrites_bytes() {
        let temp = TempDir::new("restore");
        let destination = temp.path.join("texture.png");
        write_bytes(&destination, b"new");
        restore_original(&destination, b"original", None).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), b"original");
    }

    #[test]
    fn sidecar_creation_does_not_overwrite_external_file() {
        let temp = TempDir::new("sidecar-race");
        let destination = temp.path.join("texture.png.mcmeta");
        let mut staged = stage_bytes(&destination, br#"{"new":true}"#, None).unwrap();
        write_bytes(&destination, br#"{"external":true}"#);

        let error = create_staged_no_replace(&mut staged, &destination).unwrap_err();
        assert!(is_already_exists(&error));
        assert_eq!(fs::read(&destination).unwrap(), br#"{"external":true}"#);
    }

    #[test]
    fn sidecar_creation_creates_when_absent() {
        let temp = TempDir::new("sidecar-new");
        let destination = temp.path.join("texture.png.mcmeta");
        let mut staged = stage_bytes(&destination, br#"{"new":true}"#, None).unwrap();
        create_staged_no_replace(&mut staged, &destination).unwrap();
        assert_eq!(fs::read(&destination).unwrap(), br#"{"new":true}"#);
    }

    #[test]
    fn rollback_does_not_overwrite_external_png_change() {
        let temp = TempDir::new("rollback-race");
        let destination = temp.path.join("texture.png");

        write_bytes(&destination, b"written");
        let message = rollback_written_png(&destination, b"written", b"original", None);
        assert!(message.contains("已恢复"));
        assert_eq!(fs::read(&destination).unwrap(), b"original");

        write_bytes(&destination, b"external");
        let message = rollback_written_png(&destination, b"written", b"original", None);
        assert!(message.contains("未回滚"));
        assert_eq!(fs::read(&destination).unwrap(), b"external");
    }
}
