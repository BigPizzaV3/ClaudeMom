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
        "ClaudeMom Local CA"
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
        mode: BeginMode::ThreeP { gateway_digest },
        id: Uuid::new_v4().to_string(),
        owner: owner.to_owned(),
        boot: boot.into(),
        binary,
        port,
        client_token,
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

// The fixture process owns a temporary Desktop installation and a separate HOME.
fn with_test_install(test_name: &str, body: impl FnOnce(&Path, ProfileSet, PathBuf)) {
    with_test_install_env(test_name, &[], body);
}

fn with_test_install_env(
    test_name: &str,
    extra_envs: &[(&str, &OsStr)],
    body: impl FnOnce(&Path, ProfileSet, PathBuf),
) {
    const MARKER: &str = "CLAUDE_LOCAL_TEST_INSTALLED_HOST";
    if std::env::var(MARKER).as_deref() != Ok(test_name) {
        let dir = tempfile::tempdir().unwrap();
        let launcher = make_fake_install(
            dir.path(),
            r#"#!/bin/sh
exec "$CLAUDE_LOCAL_DESKTOP_DIR/claude-desktop" -c 'trap "exit" TERM; while :; do sleep 0.1; done' fix "$@"
"#,
        );
        let sandbox_home = crate::test_sandbox::active_home()
            .unwrap()
            .join(format!("install-home-{}-{}", test_name, Uuid::new_v4()));
        fs::create_dir_all(&sandbox_home).unwrap();
        let mut envs = vec![
            (MARKER, OsStr::new(test_name)),
            ("HOME", sandbox_home.as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_DIR", dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_LAUNCHER", launcher.as_os_str()),
        ];
        envs.extend_from_slice(extra_envs);
        let output = spawn_test_child(test_name, &envs, false).output().unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        assert!(output.status.success(), "{output:?}");
        return;
    }
    let dir = PathBuf::from(std::env::var_os("CLAUDE_LOCAL_DESKTOP_DIR").unwrap());
    let config = one_p_config();
    let path = dir.join("settings.json");
    fs::write(&path, serde_json::to_vec(&config).unwrap()).unwrap();
    let host = TestHost {
        config,
        config_path: Some(path),
        state_dir: dir.join("state"),
        upstream: Mutex::new(Upstream {
            root: "http://127.0.0.1:42001".into(),
            token: "test".into(),
            default_model: "m".into(),
            models: vec!["m".into()],
            ..Default::default()
        }),
    };
    assert!(crate::install_host(Arc::new(host)));
    body(&dir, main_profile().unwrap(), backend::root_dir());
}

/// 通过短命子进程复制/写入可执行文件，避免多线程测试进程短暂持有写句柄触发 Linux ETXTBSY（os error 26）。
fn copy_executable(src: &Path, dst: &Path) {
    assert!(
        Command::new("cp")
            .args([src.as_os_str(), dst.as_os_str()])
            .status()
            .unwrap()
            .success()
    );
}

fn write_executable_script(path: &Path, body: &str) {
    assert!(
        Command::new("/bin/sh")
            .args(["-c", "printf '%s' \"$2\" > \"$1\" && chmod 700 \"$1\"", "sh"])
            .args([path.as_os_str(), std::ffi::OsStr::new(body)])
            .status()
            .unwrap()
            .success()
    );
}

