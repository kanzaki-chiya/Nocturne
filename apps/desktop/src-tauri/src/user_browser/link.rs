//! 与扩展的连接（docs/protocols/browser-extension.md）：版本确认、请求与回复、扩展报告的事件。

use super::{lock, Kind, UserBrowser};
use crate::agent_browser::user::site_of;
use crate::agent_browser::{AgentTab, DialogInfo};
use nocturne_browser_host::frame::MAX_TO_EXTENSION;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 扩展与外壳之间的协议版本。改了消息的含义就加一。
pub const PROTOCOL: u64 = 1;
/// 调试命令的时限。截图要等一帧，实测 1–2 秒。
const CDP_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// 发给扩展的一端。测试换成假的扩展。
pub trait Sink: Send + Sync {
    fn send(&self, body: &[u8]) -> std::io::Result<()>;
    fn close(&self);
}

/// 一个用户配置里的扩展。
pub struct Conn {
    pub kind: Kind,
    /// 扩展每次随浏览器启动生成的标识：同一次运行里重连后还是它
    pub profile: String,
    /// 这个用户配置的窗口最后获得焦点的时间（毫秒时间戳）
    pub focused: AtomicU64,
    sink: Box<dyn Sink>,
    pending: Mutex<HashMap<u64, Sender<Result<Value, String>>>>,
    next: AtomicU64,
    closed: AtomicBool,
}

impl Conn {
    pub fn alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst)
    }

    pub fn close(&self) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            self.sink.close();
        }
        lock(&self.pending).clear();
    }

    /// 只发不等。
    pub fn post(&self, op: &str, mut body: Value) {
        body["type"] = json!("req");
        body["id"] = json!(self.next.fetch_add(1, Ordering::SeqCst));
        body["op"] = json!(op);
        let _ = self.sink.send(body.to_string().as_bytes());
    }

    /// 发请求并等回复。`stop` 给出错误时不再等（对话框、标签关闭、用户取消）。
    fn request(
        &self,
        op: &str,
        mut body: Value,
        timeout: Duration,
        stop: impl Fn() -> Option<String>,
    ) -> Result<Value, String> {
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        body["type"] = json!("req");
        body["id"] = json!(id);
        body["op"] = json!(op);
        let body = body.to_string();
        if body.len() > MAX_TO_EXTENSION {
            return Err("command_too_large|这条命令超过浏览器允许的 1 MB".into());
        }
        let (tx, rx) = channel();
        lock(&self.pending).insert(id, tx);
        let lost = || "not_connected|与浏览器扩展的连接已断开".to_string();
        let result = if !self.alive() || self.sink.send(body.as_bytes()).is_err() {
            Err(lost())
        } else {
            let deadline = Instant::now() + timeout;
            loop {
                match rx.recv_timeout(Duration::from_millis(20)) {
                    Ok(reply) => break reply,
                    Err(RecvTimeoutError::Disconnected) => break Err(lost()),
                    Err(RecvTimeoutError::Timeout) => {}
                }
                if let Some(error) = stop() {
                    break Err(error);
                }
                if Instant::now() > deadline {
                    break Err("浏览器在限定时间内没有回应".into());
                }
            }
        };
        lock(&self.pending).remove(&id);
        result
    }
}

/// 模型的标签在哪个浏览器的哪个用户配置里。
#[derive(Clone)]
pub struct TabLink {
    pub kind: Kind,
    pub profile: String,
    /// 扩展用的标识：open 建的标签就是 tabId，网页打开的标签由扩展给
    pub key: String,
    /// 本轮连过调试（用户点「取消」时据此知道哪些会话正在操作）
    pub attached: bool,
    /// 断开时可能还开着对话框，下一轮第一次 prepare 要交给扩展探测
    pub dialog_maybe: bool,
}

/// 用户点过「取消」：这个根会话和它的子代理在本轮内不再操作这个浏览器。
pub struct Block {
    /// 取消时根会话的用户轮次标识
    root_turn: Option<String>,
}

impl UserBrowser {
    pub(super) fn conns(&self) -> Vec<Arc<Conn>> {
        lock(&self.conns).clone()
    }

    /// 同一浏览器有多个用户配置时，用窗口最后获得焦点的那个。
    pub(super) fn best_conn(&self, kind: Kind) -> Option<Arc<Conn>> {
        self.conns()
            .into_iter()
            .filter(|conn| conn.kind == kind && conn.alive())
            .max_by_key(|conn| conn.focused.load(Ordering::SeqCst))
    }

