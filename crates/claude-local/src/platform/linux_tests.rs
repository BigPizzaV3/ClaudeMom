//! Linux 安装、ASAR 版本、/proc 扫描与 pidfd 测试。

use super::*;
use serde_json::json;
use std::io::Cursor;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::process::{Command, Stdio};

fn archive(entry: Value, package: &[u8]) -> Vec<u8> {
    let mut index = serde_json::to_vec(&json!({ "files": { "package.json": entry } })).unwrap();
    let json_len = index.len() as u32;
    index.resize(index.len().next_multiple_of(4), 0);
    let payload = index.len() as u32 + 4;
    let header = [4, payload + 4, payload, json_len]
        .into_iter()
        .flat_map(u32::to_le_bytes);
    header.chain(index).chain(package.iter().copied()).collect()
}

fn parse(data: Vec<u8>) -> Result<String> {
    let len = data.len() as u64;
    asar_version(&mut Cursor::new(data), len)
}

fn make_exec(path: &Path, body: &[u8]) {
    fs::write(path, body).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
}

fn make_stat(pid: u32, comm: &str, state: &str, start: u64) -> Vec<u8> {
    format!("{pid} ({comm}) {state} {} {start} 0 0", ["1"; 18].join(" ")).into_bytes()
}

fn add_proc(root: &Path, pid: u32, exe: &Path, state: &str, raw_cmdline: &[u8]) {
    let dir = root.join(pid.to_string());
    fs::create_dir(&dir).unwrap();
    let comm = exe.file_name().unwrap().to_string_lossy();
    fs::write(
        dir.join("stat"),
        make_stat(pid, &comm, state, u64::from(pid)),
    )
    .unwrap();
    fs::write(dir.join("cmdline"), raw_cmdline).unwrap();
    symlink(exe, dir.join("exe")).unwrap();
}

#[test]
fn asar_reads_desktop_package_and_rejects_malformed_headers() {
    let pkg = br#"{"name":"@ant/desktop","version":"6.28899.6"}"#;
    let data = archive(json!({ "offset": "0", "size": pkg.len() }), pkg);
    assert_eq!(parse(data.clone()).unwrap(), "6.28899.6");

    for cut in [0, 15, 16, data.len() - 1] {
        assert!(parse(data[..cut].to_vec()).is_err());
    }
    for (idx, word) in [(0, 0), (4, u32::MAX), (8, u32::MAX), (12, u32::MAX)] {
        let mut bad = data.clone();
        bad[idx..idx + 4].copy_from_slice(&word.to_le_bytes());
        assert!(parse(bad).is_err());
    }
    for bad in [
        json!({ "offset": "18446744073709551615", "size": 5 }),
        json!({ "offset": "1", "size": u64::MAX }),
        json!({ "offset": "1000", "size": 1 }),
        json!({ "offset": "0", "size": MAX_PACKAGE_JSON + 1 }),
        json!({ "offset": "0", "size": pkg.len(), "unpacked": true }),
        json!({ "offset": "0", "size": pkg.len(), "link": "other" }),
    ] {
        assert!(parse(archive(bad, pkg)).is_err());
    }
    let wrong = br#"{"name":"electron","version":"45.3.3"}"#;
    assert!(
        parse(archive(
            json!({ "offset": "0", "size": wrong.len() }),
            wrong
        ))
        .is_err()
    );
}

#[test]
fn asar_cache_detects_in_place_replacement() {
    let first = br#"{"name":"@ant/desktop","version":"6.28899.6"}"#;
    let second = br#"{"name":"@ant/desktop","version":"6.28899.7"}"#;
    let entry = |bytes: &[u8]| json!({ "offset": "0", "size": bytes.len() });

    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("app.asar");
    fs::write(&path, archive(entry(first), first)).unwrap();
    let mtime = fs::metadata(&path).unwrap().modified().unwrap();
    assert_eq!(version(&path).unwrap(), "6.28899.6");

    let replacement = temp.path().join("replacement");
    fs::write(&replacement, archive(entry(second), second)).unwrap();
    File::open(&replacement)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    fs::rename(&replacement, &path).unwrap();
    assert_eq!(version(&path).unwrap(), "6.28899.7");
}

