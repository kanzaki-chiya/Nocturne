import { type ChromeApi, type ChromeEvent, type Tab, type Window } from "../src/chrome.js";

class FakeEvent<Args extends unknown[]> implements ChromeEvent<Args> {
  private readonly listeners: ((...args: Args) => void)[] = [];
  addListener(listener: (...args: Args) => void) {
    this.listeners.push(listener);
  }
  emit(...args: Args) {
    for (const listener of this.listeners) listener(...args);
  }
}

/** 本机程序的一端：测试在这里扮演外壳。 */
export class FakePort {
  readonly onMessage = new FakeEvent<[message: unknown]>();
  readonly onDisconnect = new FakeEvent<[]>();
  readonly sent: Record<string, unknown>[] = [];
  disconnected = false;
  postMessage(message: unknown) {
    // 真的端口会序列化
    this.sent.push(JSON.parse(JSON.stringify(message)) as Record<string, unknown>);
  }
  disconnect() {
    this.disconnected = true;
  }
  events(name: string) {
    return this.sent.filter((message) => message.type === "event" && message.event === name);
  }
}

type FakeTab = Tab & { id: number };

/** 浏览器本身：在扩展的后台脚本重启之间一直在。 */
export class FakeBrowser {
  tabs: FakeTab[] = [];
  windows: (Window & { id: number })[] = [
    { id: 1, type: "normal", state: "normal", focused: true },
  ];
  groups = new Map<number, { windowId: number; title: string }>();
  session: Record<string, unknown> = {};
  alarms = new Set<string>();
  /** 连着调试的标签和连的一方 */
  debugged = new Map<number, "nocturne" | "devtools">();
  commands: { tabId: number; method: string; params: unknown }[] = [];
  collapsed: number[] = [];
  ports: FakePort[] = [];
  now = 1000;
  nextId = 100;
  respond: (tabId: number, method: string) => unknown = () => ({});

  add(tab: Partial<FakeTab>): FakeTab {
    const created: FakeTab = {
      id: this.nextId++,
      windowId: 1,
      groupId: -1,
      active: false,
      url: "https://user.test/private",
      title: "用户的标签",
      status: "complete",
      ...tab,
    };
    this.tabs.push(created);
    return created;
  }
  tab(id: number): FakeTab {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  }
  get port(): FakePort {
    const port = this.ports.at(-1);
    if (!port) throw new Error("没有连接本机程序");
    return port;
  }
  activeTab(windowId = 1) {
    return this.tabs.find((tab) => tab.active && tab.windowId === windowId)?.id;
  }
  methods(tabId: number) {
    return this.commands.filter((item) => item.tabId === tabId).map((item) => item.method);
  }

