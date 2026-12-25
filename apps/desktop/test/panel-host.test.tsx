/**
 * 右侧面板的会话接线（ADR-0060 修订 2026-10-18（二））：每个会话一套面板、没有会话时
 * 面板与快捷键都不可用、切换会话终端不结束、会话被删除时结束终端并清掉记录、
 * 旧全局标签一次性迁移、重启后按会话恢复。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  reduceSessionView,
  replaySessionView,
  type DurableEvent,
  type SessionView,
  type ToolCompletedArtifact,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

import type { OpenConversation } from "../src/conversations";
import type {
  AgentBrowserHost,
  AgentTabInfo,
  AgentUiState,
  AgentWatchMessage,
  AgentWatchSnapshot,
  BrowserHost,
  BrowserMessage,
  DesktopHost,
  TerminalHost,
  TerminalMessage,
} from "../src/host";
import { useSidePanel, type SidePanelController } from "../src/PanelHost";
import { TitlebarSlot } from "../src/PanelChrome";
import { buildSessionTree } from "../src/session-tree";
import { createPrefsStore, PREFS_KEY, type PrefsStore } from "../src/prefs";

vi.mock("../src/terminal-view", () => ({
  mountTerminal: () => ({
    write: () => undefined,
    fit: () => undefined,
    size: () => ({ cols: 80, rows: 24 }),
    focus: () => undefined,
    selection: () => "",
    clearSelection: () => undefined,
    mouseTracking: () => false,
    paste: () => undefined,
    clear: () => undefined,
    dispose: () => undefined,
  }),
}));

afterEach(cleanup);

it("clips a visible panel through both directions without reusing the startup splash class", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("no-preference"),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    const { prefs, host } = setup();
    prefs.update({
      panelSessionsMigrated: true,
      panelSessions: {
        a: { open: false, tabs: [] },
      },
    });
    const { container } = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "右侧面板" }));
    const rail = container.querySelector<HTMLElement>(".sp-rail");
    const panel = container.querySelector<HTMLElement>(".side-panel");
    expect(rail?.classList.contains("sp-opening")).toBe(true);
    expect(rail?.classList.contains("opening")).toBe(false);
    expect(panel?.hidden).toBe(false);
    if (rail === null) throw new Error("missing panel rail");
    // jsdom lacks AnimationEvent, so React may register its WebKit fallback event.
    fireEvent.animationEnd(rail, { animationName: "sp-rail-open" });
    fireEvent(rail, new Event("webkitAnimationEnd", { bubbles: true }));
    fireEvent.click(screen.getByRole("button", { name: "右侧面板" }));
    expect(rail.classList.contains("sp-closing")).toBe(true);
    expect(panel?.hidden).toBe(false);
    expect(panel?.hasAttribute("inert")).toBe(true);
    fireEvent.animationEnd(rail, { animationName: "sp-rail-close" });
    fireEvent(rail, new Event("webkitAnimationEnd", { bubbles: true }));
    expect(rail.hidden).toBe(true);
  } finally {
    vi.unstubAllGlobals();
  }
});

function memoryStorage(initial?: Record<string, string>): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial ?? {}));
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => {
      data.delete(k);
    },
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

function fakeTerminals() {
  const opened: { id: number; cwd: string; push: (m: TerminalMessage) => void }[] = [];
  const closed: number[] = [];
  let next = 1;
  const host: TerminalHost = {
    open: vi.fn(async ({ cwd }, onMessage) => {
      const id = next++;
      opened.push({ id, cwd, push: onMessage });
      return id;
    }),
    write: vi.fn(async () => undefined),
    resize: vi.fn(async () => undefined),
    close: vi.fn(async (id: number) => {
      closed.push(id);
    }),
    readClipboard: vi.fn(async () => ""),
    writeClipboard: vi.fn(async () => undefined),
  };
  return { host, opened, closed };
}

const rpc = {
  runtime: {
    listShells: vi.fn(async () => [
      { kind: "pwsh", name: "PowerShell 7", executable: "C:\\P\\pwsh.exe", available: true },
    ]),
    describeSettings: vi.fn(async () => [{ key: "shell", effective: "auto" }]),
  },
} as unknown as RpcClient;

function conversation(id: string, workspace: string): OpenConversation {
  return {
    session: { id, fileIndex: async () => [] },
    workspace,
    view: { entries: [], pendingSubagentPermissions: [] },
    turnChanges: new Map(),
  } as unknown as OpenConversation;
}

interface HarnessProps {
  prefs: PrefsStore;
  host: DesktopHost;
  sessionId: string | null;
  sessions: readonly { id: string; mtimeMs: number }[] | undefined;
  openIds?: ReadonlySet<string>;
  settingsOpen?: boolean;
  currentCwd?: string;
  view?: SessionView;
  controller?: { current: SidePanelController | null };
}

function Panel(props: HarnessProps) {
  const active =
    props.sessionId === null ? undefined : conversation(props.sessionId, `Z:\\${props.sessionId}`);
  if (active && props.view) active.view = props.view;
  if (active && props.currentCwd) active.view.currentCwd = props.currentCwd;
  const panel = useSidePanel({
    prefs: props.prefs,
    host: props.host,
    sessionId: props.sessionId,
    active,
    sessionCwd: undefined,
    sessions: props.sessions,
    openIds: props.openIds ?? new Set(props.sessionId === null ? [] : [props.sessionId]),
    loadDiff: vi.fn(),
    editors: { vscode: false, cursor: false },
    settingsOpen: props.settingsOpen ?? false,
    plainKey: null,
    client: undefined,
    ensureClient: async () => rpc,
  });
  if (props.controller !== undefined) props.controller.current = panel;
  return (
    <div className="body" ref={panel.bodyRef}>
      <nav className="sidebar" />
      <main className={`mainpane${panel.mainClass}`}>
        <textarea aria-label="输入框" />
      </main>
      {panel.mainOverlays}
      {panel.panel}
    </div>
  );
}

function Harness(props: HarnessProps) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <>
      <div ref={setSlot} />
      <TitlebarSlot.Provider value={slot}>
        <Panel {...props} />
      </TitlebarSlot.Provider>
    </>
  );
}

function setup(storage = memoryStorage()) {
  const terminals = fakeTerminals();
  const host = {
    terminals: terminals.host,
    openPath: vi.fn(async () => undefined),
    openUrl: vi.fn(async () => undefined),
    revealItem: vi.fn(async () => undefined),
    openInEditor: vi.fn(async () => undefined),
  } as unknown as DesktopHost;
  return { storage, prefs: createPrefsStore(storage), host, terminals };
}

it("保持窗口宽度时，侧栏变宽会压缩面板并切到覆盖，缩回后恢复并排", () => {
  let sidebarWidth = 248;
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly onResize: () => void) {}
      observe(element: Element) {
        callbacks.set(element, this.onResize);
      }
      disconnect() {
        for (const [element, callback] of callbacks) {
          if (callback === this.onResize) callbacks.delete(element);
        }
      }
    },
  );
  const original = HTMLElement.prototype.getBoundingClientRect;
  const bounds = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("body")) return new DOMRect(0, 0, 1150, 800);
      if (this.classList.contains("sidebar")) return new DOMRect(0, 0, sidebarWidth, 800);
      return original.call(this);
    });
  try {
    const { prefs, host } = setup();
    prefs.update({ panelSessionsMigrated: true, panelSessions: { a: { open: true, tabs: [] } } });
    const { container } = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={[]} />);
    const sidebar = container.querySelector<HTMLElement>(".sidebar");
    const rail = container.querySelector<HTMLElement>(".sp-rail");
    if (!sidebar || !rail) throw new Error("找不到侧栏或右侧面板");
    expect(rail.style.width).toBe("422px");
    expect(rail.classList.contains("overlay")).toBe(false);

    sidebarWidth = 400;
    act(() => callbacks.get(sidebar)?.());
    expect(rail.style.width).toBe("320px");
    expect(rail.classList.contains("overlay")).toBe(true);

    sidebarWidth = 248;
    act(() => callbacks.get(sidebar)?.());
    expect(rail.style.width).toBe("422px");
    expect(rail.classList.contains("overlay")).toBe(false);
  } finally {
    cleanup();
    bounds.mockRestore();
    vi.unstubAllGlobals();
  }
});

function agentInfo(over: Partial<AgentTabInfo> = {}): AgentTabInfo {
  return {
    tabId: "tab-1",
    rootSessionId: "a",
    actorSessionId: "a",
    title: "测试页",
    url: "http://127.0.0.1:9/",
    live: true,
    pinned: true,
    state: "agent",
    child: false,
    ...over,
  };
}

/** 外壳 watch 的假实现：测试里用 push 推快照和 present */
function agentHostOf(initial?: AgentWatchSnapshot) {
  const ui: AgentUiState[] = [];
  const control: { tabId: string; action: string }[] = [];
  let onMessage: ((message: AgentWatchMessage) => void) | undefined;
  const host: AgentBrowserHost = {
    watch: vi.fn(async (listener) => {
      onMessage = listener;
      return initial ?? { shellGeneration: 1, revision: 1, enabled: true, tabs: [] };
    }),
    uiState: vi.fn(async (next) => {
      ui.push(next);
    }),
    presented: vi.fn(async () => undefined),
    control: vi.fn(async (tabId, action) => {
      control.push({ tabId, action });
      return { revision: 2, state: action };
    }),
    dialog: vi.fn(async () => undefined),
    setEnabled: vi.fn(async (enabled) => ({ enabled, restartRequired: enabled })),
  };
  return {
    host,
    ui,
    control,
    push(message: AgentWatchMessage) {
      onMessage?.(message);
    },
  };
}

