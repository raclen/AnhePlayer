// 音频标签写入：下载完成后嵌入封面与歌词（lofty 多格式尽力而为）。
//
// - write_audio_meta：封面 URL 由 Rust 侧直接下载（http_request 通道只支持文本，二进制走不了）；
//   歌词与封面按文件主标签格式写入：
//      mp3 → ID3v2（USLT 歌词帧 + APIC 封面帧）
//      m4a → MP4 ilst（©lyr 歌词 + covr 封面）
//      flac/ogg/opus → VorbisComments（UNSYNCEDLYRICS / METADATA_BLOCK_PICTURE）
// - 无主标签时按文件格式新建标签容器；任一环节失败只返回 Err，由前端告警，不影响已完成的下载。

use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::items::Timestamp;
use lofty::tag::{Accessor, ItemKey, Tag};

use super::network;

static TAG_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 落盘时同时写入的音频文本标签；所有字段可选，旧调用方不传即保持原行为。
#[derive(Default)]
struct TextTags {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    year: Option<u16>,
    track: Option<u32>,
    disc: Option<u32>,
    genre: Option<String>,
}

impl TextTags {
    fn has_any(&self) -> bool {
        self.title.is_some()
            || self.artist.is_some()
            || self.album.is_some()
            || self.year.is_some()
            || self.track.is_some()
            || self.disc.is_some()
            || self.genre.is_some()
    }
}

fn clean_text(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

/// 只取前四位连续数字作为年份，避免把 "2024-05-01" 整体塞进 ID3 日期字段。
fn parse_year(value: &str) -> Option<u16> {
    let bytes = value.as_bytes();
    for window in bytes.windows(4) {
        if !window.iter().all(u8::is_ascii_digit) {
            continue;
        }
        let Ok(year) = std::str::from_utf8(window).ok()?.parse::<u16>() else {
            continue;
        };
        if (1000..=9999).contains(&year) {
            return Some(year);
        }
    }
    None
}

#[tauri::command]
pub async fn write_audio_meta(
    file_path: String,
    cover_url: Option<String>,
    lyrics: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    year: Option<String>,
    track: Option<u32>,
    disc: Option<u32>,
    genre: Option<String>,
) -> Result<(), String> {
    let lyrics = clean_text(lyrics);
    let text_tags = TextTags {
        title: clean_text(title),
        artist: clean_text(artist),
        album: clean_text(album),
        year: clean_text(year).and_then(|value| parse_year(&value)),
        track: track.filter(|value| *value > 0),
        disc: disc.filter(|value| *value > 0),
        genre: clean_text(genre),
    };

    // 封面支持在线 URL 或本机已有图片文件路径；失败仅意味着这次只写文本
    let cover = match cover_url
        .map(|u| u.trim().to_string())
        .filter(|u| !u.is_empty())
    {
        Some(src) if src.starts_with("http://") || src.starts_with("https://") => {
            download_cover(&src).await.ok()
        }
        Some(src) if Path::new(&src).is_file() => read_local_cover(&src).ok(),
        _ => None,
    };

    if cover.is_none() && lyrics.is_none() && !text_tags.has_any() {
        return Ok(());
    }

    // lofty 读写是同步 IO，放到阻塞线程池执行
    tauri::async_runtime::spawn_blocking(move || write_tags(&file_path, cover, lyrics, text_tags))
        .await
        .map_err(|e| e.to_string())?
}

fn read_local_cover(path: &str) -> Result<(Vec<u8>, MimeType), String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if bytes.is_empty() {
        return Err("封面文件为空".to_string());
    }
    let mime = guess_mime("", path, &bytes);
    Ok((bytes, mime))
}

pub(crate) async fn download_cover(url: &str) -> Result<(Vec<u8>, MimeType), String> {
    let settings = network::read_settings();
    let client = network::apply(
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .timeout(Duration::from_secs(15)),
        &settings,
    )
    .build()
    .map_err(|e| e.to_string())?;

    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    if bytes.is_empty() {
        return Err("封面内容为空".to_string());
    }
    let mime = guess_mime(&content_type, url, &bytes);
    Ok((bytes, mime))
}

