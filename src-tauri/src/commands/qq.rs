//! QQ 音乐账号：官方 y.qq.com 网页授权、Cookie 读取与私有接口
//!
//! 会话只保存在本应用的原生登录 WebView 里；不读取系统浏览器/外部应用的 Cookie，
//! 不使用 APK 密钥，也不把 Cookie、g_tk 或上游响应正文写进日志。
//! 只请求 y.qq.com / c.y.qq.com / u.y.qq.com 的固定接口，禁止重定向。
//!
//! 账号 IPC 只接受可信主视图；登录窗口属于远程第三方页面，不能调用这些命令。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::hash::{BuildHasher, Hasher};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::webview::{cookie, Cookie, NewWindowResponse};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::watch;

use super::network;

const LOGIN_WINDOW_LABEL: &str = "qq-login";
const LOGIN_URL: &str = "https://y.qq.com/n/ryqq_v2/profile/";
const LOGIN_CALLBACK_SCRIPT: &str = include_str!("qq_login_callback.js");
const LOGIN_VERIFYING_TITLE: &str = "QQ 音乐 · 正在验证登录";
const QQ_ORIGIN: &str = "https://y.qq.com";
const QQ_MUSICU: &str = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const QQ_SELF_PROFILE: &str = "https://c.y.qq.com/rsc/fcgi-bin/fcg_get_profile_homepage.fcg";
const QQ_FAV_PLAYLISTS: &str = "https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg";
const QQ_CREATED_PLAYLISTS: &str = "https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss";
/// 官方个人中心与 Android `widePage` 对齐：桌面宽屏 + 桌面 UA。
const QQ_LOGIN_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
/// 私有接口沿用 Android `QqAccountApi` 的移动 UA。
const QQ_API_UA: &str = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(18);
const PROFILE_VERIFY_TIMEOUT: Duration = Duration::from_secs(16);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const LOGIN_POLL_INTERVAL: Duration = Duration::from_millis(1500);
const LOGIN_WAIT_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const LOGIN_CALLBACK_TIMEOUT: Duration = Duration::from_secs(30);
const LOGIN_BASELINE_TIMEOUT: Duration = Duration::from_secs(6);
const LOGIN_PROFILE_ATTEMPTS: u8 = 3;
const LOGIN_TOTAL_PROFILE_ATTEMPTS: usize = 12;
const QQ_LOGIN_TIMEOUT: &str = "QQ_LOGIN_TIMEOUT";
const QQ_LOGIN_CALLBACK_FAILED: &str = "QQ_LOGIN_CALLBACK_FAILED";
const PAGE_SIZE: usize = 30;
const MAX_OFFSET: i64 = 100_000;
const MAX_RESPONSE_BODY: usize = 4_000_000;
const ACCOUNT_IPC_FORBIDDEN: &str = "ACCOUNT_IPC_FORBIDDEN";
const QQ_SESSION_CHANGED: &str = "QQ_SESSION_CHANGED";

// 只读取应用 WebView 中这些官方地址各自可见的会话，不合并不同地址的 Cookie。
const QQ_MUSIC_COOKIE_URLS: &[&str] = &[
    "https://y.qq.com/",
    LOGIN_URL,
    "https://y.qq.com/portal/wx_redirect.html",
    "https://c.y.qq.com/",
    "https://c6.y.qq.com/",
    "https://u.y.qq.com/",
    "https://u6.y.qq.com/",
];
const QQ_MUSIC_KEY_NAMES: &[&str] = &["qqmusic_key", "qm_keyst"];

/// 只发送/删除 QQ 音乐授权需要的 Cookie，不碰同一浏览器会话里的其他 QQ 服务。
const AUTH_COOKIES: &[&str] = &[
    "qqmusic_key",
    "qm_keyst",
    "qqmusic_uin",
    "uin",
    "p_uin",
    "wxuin",
    "wxopenid",
    "wxunionid",
    "login_type",
    "tmeLoginType",
    "music_ignore_pskey",
];

/// 退出登录时额外清理的关联授权 Cookie，避免换号/重登时串号或残留旧状态。
const LOGOUT_EXTRA_COOKIES: &[&str] = &[
    "skey",
    "p_skey",
    "lskey",
    "p_lskey",
    "wxrefresh_token",
    "lqm_keyst",
    "lwxuin",
    "psrf_qqaccess_token",
    "psrf_qqopenid",
    "psrf_qqrefresh_token",
    "psrf_qqunionid",
];

/// 登录窗口允许的官方域名族（HTTPS，包含官网、QQ 互联、ptlogin2 回调、微信扫码与腾讯验证码）。
const LOGIN_ALLOWED_DOMAINS: &[&str] = &[
    "y.qq.com",
    "graph.qq.com",
    "ptlogin2.qq.com",
    "weixin.qq.com",
    "captcha.qq.com",
    "accounts.qq.com",
    "connect.qq.com",
    "aq.qq.com",
    "ti.qq.com",
    "wx.qq.com",
    "qzone.qq.com",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QqProfile {
    user_id: String,
    nickname: String,
    avatar_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct QqSong {
    pub id: String,
    pub platform: &'static str,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork: Option<String>,
    pub duration: Option<u32>,
    #[serde(rename = "songmid")]
    pub songmid: Option<String>,
    #[serde(rename = "songId")]
    pub song_id: Option<i64>,
    #[serde(rename = "media_mid")]
    pub media_mid: Option<String>,
    #[serde(rename = "strMediaMid")]
    pub str_media_mid: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QqPlaylist {
    pub id: String,
    pub name: String,
    pub creator: String,
    pub song_count: Option<i64>,
    pub artwork: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QqPlaylistsPage {
    pub items: Vec<QqPlaylist>,
    pub next_offset: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QqPlaylistSongsPage {
    pub title: String,
    pub songs: Vec<QqSong>,
    pub next_offset: Option<i64>,
}

/// 前端歌单 id 可能从 JSON 里以字符串或数字传入；两种都接受，最终按正整数校验。
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum IdParam {
    String(String),
    Number(i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QqError {
    Expired,
    Unavailable,
    Invalid,
    IdentityMismatch,
}

impl QqError {
    fn message(self) -> &'static str {
        match self {
            Self::Expired => "QQ 音乐登录已失效，请重新登录",
            Self::Unavailable => "QQ 音乐请求失败，请检查网络后重试",
            Self::Invalid => "QQ 音乐接口响应异常，请稍后重试",
            Self::IdentityMismatch => "QQ 音乐当前账号与本次登录不一致，请重新登录",
        }
    }
}

struct QqAuth {
    header: String,
    key: String,
    uid: String,
    login_type: u8,
    source_index: usize,
}

impl QqAuth {
    /// 仅用于进程内缓存匹配的带盐指纹，不返回给前端。
    fn fingerprint(&self, salt: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(b"anhe-player/qq-session/v2\0");
        hasher.update(salt.as_bytes());
        hasher.update(b"\0");
        hasher.update(self.uid.as_bytes());
        hasher.update(b"\0");
        hasher.update([self.login_type]);
        hasher.update(b"\0");
        hasher.update(self.header.as_bytes());
        let digest = hasher.finalize();
        let mut id = String::with_capacity(64);
        for byte in digest {
            let _ = write!(&mut id, "{byte:02x}");
        }
        id
    }
}

pub struct QqState {
    salt: String,
    inner: Mutex<QqStateInner>,
}

impl Default for QqState {
    fn default() -> Self {
        Self {
            salt: random_salt(),
            inner: Mutex::new(QqStateInner::default()),
        }
    }
}

#[derive(Default)]
struct QqStateInner {
    cached: Option<CachedProfile>,
    login: Option<LoginAttempt>,
    session_generation: u64,
    signing_out: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoginPhase {
    AwaitingUser(Instant),
    Verifying(Instant),
    Closed,
}

#[derive(Clone)]
struct LoginAttempt {
    phase: watch::Sender<LoginPhase>,
    previous_keys: Option<HashSet<String>>,
}

fn mark_login_callback(login: &watch::Sender<LoginPhase>) {
    // 回调、标题和刷新都可能重复到达；只有第一次能缩短本次窗口的截止时间。
    login.send_if_modified(|phase| match *phase {
        LoginPhase::AwaitingUser(deadline) => {
            *phase = LoginPhase::Verifying(deadline.min(Instant::now() + LOGIN_CALLBACK_TIMEOUT));
            true
        }
        _ => false,
    });
}

#[derive(Clone)]
struct CachedProfile {
    fingerprint: String,
    profile: QqProfile,
    source_index: usize,
    login_type: u8,
    accounts_by_scope: Vec<ScopedAccount>,
    verified: bool,
}

impl QqState {
    fn salt(&self) -> &str {
        &self.salt
    }

    fn guard(&self) -> MutexGuard<'_, QqStateInner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn begin_login(&self) -> Option<watch::Sender<LoginPhase>> {
        let mut inner = self.guard();
        if inner.signing_out {
            return None;
        }
        let login = watch::Sender::new(LoginPhase::AwaitingUser(
            Instant::now() + LOGIN_WAIT_TIMEOUT,
        ));
        let attempt = LoginAttempt {
            phase: login.clone(),
            previous_keys: None,
        };
        if let Some(previous) = inner.login.replace(attempt) {
            previous.phase.send_replace(LoginPhase::Closed);
        }
        Some(login)
    }

    fn set_login_baseline(&self, phase: &watch::Sender<LoginPhase>, keys: HashSet<String>) -> bool {
        let mut inner = self.guard();
        let Some(attempt) = inner
            .login
            .as_mut()
            .filter(|attempt| attempt.phase.same_channel(phase))
        else {
            return false;
        };
        attempt.previous_keys = Some(keys);
        true
    }

    fn cancel_attempt(&self, phase: &watch::Sender<LoginPhase>) {
        let mut inner = self.guard();
        if inner
            .login
            .as_ref()
            .is_some_and(|attempt| attempt.phase.same_channel(phase))
        {
            inner.login = None;
            phase.send_replace(LoginPhase::Closed);
        }
    }

    fn finish_login(&self) {
        if let Some(login) = self.guard().login.take() {
            login.phase.send_replace(LoginPhase::Closed);
        }
    }

    fn session_snapshot(&self) -> Result<(u64, Option<CachedProfile>), String> {
        let inner = self.guard();
        if inner.signing_out {
            return Err(QQ_SESSION_CHANGED.to_string());
        }
        Ok((inner.session_generation, inner.cached.clone()))
    }

    fn replace_cached(&self, generation: u64, next: CachedProfile) -> bool {
        let mut inner = self.guard();
        if inner.signing_out || inner.session_generation != generation {
            return false;
        }
        inner.set_cached(Some(next));
        true
    }

    fn invalidate_cached(&self, generation: u64) {
        let mut inner = self.guard();
        if inner.session_generation == generation {
            if let Some(cached) = inner.cached.as_mut().filter(|cached| cached.verified) {
                // 保留已选择的账号用于隔离其他作用域的旧会话，不再使用失效资料。
                cached.verified = false;
                inner.session_generation = inner.session_generation.wrapping_add(1);
            }
        }
    }

    fn begin_logout(&self) -> Option<QqLogoutGuard<'_>> {
        let mut inner = self.guard();
        if inner.signing_out {
            return None;
        }
        inner.signing_out = true;
        inner.set_cached(None);
        if let Some(login) = inner.login.take() {
            login.phase.send_replace(LoginPhase::Closed);
        }
        Some(QqLogoutGuard(self))
    }
}

impl QqStateInner {
    fn set_cached(&mut self, next: Option<CachedProfile>) {
        self.session_generation = self.session_generation.wrapping_add(1);
        self.cached = next;
    }
}

struct QqLogoutGuard<'a>(&'a QqState);

impl Drop for QqLogoutGuard<'_> {
    fn drop(&mut self) {
        self.0.guard().signing_out = false;
    }
}

fn random_salt() -> String {
    let first = RandomState::new().build_hasher().finish();
    let second = RandomState::new().build_hasher().finish();
    format!("{first:016x}{second:016x}")
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())
}

fn require_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(ACCOUNT_IPC_FORBIDDEN.to_string())
    }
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

/// 登录窗口与主窗口共享应用的 WebView 数据目录，不读取外部浏览器。
///
/// 不逐地址调用 `cookies_for_url`：macOS（WKWebView）只返回域与地址精确相等的 Cookie，
/// 读不到 `Domain=qq.com` 这类父域会话，而 QQ 音乐的 `qqmusic_key` 恰好写在父域上，
/// 于是登录成功后仍被判为未登录。这里改为读取完整集合并按 RFC 6265 自行匹配域与路径。
async fn read_cookie_scopes(
    app: &AppHandle,
    include_logout_domain: bool,
) -> Result<Vec<Vec<Cookie<'static>>>, String> {
    let window = main_window(app)?;
    let urls: Vec<Url> = QQ_MUSIC_COOKIE_URLS
        .iter()
        .copied()
        .chain(include_logout_domain.then_some("https://qq.com/"))
        .map(|origin| Url::parse(origin).map_err(|_| "internal origin invalid".to_string()))
        .collect::<Result<_, _>>()?;
    tauri::async_runtime::spawn_blocking(move || {
        let all = window
            .cookies()
            .map_err(|_| "读取 QQ 音乐会话失败".to_string())?;
        Ok(urls
            .into_iter()
            .map(|url| scope_cookies(&all, &url))
            .collect())
    })
    .await
    .map_err(|_| "读取 QQ 音乐会话失败".to_string())?
}

