//! 共用 C 组件 `native/wma/include/anhe_wma.h` 的最小安全封装。
//!
//! 未接入原生库（缺少 `anhe_wma_native` cfg）时，入口统一返回
//! `WmaError::Unavailable`，不会生成未定义符号。

use std::ffi::{c_char, c_void};
use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(anhe_wma_native)]
use std::ffi::CString;

use serde::Serialize;

use super::error::WmaError;

pub const KIND_FLAC: i32 = 1;
pub const KIND_WAV: i32 = 2;

pub const CODE_OK: i32 = 0;
pub const CODE_INVALID: i32 = 1;
pub const CODE_UNSUPPORTED: i32 = 2;
pub const CODE_PROTECTED: i32 = 3;
pub const CODE_IO: i32 = 4;
pub const CODE_TOO_LARGE: i32 = 5;
pub const CODE_CANCELLED: i32 = 6;
/// 应用侧补充：本次构建没有链接原生库。
pub const CODE_UNAVAILABLE: i32 = -1;

/// 与 `anhe_wma.h` 的 `AnheWmaInfo` 二进制布局一致。
#[repr(C)]
pub struct AnheWmaInfo {
    pub duration_ms: i64,
    pub sample_rate: i32,
    pub channels: i32,
    pub bits_per_sample: i32,
    pub codec: i32,
    pub title: [c_char; 512],
    pub artist: [c_char; 512],
    pub album: [c_char; 512],
}

/// 探测/转码返回的媒体信息（UTF-8 字符串，空字段为 `None`）。
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WmaProbeInfo {
    pub duration_ms: i64,
    pub sample_rate: i32,
    pub channels: i32,
    pub bits_per_sample: i32,
    pub codec: i32,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
}

/// 原生库是否已接入本次构建。
pub const fn is_available() -> bool {
    cfg!(anhe_wma_native)
}

/// 读取 C 字符数组中的 NUL 结尾 UTF-8 字符串。
fn c_field(buf: &[c_char]) -> Option<String> {
    let mut bytes = Vec::with_capacity(buf.len());
    for ch in buf {
        let byte = *ch as u8;
        if byte == 0 {
            break;
        }
        bytes.push(byte);
    }
    let text = String::from_utf8_lossy(&bytes).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

impl From<&AnheWmaInfo> for WmaProbeInfo {
    fn from(info: &AnheWmaInfo) -> Self {
        Self {
            duration_ms: info.duration_ms,
            sample_rate: info.sample_rate,
            channels: info.channels,
            bits_per_sample: info.bits_per_sample,
            codec: info.codec,
            title: c_field(&info.title),
            artist: c_field(&info.artist),
            album: c_field(&info.album),
        }
    }
}

unsafe extern "C" fn cancel_flag_is_set(opaque: *mut c_void) -> i32 {
    if opaque.is_null() {
        return 0;
    }
    // SAFETY: 调用方保证 opaque 指向生命周期覆盖整个 prepare 调用的 AtomicBool。
    let flag = unsafe { &*(opaque as *const AtomicBool) };
    i32::from(flag.load(Ordering::Relaxed))
}

#[cfg(anhe_wma_native)]
mod native {
    use std::ffi::{c_char, c_void};

    use super::AnheWmaInfo;

    pub type CancelFn = unsafe extern "C" fn(*mut c_void) -> i32;

    extern "C" {
        pub fn anhe_wma_probe(input: *const c_char, out: *mut AnheWmaInfo) -> i32;
        pub fn anhe_wma_prepare(
            input: *const c_char,
            output: *const c_char,
            kind: i32,
            max_output_bytes: i64,
            should_cancel: Option<CancelFn>,
            opaque: *mut c_void,
            out: *mut AnheWmaInfo,
        ) -> i32;
    }
}

#[cfg(anhe_wma_native)]
pub fn probe(input: &str) -> Result<WmaProbeInfo, WmaError> {
    let c_input = CString::new(input).map_err(|_| WmaError::Invalid)?;
    let mut info: AnheWmaInfo = unsafe { std::mem::zeroed() };
    // SAFETY: 路径是 NUL 结尾的 UTF-8 字符串，out 指向有效且已初始化的结构体。
    let code = unsafe { native::anhe_wma_probe(c_input.as_ptr(), &mut info) };
    if code != CODE_OK {
        return Err(WmaError::from_code(code));
    }
    Ok(WmaProbeInfo::from(&info))
}

#[cfg(not(anhe_wma_native))]
pub fn probe(_input: &str) -> Result<WmaProbeInfo, WmaError> {
    Err(WmaError::Unavailable)
}

#[cfg(anhe_wma_native)]
pub fn prepare(
    input: &str,
    output: &str,
    kind: i32,
    max_output_bytes: i64,
    cancel: &AtomicBool,
) -> Result<WmaProbeInfo, WmaError> {
    // 约束：output 必须是调用方专用的、尚不存在的暂存路径。
    let c_input = CString::new(input).map_err(|_| WmaError::Invalid)?;
    let c_output = CString::new(output).map_err(|_| WmaError::Invalid)?;
    let opaque = cancel as *const AtomicBool as *mut c_void;
    let mut info: AnheWmaInfo = unsafe { std::mem::zeroed() };
    // SAFETY: 两个路径都是 NUL 结尾的 UTF-8 字符串；cancel 的生命周期覆盖整个调用。
    let code = unsafe {
        native::anhe_wma_prepare(
            c_input.as_ptr(),
            c_output.as_ptr(),
            kind,
            max_output_bytes,
            Some(cancel_flag_is_set),
            opaque,
            &mut info,
        )
    };
    if code != CODE_OK {
        return Err(WmaError::from_code(code));
    }
    Ok(WmaProbeInfo::from(&info))
}

#[cfg(not(anhe_wma_native))]
pub fn prepare(
    _input: &str,
    _output: &str,
    _kind: i32,
    _max_output_bytes: i64,
    _cancel: &AtomicBool,
) -> Result<WmaProbeInfo, WmaError> {
    Err(WmaError::Unavailable)
}
