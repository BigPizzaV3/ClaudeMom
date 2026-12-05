//! Linux 3p 网关、配置、重连、退出、同目录多实例互斥与孤儿回收集成测试。

use super::*;
use crate::Host;
use crate::backend;
use std::ffi::OsStr;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::sync::{Arc, Mutex};

struct TestHost {
    config: ClaudeLocalSettings,
    upstream: Mutex<Upstream>,
    state_dir: PathBuf,
    config_path: Option<PathBuf>,
}

impl Host for TestHost {
    fn state_dir(&self) -> PathBuf {
        self.state_dir.clone()
    }

    fn ca_name(&self) -> &str {
        unreachable!()
    }

    fn load_config(&self) -> Result<ClaudeLocalSettings> {
        match &self.config_path {
            Some(path) => Ok(serde_json::from_slice(&fs::read(path)?)?),
            None => Ok(self.config.clone()),
        }
    }

    fn save_config(&self, config: &ClaudeLocalSettings) -> Result<()> {
        if let Some(path) = &self.config_path {
            crate::fsutil::atomic_write(path, &serde_json::to_vec(config)?)?;
        }
        Ok(())
    }

    fn preview_upstream(&self, _: &ClaudeLocalSettings) -> Result<Upstream> {
        Ok(self.upstream.lock().unwrap().clone())
    }

    fn prepare_upstream(&self, _: &ClaudeLocalSettings) -> Result<Upstream> {
        Ok(self.upstream.lock().unwrap().clone())
    }

    fn dictation_ready(&self, _: &ClaudeLocalSettings) -> bool {
        false
    }

    fn prepare_dictation_service(&self) -> Result<()> {
        unreachable!()
    }
}

fn test_profiles(root: &Path) -> ProfileSet {
    let one_p = root.join("Claude");
    ProfileSet {
        mode: one_p.clone(),
        data: one_p,
        three_p: root.join("Claude-3p"),
    }
}

fn three_p_config() -> ClaudeLocalSettings {
    ClaudeLocalSettings {
        enabled: true,
        three_p_mode: true,
        voice_input: false,
        cowork: false,
        ..ClaudeLocalSettings::default()
    }
}

fn begin_fixture(
    lock: &ProfileLock,
    owner: &Path,
    boot: &str,
    binary: Image,
) -> (Transaction, Value) {
    let port = 45551;
    let client_token = Uuid::new_v4().to_string();
    let entry = json!({
        "inferenceGatewayBaseUrl": format!("http://127.0.0.1:{port}"),
        "inferenceGatewayApiKey": client_token,
    });
    let gateway_digest = profile_transaction::gateway_entry_digest(&entry).unwrap();
    let params = BeginParams {
        id: Uuid::new_v4().to_string(),
        owner: owner.to_owned(),
        boot: boot.into(),
        binary,
        port,
        client_token,
        gateway_digest,
        upstream_identity: String::new(),
        config_hash: String::new(),
    };
    (lock.begin(params).unwrap(), entry)
}

fn spawn_test_child(test_name: &str, envs: &[(&str, &OsStr)], clear_sandbox: bool) -> Command {
    let mut cmd = Command::new(std::env::current_exe().unwrap());
    cmd.args(["--exact", &format!("backend::linux::tests::{test_name}")]);
    if clear_sandbox {
        cmd.env_remove("CLAUDE_MOM_TEST_SANDBOX");
    }
    for (key, value) in envs {
        cmd.env(key, value);
    }
    cmd
}

fn assert_child_ok(mut cmd: Command) {
    let output = cmd.output().unwrap();
    assert!(output.status.success(), "{output:?}");
}

/// 在独立子进程中安装空白 `TestHost` 并执行测试，避免全局静态 `Host` 互相污染。
fn run_isolated_host_test(test_name: &str, body: impl FnOnce(&Path, ProfileSet, PathBuf)) {
    const ENV: &str = "CLAUDE_LOCAL_BACKEND_TEST";
    if std::env::var(ENV).is_ok_and(|value| value == test_name) {
        let dir = tempfile::tempdir().unwrap();
        let host = TestHost {
            config: ClaudeLocalSettings::default(),
            upstream: Mutex::default(),
            state_dir: dir.path().join("state"),
            config_path: None,
        };
        assert!(crate::install_host(Arc::new(host)));
        let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
        return body(dir.path(), main_profile().unwrap(), root);
    }
    assert_child_ok(spawn_test_child(
        test_name,
        &[(ENV, OsStr::new(test_name))],
        true,
    ));
}

