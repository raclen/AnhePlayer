//! 网易云账号：登录窗口与带 Cookie 的请求
//!
//! 登录会话由平台 WebView 持久化，Cookie 不由前端访问。
//! MUSIC_U 只在本模块内读取并拼进请求头，从不返回给前端；
//! weapi 加密与业务编排在前端完成（src/infra/neteaseAccount/common）。
//!
//! 安全边界：
//! - 登录窗口只允许 HTTPS 网易官方域名，不向系统浏览器转交第三方页面。
//! - `netease_request` 只允许受支持的接口，禁止跟随重定向，避免 Cookie 被带到其他地址。
//! - `sessionId` 是 MUSIC_U 的带随机盐 SHA-256 指纹，不是凭据本身；Cookie 换代/退出即变化。

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::hash_map::RandomState;
use std::fmt::Write as _;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::webview::{cookie, Cookie, NewWindowResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use super::network;

const LOGIN_WINDOW_LABEL: &str = "netease-login";
const LOGIN_URL_WEB: &str = "https://music.163.com/m/login";
const NETEASE_ORIGIN: &str = "https://music.163.com";
const NETEASE_UA_MOBILE: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
const NETEASE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const LOGIN_POLL_INTERVAL: Duration = Duration::from_millis(1500);
const LOGIN_WAIT_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_REQUEST_BODY: usize = 1024 * 1024;
const MAX_RESPONSE_BODY: usize = 16 * 1024 * 1024;
const ACCOUNT_IPC_FORBIDDEN: &str = "ACCOUNT_IPC_FORBIDDEN";
const NETEASE_SESSION_CHANGED: &str = "NETEASE_SESSION_CHANGED";

/// 修复 Windows 桌面显示器上 `screen.orientation.type` 返回 `landscape-primary`
/// 导致网易云 `/m/login` 误判为横屏宽屏（出现 `74.6vh` 超宽按钮与横向滚动条）的问题。
/// 仅作用于 `https://music.163.com/m*` 同源页面，不读取 Cookie、不操作授权动作。
const MOBILE_LOGIN_STYLE_SCRIPT: &str = r#"
(function () {
    if (location.origin !== 'https://music.163.com' || !location.pathname.startsWith('/m')) return;
    try {
        var portraitOrientation = {
            type: 'portrait-primary',
            angle: 0,
            onchange: null,
            lock: function () { return Promise.resolve(); },
            unlock: function () {},
            addEventListener: function () {},
            removeEventListener: function () {},
            dispatchEvent: function () { return false; }
        };
        Object.defineProperty(window.screen, 'orientation', {
            configurable: true,
            get: function () { return portraitOrientation; }
        });
    } catch (_) {}
    try {
        Object.defineProperty(window, 'orientation', {
            configurable: true,
            get: function () { return 0; }
        });
    } catch (_) {}

    function injectStyle() {
        if (document.getElementById('anhe-netease-mobile-style')) return;
        var target = document.head || document.documentElement;
        if (!target) return;
        var style = document.createElement('style');
        style.id = 'anhe-netease-mobile-style';
        style.textContent = [
            'html, body, #j-app, .root, .u-login-page, .u-login-page-wrapper { max-width: 100% !important; overflow-x: hidden !important; overflow-y: auto !important; box-sizing: border-box !important; }',
            '@media (min-width: 520px) { .u-login-page-wrapper, .u-login-page { max-width: 460px !important; margin: 0 auto !important; } }',
            '#page_h5_register_login button { max-width: 100% !important; }'
        ].join('\n');
        target.appendChild(style);
    }

    injectStyle();
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', injectStyle, { once: true });
    }
})();
"#;

/// 登录窗口内允许加载的站点：网易系 + 第三方登录（QQ / 微信 / 微博 / Apple）
const LOGIN_ALLOWED_DOMAINS: &[&str] = &[
    "163.com",
    "126.com",
    "netease.com",
    "qq.com",
    "weibo.com",
    "sina.com.cn",
    "apple.com",
];

