//! Linux 官方客户端发现、ASAR 版本、POSIX 文件锁、/proc 进程扫描与 pidfd 生命周期控制。

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::ffi::OsStr;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MAX_ASAR_HEADER: u64 = 32 * 1024 * 1024;
const MAX_PACKAGE_JSON: u64 = 1024 * 1024;

/// 本机官方 Claude Desktop 的安装布局与二进制身份。
pub(crate) struct Install {
    pub install_dir: PathBuf,
    pub launcher: PathBuf,
    pub binary: Image,
    pub resources: PathBuf,
}

/// 查找官方 Claude Desktop 安装目录与启动入口，允许通过环境变量覆盖。
pub(crate) fn discover() -> Result<Install> {
    let override_dir = std::env::var_os("CLAUDE_LOCAL_DESKTOP_DIR").map(PathBuf::from);
    let override_bin = std::env::var_os("CLAUDE_LOCAL_DESKTOP_LAUNCHER").map(PathBuf::from);
    resolve_install(
        override_dir.as_deref(),
        override_bin.as_deref(),
        Path::new("/usr/lib/claude-desktop"),
        Path::new("/usr/bin/claude-desktop"),
    )
}

fn resolve_install(
    override_dir: Option<&Path>,
    override_launcher: Option<&Path>,
    default_dir: &Path,
    default_launcher: &Path,
) -> Result<Install> {
    let install_dir = override_dir.unwrap_or(default_dir);
    ensure!(
        install_dir.is_absolute(),
        "安装目录非绝对路径：{}",
        install_dir.display()
    );

    let (binary_path, binary_meta) = validate_executable(&install_dir.join("claude-desktop"))?;
    let mut magic = [0u8; 4];
    let mut binary_file =
        File::open(&binary_path).with_context(|| format!("打开失败：{}", binary_path.display()))?;
    binary_file
        .read_exact(&mut magic)
        .with_context(|| format!("读取 ELF 失败：{}", binary_path.display()))?;
    ensure!(
        &magic == b"\x7fELF",
        "不是 ELF 可执行文件：{}",
        binary_path.display()
    );

    let resources = install_dir.join("resources");
    let asar_path = resources.join("app.asar");
    ensure!(asar_path.is_file(), "找不到 {}", asar_path.display());

    let uses_default_dir = override_dir.is_none()
        || fs::canonicalize(install_dir).ok() == fs::canonicalize(default_dir).ok();
    let has_default_launcher =
        fs::symlink_metadata(default_launcher).map_or_else(|err| !is_missing_entry(&err), |_| true);
    let chosen_launcher = override_launcher
        .or_else(|| (uses_default_dir && has_default_launcher).then_some(default_launcher));

    let launcher = match chosen_launcher {
        Some(path) => {
            validate_executable(path)?;
            path.to_owned()
        }
        None => binary_path.clone(),
    };

    Ok(Install {
        install_dir: install_dir.to_owned(),
        launcher,
        binary: Image::new(&binary_path, &binary_meta),
        resources,
    })
}

