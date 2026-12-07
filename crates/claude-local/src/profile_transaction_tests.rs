//! Linux 3p Profile 事务测试：往返、凭据安全、原地编辑保留、崩溃幂等、同目录归档与锁互斥。

use super::*;
use crate::backend::GATEWAY_CONFIG_ID;
use crate::platform::linux::Proc;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::process::Command;

const ORIGINAL: &[u8] =
    br#"{"deploymentMode":"1p","theme":"dark","enterpriseConfig":{"provider":"old"}}"#;
const UPSTREAM_SECRET: &str = "upstream-secret-never-on-disk";

struct Fixture {
    root: tempfile::TempDir,
    set: ProfileSet,
    owner: PathBuf,
    lib: PathBuf,
}

impl Fixture {
    fn new(had_library: bool) -> Self {
        let root = tempfile::tempdir().unwrap();
        let one = root.path().join("Claude");
        let three = root.path().join("Claude-3p");
        let lib = three.join(LIBRARY_DIR);
        fs::create_dir_all(&one).unwrap();
        fs::create_dir_all(&three).unwrap();
        fs::write(one.join(CONFIG_FILE), ORIGINAL).unwrap();
        fs::set_permissions(one.join(CONFIG_FILE), fs::Permissions::from_mode(0o640)).unwrap();
        if had_library {
            fs::create_dir_all(&lib).unwrap();
            fs::write(lib.join("personal.json"), b"personal").unwrap();
        }
        let set = ProfileSet {
            mode: one.clone(),
            data: one,
            three_p: three,
        };
        let owner = root.path().join("host");
        Self {
            root,
            set,
            owner,
            lib,
        }
    }

    fn lock(&self) -> ProfileLock {
        ProfileLock::acquire(&self.set).unwrap()
    }

    fn gateway_entry(&self, port: u16, token: &str) -> Value {
        let raw = json!({
            "inferenceProvider": "gateway",
            "inferenceGatewayBaseUrl": format!("http://127.0.0.1:{port}"),
            "inferenceGatewayApiKey": UPSTREAM_SECRET,
            "inferenceCredentialHelper": "/bin/sh",
            "inferenceCredentialHelperArgs": ["-c", "echo"],
            "inferenceCredentialKind": "helper",
            "inferenceModels": [{"name": "a", "labelOverride": "模型甲"}, "b"],
        });
        gateway_entry_for_client(raw, token).unwrap()
    }

    fn params_and_entry(&self) -> (BeginParams, Value) {
        let port = 51515;
        let client_token = uuid::Uuid::new_v4().to_string();
        let entry = self.gateway_entry(port, &client_token);
        // 用 schema 1 原来的序列化方式生成日志摘要。
        let gateway_digest = sha256_hex(&serde_json::to_vec_pretty(&entry).unwrap());
        let params = BeginParams {
            mode: BeginMode::ThreeP { gateway_digest },
            id: uuid::Uuid::new_v4().to_string(),
            owner: self.owner.clone(),
            boot: Proc::open().unwrap().boot,
            binary: Image::fixture(),
            port,
            client_token,
            upstream_identity: "upstream-a".into(),
            config_hash: "config-a".into(),
        };
        (params, entry)
    }

    fn apply_new(&self, lock: &ProfileLock) -> Transaction {
        let (params, entry) = self.params_and_entry();
        let tx = lock.begin(params).unwrap();
        lock.apply(&tx, &entry).unwrap();
        tx
    }

    fn entry_path(&self) -> PathBuf {
        self.lib.join(format!("{GATEWAY_CONFIG_ID}.json"))
    }

    fn assert_archive(&self, prefix: &str, expected: bool) {
        let dirs = self.archived_dirs(prefix);
        assert_eq!(dirs.len(), usize::from(expected));
        if expected {
            assert_eq!(
                fs::read(dirs[0].join("personal.json")).unwrap(),
                b"personal"
            );
        }
    }

    fn archived_dirs(&self, prefix: &str) -> Vec<PathBuf> {
        let mut paths: Vec<_> = fs::read_dir(&self.set.three_p)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.starts_with(prefix))
            })
            .collect();
        paths.sort();
        paths
    }
}

