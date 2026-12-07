use super::*;
use crate::backend::{generate_ca, pem_to_der};
use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, IsCa, KeyPair, KeyUsagePurpose,
    SerialNumber,
};
use std::time::Instant;

fn generate_test_ca(dir: &Path, filename: &str, cn: &str) -> (PathBuf, Vec<u8>) {
    let now = time::OffsetDateTime::now_utc();
    let mut serial = *uuid::Uuid::new_v4().as_bytes();
    serial[0] &= 0x7f;

    let key = KeyPair::generate().expect("generate key");
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, cn);
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params.serial_number = Some(SerialNumber::from_slice(&serial));
    params.not_before = now - time::Duration::days(1);
    params.not_after = now + time::Duration::days(3650);

    let cert = params.self_signed(&key).expect("self-sign CA");
    let path = dir.join(filename);
    fs::write(&path, cert.pem()).expect("write CA pem");
    (path, cert.der().to_vec())
}

#[test]
fn nss_db_dir_follows_chromium_m146_precedence() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path().join("home");
    let data = tmp.path().join("xdg-data");
    let legacy = home.join(".pki").join("nssdb");
    let xdg = data.join("pki").join("nssdb");

    // 均不存在时默认初始化 ~/.pki/nssdb，同时兼容 Electron ≤ 40 与 Chromium M146+。
    assert_eq!(resolve_nss_db_dir(&home, &data), legacy);

    // 仅存在 XDG 库时沿用 XDG（即使 legacy 是普通文件也不误认）。
    fs::create_dir_all(&xdg).unwrap();
    assert_eq!(resolve_nss_db_dir(&home, &data), xdg);

    fs::create_dir_all(legacy.parent().unwrap()).unwrap();
    fs::write(&legacy, b"not a dir").unwrap();
    assert_eq!(resolve_nss_db_dir(&home, &data), xdg);
    fs::remove_file(&legacy).unwrap();

    // 两者均存在时优先 ~/.pki/nssdb。
    fs::create_dir_all(&legacy).unwrap();
    assert_eq!(resolve_nss_db_dir(&home, &data), legacy);
}

fn require_test_certutil() -> bool {
    certutil_available()
}

#[test]
fn public_trust_and_untrust_run_inside_sandbox_never_real_home() {
    let sandbox = crate::test_sandbox::root().expect("test sandbox active");
    let db = nss_db_dir().expect("nss_db_dir");
    assert!(
        db.starts_with(sandbox),
        "nss_db_dir escaped test sandbox: {}",
        db.display()
    );
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let (ca_pem, _) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);
    assert!(!ca_trusted(&ca_pem));
    trust_ca(&ca_pem).unwrap();
    assert!(ca_trusted(&ca_pem));
    untrust_ca(&ca_pem).unwrap();
    assert!(!ca_trusted(&ca_pem));
}

#[test]
fn pem_to_der_matches_rcgen_der_and_rejects_invalid_inputs() {
    let tmp = tempfile::tempdir().unwrap();
    let (ca_path, expected_der) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);
    let pem = fs::read(&ca_path).unwrap();
    assert_eq!(pem_to_der(&pem).as_deref(), Some(expected_der.as_slice()));

    assert!(pem_to_der(b"").is_none());
    assert!(pem_to_der(b"not a pem").is_none());
    assert!(pem_to_der(b"-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----").is_none());
    assert!(pem_to_der(b"-----BEGIN CERTIFICATE-----\n***!\n-----END CERTIFICATE-----").is_none());
    let mut doubled = pem.clone();
    doubled.extend_from_slice(&pem);
    assert!(pem_to_der(&doubled).is_none());
}

#[test]
fn certutil_lifecycle_coexists_across_installations_and_preserves_foreign_cas() {
    if !require_test_certutil() {
        return;
    }

    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("dir with spaces").join("nssdb");
    let (ca1, der1) = generate_test_ca(tmp.path(), "ca1.pem", CA_NICKNAME_PREFIX);
    let (ca2, der2) = generate_test_ca(tmp.path(), "ca2.pem", CA_NICKNAME_PREFIX);
    let (external, external_der) =
        generate_test_ca(tmp.path(), "external.pem", "Example Company Internal Root");
    assert_ne!(ca_nickname(&der1), ca_nickname(&der2));

    // Missing DB: not trusted, untrust with existing PEM is a clean no-op.
    assert!(!ca_trusted_in(&db, &ca1));
    untrust_ca_in(&db, &ca1).unwrap();

    // Trust ca1 on fresh DB: creates 0700 dir, initializes cert9.db, verifies true.
    trust_ca_in(&db, &ca1).unwrap();
    assert_eq!(
        fs::metadata(&db).unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert!(db.join("cert9.db").is_file());
    assert!(ca_trusted_in(&db, &ca1));

    // Idempotent repeat trust succeeds.
    trust_ca_in(&db, &ca1).unwrap();
    assert!(ca_trusted_in(&db, &ca1));

    // Import an unrelated CA under the legacy un-qualified nickname "ClaudeMom Local CA".
    let bin = require_certutil().unwrap();
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &[
            "-A",
            "-f",
            "/dev/null",
            "-n",
            CA_NICKNAME_PREFIX,
            "-t",
            "C,,",
        ],
        Some(&external),
    )
    .unwrap();
    assert!(ok, "add external CA failed: {err}");

    // An untrusted second-installation CA with identical CN must not falsely appear trusted.
    let nick2 = ca_nickname(&der2);
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", &nick2, "-t", ",,"],
        Some(&ca2),
    )
    .unwrap();
    assert!(ok, "add untrusted ca2 failed: {err}");
    assert!(!ca_trusted_in(&db, &ca2));

    // Trusting a second installation's CA (ca2) upgrades it and preserves BOTH ca1 and the external CA.
    trust_ca_in(&db, &ca2).unwrap();
    assert!(ca_trusted_in(&db, &ca1));
    assert!(ca_trusted_in(&db, &ca2));
    assert!(
        matches!(lookup_cert(&bin, &db, CA_NICKNAME_PREFIX), Lookup::Found(ders) if ders[0] == external_der)
    );

    // Untrusting ca2 removes ONLY ca2; ca1 and the external CA survive untouched.
    untrust_ca_in(&db, &ca2).unwrap();
    assert!(!ca_trusted_in(&db, &ca2));
    assert!(ca_trusted_in(&db, &ca1));
    assert!(
        matches!(lookup_cert(&bin, &db, CA_NICKNAME_PREFIX), Lookup::Found(ders) if ders[0] == external_der)
    );

    // Missing local PEM must refuse to delete anything by nickname (preserves both ca1 and external CA).
    let missing_pem = tmp.path().join("deleted-ca.pem");
    let err = untrust_ca_in(&db, &missing_pem).unwrap_err();
    assert!(
        format!("{err:#}").contains("不存在"),
        "expected missing-PEM ownership error: {err:#}"
    );
    assert!(ca_trusted_in(&db, &ca1));
    assert!(
        matches!(lookup_cert(&bin, &db, CA_NICKNAME_PREFIX), Lookup::Found(ders) if ders[0] == external_der)
    );

    // Synthetic nickname collision with a different DER: both trust and untrust fail safely without deleting.
    let (colliding, colliding_der) =
        generate_test_ca(tmp.path(), "colliding.pem", "Colliding Foreign Root");
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", &nick2, "-t", "C,,"],
        Some(&colliding),
    )
    .unwrap();
    assert!(ok, "seed colliding nickname failed: {err}");
    assert!(trust_ca_in(&db, &ca2).is_err());
    assert!(untrust_ca_in(&db, &ca2).is_err());
    assert!(
        matches!(lookup_cert(&bin, &db, &nick2), Lookup::Found(ders) if ders[0] == colliding_der),
        "colliding foreign CA must never be deleted"
    );

    untrust_ca_in(&db, &ca1).unwrap();
    assert!(!ca_trusted_in(&db, &ca1));
}

