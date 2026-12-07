//! Linux 用户级 NSS 证书库信任管理与合并系统根证书（零 root、非交互）。

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const CA_NICKNAME_PREFIX: &str = "ClaudeMom Local CA";
const TRUSTED_SHA256_SUFFIX: &str = ".trusted.sha256";
pub(in crate::backend) const MISSING_CERTUTIL_HINT: &str = "未找到 certutil，请安装 NSS 工具包（Debian/Ubuntu：libnss3-tools；Arch：nss；Fedora：nss-tools）";

const CERTUTIL_TIMEOUT: Duration = Duration::from_secs(5);
const SYSTEM_CA_BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/ca-bundle.pem",
    "/etc/ssl/cert.pem",
];

enum Lookup {
    Found(Vec<Vec<u8>>),
    NotFound,
    Failed(String),
}

fn der_sha256_hex(der: &[u8]) -> String {
    format!("{:x}", Sha256::digest(der))
}

fn ca_nickname_from_hex(digest: &str) -> String {
    format!("{CA_NICKNAME_PREFIX} ({})", &digest[..12])
}

#[cfg(test)]
fn ca_nickname(der: &[u8]) -> String {
    ca_nickname_from_hex(&der_sha256_hex(der))
}

fn trusted_hash_path(ca_pem: &Path) -> PathBuf {
    let mut name = ca_pem.as_os_str().to_os_string();
    name.push(TRUSTED_SHA256_SUFFIX);
    PathBuf::from(name)
}

pub(in crate::backend) fn trusted_hash_exists(ca_pem: &Path) -> Result<bool> {
    Ok(trusted_hash_path(ca_pem).try_exists()?)
}

struct TrustedRecord {
    hex: String,
    dbs: Vec<PathBuf>,
}

fn db_path_str(db: &Path) -> Result<&str> {
    let text = db
        .to_str()
        .with_context(|| format!("NSS 目录路径包含非 UTF-8 字符：{}", db.display()))?;
    ensure!(
        db.is_absolute() && !text.contains(['\r', '\n', '\0']),
        "NSS 目录路径格式无效：{}",
        db.display()
    );
    Ok(text)
}

fn push_unique_path(paths: &mut Vec<PathBuf>, path: &Path) {
    if !paths.iter().any(|existing| existing == path) {
        paths.push(path.to_path_buf());
    }
}

fn read_trusted_record(ca_pem: &Path) -> Result<Option<TrustedRecord>> {
    let path = trusted_hash_path(ca_pem);
    if !path.try_exists()? {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).with_context(|| {
        format!(
            "无法读取已信任根证书指纹记录（请检查 ca.pem）：{}",
            path.display()
        )
    })?;
    let mut lines = text.trim_end_matches('\n').split('\n');
    let hex = lines.next().unwrap_or("");
    ensure!(
        hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "已信任根证书指纹记录损坏（请检查 ca.pem）：{}",
        path.display()
    );
    let mut dbs = Vec::new();
    for line in lines {
        let db = Path::new(line);
        ensure!(
            db_path_str(db).is_ok(),
            "已信任根证书指纹记录损坏（请检查 ca.pem）：{}",
            path.display()
        );
        push_unique_path(&mut dbs, db);
    }
    Ok(Some(TrustedRecord {
        hex: hex.to_owned(),
        dbs,
    }))
}

fn write_trusted_record(ca_pem: &Path, hex: &str, dbs: &[PathBuf]) -> Result<()> {
    let mut content = String::with_capacity(hex.len() + 1 + dbs.len() * 64);
    content.push_str(hex);
    content.push('\n');
    for db in dbs {
        content.push_str(db_path_str(db)?);
        content.push('\n');
    }
    crate::fsutil::atomic_write_private(&trusted_hash_path(ca_pem), content.as_bytes())
}

