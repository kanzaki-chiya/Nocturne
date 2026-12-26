//! 用假的注册表、进程和扩展测外壳这一侧，不碰真实的注册表和浏览器。

use super::env::{find, Env};
use super::install::{registry_key, Install, HOST_EXE};
use super::link::{Conn, Sink, PROTOCOL};
use super::platform::choose;
use super::*;
use crate::agent_browser::tools::{call, CallCtx, ToolError, ToolOutcome};
use crate::agent_browser::CallMeta;
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::time::Instant;

#[derive(Default)]
struct FakeEnv {
    candidates: Mutex<HashMap<Kind, Vec<PathBuf>>>,
    products: Mutex<HashMap<PathBuf, String>>,
    running: Mutex<HashSet<PathBuf>>,
    launched: Mutex<Vec<PathBuf>>,
    launched_urls: Mutex<Vec<(PathBuf, String)>>,
    default: Mutex<Option<Kind>>,
    registry: Mutex<HashMap<String, String>>,
    writes: AtomicUsize,
    /// 启动后就算在运行
    start_on_launch: AtomicBool,
}

impl FakeEnv {
    fn install(&self, kind: Kind) -> PathBuf {
        let exe = PathBuf::from(format!(r"C:\fake\{}", kind.exe()));
        lock(&self.candidates).insert(kind, vec![exe.clone()]);
        lock(&self.products).insert(exe.clone(), kind.product().into());
        exe
    }
}

impl Env for FakeEnv {
    fn candidates(&self, kind: Kind) -> Vec<PathBuf> {
        lock(&self.candidates)
            .get(&kind)
            .cloned()
            .unwrap_or_default()
    }
    fn product_name(&self, exe: &Path) -> Option<String> {
        lock(&self.products).get(exe).cloned()
    }
    fn running(&self, exe: &Path) -> bool {
        lock(&self.running).contains(exe)
    }
    fn default_browser(&self) -> Option<Kind> {
        *lock(&self.default)
    }
    fn launch(&self, exe: &Path) -> Result<(), String> {
        lock(&self.launched).push(exe.to_path_buf());
        if self.start_on_launch.load(Ordering::SeqCst) {
            lock(&self.running).insert(exe.to_path_buf());
        }
        Ok(())
    }
    fn launch_url(&self, exe: &Path, url: &str) -> Result<(), String> {
        lock(&self.launched_urls).push((exe.to_path_buf(), url.to_string()));
        Ok(())
    }
    fn write_key(&self, key: &str, value: &str) -> Result<(), String> {
        self.writes.fetch_add(1, Ordering::SeqCst);
        lock(&self.registry).insert(key.into(), value.into());
        Ok(())
    }
    fn read_key(&self, key: &str) -> Option<String> {
        lock(&self.registry).get(key).cloned()
    }
    fn delete_key(&self, key: &str) {
        self.writes.fetch_add(1, Ordering::SeqCst);
        lock(&self.registry).remove(key);
    }
}

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("nct-user-browser-{}", random_hex(8).unwrap()));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Rig {
    env: Arc<FakeEnv>,
    browser: Arc<UserBrowser>,
    dir: TempDir,
    notified: Arc<AtomicUsize>,
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.browser.shutdown();
    }
}

fn options(dir: &Path, env: &Arc<FakeEnv>, pipe: String, notified: &Arc<AtomicUsize>) -> Options {
    let source = dir.join("bundle").join(HOST_EXE);
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, b"host v1").unwrap();
    let notified = Arc::clone(notified);
    Options {
        env: env.clone(),
        install: Install {
            source,
            root: dir.join("data").join("host"),
            version: "1.2.3".into(),
            name: "test.nocturne",
            extensions: vec!["aaaa".into(), "bbbb".into()],
            pipe,
            app: PathBuf::from(r"C:\Nocturne\nocturne.exe"),
        },
        settings: dir.join("data").join("settings.json"),
        register: true,
        available: Kind::ALL.to_vec(),
        wait: Duration::from_millis(400),
        notify: Box::new(move || {
            notified.fetch_add(1, Ordering::SeqCst);
        }),
        open_app: Box::new(|| {}),
    }
}

fn unique_pipe() -> String {
    format!("nocturne-test-{}", random_hex(12).unwrap())
}

fn rig() -> Rig {
    let dir = TempDir::new();
    let env = Arc::new(FakeEnv::default());
    for kind in Kind::ALL {
        env.install(kind);
    }
    let notified = Arc::default();
    let browser = UserBrowser::new(options(&dir.0, &env, unique_pipe(), &notified)).unwrap();
    Rig {
        env,
        browser,
        dir,
        notified,
    }
}

type Handler = dyn Fn(&str, &Value) -> Result<Value, (String, String)> + Send + Sync;

/// 假的扩展：收到请求后在自己的线程里回复，和真的一样不会在发送时同步回调。
struct FakeExtension {
    sent: Arc<Mutex<Vec<Value>>>,
    closed: Arc<AtomicBool>,
    conn: Arc<Conn>,
    browser: Arc<UserBrowser>,
}

struct FakeSink {
    out: Mutex<Sender<Value>>,
    closed: Arc<AtomicBool>,
}
impl Sink for FakeSink {
    fn send(&self, body: &[u8]) -> std::io::Result<()> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(std::io::ErrorKind::BrokenPipe.into());
        }
        lock(&self.out)
            .send(serde_json::from_slice(body).unwrap())
            .map_err(|_| std::io::ErrorKind::BrokenPipe.into())
    }
    fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

fn hello(kind: &str, profile: &str) -> Value {
    json!({
        "type": "hello", "protocol": PROTOCOL, "extVersion": "1.0.0",
        "browser": kind, "profile": profile, "focused": 1, "tabs": []
    })
}

/// 网页的假状态：标签此刻的网址由测试改。
#[derive(Default)]
struct Page {
    url: Mutex<String>,
    title: Mutex<String>,
}

fn page_handler(page: Arc<Page>) -> Arc<Handler> {
    Arc::new(move |op, body| {
        let info =
            || json!({ "url": *lock(&page.url), "title": *lock(&page.title), "loading": false });
        Ok(match op {
            "open" => {
                *lock(&page.url) = body["url"].as_str().unwrap().into();
                info()
            }
            "prepare" | "info" => info(),
            "input" => json!({ "minimized": false }),
            "cdp" => canned(body["method"].as_str().unwrap(), &body["params"]),
            _ => Value::Null,
        })
    })
}

fn canned(method: &str, _: &Value) -> Value {
    match method {
        "Accessibility.getFullAXTree" => json!({ "nodes": [
            { "nodeId": "0", "ignored": false, "role": { "value": "RootWebArea" },
              "name": { "value": "秘密标题" }, "childIds": ["1"] },
            { "nodeId": "1", "ignored": false, "role": { "value": "button" },
              "name": { "value": "发送" }, "backendDOMNodeId": 7, "childIds": [] }
        ] }),
        "DOM.getBoxModel" => {
            json!({ "model": { "content": [0, 0, 20, 0, 20, 10, 0, 10], "border": [0, 0, 20, 0, 20, 10, 0, 10] } })
        }
        "DOM.getNodeForLocation" => json!({ "backendNodeId": 7 }),
        "DOM.resolveNode" => json!({ "object": { "objectId": "o1" } }),
        "Page.getLayoutMetrics" => {
            json!({ "cssVisualViewport": { "clientWidth": 800, "clientHeight": 600 } })
        }
        "Page.captureScreenshot" => {
            json!({ "data": crate::agent_browser::testing::PNG_1X1_BASE64 })
        }
        "Runtime.callFunctionOn" => json!({ "result": { "value": { "kind": "plain" } } }),
        "Page.navigate" => json!({ "loaderId": "L", "frameId": "F" }),
        _ => json!({ "result": { "value": 1 } }),
    }
}

fn connect(rig: &Rig, kind: &str, profile: &str, handler: Arc<Handler>) -> FakeExtension {
    try_connect(&rig.browser, hello(kind, profile), handler).unwrap()
}