function stored(storage: Storage): Record<string, unknown> {
  return JSON.parse(storage.getItem(PREFS_KEY) ?? "{}") as Record<string, unknown>;
}

function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}

const panelEl = () => document.querySelector<HTMLElement>(".side-panel");

it("组字时真实 Ctrl+P 打开快速打开并阻止默认行为，Process 不触发，Esc 不开概览", async () => {
  const { prefs, host } = setup();
  render(<Harness prefs={prefs} host={host} sessionId="a" sessions={[{ id: "a", mtimeMs: 1 }]} />);
  act(() => {
    press({ key: "Process", code: "KeyP", keyCode: 229, ctrlKey: true, isComposing: true });
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => {
    press({ key: "Escape", isComposing: true });
  });
  expect(screen.queryByRole("dialog", { name: "会话概览" })).toBeNull();
  act(() => {
    expect(
      press({ key: "p", code: "KeyP", ctrlKey: true, isComposing: true }).defaultPrevented,
    ).toBe(true);
  });
  expect(await screen.findByRole("combobox", { name: "搜索文件" })).toBeTruthy();
});

it("没有会话（首页）：面板不显示，标题栏按钮置灰，面板快捷键不响应", () => {
  const { prefs, host, terminals } = setup();
  render(<Harness prefs={prefs} host={host} sessionId={null} sessions={[]} />);
  expect(panelEl()?.hidden).toBe(true);
  const button = screen.getByRole("button", { name: "右侧面板" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "会话概览" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  for (const init of [
    { key: "b", ctrlKey: true },
    { key: "t", ctrlKey: true },
    { key: "p", ctrlKey: true },
    { key: "`", code: "Backquote", ctrlKey: true },
  ]) {
    // 浏览器默认行为（Ctrl+P 打印）照样拦下，但面板什么都不做
    expect(press(init).defaultPrevented).toBe(true);
  }
  expect(panelEl()?.hidden).toBe(true);
  expect(screen.queryAllByRole("tab")).toHaveLength(0);
  expect(terminals.host.open).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("每个会话一套面板：切换会话换内容，终端在后台继续；会话被删除时结束终端并清掉记录", async () => {
  const { storage, prefs, host, terminals } = setup();
  const controller = { current: null as SidePanelController | null };
  const sessions = [
    { id: "a", mtimeMs: 1 },
    { id: "b", mtimeMs: 2 },
  ];
  const view = render(
    <Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} controller={controller} />,
  );
  // 会话刚有：面板关着
  expect(panelEl()?.hidden).toBe(true);
  act(() => {
    press({ key: "`", code: "Backquote", ctrlKey: true });
  });
  expect(panelEl()?.hidden).toBe(false);
  await waitFor(() => {
    expect(terminals.opened).toHaveLength(1);
  });
  expect(terminals.opened[0]?.cwd).toBe("Z:\\a");

  // 切到 b：b 的面板（关着、没有终端）；a 的终端不结束
  view.rerender(
    <Harness prefs={prefs} host={host} sessionId="b" sessions={sessions} controller={controller} />,
  );
  expect(panelEl()?.hidden).toBe(true);
  expect(terminals.closed).toEqual([]);
  act(() => {
    controller.current?.openFile("Z:\\b\\notes.md");
  });
  expect(panelEl()?.hidden).toBe(false);
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    expect.stringContaining("notes.md"),
  ]);
  expect(terminals.opened).toHaveLength(1);

  // 切回 a：还是那个终端（没有重开进程），没有 b 的文件
  view.rerender(
    <Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} controller={controller} />,
  );
  const tabs = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
  expect(tabs).toHaveLength(1);
  expect(tabs[0]).toContain("终端");
  expect(terminals.opened).toHaveLength(1);
  expect(terminals.closed).toEqual([]);

  // 存储：按会话记，终端不存
  const saved = stored(storage).panelSessions as Record<string, { tabs: { kind: string }[] }>;
  expect(saved.a?.tabs).toEqual([]);
  expect(saved.b?.tabs.map((t) => t.kind)).toEqual(["file"]);

  // a 被删除（列表里没了，也不再打开）：结束它的终端、清掉记录
  view.rerender(
    <Harness
      prefs={prefs}
      host={host}
      sessionId="b"
      sessions={[{ id: "b", mtimeMs: 2 }]}
      openIds={new Set(["b"])}
      controller={controller}
    />,
  );
  await waitFor(() => {
    expect(terminals.closed).toEqual([1]);
  });
  const after = stored(storage).panelSessions as Record<string, unknown>;
  expect(Object.keys(after)).toEqual(["b"]);
});

it("会话被删除后，todosCollapsedSessions 随 panelSessions 在同一处清掉（即使没有面板记录）", () => {
  const storage = memoryStorage({
    [PREFS_KEY]: JSON.stringify({
      panelSessionsMigrated: true,
      panelSessions: { a: { open: false, tabs: [] } },
      todosCollapsed: true,
      todosCollapsedSessions: { a: true, b: false, c: true },
    }),
  });
  const { prefs, host } = setup(storage);
  const view = render(
    <Harness
      prefs={prefs}
      host={host}
      sessionId="b"
      sessions={[
        { id: "a", mtimeMs: 1 },
        { id: "b", mtimeMs: 2 },
        { id: "c", mtimeMs: 3 },
      ]}
      openIds={new Set(["b"])}
    />,
  );
  // a（有面板也有清单记录）和 c（只有清单记录，没有面板记录）都被删除
  view.rerender(
    <Harness
      prefs={prefs}
      host={host}
      sessionId="b"
      sessions={[{ id: "b", mtimeMs: 2 }]}
      openIds={new Set(["b"])}
    />,
  );
  expect(prefs.get().todosCollapsedSessions).toEqual({ b: false });
  expect(prefs.get().todosCollapsed).toBe(true);
  expect(stored(storage).todosCollapsedSessions).toEqual({ b: false });
});

it("刚建好的会话还没进列表时不当作被删除", async () => {
  const { prefs, host, terminals } = setup();
  const view = render(<Harness prefs={prefs} host={host} sessionId="new" sessions={[]} />);
  act(() => {
    press({ key: "`", code: "Backquote", ctrlKey: true });
  });
  await waitFor(() => {
    expect(terminals.opened).toHaveLength(1);
  });
  // 列表刷新了但还没有它；它是打开着的
  view.rerender(
    <Harness prefs={prefs} host={host} sessionId="new" sessions={[{ id: "x", mtimeMs: 1 }]} />,
  );
  await act(async () => {
    await Promise.resolve();
  });
  expect(terminals.closed).toEqual([]);
});

it("旧全局标签只迁移一次，给最近活动的会话；重启后按会话恢复「文件」「变更」", () => {
  const storage = memoryStorage({
    [PREFS_KEY]: JSON.stringify({
      panelOpen: true,
      panelTabs: [
        { id: "c", kind: "changes" },
        { id: "f", kind: "file", workspace: "Z:\\y", absolutePath: "Z:\\y\\a.ts" },
      ],
      panelActiveTab: "f",
    }),
  });
  const first = setup(storage);
  const sessions = [
    { id: "x", mtimeMs: 1 },
    { id: "y", mtimeMs: 5 },
  ];
  // 列表还没到：不迁移
  const view = render(
    <Harness prefs={first.prefs} host={first.host} sessionId="y" sessions={undefined} />,
  );
  expect(stored(storage).panelSessionsMigrated).toBeUndefined();
  view.rerender(
    <Harness prefs={first.prefs} host={first.host} sessionId="y" sessions={sessions} />,
  );
  const saved = stored(storage);
  expect(saved.panelSessionsMigrated).toBe(true);
  expect(saved.panelTabs).toBeUndefined();
  expect(saved.panelOpen).toBeUndefined();
  expect(Object.keys(saved.panelSessions as object)).toEqual(["y"]);
  expect(panelEl()?.hidden).toBe(false);
  expect(screen.getAllByRole("tab")).toHaveLength(2);
  expect(screen.getByRole("tab", { selected: true }).textContent).toContain("a.ts");
  view.unmount();

  // 重启：同一份存储再读一遍，x 没有面板，y 恢复原样；不会再迁移一次
  const second = setup(storage);
  const again = render(
    <Harness prefs={second.prefs} host={second.host} sessionId="x" sessions={sessions} />,
  );
  expect(panelEl()?.hidden).toBe(true);
  again.rerender(
    <Harness prefs={second.prefs} host={second.host} sessionId="y" sessions={sessions} />,
  );
  expect(panelEl()?.hidden).toBe(false);
  expect(screen.getAllByRole("tab").map((t) => t.textContent ?? "")).toEqual([
    expect.stringContaining("变更"),
    expect.stringContaining("a.ts"),
  ]);
  expect(Object.keys(stored(storage).panelSessions as object)).toEqual(["y"]);
});

it("面板宽度全局；Ctrl+B 只开关当前会话的面板", () => {
  const { prefs, host } = setup();
  const sessions = [
    { id: "a", mtimeMs: 1 },
    { id: "b", mtimeMs: 2 },
  ];
  const view = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  act(() => {
    press({ key: "b", ctrlKey: true });
  });
  expect(panelEl()?.hidden).toBe(false);
  const width = panelEl()?.style.width;
  view.rerender(<Harness prefs={prefs} host={host} sessionId="b" sessions={sessions} />);
  expect(panelEl()?.hidden).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "右侧面板" }));
  expect(panelEl()?.hidden).toBe(false);
  expect(panelEl()?.style.width).toBe(width);
  act(() => {
    press({ key: "b", ctrlKey: true });
  });
  expect(panelEl()?.hidden).toBe(true);
  view.rerender(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  expect(panelEl()?.hidden).toBe(false);
});

