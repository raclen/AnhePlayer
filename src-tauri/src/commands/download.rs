// 流式下载命令：供 JS 侧 downloadManager 桥使用。
//
// - 流式写盘（不缓冲整文件），支持 Range 断点续传（resume=true 时读已有文件大小）
// - 206 只有在 Content-Range、声明长度（若有）与实际字节全部对齐时才允许追加
// - 断点不可信（错位、短段、多段、416 等）时丢弃污染临时文件，最多回退一次无 Range 全量请求
// - 进度事件：tauri-download-progress（约 500ms 节流）
// - 取消：download_cancel 置位后最多 500ms 内中断（可信断点保留）
// - 服务器不支持 Range（200 而非 206）时从头下载（truncate）

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use reqwest::header::{
    HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_ENCODING, CONTENT_RANGE, CONTENT_TYPE, RANGE,
};
use serde::Serialize;
use tauri::Emitter;
use tokio::io::AsyncWriteExt;

use super::network;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(500);

/// 活跃下载的取消标志表
#[derive(Default)]
pub struct DownloadCancelState(pub Mutex<HashMap<String, Arc<AtomicBool>>>);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    task_id: String,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
    speed: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadFileResult {
    content_type: Option<String>,
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ContentRange {
    start: u64,
    end: u64,
    total: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct DownloadPlan {
    start: u64,
    expected_body: Option<u64>,
    total: Option<u64>,
}

#[derive(Debug)]
enum AttemptFailure {
    Fatal(String),
    InvalidBreakpoint(String),
}

impl AttemptFailure {
    fn into_message(self) -> String {
        match self {
            Self::Fatal(message) | Self::InvalidBreakpoint(message) => message,
        }
    }
}

#[tauri::command]
pub async fn download_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, DownloadCancelState>,
    task_id: String,
    url: String,
    path: String,
    headers: Option<HashMap<String, String>>,
    resume: Option<bool>,
) -> Result<DownloadFileResult, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut map = state.0.lock().map_err(|e| e.to_string())?;
        map.insert(task_id.clone(), cancel.clone());
    }

    let result = download_inner(
        &app,
        &task_id,
        &url,
        &path,
        headers,
        resume.unwrap_or(false),
        &cancel,
    )
    .await;

    if let Ok(mut map) = state.0.lock() {
        map.remove(&task_id);
    }
    result
}

#[tauri::command]
pub fn download_cancel(
    state: tauri::State<'_, DownloadCancelState>,
    task_id: String,
) -> Result<(), String> {
    if let Ok(map) = state.0.lock() {
        if let Some(flag) = map.get(&task_id) {
            flag.store(true, Ordering::Relaxed);
        }
    }
    Ok(())
}

async fn download_inner(
    app: &tauri::AppHandle,
    task_id: &str,
    url: &str,
    path: &str,
    headers: Option<HashMap<String, String>>,
    resume: bool,
    cancel: &Arc<AtomicBool>,
) -> Result<DownloadFileResult, String> {
    let settings = network::read_settings();
    let client = network::apply(
        // 禁止透明解压隐藏响应编码，断点和响应头必须使用同一套字节坐标。
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(30))
            .no_gzip()
            .no_brotli()
            .no_deflate()
            .no_zstd(),
        &settings,
    )
    .build()
    .map_err(|e| e.to_string())?;

    download_to_path(
        &client,
        task_id,
        url,
        path,
        headers.as_ref(),
        resume,
        cancel,
        |payload| {
            let _ = app.emit("tauri-download-progress", payload);
        },
    )
    .await
}

