//! Rust 内嵌资源清单与 Node 实际模块图的契约。

use super::{
    FULL_MODE_ONLY_ASSETS, GATEWAY_ASSETS, TEMPLATE_ASSETS, all_assets, ca_pem_path,
    configure_full_mode_command, generate_ca, local_launch_args, pem_to_der,
    run_launch_session_hooks, run_session_sync, template_versions,
};
use crate::settings::ClaudeLocalSettings;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::Path,
    process::Command,
};

#[test]
fn staged_full_mode_runtime_boots_to_readiness() {
    let dir = tempfile::tempdir().unwrap();
    let runtime = dir.path().join("runtime");
    super::install_assets(&runtime).unwrap();
    for &(name, bytes) in all_assets() {
        assert_eq!(fs::read(runtime.join(name)).unwrap(), bytes, "{name}");
    }
    let ca = dir.path().join("ca");
    fs::create_dir(&ca).unwrap();
    generate_ca(&ca, "ClaudeMom test").unwrap();
    let Some(node) = super::node_runtime() else {
        return;
    };
    let result = Command::new(node)
        .args([
            "--test",
            "--test-timeout=30000",
            "--test-name-pattern=^managed readiness reports",
            "managed.test.mjs",
        ])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("runtime"))
        .env("CLAUDE_LOCAL_TEST_CA", ca)
        .env("CLAUDE_LOCAL_TEST_INSTALLED_RUNTIME", runtime)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}

/// 读取静态 import/export from 和动态 import() 的相对字面量，允许换行。
fn local_imports(source: &str, include_dynamic: bool) -> Vec<&str> {
    let mut modules = Vec::new();
    for keyword in ["import", "from"] {
        for (i, _) in source.match_indices(keyword) {
            let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '$';
            let before = &source[..i];
            let after = &source[i + keyword.len()..];
            if before.ends_with(word) || after.starts_with(word) {
                continue;
            }
            let mut rest = after.trim_start();
            if let Some(args) = rest.strip_prefix('(') {
                if !include_dynamic {
                    continue;
                }
                rest = args.trim_start();
            }
            let Some(q) = rest
                .chars()
                .next()
                .filter(|q| matches!(q, '\'' | '"' | '`'))
            else {
                continue;
            };
            if let Some((path, _)) = rest[1..].split_once(q)
                && (path.starts_with("./") || path.starts_with("../"))
                && path.ends_with(".mjs")
            {
                modules.push(path);
            }
        }
    }
    modules
}

#[test]
fn installed_assets_cover_transitive_runtime_imports() {
    let full: Vec<_> = all_assets().copied().collect();
    for (assets, gateway) in [(full.as_slice(), false), (GATEWAY_ASSETS, true)] {
        let mut pending = vec![std::path::PathBuf::from("proxy.mjs")];
        let mut seen = HashSet::new();
        while let Some(module) = pending.pop() {
            if !seen.insert(module.clone()) {
                continue;
            }
            let (_, bytes) = assets
                .iter()
                .find(|(name, _)| Path::new(name) == module)
                .unwrap_or_else(|| panic!("缺少内嵌模块 {}", module.display()));
            for dependency in local_imports(std::str::from_utf8(bytes).unwrap(), !gateway) {
                let mut path = module.parent().unwrap().to_owned();
                for part in Path::new(dependency).components() {
                    match part {
                        std::path::Component::Normal(name) => path.push(name),
                        std::path::Component::ParentDir => {
                            assert!(path.pop(), "模块越过运行时目录")
                        }
                        std::path::Component::CurDir => {}
                        _ => panic!("需要相对模块路径"),
                    }
                }
                pending.push(path);
            }
        }
    }
}