fn try_connect(
    browser: &Arc<UserBrowser>,
    hello: Value,
    handler: Arc<Handler>,
) -> Result<FakeExtension, Value> {
    let (tx, rx) = channel::<Value>();
    let closed = Arc::new(AtomicBool::new(false));
    let sent = Arc::new(Mutex::new(Vec::new()));
    let sink = FakeSink {
        out: Mutex::new(tx),
        closed: Arc::clone(&closed),
    };
    let conn = browser.hello(&hello, Box::new(sink))?;
    let (log, target, replying) = (
        Arc::clone(&sent),
        Arc::downgrade(browser),
        Arc::downgrade(&conn),
    );
    std::thread::spawn(move || {
        while let Ok(message) = rx.recv() {
            lock(&log).push(message.clone());
            if message["type"] != "req" {
                continue;
            }
            let reply = match handler(message["op"].as_str().unwrap(), &message) {
                Ok(result) if result == "hang" => continue,
                Ok(result) => json!({ "type": "res", "id": message["id"], "result": result }),
                Err((code, text)) => json!({
                    "type": "res", "id": message["id"], "error": { "code": code, "message": text }
                }),
            };
            let (Some(browser), Some(conn)) = (target.upgrade(), replying.upgrade()) else {
                break;
            };
            browser.message(&conn, &reply);
        }
    });
    Ok(FakeExtension {
        sent,
        closed,
        conn,
        browser: Arc::clone(browser),
    })
}

impl FakeExtension {
    fn event(&self, name: &str, mut body: Value) {
        body["type"] = json!("event");
        body["event"] = json!(name);
        self.browser.message(&self.conn, &body);
    }
    fn ops(&self, op: &str) -> Vec<Value> {
        lock(&self.sent)
            .iter()
            .filter(|message| message["op"] == op)
            .cloned()
            .collect()
    }
    fn cdp(&self, method: &str) -> Vec<Value> {
        self.ops("cdp")
            .into_iter()
            .filter(|message| message["method"] == method)
            .map(|message| message["params"].clone())
            .collect()
    }
    fn wait_op(&self, op: &str) {
        let started = Instant::now();
        while self.ops(op).is_empty() {
            assert!(started.elapsed() < Duration::from_secs(5), "没有等到 {op}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// 已经启用并连上的浏览器。
fn ready(rig: &Rig, kind: &str, profile: &str, handler: Arc<Handler>) -> FakeExtension {
    let kind_value = Kind::parse(kind).unwrap();
    lock(&rig.env.running).insert(PathBuf::from(format!(r"C:\fake\{}", kind_value.exe())));
    rig.browser.consent(kind_value).unwrap();
    connect(rig, kind, profile, handler)
}

/// 一个会话的调用者。
struct Session<'a> {
    rig: &'a Rig,
    binding: String,
    root: String,
    actor: String,
    turn: String,
    next: AtomicUsize,
}

fn session<'a>(rig: &'a Rig, root: &str) -> Session<'a> {
    let (binding, _) = rig.browser.agents().open_binding(root).unwrap();
    Session {
        rig,
        binding,
        root: root.into(),
        actor: root.into(),
        turn: "t1".into(),
        next: AtomicUsize::new(0),
    }
}

impl Session<'_> {
    fn call(
        &self,
        sites: Option<&[&str]>,
        name: &str,
        args: Value,
    ) -> Result<ToolOutcome, ToolError> {
        let agents = self.rig.browser.agents();
        let id = format!(
            "{}-{}",
            self.actor,
            self.next.fetch_add(1, Ordering::SeqCst)
        );
        let op = agents.begin_call(&self.binding, &id, &id).unwrap();
        *lock(&op.meta) = CallMeta {
            turn: self.turn.clone(),
            sites: sites.map(|sites| sites.iter().map(|site| site.to_string()).collect()),
            title: Some("整理文档".into()),
        };
        let mut ctx = CallCtx {
            binding_id: self.binding.clone(),
            root: self.root.clone(),
            actor: self.actor.clone(),
            op,
        };
        let result = call(agents, &mut ctx, name, &args);
        agents.end_call(&self.binding, &id);
        result
    }
    fn open(&self) -> String {
        let out = self
            .call(
                Some(&["a.test"]),
                "open",
                json!({ "url": "https://a.test/x" }),
            )
            .unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
        out.structured["tabId"].as_str().unwrap().to_string()
    }
    fn code(&self, sites: Option<&[&str]>, name: &str, args: Value) -> &'static str {
        match self.call(sites, name, args) {
            Ok(outcome) => panic!("应当失败：{}", outcome.text),
            Err(error) => error.code,
        }
    }
}

fn is_listening(pipe: &str) -> bool {
    pipe::connect(pipe).is_ok()
}

