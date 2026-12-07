//! Linux 3p / 1p 宿主生命周期：无全局 PROFILE 锁，按 OPERATION → ProfileLock → ProxyLease 顺序获取。

pub(super) mod nss;

use super::{BackendLaunch, ClaudeLocalResult, OperationGuard, PlatformStatus, ProfileSet};
use crate::capabilities;
use crate::host::{Upstream, host};
use crate::platform::linux::{self, FileLock, Image, Install, Proc, Process};
use crate::profile_transaction::{
    self, BeginMode, BeginParams, Mode, Phase, ProfileLock, Transaction,
};
use crate::settings::ClaudeLocalSettings;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};
use std::os::{fd::OwnedFd, unix::fs::OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{PoisonError, atomic::Ordering};
use std::time::{Duration, Instant};
use uuid::Uuid;

const LEASE_FILE: &str = "proxy-lease.json";

/// Linux 1p 完整模式启动代理时传递给共享 `start_backend` 的附加路径。
pub(super) struct FullModeLaunch {
    pub(super) resources_dir: PathBuf,
    pub(super) xdg_config_home: PathBuf,
}

/// Linux 启动本地代理时传递给共享 `start_backend` 的平台上下文。
pub(super) struct GatewayLaunch {
    pub(super) lease: ProxyLease,
    pub(super) client_token: String,
    pub(super) full_mode: Option<FullModeLaunch>,
}

struct ProxyStart {
    port: Option<u16>,
    client_token: String,
    config_hash: String,
    full_mode: Option<FullModeLaunch>,
}

struct LaunchDirs {
    home: PathBuf,
    xdg_config_home: PathBuf,
}

struct OnePSpawn<'a> {
    root: &'a Path,
    config: &'a ClaudeLocalSettings,
    node_ca_bundle: &'a Path,
    merged_ca_bundle: &'a Path,
}

#[derive(Debug)]
pub(super) enum StopOutcome {
    OneP,
    ThreeP(Option<PathBuf>),
}

#[derive(Clone, Copy)]
enum DesktopStop {
    /// 主进程已由 pidfd 确认退出，只需等待残留启动器收尾。
    AlreadyExited,
    /// 若受管进程仍在运行则发 `SIGTERM` 等待退出。
    TerminateIfRunning,
}

enum SettleLease {
    OwnedByRuntime,
    Acquired(ProxyLease),
    NoStateDir,
    HeldByOtherManager,
}

fn main_profile() -> Result<ProfileSet> {
    super::profile_sets()
        .into_iter()
        .next()
        .context("无 Profile")
}

fn owns_runtime_lease() -> bool {
    super::runtime_slot()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .is_some()
}

/// 在持 `ProfileLock` 期间判定代理租约归属（严格遵守 `OPERATION → ProfileLock → ProxyLease`）。
fn acquire_settle_lease(root: &Path) -> Result<SettleLease> {
    if owns_runtime_lease() {
        return Ok(SettleLease::OwnedByRuntime);
    }
    if !root.is_dir() {
        return Ok(SettleLease::NoStateDir);
    }
    match ProxyLease::try_acquire(root)? {
        Some(lease) => Ok(SettleLease::Acquired(lease)),
        None => Ok(SettleLease::HeldByOtherManager),
    }
}

pub(super) fn save_config(_op: &OperationGuard, config: ClaudeLocalSettings) -> Result<()> {
    save_config_with(host().as_ref(), |_| Ok(config))
}

pub(super) fn save_config_patch(_op: &OperationGuard, patch: Map<String, Value>) -> Result<()> {
    save_config_with(host().as_ref(), |latest| {
        super::merge_config_patch(latest, patch)
    })
}

fn save_config_with(
    host_impl: &dyn crate::Host,
    update: impl FnOnce(&ClaudeLocalSettings) -> Result<ClaudeLocalSettings>,
) -> Result<()> {
    let latest = host_impl.load_config()?;
    let config = update(&latest)?;
    capabilities::validate_linux_changes(&latest, &config)?;
    let config = super::validate_config(config)?;
    host_impl.save_config(&config)
}

/// 持 `ProfileLock` 期间的 1p 目录预检：先校验所有层级非软链且与原生 Profile 严格不相交，再建 `0700` 目录。
fn prepare_recorded_dir(profiles: &ProfileSet, root: &Path) -> Result<PathBuf> {
    let recorded = root.join("recorded");
    let xdg = recorded.join("xdg");
    let profile = xdg.join("Claude");
    for dir in [&recorded, &xdg, &profile] {
        profile_transaction::ensure_opt_dir(dir)?;
    }
    let resolved = profile_transaction::canonical_path(&profile)?;
    let mode_dir = profile_transaction::canonical_path(&profiles.mode)?;
    let three_p_dir = profile_transaction::canonical_path(&profiles.three_p)?;
    profile_transaction::check_recorded_dir(&resolved, &mode_dir, &three_p_dir)?;
    for dir in [root, &recorded, &xdg, &profile] {
        super::private_dir(dir)?;
    }
    Ok(resolved)
}