it("设置页：不渲染面板，按钮置灰，面板快捷键与 Esc 都不响应；回到会话恢复原状，终端不受影响", async () => {
  const { prefs, host, terminals } = setup();
  const sessions = [{ id: "a", mtimeMs: 1 }];
  const view = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  act(() => {
    press({ key: "`", code: "Backquote", ctrlKey: true });
  });
  await waitFor(() => {
    expect(terminals.opened).toHaveLength(1);
  });
  expect(panelEl()?.hidden).toBe(false);

  view.rerender(
    <Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} settingsOpen />,
  );
  expect(panelEl()?.hidden).toBe(true);
  expect((screen.getByRole("button", { name: "右侧面板" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect((screen.getByRole("button", { name: "会话概览" }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  act(() => {
    for (const init of [
      { key: "b", ctrlKey: true },
      { key: "t", ctrlKey: true },
      { key: "p", ctrlKey: true },
      { key: "`", code: "Backquote", ctrlKey: true },
      { key: "Escape" },
    ])
      press(init);
  });
  expect(panelEl()?.hidden).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(terminals.opened).toHaveLength(1);
  expect(terminals.closed).toEqual([]);

  view.rerender(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  expect(panelEl()?.hidden).toBe(false);
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
    expect.stringContaining("终端"),
  ]);
  expect(terminals.opened).toHaveLength(1);
});

it("Esc 开关概览浮层：焦点在空闲输入框里也行；别处已处理的 Esc 不算；没有会话不开", () => {
  const { prefs, host } = setup();
  const sessions = [{ id: "a", mtimeMs: 1 }];
  const view = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  const overview = () => screen.queryByRole("dialog", { name: "会话概览" });
  const field = screen.getByRole("textbox", { name: "输入框" });
  field.focus();
  act(() => {
    fireEvent.keyDown(field, { key: "Escape" });
  });
  expect(overview()).not.toBeNull();
  act(() => {
    fireEvent.keyDown(field, { key: "Escape" });
  });
  expect(overview()).toBeNull();
  // 输入框的补全、中断等先处理了（preventDefault）：浮层不动
  field.addEventListener("keydown", (event) => {
    event.preventDefault();
  });
  act(() => {
    fireEvent.keyDown(field, { key: "Escape" });
  });
  expect(overview()).toBeNull();
  view.rerender(<Harness prefs={prefs} host={host} sessionId={null} sessions={sessions} />);
  act(() => {
    press({ key: "Escape" });
  });
  expect(overview()).toBeNull();
});

function artifactCompletion(
  seq: number,
  artifact: ToolCompletedArtifact,
  name = "Artifact",
): DurableEvent<"tool.completed"> {
  return {
    type: "tool.completed",
    sessionId: "a",
    seq,
    time: new Date(Date.UTC(2026, 11, 4, 0, 0, seq)).toISOString(),
    turnId: "turn-1",
    payload: { name, callId: `call-${seq}`, status: "ok", modelContent: "", artifact },
  };
}

const firstArtifact = {
  id: "first",
  url: "open-artifact://artifact/first",
  title: "初稿",
  type: "document",
};
const secondArtifact = {
  id: "second",
  url: "open-artifact://artifact/second",
  title: "研究图表",
  type: "page",
};

function renderArtifactOverview(view: SessionView) {
  const { prefs, host } = setup();
  prefs.update({ overviewOpen: true });
  const harness = () => (
    <Harness prefs={prefs} host={host} sessionId="a" sessions={[]} view={view} />
  );
  const { rerender } = render(harness());
  return {
    prefs,
    overview: screen.getByRole("dialog", { name: "会话概览" }),
    group: () => screen.getByRole("group", { name: "Artifacts" }),
    refresh: () => rerender(harness()),
  };
}

it("会话概览在变更与合奏之间按更新时间倒序显示作品标题", () => {
  const { overview, group } = renderArtifactOverview(
    replaySessionView([
      artifactCompletion(1, firstArtifact),
      artifactCompletion(2, secondArtifact),
      {
        type: "ensemble.created",
        sessionId: "a",
        seq: 3,
        time: "2026-12-04T00:00:03Z",
        payload: { title: "研究合奏" },
      },
    ]),
  );
  expect(group().previousElementSibling).toBe(
    within(overview).getByRole("button", { name: /变更/ }),
  );
  expect(group().nextElementSibling).toBe(within(overview).getByRole("group", { name: "合奏" }));
  const buttons = within(group()).getAllByRole("button");
  expect(buttons.map((row) => row.textContent)).toEqual(["研究图表", "初稿"]);
  const latest = within(group()).getByRole("button", { name: "研究图表" });
  expect(latest.getAttribute("aria-label")).toBe("研究图表");
  expect(within(latest).getByText("研究图表").title).toBe("研究图表");
});

it("会话概览在删除和回退后隐藏作品，全部移除后隐藏分组", () => {
  const view = replaySessionView([
    artifactCompletion(1, firstArtifact),
    {
      type: "message.user",
      sessionId: "a",
      seq: 2,
      time: "2026-12-04T00:00:02Z",
      turnId: "turn-1",
      payload: { messageId: "user-1", content: [{ type: "text", text: "创建图表" }] },
    },
    artifactCompletion(3, secondArtifact),
  ]);
  const { overview, group, refresh } = renderArtifactOverview(view);
  expect(within(group()).getAllByRole("button")).toHaveLength(2);

  reduceSessionView(view, artifactCompletion(4, { ...firstArtifact, removed: true }));
  refresh();
  expect(
    within(group())
      .getAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual(["研究图表"]);

  reduceSessionView(view, {
    type: "session.rewound",
    sessionId: "a",
    seq: 5,
    time: "2026-12-04T00:00:05Z",
    payload: { targetSeq: 2, mode: "conversation", files: [] },
  });
  refresh();
  expect(
    within(group())
      .getAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual(["初稿"]);

  reduceSessionView(view, artifactCompletion(6, { ...firstArtifact, removed: true }));
  refresh();
  expect(within(overview).queryByRole("group", { name: "Artifacts" })).toBeNull();
});

it("会话概览对同一作品只显示最新标题，更新后移到组首", () => {
  const { group } = renderArtifactOverview(
    replaySessionView([
      artifactCompletion(1, firstArtifact),
      artifactCompletion(2, secondArtifact),
      artifactCompletion(3, { ...firstArtifact, title: "修订稿" }),
    ]),
  );
  expect(
    within(group())
      .getAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual(["修订稿", "研究图表"]);
});

it("会话概览将作品打开到当前会话的面板，再点切回原标签且保留浮层", () => {
  const { prefs, overview, group } = renderArtifactOverview(
    replaySessionView([artifactCompletion(1, firstArtifact)]),
  );
  const changes = within(overview).getByRole("button", { name: /变更/ });
  fireEvent.click(changes);
  const overviewOpenAfterChanges = prefs.get().overviewOpen;
  expect(overviewOpenAfterChanges).toBe(true);
  const row = within(group()).getByRole("button", { name: "初稿" });
  expect(row.tabIndex).toBe(0);
  fireEvent.click(row);
  const tab = screen.getByRole("tab", { name: /^初稿/, selected: true });
  expect(prefs.get().panelSessions?.a?.tabs).toContainEqual({
    id: expect.any(String),
    kind: "artifact",
    url: firstArtifact.url,
    title: firstArtifact.title,
    artifactType: firstArtifact.type,
  });
  fireEvent.click(changes);
  expect(screen.getByRole("tab", { name: "变更", selected: true })).toBeTruthy();
  fireEvent.click(row);
  expect(screen.getAllByRole("tab", { name: /^初稿/ })).toEqual([tab]);
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(prefs.get().overviewOpen).toBe(overviewOpenAfterChanges);
  expect(screen.getByRole("dialog", { name: "会话概览" })).toBe(overview);
});

it("会话概览显示 agy 会话经 Nocturne 工具创建的作品，不列历史面板页", () => {
  const view = replaySessionView([
    {
      type: "session.created",
      sessionId: "a",
      seq: 1,
      time: "2026-12-04T00:00:01Z",
      payload: {
        formatVersion: 1,
        nocturneVersion: "0.0.0",
        cwd: "Z:\\a",
        workspaceRoot: "Z:\\a",
        model: { provider: "external", model: "antigravity" },
        permissionPreset: "default",
        agent: { recipe: "antigravity" },
      },
    },
    artifactCompletion(2, secondArtifact, "mcp_nocturne_Artifact"),
    {
      type: "tool.completed",
      sessionId: "a",
      seq: 3,
      time: "2026-12-04T00:00:03Z",
      turnId: "turn-1",
      payload: {
        name: "render_html",
        callId: "legacy-page",
        status: "ok",
        modelContent: "",
        files: [
          {
            type: "file",
            file: "legacy.html",
            label: "历史面板页",
            bytes: 100,
            sha256: "0".repeat(64),
            source: "upload",
            mimeType: "text/html",
            inline: { display: "panel", title: "历史面板页" },
          },
        ],
      },
    },
  ]);
  expect(view.pages).toHaveLength(1);
  const { group } = renderArtifactOverview(view);
  expect(
    within(group())
      .getAllByRole("button")
      .map((row) => row.textContent),
  ).toEqual(["研究图表"]);
});

it("模态对话框（.scrim）打开时 Esc 只关对话框、不开关概览浮层", () => {
  const { prefs, host } = setup();
  const sessions = [{ id: "a", mtimeMs: 1 }];
  render(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  const overview = () => screen.queryByRole("dialog", { name: "会话概览" });
  const field = screen.getByRole("textbox", { name: "输入框" });
  field.focus();
  act(() => {
    fireEvent.keyDown(field, { key: "Escape" });
  });
  expect(overview()).not.toBeNull();
  // 打开模态确认框：Esc 属于对话框，浮层保持打开不动
  const dialog = document.createElement("div");
  dialog.className = "scrim";
  document.body.appendChild(dialog);
  try {
    act(() => {
      fireEvent.keyDown(field, { key: "Escape" });
    });
    expect(overview()).not.toBeNull();
  } finally {
    dialog.remove();
  }
  // 对话框消失后 Esc 恢复开关浮层
  act(() => {
    fireEvent.keyDown(field, { key: "Escape" });
  });
  expect(overview()).toBeNull();
});

it("概览浮层：让位后对话区仍 ≥480px 才停靠，否则盖在对话上", () => {
  let bodyWidth = 1200;
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const width = this.classList.contains("body")
        ? bodyWidth
        : this.classList.contains("sidebar")
          ? 236
          : 0;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0 } as DOMRect;
    });
  const observers: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observers.push(callback);
      }
      observe() {
        return undefined;
      }
      disconnect() {
        return undefined;
      }
    },
  );
  try {
    const { prefs, host } = setup();
    prefs.update({ overviewOpen: true });
    render(
      <Harness prefs={prefs} host={host} sessionId="a" sessions={[{ id: "a", mtimeMs: 1 }]} />,
    );
    const main = () => document.querySelector("main");
    const pop = () => document.querySelector(".ovpop");
    expect(pop()).not.toBeNull();
    // 任何窗口宽度下对话列都不让位：只留标题栏的路径，浮层盖在对话区上
    for (const width of [1920, 1016, 1015, 800]) {
      bodyWidth = width;
      act(() => {
        for (const measure of observers) measure();
      });
      expect(main()?.classList.contains("ov-open")).toBe(true);
      expect(main()?.classList.contains("ov-docked")).toBe(false);
      expect(pop()?.classList.contains("docked")).toBe(false);
    }
  } finally {
    rect.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("开着的会话被删除（列过又不见了）也整套清理：结束终端、删掉记录", async () => {
  const { storage, prefs, host, terminals } = setup();
  const sessions = [
    { id: "a", mtimeMs: 1 },
    { id: "b", mtimeMs: 2 },
  ];
  const view = render(<Harness prefs={prefs} host={host} sessionId="a" sessions={sessions} />);
  act(() => {
    press({ key: "`", code: "Backquote", ctrlKey: true });
  });
  await waitFor(() => {
    expect(terminals.opened).toHaveLength(1);
  });
  view.rerender(<Harness prefs={prefs} host={host} sessionId="b" sessions={sessions} />);
  // a 还在打开的会话里（例如后台已退出的会话关不掉），但列表里没了
  view.rerender(
    <Harness
      prefs={prefs}
      host={host}
      sessionId="b"
      sessions={[{ id: "b", mtimeMs: 2 }]}
      openIds={new Set(["a", "b"])}
    />,
  );
  await waitFor(() => {
    expect(terminals.closed).toEqual([1]);
  });
  expect(Object.keys((stored(storage).panelSessions ?? {}) as object)).not.toContain("a");
});

// ── 浏览器标签（ADR-0060 第 5 节） ──

function fakeBrowsers() {
  const log: string[] = [];
  const pushes = new Map<number, (m: BrowserMessage) => void>();
  let next = 1;
  const browsers: BrowserHost = {
    create: vi.fn(async (url: string, _bounds, onMessage) => {
      const id = next++;
      pushes.set(id, onMessage);
      log.push(`create ${id} ${url}`);
      return id;
    }),
    navigate: vi.fn(async (id: number, url: string) => {
      log.push(`navigate ${id} ${url}`);
    }),
    layout: vi.fn(async (id: number, bounds) => {
      log.push(`layout ${id} ${bounds === null ? "hide" : "show"}`);
    }),
    action: vi.fn(async () => undefined),
    capture: vi.fn(async () => new Uint8Array([137, 80, 78, 71])),
    destroy: vi.fn(async (id: number) => {
      log.push(`destroy ${id}`);
    }),
  };
  return { browsers, log, push: (id: number, m: BrowserMessage) => pushes.get(id)?.(m) };
}

const domRect = (left: number, top: number, width: number, height: number) =>
  ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

/** jsdom 没有布局：浏览器占位区给一个尺寸，webview 才会显示 */
function withSlotSize() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains("sp-browser-slot")) return domRect(600, 80, 500, 620);
    return original.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

function browserSetup(storage = memoryStorage()) {
  const base = setup(storage);
  const fake = fakeBrowsers();
  const host = { ...base.host, browsers: fake.browsers } as unknown as DesktopHost;
  return { ...base, ...fake, host };
}

/** 等这一拍的外壳命令与观察者（MutationObserver 在微任务里送达）跑完，不猜墙钟 */
const flushAsync = () =>
  act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

it("地址栏输入网址：新标签页就地变成浏览器标签；不像网址的提示「请输入网址」", async () => {
  const restore = withSlotSize();
  try {
    const { prefs, host, log, storage } = browserSetup();
    render(
      <Harness prefs={prefs} host={host} sessionId="a" sessions={[{ id: "a", mtimeMs: 1 }]} />,
    );
    act(() => {
      press({ key: "t", ctrlKey: true });
    });
    const input = screen.getByRole("textbox", { name: "地址栏" });
    fireEvent.change(input, { target: { value: "随便写点什么" } });
    fireEvent.submit(input);
    expect(await screen.findByText("请输入网址")).toBeTruthy();
    fireEvent.change(input, { target: { value: "example.com" } });
    fireEvent.submit(input);
    await flushAsync();
    // 会话本来就有一个新标签页，Ctrl+T 又开了一个：后开的那个变成浏览器
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1]?.textContent).toContain("example.com");
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(log).toEqual(["create 1 https://example.com/", "layout 1 show"]);
    const saved = stored(storage).panelSessions as Record<string, { tabs: unknown[] }>;
    expect(saved.a?.tabs).toEqual([
      { id: expect.any(String) as string, kind: "browser", url: "https://example.com/" },
    ]);
  } finally {
    restore();
  }
});

it("回复里的链接选面板（ADR-0078）：openUrl 走地址栏同一入口新开浏览器标签；没有面板返回 false", async () => {
  const restore = withSlotSize();
  try {
    const { prefs, host, log } = browserSetup();
    const controller = { current: null as SidePanelController | null };
    const view = render(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
        controller={controller}
      />,
    );
    let opened: boolean | undefined;
    act(() => {
      opened = controller.current?.openUrl("http://localhost:5173/app");
    });
    await flushAsync();
    expect(opened).toBe(true);
    expect(log[0]).toBe("create 1 http://localhost:5173/app");
    act(() => {
      opened = controller.current?.openUrl("https://example.com/docs");
    });
    await flushAsync();
    expect(opened).toBe(true);
    expect(log).toContain("create 2 https://example.com/docs");
    const tabs = screen.getAllByRole("tab");
    expect(tabs.at(-1)?.getAttribute("aria-selected")).toBe("true");
    // 非 http(s) 不接
    expect(controller.current?.openUrl("file:///Z:/a/index.html")).toBe(false);
    expect(controller.current?.openUrl("mailto:a@b.c")).toBe(false);
    // 首页没有会话面板
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId={null}
        sessions={[{ id: "a", mtimeMs: 1 }]}
        controller={controller}
      />,
    );
    expect(controller.current?.openUrl("https://example.com/")).toBe(false);
  } finally {
    restore();
  }
  // 没有内置浏览器的宿主
  cleanup();
  const base = setup();
  const controller = { current: null as SidePanelController | null };
  render(
    <Harness
      prefs={base.prefs}
      host={base.host}
      sessionId="a"
      sessions={[{ id: "a", mtimeMs: 1 }]}
      controller={controller}
    />,
  );
  expect(controller.current?.openUrl("https://example.com/")).toBe(false);
});

it("工作区内的 HTML 引用左键进浏览器标签，「查看源码」进文件标签；工作区外的照旧是文件", async () => {
  const restore = withSlotSize();
  try {
    const { prefs, host, log } = browserSetup();
    const controller = { current: null as SidePanelController | null };
    render(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
        controller={controller}
      />,
    );
    expect(controller.current?.previewsHtml("Z:\\a\\site\\index.html")).toBe(true);
    expect(controller.current?.previewsHtml("D:\\other\\index.html")).toBe(false);
    expect(controller.current?.previewsHtml("Z:\\a\\notes.md")).toBe(false);
    act(() => {
      controller.current?.openFile("Z:\\a\\site\\index.html");
    });
    await flushAsync();
    expect(log[0]).toBe("create 1 file:///Z:/a/site/index.html");
    act(() => {
      controller.current?.viewSource("Z:\\a\\site\\index.html", 3);
    });
    act(() => {
      controller.current?.openFile("D:\\other\\index.html");
    });
    await flushAsync();
    const names = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
    expect(names).toHaveLength(3);
    expect(names[0]).toContain("index.html");
    // 第二、三个是文件标签（源码、工作区外的 HTML）
    expect(document.querySelectorAll(".sp-file")).toHaveLength(2);
    // 浏览器被切走：隐藏但不销毁
    expect(log).toContain("layout 1 hide");
    expect(log).not.toContain("destroy 1");
  } finally {
    restore();
  }
});

it("网页 target=_blank 在本会话新开浏览器标签；标题和地址写回标签；网页里的 Ctrl+B 收起面板", async () => {
  const restore = withSlotSize();
  try {
    const { prefs, host, log, push, storage } = browserSetup();
    const controller = { current: null as SidePanelController | null };
    render(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
        controller={controller}
      />,
    );
    act(() => {
      controller.current?.openFile("Z:\\a\\index.html");
    });
    await flushAsync();
    act(() => {
      push(1, { kind: "title", title: "首页" });
      push(1, { kind: "url", url: "file:///Z:/a/index.html#top" });
    });
    expect(screen.getAllByRole("tab")[0]?.textContent).toContain("首页");
    act(() => {
      push(1, { kind: "newWindow", url: "https://example.org/" });
    });
    await flushAsync();
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1]?.getAttribute("aria-selected")).toBe("true");
    expect(log).toContain("create 2 https://example.org/");
    expect(log).toContain("layout 1 hide");
    const saved = stored(storage).panelSessions as Record<
      string,
      { tabs: { url?: string; title?: string }[] }
    >;
    expect(saved.a?.tabs[0]).toMatchObject({ url: "file:///Z:/a/index.html#top", title: "首页" });
    act(() => {
      push(2, { kind: "shortcut", key: "b" });
    });
    await flushAsync();
    expect(panelEl()?.hidden).toBe(true);
    expect(log[log.length - 1]).toBe("layout 2 hide");
  } finally {
    restore();
  }
});

