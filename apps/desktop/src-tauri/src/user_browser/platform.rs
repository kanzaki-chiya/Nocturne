//! 把用户浏览器接到共用的工具上（ADR-0155 第 4、6 节）：调试命令、标签和录制都经扩展。

use super::link::TabLink;
use super::{env, lock, Kind, UserBrowser};
use crate::agent_browser::tools::ToolError;
use crate::agent_browser::user::{platform_error, UserHooks, NO_HISTORY};
use crate::agent_browser::{AgentBrowserState, AgentPlatform, AgentTab, Op, Rect};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn failure(error: &str) -> ToolError {
    platform_error(error).unwrap_or_else(|| ToolError::new("browser_failed", error.to_string()))
}

/// 没有指定浏览器时选哪个：正在运行的；两个都在运行时看窗口最后的焦点；都没运行时用
/// 系统默认浏览器，默认的不在可选范围里时先用 Chrome。
pub fn choose(
    enabled: &[Kind],
    running: impl Fn(Kind) -> bool,
    focused: impl Fn(Kind) -> Option<u64>,
    default: Option<Kind>,
) -> Option<Kind> {
    let up: Vec<Kind> = enabled
        .iter()
        .copied()
        .filter(|kind| running(*kind))
        .collect();
    let fallback = |among: &[Kind]| {
        default
            .filter(|kind| among.contains(kind))
            .or_else(|| among.first().copied())
    };
    match up.as_slice() {
        [] => fallback(enabled),
        [only] => Some(*only),
        both => both
            .iter()
            .filter_map(|kind| Some((focused(*kind)?, *kind)))
            .max_by_key(|(at, _)| *at)
            .map(|(_, kind)| kind)
            .or_else(|| fallback(both)),
    }
}

impl UserBrowser {
    fn pick(&self, browser: Option<&str>) -> Result<Kind, ToolError> {
        let enabled = self.enabled_kinds();
        if let Some(kind) = browser.and_then(Kind::parse) {
            return if enabled.contains(&kind) {
                Ok(kind)
            } else {
                Err(failure(&format!(
                    "browser_unavailable|{} 没有开启",
                    kind.label()
                )))
            };
        }
        choose(
            &enabled,
            |kind| self.exe(kind).is_some_and(|exe| self.env.running(&exe)),
            |kind| {
                self.best_conn(kind)
                    .map(|conn| conn.focused.load(Ordering::SeqCst))
            },
            self.env.default_browser(),
        )
        .ok_or_else(|| failure("browser_disabled|没有开启的浏览器"))
    }

    fn exe(&self, kind: Kind) -> Option<std::path::PathBuf> {
        env::find(&*self.env, kind)
    }

    /// 等扩展连上（ADR-0155 第 8 节）：浏览器没在运行就启动它，正在重连就等，等满仍没有
    /// 而浏览器在运行，认为扩展已被移除。
    fn wait_connected<T>(
        &self,
        kind: Kind,
        op: &Op,
        found: impl Fn() -> Option<T>,
        launch: bool,
    ) -> Result<T, ToolError> {
        let mut deadline = Instant::now() + self.wait;
        let mut launched = !launch;
        loop {
            if op.cancelled() {
                return Err(failure("cancelled|操作已取消"));
            }
            if !self.enabled_kinds().contains(&kind) {
                return Err(failure(&format!(
                    "browser_disabled|{} 已关闭",
                    kind.label()
                )));
            }
            if let Some(found) = found() {
                return Ok(found);
            }
            if let Some(update) = lock(&self.mismatch).get(&kind) {
                return Err(failure(&format!(
                    "version_mismatch|{update} 的版本过旧，需要更新"
                )));
            }
            let running = || self.exe(kind).is_some_and(|exe| self.env.running(&exe));
            if !launched {
                launched = true;
                if !running() {
                    let started = match self.exe(kind) {
                        Some(exe) => self.env.launch(&exe),
                        None => Err("没有找到程序".into()),
                    };
                    started.map_err(|error| {
                        failure(&format!("not_connected|无法启动 {}：{error}", kind.label()))
                    })?;
                    deadline = Instant::now() + self.wait;
                }
            }
            if Instant::now() > deadline {
                if launch && running() {
                    self.extension_missing(kind);
                    return Err(failure(&format!(
                        "extension_not_installed|{} 里没有 Nocturne 扩展",
                        kind.label()
                    )));
                }
                return Err(failure(&format!("not_connected|没有连上 {}", kind.label())));
            }
            std::thread::sleep(Duration::from_millis(30));
        }
    }

