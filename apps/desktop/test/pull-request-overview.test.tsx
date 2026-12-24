/**
 * 会话概览里的 PR（ADR-0154）：各种状态的行、点击、菜单、焦点，以及查询时机。
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { SessionPullRequest, SessionPullRequests } from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

import type { OpenConversation } from "../src/conversations";
import type { DesktopHost } from "../src/host";
import { SessionOverview, TitlebarSlot } from "../src/PanelChrome";
import { useSidePanel } from "../src/PanelHost";
import type { OverviewPullRequests } from "../src/PullRequestRows";
import { createPrefsStore } from "../src/prefs";

const url = (number: number) => `https://github.com/acme/web-app/pull/${number}`;
const pr = (
  number: number,
  title: string,
  state: SessionPullRequest["state"],
  checks?: SessionPullRequest["checks"],
): SessionPullRequest => ({
  url: url(number),
  number,
  title,
  state,
  ...(checks ? { checks } : {}),
});
const DARK = pr(128, "给整站加深色模式", "open", "pending");
const TOKENS = pr(121, "颜色统一改用 tokens", "merged");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── 行与菜单 ──

function overview(over: Partial<OverviewPullRequests> = {}) {
  const pullRequests: OverviewPullRequests = {
    sessionId: "a",
    items: [DARK, TOKENS],
    autoArchive: false,
    onOpen: vi.fn(),
    onCopy: vi.fn(),
    onAutoArchive: vi.fn(),
    onRemove: vi.fn(),
    ...over,
  };
  const element = (value: OverviewPullRequests | undefined) => (
    <SessionOverview
      project="web-app"
      workspace="D:\\code\\web-app"
      totals={{ added: 86, removed: 12, files: 3 }}
      onOpenChanges={() => undefined}
      pullRequests={value}
    />
  );
  const view = render(element(pullRequests));
  return {
    ...view,
    pullRequests,
    update: (next: Partial<OverviewPullRequests> | undefined) => {
      view.rerender(element(next && { ...pullRequests, ...next }));
    },
  };
}

/** jsdom 不算布局，拼名称时各段之间不加空格；比较时去掉空白 */
const squash = (text: string) => text.replaceAll(/\s/g, "");
const row = (name: string) =>
  screen.getByRole("button", { name: (actual) => squash(actual) === squash(name) });
const more = (item: SessionPullRequest) => row(`${item.title} #${item.number}`);
const menuTexts = () =>
  [...screen.getByRole("menu").querySelectorAll(".menu-label")].map((item) => item.textContent);

it("每种状态的行：图标和 CI 标记的读屏名称、标题、编号，按给定顺序排在「变更」后面", () => {
  const { container } = overview({
    items: [
      pr(128, "进行中", "open", "pending"),
      pr(126, "草稿行", "draft", "passed"),
      pr(125, "失败行", "open", "failed"),
      pr(124, "没有检查", "open"),
      pr(121, "合并行", "merged"),
      pr(117, "关闭行", "closed"),
    ],
  });
  const names = [
    "未合并 进行中 #128 检查进行中",
    "草稿 草稿行 #126 检查通过",
    "未合并 失败行 #125 检查失败",
    "未合并 没有检查 #124",
    "已合并 合并行 #121",
    "已关闭 关闭行 #117",
  ];
  const opens = [...container.querySelectorAll(".ovpop-pr-open")];
  expect(opens).toEqual(names.map((name) => row(name)));
  // 编号对齐：没有标记的行也留着位置
  expect(container.querySelectorAll(".ovpop-pr-ci")).toHaveLength(6);
  expect(container.querySelector(".ovpop-prs")?.previousElementSibling).toBe(
    screen.getByRole("button", { name: /^变更/ }),
  );
  expect(screen.getByText("进行中").title).toBe("进行中");
});

