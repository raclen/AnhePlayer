// 本地请求转发代理，保持前端 requestForwarder 的 URL 契约。
//
// 契约：GET http://127.0.0.1:<port>/?url=<encoded>&headers=<JSON encoded>
//   - url 与 headers 均为 x-www-form-urlencoded 编码（URLSearchParams.toString()），
//     其中空格被编码为 '+'，需要先还原为空格再做 percent-decode。
//   - 支持透传 Range 请求头（206 分段响应），供音频元素 seek 使用。
// 安全：仅监听 127.0.0.1，不暴露公网。

use std::collections::HashMap;
use std::io::{self, Read};
use std::sync::atomic::{AtomicU16, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use reqwest::header::{HeaderMap, HeaderName, HeaderValue, RANGE};
use serde_json::{json, Value};

use tauri::{AppHandle, Emitter, Manager};

use super::{
    diagnostics,
    forwarder_icy::IcyStream,
    forwarder_upstream::{request_upstream, UpstreamError, UpstreamRoute},
    network,
};

static NEXT_REQUEST_ID: AtomicU64 = AtomicU64::new(1);

/// 仅统计流量与错误类型，不缓存音频、不记录原始 URL/异常文本。
struct ObservedStream {
    response: reqwest::blocking::Response,
    context: Value,
    started_at: Instant,
    last_report_at: Instant,
    expected_bytes: Option<u64>,
    bytes_read: u64,
    eof: bool,
    read_failed: bool,
}

impl Read for ObservedStream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self.response.read(buffer) {
            Ok(count) => {
                if count == 0 && !buffer.is_empty() {
                    self.eof = true;
                } else if count > 0 && self.bytes_read == 0 {
                    diagnostics::record(
                        "info",
                        "forwarder-first-byte",
                        json!({
                            "request": self.context,
                            "elapsedMs": self.started_at.elapsed().as_millis()
                        }),
                    );
                }
                self.bytes_read += count as u64;
                if self.last_report_at.elapsed() >= Duration::from_secs(30) {
                    self.last_report_at = Instant::now();
                    diagnostics::record(
                        "info",
                        "forwarder-progress",
                        json!({
                            "request": self.context, "bytesRead": self.bytes_read,
                            "expectedBytes": self.expected_bytes,
                            "elapsedMs": self.started_at.elapsed().as_millis()
                        }),
                    );
                }
                Ok(count)
            }
            Err(error) => {
                self.read_failed = true;
                diagnostics::record(
                    "error",
                    "forwarder-read-error",
                    json!({
                        "request": self.context, "bytesRead": self.bytes_read,
                        "expectedBytes": self.expected_bytes,
                        "elapsedMs": self.started_at.elapsed().as_millis(),
                        "errorKind": format!("{:?}", error.kind())
                    }),
                );
                Err(error)
            }
        }
    }
}

impl Drop for ObservedStream {
    fn drop(&mut self) {
        let truncated = self.eof && self.expected_bytes.is_some_and(|len| self.bytes_read < len);
        diagnostics::record(
            if truncated || self.read_failed {
                "warn"
            } else {
                "info"
            },
            "forwarder-stream-end",
            json!({
                "request": self.context, "bytesRead": self.bytes_read,
                "expectedBytes": self.expected_bytes, "eof": self.eof,
                "readFailed": self.read_failed, "truncated": truncated,
                // 未读到 EOF 且无上游读错误可能是切歌/seek 后客户端主动断开，不直接判为音源失效。
                "elapsedMs": self.started_at.elapsed().as_millis()
            }),
        );
    }
}

fn safe_range(value: &str) -> Option<&str> {
    (value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || b"bytes=-, /*".contains(&byte)))
    .then_some(value)
}

/// 代理端口状态（0 表示未启动）
#[derive(Default)]
pub struct ForwarderPortState(pub AtomicU16);