fn make_fake_install(dir: &Path, launcher_script: &str) -> PathBuf {
    fs::copy("/bin/bash", dir.join("claude-desktop")).unwrap();
    let launcher = dir.join("launch");
    fs::write(&launcher, launcher_script).unwrap();
    fs::set_permissions(&launcher, fs::Permissions::from_mode(0o700)).unwrap();

    let pkg = br#"{"name":"@ant/desktop","version":"6.28899.6"}"#;
    let index_json = json!({ "files": { "package.json": { "offset": "0", "size": pkg.len() } } });
    let mut index = serde_json::to_vec(&index_json).unwrap();
    let json_len = index.len() as u32;
    index.resize(index.len().next_multiple_of(4), 0);
    let payload = index.len() as u32 + 4;
    let mut asar = Vec::new();
    for word in [4u32, payload + 4, payload, json_len] {
        asar.extend(word.to_le_bytes());
    }
    asar.extend(index);
    asar.extend(pkg);

    fs::create_dir_all(dir.join("resources")).unwrap();
    fs::write(dir.join("resources/app.asar"), asar).unwrap();
    launcher
}

fn wait_for_proc(proc_view: &Proc, pid: u32, check: impl Fn(&Process) -> bool) -> Process {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(process) = proc_view.process(pid).unwrap().filter(&check) {
            return process;
        }
        assert!(
            Instant::now() < deadline,
            "等待测试进程 {pid} 出现在 /proc 超时"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn find_archived_dirs(three_p: &Path, prefix: &str) -> Vec<PathBuf> {
    fs::read_dir(three_p)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(prefix))
        })
        .collect()
}