it("没有 PR 时概览内容与不传时完全一致", () => {
  const { container, update } = overview({ items: [] });
  const empty = container.innerHTML;
  update(undefined);
  expect(container.innerHTML).toBe(empty);
  expect(container.querySelector(".ovpop")?.children).toHaveLength(2);
});

it("标题只当纯文本显示", () => {
  const { container } = overview({ items: [pr(9, "<img src=x onerror=alert(1)>", "open")] });
  expect(container.querySelector("img")).toBeNull();
  expect(screen.getByText("<img src=x onerror=alert(1)>")).toBeTruthy();
});

it("点一行打开链接，概览还在；「⋯」不在行按钮里面", () => {
  const { pullRequests } = overview();
  fireEvent.click(row("未合并 给整站加深色模式 #128 检查进行中"));
  expect(pullRequests.onOpen).toHaveBeenCalledExactlyOnceWith(url(128));
  expect(screen.getByRole("dialog", { name: "会话概览" })).toBeTruthy();
  expect(more(DARK).parentElement?.closest("button")).toBeNull();
});

it("菜单四项各做各的，选完关闭并把焦点还给「⋯」", () => {
  const { pullRequests } = overview();
  const pick = (name: string, role = "menuitem") => {
    fireEvent.click(more(DARK));
    fireEvent.click(screen.getByRole(role, { name }));
    expect(screen.queryByRole("menu")).toBeNull();
  };
  fireEvent.click(more(DARK));
  expect(menuTexts()).toEqual(["在 GitHub 上打开", "复制链接", "合并或关闭时自动归档", "移除"]);
  fireEvent.click(more(DARK));
  expect(screen.queryByRole("menu")).toBeNull();

  pick("在 GitHub 上打开");
  expect(pullRequests.onOpen).toHaveBeenCalledExactlyOnceWith(url(128));
  expect(document.activeElement).toBe(more(DARK));
  pick("复制链接");
  expect(pullRequests.onCopy).toHaveBeenCalledExactlyOnceWith(url(128));
  pick("合并或关闭时自动归档", "menuitemcheckbox");
  expect(pullRequests.onAutoArchive).toHaveBeenCalledExactlyOnceWith(true);
  pick("移除");
  expect(pullRequests.onRemove).toHaveBeenCalledExactlyOnceWith(url(128));
  // 这一行会消失，焦点去相邻的一行
  expect(document.activeElement).toBe(row("已合并 颜色统一改用 tokens #121"));
});

it("移除唯一的 PR 后焦点落到「变更」", () => {
  overview({ items: [DARK] });
  fireEvent.click(more(DARK));
  fireEvent.click(screen.getByRole("menuitem", { name: "移除" }));
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /^变更/ }));
});