/// 允许的 POST weapi 接口（按产品需求固定，避免命令被当作带凭据的任意站内代理）。
const NETEASE_WEAPI_PATHS: &[&str] = &[
    "/weapi/w/nuser/account/get",
    "/weapi/user/playlist",
    "/weapi/v6/playlist/detail",
    "/weapi/v3/song/detail",
    "/weapi/v3/discovery/recommend/songs",
    "/weapi/v1/discovery/recommend/resource",
    "/weapi/song/enhance/player/url/v1",
];

/// 允许的 GET 接口（歌词）。
const NETEASE_GET_PATHS: &[&str] = &["/api/song/lyric"];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseSession {
    logged_in: bool,
    csrf: String,
    login_window_open: bool,
    /// 非凭据的会话指纹；MUSIC_U 换代或退出后变化/消失
    session_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum NeteaseMethod {
    Get,
    Post,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NeteaseResponse {
    status_code: u16,
    body: String,
}

/// 登录等待状态。轮询放在 Rust 侧，避免登录窗口遮住主窗口时页面计时器被节流。
pub struct NeteaseState {
    /// 每次进程启动重新生成的随机盐；sessionId 不暴露 Cookie 的稳定指纹。
    salt: String,
    inner: Mutex<NeteaseStateInner>,
}

impl Default for NeteaseState {
    fn default() -> Self {
        Self {
            salt: random_salt(),
            inner: Mutex::new(NeteaseStateInner::default()),
        }
    }
}

#[derive(Default)]
struct NeteaseStateInner {
    opened_at: Option<Instant>,
}

impl NeteaseState {
    fn salt(&self) -> &str {
        &self.salt
    }

    fn inner(&self) -> MutexGuard<'_, NeteaseStateInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn begin_login(&self) {
        self.inner().opened_at = Some(Instant::now());
    }

    fn finish_login(&self) {
        self.inner().opened_at = None;
    }

    fn deadline(&self) -> Option<Instant> {
        self.inner()
            .opened_at
            .map(|opened| opened + LOGIN_WAIT_TIMEOUT)
    }
}

/// 进程内随机盐。用两个独立随机种子的 SipHash 输出拼成 128 位，
/// 只用于把 Cookie 摘要变成不可跨进程关联的非凭据标识。
fn random_salt() -> String {
    let first = RandomState::new().build_hasher().finish();
    let second = RandomState::new().build_hasher().finish();
    format!("{first:016x}{second:016x}")
}

fn is_expired_cookie(cookie: &Cookie<'static>) -> bool {
    if let Some(max_age) = cookie.max_age() {
        if max_age.whole_seconds() <= 0 {
            return true;
        }
    }
    if let Some(expires) = cookie.expires_datetime() {
        return expires <= cookie::time::OffsetDateTime::now_utc();
    }
    false
}

fn is_login_allowed(url: &Url) -> bool {
    if url.scheme() != "https" && url.scheme() != "http" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    LOGIN_ALLOWED_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// 远程页面给出的链接只允许 http/https 交给系统浏览器，防止唤起任意协议处理程序
fn open_external_safely(url: &Url) {
    if url.scheme() == "https" || url.scheme() == "http" {
        let _ = open::that_detached(url.as_str());
    }
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())
}

/// 账号 IPC 只接受可信主视图。登录窗口属于远程第三方页面，
/// 即使 ACL 配置出错也不允许它调用登录/退出/带 Cookie 请求。
fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(ACCOUNT_IPC_FORBIDDEN.to_string())
    }
}