#[test]
fn stale_proxy_reaper_skips_held_lease_and_reaps_orphan_custom_node() {
    const ROOT_ENV: &str = "CLAUDE_LOCAL_TEST_REAP_ROOT";
    const TEST: &str = "stale_proxy_reaper_skips_held_lease_and_reaps_orphan_custom_node";
    if let Some(root) = std::env::var_os(ROOT_ENV) {
        return crate::reap_stale_proxy(Path::new(&root));
    }
    let Some(node) = crate::node::locate_node() else {
        return;
    };

    let dir = tempfile::tempdir().unwrap();
    let custom_node = dir.path().join("custom-node");
    let script = dir.path().join("proxy.mjs");
    fs::copy(&node, &custom_node).unwrap();
    fs::write(&script, "setInterval(() => {}, 1000);").unwrap();

    let lease = ProxyLease::try_acquire(dir.path()).unwrap().unwrap();
    let instance_id = Uuid::new_v4();
    let marker = proxy_instance_flag(instance_id);
    let mut child = Command::new(&custom_node)
        .args([&script, Path::new(&marker)])
        .spawn()
        .unwrap();

    let check_result = (|| -> Result<()> {
        let proc_view = Proc::open()?;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let live = proc_view.process(child.id())?;
            if live.is_some_and(|process| process.is_proxy(&script, &marker)) {
                break;
            }
            ensure!(
                child.try_wait()?.is_none() && Instant::now() < deadline,
                "等待测试代理启动超时"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        lease.record(instance_id, child.id())?;
        assert_child_ok(spawn_test_child(
            TEST,
            &[(ROOT_ENV, dir.path().as_os_str())],
            false,
        ));
        ensure!(
            child.try_wait()?.is_none() && dir.path().join(LEASE_FILE).is_file(),
            "活跃租约被误清理"
        );
        Ok(())
    })();

    drop(lease);
    let reaped = reap_orphan_proxies(dir.path());
    let exited = child.try_wait().unwrap().is_some();
    if !exited {
        let _ = backend::terminate_child(&mut child, Duration::ZERO);
    }
    check_result.and(reaped).unwrap();
    assert!(exited && !dir.path().join(LEASE_FILE).exists());
}

#[test]
fn status_uses_host_fingerprint_and_detects_label_override_drift() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_FP_DIR";
    const TEST: &str = "status_uses_host_fingerprint_and_detects_label_override_drift";
    let Some(install) = std::env::var_os(INSTALL_ENV) else {
        let dir = tempfile::tempdir().unwrap();
        let launcher_script = "#!/bin/sh\nexec \"$CLAUDE_LOCAL_DESKTOP_DIR/claude-desktop\" -c 'trap \"exit\" TERM; while :; do sleep 0.1; done' fix \"$@\"\n";
        let launcher = make_fake_install(dir.path(), launcher_script);
        let envs = [
            (INSTALL_ENV, dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_DIR", dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_LAUNCHER", launcher.as_os_str()),
        ];
        return assert_child_ok(spawn_test_child(TEST, &envs, false));
    };

    let mut upstream = Upstream {
        root: "http://127.0.0.1:42001".into(),
        token: "k".into(),
        default_model: "m".into(),
        models: vec!["m".into()],
        ..Default::default()
    };
    upstream
        .model_names
        .insert("m".into(), json!({ "name": "A" }));
    upstream.model_windows.insert("m".into(), 200_000);

    let config = three_p_config();
    let state_dir = PathBuf::from(&install).join("host");
    let host = Arc::new(TestHost {
        config: config.clone(),
        upstream: Mutex::new(upstream),
        state_dir,
        config_path: None,
    });
    assert!(crate::install_host(host.clone()));

    let fingerprint = Host::upstream_fingerprint(host.as_ref(), &config);
    let expected = backend::hash_with_desktop(&config, fingerprint, None);
    assert_eq!(
        backend::config_hash_for_resources(&config, None, None),
        expected
    );

    // 验证 status().source_app 与 desktop::source_app() 返回一致的官方安装目录。
    let initial_status = crate::status().unwrap();
    assert_eq!(
        PathBuf::from(&initial_status.source_app),
        crate::desktop::source_app(Instant::now() + Duration::from_secs(1)).unwrap()
    );

    let (launched, _) = crate::perform_with_capabilities("launch").unwrap();
    assert!(
        launched.status.running && launched.status.local_process && !launched.status.needs_restart
    );

    let profiles = main_profile().unwrap();
    let tx = profile_transaction::inspect(&profiles).unwrap().unwrap();
    let set_label = |label: &str| {
        host.upstream
            .lock()
            .unwrap()
            .model_names
            .insert("m".into(), json!({ "name": label }));
    };
    set_label("B");
    assert!(crate::status().unwrap().needs_restart);
    assert!(resume_upstream(host.as_ref(), &profiles, &config, &tx).is_err());

    set_label("A");
    host.upstream.lock().unwrap().api_format = "openai_responses".into();
    assert!(resume_upstream(host.as_ref(), &profiles, &config, &tx).is_err());

    let (stopped, _) = crate::perform_with_capabilities("stop").unwrap();
    assert!(!stopped.status.running && !stopped.status.pending_profile_restore);
}

#[test]
fn status_distinguishes_owned_foreign_and_unknown_schema() {
    let dir = tempfile::tempdir().unwrap();
    let profiles = test_profiles(dir.path());
    let own = profile_transaction::canonical_path(&dir.path().join("own")).unwrap();
    let other = profile_transaction::canonical_path(&dir.path().join("other")).unwrap();

    let idle = inspect_profile(&profiles, &own).unwrap();
    assert!(!idle.pending_profile_restore && !idle.profile_blocked);

    let lock = ProfileLock::acquire(&profiles).unwrap();
    let (mut tx, _) = begin_fixture(&lock, &own, &Proc::open().unwrap().boot, Image::fixture());
    assert!(
        inspect_profile(&profiles, &own)
            .unwrap()
            .pending_profile_restore
    );

    let foreign = inspect_profile(&profiles, &other).unwrap();
    assert!(foreign.profile_blocked && foreign.warning.unwrap().contains("另一管理器"));

    lock.mark_restoring(&mut tx).unwrap();
    let warning = inspect_profile(&profiles, &own).unwrap().warning.unwrap();
    assert!(warning.contains("等待恢复"));

    lock.finish(&tx).unwrap();
    fs::write(
        profile_transaction::journal_path(&profiles).unwrap(),
        br#"{"schema":999}"#,
    )
    .unwrap();
    let unknown = inspect_profile(&profiles, &own).unwrap();
    assert!(unknown.profile_blocked && unknown.warning.unwrap().contains("版本"));
}

