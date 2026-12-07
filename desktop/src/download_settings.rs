use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DownloadSettings {
    pub mode: String,
    pub folder: String,
}

pub struct Store {
    path: PathBuf,
    settings: Mutex<DownloadSettings>,
}

impl Store {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let path = app_data_dir.join("download-settings.json");
        let settings = fs::read(&path)
            .ok()
            .and_then(|raw| serde_json::from_slice::<DownloadSettings>(&raw).ok())
            .filter(|settings| matches!(settings.mode.as_str(), "auto" | "ask"))
            .unwrap_or_else(|| DownloadSettings {
                mode: "auto".to_string(),
                folder: String::new(),
            });
        Self {
            path,
            settings: Mutex::new(settings),
        }
    }

    pub fn snapshot(&self) -> DownloadSettings {
        self.settings.lock().unwrap().clone()
    }

    pub fn update(&self, mode: &str, folder: &str) -> Result<DownloadSettings, String> {
        if !matches!(mode, "auto" | "ask") {
            return Err("下载模式必须是 auto 或 ask".to_string());
        }
        if !folder.is_empty() {
            let path = Path::new(folder);
            if !path.is_absolute() || !path.is_dir() {
                return Err("下载文件夹必须是已存在的绝对目录".to_string());
            }
        }
        let next = DownloadSettings {
            mode: mode.to_string(),
            folder: folder.to_string(),
        };
        let mut settings = self.settings.lock().unwrap();
        let raw = serde_json::to_vec(&next).map_err(|err| format!("无法保存下载设置：{err}"))?;
        let temporary = self.path.with_extension("json.tmp");
        fs::create_dir_all(self.path.parent().unwrap())
            .and_then(|_| fs::write(&temporary, raw))
            .and_then(|_| fs::rename(&temporary, &self.path))
            .map_err(|err| format!("无法保存下载设置：{err}"))?;
        *settings = next.clone();
        Ok(next)
    }

    pub fn resolve(&self, suggested: &Path) -> Option<PathBuf> {
        let file_name = (!suggested.is_dir())
            .then(|| suggested.file_name())
            .flatten()
            .map(|name| cleaned_download_name(&name.to_os_string()))
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| OsString::from("像素工坊-导出.png"));
        let settings = self.snapshot();
        let configured = Path::new(&settings.folder);
        let dir = if configured.is_absolute() && configured.is_dir() {
            configured.to_path_buf()
        } else {
            downloads_dir()
        };

        #[cfg(windows)]
        if settings.mode == "ask" {
            match native_save_file(&dir, &file_name) {
                Ok(None) => return None,
                Ok(Some(path)) => {
                    // 另存为对话框已经处理了覆盖确认，用户选定的路径就是最终路径。
                    if path.is_absolute()
                        && path.parent().is_some_and(Path::is_dir)
                        && path.file_name().is_some()
                    {
                        return Some(path);
                    }
                }
                Err(_) => {} // 对话框失败时仍允许自动保存。
            }
        }

        if !dir.is_dir() && fs::create_dir_all(&dir).is_err() {
            return None;
        }
        Some(unique_download_path(&dir, &file_name))
    }
}

pub(crate) fn downloads_dir() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .map(|home| home.join("Downloads"))
        .filter(|dir| dir.is_dir())
        .unwrap_or_else(std::env::temp_dir)
}

fn cleaned_download_name(name: &OsString) -> OsString {
    let path = Path::new(name);
    let Some(stem) = path.file_stem().and_then(|value| value.to_str()) else {
        return name.clone();
    };
    let mut stem = stem;
    if let Some(without_close) = stem.strip_suffix(')') {
        if let Some(index) = without_close.rfind(" (") {
            let suffix = &without_close[index + 2..];
            if !suffix.is_empty() && suffix.chars().all(|ch| ch.is_ascii_digit()) {
                stem = &stem[..index];
            }
        }
    }
    match path.extension() {
        Some(ext) => OsString::from(format!("{stem}.{}", ext.to_string_lossy())),
        None => OsString::from(stem),
    }
}

fn unique_download_path(dir: &Path, name: &OsString) -> PathBuf {
    let name_path = Path::new(name);
    let stem = name_path
        .file_stem()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "像素工坊-导出".to_string());
    let ext = name_path
        .extension()
        .map(|value| value.to_string_lossy().into_owned())
        .filter(|value| !value.is_empty());
    let mut candidate = dir.join(name);
    for index in 1u64.. {
        if !candidate.exists() {
            break;
        }
        let file_name = match &ext {
            Some(ext) => format!("{stem} ({index}).{ext}"),
            None => format!("{stem} ({index})"),
        };
        candidate = dir.join(file_name);
    }
    candidate
}

#[cfg(windows)]
fn native_save_file(dir: &Path, name: &OsString) -> windows::core::Result<Option<PathBuf>> {
    use windows::core::{HRESULT, HSTRING};
    use windows::Win32::Foundation::ERROR_CANCELLED;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::{
        FileSaveDialog, IFileSaveDialog, IShellItem, SHCreateItemFromParsingName,
        FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR, FOS_OVERWRITEPROMPT, FOS_PATHMUSTEXIST,
        SIGDN_FILESYSPATH,
    };

    unsafe {
        CoInitializeEx(
            None,
            COINIT(COINIT_APARTMENTTHREADED.0 | COINIT_DISABLE_OLE1DDE.0),
        )
        .ok()?;
        struct ComGuard;
        impl Drop for ComGuard {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        let _com = ComGuard;

        let dialog: IFileSaveDialog = CoCreateInstance(
            &FileSaveDialog,
            None::<&windows::core::IUnknown>,
            CLSCTX_INPROC_SERVER,
        )?;
        dialog.SetOptions(
            dialog.GetOptions()?
                | FOS_OVERWRITEPROMPT
                | FOS_FORCEFILESYSTEM
                | FOS_PATHMUSTEXIST
                | FOS_NOCHANGEDIR,
        )?;
        dialog.SetTitle(&HSTRING::from("保存导出文件"))?;
        dialog.SetOkButtonLabel(&HSTRING::from("保存"))?;
        dialog.SetFileName(&HSTRING::from(name.as_os_str()))?;
        let folder: IShellItem =
            SHCreateItemFromParsingName(&HSTRING::from(dir.as_os_str()), None)?;
        dialog.SetFolder(&folder)?;

        match dialog.Show(crate::mod_workspace::owner_hwnd()) {
            Err(err) if err.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => return Ok(None),
            result => result?,
        }
        let item = dialog.GetResult()?;
        let raw_path = item.GetDisplayName(SIGDN_FILESYSPATH)?;
        let path = PathBuf::from(raw_path.to_hstring().to_os_string());
        CoTaskMemFree(Some(raw_path.0 as *const std::ffi::c_void));
        Ok(Some(path))
    }
}