/// 单一真相源：返回用于状态查询与撤销核验的完整 256-bit SHA-256 指纹。
/// 优先使用 `trust_ca` 写入的指纹记录（即便 `ca.pem` 丢失或损坏也能核验后安全撤销），
/// 无指纹记录时回退到当前合法 `ca.pem` 的 SHA-256。
fn revocable_ca_hex_from(ca_pem: &Path, record: Option<&TrustedRecord>) -> Result<String> {
    if let Some(recorded) = record {
        return Ok(recorded.hex.clone());
    }
    match read_ca_der(ca_pem) {
        Ok(der) => Ok(der_sha256_hex(&der)),
        Err(err)
            if err
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io_err| io_err.kind() == ErrorKind::NotFound) =>
        {
            bail!(
                "本地证书文件不存在，无法校验归属并取消信任：{}",
                ca_pem.display()
            );
        }
        Err(err) => Err(err),
    }
}

pub(in crate::backend) fn trusted_hash_matches(ca_pem: &Path, der: &[u8]) -> bool {
    match read_trusted_record(ca_pem) {
        Ok(None) => true,
        Ok(Some(rec)) => rec.hex == der_sha256_hex(der),
        Err(_) => false,
    }
}

/// 定位用户 NSS 目录：优先沿用已有的 `~/.pki/nssdb`，其次沿用已有的 XDG 数据目录；
/// 两者均不存在时初始化 `~/.pki/nssdb`，同时兼容 Electron ≤ 40 与 Chromium M146+（Electron 41+）。
pub(in crate::backend) fn nss_db_dir() -> Result<PathBuf> {
    let dirs = crate::user_dirs::BaseDirs::new().context("无法定位用户目录")?;
    Ok(resolve_nss_db_dir(dirs.home_dir(), dirs.data_dir()))
}

fn resolve_nss_db_dir(home_dir: &Path, data_dir: &Path) -> PathBuf {
    let legacy = home_dir.join(".pki").join("nssdb");
    let xdg = data_dir.join("pki").join("nssdb");
    if legacy.is_dir() || !xdg.is_dir() {
        legacy
    } else {
        xdg
    }
}

fn candidate_nss_db_dirs() -> Result<Vec<PathBuf>> {
    let dirs = crate::user_dirs::BaseDirs::new().context("无法定位用户目录")?;
    let legacy = dirs.home_dir().join(".pki").join("nssdb");
    let xdg = dirs.data_dir().join("pki").join("nssdb");
    let primary = resolve_nss_db_dir(dirs.home_dir(), dirs.data_dir());
    Ok(if xdg == legacy {
        vec![primary]
    } else if primary == legacy {
        vec![legacy, xdg]
    } else {
        vec![xdg, legacy]
    })
}

fn nss_db_dirs_with(recorded: &[PathBuf]) -> Result<Vec<PathBuf>> {
    let mut dbs = candidate_nss_db_dirs()?;
    for db in recorded {
        push_unique_path(&mut dbs, db);
    }
    Ok(dbs)
}

pub(in crate::backend) fn certutil_available() -> bool {
    find_certutil().is_some()
}

pub(in crate::backend) fn find_certutil() -> Option<PathBuf> {
    let from_path = std::env::var_os("PATH").into_iter().flat_map(|paths| {
        std::env::split_paths(&paths)
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join("certutil"))
            .collect::<Vec<_>>()
    });
    from_path
        .chain([PathBuf::from("/usr/bin/certutil")])
        .find(|path| {
            fs::metadata(path)
                .is_ok_and(|meta| meta.is_file() && (meta.permissions().mode() & 0o111) != 0)
        })
}

fn require_certutil() -> Result<PathBuf> {
    find_certutil().context(MISSING_CERTUTIL_HINT)
}

fn run_certutil(
    bin: &Path,
    db: &Path,
    args: &[&str],
    input: Option<&Path>,
) -> Result<(bool, Vec<u8>, String)> {
    let mut db_arg = OsString::from("sql:");
    db_arg.push(db);
    let mut cmd = Command::new(bin);
    cmd.arg("-d").arg(&db_arg).args(args).env("LC_ALL", "C");
    if let Some(path) = input {
        cmd.arg("-i").arg(path);
    }
    let (ok, stdout, stderr) = super::super::probe_output(&mut cmd, CERTUTIL_TIMEOUT, true)
        .with_context(|| format!("执行 {} 失败", bin.display()))?;
    let detail = match String::from_utf8_lossy(&stderr).trim() {
        "" => String::from_utf8_lossy(&stdout).trim().to_owned(),
        text => text.to_owned(),
    };
    Ok((ok, stdout, detail))
}

