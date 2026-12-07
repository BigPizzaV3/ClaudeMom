//! Linux 3p / 1p 的精简 Profile 事务引擎：单锁、三阶段（Applying → Active → Restoring）、同目录原子归档。

use crate::backend::{self, ProfileSet, gateway_meta};
use crate::platform::linux::{self, FileLock, Image, Process, current_uid};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, DirBuilder, Metadata, OpenOptions};
use std::io::{self, Read};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const SCHEMA: u64 = 1;
const SCHEMA_V2: u64 = 2;
const CONFIG_FILE: &str = "claude_desktop_config.json";
const DEPLOYMENT_MODE_KEY: &str = "deploymentMode";
const ENTERPRISE_CONFIG_KEY: &str = "enterpriseConfig";
const GATEWAY_API_KEY: &str = "inferenceGatewayApiKey";
const LIBRARY_DIR: &str = "configLibrary";
const LIBRARY_BACKUP_DIR: &str = "configLibrary.claude-local-backup";
const CONFLICT_ARCHIVE_PREFIX: &str = "configLibrary.claude-local-conflict";
const ORPHAN_ARCHIVE_PREFIX: &str = "configLibrary.claude-local-orphan";
const STAGE_DIR: &str = ".claude-local-stage";

/// 遇到不兼容的事务日志版本时返回，调用方不得覆盖该日志。
#[derive(Debug)]
pub(crate) struct UnknownSchema;

impl std::fmt::Display for UnknownSchema {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("不支持的 Profile 事务版本")
    }
}

impl std::error::Error for UnknownSchema {}

/// Profile 事务生命周期阶段：`Applying → Active → Restoring → 日志删除`。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Phase {
    Applying,
    Active,
    Restoring,
}

/// Profile 事务运行模式：`three_p` 写入真实 3p 网关配置，`one_p` 仅在独立隔离目录中运行。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Mode {
    #[default]
    ThreeP,
    OneP,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ConfigSnapshot {
    existed: bool,
    deployment_mode: Option<Value>,
    enterprise_config: Option<Value>,
}

/// 启动新事务的模式专属参数。
#[derive(Clone, Debug)]
pub(crate) enum BeginMode {
    ThreeP { gateway_digest: String },
    OneP { recorded_dir: PathBuf },
}

/// 启动新事务时写入日志的不可变会话参数。
#[derive(Clone, Debug)]
pub(crate) struct BeginParams {
    pub mode: BeginMode,
    pub id: String,
    pub owner: PathBuf,
    pub boot: String,
    pub binary: Image,
    pub port: u16,
    pub client_token: String,
    pub upstream_identity: String,
    pub config_hash: String,
}

/// 持久化在 `transaction.json` 中的单次 Linux 会话事务（schema 1 为 3p，schema 2 支持 1p 隔离模式）。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Transaction {
    schema: u64,
    #[serde(default)]
    pub mode: Mode,
    pub id: String,
    pub owner: PathBuf,
    pub boot: String,
    pub binary: Image,
    pub port: u16,
    pub client_token: String,
    #[serde(default)]
    pub gateway_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recorded_dir: Option<PathBuf>,
    pub upstream_identity: String,
    pub config_hash: String,
    pub phase: Phase,
    pub process: Option<Process>,
    mode_dir: PathBuf,
    three_p_dir: PathBuf,
    one_p_original: ConfigSnapshot,
    three_p_original: ConfigSnapshot,
    had_original_library: bool,
}

impl Transaction {
    pub fn marker(&self) -> String {
        format!("--claude-mom-transaction={}", self.id)
    }

    pub(crate) fn data_dir(&self) -> &Path {
        self.recorded_dir.as_deref().unwrap_or(&self.three_p_dir)
    }
}

struct StorePaths {
    mode_dir: PathBuf,
    three_p_dir: PathBuf,
    store_dir: PathBuf,
}

enum SettleKind<'a> {
    OrphanPreflight,
    TransactionRestore(&'a Transaction),
}