/// 同步 1p 隔离配置里的界面语言：开启汉化时写入 `"locale": "zh-Hans"`，
/// 关闭时仅当当前值为 `"zh-Hans"` 才移除，保留其他所有配置键。
fn sync_recorded_locale(recorded_dir: &Path, localization: bool) -> Result<()> {
    let path = recorded_dir.join("config.json");
    ensure!(
        !fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()),
        "路径不能是符号链接：{}",
        path.display()
    );
    let mut obj: Map<String, Value> = match fs::read(&path) {
        Ok(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => Map::new(),
        Ok(bytes) => serde_json::from_slice(&bytes)
            .with_context(|| format!("配置文件 JSON 对象无效：{}", path.display()))?,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            if !localization {
                return Ok(());
            }
            Map::new()
        }
        Err(err) => return Err(err).with_context(|| format!("读取失败：{}", path.display())),
    };
    let is_zh = obj.get("locale").and_then(Value::as_str) == Some("zh-Hans");
    if localization == is_zh {
        return Ok(());
    }
    if localization {
        obj.insert("locale".into(), Value::String("zh-Hans".into()));
    } else {
        obj.remove("locale");
    }
    let mut bytes = serde_json::to_vec_pretty(&Value::Object(obj))?;
    bytes.push(b'\n');
    crate::fsutil::atomic_write(&path, &bytes)
}

pub(super) fn inspect_status(root: &Path) -> Result<PlatformStatus> {
    inspect_profile(
        &main_profile()?,
        &profile_transaction::canonical_path(root)?,
    )
}

fn inspect_profile(profiles: &ProfileSet, root: &Path) -> Result<PlatformStatus> {
    let mut status = PlatformStatus::default();
    let tx = match profile_transaction::inspect(profiles) {
        Ok(None) => None,
        Ok(Some(tx)) if tx.owner == root => {
            status.pending_profile_restore = true;
            status.launch_hash = Some(tx.config_hash.clone());
            if tx.phase == Phase::Restoring {
                status.warning = Some("正在等待恢复 Claude Profile".into());
            }
            Some(tx)
        }
        other => {
            let detail = other.err().map(|err| format!("{err:#}"));
            status.profile_blocked = true;
            status.warning = Some(detail.unwrap_or_else(|| "Profile 正由另一管理器使用".into()));
            None
        }
    };

    let install = linux::discover();
    let mut install_error = install.as_ref().err().map(|err| format!("{err:#}"));
    if let Ok(found) = &install {
        status.resources_dir = Some(found.resources.clone());
        status.supported = true;
        // 与 `desktop::source_app()` 统一返回官方安装目录（如 `/usr/lib/claude-desktop`）。
        status.source_app = found.install_dir.display().to_string();
        match linux::version(&found.resources.join("app.asar")) {
            Ok(version) => status.version = version,
            Err(err) => install_error = Some(format!("{err:#}")),
        }
    }
    if !status.profile_blocked {
        status.warning = status.warning.or(install_error);
    }

    let ca_trust = nss::ca_trust_state(&super::ca_pem_path(root));
    status.ready = super::ca_ready(root);
    status.trusted = status.ready && ca_trust.trusted;
    status.revocable = ca_trust.revocable;
    status.templates = super::template_versions();
    status.one_p_block_reason =
        (!nss::certutil_available()).then(|| nss::MISSING_CERTUTIL_HINT.into());

    let proc_view = Proc::open()?;
    let current_binary = install.as_ref().ok().map(|found| &found.binary);
    let processes = desktop_procs(&proc_view, current_binary, tx.as_ref())?;
    status.claude_running = !processes.is_empty();
    if let Some(tx) = tx.filter(|tx| tx.phase == Phase::Active) {
        status.local_process = attached(&proc_view, &tx, &processes)?.is_some();
    }
    Ok(status)
}

fn desktop_procs(
    proc_view: &Proc,
    current_binary: Option<&Image>,
    tx: Option<&Transaction>,
) -> Result<Vec<Process>> {
    let images: Vec<_> = [current_binary, tx.map(|tx| &tx.binary)]
        .into_iter()
        .flatten()
        .collect();
    let marker = tx
        .filter(|tx| tx.boot == proc_view.boot)
        .map(Transaction::marker);
    proc_view.desktop_and_launcher(&images, marker.as_deref())
}

pub(super) fn listing() -> Result<String> {
    match linux::discover() {
        Ok(install) => {
            let processes = Proc::open()?.desktops(&install.binary)?;
            let lines: Vec<_> = processes.iter().map(Process::display).collect();
            Ok(lines.join("\n"))
        }
        Err(err) => match err.downcast_ref::<io::Error>() {
            Some(io_err) if io_err.kind() == ErrorKind::NotFound => Ok(String::new()),
            _ => Err(err),
        },
    }
}

