//! 用户自己的 Chrome / Edge（ADR-0155）在共用工具里的差异：网站核对、新标签在后台打开、
//! 窗口最小化时由扩展代开链接。内置浏览器的平台不实现 [`UserHooks`]，这些分支都不走。
//!
//! 判断点中的元素、要不要带 Ctrl、遮住网页读到的 Ctrl 都在这里（外壳）；需要抢时间的
//! 重新最小化、切回标签、建标签由扩展做（docs/protocols/browser-extension.md）。

use super::tools::ToolError;
use super::{AgentTab, Op};
use serde_json::{json, Value};
use std::sync::Arc;

/// 用户浏览器平台额外提供的能力。
pub trait UserHooks: Send + Sync {
    /// `open`：选浏览器、等扩展连接（至少 40 秒）、在后台建标签并放进会话的组。
    fn open_tab(
        &self,
        tab: &Arc<AgentTab>,
        url: &str,
        browser: Option<&str>,
        op: &Op,
    ) -> Result<(), ToolError>;
    /// 每个带标签的操作开始前：连上调试、更新组名、开 32×32 录制。
    fn prepare(&self, tab: &Arc<AgentTab>, op: &Op) -> Result<(), ToolError>;
    /// 操作结束：停录制（调试保持到一轮结束）。
    fn finish(&self, tab: &Arc<AgentTab>);
    /// 点击或按键之前调用：返回窗口是不是最小化。扩展同时记下这个状态，网页随后打开
    /// 新标签时据此决定要不要收回窗口。
    fn input_begin(&self, tab: &Arc<AgentTab>) -> bool;
    /// 窗口最小化时由扩展在后台打开链接。`referrer` 为 None 时不带来源页地址；
    /// `direct` 为 true 时直接用网址建标签（同协议同主机）。
    fn open_link(
        &self,
        tab: &Arc<AgentTab>,
        url: &str,
        referrer: Option<&str>,
        direct: bool,
    ) -> Result<(), ToolError>;
    /// 标签已经不能再操作的原因：被关掉、拖出组、用户点了「取消」、连接断开。
    /// 操作中途发生时用它代替动作自己报的错误。
    fn fault(&self, tab: &Arc<AgentTab>, op: &Op) -> Option<ToolError>;
    /// 向浏览器查一次标签当前的网址并记到 `tab.url`；查不到时返回记下的值。
    fn current_url(&self, tab: &Arc<AgentTab>) -> String;
    /// 列表里显示的浏览器名（`chrome` 或 `edge`）。
    fn browser_of(&self, tab: &Arc<AgentTab>) -> &'static str;
    /// 没建标签前按当前设置与运行状态推算 `open` 会选哪个浏览器（仅用于工具行显示）。
    fn pick_browser(&self, _browser: Option<&str>) -> Option<&'static str> {
        None
    }
    /// 一轮结束：断开这个会话（`actor` 为 None 时整个绑定）标签上的调试，标签保留。
    fn finish_turn(
        &self,
        state: &Arc<super::AgentBrowserState>,
        binding_id: &str,
        actor: Option<&str>,
    );
}

/// 平台的 `history` 用它表示没有可前进或后退的历史。
pub const NO_HISTORY: &str = "no_history";

/// 用户浏览器平台的 CDP 错误写成 `<错误码>|<原因>`，工具层据此还原错误码。
pub fn platform_error(error: &str) -> Option<ToolError> {
    let (code, message) = error.split_once('|')?;
    let (code, hint): (&'static str, &str) = match code {
        "not_connected" => ("not_connected", "确认浏览器已打开、扩展已启用后重试"),
        "extension_not_installed" => (
            "extension_not_installed",
            "请用户在设置 › 浏览器里重新安装扩展",
        ),
        "version_mismatch" => ("version_mismatch", "请用户更新提示里说的那一边"),
        "user_cancelled" => (
            "user_cancelled",
            "用户点了浏览器提示条上的「取消」；本轮不要再操作这个浏览器，等用户的下一条消息",
        ),
        "site_changed" => ("site_changed", "重新调用，按新网站确认后再操作"),
        "tab_closed" => ("tab_closed", "需要时用 open 重新打开"),
        "tab_ungrouped" => ("tab_ungrouped", "需要时用 open 重新打开"),
        "devtools_attached" => (
            "devtools_attached",
            "开发者工具正连着这个标签，请用户关掉后重试",
        ),
        "dialog_open" => (
            "dialog_open",
            "网页弹出了对话框，要等用户在浏览器里回答；之后重新 read",
        ),
        "command_too_large" => ("command_too_large", "缩短输入的文字后重试"),
        "browser_unavailable" => (
            "browser_unavailable",
            "换一个已开启的浏览器，或请用户在设置里开启",
        ),
        "browser_disabled" => ("browser_disabled", "用户在设置里关掉了这个浏览器"),
        "cancelled" => ("cancelled", ""),
        _ => return None,
    };
    let error = ToolError::new(code, message.to_string());
    Some(if hint.is_empty() {
        error
    } else {
        error.hint(hint)
    })
}