    /// 扩展的第一条消息。返回 Err 时先把内容发回去再断开。
    pub fn hello(self: &Arc<Self>, hello: &Value, sink: Box<dyn Sink>) -> Result<Arc<Conn>, Value> {
        let reject = |code: &str| {
            let body = json!({ "type": "reject", "code": code, "protocol": PROTOCOL });
            let _ = sink.send(body.to_string().as_bytes());
            sink.close();
            body
        };
        let kind = hello["browser"].as_str().and_then(Kind::parse);
        let Some(kind) = kind.filter(|_| hello["type"] == "hello") else {
            return Err(reject("browser_unknown"));
        };
        // 没有启用的浏览器一律拒绝：Edge 会改读 Chrome 的登记，这里以扩展报告的为准
        if !self.settings().entry(kind).active() {
            return Err(reject("not_enabled"));
        }
        let protocol = hello["protocol"].as_u64().unwrap_or(0);
        if protocol != PROTOCOL {
            let update = if protocol < PROTOCOL {
                "Nocturne 扩展"
            } else {
                "Nocturne"
            };
            lock(&self.mismatch).insert(kind, update);
            return Err(reject("version_mismatch"));
        }
        let Some(profile) = hello["profile"].as_str().filter(|id| !id.is_empty()) else {
            return Err(reject("bad_hello"));
        };
        lock(&self.mismatch).remove(&kind);
        let conn = Arc::new(Conn {
            kind,
            profile: profile.to_string(),
            focused: AtomicU64::new(hello["focused"].as_u64().unwrap_or(0)),
            sink,
            pending: Mutex::default(),
            next: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        });
        let welcome = json!({ "type": "welcome", "protocol": PROTOCOL, "instance": self.instance });
        if conn.sink.send(welcome.to_string().as_bytes()).is_err() {
            conn.close();
            return Err(Value::Null);
        }
        // 断开期间被用户关掉的标签
        let kept: Vec<&str> = hello["tabs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        for (id, link) in self.links_of(kind, profile) {
            if !kept.contains(&link.key.as_str()) {
                self.forget(&id, "tab_closed");
            }
        }
        let replaced: Vec<Arc<Conn>> = {
            let mut conns = lock(&self.conns);
            let old = conns
                .iter()
                .filter(|old| old.kind == kind && old.profile == profile)
                .cloned()
                .collect();
            conns.retain(|old| old.kind != kind || old.profile != profile);
            conns.push(Arc::clone(&conn));
            old
        };
        for old in replaced {
            old.close();
        }
        self.first_connected(kind);
        (self.notify)();
        Ok(conn)
    }

    pub fn disconnected(&self, conn: &Arc<Conn>) {
        conn.close();
        lock(&self.conns).retain(|other| !Arc::ptr_eq(other, conn));
        // 后台脚本重启或 Nocturne 断开后调试已经不在，网页可能变了
        for (id, _) in self.links_of(conn.kind, &conn.profile) {
            self.detached(&id, true);
        }
        (self.notify)();
    }

    fn links_of(&self, kind: Kind, profile: &str) -> Vec<(String, TabLink)> {
        lock(&self.links)
            .iter()
            .filter(|(_, link)| link.kind == kind && link.profile == profile)
            .map(|(id, link)| (id.clone(), link.clone()))
            .collect()
    }

    fn tab_by_key(&self, conn: &Conn, key: &str) -> Option<Arc<AgentTab>> {
        let id = lock(&self.links)
            .iter()
            .find(|(_, link)| link.kind == conn.kind && link.profile == conn.profile && link.key == key)
            .map(|(id, _)| id.clone())?;
        self.agents().tab(&id)
    }

    /// 标签不再可操作：之后用这个 tabId 返回 `code`。
    pub(super) fn forget(&self, id: &str, code: &'static str) {
        lock(&self.links).remove(id);
        self.agents().forget_tab(id, code);
    }

    /// 调试断开：旧的 ref 作废，标签保留。断开时不能确认网页对话框还在不在：
    /// 从已确认的状态降为「可能还开着」交给下一轮探测，不能把旧状态当事实告诉模型。
    /// `keep_dialog` 为 false 时（用户点取消）连这个提示也清掉。
    pub(super) fn detached(&self, id: &str, keep_dialog: bool) {
        let had_dialog = self
            .agents()
            .tab(id)
            .is_some_and(|tab| lock(&tab.dialog).take().is_some());
        if let Some(link) = lock(&self.links).get_mut(id) {
            link.attached = false;
            if had_dialog {
                link.dialog_maybe = true;
            } else if !keep_dialog {
                link.dialog_maybe = false;
            }
        }
        if let Some(tab) = self.agents().tab(id) {
            *lock(&tab.snapshot) = None;
            tab.bump_generation();
        }
    }