fn attached(proc_view: &Proc, tx: &Transaction, procs: &[Process]) -> Result<Option<Process>> {
    if tx.boot != proc_view.boot {
        return Ok(None);
    }
    let marker = tx.marker();
    let transport_flag = match tx.mode {
        Mode::ThreeP => super::gateway_flag(tx.port),
        Mode::OneP => super::proxy_flag(tx.port),
    };
    let mut matches = procs.iter().filter(|process| {
        process.has_arg(&marker)
            && process.has_arg(&transport_flag)
            && process.is_launch_image(&tx.binary)
            && tx
                .process
                .as_ref()
                .is_none_or(|orig| orig.same_identity(process))
    });
    let matched = matches.next().cloned();
    ensure!(matches.next().is_none(), "发现多个受管 Claude Desktop");
    Ok(matched)
}

fn wait_for_desktop(proc_view: &Proc, tx: &Transaction, child: &mut Child) -> Result<Process> {
    let deadline = Instant::now() + super::START_TIMEOUT;
    loop {
        let candidates = desktop_procs(proc_view, None, Some(tx))?;
        if let Some(desktop) = attached(proc_view, tx, &candidates)? {
            desktop.validate_user_data_dir(tx.data_dir(), tx.mode == Mode::OneP)?;
            return Ok(desktop);
        }
        if let Some(exit) = child.try_wait()? {
            ensure!(exit.success(), "Claude Desktop 启动器退出：{exit}");
        }
        ensure!(Instant::now() < deadline, "启动器未拉起受管 Claude Desktop");
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn resolve_launch_dirs(
    xdg_config_home: &Path,
    profile_dir: &Path,
    upstream: &Upstream,
) -> Result<LaunchDirs> {
    let base = crate::user_dirs::BaseDirs::new().context("无法定位用户目录")?;
    let home = profile_transaction::canonical_path(base.home_dir())?;
    let xdg_config_home = profile_transaction::canonical_path(xdg_config_home)?;
    let xdg_data_home = profile_transaction::canonical_path(base.data_dir())?;
    let profile = profile_transaction::canonical_path(profile_dir)?;

    for (key, value) in &upstream.extra_env {
        let expected = match key.as_str() {
            "HOME" => &home,
            "XDG_CONFIG_HOME" => &xdg_config_home,
            "XDG_DATA_HOME" => &xdg_data_home,
            "CLAUDE_USER_DATA_DIR" => &profile,
            _ => continue,
        };
        let ok =
            profile_transaction::canonical_path(Path::new(value)).is_ok_and(|p| &p == expected);
        ensure!(ok, "{key} 与锁定的 Profile 路径不一致");
    }

    Ok(LaunchDirs {
        home,
        xdg_config_home,
    })
}

fn launch_directories(profiles: &ProfileSet, upstream: &Upstream) -> Result<LaunchDirs> {
    let xdg = profiles.mode.parent().context("Profile 缺少父目录")?;
    let three_p = profile_transaction::canonical_path(&profiles.three_p)?;
    let mut derived = profile_transaction::canonical_path(&profiles.data)?.into_os_string();
    derived.push("-3p");
    ensure!(
        profile_transaction::canonical_path(Path::new(&derived))? == three_p,
        "3p Profile 路径不一致"
    );
    resolve_launch_dirs(xdg, &three_p, upstream)
}

fn spawn_desktop(
    install: &Install,
    upstream: &Upstream,
    tx: &Transaction,
    dirs: &LaunchDirs,
    one_p: Option<OnePSpawn<'_>>,
) -> Result<Child> {
    let mut cmd = Command::new(&install.launcher);
    cmd.envs(upstream.extra_env.iter().map(|(k, v)| (k, v)));
    super::strip_inherited_proxy(&mut cmd);
    super::scrub_desktop_env(&mut cmd);
    if let Some(window) = upstream.default_window {
        cmd.env("CLAUDE_CODE_MAX_CONTEXT_TOKENS", window.to_string());
    }
    cmd.env("HOME", &dirs.home)
        .env("XDG_CONFIG_HOME", &dirs.xdg_config_home);
    match std::env::var_os("XDG_DATA_HOME") {
        Some(value) => {
            cmd.env("XDG_DATA_HOME", value);
        }
        None => {
            cmd.env_remove("XDG_DATA_HOME");
        }
    }

    if let Some(one_p) = one_p {
        // 仅重定向 XDG_CONFIG_HOME 到私有 1p 目录，保留真实 HOME 与 XDG_DATA_HOME（供 NSS / D-Bus / keyring 使用）。
        super::apply_code_dir(
            &mut cmd,
            one_p.root,
            super::code_share_home(one_p.config),
            &dirs.home.join(".claude"),
        )?;
        cmd.env("SSL_CERT_FILE", one_p.merged_ca_bundle)
            .env("NODE_EXTRA_CA_CERTS", one_p.node_ca_bundle)
            .env(
                "ANTHROPIC_BASE_URL",
                format!("http://127.0.0.1:{}", tx.port),
            )
            .env("ANTHROPIC_API_KEY", &tx.client_token)
            .env("ANTHROPIC_AUTH_TOKEN", &tx.client_token)
            .env("NO_PROXY", "localhost,127.0.0.1")
            .env("no_proxy", "localhost,127.0.0.1")
            .args(super::local_launch_args(
                one_p.root,
                tx.port,
                one_p.config.localization,
            ));
    } else {
        // 与界面“本机版（3p）固定使用 ~/.claude”和会话同步目标一致，清除继承或注入的 CLAUDE_CONFIG_DIR。
        cmd.env_remove("CLAUDE_CONFIG_DIR");
        cmd.arg(super::gateway_flag(tx.port));
    }

    let mut user_data_arg = std::ffi::OsString::from("--user-data-dir=");
    user_data_arg.push(tx.data_dir());
    cmd.arg(tx.marker())
        .arg(user_data_arg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    cmd.spawn().context("无法启动 Claude Desktop")
}

fn upstream_identity(upstream: &Upstream) -> String {
    let fp = crate::host::upstream_fingerprint_value(upstream).to_string();
    format!("{:x}", Sha256::digest(fp.as_bytes()))
}

fn prepare_upstream(host_impl: &dyn crate::Host, config: &ClaudeLocalSettings) -> Result<Upstream> {
    let upstream = host_impl.prepare_upstream(config)?;
    ensure!(
        upstream.ready(),
        "还没有可用的上游：先配置上游并选一个默认模型"
    );
    Ok(upstream)
}

fn resume_upstream(
    host_impl: &dyn crate::Host,
    profiles: &ProfileSet,
    config: &ClaudeLocalSettings,
    tx: &Transaction,
) -> Result<Upstream> {
    let upstream = prepare_upstream(host_impl, config)?;
    ensure!(
        upstream_identity(&upstream) == tx.upstream_identity,
        "上游已变更"
    );
    match tx.mode {
        Mode::ThreeP => {
            launch_directories(profiles, &upstream)?;
        }
        Mode::OneP => {
            let xdg = tx.data_dir().parent().context("1p 数据目录缺少父目录")?;
            resolve_launch_dirs(xdg, tx.data_dir(), &upstream)?;
        }
    }
    Ok(upstream)
}

fn start_proxy(
    op: &OperationGuard,
    root: &Path,
    config: &ClaudeLocalSettings,
    upstream: &Upstream,
    proxy: ProxyStart,
    existing_lease: Option<ProxyLease>,
) -> Result<u16> {
    let node = super::node_runtime().context("未找到支持 fetch 和 WebSocket 的 Node.js")?;
    super::stop_proxy()?;
    let lease = match existing_lease {
        Some(lease) => lease,
        None => ProxyLease::try_acquire(root)?.context("本地网关正由另一管理器使用")?,
    };
    lease.reap()?;
    if proxy.full_mode.is_some() {
        super::install_assets(root)?;
    } else {
        super::install_gateway_assets(root)?;
    }

    let launch = BackendLaunch {
        port: proxy.port,
        start_hash: proxy.config_hash,
        platform: GatewayLaunch {
            lease,
            client_token: proxy.client_token,
            full_mode: proxy.full_mode,
        },
    };
    super::start_backend(op, root, &node, config, upstream, launch)
}

fn watch_desktop(fd: OwnedFd, tx_id: String, root: PathBuf) {
    std::thread::spawn(move || {
        let result = (|| -> Result<()> {
            if linux::exited(&fd, -1)? {
                let op = super::lock_operation();
                let lock = ProfileLock::acquire(&main_profile()?)?;
                if lock
                    .read()?
                    .is_some_and(|tx| tx.id == tx_id && tx.owner == root)
                {
                    let lease = acquire_settle_lease(&root)?;
                    if !matches!(lease, SettleLease::HeldByOtherManager) {
                        settle(&op, &lock, &root, DesktopStop::AlreadyExited, lease)?;
                    }
                }
            }
            Ok(())
        })();
        if let Err(err) = result {
            let msg = json!({ "message": format!("{err:#}") });
            crate::host::diagnostic("claude_local.desktop_cleanup_failed", msg);
        }
    });
}

enum LaunchPrep {
    ThreeP(String),
    OneP {
        recorded_dir: PathBuf,
        node_ca_bundle: PathBuf,
        merged_ca_bundle: PathBuf,
        sync_summary: String,
    },
}

fn start(
    op: &OperationGuard,
    lock: &ProfileLock,
    profiles: &ProfileSet,
    root: &Path,
    config: &ClaudeLocalSettings,
) -> Result<String> {
    let install = linux::discover()?;
    linux::version(&install.resources.join("app.asar"))?;
    let proc_view = Proc::open()?;
    proc_view.verify_pidfd_support()?;
    ensure!(
        proc_view.desktops(&install.binary)?.is_empty(),
        "请先退出 Claude Desktop"
    );

    let (upstream, dirs, full_mode, prep) = if config.three_p_mode {
        lock.preflight()?;
        let upstream = prepare_upstream(host().as_ref(), config)?;
        let dirs = launch_directories(profiles, &upstream)?;
        let summary = if config.session_sync && root.join("recorded/xdg/Claude").is_dir() {
            let recorded = prepare_recorded_dir(profiles, root)?;
            super::full_mode::run_launch_session_sync(root, config, &profiles.three_p, &recorded)
        } else {
            String::new()
        };
        (upstream, dirs, None, LaunchPrep::ThreeP(summary))
    } else {
        ensure!(lock.read()?.is_none(), "存在未恢复的 Profile 事务");
        ensure!(nss::certutil_available(), "{}", nss::MISSING_CERTUTIL_HINT);
        let ca_pem = super::ca_pem_path(root);
        ensure!(
            super::ca_ready(root) && nss::ca_trusted(&ca_pem),
            "请先点「信任证书」，再启动 Claude。"
        );
        let upstream = prepare_upstream(host().as_ref(), config)?;
        let recorded_dir = prepare_recorded_dir(profiles, root)?;
        let xdg = recorded_dir
            .parent()
            .context("1p 数据目录缺少父目录")?
            .to_path_buf();
        let dirs = resolve_launch_dirs(&xdg, &recorded_dir, &upstream)?;
        sync_recorded_locale(&recorded_dir, config.localization)?;
        let (merged_ca_bundle, node_ca_bundle) =
            nss::desktop_ca_bundles(root, &ca_pem, &upstream.extra_env)?;
        super::sync_model_compact_windows(root, config, &upstream);
        let sync_summary =
            super::run_launch_session_hooks(root, config, &profiles.three_p, &recorded_dir);
        let full_mode = Some(FullModeLaunch {
            resources_dir: install.resources.clone(),
            xdg_config_home: xdg,
        });
        (
            upstream,
            dirs,
            full_mode,
            LaunchPrep::OneP {
                recorded_dir,
                node_ca_bundle,
                merged_ca_bundle,
                sync_summary,
            },
        )
    };

    let tx_id = Uuid::new_v4().to_string();
    let client_token = Uuid::new_v4().to_string();
    let config_hash =
        super::config_hash_for_resources(config, Some(&install.resources), Some(&upstream));
    let proxy = ProxyStart {
        port: None,
        client_token: client_token.clone(),
        config_hash: config_hash.clone(),
        full_mode,
    };
    let port = start_proxy(op, root, config, &upstream, proxy, None)?;

    let (begin_mode, gateway_entry) = match &prep {
        LaunchPrep::ThreeP(_) => {
            let entry = profile_transaction::gateway_entry_for_client(
                super::gateway_config_entry(port, &upstream),
                &client_token,
            )?;
            let gateway_digest = profile_transaction::gateway_entry_digest(&entry)?;
            (BeginMode::ThreeP { gateway_digest }, Some(entry))
        }
        LaunchPrep::OneP { recorded_dir, .. } => (
            BeginMode::OneP {
                recorded_dir: recorded_dir.clone(),
            },
            None,
        ),
    };
    let params = BeginParams {
        mode: begin_mode,
        id: tx_id,
        owner: root.to_owned(),
        boot: proc_view.boot.clone(),
        binary: install.binary.clone(),
        port,
        client_token,
        upstream_identity: upstream_identity(&upstream),
        config_hash,
    };

    let mut tx = lock
        .begin(params)
        .inspect_err(|_| drop(super::stop_proxy()))?;
    let launch_result = (|| -> Result<()> {
        ensure!(
            proc_view.desktops(&install.binary)?.is_empty(),
            "Claude Desktop 已打开"
        );
        if let Some(entry) = &gateway_entry {
            lock.apply(&tx, entry)?;
        }
        let one_p = match &prep {
            LaunchPrep::ThreeP(_) => None,
            LaunchPrep::OneP {
                node_ca_bundle,
                merged_ca_bundle,
                ..
            } => Some(OnePSpawn {
                root,
                config,
                node_ca_bundle,
                merged_ca_bundle,
            }),
        };
        let mut child = spawn_desktop(&install, &upstream, &tx, &dirs, one_p)?;
        let desktop = wait_for_desktop(&proc_view, &tx, &mut child)
            .inspect_err(|_| drop(super::terminate_child(&mut child, Duration::ZERO)))?;
        std::thread::spawn(move || child.wait());
        let fd = proc_view
            .pidfd(&desktop)?
            .context("Claude Desktop 已在启动时退出")?;
        lock.mark_active(&mut tx, desktop)?;
        watch_desktop(fd, tx.id.clone(), root.to_owned());
        Ok(())
    })();

    launch_result.or_else(|err| {
        settle(
            op,
            lock,
            root,
            DesktopStop::TerminateIfRunning,
            SettleLease::OwnedByRuntime,
        )
        .with_context(|| format!("{err:#}。清理未完成"))?;
        Err(err)
    })?;

    Ok(match prep {
        LaunchPrep::ThreeP(summary) => format!("{summary}已用 Linux 3p 模式启动 Claude Desktop。"),
        LaunchPrep::OneP { sync_summary, .. } => {
            format!("{sync_summary}已用 Linux 录制版（1p 模式）启动 Claude Desktop。")
        }
    })
}

fn prepare_one_p_assets(root: &Path, config: &ClaudeLocalSettings) -> Result<String> {
    super::private_dir(root)?;
    if !config.three_p_mode {
        super::install_assets(root)?;
    }
    super::prepare_ca(root)?;
    Ok("Claude 本地兼容资源与证书已准备，原版应用未修改。".into())
}

fn sync_one_p_sessions(
    profiles: &ProfileSet,
    root: &Path,
    config: &ClaudeLocalSettings,
) -> Result<String> {
    let lock = ProfileLock::acquire(profiles)?;
    ensure!(
        lock.read()?.is_none(),
        "请先停止本地服务并完全退出 Claude 再同步会话"
    );
    let proc_view = Proc::open()?;
    let install = linux::discover().context("无法确认 Claude Desktop 是否已退出，已停止同步")?;
    let processes = proc_view.desktops(&install.binary)?;
    ensure!(processes.is_empty(), "请先完全退出 Claude 再同步会话");
    let recorded_dir = prepare_recorded_dir(profiles, root)?;
    let report = super::run_session_sync(root, config, &profiles.three_p, &recorded_dir)?;
    Ok(super::format_session_sync_report(&report))
}

fn settle(
    op: &OperationGuard,
    lock: &ProfileLock,
    root: &Path,
    stop_mode: DesktopStop,
    lease: SettleLease,
) -> Result<StopOutcome> {
    let Some(mut tx) = lock.read()? else {
        return stop_or_reap(op, root, lease).map(|()| StopOutcome::ThreeP(None));
    };
    ensure!(tx.owner == root, "此 Profile 事务由另一个管理器创建");
    let mode = tx.mode;
    lock.mark_restoring(&mut tx)?;

    let proc_view = Proc::open()?;
    let current_binary = linux::discover().ok().map(|install| install.binary);
    let remaining_processes = |tx: &Transaction| {
        if tx.mode == Mode::ThreeP {
            return desktop_procs(&proc_view, current_binary.as_ref(), Some(tx));
        }
        let marker = tx.marker();
        proc_view.matching_processes(|process| {
            process.has_arg(&marker)
                || tx
                    .process
                    .as_ref()
                    .is_some_and(|orig| orig.same_identity(process))
                || process.user_data_dir().is_some_and(|path| {
                    path == tx.data_dir()
                        || (path.is_absolute()
                            && path.canonicalize().is_ok_and(|p| p == tx.data_dir()))
                })
        })
    };
    let mut remaining = remaining_processes(&tx)?;
    let mut should_drain = matches!(stop_mode, DesktopStop::AlreadyExited);

    if matches!(stop_mode, DesktopStop::TerminateIfRunning)
        && let Some(desktop) = attached(&proc_view, &tx, &remaining)?
        && let Some(fd) = proc_view.pidfd(&desktop)?
    {
        linux::signal(&fd, libc::SIGTERM)?;
        ensure!(linux::exited(&fd, 10_000)?, "Claude Desktop 仍在退出");
        remaining = remaining_processes(&tx)?;
        should_drain = true;
    }

    let drain_deadline = Instant::now() + Duration::from_millis(1500);
    while should_drain && !remaining.is_empty() && Instant::now() < drain_deadline {
        std::thread::sleep(Duration::from_millis(50));
        remaining = remaining_processes(&tx)?;
    }
    ensure!(remaining.is_empty(), "Claude Desktop 仍在使用 Profile");

    let archived = lock.restore(&mut tx)?;
    stop_or_reap(op, root, lease)?;
    lock.finish(&tx)?;
    Ok(match mode {
        Mode::OneP => StopOutcome::OneP,
        Mode::ThreeP => StopOutcome::ThreeP(archived),
    })
}

fn stop_or_reap(_op: &OperationGuard, root: &Path, lease: SettleLease) -> Result<()> {
    if super::stop_proxy()? {
        return Ok(());
    }
    match lease {
        SettleLease::Acquired(held) => held.reap(),
        SettleLease::OwnedByRuntime => reap_orphan_proxies(root),
        SettleLease::NoStateDir | SettleLease::HeldByOtherManager => Ok(()),
    }
}

pub(super) fn stop_locked(op: &OperationGuard) -> Result<StopOutcome> {
    let lock = ProfileLock::acquire(&main_profile()?)?;
    let root = profile_transaction::canonical_path(&super::root_dir())?;
    let lease = acquire_settle_lease(&root)?;
    if matches!(lease, SettleLease::HeldByOtherManager) {
        bail!("另一 ClaudeMom 实例正在管理当前会话，请在该实例中停止");
    }
    settle(op, &lock, &root, DesktopStop::TerminateIfRunning, lease)
}

pub(super) fn shutdown_locked(op: &OperationGuard) -> Result<()> {
    let root = profile_transaction::canonical_path(&super::root_dir())?;
    let profiles = main_profile()?;
    let busy = owns_runtime_lease();

    match profile_transaction::inspect(&profiles) {
        Ok(Some(tx)) if tx.owner == root => {
            let lock = ProfileLock::acquire(&profiles)?;
            let lease = acquire_settle_lease(&root)?;
            if matches!(lease, SettleLease::HeldByOtherManager) {
                // 另一活跃实例正持有同一状态目录的代理租约；空闲实例直接退出，不干扰对方会话。
                return Ok(());
            }
            settle(op, &lock, &root, DesktopStop::TerminateIfRunning, lease).map(|_| ())
        }
        Ok(_) if busy => stop_or_reap(op, &root, SettleLease::OwnedByRuntime),
        Err(err) if busy => Err(err).context("运行中的网关无法核对 Profile"),
        _ => {
            if !busy && root.join(LEASE_FILE).try_exists()? {
                reap_orphan_proxies(&root)?;
            }
            Ok(())
        }
    }
}

pub(super) fn resume_locked(op: &OperationGuard) -> Result<Option<u16>> {
    let profiles = main_profile()?;
    let root = profile_transaction::canonical_path(&super::root_dir())?;
    if super::PREPARING_EXIT.load(Ordering::SeqCst)
        || !profile_transaction::inspect(&profiles)?.is_some_and(|tx| tx.owner == root)
    {
        return Ok(None);
    }

    let lock = ProfileLock::acquire(&profiles)?;
    let Some(mut tx) = lock.read()?.filter(|tx| tx.owner == root) else {
        return Ok(None);
    };
    let lease = acquire_settle_lease(&root)?;
    if matches!(lease, SettleLease::HeldByOtherManager) {
        return Ok(None);
    }

    let proc_view = Proc::open()?;
    if matches!(tx.phase, Phase::Applying | Phase::Active)
        && let Some(desktop) = attached(
            &proc_view,
            &tx,
            &desktop_procs(&proc_view, None, Some(&tx))?,
        )?
        && let Some(fd) = proc_view.pidfd(&desktop)?
    {
        let config = host().load_config()?;
        if !config.enabled {
            return settle(op, &lock, &root, DesktopStop::TerminateIfRunning, lease).map(|_| None);
        }

        // 重连始终遵循正在运行的事务模式，即使离线切换了 three_p_mode 也绝不混用代理形态。
        let mut effective_config = config.clone();
        effective_config.three_p_mode = tx.mode == Mode::ThreeP;
        capabilities::validate_linux_config(&effective_config)?;
        desktop.validate_user_data_dir(tx.data_dir(), tx.mode == Mode::OneP)?;
        linux::signal(&fd, 0)?;
        lock.verify_gateway(&tx)?;
        let upstream = resume_upstream(host().as_ref(), &profiles, &effective_config, &tx)?;
        if tx.phase == Phase::Active
            && super::runtime_status().is_some_and(|runtime| runtime.0 == tx.port)
        {
            return Ok(None);
        }

        let (resources, full_mode) = match tx.mode {
            Mode::ThreeP => (
                linux::discover().ok().map(|install| install.resources),
                None,
            ),
            Mode::OneP => {
                let install = linux::discover().context("恢复 1p 会话时未找到 Claude Desktop")?;
                linux::version(&install.resources.join("app.asar"))?;
                ensure!(super::ca_ready(&root), "本地证书缺失，无法恢复 1p 本地服务");
                let xdg_config_home = tx
                    .data_dir()
                    .parent()
                    .context("1p 数据目录缺少父目录")?
                    .to_path_buf();
                super::sync_model_compact_windows(&root, &effective_config, &upstream);
                (
                    Some(install.resources.clone()),
                    Some(FullModeLaunch {
                        resources_dir: install.resources,
                        xdg_config_home,
                    }),
                )
            }
        };
        let config_hash = super::config_hash_for_resources(
            &effective_config,
            resources.as_deref(),
            Some(&upstream),
        );
        let proxy = ProxyStart {
            port: Some(tx.port),
            client_token: tx.client_token.clone(),
            config_hash,
            full_mode,
        };
        let existing_lease = match lease {
            SettleLease::Acquired(held) => Some(held),
            _ => None,
        };
        let port = start_proxy(
            op,
            &root,
            &effective_config,
            &upstream,
            proxy,
            existing_lease,
        )?;
        if tx.phase == Phase::Applying {
            lock.mark_active(&mut tx, desktop)
                .inspect_err(|_| drop(super::stop_proxy()))?;
        }
        watch_desktop(fd, tx.id.clone(), root);
        return Ok(Some(port));
    }

    settle(op, &lock, &root, DesktopStop::TerminateIfRunning, lease).map(|_| None)
}

pub(super) fn perform_locked(
    op: &OperationGuard,
    action: &str,
) -> Result<(ClaudeLocalResult, crate::ClaudeLocalCapabilities)> {
    ensure!(!super::PREPARING_EXIT.load(Ordering::SeqCst), "正在退出");
    let root = profile_transaction::canonical_path(&super::root_dir())?;
    let message = match action {
        "launch" => {
            let config = host().load_config()?;
            capabilities::check_linux_action(action, Some(&config))?;
            let profiles = main_profile()?;
            let lock = ProfileLock::acquire(&profiles)?;
            start(op, &lock, &profiles, &root, &config)?
        }
        "stop" => match stop_locked(op)? {
            StopOutcome::OneP => "Claude 本地服务已停止。".into(),
            StopOutcome::ThreeP(None) => "Claude 本地服务已停止，Profile 已恢复。".into(),
            StopOutcome::ThreeP(Some(path)) => format!(
                "Claude 本地服务已停止。已保留修改后的 configLibrary，原备份已归档到 {}",
                path.display()
            ),
        },
        "prepare" => prepare_one_p_assets(&root, &host().load_config()?)?,
        "trust" => {
            ensure!(nss::certutil_available(), "{}", nss::MISSING_CERTUTIL_HINT);
            prepare_one_p_assets(&root, &host().load_config()?)?;
            nss::trust_ca(&super::ca_pem_path(&root))?;
            "当前用户已信任这张本地证书。".into()
        }
        "untrust" => {
            nss::untrust_ca(&super::ca_pem_path(&root))?;
            "已从当前用户的 NSS 证书库移除本地证书信任。".into()
        }
        "sync_sessions" => sync_one_p_sessions(&main_profile()?, &root, &host().load_config()?)?,
        _ => return capabilities::check_linux_action(action, None).map(|()| unreachable!()),
    };
    super::action_result(message)
}

/// 绑定到状态目录 `proxy.lock` 的本地代理独占租约，用于跨实例互斥与孤儿网关回收。
pub(super) struct ProxyLease {
    #[allow(dead_code)]
    lock: FileLock,
    root: PathBuf,
}

#[derive(Deserialize)]
struct ProxyReceipt {
    instance: String,
    pid: u32,
    start: u64,
    boot: String,
}

impl ProxyLease {
    /// 非阻塞获取 `proxy.lock`；若另一活跃实例正持有该锁则返回 `Ok(None)`。
    pub(super) fn try_acquire(root: &Path) -> Result<Option<Self>> {
        let root = profile_transaction::canonical_path(root)?;
        super::private_dir(&root)?;
        let lock_path = root.join("proxy.lock");
        let flags = libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(flags)
            .open(&lock_path)
            .with_context(|| format!("打开网关锁失败：{}", lock_path.display()))?;
        ensure!(
            file.metadata()?.is_file(),
            "网关锁非普通文件：{}",
            lock_path.display()
        );
        match FileLock::try_exclusive(file) {
            Ok(lock) => Ok(Some(Self { lock, root })),
            Err(err) if err.kind() == ErrorKind::WouldBlock => Ok(None),
            Err(err) => Err(err).context("无法获取本地网关锁"),
        }
    }

    pub(super) fn clear_receipt(&self) -> Result<()> {
        linux::remove_file_if_exists(&self.root.join(LEASE_FILE)).map(|_| ())
    }

    pub(super) fn record(&self, instance_id: Uuid, pid: u32) -> Result<()> {
        let proc_view = Proc::open()?;
        let process = proc_view.process(pid)?.context("本地网关已退出")?;
        let script = self.root.join("proxy.mjs");
        ensure!(
            process.is_proxy(&script, &proxy_instance_flag(instance_id)),
            "网关参数不匹配"
        );

        let receipt = json!({
            "instance": instance_id.to_string(),
            "pid": pid,
            "start": process.start,
            "boot": proc_view.boot,
        });
        crate::fsutil::atomic_write(&self.root.join(LEASE_FILE), &serde_json::to_vec(&receipt)?)?;
        linux::sync_dir(&self.root)
    }

    fn reap(&self) -> Result<()> {
        let receipt_path = self.root.join(LEASE_FILE);
        let receipt: ProxyReceipt = match fs::read(&receipt_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("读取网关租约失败：{}", receipt_path.display()))?,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
            Err(err) => {
                return Err(err).with_context(|| format!("读取失败：{}", receipt_path.display()));
            }
        };

        let proc_view = Proc::open()?;
        if receipt.boot == proc_view.boot
            && let Some(live) = proc_view.process(receipt.pid)?
            && live.start == receipt.start
        {
            let marker = proxy_instance_flag(Uuid::parse_str(&receipt.instance)?);
            ensure!(
                live.is_proxy(&self.root.join("proxy.mjs"), &marker),
                "网关身份不匹配"
            );

            if let Some(fd) = proc_view.pidfd(&live).context("无法打开网关 pidfd")? {
                // 先等待 1 秒让刚失去宿主 stdin 的孤儿代理自行退出，再依次升级到 SIGTERM 与 SIGKILL。
                for (sig, wait_ms) in [(libc::SIGTERM, 1_000), (libc::SIGKILL, 2_000)] {
                    if !linux::exited(&fd, wait_ms)? {
                        linux::signal(&fd, sig)?;
                    }
                }
                ensure!(linux::exited(&fd, 2_000)?, "遗留网关仍在运行");
            } else {
                let gone = proc_view
                    .process(receipt.pid)?
                    .is_none_or(|cur| cur.start != receipt.start);
                ensure!(gone, "无法打开网关 pidfd");
            }
        }
        self.clear_receipt()
    }
}

pub(super) fn proxy_instance_flag(instance: Uuid) -> String {
    format!("--claude-local-proxy-instance={instance}")
}

pub(super) fn reap_orphan_proxies(root: &Path) -> Result<()> {
    if !root.is_dir() {
        return Ok(());
    }
    ProxyLease::try_acquire(root)?.map_or(Ok(()), |lease| lease.reap())
}

#[cfg(test)]
#[path = "linux_tests.rs"]
mod tests;