#[test]
fn install_discovers_wrapper_overrides_and_rejects_non_elf() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path().join("install");
    let launcher = temp.path().join("launcher");
    let elf = dir.join("claude-desktop");
    fs::create_dir_all(dir.join("resources")).unwrap();
    fs::write(dir.join("resources/app.asar"), []).unwrap();

    make_exec(&elf, b"#!/bin/sh\n");
    assert!(resolve_install(None, None, &dir, &launcher).is_err());

    make_exec(&elf, b"\x7fELFfixture");
    assert_eq!(
        resolve_install(None, None, &dir, &launcher)
            .unwrap()
            .launcher,
        elf
    );

    make_exec(
        &launcher,
        b"#!/bin/sh\nexec /usr/lib/claude-desktop/claude-desktop \"$@\"\n",
    );
    let app = resolve_install(None, None, &dir, &launcher).unwrap();
    assert_eq!(app.launcher, launcher);
    assert_eq!(app.binary.path, elf.as_os_str().as_bytes());

    let custom = resolve_install(
        Some(&dir),
        Some(&launcher),
        Path::new("/nonexistent-dir"),
        Path::new("/nonexistent-launcher"),
    );
    assert_eq!(custom.unwrap().launcher, launcher);

    let missing = temp.path().join("missing");
    for (override_dir, override_launcher) in [
        (Some(missing.as_path()), None),
        (Some(Path::new("rel")), None),
        (None, Some(missing.as_path())),
        (None, Some(Path::new("rel"))),
    ] {
        assert!(resolve_install(override_dir, override_launcher, &dir, &launcher).is_err());
    }
}

#[test]
fn proc_stat_and_cmdline_handle_comm_parens_and_zombies() {
    assert_eq!(
        start_time(10, &make_stat(10, "comm ) with ) parens", "S", 7331)).unwrap(),
        Some(7331)
    );
    let mut bad_utf8 = make_stat(10, "comm", "R", 99);
    bad_utf8[5] = 0xff;
    assert_eq!(start_time(10, &bad_utf8).unwrap(), Some(99));
    assert_eq!(start_time(10, &make_stat(10, "c", "Z", 99)).unwrap(), None);
    assert_eq!(start_time(10, &make_stat(10, "c", "X", 99)).unwrap(), None);
    assert!(start_time(11, &make_stat(10, "c", "S", 99)).is_err());
    assert!(start_time(12, b"12 (broken").is_err());
    assert_eq!(
        parse_cmdline(b"a b\0\0--f=c d\0\0"),
        vec![b"a b".to_vec(), Vec::new(), b"--f=c d".to_vec()]
    );
}

#[test]
fn proc_filters_uid_subprocesses_and_deleted_upgrade_image() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("proc");
    fs::create_dir_all(root.join("sys/kernel/random")).unwrap();
    fs::write(
        root.join("sys/kernel/random/boot_id"),
        uuid::Uuid::new_v4().to_string(),
    )
    .unwrap();

    let bin = temp.path().join("claude-desktop");
    let deleted = temp.path().join("claude-desktop (deleted)");
    fs::write(&bin, []).unwrap();
    fs::write(&deleted, []).unwrap();
    let expected = Image::new(&bin, &fs::metadata(&bin).unwrap());
    let bin_display = bin.display();

    add_proc(
        &root,
        100,
        &bin,
        "S",
        format!("{bin_display}\0--type=renderer\0").as_bytes(),
    );
    add_proc(
        &root,
        101,
        &bin,
        "S",
        format!("{bin_display} --type=gpu-process --flag").as_bytes(),
    );
    add_proc(&root, 102, &bin, "Z", format!("{bin_display}\0").as_bytes());
    add_proc(&root, 103, &bin, "S", b"");
    add_proc(
        &root,
        200,
        &bin,
        "S",
        format!("{bin_display}\0--flag").as_bytes(),
    );
    add_proc(
        &root,
        201,
        &deleted,
        "S",
        format!("{bin_display}\0").as_bytes(),
    );

    let proc_view = Proc::at(&root, current_uid()).unwrap();
    assert!(
        proc_view
            .desktop_and_launcher(&[], None)
            .unwrap()
            .is_empty()
    );

    let mut found = proc_view.desktops(&expected).unwrap();
    found.sort_by_key(|process| process.pid);
    assert_eq!(
        found.iter().map(|process| process.pid).collect::<Vec<_>>(),
        vec![200, 201]
    );
    assert!(found[0].is_launch_image(&expected));
    assert!(found[1].is_desktop(&expected) && !found[1].is_launch_image(&expected));

    let other_user = Proc::at(&root, current_uid().wrapping_add(1)).unwrap();
    assert!(other_user.desktops(&expected).unwrap().is_empty());
}