    fn check_turn(&self, kind: Kind, tab: &AgentTab, op: &Op) -> Result<(), ToolError> {
        let turn = lock(&op.meta).turn.clone();
        if self.turn_blocked(kind, &tab.root, &tab.actor, &turn) {
            return Err(failure(&format!(
                "user_cancelled|用户在 {} 里点了「取消」",
                kind.label()
            )));
        }
        Ok(())
    }

    /// 连上调试、更新组名、开始录制。
    fn begin(&self, tab: &Arc<AgentTab>, op: &Op) -> Result<(), ToolError> {
        let title = lock(&op.meta).title.clone();
        let dialog = lock(&tab.dialog).is_some();
        self.tab_request(
            tab,
            "prepare",
            json!({ "group": tab.root, "title": title, "dialog": dialog }),
        )
        .map_err(|error| failure(&error))?;
        if let Some(link) = lock(&self.links).get_mut(&tab.id) {
            link.attached = true;
        }
        Ok(())
    }
}

impl UserHooks for UserBrowser {
    fn open_tab(
        &self,
        tab: &Arc<AgentTab>,
        url: &str,
        browser: Option<&str>,
        op: &Op,
    ) -> Result<(), ToolError> {
        let kind = self.pick(browser)?;
        self.check_turn(kind, tab, op)?;
        let conn = self.wait_connected(kind, op, || self.best_conn(kind), true)?;
        lock(&self.links).insert(
            tab.id.clone(),
            TabLink {
                kind,
                profile: conn.profile.clone(),
                key: tab.id.clone(),
                attached: false,
            },
        );
        let title = lock(&op.meta).title.clone();
        let opened = self.tab_request(
            tab,
            "open",
            json!({ "url": url, "group": tab.root, "title": title }),
        );
        if let Err(error) = opened {
            lock(&self.links).remove(&tab.id);
            return Err(failure(&error));
        }
        // 标签已经在用户的浏览器里：之后的失败不再当作没打开
        let _ = self.begin(tab, op);
        Ok(())
    }

    fn prepare(&self, tab: &Arc<AgentTab>, op: &Op) -> Result<(), ToolError> {
        let link = self
            .link(tab)
            .ok_or_else(|| failure("tab_closed|标签已关闭"))?;
        self.check_turn(link.kind, tab, op)?;
        // 浏览器已经重开过：旧标签不会再回来
        let find = || self.conn_of(&link);
        if find().is_none()
            && !self
                .exe(link.kind)
                .is_some_and(|exe| self.env.running(&exe))
        {
            self.forget(&tab.id, "tab_closed");
            return Err(failure("tab_closed|浏览器已关闭"));
        }
        self.wait_connected(link.kind, op, find, false)?;
        self.begin(tab, op)
    }

    fn finish(&self, tab: &Arc<AgentTab>) {
        if let Some(link) = self.link(tab).filter(|link| link.attached) {
            if let Some(conn) = self.conn_of(&link) {
                conn.post("finish", json!({ "tab": link.key }));
            }
        }
    }

    fn input_begin(&self, tab: &Arc<AgentTab>) -> bool {
        self.tab_request(tab, "input", json!({}))
            .is_ok_and(|result| result["minimized"] == true)
    }

    fn open_link(
        &self,
        tab: &Arc<AgentTab>,
        url: &str,
        referrer: Option<&str>,
        direct: bool,
    ) -> Result<(), ToolError> {
        self.tab_request(
            tab,
            "openLink",
            json!({ "url": url, "referrer": referrer, "direct": direct }),
        )
        .map(drop)
        .map_err(|error| failure(&error))
    }

    fn fault(&self, tab: &Arc<AgentTab>, op: &Op) -> Option<ToolError> {
        if let Some(code) = self.agents().gone_code(&tab.id) {
            return Some(failure(&format!(
                "{code}|{}",
                crate::agent_browser::user::gone_message(code)
            )));
        }
        let link = self.link(tab)?;
        if let Err(error) = self.check_turn(link.kind, tab, op) {
            return Some(error);
        }
        self.conn_of(&link)
            .is_none()
            .then(|| failure("not_connected|与浏览器扩展的连接已断开"))
    }

