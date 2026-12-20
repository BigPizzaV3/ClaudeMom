//! Rust 内嵌资源清单与 Node 实际模块图的契约。

use super::{GATEWAY_ASSETS, all_assets, generate_ca};
use std::{collections::HashSet, fs, path::Path, process::Command};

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
            "--test-name-pattern=^(managed readiness reports|managed startup retries|installed templates skip cache enumeration)",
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

#[test]
fn staged_gateway_converts_webp_without_external_modules() {
    let Some(node) = super::node_runtime() else {
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    super::write_assets(dir.path(), GATEWAY_ASSETS.iter()).unwrap();
    let script = r#"
        import { prepareResponsesRequest } from './responses.mjs';
        const source = { type: "base64", media_type: "image/webp",
            data: "UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAfQmz70vP+BiOh/AAA=" };
        const messages = [{ role: "user", content: [{ type: "image", source }] }];
        const request = await prepareResponsesRequest({ model: "fixture", messages });
        if (!request.input[0].content[0].image_url.startsWith("data:image/jpeg;base64,/9j/")) {
            throw new Error("Expected a JPEG data URL");
        }
    "#;
    let result = Command::new(node)
        .args(["--input-type=module", "-e", script])
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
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
