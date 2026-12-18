//! ClaudeMom：将原版 Claude Desktop 接入自配上游。Linux 使用 3p 网关，macOS / Windows 也可使用完整功能模式。

#[cfg_attr(not(target_os = "macos"), allow(unused_imports))]
#[cfg_attr(target_os = "linux", allow(dead_code))]
mod autostart;
mod commands;
mod host;
mod log;
mod market;
#[cfg(not(target_os = "linux"))]
mod takeover;
mod upstreams;

// 沿用 capabilities/default.json 需要 updater 和 process 插件元数据；Linux 运行时无需注册。
#[cfg(target_os = "linux")]
use {tauri_plugin_process as _, tauri_plugin_updater as _};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WindowEvent};

const MAIN_WINDOW: &str = "main";
const TRAY_ID: &str = "claude_mom_tray";
const TRAY_SHOW: &str = "tray_show";
const TRAY_QUIT: &str = "tray_quit";
/// 单实例锁端口（与 Codex++ 的 57319 / 57320 错开）。设置 `CLAUDE_MOM_GUARD_PORT` 可覆盖。
const GUARD_PORT: u16 = 57519;

#[cfg(target_os = "linux")]
mod app_exit {
    //! 拦截关窗和退出请求，在后台恢复 Profile。清理成功后才放行退出，
    //! 出错时显示窗口并允许用户返回或确认仍然退出（保留事务日志），最终 Exit 事件负责兜底。
    use super::*;

    use std::io::{Read, Write};
    use std::net::{Ipv4Addr, TcpListener, TcpStream};
    use std::sync::atomic::{AtomicU8, AtomicU64, Ordering::SeqCst};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    const SHOW_MSG: &[u8] = b"ClaudeMom/show\n";
    const IO_TIMEOUT: Duration = Duration::from_millis(200);

    pub fn notify_primary(port: u16) -> std::io::Result<()> {
        let addr = (Ipv4Addr::LOCALHOST, port).into();
        let mut stream = TcpStream::connect_timeout(&addr, IO_TIMEOUT)?;
        stream.set_write_timeout(Some(IO_TIMEOUT))?;
        stream.write_all(SHOW_MSG)
    }

    fn wants_show(stream: TcpStream) -> std::io::Result<bool> {
        stream.set_read_timeout(Some(IO_TIMEOUT))?;
        let mut packet = Vec::new();
        let mut limited = stream.take(SHOW_MSG.len() as u64 + 1);
        limited.read_to_end(&mut packet)?;
        Ok(packet == SHOW_MSG)
    }

