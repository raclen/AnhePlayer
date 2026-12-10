//! 本地 WMA 播放：Tauri 命令封装。
//!
//! 前端只提交本地路径；缓存目录、LRU、single-flight 与取消都在 Rust 侧处理。
//! 错误统一返回 `{ code, reason, message }`，前端据此展示明确原因。

use tauri::State;

use crate::wma::{WmaError, WmaErrorPayload, WmaInner, WmaProbeInfo, WmaState, KIND_FLAC};

#[tauri::command]
pub async fn wma_probe(
    state: State<'_, WmaState>,
    file_path: String,
) -> Result<WmaProbeInfo, WmaErrorPayload> {
    let inner = state.inner_arc();
    tauri::async_runtime::spawn_blocking(move || inner.probe(&file_path))
        .await
        .unwrap_or_else(|_| Err(WmaError::Internal))
        .map_err(WmaErrorPayload::from)
}

#[tauri::command]
pub async fn wma_prepare(
    state: State<'_, WmaState>,
    file_path: String,
    kind: Option<i32>,
    task_id: String,
) -> Result<String, WmaErrorPayload> {
    let inner = state.inner_arc();
    WmaInner::prepare(inner, &file_path, kind.unwrap_or(KIND_FLAC), &task_id)
        .await
        .map_err(WmaErrorPayload::from)
}

#[tauri::command]
pub async fn wma_cancel(state: State<'_, WmaState>, task_id: String) {
    state.inner_arc().cancel(&task_id);
}

/// WebView 已卸载该音频，缓存可以重新参与淘汰。
#[tauri::command]
pub fn wma_release(state: State<'_, WmaState>, task_id: String) {
    state.inner_arc().release(&task_id);
}
