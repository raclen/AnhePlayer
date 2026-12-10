use tauri::{AppHandle, Manager, WebviewWindow};

#[tauri::command]
pub fn exit_app(app: AppHandle) {
    app.exit(0);
}

/// 重启应用：网络代理在 WebView2 启动参数中生效，修改后需重启才作用于网页请求
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    app.request_restart();
}

#[tauri::command]
pub fn minimize_window(window: WebviewWindow, skip_task_bar: Option<bool>) {
    let _ = window.minimize();
    if cfg!(target_os = "windows") && skip_task_bar == Some(true) {
        let _ = window.set_skip_taskbar(true);
    }
}

#[tauri::command]
pub fn show_main_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 关闭到托盘时窗口可能被最小化并隐藏任务栏按钮，恢复显示时一并还原
        let _ = window.set_skip_taskbar(false);
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[derive(serde::Serialize)]
pub struct MainWindowChromeState {
    pub maximized: bool,
    pub fullscreen: bool,
}

/// 查询主窗口当前最大化 / 全屏状态，供前端启动时同步圆角外观。
#[tauri::command]
pub fn get_main_window_chrome(app: AppHandle) -> MainWindowChromeState {
    if let Some(window) = app.get_webview_window("main") {
        MainWindowChromeState {
            maximized: window.is_maximized().unwrap_or(false),
            fullscreen: window.is_fullscreen().unwrap_or(false),
        }
    } else {
        MainWindowChromeState {
            maximized: false,
            fullscreen: false,
        }
    }
}

#[tauri::command]
pub fn toggle_maximize(window: WebviewWindow) {
    if let Ok(is_max) = window.is_maximized() {
        if is_max {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
pub fn toggle_visible(window: WebviewWindow) {
    if let Ok(visible) = window.is_visible() {
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
pub fn enter_minimode(app: AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    if let Some(mini) = app.get_webview_window("minimode") {
        let _ = mini.show();
        let _ = mini.set_focus();
    }
}

#[tauri::command]
pub fn exit_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        let _ = mini.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

#[tauri::command]
pub fn toggle_minimode(app: AppHandle) {
    if let Some(mini) = app.get_webview_window("minimode") {
        if let Ok(is_vis) = mini.is_visible() {
            if is_vis {
                exit_minimode(app);
            } else {
                enter_minimode(app);
            }
        }
    }
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    open::that(url).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    let p = std::path::Path::new(&path);
    if !p.exists() {
        let _ = std::fs::create_dir_all(p);
    }
    open::that(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn show_item_in_folder(path: String) -> Result<bool, String> {
    // 文件已被移动/删除时不要拉起资源管理器，交由前端提示失败
    if path.is_empty() || !std::path::Path::new(&path).exists() {
        return Ok(false);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        // explorer 的 /select 解析对引号位置敏感：必须只给路径加引号。
        // 若整个参数被引号包裹（std::process::Command 对含空格参数的默认行为），
        // explorer 会把它当成未知项并退回「文档」目录。
        Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", path))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(target_os = "windows"))]
    {
        let path = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
        if tauri_plugin_opener::reveal_item_in_dir(&path).is_ok() {
            return Ok(true);
        }
        // 没有文件管理器定位接口的环境，至少能打开所在目录，不直接打开歌曲。
        let parent = path.parent().unwrap_or(&path);
        open::that(parent).map_err(|e| e.to_string())?;
        Ok(true)
    }
}

/// 忽略鼠标事件（歌词窗口穿透点击等）
#[tauri::command]
pub fn ignore_mouse_event(window: WebviewWindow, ignore: bool) -> Result<(), String> {
    if super::lyric_window::uses_wayland() && window.label() == "lyric" {
        return Ok(());
    }
    window
        .set_ignore_cursor_events(ignore)
        .map_err(|e| e.to_string())
}

/// WebView2 用户数据目录大小（字节）。目录不存在或统计失败返回 0。
#[tauri::command]
pub fn get_cache_size() -> u64 {
    let candidates = [
        dirs::data_local_dir().map(|d| d.join("com.anhe.player")),
        dirs::config_dir().map(|d| d.join("AnhePlayer").join("EBWebView")),
    ];
    for candidate in candidates.into_iter().flatten() {
        if candidate.is_dir() {
            return dir_size(&candidate, 0);
        }
    }
    0
}

fn dir_size(dir: &std::path::Path, depth: u32) -> u64 {
    if depth > 12 {
        return 0;
    }
    let mut total = 0u64;
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    total += dir_size(&entry.path(), depth + 1);
                } else {
                    total += meta.len();
                }
            }
        }
    }
    total
}

/// 清除 WebView 缓存（磁盘缓存与 CacheStorage）。
/// 注意：Windows 下只清缓存类数据，保留 cookies、localStorage、IndexedDB
/// （播放状态、搜索历史、电台收藏依赖它们）。非 Windows 平台没有按类型
/// 清除的接口，退回 Tauri 的全量清除。
#[tauri::command]
pub fn clear_cache(window: WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use webview2_com::ClearBrowsingDataCompletedHandler;
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2Profile2, ICoreWebView2_13,
            COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
            COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE,
        };
        use windows_core::Interface;

        window
            .with_webview(|webview| unsafe {
                let result = (|| -> windows_core::Result<()> {
                    let profile = webview
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_13>()?
                        .Profile()?
                        .cast::<ICoreWebView2Profile2>()?;
                    profile.ClearBrowsingData(
                        COREWEBVIEW2_BROWSING_DATA_KINDS_DISK_CACHE
                            | COREWEBVIEW2_BROWSING_DATA_KINDS_CACHE_STORAGE,
                        &ClearBrowsingDataCompletedHandler::create(Box::new(|_| Ok(()))),
                    )
                })();
                if let Err(error) = result {
                    log::warn!("[cache] 清除 WebView 缓存失败: {error}");
                }
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        window.clear_all_browsing_data().map_err(|e| e.to_string())
    }
}