fn process_with_args(exe: &[u8], argv: Vec<Vec<u8>>) -> Process {
    Process {
        pid: 42,
        uid: current_uid(),
        boot: uuid::Uuid::new_v4().to_string(),
        start: 1,
        image: Image {
            path: exe.to_vec(),
            ..Image::fixture()
        },
        argv,
    }
}

#[test]
fn arg_tokens_and_user_data_dir_validation() {
    let temp = tempfile::tempdir().unwrap();
    let expected = temp.path().join("dir with spaces/Claude-3p");
    let wrong = temp.path().join("other");
    fs::create_dir_all(&expected).unwrap();
    fs::create_dir_all(&wrong).unwrap();

    let exe = b"/opt/my -app/claude-desktop";
    assert!(arg_tokens(&[exe.to_vec()], exe).is_empty());
    assert_eq!(
        arg_tokens(
            &[b"/opt/my -app/claude-desktop --flag -- --type=renderer".to_vec()],
            exe
        ),
        vec![b"--flag"]
    );

    let make_process = |argv| process_with_args(exe, argv);

    let valid = make_process(vec![
        exe.to_vec(),
        format!("--user-data-dir={}", wrong.display()).into_bytes(),
        format!("--user-data-dir={}", expected.display()).into_bytes(),
        b"--".to_vec(),
        b"--type=renderer".to_vec(),
    ]);
    assert!(!valid.is_subprocess());
    valid.validate_user_data_dir(&expected, false).unwrap();

    let invalid = make_process(vec![
        exe.to_vec(),
        format!("--user-data-dir={}", wrong.display()).into_bytes(),
    ]);
    assert!(invalid.validate_user_data_dir(&expected, false).is_err());

    let alias = temp.path().join("profile link ");
    symlink(&expected, &alias).unwrap();
    let raw = make_process(vec![
        exe.to_vec(),
        format!("--user-data-dir={}", alias.display()).into_bytes(),
    ]);
    raw.validate_user_data_dir(&expected, false).unwrap();

    let title = |args: &str| {
        make_process(parse_cmdline(
            format!("/opt/my -app/claude-desktop {args}\0\0").as_bytes(),
        ))
    };
    for parent in ["My Config", "My  Config", "My - Config"] {
        let expected = temp.path().join(parent).join("Claude-3p");
        fs::create_dir_all(&expected).unwrap();
        fs::create_dir(expected.with_file_name("Claude-3p extra")).unwrap();
        let path = expected.display();
        let wrong = wrong.display();
        for args in [
            format!("--user-data-dir={path}"),
            format!("--user-data-dir={path}   "),
            format!("--user-data-dir={path} --"),
        ] {
            title(&args)
                .validate_user_data_dir(&expected, false)
                .unwrap();
        }
        for gap in [" ", "  "] {
            let process = title(&format!(
                "-user-data-dir={path}{gap}--ozone-platform=wayland"
            ));
            process.validate_user_data_dir(&expected, false).unwrap();
            assert!(process.has_arg("--ozone-platform=wayland"));
        }
        let renderer = title(&format!("--user-data-dir={path} --type=renderer"));
        renderer.validate_user_data_dir(&expected, false).unwrap();
        assert!(renderer.is_subprocess());

        let terminated = title(&format!(
            "--user-data-dir={wrong} -user-data-dir={path} -- --user-data-dir={wrong} --type=renderer"
        ));
        terminated.validate_user_data_dir(&expected, false).unwrap();
        assert!(!terminated.is_subprocess());
        for args in [
            format!("-user-data-dir={path} --user-data-dir={wrong}"),
            format!(r"--user-data-dir={path} --user-data-dir=C:\Other Config"),
            format!("--user-data-dir={path} extra"),
        ] {
            assert!(
                title(&args)
                    .validate_user_data_dir(&expected, false)
                    .is_err(),
                "{args}"
            );
        }
    }
}