#[tauri::command]
pub fn forwarder_get_port(state: tauri::State<'_, ForwarderPortState>) -> Option<u16> {
    let port = state.0.load(Ordering::Relaxed);
    if port == 0 {
        None
    } else {
        Some(port)
    }
}

/// 启动代理服务器（独立线程），端口写入 state 并广播 forwarder-port-changed。
pub fn init_forwarder(app: AppHandle) {
    std::thread::spawn(move || {
        let server = match tiny_http::Server::http("127.0.0.1:0") {
            Ok(server) => server,
            Err(err) => {
                log::error!("[forwarder] failed to bind 127.0.0.1: {err}");
                return;
            }
        };

        let port = match server.server_addr().to_ip() {
            Some(addr) => addr.port(),
            None => return,
        };

        if let Some(state) = app.try_state::<ForwarderPortState>() {
            state.0.store(port, Ordering::Relaxed);
        }
        let _ = app.emit("forwarder-port-changed", port);
        log::info!("[forwarder] listening on 127.0.0.1:{port}");

        for request in server.incoming_requests() {
            let app = app.clone();
            std::thread::spawn(move || {
                handle_request(request, app);
            });
        }
    });
}

fn icy_interval(value: &HeaderValue) -> Option<usize> {
    let interval = value.to_str().ok()?.trim().parse::<usize>().ok()?;
    (1..=1024 * 1024).contains(&interval).then_some(interval)
}

