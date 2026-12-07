//! ClaudeMom 给 claude-local 的宿主实现：状态目录、设置文件、上游（选中的那组 Base URL + Key）、听写服务。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail};
#[cfg(any(target_os = "macos", target_os = "windows"))]
use claude_local::dictation::EngineError;
use claude_local::{ClaudeLocalSettings, Host, Upstream};
use serde_json::{Map, Value};

/// 状态目录：`CLAUDE_MOM_STATE_DIR` 覆盖，否则 `~/.claude-mom`。
pub fn state_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("CLAUDE_MOM_STATE_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute())
    {
        return dir;
    }
    claude_local::user_dirs::BaseDirs::new()
        .map(|dirs| dirs.home_dir().join(".claude-mom"))
        .unwrap_or_else(|| PathBuf::from(".claude-mom"))
}

fn settings_path() -> PathBuf {
    state_dir().join("settings.json")
}

/// 设置文件里 Claude 那份放在 `claudeDesktopLocal` 下（与 Codex++ 同名同形状）；其它键原样保留。
const SETTINGS_KEY: &str = "claudeDesktopLocal";

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());

fn read_settings_map() -> Result<Map<String, Value>> {
    match std::fs::read(settings_path()) {
        Ok(bytes) => match serde_json::from_slice::<Value>(&bytes)
            .with_context(|| format!("设置文件损坏：{}", settings_path().display()))?
        {
            Value::Object(map) => Ok(map),
            _ => bail!("设置文件格式不对：{}", settings_path().display()),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(error) => Err(error).with_context(|| format!("读取设置失败：{}", settings_path().display())),
    }
}

pub struct ClaudeMomHost;

impl ClaudeMomHost {
    pub fn install() {
        claude_local::install_host(Arc::new(ClaudeMomHost));
    }

    fn active_upstream(&self) -> Result<Upstream> {
        let book = crate::upstreams::load_book(&crate::upstreams::default_book_path())?;
        let profile = book
            .active()
            .context("还没有上游：先添加一组 Base URL 和 Key，或从 cc-switch / Magpie / Codex++ 导入")?;
        let upstream = profile.to_upstream();
        if upstream.root.is_empty() {
            bail!("当前上游「{}」没有填 Base URL", profile.name);
        }
        if upstream.default_model.is_empty() {
            bail!("当前上游「{}」还没选默认模型", profile.name);
        }
        Ok(upstream)
    }
}

impl Host for ClaudeMomHost {
    fn state_dir(&self) -> PathBuf {
        state_dir()
    }

    fn ca_name(&self) -> &str {
        "ClaudeMom Local CA"
    }

    fn load_config(&self) -> Result<ClaudeLocalSettings> {
        let map = read_settings_map()?;
        effective_settings(map.get(SETTINGS_KEY), self.default_code_share_home())
    }

    fn save_config(&self, config: &ClaudeLocalSettings) -> Result<()> {
        let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let mut map = read_settings_map()?;
        let mut config = config.clone();
        config.enabled = true;
        #[cfg(target_os = "linux")]
        let value = merge_linux_settings(
            map.get(SETTINGS_KEY),
            &config,
            self.default_code_share_home(),
        )?;
        #[cfg(not(target_os = "linux"))]
        let value = serde_json::to_value(config)?;
        map.insert(SETTINGS_KEY.into(), value);
        claude_local::fsutil::atomic_write(&settings_path(), &serde_json::to_vec_pretty(&Value::Object(map))?)
    }

    fn preview_upstream(&self, _config: &ClaudeLocalSettings) -> Result<Upstream> {
        self.active_upstream()
    }

    fn prepare_upstream(&self, _config: &ClaudeLocalSettings) -> Result<Upstream> {
        self.active_upstream()
    }

    fn prepared_upstream_fingerprint(&self, _: &ClaudeLocalSettings, upstream: &Upstream) -> Value {
        upstream.fingerprint()
    }

    fn default_code_share_home(&self) -> bool {
        true
    }

    fn dictation_ready(&self, config: &ClaudeLocalSettings) -> bool {
        !cfg!(target_os = "linux") && config.voice_input && claude_local::dictation::model_ready()
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn prepare_dictation_service(&self) -> Result<()> {
        let availability: claude_local::dictation::server::Availability = Arc::new(|| {
            let config = ClaudeMomHost.load_config().map_err(|error| EngineError::new(500, format!("{error:#}")))?;
            if !config.voice_input {
                return Err(EngineError::new(403, "原生听写未开启"));
            }
            if !claude_local::dictation::model_ready() {
                return Err(EngineError::new(503, "本地 SenseVoice 模型未就绪"));
            }
            Ok(())
        });
        claude_local::dictation::server::ensure_running(&state_dir(), availability).map(|_| ())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    fn prepare_dictation_service(&self) -> Result<()> {
        bail!(claude_local::dictation::UNAVAILABLE)
    }

    fn diagnostic(&self, event: &str, detail: Value) {
        crate::log::append(event, detail);
    }
}

fn effective_settings(
    stored: Option<&Value>,
    default_code_share_home: bool,
) -> Result<ClaudeLocalSettings> {
    let mut config: ClaudeLocalSettings = stored
        .cloned()
        .map(serde_json::from_value)
        .transpose()?
        .unwrap_or_default();
    // macOS / Windows / Linux 均支持录制版（1p）和本机版（3p）模式。
    config.enabled = true;
    #[cfg(target_os = "linux")]
    claude_local::normalize_linux_settings(&mut config);
    // 会话同步默认开：平时在普通 Claude / 3p 模式建的会话记录在 ~/.claude，完整功能模式用独立目录，
    // 不同步的话左侧列表里的会话全显示「在磁盘上未找到会话」。用户关掉过就尊重。
    if stored.and_then(|value| value.get("sessionSync")).is_none() {
        config.session_sync = true;
    }
    // Code 页签默认和命令行共用 ~/.claude（填上实际生效的值，界面才显示得对）。
    if config.code_share_home.is_none() {
        config.code_share_home = Some(default_code_share_home);
    }
    Ok(config)
}

/// 只回写相对 Linux 生效配置有改动的键，保留其他平台的选择。
#[cfg(target_os = "linux")]
fn merge_linux_settings(
    stored: Option<&Value>,
    config: &ClaudeLocalSettings,
    default_code_share_home: bool,
) -> Result<Value> {
    let baseline = serde_json::to_value(effective_settings(stored, default_code_share_home)?)?;
    let update = serde_json::to_value(config)?;
    let mut stored = stored
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (key, value) in update.as_object().context("Claude 设置应为 JSON 对象")? {
        if baseline.get(key) != Some(value) {
            stored.insert(key.clone(), value.clone());
        }
    }
    // 显式传入 None 时移除可选的 Code 目录设置。
    if config.code_share_home.is_none() {
        stored.remove("codeShareHome");
    }
    Ok(Value::Object(stored))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn production_core_lists_enabled_codexpp_package() {
        use claude_local::extensions::{self, BACKEND_RUNNER_JS, CODEXPP_CASES, PAGE_API_CONTRACT};
        // lib.rs 的 #[ctor] 沙箱已隔离家目录并清掉 CLAUDE_MOM_STATE_DIR，可直接验证非 cfg(test) 编译的 claude-local。
        ClaudeMomHost::install();
        let root = state_dir().join("claude-local");
        let package = root.join("extensions/contract-check");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(
            package.join("codexpp.json"),
            r#"{"id":"contract-check","name":"Contract check","version":"1.0.0","backend":{"script":"backend.mjs"},"claudeDesktop":{"renderer":"main.js","methods":["status"]}}"#,
        )
        .unwrap();
        std::fs::write(package.join("main.js"), "void 0;").unwrap();
        std::fs::write(package.join("backend.mjs"), "export default () => ({});").unwrap();
        std::fs::write(root.join("extensions.json"), r#"{"enabled":["contract-check"]}"#).unwrap();
        let list = extensions::list();
        let _ = std::fs::remove_dir_all(&package);
        let _ = std::fs::remove_file(root.join("extensions.json"));
        assert!(
            !PAGE_API_CONTRACT.trim().is_empty()
                && !CODEXPP_CASES.trim().is_empty()
                && !BACKEND_RUNNER_JS.trim().is_empty()
        );
        assert!(
            list.iter().any(|item| item.id == "contract-check" && item.enabled && item.format == "codexpp"),
            "{list:?}"
        );
    }

    #[test]
    fn saving_unrelated_settings_keeps_stored_platform_fields() {
        let fresh = effective_settings(None, true).unwrap();
        assert!(!fresh.three_p_mode);
        assert!(fresh.session_sync);
        assert!(fresh.localization);
        assert_eq!(fresh.code_share_home, Some(true));
        assert!(
            !fresh.voice_input
                && !fresh.cowork
                && !fresh.computer_use
                && !fresh.background_mode
                && !fresh.force_background_mode
                && !fresh.auto_takeover
                && !fresh.quick_write
                && !fresh.watch_record
                && !fresh.simulator
                && !fresh.artifact_apps
                && !fresh.builtin_browser
                && !fresh.side_sessions
        );

        let original = serde_json::json!({
            "threePMode": false,
            "sessionSync": true,
            "localization": true,
            "voiceInput": true,
            "cowork": true,
            "computerUse": true,
            "backgroundMode": true,
            "forceBackgroundMode": true,
            "quickWrite": true,
            "watchRecord": true,
            "simulator": true,
            "artifactApps": true,
            "builtinBrowser": true,
            "sideSessions": true,
            "remoteControl": true,
            "remoteControlLan": true,
            "remoteControlPort": 8787,
            "autoTakeover": true,
            "template": "a4ced7f85b",
            "displayName": "Ada",
            "email": "ada@example.com",
            "plan": "pro",
            "futureSetting": [1, 2],
        });
        let mut effective = effective_settings(Some(&original), true).unwrap();
        assert!(!effective.three_p_mode);
        assert!(effective.localization);
        assert!(effective.session_sync);
        assert!(effective.builtin_browser && effective.side_sessions);
        assert!(
            effective.remote_control
                && effective.remote_control_lan
                && effective.remote_control_port == 8787
        );
        assert_eq!(effective.template, "a4ced7f85b");
        assert_eq!(effective.display_name, "Ada");
        assert_eq!(effective.email, "ada@example.com");
        assert_eq!(effective.plan, "pro");
        assert!(
            !effective.voice_input
                && !effective.cowork
                && !effective.computer_use
                && !effective.background_mode
                && !effective.force_background_mode
                && !effective.auto_takeover
                && !effective.quick_write
                && !effective.watch_record
                && !effective.simulator
                && !effective.artifact_apps
        );

        effective.three_p_mode = true;
        effective.list_all_models = true;
        effective.remote_control_port = 9001;
        effective.builtin_browser = false;
        effective.side_sessions = false;
        let stored = merge_linux_settings(Some(&original), &effective, true).unwrap();
        let mut expected = original;
        expected["threePMode"] = serde_json::json!(true);
        expected["listAllModels"] = serde_json::json!(true);
        expected["remoteControlPort"] = serde_json::json!(9001);
        expected["builtinBrowser"] = serde_json::json!(false);
        expected["sideSessions"] = serde_json::json!(false);
        assert_eq!(stored, expected);
        let reloaded = effective_settings(Some(&stored), true).unwrap();
        assert_eq!(reloaded, effective);
    }
}