async fn download_to_path<F>(
    client: &reqwest::Client,
    task_id: &str,
    url: &str,
    path: &str,
    headers: Option<&HashMap<String, String>>,
    resume: bool,
    cancel: &Arc<AtomicBool>,
    mut emit_progress: F,
) -> Result<DownloadFileResult, String>
where
    F: FnMut(ProgressPayload),
{
    if cancel.load(Ordering::Relaxed) {
        return Err("cancelled".to_string());
    }

    // 断点续传：以已有临时文件的实际大小为准
    let existing = if resume {
        match tokio::fs::metadata(path).await {
            Ok(meta) if meta.is_file() => meta.len(),
            _ => 0,
        }
    } else {
        0
    };

    if existing > 0 {
        match download_once(
            client,
            task_id,
            url,
            path,
            headers,
            existing,
            cancel,
            &mut emit_progress,
        )
        .await
        {
            Ok(result) => return Ok(result),
            Err(AttemptFailure::InvalidBreakpoint(_)) => {
                log::warn!("[download] resume breakpoint rejected; falling back to full request");
                // 不可信断点不能留给下一次 resume，否则污染会持续传递。
                discard_breakpoint(path).await?;
                return download_once(
                    client,
                    task_id,
                    url,
                    path,
                    headers,
                    0,
                    cancel,
                    &mut emit_progress,
                )
                .await
                .map_err(AttemptFailure::into_message);
            }
            Err(AttemptFailure::Fatal(message)) => return Err(message),
        }
    }

    download_once(
        client,
        task_id,
        url,
        path,
        headers,
        0,
        cancel,
        &mut emit_progress,
    )
    .await
    .map_err(AttemptFailure::into_message)
}

