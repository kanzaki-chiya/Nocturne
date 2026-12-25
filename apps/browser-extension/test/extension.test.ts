import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FORWARDED_COMMANDS } from "../src/commands.js";
import { HOMEPAGE, startExtension } from "../src/extension.js";
import { HOST_NAME, manifest } from "../targets.config.js";
import { FakeBrowser, type FakePort } from "./fake-chrome.js";

let browser: FakeBrowser;
let page: ReturnType<FakeBrowser["start"]>;
let user: number;
let icons: Record<string, string>;
let nextRequest = 1;

/** 启动（或重启）后台脚本，等它连上本机程序。 */
async function boot() {
  const before = browser.ports.length;
  page = browser.start();
  let uuid = 0;
  startExtension(page.api, {
    hostName: "test.host",
    browser: "chrome",
    now: () => browser.now,
    sleep: (ms) => {
      browser.now += ms;
      return Promise.resolve();
    },
    fetch: (url) => {
      const target = new URL(url).searchParams.get("pageUrl") ?? "";
      const bytes = new TextEncoder().encode(icons[target] ?? "默认图标");
      return Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(bytes.buffer) });
    },
    uuid: () => `uuid-${before}-${uuid++}`,
  });
  await vi.waitFor(() => {
    expect(browser.ports.length).toBe(before + 1);
  });
  return browser.port;
}

function welcome(port: FakePort, instance = "one") {
  port.onMessage.emit({ type: "host", connected: true });
  port.onMessage.emit({ type: "welcome", protocol: 1, instance });
}

async function reply(op: string, body: object) {
  const id = nextRequest++;
  const port = browser.port;
  port.onMessage.emit({ type: "req", id, op, ...body });
  return vi.waitFor(() => {
    const found = port.sent.find((message) => message.type === "res" && message.id === id);
    if (!found) throw new Error(`没有等到 ${op} 的回复`);
    return found as { result?: unknown; error?: { code: string; message: string } };
  });
}

async function ask(op: string, body: object): Promise<Record<string, unknown>> {
  const { result, error } = await reply(op, body);
  if (error) throw new Error(`${error.code}|${error.message}`);
  return (result ?? {}) as Record<string, unknown>;
}

const code = async (op: string, body: object) => (await reply(op, body)).error?.code;

async function open(tab = "t1", group = "s1", title: string | null = "整理文档") {
  await ask("open", { tab, group, title, url: "https://a.test/x" });
  const created = browser.tabs.at(-1);
  if (!created) throw new Error("没有标签");
  page.change(created.id, { url: "https://a.test/x", title: "页面", status: "complete" });
  await ask("prepare", { tab, group, title });
  return created.id;
}

/** 网页打开新标签时浏览器的事件顺序：建标签、激活、归属。 */
function pageOpens(source: number, options: { active?: boolean; windowId?: number } = {}) {
  const tab = browser.add({
    url: "https://b.test/new",
    title: "新标签",
    windowId: options.windowId ?? 1,
  });
  if (options.active) page.activate(tab.id);
  page.events.onTarget.emit({ sourceTabId: source, tabId: tab.id, url: "https://b.test/new" });
  return tab.id;
}

beforeEach(async () => {
  browser = new FakeBrowser();
  icons = {};
  user = browser.add({ active: true }).id;
  welcome(await boot());
});

