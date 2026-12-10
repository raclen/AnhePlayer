use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::Manager;
use tokio::sync::oneshot;

use super::network;

const HTTP_TIMEOUT_MS: u64 = 15_000;
const MAX_HTTP_TIMEOUT_MS: u64 = 30_000;
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpOptions {
    pub method: Option<String>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<serde_json::Value>,
    pub timeout: Option<u64>,
    pub form: Option<BTreeMap<String, serde_json::Value>>,
    pub form_data: Option<BTreeMap<String, serde_json::Value>>,
    pub binary: Option<Vec<u8>>,
    pub response_type: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct HttpResponsePayload {
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    pub headers: HashMap<String, String>,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<Vec<u8>>,
}

struct HttpClients {
    settings: network::ProxySettings,
    request: reqwest::Client,
    probe: reqwest::Client,
}

static HTTP_CLIENTS: Mutex<Option<HttpClients>> = Mutex::new(None);

fn cached_http_client(probe: bool) -> Result<reqwest::Client, &'static str> {
    // 每次读取当前应用策略，只保留一套代理配置的连接池。证书使用系统信任链校验。
    let mut cache = HTTP_CLIENTS.lock().map_err(|_| "client-unavailable")?;
    let settings = network::read_settings();
    if cache
        .as_ref()
        .map_or(true, |entry| entry.settings != settings)
    {
        let build = |redirects| {
            network::apply(
                reqwest::Client::builder().redirect(reqwest::redirect::Policy::limited(redirects)),
                &settings,
            )
            .build()
            .map_err(|_| "client-unavailable")
        };
        let request = build(10)?;
        let probe = build(5)?;
        *cache = Some(HttpClients {
            settings,
            request,
            probe,
        });
    }
    let entry = cache.as_ref().ok_or("client-unavailable")?;
    Ok(if probe { &entry.probe } else { &entry.request }.clone())
}

fn request_timeout(timeout: Option<u64>, default: u64, max: u64) -> Duration {
    Duration::from_millis(timeout.filter(|ms| *ms > 0).unwrap_or(default).min(max))
}

fn parse_http_method(value: Option<&str>) -> Result<reqwest::Method, &'static str> {
    let value = value.unwrap_or("GET");
    let upper = value.to_ascii_uppercase();
    // 标准方法兼容大小写，扩展方法保留原样；无效 HTTP token 不进入网络层。
    let normalized = match upper.as_str() {
        "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "CONNECT" | "TRACE"
        | "QUERY" => upper.as_str(),
        _ => value,
    };
    reqwest::Method::from_bytes(normalized.as_bytes()).map_err(|_| "invalid-method")
}

fn parse_http_url(url: &str) -> Result<reqwest::Url, &'static str> {
    let url = reqwest::Url::parse(url).map_err(|_| "invalid-url")?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() {
        return Err("invalid-url");
    }
    Ok(url)
}

fn classify_http_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        return "timeout";
    }
    if error.is_redirect() {
        return "redirect";
    }
    if error.is_builder() {
        return "invalid-request";
    }
    // 原始错误链可能带请求地址或凭据；仅在内存判断类别，不返回错误正文。
    let mut cause = std::error::Error::source(&error);
    while let Some(error) = cause {
        let message = error.to_string().to_ascii_lowercase();
        if message.contains("certificate") || message.contains("cert_e_") {
            return "tls";
        }
        cause = error.source();
    }
    "network"
}

fn request_headers(headers: Option<HashMap<String, String>>) -> HeaderMap {
    let mut result = HeaderMap::new();
    for (key, value) in headers.into_iter().flatten() {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            result.insert(name, value);
        }
    }
    result
}

fn form_value(value: serde_json::Value) -> Result<Option<String>, &'static str> {
    match value {
        serde_json::Value::Null => Ok(None),
        serde_json::Value::String(text) => Ok(Some(text)),
        serde_json::Value::Bool(_) | serde_json::Value::Number(_) => Ok(Some(value.to_string())),
        _ => Err("invalid-body"),
    }
}

type RequestKey = (String, String);
type RequestSenders = HashMap<RequestKey, Option<oneshot::Sender<()>>>;
static ACTIVE_HTTP: OnceLock<Mutex<RequestSenders>> = OnceLock::new();

struct ActiveHttpRequest(RequestKey);

