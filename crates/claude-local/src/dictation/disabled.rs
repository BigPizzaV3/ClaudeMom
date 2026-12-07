//! Linux 或未启用本地推理的构建使用同一组降级接口。
//! 模型状态始终为未就绪，请求转写时返回 503。

use serde_json::{Value, json};

use super::UNAVAILABLE;
#[cfg(feature = "dictation")]
use super::common::headers;
pub use super::common::model_dir;

pub use super::common::EngineError;

pub fn model_ready() -> bool {
    false
}

pub fn model_status() -> Value {
    json!({ "phase": "idle", "modelReady": false, "totalBytes": 0 })
}

pub async fn prepare_model() -> Result<Value, EngineError> {
    Err(EngineError::new(503, UNAVAILABLE))
}

#[cfg(feature = "dictation")]
pub mod engine {
    use std::sync::Arc;
    use tokio::sync::OwnedSemaphorePermit;

    pub use super::{EngineError, model_dir, model_ready, model_status, prepare_model};
    pub use crate::dictation::common::MAX_AUDIO_BODY_BYTES;

    pub async fn transcribe_wav_audio(
        _audio: &[u8],
        _language: &str,
    ) -> Result<String, EngineError> {
        Err(EngineError::new(503, super::UNAVAILABLE))
    }

    pub async fn transcribe_pcm16(
        _pcm: &[u8],
        _language: Option<&str>,
        _stream_guard: Option<Arc<OwnedSemaphorePermit>>,
    ) -> Result<String, EngineError> {
        Err(EngineError::new(503, super::UNAVAILABLE))
    }
}

#[cfg(feature = "dictation")]
pub mod server {
    use super::EngineError;
    use std::path::Path;
    use std::sync::Arc;

    // 凭据文件名和可用性回调与完整听写服务 server.rs 共用协议。
    pub const RECEIPT_FILE: &str = "dictation-helper.json";
    pub type Availability = Arc<dyn Fn() -> Result<(), EngineError> + Send + Sync>;

    pub fn ensure_running(_state_dir: &Path, _availability: Availability) -> anyhow::Result<u16> {
        Err(EngineError::new(503, super::UNAVAILABLE).into())
    }

    pub fn remove_receipt() {}
}

#[cfg(feature = "dictation")]
pub mod stream {
    use super::EngineError;
    pub use super::headers::{TOKEN_HEADER, header_value, is_websocket_upgrade};

    pub async fn serve(
        _stream: tokio::net::TcpStream,
        _method: &str,
        _raw_path: &str,
        _headers: &str,
        _read_ahead: Vec<u8>,
        _authorized: bool,
        _availability: Result<(), EngineError>,
    ) -> anyhow::Result<()> {
        Err(EngineError::new(503, super::UNAVAILABLE).into())
    }
}

#[cfg(all(test, feature = "dictation"))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn linux_dictation_symbols_return_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!engine::model_ready());
        assert_eq!(engine::model_status()["modelReady"], false);
        assert_eq!(engine::model_dir(), model_dir());
        assert_eq!(engine::MAX_AUDIO_BODY_BYTES, 25 * 1024 * 1024);
        assert_eq!(engine::prepare_model().await.unwrap_err().status, 503);
        assert_eq!(
            engine::transcribe_wav_audio(&[], "en")
                .await
                .unwrap_err()
                .status,
            503
        );
        assert_eq!(
            engine::transcribe_pcm16(&[], None, None)
                .await
                .unwrap_err()
                .status,
            503
        );
        let available: server::Availability = std::sync::Arc::new(|| Ok(()));
        assert!(server::ensure_running(dir.path(), available).is_err());
        server::remove_receipt();
        assert!(!dir.path().join(server::RECEIPT_FILE).exists());
        assert_eq!(EngineError::new(503, UNAVAILABLE).to_string(), UNAVAILABLE);
        let headers = "GET / HTTP/1.1\r\nConnection: upgrade\r\nUpgrade: websocket\r\n";
        assert!(stream::is_websocket_upgrade(headers));
        assert_eq!(
            stream::header_value(headers, "upgrade").as_deref(),
            Some("websocket")
        );
        assert_eq!(stream::TOKEN_HEADER, "X-Codex-Plus-Dictation-Token");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let client = tokio::net::TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let error = stream::serve(client, "GET", "/", headers, Vec::new(), true, Ok(()))
            .await
            .unwrap_err();
        assert_eq!(error.downcast::<EngineError>().unwrap().status, 503);
    }
}
