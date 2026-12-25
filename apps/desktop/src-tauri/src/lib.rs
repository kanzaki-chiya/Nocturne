//! Nocturne 桌面外壳（ADR-0046）：启停 `nctrn rpc --stdio` 子进程、按行转发
//! stdin/stdout、把子进程退出通知前端；另管面板终端的 pty 进程和面板浏览器的子 webview
//! （ADR-0060）。
//! 所有 Nocturne 语义在前端经 `@nocturne/rpc/client` 处理。

mod agent_browser;
mod artifact_view;
mod backend;
mod browser;
mod browser_fullscreen;
mod browser_policy;
mod browsing_data;
mod computer;
mod editor;
mod file_apps;
mod fonts;
mod images;
mod job;
mod key_diag;
mod lines;
#[cfg(any(target_os = "macos", test))]
mod login_env;
mod main_window;
mod node;
mod notify;
mod plugin_script;
mod sandbox;
mod terminal;
#[cfg(windows)]
mod user_browser;
#[cfg(not(windows))]
#[path = "user_browser_unsupported.rs"]
mod user_browser;
mod workspace;

use backend::{close_backend, AppState};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 页面重载或窗口关闭时每个后台的关闭超时（与 backend_close 相同）。
const SHUTDOWN_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

/// 对捕获的后台并行执行关闭（各自超时后强杀），全部结束才返回。
/// 不在清理线程中重新读取状态，避免旧页面清理关掉新页面后台。
fn close_backends(backends: Vec<Arc<backend::Backend>>) {
    let handles: Vec<_> = backends
        .into_iter()
        .map(|backend| thread::spawn(move || close_backend(&backend, SHUTDOWN_CLOSE_TIMEOUT)))
        .collect();
    for handle in handles {
        let _ = handle.join();
    }
}

/// 开始退出或重启流程：后台线程关终端、关浏览器与 agent 标签、关后台，结束后
/// `app.exit(0)` 或 `app.restart()`。重复触发由调用方以 `shutting_down` 挡掉。
fn begin_shutdown(app: &AppHandle, restart: bool) {
    let app = app.clone();
    thread::spawn(move || {
        let terminals = Arc::clone(app.state::<Arc<terminal::TerminalState>>().inner());
        let closing_terminals = thread::spawn(move || terminals.close_all());
        app.state::<Arc<browser::BrowserState>>().close_all(&app);
        app.state::<Arc<artifact_view::ArtifactViewState>>().close_all(&app);
        // agent 浏览器：先撤绑定（阻断仍在途的 HTTP 调用），再关 webview
        let agents = app.state::<Arc<agent_browser::AgentBrowserState>>();
        agents.revoke_all();
        agents.destroy_all();
        #[cfg(windows)]
        if let Some(browser) = &app.state::<user_browser::commands::UserBrowserHandle>().0 {
            browser.shutdown();
        }
        close_backends(app.state::<Arc<AppState>>().backends_snapshot());
        let _ = closing_terminals.join();
        if restart {
            app.restart();
        } else {
            app.exit(0);
        }
    });
}

/// 关闭请求（ADR-0070 §6）：交给界面决定。界面有待发输入时先弹提醒，再回
/// `app_close`（继续退出）或 `app_close_cancel`（留下）。界面不在或脚本出错时
/// 兜底照常退出，避免关不掉窗口。
fn request_close(app: &AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if state.shutting_down.load(Ordering::SeqCst) {
        return;
    }
    // 已经在等界面确认：重复的关闭请求不再重复弹窗
    if state.close_prompt.swap(true, Ordering::SeqCst) {
        return;
    }
    if app.emit("app-close-requested", ()).is_err() {
        if !state.shutting_down.swap(true, Ordering::SeqCst) {
            begin_shutdown(app, false);
        }
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        // 兜底：界面一直没回话（脚本出错、webview 卡死）就照常退出
        thread::sleep(Duration::from_secs(120));
        let state = app.state::<Arc<AppState>>();
        if state.close_prompt.load(Ordering::SeqCst)
            && !state.shutting_down.swap(true, Ordering::SeqCst)
        {
            begin_shutdown(&app, false);
        }
    });
}

/// 界面确认退出
#[tauri::command]
fn app_close(app: AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    state.close_prompt.store(false, Ordering::SeqCst);
    begin_shutdown(&app, false);
}

