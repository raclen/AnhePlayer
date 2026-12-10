//! 本地 WMA 播放支持（PC 端）。
//!
//! 未加密的 WMA Standard / Pro / Lossless 由共用 C 组件（`native/wma/`）解码为
//! FLAC（默认）或 WAV，首播写入本地缓存，之后直接复用。WebView 本身不支持 WMA，
//! 所以播放链路只接触缓存出来的无损文件。
//!
//! 边界与保证：
//! - 只处理本地文件；失败返回明确错误码，调用方不得退回在线同名音源。
//! - 缓存总预算 1 GiB，LRU 淘汰；正在播放（pin）或本次刚生成的条目不淘汰。
//! - 同一“路径 + 大小 + mtime + 输出格式”并发请求共享一次转码（single-flight）。
//! - 源文件变化会产生新 key；旧条目按 LRU 回收，不需要额外失效表。
//! - 原生输出先写调用方专用、尚不存在的临时路径，成功后原子改名。
//! - 取消通过 `AtomicBool` 传给原生 `should_cancel`，失败/取消不留下半成品。

mod cache;
mod error;
mod ffi;

pub use error::{WmaError, WmaErrorPayload};
pub use ffi::WmaProbeInfo;
pub use ffi::{KIND_FLAC, KIND_WAV};

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use cache::CacheIndex;

/// WMA 转码缓存总预算：1 GiB。
pub const CACHE_BUDGET_BYTES: u64 = 1024 * 1024 * 1024;
#[derive(Default)]
struct Requests {
    pending: HashMap<String, Arc<AtomicBool>>,
    early_cancel: VecDeque<String>,
}

/// 缓存与并发状态；命令层通过 `WmaState::inner_arc` 获取 `Arc` 后在阻塞线程池里使用。
pub struct WmaInner {
    cache_dir: PathBuf,
    index: Mutex<CacheIndex>,
    conversion: tokio::sync::Mutex<()>,
    requests: Mutex<Requests>,
    /// 从交付 URL 到 WebView 卸载音频，按播放任务保留缓存文件。
    leases: Mutex<HashMap<String, String>>,
    seq: AtomicU64,
}

/// Tauri 管理的 WMA 状态。
pub struct WmaState {
    inner: Arc<WmaInner>,
}

impl WmaState {
    pub fn new(cache_dir: PathBuf) -> Self {
        Self {
            inner: Arc::new(WmaInner::new(cache_dir)),
        }
    }

    pub fn inner_arc(&self) -> Arc<WmaInner> {
        Arc::clone(&self.inner)
    }
}

impl WmaInner {
    fn new(cache_dir: PathBuf) -> Self {
        let inner = Self {
            cache_dir,
            index: Mutex::new(CacheIndex::new(CACHE_BUDGET_BYTES)),
            conversion: tokio::sync::Mutex::new(()),
            requests: Mutex::new(Requests::default()),
            leases: Mutex::new(HashMap::new()),
            seq: AtomicU64::new(1),
        };
        inner.rebuild_index();
        inner
    }