    pub fn listen<R: tauri::Runtime>(app: &tauri::App<R>, guard: TcpListener) {
        let reader = guard.try_clone();
        app.manage(guard);
        let Ok(listener) = reader else { return };
        let handle = app.handle().clone();
        let reader = std::thread::Builder::new().spawn(move || {
            for stream in listener.incoming().flatten() {
                if wants_show(stream).unwrap_or(false) {
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || show_main_window(&app));
                }
            }
        });
        if let Ok(reader) = reader {
            app.manage(ReopenReader(reader));
        }
    }

    struct ReopenReader(JoinHandle<()>);
    // 0 表示空闲；每次关窗分配新序号，过期的查询不能清除后来的请求。
    static SERIAL: AtomicU64 = AtomicU64::new(1);
    static PENDING: AtomicU64 = AtomicU64::new(0);

    fn can_hide(installed: bool, reader: Option<&ReopenReader>) -> bool {
        installed && reader.is_some_and(|reader| !reader.0.is_finished())
    }

    fn begin_probe() -> Option<u64> {
        let ticket = SERIAL.fetch_add(1, SeqCst);
        PENDING
            .compare_exchange(0, ticket, SeqCst, SeqCst)
            .is_ok()
            .then_some(ticket)
    }

    pub fn cancel_probe() {
        PENDING.store(0, SeqCst);
    }

    fn finish_probe(ticket: u64) -> bool {
        PENDING.compare_exchange(ticket, 0, SeqCst, SeqCst).is_ok()
    }

    fn registered_reply(output: &std::process::Output) -> bool {
        output.status.success() && output.stdout.trim_ascii() == b"v b true"
    }

    async fn tray_host_registered() -> bool {
        const WATCHER: &str = "org.kde.StatusNotifierWatcher";
        let mut cmd = tokio::process::Command::new("busctl");
        cmd.args(["--user", "--auto-start=no", "--timeout=750ms", "call"])
            .args([WATCHER, "/StatusNotifierWatcher"])
            .args(["org.freedesktop.DBus.Properties", "Get", "ss"])
            .args([WATCHER, "IsStatusNotifierHostRegistered"])
            .kill_on_drop(true);
        matches!(tokio::time::timeout(Duration::from_secs(1), cmd.output()).await,
            Ok(Ok(output)) if registered_reply(&output))
    }

    pub fn close<R: tauri::Runtime>(
        window: &tauri::WebviewWindow<R>,
        api: &tauri::CloseRequestApi,
    ) {
        if ready() {
            return;
        }
        api.prevent_close();
        if STATE.load(SeqCst) == SHUTTING_DOWN {
            return;
        }
        let app = window.app_handle();
        let reader = app.try_state::<ReopenReader>();
        if !can_hide(app.tray_by_id(TRAY_ID).is_some(), reader.as_deref()) {
            return request(app, 0);
        }
        let Some(ticket) = begin_probe() else { return };
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            let registered = tray_host_registered().await;
            let app = window.app_handle().clone();
            let _ = app.run_on_main_thread(move || {
                if finish_probe(ticket)
                    && STATE.load(SeqCst) == IDLE
                    && !(registered && window.hide().is_ok())
                {
                    request(window.app_handle(), 0);
                }
            });
        });
    }
    pub fn requested<R: tauri::Runtime>(
        app: &tauri::AppHandle<R>,
        api: tauri::ExitRequestApi,
        code: Option<i32>,
    ) {
        if !ready() {
            api.prevent_exit();
            request(app, code.unwrap_or(0));
        }
    }
    pub fn tray<R: tauri::Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
        if let Err(error) = install_tray(app) {
            log::append(
                "app.tray_failed",
                serde_json::json!({ "message": error.to_string() }),
            );
        }
        Ok(())
    }

    const IDLE: u8 = 0;
    const SHUTTING_DOWN: u8 = 1;
    const EXITING: u8 = 2;
    static STATE: AtomicU8 = AtomicU8::new(IDLE);

    pub fn ready() -> bool {
        STATE.load(SeqCst) == EXITING
    }

    fn transition(from: u8, to: u8) -> bool {
        STATE.compare_exchange(from, to, SeqCst, SeqCst).is_ok()
    }

    pub fn request<R: tauri::Runtime>(app: &tauri::AppHandle<R>, code: i32) {
        cancel_probe();
        if !transition(IDLE, SHUTTING_DOWN) {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let result = tauri::async_runtime::spawn_blocking(claude_local::shutdown)
                .await
                .map_err(|error| error.to_string())
                .and_then(|result| result.map_err(|error| format!("{error:#}")));
            match result {
                Ok(()) => {
                    if transition(SHUTTING_DOWN, EXITING) {
                        app.exit(code);
                    }
                }
                Err(error) => {
                    if STATE.load(SeqCst) != SHUTTING_DOWN {
                        return;
                    }
                    let app_for_window = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if STATE.load(SeqCst) == SHUTTING_DOWN {
                            show_main_window(&app_for_window);
                        }
                    });
                    let app_for_dialog = app.clone();
                    app.dialog()
                        .message(format!(
                            "退出前没能恢复 Claude 配置：{error}\n\n恢复记录已保留，下次打开 ClaudeMom 会继续尝试。要直接退出吗？"
                        ))
                        .kind(MessageDialogKind::Error)
                        .buttons(MessageDialogButtons::OkCancelCustom(
                            "仍然退出".into(),
                            "返回".into(),
                        ))
                        .show(move |force_exit| {
                            if force_exit {
                                tauri::async_runtime::spawn(async move {
                                    let _ = tauri::async_runtime::spawn_blocking(
                                        claude_local::release_proxy_on_exit,
                                    )
                                    .await;
                                    STATE.store(EXITING, SeqCst);
                                    app_for_dialog.exit(code);
                                });
                            } else {
                                transition(SHUTTING_DOWN, IDLE);
                            }
                        });
                }
            }
        });
    }

    pub fn finish() {
        if STATE.swap(EXITING, SeqCst) != EXITING {
            claude_local::shutdown_on_exit();
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::process::ExitStatusExt;
        use std::process::{ExitStatus, Output};

        #[test]
        fn busctl_requires_a_successful_typed_true() {
            for (status, reply, registered) in [
                (0, "v b true\n", true),
                (0, "v b false", false),
                (1, "v b true", false),
                (0, "true", false),
                (0, "v b true extra", false),
            ] {
                let output = Output {
                    status: ExitStatus::from_raw(status << 8),
                    stdout: reply.as_bytes().to_vec(),
                    stderr: Vec::new(),
                };
                assert_eq!(registered_reply(&output), registered, "{reply}");
            }
        }

        #[test]
        fn close_probes_coalesce_and_show_or_quit_retires_the_ticket() {
            let first = begin_probe().unwrap();
            assert_eq!(begin_probe(), None);
            cancel_probe();
            assert!(!finish_probe(first));
            let second = begin_probe().unwrap();
            assert!(!finish_probe(first));
            assert!(finish_probe(second));
            assert!(!finish_probe(second));
        }

        #[test]
        fn hiding_requires_both_an_icon_and_a_reopen_reader() {
            assert!(!can_hide(true, None));
            let (stop, wait) = std::sync::mpsc::channel::<()>();
            let reader = ReopenReader(std::thread::spawn(move || {
                let _ = wait.recv();
            }));
            assert!(!can_hide(false, Some(&reader)));
            assert!(can_hide(true, Some(&reader)));
            drop(stop);
            reader.0.join().unwrap();
        }

        #[test]
        fn loopback_guard_accepts_only_the_complete_show_packet() {
            let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
            let addr = listener.local_addr().unwrap();
            let receive = || wants_show(listener.accept().unwrap().0).unwrap();
            notify_primary(addr.port()).unwrap();
            assert!(receive());
            for packet in [
                b"ClaudeMom/".as_slice(),
                b"ClaudeMom/quit\n",
                b"ClaudeMom/show\nx",
            ] {
                TcpStream::connect(addr).unwrap().write_all(packet).unwrap();
                assert!(!receive());
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
mod app_exit {
    //! 收起窗口后继续为 Claude 提供本地代理，托盘菜单负责真正退出。
    use std::sync::atomic::{AtomicBool, Ordering};
    pub static EXITING: AtomicBool = AtomicBool::new(false);

    pub fn close<R: tauri::Runtime>(
        window: &tauri::WebviewWindow<R>,
        api: &tauri::CloseRequestApi,
    ) {
        if !EXITING.load(Ordering::SeqCst) {
            api.prevent_close();
            let _ = window.hide();
        }
    }
    pub fn requested<R: tauri::Runtime>(
        _: &tauri::AppHandle<R>,
        api: tauri::ExitRequestApi,
        code: Option<i32>,
    ) {
        if code.is_none() && !EXITING.load(Ordering::SeqCst) {
            api.prevent_exit();
        }
    }
    pub fn request<R: tauri::Runtime>(app: &tauri::AppHandle<R>, code: i32) {
        EXITING.store(true, Ordering::SeqCst);
        app.exit(code);
    }
    pub fn finish() {
        claude_local::shutdown_on_exit();
        #[cfg(any(target_os = "macos", windows))]
        claude_local::dictation::server::remove_receipt();
    }
    pub(super) use super::install_tray as tray;
}

pub fn run() {
    host::ClaudeMomHost::install();
    log::append(
        "app.start",
        serde_json::json!({ "version": env!("CARGO_PKG_VERSION") }),
    );
    let guard_port = std::env::var("CLAUDE_MOM_GUARD_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(GUARD_PORT);
    let guard = std::net::TcpListener::bind(("127.0.0.1", guard_port));
    let Ok(_guard) = guard else {
        #[cfg(target_os = "linux")]
        if guard.is_err_and(|e| e.kind() == std::io::ErrorKind::AddrInUse) {
            let _ = app_exit::notify_primary(guard_port);
        }
        log::append(
            "app.already_running",
            serde_json::json!({ "port": guard_port }),
        );
        return;
    };
    // 已打开的 macOS / Windows 客户端可在建窗前重连。
    #[cfg(not(target_os = "linux"))]
    resume_attached_proxy();

    let builder = tauri::Builder::default();
    #[cfg(not(target_os = "linux"))]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            #[cfg(target_os = "linux")]
            app_exit::listen(app, _guard);
            app_exit::tray(app)?;
            if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
                #[cfg(not(target_os = "linux"))]
                if std::env::args().any(|arg| arg == autostart::MINIMIZED_ARG) {
                    let _ = window.hide();
                }
                let main_window = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        app_exit::close(&main_window, api);
                    }
                });
            }
            #[cfg(not(target_os = "linux"))]
            takeover::spawn(app.handle().clone(), &app_exit::EXITING);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::claude_mom_platform,
            commands::claude_local_status,
            commands::claude_local_configure_patch,
            commands::claude_local_action,
            commands::claude_mom_open_log_folder,
            commands::claude_local_remote_info,
            commands::claude_local_extensions,
            commands::claude_local_extension_enable,
            commands::claude_local_extension_import,
            commands::claude_local_extension_remove,
            commands::claude_local_extension_config,
            commands::claude_local_extension_open_folder,
            commands::claude_local_extension_market,
            commands::claude_local_extension_install,
            commands::claude_local_extension_open_page,
            commands::claude_mom_load,
            commands::claude_mom_save_profile,
            commands::claude_mom_delete_profile,
            commands::claude_mom_set_active,
            commands::claude_mom_import,
            commands::claude_mom_fetch_models,
            commands::claude_mom_set_voice,
            commands::claude_mom_autostart_status,
            commands::claude_mom_set_autostart,
            commands::dictation_local_model_status,
            commands::download_dictation_local_model,
        ])
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            log::append(
                "app.build_failed",
                serde_json::json!({ "message": error.to_string() }),
            );
            return;
        }
    };
    // 建窗成功后再取得 Linux 网关和 Profile 锁。
    #[cfg(target_os = "linux")]
    resume_attached_proxy();
    app.run(|app_handle, event| match event {
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            app_exit::requested(app_handle, api, code)
        }
        tauri::RunEvent::Exit => {
            app_exit::finish();
            log::append("app.exit", serde_json::json!({}));
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => show_main_window(app_handle),
        _ => {
            let _ = app_handle;
        }
    });
}