/// 界面确认重启（设置 › 浏览器「重启应用」）：走与退出相同的清理，结束后 app.restart()
#[tauri::command]
fn app_restart(app: AppHandle) {
    let state = app.state::<Arc<AppState>>();
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    state.close_prompt.store(false, Ordering::SeqCst);
    begin_shutdown(&app, true);
}

/// 界面放弃退出（有待发输入时用户选择留下）
#[tauri::command]
fn app_close_cancel(state: tauri::State<'_, Arc<AppState>>) {
    state.close_prompt.store(false, Ordering::SeqCst);
}

#[cfg(target_os = "macos")]
const QUIT_MENU_ID: &str = "app-quit";

/// macOS 自定义应用菜单（ADR-0110 第 4 节）：替换 Tauri 默认菜单，把 Cmd+Q 接入
/// `request_close`，使待发输入确认不会被 AppKit `terminate:` 绕过。
#[cfg(target_os = "macos")]
fn build_macos_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{
        AboutMetadata, MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder,
        WINDOW_SUBMENU_ID,
    };
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        ..Default::default()
    };
    let quit = MenuItemBuilder::with_id(QUIT_MENU_ID, "退出 Nocturne")
        .accelerator("Cmd+Q")
        .build(app)?;
    let app_menu = SubmenuBuilder::new(app, "Nocturne")
        .item(&PredefinedMenuItem::about(
            app,
            Some("关于 Nocturne"),
            Some(about_metadata),
        )?)
        .item(&PredefinedMenuItem::hide(app, Some("隐藏 Nocturne"))?)
        .item(&PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?)
        .item(&PredefinedMenuItem::show_all(app, Some("全部显示"))?)
        .separator()
        .item(&quit)
        .build()?;
    let edit_menu = SubmenuBuilder::new(app, "编辑")
        .item(&PredefinedMenuItem::undo(app, Some("撤销"))?)
        .item(&PredefinedMenuItem::redo(app, Some("重做"))?)
        .separator()
        .item(&PredefinedMenuItem::cut(app, Some("剪切"))?)
        .item(&PredefinedMenuItem::copy(app, Some("复制"))?)
        .item(&PredefinedMenuItem::paste(app, Some("粘贴"))?)
        .item(&PredefinedMenuItem::select_all(app, Some("全选"))?)
        .build()?;
    let window_menu = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .item(&PredefinedMenuItem::minimize(app, Some("最小化"))?)
        .item(&PredefinedMenuItem::maximize(app, Some("缩放"))?)
        .build()?;
    MenuBuilder::new(app)
        .items(&[&app_menu, &edit_menu, &window_menu])
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 设了 WEBVIEW2_USER_DATA_FOLDER 时它会覆盖每个 WebView2 环境的数据目录，浏览器就和
    // 主界面共用一个目录（browser_policy::take_user_data_override）。这里还没有别的线程：
    // 读出来删掉，主窗口改在 setup 里显式用这个目录创建
    let webview_data = browser_policy::take_user_data_override();
    let restart_data = webview_data.clone();
    let mut context = tauri::generate_context!();
    // 主窗口统一在 setup 里用 WebviewWindowBuilder 创建，以挂载 on_download（及可选的独立数据目录）。
    let main_window = {
        let windows = &mut context.config_mut().app.windows;
        windows.iter_mut().find(|w| w.label == "main").map(|main| {
            main.create = false;
            main.clone()
        })
    };
    let commands: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
        backend::app_note,
        backend::backend_send,
        backend::backend_close,
        backend::backend_stderr,
        app_close,
        app_restart,
        app_close_cancel,
        backend::node_probe,
        backend::plain_workspace,
        backend::shell_log,
        key_diag::key_diag_push,
        key_diag::key_diag_log,
        images::pick_files,
        workspace::open_skill_directory,
        editor::detect_editors,
        editor::open_in_editor,
        editor::open_with_default,
        file_apps::list_file_apps,
        file_apps::open_file_with_app,
        file_apps::open_file_with_dialog,
        fonts::list_fonts,
        notify::notify_show,
        notify::notify_dismiss,
        terminal::terminal_open,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_close,
        terminal::terminal_read_clipboard,
        terminal::terminal_write_clipboard,
        terminal::terminal_login_shell,
        browser::browser_create,
        browser::browser_navigate,
        browser::browser_layout,
        browser::browser_action,
        browser::browser_capture,
        browser::browser_destroy,
        browser::browser_downloads_set,
        artifact_view::artifact_view_create,
        artifact_view::artifact_view_navigate,
        artifact_view::artifact_view_set_origins,
        artifact_view::artifact_view_layout,
        artifact_view::artifact_view_capture,
        artifact_view::artifact_view_clear_site_cookies,
        artifact_view::artifact_view_destroy,
        browsing_data::browser_data_sizes,
        browsing_data::browser_data_clear,
        agent_browser::agent_browser_watch,
        agent_browser::agent_browser_ui_state,
        agent_browser::agent_browser_presented,
        agent_browser::agent_browser_control,
        agent_browser::agent_browser_dialog,
        agent_browser::agent_browser_set_enabled,
        agent_browser::agent_browser_status,
        computer::computer_set_hotkey,
        user_browser::commands::user_browser_status,
        user_browser::commands::user_browser_consent,
        user_browser::commands::user_browser_set_enabled,
        user_browser::commands::user_browser_site_icon,
    ];
    let builder = tauri::Builder::default()
        .invoke_system(sandbox::main_frame_only_invoke_script())
        .register_uri_scheme_protocol(sandbox::SANDBOX_SCHEME, |_ctx, request| {
            sandbox::handle_request(&request)
        })
        // 不要插件往每个 webview 注入的 alert / confirm 改写（plugin_script.rs）：网页和主界面都用
        // WebView2 自带的脚本对话框
        .plugin(plugin_script::WithoutScript(tauri_plugin_dialog::init()))
        // 不要插件往每个 webview 注入的「_blank 链接交给系统浏览器」脚本：主界面的链接都自己
        // 处理；面板浏览器里它会吞掉 target=_blank 的点击（调 open_url 被 ACL 拒），也不该往
        // 第三方网页里注入东西
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(move |invoke| {
            if invoke.message.command() == "backend_open" {
                backend::handle_backend_open(invoke);
                true
            } else {
                commands(invoke)
            }
        })
        .setup(move |app| {
            let resource_dir = app
                .path()
                .resource_dir()
                .unwrap_or_else(|_| PathBuf::from("."));
            let state = Arc::new(AppState::new(node::strip_verbatim_prefix(resource_dir)));
            #[cfg(windows)]
            state.init_job();
            #[cfg(target_os = "macos")]
            state.init_login_path();
            app.manage(state);
            app.manage(key_diag::KeyDiag::default());
            app.manage(Arc::new(computer::ComputerHotkey::default()));
            // 通知：持有每个会话当前那条 toast（Windows）或中心 delegate（macOS）（ADR-0056、ADR-0110）
            app.manage(notify::NotifyState::default());
            notify::setup(app.handle());
            // 面板终端（ADR-0060 第 4 节）：页面重载、应用退出时全部结束
            app.manage(Arc::new(terminal::TerminalState::default()));
            // 面板浏览器（ADR-0060 第 5 节）：同上，随页面重载、应用退出全部关掉
            app.manage(Arc::new(browser::BrowserState::new(webview_data.clone())));
            // Open Artifact 受限隔离视图（ADR-0125）：同上，随页面重载、应用退出全部关掉
            app.manage(Arc::new(artifact_view::ArtifactViewState::new(
                webview_data.clone(),
            )));
            // 第 5 轮 agent 浏览器：回环 MCP 与 agent 标签，默认关闭；开关落在
            // agent 专用目录的标记文件里，外壳启动时先读它再开服务器，和前端调用顺序无关
            {
                let platform = agent_browser::shell::ShellPlatform::new(
                    app.handle().clone(),
                    webview_data.clone(),
                );
                let enabled_path = app.path().app_local_data_dir().ok().map(|dir| {
                    browser_policy::agent_data_dir(&dir, webview_data.as_deref()).join("enabled")
                });
                let agents = agent_browser::AgentBrowserState::new(platform.clone(), enabled_path);
                platform.bind(Arc::downgrade(&agents));
                app.manage(agents);
            }
            // 用户自己的 Chrome 和 Edge（ADR-0155）：两个都没启用时这里什么都不做
            #[cfg(windows)]
            {
                let resources = app.state::<Arc<AppState>>().resource_dir().to_path_buf();
                app.manage(user_browser::commands::setup(
                    app.handle(),
                    &resources,
                    webview_data.as_deref(),
                ));
            }
            if let Some(config) = &main_window {
                let download_app = app.handle().clone();
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
                    .on_download(move |_webview, event| {
                        browser::on_main_download(&download_app, event)
                    })
                    .initialization_script(workspace::session_paths_script(
                        std::env::var_os("NOCTURNE_HOME"),
                        std::env::home_dir(),
                    ));
                if let Some(dir) = &webview_data {
                    builder = builder.data_directory(dir.clone());
                }
                #[cfg(debug_assertions)]
                {
                    if std::env::var_os("NOCTURNE_OFFSCREEN").is_some() {
                        builder = builder.focused(false).position(-3200.0, -3200.0);
                    }
                    if let Ok(extra) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
                        if !extra.trim().is_empty() {
                            builder = builder.additional_browser_args(&format!(
                                "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {extra}"
                            ));
                        }
                    }
                }
                let window = builder.build()?;
                browser::configure_main_webview(&window);
                main_window::configure_resize(&window);
            }
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                // Tauri 创建初始窗口早于 setup；此时尚无状态，也不可能有后台。
                let Some(state) = webview.try_state::<Arc<AppState>>() else {
                    return;
                };
                // 换代必须在钩子内完成；不能放进可能晚于新页面启动的清理线程。
                let previous = state.begin_page_load();
                if !previous.is_empty() {
                    thread::spawn(move || close_backends(previous));
                }
                // 前端的终端标签随页面一起没了，进程不再有人接管
                if let Some(terminals) = webview.try_state::<Arc<terminal::TerminalState>>() {
                    let terminals = Arc::clone(terminals.inner());
                    thread::spawn(move || terminals.close_all());
                }
                if let Some(browsers) = webview.try_state::<Arc<browser::BrowserState>>() {
                    browsers.close_all(webview.app_handle());
                }
                if let Some(artifacts) = webview.try_state::<Arc<artifact_view::ArtifactViewState>>() {
                    artifacts.close_all(webview.app_handle());
                }
                // agent 标签与绑定随页面代际一起作废：先撤绑定再关 webview
                if let Some(agents) = webview.try_state::<Arc<agent_browser::AgentBrowserState>>() {
                    agent_browser::page_reloaded(agents.inner());
                }
                #[cfg(windows)]
                if let Some(browser) = webview
                    .try_state::<user_browser::commands::UserBrowserHandle>()
                    .and_then(|handle| handle.0.clone())
                {
                    browser.backend_gone();
                }
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let tauri::WindowEvent::Focused(focused) = event {
                    key_diag::shell(
                        window.app_handle(),
                        &format!("WindowEvent::Focused {focused}"),
                    );
                }
                // 网页全屏：窗口切到全屏后尺寸才变，全屏中的子 webview 跟着铺满；Windows 最小化时保持原尺寸
                if let tauri::WindowEvent::Resized(_) = event {
                    if main_window::handle_resized(window) {
                        if let Some(browsers) = window.try_state::<Arc<browser::BrowserState>>() {
                            browsers.window_resized(window.app_handle());
                        }
                        if let Some(artifacts) =
                            window.try_state::<Arc<artifact_view::ArtifactViewState>>()
                        {
                            artifacts.window_resized(window.app_handle());
                        }
                    }
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let state = window.state::<Arc<AppState>>();
                // 已经在退出流程中：不重复执行，等关后台线程收尾
                if state.shutting_down.load(Ordering::SeqCst) {
                    return;
                }
                // ADR-0070 §6：先交给界面确认（有待发输入时提醒），界面回
                // app_close 继续退出，或 app_close_cancel 留下
                request_close(window.app_handle());
            }
        });
    #[cfg(target_os = "macos")]
    let builder = builder
        .menu(build_macos_menu)
        .on_menu_event(|app, event| {
            if event.id() == QUIT_MENU_ID {
                request_close(app);
            }
        });
    builder
        .build(context)
        .expect("error while building tauri application")
        .run(move |app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(browsers) = app.try_state::<Arc<browser::BrowserState>>() {
                    browsers.cleanup_own_staging(app);
                }
            }
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                // 「重启应用」（host.relaunch）：tauri 放行退出后用本进程的环境再起一个。
                // 启动时删掉的数据目录要交还，否则新进程落到默认目录（隔离环境下就是
                // 真实的应用数据）；也不弹关闭确认
                if code == Some(tauri::RESTART_EXIT_CODE) {
                    if let Some(dir) = &restart_data {
                        browser_policy::restore_user_data_override(dir);
                    }
                    return;
                }
                let state = app.state::<Arc<AppState>>();
                if state.shutting_down.load(Ordering::SeqCst) {
                    // begin_shutdown 已经发过 app.exit：放行本次退出
                    return;
                }
                api.prevent_exit();
                request_close(app);
            }
        });
}