/// 不可再操作的标签用具体原因作为错误说明，不把「标签已不能操作」这类内部概括给用户看。
pub fn gone_message(code: &str) -> &'static str {
    match code {
        "tab_closed" => "用户关掉了这个标签",
        "tab_ungrouped" => "用户把标签拖出了 Nocturne 的组",
        "browser_disabled" => "用户在设置里关掉了这个浏览器",
        _ => "标签已不能操作",
    }
}

/// site 主体的身份：小写主机名，非默认端口一并计入；只认 http 和 https。
/// 与 packages/core/src/protocol/site.ts 的 siteOf 同一口径。
pub fn site_of(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

/// 权限层判定之前查标签所在的网站，返回主机名、路径和所属浏览器（确认卡显示，不含查询参数）。
/// 浏览器此刻连不上时用记下的网址，执行前还会再核对。
pub fn tab_site(
    state: &Arc<super::AgentBrowserState>,
    hooks: &dyn UserHooks,
    binding_id: &str,
    actor: &str,
    tab_id: &str,
) -> Result<(String, String, &'static str), ToolError> {
    if let Some(error) = state
        .gone_code(tab_id)
        .and_then(|code| platform_error(&format!("{code}|{}", gone_message(code))))
    {
        return Err(error);
    }
    let tab = state
        .tab(tab_id)
        .filter(|tab| tab.binding_id == binding_id && tab.actor == actor)
        .ok_or_else(|| {
            ToolError::new("tab_not_found", "没有这个标签").hint("用 list_tabs 查看自己的标签")
        })?;
    let mut url = hooks.current_url(&tab);
    if url.is_empty() {
        url = tab.url_text();
    }
    let site = site_of(&url).ok_or_else(|| site_changed(&tab, None))?;
    let path = tauri::Url::parse(&url).map_or_else(|_| String::new(), |url| url.path().into());
    Ok((site, path, hooks.browser_of(&tab)))
}

/// 查标签所属浏览器（`navigate` 即使标签停在非 http(s) 地址也要知道是哪一个浏览器）。
pub fn tab_browser(
    state: &Arc<super::AgentBrowserState>,
    hooks: &dyn UserHooks,
    binding_id: &str,
    actor: &str,
    tab_id: &str,
) -> Option<&'static str> {
    let tab = state
        .tab(tab_id)
        .filter(|tab| tab.binding_id == binding_id && tab.actor == actor)?;
    let name = hooks.browser_of(&tab);
    (!name.is_empty()).then_some(name)
}

pub fn site_changed(tab: &Arc<AgentTab>, site: Option<&str>) -> ToolError {
    match site {
        Some(site) => ToolError::new(
            "site_changed",
            format!("标签现在在 {site}，与确认过的网站不同"),
        )
        .hint("重新调用，按新网站确认后再操作")
        .data(json!({ "tabId": tab.id, "site": site })),
        None => ToolError::new("site_unsupported", "标签不在 http 或 https 网页上")
            .hint("用 navigate 打开 http(s) 网址，或 close_tab 关闭")
            .data(json!({ "tabId": tab.id })),
    }
}

