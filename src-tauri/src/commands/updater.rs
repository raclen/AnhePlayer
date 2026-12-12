use futures_util::stream::{FuturesUnordered, StreamExt};
use semver::Version;
use serde::Serialize;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::Mutex;

use super::network;

// 过渡版由旧库兼容清单接入，安装后只从新桌面仓库获取后续更新。
const MANIFEST_URL: &str =
    "https://github.com/raclen/AnhePlayer-Desktop/releases/latest/download/latest.json";
const RELEASE_PREFIX: &str = "https://github.com/raclen/AnhePlayer-Desktop/releases/download/";
/// 镜像优先（官方直连在部分网络下超时严重），末位保留官方地址作为兜底
const MIRRORS: &[&str] = &[
    "https://ghfast.top/",
    "https://cdn.gh-proxy.org/",
    "https://gh-proxy.org/",
    "https://hk.gh-proxy.org/",
    "",
];
const CHECK_REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
/// 拿到首个有效响应后再短等其他快速镜像，兼顾最高版本比较与避免被挂起直连拖满超时
const CHECK_GRACE_WINDOW: Duration = Duration::from_millis(1500);
const PROGRESS_EVENT: &str = "app-update-progress";

#[derive(Default)]
pub struct AppUpdateState(Mutex<PendingUpdate>);

#[derive(Default)]
struct PendingUpdate {
    update: Option<Update>,
    // 仅缓存本次进程中通过签名验证的安装包，不接受前端传入文件或下载地址。
    bytes: Option<Arc<Vec<u8>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    update: Option<UpdateDetails>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateDetails {
    version: String,
    change_log: Vec<String>,
    ready: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProgress {
    version: String,
    stage: &'static str,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    attempt: usize,
}

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("仅主窗口可管理应用更新".into());
    }
    Ok(())
}

fn update_info(app: &AppHandle, pending: &PendingUpdate) -> UpdateInfo {
    UpdateInfo {
        version: app.package_info().version.to_string(),
        update: pending.update.as_ref().map(|update| UpdateDetails {
            version: update.version.clone(),
            change_log: update
                .body
                .as_deref()
                .unwrap_or_default()
                .lines()
                .filter(|line| !line.trim().is_empty())
                .map(str::to_owned)
                .collect(),
            ready: pending.bytes.is_some(),
        }),
    }
}

fn selected_update(pending: &PendingUpdate, version: &str) -> Result<Update, String> {
    pending
        .update
        .as_ref()
        .filter(|update| update.version == version)
        .cloned()
        .ok_or_else(|| "更新信息已变化，请重新检查更新".into())
}

/// 镜像可能各自缓存不同版本的清单；必须比较出版本最高的一个。
fn version_is_higher(candidate: &str, current: &str) -> bool {
    match (Version::parse(candidate), Version::parse(current)) {
        (Ok(candidate), Ok(current)) => candidate > current,
        // 版本号异常时退回字符串比较，至少不能把新版本判成旧版本。
        _ => candidate > current,
    }
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
) -> Result<UpdateInfo, String> {
    ensure_main_window(&window)?;
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty());
    if !configured {
        return Err("此构建尚未配置更新签名公钥，应用内更新暂不可用".into());
    }
    let mut pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let settings = network::read_settings();
    let mut updaters = Vec::with_capacity(MIRRORS.len());
    for mirror in MIRRORS {
        let endpoint = format!("{mirror}{MANIFEST_URL}")
            .parse()
            .map_err(|e| format!("更新源配置错误：{e}"))?;
        let updater = network::apply_updater(app.updater_builder(), &settings)
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?
            .timeout(CHECK_REQUEST_TIMEOUT)
            .header("Cache-Control", "no-cache")
            .map_err(|e| e.to_string())?
            .configure_client(|client| {
                client
                    .connect_timeout(Duration::from_secs(8))
                    .read_timeout(Duration::from_secs(15))
            })
            .build()
            .map_err(|e| e.to_string())?;
        updaters.push(updater);
    }
    // 并行检查所有源并取最高版本；不能只要第一个源成功就返回，
    // 否则前一个镜像的短期缓存会把刚发布的新版本挡掉；同时用宽限窗口避免被挂起的直连拖满整轮超时。
    let mut checks: FuturesUnordered<_> = updaters
        .iter()
        .enumerate()
        .map(|(index, updater)| async move { (index, updater.check().await) })
        .collect();
    let mut best: Option<Update> = None;
    let mut any_response = false;
    let mut last_error = String::new();
    let mut grace_deadline: Option<tokio::time::Instant> = None;

    loop {
        tokio::select! {
            item = checks.next() => {
                let Some((index, result)) = item else {
                    break;
                };
                let mirror = MIRRORS[index];
                match result {
                    Ok(Some(update)) => {
                        any_response = true;
                        if best.as_ref().is_none_or(|current| {
                            version_is_higher(&update.version, &current.version)
                        }) {
                            best = Some(update);
                        }
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + CHECK_GRACE_WINDOW);
                        }
                    }
                    Ok(None) => {
                        any_response = true;
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + CHECK_GRACE_WINDOW);
                        }
                    }
                    Err(error) => last_error = format!("{mirror}: {error}"),
                }
            }
            _ = async {
                if let Some(deadline) = grace_deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {
                break;
            }
        }
    }

    if let Some(best) = best {
        // 已下载的包只有与最新版本一致时才保留，否则丢弃并提示新版本。
        if pending
            .update
            .as_ref()
            .is_none_or(|current| current.version != best.version)
        {
            pending.bytes = None;
        }
        pending.update = Some(best);
        return Ok(update_info(&app, &pending));
    }
    if !any_response {
        let current_version = app.package_info().version.to_string();
        if pending.bytes.is_some()
            && pending
                .update
                .as_ref()
                .is_some_and(|update| version_is_higher(&update.version, &current_version))
        {
            // 所有源都失败时，保留已验证包供离线安装。
            return Ok(update_info(&app, &pending));
        }
        pending.bytes = None;
        pending.update = None;
        log::warn!("[updater] 所有更新源检查均失败: {last_error}");
        return Err("无法获取已发布的更新信息，请检查网络后重试".into());
    }
    pending.bytes = None;
    pending.update = None;
    Ok(update_info(&app, &pending))
}