/// 已关闭的管道在另一个线程释放旧客户端前还可能瞬时可连；限定时间内必须彻底关掉。
fn not_listening(pipe: &str) -> bool {
    for _ in 0..200 {
        if !is_listening(pipe) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

// ── 两个开关都关时什么都不做 ──

#[test]
fn does_nothing_while_both_browsers_are_off() {
    let rig = rig();
    rig.browser.start().unwrap();
    assert_eq!(rig.env.writes.load(Ordering::SeqCst), 0, "不碰注册表");
    assert!(!rig.dir.0.join("data").exists(), "不复制本机程序，不写设置");
    assert!(not_listening(&rig.browser.install.pipe));
    assert!(not_listening(&rig.browser.control_pipe));
    assert!(rig.browser.agents().server_port().is_none());
    assert!(lock(&rig.env.launched).is_empty());
    // 凭证每次都给，但地址上什么都没有
    let (key, value) = rig.browser.bootstrap();
    assert_eq!(key, BOOTSTRAP_ENV);
    let value: Value = serde_json::from_str(&value).unwrap();
    assert_eq!(value["version"], 1);
    assert_eq!(value["pipe"], rig.browser.control_pipe.as_str());
    // 没启用时扩展连进来也不认
    let error = try_connect(
        &rig.browser,
        hello("chrome", "p"),
        page_handler(Arc::default()),
    )
    .err()
    .unwrap();
    assert_eq!(error["code"], "not_enabled");
    assert_eq!(rig.browser.settings(), Settings::default());
}

// ── 登记与版本文件夹 ──

#[test]
fn consent_places_a_versioned_copy_and_registers_only_that_browser() {
    let rig = rig();
    rig.browser.consent(Kind::Edge).unwrap();
    let registry = lock(&rig.env.registry).clone();
    let key = r"Software\Microsoft\Edge\NativeMessagingHosts\test.nocturne";
    assert_eq!(registry.keys().collect::<Vec<_>>(), [key]);
    let manifest_path = PathBuf::from(&registry[key]);
    let folder = manifest_path.parent().unwrap();
    assert!(folder
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("1.2.3-"));
    let manifest: Value = serde_json::from_slice(&std::fs::read(&manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["name"], "test.nocturne");
    assert_eq!(manifest["type"], "stdio");
    assert_eq!(
        manifest["allowed_origins"],
        json!(["chrome-extension://aaaa/", "chrome-extension://bbbb/"])
    );
    let exe = PathBuf::from(manifest["path"].as_str().unwrap());
    assert_eq!(std::fs::read(&exe).unwrap(), b"host v1");
    let config: Value =
        serde_json::from_slice(&std::fs::read(folder.join("config.json")).unwrap()).unwrap();
    assert_eq!(config["pipe"], rig.browser.install.pipe.as_str());
    assert_eq!(config["app"], r"C:\Nocturne\nocturne.exe");
    assert!(is_listening(&rig.browser.install.pipe));
    // 还没有开关打开：模型看不到工具
    assert!(not_listening(&rig.browser.control_pipe));
    assert!(rig.browser.agents().server_port().is_none());
}

#[test]
fn update_moves_the_registration_and_keeps_folders_still_in_use() {
    let dir = TempDir::new();
    let env = FakeEnv::default();
    let mut install = options(&dir.0, &Arc::default(), "p".into(), &Arc::default()).install;
    install.register(&env, Kind::Chrome).unwrap();
    let old = PathBuf::from(
        env.read_key(&registry_key(Kind::Chrome, install.name))
            .unwrap(),
    );
    let writes = env.writes.load(Ordering::SeqCst);
    install.register(&env, Kind::Chrome).unwrap();
    assert_eq!(
        env.writes.load(Ordering::SeqCst),
        writes,
        "没有变化时不重写登记"
    );

    // 旧程序还被浏览器占用（以不允许删除的方式打开）
    let old_exe = old.with_file_name(HOST_EXE);
    let held = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .open(&old_exe)
            .unwrap()
    };
    install.version = "1.3.0".into();
    std::fs::write(&install.source, b"host v2").unwrap();
    install.register(&env, Kind::Chrome).unwrap();
    let new = PathBuf::from(
        env.read_key(&registry_key(Kind::Chrome, install.name))
            .unwrap(),
    );
    assert_ne!(old, new);
    assert_eq!(
        std::fs::read(new.with_file_name(HOST_EXE)).unwrap(),
        b"host v2"
    );
    assert!(old_exe.exists() && old.exists(), "占用中的旧版本整个留着");

    drop(held);
    install.register(&env, Kind::Chrome).unwrap();
    assert!(!old.parent().unwrap().exists(), "不再占用后删掉");
    assert!(new.exists());
}

#[test]
fn isolated_environment_never_registers() {
    let dir = TempDir::new();
    let env = Arc::new(FakeEnv::default());
    env.install(Kind::Chrome);
    let mut options = options(&dir.0, &env, unique_pipe(), &Arc::default());
    options.register = false;
    let browser = UserBrowser::new(options).unwrap();
    browser.consent(Kind::Chrome).unwrap();
    assert_eq!(env.writes.load(Ordering::SeqCst), 0);
    browser.shutdown();
}

#[test]
fn unpublished_browsers_are_hidden_and_cannot_be_enabled() {
    let dir = TempDir::new();
    let env = Arc::new(FakeEnv::default());
    env.install(Kind::Chrome);
    env.install(Kind::Edge);
    let mut options = options(&dir.0, &env, unique_pipe(), &Arc::default());
    options.available = vec![Kind::Edge];
    let browser = UserBrowser::new(options).unwrap();
    assert_eq!(
        browser
            .status()
            .iter()
            .map(|row| row.browser)
            .collect::<Vec<_>>(),
        ["edge"]
    );
    assert!(browser.consent(Kind::Chrome).is_err());
    assert_eq!(env.writes.load(Ordering::SeqCst), 0);
}

// ── 查找和选择浏览器 ──

#[test]
fn finding_a_browser_checks_the_program_itself() {
    let env = FakeEnv::default();
    // App Paths 的 chrome.exe 指向另一个 Chromium 浏览器
    let other = PathBuf::from(r"C:\Other\chrome.exe");
    let renamed = PathBuf::from(r"C:\Other\browser.exe");
    let real = PathBuf::from(r"C:\Google\Chrome.exe");
    lock(&env.candidates).insert(
        Kind::Chrome,
        vec![
            other.clone(),
            PathBuf::from(r"C:\missing\chrome.exe"),
            renamed.clone(),
            real.clone(),
        ],
    );
    lock(&env.products).extend([
        (other, "BrowserClaw".to_string()),
        (renamed, "Google Chrome".to_string()),
    ]);
    assert_eq!(find(&env, Kind::Chrome), None);
    lock(&env.products).insert(real.clone(), "Google Chrome".into());
    assert_eq!(find(&env, Kind::Chrome), Some(real));
    assert_eq!(find(&env, Kind::Edge), None);
}

#[test]
fn choosing_a_browser_follows_running_focus_and_default() {
    use Kind::{Chrome, Edge};
    let both = [Chrome, Edge];
    let none = |_: Kind| None;
    assert_eq!(choose(&[], |_| true, none, Some(Chrome)), None);
    assert_eq!(
        choose(&both, |kind| kind == Edge, none, Some(Chrome)),
        Some(Edge)
    );
    // 只开了一个时，另一个在运行也不用它
    assert_eq!(
        choose(&[Edge], |kind| kind == Chrome, none, Some(Chrome)),
        Some(Edge)
    );
    let focus = |kind: Kind| Some(if kind == Edge { 9 } else { 5 });
    assert_eq!(choose(&both, |_| true, focus, Some(Chrome)), Some(Edge));
    assert_eq!(choose(&both, |_| false, none, Some(Edge)), Some(Edge));
    assert_eq!(choose(&both, |_| false, none, None), Some(Chrome));
}

#[test]
fn opens_in_the_profile_focused_last_and_honours_an_explicit_browser() {
    let rig = rig();
    let first = ready(&rig, "chrome", "p1", page_handler(Arc::default()));
    let second = connect(&rig, "chrome", "p2", page_handler(Arc::default()));
    let edge = ready(&rig, "edge", "p3", page_handler(Arc::default()));
    first.event("focus", json!({ "at": 30 }));
    second.event("focus", json!({ "at": 40 }));
    edge.event("focus", json!({ "at": 20 }));
    let session = session(&rig, "r");
    session.open();
    assert_eq!(
        (
            first.ops("open").len(),
            second.ops("open").len(),
            edge.ops("open").len()
        ),
        (0, 1, 0)
    );
    first.event("focus", json!({ "at": 50 }));
    session.open();
    assert_eq!(first.ops("open").len(), 1);
    let out = session
        .call(
            Some(&["a.test"]),
            "open",
            json!({ "url": "https://a.test/", "browser": "edge" }),
        )
        .unwrap();
    assert_eq!(out.structured["browser"], "edge");
    // 指定了没开启的浏览器：报错，不换成另一个
    rig.browser.set_enabled(Kind::Edge, false).unwrap();
    let before = first.ops("open").len() + second.ops("open").len();
    assert_eq!(
        session.code(
            Some(&["a.test"]),
            "open",
            json!({ "url": "https://a.test/", "browser": "edge" })
        ),
        "browser_unavailable"
    );
    assert_eq!(first.ops("open").len() + second.ops("open").len(), before);
}

// ── 连接：第一次连上、重连、拒绝、版本 ──

#[test]
fn first_connection_turns_the_switch_on_and_later_ones_leave_it() {
    let rig = rig();
    rig.browser.consent(Kind::Chrome).unwrap();
    let row = |rig: &Rig| {
        rig.browser
            .status()
            .into_iter()
            .find(|row| row.browser == "chrome")
            .unwrap()
    };
    assert_eq!(
        row(&rig),
        BrowserStatus {
            browser: "chrome",
            connected: false,
            enabled: false,
            online: false
        }
    );
    let notified = rig.notified.load(Ordering::SeqCst);
    let extension = connect(&rig, "chrome", "p", page_handler(Arc::default()));
    assert_eq!(
        row(&rig),
        BrowserStatus {
            browser: "chrome",
            connected: true,
            enabled: true,
            online: true
        }
    );
    assert!(rig.notified.load(Ordering::SeqCst) > notified);
    assert!(rig.browser.agents().server_port().is_some());

    let key = registry_key(Kind::Chrome, "test.nocturne");
    rig.browser.set_enabled(Kind::Chrome, false).unwrap();
    assert!(extension.closed.load(Ordering::SeqCst));
    assert_eq!(rig.env.read_key(&key), None);
    assert_eq!(
        row(&rig),
        BrowserStatus {
            browser: "chrome",
            connected: true,
            enabled: false,
            online: false
        }
    );
    assert!(not_listening(&rig.browser.install.pipe));
    assert!(not_listening(&rig.browser.control_pipe));
    assert!(rig.browser.agents().server_port().is_none());
    let error = try_connect(
        &rig.browser,
        hello("chrome", "p"),
        page_handler(Arc::default()),
    )
    .err()
    .unwrap();
    assert_eq!(error["code"], "not_enabled");
    assert!(!row(&rig).enabled);

    rig.browser.set_enabled(Kind::Chrome, true).unwrap();
    assert!(rig.env.read_key(&key).is_some());
    connect(&rig, "chrome", "p", page_handler(Arc::default()));
    assert!(row(&rig).enabled);
    // 重启外壳后从设置文件恢复
    let saved: Settings =
        serde_json::from_slice(&std::fs::read(&rig.browser.settings_path).unwrap()).unwrap();
    assert_eq!(saved, rig.browser.settings());
}

#[test]
fn the_reported_browser_decides_not_the_registration_it_used() {
    let rig = rig();
    rig.browser.consent(Kind::Chrome).unwrap();
    for (name, code) in [
        ("edge", "not_enabled"),
        ("brave", "browser_unknown"),
        ("", "browser_unknown"),
    ] {
        let error = try_connect(&rig.browser, hello(name, "p"), page_handler(Arc::default()))
            .err()
            .unwrap();
        assert_eq!(error["code"], code);
    }
    assert_eq!(rig.browser.settings().edge, Entry::default());
    assert!(!rig.browser.settings().chrome.connected);
}

#[test]
fn version_mismatch_names_the_side_to_update() {
    let rig = rig();
    ready(&rig, "chrome", "p", page_handler(Arc::default()))
        .conn
        .close();
    let session = session(&rig, "r");
    for (protocol, side) in [(PROTOCOL - 1, "扩展"), (PROTOCOL + 1, "Nocturne 的版本")] {
        let mut old = hello("chrome", "p");
        old["protocol"] = json!(protocol);
        let error = try_connect(&rig.browser, old, page_handler(Arc::default()))
            .err()
            .unwrap();
        assert_eq!(error["code"], "version_mismatch");
        let error = session
            .call(
                Some(&["a.test"]),
                "open",
                json!({ "url": "https://a.test/" }),
            )
            .err()
            .unwrap();
        assert_eq!(error.code, "version_mismatch");
        assert!(error.message.contains(side), "{}", error.message);
    }
}

// ── open 等待 ──

#[test]
fn open_starts_a_closed_browser_and_waits_for_the_extension() {
    let rig = rig();
    ready(&rig, "chrome", "old", page_handler(Arc::default()))
        .conn
        .close();
    lock(&rig.env.running).clear();
    rig.env.start_on_launch.store(true, Ordering::SeqCst);
    let browser = Arc::clone(&rig.browser);
    let (tx, rx) = channel();
    let connecting = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(150));
        tx.send(
            try_connect(
                &browser,
                hello("chrome", "new"),
                page_handler(Arc::default()),
            )
            .ok()
            .unwrap(),
        )
        .unwrap();
    });
    session(&rig, "r").open();
    connecting.join().unwrap();
    assert_eq!(rx.recv().unwrap().ops("open").len(), 1);
    assert_eq!(lock(&rig.env.launched).len(), 1);
}