/// 某个官方地址可见的 Cookie：域与路径按 RFC 6265 匹配，具体的音乐域优先于父域。
fn scope_cookies(all: &[Cookie<'static>], url: &Url) -> Vec<Cookie<'static>> {
    let host = url.host_str().unwrap_or_default();
    let path = url.path();
    let mut cookies: Vec<Cookie<'static>> = all
        .iter()
        .filter(|cookie| !is_expired_cookie(cookie))
        .filter(|cookie| {
            cookie
                .domain()
                .is_some_and(|domain| domain_matches(host, domain))
        })
        .filter(|cookie| path_matches(path, cookie.path().unwrap_or("/")))
        .cloned()
        .collect();
    cookies.sort_by_key(|cookie| cookie_domain_priority(cookie.domain()));
    cookies
}

/// RFC 6265 §5.1.3：Cookie 域等于主机名，或主机名是它的子域。
fn domain_matches(host: &str, cookie_domain: &str) -> bool {
    let host = host.trim_matches('.').to_ascii_lowercase();
    let domain = cookie_domain.trim_matches('.').to_ascii_lowercase();
    if host.is_empty() || domain.is_empty() {
        return false;
    }
    host == domain
        || (host.len() > domain.len()
            && host.ends_with(&domain)
            && host.as_bytes()[host.len() - domain.len() - 1] == b'.')
}

/// RFC 6265 §5.1.4：请求路径等于 Cookie 路径，或以其为前缀且后接 `/`。
fn path_matches(request_path: &str, cookie_path: &str) -> bool {
    if cookie_path.is_empty() || cookie_path == "/" {
        return true;
    }
    let request_path = if request_path.is_empty() {
        "/"
    } else {
        request_path
    };
    request_path == cookie_path
        || (request_path.starts_with(cookie_path)
            && (cookie_path.ends_with('/')
                || request_path.as_bytes().get(cookie_path.len()) == Some(&b'/')))
}

fn cookie_domain_priority(domain: Option<&str>) -> u8 {
    let domain = domain
        .unwrap_or_default()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    if domain == "y.qq.com" || domain.ends_with(".y.qq.com") {
        0
    } else if domain == "qq.com" {
        1
    } else {
        2
    }
}

/// QQ 数字 UID：兼容网页 Cookie 里常见的 `o123...` 前缀和多余前导零。
fn qq_uid(raw: &str) -> Option<String> {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix('o')
        .or_else(|| raw.strip_prefix('O'))
        .unwrap_or(raw);
    let raw = raw.trim_start_matches('0');
    if (5..=19).contains(&raw.len()) && raw.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(raw.to_string())
    } else {
        None
    }
}

fn is_positive_uid(value: &str) -> bool {
    (5..=19).contains(&value.len())
        && !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_safe_mid(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn auth_from_cookies(cookies: &[Cookie<'static>]) -> Option<QqAuth> {
    let mut values = std::collections::HashMap::new();
    for cookie in cookies {
        let name = cookie.name();
        if AUTH_COOKIES.contains(&name) && !cookie.value().is_empty() {
            values
                .entry(name.to_string())
                .or_insert_with(|| cookie.value().to_string());
        }
    }

    let key = values
        .get("qqmusic_key")
        .or_else(|| values.get("qm_keyst"))?;
    if key.len() > 8192 {
        return None;
    }
    // 网页 Cookie `login_type` 与账号接口 `tmeLoginType` 的 QQ / 微信取值恰好相反：
    // tmeLoginType: 1 = 微信, 2 = QQ；网页 login_type: 1 = QQ, 2 = 微信。
    let login_type = match values.get("tmeLoginType").map(String::as_str) {
        Some("1") => 1,
        Some("2") => 2,
        _ => match values.get("login_type").map(String::as_str) {
            Some("1") => 2,
            Some("2") => 1,
            _ if values.contains_key("wxuin") && !values.contains_key("qqmusic_uin") => 1,
            _ => 2,
        },
    };
    let candidates: &[&str] = if login_type == 1 {
        &["wxuin", "uin", "qqmusic_uin", "p_uin"]
    } else {
        &["qqmusic_uin", "uin", "p_uin"]
    };
    let uid = candidates
        .iter()
        .find_map(|name| values.get(*name).and_then(|raw| qq_uid(raw)))?;
    let header = AUTH_COOKIES
        .iter()
        .filter_map(|name| {
            if *name == "qqmusic_key" {
                Some(format!("{name}={key}"))
            } else {
                values.get(*name).map(|value| format!("{name}={value}"))
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    Some(QqAuth {
        header,
        key: key.clone(),
        uid,
        login_type,
        source_index: 0,
    })
}

fn login_key_baseline(scopes: &[Vec<Cookie<'static>>]) -> HashSet<String> {
    // 即便已有 Cookie 缺 UID 或登录方式，也不能在补齐后当成新授权。
    scopes
        .iter()
        .flatten()
        .filter(|cookie| QQ_MUSIC_KEY_NAMES.contains(&cookie.name()))
        .map(Cookie::value)
        .filter(|value| !value.is_empty() && value.len() <= 8192)
        .map(str::to_owned)
        .collect()
}

fn scoped_auth_candidates(scopes: &[Vec<Cookie<'static>>]) -> Vec<QqAuth> {
    scopes
        .iter()
        .enumerate()
        .filter_map(|(source_index, cookies)| {
            let mut auth = auth_from_cookies(cookies)?;
            auth.source_index = source_index;
            Some(auth)
        })
        .collect()
}

fn is_same_account(a: &QqAuth, b: &QqAuth) -> bool {
    a.uid == b.uid && a.login_type == b.login_type
}

#[derive(Clone)]
struct ScopedAccount {
    source_index: usize,
    uid: String,
    login_type: u8,
}

fn snapshot_accounts(candidates: &[QqAuth]) -> Vec<ScopedAccount> {
    candidates
        .iter()
        .map(|auth| ScopedAccount {
            source_index: auth.source_index,
            uid: auth.uid.clone(),
            login_type: auth.login_type,
        })
        .collect()
}

fn is_known_account_at_scope(auth: &QqAuth, known: &[ScopedAccount]) -> bool {
    known.iter().any(|account| {
        account.source_index == auth.source_index
            && account.uid == auth.uid
            && account.login_type == auth.login_type
    })
}

fn verified_candidate_is_current(
    candidate: &QqAuth,
    before: &[ScopedAccount],
    after: &[QqAuth],
) -> bool {
    after
        .iter()
        .any(|auth| auth.source_index == candidate.source_index && auth.header == candidate.header)
        && !after.iter().any(|auth| {
            !is_same_account(auth, candidate) && !is_known_account_at_scope(auth, before)
        })
}

fn preferred_auth_index(
    candidates: &[QqAuth],
    verified: Option<&CachedProfile>,
    salt: &str,
) -> Option<usize> {
    let Some(verified) = verified else {
        return (!candidates.is_empty()).then_some(0);
    };
    let same_account = |auth: &QqAuth| {
        auth.uid == verified.profile.user_id && auth.login_type == verified.login_type
    };
    let same_snapshot = |auth: &QqAuth| auth.fingerprint(salt) == verified.fingerprint;
    // 不让已知的旧账号顶替失效会话；其他作用域新出现的账号仍需重新验证。
    candidates
        .iter()
        .position(|auth| {
            !same_account(auth) && !is_known_account_at_scope(auth, &verified.accounts_by_scope)
        })
        .or_else(|| {
            candidates
                .iter()
                .position(|auth| auth.source_index == verified.source_index && same_snapshot(auth))
        })
        .or_else(|| candidates.iter().position(same_snapshot))
        .or_else(|| candidates.iter().position(same_account))
}

fn next_login_candidate<'a>(
    candidates: &'a [QqAuth],
    previous_keys: &HashSet<String>,
    tried: &HashMap<String, u8>,
    salt: &str,
) -> Option<(&'a QqAuth, String)> {
    candidates
        .iter()
        .filter(|auth| !previous_keys.contains(&auth.key))
        .map(|auth| (auth, auth.fingerprint(salt)))
        .filter_map(|(auth, fingerprint)| {
            let count = tried.get(&fingerprint).copied().unwrap_or(0);
            (count < LOGIN_PROFILE_ATTEMPTS).then_some((count, auth, fingerprint))
        })
        .min_by_key(|(count, _, _)| *count)
        .map(|(_, auth, fingerprint)| (auth, fingerprint))
}

fn web_gtk(key: &str) -> i64 {
    let mut hash: i32 = 5381;
    for byte in key.bytes() {
        hash = hash.wrapping_mul(33).wrapping_add(byte as i32);
    }
    i64::from(hash & i32::MAX)
}

fn normalize_qq_media_url(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let normalized = if let Some(rest) = raw.strip_prefix("//") {
        format!("https://{rest}")
    } else if let Some(rest) = raw.strip_prefix("http://") {
        format!("https://{rest}")
    } else if raw.starts_with("https://") {
        raw.to_string()
    } else {
        return None;
    };
    let url = Url::parse(&normalized).ok()?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return None;
    }
    if url.port_or_known_default() != Some(443) {
        return None;
    }
    let host = url.host_str()?.trim_end_matches('.').to_ascii_lowercase();
    let allowed = ["qq.com", "gtimg.cn", "qlogo.cn"]
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")));
    allowed.then_some(url.to_string())
}

fn is_login_allowed(url: &Url) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port_or_known_default() != Some(443) {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    LOGIN_ALLOWED_DOMAINS
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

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

fn text_value(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) => {
            let text = text.trim();
            (!text.is_empty()).then(|| text.to_string())
        }
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(flag) => Some(flag.to_string()),
        _ => None,
    }
}

fn text_opt(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| text_value(value.get(*key)))
}

fn text_of(value: &Value, keys: &[&str]) -> String {
    text_opt(value, keys).unwrap_or_default()
}

fn json_i64(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64().or_else(|| {
            number
                .as_f64()
                .filter(|value| value.is_finite())
                .map(|value| value as i64)
        }),
        Value::String(text) => text.trim().parse::<i64>().ok(),
        Value::Bool(flag) => Some(if *flag { 1 } else { 0 }),
        _ => None,
    }
}

fn artist_names(value: Option<&Value>) -> String {
    let names: Vec<String> = match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                if let Some(text) = item.as_str() {
                    return (!text.trim().is_empty()).then(|| text.trim().to_string());
                }
                text_opt(item, &["name", "title"])
            })
            .collect(),
        Some(Value::String(text)) => (!text.trim().is_empty())
            .then(|| text.trim().to_string())
            .into_iter()
            .collect(),
        Some(Value::Object(_)) => text_opt(value.unwrap(), &["name", "title"])
            .into_iter()
            .collect(),
        _ => Vec::new(),
    };
    if names.is_empty() {
        "未知歌手".to_string()
    } else {
        names.join(" / ")
    }
}

fn map_song(raw: &Value) -> Option<QqSong> {
    let song = raw
        .get("track")
        .filter(|value| value.is_object())
        .unwrap_or(raw);
    let title = text_of(song, &["name", "title", "songname"]);
    if title.is_empty() {
        return None;
    }

    let songmid = text_opt(song, &["mid", "songmid", "songMid"]).filter(|value| is_safe_mid(value));
    let song_id = json_i64(
        song.get("id")
            .or_else(|| song.get("songid"))
            .or_else(|| song.get("songId")),
    )
    .filter(|value| *value > 0);
    let id = songmid
        .clone()
        .or_else(|| song_id.map(|value| value.to_string()))?;

    let album_value = song.get("album");
    let album = text_opt(song, &["albumname", "albumName"])
        .or_else(|| album_value.map(|album| text_of(album, &["name", "title"])))
        .unwrap_or_default();
    let album_mid = album_value
        .and_then(|album| text_opt(album, &["mid", "albumMid"]))
        .or_else(|| text_opt(song, &["albummid"]))
        .filter(|value| is_safe_mid(value));
    let artwork = album_mid
        .map(|mid| format!("https://y.gtimg.cn/music/photo_new/T002R300x300M000{mid}.jpg"));
    let duration = json_i64(song.get("interval").or_else(|| song.get("duration")))
        .and_then(|value| u32::try_from(value).ok())
        .filter(|value| *value > 0);
    let media_mid = text_opt(song, &["strMediaMid", "media_mid", "mediaMid"])
        .or_else(|| {
            song.get("file")
                .and_then(|file| text_opt(file, &["media_mid", "mediaMid"]))
        })
        .filter(|value| is_safe_mid(value));

    Some(QqSong {
        id,
        platform: "tx",
        title,
        artist: artist_names(song.get("singer").or_else(|| song.get("singers"))),
        album,
        artwork,
        duration,
        songmid,
        song_id,
        media_mid: media_mid.clone(),
        str_media_mid: media_mid,
    })
}

fn map_track_list(data: &Value, field: &str) -> Result<Vec<QqSong>, QqError> {
    let rows = data
        .get(field)
        .and_then(Value::as_array)
        .ok_or(QqError::Invalid)?;
    let mut seen = HashSet::new();
    let songs: Vec<QqSong> = rows
        .iter()
        .filter_map(map_song)
        .filter(|song| seen.insert(song.id.clone()))
        .collect();
    if songs.is_empty() && !rows.is_empty() {
        return Err(QqError::Invalid);
    }
    Ok(songs)
}

fn own_profile_creator(root: &Value) -> Result<&Value, QqError> {
    // 只接受明确的业务码，不能把布尔值或小数当作登录成功。
    match text_of(root, &["code"]).as_str() {
        "0" => (),
        "1000" => return Err(QqError::Expired),
        _ => return Err(QqError::Invalid),
    }
    let creator = root
        .get("data")
        .and_then(|data| data.get("creator"))
        .filter(|creator| creator.is_object())
        .ok_or(QqError::Invalid)?;
    if !matches!(text_of(creator, &["ishost"]).as_str(), "1" | "true") {
        return Err(QqError::IdentityMismatch);
    }
    Ok(creator)
}

fn matches_numeric_uid(creator: &Value, expected: &str) -> Result<bool, QqError> {
    let mut matched = false;
    for field in ["uin", "uin_web"] {
        if let Some(uid) = qq_uid(&text_of(creator, &[field])) {
            if uid != expected {
                return Err(QqError::IdentityMismatch);
            }
            matched = true;
        }
    }
    Ok(matched)
}

fn profile_identity_marker(creator: &Value) -> Option<&str> {
    let marker = creator.get("encrypt_uin")?.as_str()?;
    ((4..=256).contains(&marker.len()) && marker.bytes().all(|byte| byte.is_ascii_graphic()))
        .then_some(marker)
}

fn map_playlists(
    data: &Value,
    collected: bool,
    offset: i64,
    nickname: &str,
) -> Result<QqPlaylistsPage, QqError> {
    let field = if collected { "cdlist" } else { "disslist" };
    let rows = data
        .get(field)
        .and_then(Value::as_array)
        .ok_or(QqError::Invalid)?;
    let total = json_i64(
        data.get(if collected { "totaldiss" } else { "totoal" })
            .or_else(|| data.get("total")),
    );
    if rows.is_empty() && total.is_some_and(|total| offset < total) {
        return Err(QqError::Invalid);
    }

    let consumed = rows.len().min(PAGE_SIZE);
    let mut seen = HashSet::new();
    let items: Vec<QqPlaylist> = rows
        .iter()
        .take(consumed)
        .filter_map(|row| {
            let id = json_i64(row.get("dissid").or_else(|| row.get("tid")))?;
            if id <= 0 || !seen.insert(id) {
                return None;
            }
            let name = text_of(row, &["dissname", "diss_name", "title", "name"]);
            let name = if name.is_empty() {
                "未命名歌单".to_string()
            } else {
                name
            };
            let mut creator = text_of(
                row.get("creator").unwrap_or(&Value::Null),
                &["name", "nick"],
            );
            if creator.is_empty() {
                creator = text_of(row, &["nickname"]);
            }
            if creator.is_empty() && !collected {
                creator = nickname.to_string();
            }
            let song_count = json_i64(
                row.get("songnum")
                    .or_else(|| row.get("song_cnt"))
                    .or_else(|| row.get("song_num")),
            )
            .filter(|value| *value >= 0);
            let artwork = text_opt(row, &["imgurl", "logo", "diss_cover", "pic"])
                .and_then(|url| normalize_qq_media_url(&url));
            Some(QqPlaylist {
                id: id.to_string(),
                name,
                creator,
                song_count,
                artwork,
            })
        })
        .collect();

    let next = offset + consumed as i64;
    let more = match total {
        Some(total) => next < total,
        None => {
            if collected {
                rows.len() >= PAGE_SIZE
            } else {
                rows.len() > PAGE_SIZE
            }
        }
    };
    Ok(QqPlaylistsPage {
        items,
        next_offset: (consumed > 0 && more).then_some(next),
    })
}

fn map_playlist_page(
    data: &Value,
    playlist_id: i64,
    offset: i64,
) -> Result<QqPlaylistSongsPage, QqError> {
    if let Some(code) = data.get("code") {
        check_code_value(code)?;
    }
    let info = data.get("dirinfo");
    if let Some(reported) = info.and_then(|info| {
        json_i64(
            info.get("id")
                .or_else(|| info.get("disstid"))
                .or_else(|| info.get("tid")),
        )
    }) {
        if reported != playlist_id {
            return Err(QqError::Invalid);
        }
    }

    let songs = map_track_list(data, "songlist")?;
    let total = json_i64(data.get("total_song_num"))
        .or_else(|| info.and_then(|info| json_i64(info.get("songnum"))));
    let has_more = match data.get("hasmore") {
        Some(Value::Bool(flag)) => Some(*flag),
        Some(Value::Number(number)) => Some(number.as_i64().unwrap_or(0) != 0),
        Some(Value::String(text)) => match text.as_str() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        },
        _ => None,
    };
    let next = offset + songs.len() as i64;
    let more = has_more.unwrap_or_else(|| {
        total
            .map(|total| next < total)
            .unwrap_or(songs.len() >= PAGE_SIZE)
    });
    if songs.is_empty() && more {
        return Err(QqError::Invalid);
    }
    Ok(QqPlaylistSongsPage {
        title: info
            .map(|info| text_of(info, &["title", "dissname"]))
            .unwrap_or_default(),
        songs,
        next_offset: more.then_some(next),
    })
}