impl ActiveHttpRequest {
    fn register(key: RequestKey) -> Result<(Self, oneshot::Receiver<()>), &'static str> {
        if !(1..=100).contains(&key.1.len())
            || !key
                .1
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        {
            return Err("invalid-request");
        }
        let (tx, rx) = oneshot::channel();
        let mut requests = ACTIVE_HTTP
            .get_or_init(Mutex::default)
            .lock()
            .map_err(|_| "client-unavailable")?;
        if requests.len() >= 128 || requests.contains_key(&key) {
            return Err("request-limit");
        }
        requests.insert(key.clone(), Some(tx));
        Ok((Self(key), rx))
    }
}

impl Drop for ActiveHttpRequest {
    fn drop(&mut self) {
        if let Some(mut requests) = ACTIVE_HTTP.get().and_then(|requests| requests.lock().ok()) {
            requests.remove(&self.0);
        }
    }
}

#[tauri::command]
pub fn cancel_http_request(window: tauri::WebviewWindow, request_id: String) {
    if let Some(mut requests) = ACTIVE_HTTP.get().and_then(|requests| requests.lock().ok()) {
        if let Some(sender) = requests
            .get_mut(&(window.label().to_owned(), request_id))
            .and_then(Option::take)
        {
            let _ = sender.send(());
        }
    }
}

#[tauri::command]
pub async fn http_request(
    window: tauri::WebviewWindow,
    url: String,
    options: Option<HttpOptions>,
    request_id: Option<String>,
) -> Result<HttpResponsePayload, &'static str> {
    let request = perform_http_request(url, options.unwrap_or_default());
    if let Some(id) = request_id {
        let (_active, mut cancelled) =
            ActiveHttpRequest::register((window.label().to_owned(), id))?;
        tokio::select! {
            biased;
            _ = &mut cancelled => Err("cancelled"),
            result = request => result,
        }
    } else {
        request.await
    }
}

async fn perform_http_request(
    url: String,
    options: HttpOptions,
) -> Result<HttpResponsePayload, &'static str> {
    let method = parse_http_method(options.method.as_deref())?;
    let url = parse_http_url(&url)?;
    let client = cached_http_client(false)?;
    let mut headers = request_headers(options.headers);
    if options.form_data.is_some() {
        // 由 reqwest 生成与实际分隔符一致的 multipart Content-Type。
        headers.remove(CONTENT_TYPE);
    }
    let timeout = request_timeout(options.timeout, HTTP_TIMEOUT_MS, MAX_HTTP_TIMEOUT_MS);
    let mut request = client
        .request(method, url)
        .headers(headers)
        .timeout(timeout);

    if let Some(form_data) = options.form_data {
        use reqwest::multipart::{Form, Part};
        let mut form = Form::new();
        for (key, value) in form_data {
            if value.is_array() {
                let bytes: Vec<u8> = serde_json::from_value(value).map_err(|_| "invalid-body")?;
                form = form.part(key, Part::bytes(bytes));
            } else if let Some(value) = form_value(value)? {
                form = form.text(key, value);
            }
        }
        request = request.multipart(form);
    } else if let Some(form) = options.form {
        let mut fields = Vec::with_capacity(form.len());
        for (key, value) in form {
            if let Some(value) = form_value(value)? {
                fields.push((key, value));
            }
        }
        request = request.form(&fields);
    } else if let Some(bytes) = options.binary {
        request = request.body(bytes);
    } else if let Some(value) = options.body {
        request = match value {
            serde_json::Value::String(text) => request.body(text),
            value => request.json(&value),
        };
    }

    let mut resp = request.send().await.map_err(classify_http_error)?;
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

    let bytes = read_http_body(&mut resp, MAX_HTTP_RESPONSE_BYTES).await?;
    let (body, bytes) = if matches!(
        options.response_type.as_deref(),
        Some("arraybuffer" | "binary")
    ) {
        (String::new(), Some(bytes))
    } else {
        (
            decode_http_text(&bytes, res_headers.get("content-type").map(String::as_str)),
            None,
        )
    };

    Ok(HttpResponsePayload {
        status_code,
        headers: res_headers,
        body,
        bytes,
    })
}