/// 操作之前：网址的主机名必须在权限层判定通过的名单里。
pub fn check_site(tab: &Arc<AgentTab>, op: &Op, url: &str) -> Result<String, ToolError> {
    let sites = op
        .meta
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .sites
        .clone();
    let Some(sites) = sites else {
        return Err(
            ToolError::new("site_unverified", "没有收到权限层确认过的网站").hint("重新调用"),
        );
    };
    let site = site_of(url);
    match &site {
        Some(site) if sites.iter().any(|allowed| allowed == site) => Ok(site.clone()),
        _ => Err(site_changed(tab, site.as_deref())),
    }
}

/// 操作之后网页跳到了别的网站：只交回新的主机名，不交标题、正文和截图。
pub fn host_only(tab: &Arc<AgentTab>, site: Option<&str>) -> super::tools::ToolOutcome {
    let shown = site.unwrap_or("非 http(s) 地址");
    super::tools::ToolOutcome {
        text: format!(
            "动作已派发，网页现在在 {shown}，与确认过的网站不同；继续操作时会重新确认 tabId={}",
            tab.id
        ),
        structured: json!({ "tabId": tab.id, "site": site, "outcome": "site_changed" }),
        images: Vec::new(),
    }
}

/// 点中元素的分类结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    /// 照常操作，不带 Ctrl
    Plain,
    /// 松开鼠标或按回车时带 Ctrl，网页读到的 Ctrl 仍是没按下
    Ctrl,
    /// 窗口最小化：拦下默认动作，由扩展在后台打开链接（同时也带 Ctrl）
    Own,
}

/// 在点中的节点上运行：判断带不带 Ctrl，必要时装上遮 Ctrl 和拦链接的监听。
/// 参数：mode（"click" | "enter"）、minimized（窗口在操作前是否最小化）。
/// 返回 {kind:"plain"|"ctrl"|"own"}。监听由 [`CLEANUP`] 撤掉。
pub const CLASSIFY: &str = r#"function(mode, minimized){
  const doc = this.ownerDocument || this;
  const w = doc.defaultView;
  if (!w) return { kind: "plain" };
  let e = this.nodeType === 1 ? this : this.parentElement;
  if (!e) return { kind: "plain" };
  if (/^(iframe|frame|object|embed)$/.test(e.localName)) return { kind: "plain" };
  const up = (n) => n.parentElement || (n.parentNode instanceof w.ShadowRoot ? n.parentNode.host : null);
  const hit = e;
  for (let n = e; n; n = up(n)) {
    if (n.localName === "label" && n.control) { e = n.control; break; }
    if (/^(a|button|input|select|textarea)$/.test(n.localName)) break;
  }
  const base = () => { const b = doc.querySelector("base[target]"); return b ? b.getAttribute("target") : ""; };
  const blank = (t) => (t || "").trim().toLowerCase() === "_blank";
  const linkTarget = (a) => (a.hasAttribute("target") ? a.getAttribute("target") : base());
  const formTarget = (form, by) =>
    by && by.hasAttribute("formtarget") ? by.getAttribute("formtarget")
      : form.hasAttribute("target") ? form.getAttribute("target") : base();
  const isSubmit = (n) =>
    (n.localName === "button" && (n.getAttribute("type") || "submit").toLowerCase() === "submit") ||
    (n.localName === "input" && /^(submit|image)$/i.test(n.type));
  const singleLine = (n) => n.localName === "input" &&
    !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/i.test(n.type);
  let link = null, submit = null, plainButton = false;
  for (let n = e; n; n = up(n)) {
    if ((n.localName === "a" || n.localName === "area") && n.hasAttribute("href")) { link = n; break; }
    if (isSubmit(n) && n.form) { submit = n; break; }
    if (n.localName === "button" || (n.localName === "input" && /^(button|reset)$/i.test(n.type))) { plainButton = true; break; }
  }
  let kind;
  if (mode === "enter") {
    if (link) kind = blank(linkTarget(link)) ? "ctrl" : "plain";
    else if (submit) kind = blank(formTarget(submit.form, submit)) ? "ctrl" : "plain";
    else if (plainButton) kind = "ctrl";
    else if (singleLine(e)) kind = e.form ? (blank(formTarget(e.form, null)) ? "ctrl" : "plain") : "ctrl";
    else kind = "plain";
  } else if (link) kind = blank(linkTarget(link)) ? "ctrl" : "plain";
  else if (submit) kind = blank(formTarget(submit.form, submit)) ? "ctrl" : "plain";
  else kind = "ctrl";
  if (kind === "plain") return { kind };
  if (w !== w.top) {
    let same = false;
    try { same = w.top.location.origin === w.location.origin; } catch (_) {}
    if (!same) return { kind: "plain" };
  }
  const KEY = "__nocturneInput";
  if (w[KEY]) w[KEY]();
  const rel = link ? (link.getAttribute("rel") || "").toLowerCase().split(/\s+/) : [];
  let href = null;
  if (mode === "click" && minimized && link && link.localName === "a" && /^https?:$/.test(link.protocol) &&
      !link.hasAttribute("download") && !link.hasAttribute("ping") && !rel.includes("opener")) {
    kind = "own";
    href = link.href;
    w.__nocturneLink = link;
  }
  const undo = [];
  const match = (ev) => ev.isTrusted && (mode === "click"
    ? /^(pointerup|mouseup|click)$/.test(ev.type)
    : (ev.key === "Enter" || ev.type === "click")) &&
    ev.composedPath().some(n => n === hit || n === e || n === link || n === submit);
  w.__nocturneMatch = match;
  const patch = (proto, name, value) => {
    const old = Object.getOwnPropertyDescriptor(proto, name);
    if (!old) return;
    Object.defineProperty(proto, name, { ...old, ...value });
    undo.push(() => Object.defineProperty(proto, name, old));
  };
  for (const proto of [w.MouseEvent.prototype, w.KeyboardEvent.prototype]) {
    const ctrl = Object.getOwnPropertyDescriptor(proto, "ctrlKey");
    const state = Object.getOwnPropertyDescriptor(proto, "getModifierState");
    if (ctrl) patch(proto, "ctrlKey", { get() { return match(this) ? false : ctrl.get.call(this); } });
    if (state) patch(proto, "getModifierState", { value(key) { return match(this) && key === "Control" ? false : state.value.call(this, key); } });
  }
  w.__nocturneUndo = undo;
  w[KEY] = () => { while (undo.length) undo.pop()(); delete w[KEY]; delete w.__nocturneLink; delete w.__nocturneUndo; delete w.__nocturneMatch; };
  return { kind, href, page: doc.URL };
}"#;

