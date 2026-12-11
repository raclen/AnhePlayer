// 本地音乐：目录递归扫描 + 音频标签解析（lofty）。
//
// - local_scan_dir：递归发现音频文件（不跟随符号链接，天然防循环），返回 path/size/mtime(ms)，
//   并把「无法确认枚举完整」的目录/路径一并带回：读目录失败、遍历中途出错、
//   metadata 读取失败、超过递归深度上限等，都不能被前端当成「文件已不存在」
// - local_parse_meta：解析标题/歌手/专辑/时长（含 Latin-1 错解码中文修复，不做封面读取）
// - local_export_cover：按需把内嵌封面导出为缓存文件，返回本地路径（前端转 asset URL）
// - local_cache_artwork_url：下载在线封面并持久保存到应用私有离线封面目录（不受 30 天临时缓存清理影响）
// - local_export_cover_sidecar：将封面导出到歌曲同目录同名图片
// - local_read_lyric：按需读取内嵌歌词文本
//
// 封面/歌词不随扫描入库：扫描时逐首解析会让 200+ 首的目录多出十几 MB 封面数据，
// 而曲库 JSON 与 localStorage 都承受不住；改为播放时按需读取。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::PictureType;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileInfo {
    pub path: String,
    pub size: u64,
    /// 文件修改时间（毫秒时间戳）
    pub mtime: u64,
}

/// `local_scan_dir` 的返回。
///
/// `incomplete_paths` 的每一项都是「前缀范围」：该目录/路径自身及其后代都可能还有
/// 未枚举到的文件，前端只能在该范围之外判定记录已从磁盘消失。
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanDirResult {
    pub files: Vec<LocalFileInfo>,
    pub incomplete_paths: Vec<String>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioMetaResult {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub year: Option<String>,
    pub track: Option<u32>,
    pub disc: Option<u32>,
    pub genre: Option<String>,
    /// 时长（秒）
    pub duration: Option<f64>,
}

#[tauri::command]
pub fn local_scan_dir(
    folder_path: String,
    excluded_paths: Option<Vec<String>>,
    extensions: Option<Vec<String>>,
) -> Result<ScanDirResult, String> {
    let excluded: Vec<String> = excluded_paths
        .unwrap_or_default()
        .iter()
        .map(|p| scan_path_key(p))
        .filter(|p| !p.is_empty())
        .collect();
    let exts: Vec<String> = extensions
        .unwrap_or_default()
        .iter()
        .map(|e| e.to_lowercase())
        .collect();

    let mut result = ScanDirResult::default();
    walk_dir(Path::new(&folder_path), &excluded, &exts, &mut result, 0);
    Ok(result)
}

fn scan_path_key(path: &str) -> String {
    if cfg!(target_os = "windows") {
        path.replace('\\', "/").trim_end_matches('/').to_lowercase()
    } else {
        let key = path.trim_end_matches('/');
        // POSIX 的反斜杠和大小写都可能区分文件名。
        if key.is_empty() && path.starts_with('/') {
            "/".into()
        } else {
            key.into()
        }
    }
}

fn is_excluded(normalized_path: &str, excluded: &[String]) -> bool {
    excluded.iter().any(|ep| {
        normalized_path
            .strip_prefix(ep.as_str())
            .is_some_and(|suffix| suffix.is_empty() || ep.ends_with('/') || suffix.starts_with('/'))
    })
}

/// 单次扫描的最大递归深度；超限目录必须记入 incomplete，不能当作空目录。
const MAX_SCAN_DEPTH: u32 = 16;

fn walk_dir(
    dir: &Path,
    excluded: &[String],
    exts: &[String],
    result: &mut ScanDirResult,
    depth: u32,
) {
    if depth > MAX_SCAN_DEPTH {
        result
            .incomplete_paths
            .push(dir.to_string_lossy().to_string());
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => {
            // 根目录或子目录读失败（权限、设备离线、路径失效等）：整棵子树都不可信
            result
                .incomplete_paths
                .push(dir.to_string_lossy().to_string());
            return;
        }
    };

    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => {
                // 目录项枚举中途失败：当前目录无法确认完整
                result
                    .incomplete_paths
                    .push(dir.to_string_lossy().to_string());
                continue;
            }
        };
        let path = entry.path();
        if !excluded.is_empty() && is_excluded(&scan_path_key(&path.to_string_lossy()), excluded) {
            continue;
        }

        // DirEntry::metadata 不跟随符号链接，天然避免循环
        let meta = match entry.metadata() {
            Ok(meta) => meta,
            Err(_) => {
                // 连是文件还是目录都无法确认，不能假定它不存在
                result
                    .incomplete_paths
                    .push(path.to_string_lossy().to_string());
                continue;
            }
        };

        if meta.is_dir() {
            walk_dir(&path, excluded, exts, result, depth + 1);
        } else if meta.is_file() {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            let Some(dot) = name.rfind('.') else {
                continue;
            };
            let ext = &name[dot..];
            if !exts.iter().any(|e| e == ext) {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            result.files.push(LocalFileInfo {
                path: path.to_string_lossy().to_string(),
                size: meta.len(),
                mtime,
            });
        }
    }
}

