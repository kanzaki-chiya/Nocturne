//! 用户自己的 Chrome 和 Edge（ADR-0155）：开关、登记、与扩展的管道、给后台的控制管道。
//!
//! 两个浏览器都没启用时什么都不做：不监听、不写注册表、不复制本机程序。
//! 后台启动时可能还没有监听，所以每次都给它一个随机命名的控制管道地址，打开任一开关后
//! 管道才建立，后台下一轮连上时拿到回环 MCP 的端口。

pub mod commands;
mod env;
mod install;
mod link;
mod platform;
#[cfg(test)]
mod tests;

use crate::agent_browser::{constant_time_eq, random_bytes, AgentBrowserState};
use env::Env;
use install::Install;
use link::{Block, Conn, Sink, TabLink};
use nocturne_browser_host::frame::{read_frame, write_frame, MAX_FROM_EXTENSION};
use nocturne_browser_host::pipe::{self, PipeServer, PipeStream};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

pub const BOOTSTRAP_ENV: &str = "NOCTURNE_USER_BROWSER_BOOTSTRAP";
/// 开发版的扩展 ID、登记名和管道名都与正式版分开。
const DEV: bool = cfg!(debug_assertions);
const HOST_NAME: &str = if DEV {
    "io.github.kanzaki_chiya.nocturne.dev"
} else {
    "io.github.kanzaki_chiya.nocturne"
};
/// 扩展重连最多要 30 秒（浏览器定时器的最小间隔）。
const CONNECT_WAIT: Duration = Duration::from_secs(40);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn random_hex(length: usize) -> Option<String> {
    let bytes = random_bytes(length)?;
    Some(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Chrome,
    Edge,
}

impl Kind {
    pub const ALL: [Kind; 2] = [Kind::Chrome, Kind::Edge];

    pub fn parse(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.id() == id)
    }
    pub fn id(self) -> &'static str {
        match self {
            Kind::Chrome => "chrome",
            Kind::Edge => "edge",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Kind::Chrome => "Chrome",
            Kind::Edge => "Edge",
        }
    }
    fn exe(self) -> &'static str {
        match self {
            Kind::Chrome => "chrome.exe",
            Kind::Edge => "msedge.exe",
        }
    }
    /// 程序版本信息里的产品名
    fn product(self) -> &'static str {
        match self {
            Kind::Chrome => "Google Chrome",
            Kind::Edge => "Microsoft Edge",
        }
    }
    fn install_dir(self) -> &'static str {
        match self {
            Kind::Chrome => r"Google\Chrome\Application",
            Kind::Edge => r"Microsoft\Edge\Application",
        }
    }
    fn registry_root(self) -> &'static str {
        match self {
            Kind::Chrome => r"Software\Google\Chrome",
            Kind::Edge => r"Software\Microsoft\Edge",
        }
    }
}

/// 一个浏览器的本机设置（ADR-0155 第 8 节）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Entry {
    /// 用户点过「仍然启用」
    pub consented: bool,
    /// 同意之后扩展连上过
    pub connected: bool,
    pub enabled: bool,
}

impl Entry {
    /// 要登记并允许扩展连接：开关打开，或同意之后还在等扩展第一次连上
    pub fn active(&self) -> bool {
        self.consented && (self.enabled || !self.connected)
    }
    fn usable(&self) -> bool {
        self.consented && self.connected && self.enabled
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    chrome: Entry,
    edge: Entry,
}

impl Settings {
    pub fn entry(&self, kind: Kind) -> &Entry {
        match kind {
            Kind::Chrome => &self.chrome,
            Kind::Edge => &self.edge,
        }
    }
    fn entry_mut(&mut self, kind: Kind) -> &mut Entry {
        match kind {
            Kind::Chrome => &mut self.chrome,
            Kind::Edge => &mut self.edge,
        }
    }
}

/// 仓库里记录的扩展 ID（apps/browser-extension/store-ids.json）。
#[derive(Deserialize)]
struct StoreIds {
    chrome: String,
    edge: String,
    dev: String,
}

fn store_ids() -> StoreIds {
    serde_json::from_str(include_str!("../../../../browser-extension/store-ids.json"))
        .expect("store-ids.json 格式不对")
}

/// 设置页的一行。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserStatus {
    browser: &'static str,
    /// 扩展连上过：否则显示「安装扩展」
    connected: bool,
    enabled: bool,
    /// 扩展此刻连着
    online: bool,
}