  /** 新的后台脚本看到的接口：监听是新的，浏览器状态还在。 */
  start() {
    const events = {
      onStartup: new FakeEvent<[]>(),
      onInstalled: new FakeEvent<[]>(),
      onClicked: new FakeEvent<[]>(),
      onAlarm: new FakeEvent<[alarm: { name: string }]>(),
      onActivated: new FakeEvent<[info: { tabId: number; windowId: number }]>(),
      onUpdated: new FakeEvent<[tabId: number, change: object, tab: Tab]>(),
      onTabRemoved: new FakeEvent<[tabId: number]>(),
      onReplaced: new FakeEvent<[added: number, removed: number]>(),
      onFocusChanged: new FakeEvent<[windowId: number]>(),
      onWindowRemoved: new FakeEvent<[windowId: number]>(),
      onTarget: new FakeEvent<[details: { sourceTabId: number; tabId: number; url: string }]>(),
      onDebugEvent: new FakeEvent<
        [source: { tabId?: number }, method: string, params?: Record<string, unknown>]
      >(),
      onDetach: new FakeEvent<[source: { tabId?: number }, reason: string]>(),
    };
    const copy = <T>(value: T) => Promise.resolve(structuredClone(value));
    const attempt = <T>(run: () => T) => {
      try {
        return copy(run());
      } catch (error) {
        return Promise.reject(error as Error);
      }
    };
    const window = (id: number) => {
      const found = this.windows.find((item) => item.id === id);
      if (!found) throw new Error(`No window with id: ${id}.`);
      return found;
    };
    const activate = (tabId: number) => {
      const tab = this.tab(tabId);
      for (const other of this.tabs) if (other.windowId === tab.windowId) other.active = false;
      tab.active = true;
      events.onActivated.emit({ tabId, windowId: tab.windowId });
    };
    const change = (tabId: number, changed: Partial<Tab>) => {
      const tab = this.tab(tabId);
      Object.assign(tab, changed);
      events.onUpdated.emit(tabId, changed, structuredClone(tab));
    };
    const api: ChromeApi = {
      runtime: {
        connectNative: () => {
          const port = new FakePort();
          this.ports.push(port);
          return port;
        },
        getManifest: () => ({ version: "1.0.0" }),
        getURL: (path) => `chrome-extension://self${path}`,
        onStartup: events.onStartup,
        onInstalled: events.onInstalled,
      },
      action: { onClicked: events.onClicked },
      alarms: {
        create: (name) => {
          this.alarms.add(name);
          return Promise.resolve();
        },
        clear: (name) => copy(this.alarms.delete(name)),
        get: (name) => copy(this.alarms.has(name) ? { name } : undefined),
        onAlarm: events.onAlarm,
      },
      storage: {
        session: {
          get: (key) => copy(key in this.session ? { [key]: this.session[key] } : {}),
          set: (items) => {
            Object.assign(this.session, structuredClone(items));
            return Promise.resolve();
          },
        },
      },
      tabs: {
        get: (id) => attempt(() => this.tab(id)),
        query: () => copy(this.tabs.filter((tab) => tab.active)),
        create: ({ url, windowId = 1, active = true }) =>
          attempt(() => {
            window(windowId);
            const tab = this.add({
              windowId,
              url: "",
              pendingUrl: url,
              title: "",
              status: "loading",
            });
            if (active) activate(tab.id);
            return tab;
          }),
        update: (id) => attempt(() => activate(id)),
        remove: (id) =>
          attempt(() => {
            this.tab(id);
            this.tabs = this.tabs.filter((tab) => tab.id !== id);
            events.onTabRemoved.emit(id);
          }),
        group: ({ tabIds, groupId, createProperties }) =>
          attempt(() => {
            const id = groupId ?? this.nextId++;
            if (groupId === undefined) {
              this.groups.set(id, { windowId: createProperties?.windowId ?? 1, title: "" });
            } else if (!this.groups.has(id)) throw new Error(`No group with id: ${id}.`);
            for (const tabId of tabIds) change(tabId, { groupId: id });
            return id;
          }),
        onActivated: events.onActivated,
        onUpdated: events.onUpdated,
        onRemoved: events.onTabRemoved,
        onReplaced: events.onReplaced,
      },
      tabGroups: {
        get: (id) =>
          attempt(() => {
            const group = this.groups.get(id);
            if (!group) throw new Error(`No group with id: ${id}.`);
            return group;
          }),
        update: (id, { title }) =>
          attempt(() => {
            const group = this.groups.get(id);
            if (!group) throw new Error(`No group with id: ${id}.`);
            group.title = title;
          }),
      },
      windows: {
        get: (id) => attempt(() => window(id)),
        getAll: () => copy(this.windows.filter((item) => item.type === "normal")),
        getLastFocused: () =>
          attempt(() => {
            const found = this.windows.find((item) => item.focused) ?? this.windows[0];
            if (!found) throw new Error("No last-focused window");
            return found;
          }),
        create: ({ url, focused }) =>
          attempt(() => {
            const created = { id: this.nextId++, type: "normal", state: "normal", focused };
            this.windows.push(created);
            const tab = this.add({ windowId: created.id, url: "", pendingUrl: url, active: true });
            return { ...created, tabs: [tab] };
          }),
        update: (id, { state }) =>
          attempt(() => {
            window(id).state = state;
            this.collapsed.push(id);
          }),
        onFocusChanged: events.onFocusChanged,
        onRemoved: events.onWindowRemoved,
      },
      webNavigation: { onCreatedNavigationTarget: events.onTarget },
      debugger: {
        attach: ({ tabId = 0 }) =>
          attempt(() => {
            this.tab(tabId);
            if (this.debugged.get(tabId) === "nocturne") {
              throw new Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
            }
            this.debugged.set(tabId, "nocturne");
          }),
        detach: ({ tabId = 0 }) =>
          attempt(() => {
            if (this.debugged.get(tabId) !== "nocturne") {
              throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
            }
            this.debugged.delete(tabId);
          }),
        sendCommand: ({ tabId = 0 }, method, params) => {
          if (this.debugged.get(tabId) !== "nocturne") {
            return Promise.reject(
              new Error(`Debugger is not attached to the tab with id: ${tabId}.`),
            );
          }
          this.commands.push({ tabId, method, params });
          return Promise.resolve(this.respond(tabId, method));
        },
        getTargets: () =>
          copy(this.tabs.map((tab) => ({ tabId: tab.id, attached: this.debugged.has(tab.id) }))),
        onEvent: events.onDebugEvent,
        onDetach: events.onDetach,
      },
    };
    return { api, events, activate, change };
  }
}