async fn read_http_body(
    resp: &mut reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, &'static str> {
    if resp.content_length().is_some_and(|len| len > limit as u64) {
        return Err("response-too-large");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(classify_http_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err("response-too-large");
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn decode_http_text(bytes: &[u8], content_type: Option<&str>) -> String {
    let mime = content_type.and_then(|value| value.parse::<mime::Mime>().ok());
    let encoding = mime
        .as_ref()
        .and_then(|value| value.get_param(mime::CHARSET))
        .and_then(|charset| encoding_rs::Encoding::for_label(charset.as_str().as_bytes()))
        .unwrap_or(encoding_rs::UTF_8);
    encoding.decode(bytes).0.into_owned()
}

const MAX_RADIO_RESPONSE_BYTES: usize = 1024 * 1024;

fn is_qingting_playbills_url(url: &reqwest::Url) -> bool {
    let Some(id) = url
        .path()
        .strip_prefix("/v2/channels/")
        .and_then(|suffix| suffix.strip_suffix("/playbills"))
    else {
        return false;
    };
    if id.is_empty()
        || id.starts_with('0')
        || id.len() > 18
        || !id.bytes().all(|byte| byte.is_ascii_digit())
    {
        return false;
    }
    let mut params = url.query_pairs();
    let Some((key, days)) = params.next() else {
        return false;
    };
    if key != "day" || params.next().is_some() {
        return false;
    }
    let mut seen = [false; 7];
    let mut count = 0;
    for day in days.split(',') {
        let [digit @ b'1'..=b'7'] = day.as_bytes() else {
            return false;
        };
        let index = usize::from(*digit - b'1');
        if seen[index] {
            return false;
        }
        seen[index] = true;
        count += 1;
    }
    count <= 3
}

fn radio_api_url(value: &str) -> Option<reqwest::Url> {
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
        "rapi.qtfm.cn" => is_qingting_playbills_url(&url),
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

#[cfg(test)]
mod radio_tests {
    use super::radio_api_url;

    #[test]
    fn qingting_playbills_accept_only_the_public_schedule_endpoint() {
        let base = "https://rapi.qtfm.cn";
        assert!(radio_api_url(&format!("{base}/v2/channels/4804/playbills?day=5%2C6")).is_some());
        for path in [
            "/v2/channels/4804/playbills",
            "/v2/channels/4804/playbills?day=0,1",
            "/v2/channels/4804/playbills?day=1,1",
            "/v2/channels/4804/playbills?day=1,2,3,4",
            "/v2/channels/4804/playbills?day=5&other=1",
            "/v2/channels/4804/playbills?day=5#extra",
            "/v2/channels/04804/playbills?day=5",
            "/v2/channels/4804/playbills/extra?day=5",
            "/v2/channels/4804?day=5",
        ] {
            assert!(radio_api_url(&format!("{base}{path}")).is_none(), "{path}");
        }
        assert!(radio_api_url("https://other.qtfm.cn/v2/channels/4804/playbills?day=5").is_none());
    }
}

/// 电台接口只访问受控的目录、解析和节目单端点，不取音频，不跟随跳转。
#[tauri::command]
pub async fn radio_request(
    window: tauri::WebviewWindow,
    url: String,
    timeout_ms: u64,
) -> Result<HttpResponsePayload, String> {
    if window.label() != "main" {
        return Err("电台网络命令仅供主窗口使用".into());
    }
    let url = radio_api_url(&url).ok_or("不支持的电台接口")?;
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
        bytes: None,
    })
}

#[derive(Debug, Serialize)]
pub struct MediaProbePayload {
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    #[serde(rename = "contentType")]
    pub content_type: String,
}

/// 探测媒体地址是否可拉流：只读取响应头，不下载音频内容。
/// 用于音源可用性检测，避免 `http_request` 把整首音频读成文本。
#[tauri::command]
pub async fn probe_media_url(
    url: String,
    headers: Option<HashMap<String, String>>,
    timeout: Option<u64>,
) -> Result<MediaProbePayload, &'static str> {
    let url = parse_http_url(&url)?;
    let mut headers = request_headers(headers);
    headers.insert(
        reqwest::header::RANGE,
        HeaderValue::from_static("bytes=0-2047"),
    );
    let resp = cached_http_client(true)?
        .get(url)
        .headers(headers)
        .timeout(request_timeout(timeout, 12_000, 12_000))
        .send()
        .await
        .map_err(classify_http_error)?;
    let status_code = resp.status().as_u16();
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    // 只探测响应头：丢弃响应体，避免下载整段音频
    drop(resp);

    Ok(MediaProbePayload {
        status_code,
        content_type,
    })
}
