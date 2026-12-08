use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;
use tauri::Manager;

use super::network;

#[derive(Debug, Deserialize)]
pub struct HttpOptions {
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct HttpResponsePayload {
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
}

#[tauri::command]
pub async fn http_request(
    url: String,
    options: Option<HttpOptions>,
) -> Result<HttpResponsePayload, String> {
    let settings = network::read_settings();
    let client = network::apply(
        reqwest::Client::builder().danger_accept_invalid_certs(true),
        &settings,
    )
    .build()
    .map_err(|e| e.to_string())?;

    let method_str = options
        .as_ref()
        .and_then(|o| o.method.clone())
        .unwrap_or_else(|| "GET".to_string());

    let method = reqwest::Method::from_bytes(method_str.as_bytes()).map_err(|e| e.to_string())?;

    let mut req_builder = client.request(method, &url);

    if let Some(opt) = options {
        if let Some(headers_map) = opt.headers {
            let mut header_map = HeaderMap::new();
            for (k, v) in headers_map {
                if let (Ok(name), Ok(val)) = (
                    HeaderName::from_bytes(k.as_bytes()),
                    HeaderValue::from_str(&v),
                ) {
                    header_map.insert(name, val);
                }
            }
            req_builder = req_builder.headers(header_map);
        }

        if let Some(body_val) = opt.body {
            if let Some(s) = body_val.as_str() {
                req_builder = req_builder.body(s.to_string());
            } else {
                req_builder = req_builder.json(&body_val);
            }
        }
    }

    let resp = req_builder.send().await.map_err(|e| e.to_string())?;
    let status_code = resp.status().as_u16();

    let mut res_headers: HashMap<String, String> = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val) = v.to_str() {
            // 缓存限制可能分散在多个同名响应头，不能让最后一项覆盖前面的 no-store 等规则。
            if matches!(k.as_str(), "cache-control" | "pragma") {
                if let Some(existing) = res_headers.get_mut(k.as_str()) {
                    existing.push_str(", ");
                    existing.push_str(val);
                    continue;
                }
            }
            res_headers.insert(k.as_str().to_string(), val.to_string());
        }
    }

    let body = resp.text().await.map_err(|e| e.to_string())?;

    Ok(HttpResponsePayload {
        status_code,
        headers: res_headers,
        body,
    })
}

const MAX_RADIO_RESPONSE_BYTES: usize = 1024 * 1024;

fn radio_directory_url(value: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let allowed = match url.host_str()? {
        "music.163.com" => matches!(
            url.path(),
            "/api/voice/broadcast/channel/list" | "/api/voice/broadcast/channel/currentinfo"
        ),
        host if host
            .strip_suffix(".api.radio-browser.info")
            .is_some_and(|name| {
                !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            }) =>
        {
            matches!(
                url.path(),
                "/json/servers" | "/json/stations/search" | "/json/countries" | "/json/languages"
            ) || url
                .path()
                .strip_prefix("/json/stations/byuuid/")
                .is_some_and(|id| {
                    id.len() == 36
                        && id.bytes().enumerate().all(|(i, c)| {
                            if matches!(i, 8 | 13 | 18 | 23) {
                                c == b'-'
                            } else {
                                c.is_ascii_hexdigit()
                            }
                        })
                })
        }
        _ => false,
    };
    allowed.then_some(url)
}

/// 电台接口只访问受控的目录与解析端点，不取音频，不跟随跳转。
#[tauri::command]
pub async fn radio_request(
    window: tauri::WebviewWindow,
    url: String,
    timeout_ms: u64,
) -> Result<HttpResponsePayload, String> {
    if window.label() != "main" {
        return Err("电台网络命令仅供主窗口使用".into());
    }
    let url = radio_directory_url(&url).ok_or("不支持的电台接口")?;
    let timeout = Duration::from_millis(timeout_ms.clamp(500, 8_000));
    let user_agent = format!(
        "AnhePlayer/{} (+https://github.com/raclen/AnhePlayer)",
        window.app_handle().package_info().version
    );
    let client = network::apply(
        reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(timeout.min(Duration::from_secs(3)))
            .timeout(timeout),
        &network::read_settings(),
    )
    .build()
    .map_err(|_| "无法初始化电台网络服务")?;
    let mut response = client
        .get(url)
        .header(reqwest::header::ACCEPT, "application/json")
        .header(reqwest::header::USER_AGENT, user_agent)
        .send()
        .await
        .map_err(|_| "电台接口连接失败")?;
    let status_code = response.status().as_u16();
    let mut headers = HashMap::new();
    let mut body = String::new();
    if response.status().is_success() {
        for name in ["cache-control", "pragma"] {
            let values = response
                .headers()
                .get_all(name)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .collect::<Vec<_>>();
            if !values.is_empty() {
                headers.insert(name.to_owned(), values.join(", "));
            }
        }
        if response.content_length().unwrap_or(0) > MAX_RADIO_RESPONSE_BYTES as u64 {
            return Err("电台响应超出容量".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取电台响应")? {
            if bytes.len() + chunk.len() > MAX_RADIO_RESPONSE_BYTES {
                return Err("电台响应超出容量".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        body = String::from_utf8(bytes).map_err(|_| "电台响应编码无效")?;
    }
    Ok(HttpResponsePayload {
        status_code,
        headers,
        body,
    })
}

#[derive(Debug, Serialize)]
pub struct MediaProbePayload {
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    #[serde(rename = "contentType")]
    pub content_type: String,
    #[serde(rename = "finalUrl")]
    pub final_url: String,
}

/// 探测媒体地址是否可拉流：只读取响应头，不下载音频内容。
/// 用于音源可用性检测，避免 `http_request` 把整首音频读成文本。
#[tauri::command]
pub async fn probe_media_url(
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<MediaProbePayload, String> {
    let settings = network::read_settings();
    let client = network::apply(
        reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .redirect(reqwest::redirect::Policy::limited(5))
            .timeout(std::time::Duration::from_secs(12)),
        &settings,
    )
    .build()
    .map_err(|e| e.to_string())?;

    let mut req_builder = client
        .get(&url)
        .header(reqwest::header::RANGE, "bytes=0-2047");

    if let Some(headers_map) = headers {
        let mut header_map = HeaderMap::new();
        for (k, v) in headers_map {
            if let (Ok(name), Ok(val)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(&v),
            ) {
                header_map.insert(name, val);
            }
        }
        req_builder = req_builder.headers(header_map);
    }

    let resp = req_builder.send().await.map_err(|e| e.to_string())?;
    let status_code = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let final_url = resp.url().to_string();

    // 只探测响应头：丢弃响应体，避免下载整段音频
    drop(resp);

    Ok(MediaProbePayload {
        status_code,
        content_type,
        final_url,
    })
}