    fn current_url(&self, tab: &Arc<AgentTab>) -> String {
        // 查不到就当作不知道：调用方不会交出网页内容
        match self.tab_request(tab, "info", json!({})) {
            Ok(_) => tab.url_text(),
            Err(_) => String::new(),
        }
    }

    fn browser_of(&self, tab: &Arc<AgentTab>) -> &'static str {
        self.link(tab).map_or("", |link| link.kind.id())
    }

    fn finish_turn(&self, state: &Arc<AgentBrowserState>, binding_id: &str, actor: Option<&str>) {
        for tab in state.tabs_of_binding(binding_id) {
            if actor.is_some_and(|actor| actor != tab.actor) {
                continue;
            }
            state.cancel_tab_ops(&tab.id);
            let Some(link) = self.link(&tab) else {
                continue;
            };
            if let Some(conn) = self.conn_of(&link) {
                conn.post("detach", json!({ "tab": link.key }));
            }
            self.detached(&tab.id);
        }
        match actor {
            Some(actor) => self.turn_finished(actor),
            None => {
                if let Some(root) = state.binding_root(binding_id) {
                    self.turn_finished(&root);
                }
            }
        }
    }
}

impl AgentPlatform for UserBrowser {
    fn create(&self, _: &Arc<AgentTab>) -> Result<(), String> {
        Err("用户浏览器的标签由 open_tab 建立".into())
    }

    /// 会话结束或关掉开关：断开调试，标签留给用户。
    fn destroy(&self, tab: &Arc<AgentTab>) {
        self.drop_tab(tab, "release");
    }

    fn close(&self, tab: &Arc<AgentTab>) {
        self.drop_tab(tab, "close");
    }

    fn set_bounds(&self, _: &Arc<AgentTab>, _: Rect) -> Result<(), String> {
        Ok(())
    }

    fn navigate(&self, tab: &Arc<AgentTab>, url: &str) -> Result<(), String> {
        tab.loading.store(true, Ordering::SeqCst);
        let result = self.cdp(tab, "Page.navigate", json!({ "url": url }));
        // 没有 loaderId 是同一文档内的跳转；转成下载时网页不会变
        let settled = match &result {
            Ok(value) => value["loaderId"].is_null() || value["errorText"] == "net::ERR_ABORTED",
            Err(_) => true,
        };
        if settled {
            tab.loading.store(false, Ordering::SeqCst);
        }
        result.map(drop)
    }

    fn history(&self, tab: &Arc<AgentTab>, forward: bool) -> Result<(), String> {
        let history = self.cdp(tab, "Page.getNavigationHistory", json!({}))?;
        let current = history["currentIndex"].as_i64().unwrap_or(0);
        let entry = usize::try_from(current + if forward { 1 } else { -1 })
            .ok()
            .and_then(|at| history["entries"].get(at))
            .and_then(|entry| entry["id"].as_i64())
            .ok_or(NO_HISTORY)?;
        let before = tab.url_text();
        self.cdp(
            tab,
            "Page.navigateToHistoryEntry",
            json!({ "entryId": entry }),
        )?;
        // 同一文档内的历史没有加载过程：等到网址变了或开始加载为止，最多 1.5 秒
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline
            && !tab.loading.load(Ordering::SeqCst)
            && tab.url_text() == before
            && tab.live.load(Ordering::SeqCst)
        {
            std::thread::sleep(Duration::from_millis(30));
        }
        Ok(())
    }

    fn cdp(&self, tab: &Arc<AgentTab>, method: &str, params: Value) -> Result<Value, String> {
        self.tab_request(tab, "cdp", json!({ "method": method, "params": params }))
    }

    fn focus_main(&self) -> Result<(), String> {
        Ok(())
    }

    fn child_focused(&self, _: &Arc<AgentTab>) -> bool {
        false
    }

    fn live_webviews(&self) -> usize {
        0
    }

    fn dev_url(&self) -> Option<tauri::Url> {
        None
    }

    fn resolve_dialog(&self, _: &Arc<AgentTab>, _: bool, _: Option<String>) -> Result<(), String> {
        Err("网页对话框由用户在浏览器里回答".into())
    }

    fn user(&self) -> Option<&dyn UserHooks> {
        Some(self)
    }
}

impl UserBrowser {
    fn drop_tab(&self, tab: &Arc<AgentTab>, op: &str) {
        let Some(link) = lock(&self.links).remove(&tab.id) else {
            return;
        };
        if let Some(conn) = self.conn_of(&link) {
            conn.post(op, json!({ "tab": link.key }));
        }
    }
}