describe("清单和允许列表", () => {
  it("权限只有八项，不申请网站权限，不注入内容脚本", () => {
    for (const target of ["chrome", "edge", "dev"] as const) {
      const built = manifest(target);
      expect(built.permissions).toEqual([
        "debugger",
        "tabs",
        "tabGroups",
        "nativeMessaging",
        "alarms",
        "storage",
        "favicon",
        "webNavigation",
      ]);
      expect(built.minimum_chrome_version).toBe("120");
      expect(Object.keys(built)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/host_permissions|content_scripts|options/)]),
      );
      expect("key" in built).toBe(target === "dev");
      expect(built.name).toBe("Nocturne");
      expect(built.description).toBe("让 Nocturne 在你允许的网站里操作网页");
    }
  });

  it("登记名与外壳一致，调试命令与外壳实际用到的一致", () => {
    const source = (file: string) =>
      readFileSync(
        fileURLToPath(new URL(`../../desktop/src-tauri/src/${file}`, import.meta.url)),
        "utf8",
      );
    expect(source("user_browser/mod.rs")).toContain(`"${HOST_NAME}"`);
    expect(source("user_browser/mod.rs")).toContain(`"${HOST_NAME}.dev"`);
    const tools = source("agent_browser/tools.rs").split("mod tests {")[0] ?? "";
    const used = [
      ...`${tools}${source("user_browser/platform.rs")}`.matchAll(/"([A-Z]\w+\.\w+)"/g),
    ];
    expect([...FORWARDED_COMMANDS].sort()).toEqual(
      [...new Set(used.map((match) => match[1]))].sort(),
    );
  });
});

describe("连接", () => {
  it("报告版本、浏览器、用户配置和还在的标签", async () => {
    await open();
    browser.port.onMessage.emit({ type: "host", connected: true });
    const hello = browser.port.sent.filter((message) => message.type === "hello").at(-1);
    expect(hello).toMatchObject({
      protocol: 1,
      extVersion: "1.0.0",
      browser: "chrome",
      tabs: ["t1"],
    });
    expect(hello?.profile).toBeTruthy();
  });

  it("本机程序断开后按 30 秒定时重连，连上后撤掉定时", async () => {
    const first = browser.port;
    first.onDisconnect.emit();
    await vi.waitFor(() => {
      expect([...browser.alarms]).toEqual(["reconnect"]);
    });
    page.events.onAlarm.emit({ name: "reconnect" });
    expect(browser.ports).toHaveLength(2);
    page.events.onAlarm.emit({ name: "reconnect" });
    expect(browser.ports).toHaveLength(2);
    welcome(browser.port);
    await vi.waitFor(() => {
      expect(browser.alarms.size).toBe(0);
    });
  });

  it("被拒绝（没启用、版本不符）后断开，不执行请求，稍后再试", async () => {
    const port = browser.port;
    port.onMessage.emit({ type: "host", connected: true });
    port.onMessage.emit({ type: "reject", code: "version_mismatch", protocol: 2 });
    expect(port.disconnected).toBe(true);
    const sent = port.sent.length;
    port.onMessage.emit({ type: "req", id: 900, op: "open", tab: "t", group: "s", url: "x" });
    await vi.waitFor(() => {
      expect(browser.alarms.size).toBe(1);
    });
    expect(port.sent).toHaveLength(sent);
    expect(browser.tabs).toHaveLength(1);
  });

  it("Nocturne 退出时断开全部调试；换了一次运行后不再认旧标签", async () => {
    const tab = await open();
    browser.port.onMessage.emit({ type: "host", connected: false });
    await vi.waitFor(() => {
      expect(browser.debugged.size).toBe(0);
    });
    // 同一次运行里重连：标签还能用
    welcome(browser.port);
    await ask("prepare", { tab: "t1", group: "s1", title: "整理文档" });
    welcome(browser.port, "two");
    expect(await code("prepare", { tab: "t1", group: "s1", title: null })).toBe("tab_closed");
    expect(browser.tab(tab).url).toBe("https://a.test/x");
  });

  it("后台脚本重启后恢复标签，先断开残留的调试再连", async () => {
    const tab = await open();
    const closed = await open("t2");
    browser.tabs = browser.tabs.filter((item) => item.id !== closed);
    expect(browser.debugged.get(tab)).toBe("nocturne");
    const port = await boot();
    expect(browser.debugged.has(tab)).toBe(false);
    port.onMessage.emit({ type: "host", connected: true });
    expect(port.sent.at(-1)).toMatchObject({ type: "hello", tabs: ["t1"] });
    port.onMessage.emit({ type: "welcome", protocol: 1, instance: "one" });
    await ask("prepare", { tab: "t1", group: "s1", title: "整理文档" });
    expect(browser.debugged.get(tab)).toBe("nocturne");
  });

  it("点图标打开 Nocturne；本机程序没有登记时打开官网", async () => {
    page.events.onClicked.emit();
    expect(browser.port.sent.at(-1)).toEqual({ type: "open_app" });
    browser.port.onDisconnect.emit();
    page.events.onClicked.emit();
    browser.port.onDisconnect.emit();
    await vi.waitFor(() => {
      expect(browser.tabs.at(-1)?.pendingUrl).toBe(HOMEPAGE);
    });
    // Nocturne 没在运行、本机程序在：交给本机程序启动
    page.events.onClicked.emit();
    browser.port.onMessage.emit({ type: "host", connected: false });
    expect(browser.port.sent).toEqual([{ type: "open_app" }]);
    expect(browser.tabs).toHaveLength(2);
  });

  it("窗口获得焦点时报告时间，失去焦点不报告", () => {
    browser.now = 5000;
    page.events.onFocusChanged.emit(1);
    page.events.onFocusChanged.emit(-1);
    expect(browser.port.events("focus")).toEqual([{ type: "event", event: "focus", at: 5000 }]);
  });
});

