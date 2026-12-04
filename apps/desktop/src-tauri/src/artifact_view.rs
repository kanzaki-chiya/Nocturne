//! Open Artifact 受限隔离编辑器子 WebView（ADR-0125）：
//!
//! 隔离保证：
//! - 子 webview 标签为 `nct-artifact-<id>`（与 `capabilities/main.json` 只匹配的 `main` 错开），
//!   不向作品暴露任何 Tauri IPC 或插件权限；
//! - 顶层导航只放行 daemon 明确声明的精确来源（`browser_policy::allow_artifact_navigation`），
//!   绝不允许加载 `tauri:`、`ipc:`、`asset:`、`nct-sandbox:`、`file:`、devUrl 或任意外部网站；
//! - 独立的数据目录（Windows/Linux 为 `open-artifact`，macOS 为独立 `WKWebsiteDataStore`）；
//! - 编辑器内点击导出走受控下载回调，遵循「设置 › 常规 › 下载」并把状态通知前端。

use crate::backend::CommandError;
use crate::browser::{self, Bounds};
use crate::browser_fullscreen::{Fullscreen, Step};
use crate::browser_policy;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::ipc::Channel;
use tauri::webview::{Cookie, DownloadEvent, NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl};

type CmdResult<T> = Result<T, CommandError>;

const ESCAPE_PATH: &str = "/.nocturne-artifact-view/escape";
const ESCAPE_SCRIPT: &str = r#"
(() => {
    const signal = 'nocturne:artifact-view:escape';
    const close = () => {
        if (!document.fullscreenElement && /^https?:$/.test(location.protocol)) {
            location.assign('/.nocturne-artifact-view/escape');
        }
    };
    if (window === window.top) {
        window.addEventListener('message', (event) => {
            if (event.data === signal && event.source !== window) close();
        });
    }
    window.addEventListener('keydown', (event) => {
        if (!event.isTrusted || event.key !== 'Escape' || event.repeat || event.isComposing || document.fullscreenElement) return;
        setTimeout(() => {
            if (event.defaultPrevented || document.fullscreenElement) return;
            if (window === window.top) close();
            else window.top.postMessage(signal, '*');
        }, 0);
    });
})();
"#;

#[derive(Clone, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ArtifactViewMessage {
    Loading {
        loading: bool,
        #[serde(rename = "thumbnailAllowed", skip_serializing_if = "Option::is_none")]
        thumbnail_allowed: Option<bool>,
    },
    Title {
        title: String,
    },
    Escape,
    #[cfg(windows)]
    Fullscreen {
        on: bool,
    },
    #[cfg(windows)]
    NewTab,
    NewWindow {
        url: String,
    },
    Blocked {
        url: String,
        reason: &'static str,
        message: String,
    },
    Download {
        state: &'static str,
        name: String,
    },
}

struct ArtifactView {
    label: String,
    channel: Channel<ArtifactViewMessage>,
    allowed_origins: Mutex<Vec<String>>,
    document_generation: AtomicU32,
    #[cfg(windows)]
    fullscreen_generation: AtomicU32,
    fullscreen: Mutex<ViewFullscreen<Bounds>>,
}

struct ViewFullscreen<B> {
    page: Fullscreen<B>,
    closing: bool,
}

impl<B: Copy> ViewFullscreen<B> {
    fn new(bounds: Option<B>) -> Self {
        Self {
            page: Fullscreen::new(bounds),
            closing: false,
        }
    }

    fn close(&mut self) -> Step<B> {
        self.closing = true;
        self.page.layout(None)
    }

    #[cfg(windows)]
    fn changed(&mut self, on: bool) -> (Step<B>, bool) {
        let step = self.page.changed(on);
        (step, self.closing && !on)
    }
}

impl ArtifactView {
    fn send(&self, message: ArtifactViewMessage) {
        let _ = self.channel.send(message);
    }
}