pub struct Options {
    pub env: Arc<dyn Env>,
    pub install: Install,
    /// 设置文件
    pub settings: PathBuf,
    /// 隔离环境（WEBVIEW2_USER_DATA_FOLDER）不写登记
    pub register: bool,
    /// 商店里有扩展、可以显示的浏览器
    pub available: Vec<Kind>,
    pub wait: Duration,
    /// 状态变化时通知界面
    pub notify: Box<dyn Fn() + Send + Sync>,
    /// 用户点了扩展图标
    pub open_app: Box<dyn Fn() + Send + Sync>,
}

#[derive(Default)]
struct Listening {
    extension: Option<Arc<PipeServer>>,
    control: Option<Arc<PipeServer>>,
}

pub struct UserBrowser {
    env: Arc<dyn Env>,
    install: Install,
    settings_path: PathBuf,
    register: bool,
    available: Vec<Kind>,
    wait: Duration,
    notify: Box<dyn Fn() + Send + Sync>,
    open_app: Box<dyn Fn() + Send + Sync>,
    settings: Mutex<Settings>,
    listening: Mutex<Listening>,
    /// 与内置浏览器同一套实现的第二个实例，有自己的回环端口、绑定和标签
    agents: OnceLock<Arc<AgentBrowserState>>,
    /// 本次运行的标识：扩展看到它变了就不再认旧标签
    instance: String,
    control_pipe: String,
    control_secret: String,
    conns: Mutex<Vec<Arc<Conn>>>,
    links: Mutex<HashMap<String, TabLink>>,
    blocked: Mutex<HashMap<(Kind, String), Block>>,
    /// 各会话最近一次调用所在的轮次
    turns: Mutex<HashMap<String, String>>,
    /// 版本对不上时要更新哪一边
    mismatch: Mutex<HashMap<Kind, &'static str>>,
    icons: Mutex<HashMap<String, Option<String>>>,
}

impl UserBrowser {
    /// 取不到随机数时返回 None：这组功能整体不可用。
    pub fn new(options: Options) -> Option<Arc<Self>> {
        let settings = std::fs::read(&options.settings)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let browser = Arc::new(Self {
            env: options.env,
            install: options.install,
            settings_path: options.settings,
            register: options.register,
            available: options.available,
            wait: options.wait,
            notify: options.notify,
            open_app: options.open_app,
            settings: Mutex::new(settings),
            listening: Mutex::default(),
            agents: OnceLock::new(),
            instance: random_hex(16)?,
            control_pipe: format!("nocturne-user-browser-{}", random_hex(16)?),
            control_secret: random_hex(32)?,
            conns: Mutex::default(),
            links: Mutex::default(),
            blocked: Mutex::default(),
            turns: Mutex::default(),
            mismatch: Mutex::default(),
            icons: Mutex::default(),
        });
        let _ = browser
            .agents
            .set(AgentBrowserState::new(browser.clone(), None));
        Some(browser)
    }

    fn agents(&self) -> &Arc<AgentBrowserState> {
        self.agents.get().expect("new 里已经设好")
    }

    fn settings(&self) -> Settings {
        *lock(&self.settings)
    }

    fn enabled_kinds(&self) -> Vec<Kind> {
        let settings = self.settings();
        Kind::ALL
            .into_iter()
            .filter(|kind| settings.entry(*kind).usable())
            .collect()
    }

    fn update(&self, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
        let mut settings = lock(&self.settings);
        let mut next = *settings;
        change(&mut next);
        if next == *settings {
            return Ok(());
        }
        let write = || -> std::io::Result<()> {
            if let Some(parent) = self.settings_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let staged = self.settings_path.with_extension("tmp");
            std::fs::write(&staged, serde_json::to_vec(&next)?)?;
            std::fs::rename(&staged, &self.settings_path)
        };
        write().map_err(|error| format!("无法保存设置：{error}"))?;
        *settings = next;
        Ok(())
    }

    /// 外壳启动时调用：恢复上次的状态，更新登记和本机程序。
    pub fn start(self: &Arc<Self>) -> Result<(), String> {
        self.reconcile()
    }