fn handle_request(request: tiny_http::Request, app: AppHandle) {
    let raw_url = request.url().to_string();
    let query = raw_url.split_once('?').map(|(_, q)| q).unwrap_or("");
    let params = parse_query(query);
    let started_at = Instant::now();
    let request_id = NEXT_REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let diagnostic_id = params.get("diagnosticId").filter(|value| {
        value.len() <= 100
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b":-".contains(&byte))
    });
    let request_context = json!({ "requestId": request_id, "diagnosticId": diagnostic_id });

    let Some(target_url) = params.get("url").cloned().filter(|u| !u.is_empty()) else {
        respond_plain(request, 400, "missing url parameter");
        return;
    };
    let public_only = params.get("publicOnly").is_some_and(|value| value == "1");
    let range = request.headers().iter().find(|h| h.field.equiv("Range"));
    let radio_token = params.get("radioIcy").filter(|token| {
        public_only
            && request.method() == &tiny_http::Method::Get
            && token.len() == 24
            && token
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
    });
    // 非零 Range 继续透传，不在未知偏移剥离元数据。
    let icy_token =
        radio_token.filter(|_| range.is_none_or(|header| header.value.as_str() == "bytes=0-"));
    let parsed_target = match reqwest::Url::parse(&target_url) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => url,
        _ => {
            respond_plain(request, 400, "target url must use HTTP(S)");
            return;
        }
    };
    diagnostics::record(
        "info",
        "forwarder-request",
        json!({
            "request": request_context,
            "protocol": parsed_target.scheme(), "host": parsed_target.host_str(),
            "range": request.headers().iter().find(|header| header.field.equiv("Range"))
                .and_then(|header| safe_range(header.value.as_str())),
            "publicOnly": public_only
        }),
    );
    // 只给明确标记的全球渐进流启用受控跳转，不改变国内受控域名和 HLS 清单基址。
    let follow_redirects = radio_token.is_some()
        && params
            .get("radioRedirect")
            .is_some_and(|value| value == "1");
    let route = if follow_redirects {
        UpstreamRoute::Radio {
            next_hop_deadline: started_at + Duration::from_secs(6),
        }
    } else if public_only {
        UpstreamRoute::Public
    } else {
        UpstreamRoute::Plugin
    };

    let extra_headers: HashMap<String, String> = params
        .get("headers")
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();

    let settings = network::read_settings();
    let send = |request_icy: bool| {
        let mut headers = HeaderMap::new();
        for (key, value) in &extra_headers {
            if is_forbidden_header(key)
                || (radio_token.is_some() && key.eq_ignore_ascii_case("icy-metadata"))
            {
                continue;
            }
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(key.as_bytes()),
                HeaderValue::from_str(value),
            ) {
                headers.append(name, val);
            }
        }
        if request_icy {
            headers.insert("icy-metadata", HeaderValue::from_static("1"));
        }
        if let Some(range) =
            range.and_then(|header| HeaderValue::from_str(header.value.as_str()).ok())
        {
            // 透传客户端 Range（音频 seek）。
            headers.insert(RANGE, range);
        }
        request_upstream(parsed_target.clone(), headers, route, || {
            network::apply_blocking(
                reqwest::blocking::Client::builder().connect_timeout(Duration::from_secs(15)),
                &settings,
            )
        })
    };

    let first = send(icy_token.is_some());
    let retry_plain = icy_token.is_some()
        && match &first {
            Ok(response) => {
                let status = response.status().as_u16();
                matches!(status, 400 | 403 | 406 | 416 | 501)
                    || response.headers().get("icy-metaint").is_some_and(|value| {
                        status == 206 || (status == 200 && icy_interval(value).is_none())
                    })
            }
            Err(UpstreamError::Request(error)) => {
                error.is_request() && !error.is_timeout() && !error.is_connect()
            }
            Err(_) => false,
        };
    let (response, icy_token) = if retry_plain {
        // 上游拒绝 ICY 协商或只返回部分内容时，按原有请求方式尝试一次。
        drop(first);
        (send(false), None)
    } else {
        (first, icy_token)
    };
    let response = match response {
        Ok(response) => response,
        Err(UpstreamError::Request(err)) => {
            diagnostics::record(
                "error",
                "forwarder-upstream-failed",
                json!({
                    "request": request_context, "elapsedMs": started_at.elapsed().as_millis(),
                    "timeout": err.is_timeout(), "connect": err.is_connect(), "body": err.is_body(),
                    "decode": err.is_decode(), "redirect": err.is_redirect(),
                    "status": err.status().map(|status| status.as_u16())
                }),
            );
            respond_plain(request, 502, "upstream request failed");
            return;
        }
        Err(error) => {
            let (status, stage, message) = match error {
                UpstreamError::TargetDenied => {
                    (403, "public-address-check", "target is not allowed")
                }
                UpstreamError::InvalidRedirect => {
                    (502, "redirect-invalid", "invalid upstream redirect")
                }
                UpstreamError::RedirectLimit => {
                    (502, "redirect-limit", "too many upstream redirects")
                }
                UpstreamError::RedirectTimeout => {
                    (504, "redirect-timeout", "upstream redirect timed out")
                }
                UpstreamError::Client => (500, "client-build", "upstream client unavailable"),
                UpstreamError::Request(_) => unreachable!(),
            };
            diagnostics::record(
                "warn",
                "forwarder-rejected",
                json!({ "request": request_context, "status": status, "stage": stage }),
            );
            respond_plain(request, status, message);
            return;
        }
    };

    let status = response.status().as_u16();
    let content_length = response.content_length();
    let icy = icy_token.and_then(|token| {
        if status != 200 {
            return None;
        }
        let interval = icy_interval(response.headers().get("icy-metaint")?)?;
        Some((token.clone(), interval))
    });
    diagnostics::record(
        if status >= 400 { "warn" } else { "info" },
        "forwarder-response",
        json!({
            "request": request_context, "status": status, "contentLength": content_length,
            "elapsedMs": started_at.elapsed().as_millis(),
            "finalProtocol": response.url().scheme(), "finalHost": response.url().host_str(),
            "contentRange": response.headers().get("content-range").and_then(|header| header.to_str().ok()).and_then(safe_range),
            "acceptRanges": response.headers().get("accept-ranges").and_then(|header| header.to_str().ok())
                .filter(|value| matches!(*value, "bytes" | "none")),
            "networkProxyEnabled": settings.is_active()
        }),
    );

    // 仅转发客户端播放器关心的响应头
    let forwardable: &[&str] = if icy.is_some() {
        // 交给播放器的是去掉元数据后的字节流，不再沿用上游长度、Range 或缓存标识。
        &["content-type"]
    } else {
        &[
            "content-type",
            "content-range",
            "accept-ranges",
            "last-modified",
            "etag",
            "cache-control",
            "expires",
        ]
    };
    let mut out_headers = Vec::new();
    // 允许页面侧 fetch/XHR（如 hls.js）跨源读取代理响应
    if let Ok(acao) = tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
    {
        out_headers.push(acao);
    }
    if icy.is_some() {
        out_headers.push(tiny_http::Header::from_bytes("Cache-Control", "no-store").unwrap());
    }
    for (name, value) in response.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if forwardable.contains(&lower.as_str()) {
            if let Ok(header) =
                tiny_http::Header::from_bytes(name.as_str().as_bytes(), value.as_bytes())
            {
                out_headers.push(header);
            }
        }
    }

    // 观察 Read 的字节数与中断，仍然保持流式转发，不整段下载或缓存音频。
    let stream = ObservedStream {
        response,
        context: request_context.clone(),
        started_at,
        last_report_at: Instant::now(),
        expected_bytes: content_length,
        bytes_read: 0,
        eof: false,
        read_failed: false,
    };
    let audio_length = if icy.is_some() { None } else { content_length };
    let stream: Box<dyn Read + Send> = if let Some((token, interval)) = icy {
        // 合并突发更新而不丢掉最后一个标题；不阻塞音频转发，不记录标题或会话令牌。
        let (sender, mut titles) = tokio::sync::watch::channel(String::new());
        tauri::async_runtime::spawn(async move {
            while titles.changed().await.is_ok() {
                let title = titles.borrow_and_update().clone();
                let _ = app.emit_to(
                    "main",
                    "radio-icy-title",
                    json!({ "token": token, "title": title }),
                );
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        });
        Box::new(IcyStream::new(stream, interval, move |title| {
            sender.send_replace(title);
        }))
    } else {
        Box::new(stream)
    };
    let tiny_response = tiny_http::Response::new(
        tiny_http::StatusCode(status),
        out_headers,
        stream,
        audio_length.map(|len| len as usize),
        None,
    );
    if let Err(error) = request.respond(tiny_response) {
        diagnostics::record(
            "warn",
            "forwarder-client-disconnected",
            json!({
                "request": request_context, "errorKind": format!("{:?}", error.kind()),
                "elapsedMs": started_at.elapsed().as_millis()
            }),
        );
    }
}

/// 发送纯文本响应（Request::respond 按值消费，故这里取所有权）
fn respond_plain(request: tiny_http::Request, status: u16, message: &str) {
    let mut response =
        tiny_http::Response::from_string(message).with_status_code(tiny_http::StatusCode(status));
    // 错误响应同样允许跨源读取，便于页面侧 fetch 拿到状态码
    if let Ok(acao) = tiny_http::Header::from_bytes(&b"Access-Control-Allow-Origin"[..], &b"*"[..])
    {
        response = response.with_header(acao);
    }
    let _ = request.respond(response);
}

/// 这些头由底层 HTTP 栈管理，透传会破坏请求
fn is_forbidden_header(key: &str) -> bool {
    matches!(
        key.to_ascii_lowercase().as_str(),
        "host" | "content-length" | "connection" | "transfer-encoding" | "range"
    )
}

/// 解析 x-www-form-urlencoded query（'+' 视为空格）
fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (key, value) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        map.insert(percent_decode(key), percent_decode(value));
    }
    map
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                match (hi, lo) {
                    (Some(h), Some(l)) => {
                        out.push((h * 16 + l) as u8);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