fn validate_executable(path: &Path) -> Result<(PathBuf, Metadata)> {
    ensure!(path.is_absolute(), "启动路径非绝对路径：{}", path.display());
    let resolved = fs::canonicalize(path).with_context(|| format!("找不到 {}", path.display()))?;
    let meta = fs::metadata(&resolved)
        .with_context(|| format!("读取元数据失败：{}", resolved.display()))?;
    ensure!(
        meta.is_file() && meta.mode() & 0o111 != 0,
        "文件不可执行：{}",
        resolved.display()
    );
    Ok((resolved, meta))
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct VersionStamp {
    dev: u64,
    ino: u64,
    len: u64,
    mtime: i64,
    mtime_nsec: i64,
    ctime: i64,
    ctime_nsec: i64,
}

impl VersionStamp {
    fn from_metadata(meta: &Metadata) -> Self {
        Self {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            mtime: meta.mtime(),
            mtime_nsec: meta.mtime_nsec(),
            ctime: meta.ctime(),
            ctime_nsec: meta.ctime_nsec(),
        }
    }
}

struct CachedVersion {
    path: PathBuf,
    stamp: VersionStamp,
    version: String,
}

static VERSION_CACHE: Mutex<Option<CachedVersion>> = Mutex::new(None);

/// 从 `resources/app.asar` 读取 `@ant/desktop` 版本号，并按文件元数据缓存。
pub(crate) fn version(path: &Path) -> Result<String> {
    let mut file = File::open(path).with_context(|| format!("打开失败：{}", path.display()))?;
    let meta = file.metadata()?;
    let stamp = VersionStamp::from_metadata(&meta);

    let mut cache = VERSION_CACHE.lock().unwrap_or_else(|err| err.into_inner());
    if let Some(cached) = cache
        .as_ref()
        .filter(|entry| entry.path == path && entry.stamp == stamp)
    {
        return Ok(cached.version.clone());
    }

    let parsed = asar_version(&mut file, meta.len())
        .with_context(|| format!("无法读取版本：{}", path.display()))?;
    *cache = Some(CachedVersion {
        path: path.to_owned(),
        stamp,
        version: parsed.clone(),
    });
    Ok(parsed)
}

fn asar_version(file: &mut (impl Read + Seek), length: u64) -> Result<String> {
    let mut header_bytes = [0u8; 16];
    file.read_exact(&mut header_bytes)?;
    let read_u32 = |offset: usize| {
        u64::from(u32::from_le_bytes(
            header_bytes[offset..offset + 4].try_into().unwrap(),
        ))
    };
    let (outer_size, header_size, payload_size, json_len) =
        (read_u32(0), read_u32(4), read_u32(8), read_u32(12));

    let header_ok = outer_size == 4
        && (8..=MAX_ASAR_HEADER).contains(&header_size)
        && 8 + header_size <= length;
    let frame_ok = payload_size + 4 == header_size && 4 + ((json_len + 3) & !3) == payload_size;
    ensure!(header_ok && frame_ok, "无效的 ASAR 头部格式");

    let mut buffer = vec![0u8; json_len as usize];
    file.read_exact(&mut buffer)?;
    let index: Value = serde_json::from_slice(&buffer)?;

    let pkg_entry = &index["files"]["package.json"];
    let packed =
        pkg_entry.get("link").is_none() && pkg_entry.get("unpacked").is_none_or(|val| val == false);
    ensure!(packed, "ASAR 中的 package.json 必须为普通内嵌文件");

    let offset: u64 = pkg_entry["offset"]
        .as_str()
        .context("ASAR 缺少偏移")?
        .parse()?;
    let size = pkg_entry["size"].as_u64().context("ASAR 缺少大小")?;
    let start = (8 + header_size)
        .checked_add(offset)
        .context("ASAR 偏移溢出")?;
    let fits = size <= MAX_PACKAGE_JSON && start.checked_add(size).is_some_and(|end| end <= length);
    ensure!(fits, "ASAR package.json 越界");

    file.seek(SeekFrom::Start(start))?;
    buffer.resize(size as usize, 0);
    file.read_exact(&mut buffer)?;

    let package: Value = serde_json::from_slice(&buffer)?;
    ensure!(
        package["name"] == "@ant/desktop",
        "ASAR 包名不是 @ant/desktop"
    );
    package["version"]
        .as_str()
        .filter(|val| !val.trim().is_empty())
        .map(str::to_owned)
        .context("ASAR package.json 缺少版本")
}

/// 刷新目录项到磁盘，保证新建、重命名和删除的持久性。
pub(crate) fn sync_dir(path: &Path) -> Result<()> {
    File::open(path)
        .with_context(|| format!("打开目录失败：{}", path.display()))?
        .sync_all()
        .with_context(|| format!("同步目录失败：{}", path.display()))
}

/// 若文件存在则删除并同步父目录；文件不存在时返回 `Ok(false)`。
pub(crate) fn remove_file_if_exists(path: &Path) -> Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => {
            let parent = path
                .parent()
                .with_context(|| format!("缺少父目录：{}", path.display()))?;
            sync_dir(parent)?;
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err).with_context(|| format!("删除文件失败：{}", path.display())),
    }
}

/// 返回当前进程的真实 UID。
pub(crate) fn current_uid() -> u32 {
    // SAFETY: getuid takes no arguments or pointers and always returns the caller's real UID.
    unsafe { libc::getuid() }
}