describe("标签和组", () => {
  it("在后台建标签，一个会话一个组，用会话标题命名并跟着改名", async () => {
    const first = await open();
    const second = await open("t2");
    const other = await open("t3", "s2", null);
    expect(browser.activeTab()).toBe(user);
    const group = browser.tab(first).groupId;
    expect(browser.tab(second).groupId).toBe(group);
    expect(browser.tab(other).groupId).not.toBe(group);
    expect(browser.groups.get(group)?.title).toBe("整理文档");
    expect(browser.groups.get(browser.tab(other).groupId)?.title).toBe("Nocturne");
    await ask("prepare", { tab: "t1", group: "s1", title: "新标题" });
    expect(browser.groups.get(group)?.title).toBe("新标题");
  });

  it("同时打开两个标签也只建一个组；组被用户解散后重建", async () => {
    const body = { group: "s1", title: "x", url: "https://a.test/" };
    await Promise.all([ask("open", { tab: "a", ...body }), ask("open", { tab: "b", ...body })]);
    expect(browser.groups.size).toBe(1);
    browser.groups.clear();
    await ask("open", { tab: "c", ...body });
    expect(browser.groups.size).toBe(1);
  });

  it("没有普通窗口时新建一个，不抢焦点", async () => {
    browser.windows = [];
    await ask("open", { tab: "t", group: "s", title: null, url: "https://a.test/" });
    expect(browser.windows).toMatchObject([{ focused: false }]);
  });

  it("只操作自己建的标签，不报告用户的标签", async () => {
    await open();
    const sent = browser.port.sent.length;
    page.change(user, { url: "https://bank.test/", title: "秘密", status: "complete" });
    page.events.onDebugEvent.emit({ tabId: user }, "Page.frameNavigated", { frame: { url: "x" } });
    page.events.onTabRemoved.emit(user);
    expect(browser.port.sent).toHaveLength(sent);
    for (const op of ["prepare", "info", "input", "cdp", "close", "openLink", "detach"]) {
      expect(await code(op, { tab: String(user), method: "Page.navigate" })).toBe("tab_closed");
    }
    expect(browser.tabs.some((tab) => tab.id === user)).toBe(true);
    expect(browser.debugged.has(user)).toBe(false);
    expect(JSON.stringify(browser.session)).not.toContain("bank.test");
  });

  it("拖出组或关掉后不能再操作", async () => {
    const dragged = await open();
    const closed = await open("t2");
    page.change(dragged, { groupId: -1 });
    await vi.waitFor(() => {
      expect(browser.port.events("tabUngrouped")).toMatchObject([{ tab: "t1" }]);
      expect(browser.debugged.has(dragged)).toBe(false);
    });
    await page.api.tabs.remove(closed);
    expect(browser.port.events("tabRemoved")).toMatchObject([{ tab: "t2" }]);
    expect(await code("info", { tab: "t1" })).toBe("tab_closed");
    expect(await code("info", { tab: "t2" })).toBe("tab_closed");
    expect(browser.tab(dragged)).toBeTruthy();
  });

  it("报告网址、标题和加载状态的变化", async () => {
    const tab = await open();
    page.change(tab, { status: "loading", url: "https://c.test/" });
    expect(browser.port.events("tabUpdated").at(-1)).toMatchObject({
      tab: "t1",
      url: "https://c.test/",
      loading: true,
    });
    expect(await ask("info", { tab: "t1" })).toMatchObject({ url: "https://c.test/" });
  });

  it("会话结束只断开，close 才关标签", async () => {
    const kept = await open();
    const closed = await open("t2");
    await ask("release", { tab: "t1" });
    await ask("close", { tab: "t2" });
    expect(browser.tabs.map((tab) => tab.id)).toEqual([user, kept]);
    expect(browser.debugged.size).toBe(0);
    expect(browser.tabs.some((tab) => tab.id === closed)).toBe(false);
  });
});