#[test]
fn configuring_linux_validates_changes_without_needing_profile_lock() {
    let dir = tempfile::tempdir().unwrap();
    let profiles = test_profiles(dir.path());
    let settings_path = dir.path().join("settings.json");
    fs::write(
        &settings_path,
        serde_json::to_vec(&three_p_config()).unwrap(),
    )
    .unwrap();

    let host = TestHost {
        config: ClaudeLocalSettings::default(),
        upstream: Mutex::default(),
        state_dir: PathBuf::new(),
        config_path: Some(settings_path),
    };
    let _held_lock = ProfileLock::acquire(&profiles).unwrap();

    let invalid_update = |latest: &ClaudeLocalSettings| {
        let mut next = latest.clone();
        next.voice_input = true;
        Ok(next)
    };
    assert!(save_config_with(&host, invalid_update).is_err());

    let mut patch = Map::new();
    patch.insert("model".into(), json!("claude-sonnet-4-6"));
    save_config_with(&host, |latest| backend::merge_config_patch(latest, patch)).unwrap();
    assert_eq!(host.load_config().unwrap().model, "claude-sonnet-4-6");
}

#[test]
fn launch_rejects_redirected_extra_env_and_mismatched_three_p_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let profiles = test_profiles(dir.path());
    fs::create_dir_all(&profiles.mode).unwrap();
    fs::create_dir_all(&profiles.three_p).unwrap();

    let mut upstream = Upstream::default();
    assert!(launch_directories(&profiles, &upstream).is_ok());
    for key in ["HOME", "XDG_CONFIG_HOME", "CLAUDE_USER_DATA_DIR"] {
        upstream.extra_env = vec![(key.into(), dir.path().join("other").display().to_string())];
        assert!(launch_directories(&profiles, &upstream).is_err(), "{key}");
    }

    upstream.extra_env.clear();
    let target = dir.path().join("elsewhere");
    fs::create_dir(&target).unwrap();
    fs::remove_dir(&profiles.three_p).unwrap();
    symlink(&target, &profiles.three_p).unwrap();
    assert!(launch_directories(&profiles, &upstream).is_ok());

    let mut mismatched = profiles;
    mismatched.data = dir.path().join("Other");
    assert!(launch_directories(&mismatched, &upstream).is_err());
}

#[test]
fn shutdown_blocks_queued_resume_and_never_traps_on_foreign_or_unknown_journal() {
    const TEST: &str =
        "shutdown_blocks_queued_resume_and_never_traps_on_foreign_or_unknown_journal";
    run_isolated_host_test(TEST, |dir, profiles, _| {
        let lock = ProfileLock::acquire(&profiles).unwrap();
        let other = profile_transaction::canonical_path(&dir.join("other-host")).unwrap();
        let _ = begin_fixture(&lock, &other, &Proc::open().unwrap().boot, Image::fixture());
        drop(lock);

        backend::shutdown().unwrap();
        assert_eq!(crate::resume_attached_proxy().unwrap(), None);

        backend::PREPARING_EXIT.store(false, Ordering::SeqCst);
        fs::write(
            profile_transaction::journal_path(&profiles).unwrap(),
            br#"{"schema":999}"#,
        )
        .unwrap();
        backend::shutdown().unwrap();
    });
}

#[test]
fn stop_reports_conflict_archive_and_clean_restore() {
    const TEST: &str = "stop_reports_conflict_archive_and_clean_restore";
    run_isolated_host_test(TEST, |_, profiles, root| {
        let lib = profiles.three_p.join("configLibrary");
        fs::create_dir_all(&lib).unwrap();
        fs::write(lib.join("orig.json"), b"orig").unwrap();

        let old_boot = Uuid::new_v4().to_string();
        let apply = || {
            let lock = ProfileLock::acquire(&profiles).unwrap();
            let (tx, entry) = begin_fixture(&lock, &root, &old_boot, Image::fixture());
            lock.apply(&tx, &entry).unwrap();
        };
        apply();
        let (result, _) = backend::perform_with_capabilities("stop").unwrap();
        assert_eq!(result.message, "Claude 本地服务已停止，Profile 已恢复。");
        assert_eq!(fs::read(lib.join("orig.json")).unwrap(), b"orig");

        apply();
        fs::write(lib.join("edited.json"), b"edited").unwrap();
        let (result, _) = backend::perform_with_capabilities("stop").unwrap();
        assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
        assert_eq!(fs::read(lib.join("edited.json")).unwrap(), b"edited");
        let archived =
            find_archived_dirs(&profiles.three_p, "configLibrary.claude-local-conflict-");
        assert_eq!(archived.len(), 1);
        assert_eq!(fs::read(archived[0].join("orig.json")).unwrap(), b"orig");
        assert_eq!(
            result.message,
            format!(
                "Claude 本地服务已停止。已保留修改后的 configLibrary，原备份已归档到 {}",
                archived[0].display()
            )
        );
    });
}