    /// 按设置建立或停掉登记、管道和回环服务器。
    fn reconcile(self: &Arc<Self>) -> Result<(), String> {
        let settings = self.settings();
        let mut result = Ok(());
        for kind in Kind::ALL {
            if settings.entry(kind).active() && self.register {
                result = result.and(self.install.register(&*self.env, kind));
            }
        }
        let extension = Kind::ALL.iter().any(|kind| settings.entry(*kind).active());
        let tools = !self.enabled_kinds().is_empty();
        let mut listening = lock(&self.listening);
        if !extension {
            if let Some(server) = listening.extension.take() {
                server.close();
            }
        } else if listening.extension.is_none() {
            match PipeServer::bind(&self.install.pipe) {
                Ok(server) => {
                    let server = Arc::new(server);
                    listening.extension = Some(Arc::clone(&server));
                    self.accept(server, Self::serve_extension);
                }
                Err(error) => {
                    result = result.and(Err(format!("无法监听扩展的连接：{error}")));
                }
            }
        }
        if !tools {
            self.stop_tools(&mut listening);
        } else if listening.control.is_none() {
            self.agents().start_server()?;
            let server = PipeServer::bind(&self.control_pipe)
                .map_err(|error| format!("无法建立控制管道：{error}"))?;
            let server = Arc::new(server);
            listening.control = Some(Arc::clone(&server));
            self.accept(server, Self::serve_control);
        }
        result
    }

    fn accept(self: &Arc<Self>, server: Arc<PipeServer>, serve: fn(Arc<Self>, PipeStream)) {
        let browser = Arc::clone(self);
        std::thread::spawn(move || {
            while let Some(stream) = server.accept() {
                let browser = Arc::clone(&browser);
                std::thread::spawn(move || serve(browser, stream));
            }
        });
    }

    fn serve_extension(self: Arc<Self>, mut stream: PipeStream) {
        struct PipeSink(Mutex<PipeStream>, PipeStream);
        impl Sink for PipeSink {
            fn send(&self, body: &[u8]) -> std::io::Result<()> {
                write_frame(&mut *lock(&self.0), body)
            }
            fn close(&self) {
                self.1.shutdown();
            }
        }
        let next = |stream: &mut PipeStream| -> Option<Value> {
            let body = read_frame(stream, MAX_FROM_EXTENSION).ok()??;
            serde_json::from_slice(&body).ok()
        };
        // 点图标时扩展可能还没 hello
        let mut first = next(&mut stream);
        while first
            .as_ref()
            .is_some_and(|message| message["type"] == "open_app")
        {
            (self.open_app)();
            first = next(&mut stream);
        }
        let Some(hello) = first else { return };
        let sink = PipeSink(Mutex::new(stream.clone()), stream.clone());
        let Ok(conn) = self.hello(&hello, Box::new(sink)) else {
            // 被拒绝的扩展收到原因后自己断开，在那之前不占着重连
            return;
        };
        while let Some(message) = next(&mut stream) {
            self.message(&conn, &message);
        }
        self.disconnected(&conn);
    }