    /// 扩展发来的一条消息。在连接的读线程里按顺序处理，不能在这里等扩展的回复。
    pub fn message(self: &Arc<Self>, conn: &Arc<Conn>, message: &Value) {
        match message["type"].as_str() {
            Some("res") => {
                let sender = message["id"]
                    .as_u64()
                    .and_then(|id| lock(&conn.pending).remove(&id));
                if let Some(sender) = sender {
                    let _ = sender.send(match message["error"].as_object() {
                        None => Ok(message["result"].clone()),
                        Some(error) => {
                            let text =
                                |key: &str| error.get(key).and_then(Value::as_str).unwrap_or("");
                            Err(match text("code") {
                                "" => text("message").to_string(),
                                code => format!("{code}|{}", text("message")),
                            })
                        }
                    });
                }
            }
            Some("event") => self.event(conn, message),
            Some("open_app") => (self.open_app)(),
            _ => {}
        }
    }

    fn event(self: &Arc<Self>, conn: &Arc<Conn>, event: &Value) {
        let name = event["event"].as_str().unwrap_or("");
        if name == "focus" {
            let at = event["at"].as_u64().unwrap_or(0);
            conn.focused.fetch_max(at, Ordering::SeqCst);
            return;
        }
        if name == "tabAdopted" {
            self.adopt(conn, event);
            return;
        }
        let Some(tab) = event["tab"]
            .as_str()
            .and_then(|key| self.tab_by_key(conn, key))
        else {
            return;
        };
        match name {
            "tabUpdated" => self.apply(&tab, event),
            "tabRemoved" => self.forget(&tab.id, "tab_closed"),
            "tabUngrouped" => self.forget(&tab.id, "tab_ungrouped"),
            "detached" => {
                let canceled = event["reason"] == "canceled_by_user";
                if canceled {
                    let root_turn = lock(&self.turns).get(&tab.root).cloned();
                    lock(&self.blocked).insert((conn.kind, tab.root.clone()), Block { root_turn });
                    self.agents().cancel_tab_ops(&tab.id);
                }
                self.detached(&tab.id, !canceled);
            }
            "cdp" => self.cdp_event(
                &tab,
                event["method"].as_str().unwrap_or(""),
                &event["params"],
            ),
            _ => {}
        }
    }

    fn cdp_event(&self, tab: &Arc<AgentTab>, method: &str, params: &Value) {
        let text = |key: &str| params[key].as_str().unwrap_or("").to_string();
        match method {
            "Page.javascriptDialogOpening" => {
                if let Some(link) = lock(&self.links).get_mut(&tab.id) {
                    link.dialog_maybe = false;
                }
                self.agents().dialog_opened(
                tab,
                DialogInfo {
                    kind: text("type"),
                    uri: text("url"),
                    message: text("message"),
                    default_text: text("defaultPrompt"),
                },
            )
            }
            "Page.javascriptDialogClosed" => {
                *lock(&tab.dialog) = None;
                if let Some(link) = lock(&self.links).get_mut(&tab.id) {
                    link.dialog_maybe = false;
                }
            }
            "Page.frameNavigated" if params["frame"]["parentId"].is_null() => {
                if let Some(url) = params["frame"]["url"].as_str() {
                    self.agents().document_changed(tab, url);
                }
            }
            _ => {}
        }
    }

    /// 网页打开的新标签：归到打开它的会话。
    fn adopt(self: &Arc<Self>, conn: &Arc<Conn>, event: &Value) {
        let (Some(key), Some(source)) = (
            event["tab"].as_str(),
            event["source"]
                .as_str()
                .and_then(|key| self.tab_by_key(conn, key)),
        ) else {
            return;
        };
        let url = event["url"].as_str().unwrap_or("about:blank");
        let Some(tab) =
            self.agents()
                .insert_user_tab(&source.binding_id, &source.root, &source.actor, url)
        else {
            return;
        };
        lock(&self.links).insert(
            tab.id.clone(),
            TabLink {
                kind: conn.kind,
                profile: conn.profile.clone(),
                key: key.to_string(),
                attached: false,
                dialog_maybe: false,
            },
        );
        self.apply(&tab, event);
    }

    /// 扩展报告的标签状态：网址、标题、是否在加载。
    fn apply(&self, tab: &Arc<AgentTab>, info: &Value) {
        if let Some(url) = info["url"].as_str() {
            *lock(&tab.url) = url.to_string();
        }
        if let Some(title) = info["title"].as_str() {
            *lock(&tab.title) = title.to_string();
        }
        if let Some(loading) = info["loading"].as_bool() {
            tab.loading.store(loading, Ordering::SeqCst);
        }
    }