#[test]
fn spaced_proxy_paths_and_exact_markers() {
    let node = b"/my node/bin/node";
    let process = |cmdline: &[u8]| process_with_args(node, parse_cmdline(cmdline));
    assert!(process(b"/my node/bin/node --marker positional\0\0").has_arg("--marker"));
    assert!(!process(b"/my node/bin/node --marker-suffix\0\0").has_arg("--marker"));
    let script = Path::new("/my scripts/proxy.mjs");
    let proxy = process(b"/my node/bin/node\0/my scripts/proxy.mjs\0--marker\0");
    assert!(proxy.is_proxy(script, "--marker"));
    assert!(!proxy.is_proxy(Path::new("/other/proxy.mjs"), "--marker"));
    let joined = process(b"/my node/bin/node /my scripts/proxy.mjs --marker\0\0");
    assert!(!joined.is_proxy(script, "--marker"));
}

#[test]
fn pidfd_opens_signals_zero_and_detects_exit() {
    let proc_view = Proc::open().unwrap();
    proc_view.verify_pidfd_support().unwrap();
    let current = proc_view.process(std::process::id()).unwrap().unwrap();
    let self_fd = proc_view.pidfd(&current).unwrap().unwrap();
    signal(&self_fd, 0).unwrap();
    assert!(!exited(&self_fd, 0).unwrap());

    let mut child = Command::new("/bin/sh")
        .args(["-c", "sleep 0.05"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let fd = pidfd_open_raw(child.id()).unwrap().unwrap();
    assert!(exited(&fd, 2000).unwrap());
    assert!(child.wait().unwrap().success());
}

#[test]
fn poll_exit_retries_eintr_and_reports_events() {
    let mut calls = 0;
    let ready = poll_exit(500, |_| {
        calls += 1;
        if calls < 3 {
            Err(io::Error::from(io::ErrorKind::Interrupted))
        } else {
            Ok(libc::POLLIN)
        }
    })
    .unwrap();
    assert!(ready && calls == 3);
    assert!(poll_exit(10, |_| Ok(libc::POLLHUP)).unwrap());
    assert!(!poll_exit(10, |_| Ok(0)).unwrap());
    assert!(poll_exit(10, |_| Ok(libc::POLLERR)).is_err());
    assert!(poll_exit(10, |_| Ok(libc::POLLNVAL)).is_err());
}

#[test]
fn require_user_data_dir_enforces_explicit_matching_path() {
    let temp = tempfile::tempdir().unwrap();
    let expected = temp.path().join("dir with spaces/recorded/Claude");
    let wrong = temp.path().join("other");
    fs::create_dir_all(&expected).unwrap();
    fs::create_dir_all(&wrong).unwrap();
    let expected = fs::canonicalize(&expected).unwrap();
    let wrong = fs::canonicalize(&wrong).unwrap();

    let exe = b"/opt/my -app/claude-desktop";
    let make_process = |argv| process_with_args(exe, argv);
    let title = |args: &str| {
        make_process(parse_cmdline(
            format!("/opt/my -app/claude-desktop {args}\0\0").as_bytes(),
        ))
    };

    // 真实 argv：显式匹配（含空格、单短横线、后值覆盖前值、符号链接别名与 `--` 截断）应通过。
    for argv in [
        vec![
            exe.to_vec(),
            format!("--user-data-dir={}", expected.display()).into_bytes(),
        ],
        vec![
            exe.to_vec(),
            format!("-user-data-dir={}", expected.display()).into_bytes(),
        ],
        vec![
            exe.to_vec(),
            format!("--user-data-dir={}", wrong.display()).into_bytes(),
            format!("--user-data-dir={}", expected.display()).into_bytes(),
            b"--".to_vec(),
            format!("--user-data-dir={}", wrong.display()).into_bytes(),
        ],
    ] {
        make_process(argv)
            .validate_user_data_dir(&expected, true)
            .unwrap();
    }

    let alias = temp.path().join("recorded link ");
    symlink(&expected, &alias).unwrap();
    make_process(vec![
        exe.to_vec(),
        format!("--user-data-dir={}", alias.display()).into_bytes(),
    ])
    .validate_user_data_dir(&expected, true)
    .unwrap();

    // 缺失或空值：validate_user_data_dir 仍放行（3p 兼容），require_user_data_dir 必须拒绝。
    for argv in [
        vec![exe.to_vec()],
        vec![
            exe.to_vec(),
            b"--proxy-server=http://127.0.0.1:8080".to_vec(),
        ],
        vec![exe.to_vec(), b"--user-data-dir=".to_vec()],
        vec![exe.to_vec(), b"-user-data-dir=".to_vec()],
        vec![
            exe.to_vec(),
            format!("--user-data-dir={}", expected.display()).into_bytes(),
            b"--user-data-dir=".to_vec(),
        ],
        vec![
            exe.to_vec(),
            b"--".to_vec(),
            format!("--user-data-dir={}", expected.display()).into_bytes(),
        ],
    ] {
        let proc = make_process(argv);
        proc.validate_user_data_dir(&expected, false).unwrap();
        assert!(proc.validate_user_data_dir(&expected, true).is_err());
    }

    // 指向其他路径或相对/不存在路径时必须拒绝。
    for argv in [
        vec![
            exe.to_vec(),
            format!("--user-data-dir={}", wrong.display()).into_bytes(),
        ],
        vec![exe.to_vec(), b"--user-data-dir=relative/Claude".to_vec()],
        vec![
            exe.to_vec(),
            format!("--user-data-dir={}", temp.path().join("missing").display()).into_bytes(),
        ],
    ] {
        assert!(
            make_process(argv)
                .validate_user_data_dir(&expected, true)
                .is_err()
        );
    }

    // setproctitle 单段命令行：含空格路径通过，缺失/空值/不匹配拒绝。
    for parent in ["My Config", "My  Config", "My - Config"] {
        let dir = temp.path().join(parent).join("recorded/Claude");
        fs::create_dir_all(&dir).unwrap();
        let dir = fs::canonicalize(&dir).unwrap();
        let path = dir.display();
        for args in [
            format!("--user-data-dir={path}"),
            format!("--user-data-dir={path} --proxy-server=http://127.0.0.1:9999 --lang=zh-CN"),
            format!("-user-data-dir={path}  --ozone-platform=wayland"),
            format!("--user-data-dir={path} --"),
        ] {
            title(&args).validate_user_data_dir(&dir, true).unwrap();
        }
        for args in [
            "--proxy-server=http://127.0.0.1:9999".to_owned(),
            "--user-data-dir=".to_owned(),
            "--user-data-dir= --lang=zh-CN".to_owned(),
            format!("--user-data-dir={path} --user-data-dir="),
            format!("-- --user-data-dir={path}"),
            format!("--user-data-dir={}", wrong.display()),
            format!("--user-data-dir={path} extra"),
        ] {
            assert!(
                title(&args).validate_user_data_dir(&dir, true).is_err(),
                "should reject: {args}"
            );
        }
    }
}