async fn download_once<F>(
    client: &reqwest::Client,
    task_id: &str,
    url: &str,
    path: &str,
    headers: Option<&HashMap<String, String>>,
    resume_from: u64,
    cancel: &Arc<AtomicBool>,
    emit_progress: &mut F,
) -> Result<DownloadFileResult, AttemptFailure>
where
    F: FnMut(ProgressPayload),
{
    if cancel.load(Ordering::Relaxed) {
        return Err(AttemptFailure::Fatal("cancelled".to_string()));
    }
    let request = build_request(client, url, headers, resume_from);
    let mut response = request
        .send()
        .await
        .map_err(|err| AttemptFailure::Fatal(err.to_string()))?;
    if cancel.load(Ordering::Relaxed) {
        return Err(AttemptFailure::Fatal("cancelled".to_string()));
    }
    let status_code = response.status().as_u16();

    // 416 说明服务端认为 Range 不可满足；当前断点不可信，交给外层做一次全量回退。
    if resume_from > 0 && status_code == 416 {
        return Err(AttemptFailure::InvalidBreakpoint(format!(
            "HTTP 416 for resume offset {}",
            resume_from
        )));
    }
    if !response.status().is_success() {
        return Err(AttemptFailure::Fatal(format!("HTTP {}", status_code)));
    }

    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let content_range = response
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let content_length = response.content_length();

    let (plan, append) = if status_code == 206 {
        if response
            .headers()
            .get_all(CONTENT_ENCODING)
            .iter()
            .any(|value| {
                !value
                    .to_str()
                    .is_ok_and(|encoding| encoding.trim().eq_ignore_ascii_case("identity"))
            })
        {
            let reason = "encoded partial response".to_string();
            return Err(if resume_from > 0 {
                AttemptFailure::InvalidBreakpoint(reason)
            } else {
                AttemptFailure::Fatal(reason)
            });
        }
        let plan = validate_partial_response(resume_from, content_range.as_deref(), content_length)
            .map_err(|reason| {
                if resume_from > 0 {
                    AttemptFailure::InvalidBreakpoint(reason)
                } else {
                    AttemptFailure::Fatal(format!("invalid partial response: {reason}"))
                }
            })?;
        (plan, resume_from > 0)
    } else if status_code == 200 {
        // 服务端忽略 Range 时，200 仍然是完整响应：从头截断写入。
        (
            DownloadPlan {
                start: 0,
                expected_body: content_length,
                total: content_length,
            },
            false,
        )
    } else {
        return Err(AttemptFailure::Fatal(format!("HTTP {}", status_code)));
    };

    // 确保目标下载目录存在（无论是否更改过下载路径）
    if let Some(parent) = std::path::Path::new(path).parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                AttemptFailure::Fatal(format!("Failed to create download directory: {}", e))
            })?;
        }
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(AttemptFailure::Fatal("cancelled".to_string()));
    }

    // 打开写入句柄：可信 206 追加；其余情况从头（truncate）
    let mut options = tokio::fs::OpenOptions::new();
    options.create(true).write(true);
    if append {
        options.append(true);
    }
    let mut file = options
        .open(path)
        .await
        .map_err(|e| AttemptFailure::Fatal(e.to_string()))?;

    if cancel.load(Ordering::Relaxed) {
        drop(file);
        return Err(AttemptFailure::Fatal("cancelled".to_string()));
    }

    if append {
        // 从 metadata 到 open 之间可能被其他进程改动，追加前再核对一次实际长度。
        let actual_len = file
            .metadata()
            .await
            .map_err(|e| AttemptFailure::Fatal(e.to_string()))?
            .len();
        if actual_len != plan.start {
            drop(file);
            return Err(AttemptFailure::InvalidBreakpoint(format!(
                "temp length changed: {} != {}",
                actual_len, plan.start
            )));
        }
    } else {
        // 先完成取消检查再截断，避免刚打开就暂停时丢掉原有临时文件。
        file.set_len(0)
            .await
            .map_err(|e| AttemptFailure::Fatal(e.to_string()))?;
        if cancel.load(Ordering::Relaxed) {
            drop(file);
            return Err(AttemptFailure::Fatal("cancelled".to_string()));
        }
    }

    let mut downloaded = plan.start;

    // 起始进度（携带 total，供 UI 立即显示总量）
    emit_progress(ProgressPayload {
        task_id: task_id.to_string(),
        downloaded_bytes: downloaded,
        total_bytes: plan.total,
        speed: 0.0,
    });

    let mut last_emit = Instant::now();
    let mut last_bytes = downloaded;
    let mut speed = 0f64;

    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = file.flush().await;
            return Err(AttemptFailure::Fatal("cancelled".to_string()));
        }

        // 500ms 心跳与数据竞争：既保证取消及时生效，也避免读阻塞时无法取消
        let chunk_result = tokio::select! {
            result = response.chunk() => result,
            _ = tokio::time::sleep(PROGRESS_INTERVAL) => {
                if cancel.load(Ordering::Relaxed) {
                    let _ = file.flush().await;
                    return Err(AttemptFailure::Fatal("cancelled".to_string()));
                }
                continue;
            }
        };

        match chunk_result {
            Ok(Some(chunk)) => {
                let chunk_len = chunk.len() as u64;
                let received_body = downloaded
                    .saturating_sub(plan.start)
                    .saturating_add(chunk_len);
                if let Some(expected_body) = plan.expected_body {
                    if received_body > expected_body {
                        drop(file);
                        let message = format!(
                            "range body overrun: received {}, expected {}",
                            received_body, expected_body
                        );
                        if append {
                            return Err(AttemptFailure::InvalidBreakpoint(message));
                        }
                        // 全量响应的多余字节同样不可信，不能留下污染断点。
                        let _ = tokio::fs::remove_file(path).await;
                        return Err(AttemptFailure::Fatal(message));
                    }
                }

                if let Err(err) = file.write_all(&chunk).await {
                    let _ = file.flush().await;
                    return Err(AttemptFailure::Fatal(err.to_string()));
                }
                downloaded = downloaded.saturating_add(chunk_len);

                let now = Instant::now();
                let elapsed = now.duration_since(last_emit).as_secs_f64();
                if elapsed >= PROGRESS_INTERVAL.as_secs_f64() {
                    speed = (downloaded.saturating_sub(last_bytes)) as f64 / elapsed;
                    last_bytes = downloaded;
                    last_emit = now;
                    emit_progress(ProgressPayload {
                        task_id: task_id.to_string(),
                        downloaded_bytes: downloaded,
                        total_bytes: plan.total,
                        speed,
                    });
                }
            }
            Ok(None) => break,
            Err(err) => {
                let _ = file.flush().await;
                let message = err.to_string();
                if append && is_incomplete_body_error(&err) {
                    return Err(AttemptFailure::InvalidBreakpoint(format!(
                        "incomplete body: {message}"
                    )));
                }
                return Err(AttemptFailure::Fatal(message));
            }
        }
    }

    file.flush()
        .await
        .map_err(|e| AttemptFailure::Fatal(e.to_string()))?;
    drop(file);

    let received_body = downloaded.saturating_sub(plan.start);
    if let Err(reason) = validate_received_bytes(&plan, received_body) {
        if append {
            return Err(AttemptFailure::InvalidBreakpoint(reason));
        }
        // 全量响应多出来的字节不可信；短响应仍是有效前缀，保留给下一次续传。
        if let Some(expected_body) = plan.expected_body {
            if received_body > expected_body {
                let _ = tokio::fs::remove_file(path).await;
            }
        }
        return Err(AttemptFailure::Fatal(reason));
    }

    Ok(DownloadFileResult {
        content_type,
        downloaded_bytes: downloaded,
        total_bytes: plan.total,
    })
}

