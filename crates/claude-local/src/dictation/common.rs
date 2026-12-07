//! 听写接口共用的错误类型、模型目录和 HTTP 请求头。

use std::path::PathBuf;

pub const UNAVAILABLE: &str = "此构建不支持本地听写";

/// 模型目录：`$CODEX_HOME`（绝对路径时）或 `~/.codex` 下的 `speech-to-text/sensevoice-onnx`。
pub fn model_dir() -> PathBuf {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && path.is_dir())
        .or_else(|| crate::user_dirs::BaseDirs::new().map(|dirs| dirs.home_dir().join(".codex")))
        .unwrap_or_else(|| PathBuf::from(".codex"));
    home.join("speech-to-text").join("sensevoice-onnx")
}

/// 转写失败：`status` 用 HTTP 状态码表达类别（400 输入、403 未启用、429 忙、503 模型未就绪等）。
#[derive(Debug, Clone)]
pub struct EngineError {
    pub status: u16,
    pub message: String,
}

impl EngineError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for EngineError {}

/// 单次转写的音频上限（与 Codex++ 的听写接口一致）。
#[cfg(feature = "dictation")]
pub const MAX_AUDIO_BODY_BYTES: usize = 25 * 1024 * 1024;

#[cfg(feature = "dictation")]
pub(super) mod headers {
    /// 本地兼容服务连接听写服务时使用的令牌头。
    pub const TOKEN_HEADER: &str = "X-Codex-Plus-Dictation-Token";

    /// 请求头里取一个值（大小写不敏感，空值当没有）。
    pub fn header_value(headers: &str, header_name: &str) -> Option<String> {
        headers
            .lines()
            .skip(1)
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case(header_name)
                    .then(|| value.trim().to_string())
            })
            .filter(|value| !value.is_empty())
    }

    pub fn is_websocket_upgrade(raw_headers: &str) -> bool {
        let header = |name: &str| {
            raw_headers
                .lines()
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .find(|(key, _)| key.trim().eq_ignore_ascii_case(name))
                .map(|(_, value)| value.trim().to_ascii_lowercase())
        };
        header("upgrade").is_some_and(|value| value == "websocket")
            && header("connection")
                .is_some_and(|value| value.split(',').any(|item| item.trim() == "upgrade"))
    }
}