#[tauri::command]
pub async fn local_parse_meta(file_path: String) -> Result<AudioMetaResult, String> {
    // lofty 解析是同步 CPU/IO 操作，放到阻塞线程池执行
    tauri::async_runtime::spawn_blocking(move || parse_meta_inner(&file_path))
        .await
        .map_err(|e| e.to_string())?
}

fn parse_meta_inner(file_path: &str) -> Result<AudioMetaResult, String> {
    let tagged = Probe::open(file_path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    let duration = {
        let millis = tagged.properties().duration().as_millis();
        if millis == 0 {
            None
        } else {
            Some(millis as f64 / 1000.0)
        }
    };

    let mut result = AudioMetaResult {
        duration,
        ..Default::default()
    };

    // 主标签可能只有部分字段（例如只有标题的 ID3v2），缺失字段逐项回退到文件里的其他标签。
    let mut tags: Vec<&lofty::tag::Tag> = Vec::new();
    if let Some(primary) = tagged.primary_tag() {
        tags.push(primary);
    }
    for tag in tagged.tags() {
        if tags
            .first()
            .is_some_and(|primary| std::ptr::eq(*primary, tag))
        {
            continue;
        }
        tags.push(tag);
    }
    if tags.is_empty() {
        return Ok(result);
    }

    result.title = first_tag_field(&tags, |tag| clean_meta_text(tag.title().as_deref()));
    result.album = first_tag_field(&tags, |tag| clean_meta_text(tag.album().as_deref()));
    result.artist = first_tag_field(&tags, tag_artist);
    result.album_artist = first_tag_field(&tags, tag_album_artist);
    result.year = first_tag_field(&tags, tag_year);
    result.track = first_tag_field(&tags, |tag| tag.track());
    result.disc = first_tag_field(&tags, |tag| tag.disk());
    result.genre = first_tag_field(&tags, tag_genre);

    Ok(result)
}

/// 逐字段从主标签向备用标签回退；返回第一个能提供有效值的标签。
fn first_tag_field<T, F>(tags: &[&lofty::tag::Tag], getter: F) -> Option<T>
where
    F: Fn(&lofty::tag::Tag) -> Option<T>,
{
    tags.iter().find_map(|tag| getter(tag))
}

fn clean_meta_text(raw: Option<&str>) -> Option<String> {
    let repaired = repair_mojibake(raw?);
    let trimmed = repaired.trim();
    if trimmed.is_empty() || is_meta_placeholder(trimmed) {
        return None;
    }
    Some(trimmed.to_string())
}

fn is_meta_placeholder(value: &str) -> bool {
    let normalized = value.trim().to_lowercase();
    matches!(
        normalized.as_str(),
        "<unknown>"
            | "unknown"
            | "unknown artist"
            | "unknown album"
            | "unknown title"
            | "未知"
            | "未知歌手"
            | "未知专辑"
            | "未知艺术家"
            | "n/a"
            | "null"
    )
}

fn collect_multi_text(tag: &lofty::tag::Tag, key: ItemKey) -> Vec<String> {
    let mut values = Vec::new();
    for value in tag.get_strings(key) {
        if let Some(clean) = clean_meta_text(Some(value)) {
            if !values.iter().any(|existing| existing == &clean) {
                values.push(clean);
            }
        }
    }
    values
}

fn join_meta_values(values: Vec<String>) -> Option<String> {
    if values.is_empty() {
        None
    } else {
        Some(values.join(" / "))
    }
}

fn tag_artist(tag: &lofty::tag::Tag) -> Option<String> {
    let mut values = collect_multi_text(tag, ItemKey::TrackArtist);
    if values.is_empty() {
        // 部分标签把多歌手写在自定义 ARTISTS 键，TrackArtist 反而是空或占位符
        values = collect_multi_text(tag, ItemKey::TrackArtists);
    }
    if values.is_empty() {
        if let Some(value) = clean_meta_text(tag.get_string(ItemKey::AlbumArtist)) {
            values.push(value);
        }
    }
    join_meta_values(values)
}

fn tag_album_artist(tag: &lofty::tag::Tag) -> Option<String> {
    let mut values = collect_multi_text(tag, ItemKey::AlbumArtists);
    if values.is_empty() {
        values = collect_multi_text(tag, ItemKey::AlbumArtist);
    }
    join_meta_values(values)
}

fn tag_year(tag: &lofty::tag::Tag) -> Option<String> {
    for key in [ItemKey::RecordingDate, ItemKey::Year] {
        if let Some(value) = tag.get_string(key) {
            if let Some(year) = extract_year(value) {
                return Some(year);
            }
        }
    }
    None
}

/// 从日期文本中找第一个四位数年份，兼容 "2024"、"2024-05-01" 与 "01/02/2023"。
fn extract_year(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    for window in bytes.windows(4) {
        if !window.iter().all(u8::is_ascii_digit) {
            continue;
        }
        let Ok(year) = std::str::from_utf8(window).ok()?.parse::<u16>() else {
            continue;
        };
        if (1000..=9999).contains(&year) {
            return Some(year.to_string());
        }
    }
    None
}

fn tag_genre(tag: &lofty::tag::Tag) -> Option<String> {
    join_meta_values(collect_multi_text(tag, ItemKey::Genre))
}

fn is_cjk_or_fullwidth(ch: char) -> bool {
    let code = ch as u32;
    (0x4E00..=0x9FFF).contains(&code)
        || (0x3400..=0x4DBF).contains(&code)
        || (0xF900..=0xFAFF).contains(&code)
        || (0x3000..=0x303F).contains(&code)
        || (0xFF00..=0xFFEF).contains(&code)
}

fn is_meaningful_non_latin_script(ch: char) -> bool {
    let code = ch as u32;
    is_cjk_or_fullwidth(ch)
        || (0x3040..=0x30FF).contains(&code)
        || (0xAC00..=0xD7AF).contains(&code)
}

fn is_cjk_ideograph(ch: char) -> bool {
    let code = ch as u32;
    (0x3400..=0x4DBF).contains(&code)
        || (0x4E00..=0x9FFF).contains(&code)
        || (0xF900..=0xFAFF).contains(&code)
        || (0x20000..=0x2FA1F).contains(&code)
}

fn is_private_use(ch: char) -> bool {
    let code = ch as u32;
    code == 0xFFFD
        || (0xE000..=0xF8FF).contains(&code)
        || (0xF0000..=0xFFFFD).contains(&code)
        || (0x100000..=0x10FFFD).contains(&code)
}

/// 至少有一个 CJK 字符没有被西文字母/数字紧贴。
/// `Naïve`、`Éric`、`Björk`、`Sigur Rós` 等正常西文经 GBK/BIG5 误解码后，
/// 产生的假 CJK 往往紧贴原词剩下的 ASCII 字母；真实中文标签通常有独立 CJK 字符。
fn has_clean_cjk(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    chars.iter().enumerate().any(|(index, ch)| {
        if !is_cjk_ideograph(*ch) {
            return false;
        }
        let prev_ascii = index > 0 && chars[index - 1].is_ascii_alphanumeric();
        let next_ascii = index + 1 < chars.len() && chars[index + 1].is_ascii_alphanumeric();
        !prev_ascii && !next_ascii
    })
}

fn decode_utf8_mojibake(bytes: &[u8]) -> Option<String> {
    let decoded = std::str::from_utf8(bytes).ok()?;
    let has_3plus_utf8 = bytes.iter().any(|&b| b >= 0xE0);
    if has_3plus_utf8 && decoded.chars().any(is_meaningful_non_latin_script) {
        return Some(decoded.to_string());
    }
    let has_ascii_letter = bytes.iter().any(|&b| b.is_ascii_alphabetic());
    let mut has_non_ascii = false;
    let mut all_latin1_supplement = true;
    for ch in decoded.chars() {
        let code = ch as u32;
        if code >= 0x80 {
            has_non_ascii = true;
            if !(0x00A0..=0x00FF).contains(&code) {
                all_latin1_supplement = false;
                break;
            }
        }
    }
    if has_non_ascii
        && all_latin1_supplement
        && (has_ascii_letter || decode_double_byte_mojibake(bytes, encoding_rs::GB18030).is_none())
    {
        return Some(decoded.to_string());
    }
    if has_3plus_utf8
        && !decoded
            .chars()
            .any(|c| (c as u32) < 0x20 && c != '\n' && c != '\r' && c != '\t')
    {
        return Some(decoded.to_string());
    }
    None
}

/// 尝试把伪 Latin-1 字节按 GB18030/BIG5 还原；只有候选足够像真实中文时才接受。
fn decode_double_byte_mojibake(
    bytes: &[u8],
    encoding: &'static encoding_rs::Encoding,
) -> Option<String> {
    let (decoded, had_errors) = encoding.decode_without_bom_handling(bytes);
    if had_errors {
        return None;
    }
    if decoded.chars().any(is_private_use) {
        return None;
    }
    if decoded
        .chars()
        .any(|c| (c as u32) < 0x20 && c != '\n' && c != '\r' && c != '\t')
    {
        return None;
    }

    let cjk_count = decoded.chars().filter(|ch| is_cjk_ideograph(*ch)).count();
    if cjk_count == 0 {
        return None;
    }
    // 西文重音词误解码通常只会产生一两个被字母包围的假 CJK；真实中文标签常有多字。
    let has_ascii_letter = bytes.iter().any(|b| b.is_ascii_alphabetic());
    if cjk_count < 2 && has_ascii_letter {
        return None;
    }
    if !has_clean_cjk(&decoded) {
        return None;
    }
    // 解码后按同一编码回写必须与原始字节一致，避免 decoder 的宽松替换造成误判。
    let (encoded, _, encode_errors) = encoding.encode(&decoded);
    if encode_errors || encoded.as_ref() != bytes {
        return None;
    }
    Some(decoded.into_owned())
}

/// 修复伪 Latin-1（0x80..=0xFF）错解码的中文或 UTF-8 标签；正常西文重音词与已正确解码文本保持不变。
pub(crate) fn repair_mojibake(raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut has_high_latin1 = false;
    let mut bytes = Vec::with_capacity(raw.len());
    for ch in raw.chars() {
        let code = ch as u32;
        if code > 0xFF {
            return raw.to_string();
        }
        if code >= 0x80 {
            has_high_latin1 = true;
        }
        bytes.push(code as u8);
    }
    if !has_high_latin1 {
        return raw.to_string();
    }

    if let Some(fixed) = decode_utf8_mojibake(&bytes) {
        return fixed;
    }
    if let Some(fixed) = decode_double_byte_mojibake(&bytes, encoding_rs::GB18030) {
        return fixed;
    }
    if let Some(fixed) = decode_double_byte_mojibake(&bytes, encoding_rs::BIG5) {
        return fixed;
    }
    raw.to_string()
}

// ─── 按需读取封面 / 歌词 ───

#[tauri::command]
pub async fn local_export_cover(file_path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || export_cover_inner(&file_path))
        .await
        .map_err(|e| e.to_string())?
}