#[test]
fn open_tells_a_removed_extension_from_a_browser_that_did_not_start() {
    let rig = rig();
    ready(&rig, "chrome", "p", page_handler(Arc::default()))
        .conn
        .close();
    let session = session(&rig, "r");
    lock(&rig.env.running).clear();
    let open = json!({ "url": "https://a.test/" });
    assert_eq!(
        session.code(Some(&["a.test"]), "open", open.clone()),
        "not_connected"
    );
    assert!(
        rig.browser.settings().chrome.connected,
        "浏览器没起来不算扩展没装"
    );

    lock(&rig.env.running).insert(PathBuf::from(r"C:\fake\chrome.exe"));
    let started = Instant::now();
    assert_eq!(
        session.code(Some(&["a.test"]), "open", open.clone()),
        "extension_not_installed"
    );
    assert!(started.elapsed() >= rig.browser.wait);
    let entry = rig.browser.settings().chrome;
    assert_eq!(
        (entry.consented, entry.connected, entry.enabled),
        (true, false, false)
    );
    assert!(CONNECT_WAIT >= Duration::from_secs(40));
    assert!(rig.browser.agents().tabs_of_binding(&session.binding).is_empty());
    assert!(rig.browser.agents().server_port().is_none());
    assert!(not_listening(&rig.browser.control_pipe));
    let _extension = connect(&rig, "chrome", "p", page_handler(Arc::default()));
    let session = self::session(&rig, "r");
    assert!(session
        .call(None, "list_tabs", json!({}))
        .unwrap()
        .text
        .contains("0 个"));
}

#[test]
fn waiting_for_the_extension_can_be_cancelled() {
    let rig = rig();
    ready(&rig, "chrome", "p", page_handler(Arc::default()))
        .conn
        .close();
    let agents = Arc::clone(rig.browser.agents());
    let session = session(&rig, "r");
    let binding = session.binding.clone();
    let cancel = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(80));
        agents.cancel_request(&binding, "r-0");
    });
    let started = Instant::now();
    assert_eq!(
        session.code(
            Some(&["a.test"]),
            "open",
            json!({ "url": "https://a.test/" })
        ),
        "cancelled"
    );
    assert!(started.elapsed() < Duration::from_millis(350));
    cancel.join().unwrap();
}

// ── 网站核对 ──

#[test]
fn page_content_is_returned_only_for_the_confirmed_site() {
    let rig = rig();
    let page = Arc::new(Page::default());
    *lock(&page.title) = "秘密标题".into();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::clone(&page)));
    let session = session(&rig, "r");

    // 没有收到主机名、收到的是别的主机名：不建标签
    let open = json!({ "url": "https://a.test/x" });
    assert_eq!(session.code(None, "open", open.clone()), "site_unverified");
    assert_eq!(
        session.code(Some(&["b.test"]), "open", open),
        "site_changed"
    );
    assert_eq!(
        session.code(
            Some(&["a.test"]),
            "open",
            json!({ "url": "https://a.test:8443/" })
        ),
        "site_changed"
    );
    assert_eq!(
        session.code(
            Some(&["a.test"]),
            "open",
            json!({ "url": "https://www.a.test/" })
        ),
        "site_changed"
    );
    assert!(extension.ops("open").is_empty());

    let tab = session.open();
    let read = json!({ "tabId": tab });
    let out = session
        .call(Some(&["a.test"]), "read", read.clone())
        .unwrap();
    assert!(out.text.contains("发送"));
    assert_eq!(session.code(None, "read", read.clone()), "site_unverified");

    // 判定之后网页自己跳走了：不执行，只给新的主机名
    *lock(&page.url) = "https://evil.test/secret?token=1".into();
    let trees = extension.cdp("Accessibility.getFullAXTree").len();
    for (name, args) in [
        ("read", read.clone()),
        ("screenshot", read.clone()),
        ("back", read.clone()),
        ("scroll", json!({ "tabId": tab, "deltaY": 10 })),
        ("wait", json!({ "tabId": tab, "text": "x" })),
    ] {
        let error = session.call(Some(&["a.test"]), name, args).err().unwrap();
        assert_eq!(error.code, "site_changed", "{name}");
        assert_eq!(error.data.as_ref().unwrap()["site"], "evil.test");
        let shown = format!("{} {} {}", error.message, error.hint, error.data.unwrap());
        assert!(
            !shown.contains("secret") && !shown.contains("秘密"),
            "{shown}"
        );
    }
    assert_eq!(extension.cdp("Accessibility.getFullAXTree").len(), trees);
    let list = session.call(None, "list_tabs", json!({})).unwrap();
    assert!(list.text.contains("evil.test"));
    assert!(!format!("{}{}", list.text, list.structured).contains("secret"));

    // 停在不支持的地址：只能重新导航或关闭
    *lock(&page.url) = "chrome://settings/".into();
    assert_eq!(
        session.code(Some(&["a.test"]), "read", read),
        "site_unsupported"
    );
    *lock(&page.url) = "https://b.test/".into();
    let out = std::thread::scope(|scope| {
        scope.spawn(|| {
            std::thread::sleep(Duration::from_millis(100));
            extension.event("tabUpdated", json!({ "tab": tab, "loading": false }));
        });
        session
            .call(
                Some(&["b.test"]),
                "navigate",
                json!({ "tabId": tab, "url": "https://b.test/" }),
            )
            .unwrap()
    });
    assert_eq!(out.structured["outcome"], "navigated");
}

#[test]
fn leaving_the_site_during_an_operation_returns_only_the_new_host() {
    let rig = rig();
    let page = Arc::new(Page::default());
    *lock(&page.title) = "秘密标题".into();
    let base = page_handler(Arc::clone(&page));
    let moving = Arc::clone(&page);
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if [
                "Accessibility.getFullAXTree",
                "Page.captureScreenshot",
                "Page.navigate",
            ]
            .iter()
            .any(|method| body["method"] == *method)
            {
                *lock(&moving.url) = "https://evil.test/secret".into();
            }
            base(op, body)
        }),
    );
    let session = session(&rig, "r");
    let tab = session.open();
    for (name, args) in [
        ("read", json!({ "tabId": tab })),
        ("screenshot", json!({ "tabId": tab })),
        (
            "navigate",
            json!({ "tabId": tab, "url": "https://a.test/go" }),
        ),
    ] {
        *lock(&page.url) = "https://a.test/x".into();
        // navigate 之后要等加载完成
        let key = tab.clone();
        let out = std::thread::scope(|scope| {
            scope.spawn(|| {
                std::thread::sleep(Duration::from_millis(100));
                extension.event("tabUpdated", json!({ "tab": key, "loading": false }));
            });
            session.call(Some(&["a.test"]), name, args).unwrap()
        });
        assert_eq!(out.structured["outcome"], "site_changed", "{name}");
        assert_eq!(out.structured["site"], "evil.test");
        assert!(out.images.is_empty());
        let shown = format!("{}{}", out.text, out.structured);
        assert!(
            !shown.contains("secret") && !shown.contains("秘密") && !shown.contains("发送"),
            "{shown}"
        );
    }
}