fn check_code_value(value: &Value) -> Result<(), QqError> {
    match json_i64(Some(value)) {
        Some(0) => Ok(()),
        Some(1000) => Err(QqError::Expired),
        _ => Err(QqError::Invalid),
    }
}

fn check_code(root: &Value) -> Result<(), QqError> {
    check_code_value(root.get("code").unwrap_or(&Value::Null))
}

fn musicu_data(root: Value) -> Result<Value, QqError> {
    check_code(&root)?;
    let request = root
        .get("req_0")
        .and_then(Value::as_object)
        .ok_or(QqError::Invalid)?;
    if let Some(code) = request.get("code") {
        check_code_value(code)?;
    }
    request.get("data").cloned().ok_or(QqError::Invalid)
}

fn data_object(root: Value) -> Result<Value, QqError> {
    check_code(&root)?;
    root.get("data")
        .cloned()
        .filter(Value::is_object)
        .ok_or(QqError::Invalid)
}

fn qq_client() -> Result<reqwest::Client, QqError> {
    let settings = network::read_settings();
    network::apply(
        reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none()),
        &settings,
    )
    .build()
    .map_err(|_| QqError::Unavailable)
}

async fn read_json_response(response: reqwest::Response) -> Result<Value, QqError> {
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
        return Err(QqError::Expired);
    }
    if status.is_server_error() || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err(QqError::Unavailable);
    }
    if !status.is_success() {
        return Err(QqError::Invalid);
    }
    let bytes = response.bytes().await.map_err(|_| QqError::Unavailable)?;
    if bytes.len() > MAX_RESPONSE_BODY {
        return Err(QqError::Invalid);
    }
    serde_json::from_slice(&bytes).map_err(|_| QqError::Invalid)
}