/// 把内嵌封面写成缓存文件并返回其路径。
///
/// 返回本地路径而非 data URI：当前歌曲对象会整体写入 localStorage，
/// 内嵌封面中位数约 50KB、最大可到 900KB（base64 后 ×1.33），
/// 直接用 data URI 会撑爆 5MB 配额并连带破坏播放进度等持久化数据。
fn export_cover_inner(file_path: &str) -> Result<Option<String>, String> {
    // 缓存文件名已含「路径 + mtime + size」哈希，命中即说明是同一版本，无需再解析标签
    let cache_stem = cover_cache_stem(file_path);
    if let Some(cached) = find_cached_cover(&cache_stem) {
        return Ok(Some(cached));
    }

    let tagged = Probe::open(file_path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return Ok(None);
    };

    // 优先正面封面，没有就退回标签里的第一张图
    let picture = tag
        .get_picture_type(PictureType::CoverFront)
        .or_else(|| tag.pictures().first());
    let Some(picture) = picture else {
        return Ok(None);
    };

    let data = picture.data();
    if data.is_empty() {
        return Ok(None);
    }

    // 扩展名必须与实际图片格式一致：asset 协议按扩展名决定 Content-Type，
    // 大量内嵌封面的 MIME 字段为空（MimeType::Unknown），只能靠魔数嗅探兜底。
    let ext = picture
        .mime_type()
        .and_then(|m| m.ext())
        .unwrap_or_else(|| sniff_image_ext(data));
    let cache_file = cover_cache_dir().join(format!("{cache_stem}.{ext}"));

    if let Some(dir) = cache_file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&cache_file, data).map_err(|e| e.to_string())?;

    // 清掉同名旧文件（扩展名可能变化）
    let sibling_prefix = format!("{cache_stem}.");
    if let Some(dir) = cache_file.parent() {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with(&sibling_prefix) && path.as_path() != cache_file.as_path() {
                    let _ = fs::remove_file(path);
                }
            }
        }
        // 换标签后 stem 会整体变化，上面这步捞不到旧版本；按年龄裁剪兜底
        prune_stale_covers(dir);
    }

    Ok(Some(cache_file.to_string_lossy().to_string()))
}