#[derive(Default)]
pub struct ArtifactViewState {
    next_id: AtomicU32,
    views: Mutex<HashMap<u32, Arc<ArtifactView>>>,
    data_override: Option<std::path::PathBuf>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn native_error(error: impl std::fmt::Display) -> CommandError {
    CommandError::new("artifact_view_failed", error.to_string())
}

fn normalize_origins(origins: Vec<String>, fallback_target: &Url) -> Vec<String> {
    let mut out: Vec<String> = origins
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    // 若调用方同时传了 embedUrl 与 daemon 声明的 allowedOrigins，不隐式扩充未声明来源；
    // 仅当允许列表为空时也不放行非回环外域（由 allow_artifact_navigation 最终判定）。
    if out.is_empty() {
        let host = fallback_target
            .host_str()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if matches!(host.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
            if let Some(port) = fallback_target.port() {
                out.push(format!("{}://{}:{}", fallback_target.scheme(), host, port));
            }
        }
    }
    out
}

impl ArtifactViewState {
    pub fn new(data_override: Option<std::path::PathBuf>) -> Self {
        Self {
            data_override,
            ..Self::default()
        }
    }

    fn get(&self, id: u32) -> CmdResult<Arc<ArtifactView>> {
        lock(&self.views)
            .get(&id)
            .cloned()
            .ok_or_else(|| CommandError::new("unknown_artifact_view", "作品视图已关闭"))
    }

    fn builder(&self, app: &AppHandle, label: &str) -> CmdResult<WebviewBuilder<tauri::Wry>> {
        let builder = WebviewBuilder::new(
            label,
            WebviewUrl::External("about:blank".parse().map_err(native_error)?),
        );
        #[cfg(target_os = "macos")]
        let builder = {
            let _ = app;
            builder.data_store_identifier(browser_policy::artifact_data_store_id(
                self.data_override.as_deref(),
            ))
        };
        #[cfg(not(target_os = "macos"))]
        let builder = builder.data_directory(browser_policy::artifact_data_dir(
            &app.path().app_local_data_dir().map_err(native_error)?,
            self.data_override.as_deref(),
        ));
        Ok(builder)
    }

    /// 页面重载或应用退出时关闭全部 Open Artifact 子 webview。
    pub fn close_all(&self, app: &AppHandle) {
        let all: Vec<Arc<ArtifactView>> = lock(&self.views).drain().map(|(_, v)| v).collect();
        for view in all {
            close_view(app, &view);
        }
    }

    pub fn window_resized(&self, app: &AppHandle) {
        let views: Vec<_> = lock(&self.views).values().cloned().collect();
        for view in views {
            if matches!(lock(&view.fullscreen).page.resized(), Step::FillWindow) {
                if let Some(webview) = app.get_webview(&view.label) {
                    let _ = browser::fill_window(app, &webview);
                }
            }
        }
    }
}

fn webview_of(app: &AppHandle, view: &ArtifactView) -> CmdResult<tauri::Webview> {
    app.get_webview(&view.label)
        .ok_or_else(|| CommandError::new("unknown_artifact_view", "作品视图已关闭"))
}

fn apply_step(app: &AppHandle, webview: &tauri::Webview, step: Step<Bounds>) -> tauri::Result<()> {
    match step {
        Step::None => Ok(()),
        Step::Apply(Some(bounds)) => {
            webview.set_bounds(bounds.rect())?;
            webview.show()
        }
        Step::Apply(None) => {
            webview.hide()?;
            if let Some(main) = app.get_webview("main") {
                let _ = main.set_focus();
            }
            Ok(())
        }
        Step::FillWindow => browser::fill_window(app, webview),
        Step::ExitPage => {
            #[cfg(windows)]
            browser::exit_fullscreen_page(webview)?;
            Ok(())
        }
    }
}

fn close_view(app: &AppHandle, view: &Arc<ArtifactView>) {
    let Some(webview) = app.get_webview(&view.label) else {
        return;
    };
    if !matches!(lock(&view.fullscreen).close(), Step::ExitPage) {
        browser::close_later(webview);
        return;
    }
    let _ = apply_step(app, &webview, Step::ExitPage);
    // Normally the native exit event closes the view. If the document disappeared before
    // the exit script ran, still restore the host window and release the child webview.
    let app = app.clone();
    let view = Arc::clone(view);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        let main = app.clone();
        let _ = main.run_on_main_thread(move || {
            let active = lock(&view.fullscreen).page.active();
            if active {
                browser::window_fullscreen(&app, false);
                if let Some(webview) = app.get_webview(&view.label) {
                    browser::close_later(webview);
                }
            }
        });
    });
}