    /// 后台连上来核对凭证，拿到回环 MCP 的端口和启动凭证。
    fn serve_control(self: Arc<Self>, mut stream: PipeStream) {
        let Ok(Some(body)) = read_frame(&mut stream, 1024) else {
            return;
        };
        let secret = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|body| body["secret"].as_str().map(str::to_string))
            .unwrap_or_default();
        if !constant_time_eq(secret.as_bytes(), self.control_secret.as_bytes()) {
            return;
        }
        if let Some((_, server)) = self.agents().bootstrap_env() {
            let _ = write_frame(&mut stream, server.as_bytes());
        }
    }

    /// 每次启动后台都给的凭证：此刻可能还没有监听。
    pub fn bootstrap(&self) -> (String, String) {
        let payload = json!({
            "version": 1,
            "pipe": self.control_pipe,
            "secret": self.control_secret,
        });
        (BOOTSTRAP_ENV.to_string(), payload.to_string())
    }

    pub fn status(&self) -> Vec<BrowserStatus> {
        let settings = self.settings();
        self.available
            .iter()
            .filter(|kind| env::find(&*self.env, **kind).is_some())
            .map(|kind| {
                let entry = settings.entry(*kind);
                BrowserStatus {
                    browser: kind.id(),
                    connected: entry.consented && entry.connected,
                    enabled: entry.usable(),
                    online: self.best_conn(*kind).is_some(),
                }
            })
            .collect()
    }

    /// 用户点了「仍然启用」：登记并开始等扩展。
    pub fn consent(self: &Arc<Self>, kind: Kind) -> Result<(), String> {
        if !self.available.contains(&kind) {
            return Err(format!("{} 的扩展还没有发布", kind.label()));
        }
        self.update(|settings| settings.entry_mut(kind).consented = true)?;
        let result = self.reconcile();
        (self.notify)();
        result
    }

    /// 用对应的浏览器打开扩展商店页，避免一律用系统默认浏览器打开。
    pub fn open_store_url(&self, kind: Kind, url: &str) -> Result<(), String> {
        let parsed = tauri::Url::parse(url).map_err(|_| "无效的商店地址".to_string())?;
        let allowed_host = match kind {
            Kind::Chrome => "chromewebstore.google.com",
            Kind::Edge => "microsoftedge.microsoft.com",
        };
        if parsed.scheme() != "https" || parsed.host_str() != Some(allowed_host) {
            return Err("只能打开对应浏览器的商店页面".to_string());
        }
        let exe = env::find(&*self.env, kind)
            .ok_or_else(|| format!("没有找到 {}", kind.label()))?;
        self.env
            .launch_url(&exe, parsed.as_str())
            .map_err(|error| format!("无法打开 {}：{error}", kind.label()))
    }

    pub fn set_enabled(self: &Arc<Self>, kind: Kind, enabled: bool) -> Result<(), String> {
        let entry = *self.settings().entry(kind);
        if !(entry.consented && entry.connected) {
            return Err(format!("{} 的扩展还没有连上过", kind.label()));
        }
        self.update(|settings| settings.entry_mut(kind).enabled = enabled)?;
        if !enabled {
            // 立即停掉正在进行的操作，断开这个浏览器
            let tabs: Vec<String> = lock(&self.links)
                .iter()
                .filter(|(_, link)| link.kind == kind)
                .map(|(id, _)| id.clone())
                .collect();
            for id in tabs {
                self.forget(&id, "browser_disabled");
            }
            for conn in self.conns().into_iter().filter(|conn| conn.kind == kind) {
                self.disconnected(&conn);
            }
            if self.register {
                self.install.unregister(&*self.env, kind);
            }
        }
        let result = self.reconcile();
        (self.notify)();
        result
    }

    /// 第一次连上：记为连上过并打开开关；之后的重连不改变开关。
    fn first_connected(self: &Arc<Self>, kind: Kind) {
        if self.settings().entry(kind).connected {
            return;
        }
        let updated = self.update(|settings| {
            let entry = settings.entry_mut(kind);
            entry.connected = true;
            entry.enabled = true;
        });
        let _ = updated.and_then(|()| self.reconcile());
    }

    fn stop_tools(&self, listening: &mut Listening) {
        if let Some(server) = listening.control.take() {
            server.close();
        }
        if self.agents().enabled() {
            self.agents().stop_server();
        }
    }

    /// 浏览器在运行却一直连不上：扩展已被移除或停用，设置页回到「安装扩展」。
    /// 登记保留，用户重新安装后能直接连上。
    fn extension_missing(&self, kind: Kind) {
        let _ = self.update(|settings| {
            let entry = settings.entry_mut(kind);
            entry.connected = false;
            entry.enabled = false;
        });
        let mut listening = lock(&self.listening);
        if self.enabled_kinds().is_empty() {
            self.stop_tools(&mut listening);
        }
        drop(listening);
        (self.notify)();
    }

    /// 界面重载或后台换代：旧绑定作废，标签留给用户。
    pub fn backend_gone(&self) {
        self.agents().revoke_all();
    }

    /// 退出 Nocturne：断开调试和连接。
    pub fn shutdown(&self) {
        self.agents().stop_server();
        let mut listening = lock(&self.listening);
        for server in [listening.extension.take(), listening.control.take()]
            .into_iter()
            .flatten()
        {
            server.close();
        }
        drop(listening);
        for conn in self.conns() {
            self.disconnected(&conn);
        }
    }
}

/// 扩展管道名：正式版、开发版和不同 Windows 用户互不影响。
fn extension_pipe() -> Option<String> {
    let sid = pipe::current_user_sid().ok()?;
    let dev = if DEV { "-dev" } else { "" };
    Some(format!("nocturne{dev}-user-browser-{sid}"))
}
