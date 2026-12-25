// 扩展的全部逻辑（ADR-0155 第 2、6、8 节）：建标签和标签页组、转发调试命令、报告标签变化。
// 消息格式见 docs/protocols/browser-extension.md。读页面、点击、输入的逻辑都在外壳里。

import { type ChromeApi, type Port, type Tab } from "./chrome.js";
import { FORWARDED_COMMANDS } from "./commands.js";

export const PROTOCOL = 1;
export const HOMEPAGE = "https://nocturne.koxia.cn/";
const RECONNECT = "reconnect";
/** 收回最小化窗口最多持续多久。 */
const COLLAPSE_MS = 300;
/** 输入命令返回后，多久之内打开的新标签仍算这次输入打开的。 */
const INPUT_SLACK_MS = 100;
/**
 * 上一轮可能还开着对话框：Page.enable 多久不回就认为还开着。
 * 对话框开着和页面同步执行长任务时 Page.enable 都不回，chrome.debugger 没有单独查询对话框
 * 的命令；实测 2.5 秒同步任务答完后 Page.enable 约 2.5 秒才回，这里留出余量。
 */
const DIALOG_PROBE_MS = 4000;

export interface Deps {
  hostName: string;
  browser: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  fetch(url: string): Promise<{ ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;
  uuid(): string;
}

/** 只存在 chrome.storage.session，浏览器关闭后消失。 */
interface State {
  /** 这个用户配置在本次浏览器运行里的标识 */
  profile: string;
  /** 建这些标签的 Nocturne 运行标识：换了就不再认旧标签 */
  instance: string;
  /** 窗口最后获得焦点的时间 */
  focused: number;
  tabs: Record<string, { tabId: number; group: string }>;
  groups: Record<string, { id: number; title: string }>;
}

interface Request {
  id: number;
  op: string;
  tab: string;
  url: string;
  group: string;
  title: string | null;
  method: string;
  params: object;
  referrer: string | null;
  direct: boolean;
  site: string;
  /** prepare 时外壳记得这个标签上一轮有对话框没回答 */
  dialog?: boolean;
}

/** 有固定错误码的失败，外壳按错误码给模型说明。 */
class Fault extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const ignore = () => undefined;

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  try {
    // 调试命令的失败是一段 JSON
    const parsed = JSON.parse(text) as { message?: unknown };
    return typeof parsed.message === "string" ? parsed.message : text;
  } catch {
    return text;
  }
}

function describe(tab: Tab) {
  const url = tab.url ?? "";
  const blank = url === "" || url === "about:blank";
  return {
    url: blank ? (tab.pendingUrl ?? url) : url,
    title: tab.title ?? "",
    loading: tab.status !== "complete",
  };
}