/// 封面缓存保留天数
const COVER_CACHE_MAX_AGE_DAYS: u64 = 30;

/// 删除超过保留期的封面缓存。
///
/// 缓存文件名含 mtime+size 哈希，换标签或删除歌曲后旧文件再也匹配不上，
/// 只能按访问/修改时间回收；get_cache_size 与 clear_cache 都不覆盖该目录，
/// 不主动裁剪就会永久堆积。
fn prune_stale_covers(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let max_age = std::time::Duration::from_secs(COVER_CACHE_MAX_AGE_DAYS * 24 * 60 * 60);
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let stale = meta
            .modified()
            .ok()
            .and_then(|t| t.elapsed().ok())
            .map(|age| age > max_age)
            .unwrap_or(false);
        if stale {
            let _ = fs::remove_file(path);
        }
    }
}

/// 封面缓存目录（Windows 下为 %LOCALAPPDATA%\AnhePlayer\covers）
fn cover_cache_dir() -> PathBuf {
    dirs::cache_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("AnhePlayer")
        .join("covers")
}

/// 在缓存目录中查找已导出的封面，命中则直接复用。
/// 只用前缀会把「同名不同哈希」以外的文件也捞进来，这里要求文件名是
/// `<cache_stem>.<ext>` 的完整形态，扩展名为 2~5 位字母。
fn find_cached_cover(cache_stem: &str) -> Option<String> {
    let dir = cover_cache_dir();
    let entries = fs::read_dir(&dir).ok()?;
    let prefix = format!("{cache_stem}.");
    for entry in entries.flatten() {
        let path = entry.path();
        // 写入中途崩溃会留下 0 字节文件，不能当作有效缓存返回
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() == 0 {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(ext) = name.strip_prefix(&prefix) else {
            continue;
        };
        if !ext.is_empty() && ext.len() <= 5 && ext.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Some(path.to_string_lossy().to_string());
        }
    }
    None
}