it("切换会话隐藏浏览器、切回来原样显示；设置页隐藏；关闭标签和删除会话销毁 webview；重启恢复地址", async () => {
  const restore = withSlotSize();
  try {
    const { prefs, host, log, storage } = browserSetup();
    const controller = { current: null as SidePanelController | null };
    const sessions = [
      { id: "a", mtimeMs: 1 },
      { id: "b", mtimeMs: 2 },
    ];
    const view = render(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={sessions}
        controller={controller}
      />,
    );
    act(() => {
      controller.current?.openFile("Z:\\a\\index.html");
    });
    await flushAsync();
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="b"
        sessions={sessions}
        controller={controller}
      />,
    );
    await flushAsync();
    expect(log).toEqual(["create 1 file:///Z:/a/index.html", "layout 1 show", "layout 1 hide"]);
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={sessions}
        controller={controller}
      />,
    );
    await flushAsync();
    expect(log.slice(3)).toEqual(["layout 1 show"]);
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={sessions}
        controller={controller}
        settingsOpen
      />,
    );
    await flushAsync();
    expect(log.slice(4)).toEqual(["layout 1 hide"]);
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={sessions}
        controller={controller}
      />,
    );
    await flushAsync();
    // 关闭标签：销毁
    fireEvent.click(screen.getByRole("button", { name: /^关闭 / }));
    await flushAsync();
    expect(log.slice(-1)).toEqual(["destroy 1"]);

    // b 里开一个，再删掉 b：销毁
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="b"
        sessions={sessions}
        controller={controller}
      />,
    );
    act(() => {
      controller.current?.openFile("Z:\\b\\x.html");
    });
    await flushAsync();
    expect(log).toContain("create 2 file:///Z:/b/x.html");
    view.rerender(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
        openIds={new Set(["a"])}
        controller={controller}
      />,
    );
    await flushAsync();
    expect(log.slice(-1)).toEqual(["destroy 2"]);
    view.unmount();

    // 重启：a 的浏览器标签按地址恢复（历史不恢复）
    prefs.update({
      panelSessions: {
        a: {
          open: true,
          tabs: [{ id: "r1", kind: "browser", url: "https://example.com/", title: "Example" }],
          activeTab: "r1",
        },
      },
    });
    const again = browserSetup(storage);
    render(
      <Harness
        prefs={again.prefs}
        host={again.host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
      />,
    );
    await flushAsync();
    expect(screen.getAllByRole("tab")[0]?.textContent).toContain("Example");
    expect(again.log).toEqual(["create 1 https://example.com/", "layout 1 show"]);
  } finally {
    restore();
  }
});