#[test]
fn shutdown_settles_previous_boot_transaction_and_auto_archives_foreign_library() {
    const TEST: &str =
        "shutdown_settles_previous_boot_transaction_and_auto_archives_foreign_library";
    run_isolated_host_test(TEST, |_, profiles, root| {
        let lib = profiles.three_p.join("configLibrary");
        fs::create_dir_all(&lib).unwrap();
        fs::write(lib.join("orig.json"), b"orig").unwrap();

        let lock = ProfileLock::acquire(&profiles).unwrap();
        let old_boot = Uuid::new_v4().to_string();
        let (tx, entry) = begin_fixture(&lock, &root, &old_boot, Image::fixture());
        lock.apply(&tx, &entry).unwrap();

        fs::remove_dir_all(&lib).unwrap();
        fs::create_dir(&lib).unwrap();
        fs::write(lib.join("foreign.json"), b"foreign").unwrap();

        backend::private_dir(&root).unwrap();
        let stale_receipt = json!({
            "instance": old_boot,
            "pid": 999999,
            "start": 1,
            "boot": old_boot,
        });
        fs::write(
            root.join(LEASE_FILE),
            serde_json::to_vec(&stale_receipt).unwrap(),
        )
        .unwrap();
        drop(lock);

        backend::shutdown().unwrap();
        assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
        assert!(!root.join(LEASE_FILE).exists());
        assert_eq!(fs::read(lib.join("foreign.json")).unwrap(), b"foreign");
        let archived =
            find_archived_dirs(&profiles.three_p, "configLibrary.claude-local-conflict-");
        assert_eq!(archived.len(), 1);
        assert_eq!(fs::read(archived[0].join("orig.json")).unwrap(), b"orig");
    });
}