fn build_request(
    client: &reqwest::Client,
    url: &str,
    headers: Option<&HashMap<String, String>>,
    range_start: u64,
) -> reqwest::RequestBuilder {
    let mut request = client.get(url);
    if let Some(headers) = headers {
        for (key, value) in headers {
            let Ok(name) = HeaderName::from_bytes(key.as_bytes()) else {
                continue;
            };
            // Range / Accept-Encoding 由宿主统一管理，插件不能覆盖或追加。
            if name == RANGE || name == ACCEPT_ENCODING {
                continue;
            }
            let Ok(value) = HeaderValue::from_str(value) else {
                continue;
            };
            request = request.header(name, value);
        }
    }
    if range_start > 0 {
        request = request.header(RANGE, format!("bytes={}-", range_start));
    }
    // 续传必须拿到原始字节，不能让中间层把 206 压成压缩流。
    request = request.header(ACCEPT_ENCODING, "identity");
    request
}

fn parse_content_range(value: &str) -> Option<ContentRange> {
    let mut parts = value.split_whitespace();
    let unit = parts.next()?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let range_and_total = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let (range, total) = range_and_total.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = parse_decimal_u64(start)?;
    let end = parse_decimal_u64(end)?;
    if start > end {
        return None;
    }

    let total = if total.trim() == "*" {
        None
    } else {
        Some(parse_decimal_u64(total)?)
    };
    if let Some(total) = total {
        if total == 0 || end >= total {
            return None;
        }
    }

    Some(ContentRange { start, end, total })
}

fn parse_decimal_u64(raw: &str) -> Option<u64> {
    let raw = raw.trim();
    if raw.is_empty() || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    raw.parse().ok()
}

fn validate_partial_response(
    existing: u64,
    content_range: Option<&str>,
    content_length: Option<u64>,
) -> Result<DownloadPlan, String> {
    let raw = content_range.ok_or_else(|| "missing Content-Range".to_string())?;
    let range = parse_content_range(raw).ok_or_else(|| format!("invalid Content-Range: {raw}"))?;
    let total = range
        .total
        .ok_or_else(|| format!("Content-Range total is unknown: {raw}"))?;

    if range.start != existing {
        return Err(format!(
            "Content-Range start {} does not match temp length {}",
            range.start, existing
        ));
    }
    if range.end.checked_add(1) != Some(total) {
        return Err(format!(
            "Content-Range end {} does not reach total {}",
            range.end, total
        ));
    }

    let expected_body = total
        .checked_sub(existing)
        .filter(|value| *value > 0)
        .ok_or_else(|| format!("Content-Range leaves no bytes after {}", existing))?;
    // chunked 206 可能没有 Content-Length；总长仍由 Content-Range 固定，
    // 实际收到的字节数会在流结束后再严格校验。
    if let Some(length) = content_length {
        if length != expected_body {
            return Err(format!(
                "Content-Length {} does not match Content-Range length {}",
                length, expected_body
            ));
        }
    }

    Ok(DownloadPlan {
        start: existing,
        expected_body: Some(expected_body),
        total: Some(total),
    })
}

fn is_incomplete_body_error(error: &reqwest::Error) -> bool {
    !error.is_timeout() && error_chain_has_incomplete_body(error)
}

fn error_chain_has_incomplete_body(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(err) = current {
        if err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io_error| io_error.kind() == std::io::ErrorKind::UnexpectedEof)
            || is_incomplete_body_message(&err.to_string())
        {
            return true;
        }
        current = err.source();
    }
    false
}

fn is_incomplete_body_message(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    if message.contains("timed out") || message.contains("timeout") {
        return false;
    }
    [
        "unexpected eof",
        "unexpected end of file",
        "end of file before message length reached",
        "incomplete body",
        "incomplete message",
        "connection closed before message completed",
        "early eof",
    ]
    .iter()
    .any(|needle| message.contains(needle))
}

fn validate_received_bytes(plan: &DownloadPlan, received_body: u64) -> Result<(), String> {
    if let Some(expected_body) = plan.expected_body {
        if received_body != expected_body {
            return Err(format!(
                "incomplete: received {}, expected {}",
                received_body, expected_body
            ));
        }
    }

    if let Some(total) = plan.total {
        let downloaded = plan
            .start
            .checked_add(received_body)
            .ok_or_else(|| "downloaded size overflow".to_string())?;
        if downloaded != total {
            return Err(format!("incomplete: {}/{}", downloaded, total));
        }
    }

    Ok(())
}