#[cfg(windows)]
fn attach_fullscreen(webview: &tauri::Webview, view: Arc<ArtifactView>) -> tauri::Result<()> {
    use webview2_com::AcceleratorKeyPressedEventHandler;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VK_CONTROL, VK_F11, VK_MENU, VK_SHIFT,
    };

    let app = webview.app_handle().clone();
    webview.with_webview(move |platform| {
        let controller = platform.controller();
        // SAFETY: with_webview runs on the UI thread with a live WebView2 controller.
        unsafe {
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            let keys = Arc::clone(&view);
            let key_app = app.clone();
            let _ = controller.add_AcceleratorKeyPressed(
                &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    if !lock(&keys.fullscreen).page.active() {
                        return Ok(());
                    }
                    let mut kind = Default::default();
                    args.KeyEventKind(&mut kind)?;
                    if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
                        return Ok(());
                    }
                    let mut key = 0;
                    args.VirtualKey(&mut key)?;
                    let down = |key| GetKeyState(i32::from(key)) < 0;
                    let new_tab = browser_policy::app_shortcut(
                        key,
                        down(VK_CONTROL),
                        down(VK_SHIFT),
                        down(VK_MENU),
                    ) == Some("t");
                    if key != u32::from(VK_F11) && !new_tab {
                        return Ok(());
                    }
                    args.SetHandled(true)?;
                    let mut status = Default::default();
                    args.PhysicalKeyStatus(&mut status)?;
                    if !status.WasKeyDown.as_bool() {
                        if new_tab {
                            keys.send(ArtifactViewMessage::NewTab);
                        } else {
                            let app = key_app.clone();
                            let label = keys.label.clone();
                            std::thread::spawn(move || {
                                let main = app.clone();
                                let _ = main.run_on_main_thread(move || {
                                    if let Some(webview) = app.get_webview(&label) {
                                        let _ = browser::exit_fullscreen_page(&webview);
                                    }
                                });
                            });
                        }
                    }
                    Ok(())
                })),
                &mut Default::default(),
            );
            let _ = browser::watch_fullscreen(&core, move |on| {
                let app = app.clone();
                let view = Arc::clone(&view);
                let generation = view.fullscreen_generation.fetch_add(1, Ordering::Relaxed) + 1;
                // Like the panel browser, apply changes after wry's queued window transition.
                std::thread::spawn(move || {
                    let main = app.clone();
                    let _ = main.run_on_main_thread(move || {
                        if view.fullscreen_generation.load(Ordering::Relaxed) == generation {
                            fullscreen_changed(&app, &view, on);
                        }
                    });
                });
            });
        }
    })
}

#[cfg(windows)]
fn fullscreen_changed(app: &AppHandle, view: &ArtifactView, on: bool) {
    let Some(webview) = app.get_webview(&view.label) else {
        return;
    };
    let (was, step, close) = {
        let mut state = lock(&view.fullscreen);
        let was = state.page.active();
        let (step, close) = state.changed(on);
        (was, step, close)
    };
    if was != on {
        browser::window_fullscreen(app, on);
        view.send(ArtifactViewMessage::Fullscreen { on });
    }
    if close {
        browser::close_later(webview);
    } else {
        let _ = apply_step(app, &webview, step);
    }
}

fn is_site_sign_in(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && (url.path().starts_with("/auth/") || url.path() == "/link/device")
}

fn is_embedded_sign_in(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && matches!(
            url.path(),
            "/auth/sign-in" | "/auth/owner-key" | "/auth/sign-out"
        )
}

fn opens_site_sign_in_externally(url: &Url) -> bool {
    is_site_sign_in(url) && !is_embedded_sign_in(url)
}