/// 窗口最小化时拦下这次点击的默认动作（[`CLASSIFY`] 返回 own 且外壳确认能代开之后才装）。
/// 捕获阶段监听，网页自己的点击处理就算截住事件也照样由扩展代开；网页自己取消了默认动作时结果为 null。
pub const ARM_OWN: &str = r#"function(){
  const doc = this.ownerDocument || this;
  const w = doc.defaultView;
  const at = w && w.__nocturneLink;
  const undo = w && w.__nocturneUndo;
  if (!at || !undo) return false;
  w.__nocturneOwn = new w.Promise((resolve) => {
    const ownKind = (from, to) => {
      try {
        const a = new URL(from), b = new URL(to);
        if (!/^https?:$/.test(b.protocol)) return "";
        const ah = a.hostname.toLowerCase(), bh = b.hostname.toLowerCase();
        if (a.protocol === b.protocol && ah === bh) return "direct";
        const ip = (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.startsWith("[");
        const two = (h) => h.replace(/\.$/, "").split(".").slice(-2).join(".");
        return (ip(ah) || ip(bh) ? ah !== bh : two(ah) !== two(bh)) ? "cross" : "";
      } catch (_) { return ""; }
    };
    const handler = (ev) => {
      if (!w.__nocturneMatch(ev)) return;
      w.removeEventListener("click", handler, false);
      if (ev.defaultPrevented) { resolve({ handled: false }); return; }
      const rel = (at.getAttribute("rel") || "").toLowerCase().split(/\s+/);
      const destination = at.href && /^https?:$/.test(at.protocol) && !at.hasAttribute("download") &&
        !at.hasAttribute("ping") && !rel.includes("opener") ? at.href : "";
      if (!destination || !ownKind(doc.URL, destination)) { resolve({ handled: false }); return; }
      let stopped = false;
      ev.preventDefault();
      Object.defineProperty(ev, "defaultPrevented", { get: () => stopped, configurable: true });
      Object.defineProperty(ev, "preventDefault", { value: () => { stopped = true; }, configurable: true });
      Object.defineProperty(ev, "returnValue", { get: () => !stopped, set: (v) => { if (v === false) stopped = true; }, configurable: true });
      w.setTimeout(() => {
        if (stopped) return resolve(null);
        const metas = doc.querySelectorAll('meta[name="referrer" i]');
        const meta = metas.length ? (metas[metas.length - 1].getAttribute("content") || "") : "";
        resolve({
          handled: true,
          url: at.href,
          from: doc.URL,
          noreferrer: (at.getAttribute("rel") || "").toLowerCase().split(/\s+/).includes("noreferrer"),
          policy: at.getAttribute("referrerpolicy") || meta || null,
        });
      }, 0);
    };
    // 捕获阶段先于网页自己的点击处理；网页 stopPropagation/stopImmediatePropagation 也拦不住
    w.addEventListener("click", handler, true);
    undo.push(() => w.removeEventListener("click", handler, true));
  });
  return true;
}"#;

