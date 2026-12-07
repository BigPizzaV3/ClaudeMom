//! 向管理界面报告编译、平台支持与就绪状态，独立于公共 Host 和状态结构。

use serde::Serialize;

use crate::ClaudeLocalStatus;

/// 管理界面消费的平台能力与本次启动条件。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeLocalCapabilities {
    pub platform: &'static str,
    pub profile_blocked: bool,
    pub supports_one_p: bool,
    pub supports_extensions: bool,
    pub supports_localization: bool,
    pub supports_dictation: bool,
    pub supports_native_desktop: bool,
    pub can_launch_three_p: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub three_p_block_reason: Option<String>,
    pub can_launch_one_p: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub one_p_block_reason: Option<String>,
}

/// 支持录制版（1p）与本机版（3p）双模式的平台：macOS、Windows、Linux。
pub(crate) const ONE_P_PLATFORM: bool =
    cfg!(any(target_os = "macos", windows, target_os = "linux"));
/// 具备原生桌面特性（Cowork、电脑控制、后台模式、Quick Write、录屏示教、模拟器、Artifact App、自动接管、开机自启）的平台。
pub(crate) const NATIVE_DESKTOP_PLATFORM: bool = cfg!(any(target_os = "macos", windows));
/// 编入本地听写（SenseVoice）的平台。
pub(crate) const SUPPORTS_VOICE: bool = NATIVE_DESKTOP_PLATFORM && cfg!(feature = "dictation");

pub(crate) fn capabilities_with_profile(
    status: &ClaudeLocalStatus,
    profile_blocked: bool,
    one_p_extra_block: Option<String>,
) -> ClaudeLocalCapabilities {
    // Linux 从 ASAR 确认版本；找到启动器但读不到版本时还不能启动。
    let base_block_reason = if !ONE_P_PLATFORM {
        Some("当前平台不支持 Claude 本地服务".into())
    } else if profile_blocked {
        Some("Claude 配置正被占用或暂不可用".into())
    } else if status.pending_profile_restore {
        Some("需要先停止并恢复 Claude 配置".into())
    } else if !status.supported {
        Some("没有找到 Claude Desktop".into())
    } else if cfg!(target_os = "linux") && status.version.is_empty() {
        Some("无法读取 Claude Desktop 版本信息（app.asar）".into())
    } else if !status.node_available {
        Some("需要 Node.js（支持 fetch 与 WebSocket 的版本）".into())
    } else {
        None
    };
    let can_launch_three_p = base_block_reason.is_none();
    let three_p_block_reason = base_block_reason.clone();
    let one_p_block_reason = base_block_reason.or(one_p_extra_block).or_else(|| {
        (ONE_P_PLATFORM && !status.ca_trusted).then(|| "首次使用需要信任本地证书".into())
    });
    let can_launch_one_p = one_p_block_reason.is_none();

    ClaudeLocalCapabilities {
        platform: std::env::consts::OS,
        profile_blocked,
        supports_one_p: ONE_P_PLATFORM,
        supports_extensions: ONE_P_PLATFORM,
        supports_localization: ONE_P_PLATFORM,
        supports_dictation: SUPPORTS_VOICE,
        supports_native_desktop: NATIVE_DESKTOP_PLATFORM,
        can_launch_three_p,
        three_p_block_reason,
        can_launch_one_p,
        one_p_block_reason,
    }
}

// ── Linux 设置与操作校验 ──────────────────────────────

/// 在访问宿主或修改配置前检查此操作是否可用。
#[cfg(target_os = "linux")]
pub(crate) fn check_linux_action(
    action: &str,
    config: Option<&crate::ClaudeLocalSettings>,
) -> anyhow::Result<()> {
    match action {
        "launch" => {
            let config = config
                .filter(|config| config.enabled)
                .ok_or_else(|| anyhow::anyhow!("请先开启 Claude 本地服务"))?;
            validate_linux_config(config)?;
        }
        "stop" | "prepare" | "trust" | "untrust" | "sync_sessions" => {}
        "trust_machine" => anyhow::bail!("本机根证书信任仅支持 Windows"),
        _ => anyhow::bail!("未知的 Claude 本地服务操作"),
    }
    Ok(())
}