/// 封面缓存文件名（不含扩展名）：按「音频路径 + 修改时间 + 大小」哈希，文件换标签后自动失效。
/// mtime 用毫秒：NTFS 精度远高于秒，同秒内改标签同时保持文件大小时秒级会误命中旧缓存。
fn cover_cache_stem(file_path: &str) -> String {
    let path = Path::new(file_path);
    let stamp = fs::metadata(path)
        .ok()
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("{}-{}", mtime, m.len())
        })
        .unwrap_or_else(|| "0-0".to_string());

    let stem = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let key = format!("{file_path}|{stamp}");
    let (h1, h2) = fnv1a_pair(&key);

    format!("{h1:08x}{h2:08x}-{}", sanitize_file_stem(&stem))
}

/// 与前端 hashPath 同款的 FNV-1a 双通道，纯本地用途无需密码学强度
fn fnv1a_pair(input: &str) -> (u32, u32) {
    let mut h1: u32 = 0x811c_9dc5;
    let mut h2: u32 = 0x2166_136b;
    for byte in input.as_bytes() {
        h1 = (h1 ^ *byte as u32).wrapping_mul(0x0100_0193);
        h2 = (h2 ^ *byte as u32).wrapping_mul(0x85eb_ca6b);
    }
    (h1, h2)
}