fn blocked_message(url: &Url, blocked: browser_policy::Blocked) -> ArtifactViewMessage {
    ArtifactViewMessage::Blocked {
        url: if is_site_sign_in(url) {
            String::new()
        } else {
            url.to_string()
        },
        reason: blocked.reason(),
        message: blocked.message(),
    }
}

fn title_message(url: &Url, title: String) -> Option<ArtifactViewMessage> {
    (!is_site_sign_in(url)).then_some(ArtifactViewMessage::Title { title })
}

fn can_capture_thumbnail(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && !is_site_sign_in(url)
}

fn open_site_sign_in(app: &AppHandle, url: &Url) {
    use tauri_plugin_opener::OpenerExt;
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

#[tauri::command]
pub async fn artifact_view_create(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    embed_url: String,
    allowed_origins: Vec<String>,
    bounds: Option<Bounds>,
    channel: Channel<ArtifactViewMessage>,
    close_on_escape: bool,
) -> CmdResult<u32> {
    let dev = browser::dev_url_for(&app);
    let target = Url::parse(embed_url.trim())
        .map_err(|_| CommandError::new("artifact_blocked", "作品视图地址无效"))?;
    let origins = normalize_origins(allowed_origins, &target);
    if let Err(blocked) = browser_policy::allow_artifact_navigation(&target, &origins, dev.as_ref())
    {
        return Err(CommandError::new("artifact_blocked", blocked.message()));
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| CommandError::new("artifact_view_failed", "主窗口不存在"))?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let view = Arc::new(ArtifactView {
        label: browser_policy::artifact_label(id),
        channel,
        allowed_origins: Mutex::new(origins),
        document_generation: AtomicU32::new(0),
        #[cfg(windows)]
        fullscreen_generation: AtomicU32::new(0),
        fullscreen: Mutex::new(ViewFullscreen::new(bounds)),
    });

    let nav_view = Arc::clone(&view);
    let new_win_view = Arc::clone(&view);
    let title_view = Arc::clone(&view);
    let load_view = Arc::clone(&view);
    let download_view = Arc::clone(&view);
    let download_app = app.clone();
    let auth_app = app.clone();
    let new_win_dev = dev.clone();
    let new_win_app = app.clone();

    let builder = state.builder(&app, &view.label)?;
    let builder = if close_on_escape {
        builder.initialization_script_for_all_frames(ESCAPE_SCRIPT)
    } else {
        builder
    };
    let builder = builder
        .on_navigation(move |url| {
            let allowed = browser_policy::allow_artifact_navigation(
                url,
                &lock(&nav_view.allowed_origins),
                dev.as_ref(),
            );
            match allowed {
                Ok(()) if opens_site_sign_in_externally(url) => {
                    open_site_sign_in(&auth_app, url);
                    nav_view.send(ArtifactViewMessage::Loading {
                        loading: false,
                        thumbnail_allowed: None,
                    });
                    false
                }
                Ok(()) => {
                    // 消费查看器自己的关闭信号，不向子视图开放 IPC，也不发出网络请求。
                    if close_on_escape && url.path() == ESCAPE_PATH {
                        if !lock(&nav_view.fullscreen).page.active() {
                            nav_view.send(ArtifactViewMessage::Escape);
                        }
                        return false;
                    }
                    if url.as_str() != "about:blank" {
                        nav_view.send(ArtifactViewMessage::Loading {
                            loading: true,
                            thumbnail_allowed: None,
                        });
                    }
                    true
                }
                Err(blocked) => {
                    nav_view.send(blocked_message(url, blocked));
                    false
                }
            }
        })
        .on_new_window(move |url, _| {
            match browser_policy::check_target(&url, new_win_dev.as_ref()) {
                Ok(()) if is_site_sign_in(&url) => {
                    open_site_sign_in(&new_win_app, &url);
                }
                Ok(()) if matches!(url.scheme(), "http" | "https") => {
                    new_win_view.send(ArtifactViewMessage::NewWindow {
                        url: url.to_string(),
                    });
                }
                Ok(()) => {}
                Err(blocked) => {
                    new_win_view.send(blocked_message(&url, blocked));
                }
            }
            NewWindowResponse::Deny
        })
        .on_document_title_changed(move |webview, value| {
            if let Some(message) = webview
                .url()
                .ok()
                .and_then(|url| title_message(&url, value))
            {
                title_view.send(message);
            }
        })
        .on_page_load(move |_, payload| {
            // wry 的提交/完成事件取主文档地址；导航策略回调在 WKWebView 也可能收到子框架地址。
            match payload.event() {
                PageLoadEvent::Started => {
                    load_view.document_generation.fetch_add(1, Ordering::AcqRel);
                }
                PageLoadEvent::Finished => {
                    load_view.send(ArtifactViewMessage::Loading {
                        loading: false,
                        thumbnail_allowed: Some(can_capture_thumbnail(payload.url())),
                    });
                }
            }
        })
        .on_download(move |_, event| {
            if matches!(&event, DownloadEvent::Requested { url, .. } | DownloadEvent::Finished { url, .. } if is_site_sign_in(url)) {
                return false;
            }
            let (name, finished_ok) = match &event {
                DownloadEvent::Requested { destination, .. } => (
                    destination
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "artifact".into()),
                    None,
                ),
                DownloadEvent::Finished { path, success, .. } => (
                    path.as_ref()
                        .and_then(|p| p.file_name())
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_else(|| "artifact".into()),
                    Some(*success),
                ),
                _ => (String::new(), None),
            };
            let allowed = browser::on_main_download(&download_app, event);
            match finished_ok {
                None if allowed => download_view.send(ArtifactViewMessage::Download {
                    state: "started",
                    name,
                }),
                Some(true) => download_view.send(ArtifactViewMessage::Download {
                    state: "finished",
                    name,
                }),
                Some(false) => download_view.send(ArtifactViewMessage::Download {
                    state: "failed",
                    name,
                }),
                _ => {}
            }
            allowed
        });

    let (position, size) = match bounds {
        Some(b) => {
            let rect = b.rect();
            match (rect.position, rect.size) {
                (tauri::Position::Logical(p), tauri::Size::Logical(s)) => (p, s),
                _ => (LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0)),
            }
        }
        None => (LogicalPosition::new(0.0, 0.0), LogicalSize::new(1.0, 1.0)),
    };
    let webview = window
        .add_child(builder, position, size)
        .map_err(native_error)?;
    #[cfg(windows)]
    if let Err(error) = attach_fullscreen(&webview, Arc::clone(&view)) {
        browser::close_later(webview);
        return Err(native_error(error));
    }
    browser::configure_webview_download_staging(&webview);
    if bounds.is_none() {
        let _ = webview.hide();
    }
    lock(&state.views).insert(id, Arc::clone(&view));
    webview.navigate(target).map_err(native_error)?;
    Ok(id)
}