// ── 取消、关闭、拖出组、对话框 ──

#[test]
fn pressing_cancel_blocks_the_session_for_the_rest_of_the_turn() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let edge = ready(&rig, "edge", "e", page_handler(Arc::default()));
    let mut one = session(&rig, "r1");
    let two = session(&rig, "r2");
    extension.event("focus", json!({ "at": 99 }));
    let tab = one.open();
    let other = two.open();
    two.rig
        .browser
        .agents()
        .platform()
        .user()
        .unwrap()
        .finish_turn(rig.browser.agents(), &two.binding, Some("r2"));
    extension.event(
        "detached",
        json!({ "tab": tab, "reason": "canceled_by_user" }),
    );
    let read = json!({ "tabId": tab });
    assert_eq!(
        one.code(Some(&["a.test"]), "read", read.clone()),
        "user_cancelled"
    );
    assert_eq!(one.code(None, "close_tab", read.clone()), "user_cancelled");
    assert!(extension.ops("close").is_empty());
    let chrome = json!({ "url": "https://a.test/", "browser": "chrome" });
    assert_eq!(
        one.code(Some(&["a.test"]), "open", chrome.clone()),
        "user_cancelled"
    );
    // 子代理跟随上级会话
    one.actor = "child".into();
    assert_eq!(
        one.code(Some(&["a.test"]), "open", chrome.clone()),
        "user_cancelled"
    );
    one.actor = "r1".into();
    // 只管这个浏览器和正在操作的会话
    one.call(
        Some(&["a.test"]),
        "open",
        json!({ "url": "https://a.test/", "browser": "edge" }),
    )
    .unwrap();
    assert_eq!(edge.ops("open").len(), 1);
    two.call(Some(&["a.test"]), "read", json!({ "tabId": other }))
        .unwrap();
    // 用户发下一条消息后恢复，标签还在
    one.turn = "t2".into();
    one.call(Some(&["a.test"]), "read", read).unwrap();
}

#[test]
fn cancel_by_a_child_blocks_the_root_and_all_children_for_the_rest_of_the_turn() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut one = session(&rig, "r1");
    one.actor = "child".into();
    one.turn = "root-turn-1".into();
    let tab = one.open();
    extension.event("detached", json!({ "tab": tab, "reason": "canceled_by_user" }));
    one.rig
        .browser
        .agents()
        .platform()
        .user()
        .unwrap()
        .finish_turn(one.rig.browser.agents(), &one.binding, Some("child"));
    let open = json!({ "url": "https://a.test/", "browser": "chrome" });
    one.actor = "r1".into();
    assert_eq!(one.code(Some(&["a.test"]), "open", open.clone()), "user_cancelled");
    one.actor = "child2".into();
    assert_eq!(one.code(Some(&["a.test"]), "open", open.clone()), "user_cancelled");
    assert!(extension.ops("open").len() == 1);
    // 下一条用户消息后根会话恢复
    one.turn = "root-turn-2".into();
    one.actor = "r1".into();
    one.open();
    assert_eq!(extension.ops("open").len(), 2);
}

#[test]
fn the_next_user_message_unblocks_a_child_even_when_only_a_child_used_the_browser() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut one = session(&rig, "r1");
    one.actor = "child".into();
    one.turn = "root-turn-1".into();
    let tab = one.open();
    extension.event("detached", json!({ "tab": tab, "reason": "canceled_by_user" }));
    one.rig
        .browser
        .agents()
        .platform()
        .user()
        .unwrap()
        .finish_turn(one.rig.browser.agents(), &one.binding, Some("child"));
    // 下一条用户消息：根会话上一轮没亲自用过浏览器，子代理也恢复
    one.turn = "root-turn-2".into();
    one.actor = "child2".into();
    one.open();
    one.actor = "r1".into();
    one.open();
    assert_eq!(extension.ops("open").len(), 3);
}

#[test]
fn cancel_by_a_background_child_after_the_root_turn_ended_clears_on_the_next_user_message() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut one = session(&rig, "r1");
    one.actor = "child".into();
    one.turn = "root-turn-1".into();
    let tab = one.open();
    let hooks = rig.browser.agents().platform().user().unwrap();
    // 根会话这一轮已经结束，后台子代理还在用浏览器
    hooks.finish_turn(rig.browser.agents(), &one.binding, Some("r1"));
    extension.event("detached", json!({ "tab": tab, "reason": "canceled_by_user" }));
    one.actor = "child2".into();
    assert_eq!(
        one.code(Some(&["a.test"]), "open", json!({ "url": "https://a.test/", "browser": "chrome" })),
        "user_cancelled"
    );
    one.turn = "root-turn-2".into();
    one.actor = "r1".into();
    one.open();
    one.actor = "child2".into();
    one.open();
    assert_eq!(extension.ops("open").len(), 3);
}

#[test]
fn a_running_operation_stops_when_the_tab_is_cancelled_closed_moved_or_disabled() {
    for (action, code) in [
        ("canceled_by_user", "user_cancelled"),
        ("tabRemoved", "tab_closed"),
        ("tabUngrouped", "tab_ungrouped"),
        ("disable", "browser_disabled"),
        ("disconnect", "not_connected"),
    ] {
        let rig = rig();
        let base = page_handler(Arc::default());
        let extension = ready(
            &rig,
            "chrome",
            "p",
            Arc::new(move |op, body| {
                if body["method"] == "Accessibility.getFullAXTree" {
                    return Ok(json!("hang"));
                }
                base(op, body)
            }),
        );
        let session = session(&rig, "r");
        let tab = session.open();
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                let started = Instant::now();
                while extension.cdp("Accessibility.getFullAXTree").is_empty() {
                    assert!(started.elapsed() < Duration::from_secs(5));
                    std::thread::sleep(Duration::from_millis(5));
                }
                match action {
                    "canceled_by_user" => {
                        extension.event("detached", json!({ "tab": tab, "reason": action }))
                    }
                    "disable" => rig.browser.set_enabled(Kind::Chrome, false).unwrap(),
                    "disconnect" => rig.browser.disconnected(&extension.conn),
                    event => extension.event(event, json!({ "tab": tab })),
                }
            });
            let started = Instant::now();
            let code = session.code(Some(&["a.test"]), "read", json!({ "tabId": tab }));
            assert!(started.elapsed() < Duration::from_secs(5));
            code
        });
        assert_eq!(result, code, "{action}");
        if matches!(action, "tabRemoved" | "tabUngrouped") {
            assert_eq!(
                session.code(Some(&["a.test"]), "read", json!({ "tabId": tab })),
                code
            );
            assert!(session
                .call(None, "list_tabs", json!({}))
                .unwrap()
                .text
                .contains("0 个"));
        }
    }
}

#[test]
fn a_dialog_ends_the_wait_without_leaking_its_text() {
    let rig = rig();
    let base = page_handler(Arc::default());
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if body["params"]["type"] == "mouseReleased" {
                return Ok(json!("hang"));
            }
            base(op, body)
        }),
    );
    let session = session(&rig, "r");
    let tab = session.open();
    let read = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    let target = json!({ "snapshotId": read.structured["snapshotId"], "ref": "e1" });
    let error = std::thread::scope(|scope| {
        scope.spawn(|| {
            let started = Instant::now();
            while !extension.cdp("Input.dispatchMouseEvent").iter().any(|event| event["type"] == "mouseReleased") {
                assert!(started.elapsed() < Duration::from_secs(5));
                std::thread::sleep(Duration::from_millis(5));
            }
            extension.event(
                "cdp",
                json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
                    "params": { "type": "confirm", "message": "秘密内容", "url": "https://a.test/" } }),
            );
        });
        session
            .call(
                Some(&["a.test"]),
                "click",
                json!({ "tabId": tab, "target": target }),
            )
            .err()
            .unwrap()
    });
    assert_eq!(error.code, "dialog_open");
    assert!(!format!("{}{:?}", error.message, error.data).contains("秘密"));
    assert_eq!(
        session.code(Some(&["a.test"]), "read", json!({ "tabId": tab })),
        "dialog_open"
    );
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogClosed", "params": {} }),
    );
    session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
}