/// 规范化绝对路径，允许末尾目录尚不存在，同时拒绝悬空符号链接。
pub(crate) fn canonical_path(path: &Path) -> Result<PathBuf> {
    ensure!(path.is_absolute(), "路径非绝对路径：{}", path.display());
    match path.canonicalize() {
        Ok(real) => Ok(real),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            ensure!(!path.is_symlink(), "悬空符号链接：{}", path.display());
            let name = path
                .file_name()
                .with_context(|| format!("缺少目录名：{}", path.display()))?;
            let parent = path
                .parent()
                .with_context(|| format!("缺少父目录：{}", path.display()))?;
            Ok(canonical_path(parent)?.join(name))
        }
        Err(err) => Err(err).with_context(|| format!("解析路径失败：{}", path.display())),
    }
}

/// 为本地回环网关生成客户端条目：校验临时 UUID 令牌并移除所有外部凭据脚本字段。
pub(crate) fn gateway_entry_for_client(mut entry: Value, token: &str) -> Result<Value> {
    uuid::Uuid::parse_str(token).context("无效客户端令牌")?;
    let object = entry.as_object_mut().context("网关配置格式错误")?;
    object.retain(|key, _| {
        !key.starts_with("inferenceCredentialHelper") && key != "inferenceCredentialKind"
    });
    object.insert(GATEWAY_API_KEY.into(), json!(token));
    Ok(entry)
}

/// 计算发布到 `configLibrary/{GATEWAY_CONFIG_ID}.json` 的规范字节的 SHA-256 摘要。
pub(crate) fn gateway_entry_digest(entry: &Value) -> Result<String> {
    Ok(sha256_hex(&gateway_entry_bytes(entry)?))
}