#[tauri::command]
pub fn artifact_view_navigate(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    id: u32,
    embed_url: String,
    allowed_origins: Vec<String>,
) -> CmdResult<()> {
    let view = state.get(id)?;
    let dev = browser::dev_url_for(&app);
    let target = Url::parse(embed_url.trim())
        .map_err(|_| CommandError::new("artifact_blocked", "作品视图地址无效"))?;
    let origins = normalize_origins(allowed_origins, &target);
    if let Err(blocked) = browser_policy::allow_artifact_navigation(&target, &origins, dev.as_ref())
    {
        return Err(CommandError::new("artifact_blocked", blocked.message()));
    }
    *lock(&view.allowed_origins) = origins;
    webview_of(&app, &view)?
        .navigate(target)
        .map_err(native_error)
}

#[tauri::command]
pub fn artifact_view_set_origins(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    id: u32,
    allowed_origins: Vec<String>,
) -> CmdResult<()> {
    let view = state.get(id)?;
    let webview = webview_of(&app, &view)?;
    let current = webview.url().map_err(native_error)?;
    let allowed = normalize_origins(allowed_origins, &current);
    let dev = browser::dev_url_for(&app);
    let still_allowed =
        browser_policy::allow_artifact_navigation(&current, &allowed, dev.as_ref()).is_ok();
    *lock(&view.allowed_origins) = allowed;
    if !still_allowed {
        webview
            .navigate("about:blank".parse().map_err(native_error)?)
            .map_err(native_error)?;
    }
    Ok(())
}

