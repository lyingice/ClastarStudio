// 像素工坊桌面壳：内嵌回环 HTTP 服务 + WebView2 窗口。
// 静态文件与 /api/llm 代理均由 server.rs 在 127.0.0.1 上提供，
// 保证 SW 注册（http: 协议）、Blockbench 桥接白名单（localhost）与网页端完全一致。
// 不修改 src/ 下任何网页代码。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod collab;
mod collab_host;
mod download_settings;
mod local_packs;
mod mod_workspace;
mod server;

use tauri::Manager;
use tauri::webview::DownloadEvent;
use std::sync::Arc;

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // 静态产物目录：开发时为 desktop/dist，打包后为资源目录下的 dist
            let dist = app
                .path()
                .resource_dir()
                .map(|d| d.join("dist"))
                .unwrap_or_else(|_| std::env::current_dir().unwrap().join("dist"));

            // 若资源目录不存在（开发模式），回退到 exe 同级 dist
            let dist = if dist.is_dir() {
                dist
            } else {
                std::env::current_exe()
                    .ok()
                    .and_then(|p| p.parent().map(|p| p.join("dist")))
                    .unwrap_or(dist)
            };

            // 模组工作区授权根持久化目录。默认使用 Tauri app_data_dir；
            // CLASTAR_MOD_WORKSPACE_DIR 仅用于测试/独立验证，避免触碰真实创作档。
            let app_data_dir = std::env::var_os("CLASTAR_MOD_WORKSPACE_DIR")
                .filter(|value| !value.is_empty())
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| {
                    app.path().app_data_dir().unwrap_or_else(|_| {
                        std::env::var_os("APPDATA")
                            .map(std::path::PathBuf::from)
                            .unwrap_or_else(std::env::temp_dir)
                            .join("com.clastar.pixelworkshop")
                    })
                });

            let download_settings = Arc::new(download_settings::Store::new(app_data_dir.clone()));
            let (port, session_token, _handle) =
                server::start(dist, app_data_dir, Arc::clone(&download_settings))
                    .expect("failed to start local server");
            // 同源 URL 不变；token 只通过 initialization_script 注入可信顶级窗口，
            // 不进入 URL、cookie、历史或页面全局变量。
            let origin = format!("http://127.0.0.1:{}", port);
            let url = format!("{origin}/");
            let init_script = mod_workspace::session_initialization_script(&session_token, &origin);

            let window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External(url.parse().unwrap()),
            )
            .title("像素工坊 · PIXEL WORKSHOP")
            .inner_size(1280.0, 800.0)
            .min_inner_size(900.0, 600.0)
            .disable_drag_drop_handler()
            .on_download(move |_webview, event| {
                match event {
                    DownloadEvent::Requested { destination, .. } => {
                        let Some(path) = download_settings.resolve(destination) else {
                            return false;
                        };
                        *destination = path;
                    }
                    DownloadEvent::Finished { .. } => {}
                    _ => {}
                }
                true
            })
            .initialization_script(init_script)
            // 禁止导航到回环服务以外的任何地址，避免应用窗口变成通用浏览器。
            // 普通 http/https 外链交给系统默认浏览器，不放进授权窗口。
            .on_navigation(move |url| {
                let loopback = url.scheme() == "http"
                    && url.host_str() == Some("127.0.0.1")
                    && url.port() == Some(port);
                // blob 仅用于应用内图片、预览和下载，不承载外部页面。
                let internal = matches!(url.scheme(), "blob" | "about");
                let allowed = loopback || internal;
                if !allowed {
                    #[cfg(windows)]
                    {
                        open_external_in_browser(url);
                    }
                }
                allowed
            })
            // 已有 Blockbench 桥接依赖受控弹窗；其他 http/https 外链交给
            // 系统默认浏览器，绝不在授权窗口内加载。
            .on_new_window(|url, _| {
                if url.scheme() == "https" && url.host_str() == Some("web.blockbench.net") {
                    return tauri::webview::NewWindowResponse::Allow;
                }
                #[cfg(windows)]
                {
                    open_external_in_browser(&url);
                }
                tauri::webview::NewWindowResponse::Deny
            })
            .build()?;

            #[cfg(windows)]
            if let Ok(hwnd) = window.hwnd() {
                server::set_owner_hwnd(hwnd.0 as isize);
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(windows)]
fn open_external_in_browser(url: &tauri::Url) {
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    if url.scheme() != "http" && url.scheme() != "https" {
        return;
    }
    let operation = HSTRING::from("open");
    let target = HSTRING::from(url.as_str());
    let result = unsafe {
        ShellExecuteW(
            None,
            &operation,
            &target,
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecute 约定：返回值 > 32 表示成功。
    let _ = result.0 as isize > 32;
}