export function startExtension(api: ChromeApi, deps: Deps): void {
  let state: State = { profile: "", instance: "", focused: 0, tabs: {}, groups: {} };
  let port: Port | undefined;
  /** 本机程序在这个连接上说过话：没说过就断开表示它没有登记 */
  let heard = false;
  /** 已和 Nocturne 确认过版本 */
  let online = false;
  /** 点了图标，等连上本机程序后打开 Nocturne */
  let clicked = false;
  const attached = new Set<number>();
  /** 见过打开、还没见到关闭的对话框；断开调试后仍保留，等探测确认 */
  const dialogs = new Set<number>();
  const dialogWaits = new Map<number, { done: boolean; promise: Promise<void> }>();
  /** 每个窗口当前和上一个标签，用来切回用户原来的标签 */
  const active = new Map<number, { current: number; previous: number | undefined }>();
  /** 模型输入之前窗口是不是最小化，`until` 之前打开的新标签以它为准 */
  const inputs = new Map<number, { minimized: boolean; windowId: number; until: number }>();
  const collapsing = new Set<number>();

  const save = () => {
    void api.storage.session.set({ state }).catch(ignore);
  };
  const keyOf = (tabId: number | undefined) =>
    Object.entries(state.tabs).find(([, tab]) => tab.tabId === tabId)?.[0];
  const owned = (key: string) => {
    const tab = state.tabs[key];
    if (!tab) throw new Fault("tab_closed", "标签已关闭");
    return tab;
  };
  const getOwned = async (key: string) => {
    const { tabId } = owned(key);
    const tab = await api.tabs.get(tabId).catch(() => undefined);
    if (!tab) throw new Fault("tab_closed", "标签已关闭");
    return { ...tab, id: tabId };
  };
  const forget = (key: string) => {
    const tab = state.tabs[key];
    if (!tab) return;
    state.tabs = Object.fromEntries(Object.entries(state.tabs).filter(([other]) => other !== key));
    inputs.delete(tab.tabId);
    dialogs.delete(tab.tabId);
    dialogWaits.delete(tab.tabId);
    save();
  };
  const event = (name: string, body: object) => {
    if (online) port?.postMessage({ type: "event", event: name, ...body });
  };

  // ── 恢复状态之前到的事件按顺序补上 ──

  let backlog: (() => void)[] | undefined = [];
  const later = (run: () => void) => {
    if (backlog) backlog.push(run);
    else run();
  };
  /** 建标签、归组和改组名一个一个来，同一个会话不会建出两个组。 */
  let tail: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const result = tail.then(run);
    tail = result.catch(ignore);
    return result;
  };

  // ── 调试连接 ──

  const send = (tabId: number, method: string, params: object = {}) =>
    api.debugger.sendCommand({ tabId }, method, params);
  const detachNow = (tabId: number) => api.debugger.detach({ tabId }).catch(ignore);

  function closedDialog(tabId: number): void {
    dialogs.delete(tabId);
    const key = keyOf(tabId);
    if (key) event("cdp", { tab: key, method: "Page.javascriptDialogClosed", params: {} });
  }

  async function attach(tabId: number, mayDialog = false): Promise<void> {
    // 后台脚本重启后自己的调试可能还连着：先断开再连
    await detachNow(tabId);
    const busy = () => new Fault("devtools_attached", "开发者工具正连着这个标签");
    const targets = await api.debugger.getTargets();
    if (targets.some((target) => target.tabId === tabId && target.attached)) throw busy();
    await api.debugger.attach({ tabId }, "1.3").catch((error: unknown) => {
      throw /already attached/i.test(errorText(error)) ? busy() : error;
    });
    attached.add(tabId);
    // 网页当作自己有焦点，后台标签的定时器和输入才正常
    void send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(ignore);
    const known = dialogs.has(tabId) || mayDialog;
    const enabling = send(tabId, "Page.enable");
    if (known) {
      // 对话框还开着时 Page.enable 不会回复；短暂等一下，没回复就当还在等用户
      const first = await Promise.race([
        enabling.then(() => "ok" as const),
        deps.sleep(DIALOG_PROBE_MS).then(() => "wait" as const),
      ]);
      if (first === "wait") {
        dialogs.add(tabId);
        const waiting = { done: false, promise: Promise.resolve() };
        const ready = enabling
          .then(() => send(tabId, "DOM.enable"))
          .then(() => {
            if (attached.has(tabId)) closedDialog(tabId);
          })
          .catch(ignore)
          .finally(() => {
            waiting.done = true;
            if (dialogWaits.get(tabId) === waiting) dialogWaits.delete(tabId);
          });
        waiting.promise = ready;
        dialogWaits.set(tabId, waiting);
        throw new Fault("dialog_open", "网页弹出了对话框，正在等用户在浏览器里回答");
      }
      closedDialog(tabId);
      await send(tabId, "DOM.enable");
      return;
    }
    await enabling;
    await send(tabId, "DOM.enable");
  }

  async function detach(tabId: number): Promise<void> {
    inputs.delete(tabId);
    if (!attached.delete(tabId)) return;
    void send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(ignore);
    await detachNow(tabId);
  }

  // ── 标签页组 ──

  /** 会话已有的组在哪个窗口；没有组时用最后获得焦点的普通窗口。 */
  async function windowFor(group: string): Promise<number | undefined> {
    const known = state.groups[group];
    if (known) {
      const found = await api.tabGroups.get(known.id).catch(() => undefined);
      if (found) return found.windowId;
      state.groups = Object.fromEntries(
        Object.entries(state.groups).filter(([other]) => other !== group),
      );
    }
    const options = { windowTypes: ["normal"] as ["normal"] };
    const last = await api.windows.getLastFocused(options).catch(() => undefined);
    if (last?.type === "normal") return last.id;
    return (await api.windows.getAll(options))[0]?.id;
  }

  async function rename(group: string, title: string | null): Promise<void> {
    const known = state.groups[group];
    const name = title ?? "Nocturne";
    if (!known || known.title === name) return;
    await api.tabGroups.update(known.id, { title: name });
    known.title = name;
    save();
  }

  /** 放进会话的组并记为模型的标签。 */
  async function join(key: string, tabId: number, windowId: number, group: string): Promise<void> {
    const known = state.groups[group];
    const id = await api.tabs.group(
      known
        ? { tabIds: [tabId], groupId: known.id }
        : { tabIds: [tabId], createProperties: { windowId } },
    );
    state.groups[group] = { id, title: known?.title ?? "" };
    state.tabs[key] = { tabId, group };
    save();
  }

  // ── 外壳的请求 ──

  async function open(request: Request) {
    return exclusive(async () => {
      const windowId = await windowFor(request.group);
      const tab =
        windowId === undefined
          ? (await api.windows.create({ url: request.url, focused: false })).tabs?.[0]
          : await api.tabs.create({ url: request.url, windowId, active: false });
      if (tab?.id === undefined) throw new Error("没有建出标签");
      await join(request.tab, tab.id, tab.windowId, request.group);
      await rename(request.group, request.title);
      return describe(await getOwned(request.tab));
    });
  }

  async function prepare(request: Request) {
    const tab = await getOwned(request.tab);
    await exclusive(() => rename(request.group, request.title));
    const waiting = dialogWaits.get(tab.id);
    if (waiting) {
      if (!waiting.done)
        throw new Fault("dialog_open", "网页弹出了对话框，正在等用户在浏览器里回答");
      await waiting.promise;
    }
    if (!attached.has(tab.id)) await attach(tab.id, request.dialog === true);
    // Windows 上的浏览器不绘制看不见的标签：操作期间保持一路很小的录制
    void send(tab.id, "Page.startScreencast", {
      format: "jpeg",
      quality: 10,
      maxWidth: 32,
      maxHeight: 32,
      everyNthFrame: 1,
    }).catch(ignore);
    return describe(await getOwned(request.tab));
  }

  async function cdp(request: Request): Promise<unknown> {
    if (!FORWARDED_COMMANDS.has(request.method)) {
      throw new Fault("command_not_allowed", `扩展不转发 ${request.method}`);
    }
    const { tabId } = owned(request.tab);
    if (!attached.has(tabId)) throw new Error("标签没有连上调试");
    const input = request.method.startsWith("Input.") ? inputs.get(tabId) : undefined;
    if (input) input.until = Infinity;
    try {
      return await send(tabId, request.method, request.params);
    } finally {
      if (input) input.until = deps.now() + INPUT_SLACK_MS;
    }
  }

  async function beginInput(request: Request) {
    const tab = await getOwned(request.tab);
    const minimized = (await api.windows.get(tab.windowId)).state === "minimized";
    inputs.set(tab.id, { minimized, windowId: tab.windowId, until: Infinity });
    return { minimized };
  }

  /** 窗口最小化时代替网页打开链接：扩展建的后台标签不会还原窗口。 */
  async function openLink(request: Request): Promise<void> {
    const { group } = owned(request.tab);
    const source = await getOwned(request.tab);
    const key = deps.uuid();
    const tabId = await exclusive(async () => {
      const url = request.direct ? request.url : "about:blank";
      const tab = await api.tabs.create({ url, windowId: source.windowId, active: false });
      if (tab.id === undefined) throw new Error("没有建出标签");
      await join(key, tab.id, tab.windowId, group);
      return tab.id;
    });
    if (!request.direct) {
      await attach(tabId);
      const referrer = request.referrer ? { referrer: request.referrer } : {};
      void send(tabId, "Page.navigate", { url: request.url, ...referrer }).catch(ignore);
    }
    await adopted(key, request.tab);
  }

  async function adopted(key: string, source: string): Promise<void> {
    const tab = await getOwned(key);
    event("tabAdopted", { tab: key, source, ...describe(tab) });
  }

  let defaultIcon: string | undefined;
  async function icon(site: string): Promise<string | null> {
    const load = async (page: string) => {
      const url = new URL(api.runtime.getURL("/_favicon/"));
      url.searchParams.set("pageUrl", page);
      url.searchParams.set("size", "32");
      const response = await deps.fetch(url.href);
      if (!response.ok) return undefined;
      const bytes = new Uint8Array(await response.arrayBuffer());
      return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    };
    // 没有图标时浏览器返回默认图标，和一个不存在的网站比较才知道
    defaultIcon ??= await load("https://nocturne.invalid/");
    for (const scheme of ["https", "http"]) {
      const found = await load(`${scheme}://${site}/`);
      if (found && found !== defaultIcon) return `data:image/png;base64,${found}`;
    }
    return null;
  }

  async function run(request: Request): Promise<unknown> {
    switch (request.op) {
      case "open":
        return open(request);
      case "prepare":
        return prepare(request);
      case "info":
        return describe(await getOwned(request.tab));
      case "input":
        return beginInput(request);
      case "cdp":
        return cdp(request);
      case "openLink":
        return openLink(request);
      case "icon":
        return icon(request.site);
      case "finish": {
        const { tabId } = owned(request.tab);
        inputs.delete(tabId);
        if (attached.has(tabId)) await send(tabId, "Page.stopScreencast");
        return null;
      }
      case "detach":
        return detach(owned(request.tab).tabId);
      case "release":
      case "close": {
        const { tabId } = owned(request.tab);
        forget(request.tab);
        await detach(tabId);
        if (request.op === "close") await api.tabs.remove(tabId);
        return null;
      }
      default:
        throw new Fault("command_not_allowed", `扩展不认识 ${request.op}`);
    }
  }

  async function answer(from: Port, request: Request): Promise<void> {
    const reply = (body: object) => {
      if (port === from) from.postMessage({ type: "res", id: request.id, ...body });
    };
    try {
      reply({ result: (await run(request)) ?? null });
    } catch (error) {
      const code = error instanceof Fault ? error.code : "";
      reply({ error: { code, message: errorText(error) } });
    }
  }

  // ── 与 Nocturne 的连接 ──

  function lost(): void {
    online = false;
    for (const tabId of [...attached]) void detach(tabId);
  }

  function retryLater(): void {
    void (async () => {
      // 已经排好的不推迟，浏览器定时器的最小间隔就是 30 秒
      if (await api.alarms.get(RECONNECT)) return;
      await api.alarms.create(RECONNECT, { delayInMinutes: 0.5, periodInMinutes: 0.5 });
    })().catch(ignore);
  }

  function connect(): void {
    if (port) return;
    const opened = api.runtime.connectNative(deps.hostName);
    port = opened;
    heard = false;
    opened.onMessage.addListener((message) => {
      if (port === opened) receive(opened, message as Record<string, unknown>);
    });
    opened.onDisconnect.addListener(() => {
      // 读一次，否则浏览器记成未处理的错误
      const _lastError = api.runtime.lastError;
      if (port !== opened) return;
      port = undefined;
      lost();
      if (clicked && !heard) void api.tabs.create({ url: HOMEPAGE }).catch(ignore);
      clicked = false;
      retryLater();
    });
  }

  function receive(from: Port, message: Record<string, unknown>): void {
    if (!heard) {
      heard = true;
      void api.alarms.clear(RECONNECT).catch(ignore);
    }
    switch (message.type) {
      case "host":
        lost();
        if (clicked) from.postMessage({ type: "open_app" });
        clicked = false;
        if (message.connected === true) {
          from.postMessage({
            type: "hello",
            protocol: PROTOCOL,
            extVersion: api.runtime.getManifest().version,
            browser: deps.browser,
            profile: state.profile,
            focused: state.focused,
            tabs: Object.keys(state.tabs),
          });
        }
        break;
      case "welcome":
        if (message.instance !== state.instance) {
          // Nocturne 重启过：旧标签留给用户，不再操作
          state = { ...state, instance: String(message.instance), tabs: {}, groups: {} };
          save();
        }
        online = true;
        break;
      case "reject":
        // 没有启用或版本对不上：断开，稍后再试
        port = undefined;
        from.disconnect();
        lost();
        retryLater();
        break;
      case "req":
        if (online) void answer(from, message as unknown as Request);
        break;
    }
  }

  // ── 新标签和窗口 ──

  /** 只在窗口原本就是最小化时调用：反复收回，直到到时。 */
  async function collapse(windowId: number): Promise<void> {
    if (collapsing.has(windowId)) return;
    collapsing.add(windowId);
    const deadline = deps.now() + COLLAPSE_MS;
    try {
      while (deps.now() < deadline) {
        await api.windows.update(windowId, { state: "minimized" });
        await deps.sleep(4);
      }
    } catch {
      // 窗口已经关了
    } finally {
      collapsing.delete(windowId);
    }
  }

  async function windowOpened(tabId: number): Promise<void> {
    const input = inputs.get(tabId);
    if (input && deps.now() <= input.until) {
      if (input.minimized) await collapse(input.windowId);
      return;
    }
    // 网页隔一会儿才打开：看此刻的状态
    const { windowId } = await api.tabs.get(tabId);
    if ((await api.windows.get(windowId)).state === "minimized") await collapse(windowId);
  }

  function pageOpenedTab(sourceTabId: number, tabId: number): void {
    const source = keyOf(sourceTabId);
    if (!source) return;
    const { group } = owned(source);
    if (attached.has(sourceTabId)) {
      const shown = [...active.values()].find((entry) => entry.current === tabId);
      if (shown?.previous !== undefined) {
        void api.tabs.update(shown.previous, { active: true }).catch(ignore);
      }
      // 内嵌的其他网站打开时收不到 Page.windowOpen
      const input = inputs.get(sourceTabId);
      if (input?.minimized && deps.now() <= input.until) void collapse(input.windowId);
    }
    if (!online) return;
    void exclusive(async () => {
      const [tab, from] = await Promise.all([api.tabs.get(tabId), api.tabs.get(sourceTabId)]);
      // 独立小窗口不归入，由用户处理
      if (tab.windowId !== from.windowId || !state.tabs[source]) return;
      const key = deps.uuid();
      await join(key, tabId, tab.windowId, group);
      await adopted(key, source);
    }).catch(ignore);
  }

  async function checkGroup(key: string): Promise<void> {
    const tab = await getOwned(key);
    if (tab.groupId === state.groups[owned(key).group]?.id) return;
    forget(key);
    event("tabUngrouped", { tab: key });
    await detach(tab.id);
  }

  // ── 监听：后台脚本每次启动都要立即登记 ──

  api.runtime.onStartup.addListener(ignore);
  api.runtime.onInstalled.addListener(ignore);
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === RECONNECT) later(connect);
  });
  api.action.onClicked.addListener(() => {
    later(() => {
      if (port && heard) {
        port.postMessage({ type: "open_app" });
        return;
      }
      clicked = true;
      connect();
    });
  });
  api.windows.onFocusChanged.addListener((windowId) => {
    if (windowId < 0) return;
    later(() => {
      state.focused = deps.now();
      save();
      event("focus", { at: state.focused });
    });
  });
  api.windows.onRemoved.addListener((windowId) => {
    active.delete(windowId);
  });
  api.tabs.onActivated.addListener(({ tabId, windowId }) => {
    later(() => {
      const last = active.get(windowId);
      if (last?.current === tabId) return;
      active.set(windowId, { current: tabId, previous: last?.current });
    });
  });
  api.tabs.onUpdated.addListener((tabId, change, tab) => {
    later(() => {
      const key = keyOf(tabId);
      if (!key) return;
      if (change.groupId !== undefined) void checkGroup(key).catch(ignore);
      if (change.url !== undefined || change.title !== undefined || change.status !== undefined) {
        event("tabUpdated", { tab: key, ...describe(tab) });
      }
    });
  });
  api.tabs.onRemoved.addListener((tabId) => {
    later(() => {
      attached.delete(tabId);
      dialogs.delete(tabId);
      dialogWaits.delete(tabId);
      const key = keyOf(tabId);
      if (!key) return;
      forget(key);
      event("tabRemoved", { tab: key });
    });
  });
  api.tabs.onReplaced.addListener((added, removed) => {
    later(() => {
      attached.delete(removed);
      const tab = Object.values(state.tabs).find((item) => item.tabId === removed);
      if (!tab) return;
      tab.tabId = added;
      save();
    });
  });
  api.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
    later(() => {
      pageOpenedTab(sourceTabId, tabId);
    });
  });
  api.debugger.onDetach.addListener(({ tabId }, reason) => {
    later(() => {
      if (tabId === undefined) return;
      attached.delete(tabId);
      const key = keyOf(tabId);
      if (key) event("detached", { tab: key, reason });
    });
  });
  api.debugger.onEvent.addListener(({ tabId }, method, params) => {
    later(() => {
      if (tabId === undefined || !attached.has(tabId)) return;
      const key = keyOf(tabId);
      switch (method) {
        case "Page.screencastFrame":
          void send(tabId, "Page.screencastFrameAck", { sessionId: params?.sessionId }).catch(
            ignore,
          );
          break;
        case "Page.windowOpen":
          void windowOpened(tabId).catch(ignore);
          break;
        case "Page.frameNavigated":
          if ((params?.frame as { parentId?: string } | undefined)?.parentId) break;
          if (key) event("cdp", { tab: key, method, params });
          break;
        case "Page.javascriptDialogOpening":
          dialogs.add(tabId);
          if (key) event("cdp", { tab: key, method, params });
          break;
        case "Page.javascriptDialogClosed":
          dialogs.delete(tabId);
          if (key) event("cdp", { tab: key, method, params });
          break;
      }
    });
  });

  async function restore(): Promise<void> {
    const stored = (await api.storage.session.get("state")).state as State | undefined;
    if (stored) {
      state = stored;
    } else {
      const last = await api.windows
        .getLastFocused({ windowTypes: ["normal"] })
        .catch(() => undefined);
      state.profile = deps.uuid();
      state.focused = last?.focused ? deps.now() : 0;
    }
    for (const tab of await api.tabs.query({ active: true })) {
      if (tab.id !== undefined) active.set(tab.windowId, { current: tab.id, previous: undefined });
    }
    for (const [key, { tabId, group }] of Object.entries(state.tabs)) {
      // 上次的后台脚本留下的调试
      await detachNow(tabId);
      const tab = await api.tabs.get(tabId).catch(() => undefined);
      if (tab?.groupId !== state.groups[group]?.id || !tab) forget(key);
    }
    save();
  }

  void restore()
    .catch(ignore)
    .then(() => {
      const waiting = backlog ?? [];
      backlog = undefined;
      for (const run of waiting) run();
      connect();
    });
}