#[test]
fn untrust_fails_when_cert9_db_is_unreadable_or_corrupt_instead_of_false_ok() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("nssdb");
    let ca_dir = tmp.path().join("ca");
    fs::create_dir_all(&ca_dir).unwrap();
    generate_ca(&ca_dir, CA_NICKNAME_PREFIX).unwrap();
    let ca_pem = ca_dir.join("ca.pem");
    let server_crt = ca_dir.join("server.crt");

    trust_ca_in(&db, &ca_pem).unwrap();
    assert!(ca_trusted_in(&db, &ca_pem));

    let bin = require_certutil().unwrap();
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", "Test Leaf", "-t", ",,"],
        Some(&server_crt),
    )
    .unwrap();
    assert!(ok, "import leaf cert failed: {err}");
    assert!(
        run_certutil(&bin, &db, &["-V", "-u", "V", "-n", "Test Leaf"], None)
            .unwrap()
            .0
    );

    // Make cert9.db unreadable (same-user permission error -> SEC_ERROR_BAD_DATABASE).
    let cert9 = db.join("cert9.db");
    let orig_mode = fs::metadata(&cert9).unwrap().permissions().mode();
    fs::set_permissions(&cert9, fs::Permissions::from_mode(0o000)).unwrap();
    let unreadable = fs::File::open(&cert9).is_err();
    let err = untrust_ca_in(&db, &ca_pem);
    fs::set_permissions(&cert9, fs::Permissions::from_mode(orig_mode)).unwrap();

    if unreadable {
        assert!(
            err.is_err(),
            "untrust must propagate DB access failure instead of returning false Ok(())"
        );
        // CA is still trusted and validates the server leaf until a real untrust succeeds.
        assert!(ca_trusted_in(&db, &ca_pem));
        assert!(
            run_certutil(&bin, &db, &["-V", "-u", "V", "-n", "Test Leaf"], None)
                .unwrap()
                .0
        );

        // Retry once DB is readable: revocation genuinely succeeds and leaf verification fails.
        untrust_ca_in(&db, &ca_pem).unwrap();
    } else {
        err.unwrap();
    }
    assert!(!ca_trusted_in(&db, &ca_pem));
    assert!(
        !run_certutil(&bin, &db, &["-V", "-u", "V", "-n", "Test Leaf"], None)
            .unwrap()
            .0
    );
}

#[test]
fn ca_trusted_requires_ssl_ca_trust_flags() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("nssdb");
    let (ca1, der1) = generate_test_ca(tmp.path(), "ca1.pem", CA_NICKNAME_PREFIX);
    let nick1 = ca_nickname(&der1);

    fs::create_dir_all(&db).unwrap();
    fs::set_permissions(&db, fs::Permissions::from_mode(0o755)).unwrap();
    let bin = require_certutil().unwrap();
    assert!(
        run_certutil(&bin, &db, &["-N", "--empty-password"], None)
            .unwrap()
            .0
    );
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", &nick1, "-t", ",,"],
        Some(&ca1),
    )
    .unwrap();
    assert!(ok, "import untrusted cert failed: {err}");
    assert!(!ca_trusted_in(&db, &ca1));

    trust_ca_in(&db, &ca1).unwrap();
    assert!(ca_trusted_in(&db, &ca1));
    assert_eq!(
        fs::metadata(&db).unwrap().permissions().mode() & 0o777,
        0o755
    );
}

#[test]
fn password_protected_db_fails_fast_without_leaving_partial_cert() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("locked-nssdb");
    fs::create_dir_all(&db).unwrap();
    let pw = tmp.path().join("pw.txt");
    fs::write(&pw, b"master-secret-password\n").unwrap();
    let (ca1, der1) = generate_test_ca(tmp.path(), "ca1.pem", CA_NICKNAME_PREFIX);
    let nick1 = ca_nickname(&der1);

    let bin = require_certutil().unwrap();
    let (ok, _, err) = run_certutil(&bin, &db, &["-N", "-f", pw.to_str().unwrap()], None).unwrap();
    assert!(ok, "init passworded db failed: {err}");

    let started = Instant::now();
    let err = trust_ca_in(&db, &ca1).expect_err("passworded db must fail non-interactively");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "passworded db should fail fast instead of hanging on tty: {err:#}"
    );
    assert!(!ca_trusted_in(&db, &ca1));
    assert!(
        matches!(lookup_cert(&bin, &db, &nick1), Lookup::NotFound),
        "failed import must not leave partial cert in db"
    );
}