fn read_ca_der(ca_pem: &Path) -> Result<Vec<u8>> {
    let meta =
        fs::metadata(ca_pem).with_context(|| format!("无法读取本地证书：{}", ca_pem.display()))?;
    ensure!(meta.is_file(), "本地证书不是普通文件：{}", ca_pem.display());
    let pem =
        fs::read(ca_pem).with_context(|| format!("无法读取本地证书：{}", ca_pem.display()))?;
    let der = super::super::pem_to_der(&pem)
        .with_context(|| format!("本地证书格式无效：{}", ca_pem.display()))?;
    Ok(der)
}

// NSS 首张对应昵称操作选中的证书，后面还可能跟着同主体的续签或其他昵称的证书。
fn certutil_ders(output: &[u8]) -> Option<Vec<Vec<u8>>> {
    let mut remaining = std::str::from_utf8(output).ok()?.trim();
    let mut ders = Vec::new();
    let end = "-----END CERTIFICATE-----";
    while !remaining.is_empty() {
        let stop = remaining.find(end)? + end.len();
        ders.push(super::super::pem_to_der(remaining[..stop].as_bytes())?);
        remaining = remaining[stop..].trim_start();
    }
    (!ders.is_empty()).then_some(ders)
}

fn lookup_cert(bin: &Path, db: &Path, nickname: &str) -> Lookup {
    match run_certutil(bin, db, &["-L", "-n", nickname, "-a"], None) {
        Ok((true, pem, _)) => match certutil_ders(&pem) {
            Some(der) => Lookup::Found(der),
            None => Lookup::Failed("NSS 返回了无效的证书内容".into()),
        },
        Ok((false, _, err)) => {
            let lower = err.to_ascii_lowercase();
            if err.contains("PR_FILE_NOT_FOUND_ERROR")
                || lower.contains("could not find")
                || lower.contains("not found")
            {
                Lookup::NotFound
            } else {
                Lookup::Failed(err)
            }
        }
        Err(err) => Lookup::Failed(format!("{err:#}")),
    }
}

fn parse_certutil_list_nickname(line: &str) -> Option<&str> {
    let (left, trust) = line.trim_end().rsplit_once(char::is_whitespace)?;
    let nick = left.trim_end();
    let valid_trust = trust.bytes().filter(|&b| b == b',').count() == 2
        && trust.bytes().all(|b| b == b',' || b.is_ascii_alphabetic());
    (!nick.is_empty() && valid_trust).then_some(nick)
}

fn find_alias_for_der(
    bin: &Path,
    db: &Path,
    expected_der: &[u8],
    own_nick: &str,
) -> Result<Option<String>> {
    let (ok, stdout, err) = run_certutil(bin, db, &["-L"], None)?;
    ensure!(ok, "列出 NSS 证书库失败：{err}");
    let text = String::from_utf8_lossy(&stdout);
    let mut seen = HashSet::new();
    for existing in text.lines().filter_map(parse_certutil_list_nickname) {
        if existing != own_nick && seen.insert(existing) {
            match lookup_cert(bin, db, existing) {
                Lookup::Found(ders) if ders.iter().any(|der| der == expected_der) => {
                    return Ok(Some(existing.to_owned()));
                }
                Lookup::Found(_) | Lookup::NotFound => {}
                Lookup::Failed(err) => bail!("查询 NSS 证书库失败：{err}"),
            }
        }
    }
    Ok(None)
}

/// 检查 `cert9.db` 是否存在；仅当路径不存在时返回 `Ok(false)`，权限或其他错误原样上抛。
fn cert9_exists(db: &Path) -> Result<bool> {
    let cert9 = db.join("cert9.db");
    match fs::symlink_metadata(&cert9) {
        Ok(meta) => {
            ensure!(
                meta.is_file(),
                "NSS 证书库不是普通文件：{}",
                cert9.display()
            );
            Ok(true)
        }
        Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            Ok(false)
        }
        Err(err) => Err(err).with_context(|| format!("无法访问 NSS 证书库：{}", cert9.display())),
    }
}