#[test]
fn deferred_shutdown_on_symlink_preserves_journal_and_release_proxy_on_exit_stops_owned_proxy() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_DEFERRED_EXIT_DIR";
    const TEST: &str = "deferred_shutdown_on_symlink_preserves_journal_and_release_proxy_on_exit_stops_owned_proxy";
    let Some(install) = std::env::var_os(INSTALL_ENV) else {
        let dir = tempfile::tempdir().unwrap();
        let launcher_script = "#!/bin/sh\nexec \"$CLAUDE_LOCAL_DESKTOP_DIR/claude-desktop\" -c 'trap \"exit\" TERM; while :; do sleep 0.1; done' fix \"$@\"\n";
        let launcher = make_fake_install(dir.path(), launcher_script);
        let envs = [
            (INSTALL_ENV, dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_DIR", dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_LAUNCHER", launcher.as_os_str()),
        ];
        return assert_child_ok(spawn_test_child(TEST, &envs, true));
    };

    let upstream = Upstream {
        root: "http://127.0.0.1:42001".into(),
        token: "k".into(),
        default_model: "m".into(),
        models: vec!["m".into()],
        ..Default::default()
    };
    let config = three_p_config();
    let state_dir = PathBuf::from(&install).join("host");
    let host = Arc::new(TestHost {
        config,
        upstream: Mutex::new(upstream),
        state_dir,
        config_path: None,
    });
    assert!(crate::install_host(host));

    let (launched, _) = crate::perform_with_capabilities("launch").unwrap();
    assert!(launched.status.running && launched.status.local_process);

    let profiles = main_profile().unwrap();
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
    assert!(backend::runtime_status().is_some());
    assert!(root.join(LEASE_FILE).is_file());
    assert!(ProxyLease::try_acquire(&root).unwrap().is_none());

    // 会话运行期间把主配置文件替换成指向 dotfiles 的符号链接，使退出前恢复被安全拒绝。
    let one_cfg = profiles.mode.join("claude_desktop_config.json");
    let dotfiles = PathBuf::from(&install).join("dotfiles.json");
    fs::write(&dotfiles, br#"{"dotfiles":true}"#).unwrap();
    fs::remove_file(&one_cfg).unwrap();
    symlink(&dotfiles, &one_cfg).unwrap();

    let err = crate::shutdown().unwrap_err();
    assert!(
        format!("{err:#}").contains("符号链接"),
        "unexpected error: {err:#}"
    );
    assert_eq!(
        profile_transaction::inspect(&profiles)
            .unwrap()
            .unwrap()
            .phase,
        Phase::Restoring
    );
    assert!(
        fs::symlink_metadata(&one_cfg)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read(&dotfiles).unwrap(), br#"{"dotfiles":true}"#);
    assert!(backend::runtime_status().is_some());
    assert!(!backend::PREPARING_EXIT.load(Ordering::SeqCst));

    // 用户确认「仍然退出」后：释放本实例持有的代理与租约，同时保留事务日志与用户符号链接。
    crate::release_proxy_on_exit();
    assert!(backend::runtime_status().is_none());
    assert!(!root.join(LEASE_FILE).exists());
    assert!(ProxyLease::try_acquire(&root).unwrap().is_some());
    assert_eq!(
        profile_transaction::inspect(&profiles)
            .unwrap()
            .unwrap()
            .phase,
        Phase::Restoring
    );
    assert!(
        fs::symlink_metadata(&one_cfg)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    assert_eq!(fs::read(&dotfiles).unwrap(), br#"{"dotfiles":true}"#);
    assert_eq!(crate::resume_attached_proxy().unwrap(), None);
}

#[test]
fn deferred_shutdown_with_unattached_cross_boot_desktop_preserves_journal_and_desktop() {
    const TEST: &str =
        "deferred_shutdown_with_unattached_cross_boot_desktop_preserves_journal_and_desktop";
    run_isolated_host_test(TEST, |dir, profiles, root| {
        let proc_view = Proc::open().unwrap();
        let fixture_bin = dir.join("fake-claude-desktop");
        fs::copy("/bin/bash", &fixture_bin).unwrap();
        let fixture_image = Image::new(&fixture_bin, &fs::metadata(&fixture_bin).unwrap());

        let lock = ProfileLock::acquire(&profiles).unwrap();
        let old_boot = Uuid::new_v4().to_string();
        let (tx, entry) = begin_fixture(&lock, &root, &old_boot, fixture_image);
        lock.apply(&tx, &entry).unwrap();
        drop(lock);

        let mut desktop = Command::new(&fixture_bin)
            .args([
                "-c",
                "trap 'exit 0' TERM; while :; do sleep 0.1; done",
                "claude-desktop-unattached",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let check = (|| -> Result<()> {
            let _ = wait_for_proc(&proc_view, desktop.id(), |process| {
                process.is_launch_image(&tx.binary)
            });

            let err = crate::shutdown().unwrap_err();
            assert!(
                format!("{err:#}").contains("Claude Desktop 仍在使用 Profile"),
                "unexpected error: {err:#}"
            );
            assert!(proc_view.process(desktop.id())?.is_some());
            assert_eq!(
                profile_transaction::inspect(&profiles)?.unwrap().phase,
                Phase::Restoring
            );

            crate::release_proxy_on_exit();
            assert!(proc_view.process(desktop.id())?.is_some());
            assert_eq!(
                profile_transaction::inspect(&profiles)?.unwrap().phase,
                Phase::Restoring
            );
            assert_eq!(crate::resume_attached_proxy()?, None);
            Ok(())
        })();

        let _ = backend::terminate_child(&mut desktop, Duration::ZERO);
        check.unwrap();

        // 外部 Desktop 退出且下次启动时，保留的事务日志可正常完成恢复。
        backend::PREPARING_EXIT.store(false, Ordering::SeqCst);
        crate::shutdown().unwrap();
        assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
    });
}

#[test]
fn same_root_idle_manager_cannot_stop_or_shutdown_active_session() {
    const ACTIVE_ROOT_ENV: &str = "CLAUDE_LOCAL_TEST_ACTIVE_ROOT";
    const READY_FILE_ENV: &str = "CLAUDE_LOCAL_TEST_ACTIVE_READY";
    const TEST: &str = "same_root_idle_manager_cannot_stop_or_shutdown_active_session";

    // 子进程扮演实例 A：持有 ProxyLease + Active 事务 + 运行中的受管 Desktop，并释放短期 ProfileLock。
    if let (Some(root_env), Some(ready_env)) = (
        std::env::var_os(ACTIVE_ROOT_ENV),
        std::env::var_os(READY_FILE_ENV),
    ) {
        let root = profile_transaction::canonical_path(Path::new(&root_env)).unwrap();
        let profiles = main_profile().unwrap();
        let proc_view = Proc::open().unwrap();
        let _lease = ProxyLease::try_acquire(&root).unwrap().unwrap();
        let lock = ProfileLock::acquire(&profiles).unwrap();

        // 复制独立二进制以获得唯一 inode，避免 /proc 扫描匹配到宿主机上其他 bash 进程。
        let fixture_bin = Path::new(&ready_env).with_file_name("fake-claude-desktop");
        fs::copy("/bin/bash", &fixture_bin).unwrap();
        let fixture_image = Image::new(&fixture_bin, &fs::metadata(&fixture_bin).unwrap());
        let (mut tx, entry) = begin_fixture(&lock, &root, &proc_view.boot, fixture_image);
        lock.apply(&tx, &entry).unwrap();

        let gateway_flag = backend::gateway_flag(tx.port);
        let marker = tx.marker();
        let mut desktop = Command::new(&fixture_bin)
            .args([
                "-c",
                "trap 'exit 0' TERM; while :; do sleep 0.1; done",
                "claude-desktop-fixture",
                &gateway_flag,
                &marker,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let desktop_proc = wait_for_proc(&proc_view, desktop.id(), |process| {
            process.is_launch_image(&tx.binary) && process.has_arg(&marker)
        });
        lock.mark_active(&mut tx, desktop_proc).unwrap();
        drop(lock);

        fs::write(&ready_env, desktop.id().to_string()).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while Path::new(&ready_env).exists() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = backend::terminate_child(&mut desktop, Duration::ZERO);
        return;
    }

    // 父测试在独立宿主进程中扮演共享同一 state_dir 的空闲实例 B。
    run_isolated_host_test(TEST, |dir, profiles, root| {
        let ready_file = dir.join("active-ready");
        let mut active_manager = spawn_test_child(
            TEST,
            &[
                (ACTIVE_ROOT_ENV, root.as_os_str()),
                (READY_FILE_ENV, ready_file.as_os_str()),
            ],
            false,
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        while !ready_file.exists() {
            assert!(Instant::now() < deadline, "等待实例 A 就绪超时");
            std::thread::sleep(Duration::from_millis(20));
        }
        let desktop_pid: u32 = fs::read_to_string(&ready_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();

        let result = (|| -> Result<()> {
            let proc_view = Proc::open()?;
            let op = backend::lock_operation();

            // 空闲实例 B 关闭窗口时必须成功退出且绝不能打扰实例 A 的 Desktop 与事务。
            shutdown_locked(&op)?;
            assert!(
                proc_view.process(desktop_pid)?.is_some(),
                "实例 A 的 Desktop 被误杀"
            );
            assert_eq!(
                profile_transaction::inspect(&profiles)?.unwrap().phase,
                Phase::Active
            );

            // 空闲实例 B 点「停止」时必须明确拒绝，绝不能结束实例 A 的 Desktop。
            let stop_err = stop_locked(&op).unwrap_err();
            assert!(
                format!("{stop_err:#}").contains("另一 ClaudeMom 实例"),
                "unexpected error: {stop_err:#}"
            );
            assert!(
                proc_view.process(desktop_pid)?.is_some(),
                "stop 误杀实例 A 的 Desktop"
            );
            assert_eq!(
                profile_transaction::inspect(&profiles)?.unwrap().phase,
                Phase::Active
            );

            // 空闲实例 B 启动时执行 resume 也必须跳过而不打扰实例 A。
            assert_eq!(resume_locked(&op)?, None);
            assert!(proc_view.process(desktop_pid)?.is_some());
            Ok(())
        })();

        let _ = fs::remove_file(&ready_file);
        let _ = active_manager.wait();
        result.unwrap();

        // 实例 A 释放租约后，实例 B 应能正常接管并清理遗留事务。
        let op = backend::lock_operation();
        stop_locked(&op).unwrap();
        assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
    });
}

#[test]
fn watcher_drains_lingering_launcher_and_restores_profile() {
    const TEST: &str = "watcher_drains_lingering_launcher_and_restores_profile";
    run_isolated_host_test(TEST, |_, profiles, root| {
        let proc_view = Proc::open().unwrap();
        let lock = ProfileLock::acquire(&profiles).unwrap();
        let (mut tx, entry) = begin_fixture(&lock, &root, &proc_view.boot, Image::fixture());
        lock.apply(&tx, &entry).unwrap();

        let mut desktop = Command::new("/bin/sh")
            .args(["-c", "sleep 0.15"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let marker = tx.marker();
        let mut launcher = Command::new("/bin/sh")
            .args(["-c", "sleep 0.25", "sh", &marker])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let desktop_proc = wait_for_proc(&proc_view, desktop.id(), |_| true);
        let fd = proc_view.pidfd(&desktop_proc).unwrap().unwrap();
        lock.mark_active(&mut tx, desktop_proc).unwrap();
        drop(lock);

        watch_desktop(fd, tx.id.clone(), root);
        let deadline = Instant::now() + Duration::from_secs(5);
        while profile_transaction::inspect(&profiles).unwrap().is_some() {
            assert!(Instant::now() < deadline, "watcher did not settle");
            std::thread::sleep(Duration::from_millis(25));
        }
        let _ = (desktop.wait(), launcher.wait());
    });
}

#[test]
fn opportunistic_resume_skips_foreign_live_lock() {
    const HOLD_ENV: &str = "CLAUDE_LOCAL_TEST_HOLD_PROFILE";
    const TEST: &str = "opportunistic_resume_skips_foreign_live_lock";
    if let Some(dir) = std::env::var_os(HOLD_ENV) {
        let lock = ProfileLock::acquire(&main_profile().unwrap()).unwrap();
        let owner = profile_transaction::canonical_path(Path::new(&dir)).unwrap();
        let _ = begin_fixture(&lock, &owner, &Proc::open().unwrap().boot, Image::fixture());
        fs::write(Path::new(&dir).join("ready"), b"1").unwrap();
        return std::thread::sleep(Duration::from_secs(5));
    }

    run_isolated_host_test(TEST, |dir, _, _| {
        let foreign = dir.join("foreign");
        fs::create_dir(&foreign).unwrap();
        let mut holder = spawn_test_child(TEST, &[(HOLD_ENV, foreign.as_os_str())], false)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !foreign.join("ready").exists() {
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(20));
        }
        let resumed = crate::resume_attached_proxy();
        let _ = backend::terminate_child(&mut holder, Duration::ZERO);
        assert_eq!(resumed.unwrap(), None);
    });
}

#[test]
fn gateway_installer_preserves_existing_templates_and_builtins() {
    let dir = tempfile::tempdir().unwrap();
    let mock = dir.path().join("mock/keep.json");
    let ext = dir.path().join("extensions/keep.js");
    fs::create_dir_all(mock.parent().unwrap()).unwrap();
    fs::create_dir_all(ext.parent().unwrap()).unwrap();
    fs::write(&mock, b"template").unwrap();
    fs::write(&ext, b"builtin").unwrap();

    backend::install_gateway_assets(dir.path()).unwrap();
    for (name, _) in backend::GATEWAY_ASSETS {
        assert!(dir.path().join(name).is_file());
    }
    assert_eq!(fs::read(&mock).unwrap(), b"template");
    assert_eq!(fs::read(&ext).unwrap(), b"builtin");
}

#[test]
fn linux_remote_info_and_auto_takeover_are_disabled_noops() {
    assert_eq!(
        crate::remote_info().unwrap(),
        json!({ "enabled": false, "running": false })
    );
    assert_eq!(
        crate::try_takeover_unmanaged_desktop(&[]).unwrap(),
        crate::TakeoverOutcome::Idle
    );
}