/// 基于 POSIX `flock` 的跨进程独占文件锁，Drop 时自动释放。
pub(crate) struct FileLock {
    file: File,
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = flock(&self.file, libc::LOCK_UN);
    }
}

impl FileLock {
    pub(crate) fn try_exclusive(file: File) -> io::Result<Self> {
        flock(&file, libc::LOCK_EX | libc::LOCK_NB).map(|()| Self { file })
    }
}

fn flock(file: &File, flags: libc::c_int) -> io::Result<()> {
    // SAFETY: file holds a valid open fd for the syscall duration and only updates its advisory lock.
    let rc = unsafe { libc::flock(file.as_raw_fd(), flags) };
    (rc == 0).then_some(()).ok_or_else(io::Error::last_os_error)
}

/// 可执行文件的路径与 `(dev, ino)` 身份，用于跨升级识别进程镜像。
#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
pub(crate) struct Image {
    pub(crate) path: Vec<u8>,
    dev: u64,
    ino: u64,
}

impl Image {
    pub(crate) fn new(path: &Path, meta: &Metadata) -> Self {
        Self {
            path: path.as_os_str().as_bytes().to_vec(),
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }

    fn same_file(&self, other: &Self) -> bool {
        (self.dev, self.ino) == (other.dev, other.ino)
    }

    #[cfg(test)]
    pub(crate) fn fixture() -> Self {
        Self {
            path: b"/fixture/claude-desktop".to_vec(),
            dev: 1,
            ino: 2,
        }
    }
}

/// 从 `/proc/<pid>` 采集的进程快照，包含防 PID 复用的启动时间与镜像身份。
#[derive(Debug, Clone, Eq, PartialEq, Serialize, Deserialize)]
pub(crate) struct Process {
    pub pid: u32,
    uid: u32,
    boot: String,
    pub start: u64,
    image: Image,
    #[serde(skip)]
    argv: Vec<Vec<u8>>,
}

impl Process {
    pub fn same_identity(&self, other: &Self) -> bool {
        (self.pid, self.uid, self.start) == (other.pid, other.uid, other.start)
            && self.boot == other.boot
            && self.image.same_file(&other.image)
    }

    fn is_subprocess(&self) -> bool {
        arg_tokens(&self.argv, &self.image.path)
            .iter()
            .any(|token| token.starts_with(b"--type="))
    }

    pub fn has_arg(&self, flag: &str) -> bool {
        arg_tokens(&self.argv, &self.image.path).contains(&flag.as_bytes())
    }

    /// 判断是否为目标 Claude Desktop 主进程（含升级替换后带 ` (deleted)` 后缀的镜像）。
    pub fn is_desktop(&self, expected: &Image) -> bool {
        let upgraded =
            self.image.path.strip_suffix(b" (deleted)") == Some(expected.path.as_slice());
        (self.image.same_file(expected) || upgraded) && !self.is_subprocess()
    }

    pub fn is_launch_image(&self, expected: &Image) -> bool {
        self.is_desktop(expected) && self.image.same_file(expected)
    }

    pub(crate) fn is_proxy(&self, script: &Path, marker: &str) -> bool {
        let first_arg = self.argv.get(1).map(Vec::as_slice);
        first_arg == Some(script.as_os_str().as_bytes()) && self.has_arg(marker)
    }

    pub fn display(&self) -> String {
        let args: Vec<_> = self
            .argv
            .iter()
            .map(|a| String::from_utf8_lossy(a))
            .collect();
        format!("{} {}", self.pid, args.join(" "))
    }

    pub(crate) fn user_data_dir(&self) -> Option<&Path> {
        arg_tokens(&self.argv, &self.image.path)
            .into_iter()
            .rev()
            .find_map(user_data_dir_value)
            .filter(|val| !val.is_empty())
            .map(|val| Path::new(OsStr::from_bytes(val)))
    }