it("主界面浮层伸进浏览器区域：截图占位后隐藏 webview，浮层关掉后恢复", async () => {
  const restore = withSlotSize();
  // jsdom 没有 object URL 和图片解码
  const created = vi.fn(() => "blob:cover");
  Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() });
  Object.assign(HTMLImageElement.prototype, { decode: async () => undefined });
  try {
    const { prefs, host, log, browsers } = browserSetup();
    const controller = { current: null as SidePanelController | null };
    render(
      <Harness
        prefs={prefs}
        host={host}
        sessionId="a"
        sessions={[{ id: "a", mtimeMs: 1 }]}
        controller={controller}
      />,
    );
    act(() => {
      controller.current?.openFile("Z:\\a\\index.html");
    });
    await flushAsync();
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    menu.getBoundingClientRect = () => domRect(700, 100, 200, 200);
    act(() => {
      document.body.append(menu);
    });
    await waitFor(() => {
      expect(browsers.capture).toHaveBeenCalled();
    });
    // 截图到位前浮层透明
    expect(menu.hasAttribute("data-nct-cover-hold")).toBe(true);
    await waitFor(() => {
      expect(log.slice(-1)).toEqual(["layout 1 hide"]);
    });
    expect(menu.hasAttribute("data-nct-cover-hold")).toBe(false);
    expect(document.querySelector(".sp-browser-cover")).not.toBeNull();
    act(() => {
      menu.remove();
    });
    await waitFor(() => {
      expect(log.slice(-1)).toEqual(["layout 1 show"]);
    });
  } finally {
    restore();
  }
});