/// 推断封面 MIME：优先 Content-Type，其次魔数嗅探，最后按 URL 后缀兜底为 JPEG
fn guess_mime(content_type: &str, url: &str, bytes: &[u8]) -> MimeType {
    let ct = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if ct.starts_with("image/") {
        return MimeType::from_str(&ct);
    }
    if bytes.starts_with(&[0xFF, 0xD8]) {
        return MimeType::Jpeg;
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return MimeType::Png;
    }
    if bytes.len() > 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        return MimeType::from_str("image/webp");
    }
    let path_part = url.split('?').next().unwrap_or("").to_lowercase();
    if path_part.ends_with(".png") {
        return MimeType::Png;
    }
    MimeType::Jpeg
}

fn write_tags(
    file_path: &str,
    cover: Option<(Vec<u8>, MimeType)>,
    lyrics: Option<String>,
    text_tags: TextTags,
) -> Result<(), String> {
    let src = Path::new(file_path);
    let parent = src
        .parent()
        .ok_or_else(|| "无法定位音频所在目录".to_string())?;
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .unwrap_or("tmp");
    let seq = TAG_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".anhe_tag_{}_{}.{}", std::process::id(), seq, ext));

    fs::copy(src, &tmp_path).map_err(|e| e.to_string())?;

    let write_res = (|| -> Result<(), String> {
        let mut tagged = Probe::open(&tmp_path)
            .map_err(|e| e.to_string())?
            .read()
            .map_err(|e| e.to_string())?;

        // 无主标签时按文件格式新建（mp3 → ID3v2，m4a → MP4 ilst，flac/ogg → VorbisComments）
        if tagged.primary_tag().is_none() {
            let tag_type = tagged.primary_tag_type();
            tagged.insert_tag(Tag::new(tag_type));
        }

        let tag = tagged
            .primary_tag_mut()
            .ok_or_else(|| "无法创建标签容器".to_string())?;

        // 文本标签只在调用方传入非空值时写入，避免把已有标签清空。
        if let Some(value) = text_tags.title {
            tag.set_title(value);
        }
        if let Some(value) = text_tags.artist {
            tag.set_artist(value);
        }
        if let Some(value) = text_tags.album {
            tag.set_album(value);
        }
        if let Some(value) = text_tags.genre {
            tag.set_genre(value);
        }
        if let Some(value) = text_tags.track {
            tag.set_track(value);
        }
        if let Some(value) = text_tags.disc {
            tag.set_disk(value);
        }
        if let Some(year) = text_tags.year {
            tag.set_date(Timestamp {
                year,
                ..Default::default()
            });
        }

        if let Some(text) = lyrics {
            // UnsyncLyrics：ID3v2 → USLT 帧，MP4 → ©lyr，Vorbis → UNSYNCEDLYRICS
            tag.insert_text(ItemKey::UnsyncLyrics, text);
        }

        if let Some((data, mime)) = cover {
            // 先清掉同类旧封面再写入，避免重复图
            tag.remove_picture_type(PictureType::CoverFront);
            tag.push_picture(
                Picture::unchecked(data)
                    .pic_type(PictureType::CoverFront)
                    .mime_type(mime)
                    .description("Cover")
                    .build(),
            );
        }

        tagged
            .save_to_path(&tmp_path, WriteOptions::default())
            .map_err(|e| e.to_string())?;

        let meta = fs::metadata(&tmp_path).map_err(|e| e.to_string())?;
        if meta.len() == 0 {
            return Err("写入后的音频副本为空".to_string());
        }
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    if fs::rename(&tmp_path, src).is_err() {
        let copy_res = fs::copy(&tmp_path, src)
            .map(|_| ())
            .map_err(|e| e.to_string());
        let _ = fs::remove_file(&tmp_path);
        return copy_res;
    }

    Ok(())
}