    /// 核对显式指定的 Profile，1p 必须带此参数。
    pub fn validate_user_data_dir(&self, expected: &Path, required: bool) -> Result<()> {
        let Some(dir) = self.user_data_dir() else {
            ensure!(
                !required,
                "进程 {} 未显式指定 --user-data-dir（预期 {}）",
                self.pid,
                expected.display()
            );
            return Ok(());
        };
        let matches = dir.is_absolute() && dir.canonicalize().is_ok_and(|p| p == expected);
        ensure!(
            matches,
            "进程 {} 的配置目录 {} 与锁定目录 {} 不一致",
            self.pid,
            dir.display(),
            expected.display()
        );
        Ok(())
    }
}

fn user_data_dir_value(arg: &[u8]) -> Option<&[u8]> {
    arg.strip_prefix(b"--user-data-dir=")
        .or_else(|| arg.strip_prefix(b"-user-data-dir="))
}

fn arg_tokens<'a>(argv: &'a [Vec<u8>], exe: &[u8]) -> Vec<&'a [u8]> {
    if argv.len() > 1 {
        return argv[1..]
            .iter()
            .map(Vec::as_slice)
            .take_while(|arg| *arg != b"--")
            .collect();
    }

    // Chromium/Electron 子进程常把整条命令行覆写成单段 NUL 填充标题。
    let line = argv.first().map(Vec::as_slice).unwrap_or_default();
    let clean_exe = exe.strip_suffix(b" (deleted)").unwrap_or(exe);
    let tail = if !clean_exe.is_empty() && line == clean_exe {
        b"".as_slice()
    } else if let Some(rest) = line
        .strip_prefix(clean_exe)
        .filter(|rest| !clean_exe.is_empty() && rest.starts_with(b" "))
    {
        rest
    } else {
        let pos = line.windows(2).position(|window| window == b" -");
        pos.map_or(b"".as_slice(), |idx| &line[idx + 1..])
    };

    let mut rest = tail.trim_ascii();
    let mut tokens = Vec::new();
    while !rest.is_empty() {
        let end = if user_data_dir_value(rest).is_some() {
            rest.windows(3).position(|w| {
                w.starts_with(b" -") && (w[2] == b'-' || w[2].is_ascii_alphanumeric())
            })
        } else {
            rest.iter().position(u8::is_ascii_whitespace)
        };
        let (token, remaining) = rest.split_at(end.unwrap_or(rest.len()));
        let token = token.trim_ascii_end();
        if token == b"--" {
            break;
        }
        tokens.push(token);
        rest = remaining.trim_ascii_start();
    }
    tokens
}

fn start_time(pid: u32, stat: &[u8]) -> Result<Option<u64>> {
    if stat.is_empty() {
        return Ok(None);
    }
    let close_paren = stat
        .iter()
        .rposition(|&byte| byte == b')')
        .with_context(|| format!("/proc/{pid}/stat 缺少 comm 结束括号"))?;
    let pid_text = std::str::from_utf8(
        stat.split(|&byte| byte == b' ')
            .next()
            .with_context(|| format!("/proc/{pid}/stat 缺少 PID 字段"))?,
    )?;
    ensure!(
        pid_text.parse::<u32>()? == pid,
        "/proc/{pid}/stat PID 不匹配"
    );

    let mut fields = stat[close_paren + 1..]
        .split(u8::is_ascii_whitespace)
        .filter(|field| !field.is_empty());
    let state = fields
        .next()
        .with_context(|| format!("/proc/{pid}/stat 缺少 state 字段"))?;
    if matches!(state, b"Z" | b"X") {
        return Ok(None);
    }

    // `/proc/<pid>/stat` 第 22 字段是 `starttime`；前面已跳过 `)` 及第 3 字段 `state`，
    // 因此 `nth(18)` 跳过第 4..=21 字段并取出第 22 字段。
    let starttime_bytes = fields
        .nth(18)
        .with_context(|| format!("/proc/{pid}/stat 缺少 starttime 字段"))?;
    let starttime = std::str::from_utf8(starttime_bytes)?
        .parse()
        .with_context(|| format!("/proc/{pid}/stat starttime 解析失败"))?;
    Ok(Some(starttime))
}

fn parse_cmdline(bytes: &[u8]) -> Vec<Vec<u8>> {
    let end = bytes.iter().rposition(|&b| b != 0).map_or(0, |idx| idx + 1);
    bytes[..end].split(|&b| b == 0).map(Vec::from).collect()
}

fn is_missing_entry(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::NotFound || err.raw_os_error() == Some(libc::ESRCH)
}