it("自动归档的勾选状态对各个 PR 相同，再点一次是关闭", () => {
  const { pullRequests } = overview({ autoArchive: true });
  for (const item of [DARK, TOKENS]) {
    fireEvent.click(more(item));
    const toggle = screen.getByRole("menuitemcheckbox", { name: "合并或关闭时自动归档" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
  }
  expect(vi.mocked(pullRequests.onAutoArchive).mock.calls).toEqual([[false], [false]]);
});

it("没有未合并的 PR，或会话不能归档时，菜单里没有自动归档", () => {
  const { update } = overview({ items: [TOKENS] });
  fireEvent.click(more(TOKENS));
  expect(menuTexts()).toEqual(["在 GitHub 上打开", "复制链接", "移除"]);
  expect(screen.getByRole("menu").querySelectorAll("hr")).toHaveLength(1);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  update({ items: [DARK], autoArchive: undefined });
  fireEvent.click(more(DARK));
  expect(menuTexts()).toEqual(["在 GitHub 上打开", "复制链接", "移除"]);
});

it("右键打开同一个菜单，Esc 关闭后焦点回到那一行，不冒泡去关概览", () => {
  const onKey = vi.fn();
  window.addEventListener("keydown", onKey);
  overview();
  const target = row("已合并 颜色统一改用 tokens #121");
  expect(fireEvent.contextMenu(target)).toBe(false);
  expect(screen.getByRole("menu", { name: TOKENS.title })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(target);
  expect(onKey).not.toHaveBeenCalled();
  window.removeEventListener("keydown", onKey);
});

it("刷新和重新排序时菜单不关、焦点不动、行不重建；PR 消失时菜单关掉且不会自己再弹开", () => {
  const { update } = overview();
  const element = row("未合并 给整站加深色模式 #128 检查进行中");
  fireEvent.click(more(DARK));
  const menu = screen.getByRole("menu");
  const focused = screen.getByRole("menuitem", { name: "复制链接" });
  focused.focus();
  update({ items: [pr(130, "新的", "open"), pr(128, DARK.title, "open", "failed")] });
  expect(screen.getByRole("menu")).toBe(menu);
  expect(document.activeElement).toBe(focused);
  expect(row("未合并 给整站加深色模式 #128 检查失败")).toBe(element);

  update({ items: [TOKENS] });
  expect(screen.queryByRole("menu")).toBeNull();
  update({ items: [DARK] });
  expect(screen.queryByRole("menu")).toBeNull();
});

// ── 查询时机 ──

interface Query {
  sessionId: string;
  afterTurn?: boolean | undefined;
}
interface Controller {
  current: ReturnType<typeof useSidePanel> | null;
}

function backend() {
  const pending: {
    input: Query;
    resolve: (value: SessionPullRequests) => void;
    reject: (error: Error) => void;
  }[] = [];
  const controller: Controller = { current: null };
  const runtime = {
    listSubagents: vi.fn(async () => []),
    listSubagentWorktrees: vi.fn(async () => []),
    sessionPullRequests: vi.fn(
      (input: Query) =>
        new Promise<SessionPullRequests>((resolve, reject) => {
          pending.push({ input, resolve, reject });
        }),
    ),
    removeSessionPullRequest: vi.fn(async () => ({ items: [TOKENS], autoArchive: false })),
    setSessionPullRequestAutoArchive: vi.fn(async () => ({
      items: [DARK, TOKENS],
      autoArchive: true,
    })),
  };
  const client = {
    runtime,
    onEvent: () => () => undefined,
  } as unknown as RpcClient;
  return {
    client,
    controller,
    runtime,
    calls: () => runtime.sessionPullRequests.mock.calls.map(([input]) => input),
    async answer(value: SessionPullRequests | Error) {
      const next = pending.shift();
      if (next === undefined) throw new Error("没有在途的查询");
      await act(async () => {
        if (value instanceof Error) next.reject(value);
        else next.resolve(value);
        await Promise.resolve();
      });
    },
    async endTurn(sessionId: string) {
      await act(async () => {
        controller.current?.onLiveTurnCompleted(sessionId);
      });
    },
  };
}

function conversation(id: string): OpenConversation {
  return {
    session: { id, fileIndex: async () => [] },
    workspace: `Z:\\${id}`,
    view: { entries: [], pendingSubagentPermissions: [], backgroundShells: [] },
    turnChanges: new Map(),
  } as unknown as OpenConversation;
}
const CONVERSATIONS = { a: conversation("a"), b: conversation("b") };

const host = {
  terminals: {},
  openUrl: vi.fn(async () => undefined),
} as unknown as DesktopHost;

function Panel({
  controller,
  client,
  sessionId,
  settingsOpen = false,
  openLink,
}: {
  controller: Controller;
  client: RpcClient;
  sessionId: "a" | "b" | null;
  settingsOpen?: boolean;
  openLink?: (url: string) => void;
}) {
  const [prefs] = useState(() => {
    const data = new Map<string, string>();
    return createPrefsStore({
      length: 0,
      clear: () => undefined,
      key: () => null,
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
      removeItem: (key) => void data.delete(key),
    });
  });
  const panel = useSidePanel({
    prefs,
    host,
    sessionId,
    active: sessionId === null ? undefined : CONVERSATIONS[sessionId],
    sessionCwd: undefined,
    sessions: undefined,
    openIds: new Set(["a", "b"]),
    loadDiff: vi.fn(),
    editors: { vscode: false, cursor: false },
    settingsOpen,
    plainKey: null,
    client,
    ensureClient: async () => client,
    openLink,
  });
  controller.current = panel;
  return (
    <div ref={panel.bodyRef}>
      {panel.mainOverlays}
      {panel.panel}
    </div>
  );
}

type PanelProps = Omit<React.ComponentProps<typeof Panel>, "client" | "controller">;

function mount(initial: PanelProps) {
  const api = backend();
  const slot = document.body.appendChild(document.createElement("div"));
  const element = (props: PanelProps) => (
    <TitlebarSlot.Provider value={slot}>
      <Panel client={api.client} controller={api.controller} {...props} />
    </TitlebarSlot.Provider>
  );
  const view = render(element(initial), {
    container: document.body.appendChild(document.createElement("div")),
  });
  return {
    ...api,
    show: (props: PanelProps) => {
      view.rerender(element(props));
    },
    toggleOverview: () => {
      fireEvent.click(screen.getByRole("button", { name: "会话概览" }));
    },
  };
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

let focused = true;
beforeEach(() => {
  focused = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
});
const setFocus = (value: boolean) => {
  focused = value;
  fireEvent(window, new Event(value ? "focus" : "blur"));
};

it("概览关着时不查询：进入会话、一轮结束、过去很久都不查", async () => {
  vi.useFakeTimers();
  const app = mount({ sessionId: "a" });
  await app.endTurn("a");
  await advance(600_000);
  expect(app.calls()).toEqual([]);
});

it("打开概览、本会话每轮结束各查一次，别的会话的轮次不算", async () => {
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  expect(app.calls()).toEqual([{ sessionId: "a" }]);
  await app.answer({ items: [DARK, TOKENS], autoArchive: false });
  expect(row("未合并 给整站加深色模式 #128 检查进行中")).toBeTruthy();
  await app.endTurn("b");
  expect(app.calls()).toHaveLength(1);
  await app.endTurn("a");
  expect(app.calls()).toEqual([{ sessionId: "a" }, { sessionId: "a", afterTurn: true }]);
  // 关掉再打开：先显示上次的结果，同时再查一次
  app.toggleOverview();
  app.toggleOverview();
  expect(row("未合并 给整站加深色模式 #128 检查进行中")).toBeTruthy();
  expect(app.calls()).toHaveLength(3);
});

it("还有未合并的 PR 时每分钟查一次，全部合并后停止", async () => {
  vi.useFakeTimers();
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  await app.answer({ items: [DARK], autoArchive: false });
  await advance(59_000);
  expect(app.calls()).toHaveLength(1);
  await advance(1_000);
  expect(app.calls()).toHaveLength(2);
  // 上一次还没回来时不叠加
  await advance(300_000);
  expect(app.calls()).toHaveLength(2);
  await app.answer({ items: [TOKENS], autoArchive: false });
  await advance(300_000);
  expect(app.calls()).toHaveLength(2);
});

it("没有 PR 时不每分钟查", async () => {
  vi.useFakeTimers();
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  await app.answer({ items: [], autoArchive: false });
  await advance(300_000);
  expect(app.calls()).toHaveLength(1);
});

it("窗口失去焦点或隐藏时停止，回来马上查一次；关掉概览和进设置也停止", async () => {
  vi.useFakeTimers();
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  await app.answer({ items: [DARK], autoArchive: false });
  setFocus(false);
  await app.endTurn("a");
  await advance(300_000);
  expect(app.calls()).toHaveLength(1);
  setFocus(true);
  expect(app.calls()).toEqual([{ sessionId: "a" }, { sessionId: "a" }]);
  await app.answer({ items: [DARK], autoArchive: false });

  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  fireEvent(document, new Event("visibilitychange"));
  await advance(300_000);
  expect(app.calls()).toHaveLength(2);
  visibility.mockReturnValue("visible");
  fireEvent(document, new Event("visibilitychange"));
  expect(app.calls()).toHaveLength(3);
  await app.answer({ items: [DARK], autoArchive: false });

  app.show({ sessionId: "a", settingsOpen: true });
  await advance(300_000);
  expect(app.calls()).toHaveLength(3);
  app.show({ sessionId: "a" });
  expect(app.calls()).toHaveLength(4);
  await app.answer({ items: [DARK], autoArchive: false });
  app.toggleOverview();
  await advance(300_000);
  expect(app.calls()).toHaveLength(4);
});

it("切换会话：各查各的，晚到的旧结果不显示到新会话里，也不覆盖回来后的结果", async () => {
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  app.show({ sessionId: "b" });
  expect(app.calls()).toEqual([{ sessionId: "a" }, { sessionId: "b" }]);
  await app.answer({ items: [DARK], autoArchive: false }); // a 的旧结果
  expect(screen.queryByText(DARK.title)).toBeNull();
  await app.answer({ items: [TOKENS], autoArchive: false });
  expect(screen.getByText(TOKENS.title)).toBeTruthy();
  app.show({ sessionId: "a" });
  expect(screen.queryByText(TOKENS.title)).toBeNull();
  expect(screen.queryByText(DARK.title)).toBeNull();
});

it("查询失败：不报错、不留空行，已有的行保留，仍按分钟再试", async () => {
  vi.useFakeTimers();
  const app = mount({ sessionId: "a" });
  app.toggleOverview();
  const dialog = screen.getByRole("dialog", { name: "会话概览" });
  const before = dialog.innerHTML;
  await app.answer(new Error("后台已退出"));
  expect(dialog.innerHTML).toBe(before);
  await app.endTurn("a");
  await app.answer({ items: [DARK], autoArchive: false });
  const shown = dialog.innerHTML;
  await advance(60_000);
  await app.answer(new Error("后台已退出"));
  expect(dialog.innerHTML).toBe(shown);
  expect(screen.queryByRole("alert")).toBeNull();
  await advance(60_000);
  expect(app.calls()).toHaveLength(4);
});

it("菜单接到后台：移除、自动归档、复制和按设置打开链接", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const openLink = vi.fn();
  const app = mount({ sessionId: "a", openLink });
  app.toggleOverview();
  await app.answer({ items: [DARK, TOKENS], autoArchive: false });
  const pick = async (name: string, role = "menuitem") => {
    fireEvent.click(more(DARK));
    await act(async () => {
      fireEvent.click(screen.getByRole(role, { name }));
    });
  };
  await pick("在 GitHub 上打开");
  expect(openLink).toHaveBeenCalledExactlyOnceWith(url(128));
  await pick("复制链接");
  expect(writeText).toHaveBeenCalledExactlyOnceWith(url(128));
  Reflect.deleteProperty(navigator, "clipboard");

  await pick("合并或关闭时自动归档", "menuitemcheckbox");
  expect(app.runtime.setSessionPullRequestAutoArchive).toHaveBeenCalledExactlyOnceWith({
    sessionId: "a",
    enabled: true,
  });
  fireEvent.click(more(DARK));
  expect(screen.getByRole("menuitemcheckbox").getAttribute("aria-checked")).toBe("true");
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name: "移除" }));
  });
  expect(app.runtime.removeSessionPullRequest).toHaveBeenCalledExactlyOnceWith({
    sessionId: "a",
    url: url(128),
  });
  expect(screen.queryByText(DARK.title)).toBeNull();
  expect(screen.getByText(TOKENS.title)).toBeTruthy();
  // 移除和勾选都不另外触发查询
  expect(app.calls()).toHaveLength(1);
});