#[test]
fn write_merged_ca_bundle_preserves_system_certs_and_sets_0600() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("state");
    let fake_system = tmp.path().join("system-ca.crt");
    let system_pem = b"-----BEGIN CERTIFICATE-----\nFAKE-SYSTEM-ROOT\n-----END CERTIFICATE-----";
    fs::write(&fake_system, system_pem).unwrap();
    let (ca_pem, _) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);
    let local_bytes = fs::read(&ca_pem).unwrap();

    fs::create_dir_all(&root).unwrap();
    let target = root.join("ca-system-bundle.pem");
    fs::write(&target, b"stale").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).unwrap();

    write_merged_ca_bundle(&target, &ca_pem, &fake_system).unwrap();
    let out = target;
    assert_eq!(
        fs::metadata(&out).unwrap().permissions().mode() & 0o777,
        0o600
    );

    let merged = fs::read(&out).unwrap();
    assert!(merged.starts_with(system_pem));
    assert!(merged.ends_with(&local_bytes));
    assert_eq!(merged.len(), system_pem.len() + 1 + local_bytes.len());
    assert_eq!(merged[system_pem.len()], b'\n');

    let host_root = tmp.path().join("host-state");
    let (host_out, _) = desktop_ca_bundles(&host_root, &ca_pem, &[]).unwrap();
    assert_eq!(host_out, host_root.join("ca-system-bundle.pem"));
    assert_eq!(
        fs::metadata(&host_out).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let host_merged = fs::read(&host_out).unwrap();
    assert!(host_merged.len() > local_bytes.len() + 1024);
    assert!(host_merged.ends_with(&local_bytes));
}

fn trust_flags_for(bin: &Path, db: &Path, nickname: &str) -> Option<String> {
    let (ok, stdout, err) = run_certutil(bin, db, &["-L"], None).unwrap();
    assert!(ok, "certutil -L failed: {err}");
    String::from_utf8_lossy(&stdout).lines().find_map(|line| {
        let (left, trust) = line.trim_end().rsplit_once(char::is_whitespace)?;
        (left.trim_end() == nickname).then(|| trust.to_owned())
    })
}