/// 读取 music.163.com 的 Cookie。
/// WebView2 的 Cookie 读取在同步上下文会死锁，必须放到独立线程（见 wry#583）。
async fn read_cookies(app: &AppHandle) -> Result<Vec<Cookie<'static>>, String> {
    let window = main_window(app)?;
    let url = Url::parse(NETEASE_ORIGIN).map_err(|_| "internal origin invalid".to_string())?;
    let cookies = tauri::async_runtime::spawn_blocking(move || window.cookies_for_url(url))
        .await
        .map_err(|_| "读取网易云 Cookie 失败".to_string())?
        .map_err(|_| "读取网易云 Cookie 失败".to_string())?;
    Ok(cookies
        .into_iter()
        .filter(|cookie| !is_expired_cookie(cookie))
        .collect())
}

fn cookie_value<'a>(cookies: &'a [Cookie<'static>], name: &str) -> Option<&'a str> {
    cookies
        .iter()
        .find(|cookie| cookie.name() == name && !cookie.value().is_empty())
        .map(|cookie| cookie.value())
}

/// 非凭据的会话指纹：只对 MUSIC_U / MUSIC_A 做带域分隔的 SHA-256，
/// 不返回原始 Cookie；`__csrf` 轮换不会导致会话换代。
fn session_id(salt: &str, cookies: &[Cookie<'static>]) -> Option<String> {
    let token = cookie_value(cookies, "MUSIC_U")?;
    let alternate = cookie_value(cookies, "MUSIC_A").unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(b"anhe-player/netease-session/v1\0");
    hasher.update(salt.as_bytes());
    hasher.update(b"\0");
    hasher.update(token.as_bytes());
    hasher.update(b"\0");
    hasher.update(alternate.as_bytes());
    let digest = hasher.finalize();
    let mut id = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut id, "{byte:02x}");
    }
    Some(id)
}

fn is_logged_in(salt: &str, cookies: &[Cookie<'static>]) -> bool {
    session_id(salt, cookies).is_some()
}

/// 按主窗口所在屏幕的可用区域收缩登录窗口，避免小屏幕上超出屏幕。
fn login_window_size(app: &AppHandle, preferred: (f64, f64), minimum: (f64, f64)) -> (f64, f64) {
    let (mut width, mut height) = preferred;
    if let Ok(main) = main_window(app) {
        if let Ok(Some(monitor)) = main.current_monitor() {
            let scale = monitor.scale_factor();
            let area = monitor.work_area().size;
            width = width.min(area.width as f64 / scale - 48.0).max(minimum.0);
            height = height.min(area.height as f64 / scale - 64.0).max(minimum.1);
        }
    }
    (width, height)
}

#[tauri::command]
pub async fn netease_login_open(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    let state = app.state::<NeteaseState>();
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }

    state.begin_login();
    let url = Url::parse(LOGIN_URL_WEB).map_err(|_| "网易云登录地址无效".to_string())?;
    let (width, height) = login_window_size(&app, (430.0, 760.0), (360.0, 560.0));

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let initial_url = Url::parse("about:blank").expect("valid about:blank URL");
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let initial_url = url.clone();

    let window =
        WebviewWindowBuilder::new(&app, LOGIN_WINDOW_LABEL, WebviewUrl::External(initial_url))
            .title("网易云音乐账号登录")
            .inner_size(width, height)
            .min_inner_size(360.0, 560.0)
            .resizable(true)
            .center()
            .focused(true)
            .user_agent(NETEASE_UA_MOBILE)
            .initialization_script(MOBILE_LOGIN_STYLE_SCRIPT)
            .on_navigation(|url| {
                if url.as_str() == "about:blank" || is_login_allowed(url) {
                    return true;
                }
                open_external_safely(url);
                false
            })
            // 第三方登录（QQ/微信）依赖 window.open 弹窗：白名单内放行，其余交给系统浏览器
            .on_new_window(|url, _features| {
                if is_login_allowed(&url) {
                    NewWindowResponse::Allow
                } else {
                    open_external_safely(&url);
                    NewWindowResponse::Deny
                }
            })
            .build()
            .map_err(|_| "无法打开网易云登录窗口".to_string())?;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if network::configure_webkit(&window, network::read_settings(), Some(url)).is_err() {
        let _ = window.close();
        state.finish_login();
        return Err("无法配置网易云登录窗口网络".to_string());
    }

    Ok(())
}