fn cert_has_ssl_ca_trust(bin: &Path, db: &Path, nickname: &str) -> bool {
    let Ok((true, out, _)) = run_certutil(bin, db, &["-L", "-n", nickname], None) else {
        return false;
    };
    let text = String::from_utf8_lossy(&out);
    let Some(first) = text.split("Certificate:\n").nth(1) else {
        return false;
    };
    let Some((_, after_ssl)) = first.split_once("SSL Flags:") else {
        return false;
    };
    let ssl_section = after_ssl.split("Email Flags:").next().unwrap_or(after_ssl);
    ssl_section.contains("Trusted CA")
}

fn nss_entry_trusted(bin: &Path, db: &Path, nickname: &str, expected_hex: &str) -> bool {
    cert9_exists(db).unwrap_or(false)
        && matches!(lookup_cert(bin, db, nickname), Lookup::Found(ders) if der_sha256_hex(&ders[0]) == expected_hex)
        && cert_has_ssl_ca_trust(bin, db, nickname)
        && run_certutil(bin, db, &["-V", "-u", "L", "-n", nickname], None)
            .is_ok_and(|(ok, _, _)| ok)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(in crate::backend) struct CaTrustState {
    pub trusted: bool,
    pub revocable: bool,
}

pub(in crate::backend) fn ca_trust_state(ca_pem: &Path) -> CaTrustState {
    let Ok(record) = read_trusted_record(ca_pem) else {
        return CaTrustState::default();
    };
    let Ok(dbs) = nss_db_dirs_with(record.as_ref().map_or(&[], |rec| rec.dbs.as_slice())) else {
        return CaTrustState::default();
    };
    let Some((primary, rest)) = dbs.split_first() else {
        return CaTrustState::default();
    };
    if !dbs.iter().any(|db| cert9_exists(db).unwrap_or(false)) {
        return CaTrustState::default();
    }
    let Some(bin) = find_certutil() else {
        return CaTrustState::default();
    };
    let Ok(revoke_hex) = revocable_ca_hex_from(ca_pem, record.as_ref()) else {
        return CaTrustState::default();
    };
    let nick = ca_nickname_from_hex(&revoke_hex);
    let primary_trusted = nss_entry_trusted(&bin, primary, &nick, &revoke_hex);
    CaTrustState {
        trusted: primary_trusted
            && read_ca_der(ca_pem).is_ok_and(|der| der_sha256_hex(&der) == revoke_hex),
        revocable: primary_trusted
            || rest
                .iter()
                .any(|db| nss_entry_trusted(&bin, db, &nick, &revoke_hex)),
    }
}

pub(in crate::backend) fn ca_trusted(ca_pem: &Path) -> bool {
    ca_trust_state(ca_pem).trusted
}

#[cfg(test)]
fn ca_trusted_in(db: &Path, ca_pem: &Path) -> bool {
    let Ok(expected_der) = read_ca_der(ca_pem) else {
        return false;
    };
    let hex = der_sha256_hex(&expected_der);
    let nick = ca_nickname_from_hex(&hex);
    find_certutil().is_some_and(|bin| nss_entry_trusted(&bin, db, &nick, &hex))
}

pub(in crate::backend) fn trust_ca(ca_pem: &Path) -> Result<()> {
    trust_ca_in(&nss_db_dir()?, ca_pem)
}

fn trust_ca_in(db: &Path, ca_pem: &Path) -> Result<()> {
    let bin = require_certutil()?;
    let expected_der = read_ca_der(ca_pem)?;
    db_path_str(db)?;
    let expected_hex = der_sha256_hex(&expected_der);
    let mut recorded_dbs = match read_trusted_record(ca_pem)? {
        Some(record) => {
            ensure!(
                record.hex == expected_hex,
                "本地 ca.pem 与已信任的根证书指纹不一致，请先取消信任或重新准备证书"
            );
            record.dbs
        }
        None => Vec::new(),
    };
    let nick = ca_nickname_from_hex(&expected_hex);
    if nss_entry_trusted(&bin, db, &nick, &expected_hex) {
        push_unique_path(&mut recorded_dbs, db);
        write_trusted_record(ca_pem, &expected_hex, &recorded_dbs)?;
        return Ok(());
    }
    if !db.exists() {
        super::super::private_dir(db)
            .with_context(|| format!("无法创建 NSS 目录：{}", db.display()))?;
    }
    ensure!(db.is_dir(), "NSS 证书库路径不是目录：{}", db.display());
    if !cert9_exists(db)? {
        let (ok, _, err) = run_certutil(&bin, db, &["-N", "--empty-password"], None)?;
        ensure!(ok, "初始化 NSS 证书库失败：{err}");
    }
    let existed_same_der = match lookup_cert(&bin, db, &nick) {
        Lookup::Found(ders) => {
            ensure!(
                ders[0] == expected_der,
                "NSS 证书库中已存在同名但内容不同的证书（{nick}），已拒绝覆盖以保护现有证书"
            );
            true
        }
        Lookup::NotFound => {
            if let Some(existing) = find_alias_for_der(&bin, db, &expected_der, &nick)? {
                bail!(
                    "在 NSS 别名「{existing}」的证书组中找到了该本地证书，已保留现有条目及其信任设置。"
                );
            }
            false
        }
        Lookup::Failed(err) => bail!("查询 NSS 证书库失败：{err}"),
    };
    let (ok, _, err) = run_certutil(
        &bin,
        db,
        &["-A", "-f", "/dev/null", "-n", &nick, "-t", "C,,"],
        Some(ca_pem),
    )?;
    if !ok {
        if !existed_same_der
            && matches!(lookup_cert(&bin, db, &nick), Lookup::Found(ders) if ders[0] == expected_der)
        {
            let _ = run_certutil(&bin, db, &["-D", "-f", "/dev/null", "-n", &nick], None);
        }
        bail!("导入本地证书到 NSS 失败：{err}");
    }
    ensure!(
        nss_entry_trusted(&bin, db, &nick, &expected_hex),
        "本地证书已导入 NSS，但 SSL CA 信任校验未通过"
    );
    push_unique_path(&mut recorded_dbs, db);
    write_trusted_record(ca_pem, &expected_hex, &recorded_dbs)?;
    Ok(())
}

pub(in crate::backend) fn untrust_ca(ca_pem: &Path) -> Result<()> {
    let record = read_trusted_record(ca_pem)?;
    let revoke_hex = revocable_ca_hex_from(ca_pem, record.as_ref())?;
    let dbs = nss_db_dirs_with(record.as_ref().map_or(&[], |rec| rec.dbs.as_slice()))?;
    let pem_matches = read_ca_der(ca_pem).is_ok_and(|der| der_sha256_hex(&der) == revoke_hex);
    let mut first_err = None;
    for db in dbs {
        if let Err(err) = untrust_ca_in_hex(&db, &revoke_hex)
            && first_err.is_none()
        {
            first_err = Some(err);
        }
    }
    if let Some(err) = first_err {
        return Err(err);
    }
    if let Err(err) = fs::remove_file(trusted_hash_path(ca_pem))
        && err.kind() != ErrorKind::NotFound
    {
        return Err(err).context("清理已信任根证书指纹记录失败");
    }
    // 仅当本次是凭指纹记录撤销且本地 ca.pem 已丢失或损坏时，旧根已在所有 NSS 库彻底清除，
    // 顺手清理残缺的本地材料以便用户随后直接重新生成，不陷入死锁。
    if !pem_matches && let Some(ca_dir) = ca_pem.parent() {
        for name in ["ca.pem", "ca.key", "server.crt", "server.key"] {
            let _ = fs::remove_file(ca_dir.join(name));
        }
    }
    Ok(())
}

#[cfg(test)]
fn untrust_ca_in(db: &Path, ca_pem: &Path) -> Result<()> {
    let record = read_trusted_record(ca_pem)?;
    let revoke_hex = revocable_ca_hex_from(ca_pem, record.as_ref())?;
    untrust_ca_in_hex(db, &revoke_hex)?;
    let _ = fs::remove_file(trusted_hash_path(ca_pem));
    Ok(())
}

fn untrust_ca_in_hex(db: &Path, expected_hex: &str) -> Result<()> {
    if !cert9_exists(db)? {
        return Ok(());
    }
    let bin = require_certutil()?;
    let nick = ca_nickname_from_hex(expected_hex);
    match lookup_cert(&bin, db, &nick) {
        Lookup::NotFound => Ok(()),
        Lookup::Failed(err) => bail!("查询 NSS 证书库失败：{err}"),
        Lookup::Found(ders) => {
            ensure!(
                der_sha256_hex(&ders[0]) == expected_hex,
                "NSS 证书库中的证书（{nick}）与本地证书不匹配，已拒绝移除以保护其他证书"
            );
            let (ok, _, err) =
                run_certutil(&bin, db, &["-D", "-f", "/dev/null", "-n", &nick], None)?;
            ensure!(ok, "从 NSS 移除本地证书失败：{err}");
            match lookup_cert(&bin, db, &nick) {
                Lookup::NotFound => Ok(()),
                Lookup::Found(_) => bail!("本地证书仍在 NSS 信任列表中，请检查 certutil 状态"),
                Lookup::Failed(err) => bail!("校验 NSS 移除结果失败：{err}"),
            }
        }
    }
}

fn is_managed_ca_path(path: &Path, managed: &[&Path]) -> bool {
    let canon = fs::canonicalize(path).ok();
    managed.iter().any(|target| {
        path == *target
            || canon
                .as_ref()
                .is_some_and(|resolved| fs::canonicalize(target).ok().as_ref() == Some(resolved))
    })
}

pub(in crate::backend) fn desktop_ca_bundles(
    root: &Path,
    ca_pem: &Path,
    extra_env: &[(String, String)],
) -> Result<(PathBuf, PathBuf)> {
    let ssl = root.join("ca-system-bundle.pem");
    let node_merged = root.join("ca-node-bundle.pem");
    let managed = [ssl.as_path(), node_merged.as_path(), ca_pem];
    // 分别过滤 extra_env 与继承环境中的自家 CA 路径后再按优先级回退，避免覆盖项指向托管路径时连带丢掉继承的企业根证书。
    let usable = |value: OsString| {
        (!value.is_empty())
            .then(|| PathBuf::from(value))
            .filter(|path| !is_managed_ca_path(path, &managed))
    };
    let configured = |name: &str| {
        extra_env
            .iter()
            .rev()
            .find(|(key, _)| key == name)
            .and_then(|(_, value)| usable(OsString::from(value)))
            .or_else(|| std::env::var_os(name).and_then(usable))
    };
    let system = configured("SSL_CERT_FILE")
        .or_else(|| {
            SYSTEM_CA_BUNDLES
                .iter()
                .map(Path::new)
                .find(|path| path.is_file())
                .map(Path::to_owned)
        })
        .context("未找到系统根证书合集（ca-certificates）")?;
    write_merged_ca_bundle(&ssl, ca_pem, &system).context("准备 SSL_CERT_FILE 失败")?;
    let node = if let Some(extra) = configured("NODE_EXTRA_CA_CERTS") {
        write_merged_ca_bundle(&node_merged, ca_pem, &extra)
            .context("准备 NODE_EXTRA_CA_CERTS 失败")?;
        node_merged
    } else {
        ca_pem.to_owned()
    };
    Ok((ssl, node))
}

fn write_merged_ca_bundle(target: &Path, ca_pem: &Path, system_bundle: &Path) -> Result<()> {
    ensure!(
        system_bundle.is_file(),
        "CA 合集不是可读文件：{}",
        system_bundle.display()
    );
    let system = fs::read(system_bundle)
        .with_context(|| format!("无法读取系统根证书：{}", system_bundle.display()))?;
    ensure!(
        !system.trim_ascii().is_empty(),
        "系统根证书为空：{}",
        system_bundle.display()
    );
    let local =
        fs::read(ca_pem).with_context(|| format!("无法读取本地证书：{}", ca_pem.display()))?;
    ensure!(
        super::super::pem_to_der(&local).is_some(),
        "本地证书格式无效：{}",
        ca_pem.display()
    );
    let mut merged = Vec::with_capacity(system.len() + 1 + local.len());
    merged.extend_from_slice(&system);
    merged.push(b'\n');
    merged.extend_from_slice(&local);
    crate::fsutil::atomic_write_private(target, &merged)
}

#[cfg(test)]
#[path = "nss_tests.rs"]
mod tests;