#[tauri::command]
pub async fn download_app_update(
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
    version: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let mut pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let update = selected_update(&pending, &version)?;
    if pending.bytes.is_some() {
        return Ok(());
    }
    // 镜像只是传输回退，安装包始终使用应用内置公钥验证。
    let original_url = update.download_url.as_str();
    if !original_url.starts_with(RELEASE_PREFIX) {
        return Err("更新包地址不是本项目的 HTTPS 发布资产，已拒绝下载".into());
    }
    let mut last_error = String::new();
    for (attempt, mirror) in MIRRORS.iter().enumerate() {
        let mut candidate = update.clone();
        candidate.download_url = format!("{mirror}{original_url}")
            .parse()
            .map_err(|e| format!("下载地址错误：{e}"))?;
        candidate.timeout = Some(Duration::from_secs(10 * 60));
        let mut downloaded = 0u64;
        let mut last_emit = Instant::now();
        let _ = window.emit(
            PROGRESS_EVENT,
            UpdateProgress {
                version: version.clone(),
                stage: "downloading",
                downloaded_bytes: 0,
                total_bytes: None,
                attempt,
            },
        );
        let result = candidate
            .download(
                |size, total| {
                    downloaded += size as u64;
                    // 合并高频网络分块事件，避免下载占用渲染线程。
                    if last_emit.elapsed() >= Duration::from_millis(100)
                        || total == Some(downloaded)
                    {
                        last_emit = Instant::now();
                        let _ = window.emit(
                            PROGRESS_EVENT,
                            UpdateProgress {
                                version: version.clone(),
                                stage: "downloading",
                                downloaded_bytes: downloaded,
                                total_bytes: total,
                                attempt,
                            },
                        );
                    }
                },
                || {
                    // download 的完成回调发生在验签之前，此时不能宣告可安装。
                    let _ = window.emit(
                        PROGRESS_EVENT,
                        UpdateProgress {
                            version: version.clone(),
                            stage: "verifying",
                            downloaded_bytes: 0,
                            total_bytes: None,
                            attempt,
                        },
                    );
                },
            )
            .await;
        match result {
            Ok(bytes) => {
                pending.bytes = Some(Arc::new(bytes));
                return Ok(());
            }
            Err(error) => last_error = error.to_string(),
        }
    }
    Err(format!(
        "更新包下载或签名校验失败，未安装任何文件。请重试：{last_error}"
    ))
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppUpdateState>,
    version: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let pending = state.0.try_lock().map_err(|_| "正在处理更新，请稍后重试")?;
    let update = selected_update(&pending, &version)?;
    let bytes = pending
        .bytes
        .as_ref()
        .ok_or("请先下载并校验更新包")?
        .clone();
    // 持锁至安装结束，阻止并行检查/安装；失败时保留缓存，允许重试。
    tauri::async_runtime::spawn_blocking(move || update.install(bytes.as_slice()))
        .await
        .map_err(|e| format!("安装任务失败：{e}"))?
        .map_err(|e| format!("无法启动更新安装程序：{e}"))?;
    drop(pending);
    // Windows 由官方插件启动安装器并退出，安装器负责重启应用。
    if !cfg!(target_os = "windows") {
        app.restart();
    }
    Ok(())
}