#[tauri::command]
pub fn artifact_view_layout(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    id: u32,
    bounds: Option<Bounds>,
) -> CmdResult<()> {
    let view = state.get(id)?;
    let webview = webview_of(&app, &view)?;
    let step = lock(&view.fullscreen).page.layout(bounds);
    apply_step(&app, &webview, step).map_err(native_error)
}

#[tauri::command]
pub async fn artifact_view_capture(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    id: u32,
    thumbnail: Option<bool>,
) -> CmdResult<tauri::ipc::Response> {
    let view = state.get(id)?;
    let webview = webview_of(&app, &view)?;
    if thumbnail != Some(true) {
        return browser::capture_webview_png(&webview)
            .await
            .map(tauri::ipc::Response::new);
    }
    let generation = view.document_generation.load(Ordering::Acquire);
    let capture_allowed = || {
        webview.url().is_ok_and(|url| can_capture_thumbnail(&url))
            && view.document_generation.load(Ordering::Acquire) == generation
    };
    if !capture_allowed() {
        return Ok(tauri::ipc::Response::new(Vec::<u8>::new()));
    }
    let bytes = browser::capture_webview_png(&webview).await?;
    Ok(tauri::ipc::Response::new(if capture_allowed() {
        bytes
    } else {
        Vec::new()
    }))
}

fn site_cookie(cookie: &Cookie<'_>, host: &str) -> bool {
    cookie
        .domain()
        .is_some_and(|domain| domain.eq_ignore_ascii_case(host))
}

fn clear_site_error() -> CommandError {
    CommandError::new("artifact_view_failed", "无法清除作品视图的站点登录状态")
}

fn clear_site_cookies(webview: &tauri::Webview, host: &str) -> CmdResult<()> {
    // 枚举整个存储区以覆盖非根路径 cookie，再按域筛选，避免删除上级域的共享 cookie。
    let cookies = webview.cookies().map_err(|_| clear_site_error())?;
    for cookie in cookies
        .into_iter()
        .filter(|cookie| site_cookie(cookie, host))
    {
        webview
            .delete_cookie(cookie)
            .map_err(|_| clear_site_error())?;
    }
    // WebView2 的存储更新可能晚于派发返回，短暂等待原生存储确认。
    for _ in 0..25 {
        if !webview
            .cookies()
            .map_err(|_| clear_site_error())?
            .iter()
            .any(|cookie| site_cookie(cookie, host))
        {
            return Ok(());
        }
        std::thread::sleep(std::time::Duration::from_millis(40));
    }
    Err(clear_site_error())
}

#[tauri::command]
pub async fn artifact_view_clear_site_cookies(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    origin: String,
) -> CmdResult<()> {
    let origin = Url::parse(&origin).map_err(|_| clear_site_error())?;
    if !matches!(origin.scheme(), "http" | "https")
        || origin.path() != "/"
        || origin.query().is_some()
        || origin.fragment().is_some()
        || !origin.username().is_empty()
        || origin.password().is_some()
        || browser_policy::check_target(&origin, browser::dev_url_for(&app).as_ref()).is_err()
    {
        return Err(clear_site_error());
    }
    let host = origin.host_str().ok_or_else(clear_site_error)?;
    let window = app.get_window("main").ok_or_else(clear_site_error)?;
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    // 用同一存储区的离屏空白视图，避免已打开的视图正好被销毁，也覆盖没有打开视图的情况。
    let builder = state
        .builder(&app, &browser_policy::artifact_label(id))
        .map_err(|_| clear_site_error())?
        .focused(false)
        .on_navigation(|url| url.as_str() == "about:blank")
        .on_new_window(|_, _| NewWindowResponse::Deny);
    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(-20000.0, -20000.0),
            LogicalSize::new(1.0, 1.0),
        )
        .map_err(|_| clear_site_error())?;
    let _ = webview.hide();
    // 和 Tauri 的 cookies 文档一致，在异步命令中从后台线程调用 WebView2。
    let host = host.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let result = clear_site_cookies(&webview, &host);
        browser::close_later(webview);
        result
    })
    .await
    .map_err(|_| clear_site_error())?
}