/// 文件名只保留 Windows 合法字符，中文等其它字符按原样保留以提高可读性
fn sanitize_file_stem(name: &str) -> String {
    let mut out: String = name
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    if out.chars().count() > 48 {
        out = out.chars().take(48).collect();
    }
    if out.trim_matches('_').is_empty() {
        out.push_str("cover");
    }
    out
}

/// 标签里的 MIME 缺失或不可用时，按魔数嗅探扩展名。
/// asset 协议按扩展名给 Content-Type，写错会导致图片解码失败。
fn sniff_image_ext(data: &[u8]) -> &'static str {
    if data.starts_with(&[0xFF, 0xD8]) {
        "jpg"
    } else if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        "png"
    } else if data.starts_with(b"GIF8") {
        "gif"
    } else if data.starts_with(b"BM") {
        "bmp"
    } else if data.starts_with(b"II*\0") || data.starts_with(b"MM\0*") {
        "tif"
    } else if data.len() > 12 && data.starts_with(b"RIFF") && &data[8..12] == b"WEBP" {
        "webp"
    } else if data.len() > 12 && &data[4..8] == b"ftyp" && &data[8..12] == b"avif" {
        "avif"
    } else {
        "jpg"
    }
}

#[tauri::command]
pub async fn local_cache_artwork_url(cache_key: String, url: String) -> Result<String, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("仅支持缓存 HTTP(S) 封面地址".to_string());
    }
    let (bytes, mime) = super::audio_tag::download_cover(&url).await?;
    tauri::async_runtime::spawn_blocking(move || {
        cache_matched_cover_bytes(&cache_key, &bytes, &mime)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn matched_cover_dir() -> PathBuf {
    dirs::data_local_dir()
        .or_else(dirs::cache_dir)
        .unwrap_or_else(std::env::temp_dir)
        .join("AnhePlayer")
        .join("matched-covers")
}

fn cache_matched_cover_bytes(
    cache_key: &str,
    bytes: &[u8],
    mime: &lofty::picture::MimeType,
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("封面内容为空".to_string());
    }
    let dir = matched_cover_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (h1, h2) = fnv1a_pair(cache_key);
    let stem = format!("{h1:08x}{h2:08x}");
    let ext = mime.ext().unwrap_or_else(|| sniff_image_ext(bytes));
    let target = dir.join(format!("{stem}.{ext}"));
    let target_str = target.to_string_lossy().to_string();
    super::fs_util::write_atomic(&target_str, bytes)?;

    let prefix = format!("{stem}.");
    if let Ok(entries) = fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with(&prefix) && p.as_path() != target.as_path() {
                let _ = fs::remove_file(p);
            }
        }
    }
    Ok(target_str)
}

