use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// 临时文件序号：并发写同一目标时避免临时文件互相覆盖
static WRITE_SEQ: AtomicU64 = AtomicU64::new(0);

/// 原子写：先写同目录临时文件，再 rename 覆盖目标。
/// 写入过程（断电/强杀）不会截断已有文件；rename 失败会短暂重试，
/// 仍失败则清理临时文件并返回错误，不回退为直接覆盖写。
pub(crate) fn write_atomic(path: &str, bytes: &[u8]) -> Result<(), String> {
    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = format!("{}.{}-{}.tmp", path, std::process::id(), seq);
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    for attempt in 0..3 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                if attempt == 2 {
                    let _ = fs::remove_file(&tmp);
                    return Err(err.to_string());
                }
                // Windows 上目标文件可能被杀毒/其他进程短暂占用，稍候重试
                std::thread::sleep(Duration::from_millis(20 * (attempt as u64 + 1)));
            }
        }
    }
    Err("atomic write failed".to_string())
}

#[tauri::command]
pub fn fs_write_file(
    path: String,
    content: serde_json::Value,
    is_binary: bool,
) -> Result<(), String> {
    if is_binary {
        if let Some(arr) = content.as_array() {
            let bytes: Vec<u8> = arr
                .iter()
                .filter_map(|v| v.as_u64().map(|n| n as u8))
                .collect();
            return write_atomic(&path, &bytes);
        }
    }
    if let Some(s) = content.as_str() {
        return write_atomic(&path, s.as_bytes());
    }
    Err("Invalid content format".to_string())
}

/// 排他创建空文件：成功返回 true，已存在返回 false。
/// 供下载等场景「占住」目标路径，避免并发任务同时选中同一文件名互相覆盖。
#[tauri::command]
pub fn fs_create_exclusive(path: String) -> Result<bool, String> {
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(err) => Err(err.to_string()),
    }
}

fn decode_text_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    let without_utf8_bom = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(without_utf8_bom) {
        return text.trim_start_matches('\u{FEFF}').to_string();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let (text, _, _) = encoding_rs::UTF_16LE.decode(rest);
        return text.into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let (text, _, _) = encoding_rs::UTF_16BE.decode(rest);
        return text.into_owned();
    }
    let (gb_text, gb_err) = encoding_rs::GB18030.decode_without_bom_handling(bytes);
    if !gb_err {
        return gb_text.trim_start_matches('\u{FEFF}').to_string();
    }
    let (big5_text, big5_err) = encoding_rs::BIG5.decode_without_bom_handling(bytes);
    if !big5_err {
        return big5_text.trim_start_matches('\u{FEFF}').to_string();
    }
    String::from_utf8_lossy(without_utf8_bom)
        .trim_start_matches('\u{FEFF}')
        .to_string()
}

#[tauri::command]
pub fn fs_read_file(path: String, encoding: Option<String>) -> Result<serde_json::Value, String> {
    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    if encoding.is_some() {
        return Ok(serde_json::Value::String(decode_text_bytes(&bytes)));
    }
    let json_bytes: Vec<serde_json::Value> = bytes
        .into_iter()
        .map(|b| serde_json::Value::from(b))
        .collect();
    Ok(serde_json::Value::Array(json_bytes))
}

/// 读取文件头部指定字节数（上限 64KB），供下载文件头校验使用
#[tauri::command]
pub fn fs_read_head(path: String, length: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut file = fs::File::open(&path).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; length.min(65536)];
    let n = file.read(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(n);
    Ok(buf)
}

#[tauri::command]
pub fn fs_is_file(path: String) -> bool {
    Path::new(&path).is_file()
}

#[tauri::command]
pub fn fs_is_folder(path: String) -> bool {
    Path::new(&path).is_dir()
}

#[tauri::command]
pub fn fs_remove(path: String) -> Result<(), String> {
    let p = Path::new(&path);
    if p.is_dir() {
        fs::remove_dir_all(p).map_err(|e| e.to_string())
    } else if p.is_file() {
        fs::remove_file(p).map_err(|e| e.to_string())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub fn fs_mkdir(path: String) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn fs_copy_file(src: String, dest: String) -> Result<(), String> {
    fs::copy(src, dest).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn fs_read_dir(path: String) -> Result<Vec<String>, String> {
    let entries = fs::read_dir(path).map_err(|e| e.to_string())?;
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if let Ok(name) = entry.file_name().into_string() {
            names.push(name);
        }
    }
    Ok(names)
}

#[tauri::command]
pub fn fs_rename(src: String, dest: String) -> Result<(), String> {
    fs::rename(src, dest).map_err(|e| e.to_string())
}
