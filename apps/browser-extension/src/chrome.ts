// 扩展用到的浏览器接口。只声明实际用到的部分，测试用假的实现替换。

export interface ChromeEvent<Args extends unknown[]> {
  addListener(listener: (...args: Args) => void): void;
}

export interface Tab {
  id?: number;
  windowId: number;
  groupId: number;
  active: boolean;
  url?: string;
  pendingUrl?: string;
  title?: string;
  status?: string;
}

export interface Window {
  id?: number;
  type?: string;
  state?: string;
  focused: boolean;
  tabs?: Tab[];
}

export interface Port {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: ChromeEvent<[message: unknown]>;
  onDisconnect: ChromeEvent<[]>;
}

export interface Debuggee {
  tabId?: number;
}

export interface TabChange {
  status?: string;
  url?: string;
  title?: string;
  groupId?: number;
}

export interface ChromeApi {
  runtime: {
    lastError?: unknown;
    connectNative(name: string): Port;
    getManifest(): { version: string };
    getURL(path: string): string;
    onStartup: ChromeEvent<[]>;
    onInstalled: ChromeEvent<[]>;
  };
  action: { onClicked: ChromeEvent<[]> };
  alarms: {
    create(name: string, info: { delayInMinutes: number; periodInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    get(name: string): Promise<unknown>;
    onAlarm: ChromeEvent<[alarm: { name: string }]>;
  };
  storage: {
    session: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  tabs: {
    get(tabId: number): Promise<Tab>;
    query(filter: { active: boolean }): Promise<Tab[]>;
    create(options: { url: string; windowId?: number; active?: boolean }): Promise<Tab>;
    update(tabId: number, options: { active: boolean }): Promise<unknown>;
    remove(tabId: number): Promise<void>;
    group(options: {
      tabIds: [number];
      groupId?: number;
      createProperties?: { windowId: number };
    }): Promise<number>;
    onActivated: ChromeEvent<[info: { tabId: number; windowId: number }]>;
    onUpdated: ChromeEvent<[tabId: number, change: TabChange, tab: Tab]>;
    onRemoved: ChromeEvent<[tabId: number]>;
    onReplaced: ChromeEvent<[added: number, removed: number]>;
  };
  tabGroups: {
    get(groupId: number): Promise<{ windowId: number }>;
    update(groupId: number, options: { title: string }): Promise<unknown>;
  };
  windows: {
    get(windowId: number): Promise<Window>;
    getAll(options: { windowTypes: ["normal"] }): Promise<Window[]>;
    getLastFocused(options: { windowTypes: ["normal"] }): Promise<Window>;
    create(options: { url: string; focused: boolean }): Promise<Window>;
    update(windowId: number, options: { state: "minimized" }): Promise<unknown>;
    onFocusChanged: ChromeEvent<[windowId: number]>;
    onRemoved: ChromeEvent<[windowId: number]>;
  };
  webNavigation: {
    onCreatedNavigationTarget: ChromeEvent<
      [details: { sourceTabId: number; tabId: number; url: string }]
    >;
  };
  debugger: {
    attach(target: Debuggee, version: string): Promise<void>;
    detach(target: Debuggee): Promise<void>;
    sendCommand(target: Debuggee, method: string, params?: object): Promise<unknown>;
    getTargets(): Promise<{ tabId?: number; attached: boolean }[]>;
    onEvent: ChromeEvent<[source: Debuggee, method: string, params?: Record<string, unknown>]>;
    onDetach: ChromeEvent<[source: Debuggee, reason: string]>;
  };
}