fn read_json(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

const SEAL: &str = "__sealed__:v1:djEwEfS4IMu+5k/VoLgBOr5g7RO+5QsMTlzSx9yTF6E=";

#[test]
fn desktop_rewrite_verifies_and_restores() {
    for (had_lib, sealed) in [(true, true), (true, false), (false, true), (false, false)] {
        let f = Fixture::new(had_lib);
        let lock = f.lock();
        lock.preflight().unwrap();
        let mut tx = f.apply_new(&lock);
        let key = if sealed { SEAL } else { &tx.client_token };
        // 模拟 Desktop 重写 JSON 后改变缩进和两层对象的键顺序。
        let rewritten = format!(
            r#"{{"inferenceProvider":"gateway","inferenceModels":[{{"name":"a","labelOverride":"模型甲"}},"b"],"inferenceGatewayBaseUrl":"http://127.0.0.1:{}","inferenceGatewayApiKey":"{key}"}}"#,
            tx.port
        );
        fs::write(f.entry_path(), rewritten).unwrap();
        lock.verify_gateway(&tx).unwrap();
        let proc = Proc::open()
            .unwrap()
            .process(std::process::id())
            .unwrap()
            .unwrap();
        lock.mark_active(&mut tx, proc.clone()).unwrap();
        assert_eq!(tx.phase, Phase::Active);
        assert!(lock.mark_active(&mut tx, proc.clone()).is_err());

        lock.restore(&mut tx).unwrap();
        lock.restore(&mut tx).unwrap();
        assert!(lock.mark_active(&mut tx, proc).is_err());
        lock.finish(&tx).unwrap();

        assert!(inspect(&f.set).unwrap().is_none());
        let restored = read_json(&f.set.mode.join(CONFIG_FILE));
        assert_eq!(restored, serde_json::from_slice::<Value>(ORIGINAL).unwrap());
        assert_eq!(
            fs::metadata(f.set.mode.join(CONFIG_FILE)).unwrap().mode() & 0o777,
            0o640
        );
        assert!(!f.set.three_p.join(CONFIG_FILE).exists());
        f.assert_archive(CONFLICT_ARCHIVE_PREFIX, false);
        assert_eq!(f.lib.exists(), had_lib);
        if had_lib {
            assert_eq!(fs::read(f.lib.join("personal.json")).unwrap(), b"personal");
        }
    }
}

#[test]
fn modified_gateway_survives_verification_and_restore() {
    for edit in [
        "url",
        "provider",
        "sealed edit",
        "array order",
        "label",
        "added",
        "missing",
        "null",
        "number",
        "uuid",
        "sk-foreign",
        "__sealed__:v1:A===",
        "__sealed__:v1:a=b=",
        "__sealed__:v1:abc",
        "__sealed__:v1:a-b/",
        "__sealed__:v1:",
        "__sealed__:v2:YWJj",
        "invalid json",
        "metadata",
        "extra file",
        "symlink",
    ] {
        let f = Fixture::new(true);
        let lock = f.lock();
        let mut tx = f.apply_new(&lock);
        let path = f.entry_path();
        let meta = f.lib.join("_meta.json");
        let extra = f.lib.join("extra.tmp");
        let mut entry = read_json(&path);
        match edit {
            "url" => entry["inferenceGatewayBaseUrl"] = json!("http://127.0.0.1:2"),
            "provider" => entry["inferenceProvider"] = json!("other"),
            "sealed edit" => {
                entry[GATEWAY_API_KEY] = json!(SEAL);
                entry["inferenceProvider"] = json!("other");
            }
            "array order" => entry["inferenceModels"].as_array_mut().unwrap().reverse(),
            "label" => entry["inferenceModels"][0]["labelOverride"] = json!("模型乙"),
            "added" => entry["new"] = json!(true),
            "missing" => {
                entry.as_object_mut().unwrap().remove(GATEWAY_API_KEY);
            }
            "null" => entry[GATEWAY_API_KEY] = Value::Null,
            "number" => entry[GATEWAY_API_KEY] = json!(123),
            "uuid" => entry[GATEWAY_API_KEY] = json!(uuid::Uuid::new_v4().to_string()),
            "metadata" => {
                let mut changed = read_json(&meta);
                changed["added"] = json!(true);
                fs::write(&meta, changed.to_string()).unwrap();
            }
            "extra file" => fs::write(&extra, b"keep").unwrap(),
            "symlink" => {
                let target = f.root.path().join("target.json");
                fs::rename(&path, &target).unwrap();
                symlink(&target, &path).unwrap();
            }
            "invalid json" => {}
            key => entry[GATEWAY_API_KEY] = json!(key),
        }
        let bytes = if edit == "invalid json" {
            b"{".to_vec()
        } else {
            serde_json::to_vec(&entry).unwrap()
        };
        fs::write(&path, &bytes).unwrap();
        let meta_bytes = fs::read(&meta).unwrap();
        assert!(lock.verify_gateway(&tx).is_err(), "{edit}");
        lock.restore(&mut tx).unwrap();
        lock.finish(&tx).unwrap();
        assert_eq!(fs::read(path).unwrap(), bytes, "{edit}");
        assert_eq!(fs::read(meta).unwrap(), meta_bytes);
        if edit == "extra file" {
            assert_eq!(fs::read(extra).unwrap(), b"keep");
        }
        if edit == "symlink" {
            assert_eq!(
                fs::read_link(f.entry_path()).unwrap(),
                f.root.path().join("target.json")
            );
        }
        f.assert_archive(CONFLICT_ARCHIVE_PREFIX, true);
    }
}

#[test]
fn orphan_requires_original_bytes() {
    for rewrite in ["original", "compact", "sealed"] {
        let f = Fixture::new(true);
        let lock = f.lock();
        f.apply_new(&lock);
        fs::remove_file(journal_path(&f.set).unwrap()).unwrap();
        let path = f.entry_path();
        let mut entry = read_json(&path);
        match rewrite {
            "sealed" => {
                entry[GATEWAY_API_KEY] = json!(SEAL);
                fs::write(&path, serde_json::to_vec_pretty(&entry).unwrap()).unwrap();
            }
            "compact" => fs::write(&path, entry.to_string()).unwrap(),
            _ => {}
        }
        let bytes = fs::read(&path).unwrap();
        lock.preflight().unwrap();
        if rewrite == "original" {
            assert_eq!(fs::read(f.lib.join("personal.json")).unwrap(), b"personal");
        } else {
            assert_eq!(fs::read(path).unwrap(), bytes);
        }
        f.assert_archive(ORPHAN_ARCHIVE_PREFIX, rewrite != "original");
    }
}

#[test]
fn in_place_gateway_entry_edit_survives_stop_and_next_launch() {
    for had_lib in [false, true] {
        let f = Fixture::new(had_lib);
        let lock = f.lock();
        lock.preflight().unwrap();
        let mut tx = f.apply_new(&lock);
        let proc = Proc::open()
            .unwrap()
            .process(std::process::id())
            .unwrap()
            .unwrap();
        lock.mark_active(&mut tx, proc.clone()).unwrap();

        // 用户在活动会话中原地编辑受管网关配置条目（例如新增自定义模型）。
        let entry_path = f.entry_path();
        let mut edited = read_json(&entry_path);
        edited["customModels"] = json!(["claude-custom-user-model"]);
        fs::write(&entry_path, serde_json::to_vec_pretty(&edited).unwrap()).unwrap();

        // Stop 必须保留用户原地修改，不删除 configLibrary，并在存在旧备份时同目录原子归档。
        let archived = lock.restore(&mut tx).unwrap();
        assert_eq!(read_json(&entry_path), edited);
        f.assert_archive(CONFLICT_ARCHIVE_PREFIX, had_lib);
        assert_eq!(
            archived.into_iter().collect::<Vec<_>>(),
            f.archived_dirs(CONFLICT_ARCHIVE_PREFIX)
        );
        assert_eq!(lock.restore(&mut tx).unwrap(), None);
        lock.finish(&tx).unwrap();

        // 下一次 Launch 必须把用户编辑后的 configLibrary 当作普通用户库备份并在 Stop 时原样还原。
        lock.preflight().unwrap();
        assert_eq!(read_json(&entry_path), edited);
        let mut tx2 = f.apply_new(&lock);
        assert!(tx2.had_original_library);
        lock.verify_gateway(&tx2).unwrap();
        lock.mark_active(&mut tx2, proc).unwrap();
        assert_eq!(lock.restore(&mut tx2).unwrap(), None);
        lock.finish(&tx2).unwrap();
        assert_eq!(read_json(&entry_path), edited);
    }
}

#[test]
fn upstream_api_key_never_reaches_disk_and_no_executable_script_created() {
    let f = Fixture::new(false);
    let lock = f.lock();
    let tx = f.apply_new(&lock);
    assert!(gateway_entry_for_client(json!({}), "not-a-uuid").is_err());

    let entry_path = f.entry_path();
    let entry = read_json(&entry_path);
    assert_eq!(entry[GATEWAY_API_KEY], json!(tx.client_token));
    assert!(entry.get("inferenceCredentialHelper").is_none());
    assert!(entry.get("inferenceCredentialHelperArgs").is_none());
    assert!(entry.get("inferenceCredentialKind").is_none());
    assert_eq!(fs::metadata(&entry_path).unwrap().mode() & 0o777, 0o600);

    let journal = journal_path(&f.set).unwrap();
    assert_eq!(fs::metadata(&journal).unwrap().mode() & 0o777, 0o600);
    for path in [&entry_path, &journal] {
        assert!(!fs::read_to_string(path).unwrap().contains(UPSTREAM_SECRET));
    }

    // 确认 3p 目录与事务目录中没有任何可执行脚本（适配 noexec HOME）。
    for dir in [&f.set.three_p, f.lib.as_path(), journal.parent().unwrap()] {
        for item in fs::read_dir(dir).unwrap() {
            let meta = item.unwrap().metadata().unwrap();
            if meta.is_file() {
                assert_eq!(meta.mode() & 0o111, 0, "no executable files on noexec HOME");
            }
        }
    }
}

#[test]
fn unrelated_json_keys_and_desktop_stripped_enterprise_config_survive_restore() {
    let f = Fixture::new(false);
    let lock = f.lock();
    let mut tx = f.apply_new(&lock);

    let one_cfg = f.set.mode.join(CONFIG_FILE);
    fs::write(
        &one_cfg,
        br#"{"deploymentMode":"3p","theme":"light","addedByDesktop":true}"#,
    )
    .unwrap();
    let three_cfg = f.set.three_p.join(CONFIG_FILE);
    fs::write(
        &three_cfg,
        br#"{"deploymentMode":"3p","enterpriseConfig":{"provider":"user-new"}}"#,
    )
    .unwrap();

    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    let one = read_json(&one_cfg);
    assert_eq!(one["deploymentMode"], json!("1p"));
    assert_eq!(one["addedByDesktop"], json!(true));
    assert_eq!(one["enterpriseConfig"], json!({ "provider": "old" }));

    let three = read_json(&three_cfg);
    assert!(three.get("deploymentMode").is_none());
    assert_eq!(three["enterpriseConfig"], json!({ "provider": "user-new" }));
}

#[test]
fn user_edited_deployment_mode_is_not_clobbered_and_recovers_stripped_enterprise_config() {
    let f = Fixture::new(false);
    let lock = f.lock();
    let mut tx = f.apply_new(&lock);
    let one_cfg = f.set.mode.join(CONFIG_FILE);
    // Desktop strips enterpriseConfig while running in 3p mode, then user changes deploymentMode.
    fs::write(&one_cfg, br#"{"deploymentMode":"3p","theme":"dark"}"#).unwrap();
    fs::write(
        &one_cfg,
        br#"{"deploymentMode":"custom","theme":"dark","userEdit":1}"#,
    )
    .unwrap();
    let three_cfg = f.set.three_p.join(CONFIG_FILE);
    fs::write(&three_cfg, br#"{}"#).unwrap();

    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    assert_eq!(
        read_json(&one_cfg),
        json!({
            "deploymentMode": "custom",
            "theme": "dark",
            "userEdit": 1,
            "enterpriseConfig": { "provider": "old" }
        })
    );
    assert_eq!(read_json(&three_cfg), json!({}));
    assert!(inspect(&f.set).unwrap().is_none());
}

#[test]
fn user_edited_deployment_mode_and_enterprise_config_both_survive_restore() {
    let f = Fixture::new(false);
    let lock = f.lock();
    let mut tx = f.apply_new(&lock);
    let one_cfg = f.set.mode.join(CONFIG_FILE);
    fs::write(
        &one_cfg,
        br#"{"deploymentMode":"1p","userEdit":1,"enterpriseConfig":{"provider":"user-new"}}"#,
    )
    .unwrap();

    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    assert_eq!(
        read_json(&one_cfg),
        json!({
            "deploymentMode": "1p",
            "userEdit": 1,
            "enterpriseConfig": { "provider": "user-new" }
        })
    );
    assert!(inspect(&f.set).unwrap().is_none());
}

#[test]
fn invalid_json_during_restore_preserves_bytes_and_journal_until_repaired() {
    let f = Fixture::new(true);
    let lock = f.lock();
    let mut tx = f.apply_new(&lock);
    let one_cfg = f.set.mode.join(CONFIG_FILE);
    let invalid = br#"{"deploymentMode":"3p","theme":"light",}"#;
    fs::write(&one_cfg, invalid).unwrap();

    let err = lock.restore(&mut tx).unwrap_err();
    assert!(format!("{err:#}").contains(&one_cfg.display().to_string()));
    assert_eq!(fs::read(&one_cfg).unwrap(), invalid);
    let saved = inspect(&f.set).unwrap().expect("journal preserved");
    assert_eq!(saved.phase, Phase::Restoring);
    assert_eq!(
        saved.one_p_original.enterprise_config,
        Some(json!({ "provider": "old" }))
    );

    fs::write(&one_cfg, br#"{"deploymentMode":"3p","theme":"light"}"#).unwrap();
    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    assert!(inspect(&f.set).unwrap().is_none());
    assert_eq!(
        read_json(&one_cfg),
        json!({
            "deploymentMode": "1p",
            "theme": "light",
            "enterpriseConfig": { "provider": "old" }
        })
    );
    assert!(!f.set.three_p.join(CONFIG_FILE).exists());
    assert_eq!(fs::read(f.lib.join("personal.json")).unwrap(), b"personal");
}

#[test]
fn crash_recovery_at_every_step_is_idempotent() {
    // 崩溃点 1：begin 刚落盘，尚未 apply。
    let f1 = Fixture::new(true);
    let lock1 = f1.lock();
    let (params1, _) = f1.params_and_entry();
    let mut tx1 = lock1.begin(params1).unwrap();
    lock1.restore(&mut tx1).unwrap();
    lock1.finish(&tx1).unwrap();
    assert_eq!(fs::read(f1.set.mode.join(CONFIG_FILE)).unwrap(), ORIGINAL);
    assert_eq!(fs::read(f1.lib.join("personal.json")).unwrap(), b"personal");

    // 崩溃点 2：原库已移为备份，且残留未完成的临时 stage 目录。
    let f2 = Fixture::new(true);
    let lock2 = f2.lock();
    let (params2, _) = f2.params_and_entry();
    let mut tx2 = lock2.begin(params2).unwrap();
    fs::rename(&f2.lib, f2.set.three_p.join(LIBRARY_BACKUP_DIR)).unwrap();
    fs::create_dir(f2.set.three_p.join(STAGE_DIR)).unwrap();
    fs::write(f2.set.three_p.join(STAGE_DIR).join("partial"), b"x").unwrap();
    lock2.restore(&mut tx2).unwrap();
    lock2.restore(&mut tx2).unwrap();
    lock2.finish(&tx2).unwrap();
    assert!(!f2.set.three_p.join(STAGE_DIR).exists());
    assert_eq!(fs::read(f2.lib.join("personal.json")).unwrap(), b"personal");

    // 崩溃点 3 & 4：网关目录已发布，仅改了 1p 配置或两侧都改了。
    for mutate_3p in [false, true] {
        let f = Fixture::new(true);
        let lock = f.lock();
        let mut tx = f.apply_new(&lock);
        if !mutate_3p {
            fs::remove_file(f.set.three_p.join(CONFIG_FILE)).unwrap();
        }
        lock.restore(&mut tx).unwrap();
        lock.finish(&tx).unwrap();
        assert_eq!(
            read_json(&f.set.mode.join(CONFIG_FILE))["deploymentMode"],
            json!("1p")
        );
        assert!(!f.set.three_p.join(CONFIG_FILE).exists());
        assert_eq!(fs::read(f.lib.join("personal.json")).unwrap(), b"personal");
    }
}

#[test]
fn interrupted_restore_stage_cleanup_restores_backup_directly_without_archiving() {
    let f = Fixture::new(true);
    let lock = f.lock();
    lock.preflight().unwrap();
    let mut tx = f.apply_new(&lock);
    let proc = Proc::open()
        .unwrap()
        .process(std::process::id())
        .unwrap()
        .unwrap();
    lock.mark_active(&mut tx, proc).unwrap();
    lock.mark_restoring(&mut tx).unwrap();

    // 模拟清理受管网关目录移至暂存路径后、删除文件到一半时进程意外中断。
    let stage = f.set.three_p.join(STAGE_DIR);
    fs::rename(&f.lib, &stage).unwrap();
    fs::remove_file(stage.join("_meta.json")).unwrap();
    assert!(!f.lib.exists());
    assert!(stage.join(format!("{GATEWAY_CONFIG_ID}.json")).is_file());
    assert!(f.set.three_p.join(LIBRARY_BACKUP_DIR).is_dir());

    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    assert!(!stage.exists());
    assert!(!f.set.three_p.join(LIBRARY_BACKUP_DIR).exists());
    assert_eq!(fs::read(f.lib.join("personal.json")).unwrap(), b"personal");
    assert!(
        f.archived_dirs(&format!("{CONFLICT_ARCHIVE_PREFIX}-"))
            .is_empty()
    );
    assert!(
        f.archived_dirs(&format!("{ORPHAN_ARCHIVE_PREFIX}-"))
            .is_empty()
    );
    assert!(inspect(&f.set).unwrap().is_none());
    assert_eq!(
        read_json(&f.set.mode.join(CONFIG_FILE)),
        serde_json::from_slice::<Value>(ORIGINAL).unwrap()
    );
}

#[test]
fn reboot_with_foreign_library_auto_archives_backup_in_same_dir_and_finishes() {
    let f = Fixture::new(true);
    let lock = f.lock();
    let mut tx = f.apply_new(&lock);
    fs::write(f.lib.join("user-added.txt"), b"keep-me").unwrap();

    lock.restore(&mut tx).unwrap();
    lock.finish(&tx).unwrap();

    assert_eq!(fs::read(f.lib.join("user-added.txt")).unwrap(), b"keep-me");
    f.assert_archive(CONFLICT_ARCHIVE_PREFIX, true);
    assert!(!f.owner.join("backups").exists());
}

#[test]
fn orphan_with_foreign_library_archives_backup_in_same_dir() {
    let f = Fixture::new(true);
    fs::rename(&f.lib, f.set.three_p.join(LIBRARY_BACKUP_DIR)).unwrap();
    fs::create_dir(&f.lib).unwrap();
    fs::write(f.lib.join("foreign.json"), b"foreign").unwrap();
    f.lock().preflight().unwrap();
    assert_eq!(fs::read(f.lib.join("foreign.json")).unwrap(), b"foreign");
    f.assert_archive(ORPHAN_ARCHIVE_PREFIX, true);
}

#[test]
fn symlinks_and_invalid_json_are_rejected() {
    let f = Fixture::new(false);
    let same = ProfileSet {
        mode: f.set.mode.clone(),
        data: f.set.mode.clone(),
        three_p: f.set.mode.clone(),
    };
    assert!(ProfileLock::acquire(&same).is_err());

    let lock = f.lock();
    fs::write(f.set.mode.join(CONFIG_FILE), b"[]").unwrap();
    assert!(lock.preflight().is_err());
    fs::write(f.set.mode.join(CONFIG_FILE), b"not-json").unwrap();
    assert!(lock.preflight().is_err());

    let target = f.root.path().join("target.json");
    fs::write(&target, b"{}").unwrap();
    fs::remove_file(f.set.mode.join(CONFIG_FILE)).unwrap();
    symlink(&target, f.set.mode.join(CONFIG_FILE)).unwrap();
    assert!(lock.preflight().is_err());

    fs::remove_file(f.set.mode.join(CONFIG_FILE)).unwrap();
    symlink(f.root.path(), &f.lib).unwrap();
    assert!(lock.preflight().is_err());

    fs::remove_file(&f.lib).unwrap();
    let backup = f.set.three_p.join(LIBRARY_BACKUP_DIR);
    symlink(f.root.path(), &backup).unwrap();
    assert!(lock.preflight().is_err());
    assert!(!f.lib.exists());
    assert!(backup.is_symlink());
}

#[test]
fn flock_excludes_concurrent_manager_until_release() {
    const FIXTURE_ENV: &str = "CLAUDE_MOM_LOCK_FIXTURE";
    const TEST: &str =
        "profile_transaction::tests::flock_excludes_concurrent_manager_until_release";
    if let Some(one) = std::env::var_os(FIXTURE_ENV) {
        let mode = PathBuf::from(one);
        let set = ProfileSet {
            three_p: mode.with_file_name("Claude-3p"),
            data: mode.clone(),
            mode,
        };
        let res = ProfileLock::acquire(&set);
        if std::env::var_os("EXPECT_FREE").is_some() {
            assert!(res.is_ok());
        } else {
            let err = res.err().unwrap();
            assert_eq!(
                err.downcast_ref::<io::Error>().unwrap().kind(),
                io::ErrorKind::WouldBlock
            );
        }
        return;
    }

    let f = Fixture::new(false);
    let probe = |expect_free: bool| {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", TEST]).env(FIXTURE_ENV, &f.set.mode);
        if expect_free {
            cmd.env("EXPECT_FREE", "1");
        } else {
            cmd.env_remove("EXPECT_FREE");
        }
        assert!(cmd.output().unwrap().status.success());
    };
    let lock = f.lock();
    probe(false);
    drop(lock);
    probe(true);
}

#[test]
fn unknown_schema_is_detected_and_never_overwritten() {
    let f = Fixture::new(false);
    let _lock = f.lock();
    let jpath = journal_path(&f.set).unwrap();
    let raw = br#"{"schema":999,"future":true}"#;
    fs::write(&jpath, raw).unwrap();
    assert!(inspect(&f.set).unwrap_err().is::<UnknownSchema>());
    assert_eq!(fs::read(&jpath).unwrap(), raw);
}

#[test]
fn canonical_path_resolves_symlinked_home_and_rejects_dangling() {
    let temp = tempfile::tempdir().unwrap();
    let real_home = temp.path().join("var/home/u");
    let link_home = temp.path().join("home");
    fs::create_dir_all(&real_home).unwrap();
    symlink(&real_home, &link_home).unwrap();
    assert_eq!(
        canonical_path(&link_home.join("Claude-3p")).unwrap(),
        real_home.join("Claude-3p")
    );

    let dangling = temp.path().join("dangling");
    symlink(temp.path().join("missing-target"), &dangling).unwrap();
    assert!(canonical_path(&dangling).is_err());
    assert!(canonical_path(Path::new("relative/path")).is_err());
}

fn one_p_params(f: &Fixture, recorded_dir: PathBuf) -> BeginParams {
    BeginParams {
        mode: BeginMode::OneP { recorded_dir },
        id: uuid::Uuid::new_v4().to_string(),
        owner: f.owner.clone(),
        boot: Proc::open().unwrap().boot,
        binary: Image::fixture(),
        port: 51516,
        client_token: uuid::Uuid::new_v4().to_string(),
        upstream_identity: "upstream-1p".into(),
        config_hash: "config-1p".into(),
    }
}

fn file_sha256(path: &Path) -> String {
    sha256_hex(&fs::read(path).unwrap())
}

fn dir_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

#[test]
fn one_p_transaction_roundtrip_leaves_real_profiles_byte_identical() {
    let f = Fixture::new(false);
    let one_cfg = f.set.mode.join(CONFIG_FILE);
    let cookies = f.set.mode.join("Cookies");
    let cc_switch = f.lib.join("cc-switch.json");
    fs::write(&cookies, b"SQLite format 3\0official-session-cookies").unwrap();
    fs::create_dir_all(&f.lib).unwrap();
    fs::write(&cc_switch, br#"{"provider":"cc-switch","keep":true}"#).unwrap();

    let before_hashes = [
        file_sha256(&one_cfg),
        file_sha256(&cookies),
        file_sha256(&cc_switch),
    ];
    let before_mode_entries = dir_names(&f.set.mode);
    let before_three_p_entries = dir_names(&f.set.three_p);
    let before_lib_entries = dir_names(&f.lib);

    let lock = f.lock();
    let recorded_dir = f.root.path().join("recorded/xdg/Claude");
    let canonical_recorded = canonical_path(&recorded_dir).unwrap();

    let mut tx = lock.begin(one_p_params(&f, recorded_dir.clone())).unwrap();
    assert_eq!(tx.mode, Mode::OneP);
    assert_eq!(tx.phase, Phase::Applying);
    assert_eq!(
        tx.recorded_dir.as_deref(),
        Some(canonical_recorded.as_path())
    );
    assert_eq!(tx.data_dir(), canonical_recorded.as_path());
    assert!(tx.gateway_digest.is_empty());

    let jpath = journal_path(&f.set).unwrap();
    let raw_journal = read_json(&jpath);
    assert_eq!(raw_journal["schema"], json!(SCHEMA_V2));
    assert_eq!(raw_journal["mode"], json!("one_p"));
    assert_eq!(raw_journal["recorded_dir"], json!(canonical_recorded));

    let inspected = inspect(&f.set).unwrap().expect("1p journal readable");
    assert_eq!(inspected.mode, Mode::OneP);
    assert_eq!(inspected.data_dir(), canonical_recorded.as_path());

    // 1p 事务不得允许重复开启或执行 3p apply。
    assert!(
        lock.begin(one_p_params(&f, f.root.path().join("recorded2/Claude")))
            .is_err()
    );
    let (_, entry) = f.params_and_entry();
    assert!(lock.apply(&tx, &entry).is_err());

    // verify_gateway 要求 recorded_dir 存在且为真实目录（非软链）。
    assert!(lock.verify_gateway(&tx).is_err());
    let link_target = f.root.path().join("link-target");
    fs::create_dir_all(&link_target).unwrap();
    fs::create_dir_all(recorded_dir.parent().unwrap()).unwrap();
    symlink(&link_target, &recorded_dir).unwrap();
    assert!(lock.verify_gateway(&tx).is_err());
    fs::remove_file(&recorded_dir).unwrap();

    fs::create_dir_all(&recorded_dir).unwrap();
    let recorded_chat = recorded_dir.join("chats.json");
    fs::write(&recorded_chat, br#"{"messages":["hi"]}"#).unwrap();
    lock.verify_gateway(&tx).unwrap();

    let proc = Proc::open()
        .unwrap()
        .process(std::process::id())
        .unwrap()
        .unwrap();
    lock.mark_active(&mut tx, proc).unwrap();
    assert_eq!(tx.phase, Phase::Active);
    assert_eq!(read_json(&jpath)["schema"], json!(SCHEMA_V2));
    lock.verify_gateway(&tx).unwrap();

    assert_eq!(lock.restore(&mut tx).unwrap(), None);
    assert_eq!(tx.phase, Phase::Restoring);
    assert_eq!(lock.restore(&mut tx).unwrap(), None);
    lock.finish(&tx).unwrap();
    assert!(inspect(&f.set).unwrap().is_none());

    // 原生 Claude / Claude-3p 全部文件字节零改动、无新增备份，1p 聊天数据完整保留。
    assert_eq!(
        [
            file_sha256(&one_cfg),
            file_sha256(&cookies),
            file_sha256(&cc_switch),
        ],
        before_hashes
    );
    assert_eq!(dir_names(&f.set.mode), before_mode_entries);
    assert_eq!(dir_names(&f.set.three_p), before_three_p_entries);
    assert_eq!(dir_names(&f.lib), before_lib_entries);
    assert_eq!(fs::read(&recorded_chat).unwrap(), br#"{"messages":["hi"]}"#);

    // begin(OneP) 拒绝与原生目录重叠、软链、文件或相对路径。
    let link_to_mode = f.root.path().join("mode-link");
    symlink(&f.set.mode, &link_to_mode).unwrap();
    let link_to_other = f.root.path().join("other-link");
    symlink(&link_target, &link_to_other).unwrap();
    let regular_file = f.root.path().join("not-a-dir");
    fs::write(&regular_file, b"file").unwrap();
    for bad_dir in [
        f.set.mode.clone(),
        f.set.three_p.clone(),
        f.set.mode.join("nested"),
        f.set.three_p.join("nested"),
        f.root.path().to_path_buf(),
        link_to_mode,
        link_to_other,
        regular_file,
        PathBuf::from("relative/recorded"),
    ] {
        assert!(
            lock.begin(one_p_params(&f, bad_dir.clone())).is_err(),
            "should reject {}",
            bad_dir.display()
        );
    }

    // 校验 schema 1 / schema 2 兼容性规则：
    // 1. v1 日志写 mode: one_p 必须被拒绝。
    let mut bad_v1 = raw_journal.clone();
    bad_v1["schema"] = json!(SCHEMA);
    fs::write(&jpath, serde_json::to_vec_pretty(&bad_v1).unwrap()).unwrap();
    assert!(inspect(&f.set).is_err());

    // 2. v2 日志 mode: one_p 缺少 recorded_dir 或为相对路径必须被拒绝。
    let mut missing_dir = raw_journal.clone();
    missing_dir.as_object_mut().unwrap().remove("recorded_dir");
    fs::write(&jpath, serde_json::to_vec_pretty(&missing_dir).unwrap()).unwrap();
    assert!(inspect(&f.set).is_err());

    let mut rel_dir = raw_journal.clone();
    rel_dir["recorded_dir"] = json!("relative/recorded");
    fs::write(&jpath, serde_json::to_vec_pretty(&rel_dir).unwrap()).unwrap();
    assert!(inspect(&f.set).is_err());
    for traversal in [
        format!("{}/other/../Claude", f.set.mode.parent().unwrap().display()),
        format!("{}/./recorded", f.owner.display()),
    ] {
        let mut bad_dir = read_json(&jpath);
        bad_dir["recorded_dir"] = json!(traversal);
        fs::write(&jpath, serde_json::to_vec_pretty(&bad_dir).unwrap()).unwrap();
        assert!(inspect(&f.set).is_err(), "must reject {traversal}");
    }
    fs::remove_file(&jpath).unwrap();

    // 3. 3p 事务仍写 schema 1，且兼容不带 mode/recorded_dir 的旧 v1 日志与 schema 2 3p 日志。
    let (params_3p, _) = f.params_and_entry();
    let mut tx_3p = lock.begin(params_3p).unwrap();
    assert_eq!(tx_3p.mode, Mode::ThreeP);
    assert_eq!(tx_3p.data_dir(), canonical_path(&f.set.three_p).unwrap());
    let mut v1_3p = read_json(&jpath);
    assert_eq!(v1_3p["schema"], json!(SCHEMA));
    assert!(v1_3p.get("recorded_dir").is_none());

    v1_3p.as_object_mut().unwrap().remove("mode");
    fs::write(&jpath, serde_json::to_vec_pretty(&v1_3p).unwrap()).unwrap();
    assert_eq!(inspect(&f.set).unwrap().unwrap().mode, Mode::ThreeP);

    v1_3p["schema"] = json!(SCHEMA_V2);
    v1_3p["mode"] = json!("three_p");
    fs::write(&jpath, serde_json::to_vec_pretty(&v1_3p).unwrap()).unwrap();
    assert_eq!(inspect(&f.set).unwrap().unwrap().mode, Mode::ThreeP);

    lock.restore(&mut tx_3p).unwrap();
    lock.finish(&tx_3p).unwrap();
}