async fn discard_breakpoint(path: &str) -> Result<(), String> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "Failed to discard invalid partial download: {}",
            err
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::io::Cursor;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;
    use std::thread;

    static TEST_SEQ: AtomicUsize = AtomicUsize::new(0);

    struct TestFile {
        path: PathBuf,
        dir: PathBuf,
    }

    impl TestFile {
        fn new(name: &str, initial: Option<&[u8]>) -> Self {
            let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "anhe-download-test-{}-{}-{}",
                std::process::id(),
                seq,
                name
            ));
            std::fs::create_dir_all(&dir).unwrap();
            let path = dir.join("file.bin");
            if let Some(initial) = initial {
                std::fs::write(&path, initial).unwrap();
            }
            Self { path, dir }
        }

        fn path(&self) -> String {
            self.path.to_string_lossy().into_owned()
        }

        fn bytes(&self) -> Vec<u8> {
            std::fs::read(&self.path).unwrap()
        }

        fn exists(&self) -> bool {
            self.path.exists()
        }
    }

    impl Drop for TestFile {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    struct MockReply {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        content_length: Option<usize>,
    }

    impl MockReply {
        fn new(status: u16, headers: &[(&str, &str)], body: &[u8]) -> Self {
            Self {
                status,
                headers: headers
                    .iter()
                    .map(|(name, value)| (name.to_string(), value.to_string()))
                    .collect(),
                body: body.to_vec(),
                content_length: Some(body.len()),
            }
        }

        fn chunked(status: u16, headers: &[(&str, &str)], body: &[u8]) -> Self {
            Self {
                content_length: None,
                ..Self::new(status, headers, body)
            }
        }
    }

    struct MockServer {
        url: String,
        requests: Arc<Mutex<Vec<Option<String>>>>,
        accept_encodings: Arc<Mutex<Vec<Option<String>>>>,
        stop: Arc<AtomicBool>,
        server: Arc<tiny_http::Server>,
        handle: Option<thread::JoinHandle<()>>,
    }

    impl MockServer {
        fn new(replies: Vec<MockReply>) -> Self {
            let server = Arc::new(tiny_http::Server::http("127.0.0.1:0").unwrap());
            let port = server.server_addr().to_ip().unwrap().port();
            let url = format!("http://127.0.0.1:{}/file", port);
            let requests = Arc::new(Mutex::new(Vec::new()));
            let accept_encodings = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let replies = Arc::new(Mutex::new(VecDeque::from(replies)));

            let thread_server = server.clone();
            let thread_requests = requests.clone();
            let thread_accept_encodings = accept_encodings.clone();
            let thread_stop = stop.clone();
            let thread_replies = replies.clone();
            let handle = thread::spawn(move || {
                while !thread_stop.load(Ordering::Relaxed) {
                    let request = match thread_server.recv_timeout(Duration::from_millis(100)) {
                        Ok(Some(request)) => request,
                        Ok(None) | Err(_) => continue,
                    };
                    let range = request
                        .headers()
                        .iter()
                        .find(|header| header.field.equiv("Range"))
                        .map(|header| header.value.as_str().to_string());
                    thread_requests.lock().unwrap().push(range);
                    let accept_encoding = request
                        .headers()
                        .iter()
                        .find(|header| header.field.equiv("Accept-Encoding"))
                        .map(|header| header.value.as_str().to_string());
                    thread_accept_encodings
                        .lock()
                        .unwrap()
                        .push(accept_encoding);

                    let reply = thread_replies
                        .lock()
                        .unwrap()
                        .pop_front()
                        .unwrap_or_else(|| MockReply::new(500, &[], b"unexpected request"));
                    let headers: Vec<tiny_http::Header> = reply
                        .headers
                        .iter()
                        .map(|(name, value)| {
                            tiny_http::Header::from_bytes(name.as_bytes(), value.as_bytes())
                                .unwrap()
                        })
                        .collect();
                    let response = tiny_http::Response::new(
                        tiny_http::StatusCode(reply.status),
                        headers,
                        Cursor::new(reply.body.clone()),
                        reply.content_length,
                        None,
                    );
                    let _ = request.respond(response);
                }
            });

            Self {
                url,
                requests,
                accept_encodings,
                stop,
                server,
                handle: Some(handle),
            }
        }

        fn requests(&self) -> Vec<Option<String>> {
            self.requests.lock().unwrap().clone()
        }

        fn accept_encodings(&self) -> Vec<Option<String>> {
            self.accept_encodings.lock().unwrap().clone()
        }
    }

    impl Drop for MockServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            self.server.unblock();
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap()
    }

    async fn run_download(
        server: &MockServer,
        file: &TestFile,
        headers: Option<&HashMap<String, String>>,
        resume: bool,
        cancel: &Arc<AtomicBool>,
    ) -> Result<DownloadFileResult, String> {
        download_to_path(
            &client(),
            "test-task",
            &server.url,
            &file.path(),
            headers,
            resume,
            cancel,
            |_| {},
        )
        .await
    }

    #[test]
    fn parses_content_range_shapes() {
        assert_eq!(
            parse_content_range("bytes 10-19/20"),
            Some(ContentRange {
                start: 10,
                end: 19,
                total: Some(20)
            })
        );
        assert_eq!(
            parse_content_range("BYTES 0-0/*"),
            Some(ContentRange {
                start: 0,
                end: 0,
                total: None
            })
        );
        assert_eq!(parse_content_range("bytes */20"), None);
        assert_eq!(parse_content_range("bytes 10-9/20"), None);
        assert_eq!(parse_content_range("bytes 10-20/20"), None);
        assert_eq!(parse_content_range("bytes 10-19"), None);
        assert_eq!(parse_content_range("items 10-19/20"), None);
    }

    #[test]
    fn validates_partial_response_strictly() {
        assert_eq!(
            validate_partial_response(10, Some("bytes 10-19/20"), Some(10)).unwrap(),
            DownloadPlan {
                start: 10,
                expected_body: Some(10),
                total: Some(20)
            }
        );
        assert!(validate_partial_response(10, Some("bytes 9-19/20"), Some(11)).is_err());
        assert!(validate_partial_response(10, Some("bytes 10-19/*"), Some(10)).is_err());
        assert!(validate_partial_response(10, Some("bytes 10-18/20"), Some(9)).is_err());
        assert!(validate_partial_response(10, Some("bytes 10-19/20"), Some(9)).is_err());
        assert!(validate_partial_response(10, Some("bytes 10-19/20"), None).is_ok());
        assert!(validate_partial_response(10, None, Some(10)).is_err());
    }

    #[test]
    fn validates_received_body_length() {
        let plan = DownloadPlan {
            start: 10,
            expected_body: Some(10),
            total: Some(20),
        };
        assert!(validate_received_bytes(&plan, 10).is_ok());
        assert!(validate_received_bytes(&plan, 9).is_err());
        assert!(validate_received_bytes(&plan, 11).is_err());
    }

    #[test]
    fn recognizes_incomplete_body_errors() {
        let eof = std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "eof");
        assert!(error_chain_has_incomplete_body(&eof));
        assert!(is_incomplete_body_message(
            "error decoding response body: unexpected EOF"
        ));
        assert!(is_incomplete_body_message(
            "connection closed before message completed"
        ));
        assert!(!is_incomplete_body_message("error decoding response body"));
        assert!(!is_incomplete_body_message("operation timed out"));
        assert!(!is_incomplete_body_message("connection reset by peer"));
    }

    #[tokio::test]
    async fn resume_appends_only_valid_206() {
        let file = TestFile::new("valid-resume", Some(b"hello"));
        let server = MockServer::new(vec![MockReply::new(
            206,
            &[
                ("Content-Range", "bytes 5-10/11"),
                ("Content-Type", "audio/mpeg"),
            ],
            b" world",
        )]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(result.total_bytes, Some(11));
        assert_eq!(result.content_type.as_deref(), Some("audio/mpeg"));
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string())]);
    }

    #[tokio::test]
    async fn resume_accepts_chunked_206_without_content_length() {
        let file = TestFile::new("chunked-resume", Some(b"hello"));
        let server = MockServer::new(vec![MockReply::chunked(
            206,
            &[("Content-Range", "bytes 5-10/11")],
            b" world",
        )]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(result.total_bytes, Some(11));
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string())]);
    }

    #[tokio::test]
    async fn short_chunked_206_falls_back_once() {
        let file = TestFile::new("chunked-short", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::chunked(206, &[("Content-Range", "bytes 5-10/11")], b" wor"),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn overlong_chunked_206_falls_back_once() {
        let file = TestFile::new("chunked-overrun", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::chunked(206, &[("Content-Range", "bytes 5-10/11")], b" world!"),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn encoded_206_falls_back_to_plain_full_response() {
        let file = TestFile::new("encoded-range", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::new(
                206,
                &[
                    ("Content-Range", "bytes 5-10/11"),
                    ("Content-Encoding", "gzip"),
                ],
                b" world",
            ),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn invalid_content_range_falls_back_once_without_range() {
        let file = TestFile::new("wrong-start", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::new(206, &[("Content-Range", "bytes 4-10/11")], b" world"),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn http_416_falls_back_once_without_range() {
        let file = TestFile::new("http-416", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::new(416, &[("Content-Range", "bytes */11")], b""),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn short_partial_segment_falls_back_and_replaces_temp() {
        let file = TestFile::new("short-range", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::new(206, &[("Content-Range", "bytes 5-9/11")], b" worl"),
            MockReply::new(200, &[], b"hello world"),
        ]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn invalid_breakpoint_falls_back_only_once() {
        let file = TestFile::new("single-fallback", Some(b"hello"));
        let server = MockServer::new(vec![
            MockReply::new(206, &[("Content-Range", "bytes 4-10/11")], b" world"),
            MockReply::new(500, &[], b"fallback failed"),
        ]);

        let error = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap_err();

        assert_eq!(error, "HTTP 500");
        assert!(!file.exists());
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string()), None]);
    }

    #[tokio::test]
    async fn server_ignoring_range_returns_200_and_truncates() {
        let file = TestFile::new("ignored-range", Some(b"old-prefix"));
        let server = MockServer::new(vec![MockReply::new(200, &[], b"hello world")]);

        let result = run_download(
            &server,
            &file,
            None,
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![Some("bytes=10-".to_string())]);
    }

    #[tokio::test]
    async fn full_200_without_range_still_downloads() {
        let file = TestFile::new("full-200", None);
        let server = MockServer::new(vec![MockReply::new(200, &[], b"hello world")]);
        let mut headers = HashMap::new();
        headers.insert("Range".to_string(), "bytes=999-".to_string());

        let result = run_download(
            &server,
            &file,
            Some(&headers),
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(file.bytes(), b"hello world".to_vec());
        assert_eq!(server.requests(), vec![None]);
    }

    #[tokio::test]
    async fn plugin_range_header_cannot_override_host_range() {
        let file = TestFile::new("plugin-range", Some(b"hello"));
        let server = MockServer::new(vec![MockReply::new(
            206,
            &[("Content-Range", "bytes 5-10/11")],
            b" world",
        )]);
        let mut headers = HashMap::new();
        headers.insert("Range".to_string(), "bytes=999-".to_string());

        let result = run_download(
            &server,
            &file,
            Some(&headers),
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(server.requests(), vec![Some("bytes=5-".to_string())]);
    }

    #[tokio::test]
    async fn host_forces_identity_encoding() {
        let file = TestFile::new("identity-encoding", Some(b"hello"));
        let server = MockServer::new(vec![MockReply::new(
            206,
            &[("Content-Range", "bytes 5-10/11")],
            b" world",
        )]);
        let mut headers = HashMap::new();
        headers.insert("Accept-Encoding".to_string(), "gzip".to_string());

        let result = run_download(
            &server,
            &file,
            Some(&headers),
            true,
            &Arc::new(AtomicBool::new(false)),
        )
        .await
        .unwrap();

        assert_eq!(result.downloaded_bytes, 11);
        assert_eq!(
            server.accept_encodings(),
            vec![Some("identity".to_string())]
        );
    }

    #[tokio::test]
    async fn cancel_preserves_trusted_resume_progress() {
        let file = TestFile::new("cancel-progress", Some(b"hello"));
        let server = MockServer::new(vec![MockReply::new(
            206,
            &[("Content-Range", "bytes 5-10/11")],
            b" world",
        )]);
        let cancel = Arc::new(AtomicBool::new(true));

        let error = run_download(&server, &file, None, true, &cancel)
            .await
            .unwrap_err();

        assert_eq!(error, "cancelled");
        assert_eq!(file.bytes(), b"hello".to_vec());
    }
}