describe("调试", () => {
  it("只转发列表里的命令，结果和错误原样交回", async () => {
    const tab = await open();
    browser.respond = (_, method) => ({ from: method });
    expect(await ask("cdp", { tab: "t1", method: "Page.navigate", params: { url: "u" } })).toEqual({
      from: "Page.navigate",
    });
    const count = browser.commands.length;
    for (const method of [
      "Network.getAllCookies",
      "Page.handleJavaScriptDialog",
      "Target.getTargets",
    ]) {
      expect(await code("cdp", { tab: "t1", method, params: {} })).toBe("command_not_allowed");
    }
    expect(browser.commands).toHaveLength(count);
    browser.respond = () => Promise.reject(new Error('{"code":-32000,"message":"No node"}'));
    expect((await reply("cdp", { tab: "t1", method: "DOM.focus" })).error).toEqual({
      code: "",
      message: "No node",
    });
    expect(browser.debugged.get(tab)).toBe("nocturne");
  });

  it("操作期间保持录制并逐帧确认，结束后停掉；一轮结束时断开但保留标签", async () => {
    const tab = await open();
    expect(browser.commands).toContainEqual({
      tabId: tab,
      method: "Page.startScreencast",
      params: { format: "jpeg", quality: 10, maxWidth: 32, maxHeight: 32, everyNthFrame: 1 },
    });
    const sent = browser.port.sent.length;
    page.events.onDebugEvent.emit({ tabId: tab }, "Page.screencastFrame", {
      sessionId: 7,
      data: "",
    });
    expect(browser.commands.at(-1)).toMatchObject({
      method: "Page.screencastFrameAck",
      params: { sessionId: 7 },
    });
    expect(browser.port.sent).toHaveLength(sent);
    await ask("finish", { tab: "t1" });
    expect(browser.commands.at(-1)?.method).toBe("Page.stopScreencast");
    expect(browser.debugged.has(tab)).toBe(true);
    await ask("detach", { tab: "t1" });
    expect(browser.commands.at(-1)).toMatchObject({
      method: "Emulation.setFocusEmulationEnabled",
      params: { enabled: false },
    });
    expect(browser.debugged.has(tab)).toBe(false);
    expect(browser.tab(tab)).toBeTruthy();
  });

  it("开发者工具连着时报错，不抢占", async () => {
    const tab = await open();
    await ask("detach", { tab: "t1" });
    browser.debugged.set(tab, "devtools");
    expect(await code("prepare", { tab: "t1", group: "s1", title: null })).toBe(
      "devtools_attached",
    );
    expect(browser.debugged.get(tab)).toBe("devtools");
  });

  it("跨轮还开着的对话框用短暂 Page.enable 探测为 dialog_open，回答后恢复并回报关闭", async () => {
    const tab = await open();
    page.events.onDebugEvent.emit({ tabId: tab }, "Page.javascriptDialogOpening", {
      type: "alert",
      message: "还在等",
      url: "https://a.test/",
    });
    await vi.waitFor(() => {
      expect(browser.port.events("cdp")).toHaveLength(1);
    });
    await ask("detach", { tab: "t1" });
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    browser.respond = (_tabId, method) => (method === "Page.enable" ? pending : {});
    const before = browser.now;
    expect(
      (await reply("prepare", { tab: "t1", group: "s1", title: null, dialog: true })).error?.code,
    ).toBe("dialog_open");
    expect(browser.now - before).toBe(4000);
    // 对话框还开着时再次进入不等第二次超时
    expect(
      (await reply("prepare", { tab: "t1", group: "s1", title: null, dialog: true })).error?.code,
    ).toBe("dialog_open");
    expect(browser.now - before).toBe(4000);
    release();
    await vi.waitFor(() => {
      expect(
        browser.port.events("cdp").some((event) => event.method === "Page.javascriptDialogClosed"),
      ).toBe(true);
    });
    await ask("prepare", { tab: "t1", group: "s1", title: null, dialog: true });
    expect(browser.debugged.has(tab)).toBe(true);
    expect(browser.commands.some((command) => command.method === "DOM.enable")).toBe(true);
  });

  it("报告取消和对话框，内嵌页面的跳转不报告", async () => {
    const tab = await open();
    const dialog = { type: "confirm", message: "确定吗", url: "https://a.test/" };
    page.events.onDebugEvent.emit({ tabId: tab }, "Page.javascriptDialogOpening", dialog);
    page.events.onDebugEvent.emit({ tabId: tab }, "Page.frameNavigated", {
      frame: { url: "https://ad.test/", parentId: "p" },
    });
    expect(browser.port.events("cdp")).toMatchObject([
      { tab: "t1", method: "Page.javascriptDialogOpening", params: dialog },
    ]);
    browser.debugged.delete(tab);
    page.events.onDetach.emit({ tabId: tab }, "canceled_by_user");
    expect(browser.port.events("detached")).toMatchObject([
      { tab: "t1", reason: "canceled_by_user" },
    ]);
    expect((await reply("cdp", { tab: "t1", method: "Page.navigate" })).error).toBeTruthy();
    await ask("prepare", { tab: "t1", group: "s1", title: null });
    expect(browser.debugged.has(tab)).toBe(true);
  });
});