fn gateway_entry_bytes(entry: &Value) -> Result<Vec<u8>> {
    let mut entry = entry.clone();
    entry.sort_all_objects();
    Ok(serde_json::to_vec_pretty(&entry)?)
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn resolve_store(set: &ProfileSet) -> Result<StorePaths> {
    let mode_dir = canonical_path(&set.mode)?;
    let three_p_dir = canonical_path(&set.three_p)?;
    ensure!(
        mode_dir != three_p_dir,
        "两个 Profile 指向同一目录：{}",
        mode_dir.display()
    );
    ensure_opt_dir(&mode_dir)?;
    ensure_opt_dir(&three_p_dir)?;

    let home = crate::user_dirs::BaseDirs::new().context("无法定位用户目录")?;
    let mut hasher = Sha256::new();
    hasher.update(mode_dir.as_os_str().as_bytes());
    hasher.update([0]);
    hasher.update(three_p_dir.as_os_str().as_bytes());
    let base = canonical_path(home.home_dir())?.join(".claude-local-profiles");

    Ok(StorePaths {
        mode_dir,
        three_p_dir,
        store_dir: base.join(format!("{:x}", hasher.finalize())),
    })
}

/// 只读检查指定 Profile 组合当前是否存在未完成事务。
pub(crate) fn inspect(set: &ProfileSet) -> Result<Option<Transaction>> {
    let paths = resolve_store(set)?;
    read_journal(
        &paths.store_dir.join("transaction.json"),
        &paths.mode_dir,
        &paths.three_p_dir,
    )
}

#[cfg(test)]
pub(crate) fn journal_path(set: &ProfileSet) -> Result<PathBuf> {
    Ok(resolve_store(set)?.store_dir.join("transaction.json"))
}

/// 单个 Claude Profile 组合的跨进程独占锁与事务操作句柄。
pub(crate) struct ProfileLock {
    #[allow(dead_code)]
    lock: FileLock,
    mode_dir: PathBuf,
    three_p_dir: PathBuf,
    journal_path: PathBuf,
}

impl ProfileLock {
    /// 获取 Profile 组合的非阻塞独占文件锁，并确保私有事务目录权限为 0700。
    pub(crate) fn acquire(set: &ProfileSet) -> Result<Self> {
        let paths = resolve_store(set)?;
        ensure_private_dir(paths.store_dir.parent().context("缺少事务根目录")?)?;
        ensure_private_dir(&paths.store_dir)?;

        let lock_path = paths.store_dir.join("lock");
        let flags = libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(flags)
            .open(&lock_path)
            .with_context(|| format!("打开事务锁失败：{}", lock_path.display()))?;
        ensure!(
            file.metadata()?.is_file(),
            "事务锁非普通文件：{}",
            lock_path.display()
        );
        let lock = FileLock::try_exclusive(file).context("Profile 正由另一管理器使用")?;

        Ok(Self {
            lock,
            mode_dir: paths.mode_dir,
            three_p_dir: paths.three_p_dir,
            journal_path: paths.store_dir.join("transaction.json"),
        })
    }

    /// 在持锁状态下读取当前事务日志。
    pub(crate) fn read(&self) -> Result<Option<Transaction>> {
        read_journal(&self.journal_path, &self.mode_dir, &self.three_p_dir)
    }

    /// 启动前预检：确认无未恢复事务、清理遗留孤儿备份，并校验两个配置文件可读且非软链。
    pub(crate) fn preflight(&self) -> Result<()> {
        ensure!(self.read()?.is_none(), "存在未恢复的 Profile 事务");
        settle_library(&self.three_p_dir, SettleKind::OrphanPreflight)?;
        read_config_json(&self.mode_dir.join(CONFIG_FILE))?;
        read_config_json(&self.three_p_dir.join(CONFIG_FILE))?;
        ensure_opt_dir(&self.three_p_dir.join(LIBRARY_DIR))
    }

    /// 以 `Phase::Applying` 落盘新事务日志（3p 写 schema 1 并采集配置快照，1p 写 schema 2 且不触碰原生目录）。
    pub(crate) fn begin(&self, params: BeginParams) -> Result<Transaction> {
        let (mode, digest) = match &params.mode {
            BeginMode::ThreeP { gateway_digest } => (Mode::ThreeP, gateway_digest.as_str()),
            BeginMode::OneP { .. } => (Mode::OneP, ""),
        };
        validate_tx_fields(
            mode,
            &params.id,
            &params.client_token,
            &params.boot,
            &params.owner,
            params.port,
            digest,
        )?;
        ensure!(self.read()?.is_none(), "存在未恢复的 Profile 事务");

        let (
            schema,
            gateway_digest,
            recorded_dir,
            one_p_original,
            three_p_original,
            had_original_library,
        ) = match params.mode {
            BeginMode::ThreeP { gateway_digest } => {
                for dir in [&self.mode_dir, &self.three_p_dir] {
                    if opt_meta(dir)?.is_none() {
                        fs::create_dir_all(dir)
                            .with_context(|| format!("创建 Profile 目录失败：{}", dir.display()))?;
                        sync_parent(dir)?;
                    }
                }
                let library = self.three_p_dir.join(LIBRARY_DIR);
                let backup = self.three_p_dir.join(LIBRARY_BACKUP_DIR);
                ensure_opt_dir(&library)?;
                ensure!(
                    opt_meta(&backup)?.is_none(),
                    "存在未恢复备份：{}",
                    backup.display()
                );
                (
                    SCHEMA,
                    gateway_digest,
                    None,
                    snapshot_config(&self.mode_dir.join(CONFIG_FILE))?,
                    snapshot_config(&self.three_p_dir.join(CONFIG_FILE))?,
                    opt_meta(&library)?.is_some(),
                )
            }
            BeginMode::OneP { recorded_dir } => {
                ensure_opt_dir(&recorded_dir)?;
                let dir = canonical_path(&recorded_dir)?;
                check_recorded_dir(&dir, &self.mode_dir, &self.three_p_dir)?;
                (
                    SCHEMA_V2,
                    String::new(),
                    Some(dir),
                    ConfigSnapshot::default(),
                    ConfigSnapshot::default(),
                    false,
                )
            }
        };

        let tx = Transaction {
            schema,
            mode,
            id: params.id,
            owner: params.owner,
            boot: params.boot,
            binary: params.binary,
            port: params.port,
            client_token: params.client_token,
            gateway_digest,
            recorded_dir,
            upstream_identity: params.upstream_identity,
            config_hash: params.config_hash,
            phase: Phase::Applying,
            process: None,
            mode_dir: self.mode_dir.clone(),
            three_p_dir: self.three_p_dir.clone(),
            one_p_original,
            three_p_original,
            had_original_library,
        };
        write_json(&self.journal_path, &tx)?;
        Ok(tx)
    }

    /// 备份原有 `configLibrary`、原子发布受管网关配置，并将两个 Profile 切到 `3p` 模式。
    pub(crate) fn apply(&self, tx: &Transaction, entry: &Value) -> Result<()> {
        ensure!(
            tx.mode == Mode::ThreeP,
            "仅 3p 事务允许 apply：{:?}",
            tx.mode
        );
        ensure!(
            tx.phase == Phase::Applying,
            "仅 Applying 允许 apply：{:?}",
            tx.phase
        );
        let entry_bytes = gateway_entry_bytes(entry)?;
        ensure!(
            sha256_hex(&entry_bytes) == tx.gateway_digest,
            "网关配置摘要不一致"
        );

        let library = self.three_p_dir.join(LIBRARY_DIR);
        let backup = self.three_p_dir.join(LIBRARY_BACKUP_DIR);
        remove_path(&self.three_p_dir.join(STAGE_DIR))?;

        if tx.had_original_library && opt_meta(&library)?.is_some() && opt_meta(&backup)?.is_none()
        {
            ensure_opt_dir(&library)?;
            rename_synced(&library, &backup, &self.three_p_dir, "备份原 configLibrary")?;
        }

        if !is_managed_gateway_library(&library, Some(tx))? {
            ensure!(
                opt_meta(&library)?.is_none(),
                "目标 configLibrary 被占用：{}",
                library.display()
            );
            stage_gateway(
                &self.three_p_dir,
                &library,
                &tx.id,
                &tx.gateway_digest,
                &entry_bytes,
            )?;
        }

        for dir in [&self.mode_dir, &self.three_p_dir] {
            let config_path = dir.join(CONFIG_FILE);
            let mut obj = read_config_json(&config_path)?.unwrap_or_default();
            if obj.get(DEPLOYMENT_MODE_KEY) != Some(&json!("3p")) {
                obj.insert(DEPLOYMENT_MODE_KEY.into(), json!("3p"));
                write_json(&config_path, &Value::Object(obj))?;
            }
        }
        Ok(())
    }

    /// 将 `Applying` 事务推进到 `Active` 并持久化受管 Claude Desktop 的进程身份。
    pub(crate) fn mark_active(&self, tx: &mut Transaction, process: Process) -> Result<()> {
        ensure!(
            tx.phase == Phase::Applying,
            "仅 Applying 允许进入 Active：{:?}",
            tx.phase
        );
        tx.process = Some(process);
        tx.phase = Phase::Active;
        write_json(&self.journal_path, tx)
    }

    /// 幂等地将事务标记为 `Restoring`，以便后续恢复中断后可继续收尾。
    pub(crate) fn mark_restoring(&self, tx: &mut Transaction) -> Result<()> {
        if tx.phase != Phase::Restoring {
            tx.phase = Phase::Restoring;
            write_json(&self.journal_path, tx)?;
        }
        Ok(())
    }

    /// 重连前核对运行环境：3p 核对两个 Profile 与受管网关配置，1p 仅核对隔离目录有效且非软链。
    pub(crate) fn verify_gateway(&self, tx: &Transaction) -> Result<()> {
        if tx.mode == Mode::OneP {
            let dir = tx
                .recorded_dir
                .as_deref()
                .context("1p 事务缺少 recorded_dir")?;
            ensure!(
                opt_meta(dir)?.is_some_and(|m| m.is_dir()),
                "1p 数据目录不存在或非目录：{}",
                dir.display()
            );
            let real = canonical_path(dir)?;
            ensure!(real == dir, "1p 数据目录路径已变更：{}", dir.display());
            return check_recorded_dir(&real, &self.mode_dir, &self.three_p_dir);
        }

        for dir in [&self.mode_dir, &self.three_p_dir] {
            let path = dir.join(CONFIG_FILE);
            let is_3p = read_config_json(&path)?
                .is_some_and(|map| map.get(DEPLOYMENT_MODE_KEY) == Some(&json!("3p")));
            ensure!(is_3p, "Profile 模式已变更：{}", path.display());
        }

        let library = self.three_p_dir.join(LIBRARY_DIR);
        let managed = is_managed_gateway_library(&library, Some(tx))?;
        ensure!(managed, "网关配置目录已被修改：{}", library.display());

        Ok(())
    }

    /// 恢复 Profile：3p 恢复配置键并安全回收网关目录，1p 仅标记 `Restoring` 且不触碰原生目录。
    pub(crate) fn restore(&self, tx: &mut Transaction) -> Result<Option<PathBuf>> {
        self.mark_restoring(tx)?;
        if tx.mode == Mode::OneP {
            return Ok(None);
        }
        restore_config(&self.mode_dir.join(CONFIG_FILE), &tx.one_p_original)?;
        restore_config(&self.three_p_dir.join(CONFIG_FILE), &tx.three_p_original)?;
        settle_library(&self.three_p_dir, SettleKind::TransactionRestore(tx))
    }

    /// 在恢复完成后删除事务日志，结束本次事务。
    pub(crate) fn finish(&self, tx: &Transaction) -> Result<()> {
        ensure!(
            tx.phase == Phase::Restoring,
            "仅 Restoring 允许结束事务：{:?}",
            tx.phase
        );
        linux::remove_file_if_exists(&self.journal_path).map(|_| ())
    }
}

fn snapshot_config(path: &Path) -> Result<ConfigSnapshot> {
    let config = read_config_json(path)?;
    let field = |key: &str| config.as_ref().and_then(|map| map.get(key).cloned());
    Ok(ConfigSnapshot {
        existed: config.is_some(),
        deployment_mode: field(DEPLOYMENT_MODE_KEY),
        enterprise_config: field(ENTERPRISE_CONFIG_KEY),
    })
}

fn gateway_meta_for_tx(tx_id: &str, gateway_digest: &str) -> Value {
    let mut meta = gateway_meta();
    meta["transactionId"] = json!(tx_id);
    meta["gatewayDigest"] = json!(gateway_digest);
    meta
}

fn stage_gateway(
    three_p_dir: &Path,
    library: &Path,
    tx_id: &str,
    gateway_digest: &str,
    entry_bytes: &[u8],
) -> Result<()> {
    let stage = three_p_dir.join(STAGE_DIR);
    let meta = gateway_meta_for_tx(tx_id, gateway_digest);
    DirBuilder::new()
        .mode(0o700)
        .create(&stage)
        .with_context(|| format!("创建临时目录失败：{}", stage.display()))?;

    let entry_path = stage.join(format!("{}.json", backend::GATEWAY_CONFIG_ID));
    let result = (|| -> Result<()> {
        write_regular_bytes(&entry_path, entry_bytes)?;
        write_json(&stage.join("_meta.json"), &meta)?;
        linux::sync_dir(&stage)?;
        rename_synced(&stage, library, three_p_dir, "发布网关配置目录")
    })();
    result.inspect_err(|_| {
        let _ = remove_path(&stage);
    })
}

fn is_disjoint(a: &Path, b: &Path) -> bool {
    !a.starts_with(b) && !b.starts_with(a)
}

/// 校验 1p 隔离目录为绝对路径，且与两个原生 Profile 目录严格不相交。
pub(crate) fn check_recorded_dir(dir: &Path, mode_dir: &Path, three_p_dir: &Path) -> Result<()> {
    ensure!(
        dir.is_absolute(),
        "1p 数据目录非绝对路径：{}",
        dir.display()
    );
    ensure!(
        !dir.components()
            .any(|c| matches!(c, std::path::Component::ParentDir | std::path::Component::CurDir))
            && !dir
                .as_os_str()
                .as_encoded_bytes()
                .split(|&b| b == b'/')
                .any(|seg| seg == b"." || seg == b".."),
        "1p 数据目录不能包含相对路径段：{}",
        dir.display()
    );
    ensure!(
        is_disjoint(dir, mode_dir) && is_disjoint(dir, three_p_dir),
        "1p 数据目录不能与原生 Profile 目录重叠：{}",
        dir.display()
    );
    Ok(())
}

fn validate_tx_fields(
    mode: Mode,
    id: &str,
    client_token: &str,
    boot: &str,
    owner: &Path,
    port: u16,
    gateway_digest: &str,
) -> Result<()> {
    uuid::Uuid::parse_str(id).context("事务 ID 无效")?;
    uuid::Uuid::parse_str(client_token).context("客户端令牌无效")?;
    uuid::Uuid::parse_str(boot).context("内核 boot_id 无效")?;
    ensure!(
        owner.is_absolute(),
        "所有者路径非绝对路径：{}",
        owner.display()
    );
    ensure!(port > 0, "网关端口不能为 0");
    if mode == Mode::ThreeP {
        let valid_digest = gateway_digest.len() == 64
            && gateway_digest
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
        ensure!(valid_digest, "网关配置摘要格式无效");
    }
    Ok(())
}

fn read_journal(
    path: &Path,
    expected_mode_dir: &Path,
    expected_three_p_dir: &Path,
) -> Result<Option<Transaction>> {
    let Some(bytes) = read_regular(path)? else {
        return Ok(None);
    };
    let value: Value = serde_json::from_slice(&bytes)
        .with_context(|| format!("事务日志 JSON 无效：{}", path.display()))?;
    if !matches!(value["schema"].as_u64(), Some(SCHEMA | SCHEMA_V2)) {
        return Err(UnknownSchema.into());
    }
    let tx: Transaction = serde_json::from_value(value)
        .with_context(|| format!("事务日志字段无效：{}", path.display()))?;
    match tx.mode {
        Mode::ThreeP => {
            ensure!(
                tx.recorded_dir.is_none(),
                "3p 事务日志不得包含 recorded_dir：{}",
                path.display()
            );
        }
        Mode::OneP => {
            ensure!(
                tx.schema == SCHEMA_V2,
                "事务日志版本 1 仅支持 3p 模式：{}",
                path.display()
            );
            let recorded_dir = tx
                .recorded_dir
                .as_deref()
                .with_context(|| format!("1p 事务日志缺少 recorded_dir：{}", path.display()))?;
            check_recorded_dir(recorded_dir, expected_mode_dir, expected_three_p_dir)?;
        }
    }
    validate_tx_fields(
        tx.mode,
        &tx.id,
        &tx.client_token,
        &tx.boot,
        &tx.owner,
        tx.port,
        &tx.gateway_digest,
    )?;
    ensure!(
        tx.mode_dir == expected_mode_dir && tx.three_p_dir == expected_three_p_dir,
        "事务日志目录不匹配：{}",
        path.display()
    );
    ensure!(
        tx.phase != Phase::Active || tx.process.is_some(),
        "运行中事务缺少进程记录：{}",
        path.display()
    );
    Ok(Some(tx))
}

fn restore_config(path: &Path, original: &ConfigSnapshot) -> Result<()> {
    let Some(bytes) = read_regular(path)? else {
        return Ok(());
    };
    let mut obj: Map<String, Value> = serde_json::from_slice(&bytes).with_context(|| {
        format!(
            "无法解析 Claude 配置（请修复后重试恢复）：{}",
            path.display()
        )
    })?;
    let before = obj.clone();
    if obj.get(DEPLOYMENT_MODE_KEY) == Some(&json!("3p")) {
        obj.remove(DEPLOYMENT_MODE_KEY);
        if let Some(mode) = &original.deployment_mode {
            obj.insert(DEPLOYMENT_MODE_KEY.into(), mode.clone());
        }
    }
    if let Some(enterprise) = &original.enterprise_config {
        obj.entry(ENTERPRISE_CONFIG_KEY)
            .or_insert_with(|| enterprise.clone());
    }

    if obj != before {
        if !original.existed && obj.is_empty() {
            linux::remove_file_if_exists(path)?;
        } else {
            write_json(path, &Value::Object(obj))?;
        }
    }
    Ok(())
}

fn is_v1_seal(key: &str) -> bool {
    let Some(encoded) = key.strip_prefix("__sealed__:v1:") else {
        return false;
    };
    let body = encoded.trim_end_matches('=');
    !body.is_empty()
        && encoded.len().is_multiple_of(4)
        && encoded.len() - body.len() <= 2
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

fn matches_transaction_entry(bytes: &[u8], tx: &Transaction) -> Result<bool> {
    let Ok(mut entry @ Value::Object(_)) = serde_json::from_slice(bytes) else {
        return Ok(false);
    };
    if entry["inferenceGatewayBaseUrl"] != format!("http://127.0.0.1:{}", tx.port) {
        return Ok(false);
    }
    let Some(Value::String(key)) = entry.get_mut(GATEWAY_API_KEY) else {
        return Ok(false);
    };
    if key != &tx.client_token && !is_v1_seal(key) {
        return Ok(false);
    }
    // Desktop 可能已用系统密钥环封存令牌；用日志里的原值核对整个条目的摘要。
    key.clone_from(&tx.client_token);
    Ok(gateway_entry_digest(&entry)? == tx.gateway_digest)
}

/// 持有事务日志时可识别 Desktop 封存的令牌；孤立备份只能核对发布时的原始字节。
fn is_managed_gateway_library(dir: &Path, expected: Option<&Transaction>) -> Result<bool> {
    if !opt_meta(dir)?.is_some_and(|meta| meta.is_dir()) {
        return Ok(false);
    }

    let entry_name = format!("{}.json", backend::GATEWAY_CONFIG_ID);
    let (mut has_entry, mut has_meta) = (false, false);
    for item in fs::read_dir(dir).with_context(|| format!("枚举目录失败：{}", dir.display()))?
    {
        let item = item?;
        if !item.file_type()?.is_file() {
            return Ok(false);
        }
        match item.file_name().to_str() {
            Some(name) if name == entry_name => has_entry = true,
            Some("_meta.json") => has_meta = true,
            _ => return Ok(false),
        }
    }
    if !(has_entry && has_meta) {
        return Ok(false);
    }

    let Some(meta_bytes) = read_regular(&dir.join("_meta.json"))? else {
        return Ok(false);
    };
    let Ok(meta) = serde_json::from_slice::<Value>(&meta_bytes) else {
        return Ok(false);
    };
    let Some(entry_bytes) = read_regular(&dir.join(&entry_name))? else {
        return Ok(false);
    };
    if let Some(tx) = expected {
        return Ok(meta == gateway_meta_for_tx(&tx.id, &tx.gateway_digest)
            && matches_transaction_entry(&entry_bytes, tx)?);
    }

    let actual_digest = sha256_hex(&entry_bytes);
    Ok(meta[backend::GATEWAY_CONFIG_MARKER] == true
        && meta["appliedId"] == backend::GATEWAY_CONFIG_ID
        && meta["gatewayDigest"].as_str() == Some(actual_digest.as_str())
        && meta["transactionId"]
            .as_str()
            .is_some_and(|tx_id| meta == gateway_meta_for_tx(tx_id, &actual_digest)))
}

fn settle_library(three_p_dir: &Path, kind: SettleKind<'_>) -> Result<Option<PathBuf>> {
    let library = three_p_dir.join(LIBRARY_DIR);
    let backup = three_p_dir.join(LIBRARY_BACKUP_DIR);
    let stage = three_p_dir.join(STAGE_DIR);
    let mut dirty = remove_path(&stage)?;

    let expected = match kind {
        SettleKind::OrphanPreflight => None,
        SettleKind::TransactionRestore(tx) => Some(tx),
    };
    if is_managed_gateway_library(&library, expected)? {
        // 先同目录移到暂存路径并落盘再删除，避免删除中途中断留下半残的 configLibrary。
        rename_synced(&library, &stage, three_p_dir, "移开临时网关配置库")?;
        remove_path(&stage)?;
        dirty = true;
    }

    if opt_meta(&backup)?.is_some() {
        ensure_opt_dir(&backup)?;
        if opt_meta(&library)?.is_none() {
            rename_synced(&backup, &library, three_p_dir, "恢复原 configLibrary")?;
            dirty = false;
            if matches!(kind, SettleKind::OrphanPreflight) {
                crate::host::diagnostic(
                    "claude_local.orphan_library_recovered",
                    json!({ "message": format!("已恢复遗留备份：{}", library.display()) }),
                );
            }
        } else {
            let (prefix, event) = match kind {
                SettleKind::OrphanPreflight => (
                    ORPHAN_ARCHIVE_PREFIX,
                    "claude_local.orphan_library_recovered",
                ),
                SettleKind::TransactionRestore(_) => (
                    CONFLICT_ARCHIVE_PREFIX,
                    "claude_local.library_backup_archived",
                ),
            };
            let archived = archive_backup_same_dir(three_p_dir, &backup, prefix)?;
            crate::host::diagnostic(
                event,
                json!({
                    "path": archived,
                    "message": format!("原备份已归档到 {}", archived.display()),
                }),
            );
            return Ok(Some(archived));
        }
    }

    if dirty {
        linux::sync_dir(three_p_dir)?;
    }
    Ok(None)
}

/// 在 `Claude-3p` 同目录内用单次原子 `rename` 归档冲突或遗留备份，避免跨盘复制风险。
fn archive_backup_same_dir(three_p_dir: &Path, backup: &Path, prefix: &str) -> Result<PathBuf> {
    let epoch_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis());
    let mut archived = three_p_dir.join(format!("{prefix}-{epoch_ms}"));
    let mut suffix = 0u64;
    while opt_meta(&archived)?.is_some() {
        suffix += 1;
        archived = three_p_dir.join(format!("{prefix}-{epoch_ms}-{suffix}"));
    }
    rename_synced(backup, &archived, three_p_dir, "归档原备份")?;
    Ok(archived)
}

fn rename_synced(from: &Path, to: &Path, parent: &Path, action: &str) -> Result<()> {
    fs::rename(from, to)
        .with_context(|| format!("{action}失败：{} -> {}", from.display(), to.display()))?;
    linux::sync_dir(parent)
}

fn sync_parent(path: &Path) -> Result<()> {
    let parent = path
        .parent()
        .with_context(|| format!("缺少父目录：{}", path.display()))?;
    linux::sync_dir(parent)
}

fn opt_meta(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn ensure_private_dir(dir: &Path) -> Result<()> {
    match DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => sync_parent(dir)?,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => {
            return Err(err).with_context(|| format!("创建事务目录失败：{}", dir.display()));
        }
    }
    let meta = fs::symlink_metadata(dir)
        .with_context(|| format!("检查事务目录失败：{}", dir.display()))?;
    let valid = meta.is_dir() && meta.uid() == current_uid() && meta.mode() & 0o077 == 0;
    ensure!(valid, "事务目录权限不正确：{}", dir.display());
    Ok(())
}

pub(crate) fn ensure_opt_dir(path: &Path) -> Result<()> {
    ensure!(
        opt_meta(path)?.is_none_or(|m| m.is_dir()),
        "路径不是目录：{}",
        path.display()
    );
    Ok(())
}

fn read_regular(path: &Path) -> Result<Option<Vec<u8>>> {
    let flags = libc::O_NOFOLLOW | libc::O_NONBLOCK;
    match OpenOptions::new().read(true).custom_flags(flags).open(path) {
        Ok(mut file) => {
            ensure!(file.metadata()?.is_file(), "非普通文件：{}", path.display());
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)
                .with_context(|| format!("读取失败：{}", path.display()))?;
            Ok(Some(bytes))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) if err.raw_os_error() == Some(libc::ELOOP) => {
            bail!("不能是符号链接：{}", path.display())
        }
        Err(err) => Err(err).with_context(|| format!("打开失败：{}", path.display())),
    }
}

fn read_config_json(path: &Path) -> Result<Option<Map<String, Value>>> {
    let raw = read_regular(path)?;
    raw.map(|bytes| {
        serde_json::from_slice(&bytes)
            .with_context(|| format!("配置 JSON 无效：{}", path.display()))
    })
    .transpose()
}

fn write_regular_bytes(path: &Path, bytes: &[u8]) -> Result<()> {
    ensure!(
        opt_meta(path)?.is_none_or(|m| m.is_file()),
        "非普通文件：{}",
        path.display()
    );
    crate::fsutil::atomic_write(path, bytes)?;
    sync_parent(path)
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    write_regular_bytes(path, &serde_json::to_vec_pretty(value)?)
}

fn remove_path(path: &Path) -> Result<bool> {
    match opt_meta(path)? {
        Some(meta) if meta.is_dir() => fs::remove_dir_all(path)
            .map(|()| true)
            .with_context(|| format!("删除目录失败：{}", path.display())),
        Some(_) => fs::remove_file(path)
            .map(|()| true)
            .with_context(|| format!("删除文件失败：{}", path.display())),
        None => Ok(false),
    }
}

#[cfg(test)]
#[path = "profile_transaction_tests.rs"]
mod tests;