#[test]
fn a_dialog_still_open_next_turn_is_reported_without_sending_blindly_and_closes_after_answer() {
    let rig = rig();
    let base = page_handler(Arc::default());
    let still_open = Arc::new(AtomicBool::new(true));
    let flag = Arc::clone(&still_open);
    let pauses: Arc<Mutex<Vec<Value>>> = Arc::default();
    let log = Arc::clone(&pauses);
    let conn_slot: Arc<Mutex<Option<Arc<Conn>>>> = Arc::default();
    let slot = Arc::clone(&conn_slot);
    let browser = Arc::clone(&rig.browser);
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if op == "prepare" {
                lock(&log).push(body.clone());
            }
            if op == "prepare" && body["dialog"] == true {
                if flag.load(Ordering::SeqCst) {
                    return Err(("dialog_open".into(), "网页还开着对话框".into()));
                }
                if let Some(conn) = lock(&slot).clone() {
                    browser.message(
                        &conn,
                        &json!({
                            "type": "event", "event": "cdp", "tab": body["tab"],
                            "method": "Page.javascriptDialogClosed", "params": {}
                        }),
                    );
                }
            }
            base(op, body)
        }),
    );
    *lock(&conn_slot) = Some(Arc::clone(&extension.conn));
    let mut session = session(&rig, "r");
    let tab = session.open();
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
            "params": { "type": "alert", "message": "还在等", "url": "https://a.test/" } }),
    );
    let agents = rig.browser.agents();
    agents
        .platform()
        .user()
        .unwrap()
        .finish_turn(agents, &session.binding, Some("r"));
    extension.wait_op("detach");
    lock(&pauses).clear();

    session.turn = "t2".into();
    let started = Instant::now();
    let error = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap_err();
    assert_eq!(error.code, "dialog_open");
    assert!(started.elapsed() < Duration::from_secs(2), "应当直接报对话框，不等超时");
    assert_eq!(lock(&pauses).len(), 1, "下一轮第一次操作要让扩展探测，不能外壳直接短路");
    assert_eq!(lock(&pauses)[0]["dialog"], true);

    // 用户在没连着调试时回答了：下一次操作正常，并且不把已关闭的对话框当成还开着
    still_open.store(false, Ordering::SeqCst);
    session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    assert_eq!(lock(&pauses).last().unwrap()["dialog"], false);
}

#[test]
fn cancel_with_a_dialog_open_reports_user_cancelled_not_dialog_open() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let session = session(&rig, "r");
    let tab = session.open();
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
            "params": { "type": "alert", "message": "还在等", "url": "https://a.test/" } }),
    );
    extension.event(
        "detached",
        json!({ "tab": tab, "reason": "canceled_by_user" }),
    );
    let before = extension.ops("prepare").len();
    let error = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap_err();
    assert_eq!(error.code, "user_cancelled");
    assert_eq!(
        extension.ops("prepare").len(),
        before,
        "取消后不能再探测对话框"
    );
    assert!(rig
        .browser
        .agents()
        .tab(&tab)
        .unwrap()
        .dialog
        .lock()
        .unwrap()
        .is_none());
}

#[test]
fn a_prepare_failure_with_a_previous_dialog_reports_devtools_attached() {
    let rig = rig();
    let base = page_handler(Arc::default());
    let fail = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&fail);
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if op == "prepare" && flag.load(Ordering::SeqCst) {
                return Err((
                    "devtools_attached".into(),
                    "开发者工具正连着这个标签".into(),
                ));
            }
            base(op, body)
        }),
    );
    let mut session = session(&rig, "r");
    let tab = session.open();
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
            "params": { "type": "alert", "message": "还在等", "url": "https://a.test/" } }),
    );
    let agents = rig.browser.agents();
    agents
        .platform()
        .user()
        .unwrap()
        .finish_turn(agents, &session.binding, Some("r"));
    extension.wait_op("detach");
    fail.store(true, Ordering::SeqCst);
    session.turn = "t2".into();
    let error = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap_err();
    assert_eq!(error.code, "devtools_attached");
    assert!(!error.message.contains("对话框"), "{}", error.message);
}

#[test]
fn a_closed_browser_with_a_previous_dialog_reports_tab_closed() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut session = session(&rig, "r");
    let tab = session.open();
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
            "params": { "type": "alert", "message": "还在等", "url": "https://a.test/" } }),
    );
    let agents = rig.browser.agents();
    agents
        .platform()
        .user()
        .unwrap()
        .finish_turn(agents, &session.binding, Some("r"));
    extension.wait_op("detach");
    rig.browser.disconnected(&extension.conn);
    lock(&rig.env.running).clear();
    session.turn = "t2".into();
    let error = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap_err();
    assert_eq!(error.code, "tab_closed");
    assert!(!error.message.contains("对话框"), "{}", error.message);
}

#[test]
fn list_tabs_does_not_claim_an_unknown_dialog_is_open_across_turns() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let session = session(&rig, "r");
    let tab = session.open();
    extension.event(
        "cdp",
        json!({ "tab": tab, "method": "Page.javascriptDialogOpening",
            "params": { "type": "alert", "message": "还在等", "url": "https://a.test/" } }),
    );
    let agents = rig.browser.agents();
    agents
        .platform()
        .user()
        .unwrap()
        .finish_turn(agents, &session.binding, Some("r"));
    extension.wait_op("detach");
    assert!(rig
        .browser
        .agents()
        .tab(&tab)
        .unwrap()
        .dialog
        .lock()
        .unwrap()
        .is_none());
    let listed = session.call(None, "list_tabs", json!({})).unwrap();
    assert!(!listed.text.contains("dialog=open"), "{}", listed.text);
    assert_eq!(listed.structured["tabs"][0]["dialog"], false);
}

#[test]
fn commands_over_one_megabyte_are_refused_before_sending() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let session = session(&rig, "r");
    let tab = session.open();
    let read = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    let target = json!({ "snapshotId": read.structured["snapshotId"], "ref": "e1" });
    let text = "x".repeat(1024 * 1024);
    let agents = rig.browser.agents();
    let handle = agents.tab(&tab).unwrap();
    let error = agents
        .platform()
        .cdp(&handle, "Input.insertText", json!({ "text": text }))
        .unwrap_err();
    assert!(error.starts_with("command_too_large|"));
    assert!(extension.cdp("Input.insertText").is_empty());
    session
        .call(
            Some(&["a.test"]),
            "click",
            json!({ "tabId": tab, "target": target }),
        )
        .unwrap();
}

#[test]
fn extension_errors_keep_their_code() {
    let rig = rig();
    let base = page_handler(Arc::default());
    let busy = Arc::new(AtomicBool::new(false));
    let failing = Arc::clone(&busy);
    ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if op == "prepare" && failing.load(Ordering::SeqCst) {
                return Err((
                    "devtools_attached".into(),
                    "开发者工具正连着这个标签".into(),
                ));
            }
            base(op, body)
        }),
    );
    let session = session(&rig, "r");
    let tab = session.open();
    busy.store(true, Ordering::SeqCst);
    assert_eq!(
        session.code(Some(&["a.test"]), "read", json!({ "tabId": tab })),
        "devtools_attached"
    );
}

// ── 一轮结束、重连、网页打开的标签 ──

#[test]
fn turn_end_detaches_only_that_session_and_keeps_the_tabs() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut session = session(&rig, "r");
    let tab = session.open();
    session.actor = "child".into();
    let child = session.open();
    session.actor = "r".into();
    let opened = extension.ops("open");
    assert!(
        opened
            .iter()
            .all(|open| open["group"] == "r" && open["title"] == "整理文档"),
        "子代理的标签放在上级会话的组里"
    );
    let read = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    assert_eq!(
        session.code(Some(&["a.test"]), "read", json!({ "tabId": child })),
        "tab_not_owned"
    );

    let agents = rig.browser.agents();
    agents
        .platform()
        .user()
        .unwrap()
        .finish_turn(agents, &session.binding, Some("r"));
    extension.wait_op("detach");
    assert_eq!(
        extension
            .ops("detach")
            .iter()
            .map(|op| op["tab"].clone())
            .collect::<Vec<_>>(),
        [json!(tab)]
    );
    // 下一轮能继续操作，但旧的 ref 作废
    session.turn = "t2".into();
    let target = json!({ "snapshotId": read.structured["snapshotId"], "ref": "e1" });
    let error = session.code(
        Some(&["a.test"]),
        "click",
        json!({ "tabId": tab, "target": target }),
    );
    assert!(
        error.starts_with("stale") || error == "snapshot_expired",
        "{error}"
    );
    session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
}