#[tauri::command]
pub fn artifact_view_destroy(
    app: AppHandle,
    state: tauri::State<'_, Arc<ArtifactViewState>>,
    id: u32,
) -> CmdResult<()> {
    let Some(view) = lock(&state.views).remove(&id) else {
        return Ok(());
    };
    close_view(&app, &view);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        blocked_message, can_capture_thumbnail, is_site_sign_in, opens_site_sign_in_externally,
        site_cookie, title_message,
    };
    use crate::browser_policy;
    use tauri::Url;

    #[cfg(windows)]
    #[test]
    fn fullscreen_uses_the_latest_panel_layout_on_exit() {
        use super::{Step, ViewFullscreen};

        let mut view = ViewFullscreen::new(Some(1));
        assert_eq!(view.changed(true), (Step::FillWindow, false));
        assert_eq!(view.page.layout(Some(2)), Step::None);
        assert_eq!(view.page.layout(Some(3)), Step::None);
        assert_eq!(view.page.resized(), Step::FillWindow);
        assert_eq!(view.changed(false), (Step::Apply(Some(3)), false));
    }

    #[cfg(windows)]
    #[test]
    fn fullscreen_switch_and_close_wait_for_the_page_exit() {
        use super::{Step, ViewFullscreen};

        let mut view = ViewFullscreen::new(Some(1));
        assert_eq!(view.changed(true), (Step::FillWindow, false));
        assert_eq!(view.page.layout(None), Step::ExitPage);
        assert_eq!(view.changed(false), (Step::Apply(None), false));

        assert_eq!(view.page.layout(Some(2)), Step::Apply(Some(2)));
        assert_eq!(view.changed(true), (Step::FillWindow, false));
        assert_eq!(view.close(), Step::ExitPage);
        assert!(view.page.active());
        assert_eq!(view.changed(false), (Step::Apply(None), true));
        assert!(!view.page.active());
    }

    #[test]
    fn connected_site_is_the_only_remote_top_level_origin() {
        let local = "http://127.0.0.1:45678".to_string();
        let application = "https://app.example.com".to_string();
        let allowed = vec![local.clone(), application];
        let editor = Url::parse("https://app.example.com/a/art_example").unwrap();
        let content = Url::parse("https://art-example.content.example.net/index.html").unwrap();
        let unconnected = Url::parse("https://other.example.com/a/art_example").unwrap();
        assert!(browser_policy::allow_artifact_navigation(&editor, &allowed, None).is_ok());
        assert!(browser_policy::allow_artifact_navigation(&content, &allowed, None).is_err());
        assert!(browser_policy::allow_artifact_navigation(&unconnected, &allowed, None).is_err());
        assert!(browser_policy::allow_artifact_navigation(&editor, &[local], None).is_err());
        assert!(is_site_sign_in(
            &Url::parse("https://app.example.com/link/device").unwrap()
        ));
        assert!(!is_site_sign_in(&editor));
    }

    #[test]
    fn owner_sign_in_stays_on_the_declared_origin() {
        let allowed = vec!["https://app.example.com".to_string()];
        for path in ["/auth/sign-in", "/auth/owner-key", "/auth/sign-out"] {
            let url = Url::parse(&format!("https://app.example.com{path}")).unwrap();
            assert!(browser_policy::allow_artifact_navigation(&url, &allowed, None).is_ok());
            assert!(
                !opens_site_sign_in_externally(&url),
                "{path} should stay in the view"
            );
            assert!(
                is_site_sign_in(&url),
                "new windows for {path} should still open externally"
            );
            let foreign = Url::parse(&format!("https://other.example.com{path}")).unwrap();
            assert!(browser_policy::allow_artifact_navigation(&foreign, &allowed, None).is_err());
        }
    }

    #[test]
    fn other_sign_in_paths_still_open_externally() {
        for path in [
            "/auth/github/start",
            "/auth/oidc:x/callback",
            "/link/device",
            "/auth/sign-in/x",
            "/auth/sign-inx",
            "/auth/Sign-in",
            "/auth/%73ign-in",
        ] {
            let url = Url::parse(&format!("https://app.example.com{path}")).unwrap();
            assert!(
                opens_site_sign_in_externally(&url),
                "{path} should open externally"
            );
        }
        assert!(!is_site_sign_in(&Url::parse("about:blank").unwrap()));
    }

    #[test]
    fn sign_in_does_not_publish_page_metadata() {
        for path in ["sign-in", "owner-key", "sign-out"] {
            let url = Url::parse(&format!(
                "https://app.example.com/auth/{path}?return_to=/a/x#key=dummy"
            ))
            .unwrap();
            assert!(!can_capture_thumbnail(&url));
            assert!(title_message(&url, "Sign in".into()).is_none());
            let blocked =
                serde_json::to_value(blocked_message(&url, browser_policy::Blocked::Invalid))
                    .unwrap();
            assert_eq!(blocked["url"], "");
        }
        let editor = Url::parse("https://app.example.com/a/x").unwrap();
        assert!(can_capture_thumbnail(&editor));
        assert!(title_message(&editor, "Work".into()).is_some());
    }

    #[test]
    fn cookie_selection_keeps_other_hosts_and_covers_non_root_paths() {
        for (domain, expected) in [
            ("app.example.com", true),
            (".app.example.com", true),
            ("example.com", false),
            ("other.example.com", false),
            ("127.0.0.1", false),
        ] {
            let cookie = super::Cookie::build(("example", "dummy"))
                .domain(domain)
                .path("/auth")
                .build();
            assert_eq!(
                site_cookie(&cookie, "app.example.com"),
                expected,
                "{domain}"
            );
        }
    }

    #[test]
    fn allow_only_exact_declared_origins() {
        let allowed = vec!["http://127.0.0.1:41234".to_string()];
        let dev = Url::parse("http://localhost:31420").unwrap();

        assert!(browser_policy::allow_artifact_navigation(
            &Url::parse("http://127.0.0.1:41234/a/abc?ticket=1").unwrap(),
            &allowed,
            Some(&dev),
        )
        .is_ok());
        assert!(browser_policy::allow_artifact_navigation(
            &Url::parse("about:blank").unwrap(),
            &allowed,
            Some(&dev),
        )
        .is_ok());

        // 不同端口拒绝
        assert!(browser_policy::allow_artifact_navigation(
            &Url::parse("http://127.0.0.1:41235/a/abc").unwrap(),
            &allowed,
            Some(&dev),
        )
        .is_err());
        // 不同回环主机名（未声明 localhost）拒绝
        assert!(browser_policy::allow_artifact_navigation(
            &Url::parse("http://localhost:41234/a/abc").unwrap(),
            &allowed,
            Some(&dev),
        )
        .is_err());
        // 外站、file、应用内部协议、devUrl 全部拒绝
        for bad in [
            "https://example.com/",
            "file:///C:/Windows/win.ini",
            "tauri://localhost/index.html",
            "http://tauri.localhost/",
            "http://ipc.localhost/",
            "http://nct-sandbox.localhost/",
            "http://localhost:31420/",
            "javascript:alert(1)",
        ] {
            assert!(
                browser_policy::allow_artifact_navigation(
                    &Url::parse(bad).unwrap(),
                    &allowed,
                    Some(&dev),
                )
                .is_err(),
                "should block {bad}"
            );
        }
    }

    #[test]
    fn artifact_label_never_matches_main() {
        assert_ne!(browser_policy::artifact_label(1), "main");
        assert!(browser_policy::artifact_label(1).starts_with("nct-artifact-"));
    }
}