    pub(super) fn link(&self, tab: &AgentTab) -> Option<TabLink> {
        lock(&self.links).get(&tab.id).cloned()
    }

    pub(super) fn conn_of(&self, link: &TabLink) -> Option<Arc<Conn>> {
        self.conns()
            .into_iter()
            .find(|conn| conn.kind == link.kind && conn.profile == link.profile && conn.alive())
    }

    /// 对一个标签发请求。标签被关掉、拖出组、用户点「取消」时立即结束等待；
    /// 调试命令在网页弹出对话框时也结束（浏览器要等用户回答才回复）。
    pub(super) fn tab_request(
        &self,
        tab: &Arc<AgentTab>,
        op: &str,
        mut body: Value,
    ) -> Result<Value, String> {
        let link = self.link(tab).ok_or("tab_closed|标签已关闭")?;
        let conn = self
            .conn_of(&link)
            .ok_or("not_connected|与浏览器扩展的连接已断开")?;
        body["tab"] = json!(link.key);
        let cdp = op == "cdp";
        // 已连上调试且扩展确认还开着时直接结束；断开后不知道是否还在，第一次 prepare
        // 要发给扩展探测（body.dialog），否则用户回答后永远恢复不了。
        if op == "prepare" {
            body["dialog"] = json!(link.dialog_maybe || lock(&tab.dialog).is_some());
        }
        let guard_dialog = cdp || (op == "prepare" && link.attached);
        let timeout = if cdp { CDP_TIMEOUT } else { REQUEST_TIMEOUT };
        let result = conn.request(op, body, timeout, || {
            if !tab.live.load(Ordering::SeqCst) {
                let code = self.agents().gone_code(&tab.id).unwrap_or("tab_closed");
                return Some(format!("{code}|{}", crate::agent_browser::user::gone_message(code)));
            }
            if self.is_blocked(link.kind, &tab.root) {
                return Some("user_cancelled|用户点了「取消」".into());
            }
            (guard_dialog && lock(&tab.dialog).is_some())
                .then(|| "dialog_open|网页弹出了对话框，正在等用户在浏览器里回答".into())
        })?;
        if op == "prepare" {
            if let Some(link) = lock(&self.links).get_mut(&tab.id) {
                link.dialog_maybe = false;
            }
        }
        if matches!(op, "open" | "prepare" | "info") {
            self.apply(tab, &result);
        }
        Ok(result)
    }

    // ── 用户点「取消」 ──

    fn is_blocked(&self, kind: Kind, root: &str) -> bool {
        lock(&self.blocked).contains_key(&(kind, root.to_string()))
    }

    /// 操作开始时记下根会话这一轮的用户轮次标识，并看它和子代理能不能操作这个浏览器。
    /// 用户发下一条消息后所有会话拿到的标识都会变，于是解除封锁；单轮或子代理结束不解除。
    pub(super) fn turn_blocked(&self, kind: Kind, root: &str, _actor: &str, turn: &str) -> bool {
        lock(&self.turns).insert(root.to_string(), turn.to_string());
        let key = (kind, root.to_string());
        let mut blocked = lock(&self.blocked);
        let Some(block) = blocked.get(&key) else {
            return false;
        };
        if block.root_turn.as_deref() != Some(turn) {
            blocked.remove(&key);
            return false;
        }
        true
    }

    /// 按主机名取网站图标（浏览器已有的缓存，不联网）。没有时为 None。
    /// 只缓存取到的图标；没连着扩展或暂时取不到时不写缓存，下次显示可再取。
    pub fn site_icon(&self, site: &str) -> Option<String> {
        site_of(&format!("https://{site}/")).filter(|parsed| parsed == site)?;
        if let Some(cached) = lock(&self.icons).get(site) {
            return Some(cached.clone());
        }
        let mut conns = self.conns();
        if conns.is_empty() {
            return None;
        }
        conns.sort_by_key(|conn| std::cmp::Reverse(conn.focused.load(Ordering::SeqCst)));
        let icon = conns.into_iter().find_map(|conn| {
            conn.request(
                "icon",
                json!({ "site": site }),
                Duration::from_secs(5),
                || None,
            )
            .ok()?
            .as_str()
            .filter(|icon| icon.starts_with("data:image/png;base64,"))
            .map(str::to_string)
        })?;
        lock(&self.icons).insert(site.to_string(), icon.clone());
        Some(icon)
    }
}