fn make_fake_install(dir: &Path, launcher_script: &str) -> PathBuf {
    copy_executable(Path::new("/bin/bash"), &dir.join("claude-desktop"));
    let launcher = dir.join("launch");
    write_executable_script(&launcher, launcher_script);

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

    fs::create_dir_all(dir.join("resources/ion-dist")).unwrap();
    fs::write(dir.join("resources/app.asar"), asar).unwrap();
    fs::write(
        dir.join("resources/ion-dist/index.html"),
        r#"<!doctype html><html data-build-id="test-build"><head></head><body></body></html>"#,
    )
    .unwrap();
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
    copy_executable(&node, &custom_node);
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

fn one_p_config() -> ClaudeLocalSettings {
    ClaudeLocalSettings {
        enabled: true,
        three_p_mode: false,
        localization: true,
        voice_input: false,
        computer_use: false,
        background_mode: false,
        force_background_mode: false,
        cowork: false,
        auto_takeover: false,
        session_sync: false,
        import_cli_sessions: false,
        remote_control: true,
        remote_control_lan: false,
        ..ClaudeLocalSettings::default()
    }
}

#[test]
fn sync_recorded_locale_writes_preserves_clears_only_zh_hans_and_rejects_symlink() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = dir.path().join("config.json");

    // 文件不存在且关闭汉化时，不额外创建文件。
    sync_recorded_locale(dir.path(), false).unwrap();
    assert!(!cfg.exists());

    // 开启汉化时写入 zh-Hans，并保留已有键。
    fs::write(&cfg, br#"{"theme":"dark","nested":{"k":1}}"#).unwrap();
    sync_recorded_locale(dir.path(), true).unwrap();
    let after_enable: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    assert_eq!(after_enable["locale"], "zh-Hans");
    assert_eq!(after_enable["theme"], "dark");
    assert_eq!(after_enable["nested"]["k"], 1);

    // 关闭汉化时仅当当前值为 zh-Hans 才移除，其它键保持原样。
    sync_recorded_locale(dir.path(), false).unwrap();
    let after_disable: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    assert!(after_disable.get("locale").is_none());
    assert_eq!(after_disable["theme"], "dark");
    assert_eq!(after_disable["nested"]["k"], 1);

    // 用户自选的其他 locale 在关闭汉化时不得被删除。
    fs::write(&cfg, br#"{"locale":"ja","theme":"dark"}"#).unwrap();
    sync_recorded_locale(dir.path(), false).unwrap();
    let preserved: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    assert_eq!(preserved["locale"], "ja");
    assert_eq!(preserved["theme"], "dark");

    // 符号链接目标不得被穿透改写。
    let outside = dir.path().join("outside.json");
    fs::write(&outside, br#"{"outside":true}"#).unwrap();
    fs::remove_file(&cfg).unwrap();
    symlink(&outside, &cfg).unwrap();
    assert!(sync_recorded_locale(dir.path(), true).is_err());
    assert_eq!(fs::read(&outside).unwrap(), br#"{"outside":true}"#);
}

#[test]
fn one_p_launch_directories_preserves_home_and_rejects_redirected_extra_env() {
    let dir = tempfile::tempdir().unwrap();
    let profiles = ProfileSet {
        mode: dir.path().join("native/Claude"),
        data: dir.path().join("native/Claude"),
        three_p: dir.path().join("native/Claude-3p"),
    };
    let root = dir.path().join("state");
    let recorded_dir = prepare_recorded_dir(&profiles, &root).unwrap();
    assert_eq!(
        fs::metadata(&recorded_dir).unwrap().permissions().mode() & 0o777,
        0o700
    );

    let xdg = recorded_dir.parent().unwrap();
    let mut upstream = Upstream::default();
    let dirs = resolve_launch_dirs(xdg, &recorded_dir, &upstream).unwrap();
    assert_eq!(dirs.xdg_config_home, xdg);

    for key in ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CLAUDE_USER_DATA_DIR"] {
        upstream.extra_env = vec![(key.into(), dir.path().join("other").display().to_string())];
        assert!(
            resolve_launch_dirs(xdg, &recorded_dir, &upstream).is_err(),
            "{key}"
        );
    }
}

#[test]
fn one_p_prepare_trust_untrust_and_status_roundtrip_in_sandbox() {
    const TEST: &str = "one_p_prepare_trust_untrust_and_status_roundtrip_in_sandbox";
    if !nss::certutil_available() {
        return;
    }
    run_isolated_host_test(TEST, |_, profiles, root| {
        let config = one_p_config();
        let msg = prepare_one_p_assets(&root, &config).unwrap();
        assert!(msg.contains("已准备"));
        assert!(root.join("proxy.mjs").is_file());
        assert!(root.join("skills.mjs").is_file());
        assert!(root.join("remote-bridge.mjs").is_file());
        assert!(root.join("catalogs/zh-Hans.overrides.json").is_file());
        assert!(
            root.join("extensions-builtin/desk-pet/manifest.json")
                .is_file()
        );
        assert!(backend::ca_ready(&root));

        let before = inspect_profile(&profiles, &root).unwrap();
        assert!(
            before.ready && !before.trusted && !before.revocable && !before.templates.is_empty()
        );

        nss::trust_ca(&backend::ca_pem_path(&root)).unwrap();
        let trusted = inspect_profile(&profiles, &root).unwrap();
        assert!(trusted.ready && trusted.trusted && trusted.revocable);

        nss::untrust_ca(&backend::ca_pem_path(&root)).unwrap();
        let after = inspect_profile(&profiles, &root).unwrap();
        assert!(after.ready && !after.trusted && !after.revocable);
        assert!(!profiles.mode.exists() && !profiles.three_p.exists());
    });
}

#[test]
fn one_p_launch_isolates_profile_sets_three_layer_tls_enables_remote_info_and_stops_cleanly() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_DIR";
    const CAPTURE_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_CAPTURE";
    const TEST: &str =
        "one_p_launch_isolates_profile_sets_three_layer_tls_enables_remote_info_and_stops_cleanly";
    if !nss::certutil_available() {
        return;
    }
    let Some(install) = std::env::var_os(INSTALL_ENV) else {
        let dir = tempfile::tempdir().unwrap();
        let capture = dir.path().join("launch-capture.txt");
        let launcher_script = r#"#!/bin/sh
{
  printf 'ARGS_START\n'
  for a in "$@"; do printf 'ARG=%s\n' "$a"; done
  printf 'HOME=%s\n' "${HOME:-}"
  printf 'XDG_CONFIG_HOME=%s\n' "${XDG_CONFIG_HOME:-}"
  printf 'XDG_DATA_HOME=%s\n' "${XDG_DATA_HOME:-}"
  printf 'SSL_CERT_FILE=%s\n' "${SSL_CERT_FILE:-}"
  printf 'NODE_EXTRA_CA_CERTS=%s\n' "${NODE_EXTRA_CA_CERTS:-}"
  printf 'ANTHROPIC_BASE_URL=%s\n' "${ANTHROPIC_BASE_URL:-}"
  printf 'ANTHROPIC_API_KEY=%s\n' "${ANTHROPIC_API_KEY:-}"
  printf 'ANTHROPIC_AUTH_TOKEN=%s\n' "${ANTHROPIC_AUTH_TOKEN:-}"
  printf 'NO_PROXY=%s\n' "${NO_PROXY:-}"
  printf 'no_proxy=%s\n' "${no_proxy:-}"
} > "$CLAUDE_LOCAL_TEST_ONE_P_CAPTURE"
exec "$CLAUDE_LOCAL_DESKTOP_DIR/claude-desktop" -c 'trap "exit" TERM; while :; do sleep 0.1; done' fix "$@"
"#;
        let launcher = make_fake_install(dir.path(), launcher_script);
        let sandbox_home = crate::test_sandbox::root()
            .unwrap()
            .join(format!("one-p-{}", Uuid::new_v4()));
        let xdg_data = sandbox_home.join("custom-xdg-data");
        fs::create_dir_all(&xdg_data).unwrap();
        let enterprise = dir.path().join("enterprise");
        let node_extra = dir.path().join("node-extra");
        for (path, cn) in [
            (&enterprise, "Test Enterprise"),
            (&node_extra, "Test Node Extra"),
        ] {
            fs::create_dir(path).unwrap();
            backend::generate_ca(path, cn).unwrap();
        }
        let ssl_file = enterprise.join("ca.pem");
        let node_file = node_extra.join("ca.pem");
        let envs = [
            ("SSL_CERT_FILE", ssl_file.as_os_str()),
            ("NODE_EXTRA_CA_CERTS", node_file.as_os_str()),
            (INSTALL_ENV, dir.path().as_os_str()),
            (CAPTURE_ENV, capture.as_os_str()),
            ("HOME", sandbox_home.as_os_str()),
            ("XDG_DATA_HOME", xdg_data.as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_DIR", dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_LAUNCHER", launcher.as_os_str()),
        ];
        let output = spawn_test_child(TEST, &envs, false).output().unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        assert!(output.status.success(), "{output:?}");
        return;
    };

    let upstream = Upstream {
        root: "http://127.0.0.1:42001".into(),
        token: "upstream-secret-token".into(),
        default_model: "m".into(),
        models: vec!["m".into()],
        ..Default::default()
    };
    let config = one_p_config();
    let state_dir = PathBuf::from(&install).join("host");
    let host = Arc::new(TestHost {
        config: config.clone(),
        upstream: Mutex::new(upstream),
        state_dir,
        config_path: None,
    });
    assert!(crate::install_host(host));

    let profiles = main_profile().unwrap();
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();

    // 预置原生 ~/.config/Claude 与 ~/.config/Claude-3p 哨兵文件，验证全程 0 字节改动。
    fs::create_dir_all(&profiles.mode).unwrap();
    fs::create_dir_all(profiles.three_p.join("configLibrary")).unwrap();
    let one_cfg = profiles.mode.join("claude_desktop_config.json");
    let three_cfg = profiles.three_p.join("claude_desktop_config.json");
    let user_lib = profiles.three_p.join("configLibrary/user.json");
    let one_sentinel = br#"{"deploymentMode":"1p","officialCookie":"keep"}"#;
    let three_sentinel = br#"{"deploymentMode":"3p","ccSwitch":"keep"}"#;
    let lib_sentinel = br#"{"provider":"user-custom"}"#;
    fs::write(&one_cfg, one_sentinel).unwrap();
    fs::write(&three_cfg, three_sentinel).unwrap();
    fs::write(&user_lib, lib_sentinel).unwrap();

    // 未信任 CA 时必须被拒绝。
    let op = backend::lock_operation();
    let lock = ProfileLock::acquire(&profiles).unwrap();
    let err = start(&op, &lock, &profiles, &root, &config).unwrap_err();
    assert!(
        format!("{err:#}").contains("信任证书"),
        "unexpected error: {err:#}"
    );
    drop(lock);

    // 信任 CA 后启动 1p 录制版。
    prepare_one_p_assets(&root, &config).unwrap();
    nss::trust_ca(&backend::ca_pem_path(&root)).unwrap();
    let lock = ProfileLock::acquire(&profiles).unwrap();
    let msg = start(&op, &lock, &profiles, &root, &config).unwrap_or_else(|err| {
        let log = fs::read_to_string(root.join("proxy.log")).unwrap_or_default();
        panic!("start failed: {err:#}\n--- proxy.log ---\n{log}");
    });
    drop(lock);
    assert_eq!(msg, "已用 Linux 录制版（1p 模式）启动 Claude Desktop。");

    let tx = profile_transaction::inspect(&profiles).unwrap().unwrap();
    assert_eq!(tx.mode, Mode::OneP);
    assert_eq!(tx.phase, Phase::Active);
    let recorded_dir = root.join("recorded/xdg/Claude");
    assert_eq!(tx.data_dir(), recorded_dir.as_path());
    assert_ne!(tx.client_token, "upstream-secret-token");

    // 校验 1p 隔离配置中的中文 locale。
    let recorded_cfg: Value =
        serde_json::from_slice(&fs::read(recorded_dir.join("config.json")).unwrap()).unwrap();
    assert_eq!(recorded_cfg["locale"], "zh-Hans");

    // 校验三层 TLS、子进程环境变量与启动参数。
    let captured = fs::read_to_string(std::env::var_os(CAPTURE_ENV).unwrap()).unwrap();
    let base_dirs = crate::user_dirs::BaseDirs::new().unwrap();
    let expected_home = profile_transaction::canonical_path(base_dirs.home_dir()).unwrap();
    let expected_xdg_data = std::env::var("XDG_DATA_HOME").unwrap();
    let expected_bundle = root.join("ca-system-bundle.pem");
    let expected_ca = backend::ca_pem_path(&root);

    assert!(captured.contains(&format!("ARG=--proxy-server=http://127.0.0.1:{}", tx.port)));
    assert!(captured.contains("ARG=--lang=zh-CN"));
    assert!(captured.contains(&format!("ARG={}", tx.marker())));
    assert!(captured.contains(&format!("ARG=--user-data-dir={}", recorded_dir.display())));
    assert!(!captured.contains("--host-resolver-rules"));
    assert!(!captured.contains("--ignore-certificate-errors-spki-list"));
    assert!(captured.contains(&format!("HOME={}", expected_home.display())));
    assert!(captured.contains(&format!(
        "XDG_CONFIG_HOME={}",
        root.join("recorded/xdg").display()
    )));
    assert!(captured.contains(&format!("XDG_DATA_HOME={expected_xdg_data}")));
    assert!(captured.contains(&format!("SSL_CERT_FILE={}", expected_bundle.display())));
    let node_bundle = root.join("ca-node-bundle.pem");
    assert!(captured.contains(&format!("NODE_EXTRA_CA_CERTS={}", node_bundle.display())));
    for (env_name, bundle) in [
        ("SSL_CERT_FILE", &expected_bundle),
        ("NODE_EXTRA_CA_CERTS", &node_bundle),
    ] {
        let custom = PathBuf::from(std::env::var_os(env_name).unwrap());
        for cert in [&custom, &expected_ca] {
            let out = Command::new("openssl")
                .args(["verify", "-trusted"])
                .arg(bundle)
                .arg(cert)
                .output()
                .unwrap();
            assert!(out.status.success(), "{env_name}: {out:?}");
        }
        let mut wanted = fs::read(custom).unwrap();
        wanted.push(b'\n');
        wanted.extend(fs::read(&expected_ca).unwrap());
        assert_eq!(fs::read(bundle).unwrap(), wanted);
    }
    assert!(captured.contains(&format!("ANTHROPIC_BASE_URL=http://127.0.0.1:{}", tx.port)));
    assert!(captured.contains(&format!("ANTHROPIC_API_KEY={}", tx.client_token)));
    assert!(captured.contains(&format!("ANTHROPIC_AUTH_TOKEN={}", tx.client_token)));
    assert!(captured.contains("NO_PROXY=localhost,127.0.0.1"));
    assert!(captured.contains("no_proxy=localhost,127.0.0.1"));
    assert_eq!(
        fs::metadata(&expected_bundle).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let bundle_text = fs::read_to_string(&expected_bundle).unwrap();
    let ca_text = fs::read_to_string(&expected_ca).unwrap();
    assert!(bundle_text.contains(ca_text.trim()));

    // 校验状态与统一 remote_info 在 Linux 1p 模式下正常工作。
    let status = crate::status().unwrap();
    assert!(
        status.running
            && status.local_process
            && status.claude_running
            && status.ca_ready
            && status.ca_trusted
            && !status.templates.is_empty()
    );
    let remote = crate::remote_info().unwrap();
    assert_eq!(remote["running"], json!(true));
    assert_eq!(remote["enabled"], json!(true));

    // 原生目录全程字节级未改动。
    assert_eq!(fs::read(&one_cfg).unwrap(), one_sentinel);
    assert_eq!(fs::read(&three_cfg).unwrap(), three_sentinel);
    assert_eq!(fs::read(&user_lib).unwrap(), lib_sentinel);

    // 干净停止，确认释放代理与事务且原生目录仍未改动。
    assert!(matches!(stop_locked(&op).unwrap(), StopOutcome::OneP));
    assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
    assert_eq!(
        crate::remote_info().unwrap(),
        json!({ "enabled": false, "running": false })
    );
    assert_eq!(fs::read(&one_cfg).unwrap(), one_sentinel);
    assert_eq!(fs::read(&three_cfg).unwrap(), three_sentinel);
    assert_eq!(fs::read(&user_lib).unwrap(), lib_sentinel);
}

#[test]
fn one_p_launch_rejects_overlapping_native_symlink_before_touching_config_json() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_OVERLAP_DIR";
    const TEST: &str =
        "one_p_launch_rejects_overlapping_native_symlink_before_touching_config_json";
    if !nss::certutil_available() {
        return;
    }
    let Some(install) = std::env::var_os(INSTALL_ENV) else {
        let dir = tempfile::tempdir().unwrap();
        let launcher_script = "#!/bin/sh\nexit 1\n";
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
    let config = one_p_config();
    let host = Arc::new(TestHost {
        config: config.clone(),
        upstream: Mutex::new(upstream),
        state_dir: PathBuf::from(&install).join("host"),
        config_path: None,
    });
    assert!(crate::install_host(host));

    let profiles = main_profile().unwrap();
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
    prepare_one_p_assets(&root, &config).unwrap();
    nss::trust_ca(&backend::ca_pem_path(&root)).unwrap();

    // 构造原生 ~/.config/Claude 指向 <root>/recorded/xdg/Claude 的符号链接，并写入自定义 locale。
    let recorded_dir = root.join("recorded/xdg/Claude");
    fs::create_dir_all(&recorded_dir).unwrap();
    fs::create_dir_all(profiles.mode.parent().unwrap()).unwrap();
    symlink(&recorded_dir, &profiles.mode).unwrap();
    let native_cfg = profiles.mode.join("config.json");
    let original = br#"{"locale":"fr-FR","theme":"dark"}"#;
    fs::write(&native_cfg, original).unwrap();

    // 必须在写 config.json 之前就因重叠被拒绝，且原生文件字节零改动。
    let op = backend::lock_operation();
    let lock = ProfileLock::acquire(&profiles).unwrap();
    let err = start(&op, &lock, &profiles, &root, &config).unwrap_err();
    drop(lock);
    assert!(
        format!("{err:#}").contains("重叠"),
        "expected overlap error: {err:#}"
    );
    assert_eq!(fs::read(&native_cfg).unwrap(), original);
    assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
}

#[test]
fn one_p_sync_sessions_enforces_idle_guard_and_syncs_recorded_dir() {
    const TEST: &str = "one_p_sync_sessions_enforces_idle_guard_and_syncs_recorded_dir";
    with_test_install(TEST, |install, profiles, root| {
        let config = one_p_config();
        let tp_session_dir = profiles.three_p.join("claude-code-sessions/acct-1/org-1");
        fs::create_dir_all(&tp_session_dir).unwrap();
        let meta = json!({
            "id": "sess-1",
            "title": "hello",
            "lastActivityAt": 1700000000000.0,
        });
        fs::write(
            tp_session_dir.join("local_sess-1.json"),
            serde_json::to_vec(&meta).unwrap(),
        )
        .unwrap();

        // 父级目录 recorded/xdg 为符号链接时，手动同步必须先拒绝而不穿透写入。
        let escape_target = root.join("escape-xdg");
        fs::create_dir_all(&escape_target).unwrap();
        fs::create_dir_all(root.join("recorded")).unwrap();
        let xdg_link = root.join("recorded/xdg");
        symlink(&escape_target, &xdg_link).unwrap();
        assert!(sync_one_p_sessions(&profiles, &root, &config).is_err());
        assert!(!escape_target.join("Claude").exists());
        fs::remove_file(&xdg_link).unwrap();

        // 存在未结束事务时必须拒绝同步。
        let lock = ProfileLock::acquire(&profiles).unwrap();
        let recorded_dir = prepare_recorded_dir(&profiles, &root).unwrap();
        let params = BeginParams {
            mode: BeginMode::OneP {
                recorded_dir: recorded_dir.clone(),
            },
            id: Uuid::new_v4().to_string(),
            owner: root.clone(),
            boot: Proc::open().unwrap().boot,
            binary: Image::fixture(),
            port: 45552,
            client_token: Uuid::new_v4().to_string(),
            upstream_identity: String::new(),
            config_hash: String::new(),
        };
        let mut tx = lock.begin(params).unwrap();
        drop(lock);

        let err = sync_one_p_sessions(&profiles, &root, &config).unwrap_err();
        assert!(
            format!("{err:#}").contains("停止本地服务"),
            "unexpected error: {err:#}"
        );

        let lock = ProfileLock::acquire(&profiles).unwrap();
        lock.mark_restoring(&mut tx).unwrap();
        lock.finish(&tx).unwrap();
        drop(lock);

        // An open 3p window remains a blocker even while its package is being replaced.
        let file = recorded_dir
            .join("claude-code-sessions")
            .join(crate::session_sync::FULL_ACCOUNT)
            .join(crate::session_sync::FULL_ORG)
            .join("local_new.json");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, b"{}").unwrap();
        let mut native = Command::new(install.join("claude-desktop"))
            .args(["-c", "read -r line", "native"])
            .arg(format!("--user-data-dir={}", profiles.three_p.display()))
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        let proc_view = Proc::open().unwrap();
        let proc = wait_for_proc(&proc_view, native.id(), |_| true);
        let asar = install.join("resources/app.asar");
        let saved = install.join("resources/saved.asar");
        assert!(sync_one_p_sessions(&profiles, &root, &config).is_err());
        fs::rename(&asar, &saved).unwrap();
        let err = crate::perform("sync_sessions").unwrap_err();
        assert!(format!("{err:#}").contains("app.asar"), "{err:#}");
        assert_eq!(fs::read_dir(&tp_session_dir).unwrap().count(), 1);
        assert_eq!(
            fs::read(tp_session_dir.join("local_sess-1.json")).unwrap(),
            serde_json::to_vec(&meta).unwrap()
        );
        assert!(proc_view.pidfd(&proc).unwrap().is_some());
        fs::rename(saved, asar).unwrap();
        drop(native.stdin.take());
        native.wait().unwrap();

        let report = sync_one_p_sessions(&profiles, &root, &config).unwrap();
        assert!(report.contains("3p→完整 1 个"), "report: {report}");
        let synced = recorded_dir
            .join("claude-code-sessions")
            .join(crate::session_sync::FULL_ACCOUNT)
            .join(crate::session_sync::FULL_ORG)
            .join("local_sess-1.json");
        assert!(synced.is_file());
    });
}

#[test]
fn one_p_prepare_revokes_old_ca_before_regenerating_on_missing_leaf() {
    const CHILD_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_LEAF_REPAIR";
    const TEST: &str = "one_p_prepare_revokes_old_ca_before_regenerating_on_missing_leaf";
    if !nss::certutil_available() {
        return;
    }
    if std::env::var_os(CHILD_ENV).is_none() {
        let sandbox_home = crate::test_sandbox::root()
            .expect("test sandbox active")
            .join(format!("one-p-leaf-repair-{}", Uuid::new_v4()));
        fs::create_dir_all(&sandbox_home).unwrap();
        let envs = [
            (CHILD_ENV, OsStr::new("1")),
            ("HOME", sandbox_home.as_os_str()),
        ];
        let mut cmd = spawn_test_child(TEST, &envs, false);
        cmd.env_remove("XDG_DATA_HOME");
        let output = cmd.output().unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        assert!(output.status.success(), "{output:?}");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let host = TestHost {
        config: one_p_config(),
        upstream: Mutex::default(),
        state_dir: dir.path().join("state"),
        config_path: None,
    };
    assert!(crate::install_host(Arc::new(host)));
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
    let config = one_p_config();

    let certutil_bin = nss::find_certutil().expect("certutil available");
    let certutil = |db: &Path, args: &[&str]| {
        let mut db_arg = std::ffi::OsString::from("sql:");
        db_arg.push(db);
        Command::new(&certutil_bin)
            .arg("-d")
            .arg(&db_arg)
            .args(args)
            .env("LC_ALL", "C")
            .output()
            .unwrap()
    };

    // 1. prepare -> trust, and import the leaf cert into NSS so we can prove chain verification.
    prepare_one_p_assets(&root, &config).unwrap();
    let ca_pem = backend::ca_pem_path(&root);
    let server_crt = root.join("ca/server.crt");
    nss::trust_ca(&ca_pem).unwrap();
    let db = nss::nss_db_dir().unwrap();
    let old_ca_bytes = fs::read(&ca_pem).unwrap();

    let add_leaf = certutil(
        &db,
        &[
            "-A",
            "-f",
            "/dev/null",
            "-n",
            "OldLeaf",
            "-t",
            ",,",
            "-i",
            server_crt.to_str().unwrap(),
        ],
    );
    assert!(add_leaf.status.success(), "{add_leaf:?}");
    assert!(
        certutil(&db, &["-V", "-u", "V", "-n", "OldLeaf"])
            .status
            .success()
    );

    // 2. Delete ONLY ca/server.crt (simulating leaf loss/repair).
    fs::remove_file(&server_crt).unwrap();
    assert!(!backend::ca_ready(&root));

    // 3. Fail-closed check: if cert9.db is unreadable, prepare must fail BEFORE overwriting ca.pem.
    let cert9 = db.join("cert9.db");
    let orig_mode = fs::metadata(&cert9).unwrap().permissions().mode();
    fs::set_permissions(&cert9, fs::Permissions::from_mode(0o000)).unwrap();
    let unreadable = fs::File::open(&cert9).is_err();
    if unreadable {
        let locked_err = prepare_one_p_assets(&root, &config);
        fs::set_permissions(&cert9, fs::Permissions::from_mode(orig_mode)).unwrap();
        assert!(
            locked_err.is_err(),
            "prepare must fail closed when NSS DB is unreadable"
        );
        assert_eq!(
            fs::read(&ca_pem).unwrap(),
            old_ca_bytes,
            "old ca.pem must stay untouched when NSS revocation fails"
        );
    } else {
        fs::set_permissions(&cert9, fs::Permissions::from_mode(orig_mode)).unwrap();
    }

    // 4. Normal repair: prepare -> trust -> untrust leaves ZERO old/new roots and OldLeaf fails verification.
    prepare_one_p_assets(&root, &config).unwrap();
    assert_ne!(fs::read(&ca_pem).unwrap(), old_ca_bytes);
    nss::trust_ca(&ca_pem).unwrap();
    nss::untrust_ca(&ca_pem).unwrap();

    assert!(
        !certutil(&db, &["-V", "-u", "V", "-n", "OldLeaf"])
            .status
            .success(),
        "OldLeaf must no longer verify after repair + untrust"
    );
    let listed = certutil(&db, &["-L"]);
    assert!(listed.status.success(), "{listed:?}");
    let listed_text = String::from_utf8_lossy(&listed.stdout);
    assert!(
        !listed_text.contains("ClaudeMom Local CA"),
        "no orphan ClaudeMom Local CA roots may remain in NSS:\n{listed_text}"
    );
    let leaf = fs::read(&server_crt).unwrap();
    fs::write(&server_crt, &leaf[..leaf.len() / 2]).unwrap();
    assert!(!crate::status().unwrap().ca_ready);
    assert!(crate::perform("prepare").unwrap().status.ca_ready);
    let verify = Command::new("openssl")
        .arg("verify")
        .arg("-trusted")
        .arg(&ca_pem)
        .arg(&server_crt)
        .output()
        .unwrap();
    assert!(verify.status.success(), "{verify:?}");
}

#[test]
fn one_p_perform_with_capabilities_actions_and_capability_readiness() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_PERF_DIR";
    const TEST: &str = "one_p_perform_with_capabilities_actions_and_capability_readiness";
    if !nss::certutil_available() {
        return;
    }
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
    let host = Arc::new(TestHost {
        config: one_p_config(),
        upstream: Mutex::new(upstream),
        state_dir: PathBuf::from(&install).join("host"),
        config_path: None,
    });
    assert!(crate::install_host(host));

    // 初始状态：3p 可启动，1p 等待 NSS 证书信任。
    let (initial, caps) = crate::status_with_capabilities().unwrap();
    assert!(!initial.ca_ready && !initial.ca_trusted);
    assert!(caps.supports_one_p && !caps.supports_native_desktop && !caps.supports_dictation);
    assert_eq!(
        serde_json::to_value(&caps).unwrap()["supportsDictation"],
        false
    );
    assert!(caps.can_launch_three_p && caps.three_p_block_reason.is_none());
    assert!(!caps.can_launch_one_p);
    assert!(
        caps.one_p_block_reason
            .as_deref()
            .unwrap_or_default()
            .contains("证书")
    );

    // prepare：准备资源和 CA，尚未信任。
    let (prepared, caps) = crate::perform_with_capabilities("prepare").unwrap();
    assert!(prepared.status.ca_ready && !prepared.status.ca_trusted);
    assert!(!caps.can_launch_one_p);

    // trust_machine 在 Linux 上必须明确拒绝。
    let machine_err = crate::perform_with_capabilities("trust_machine").unwrap_err();
    assert!(format!("{machine_err:#}").contains("Windows"));

    // trust：信任证书后 1p 变为可启动。
    let (trusted, caps) = crate::perform_with_capabilities("trust").unwrap();
    assert_eq!(trusted.message, "当前用户已信任这张本地证书。");
    assert!(trusted.status.ca_ready && trusted.status.ca_trusted);
    assert!(caps.can_launch_one_p && caps.one_p_block_reason.is_none());

    // launch（1p 模式）→ stop → untrust → sync_sessions。
    let (launched, _) = crate::perform_with_capabilities("launch").unwrap();
    assert_eq!(
        launched.message,
        "已用 Linux 录制版（1p 模式）启动 Claude Desktop。"
    );
    assert!(
        launched.status.running
            && launched.status.local_process
            && launched.status.claude_running
            && !launched.status.needs_restart
    );

    let (stopped, _) = crate::perform_with_capabilities("stop").unwrap();
    assert_eq!(stopped.message, "Claude 本地服务已停止。");
    assert!(
        !stopped.status.running
            && !stopped.status.local_process
            && !stopped.status.pending_profile_restore
    );

    // stop 后 watch_desktop 线程可能正在释放操作锁，后续动作走阻塞锁避免竞态抖动。
    let (untrusted, caps) = perform_locked(&backend::lock_operation(), "untrust").unwrap();
    assert!(!untrusted.status.ca_trusted && !caps.can_launch_one_p);

    let (synced, _) = perform_locked(&backend::lock_operation(), "sync_sessions").unwrap();
    assert!(synced.message.contains("3p 模式还没有会话"));
}

#[test]
fn one_p_resume_preserves_tx_mode_when_three_p_toggled_offline() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_RESUME_DIR";
    const TEST: &str = "one_p_resume_preserves_tx_mode_when_three_p_toggled_offline";
    if !nss::certutil_available() {
        return;
    }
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

    let install_dir = PathBuf::from(&install);
    let config_path = install_dir.join("settings.json");
    let one_p = one_p_config();
    fs::write(&config_path, serde_json::to_vec(&one_p).unwrap()).unwrap();

    let upstream = Upstream {
        root: "http://127.0.0.1:42001".into(),
        token: "k".into(),
        default_model: "m".into(),
        models: vec!["m".into()],
        ..Default::default()
    };
    let host = Arc::new(TestHost {
        config: one_p.clone(),
        upstream: Mutex::new(upstream),
        state_dir: install_dir.join("host"),
        config_path: Some(config_path.clone()),
    });
    assert!(crate::install_host(host));

    crate::perform_with_capabilities("trust").unwrap();
    let (launched, _) = crate::perform_with_capabilities("launch").unwrap();
    let original_port = launched.status.port.unwrap();

    // 模拟 ClaudeMom 重启：仅停掉宿主侧代理，保留运行中的 1p Desktop 与 Active 事务。
    backend::stop_proxy().unwrap();
    assert!(backend::runtime_status().is_none());

    // 离线将设置切换为 3p 模式：resume 必须仍按事务里的 Mode::OneP 恢复完整模式代理，并标记 needs_restart。
    let toggled_three_p = ClaudeLocalSettings {
        three_p_mode: true,
        ..one_p
    };
    fs::write(&config_path, serde_json::to_vec(&toggled_three_p).unwrap()).unwrap();

    let resumed_port = crate::resume_attached_proxy().unwrap();
    assert_eq!(resumed_port, Some(original_port));
    let remote = crate::remote_info().unwrap();
    assert_eq!(remote["running"], json!(true));
    assert_eq!(remote["enabled"], json!(true));
    let after_resume = crate::status().unwrap();
    assert!(after_resume.running && after_resume.local_process && after_resume.needs_restart);

    let (stopped, _) = crate::perform_with_capabilities("stop").unwrap();
    assert!(!stopped.status.running && !stopped.status.pending_profile_restore);
}

#[test]
fn one_p_resume_rejects_process_without_explicit_user_data_dir() {
    const INSTALL_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_RESUME_UDD_DIR";
    const TEST: &str = "one_p_resume_rejects_process_without_explicit_user_data_dir";
    let Some(install) = std::env::var_os(INSTALL_ENV) else {
        let dir = tempfile::tempdir().unwrap();
        let launcher_script = "#!/bin/sh\nexit 1\n";
        let launcher = make_fake_install(dir.path(), launcher_script);
        let envs = [
            (INSTALL_ENV, dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_DIR", dir.path().as_os_str()),
            ("CLAUDE_LOCAL_DESKTOP_LAUNCHER", launcher.as_os_str()),
        ];
        return assert_child_ok(spawn_test_child(TEST, &envs, true));
    };

    let install_dir = PathBuf::from(&install);
    let upstream = Upstream {
        root: "http://127.0.0.1:42001".into(),
        token: "k".into(),
        default_model: "m".into(),
        models: vec!["m".into()],
        ..Default::default()
    };
    let host = Arc::new(TestHost {
        config: one_p_config(),
        upstream: Mutex::new(upstream),
        state_dir: install_dir.join("host"),
        config_path: None,
    });
    assert!(crate::install_host(host));

    let profiles = main_profile().unwrap();
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
    let proc_view = Proc::open().unwrap();
    let discovered = linux::discover().unwrap();
    let port = 45559;

    let op = backend::lock_operation();
    let lock = ProfileLock::acquire(&profiles).unwrap();
    let recorded_dir = prepare_recorded_dir(&profiles, &root).unwrap();
    let mut tx = lock
        .begin(BeginParams {
            mode: BeginMode::OneP { recorded_dir },
            id: Uuid::new_v4().to_string(),
            owner: root.clone(),
            boot: proc_view.boot.clone(),
            binary: discovered.binary.clone(),
            port,
            client_token: Uuid::new_v4().to_string(),
            upstream_identity: String::new(),
            config_hash: String::new(),
        })
        .unwrap();
    let marker = tx.marker();
    let proxy_arg = backend::proxy_flag(port);
    let mut rogue = Command::new(install_dir.join("claude-desktop"))
        .args([
            "-c",
            "trap 'exit 0' TERM; while :; do sleep 0.1; done",
            "claude-desktop-no-user-data-dir",
            &marker,
            &proxy_arg,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let check = (|| -> Result<()> {
        let rogue_proc = wait_for_proc(&proc_view, rogue.id(), |process| {
            process.has_arg(&marker) && process.has_arg(&proxy_arg)
        });
        lock.mark_active(&mut tx, rogue_proc)?;
        drop(lock);
        drop(op);

        let err = crate::resume_attached_proxy().unwrap_err();
        assert!(
            format!("{err:#}").contains("--user-data-dir"),
            "unexpected error: {err:#}"
        );
        Ok(())
    })();

    let _ = backend::terminate_child(&mut rogue, Duration::ZERO);
    check.unwrap();
    crate::perform_with_capabilities("stop").unwrap();
    assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
}

#[test]
fn missing_certutil_blocks_one_p_capability_while_keeping_three_p_launchable() {
    let mut status = crate::ClaudeLocalStatus {
        supported: true,
        source_app: "/usr/lib/claude-desktop".into(),
        version: "18.35363.2".into(),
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
        config: one_p_config(),
        models: Vec::new(),
        context_window: None,
        hidden_models: Vec::new(),
        warning: None,
        warning_is_upstream: false,
        needs_restart: false,
    };

    // 基础环境就绪但缺少 certutil：3p 仍可启动，1p 显示 certutil 安装提示。
    let missing = capabilities::capabilities_with_profile(
        &status,
        false,
        Some(nss::MISSING_CERTUTIL_HINT.into()),
    );
    assert!(missing.can_launch_three_p && missing.three_p_block_reason.is_none());
    assert!(!missing.can_launch_one_p);
    assert_eq!(
        missing.one_p_block_reason.as_deref(),
        Some(nss::MISSING_CERTUTIL_HINT)
    );

    // 基础环境本身未就绪（例如未安装 Desktop）：保留基础阻塞原因，不被 certutil 提示覆盖。
    status.supported = false;
    let preserved = capabilities::capabilities_with_profile(
        &status,
        false,
        Some(nss::MISSING_CERTUTIL_HINT.into()),
    );
    assert!(!preserved.can_launch_three_p && !preserved.can_launch_one_p);
    assert!(
        preserved
            .one_p_block_reason
            .as_deref()
            .unwrap_or_default()
            .contains("Claude Desktop")
    );
}

#[test]
fn one_p_status_reports_ca_revocable_across_nss_precedence_shift_and_untrust_revokes_xdg() {
    const CHILD_ENV: &str = "CLAUDE_LOCAL_TEST_ONE_P_CA_REVOCABLE";
    const TEST: &str =
        "one_p_status_reports_ca_revocable_across_nss_precedence_shift_and_untrust_revokes_xdg";
    if !nss::certutil_available() {
        return;
    }
    if std::env::var_os(CHILD_ENV).is_none() {
        let sandbox_home = crate::test_sandbox::root()
            .expect("test sandbox active")
            .join(format!("one-p-revocable-{}", Uuid::new_v4()));
        let xdg_data = sandbox_home.join("xdg-data");
        fs::create_dir_all(&xdg_data).unwrap();
        let envs = [
            (CHILD_ENV, OsStr::new("1")),
            ("HOME", sandbox_home.as_os_str()),
            ("XDG_DATA_HOME", xdg_data.as_os_str()),
        ];
        let output = spawn_test_child(TEST, &envs, false).output().unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        assert!(output.status.success(), "{output:?}");
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let host = TestHost {
        config: one_p_config(),
        upstream: Mutex::default(),
        state_dir: dir.path().join("state"),
        config_path: None,
    };
    assert!(crate::install_host(Arc::new(host)));
    let root = profile_transaction::canonical_path(&backend::root_dir()).unwrap();
    let base = crate::user_dirs::BaseDirs::new().unwrap();
    let legacy = base.home_dir().join(".pki").join("nssdb");
    let xdg = base.data_dir().join("pki").join("nssdb");
    assert!(!legacy.exists());

    let certutil_bin = nss::find_certutil().expect("certutil available");
    let certutil = |db: &Path, args: &[&str]| {
        let mut db_arg = std::ffi::OsString::from("sql:");
        db_arg.push(db);
        Command::new(&certutil_bin)
            .arg("-d")
            .arg(&db_arg)
            .args(args)
            .env("LC_ALL", "C")
            .output()
            .unwrap()
    };

    // 1. Trust CA with existing $XDG_DATA_HOME/pki/nssdb present, and verify leaf in XDG DB.
    fs::create_dir_all(&xdg).unwrap();
    let trusted = crate::perform("trust").unwrap();
    assert!(trusted.status.ca_ready && trusted.status.ca_trusted && trusted.status.ca_revocable);
    assert!(xdg.join("cert9.db").is_file());
    let server_crt = root.join("ca/server.crt");
    let add_leaf = certutil(
        &xdg,
        &[
            "-A",
            "-f",
            "/dev/null",
            "-n",
            "ReviewLeaf",
            "-t",
            ",,",
            "-i",
            server_crt.to_str().unwrap(),
        ],
    );
    assert!(add_leaf.status.success(), "{add_leaf:?}");
    assert!(
        certutil(&xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"])
            .status
            .success()
    );

    // 2. Create empty $HOME/.pki/nssdb: Chromium precedence shifts to legacy (untrusted),
    //    so status() keeps ca_trusted=false (launch gated) while exposing ca_revocable=true!
    fs::create_dir_all(&legacy).unwrap();
    let (shifted, caps) = crate::status_with_capabilities().unwrap();
    assert!(shifted.ca_ready);
    assert!(!shifted.ca_trusted);
    assert!(shifted.ca_revocable);
    assert!(!caps.can_launch_one_p);

    // Both databases now trust the same root. Test the full CA state x action invariant matrix:
    // 1) Legacy install (no .trusted.sha256) with missing/damaged ca.pem: ca_revocable=false
    //    (no dead-end untrust button) and prepare/trust/untrust all fail closed.
    crate::perform("trust").unwrap();
    let ca = backend::ca_pem_path(&root);
    let trusted_hash = root.join("ca/ca.pem.trusted.sha256");
    let saved_hash = fs::read(&trusted_hash).unwrap();
    let original = fs::read(&ca).unwrap();
    let saved_leaf = fs::read(&server_crt).unwrap();
    let key = root.join("ca/ca.key");
    let key_bytes = fs::read(&key).unwrap();
    let listing = |db: &Path| {
        let out = certutil(db, &["-L"]);
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap()
    };
    let before = [listing(&legacy), listing(&xdg)];
    assert!(before.iter().all(|s| s.contains("C,,")));
    use base64::Engine;
    let orig_der = backend::pem_to_der(&original).unwrap();
    let mut trailing = orig_der.clone();
    trailing.extend_from_slice(b"trailing");
    let appended = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
        base64::engine::general_purpose::STANDARD.encode(trailing)
    );
    let mut flipped_der = orig_der;
    *flipped_der.last_mut().unwrap() ^= 0x01;
    let bit_flipped = format!(
        "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
        base64::engine::general_purpose::STANDARD.encode(&flipped_der)
    );
    assert!(
        backend::pem_to_der(bit_flipped.as_bytes()).is_some(),
        "1-bit signature flip keeps valid DER shape"
    );

    // 2a. Legacy install (no .trusted.sha256): missing/invalid ca.pem must not advertise ca_revocable
    //     and must fail closed on prepare/trust/untrust without touching disk or NSS.
    fs::remove_file(&trusted_hash).unwrap();
    fs::remove_file(&ca).unwrap();
    for damaged in [
        None,
        Some(b"-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----\n".as_slice()),
        Some(appended.as_bytes()),
    ] {
        if let Some(bytes) = damaged {
            fs::write(&ca, bytes).unwrap();
        }
        let st = crate::status().unwrap();
        assert!(!st.ca_ready && !st.ca_trusted && !st.ca_revocable);
        for action in ["prepare", "trust", "untrust"] {
            let err = crate::perform(action).unwrap_err();
            assert!(format!("{err:#}").contains("ca.pem"), "{action}: {err:#}");
        }
        assert_eq!(fs::read(&ca).ok().as_deref(), damaged);
        assert_eq!(fs::read(&key).unwrap(), key_bytes);
        assert_eq!([listing(&legacy), listing(&xdg)], before);
    }

    // 2b. Modern install (with .trusted.sha256): whenever ca_revocable is true (even if ca.pem is
    //     missing or 1-bit corrupted), locked NSS DBs still fail closed, and once DBs are readable,
    //     perform("untrust") MUST succeed, revoke BOTH DBs, and leave recovery unblocked.
    fs::write(&trusted_hash, &saved_hash).unwrap();
    for damaged in [
        None,
        Some(b"-----BEGIN CERTIFICATE-----\nAQID\n-----END CERTIFICATE-----\n".as_slice()),
        Some(appended.as_bytes()),
        Some(bit_flipped.as_bytes()),
    ] {
        if let Some(bytes) = damaged {
            fs::write(&ca, bytes).unwrap();
        } else {
            let _ = fs::remove_file(&ca);
        }
        let st = crate::status().unwrap();
        assert!(!st.ca_ready && !st.ca_trusted && st.ca_revocable);
        // Locked DB fail-closed check: untrust fails and keeps .trusted.sha256 + NSS untouched.
        let legacy_db = legacy.join("cert9.db");
        let orig_mode = fs::metadata(&legacy_db).unwrap().permissions().mode();
        fs::set_permissions(&legacy_db, fs::Permissions::from_mode(0o000)).unwrap();
        let unreadable = fs::File::open(&legacy_db).is_err();
        if unreadable {
            let locked_err = crate::perform("untrust");
            fs::set_permissions(&legacy_db, fs::Permissions::from_mode(orig_mode)).unwrap();
            assert!(locked_err.is_err());
            assert!(trusted_hash.is_file());
            // Re-trust XDG so both DBs hold the root before exercising the real unlock path.
            fs::write(&ca, &original).unwrap();
            fs::write(&server_crt, &saved_leaf).unwrap();
            let _ = certutil(
                &xdg,
                &[
                    "-A",
                    "-f",
                    "/dev/null",
                    "-n",
                    &format!(
                        "ClaudeMom Local CA ({})",
                        &String::from_utf8_lossy(&saved_hash).trim()[..12]
                    ),
                    "-t",
                    "C,,",
                    "-i",
                    ca.to_str().unwrap(),
                ],
            );
        } else {
            fs::set_permissions(&legacy_db, fs::Permissions::from_mode(orig_mode)).unwrap();
        }
    }

    // Exercise real 1-click untrust from missing ca.pem (the exact state where UI shows untrust):
    // must revoke BOTH legacy and XDG DBs, fail ReviewLeaf verification, and let prepare succeed!
    fs::remove_file(&ca).unwrap();
    let st_missing = crate::status().unwrap();
    assert!(!st_missing.ca_ready && !st_missing.ca_trusted && st_missing.ca_revocable);
    let revoked_missing = crate::perform("untrust").unwrap();
    assert!(!revoked_missing.status.ca_ready && !revoked_missing.status.ca_trusted && !revoked_missing.status.ca_revocable);
    assert!(!trusted_hash.exists());
    assert!(
        [listing(&legacy), listing(&xdg)]
            .iter()
            .all(|s| !s.contains("C,,"))
    );
    assert!(
        !certutil(&xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"])
            .status
            .success(),
        "ReviewLeaf must fail verification after fingerprint-verified untrust"
    );

    // Next: prepare -> trust -> corrupt 1 bit + delete server.crt -> direct prepare self-heals!
    let prepared = crate::perform("prepare").unwrap();
    assert!(prepared.status.ca_ready && !prepared.status.ca_trusted);
    crate::perform("trust").unwrap();
    let second_ca = fs::read(&ca).unwrap();
    let mut second_flipped = backend::pem_to_der(&second_ca).unwrap();
    *second_flipped.last_mut().unwrap() ^= 0x01;
    fs::write(
        &ca,
        format!(
            "-----BEGIN CERTIFICATE-----\n{}\n-----END CERTIFICATE-----\n",
            base64::engine::general_purpose::STANDARD.encode(&second_flipped)
        ),
    )
    .unwrap();
    fs::remove_file(&server_crt).unwrap();
    let st_corrupt = crate::status().unwrap();
    assert!(!st_corrupt.ca_ready && !st_corrupt.ca_trusted && st_corrupt.ca_revocable);
    let healed = crate::perform("prepare").unwrap();
    assert!(healed.status.ca_ready && !healed.status.ca_trusted && !healed.status.ca_revocable);
    assert!(
        [listing(&legacy), listing(&xdg)]
            .iter()
            .all(|s| !s.contains("C,,")),
        "direct prepare from 1-bit-flipped ca.pem must revoke old root from both NSS DBs"
    );
    let trusted_again = crate::perform("trust").unwrap();
    assert!(trusted_again.status.ca_ready && trusted_again.status.ca_trusted && trusted_again.status.ca_revocable);

    // 3. Final clean untrust leaves both DBs spotless.
    let untrusted = crate::perform("untrust").unwrap();
    assert!(untrusted.status.ca_ready);
    assert!(!untrusted.status.ca_trusted);
    assert!(!untrusted.status.ca_revocable);
    assert!(
        [listing(&legacy), listing(&xdg)]
            .iter()
            .all(|s| !s.contains("C,,"))
    );
    assert!(
        !certutil(&xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"])
            .status
            .success(),
        "ReviewLeaf in XDG DB must fail verification after public perform(\"untrust\")"
    );
}

#[test]
fn three_p_launch_syncs_new_recorded_session_and_independent_code_transcript() {
    if !nss::certutil_available() {
        return;
    }
    let custom_dir = tempfile::tempdir().unwrap();
    with_test_install_env(
        "three_p_launch_syncs_new_recorded_session_and_independent_code_transcript",
        &[("CLAUDE_CONFIG_DIR", custom_dir.path().as_os_str())],
        |_, profiles, root| {
            assert!(
                std::env::var_os("CLAUDE_CONFIG_DIR").is_some(),
                "test harness must inherit CLAUDE_CONFIG_DIR to cover 3p scrubbing"
            );
            let mut config = one_p_config();
            config.code_share_home = Some(false);
            config.session_sync = true;
            backend::configure(config.clone()).unwrap();
            let three_p = profiles.three_p.join("claude-code-sessions/account/org");
            fs::create_dir_all(&three_p).unwrap();
            fs::write(three_p.join("local_existing.json"), b"{}").unwrap();
            crate::perform("trust").unwrap();
            crate::perform("launch").unwrap();
            let tx = profile_transaction::inspect(&profiles).unwrap().unwrap();
            let full = tx
                .data_dir()
                .join("claude-code-sessions")
                .join(crate::session_sync::FULL_ACCOUNT)
                .join(crate::session_sync::FULL_ORG);
            assert!(full.join("local_existing.json").is_file());
            let meta = br#"{"cliSessionId":"new","cwd":"/project"}"#;
            let transcript = b"{\"type\":\"user\",\"text\":\"hello\"}\n";
            let rel = Path::new("projects/-project/new.jsonl");
            let independent = backend::full_code_dir(&root).join(rel);
            fs::create_dir_all(independent.parent().unwrap()).unwrap();
            fs::write(&independent, transcript).unwrap();
            fs::write(full.join("local_new.json"), meta).unwrap();
            crate::perform("stop").unwrap();
            config.three_p_mode = true;
            // The previous Desktop's pidfd watcher may still be releasing the operation lock.
            save_config(&backend::lock_operation(), config).unwrap();
            perform_locked(&backend::lock_operation(), "untrust").unwrap();
            perform_locked(&backend::lock_operation(), "launch").unwrap();
            let tx3 = profile_transaction::inspect(&profiles).unwrap().unwrap();
            let env_bytes = fs::read(format!("/proc/{}/environ", tx3.process.unwrap().pid)).unwrap();
            let has_code_dir_override = env_bytes
                .split(|&b| b == 0)
                .any(|entry| entry.starts_with(b"CLAUDE_CONFIG_DIR="));
            assert!(
                !has_code_dir_override,
                "Linux 3p Desktop must strip inherited CLAUDE_CONFIG_DIR so it reads ~/.claude"
            );
            assert_eq!(fs::read(three_p.join("local_new.json")).unwrap(), meta);
            assert_eq!(
                fs::read(backend::home_dir().join(".claude").join(rel)).unwrap(),
                transcript
            );
            perform_locked(&backend::lock_operation(), "stop").unwrap();
        },
    );
}

#[test]
fn native_window_can_remain_open_during_one_p_stop_and_pidfd_cleanup() {
    if !nss::certutil_available() {
        return;
    }
    with_test_install(
        "native_window_can_remain_open_during_one_p_stop_and_pidfd_cleanup",
        |install, profiles, root| {
            let proc_view = Proc::open().unwrap();
            crate::perform("trust").unwrap();
            for kill in [false, true] {
                perform_locked(&backend::lock_operation(), "launch").unwrap();
                let tx = profile_transaction::inspect(&profiles).unwrap().unwrap();
                let owned = tx.process.unwrap();
                let proxy_pid = serde_json::from_slice::<ProxyReceipt>(
                    &fs::read(root.join(LEASE_FILE)).unwrap(),
                )
                .unwrap()
                .pid;
                let proxy_fd = proc_view
                    .pidfd(&proc_view.process(proxy_pid).unwrap().unwrap())
                    .unwrap()
                    .unwrap();
                let mut native = Command::new(install.join("claude-desktop"))
                    .args(["-c", "read -r line", "native"])
                    .arg(format!("--user-data-dir={}", profiles.mode.display()))
                    .stdin(Stdio::piped())
                    .spawn()
                    .unwrap();
                wait_for_proc(&proc_view, native.id(), |p| p.is_desktop(&tx.binary));
                if kill {
                    linux::signal(&proc_view.pidfd(&owned).unwrap().unwrap(), libc::SIGKILL)
                        .unwrap();
                    let deadline = Instant::now() + Duration::from_secs(8);
                    while profile_transaction::inspect(&profiles).unwrap().is_some() {
                        assert!(Instant::now() < deadline, "pidfd watcher did not finish");
                        std::thread::sleep(Duration::from_millis(20));
                    }
                } else {
                    crate::perform("stop").unwrap();
                }
                assert!(native.try_wait().unwrap().is_none());
                assert!(linux::exited(&proxy_fd, 1000).unwrap());
                assert!(!root.join(LEASE_FILE).exists());
                assert!(profile_transaction::inspect(&profiles).unwrap().is_none());
                drop(native.stdin.take());
                native.wait().unwrap();
            }
        },
    );
}

#[test]
fn three_p_launch_skips_cli_import_and_does_not_create_recorded_dir() {
    with_test_install(
        "three_p_launch_skips_cli_import_and_does_not_create_recorded_dir",
        |_, _, root| {
            let mut config = one_p_config();
            config.three_p_mode = true;
            config.session_sync = true;
            config.import_cli_sessions = true;
            backend::configure(config).unwrap();

            // 在 ~/.claude/projects 下造一条 CLI 会话：纯 3p 启动不应导进 1p recorded 目录，也不能弹误导提示。
            let cli_session = backend::home_dir()
                .join(".claude/projects/-tmp-demo/cli-only.jsonl");
            fs::create_dir_all(cli_session.parent().unwrap()).unwrap();
            fs::write(
                &cli_session,
                "{\"type\":\"user\",\"cwd\":\"/tmp/demo\",\"message\":{\"role\":\"user\",\"content\":\"hi\"}}\n",
            )
            .unwrap();

            let launched = crate::perform("launch").unwrap();
            assert!(
                !launched.message.contains("命令行会话"),
                "3p launch must not report importing CLI sessions into 1p: {}",
                launched.message
            );
            assert!(
                !root.join("recorded").exists(),
                "pure 3p launch must not create unused 1p recorded directory"
            );
            perform_locked(&backend::lock_operation(), "stop").unwrap();
        },
    );
}

#[test]
fn generate_ca_cleans_up_on_mid_write_failure_without_leaving_orphaned_key() {
    let dir = tempfile::tempdir().unwrap();
    let ca_dir = dir.path().join("ca");
    fs::create_dir_all(&ca_dir).unwrap();

    // 1. 已有 server.crt 为符号链接时，必须在删除链接前即拒绝，保留原链接与目标文件。
    let outside = dir.path().join("outside.crt");
    fs::write(&outside, b"keep-leaf").unwrap();
    symlink(&outside, ca_dir.join("server.crt")).unwrap();
    assert!(backend::full_mode::generate_ca(&ca_dir, "ClaudeMom Test CA").is_err());
    assert_eq!(fs::read_link(ca_dir.join("server.crt")).unwrap(), outside);
    assert_eq!(fs::read(&outside).unwrap(), b"keep-leaf");
    fs::remove_file(ca_dir.join("server.crt")).unwrap();

    // 2. 第 2 步写入 ca.key 遇到目录冲突失败时，必须清理刚写入的 ca.pem，不留残件。
    fs::create_dir(ca_dir.join("ca.key")).unwrap();
    assert!(backend::full_mode::generate_ca(&ca_dir, "ClaudeMom Test CA").is_err());
    assert!(!ca_dir.join("ca.pem").exists());
    assert!(!ca_dir.join("server.crt").exists());
}