#[test]
fn full_mode_assets_and_builtins_stage_cleanly_while_gateway_stays_four_files() {
    assert!(!FULL_MODE_ONLY_ASSETS.is_empty());
    assert!(!TEMPLATE_ASSETS.is_empty());
    assert!(!crate::extensions::BUILTIN.is_empty());
    assert!(!template_versions().is_empty());

    let dir = tempfile::tempdir().unwrap();
    let full_root = dir.path().join("full");
    super::install_assets(&full_root).unwrap();
    for expected in [
        "proxy.mjs",
        "skills.mjs",
        "remote-bridge.mjs",
        "remote-ui.html",
        "catalogs/zh-Hans.json",
        "catalogs/zh-Hans.overrides.json",
        "mock/.codex-plus-template",
        "extensions-builtin/desk-pet/manifest.json",
        "extensions-builtin/wide-chat/manifest.json",
    ] {
        assert!(full_root.join(expected).is_file(), "missing {expected}");
    }

    #[cfg(target_os = "linux")]
    {
        let gateway_root = dir.path().join("gateway");
        super::install_gateway_assets(&gateway_root).unwrap();
        let mut entries: Vec<String> = fs::read_dir(&gateway_root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            ["gateway.mjs", "proxy.mjs", "responses.mjs", "runtime.mjs"]
        );
    }
}

#[test]
fn full_mode_portable_helpers_configure_command_and_session_hooks() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("claude-local");
    let state_dir = dir.path().join("state");
    let resources = dir.path().join("resources");
    let recorded_profile = root.join("recorded/xdg/Claude");
    assert_eq!(ca_pem_path(&root), root.join("ca").join("ca.pem"));

    let args = local_launch_args(&root, 49152, true);
    assert!(
        !args.iter().any(|arg| {
            arg.contains("host-resolver-rules") || arg.contains("ignore-certificate-errors")
        }),
        "must not emit switches blocked by Claude Desktop: {args:?}"
    );

    let config = ClaudeLocalSettings {
        enabled: true,
        code_share_home: Some(false),
        builtin_browser: true,
        side_sessions: true,
        remote_control: true,
        remote_control_port: 8787,
        ..ClaudeLocalSettings::default()
    };
    let mut cmd = Command::new("node");
    configure_full_mode_command(&mut cmd, &root, &state_dir, None, &config, &resources);
    let cmd_args: Vec<_> = cmd
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        cmd_args,
        ["--ca", root.join("ca").to_string_lossy().as_ref()]
    );
    let envs: HashMap<String, Option<String>> = cmd
        .get_envs()
        .map(|(k, v)| {
            (
                k.to_string_lossy().into_owned(),
                v.map(|val| val.to_string_lossy().into_owned()),
            )
        })
        .collect();
    assert_eq!(
        envs.get("CLAUDE_LOCAL_DESKTOP_RESOURCES")
            .and_then(Option::as_deref),
        Some(resources.to_string_lossy().as_ref())
    );
    assert_eq!(
        envs.get("CLAUDE_LOCAL_BUILTIN_BROWSER")
            .and_then(Option::as_deref),
        Some("1")
    );
    assert_eq!(
        envs.get("CLAUDE_LOCAL_SIDE_SESSIONS")
            .and_then(Option::as_deref),
        Some("1")
    );
    for off in [
        "CLAUDE_LOCAL_QUICK_WRITE",
        "CLAUDE_LOCAL_WATCH_RECORD",
        "CLAUDE_LOCAL_SIMULATOR",
        "CLAUDE_LOCAL_ARTIFACT_APPS",
    ] {
        assert_eq!(envs.get(off).and_then(Option::as_deref), Some("0"), "{off}");
    }
    assert_eq!(envs.get("CLAUDE_LOCAL_GATEWAY_CLIENT_TOKEN"), Some(&None));
    assert_eq!(envs.get("CLAUDE_LOCAL_CLIENT_TOKEN"), Some(&None));
    assert!(!envs.contains_key("XDG_CONFIG_HOME"));

    let ca_dir = root.join("ca");
    fs::create_dir_all(&ca_dir).unwrap();
    generate_ca(&ca_dir, "ClaudeMom test").unwrap();
    let pem = fs::read(ca_pem_path(&root)).unwrap();
    assert!(pem_to_der(&pem).is_some_and(|der| !der.is_empty()));
    assert!(pem_to_der(b"not a pem").is_none());
    let mut doubled = pem.clone();
    doubled.extend_from_slice(&pem);
    assert!(pem_to_der(&doubled).is_none());

    let three_p_dir = dir.path().join("Claude-3p");
    let report = run_session_sync(&root, &config, &three_p_dir, &recorded_profile).unwrap();
    assert_eq!(report.to_full + report.to_three_p + report.updated, 0);
    assert!(run_launch_session_hooks(&root, &config, &three_p_dir, &recorded_profile).is_empty());
}