fn ignore_transient_proc_error<T>(result: io::Result<T>) -> Result<Option<T>> {
    match result {
        Ok(val) => Ok(Some(val)),
        Err(err) if is_missing_entry(&err) || err.kind() == io::ErrorKind::PermissionDenied => {
            Ok(None)
        }
        Err(err) => Err(err.into()),
    }
}

/// 绑定到指定 `/proc` 根目录与 UID 的进程查询器。
pub(crate) struct Proc {
    root: PathBuf,
    uid: u32,
    pub boot: String,
}

impl Proc {
    pub fn open() -> Result<Self> {
        Self::at(Path::new("/proc"), current_uid())
    }

    pub(crate) fn at(root: &Path, uid: u32) -> Result<Self> {
        let boot_path = root.join("sys/kernel/random/boot_id");
        let raw = fs::read_to_string(&boot_path)
            .with_context(|| format!("读取失败：{}", boot_path.display()))?;
        let boot = uuid::Uuid::parse_str(raw.trim())?.to_string();
        Ok(Self {
            root: root.to_owned(),
            uid,
            boot,
        })
    }

    /// 读取单个 PID 的进程信息，并在前后两次核对 `starttime` 防止 PID 复用竞态。
    pub fn process(&self, pid: u32) -> Result<Option<Process>> {
        let proc_dir = self.root.join(pid.to_string());
        if ignore_transient_proc_error(fs::metadata(&proc_dir))?
            .is_none_or(|meta| meta.uid() != self.uid)
        {
            return Ok(None);
        }

        let read_file = |name: &str| ignore_transient_proc_error(fs::read(proc_dir.join(name)));
        let start = start_time(pid, &read_file("stat")?.unwrap_or_default())?;
        let raw_cmdline = read_file("cmdline")?.unwrap_or_default();

        let exe_link = proc_dir.join("exe");
        let exe_info = if start.is_some() && !raw_cmdline.is_empty() {
            ignore_transient_proc_error(
                fs::read_link(&exe_link).and_then(|target| Ok((target, fs::metadata(&exe_link)?))),
            )?
        } else {
            None
        };

        let (Some(start), Some((exe_path, exe_meta))) = (start, exe_info) else {
            return Ok(None);
        };
        if start_time(pid, &read_file("stat")?.unwrap_or_default())? != Some(start) {
            return Ok(None);
        }

        Ok(Some(Process {
            pid,
            uid: self.uid,
            boot: self.boot.clone(),
            start,
            image: Image::new(&exe_path, &exe_meta),
            argv: parse_cmdline(&raw_cmdline),
        }))
    }

    pub fn desktops(&self, image: &Image) -> Result<Vec<Process>> {
        self.desktop_and_launcher(&[image], None)
    }

    /// 枚举当前用户下匹配目标镜像或事务启动标记的非子进程。
    pub fn desktop_and_launcher(
        &self,
        images: &[&Image],
        marker: Option<&str>,
    ) -> Result<Vec<Process>> {
        if images.is_empty() {
            return Ok(Vec::new());
        }

        self.matching_processes(|process| {
            (marker.is_some_and(|flag| process.has_arg(flag)) && !process.is_subprocess())
                || images.iter().any(|image| process.is_desktop(image))
        })
    }

    pub(crate) fn matching_processes(
        &self,
        matches_process: impl Fn(&Process) -> bool,
    ) -> Result<Vec<Process>> {
        let mut matches = Vec::new();
        for entry in fs::read_dir(&self.root)
            .with_context(|| format!("枚举失败：{}", self.root.display()))?
        {
            let name = entry?.file_name();
            let Some(pid) = name.to_str().and_then(|text| text.parse::<u32>().ok()) else {
                continue;
            };
            let Some(process) = self.process(pid)? else {
                continue;
            };
            if matches_process(&process) {
                matches.push(process);
            }
        }
        Ok(matches)
    }

    /// 启动前探测当前内核是否支持 `pidfd_open` 与 `pidfd_send_signal`。
    pub fn verify_pidfd_support(&self) -> Result<()> {
        static SUPPORTED: AtomicBool = AtomicBool::new(false);
        if !SUPPORTED.load(Ordering::Relaxed) {
            let fd = pidfd_open_raw(std::process::id())?.context("当前内核无法打开 pidfd")?;
            signal(&fd, 0)?;
            SUPPORTED.store(true, Ordering::Relaxed);
        }
        Ok(())
    }