async fn post_json(auth: &QqAuth, url: &str, body: &Value) -> Result<Value, QqError> {
    let client = qq_client()?;
    let response = client
        .post(url)
        .header("Content-Type", "application/json; charset=UTF-8")
        .header("Cookie", auth.header.as_str())
        .header("Referer", format!("{QQ_ORIGIN}/"))
        .header("Origin", QQ_ORIGIN)
        .header("User-Agent", QQ_API_UA)
        .header("Accept", "application/json")
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .body(body.to_string())
        .send()
        .await
        .map_err(|_| QqError::Unavailable)?;
    read_json_response(response).await
}

async fn get_json(auth: &QqAuth, url: Url, user_agent: &'static str) -> Result<Value, QqError> {
    let client = qq_client()?;
    let response = client
        .get(url)
        .header("Cookie", auth.header.as_str())
        .header("Referer", format!("{QQ_ORIGIN}/"))
        .header("Origin", QQ_ORIGIN)
        .header("User-Agent", user_agent)
        .header("Accept", "application/json")
        .header("Accept-Language", "zh-CN,zh;q=0.9")
        .send()
        .await
        .map_err(|_| QqError::Unavailable)?;
    read_json_response(response).await
}

async fn fetch_musicu(
    auth: &QqAuth,
    module: &str,
    method: &str,
    param: Value,
) -> Result<Value, QqError> {
    let g_tk = web_gtk(&auth.key);
    let body = json!({
        "comm": {
            "ct": 24,
            "cv": 0,
            "uin": auth.uid.as_str(),
            "tmeLoginType": auth.login_type,
            "g_tk": g_tk,
            "g_tk_new_20200303": g_tk,
            "format": "json",
            "platform": "yqq.json"
        },
        "req_0": {
            "module": module,
            "method": method,
            "param": param
        }
    });
    let root = post_json(auth, QQ_MUSICU, &body).await?;
    musicu_data(root)
}

fn profile_url(auth: &QqAuth, lookup_candidate: bool) -> Result<Url, QqError> {
    let csrf = web_gtk(&auth.key).to_string();
    let mut url = Url::parse(QQ_SELF_PROFILE).map_err(|_| QqError::Invalid)?;
    url.query_pairs_mut()
        .append_pair("format", "json")
        .append_pair("cid", "205360838")
        .append_pair("ct", "24")
        .append_pair("userid", if lookup_candidate { &auth.uid } else { "0" })
        .append_pair("reqfrom", "1")
        .append_pair("reqtype", "0")
        .append_pair("hostUin", "0")
        .append_pair("needNewCode", "0")
        .append_pair("g_tk", &csrf)
        .append_pair("g_tk_new_20200303", &csrf);
    Ok(url)
}

async fn verify_profile<F: std::future::Future<Output = Result<Value, QqError>>>(
    auth: &QqAuth,
    mut fetch: impl FnMut(Url) -> F,
) -> Result<QqProfile, QqError> {
    // 第一跳只问官网当前登录者，不传候选 UID；公开资料不能作为登录证明。
    let root = fetch(profile_url(auth, false)?).await?;
    let own = own_profile_creator(&root)?;
    if !matches_numeric_uid(own, &auth.uid)? {
        // 官网可能隐藏数字 UIN（返回 0）。用同一已授权会话核对服务端标识，不比昵称或头像。
        let marker = profile_identity_marker(own).ok_or(QqError::Invalid)?;
        let lookup_root = fetch(profile_url(auth, true)?).await?;
        let lookup = own_profile_creator(&lookup_root)?;
        matches_numeric_uid(lookup, &auth.uid)?;
        if profile_identity_marker(lookup) != Some(marker) {
            return Err(QqError::IdentityMismatch);
        }
    }
    Ok(QqProfile {
        user_id: auth.uid.clone(),
        nickname: text_of(own, &["nick", "nickname"]),
        avatar_url: text_opt(own, &["headpic"]).and_then(|url| normalize_qq_media_url(&url)),
    })
}

async fn fetch_profile(auth: &QqAuth) -> Result<QqProfile, QqError> {
    tokio::time::timeout(
        PROFILE_VERIFY_TIMEOUT,
        verify_profile(auth, |url| get_json(auth, url, QQ_LOGIN_UA)),
    )
    .await
    .map_err(|_| QqError::Unavailable)?
}

async fn restore_profile<'a, F: std::future::Future<Output = Result<QqProfile, QqError>>>(
    candidates: &'a [QqAuth],
    preferred: &'a QqAuth,
    cold_start: bool,
    mut fetch: impl FnMut(&'a QqAuth) -> F,
) -> Result<Option<(&'a QqAuth, QqProfile)>, QqError> {
    let mut seen = HashSet::new();
    let mut invalid_response = false;
    // 冷启动时首个地址可能只有失效的旧会话。已有账号时，不能因校验失败回退到别的账号。
    for auth in std::iter::once(preferred).chain(candidates) {
        if (!cold_start && !is_same_account(auth, preferred)) || !seen.insert(auth.header.as_str())
        {
            continue;
        }
        match fetch(auth).await {
            Ok(profile) => return Ok(Some((auth, profile))),
            Err(QqError::Expired | QqError::IdentityMismatch) => (),
            Err(QqError::Invalid) => invalid_response = true,
            Err(QqError::Unavailable) => return Err(QqError::Unavailable),
        }
    }
    if invalid_response {
        Err(QqError::Invalid)
    } else {
        Ok(None)
    }
}

async fn read_auth_candidates(app: &AppHandle) -> Result<Vec<QqAuth>, String> {
    Ok(scoped_auth_candidates(
        &read_cookie_scopes(app, false).await?,
    ))
}

async fn read_auth(app: &AppHandle) -> Result<Option<QqAuth>, String> {
    let state = app.state::<QqState>();
    let candidates = read_auth_candidates(app).await?;
    let (_, cached) = state.session_snapshot()?;
    let index = preferred_auth_index(&candidates, cached.as_ref(), state.salt());
    Ok(index.and_then(|index| candidates.into_iter().nth(index)))
}

fn normalize_expected(value: Option<String>) -> Result<Option<String>, String> {
    match value {
        Some(value) if value.trim().is_empty() => Ok(None),
        Some(value) => {
            let value = value.trim().to_string();
            if !is_positive_uid(&value) {
                return Err("invalid expectedUserId".to_string());
            }
            Ok(Some(value))
        }
        None => Ok(None),
    }
}

async fn require_auth(app: &AppHandle, expected: Option<&str>) -> Result<QqAuth, String> {
    let auth = read_auth(app)
        .await?
        .ok_or_else(|| QQ_SESSION_CHANGED.to_string())?;
    if let Some(expected) = expected {
        if auth.uid != expected {
            return Err(QQ_SESSION_CHANGED.to_string());
        }
    }
    Ok(auth)
}

fn private_error(error: QqError) -> String {
    match error {
        QqError::Expired | QqError::IdentityMismatch => QQ_SESSION_CHANGED.to_string(),
        other => other.message().to_string(),
    }
}

/// 请求前后比较完整认证指纹；同一 UID 换凭据也必须丢弃旧响应。
async fn ensure_auth_unchanged(app: &AppHandle, expected_fingerprint: &str) -> Result<(), String> {
    let state = app.state::<QqState>();
    let Some(auth) = read_auth(app).await? else {
        return Err(QQ_SESSION_CHANGED.to_string());
    };
    if auth.fingerprint(state.salt()) != expected_fingerprint {
        return Err(QQ_SESSION_CHANGED.to_string());
    }
    Ok(())
}

async fn complete_profile(
    app: &AppHandle,
    auth: &QqAuth,
    profile: QqProfile,
    before: &[ScopedAccount],
) -> Result<Option<CachedProfile>, String> {
    let after = read_auth_candidates(app).await?;
    Ok(
        verified_candidate_is_current(auth, before, &after).then(|| CachedProfile {
            fingerprint: auth.fingerprint(app.state::<QqState>().salt()),
            profile,
            source_index: auth.source_index,
            login_type: auth.login_type,
            accounts_by_scope: snapshot_accounts(&after),
            verified: true,
        }),
    )
}

