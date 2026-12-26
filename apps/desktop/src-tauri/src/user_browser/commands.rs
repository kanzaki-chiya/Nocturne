//! 给主界面的接口（ADR-0155 第 7、8 节），形式与 `agent_browser_*` 相同，只有本机窗口能调用。
//! 状态变化时发 `user-browser-changed` 事件，界面收到后重新查询。

use super::env::SystemEnv;
use super::install::{Install, HOST_EXE};
use super::{extension_pipe, store_ids, BrowserStatus, Kind, Options, UserBrowser};
use serde::Serialize;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

pub const CHANGED_EVENT: &str = "user-browser-changed";

/// 取不到随机数或用户标识时里面是 None，接口都报不可用。
pub struct UserBrowserHandle(pub Option<Arc<UserBrowser>>);

impl UserBrowserHandle {
    fn get(&self) -> Result<Arc<UserBrowser>, String> {
        self.0.clone().ok_or_else(|| "用户浏览器不可用".to_string())
    }
}

pub fn setup(
    app: &AppHandle,
    resource_dir: &Path,
    data_override: Option<&Path>,
) -> UserBrowserHandle {
    UserBrowserHandle(create(app, resource_dir, data_override))
}

fn create(
    app: &AppHandle,
    resource_dir: &Path,
    data_override: Option<&Path>,
) -> Option<Arc<UserBrowser>> {
    let ids = store_ids();
    let (extensions, available) = if super::DEV {
        (vec![ids.dev], Kind::ALL.to_vec())
    } else {
        let listed = |id: &String| !id.is_empty();
        let available = Kind::ALL
            .into_iter()
            .filter(|kind| listed(store_id(&ids, *kind)))
            .collect();
        (
            [ids.chrome, ids.edge].into_iter().filter(listed).collect(),
            available,
        )
    };
    let data = match data_override {
        Some(dir) => dir.to_path_buf(),
        None => app.path().app_local_data_dir().ok()?,
    }
    .join(if super::DEV {
        "user-browser-dev"
    } else {
        "user-browser"
    });
    let resources = if super::DEV {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("resources")
    } else {
        resource_dir.to_path_buf()
    };
    let notify = app.clone();
    let open = app.clone();
    let browser = UserBrowser::new(Options {
        env: Arc::new(SystemEnv),
        install: Install {
            source: resources.join("browser-host").join(HOST_EXE),
            root: data.join("host"),
            version: app.package_info().version.to_string(),
            name: super::HOST_NAME,
            extensions,
            pipe: extension_pipe()?,
            app: crate::node::strip_verbatim_prefix(std::env::current_exe().ok()?),
        },
        settings: data.join("settings.json"),
        register: data_override.is_none(),
        available,
        wait: super::CONNECT_WAIT,
        notify: Box::new(move || {
            let _ = notify.emit(CHANGED_EVENT, ());
        }),
        open_app: Box::new(move || {
            if let Some(window) = open.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }),
    })?;
    // 复制程序、写登记和建管道不占用启动过程
    let starting = Arc::clone(&browser);
    let app = app.clone();
    std::thread::spawn(move || {
        if let Err(error) = starting.start() {
            app.state::<Arc<crate::backend::AppState>>()
                .push_shell_note(format!("[nocturne-desktop] 用户浏览器：{error}"));
        }
    });
    Some(browser)
}

fn store_id(ids: &super::StoreIds, kind: Kind) -> &String {
    match kind {
        Kind::Chrome => &ids.chrome,
        Kind::Edge => &ids.edge,
    }
}

fn store_url(kind: Kind) -> Option<String> {
    let ids = store_ids();
    let id = store_id(&ids, kind);
    let base = match kind {
        Kind::Chrome => "https://chromewebstore.google.com/detail",
        Kind::Edge => "https://microsoftedge.microsoft.com/addons/detail",
    };
    (!id.is_empty()).then(|| format!("{base}/{id}"))
}

fn kind(browser: &str) -> Result<Kind, String> {
    Kind::parse(browser).ok_or_else(|| "browser 只能是 chrome 或 edge".to_string())
}

/// 本机装了、扩展已发布的浏览器。没有可显示的为空数组。
#[tauri::command]
pub async fn user_browser_status(
    state: State<'_, UserBrowserHandle>,
) -> Result<Vec<BrowserStatus>, String> {
    Ok(state
        .0
        .as_ref()
        .map(|browser| browser.status())
        .unwrap_or_default())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsentResult {
    /// 扩展在商店里的页面；开发版还没有商店 ID 时为 None
    store_url: Option<String>,
}

#[tauri::command]
pub async fn user_browser_consent(
    state: State<'_, UserBrowserHandle>,
    browser: String,
) -> Result<ConsentResult, String> {
    let kind = kind(&browser)?;
    state.get()?.consent(kind)?;
    Ok(ConsentResult {
        store_url: store_url(kind),
    })
}

#[tauri::command]
pub async fn user_browser_set_enabled(
    state: State<'_, UserBrowserHandle>,
    browser: String,
    enabled: bool,
) -> Result<(), String> {
    state.get()?.set_enabled(kind(&browser)?, enabled)
}

/// 网站图标的 PNG data URL；浏览器里没有时为 None。
#[tauri::command]
pub async fn user_browser_site_icon(
    state: State<'_, UserBrowserHandle>,
    site: String,
) -> Result<Option<String>, String> {
    let Some(browser) = state.0.clone() else {
        return Ok(None);
    };
    tauri::async_runtime::spawn_blocking(move || browser.site_icon(&site))
        .await
        .map_err(|error| error.to_string())
}

/// 用对应浏览器打开它的扩展商店页面。
#[tauri::command]
pub async fn user_browser_open_url(
    state: State<'_, UserBrowserHandle>,
    browser: String,
    url: String,
) -> Result<(), String> {
    let kind = kind(&browser)?;
    let handle = state.get()?;
    tauri::async_runtime::spawn_blocking(move || handle.open_store_url(kind, &url))
        .await
        .map_err(|error| error.to_string())?
}
