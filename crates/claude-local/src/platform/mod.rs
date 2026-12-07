//! 平台专用的客户端探测与进程操作。

#[cfg(target_os = "linux")]
pub(crate) mod linux;