async fn profile_for_session(app: &AppHandle, auth: &QqAuth) -> Result<QqProfile, String> {
    let state = app.state::<QqState>();
    let fingerprint = auth.fingerprint(state.salt());
    let (generation, cached) = state.session_snapshot()?;
    if let Some(cached) = cached
        .as_ref()
        .filter(|cached| cached.verified && cached.fingerprint == fingerprint)
    {
        return Ok(cached.profile.clone());
    }
    let candidates = read_auth_candidates(app).await?;
    if !preferred_auth_index(&candidates, cached.as_ref(), state.salt())
        .is_some_and(|index| candidates[index].fingerprint(state.salt()) == fingerprint)
    {
        return Err(QQ_SESSION_CHANGED.to_string());
    }
    let profile = fetch_profile(auth).await.map_err(private_error)?;
    let Some(verified) =
        complete_profile(app, auth, profile.clone(), &snapshot_accounts(&candidates)).await?
    else {
        return Err(QQ_SESSION_CHANGED.to_string());
    };
    if !state.replace_cached(generation, verified) {
        return Err(QQ_SESSION_CHANGED.to_string());
    }
    Ok(profile)
}

fn parse_playlist_id(value: IdParam) -> Result<i64, String> {
    let text = match value {
        IdParam::String(value) => value.trim().to_string(),
        IdParam::Number(value) => value.to_string(),
    };
    let id = text
        .parse::<i64>()
        .map_err(|_| "invalid playlistId".to_string())?;
    if id <= 0 || id > 9_999_999_999_999 {
        return Err("invalid playlistId".to_string());
    }
    Ok(id)
}

#[tauri::command]
pub async fn qq_login_open(
    app: AppHandle,
    window: WebviewWindow,
    focus_existing: Option<bool>,
) -> Result<(), String> {
    require_main(&window)?;
    let state = app.state::<QqState>();
    if let Some(login) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        let _ = login.show();
        let _ = login.set_focus();
        return Ok(());
    }
    // 重复点击只能唤回已有窗口，不能在初次构建期间或关窗后另起一次授权。
    if focus_existing.unwrap_or(false) {
        return Ok(());
    }

    let url = Url::parse(LOGIN_URL).map_err(|_| "QQ 音乐登录地址无效".to_string())?;
    let (width, height) = login_window_size(&app, (1000.0, 720.0), (720.0, 520.0));
    let Some(attempt) = state.begin_login() else {
        return Ok(());
    };
    let baseline =
        tokio::time::timeout(LOGIN_BASELINE_TIMEOUT, read_cookie_scopes(&app, false)).await;
    let Ok(Ok(scopes)) = baseline else {
        state.cancel_attempt(&attempt);
        return Err("读取 QQ 音乐登录前的会话失败，请重试".to_string());
    };
    if !state.set_login_baseline(&attempt, login_key_baseline(&scopes)) {
        return Ok(());
    }
    let navigation = attempt.clone();
    let title = attempt.clone();

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let initial_url = Url::parse("about:blank").expect("valid about:blank URL");
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let initial_url = url.clone();

    let login = match WebviewWindowBuilder::new(
        &app,
        LOGIN_WINDOW_LABEL,
        WebviewUrl::External(initial_url),
    )
    .title("QQ 音乐账号登录")
    .inner_size(width, height)
    .min_inner_size(720.0, 520.0)
    .resizable(true)
    .center()
    .focused(true)
    .user_agent(QQ_LOGIN_UA)
    .initialization_script(LOGIN_CALLBACK_SCRIPT)
    .on_navigation(move |url| {
        if url.as_str() == "about:blank" {
            return true;
        }
        if !is_login_allowed(url) {
            return false;
        }
        if url.host_str() == Some("y.qq.com") && url.path() == "/portal/wx_redirect.html" {
            mark_login_callback(&navigation);
        }
        true
    })
    .on_document_title_changed(move |_, value| {
        // 官网页面的无敏感信息进度提示只缩短等待，实际身份仍由服务端资料验证。
        if value == LOGIN_VERIFYING_TITLE {
            mark_login_callback(&title);
        }
    })
    .on_new_window(|url, _features| {
        if is_login_allowed(&url) {
            NewWindowResponse::Allow
        } else {
            NewWindowResponse::Deny
        }
    })
    .build()
    {
        Ok(login) => login,
        Err(_) => {
            state.cancel_attempt(&attempt);
            return Err("无法打开 QQ 音乐登录窗口".to_string());
        }
    };

    let window_closed = attempt.clone();
    login.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            window_closed.send_replace(LoginPhase::Closed);
        }
    });

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if network::configure_webkit(&login, network::read_settings(), Some(url)).is_err() {
        let _ = login.close();
        state.cancel_attempt(&attempt);
        return Err("无法配置 QQ 音乐登录窗口网络".to_string());
    }

    Ok(())
}

// 关窗、重新打开和回调均能打断正在等待 Cookie / 网络的任务。每个窗口独享通道，旧窗口
// 的销毁或超时不能结束下一次授权。无论网页是否继续刷新，都不会重置截止时间。
async fn wait_for_login<T, F: std::future::Future<Output = Result<T, String>>>(
    mut phase: watch::Receiver<LoginPhase>,
    mut verify: impl FnMut() -> F,
) -> Result<Option<T>, String> {
    loop {
        let (deadline, timeout) = match *phase.borrow_and_update() {
            LoginPhase::AwaitingUser(until) => (until, QQ_LOGIN_TIMEOUT),
            LoginPhase::Verifying(until) => (until, QQ_LOGIN_CALLBACK_FAILED),
            LoginPhase::Closed => return Ok(None),
        };
        if Instant::now() >= deadline {
            return Err(timeout.to_string());
        }
        tokio::select! {
            biased;
            // 回调后立即读最新会话；关闭窗口时取消当前验证，不重放官方回调。
            changed = phase.changed() => if changed.is_err() { return Ok(None); },
            _ = tokio::time::sleep_until(deadline.into()) => return Err(timeout.to_string()),
            result = verify() => return result.map(Some),
        }
    }
}