it("agent 标签：切走时上报的状态没有布局，切回来用外壳 tabId 而不是面板 id", async () => {
  const restore = withSlotSize();
  try {
    const base = setup();
    const agents = agentHostOf({
      shellGeneration: 4,
      revision: 2,
      enabled: true,
      tabs: [agentInfo({ state: "busy", operation: "click" })],
    });
    const host = { ...base.host, agentBrowser: agents.host } as DesktopHost;
    const sessions = [{ id: "a", mtimeMs: 1 }];
    const view = render(
      <Harness prefs={base.prefs} host={host} sessionId="a" sessions={sessions} />,
    );
    act(() => {
      press({ key: "b", ctrlKey: true });
    });
    await waitFor(() => {
      expect(screen.getByLabelText("agent 正在操作")).toBeTruthy();
    });
    // 面板开着但选中的不是 agent 标签：不带布局，外壳据此离屏
    const hidden = agents.ui.at(-1);
    expect(hidden?.panelOpen).toBe(true);
    expect(hidden?.layout).toBeUndefined();
    expect(hidden?.activeTabId).not.toBe("tab-1");

    fireEvent.click(screen.getByRole("tab", { name: /测试页/ }));
    await waitFor(() => {
      expect(agents.ui.at(-1)?.layout?.tabId).toBe("tab-1");
    });
    const shown = agents.ui.at(-1);
    expect(shown?.activeTabId).toBe("tab-1");
    expect(shown?.activeTabId?.startsWith("agent:")).toBe(false);
    expect(shown?.layout?.bounds.width).toBeGreaterThan(1);

    // 切到别的会话：这个标签不再带布局
    view.rerender(<Harness prefs={base.prefs} host={host} sessionId="b" sessions={sessions} />);
    await waitFor(() => {
      expect(agents.ui.at(-1)?.sessionId).toBe("b");
    });
    expect(agents.ui.at(-1)?.layout).toBeUndefined();
    // 活动徽标留在原来的会话里，不跟着出现在 b
    expect(screen.queryByLabelText("agent 正在操作")).toBeNull();

    // 接管、交回、关闭都用外壳的 tabId；按钮文案跟着外壳推回的状态变
    view.rerender(<Harness prefs={base.prefs} host={host} sessionId="a" sessions={sessions} />);
    // 切回来：切走前选中的 agent 标签仍选中，不用再点
    await waitFor(() => {
      expect(agents.ui.at(-1)?.layout?.tabId).toBe("tab-1");
    });
    expect(screen.getByRole("tab", { name: /测试页/ }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "接管" }));
    act(() => {
      agents.push({
        kind: "tabs",
        shellGeneration: 4,
        revision: 3,
        tabs: [agentInfo({ state: "taken_over" })],
      });
    });
    expect(screen.getByText("已被你接管")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "交给 agent" }));
    act(() => {
      agents.push({
        kind: "tabs",
        shellGeneration: 4,
        revision: 4,
        tabs: [agentInfo({ state: "agent" })],
      });
    });
    expect(screen.getByText("agent 控制中")).toBeTruthy();
    // 网页对话框：横幅的答复同样用外壳 tabId
    act(() => {
      agents.push({
        kind: "tabs",
        shellGeneration: 4,
        revision: 5,
        tabs: [
          agentInfo({ dialog: { kind: "confirm", uri: "http://127.0.0.1:9/", message: "继续？" } }),
        ],
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(agents.host.dialog).toHaveBeenCalledWith("tab-1", false, undefined);
    fireEvent.click(screen.getByRole("button", { name: "关闭 agent 标签" }));
    expect(agents.control).toEqual([
      { tabId: "tab-1", action: "takeover" },
      { tabId: "tab-1", action: "return" },
      { tabId: "tab-1", action: "close" },
    ]);
  } finally {
    restore();
  }
});

it("agent 标签所在的会话：只算活着的标签，集合内容不变时保持同一个对象", async () => {
  const base = setup();
  const agents = agentHostOf({
    shellGeneration: 2,
    revision: 1,
    enabled: true,
    tabs: [agentInfo(), agentInfo({ tabId: "tab-2", rootSessionId: "b", live: false })],
  });
  const host = { ...base.host, agentBrowser: agents.host } as DesktopHost;
  const controller: { current: SidePanelController | null } = { current: null };
  render(
    <Harness
      prefs={base.prefs}
      host={host}
      sessionId="b"
      sessions={[{ id: "a", mtimeMs: 1 }]}
      controller={controller}
    />,
  );
  await waitFor(() => {
    expect([...(controller.current?.agentSessions ?? [])]).toEqual(["a"]);
  });
  const first = controller.current?.agentSessions;
  act(() => {
    agents.push({
      kind: "tabs",
      shellGeneration: 2,
      revision: 2,
      tabs: [agentInfo({ state: "busy" }), agentInfo({ tabId: "tab-3", rootSessionId: "a" })],
    });
  });
  expect(controller.current?.agentSessions).toBe(first);
  act(() => {
    agents.push({ kind: "tabs", shellGeneration: 2, revision: 3, tabs: [] });
  });
  expect(controller.current?.agentSessions.size).toBe(0);
});

it("worktree switch: file panel and terminal follow view.currentCwd while project identity stays on active.workspace", async () => {
  const { prefs, host, terminals } = setup();
  const controller: { current: SidePanelController | null } = { current: null };
  const summaries = [
    {
      id: "proj",
      createdAt: "2026-10-01T00:00:00Z",
      cwd: "Z:\\proj",
      workspaceRoot: "Z:\\proj",
      model: { provider: "p", model: "m" },
      mtimeMs: 1,
      firstText: "会话",
    },
  ];
  expect(
    buildSessionTree(
      summaries,
      { pinned: [], projects: [], hidden: [] },
      {
        plainWorkspace: null,
        chatsExpanded: false,
        expanded: new Set(),
        collapsed: new Set(),
      },
    ).projects[0]?.path,
  ).toBe("Z:\\proj");
  render(
    <Harness
      prefs={prefs}
      host={host}
      sessionId="proj"
      currentCwd="Z:\proj-wt"
      sessions={[{ id: "proj", mtimeMs: 1 }]}
      controller={controller}
    />,
  );
  act(() => {
    controller.current?.openFile("Z:\\proj-wt\\src\\index.ts");
  });
  fireEvent.keyDown(window, { key: "`", code: "Backquote", ctrlKey: true });
  await waitFor(() => {
    expect(terminals.opened[0]?.cwd).toBe("Z:\\proj-wt");
  });
});