#[test]
fn the_backend_asks_which_site_a_tab_is_on_before_deciding() {
    let rig = rig();
    let page = Arc::new(Page::default());
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::clone(&page)));
    let agents = rig.browser.agents();
    let (binding, bearer) = agents.open_binding("r").unwrap();
    let session = Session {
        rig: &rig,
        binding: binding.clone(),
        root: "r".into(),
        actor: "r".into(),
        turn: "t1".into(),
        next: AtomicUsize::new(0),
    };
    let tab = session.open();
    let port = agents.server_port().unwrap();
    let ask = |action: &str, bearer: &str, actor: &str| {
        let request = crate::agent_browser::http::Request {
            method: "POST".into(),
            path: format!("/bindings/{binding}/{action}"),
            headers: [
                ("host".to_string(), format!("127.0.0.1:{port}")),
                ("authorization".to_string(), format!("Bearer {bearer}")),
            ]
            .into(),
            body: json!({ "sessionId": actor, "tabId": tab })
                .to_string()
                .into_bytes(),
        };
        let response = crate::agent_browser::http::handle(agents, "secret", port, &request);
        let body = serde_json::from_slice::<Value>(&response.body).unwrap_or(Value::Null);
        (response.status, body)
    };
    *lock(&page.url) = "https://b.test:8443/issues/1?token=9#x".into();
    assert_eq!(
        ask("tab-site", &bearer, "r"),
        (
            200,
            json!({ "site": "b.test:8443", "path": "/issues/1", "browser": "chrome" })
        )
    );
    assert_eq!(ask("tab-site", "wrong", "r").0, 403);
    assert_eq!(
        ask("tab-site", &bearer, "other").1["error"]["code"],
        "tab_not_found"
    );
    *lock(&page.url) = "chrome://settings/".into();
    assert_eq!(
        ask("tab-site", &bearer, "r").1["error"]["code"],
        "site_unsupported"
    );

    assert_eq!(ask("finish", "wrong", "r").0, 403);
    assert!(extension.ops("detach").is_empty());
    assert_eq!(ask("finish", &bearer, "r").0, 204);
    extension.wait_op("detach");

    extension.event("tabRemoved", json!({ "tab": tab }));
    assert_eq!(
        ask("tab-site", &bearer, "r").1["error"]["code"],
        "tab_closed"
    );
}

#[test]
fn reconnecting_keeps_tabs_that_still_exist() {
    let rig = rig();
    let page = Arc::new(Page::default());
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::clone(&page)));
    let session = session(&rig, "r");
    let kept = session.open();
    let closed = session.open();
    rig.browser.disconnected(&extension.conn);
    let mut again = hello("chrome", "p");
    again["tabs"] = json!([kept]);
    try_connect(&rig.browser, again, page_handler(page))
        .ok()
        .unwrap();
    session
        .call(Some(&["a.test"]), "read", json!({ "tabId": kept }))
        .unwrap();
    assert_eq!(
        session.code(Some(&["a.test"]), "read", json!({ "tabId": closed })),
        "tab_closed"
    );
    // 浏览器整个关掉：不等 40 秒，直接说标签没了
    for conn in rig.browser.conns() {
        rig.browser.disconnected(&conn);
    }
    lock(&rig.env.running).clear();
    assert_eq!(
        session.code(Some(&["a.test"]), "read", json!({ "tabId": kept })),
        "tab_closed"
    );
}

#[test]
fn tabs_opened_by_the_page_join_the_session_that_owns_the_source() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let mut session = session(&rig, "r");
    session.actor = "child".into();
    let source = session.open();
    extension.event(
        "tabAdopted",
        json!({ "tab": "x1", "source": source, "url": "https://b.test/new", "title": "", "loading": false }),
    );
    extension.event(
        "tabAdopted",
        json!({ "tab": "x2", "source": "unknown", "url": "https://c.test/" }),
    );
    let list = session.call(None, "list_tabs", json!({})).unwrap();
    let tabs = list.structured["tabs"].as_array().unwrap();
    assert_eq!(tabs.len(), 2);
    let adopted = tabs.iter().find(|tab| tab["site"] == "b.test").unwrap();
    // 关闭时用扩展自己的标识
    session
        .call(None, "close_tab", json!({ "tabId": adopted["tabId"] }))
        .unwrap();
    extension.wait_op("close");
    assert_eq!(extension.ops("close")[0]["tab"], "x1");
    session.actor = "r".into();
    assert!(session
        .call(None, "list_tabs", json!({}))
        .unwrap()
        .text
        .contains("0 个"));
}

#[test]
fn closing_the_session_releases_tabs_instead_of_closing_them() {
    let rig = rig();
    let extension = ready(&rig, "chrome", "p", page_handler(Arc::default()));
    let session = session(&rig, "r");
    session.open();
    rig.browser.agents().revoke_binding(&session.binding);
    extension.wait_op("release");
    assert!(extension.ops("close").is_empty());
}

// ── 点击带不带 Ctrl、最小化时代开（分类本身在真浏览器里测） ──

fn click_attempt(
    minimized: bool,
    classified: Value,
    own: Value,
) -> (Result<crate::agent_browser::tools::ToolOutcome, crate::agent_browser::tools::ToolError>, Vec<Value>, Vec<Value>, Vec<String>) {
    let rig = rig();
    let page = Arc::new(Page::default());
    let base = page_handler(page);
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            let function = body["params"]["functionDeclaration"].as_str().unwrap_or("");
            Ok(match op {
                "input" => json!({ "minimized": minimized }),
                "cdp" if function.contains("const linkTarget") => {
                    json!({ "result": { "value": classified } })
                }
                "cdp" if function.contains("Promise.race") => json!({ "result": { "value": own } }),
                "cdp" if !function.is_empty() => json!({ "result": { "value": true } }),
                _ => return base(op, body),
            })
        }),
    );
    let session = session(&rig, "r");
    let tab = session.open();
    let read = session
        .call(Some(&["a.test"]), "read", json!({ "tabId": tab }))
        .unwrap();
    let target = json!({ "snapshotId": read.structured["snapshotId"], "ref": "e1" });
    let outcome = session.call(
        Some(&["a.test"]),
        "click",
        json!({ "tabId": tab, "target": target }),
    );
    let calls = extension
        .cdp("Runtime.callFunctionOn")
        .iter()
        .map(|params| params["functionDeclaration"].as_str().unwrap().to_string())
        .collect();
    (
        outcome,
        extension.cdp("Input.dispatchMouseEvent"),
        extension.ops("openLink"),
        calls,
    )
}

fn click_with(
    minimized: bool,
    classified: Value,
    own: Value,
) -> (Vec<Value>, Vec<Value>, Vec<String>) {
    let (outcome, mouse, links, calls) = click_attempt(minimized, classified, own);
    outcome.unwrap_or_else(|error| panic!("{}: {}", error.code, error.message));
    (mouse, links, calls)
}

#[test]
fn ctrl_is_held_only_while_releasing_the_button() {
    let (mouse, links, calls) = click_with(false, json!({ "kind": "ctrl" }), Value::Null);
    let of = |kind: &str| {
        mouse
            .iter()
            .find(|event| event["type"] == kind)
            .unwrap()
            .clone()
    };
    assert_eq!(of("mousePressed").get("modifiers"), None);
    assert_eq!(of("mouseReleased")["modifiers"], 2);
    assert!(links.is_empty());
    assert_eq!(
        calls.last().unwrap(),
        crate::agent_browser::user::CLEANUP,
        "输入返回后撤掉遮 Ctrl"
    );

    let (mouse, links, _) = click_with(false, json!({ "kind": "plain" }), Value::Null);
    assert!(mouse.iter().all(|event| event.get("modifiers").is_none()));
    assert!(links.is_empty());
}

