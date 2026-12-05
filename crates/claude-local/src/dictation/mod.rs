//! 本地听写（SenseVoice）：转写引擎、Claude 原生听写的流式协议、独立的本机听写服务。

mod common;
pub use common::UNAVAILABLE;

#[cfg(all(feature = "dictation", not(target_os = "linux")))]
pub mod engine;
#[cfg(all(feature = "dictation", not(target_os = "linux")))]
pub mod server;
#[cfg(all(feature = "dictation", not(target_os = "linux")))]
pub mod stream;

#[cfg(all(feature = "dictation", not(target_os = "linux")))]
pub use engine::{EngineError, model_dir, model_ready, model_status, prepare_model};

#[cfg(not(all(feature = "dictation", not(target_os = "linux"))))]
mod disabled;
#[cfg(not(all(feature = "dictation", not(target_os = "linux"))))]
pub use disabled::*;
