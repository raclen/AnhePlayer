//! WMA 组件的错误码与对外错误载荷。
//!
//! 错误码与 `native/wma/include/anhe_wma.h` 保持一致；`UNAVAILABLE`/`INTERNAL`
//! 是应用侧补充，不会传给共用 C 组件。

use serde::Serialize;

use super::ffi;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WmaError {
    Invalid,
    Unsupported,
    Protected,
    Io,
    TooLarge,
    Cancelled,
    Unavailable,
    Internal,
}

impl WmaError {
    pub fn from_code(code: i32) -> Self {
        match code {
            ffi::CODE_INVALID => Self::Invalid,
            ffi::CODE_UNSUPPORTED => Self::Unsupported,
            ffi::CODE_PROTECTED => Self::Protected,
            ffi::CODE_IO => Self::Io,
            ffi::CODE_TOO_LARGE => Self::TooLarge,
            ffi::CODE_CANCELLED => Self::Cancelled,
            ffi::CODE_UNAVAILABLE => Self::Unavailable,
            _ => Self::Internal,
        }
    }

    pub fn code(self) -> i32 {
        match self {
            Self::Invalid => ffi::CODE_INVALID,
            Self::Unsupported => ffi::CODE_UNSUPPORTED,
            Self::Protected => ffi::CODE_PROTECTED,
            Self::Io => ffi::CODE_IO,
            Self::TooLarge => ffi::CODE_TOO_LARGE,
            Self::Cancelled => ffi::CODE_CANCELLED,
            Self::Unavailable => ffi::CODE_UNAVAILABLE,
            Self::Internal => -2,
        }
    }

    /// 稳定的英文原因，写入日志/前端错误对象，不随文案变化。
    pub fn reason(self) -> &'static str {
        match self {
            Self::Invalid => "invalid",
            Self::Unsupported => "unsupported",
            Self::Protected => "protected",
            Self::Io => "io",
            Self::TooLarge => "too_large",
            Self::Cancelled => "cancelled",
            Self::Unavailable => "unavailable",
            Self::Internal => "internal",
        }
    }

    pub fn is_cancelled(self) -> bool {
        matches!(self, Self::Cancelled)
    }
}

/// Tauri 命令的 `Err` 载荷；前端用 `code` 选择明确原因，不解析文案。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WmaErrorPayload {
    pub code: i32,
    pub reason: &'static str,
    pub message: &'static str,
}

impl From<WmaError> for WmaErrorPayload {
    fn from(error: WmaError) -> Self {
        Self {
            code: error.code(),
            reason: error.reason(),
            message: match error {
                WmaError::Invalid => "不是有效的 WMA 文件",
                WmaError::Unsupported => "不支持的 WMA 编码（仅支持 Standard / Pro / Lossless）",
                WmaError::Protected => "该 WMA 受 DRM 保护，无法播放",
                WmaError::Io => "读取或转换 WMA 文件失败",
                WmaError::TooLarge => "转换后的音频超过缓存上限",
                WmaError::Cancelled => "WMA 转换已取消",
                WmaError::Unavailable => "当前构建未包含 WMA 解码组件",
                WmaError::Internal => "WMA 组件内部错误",
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_native_code_maps_back_to_itself() {
        for code in [
            ffi::CODE_INVALID,
            ffi::CODE_UNSUPPORTED,
            ffi::CODE_PROTECTED,
            ffi::CODE_IO,
            ffi::CODE_TOO_LARGE,
            ffi::CODE_CANCELLED,
            ffi::CODE_UNAVAILABLE,
        ] {
            assert_eq!(WmaError::from_code(code).code(), code);
        }
        assert_eq!(WmaError::from_code(999), WmaError::Internal);
        assert_eq!(WmaError::from_code(999).code(), -2);
    }

    #[test]
    fn payload_keeps_stable_reason() {
        let payload = WmaErrorPayload::from(WmaError::Unsupported);
        assert_eq!(payload.code, 2);
        assert_eq!(payload.reason, "unsupported");
    }
}
