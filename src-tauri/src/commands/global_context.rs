use serde::{Deserialize, Serialize};
use tauri::Manager;

#[derive(Debug, Serialize, Deserialize)]
pub struct AppPath {
    #[serde(rename = "defaultDownloadPath")]
    pub default_download_path: String,
    pub temp: String,
    #[serde(rename = "userData")]
    pub user_data: String,
    pub res: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GlobalContext {
    #[serde(rename = "appVersion")]
    pub app_version: String,
    #[serde(rename = "appPath")]
    pub app_path: AppPath,
    pub platform: String,
    pub wayland: bool,
    #[serde(rename = "isWin10OrAbove")]
    pub is_win10_or_above: bool,
}

#[tauri::command]
pub fn global_context_get(app: tauri::AppHandle) -> GlobalContext {
    let config_dir = dirs::config_dir()
        .map(|p| p.join("AnhePlayer"))
        .or_else(|| app.path().app_config_dir().ok());
    let download_dir = dirs::download_dir()
        .or_else(dirs::audio_dir)
        .or_else(|| config_dir.as_ref().map(|p| p.join("downloads")))
        .unwrap_or_default()
        .to_string_lossy()
        .to_string();

    let temp_dir = std::env::temp_dir().to_string_lossy().to_string();

    GlobalContext {
        // 以 tauri.conf.json 的 version 为唯一事实来源（与安装包/更新检查对齐），
        // 避免 Cargo.toml 与配置不一致时自报旧版本、误报"发现新版本"
        app_version: app.package_info().version.to_string(),
        app_path: AppPath {
            default_download_path: download_dir,
            temp: temp_dir,
            user_data: config_dir
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned(),
            res: String::new(),
        },
        platform: match std::env::consts::OS {
            "windows" => "win32",
            "macos" => "darwin",
            os => os,
        }
        .to_string(),
        is_win10_or_above: cfg!(target_os = "windows"),
        wayland: super::lyric_window::uses_wayland(),
    }
}