/// Linux 暂不支持的 10 个原生桌面开关；其余 1p / 3p 配置（含内置浏览器、并行子会话）均允许读写。
#[cfg(target_os = "linux")]
macro_rules! linux_flags {
    ($config:expr) => {{
        let crate::ClaudeLocalSettings {
            voice_input,
            computer_use,
            background_mode,
            force_background_mode,
            cowork,
            auto_takeover,
            quick_write,
            watch_record,
            simulator,
            artifact_apps,
            enabled: _,
            model: _,
            localization: _,
            hub_home: _,
            import_cli_sessions: _,
            session_sync: _,
            three_p_mode: _,
            template: _,
            display_name: _,
            email: _,
            plan: _,
            list_all_models: _,
            hide_unrouted_models: _,
            code_share_home: _,
            remote_control: _,
            remote_control_lan: _,
            remote_control_port: _,
            builtin_browser: _,
            side_sessions: _,
        } = $config;
        [
            ("voiceInput", voice_input),
            ("computerUse", computer_use),
            ("backgroundMode", background_mode),
            ("forceBackgroundMode", force_background_mode),
            ("cowork", cowork),
            ("autoTakeover", auto_takeover),
            ("quickWrite", quick_write),
            ("watchRecord", watch_record),
            ("simulator", simulator),
            ("artifactApps", artifact_apps),
        ]
    }};
}

/// Linux 支持录制版（1p）与本机版（3p），仅关闭当前平台不支持的 10 个开关；原始值保留在宿主设置中。
#[cfg(target_os = "linux")]
pub fn normalize_linux_settings(settings: &mut crate::ClaudeLocalSettings) {
    for (_, value) in linux_flags!(settings) {
        *value = false;
    }
}

/// 启动与重连共用同一组 Linux 平台限制。
#[cfg(target_os = "linux")]
pub(crate) fn validate_linux_config(config: &crate::ClaudeLocalSettings) -> anyhow::Result<()> {
    for (name, value) in linux_flags!(config) {
        anyhow::ensure!(!*value, "Linux 暂不支持 {name}");
    }
    Ok(())
}