    /// 启动时从缓存目录重建 LRU 索引，并清理上次异常退出留下的临时文件。
    fn rebuild_index(&self) {
        let Ok(entries) = std::fs::read_dir(&self.cache_dir) else {
            return;
        };
        let mut index = self.index.lock().unwrap();
        for entry in entries.flatten() {
            let path = entry.path();
            if !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            let Some(ext) = path
                .extension()
                .and_then(|value| value.to_str())
                .map(|value| value.to_ascii_lowercase())
            else {
                continue;
            };
            if ext == "tmp" {
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .and_then(|name| name.split('.').next())
                    .is_some_and(is_cache_key)
                {
                    let _ = std::fs::remove_file(&path);
                }
                continue;
            }
            if ext != "flac" && ext != "wav" {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|value| value.to_str()) else {
                continue;
            };
            if !is_cache_key(stem) {
                continue;
            }
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if metadata.len() == 0 {
                let _ = std::fs::remove_file(&path);
                continue;
            }
            let last_used = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs())
                .unwrap_or(0);
            index.record(
                stem,
                path.to_string_lossy().to_string(),
                metadata.len(),
                last_used,
            );
        }
        self.evict(&mut index, "");
    }

    /// 把超出预算的条目从索引移除并删除文件；`keep` 与 pin 的条目不淘汰。
    fn evict(&self, index: &mut CacheIndex, keep: &str) {
        let leases = self.leases.lock().unwrap();
        let victims = index.plan_eviction(keep, |entry| {
            leases.values().any(|path| path == &entry.path)
        });
        for (key, entry) in victims {
            match std::fs::remove_file(&entry.path) {
                Ok(()) => {
                    index.remove(&key);
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    index.remove(&key);
                }
                _ => {}
            }
        }
    }

    /// 命中缓存时返回路径并刷新 LRU；缓存文件被外部删除时移除索引。
    fn cached(&self, index: &mut CacheIndex, key: &str, task: &str) -> Option<String> {
        let entry = index.get(key).cloned()?;
        if !std::fs::symlink_metadata(&entry.path).is_ok_and(|m| m.is_file() && m.len() > 0) {
            index.remove(key);
            return None;
        }
        index.touch(key, unix_secs());
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&entry.path) {
            let _ = file.set_modified(SystemTime::now());
        }
        self.leases
            .lock()
            .unwrap()
            .insert(task.to_owned(), entry.path.clone());
        Some(entry.path)
    }

    pub fn release(&self, task: &str) {
        self.leases.lock().unwrap().remove(task);
    }

    pub fn probe(&self, input: &str) -> Result<WmaProbeInfo, WmaError> {
        check_wma_path(input)?;
        ffi::probe(input)
    }

    /// 取消某个前端的转码任务；原生在下一个检查点返回 `CANCELLED`。
    pub fn cancel(&self, task_id: &str) {
        if task_id.is_empty() || task_id.len() > 128 {
            return;
        }
        let mut requests = self.requests.lock().unwrap();
        if let Some(flag) = requests.pending.get(task_id) {
            flag.store(true, Ordering::Relaxed);
        } else {
            if requests.early_cancel.len() == 64 {
                requests.early_cancel.pop_front();
            }
            requests.early_cancel.push_back(task_id.to_owned());
        }
    }

    /// 生成/复用 FLAC（或 WAV）缓存，返回可直接交给 asset 协议的文件路径。
    ///
    /// 用关联函数而不是 `self` 方法，方便把 `Arc` 直接交给阻塞线程池。
    pub async fn prepare(
        this: Arc<Self>,
        input: &str,
        kind: i32,
        task_id: &str,
    ) -> Result<String, WmaError> {
        if !ffi::is_available() {
            return Err(WmaError::Unavailable);
        }
        check_wma_path(input)?;
        if !matches!(kind, KIND_FLAC | KIND_WAV) || task_id.is_empty() || task_id.len() > 128 {
            return Err(WmaError::Invalid);
        }
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut requests = this.requests.lock().unwrap();
            if let Some(i) = requests.early_cancel.iter().position(|id| id == task_id) {
                requests.early_cancel.remove(i);
                return Err(WmaError::Cancelled);
            }
            if requests.pending.contains_key(task_id) {
                return Err(WmaError::Invalid);
            }
            requests
                .pending
                .insert(task_id.to_owned(), Arc::clone(&cancel));
        }
        // 串行执行，避免批量请求占满 CPU。同一来源后续请求在锁内命中缓存。
        let guard = this.conversion.lock().await;
        let inner = this.clone();
        let input_owned = input.to_string();
        let task_owned = task_id.to_string();
        let cancel_for_job = Arc::clone(&cancel);
        let converted = tauri::async_runtime::spawn_blocking(move || {
            run_conversion(&inner, &input_owned, kind, &task_owned, &cancel_for_job)
        })
        .await
        .unwrap_or_else(|_| Err(WmaError::Internal));

        this.requests.lock().unwrap().pending.remove(task_id);
        if cancel.load(Ordering::Relaxed) {
            this.release(task_id);
            return Err(WmaError::Cancelled);
        }
        drop(guard);
        converted
    }
}