/// 撤掉 [`CLASSIFY`] 装上的监听和改动；输入命令返回后立即调用，没有触发的也撤掉。
pub const CLEANUP: &str =
    "function(){ const w=(this.ownerDocument||this).defaultView; if (w && w.__nocturneInput) w.__nocturneInput(); return true; }";

/// 等 [`CLASSIFY`] 拦下的点击：网页自己的点击处理跑完之后才读网址。
pub const OWN_RESULT: &str = "function(){ const w=(this.ownerDocument||this).defaultView; const p=w&&w.__nocturneOwn; if (!p) return null; delete w.__nocturneOwn; return Promise.race([p, new Promise((r)=>w.setTimeout(()=>r(null),2000))]); }";

/// [`CLASSIFY`] 的结果：分类、代开候选的网址、当前网页地址。
pub fn delivery_of(value: &Value) -> (Delivery, Option<String>, Option<String>) {
    let result = value.pointer("/result/value");
    let text = |key: &str| {
        result
            .and_then(|r| r.get(key))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let kind = match result.and_then(|r| r.get("kind")).and_then(Value::as_str) {
        Some("ctrl") => Delivery::Ctrl,
        Some("own") => Delivery::Own,
        _ => Delivery::Plain,
    };
    (kind, text("href"), text("page"))
}

/// 扩展代开链接的方式（ADR-0155 第 6 节）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnOpen {
    /// 协议和主机名都与当前网页相同：直接用网址建标签
    Direct,
    /// 确定是另一个网站：先建空白标签，再带来源页地址（可能为空）导航
    CrossSite(Option<String>),
}

fn is_ip(host: &str) -> bool {
    host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok()
}

fn last_two(host: &str) -> String {
    let labels: Vec<&str> = host.trim_end_matches('.').rsplitn(3, '.').collect();
    labels
        .iter()
        .take(2)
        .rev()
        .cloned()
        .collect::<Vec<_>>()
        .join(".")
}

/// 判断代开的方式。拿不准是不是同一个网站（主机名不同但末尾两段相同等）时返回 None，
/// 调用方照常点击并收回窗口。
pub fn own_open(from: &str, to: &str) -> Option<OwnOpen> {
    let from_url = tauri::Url::parse(from).ok()?;
    let to_url = tauri::Url::parse(to).ok()?;
    if !matches!(to_url.scheme(), "http" | "https") {
        return None;
    }
    let from_host = from_url.host_str()?.to_ascii_lowercase();
    let to_host = to_url.host_str()?.to_ascii_lowercase();
    if from_url.scheme() == to_url.scheme() && from_host == to_host {
        return Some(OwnOpen::Direct);
    }
    let certain = if is_ip(&from_host) || is_ip(&to_host) {
        from_host != to_host
    } else {
        last_two(&from_host) != last_two(&to_host)
    };
    certain.then_some(OwnOpen::CrossSite(None))
}