/// 跨平台配置可保留历史值；Linux 允许关闭不支持的选项，禁止新启用。
#[cfg(target_os = "linux")]
pub(crate) fn validate_linux_changes(
    previous: &crate::ClaudeLocalSettings,
    config: &crate::ClaudeLocalSettings,
) -> anyhow::Result<()> {
    for ((name, requested), (_, before)) in
        linux_flags!(config).into_iter().zip(linux_flags!(previous))
    {
        anyhow::ensure!(!*requested || *before, "Linux 暂不支持 {name}");
    }
    Ok(())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    fn sample_status() -> ClaudeLocalStatus {
        ClaudeLocalStatus {
            supported: false,
            source_app: String::new(),
            version: String::new(),
            claude_running: false,
            running: false,
            local_process: false,
            pending_profile_restore: false,
            connected: false,
            port: None,
            ca_ready: false,
            ca_trusted: false,
            ca_revocable: false,
            ca_machine_supported: false,
            ca_machine_trusted: false,
            templates: Vec::new(),
            node_available: true,
            dictation_ready: false,
            config: Default::default(),
            models: Vec::new(),
            context_window: None,
            hidden_models: Vec::new(),
            warning: None,
            warning_is_upstream: false,
            needs_restart: false,
        }
    }

    #[test]
    fn linux_allows_dual_mode_settings_and_normalizes_only_ten_unsupported_flags() {
        let mut settings = crate::ClaudeLocalSettings {
            enabled: true,
            three_p_mode: false,
            localization: true,
            hub_home: true,
            import_cli_sessions: true,
            code_share_home: Some(false),
            session_sync: true,
            hide_unrouted_models: false,
            builtin_browser: true,
            side_sessions: true,
            remote_control: true,
            remote_control_lan: true,
            remote_control_port: 8787,
            template: "a4ced7f85b".into(),
            display_name: "Ada".into(),
            email: "ada@example.com".into(),
            plan: "pro".into(),
            voice_input: true,
            computer_use: true,
            background_mode: true,
            force_background_mode: true,
            cowork: true,
            auto_takeover: true,
            quick_write: true,
            watch_record: true,
            simulator: true,
            artifact_apps: true,
            ..Default::default()
        };
        normalize_linux_settings(&mut settings);
        assert!(
            !settings.three_p_mode
                && settings.localization
                && settings.hub_home
                && settings.import_cli_sessions
                && settings.code_share_home == Some(false)
                && settings.session_sync
                && !settings.hide_unrouted_models
                && settings.builtin_browser
                && settings.side_sessions
                && settings.remote_control
                && settings.remote_control_lan
                && settings.remote_control_port == 8787
                && settings.template == "a4ced7f85b"
                && settings.display_name == "Ada"
                && settings.email == "ada@example.com"
                && settings.plan == "pro"
        );
        assert!(
            !settings.voice_input
                && !settings.computer_use
                && !settings.background_mode
                && !settings.force_background_mode
                && !settings.cowork
                && !settings.auto_takeover
                && !settings.quick_write
                && !settings.watch_record
                && !settings.simulator
                && !settings.artifact_apps
        );
        assert!(validate_linux_config(&settings).is_ok());

        // 支持在 1p（默认）与 3p 之间自由切换并修改所有受支持字段（含内置浏览器与并行子会话）。
        let mut switched = settings.clone();
        switched.three_p_mode = true;
        switched.localization = false;
        switched.session_sync = false;
        switched.builtin_browser = false;
        switched.side_sessions = false;
        switched.remote_control = false;
        switched.remote_control_port = 9001;
        switched.template = "0f183c1216".into();
        switched.display_name = "Grace".into();
        switched.email = "grace@example.com".into();
        switched.plan = "max".into();
        assert!(validate_linux_changes(&settings, &switched).is_ok());
        assert!(validate_linux_changes(&switched, &settings).is_ok());
    }

    #[test]
    fn linux_actions_allow_one_p_and_three_p_and_reject_windows_machine_trust() {
        for action in ["stop", "prepare", "trust", "untrust", "sync_sessions"] {
            assert!(
                check_linux_action(action, None).is_ok(),
                "expected {action} to be allowed on Linux"
            );
        }
        assert!(
            check_linux_action("trust_machine", None)
                .unwrap_err()
                .to_string()
                .contains("Windows")
        );
        assert!(
            check_linux_action("resume", None)
                .unwrap_err()
                .to_string()
                .contains("未知")
        );

        let mut one_p = crate::ClaudeLocalSettings {
            enabled: true,
            three_p_mode: false,
            builtin_browser: true,
            side_sessions: true,
            ..Default::default()
        };
        normalize_linux_settings(&mut one_p);
        assert!(check_linux_action("launch", Some(&one_p)).is_ok());

        let three_p = crate::ClaudeLocalSettings {
            three_p_mode: true,
            ..one_p.clone()
        };
        assert!(check_linux_action("launch", Some(&three_p)).is_ok());

        let disabled = crate::ClaudeLocalSettings {
            enabled: false,
            ..one_p.clone()
        };
        assert!(check_linux_action("launch", Some(&disabled)).is_err());

        for (name, enable) in [
            (
                "voiceInput",
                (|config: &mut crate::ClaudeLocalSettings| config.voice_input = true)
                    as fn(&mut crate::ClaudeLocalSettings),
            ),
            ("computerUse", |config| config.computer_use = true),
            ("backgroundMode", |config| config.background_mode = true),
            ("forceBackgroundMode", |config| {
                config.force_background_mode = true
            }),
            ("cowork", |config| config.cowork = true),
            ("autoTakeover", |config| config.auto_takeover = true),
            ("quickWrite", |config| config.quick_write = true),
            ("watchRecord", |config| config.watch_record = true),
            ("simulator", |config| config.simulator = true),
            ("artifactApps", |config| config.artifact_apps = true),
        ] {
            let mut requested = one_p.clone();
            enable(&mut requested);
            assert!(
                validate_linux_config(&requested)
                    .unwrap_err()
                    .to_string()
                    .contains(name),
                "expected config rejection for {name}"
            );
            assert!(
                validate_linux_changes(&one_p, &requested)
                    .unwrap_err()
                    .to_string()
                    .contains(name),
                "expected change rejection for {name}"
            );
            assert!(validate_linux_changes(&requested, &one_p).is_ok());
        }
    }

    #[test]
    fn linux_report_separates_dual_mode_capabilities_and_launch_readiness() {
        let mut status = sample_status();
        let caps = capabilities_with_profile(&status, false, None);
        assert_eq!(caps.platform, "linux");
        assert!(caps.supports_one_p && caps.supports_localization && caps.supports_extensions);
        assert!(!caps.supports_dictation && !caps.supports_native_desktop);
        assert!(!caps.can_launch_three_p && !caps.can_launch_one_p);
        assert!(caps.three_p_block_reason.is_some() && caps.one_p_block_reason.is_some());

        // 找到启动器但未读出 app.asar 版本：1p 和 3p 都不得启动。
        status.supported = true;
        let unreadable = capabilities_with_profile(&status, false, None);
        assert!(!unreadable.can_launch_three_p && !unreadable.can_launch_one_p);
        assert!(
            unreadable
                .one_p_block_reason
                .as_deref()
                .unwrap_or_default()
                .contains("app.asar")
        );

        // 版本可读但证书未信任：3p 可启动，1p 等待 NSS 证书信任。
        status.version = "18.35363.2".into();
        let untrusted = capabilities_with_profile(&status, false, None);
        assert!(untrusted.can_launch_three_p && untrusted.three_p_block_reason.is_none());
        assert!(!untrusted.can_launch_one_p);
        assert!(
            untrusted
                .one_p_block_reason
                .as_deref()
                .unwrap_or_default()
                .contains("证书")
        );

        // 额外 1p 阻塞原因（例如缺少 certutil）在基础环境就绪时优先于证书未信任提示，但不覆盖基础阻塞。
        let missing_certutil =
            capabilities_with_profile(&status, false, Some("缺少 certutil".into()));
        assert!(missing_certutil.can_launch_three_p && !missing_certutil.can_launch_one_p);
        assert_eq!(
            missing_certutil.one_p_block_reason.as_deref(),
            Some("缺少 certutil")
        );

        // 信任证书后 1p 与 3p 均可启动。
        status.ca_trusted = true;
        let ready = capabilities_with_profile(&status, false, None);
        assert!(ready.can_launch_three_p && ready.can_launch_one_p);
        assert!(ready.three_p_block_reason.is_none() && ready.one_p_block_reason.is_none());

        // Profile 阻塞或待恢复时两者均不可启动。
        let blocked = capabilities_with_profile(&status, true, Some("缺少 certutil".into()));
        assert!(
            blocked.profile_blocked && !blocked.can_launch_three_p && !blocked.can_launch_one_p
        );
        assert!(
            blocked
                .one_p_block_reason
                .as_deref()
                .unwrap_or_default()
                .contains("占用")
        );

        status.pending_profile_restore = true;
        let restoring = capabilities_with_profile(&status, false, None);
        assert!(!restoring.can_launch_three_p && !restoring.can_launch_one_p);
    }
}