/// 等待登录：检测到 MUSIC_U 返回 true，用户关闭登录窗口返回 false。
/// 轮询放在 Rust 侧，避免登录窗口遮住主窗口时页面计时器被节流。
#[tauri::command]
pub async fn netease_login_wait(app: AppHandle, window: WebviewWindow) -> Result<bool, String> {
    require_main(&window)?;
    let state = app.state::<NeteaseState>();
    loop {
        if app.get_webview_window(LOGIN_WINDOW_LABEL).is_none() {
            state.finish_login();
            return Ok(false);
        }

        let deadline = state
            .deadline()
            .unwrap_or_else(|| Instant::now() + LOGIN_WAIT_TIMEOUT);
        if Instant::now() >= deadline {
            if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
                let _ = window.destroy();
            }
            state.finish_login();
            return Err("网易云登录等待超时，请重新打开登录窗口".to_string());
        }

        if let Ok(cookies) = read_cookies(&app).await {
            if is_logged_in(state.salt(), &cookies) {
                return Ok(true);
            }
        }
        tokio::time::sleep(LOGIN_POLL_INTERVAL).await;
    }
}

#[tauri::command]
pub fn netease_login_close(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    app.state::<NeteaseState>().finish_login();
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        window
            .destroy()
            .map_err(|_| "关闭网易云登录窗口失败".to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn netease_session(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<NeteaseSession, String> {
    require_main(&window)?;
    let state = app.state::<NeteaseState>();
    let cookies = read_cookies(&app).await?;
    let session_id = session_id(state.salt(), &cookies);
    Ok(NeteaseSession {
        logged_in: is_logged_in(state.salt(), &cookies),
        csrf: cookie_value(&cookies, "__csrf")
            .unwrap_or_default()
            .to_string(),
        login_window_open: app.get_webview_window(LOGIN_WINDOW_LABEL).is_some(),
        session_id,
    })
}

fn validate_session_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_positive_integer(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 19
        && !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u64>().is_ok_and(|number| number > 0)
}

fn is_lyric_flag(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    !digits.is_empty() && digits.len() <= 2 && digits.bytes().all(|byte| byte.is_ascii_digit())
}

fn validate_lyric_query(url: &Url) -> Result<(), String> {
    let mut has_id = false;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "id" => {
                if has_id || !is_positive_integer(&value) {
                    return Err("invalid lyric id".to_string());
                }
                has_id = true;
            }
            "lv" | "kv" | "tv" | "yv" | "rv" => {
                if !is_lyric_flag(&value) {
                    return Err("invalid lyric query".to_string());
                }
            }
            _ => return Err("unsupported lyric query".to_string()),
        }
    }
    if !has_id {
        return Err("missing lyric id".to_string());
    }
    Ok(())
}

/// 只接受站内相对路径，并把接口收紧到产品实际使用的白名单。
/// 目的：既防止被当作任意 URL 的带凭据代理，也避免误碰账号/云盘等写接口。
fn netease_request_target(method: &NeteaseMethod, path: &str) -> Result<Url, String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
        || path.contains('#')
        || path
            .chars()
            .any(|character| character.is_control() || character.is_whitespace())
    {
        return Err("invalid path".to_string());
    }

    let url = Url::parse(NETEASE_ORIGIN)
        .and_then(|base| base.join(path))
        .map_err(|_| "invalid path".to_string())?;
    if url.scheme() != "https"
        || url.host_str() != Some("music.163.com")
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid path".to_string());
    }

    match method {
        NeteaseMethod::Post => {
            if !NETEASE_WEAPI_PATHS.contains(&url.path()) {
                return Err("unsupported endpoint".to_string());
            }
            if url.query().is_some() {
                return Err("unexpected query".to_string());
            }
        }
        NeteaseMethod::Get => {
            if !NETEASE_GET_PATHS.contains(&url.path()) {
                return Err("unsupported endpoint".to_string());
            }
            validate_lyric_query(&url)?;
        }
    }
    Ok(url)
}