fn resume_attached_proxy() {
    // 程序重启后，Claude 可能还挂在旧代理端口上：在原端口把本地服务拉起来，它的重试就能连上。
    std::thread::spawn(|| match claude_local::resume_attached_proxy() {
        Ok(Some(port)) => log::append("claude_local.resumed", serde_json::json!({ "port": port })),
        Ok(None) => {}
        Err(error) => log::append(
            "claude_local.resume_failed",
            serde_json::json!({ "message": format!("{error:#}") }),
        ),
    });
}

fn show_main_window<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    #[cfg(target_os = "linux")]
    app_exit::cancel_probe();
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn install_tray<R: tauri::Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, TRAY_SHOW, "显示 ClaudeMom", true, None::<&str>)?;
    let quit_label = "退出（同时停止本地服务）";
    let quit = MenuItem::with_id(app, TRAY_QUIT, quit_label, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("ClaudeMom")
        .show_menu_on_left_click(!cfg!(windows))
        .on_menu_event(|app, event| match event.id.as_ref() {
            TRAY_SHOW => show_main_window(app),
            TRAY_QUIT => app_exit::request(app, 0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
                && cfg!(windows)
            {
                show_main_window(tray.app_handle());
            }
        });
    // macOS 菜单栏用单色模板图标（系统按深浅色着色）；其它平台用彩色应用图标。
    #[cfg(target_os = "macos")]
    {
        let icon = tauri::include_image!("icons/tray@2x.png");
        builder = builder.icon(icon).icon_as_template(true);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    Ok(())
}

/// 测试不许碰用户的真实目录：main 之前进家目录沙箱（见 `claude_local::test_sandbox`）。
#[cfg(test)]
#[ctor::ctor]
fn enter_test_sandbox() {
    claude_local::test_sandbox::enter();
}
