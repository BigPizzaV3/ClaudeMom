//! Claude Desktop 本地接入核心：macOS / Windows 支持完整功能模式与 3p 网关，Linux 支持 3p 网关模式。
//!
//! ClaudeMom 与 Codex++ 共用这一份。宿主实现 [`Host`]（状态目录、设置、上游、听写服务），
//! 进程启动时 [`install_host`] 一次，然后调用 [`status`] / [`configure`] / [`perform`] 等。

mod backend;
mod capabilities;
mod platform;
#[cfg(target_os = "linux")]
mod profile_transaction;
pub mod cli_import;
pub mod desktop;
pub mod extensions;
pub mod fsutil;
mod host;
pub mod node;
pub mod session_sync;
pub mod settings;
pub mod sysproxy;
#[doc(hidden)]
pub mod test_sandbox;
pub mod user_dirs;
#[cfg(windows)]
pub mod winproc;

pub mod dictation;

pub use backend::{
    ClaudeLocalResult, ClaudeLocalStatus, TakeoverOutcome, TemplateVersion, configure,
    configure_patch, desktop_process_listing, friendly_model_name, inherited_context_tokens,
    launch_claude, perform, perform_with_capabilities, pick_context_tokens, private_dir,
    reap_stale_proxy, remote_info, resume_attached_proxy, shutdown_on_exit, status,
    status_with_capabilities, stop_backend, try_takeover_unmanaged_desktop,
};
#[cfg(target_os = "linux")]
pub use backend::{release_proxy_on_exit, shutdown};
#[cfg(target_os = "linux")]
pub use capabilities::normalize_linux_settings;
pub use capabilities::ClaudeLocalCapabilities;
pub use host::{Host, Upstream, install_host};
pub use settings::ClaudeLocalSettings;

/// Windows 上启动子进程不弹控制台窗口。
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x08000000;

/// 测试不许碰用户的真实目录：main 之前进家目录沙箱（见 `claude_local::test_sandbox`）。
#[cfg(test)]
#[ctor::ctor]
fn enter_test_sandbox() {
    test_sandbox::enter();
}