describe("网页打开的新标签", () => {
  it("归入同一个组，被切走时切回用户原来的标签", async () => {
    const source = await open();
    const quiet = pageOpens(source);
    const loud = pageOpens(source, { active: true });
    expect(browser.activeTab()).toBe(user);
    await vi.waitFor(() => {
      expect(browser.port.events("tabAdopted")).toHaveLength(2);
    });
    const [first, second] = browser.port.events("tabAdopted");
    expect(first).toMatchObject({ source: "t1", url: "https://b.test/new", title: "新标签" });
    expect(browser.tab(quiet).groupId).toBe(browser.tab(source).groupId);
    expect(browser.tab(loud).groupId).toBe(browser.tab(source).groupId);
    await ask("prepare", { tab: second?.tab, group: "s1", title: "整理文档" });
    expect(browser.debugged.has(loud)).toBe(true);
  });

  it("来源不是模型的标签时忽略：不归组、不切换、不上报、不保存", async () => {
    await open();
    const sent = browser.port.sent.length;
    const opened = pageOpens(user, { active: true });
    await ask("info", { tab: "t1" });
    expect(browser.activeTab()).toBe(opened);
    expect(browser.tab(opened).groupId).toBe(-1);
    expect(browser.port.sent).toHaveLength(sent + 1);
    expect(JSON.stringify(browser.session)).not.toContain(String(opened));
  });

  it("独立小窗口不归入", async () => {
    const source = await open();
    browser.windows.push({ id: 2, type: "popup", state: "normal", focused: false });
    const popup = pageOpens(source, { active: true, windowId: 2 });
    await ask("open", { tab: "t2", group: "s1", title: null, url: "https://a.test/" });
    expect(browser.port.events("tabAdopted")).toHaveLength(0);
    expect(browser.tab(popup).groupId).toBe(-1);
    expect(browser.activeTab(2)).toBe(popup);
  });

  it("没有在操作时（调试已断开），用户自己点开的标签不切走", async () => {
    const source = await open();
    await ask("detach", { tab: "t1" });
    const opened = pageOpens(source, { active: true });
    expect(browser.activeTab()).toBe(opened);
  });
});