/// 只有服务器确认了当前 Cookie 对应的身份，才能结束等待并广播已登录。
#[tauri::command]
pub async fn qq_login_wait(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<QqProfile>, String> {
    require_main(&window)?;
    let state = app.state::<QqState>();
    let Some(LoginAttempt {
        phase,
        previous_keys: Some(previous_keys),
    }) = state.guard().login.clone()
    else {
        return Ok(None);
    };
    let verified = wait_for_login(phase.subscribe(), || {
        poll_login_profile(&app, &previous_keys)
    })
    .await;
    let mut inner = state.guard();
    if !inner
        .login
        .as_ref()
        .is_some_and(|current| current.phase.same_channel(&phase))
        || *phase.borrow() == LoginPhase::Closed
    {
        return Ok(None);
    }
    Ok(verified?.map(|cached| {
        let profile = cached.profile.clone();
        inner.set_cached(Some(cached));
        profile
    }))
}

async fn poll_login_profile(
    app: &AppHandle,
    previous_keys: &HashSet<String>,
) -> Result<CachedProfile, String> {
    let state = app.state::<QqState>();
    let mut failures = 0_u8;
    let mut tried = HashMap::new();
    let mut attempts = 0;
    let mut observed = None;
    loop {
        let candidates = read_auth_candidates(app).await?;
        let next = next_login_candidate(&candidates, previous_keys, &tried, state.salt());
        if let Some((auth, fingerprint)) = next {
            // 回调会分次写入字段；同一快照连续两轮出现才请求，不隐藏官方网页。
            if observed.as_ref() == Some(&fingerprint) {
                attempts += 1;
                *tried.entry(fingerprint.clone()).or_insert(0) += 1;
                let before = snapshot_accounts(&candidates);
                match fetch_profile(auth).await {
                    Ok(profile) => {
                        failures = 0;
                        if let Some(verified) =
                            complete_profile(app, auth, profile, &before).await?
                        {
                            return Ok(verified);
                        }
                    }
                    Err(error) => {
                        log::debug!("[qq-account] profile_verification: {error:?}");
                        failures = if error == QqError::Unavailable {
                            failures + 1
                        } else {
                            0
                        };
                        if failures >= 3 {
                            return Err(QqError::Unavailable.message().to_string());
                        }
                    }
                }
                if attempts >= LOGIN_TOTAL_PROFILE_ATTEMPTS {
                    return Err(QQ_LOGIN_CALLBACK_FAILED.to_string());
                }
            }
            observed = Some(fingerprint);
        } else {
            observed = None;
        }
        tokio::time::sleep(LOGIN_POLL_INTERVAL).await;
    }
}

#[tauri::command]
pub async fn qq_login_close(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    app.state::<QqState>().finish_login();
    close_login_window(&app).await
}

async fn close_login_window(app: &AppHandle) -> Result<(), String> {
    if let Some(login) = app.get_webview_window(LOGIN_WINDOW_LABEL) {
        login
            .destroy()
            .map_err(|_| "关闭 QQ 音乐登录窗口失败".to_string())?;
        // destroy 只是向事件循环派发关闭；等窗口注销，避免立即重试时唤回正在销毁的窗口。
        tokio::time::timeout(Duration::from_secs(1), async {
            while app.get_webview_window(LOGIN_WINDOW_LABEL).is_some() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .map_err(|_| "关闭 QQ 音乐登录窗口超时".to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn qq_session(
    app: AppHandle,
    window: WebviewWindow,
    force: Option<bool>,
) -> Result<Option<QqProfile>, String> {
    require_main(&window)?;
    let state = app.state::<QqState>();
    let (generation, cached) = state.session_snapshot()?;
    let candidates = read_auth_candidates(&app).await?;
    let Some(index) = preferred_auth_index(&candidates, cached.as_ref(), state.salt()) else {
        state.invalidate_cached(generation);
        return Ok(None);
    };
    let auth = &candidates[index];
    let fingerprint = auth.fingerprint(state.salt());
    if let Some(cached) = cached.as_ref().filter(|cached| {
        cached.verified && cached.fingerprint == fingerprint && !force.unwrap_or(false)
    }) {
        return Ok(Some(cached.profile.clone()));
    }
    let restored = tokio::time::timeout(
        PROFILE_VERIFY_TIMEOUT,
        restore_profile(&candidates, auth, cached.is_none(), fetch_profile),
    )
    .await
    .map_err(|_| QqError::Unavailable.message().to_string())?
    .map_err(|error| error.message().to_string())?;
    let Some((auth, profile)) = restored else {
        state.invalidate_cached(generation);
        return Ok(None);
    };
    let before = snapshot_accounts(&candidates);
    let Some(verified) = complete_profile(&app, auth, profile.clone(), &before).await? else {
        return Err(QQ_SESSION_CHANGED.to_string());
    };
    if !state.replace_cached(generation, verified) {
        return Err(QQ_SESSION_CHANGED.to_string());
    }
    Ok(Some(profile))
}

/// 退出登录：只删除 QQ 音乐授权 Cookie，同时关闭登录窗口；不影响网易云或其他平台。
#[tauri::command]
pub async fn qq_logout(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    require_main(&window)?;
    let state = app.state::<QqState>();
    let Some(_logout) = state.begin_logout() else {
        return Ok(());
    };
    close_login_window(&app).await?;

    let scopes = read_cookie_scopes(&app, true).await?;
    let window = main_window(&app)?;
    let auth_cookies = scopes.into_iter().flatten().filter(|cookie| {
        AUTH_COOKIES.iter().any(|name| *name == cookie.name())
            || LOGOUT_EXTRA_COOKIES
                .iter()
                .any(|name| *name == cookie.name())
    });
    tauri::async_runtime::spawn_blocking(move || -> tauri::Result<()> {
        for cookie in auth_cookies {
            window.delete_cookie(cookie)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| "退出 QQ 音乐账号失败".to_string())?
    .map_err(|_| "退出 QQ 音乐账号失败".to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn qq_recommendations(
    app: AppHandle,
    window: WebviewWindow,
    expected_user_id: Option<String>,
) -> Result<Vec<QqSong>, String> {
    require_main(&window)?;
    let expected = normalize_expected(expected_user_id)?;
    let auth = require_auth(&app, expected.as_deref()).await?;
    profile_for_session(&app, &auth).await?;
    let fingerprint = auth.fingerprint(app.state::<QqState>().salt());
    let data = fetch_musicu(
        &auth,
        "music.radioProxy.MbTrackRadioSvr",
        "get_radio_track",
        json!({
            "id": 99,
            "num": 20,
            "from": 0,
            "scene": 0,
            "song_ids": []
        }),
    )
    .await
    .map_err(private_error)?;
    let songs = map_track_list(&data, "tracks").map_err(private_error)?;
    ensure_auth_unchanged(&app, &fingerprint).await?;
    Ok(songs)
}

#[tauri::command]
pub async fn qq_playlists(
    app: AppHandle,
    window: WebviewWindow,
    collected: bool,
    offset: i64,
    expected_user_id: Option<String>,
) -> Result<QqPlaylistsPage, String> {
    require_main(&window)?;
    if !(0..=MAX_OFFSET).contains(&offset) {
        return Err("invalid offset".to_string());
    }
    let expected = normalize_expected(expected_user_id)?;
    let auth = require_auth(&app, expected.as_deref()).await?;
    let profile = profile_for_session(&app, &auth).await?;
    let fingerprint = auth.fingerprint(app.state::<QqState>().salt());

    let mut url = Url::parse(if collected {
        QQ_FAV_PLAYLISTS
    } else {
        QQ_CREATED_PLAYLISTS
    })
    .map_err(|_| "QQ 音乐歌单地址无效".to_string())?;
    {
        let g_tk = web_gtk(&auth.key).to_string();
        let mut query = url.query_pairs_mut();
        query.append_pair("format", "json");
        query.append_pair("outCharset", "utf-8");
        query.append_pair("g_tk", &g_tk);
        query.append_pair("g_tk_new_20200303", &g_tk);
        query.append_pair("sin", &offset.to_string());
        if collected {
            query.append_pair("ct", "20");
            query.append_pair("cid", "205360956");
            query.append_pair("userid", &auth.uid);
            query.append_pair("reqtype", "3");
            query.append_pair("ein", &(offset + PAGE_SIZE as i64 - 1).to_string());
        } else {
            query.append_pair("hostuin", &auth.uid);
            query.append_pair("size", &(PAGE_SIZE as i64 + 1).to_string());
        }
    }

    let root = get_json(&auth, url, QQ_API_UA)
        .await
        .map_err(private_error)?;
    let data = data_object(root).map_err(private_error)?;
    let page = map_playlists(&data, collected, offset, &profile.nickname).map_err(private_error)?;
    ensure_auth_unchanged(&app, &fingerprint).await?;
    Ok(page)
}

#[tauri::command]
pub async fn qq_playlist_songs(
    app: AppHandle,
    window: WebviewWindow,
    playlist_id: IdParam,
    offset: i64,
    expected_user_id: Option<String>,
) -> Result<QqPlaylistSongsPage, String> {
    require_main(&window)?;
    let playlist_id = parse_playlist_id(playlist_id)?;
    if !(0..=MAX_OFFSET).contains(&offset) {
        return Err("invalid offset".to_string());
    }
    let expected = normalize_expected(expected_user_id)?;
    let auth = require_auth(&app, expected.as_deref()).await?;
    profile_for_session(&app, &auth).await?;
    let fingerprint = auth.fingerprint(app.state::<QqState>().salt());
    let data = fetch_musicu(
        &auth,
        "music.srfDissInfo.aiDissInfo",
        "uniform_get_Dissinfo",
        json!({
            "disstid": playlist_id,
            "song_begin": offset,
            "song_num": PAGE_SIZE,
            "ctx": 1,
            "userinfo": 1,
            "tag": 1,
            "orderlist": 1
        }),
    )
    .await
    .map_err(private_error)?;
    let page = map_playlist_page(&data, playlist_id, offset).map_err(private_error)?;
    ensure_auth_unchanged(&app, &fingerprint).await?;
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cookie(name: &'static str, value: &'static str) -> Cookie<'static> {
        Cookie::new(name, value)
    }

    #[test]
    fn login_callback_never_extends_deadline_or_reopens_closed_attempt() {
        let deadline = Instant::now() + Duration::from_secs(1);
        let login = watch::Sender::new(LoginPhase::AwaitingUser(deadline));
        mark_login_callback(&login);
        assert_eq!(*login.borrow(), LoginPhase::Verifying(deadline));
        mark_login_callback(&login);
        assert_eq!(*login.borrow(), LoginPhase::Verifying(deadline));
        login.send_replace(LoginPhase::Closed);
        mark_login_callback(&login);
        assert_eq!(*login.borrow(), LoginPhase::Closed);
    }

    #[tokio::test]
    async fn login_wait_distinguishes_authorization_and_verification_timeouts() {
        let deadline = Instant::now();
        for (phase, code) in [
            (LoginPhase::AwaitingUser(deadline), QQ_LOGIN_TIMEOUT),
            (LoginPhase::Verifying(deadline), QQ_LOGIN_CALLBACK_FAILED),
        ] {
            let login = watch::Sender::new(phase);
            let expired = wait_for_login(login.subscribe(), || async { Ok(()) }).await;
            assert_eq!(expired, Err(code.to_string()));
        }
    }

    #[tokio::test]
    async fn login_callback_restarts_verification_and_window_close_cancels_it() {
        let login = watch::Sender::new(LoginPhase::AwaitingUser(
            Instant::now() + LOGIN_WAIT_TIMEOUT,
        ));
        let started = tokio::sync::Notify::new();
        let verify = wait_for_login(login.subscribe(), || async {
            started.notify_one();
            std::future::pending::<Result<(), String>>().await
        });
        let events = async {
            started.notified().await;
            mark_login_callback(&login);
            started.notified().await;
            login.send_replace(LoginPhase::Closed);
        };
        let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
            tokio::join!(verify, events)
        })
        .await
        .expect("关窗应结束在途验证");
        assert_eq!(result, Ok(None));
    }

    fn fixture_auth() -> QqAuth {
        auth_from_cookies(&[
            cookie("qqmusic_key", "test-key"),
            cookie("qqmusic_uin", "12345"),
        ])
        .expect("auth fixture")
    }

    fn own_response(creator: Value) -> Value {
        json!({"code": 0, "data": {"creator": creator}})
    }

    #[tokio::test]
    async fn self_profile_uses_current_session_and_anonymous_response_is_not_accepted() {
        let auth = fixture_auth();
        let mut calls = 0;
        for body in [
            json!({"code": 1000}),
            json!({"code": 0, "data": {"info": {"nick": "不证明本人"}}}),
            json!({"code": 0.1, "data": {"creator": {"ishost": 1, "uin": "12345"}}}),
        ] {
            let expected = if body["code"] == 1000 {
                QqError::Expired
            } else {
                QqError::Invalid
            };
            let result = verify_profile(&auth, |url| {
                calls += 1;
                let query: HashMap<_, _> = url.query_pairs().collect();
                assert_eq!(url.scheme(), "https");
                assert_eq!(url.host_str(), Some("c.y.qq.com"));
                assert_eq!(url.path(), "/rsc/fcgi-bin/fcg_get_profile_homepage.fcg");
                assert_eq!(query.get("userid").map(|value| value.as_ref()), Some("0"));
                assert_eq!(query.get("hostUin").map(|value| value.as_ref()), Some("0"));
                assert!(!query.contains_key("loginUin"));
                assert!(!query.contains_key("uin"));
                assert_eq!(query.get("g_tk"), query.get("g_tk_new_20200303"));
                std::future::ready(Ok(body.clone()))
            })
            .await;
            assert_eq!(result, Err(expected));
        }
        // 匿名、异常响应均不能发起按 UID 的第二次核对。
        assert_eq!(calls, 3);
    }

    #[test]
    fn login_candidates_use_single_scope_and_ignore_both_preexisting_keys() {
        let scopes = vec![
            vec![
                cookie("qqmusic_key", "old-main"),
                cookie("qm_keyst", "old-alias"),
            ],
            vec![cookie("qqmusic_uin", "12345")],
        ];
        let baseline = login_key_baseline(&scopes);
        assert_eq!(baseline.len(), 2);
        assert!(scoped_auth_candidates(&scopes).is_empty());

        let candidates = scoped_auth_candidates(&[
            vec![
                cookie("qm_keyst", "old-alias"),
                cookie("qqmusic_uin", "12345"),
            ],
            vec![
                cookie("qqmusic_key", "new-main"),
                cookie("qqmusic_uin", "54321"),
            ],
        ]);
        let mut tried = HashMap::new();
        let (selected, fingerprint) =
            next_login_candidate(&candidates, &baseline, &tried, "salt").unwrap();
        assert_eq!(selected.source_index, 1);
        assert_eq!(selected.uid, "54321");
        tried.insert(fingerprint, LOGIN_PROFILE_ATTEMPTS);
        assert!(next_login_candidate(&candidates, &baseline, &tried, "salt").is_none());

        let mut settled = auth_from_cookies(&[
            cookie("qqmusic_key", "new-main"),
            cookie("qqmusic_uin", "54321"),
            cookie("tmeLoginType", "2"),
        ])
        .unwrap();
        settled.source_index = 1;
        assert!(next_login_candidate(&[settled], &baseline, &tried, "salt").is_some());
    }

    #[test]
    fn validation_rechecks_scope_and_ignores_unrelated_cookie_rotation() {
        let scopes = |root_key, secondary_key, secondary_uid| {
            scoped_auth_candidates(&[
                vec![
                    cookie("qqmusic_key", root_key),
                    cookie("qqmusic_uin", "12345"),
                ],
                vec![
                    cookie("qqmusic_key", secondary_key),
                    cookie("qqmusic_uin", secondary_uid),
                ],
            ])
        };
        let candidates = scopes("main-test", "secondary-test", "12345");
        let before = snapshot_accounts(&candidates);
        let candidate = &candidates[0];
        let changed_other = scopes("main-test", "secondary-new", "12345");
        assert!(verified_candidate_is_current(
            candidate,
            &before,
            &changed_other
        ));
        let switched = scopes("main-test", "secondary-new", "54321");
        assert!(!verified_candidate_is_current(
            candidate, &before, &switched
        ));
        let changed_main = scopes("main-new", "main-test", "12345");
        assert!(!verified_candidate_is_current(
            candidate,
            &before,
            &changed_main
        ));
        let verified = CachedProfile {
            fingerprint: candidate.fingerprint("salt"),
            profile: QqProfile {
                user_id: candidate.uid.clone(),
                nickname: String::new(),
                avatar_url: None,
            },
            source_index: candidate.source_index,
            login_type: candidate.login_type,
            accounts_by_scope: before,
            verified: true,
        };
        assert_eq!(
            preferred_auth_index(&changed_other, Some(&verified), "salt"),
            Some(0)
        );
        assert_eq!(
            preferred_auth_index(&switched, Some(&verified), "salt"),
            Some(1)
        );

        let mut cached = verified;
        cached.accounts_by_scope = snapshot_accounts(&switched);
        cached.verified = false;
        assert_eq!(
            preferred_auth_index(&switched[1..], Some(&cached), "salt"),
            None
        );
    }

    #[tokio::test]
    async fn profile_restore_can_skip_a_stale_scope_but_does_not_switch_a_known_account() {
        let candidates = scoped_auth_candidates(&[
            vec![
                cookie("qqmusic_key", "old-test-key"),
                cookie("qqmusic_uin", "12345"),
            ],
            vec![
                cookie("qqmusic_key", "other-test-key"),
                cookie("qqmusic_uin", "54321"),
            ],
        ]);
        let mut requested = Vec::new();
        let request = |auth: &QqAuth| {
            requested.push(auth.uid.clone());
            std::future::ready(if auth.uid == "12345" {
                Err(QqError::Expired)
            } else {
                Ok(QqProfile {
                    user_id: auth.uid.clone(),
                    nickname: String::new(),
                    avatar_url: None,
                })
            })
        };
        let (matched, _) = restore_profile(&candidates, &candidates[0], true, request)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(matched.source_index, 1);
        assert_eq!(requested, ["12345", "54321"]);

        let mut calls = 0;
        let result = restore_profile(&candidates, &candidates[0], false, |_| {
            calls += 1;
            std::future::ready(Err(QqError::Expired))
        })
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(calls, 1);
    }

    #[test]
    fn old_login_and_session_reads_cannot_commit_after_logout() {
        let state = QqState::default();
        let previous = state.begin_login().unwrap();
        let current = state.begin_login().unwrap();
        assert_eq!(*previous.borrow(), LoginPhase::Closed);
        assert!(!state.set_login_baseline(&previous, HashSet::new()));
        state.cancel_attempt(&previous);
        assert!(state.set_login_baseline(&current, HashSet::new()));
        let (generation, _) = state.session_snapshot().unwrap();
        let logout = state.begin_logout().unwrap();
        assert_eq!(*current.borrow(), LoginPhase::Closed);
        assert!(state.begin_login().is_none());
        assert!(state.session_snapshot().is_err());
        drop(logout);
        let late = CachedProfile {
            fingerprint: "old-fixture".to_owned(),
            profile: QqProfile {
                user_id: "12345".to_owned(),
                nickname: String::new(),
                avatar_url: None,
            },
            source_index: 0,
            login_type: 2,
            accounts_by_scope: Vec::new(),
            verified: true,
        };
        assert!(!state.replace_cached(generation, late));
        assert!(state.session_snapshot().unwrap().1.is_none());
    }

    #[tokio::test]
    async fn current_profile_accepts_numeric_identity_only_when_it_matches() {
        let auth = fixture_auth();
        let result = verify_profile(&auth, |url| {
            assert_eq!(
                url.query_pairs()
                    .find(|(key, _)| key == "userid")
                    .unwrap()
                    .1,
                "0"
            );
            std::future::ready(Ok(own_response(json!({
                "ishost": true,
                "uin": "o00012345",
                "nick": "当前账号",
                "headpic": "//qlogo.cn/fixture.png"
            }))))
        })
        .await
        .unwrap();
        assert_eq!(result.user_id, "12345");
        assert_eq!(result.nickname, "当前账号");
        assert_eq!(
            result.avatar_url.as_deref(),
            Some("https://qlogo.cn/fixture.png")
        );

        for creator in [
            json!({"ishost": 1, "uin": "54321", "uin_web": "12345"}),
            json!({"ishost": false, "uin": "12345"}),
        ] {
            let mut calls = 0;
            let result = verify_profile(&auth, |_| {
                calls += 1;
                std::future::ready(Ok(own_response(creator.clone())))
            })
            .await;
            assert_eq!(result, Err(QqError::IdentityMismatch));
            assert_eq!(calls, 1);
        }
    }

    #[tokio::test]
    async fn hidden_uin_requires_exact_server_identity_from_the_same_session() {
        let auth = auth_from_cookies(&[
            cookie("qqmusic_key", "test-key"),
            cookie("qqmusic_uin", "12345"),
        ])
        .expect("auth");
        let own = own_response(
            json!({"ishost": "1", "uin": 0, "uin_web": "", "encrypt_uin": "fixture-id==", "nick": "本人"}),
        );
        for (lookup, pass) in [
            (
                json!({"ishost": 1, "uin": 0, "encrypt_uin": "fixture-id==", "nick": "不取此昵称"}),
                true,
            ),
            (
                json!({"ishost": 1, "uin": 0, "encrypt_uin": "other-fixture=="}),
                false,
            ),
            (json!({"ishost": 0, "encrypt_uin": "fixture-id=="}), false),
            (
                json!({"ishost": 1, "uin": 54321, "encrypt_uin": "fixture-id=="}),
                false,
            ),
            (json!({"ishost": 1, "encrypt_uin": "fixture-id== "}), false),
        ] {
            let mut queries = Vec::new();
            let verified = verify_profile(&auth, |url| {
                let id = url
                    .query_pairs()
                    .find(|(key, _)| key == "userid")
                    .unwrap()
                    .1
                    .into_owned();
                let csrf = url
                    .query_pairs()
                    .find(|(key, _)| key == "g_tk")
                    .unwrap()
                    .1
                    .into_owned();
                assert_eq!(csrf, web_gtk(&auth.key).to_string());
                let response = if id == "0" {
                    own.clone()
                } else {
                    own_response(lookup.clone())
                };
                queries.push(id);
                std::future::ready(Ok(response))
            })
            .await;
            assert_eq!(queries, ["0", "12345"]);
            if pass {
                assert_eq!(verified.unwrap().nickname, "本人");
            } else {
                assert_eq!(verified, Err(QqError::IdentityMismatch));
            }
        }
    }

    #[test]
    fn auth_falls_back_when_qqmusic_uin_is_zero_and_accepts_qm_keyst() {
        let cookies = vec![
            cookie("qm_keyst", "qm-key"),
            cookie("qqmusic_uin", "0"),
            cookie("uin", "o0123456789"),
            cookie("login_type", "1"),
        ];
        let auth = auth_from_cookies(&cookies).expect("auth");
        assert_eq!(auth.uid, "123456789");
        assert_eq!(auth.key, "qm-key");
        // 网页 login_type=1 (QQ) 对应接口 tmeLoginType=2
        assert_eq!(auth.login_type, 2);
        assert!(auth.header.contains("qqmusic_key=qm-key"));
        assert!(auth.header.contains("qm_keyst=qm-key"));
    }

    #[test]
    fn web_login_type_and_tme_login_type_map_opposite_values() {
        let qq_web = vec![
            cookie("qqmusic_key", "qq-key"),
            cookie("login_type", "1"),
            cookie("qqmusic_uin", "54321"),
            cookie("wxuin", "98765"),
        ];
        let qq_auth = auth_from_cookies(&qq_web).expect("qq auth");
        assert_eq!(qq_auth.login_type, 2);
        assert_eq!(qq_auth.uid, "54321");

        let wechat_web = vec![
            cookie("qqmusic_key", "wx-key"),
            cookie("login_type", "2"),
            cookie("qqmusic_uin", "54321"),
            cookie("wxuin", "98765"),
        ];
        let wechat_auth = auth_from_cookies(&wechat_web).expect("wechat auth");
        assert_eq!(wechat_auth.login_type, 1);
        assert_eq!(wechat_auth.uid, "98765");

        let wechat_explicit = vec![
            cookie("qqmusic_key", "wx-key"),
            cookie("tmeLoginType", "1"),
            cookie("login_type", "1"),
            cookie("uin", "o00054321"),
            cookie("wxuin", "98765"),
        ];
        let wechat_explicit_auth = auth_from_cookies(&wechat_explicit).expect("wechat explicit");
        assert_eq!(wechat_explicit_auth.login_type, 1);
        assert_eq!(wechat_explicit_auth.uid, "98765");
    }

    #[test]
    fn y_qq_domain_cookie_takes_precedence_over_qq_com() {
        let mut stale = cookie("qqmusic_key", "old-key");
        stale.set_domain(".qq.com");
        let mut fresh = cookie("qqmusic_key", "new-key");
        fresh.set_domain(".y.qq.com");
        let mut uin = cookie("qqmusic_uin", "123456789");
        uin.set_domain(".y.qq.com");

        let mut cookies = vec![stale, fresh, uin];
        cookies.sort_by_key(|c| cookie_domain_priority(c.domain()));
        let auth = auth_from_cookies(&cookies).expect("auth");
        assert_eq!(auth.key, "new-key");
    }

    #[test]
    fn parent_domain_session_cookie_is_visible_for_subdomain_scope() {
        // macOS 的 cookies_for_url 只按精确域过滤，QQ 音乐把会话写在父域 qq.com 上，
        // 这里要求父域 Cookie 对 y.qq.com 地址同样可见。
        let mut key = cookie("qqmusic_key", "key-value");
        key.set_domain("qq.com");
        let mut uin = cookie("qqmusic_uin", "123456789");
        uin.set_domain("qq.com");
        let mut anonymous = cookie("ts_uid", "1");
        anonymous.set_domain("y.qq.com");
        let mut foreign = cookie("MUSIC_U", "netease-session");
        foreign.set_domain("music.163.com");
        let all = vec![key, uin, anonymous, foreign];

        let scope = Url::parse("https://y.qq.com/").expect("valid url");
        let cookies = scope_cookies(&all, &scope);
        let visible: Vec<&str> = cookies.iter().map(Cookie::name).collect();
        // y.qq.com 自己的 Cookie 排在前，父域会话紧随其后，其他站点不得混入。
        assert_eq!(visible, ["ts_uid", "qqmusic_key", "qqmusic_uin"]);
        assert_eq!(auth_from_cookies(&cookies).expect("auth").uid, "123456789");
    }

    #[test]
    fn logout_scope_only_sees_parent_domain_cookies() {
        let mut key = cookie("qqmusic_key", "key-value");
        key.set_domain(".qq.com");
        let mut anonymous = cookie("ts_uid", "1");
        anonymous.set_domain("y.qq.com");
        let all = vec![key, anonymous];

        let scope = Url::parse("https://qq.com/").expect("valid url");
        let cookies = scope_cookies(&all, &scope);
        let visible: Vec<&str> = cookies.iter().map(Cookie::name).collect();
        assert_eq!(visible, ["qqmusic_key"]);
    }

    #[test]
    fn domain_matching_follows_rfc6265_boundaries() {
        assert!(domain_matches("y.qq.com", "qq.com"));
        assert!(domain_matches("y.qq.com", ".qq.com"));
        assert!(domain_matches("qq.com", "qq.com"));
        assert!(!domain_matches("notqq.com", "qq.com"));
        assert!(!domain_matches("qq.com", "y.qq.com"));
        assert!(!domain_matches("y.qq.com", ""));
    }

    #[test]
    fn path_matching_follows_rfc6265_boundaries() {
        assert!(path_matches("/n/ryqq_v2/profile/", "/"));
        assert!(path_matches("/", ""));
        assert!(path_matches("/a/b", "/a"));
        assert!(path_matches("/a", "/a"));
        assert!(!path_matches("/ab", "/a"));
        assert!(!path_matches("/", "/a"));
    }

    #[test]
    fn uid_accepts_web_cookie_prefix_and_rejects_non_positive_ids() {
        assert_eq!(qq_uid("o123456789").as_deref(), Some("123456789"));
        assert_eq!(qq_uid("0012345").as_deref(), Some("12345"));
        assert_eq!(
            qq_uid("1234567890123456789").as_deref(),
            Some("1234567890123456789")
        );
        for invalid in [
            "",
            "1234",
            "0001234",
            "00000",
            "12345678901234567890",
            "12abc45678",
        ] {
            assert_eq!(qq_uid(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn auth_header_only_contains_qq_music_cookie_names() {
        let cookies = vec![
            cookie("qqmusic_key", "key-value"),
            cookie("qqmusic_uin", "123456789"),
            cookie("tmeLoginType", "2"),
            cookie("other_service", "must-not-leak"),
        ];
        let auth = auth_from_cookies(&cookies).expect("auth");
        assert_eq!(auth.uid, "123456789");
        assert_eq!(auth.login_type, 2);
        assert!(auth.header.starts_with("qqmusic_key="));
        assert!(auth.header.contains("; qqmusic_uin=123456789"));
        assert!(auth.header.contains("; tmeLoginType=2"));
        assert!(!auth.header.contains("other_service"));
        assert_eq!(web_gtk("abc"), {
            let mut hash: i32 = 5381;
            for byte in b"abc" {
                hash = hash.wrapping_mul(33).wrapping_add(i32::from(*byte));
            }
            i64::from(hash & i32::MAX)
        });
    }

    #[test]
    fn login_allows_only_https_official_domains() {
        for allowed in [
            "https://y.qq.com/n/ryqq_v2/profile/",
            "https://szu.y.qq.com/cgi-bin/musicu.fcg",
            "https://graph.qq.com/oauth2.0/authorize",
            "https://ssl.ptlogin2.graph.qq.com/check_sig",
            "https://xui.ptlogin2.qq.com/cgi-bin/xlogin",
            "https://lp.open.weixin.qq.com/connect/l/qrconnect",
            "https://t.captcha.qq.com/cap_union_new_show",
        ] {
            assert!(is_login_allowed(&Url::parse(allowed).unwrap()), "{allowed}");
        }
        for denied in [
            "http://y.qq.com/",
            "https://y.qq.com.evil.com/",
            "https://user@y.qq.com/",
            "https://y.qq.com:8443/",
            "https://evil.com/",
        ] {
            assert!(!is_login_allowed(&Url::parse(denied).unwrap()), "{denied}");
        }
    }

    #[test]
    fn media_urls_are_https_and_tencent_owned() {
        assert_eq!(
            normalize_qq_media_url("//qpic.y.qq.com/a.jpg").as_deref(),
            Some("https://qpic.y.qq.com/a.jpg")
        );
        assert_eq!(
            normalize_qq_media_url("http://y.gtimg.cn/a.jpg").as_deref(),
            Some("https://y.gtimg.cn/a.jpg")
        );
        assert_eq!(
            normalize_qq_media_url("https://thirdwx.qlogo.cn/a.jpg").as_deref(),
            Some("https://thirdwx.qlogo.cn/a.jpg")
        );
        for denied in [
            "https://evil.com/a.jpg",
            "javascript:alert(1)",
            "https://user@y.gtimg.cn/a.jpg",
            "https://y.gtimg.cn:8443/a.jpg",
        ] {
            assert_eq!(normalize_qq_media_url(denied), None, "{denied}");
        }
    }

    #[test]
    fn song_dto_keeps_ids_and_drops_unknown_fields() {
        let raw = json!({
            "mid": "001ABC",
            "id": 123456,
            "name": "Song",
            "singer": [{"name": "A"}, {"name": "B"}],
            "album": {"name": "Album", "mid": "002DEF"},
            "interval": 245,
            "file": {"media_mid": "003GHI"},
            "secret": "must-not-leak"
        });
        let song = map_song(&raw).expect("song");
        assert_eq!(song.id, "001ABC");
        assert_eq!(song.platform, "tx");
        assert_eq!(song.title, "Song");
        assert_eq!(song.artist, "A / B");
        assert_eq!(song.album, "Album");
        assert_eq!(song.duration, Some(245));
        assert_eq!(song.song_id, Some(123456));
        assert_eq!(song.media_mid.as_deref(), Some("003GHI"));
        assert_eq!(song.str_media_mid.as_deref(), Some("003GHI"));
        assert_eq!(
            song.artwork.as_deref(),
            Some("https://y.gtimg.cn/music/photo_new/T002R300x300M000002DEF.jpg")
        );
        let serialized = serde_json::to_value(&song).unwrap();
        assert_eq!(
            serialized.get("songmid").and_then(Value::as_str),
            Some("001ABC")
        );
        assert_eq!(
            serialized.get("songId").and_then(Value::as_i64),
            Some(123456)
        );
        assert!(serialized.get("secret").is_none());
        assert!(serialized.get("raw").is_none());
    }

    #[test]
    fn playlist_pages_use_upstream_counts_for_pagination() {
        let data = json!({
            "cdlist": [{
                "dissid": 123,
                "dissname": "Favorite",
                "creator": {"name": "Owner"},
                "songnum": 5,
                "imgurl": "//qpic.y.qq.com/cover.jpg"
            }],
            "totaldiss": 31
        });
        let page = map_playlists(&data, true, 0, "Me").expect("page");
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].id, "123");
        assert_eq!(page.items[0].creator, "Owner");
        assert_eq!(page.items[0].song_count, Some(5));
        assert_eq!(page.next_offset, Some(1));

        let empty_but_more = json!({"cdlist": [], "totaldiss": 31});
        assert_eq!(
            map_playlists(&empty_but_more, true, 0, "Me"),
            Err(QqError::Invalid)
        );
    }

    #[test]
    fn playlist_song_page_matches_requested_id_and_hasmore() {
        let data = json!({
            "dirinfo": {"id": 123, "title": "My List"},
            "songlist": [{
                "mid": "001ABC",
                "id": 1,
                "name": "Song",
                "singer": [{"name": "A"}],
                "album": {"name": "Album", "mid": "002DEF"},
                "interval": 200,
                "file": {"media_mid": "003GHI"}
            }],
            "total_song_num": 31,
            "hasmore": 1
        });
        let page = map_playlist_page(&data, 123, 0).expect("page");
        assert_eq!(page.title, "My List");
        assert_eq!(page.songs.len(), 1);
        assert_eq!(page.next_offset, Some(1));

        let mut wrong_id = data.clone();
        wrong_id["dirinfo"]["id"] = json!(456);
        assert_eq!(map_playlist_page(&wrong_id, 123, 0), Err(QqError::Invalid));
    }

    #[test]
    fn playlist_id_accepts_string_or_number_but_stays_positive() {
        assert_eq!(parse_playlist_id(IdParam::String("123".into())), Ok(123));
        assert_eq!(parse_playlist_id(IdParam::Number(456)), Ok(456));
        for invalid in [
            IdParam::String("0".into()),
            IdParam::String("-1".into()),
            IdParam::String("abc".into()),
            IdParam::Number(0),
            IdParam::Number(-1),
            IdParam::Number(10_000_000_000_000),
        ] {
            assert!(parse_playlist_id(invalid).is_err());
        }
    }
}