#[test]
fn minimized_windows_open_links_through_the_extension_when_the_site_is_certain() {
    let own = |href: &str| json!({ "kind": "own", "href": href, "page": "https://a.test/x" });
    let picked = |url: &str, policy: Value| json!({ "handled": true, "url": url, "from": "https://a.test/x?q=1", "noreferrer": false, "policy": policy });
    // 同协议同主机：直接建标签
    let (_, links, _) = click_with(
        true,
        own("https://a.test/y"),
        picked("https://a.test/z", Value::Null),
    );
    assert_eq!(links.len(), 1);
    assert_eq!(
        (&links[0]["url"], &links[0]["direct"]),
        (&json!("https://a.test/z"), &json!(true))
    );
    // 确定是另一个网站：带来源页地址导航，最多到 origin；策略不明时不传
    let (_, links, _) = click_with(
        true,
        own("https://b.org/"),
        picked("https://b.org/", json!("unsafe-url")),
    );
    assert_eq!(
        (&links[0]["direct"], &links[0]["referrer"]),
        (&json!(false), &json!("https://a.test/"))
    );
    let (_, links, _) = click_with(
        true,
        own("https://b.org/"),
        picked("https://b.org/", Value::Null),
    );
    assert_eq!(links[0]["referrer"], Value::Null);
    // 点击那一刻拿不准：页面监听不拦，照常带 Ctrl 点击，不代开
    let (mouse, links, _) = click_with(
        true,
        own("https://sub.a.test/"),
        json!({ "handled": false }),
    );
    assert!(links.is_empty());
    assert!(mouse.iter().any(|event| event["modifiers"] == 2));
    // 网页自己取消了默认动作：不打开
    let (_, links, _) = click_with(true, own("https://a.test/y"), Value::Null);
    assert!(links.is_empty());
}

#[test]
fn a_link_rewritten_to_uncertain_after_interception_is_opened_generally() {
    // 拦下时确定是另一个网站，网页自己的处理又改成同站子域名（拿不准）
    let (outcome, _, links, _) = click_attempt(
        true,
        json!({ "kind": "own", "href": "https://b.org/", "page": "https://a.test/x" }),
        json!({
            "handled": true,
            "url": "https://sub.a.test/y",
            "from": "https://a.test/x",
            "noreferrer": false,
            "policy": Value::Null,
        }),
    );
    outcome.unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(
        (&links[0]["url"], &links[0]["direct"], &links[0]["referrer"]),
        (
            &json!("https://sub.a.test/y"),
            &json!(false),
            &json!(null)
        )
    );
}

#[test]
fn a_link_rewritten_to_something_unopenable_reports_it_was_not_opened() {
    let (outcome, _, links, _) = click_attempt(
        true,
        json!({ "kind": "own", "href": "https://b.org/", "page": "https://a.test/x" }),
        json!({
            "handled": true,
            "url": "mailto:nobody@example.test",
            "from": "https://a.test/x",
            "noreferrer": false,
            "policy": Value::Null,
        }),
    );
    let error = outcome.expect_err("不能回已点击");
    assert_eq!(error.code, "browser_failed");
    assert!(error.message.contains("没有打开"));
    assert!(links.is_empty());
}

// ── 管道 ──

#[test]
fn pipes_carry_the_extension_and_hand_the_backend_its_port() {
    let rig = rig();
    rig.browser.consent(Kind::Chrome).unwrap();
    let mut extension = pipe::connect(&rig.browser.install.pipe).unwrap();
    write_frame(&mut extension, hello("chrome", "p").to_string().as_bytes()).unwrap();
    let welcome: Value =
        serde_json::from_slice(&read_frame(&mut extension, 4096).unwrap().unwrap()).unwrap();
    assert_eq!(welcome["type"], "welcome");
    assert_eq!(welcome["instance"], rig.browser.instance.as_str());
    let started = Instant::now();
    while !is_listening(&rig.browser.control_pipe) {
        assert!(started.elapsed() < Duration::from_secs(5));
        std::thread::sleep(Duration::from_millis(10));
    }

    let mut wrong = pipe::connect(&rig.browser.control_pipe).unwrap();
    write_frame(&mut wrong, br#"{"secret":"nope"}"#).unwrap();
    assert!(read_frame(&mut wrong, 4096).unwrap().is_none());
    let mut backend = pipe::connect(&rig.browser.control_pipe).unwrap();
    let body = json!({ "secret": rig.browser.control_secret }).to_string();
    write_frame(&mut backend, body.as_bytes()).unwrap();
    let reply: Value =
        serde_json::from_slice(&read_frame(&mut backend, 4096).unwrap().unwrap()).unwrap();
    assert_eq!(reply["port"], rig.browser.agents().server_port().unwrap());
    assert!(reply["secret"].as_str().unwrap().len() >= 32);

    // 关掉开关：扩展那边看到断开
    rig.browser.set_enabled(Kind::Chrome, false).unwrap();
    assert!(read_frame(&mut extension, 4096).map_or(true, |frame| frame.is_none()));
}

#[test]
fn site_icons_come_from_the_extension_and_are_cached() {
    let rig = rig();
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(|op, body| {
            Ok(match (op, body["site"].as_str()) {
                ("icon", Some("a.test")) => json!("data:image/png;base64,AAAA"),
                _ => Value::Null,
            })
        }),
    );
    assert_eq!(
        rig.browser.site_icon("a.test").as_deref(),
        Some("data:image/png;base64,AAAA")
    );
    assert!(rig.browser.site_icon("a.test").is_some());
    assert_eq!(extension.ops("icon").len(), 1);
    assert_eq!(rig.browser.site_icon("b.test"), None);
    assert_eq!(rig.browser.site_icon("a.test/../x"), None);
    assert_eq!(extension.ops("icon").len(), 2);
}

#[test]
fn site_icon_retries_after_miss_and_caches_hit() {
    let rig = rig();
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&hits);
    let extension = ready(
        &rig,
        "chrome",
        "p",
        Arc::new(move |op, body| {
            if op == "icon" && body["site"].as_str() == Some("later.test") {
                let n = counter.fetch_add(1, Ordering::SeqCst);
                return Ok(if n == 0 {
                    Value::Null
                } else {
                    json!("data:image/png;base64,BBBB")
                });
            }
            Ok(Value::Null)
        }),
    );
    // 第一次返回空，不永久缓存
    assert_eq!(rig.browser.site_icon("later.test"), None);
    // 第二次返回图标，能够取到
    assert_eq!(
        rig.browser.site_icon("later.test").as_deref(),
        Some("data:image/png;base64,BBBB")
    );
    // 第三次命中缓存，不再请求扩展
    assert_eq!(
        rig.browser.site_icon("later.test").as_deref(),
        Some("data:image/png;base64,BBBB")
    );
    assert_eq!(extension.ops("icon").len(), 2);
}

#[test]
fn open_store_url_uses_the_target_browser_executable() {
    let rig = rig();
    let chrome = r"C:\fake\chrome.exe";
    let edge = r"C:\fake\msedge.exe";
    rig.browser
        .open_store_url(
            Kind::Chrome,
            "https://chromewebstore.google.com/detail/test-id",
        )
        .unwrap();
    rig.browser
        .open_store_url(
            Kind::Edge,
            "https://microsoftedge.microsoft.com/addons/detail/test-id",
        )
        .unwrap();
    assert_eq!(
        *lock(&rig.env.launched_urls),
        vec![
            (
                PathBuf::from(chrome),
                "https://chromewebstore.google.com/detail/test-id".to_string()
            ),
            (
                PathBuf::from(edge),
                "https://microsoftedge.microsoft.com/addons/detail/test-id".to_string()
            ),
        ]
    );
    assert!(rig
        .browser
        .open_store_url(Kind::Chrome, "https://evil.example/x")
        .is_err());
}

#[test]
fn tab_site_and_browser_lookup_report_the_browser_kind() {
    let rig = rig();
    let _ext = ready(
        &rig,
        "edge",
        "p",
        Arc::new(|op, _body| {
            Ok(match op {
                "open" | "prepare" | "info" => {
                    json!({ "url": "https://acme.feishu.cn/docx/1", "title": "t", "loading": false })
                }
                _ => Value::Null,
            })
        }),
    );
    let sess = session(&rig, "root");
    let opened = sess
        .call(
            Some(&["acme.feishu.cn"]),
            "open",
            json!({ "url": "https://acme.feishu.cn/docx/1" }),
        )
        .unwrap();
    let tab_id = opened.structured["tabId"].as_str().unwrap().to_string();
    let (site, path, browser) = crate::agent_browser::user::tab_site(
        rig.browser.agents(),
        rig.browser.as_ref(),
        &sess.binding,
        "root",
        &tab_id,
    )
    .unwrap();
    assert_eq!(site, "acme.feishu.cn");
    assert_eq!(path, "/docx/1");
    assert_eq!(browser, "edge");
    assert_eq!(
        crate::agent_browser::user::tab_browser(
            rig.browser.agents(),
            rig.browser.as_ref(),
            &sess.binding,
            "root",
            &tab_id,
        ),
        Some("edge")
    );
}