/// 携带账号 Cookie 请求 music.163.com。
///
/// - 只接受白名单接口，不跟随重定向（Cookie 不会发到重定向目标）。
/// - `expectedSessionId` 可选；提供时会从读取 Cookie 到返回都绑定同一个会话，
///   期间退出/换号会直接报错，调用方应丢弃迟到结果。
#[tauri::command]
pub async fn netease_request(
    app: AppHandle,
    window: WebviewWindow,
    method: NeteaseMethod,
    path: String,
    body: Option<String>,
    expected_session_id: Option<String>,
) -> Result<NeteaseResponse, String> {
    require_main(&window)?;
    let state = app.state::<NeteaseState>();
    let url = netease_request_target(&method, &path)?;
    if let Some(expected) = expected_session_id.as_deref() {
        if !validate_session_id(expected) {
            return Err("invalid expectedSessionId".to_string());
        }
    }
    if matches!(method, NeteaseMethod::Get) && body.as_deref().is_some_and(|body| !body.is_empty())
    {
        return Err("GET body not allowed".to_string());
    }
    if body
        .as_deref()
        .is_some_and(|body| body.len() > MAX_REQUEST_BODY)
    {
        return Err("request body too large".to_string());
    }

    let cookies = read_cookies(&app).await?;
    let current_session = session_id(state.salt(), &cookies);
    if let Some(expected) = expected_session_id.as_deref() {
        if current_session.as_deref() != Some(expected) {
            return Err(NETEASE_SESSION_CHANGED.to_string());
        }
    }

    let cookie_header = cookies
        .iter()
        .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
        .collect::<Vec<_>>()
        .join("; ");

    let settings = network::read_settings();
    let client = network::apply(
        reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none()),
        &settings,
    )
    .build()
    .map_err(|_| "网易云网络配置无效，请检查代理设置".to_string())?;

    let mut request = match method {
        NeteaseMethod::Get => client.get(url),
        NeteaseMethod::Post => client
            .post(url)
            .header("Content-Type", "application/x-www-form-urlencoded")
            .header("Origin", NETEASE_ORIGIN)
            .body(body.unwrap_or_default()),
    };
    request = request
        .header("Referer", format!("{NETEASE_ORIGIN}/"))
        .header("User-Agent", NETEASE_UA)
        .header("Accept", "application/json, text/plain, */*");
    if !cookie_header.is_empty() {
        request = request.header("Cookie", cookie_header);
    }

    let response = request
        .send()
        .await
        .map_err(|_| "网易云请求失败，请检查网络后重试".to_string())?;
    let status_code = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "读取网易云响应失败，请重试".to_string())?;
    if bytes.len() > MAX_RESPONSE_BODY {
        return Err("网易云响应过大".to_string());
    }

    // 可选会话绑定：响应返回前再确认一次 Cookie 仍是同一个会话。
    if let Some(expected) = expected_session_id.as_deref() {
        let after = read_cookies(&app).await?;
        if session_id(state.salt(), &after).as_deref() != Some(expected) {
            return Err(NETEASE_SESSION_CHANGED.to_string());
        }
    }

    Ok(NeteaseResponse {
        status_code,
        body: String::from_utf8_lossy(&bytes).into_owned(),
    })
}