    /// 为指定进程快照打开 pidfd，并在打开后再次核对身份以消除 PID 复用窗口。
    pub fn pidfd(&self, expected: &Process) -> Result<Option<OwnedFd>> {
        ensure!(
            expected.uid == self.uid && expected.boot == self.boot,
            "进程 {} 身份不匹配当前用户或启动周期",
            expected.pid
        );
        let Some(fd) = pidfd_open_raw(expected.pid)? else {
            return Ok(None);
        };
        let current = self.process(expected.pid)?;
        Ok(current
            .is_some_and(|live| live.same_identity(expected))
            .then_some(fd))
    }
}

fn pidfd_open_raw(pid: u32) -> Result<Option<OwnedFd>> {
    let raw_pid = libc::pid_t::try_from(pid).with_context(|| format!("PID {pid} 超出范围"))?;
    ensure!(raw_pid > 0, "无效 PID：{pid}");

    // SAFETY: raw_pid is validated > 0 and flags is 0; kernel returns a new fd or -1.
    let fd = unsafe {
        libc::syscall(
            libc::SYS_pidfd_open,
            raw_pid as libc::c_long,
            0 as libc::c_long,
        )
    };
    if fd < 0 {
        let err = io::Error::last_os_error();
        return if is_missing_entry(&err) {
            Ok(None)
        } else {
            Err(err).with_context(|| format!("pidfd_open({pid}) 失败"))
        };
    }

    let raw_fd = RawFd::try_from(fd).with_context(|| format!("pidfd({pid}) 超出范围"))?;
    // SAFETY: raw_fd was just returned by SYS_pidfd_open and ownership transfers exclusively to OwnedFd.
    Ok(Some(unsafe { OwnedFd::from_raw_fd(raw_fd) }))
}

/// 向已验证身份的 pidfd 发送信号；进程已退出时视为成功。
pub(crate) fn signal(fd: &OwnedFd, sig: i32) -> Result<()> {
    let (raw_fd, signal_num) = (fd.as_raw_fd() as libc::c_long, sig as libc::c_long);
    let null_info = std::ptr::null::<libc::siginfo_t>();

    // SAFETY: fd is a valid OwnedFd pidfd and null siginfo requests default signal info.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            raw_fd,
            signal_num,
            null_info,
            0 as libc::c_long,
        )
    };
    if rc < 0 {
        let err = io::Error::last_os_error();
        if !is_missing_entry(&err) {
            return Err(err).with_context(|| format!("pidfd_send_signal(sig={sig}) 失败"));
        }
    }
    Ok(())
}

/// 等待 pidfd 对应进程退出；`timeout_ms < 0` 表示阻塞等待直到退出。
pub(crate) fn exited(fd: &OwnedFd, timeout_ms: i32) -> Result<bool> {
    let mut poll_fd = libc::pollfd {
        fd: fd.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    poll_exit(timeout_ms, |timeout| {
        poll_fd.revents = 0;
        // SAFETY: poll_fd points to a valid single pollfd struct for the duration of the call (nfds == 1).
        let rc = unsafe { libc::poll(&mut poll_fd, 1, timeout) };
        (rc >= 0)
            .then_some(poll_fd.revents)
            .ok_or_else(io::Error::last_os_error)
    })
}

fn poll_exit(timeout_ms: i32, mut poll_fn: impl FnMut(i32) -> io::Result<i16>) -> Result<bool> {
    let deadline =
        (timeout_ms >= 0).then(|| Instant::now() + Duration::from_millis(timeout_ms as u64));
    let mut timeout = timeout_ms;
    loop {
        match poll_fn(timeout) {
            Ok(events) => {
                ensure!(
                    events & (libc::POLLERR | libc::POLLNVAL) == 0,
                    "pidfd 监视失败"
                );
                return Ok(events & (libc::POLLIN | libc::POLLHUP) != 0);
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => {
                if let Some(deadline) = deadline {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return Ok(false);
                    }
                    timeout =
                        i32::try_from(remaining.as_nanos().div_ceil(1_000_000)).unwrap_or(i32::MAX);
                }
            }
            Err(err) => return Err(err).context("等待 pidfd 退出失败"),
        }
    }
}

#[cfg(test)]
#[path = "linux_tests.rs"]
mod tests;