describe("窗口最小化", () => {
  const windowOpen = (tab: number) => {
    page.events.onDebugEvent.emit({ tabId: tab }, "Page.windowOpen", { url: "https://b.test/" });
  };
  const state = (value: string) => {
    const window = browser.windows[0];
    if (window) window.state = value;
  };

  it("输入之前是最小化的：立即收回，最多 0.3 秒", async () => {
    const tab = await open();
    state("minimized");
    expect(await ask("input", { tab: "t1" })).toEqual({ minimized: true });
    await ask("cdp", { tab: "t1", method: "Input.dispatchMouseEvent", params: {} });
    // 事件到时浏览器已经还原了窗口
    state("normal");
    const started = browser.now;
    windowOpen(tab);
    await vi.waitFor(() => {
      expect(browser.now).toBeGreaterThanOrEqual(started + 300);
    });
    expect(browser.now).toBeLessThan(started + 320);
    expect(browser.windows[0]?.state).toBe("minimized");
  });

  it("输入之前不是最小化的窗口不去最小化，就算事件到时是最小化", async () => {
    const tab = await open();
    expect(await ask("input", { tab: "t1" })).toEqual({ minimized: false });
    state("minimized");
    windowOpen(tab);
    pageOpens(tab, { active: true });
    await ask("info", { tab: "t1" });
    expect(browser.collapsed).toEqual([]);
  });

  it("隔一会儿才打开的，用收到事件时的状态", async () => {
    const tab = await open();
    state("minimized");
    await ask("input", { tab: "t1" });
    await ask("cdp", { tab: "t1", method: "Input.dispatchMouseEvent", params: {} });
    // 用户在这期间自己还原了窗口
    state("normal");
    browser.now += 101;
    windowOpen(tab);
    await ask("info", { tab: "t1" });
    expect(browser.collapsed).toEqual([]);
    state("minimized");
    await ask("finish", { tab: "t1" });
    windowOpen(tab);
    await vi.waitFor(() => {
      expect(browser.collapsed.length).toBeGreaterThan(0);
    });
  });

  it("同协议同主机的链接直接用网址建标签", async () => {
    const source = await open();
    await ask("openLink", { tab: "t1", url: "https://a.test/y", referrer: null, direct: true });
    const opened = browser.tabs.at(-1);
    expect(opened).toMatchObject({ pendingUrl: "https://a.test/y", active: false });
    expect(opened?.groupId).toBe(browser.tab(source).groupId);
    expect(browser.debugged.has(opened?.id ?? 0)).toBe(false);
    expect(browser.port.events("tabAdopted")).toMatchObject([
      { source: "t1", url: "https://a.test/y" },
    ]);
  });

  it("跨站的链接先建空白标签，再带来源页地址导航；没有就不带", async () => {
    await open();
    for (const referrer of ["https://a.test/", null]) {
      await ask("openLink", { tab: "t1", url: "https://b.org/", referrer, direct: false });
      const opened = browser.tabs.at(-1);
      expect(opened).toMatchObject({ pendingUrl: "about:blank", active: false });
      expect(browser.commands.at(-1)).toEqual({
        tabId: opened?.id,
        method: "Page.navigate",
        params: { url: "https://b.org/", ...(referrer ? { referrer } : {}) },
      });
    }
    expect(browser.collapsed).toEqual([]);
  });
});

describe("网站图标", () => {
  it("取浏览器已有的图标，和默认图标相同时按没有处理", async () => {
    icons = { "https://a.test/": "图标", "http://b.test:8080/": "另一个" };
    const data = (text: string) => `data:image/png;base64,${Buffer.from(text).toString("base64")}`;
    expect((await reply("icon", { site: "a.test" })).result).toBe(data("图标"));
    expect((await reply("icon", { site: "b.test:8080" })).result).toBe(data("另一个"));
    expect((await reply("icon", { site: "c.test" })).result).toBeNull();
  });
});