fn run_conversion(
    inner: &Arc<WmaInner>,
    input: &str,
    kind: i32,
    task: &str,
    cancel: &Arc<AtomicBool>,
) -> Result<String, WmaError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(WmaError::Cancelled);
    }
    let (size, mtime) = file_revision(input)?;
    let key = cache_key(input, size, mtime, kind);
    if let Some(path) = inner.cached(&mut inner.index.lock().unwrap(), &key, task) {
        return Ok(path);
    }
    std::fs::create_dir_all(&inner.cache_dir).map_err(|_| WmaError::Io)?;
    let extension = if kind == KIND_WAV { "wav" } else { "flac" };
    let final_path = inner.cache_dir.join(format!("{key}.{extension}"));
    let temp = inner.unique_temp_path(&key)?;
    // 约束：传给原生的 output 必须尚不存在（这里只生成路径，不创建文件）。
    let temp_text = temp.to_string_lossy().to_string();
    ffi::prepare(input, &temp_text, kind, CACHE_BUDGET_BYTES as i64, cancel)?;
    let result = (|| {
        if cancel.load(Ordering::Relaxed) {
            return Err(WmaError::Cancelled);
        }
        if file_revision(input)? != (size, mtime) {
            return Err(WmaError::Io);
        }
        let bytes = temp.metadata().map_err(|_| WmaError::Io)?.len();
        if bytes == 0 {
            return Err(WmaError::Io);
        }
        let path = final_path.to_str().ok_or(WmaError::Io)?.to_owned();
        let mut index = inner.index.lock().unwrap();
        index.record(&key, path.clone(), bytes, unix_secs());
        inner.evict(&mut index, &key);
        if index.total_bytes() > CACHE_BUDGET_BYTES {
            index.remove(&key);
            return Err(WmaError::TooLarge);
        }
        if std::fs::rename(&temp, &final_path).is_err() {
            index.remove(&key);
            return Err(WmaError::Io);
        }
        inner
            .leases
            .lock()
            .unwrap()
            .insert(task.to_owned(), path.clone());
        Ok(path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn check_wma_path(input: &str) -> Result<(), WmaError> {
    let path = Path::new(input);
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("wma"))
    {
        return Err(WmaError::Invalid);
    }
    Ok(())
}

fn file_revision(input: &str) -> Result<(u64, u128), WmaError> {
    let metadata = std::fs::metadata(input).map_err(|_| WmaError::Io)?;
    if !metadata.is_file() {
        return Err(WmaError::Invalid);
    }
    let modified = metadata.modified().map_err(|_| WmaError::Io)?;
    Ok((
        metadata.len(),
        modified
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
    ))
}

impl WmaInner {
    /// 生成一个当前不存在的临时输出路径，避免覆盖/跟随已有文件。
    fn unique_temp_path(&self, key: &str) -> Result<PathBuf, WmaError> {
        for _ in 0..16 {
            let seq = self.seq.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.subsec_nanos())
                .unwrap_or(0);
            let candidate = self
                .cache_dir
                .join(format!("{key}.{}.{seq}.{nanos}.tmp", std::process::id()));
            if !candidate.exists() {
                return Ok(candidate);
            }
        }
        Err(WmaError::Io)
    }
}

fn unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// 缓存 key 包含输出版本与源文件修订值；不写入曲库或播放队列。
fn cache_key(input: &str, size: u64, mtime: u128, kind: i32) -> String {
    let (first, second) = fnv1a_pair(&format!("wma-1\0{input}\0{size}\0{mtime}\0{kind}"));
    format!("{first:08x}{second:08x}")
}

fn is_cache_key(stem: &str) -> bool {
    stem.len() == 16 && stem.chars().all(|ch| ch.is_ascii_hexdigit())
}

/// 与封面缓存同款的 FNV-1a 双通道，仅用于本地缓存键，无需密码学强度。
fn fnv1a_pair(input: &str) -> (u32, u32) {
    let mut first: u32 = 0x811c_9dc5;
    let mut second: u32 = 0x2166_136b;
    for byte in input.as_bytes() {
        first = (first ^ *byte as u32).wrapping_mul(0x0100_0193);
        second = (second ^ *byte as u32).wrapping_mul(0x85eb_ca6b);
    }
    (first, second)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_is_stable_16_hex() {
        let key = cache_key("C:/Music/a.wma", 1024, 1700000000000, KIND_FLAC);
        assert_eq!(key.len(), 16);
        assert!(is_cache_key(&key));
        assert_eq!(
            key,
            cache_key("C:/Music/a.wma", 1024, 1700000000000, KIND_FLAC)
        );
    }

    #[test]
    fn cache_key_changes_with_source_and_output_kind() {
        let base = cache_key("C:/Music/a.wma", 1024, 1, KIND_FLAC);
        assert_ne!(base, cache_key("C:/Music/a.wma", 1025, 1, KIND_FLAC));
        assert_ne!(base, cache_key("C:/Music/a.wma", 1024, 2, KIND_FLAC));
        assert_ne!(base, cache_key("C:/Music/b.wma", 1024, 1, KIND_FLAC));
        assert_ne!(base, cache_key("C:/Music/a.wma", 1024, 1, KIND_WAV));
    }

    #[cfg(anhe_wma_native)]
    #[tokio::test]
    async fn native_cache_keeps_each_lease_until_released() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("anhe-wma-test-{}-{suffix}", std::process::id()));
        let _temp = TestDirectory(root.clone());
        std::fs::create_dir(&root).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../native/wma/tests/fixtures/lossless-24.wma");
        let file = root.join("中文试音.WMA");
        std::fs::copy(fixture, &file).unwrap();
        let input = file.to_str().unwrap();
        let state = Arc::new(WmaInner::new(root.join("cache")));
        assert_eq!(state.probe(input).unwrap().sample_rate, 96000);

        state.cancel("cancelled-before-prepare");
        assert_eq!(
            WmaInner::prepare(state.clone(), input, KIND_FLAC, "cancelled-before-prepare").await,
            Err(WmaError::Cancelled)
        );
        let (first, second) = tokio::join!(
            WmaInner::prepare(state.clone(), input, KIND_FLAC, "first"),
            WmaInner::prepare(state.clone(), input, KIND_FLAC, "second"),
        );
        let first = first.unwrap();
        assert_eq!(second.unwrap(), first);
        assert!(std::fs::read(&first).unwrap().starts_with(b"fLaC"));
        assert_eq!(state.index.lock().unwrap().len(), 1);
        state.release("first");
        assert_eq!(state.leases.lock().unwrap().get("second"), Some(&first));
        state.release("second");
        assert!(state.leases.lock().unwrap().is_empty());
    }

    #[cfg(anhe_wma_native)]
    struct TestDirectory(PathBuf);

    #[cfg(anhe_wma_native)]
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn cache_key_rejects_non_native_cache_names() {
        assert!(!is_cache_key("cover"));
        assert!(!is_cache_key("0123456789abcde"));
        assert!(!is_cache_key("0123456789abcdefg"));
        assert!(!is_cache_key("ZZZZZZZZZZZZZZZZ"));
    }
}