#[test]
fn trust_refuses_to_mutate_existing_external_alias_for_same_ca() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path().join("nssdb");
    let ca_dir = tmp.path().join("ca");
    fs::create_dir_all(&db).unwrap();
    fs::create_dir_all(&ca_dir).unwrap();
    generate_ca(&ca_dir, CA_NICKNAME_PREFIX).unwrap();
    let ca_pem = ca_dir.join("ca.pem");
    let server_crt = ca_dir.join("server.crt");
    let der = read_ca_der(&ca_pem).unwrap();
    let nick = ca_nickname(&der);
    let bin = require_certutil().unwrap();

    let (ok, _, err) = run_certutil(&bin, &db, &["-N", "--empty-password"], None).unwrap();
    assert!(ok, "init db failed: {err}");
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", "Manual CA", "-t", ",,"],
        Some(&ca_pem),
    )
    .unwrap();
    assert!(ok, "import Manual CA failed: {err}");
    let (ok, _, err) = run_certutil(
        &bin,
        &db,
        &["-A", "-f", "/dev/null", "-n", "ReviewLeaf", "-t", ",,"],
        Some(&server_crt),
    )
    .unwrap();
    assert!(ok, "import ReviewLeaf failed: {err}");
    assert_eq!(
        trust_flags_for(&bin, &db, "Manual CA").as_deref(),
        Some(",,")
    );
    assert!(
        !run_certutil(&bin, &db, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );

    let err = trust_ca_in(&db, &ca_pem).unwrap_err();
    assert!(
        format!("{err:#}").contains("Manual CA"),
        "expected error naming existing alias Manual CA: {err:#}"
    );
    assert!(!ca_trusted_in(&db, &ca_pem));
    assert!(matches!(lookup_cert(&bin, &db, &nick), Lookup::NotFound));
    assert_eq!(
        trust_flags_for(&bin, &db, "Manual CA").as_deref(),
        Some(",,"),
        "Manual CA trust flags must remain unchanged"
    );
    assert!(!cert_has_ssl_ca_trust(&bin, &db, "Manual CA"));
    assert!(
        !run_certutil(&bin, &db, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0,
        "ReviewLeaf must still be rejected after refused trust"
    );
}

#[test]
fn untrust_ca_cleans_both_legacy_and_xdg_dbs_after_precedence_shift() {
    const CHILD_ENV: &str = "CLAUDE_LOCAL_TEST_NSS_DUAL_DB";
    const TEST: &str = "backend::linux::nss::tests::untrust_ca_cleans_both_legacy_and_xdg_dbs_after_precedence_shift";
    if !require_test_certutil() {
        return;
    }
    if std::env::var_os(CHILD_ENV).is_none() {
        let sandbox_home = crate::test_sandbox::root()
            .expect("test sandbox active")
            .join(format!("nss-dual-db-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&sandbox_home).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env("HOME", &sandbox_home)
            .env_remove("XDG_DATA_HOME")
            .output()
            .unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "child test failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
        return;
    }

    let sandbox = crate::test_sandbox::root().expect("test sandbox active");
    let dirs = crate::user_dirs::BaseDirs::new().unwrap();
    assert!(dirs.home_dir().starts_with(sandbox));
    let legacy = dirs.home_dir().join(".pki").join("nssdb");
    let xdg = dirs.data_dir().join("pki").join("nssdb");
    fs::create_dir_all(&xdg).unwrap();
    assert!(!legacy.exists());
    assert_eq!(nss_db_dir().unwrap(), xdg);

    let tmp = tempfile::tempdir().unwrap();
    let ca_dir = tmp.path().join("ca");
    fs::create_dir_all(&ca_dir).unwrap();
    generate_ca(&ca_dir, CA_NICKNAME_PREFIX).unwrap();
    let ca_pem = ca_dir.join("ca.pem");
    let server_crt = ca_dir.join("server.crt");
    let der = read_ca_der(&ca_pem).unwrap();
    let nick = ca_nickname(&der);
    let bin = require_certutil().unwrap();

    // Start with only XDG DB: trust_ca writes to XDG and ReviewLeaf verifies in XDG.
    trust_ca(&ca_pem).unwrap();
    assert!(ca_trusted(&ca_pem));
    assert!(xdg.join("cert9.db").is_file());
    let (ok, _, err) = run_certutil(
        &bin,
        &xdg,
        &["-A", "-f", "/dev/null", "-n", "ReviewLeaf", "-t", ",,"],
        Some(&server_crt),
    )
    .unwrap();
    assert!(ok, "import ReviewLeaf into XDG failed: {err}");
    assert!(
        run_certutil(&bin, &xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );

    // Create $HOME/.pki/nssdb: precedence shifts to legacy; trust_ca writes to legacy and ReviewLeaf verifies there too.
    fs::create_dir_all(&legacy).unwrap();
    assert_eq!(nss_db_dir().unwrap(), legacy);
    assert!(!ca_trusted(&ca_pem));
    trust_ca(&ca_pem).unwrap();
    assert!(ca_trusted(&ca_pem));
    assert!(legacy.join("cert9.db").is_file());
    let (ok, _, err) = run_certutil(
        &bin,
        &legacy,
        &["-A", "-f", "/dev/null", "-n", "ReviewLeaf", "-t", ",,"],
        Some(&server_crt),
    )
    .unwrap();
    assert!(ok, "import ReviewLeaf into legacy failed: {err}");
    assert!(
        run_certutil(&bin, &legacy, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );

    // Single untrust_ca removes our CA from BOTH legacy and XDG DBs, invalidating ReviewLeaf in BOTH.
    untrust_ca(&ca_pem).unwrap();
    assert!(!ca_trusted(&ca_pem));
    assert!(matches!(
        lookup_cert(&bin, &legacy, &nick),
        Lookup::NotFound
    ));
    assert!(matches!(lookup_cert(&bin, &xdg, &nick), Lookup::NotFound));
    assert!(
        !run_certutil(&bin, &legacy, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );
    assert!(
        !run_certutil(&bin, &xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );
}

#[test]
fn ca_trust_state_detects_secondary_xdg_db_when_legacy_dir_is_empty() {
    const CHILD_ENV: &str = "CLAUDE_LOCAL_TEST_NSS_TRUST_STATE";
    const TEST: &str = "backend::linux::nss::tests::ca_trust_state_detects_secondary_xdg_db_when_legacy_dir_is_empty";
    if !require_test_certutil() {
        return;
    }
    if std::env::var_os(CHILD_ENV).is_none() {
        let sandbox_home = crate::test_sandbox::root()
            .expect("test sandbox active")
            .join(format!("nss-trust-state-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&sandbox_home).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env("HOME", &sandbox_home)
            .env_remove("XDG_DATA_HOME")
            .output()
            .unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "child test failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
        return;
    }

    let dirs = crate::user_dirs::BaseDirs::new().unwrap();
    let legacy = dirs.home_dir().join(".pki").join("nssdb");
    let xdg = dirs.data_dir().join("pki").join("nssdb");
    fs::create_dir_all(&xdg).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let (ca_pem, _) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);

    assert_eq!(
        ca_trust_state(&ca_pem),
        CaTrustState {
            trusted: false,
            revocable: false,
        }
    );

    trust_ca(&ca_pem).unwrap();
    assert!(xdg.join("cert9.db").is_file());
    assert_eq!(
        ca_trust_state(&ca_pem),
        CaTrustState {
            trusted: true,
            revocable: true,
        }
    );

    // Create empty $HOME/.pki/nssdb: active DB shifts to legacy (untrusted), while XDG still trusts.
    fs::create_dir_all(&legacy).unwrap();
    assert_eq!(nss_db_dir().unwrap(), legacy);
    assert_eq!(
        ca_trust_state(&ca_pem),
        CaTrustState {
            trusted: false,
            revocable: true,
        }
    );

    untrust_ca(&ca_pem).unwrap();
    assert_eq!(
        ca_trust_state(&ca_pem),
        CaTrustState {
            trusted: false,
            revocable: false,
        }
    );
}

#[test]
fn untrust_ca_cleans_xdg_db_even_when_legacy_db_is_unreadable_and_returns_error() {
    const CHILD_ENV: &str = "CLAUDE_LOCAL_TEST_NSS_UNTRUST_BEST_EFFORT";
    const TEST: &str = "backend::linux::nss::tests::untrust_ca_cleans_xdg_db_even_when_legacy_db_is_unreadable_and_returns_error";
    if !require_test_certutil() {
        return;
    }
    if std::env::var_os(CHILD_ENV).is_none() {
        let sandbox_home = crate::test_sandbox::root()
            .expect("test sandbox active")
            .join(format!("nss-untrust-best-effort-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&sandbox_home).unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env("HOME", &sandbox_home)
            .env_remove("XDG_DATA_HOME")
            .output()
            .unwrap();
        let _ = fs::remove_dir_all(&sandbox_home);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "child test failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
        );
        return;
    }

    let dirs = crate::user_dirs::BaseDirs::new().unwrap();
    let legacy = dirs.home_dir().join(".pki").join("nssdb");
    let xdg = dirs.data_dir().join("pki").join("nssdb");
    fs::create_dir_all(&xdg).unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let ca_dir = tmp.path().join("ca");
    fs::create_dir_all(&ca_dir).unwrap();
    generate_ca(&ca_dir, CA_NICKNAME_PREFIX).unwrap();
    let ca_pem = ca_dir.join("ca.pem");
    let server_crt = ca_dir.join("server.crt");
    let der = read_ca_der(&ca_pem).unwrap();
    let nick = ca_nickname(&der);
    let bin = require_certutil().unwrap();

    // Trust in existing XDG first, then create legacy and trust in legacy too.
    fs::create_dir_all(&xdg).unwrap();
    trust_ca(&ca_pem).unwrap();
    let (ok, _, err) = run_certutil(
        &bin,
        &xdg,
        &["-A", "-f", "/dev/null", "-n", "ReviewLeaf", "-t", ",,"],
        Some(&server_crt),
    )
    .unwrap();
    assert!(ok, "import leaf into XDG failed: {err}");
    assert!(
        run_certutil(&bin, &xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
            .unwrap()
            .0
    );

    fs::create_dir_all(&legacy).unwrap();
    trust_ca(&ca_pem).unwrap();
    assert!(ca_trusted_in(&legacy, &ca_pem));
    assert!(ca_trusted_in(&xdg, &ca_pem));

    // Break DB #1 (legacy) so untrust_ca_in(&legacy) fails; untrust_ca must still clean DB #2 (XDG) and return Err.
    let legacy_cert9 = legacy.join("cert9.db");
    let orig_mode = fs::metadata(&legacy_cert9).unwrap().permissions().mode();
    fs::set_permissions(&legacy_cert9, fs::Permissions::from_mode(0o000)).unwrap();
    let unreadable = fs::File::open(&legacy_cert9).is_err();
    let result = untrust_ca(&ca_pem);
    fs::set_permissions(&legacy_cert9, fs::Permissions::from_mode(orig_mode)).unwrap();

    if unreadable {
        assert!(result.is_err(), "untrust_ca must surface legacy DB error");
        assert!(
            !ca_trusted_in(&xdg, &ca_pem),
            "secondary XDG DB must still be cleaned even when legacy DB failed"
        );
        assert!(matches!(lookup_cert(&bin, &xdg, &nick), Lookup::NotFound));
        assert!(
            !run_certutil(&bin, &xdg, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
                .unwrap()
                .0
        );
        assert!(
            ca_trusted_in(&legacy, &ca_pem),
            "legacy DB remains trusted until retried after fixing permissions"
        );

        // Retry once legacy is readable: succeeds cleanly.
        untrust_ca(&ca_pem).unwrap();
    } else {
        result.unwrap();
    }
    assert_eq!(ca_trust_state(&ca_pem), CaTrustState::default());
}

#[test]
fn find_alias_for_der_propagates_lookup_failure() {
    let tmp = tempfile::tempdir().unwrap();
    let fake_certutil = tmp.path().join("fake-certutil");
    // Write via a short-lived shell so this test process never holds an open write fd on
    // fake_certutil while sibling test threads fork() (avoids Linux ETXTBSY / os error 26).
    let status = Command::new("/bin/sh")
        .args([
            "-c",
            "printf '%s' \"$2\" > \"$1\" && chmod 700 \"$1\"",
            "sh",
            fake_certutil.to_str().unwrap(),
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = \"-n\" ]; then\n    echo 'certutil: SEC_ERROR_BAD_DATABASE: bad database' >&2\n    exit 255\n  fi\ndone\nprintf 'Existing Root                                                C,,\\n'\n",
        ])
        .status()
        .unwrap();
    assert!(status.success());

    let err =
        find_alias_for_der(&fake_certutil, tmp.path(), b"expected-der", "own-nick").unwrap_err();
    let text = format!("{err:#}");
    assert!(
        text.contains("查询 NSS 证书库失败") && text.contains("SEC_ERROR_BAD_DATABASE"),
        "expected propagated lookup failure, got: {text}"
    );
}

#[test]
fn external_renewals_under_one_nickname_both_keep_their_trust() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path();
    let bin = require_certutil().unwrap();
    assert!(
        run_certutil(&bin, db, &["-N", "--empty-password"], None)
            .unwrap()
            .0
    );
    let alias = "Enterprise Root Renewal";
    let certs =
        ["first.pem", "second.pem"].map(|file| generate_test_ca(db, file, "Enterprise Root"));
    for (pem, _) in &certs {
        assert!(
            run_certutil(&bin, db, &["-A", "-n", alias, "-t", ",,"], Some(pem))
                .unwrap()
                .0
        );
    }
    let list = || run_certutil(&bin, db, &["-L"], None).unwrap().1;
    let before = list();
    assert_eq!(
        String::from_utf8_lossy(&before)
            .lines()
            .filter(|line| parse_certutil_list_nickname(line) == Some(alias))
            .count(),
        2
    );
    for (pem, der) in &certs {
        assert_eq!(
            find_alias_for_der(&bin, db, der, &ca_nickname(der))
                .unwrap()
                .as_deref(),
            Some(alias)
        );
        assert!(format!("{:#}", trust_ca_in(db, pem).unwrap_err()).contains(alias));
    }
    assert_eq!(list(), before);
}

#[test]
fn certutil_listing_larger_than_a_pipe_is_read_to_the_end() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let db = tmp.path();
    let bin = require_certutil().unwrap();
    assert!(
        run_certutil(&bin, db, &["-N", "--empty-password"], None)
            .unwrap()
            .0
    );
    let mut batch = String::new();
    for n in 0..1024 {
        let name = format!("Enterprise-{n:04}");
        let file = format!("{name}.pem");
        generate_test_ca(db, &file, &name);
        batch.push_str(&format!("-A -n {name} -t ,, -i {file}\n"));
    }
    fs::write(db.join("imports"), batch).unwrap();
    let imported = Command::new(&bin)
        .current_dir(db)
        .args(["-d", "sql:.", "-B", "-i", "imports"])
        .output()
        .unwrap();
    assert!(imported.status.success(), "{imported:?}");
    let native = Command::new(&bin)
        .args(["-d", &format!("sql:{}", db.display()), "-L"])
        .env("LC_ALL", "C")
        .output()
        .unwrap();
    assert!(native.status.success() && native.stdout.len() > 64 * 1024);
    let (ok, out, err) = run_certutil(&bin, db, &["-L"], None).unwrap();
    assert!(ok, "{err}");
    assert_eq!(out, native.stdout);
    let rows = std::str::from_utf8(&out).unwrap().lines().filter_map(parse_certutil_list_nickname);
    assert_eq!(rows.filter(|nick| nick.starts_with("Enterprise-")).count(), 1024);
}

#[test]
fn unusable_explicit_ca_bundle_keeps_previous_file() {
    let tmp = tempfile::tempdir().unwrap();
    let (pem, _) = generate_test_ca(tmp.path(), "local.pem", "Local");
    let file = tmp.path().join("enterprise.pem");
    let output = tmp.path().join("ca-system-bundle.pem");
    fs::write(&output, b"previous").unwrap();
    let env = [("SSL_CERT_FILE".into(), file.display().to_string())];
    for contents in [None, Some(b" \n".as_slice())] {
        if let Some(bytes) = contents {
            fs::write(&file, bytes).unwrap();
        }
        let err = desktop_ca_bundles(tmp.path(), &pem, &env).unwrap_err();
        assert!(format!("{err:#}").contains("enterprise.pem"));
        assert_eq!(fs::read(&output).unwrap(), b"previous");
    }
}

#[test]
fn certutil_probe_drains_stderr_and_reports_output_limit_and_timeout() {
    let probe = |script: &str, timeout| {
        crate::backend::probe_output(Command::new("sh").args(["-c", script]), timeout, true)
    };
    let (ok, stdout, stderr) =
        probe("head -c 196608 /dev/zero >&2; printf ok", CERTUTIL_TIMEOUT).unwrap();
    assert!(ok && stdout == b"ok" && stderr.len() == 196608);
    let err = probe("exec head -c 16777217 /dev/zero", CERTUTIL_TIMEOUT).unwrap_err();
    assert!(format!("{err:#}").contains("16 MiB"));
    let err = probe("exec sleep 2", Duration::from_millis(50)).unwrap_err();
    assert!(format!("{err:#}").contains("超时"));
}

fn import_review_leaf(bin: &Path, db: &Path, server_crt: &Path) {
    let (ok, _, err) = run_certutil(
        bin,
        db,
        &["-A", "-f", "/dev/null", "-n", "ReviewLeaf", "-t", ",,"],
        Some(server_crt),
    )
    .unwrap();
    assert!(ok, "import ReviewLeaf into {} failed: {err}", db.display());
}

fn review_leaf_valid(bin: &Path, db: &Path) -> bool {
    run_certutil(bin, db, &["-V", "-u", "V", "-n", "ReviewLeaf"], None)
        .unwrap()
        .0
}

fn assert_db_revoked(bin: &Path, db: &Path, ca_pem: &Path, nick: &str) {
    assert!(!ca_trusted_in(db, ca_pem));
    assert!(matches!(lookup_cert(bin, db, nick), Lookup::NotFound));
    assert!(!review_leaf_valid(bin, db));
}

struct XdgSwitchCtx {
    bin: PathBuf,
    ca_pem: PathBuf,
    server_crt: PathBuf,
    db_a: PathBuf,
    db_b: PathBuf,
    nick: String,
}

fn run_xdg_switch_test(test_fn: &str, on_dir_b: impl FnOnce(&XdgSwitchCtx)) {
    const STEP_ENV: &str = "CLAUDE_LOCAL_TEST_NSS_XDG_STEP";
    if !require_test_certutil() {
        return;
    }
    let sandbox = crate::test_sandbox::root().expect("test sandbox active");
    let Some(step) = std::env::var(STEP_ENV).ok() else {
        let home = sandbox.join(format!("nss-xdg-{}", uuid::Uuid::new_v4()));
        let (ca_dir, dir_a, dir_b) = (home.join("ca"), home.join("xdg-a"), home.join("xdg-b"));
        fs::create_dir_all(&ca_dir).unwrap();
        fs::create_dir_all(dir_a.join("pki/nssdb")).unwrap();
        fs::create_dir_all(dir_b.join("pki/nssdb")).unwrap();
        generate_ca(&ca_dir, CA_NICKNAME_PREFIX).unwrap();
        let test_path = format!("backend::linux::nss::tests::{test_fn}");
        let result = std::panic::catch_unwind(|| {
            for (step, dir) in [("trust_a", &dir_a), ("dir_b", &dir_b)] {
                let out = Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", &test_path, "--nocapture"])
                    .env(STEP_ENV, step)
                    .env("HOME", &home)
                    .env("XDG_DATA_HOME", dir)
                    .output()
                    .unwrap();
                let stdout = String::from_utf8_lossy(&out.stdout);
                let stderr = String::from_utf8_lossy(&out.stderr);
                assert!(
                    out.status.success() && stdout.contains("1 passed"),
                    "child step {step} failed:\nstdout:\n{stdout}\nstderr:\n{stderr}"
                );
            }
        });
        for dir in [&dir_a, &dir_b] {
            let _ = fs::set_permissions(dir.join("pki/nssdb/cert9.db"), fs::Permissions::from_mode(0o600));
        }
        let _ = fs::remove_dir_all(&home);
        if let Err(payload) = result {
            std::panic::resume_unwind(payload);
        }
        return;
    };

    let dirs = crate::user_dirs::BaseDirs::new().unwrap();
    assert!(dirs.home_dir().starts_with(sandbox) && dirs.data_dir().starts_with(sandbox));
    assert!(!dirs.home_dir().join(".pki/nssdb").exists());
    let ca_dir = dirs.home_dir().join("ca");
    let ca_pem = ca_dir.join("ca.pem");
    let ctx = XdgSwitchCtx {
        bin: require_certutil().unwrap(),
        nick: ca_nickname(&read_ca_der(&ca_pem).unwrap()),
        server_crt: ca_dir.join("server.crt"),
        db_a: dirs.home_dir().join("xdg-a/pki/nssdb"),
        db_b: dirs.home_dir().join("xdg-b/pki/nssdb"),
        ca_pem,
    };
    match step.as_str() {
        "trust_a" => {
            assert_eq!(nss_db_dir().unwrap(), ctx.db_a);
            assert_eq!(ca_trust_state(&ctx.ca_pem), CaTrustState::default());
            trust_ca(&ctx.ca_pem).unwrap();
            assert_eq!(
                ca_trust_state(&ctx.ca_pem),
                CaTrustState { trusted: true, revocable: true }
            );
            assert_eq!(
                fs::metadata(trusted_hash_path(&ctx.ca_pem)).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                read_trusted_record(&ctx.ca_pem).unwrap().unwrap().dbs,
                vec![ctx.db_a.clone()]
            );
            import_review_leaf(&ctx.bin, &ctx.db_a, &ctx.server_crt);
            assert!(review_leaf_valid(&ctx.bin, &ctx.db_a));
        }
        "dir_b" => on_dir_b(&ctx),
        other => panic!("unexpected step: {other}"),
    }
}

#[test]
fn untrust_ca_and_trust_state_track_switched_xdg_data_home_dbs() {
    run_xdg_switch_test("untrust_ca_and_trust_state_track_switched_xdg_data_home_dbs", |ctx| {
        assert_eq!(nss_db_dir().unwrap(), ctx.db_b);
        assert!(!ctx.db_b.join("cert9.db").exists());
        assert_eq!(
            ca_trust_state(&ctx.ca_pem),
            CaTrustState { trusted: false, revocable: true }
        );

        trust_ca(&ctx.ca_pem).unwrap();
        assert_eq!(
            ca_trust_state(&ctx.ca_pem),
            CaTrustState { trusted: true, revocable: true }
        );
        // Repeat trust in dirB stays deduplicated and preserves dirA.
        trust_ca(&ctx.ca_pem).unwrap();
        assert_eq!(
            read_trusted_record(&ctx.ca_pem).unwrap().unwrap().dbs,
            vec![ctx.db_a.clone(), ctx.db_b.clone()]
        );
        assert_eq!(
            fs::metadata(trusted_hash_path(&ctx.ca_pem)).unwrap().permissions().mode() & 0o777,
            0o600
        );

        import_review_leaf(&ctx.bin, &ctx.db_b, &ctx.server_crt);
        assert!(review_leaf_valid(&ctx.bin, &ctx.db_b));

        // Untrust from dirB must revoke BOTH dirA and dirB and remove .trusted.sha256.
        untrust_ca(&ctx.ca_pem).unwrap();
        assert_db_revoked(&ctx.bin, &ctx.db_a, &ctx.ca_pem, &ctx.nick);
        assert_db_revoked(&ctx.bin, &ctx.db_b, &ctx.ca_pem, &ctx.nick);
        assert_eq!(ca_trust_state(&ctx.ca_pem), CaTrustState::default());
        assert!(!trusted_hash_path(&ctx.ca_pem).exists());
    });
}

#[test]
fn untrust_ca_fails_closed_when_historical_xdg_db_is_locked_and_retries_cleanly() {
    run_xdg_switch_test(
        "untrust_ca_fails_closed_when_historical_xdg_db_is_locked_and_retries_cleanly",
        |ctx| {
            assert_eq!(nss_db_dir().unwrap(), ctx.db_b);
            trust_ca(&ctx.ca_pem).unwrap();
            import_review_leaf(&ctx.bin, &ctx.db_b, &ctx.server_crt);
            assert!(ca_trusted_in(&ctx.db_a, &ctx.ca_pem) && ca_trusted_in(&ctx.db_b, &ctx.ca_pem));

            // Lock historical dirA cert9.db before calling untrust_ca from dirB.
            let cert9_a = ctx.db_a.join("cert9.db");
            let orig_mode = fs::metadata(&cert9_a).unwrap().permissions().mode();
            fs::set_permissions(&cert9_a, fs::Permissions::from_mode(0o000)).unwrap();
            let unreadable = fs::File::open(&cert9_a).is_err();
            let err = untrust_ca(&ctx.ca_pem);
            fs::set_permissions(&cert9_a, fs::Permissions::from_mode(orig_mode)).unwrap();

            if unreadable {
                assert!(
                    err.is_err(),
                    "untrust_ca must fail closed when historical dirA DB is unreadable"
                );
                // Current dirB was still cleaned, while .trusted.sha256 is preserved with dirA.
                assert_db_revoked(&ctx.bin, &ctx.db_b, &ctx.ca_pem, &ctx.nick);
                assert!(trusted_hash_path(&ctx.ca_pem).is_file());
                assert!(read_trusted_record(&ctx.ca_pem).unwrap().unwrap().dbs.contains(&ctx.db_a));
                assert!(ca_trusted_in(&ctx.db_a, &ctx.ca_pem) && review_leaf_valid(&ctx.bin, &ctx.db_a));
                assert_eq!(
                    ca_trust_state(&ctx.ca_pem),
                    CaTrustState { trusted: false, revocable: true }
                );

                // Once dirA permissions are restored, retry revokes dirA and removes .trusted.sha256.
                untrust_ca(&ctx.ca_pem).unwrap();
            } else {
                err.unwrap();
            }
            assert_db_revoked(&ctx.bin, &ctx.db_a, &ctx.ca_pem, &ctx.nick);
            assert!(!trusted_hash_path(&ctx.ca_pem).exists());
            assert_eq!(ca_trust_state(&ctx.ca_pem), CaTrustState::default());
        },
    );
}

#[test]
fn trusted_record_backwards_compat_and_fail_closed_validation() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let tmp = tempfile::tempdir().unwrap();
    let (ca_pem, der) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);
    let hex = der_sha256_hex(&der);
    let record_path = trusted_hash_path(&ca_pem);

    // Legacy single-line formats (with/without trailing newline, trailing blank lines).
    for legacy in [
        hex.clone(),
        format!("{hex}\n"),
        format!("{hex}\n\n\n"),
    ] {
        fs::write(&record_path, &legacy).unwrap();
        let rec = read_trusted_record(&ca_pem).unwrap().unwrap();
        assert_eq!(rec.hex, hex);
        assert!(rec.dbs.is_empty());
        assert!(trusted_hash_matches(&ca_pem, &der));
    }

    // Multi-line format deduplicates paths, preserves order & spaces, ignores trailing blank lines.
    fs::write(
        &record_path,
        format!("{hex}\n/tmp/dir a /pki/nssdb\n/tmp/dir-b/pki/nssdb\n/tmp/dir a /pki/nssdb\n\n"),
    )
    .unwrap();
    let rec = read_trusted_record(&ca_pem).unwrap().unwrap();
    assert_eq!(rec.hex, hex);
    assert_eq!(
        rec.dbs,
        vec![
            PathBuf::from("/tmp/dir a /pki/nssdb"),
            PathBuf::from("/tmp/dir-b/pki/nssdb"),
        ]
    );

    // Malformed records must fail closed across read, match, state, and untrust.
    let malformed: Vec<Vec<u8>> = vec![
        b"".to_vec(),
        b"\n\n".to_vec(),
        b"not-a-valid-hex\n".to_vec(),
        format!("{hex}\r\n").into_bytes(),
        format!("{hex}\nrelative/pki/nssdb\n").into_bytes(),
        format!("{hex}\n/tmp/dir-a/pki/nssdb\r\n").into_bytes(),
        format!("{hex}\n/tmp/dir-a/pki/nssdb\n\n/tmp/dir-b/pki/nssdb\n").into_bytes(),
        format!("{hex}\n   \n").into_bytes(),
        format!("{hex}\n/tmp/dir-a\0/pki/nssdb\n").into_bytes(),
        [hex.as_bytes(), b"\n/tmp/\xff/pki/nssdb\n"].concat(),
    ];
    for bytes in malformed {
        fs::write(&record_path, &bytes).unwrap();
        assert!(read_trusted_record(&ca_pem).is_err(), "bytes={bytes:?}");
        assert!(!trusted_hash_matches(&ca_pem, &der), "bytes={bytes:?}");
        assert_eq!(ca_trust_state(&ca_pem), CaTrustState::default());
        assert!(untrust_ca(&ca_pem).is_err(), "bytes={bytes:?}");
    }
    fs::remove_file(&record_path).unwrap();

    // Invalid db paths must be rejected cleanly before mutating NSS or writing records.
    if require_test_certutil() {
        for bad_db in [
            Path::new("relative/pki/nssdb"),
            Path::new("/tmp/has\nnewline/pki/nssdb"),
            Path::new("/tmp/has\rcr/pki/nssdb"),
            Path::new("/tmp/has\0nul/pki/nssdb"),
            Path::new(OsStr::from_bytes(b"/tmp/non-utf8-\xff/pki/nssdb")),
        ] {
            assert!(
                trust_ca_in(bad_db, &ca_pem).is_err(),
                "expected invalid db path error for {:?}",
                bad_db
            );
            assert!(!record_path.exists());
        }
    }
}

#[test]
fn desktop_ca_bundles_ignores_inherited_managed_bundle_paths() {
    const MODE_ENV: &str = "CLAUDE_LOCAL_TEST_CA_BUNDLE_ENV_MODE";
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("state");
    let ca_dir = root.join("ca");
    fs::create_dir_all(&ca_dir).unwrap();
    let (ca_pem, _) = generate_test_ca(&ca_dir, "ca.pem", CA_NICKNAME_PREFIX);
    let ssl_target = root.join("ca-system-bundle.pem");
    let node_target = root.join("ca-node-bundle.pem");
    // 预埋含旧根标记的自产合集，模拟从 1p 内嵌终端重启 ClaudeMom 继承的环境变量。
    fs::write(&ssl_target, b"STALE_ROTATED_CA_MARKER\n").unwrap();
    fs::write(&node_target, b"STALE_NODE_BUNDLE_MARKER\n").unwrap();

    match std::env::var(MODE_ENV).ok().as_deref() {
        Some("clean") => {
            let extra_env = vec![
                ("SSL_CERT_FILE".into(), ssl_target.display().to_string()),
                ("NODE_EXTRA_CA_CERTS".into(), ca_pem.display().to_string()),
            ];
            let (ssl, node) = desktop_ca_bundles(&root, &ca_pem, &extra_env).unwrap();
            assert_eq!(ssl, ssl_target);
            assert_eq!(node, ca_pem);
            let ssl_body = fs::read_to_string(&ssl).unwrap();
            assert!(
                !ssl_body.contains("STALE_ROTATED_CA_MARKER"),
                "inherited managed SSL_CERT_FILE must fall back to system CA bundle instead of self-appending"
            );

            let extra_env_node = vec![(
                "NODE_EXTRA_CA_CERTS".into(),
                node_target.display().to_string(),
            )];
            let (_, node2) = desktop_ca_bundles(&root, &ca_pem, &extra_env_node).unwrap();
            assert_eq!(node2, ca_pem);
        }
        Some("mixed") => {
            let mixed = vec![
                ("SSL_CERT_FILE".into(), ssl_target.display().to_string()),
                ("NODE_EXTRA_CA_CERTS".into(), ca_pem.display().to_string()),
            ];
            let (ssl_m, node_m) = desktop_ca_bundles(&root, &ca_pem, &mixed).unwrap();
            assert!(fs::read_to_string(&ssl_m).unwrap().contains("CORP"));
            assert_eq!(node_m, node_target);
            assert!(fs::read_to_string(&node_m).unwrap().contains("CORP"));
        }
        _ => {
            let exe = std::env::current_exe().unwrap();
            let clean = Command::new(&exe)
                .args([
                    "--exact",
                    "backend::linux::nss::tests::desktop_ca_bundles_ignores_inherited_managed_bundle_paths",
                ])
                .env(MODE_ENV, "clean")
                .env_remove("SSL_CERT_FILE")
                .env_remove("NODE_EXTRA_CA_CERTS")
                .output()
                .unwrap();
            assert!(clean.status.success(), "{clean:?}");

            // 混合来源：extra_env 指向托管路径而继承环境指向企业 CA 时，必须保留继承的企业 CA。
            let corp_ca = tmp.path().join("corp-ca.pem");
            fs::write(
                &corp_ca,
                b"-----BEGIN CERTIFICATE-----\nCORP\n-----END CERTIFICATE-----\n",
            )
            .unwrap();
            let mixed = Command::new(&exe)
                .args([
                    "--exact",
                    "backend::linux::nss::tests::desktop_ca_bundles_ignores_inherited_managed_bundle_paths",
                ])
                .env(MODE_ENV, "mixed")
                .env("SSL_CERT_FILE", &corp_ca)
                .env("NODE_EXTRA_CA_CERTS", &corp_ca)
                .output()
                .unwrap();
            assert!(mixed.status.success(), "{mixed:?}");
        }
    }
}

#[test]
fn nss_entry_trusted_rejects_symlink_cert9_db() {
    if !require_test_certutil() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let real_db = tmp.path().join("real-db");
    let link_db = tmp.path().join("link-db");
    fs::create_dir_all(&link_db).unwrap();
    let (ca_pem, _) = generate_test_ca(tmp.path(), "ca.pem", CA_NICKNAME_PREFIX);
    trust_ca_in(&real_db, &ca_pem).unwrap();
    assert!(ca_trusted_in(&real_db, &ca_pem));

    for name in ["cert9.db", "key4.db", "pkcs11.txt"] {
        std::os::unix::fs::symlink(real_db.join(name), link_db.join(name)).unwrap();
    }
    assert!(
        !ca_trusted_in(&link_db, &ca_pem),
        "symlink cert9.db must be rejected consistently by nss_entry_trusted and untrust_ca_in_hex"
    );
    assert!(untrust_ca_in(&link_db, &ca_pem).is_err());
}