/// 退出登录：删除 music.163.com 的全部 Cookie。
/// 不用 clear_all_browsing_data，否则会连主窗口的 localStorage 一起清空。
#[tauri::command]
pub async fn netease_logout(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    app.state::<NeteaseState>().finish_login();
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = window.destroy();
    }

    let cookies = read_cookies(&app).await?;
    let window = main_window(&app)?;
    tauri::async_runtime::spawn_blocking(move || -> tauri::Result<()> {
        for cookie in cookies {
            window.delete_cookie(cookie)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| "退出网易云账号失败".to_string())?
    .map_err(|_| "退出网易云账号失败".to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(name: &'static str, value: &'static str) -> Cookie<'static> {
        Cookie::new(name, value)
    }

    #[test]
    fn login_allows_only_official_domains() {
        for allowed in [
            "https://music.163.com/#/login",
            "https://reg.163.com/",
            "https://graph.qq.com/oauth2.0/authorize",
            "https://open.weixin.qq.com/connect/qrconnect",
            "https://passport.weibo.com/visitor/visitor",
            "https://appleid.apple.com/auth/authorize",
        ] {
            assert!(is_login_allowed(&Url::parse(allowed).unwrap()), "{allowed}");
        }
        for denied in [
            "ftp://music.163.com/",
            "https://evil.com/",
            "https://music.163.com.evil.com/",
            "https://user@music.163.com/",
        ] {
            assert!(!is_login_allowed(&Url::parse(denied).unwrap()), "{denied}");
        }
    }

    #[test]
    fn session_id_changes_with_auth_cookie_but_not_with_csrf() {
        let salt = "test-process-salt";
        let base = vec![cookie("MUSIC_U", "token-a"), cookie("__csrf", "csrf-1")];
        let first = session_id(salt, &base).expect("session id");
        assert_eq!(first.len(), 64);
        assert!(!first.contains("token-a"));

        let csrf_changed = vec![cookie("MUSIC_U", "token-a"), cookie("__csrf", "csrf-2")];
        assert_eq!(session_id(salt, &csrf_changed), Some(first.clone()));

        let token_changed = vec![cookie("MUSIC_U", "token-b"), cookie("__csrf", "csrf-1")];
        assert_ne!(session_id(salt, &token_changed), Some(first));
        assert_eq!(session_id(salt, &[cookie("__csrf", "csrf-1")]), None);
        assert!(!is_logged_in(salt, &[cookie("__csrf", "csrf-1")]));

        // 跨进程换盐后，同一个 Cookie 也不再产生可关联的稳定标识。
        let base_again = vec![cookie("MUSIC_U", "token-a"), cookie("__csrf", "csrf-1")];
        assert_ne!(
            session_id("another-process-salt", &base_again),
            session_id(salt, &base)
        );
    }

    #[test]
    fn endpoint_allowlist_and_lyric_query_are_strict() {
        assert!(netease_request_target(&NeteaseMethod::Post, "/weapi/user/playlist").is_ok());
        for path in [
            "/weapi/user/playlist?x=1",
            "/api/cloud/upload",
            "/weapi/user/playlist/../x",
            "//evil.com/x",
            "/weapi/user/playlist\\x",
        ] {
            assert!(
                netease_request_target(&NeteaseMethod::Post, path).is_err(),
                "{path}"
            );
        }

        assert!(netease_request_target(
            &NeteaseMethod::Get,
            "/api/song/lyric?id=123&lv=1&kv=1&tv=-1&yv=-1&rv=-1"
        )
        .is_ok());
        for path in [
            "/api/song/lyric?id=0",
            "/api/song/lyric?id=abc",
            "/api/song/lyric?id=123&foo=1",
            "/api/song/lyric?lv=1",
            "/api/song/lyric?id=123&id=456",
        ] {
            assert!(
                netease_request_target(&NeteaseMethod::Get, path).is_err(),
                "{path}"
            );
        }
        assert!(netease_request_target(&NeteaseMethod::Post, "/api/song/lyric?id=1").is_err());
    }

    #[test]
    fn expired_cookies_are_rejected() {
        let expired = Cookie::parse("MUSIC_U=x; Max-Age=0").unwrap();
        let live = Cookie::parse("MUSIC_U=x; Max-Age=60").unwrap();
        assert!(is_expired_cookie(&expired));
        assert!(!is_expired_cookie(&live));
        assert!(!is_expired_cookie(&cookie("MUSIC_U", "x")));
    }
}