/// 跨站导航时给的来源页地址，最多到 origin，不比真实点击多。
/// 网页的策略看不全（响应头）时不传：只在链接自己的 referrerpolicy 或网页的
/// `<meta name="referrer">` 写明了策略时才计算。
pub fn cross_site_referrer(
    from: &str,
    to: &str,
    noreferrer: bool,
    policy: Option<&str>,
) -> Option<String> {
    if noreferrer {
        return None;
    }
    let policy = policy?.trim().to_ascii_lowercase();
    let from_url = tauri::Url::parse(from).ok()?;
    let to_url = tauri::Url::parse(to).ok()?;
    if !matches!(from_url.scheme(), "http" | "https") {
        return None;
    }
    let downgrade = from_url.scheme() == "https" && to_url.scheme() == "http";
    let origin = from_url.origin().ascii_serialization();
    let send = match policy.as_str() {
        "no-referrer" | "same-origin" => false,
        "strict-origin" | "strict-origin-when-cross-origin" | "no-referrer-when-downgrade" => {
            !downgrade
        }
        "origin" | "origin-when-cross-origin" | "unsafe-url" => true,
        _ => false,
    };
    send.then(|| format!("{origin}/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn site_matches_the_core_rules() {
        assert_eq!(
            site_of("https://GitHub.com/a?b=1").as_deref(),
            Some("github.com")
        );
        assert_eq!(
            site_of("https://github.com:443/").as_deref(),
            Some("github.com")
        );
        assert_eq!(
            site_of("http://github.com:443/").as_deref(),
            Some("github.com:443")
        );
        assert_eq!(
            site_of("https://github.com:8443/").as_deref(),
            Some("github.com:8443")
        );
        assert_eq!(
            site_of("https://www.github.com/").as_deref(),
            Some("www.github.com")
        );
        assert_eq!(
            site_of("https://例子.测试/").as_deref(),
            Some("xn--fsqu00a.xn--0zwm56d")
        );
        assert_eq!(site_of("http://[::1]:8080/").as_deref(), Some("[::1]:8080"));
        assert_eq!(site_of("about:blank"), None);
        assert_eq!(site_of("chrome://settings"), None);
        assert_eq!(site_of("file:///C:/a.html"), None);
    }

    #[test]
    fn own_open_splits_same_origin_cross_site_and_unsure() {
        assert_eq!(
            own_open("https://a.test/x", "https://a.test/y"),
            Some(OwnOpen::Direct)
        );
        assert_eq!(own_open("https://a.test/x", "http://a.test/y"), None);
        assert_eq!(
            own_open("https://a.example.com/", "https://b.example.com/"),
            None
        );
        assert_eq!(own_open("https://a.co.uk/", "https://b.co.uk/"), None);
        assert_eq!(
            own_open("https://a.example.com/", "https://other.org/"),
            Some(OwnOpen::CrossSite(None))
        );
        assert_eq!(
            own_open("http://127.0.0.1:1/", "http://localhost:1/"),
            Some(OwnOpen::CrossSite(None))
        );
        assert_eq!(own_open("https://a.test/", "javascript:alert(1)"), None);
    }

    #[test]
    fn referrer_is_at_most_the_origin_and_only_when_the_policy_is_known() {
        let from = "https://a.test/path?q=1";
        let to = "https://b.test/";
        assert_eq!(cross_site_referrer(from, to, false, None), None);
        assert_eq!(
            cross_site_referrer(from, to, true, Some("unsafe-url")),
            None
        );
        assert_eq!(
            cross_site_referrer(from, to, false, Some("no-referrer")),
            None
        );
        assert_eq!(
            cross_site_referrer(from, to, false, Some("same-origin")),
            None
        );
        assert_eq!(
            cross_site_referrer(from, to, false, Some("unsafe-url")).as_deref(),
            Some("https://a.test/")
        );
        assert_eq!(
            cross_site_referrer(from, to, false, Some("ORIGIN")).as_deref(),
            Some("https://a.test/")
        );
        assert_eq!(
            cross_site_referrer(from, to, false, Some("strict-origin-when-cross-origin"))
                .as_deref(),
            Some("https://a.test/")
        );
        assert_eq!(
            cross_site_referrer(from, "http://b.test/", false, Some("strict-origin")),
            None
        );
        assert_eq!(cross_site_referrer(from, to, false, Some("bogus")), None);
    }
}