#[tauri::command]
pub async fn local_export_cover_sidecar(
    audio_path: String,
    cover_source: Option<String>,
) -> Result<String, String> {
    let resolved_bytes = match cover_source
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(src) if src.starts_with("http://") || src.starts_with("https://") => {
            let (bytes, mime) = super::audio_tag::download_cover(&src).await?;
            let ext = mime
                .ext()
                .unwrap_or_else(|| sniff_image_ext(&bytes))
                .to_owned();
            Some((bytes, ext))
        }
        Some(src) if Path::new(&src).is_file() => {
            let bytes = fs::read(&src).map_err(|e| e.to_string())?;
            if bytes.is_empty() {
                return Err("封面文件为空".to_string());
            }
            let ext = sniff_image_ext(&bytes).to_owned();
            Some((bytes, ext))
        }
        _ => None,
    };

    tauri::async_runtime::spawn_blocking(move || export_sidecar_inner(&audio_path, resolved_bytes))
        .await
        .map_err(|e| e.to_string())?
}

fn export_sidecar_inner(
    audio_path: &str,
    resolved: Option<(Vec<u8>, String)>,
) -> Result<String, String> {
    let audio = Path::new(audio_path);
    let parent = audio
        .parent()
        .ok_or_else(|| "无法定位音频所在目录".to_string())?;
    let stem = audio
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "无效音频文件名".to_string())?;

    let (bytes, ext) = match resolved {
        Some(pair) => pair,
        None => {
            let tagged = Probe::open(audio_path)
                .map_err(|e| e.to_string())?
                .read()
                .map_err(|e| e.to_string())?;
            let tag = tagged
                .primary_tag()
                .or_else(|| tagged.first_tag())
                .ok_or_else(|| "当前音频没有可用封面".to_string())?;
            let picture = tag
                .get_picture_type(PictureType::CoverFront)
                .or_else(|| tag.pictures().first())
                .ok_or_else(|| "当前音频没有可用封面".to_string())?;
            let data = picture.data().to_vec();
            if data.is_empty() {
                return Err("内嵌封面内容为空".to_string());
            }
            let ext = picture
                .mime_type()
                .and_then(|m| m.ext())
                .unwrap_or_else(|| sniff_image_ext(&data))
                .to_owned();
            (data, ext)
        }
    };

    let target = parent.join(format!("{stem}.{ext}"));
    let target_str = target.to_string_lossy().to_string();
    super::fs_util::write_atomic(&target_str, &bytes)?;
    Ok(target_str)
}

#[tauri::command]
pub async fn local_read_lyric(file_path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || read_lyric_inner(&file_path))
        .await
        .map_err(|e| e.to_string())?
}

/// 读取内嵌歌词：ID3v2 → USLT、MP4 → ©lyr、Vorbis → UNSYNCEDLYRICS。
/// MP4 的 ©lyr 会同时映射到 Lyrics 与 UnsyncLyrics，按顺序取第一个非空文本。
fn read_lyric_inner(file_path: &str) -> Result<Option<String>, String> {
    let tagged = Probe::open(file_path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return Ok(None);
    };

    let text = tag
        .get_string(ItemKey::UnsyncLyrics)
        .or_else(|| tag.get_string(ItemKey::Lyrics))
        .map(repair_mojibake)
        .map(|s| s.trim().to_string());

    Ok(text.filter(|s| !s.is_empty()))
}

/// 扫描完整性回归：只用临时目录，不触碰用户曲库，也不做真实扫描。
#[cfg(test)]
mod scan_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("anhe-scan-{tag}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn scan(dir: &Path) -> ScanDirResult {
        local_scan_dir(
            dir.to_string_lossy().to_string(),
            None,
            Some(vec![".flac".into()]),
        )
        .unwrap()
    }

    #[test]
    fn complete_scan_has_no_incomplete_paths() {
        let dir = temp_dir("complete");
        fs::write(dir.join("a.flac"), b"1").unwrap();
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/b.flac"), b"22").unwrap();

        let result = scan(&dir);
        assert_eq!(result.files.len(), 2);
        assert!(result.incomplete_paths.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_root_is_incomplete_not_empty() {
        let dir = temp_dir("missing");
        let missing = dir.join("gone");
        let result = scan(&missing);
        assert!(result.files.is_empty());
        assert_eq!(result.incomplete_paths.len(), 1);
        assert_eq!(Path::new(&result.incomplete_paths[0]), missing);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn depth_truncation_marks_directory_incomplete() {
        let dir = temp_dir("depth");
        let mut deep = dir.clone();
        for i in 0..18 {
            deep.push(format!("d{i}"));
        }
        fs::create_dir_all(&deep).unwrap();

        let result = scan(&dir);
        assert!(result.files.is_empty());
        assert!(!result.incomplete_paths.is_empty());
        // 被标记的目录必须是深层文件的祖先，前端才能据此保住整棵子树的记录
        assert!(deep.starts_with(Path::new(&result.incomplete_paths[0])));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn repair_mojibake_recovers_gbk_and_preserves_latin1() {
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("石头记");
        let fake_latin1: String = gbk_bytes.iter().map(|&b| b as char).collect();
        assert_eq!(repair_mojibake(&fake_latin1), "石头记");

        let utf8_fake: String = "达明一派".as_bytes().iter().map(|&b| b as char).collect();
        assert_eq!(repair_mojibake(&utf8_fake), "达明一派");

        assert_eq!(repair_mojibake("Café"), "Café");
        assert_eq!(repair_mojibake("Éric"), "Éric");
        assert_eq!(repair_mojibake("Naïve"), "Naïve");
        assert_eq!(repair_mojibake("石头记"), "石头记");
        // 常见西文重音词不能被 GB18030/BIG5 误判为乱码
        assert_eq!(repair_mojibake("Füße"), "Füße");
        assert_eq!(repair_mojibake("Süß"), "Süß");
        assert_eq!(repair_mojibake("Été"), "Été");
        assert_eq!(repair_mojibake("Sigur Rós"), "Sigur Rós");
        assert_eq!(repair_mojibake("Björk"), "Björk");
        assert_eq!(repair_mojibake("Motörhead"), "Motörhead");
    }

    #[test]
    fn metadata_helpers_clean_placeholders_and_extract_year() {
        assert_eq!(clean_meta_text(Some("<unknown>")), None);
        assert_eq!(clean_meta_text(Some("未知歌手")), None);
        assert_eq!(clean_meta_text(Some("  ")), None);
        assert_eq!(clean_meta_text(Some("专辑名")), Some("专辑名".to_string()));
        assert_eq!(extract_year("2024-05-01"), Some("2024".to_string()));
        assert_eq!(extract_year("01/02/2023"), Some("2023".to_string()));
        assert_eq!(extract_year("未知年份"), None);
    }
}
