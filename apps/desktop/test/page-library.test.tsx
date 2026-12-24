// @vitest-environment jsdom
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntime, FakeProvider } from "@nocturne/core";
import {
  createSessionView,
  encodeDurableEvent,
  reduceSessionView,
  type DurableEvent,
  type PageLibraryItem,
  type PageLibraryListResult,
  type PageLibraryProjectsResult,
} from "@nocturne/core/protocol";
import type { RpcClient, RpcSession } from "@nocturne/rpc/client";

import {
  artifactThumbnailCacheKey,
  clearArtifactThumbnailMemoryCache,
  loadArtifactThumbnail,
  storeArtifactThumbnail,
} from "../src/artifact-thumbnails";
import type { OpenConversation } from "../src/conversations";
import type { DesktopHost } from "../src/host";
import { formatPageUpdatedAt, PageLibraryPage, type PageLibraryApi } from "../src/PageLibraryPage";
import { useSidePanel } from "../src/PanelHost";
import { createPrefsStore } from "../src/prefs";
import { Sidebar, type SidebarProps } from "../src/Sidebar";
import type { SessionTree } from "../src/session-tree";
import { ICON_DATA } from "../src/ui";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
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

function makeHost(): DesktopHost {
  return {
    name: "test",
    backendArgs: () => [],
    openUrl: vi.fn(async () => undefined),
    pickDirectory: vi.fn(async () => null),
    pickImages: vi.fn(async () => []),
    setWindowTitle: vi.fn(),
    notify: vi.fn(),
    isWindowFocused: () => true,
    onFocusChange: () => () => undefined,
    openPath: vi.fn(async () => undefined),
    revealInFolder: vi.fn(async () => undefined),
    openInEditor: vi.fn(async () => undefined),
    detectEditors: vi.fn(async () => []),
    note: vi.fn(),
    saveFile: vi.fn(async () => undefined),
  } as unknown as DesktopHost;
}

const emptyTree: SessionTree = {
  pinned: [],
  chats: { rows: [], moreCount: 0 },
  scheduled: { rows: [], moreCount: 0 },
  projects: [],
  newProjectKeys: [],
};

function sidebarProps(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    tree: emptyTree,
    pinnedIds: new Set(),
    selectedId: null,
    collapsed: new Set(),
    projectSort: "manual",
    hiddenProjects: [],
    onSelectSession: vi.fn(),
    onToggleCollapse: vi.fn(),
    onExpandProject: vi.fn(),
    onCollapseProject: vi.fn(),
    onExpandChats: vi.fn(),
    onCollapseChats: vi.fn(),
    onSetSort: vi.fn(),
    onMoveProject: vi.fn(),
    onPin: vi.fn(),
    onUnpin: vi.fn(),
    onRename: vi.fn(async () => undefined),
    onArchive: vi.fn(),
    onHideProject: vi.fn(),
    onRestoreProject: vi.fn(),
    onOpenProject: vi.fn(),
    onNewSession: vi.fn(),
    ...overrides,
  };
}

async function renderRecentLibrary(initialColumns: number, recentCount = 13) {
  let columns = initialColumns;
  let resize: () => void = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const getComputedStyle = window.getComputedStyle;
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudoElement) => {
    const style = getComputedStyle(element, pseudoElement);
    if (element.classList.contains("plib-grid")) {
      Object.defineProperty(style, "gridTemplateColumns", {
        value: Array.from({ length: columns }, () => "300px").join(" "),
      });
    }
    return style;
  });

  const updatedAt = "2026-11-30T12:00:00.000Z";
  const items = Array.from({ length: recentCount + 4 }, (_, index): PageLibraryItem => {
    const page = `page-${index + 1}`;
    const ref = `s-1/${page}`;
    return {
      ref,
      origin: { sessionId: "s-1", page },
      originKey: ref,
      sessionId: "s-1",
      sessionTitle: "样例会话",
      page,
      title: `${index < 11 ? "看板" : "草稿"} ${index + 1}`,
      version: 1,
      file: `${page}.html`,
      updatedAt,
      projectKey: "alpha",
    };
  });
  const pinned = new Set(items.slice(recentCount).map((item) => item.originKey));
  const api = {
    listPageProjects: vi.fn(async (): Promise<PageLibraryProjectsResult> => ({
      currentProjectKey: "alpha",
      currentProjectName: "Alpha",
      currentProjectIsDefault: false,
      projects: [
        { key: "alpha", name: "Alpha", isDefault: false, pageCount: items.length, updatedAt },
      ],
    })),
    listPages: vi.fn(async (): Promise<PageLibraryListResult> => ({ projectKey: "", items })),
  } satisfies PageLibraryApi;
  function Harness({ visible = true, version = 0 }: { visible?: boolean; version?: number }) {
    const [projectKey, setProjectKey] = useState("");
    return visible ? (
      <PageLibraryPage
        api={api}
        projectKey={projectKey}
        onSelectProject={setProjectKey}
        version={version}
        pinnedOriginKeys={pinned}
        onPin={() => undefined}
        onUnpin={() => undefined}
        onOpenPage={() => undefined}
      />
    ) : null;
  }
  const { container, rerender } = render(<Harness />);
  const project = screen.getByRole("combobox", { name: "项目" });
  const recent = await screen.findByRole("region", { name: "最近" });
  return {
    api,
    container,
    project,
    recent,
    recentCards: () => recent.querySelectorAll(".plib-card"),
    resizeTo(next: number) {
      columns = next;
      act(resize);
    },
    refresh: (version = 1) => rerender(<Harness version={version} />),
    reopen: () => {
      rerender(<Harness visible={false} version={1} />);
      rerender(<Harness version={1} />);
    },
  };
}

describe("Artifacts 默认项目、布局与折叠（ADR-0134）", () => {
  it("默认选中「全部」并请求所有项目，即使 Core 返回当前项目", async () => {
    const { api, project } = await renderRecentLibrary(2);
    expect(project.textContent).toBe("全部");
    expect(api.listPages).toHaveBeenCalledExactlyOnceWith({ allProjects: true });
    fireEvent.click(project);
    const options = screen.getAllByRole("option");
    expect(options).toEqual([
      screen.getByRole("option", { name: "全部", selected: true }),
      screen.getByRole("option", { name: "Alpha", selected: false }),
    ]);
  });

  it.each([
    [2, 6],
    [3, 9],
  ])("%i 列默认只渲染 %i 张最近卡片，展开后能再次收起", async (columns, limit) => {
    const { recent, recentCards } = await renderRecentLibrary(columns);
    expect(recentCards()).toHaveLength(limit);
    const expand = within(recent).getByRole("button", { name: "展开" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(recentCards()).toHaveLength(13);
    const collapse = within(recent).getByRole("button", { name: "收起" });
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(collapse);
    expect(recentCards()).toHaveLength(limit);
  });

  it("实际列数变化时更新三行上限，恰好三行或更少时隐藏按钮", async () => {
    const { recent, recentCards, resizeTo } = await renderRecentLibrary(2, 6);
    expect(recentCards()).toHaveLength(6);
    expect(within(recent).queryByRole("button", { name: "展开" })).toBeNull();
    resizeTo(1);
    expect(recentCards()).toHaveLength(3);
    expect(within(recent).getByRole("button", { name: "展开" })).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "置顶" }).querySelectorAll(".plib-card"),
    ).toHaveLength(4);
    resizeTo(3);
    expect(recentCards()).toHaveLength(6);
    expect(within(recent).queryByRole("button", { name: "展开" })).toBeNull();
  });

  it("搜索显示全部匹配卡片并隐藏折叠按钮", async () => {
    const { recent, recentCards } = await renderRecentLibrary(2);
    const search = screen.getByRole("searchbox", { name: "搜索" });
    fireEvent.change(search, { target: { value: "看板" } });
    expect(recentCards()).toHaveLength(11);
    expect(within(recent).queryByText("草稿 12")).toBeNull();
    expect(within(recent).queryByRole("button", { name: /^(展开|收起)$/ })).toBeNull();
    fireEvent.change(search, { target: { value: "" } });
    expect(recentCards()).toHaveLength(6);
  });

  it("查看器返回保留展开与滚动，切换项目恢复收起并保留项目选择", async () => {
    const { api, container, project, recent, recentCards, refresh, reopen } =
      await renderRecentLibrary(2);
    fireEvent.click(within(recent).getByRole("button", { name: "展开" }));
    const scroller = container.querySelector(".plib-scroll") as HTMLDivElement;
    scroller.scrollTop = 240;
    fireEvent.click(within(recent).getByText("看板 11"));
    expect(screen.getByRole("region", { name: "看板 11" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(recentCards()).toHaveLength(13);
    expect(within(recent).getByRole("button", { name: "收起" })).toBeTruthy();
    expect(scroller.scrollTop).toBe(240);

    fireEvent.click(project);
    fireEvent.click(screen.getByRole("option", { name: "Alpha" }));
    const collapsed = await screen.findByRole("region", { name: "最近" });
    expect(collapsed.querySelectorAll(".plib-card")).toHaveLength(6);
    expect(within(collapsed).getByRole("button", { name: "展开" })).toBeTruthy();
    expect(api.listPages).toHaveBeenLastCalledWith({ projectKey: "alpha" });
    refresh();
    await waitFor(() => expect(api.listPages).toHaveBeenCalledTimes(3));
    expect(project.textContent).toBe("Alpha");
    expect(api.listPages).toHaveBeenLastCalledWith({ projectKey: "alpha" });
    reopen();
    await screen.findByRole("region", { name: "最近" });
    expect(screen.getByRole("combobox", { name: "项目" }).textContent).toBe("Alpha");
    expect(api.listPages).toHaveBeenLastCalledWith({ projectKey: "alpha" });
  });

  it("顶栏和分组只包含既有标题、分组名、卡片与指定操作文字", async () => {
    const { container, recent } = await renderRecentLibrary(2);
    const head = container.querySelector(".plib-head");
    const body = container.querySelector(".plib-body");
    if (head === null || body === null) throw new Error("Artifacts 顶栏或分组未渲染");
    expect(head.textContent).toBe("Artifacts全部");
    expect(
      [...head.querySelectorAll(".plib-controls input, .plib-controls button")].map((node) =>
        node.getAttribute("aria-label"),
      ),
    ).toEqual(["搜索", "项目"]);
    const nonCardText = () => {
      const copy = body.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(".plib-card").forEach((card) => card.remove());
      return copy.textContent;
    };
    expect(nonCardText()).toBe("置顶最近展开");
    fireEvent.click(within(recent).getByRole("button", { name: "展开" }));
    expect(nonCardText()).toBe("置顶最近收起");
  });
});

describe("项目页面库桌面端（ADR-0114）", () => {
  it("侧栏 Artifacts 入口位于「组曲」下方，点击切换主区且高亮状态互斥", () => {
    const onOpenPages = vi.fn();
    const tree: SessionTree = {
      ...emptyTree,
      chats: {
        rows: [{ id: "s1", title: "会话一", meta: "现在", locked: false, status: "idle" }],
        moreCount: 0,
      },
    };
    const { container } = render(
      <Sidebar
        {...sidebarProps({
          tree,
          selectedId: "s1",
          pagesOpen: true,
          onOpenPages,
        })}
      />,
    );

    const topButtons = [...container.querySelectorAll(".side > .nav .item")];
    const labels = topButtons.map((b) => b.textContent?.trim() ?? "");
    const suitesIdx = labels.findIndex((l) => l.includes("组曲"));
    const pagesIdx = labels.findIndex((l) => l === "Artifacts");
    expect(suitesIdx).toBeGreaterThanOrEqual(0);
    expect(pagesIdx).toBe(suitesIdx + 1);

    const pagesBtn = topButtons[pagesIdx] as HTMLElement;
    expect(pagesBtn.className).toContain("on");
    expect(pagesBtn.getAttribute("aria-current")).toBe("page");
    expect(pagesBtn.querySelector("svg path")?.getAttribute("d")).toBe(ICON_DATA.file.d);

    // 页面库打开时，会话列表中的当前会话行不再高亮
    const sessionRow = screen.getByRole("button", { name: /会话一/ });
    expect(sessionRow.className).not.toContain("on");

    fireEvent.click(pagesBtn);
    expect(onOpenPages).toHaveBeenCalledOnce();
  });

  it("置顶分组、右键菜单（置顶/取消置顶与 prefs 持久化）、搜索过滤、项目切换与空态", async () => {
    const now = new Date();
    const todayIso = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      10,
      52,
      0,
    ).toISOString();
    const oldIso = new Date(2026, 9, 15, 9, 0, 0).toISOString();
    expect(formatPageUpdatedAt(todayIso, now)).toBe("10:52");
    expect(formatPageUpdatedAt(oldIso, now)).toBe("10-15");

    const alphaItems: PageLibraryItem[] = [
      {
        origin: { sessionId: "s-a", page: "page-1" },
        originKey: "s-a/page-1",
        sessionId: "s-c",
        sessionTitle: "会话C-接着改",
        page: "page-1",
        ref: "s-c/page-1",
        title: "订单看板",
        version: 3,
        file: "file-3.html",
        updatedAt: todayIso,
        projectKey: "k-alpha",
        hasUnresolvedComments: true,
      },
      {
        origin: { sessionId: "s-b", page: "page-1" },
        originKey: "s-b/page-1",
        sessionId: "s-b",
        sessionTitle: "性能分析会话",
        page: "page-1",
        ref: "s-b/page-1",
        title: "延迟分布图",
        version: 1,
        file: "file-1.html",
        updatedAt: oldIso,
        projectKey: "k-alpha",
      },
    ];
    const chatItems: PageLibraryItem[] = [
      {
        origin: { sessionId: "s-chat", page: "page-1" },
        originKey: "s-chat/page-1",
        sessionId: "s-chat",
        sessionTitle: "随手记",
        page: "page-1",
        ref: "s-chat/page-1",
        title: "日常记账",
        version: 2,
        file: "file-2.html",
        updatedAt: oldIso,
        projectKey: "__default__",
      },
    ];

    const api: PageLibraryApi = {
      listPageProjects: vi.fn(async (): Promise<PageLibraryProjectsResult> => ({
        currentProjectKey: "k-alpha",
        currentProjectName: "repo-alpha",
        currentProjectIsDefault: false,
        projects: [
          {
            key: "k-alpha",
            name: "repo-alpha",
            isDefault: false,
            pageCount: 2,
            updatedAt: todayIso,
          },
          {
            key: "__default__",
            name: "对话",
            isDefault: true,
            pageCount: 1,
            updatedAt: oldIso,
          },
        ],
      })),
      listPages: vi.fn(async (input): Promise<PageLibraryListResult> => {
        if (input?.allProjects === true)
          return { projectKey: "", items: [...alphaItems, ...chatItems] };
        if (input?.projectKey === "__default__") {
          return { projectKey: "__default__", items: chatItems };
        }
        return { projectKey: "k-alpha", items: alphaItems };
      }),
    };

    const storage = memoryStorage();
    const prefs = createPrefsStore(storage);
    const onOpenPage = vi.fn();

    function Harness() {
      const [, setTick] = useState(0);
      const [projectKey, setProjectKey] = useState("");
      const pinnedSet = new Set(prefs.get().pinnedPages ?? []);
      return (
        <PageLibraryPage
          api={api}
          projectKey={projectKey}
          onSelectProject={setProjectKey}
          pinnedOriginKeys={pinnedSet}
          onPin={(originKey) => {
            const cur = prefs.get().pinnedPages ?? [];
            prefs.update({ pinnedPages: cur.includes(originKey) ? cur : [originKey, ...cur] });
            setTick((t) => t + 1);
          }}
          onUnpin={(originKey) => {
            const next = (prefs.get().pinnedPages ?? []).filter((k) => k !== originKey);
            prefs.update({ pinnedPages: next.length > 0 ? next : undefined });
            setTick((t) => t + 1);
          }}
          onOpenPage={onOpenPage}
        />
      );
    }

    const { container } = render(<Harness />);
    await waitFor(() => {
      expect(screen.getByText("订单看板")).toBeTruthy();
      expect(screen.getByText("延迟分布图")).toBeTruthy();
    });

    // 卡片网格：页面标题为 Artifacts，卡片不显示徽章、版本号或评论圆点，无缩略图时骨架块零文字
    expect(container.querySelector("h1")?.textContent).toBe("Artifacts");
    expect(container.querySelector(".plib-comment-dot")).toBeNull();
    expect(screen.queryByText("v3")).toBeNull();
    const skeletons = container.querySelectorAll(".plib-skeleton");
    expect(skeletons.length).toBeGreaterThan(0);
    for (const sk of skeletons) {
      expect(sk.textContent).toBe("");
    }

    // 初始全部在「最近」组，没有「置顶」组
    expect(screen.queryByLabelText("置顶")).toBeNull();
    const recentSec = screen.getByLabelText("最近");
    expect(within(recentSec).getAllByRole("button")).toHaveLength(3);
    expect(screen.getByText("10:52")).toBeTruthy();
    expect(
      within(screen.getByRole("button", { name: /延迟分布图/ })).getByText("10-15"),
    ).toBeTruthy();

    // 右键「延迟分布图」-> 点击「置顶」
    fireEvent.contextMenu(screen.getByRole("button", { name: /延迟分布图/ }), {
      clientX: 120,
      clientY: 160,
    });
    expect(screen.getByRole("menuitem", { name: "打开所在对话" })).toBeTruthy();
    const pinMenuItem = screen.getByRole("menuitem", { name: "置顶" });
    fireEvent.click(pinMenuItem);

    // 「延迟分布图」进入「置顶」组，图标换成 pin，且写入 prefs 持久化
    const pinnedSec = screen.getByLabelText("置顶");
    const pinnedRow = within(pinnedSec).getByRole("button", { name: /延迟分布图/ });
    expect(pinnedRow.querySelector("svg path")?.getAttribute("d")).toBe(ICON_DATA.pin.d);
    expect(createPrefsStore(storage).get().pinnedPages).toEqual(["s-b/page-1"]);

    // 再次右键 -> 菜单变为「取消置顶」
    fireEvent.contextMenu(pinnedRow, { clientX: 120, clientY: 160 });
    fireEvent.click(screen.getByRole("menuitem", { name: "取消置顶" }));
    expect(screen.queryByLabelText("置顶")).toBeNull();
    expect(createPrefsStore(storage).get().pinnedPages).toBeUndefined();

    // 搜索过滤：按会话标题与页面标题匹配
    const search = screen.getByRole("searchbox", { name: "搜索" });
    fireEvent.change(search, { target: { value: "性能分析" } });
    expect(screen.getByText("延迟分布图")).toBeTruthy();
    expect(screen.queryByText("订单看板")).toBeNull();

    // 无匹配时列表体不渲染任何空态说明文字（只剩标题栏）
    fireEvent.change(search, { target: { value: "不存在的关键词" } });
    expect(container.querySelector(".plib-body")).toBeNull();

    // 清空搜索并切到「对话」项目
    fireEvent.change(search, { target: { value: "" } });
    const projCombo = screen.getByRole("combobox", { name: "项目" });
    fireEvent.click(projCombo);
    fireEvent.click(screen.getByRole("option", { name: "对话" }));
    await waitFor(() => {
      expect(screen.getByText("日常记账")).toBeTruthy();
    });
    expect(screen.queryByText("订单看板")).toBeNull();

    // 点击卡片打开主区查看器而不直接切会话，点击顶栏「对话」才回调该项（ADR-0134）
    fireEvent.click(screen.getByRole("button", { name: /日常记账/ }));
    expect(onOpenPage).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "日常记账" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "对话" }));
    expect(onOpenPage).toHaveBeenCalledWith(chatItems[0]);
  });

  it("首件变更立即刷新，读取快于通知时也只在连续变化结束后补读一次", async () => {
    const { api, refresh } = await renderRecentLibrary(2);
    const data = await api.listPages();
    const first = data.items[0];
    if (!first) throw Error("missing fixture");
    api.listPageProjects.mockClear();
    api.listPages.mockClear();
    vi.useFakeTimers();
    try {
      for (let i = 1; i <= 200; i++) {
        api.listPages.mockResolvedValue({ ...data, items: [{ ...first, title: `标题 ${i}` }] });
        refresh(i);
        if (i === 1) expect(api.listPageProjects).toHaveBeenCalledTimes(1);
        await act(async () => vi.advanceTimersByTimeAsync(5));
      }
      await act(async () => vi.advanceTimersByTimeAsync(200));
      expect(api.listPageProjects).toHaveBeenCalledTimes(2);
      expect(api.listPages).toHaveBeenCalledTimes(2);
      expect(screen.getByText("标题 200")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("旧项目读取未结束时切换项目，串行读取新项目且丢弃迟到结果", async () => {
    const { api, project, refresh } = await renderRecentLibrary(2);
    const data = await api.listPages();
    const first = data.items[0];
    if (!first) throw Error("missing fixture");
    let finish!: (result: PageLibraryListResult) => void;
    api.listPages.mockClear().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    api.listPageProjects.mockClear();
    refresh();
    await waitFor(() => expect(api.listPages).toHaveBeenCalledTimes(1));
    refresh(2);
    fireEvent.click(project);
    fireEvent.click(screen.getByRole("option", { name: "Alpha" }));
    expect(api.listPageProjects).toHaveBeenCalledTimes(1);
    api.listPages.mockResolvedValue({
      projectKey: "alpha",
      items: [{ ...first, title: "新项目标题" }],
    });
    await act(async () => finish({ ...data, items: [{ ...first, title: "迟到的标题" }] }));
    await screen.findByText("新项目标题");
    expect(api.listPages).toHaveBeenLastCalledWith({ projectKey: "alpha" });
    expect(api.listPageProjects).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("迟到的标题")).toBeNull();
  });

  it("作品改名后刷新和重新打开都按新标题搜索，旧标题不再命中", async () => {
    const { api, refresh, reopen } = await renderRecentLibrary(2);
    const data = await api.listPages();
    const first = data.items[0];
    if (!first) throw Error("missing fixture");
    const changed = {
      ...first,
      kind: "artifact" as const,
      artifact: { id: "a", type: "page", url: "open-artifact://artifact/a" },
      title: "山顶观星计划",
    };
    api.listPages.mockResolvedValue({ ...data, items: [changed] });
    refresh();
    await screen.findByText("山顶观星计划");
    reopen();
    await screen.findByText("山顶观星计划");
    const search = screen.getByPlaceholderText("搜索");
    fireEvent.change(search, { target: { value: first.title } });
    expect(screen.queryByText("山顶观星计划")).toBeNull();
    fireEvent.change(search, { target: { value: "山顶观星" } });
    expect(screen.getByText("山顶观星计划")).toBeTruthy();
  });
  it("「对话」切到目标会话并打开面板页面标签到最新版", async () => {
    const makeView = (sessionId: string, title: string, version: number) => {
      const created: DurableEvent = {
        type: "session.created",
        sessionId,
        seq: 1,
        time: "2026-11-24T01:00:00.000Z",
        payload: {
          formatVersion: 1,
          nocturneVersion: "0.0.0-test",
          cwd: "Z:\\repo-alpha",
          workspaceRoot: "Z:\\repo-alpha",
          model: { provider: "fake", model: "m" },
          permissionPreset: "default",
        },
      };
      const view = createSessionView();
      reduceSessionView(view, created);
      for (let v = 1; v <= version; v++) {
        reduceSessionView(view, {
          type: "tool.completed",
          sessionId,
          seq: v + 1,
          turnId: `t-${v}`,
          time: `2026-11-24T01:0${v}:00.000Z`,
          payload: {
            callId: `c-${v}`,
            name: "render_html",
            status: "ok",
            modelContent: "ok",
            files: [
              {
                type: "file",
                file: `file-${v}.html`,
                sha256: "a".repeat(64),
                bytes: 32,
                mimeType: "text/html",
                label: `${title}.html`,
                source: "upload",
                inline: { title, page: "page-1", version: v, display: "panel" },
              },
            ],
          },
        });
      }
      return view;
    };

    const viewA = makeView("sess-a", "旧会话图", 1);
    const viewB = makeView("sess-b", "目标面板图", 2);
    const makeConv = (id: string, view: ReturnType<typeof makeView>): OpenConversation =>
      ({
        session: {
          id,
          readAttachment: vi.fn(async () => ({
            data: new TextEncoder().encode("<h1>HTML</h1>"),
            mimeType: "text/html",
          })),
          getPageData: vi.fn(async () => undefined),
          setPageData: vi.fn(async () => undefined),
          deletePageData: vi.fn(async () => undefined),
          listPageDataKeys: vi.fn(async () => []),
          callPageModel: vi.fn(async () => ({ text: "" })),
          stopPageModel: vi.fn(async () => undefined),
          respondPagePermission: vi.fn(async () => undefined),
        } as unknown as RpcSession,
        client: {} as unknown as RpcClient,
        workspace: "Z:\\repo-alpha",
        view,
        ruleEligibleCalls: new Set(),
        warnings: [],
      }) as unknown as OpenConversation;

    const convs: Record<string, OpenConversation> = {
      "sess-a": makeConv("sess-a", viewA),
      "sess-b": makeConv("sess-b", viewB),
    };

    const targetItem: PageLibraryItem = {
      origin: { sessionId: "sess-b", page: "page-1" },
      originKey: "sess-b/page-1",
      sessionId: "sess-b",
      sessionTitle: "会话B",
      page: "page-1",
      ref: "sess-b/page-1",
      title: "目标面板图",
      version: 2,
      file: "file-2.html",
      updatedAt: "2026-11-24T01:02:00.000Z",
      projectKey: "k-alpha",
    };

    const api: PageLibraryApi = {
      listPageProjects: async () => ({
        currentProjectKey: "k-alpha",
        currentProjectName: "repo-alpha",
        currentProjectIsDefault: false,
        projects: [
          {
            key: "k-alpha",
            name: "repo-alpha",
            isDefault: false,
            pageCount: 1,
            updatedAt: "2026-11-24T01:02:00.000Z",
          },
        ],
      }),
      listPages: async () => ({
        projectKey: "k-alpha",
        items: [targetItem],
      }),
    };

    const prefs = createPrefsStore(memoryStorage());
    const host = makeHost();

    function Integrated() {
      const [selectedId, setSelectedId] = useState<string>("sess-a");
      const [pagesOpen, setPagesOpen] = useState(true);
      const active = convs[selectedId];
      const sidePanel = useSidePanel({
        host,
        prefs,
        sessionId: selectedId,
        active,
        sessionCwd: "Z:\\repo-alpha",
        sessions: [
          { id: "sess-a", cwd: "Z:\\repo-alpha" },
          { id: "sess-b", cwd: "Z:\\repo-alpha" },
        ] as never,
        openIds: new Set(["sess-a", "sess-b"]),
        loadDiff: vi.fn(async () => ({}) as never),
        editors: { vscode: false, cursor: false },
        settingsOpen: pagesOpen,
        plainKey: null,
        client: undefined,
        ensureClient: vi.fn(async () => ({}) as RpcClient),
        images: {} as never,
        fileLinks: {} as never,
      });

      return (
        <div>
          <div data-testid="selected-session">{selectedId}</div>
          <div data-testid="active-page">
            {sidePanel.activePage
              ? `${sidePanel.activePage.page}@v${sidePanel.activePage.version}`
              : "none"}
          </div>
          {pagesOpen && (
            <PageLibraryPage
              api={api}
              projectKey=""
              onSelectProject={() => undefined}
              pinnedOriginKeys={new Set()}
              onPin={() => undefined}
              onUnpin={() => undefined}
              onOpenPage={(item) => {
                setPagesOpen(false);
                sidePanel.openPage(item.page, undefined, item.sessionId);
                setSelectedId(item.sessionId);
              }}
            />
          )}
        </div>
      );
    }

    render(<Integrated />);
    const card = await screen.findByRole("button", { name: /目标面板图/ });
    await act(async () => {
      fireEvent.click(card);
    });

    // 点卡片直接在主区打开查看器，不切换当前会话（ADR-0134）
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "目标面板图" })).toBeTruthy();
    });
    expect(screen.getByTestId("selected-session").textContent).toBe("sess-a");
    expect(screen.getByTestId("active-page").textContent).toBe("none");

    // 点击查看器顶栏「对话」按钮后才切到目标会话并在面板打开最新版
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "对话" }));
    });
    await waitFor(() => {
      expect(screen.getByTestId("selected-session").textContent).toBe("sess-b");
      expect(screen.getByTestId("active-page").textContent).toBe("page-1@v2");
    });
  });

  it("集成真实 Core Runtime：历史面板页仍可浏览，新生成的内嵌图表不出现在页面库列表里", async () => {
    const root = makeTmp("nct-desk-plib-");
    const home = path.join(root, "home");
    const sessionsDir = path.join(home, "sessions");
    const ws = path.join(root, "my-project");
    mkdirSync(ws, { recursive: true });

    // 写入升级前格式的历史面板会话夹具
    const legacyId = "legacy-panel-sess";
    const legacyAttachDir = path.join(sessionsDir, "attachments", legacyId);
    mkdirSync(legacyAttachDir, { recursive: true });
    const legacyHtml = "<!doctype html><html><body><h1>可见面板页</h1></body></html>";
    writeFileSync(path.join(legacyAttachDir, "file-1.html"), legacyHtml, "utf8");
    const legacyEvents: DurableEvent[] = [
      {
        type: "session.created",
        sessionId: legacyId,
        seq: 1,
        time: "2026-11-23T10:00:00.000Z",
        payload: {
          formatVersion: 1,
          nocturneVersion: "0.68.0",
          cwd: ws,
          workspaceRoot: ws,
          model: { provider: "fake", model: "fake-model" },
          permissionPreset: "default",
        },
      },
      {
        type: "tool.completed",
        sessionId: legacyId,
        seq: 2,
        turnId: "t-legacy",
        time: "2026-11-23T10:00:01.000Z",
        payload: {
          callId: "c-legacy",
          name: "render_html",
          status: "ok",
          modelContent: "ok",
          durationMs: 5,
          files: [
            {
              type: "file",
              file: "file-1.html",
              sha256: createHash("sha256").update(legacyHtml, "utf8").digest("hex"),
              bytes: Buffer.byteLength(legacyHtml),
              mimeType: "text/html",
              label: "可见面板页.html",
              source: "upload",
              inline: { title: "可见面板页", page: "page-1", version: 1, display: "panel" },
            },
          ],
        },
      },
    ];
    writeFileSync(
      path.join(sessionsDir, `${legacyId}.jsonl`),
      `${legacyEvents.map((e) => encodeDurableEvent(e)).join("\n")}\n`,
      "utf8",
    );

    const provider = new FakeProvider({
      handler: (req) => {
        const hasTool = req.messages.some((m) => m.role === "tool");
        if (!hasTool) {
          return [
            {
              type: "tool_call",
              toolCallId: "t2",
              name: "render_html",
              input: { title: "隐藏内嵌页", html: "<p>inline</p>" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return [
          { type: "text_delta", text: "done" },
          { type: "finish", reason: "stop" },
        ];
      },
    });

    const prevHome = process.env.NOCTURNE_HOME;
    process.env.NOCTURNE_HOME = home;
    const runtime = await createRuntime({
      cwd: ws,
      workspaceRoot: ws,
      sessionsDir,
      providers: [provider],
    });
    try {
      const sess = await runtime.createSession({
        model: "fake/fake-model",
        cwd: ws,
        workspaceRoot: ws,
        permissionPreset: "read-only",
      });
      await sess.submit({ text: "画一张内嵌图表" });
      await sess.close();

      render(
        <PageLibraryPage
          api={runtime}
          projectKey=""
          onSelectProject={() => undefined}
          pinnedOriginKeys={new Set()}
          onPin={() => undefined}
          onUnpin={() => undefined}
          onOpenPage={() => undefined}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText("可见面板页")).toBeTruthy();
      });
      expect(screen.queryByText("隐藏内嵌页")).toBeNull();
    } finally {
      await runtime.close();
      if (prevHome === undefined) delete process.env.NOCTURNE_HOME;
      else process.env.NOCTURNE_HOME = prevHome;
    }
  });

  it("右键回到所在对话，卡片打开只读查看器，Esc 恢复网格滚动、筛选与焦点", async () => {
    const items: PageLibraryItem[] = [
      {
        origin: { sessionId: "s-1", page: "p-1" },
        originKey: "s-1/p-1",
        sessionId: "s-1",
        sessionTitle: "架构评审",
        page: "p-1",
        ref: "s-1/p-1",
        title: "指标看板",
        version: 2,
        file: "v2.html",
        updatedAt: "2026-11-29T10:00:00.000Z",
        projectKey: "k-proj",
      },
      {
        origin: { sessionId: "s-2", page: "p-2" },
        originKey: "s-2/p-2",
        sessionId: "s-2",
        sessionTitle: "性能分析",
        page: "p-2",
        ref: "s-2/p-2",
        title: "火焰图",
        version: 1,
        file: "v1.html",
        updatedAt: "2026-11-28T10:00:00.000Z",
        projectKey: "k-proj",
      },
    ];
    const readAttachment = vi.fn(async ({ file }: { sessionId: string; file: string }) => ({
      data: new TextEncoder().encode(`<!doctype html><html><body><h1>${file}</h1></body></html>`),
      mimeType: "text/html",
      bytes: 64,
    }));
    const api: PageLibraryApi = {
      listPageProjects: vi.fn(async () => ({
        currentProjectKey: "k-proj",
        currentProjectName: "demo",
        currentProjectIsDefault: false,
        projects: [
          {
            key: "k-proj",
            name: "demo",
            isDefault: false,
            pageCount: 2,
            updatedAt: "2026-11-29T10:00:00.000Z",
          },
        ],
      })),
      listPages: vi.fn(async () => ({ projectKey: "k-proj", items })),
      getPage: vi.fn(async () => ({
        page: "p-1",
        display: "panel" as const,
        title: "指标看板",
        versions: [
          {
            version: 1,
            title: "指标看板",
            seq: 2,
            file: {
              type: "file" as const,
              file: "v1.html",
              mimeType: "text/html",
              bytes: 64,
              sha256: "h1",
              label: "v1",
              source: "answer" as const,
            },
          },
          {
            version: 2,
            title: "指标看板",
            seq: 4,
            file: {
              type: "file" as const,
              file: "v2.html",
              mimeType: "text/html",
              bytes: 64,
              sha256: "h2",
              label: "v2",
              source: "answer" as const,
            },
          },
        ],
        comments: [
          {
            id: "c1",
            version: 1,
            seq: 3,
            time: "2026-11-29T10:00:00.000Z",
            path: "#heading",
            text: "指标看板",
            x: 48,
            y: 32,
            note: "保留表格标题",
            replies: [],
            pending: true,
            resolved: false,
          },
        ],
      })),
      readSessionAttachment: readAttachment,
    };

    const onOpenPage = vi.fn();
    const { container } = render(
      <PageLibraryPage
        api={api}
        projectKey=""
        onSelectProject={() => undefined}
        pinnedOriginKeys={new Set()}
        onPin={() => undefined}
        onUnpin={() => undefined}
        onOpenPage={onOpenPage}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("指标看板")).toBeTruthy();
    });

    // 右键「打开所在对话」走原切会话路径
    fireEvent.contextMenu(screen.getByRole("button", { name: /指标看板/ }), {
      clientX: 100,
      clientY: 120,
    });
    fireEvent.click(screen.getByRole("menuitem", { name: "打开所在对话" }));
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    expect(onOpenPage).toHaveBeenCalledWith(items[0]);

    // 设置搜索条件与滚动位置，再点卡片打开主区查看器
    const searchInput = screen.getByRole("searchbox", { name: "搜索" });
    fireEvent.change(searchInput, { target: { value: "指标" } });
    expect(screen.queryByText("火焰图")).toBeNull();
    const scroller = container.querySelector(".plib-scroll") as HTMLDivElement;
    scroller.scrollTop = 240;

    const trigger = screen.getByRole("button", { name: /指标看板/ });
    fireEvent.click(trigger);

    // 不触发 onOpenPage；打开主区查看器并展示多版本切换和沙箱 iframe
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    const frame = await waitFor(() => {
      expect(screen.getByText("2 / 2")).toBeTruthy();
      const viewerIframe = container.querySelector<HTMLIFrameElement>("iframe.page-pane-frame");
      expect(viewerIframe?.getAttribute("sandbox")).toBe("allow-scripts");
      if (!viewerIframe) throw new Error("页面沙箱未挂载");
      return viewerIframe;
    });
    const frameWindow = frame.contentWindow;
    if (!frameWindow) throw new Error("页面沙箱窗口不可读");
    const post = vi.spyOn(frameWindow, "postMessage").mockImplementation(() => undefined);
    const send = (data: object) =>
      fireEvent(window, new MessageEvent("message", { source: frameWindow, data }));
    send({ type: "nocturne:inline-html:ready" });
    const pins = post.mock.calls
      .map(([message]) => message)
      .find((message) => message.type === "nocturne:inline-html:comment-pins");
    expect(pins?.pins).toMatchObject([{ id: "c1", relocate: true }]);
    send({
      type: "nocturne:inline-html:comment-pin-click",
      id: pins?.id,
      pinId: "c1",
      viewportX: 48,
      viewportY: 32,
    });
    const thread = within(await screen.findByRole("dialog", { name: "评论" }));
    expect(thread.getByText("保留表格标题")).toBeTruthy();
    expect(thread.queryByRole("button", { name: "解决" })).toBeNull();
    expect(thread.queryByLabelText("回复")).toBeNull();
    post.mockRestore();

    // 切到上一版本
    fireEvent.click(screen.getByRole("button", { name: "上一版本" }));
    expect(screen.getByText("1 / 2")).toBeTruthy();

    // Esc 返回网格，滚动位置与搜索条件保持不变
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("region", { name: "指标看板" })).toBeNull();
    expect((screen.getByRole("searchbox", { name: "搜索" }) as HTMLInputElement).value).toBe(
      "指标",
    );
    expect(scroller.scrollTop).toBe(240);
    expect(document.activeElement).toBe(trigger);
  });

  it("Open Artifact 缩略图缓存按 artifactId + updatedAt 失效并落盘更新", async () => {
    clearArtifactThumbnailMemoryCache();
    const createObjectURL = vi.fn(() => `blob:thumb-${createObjectURL.mock.calls.length}`);
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL, revokeObjectURL });

    try {
      expect(artifactThumbnailCacheKey("art-1", "2026-11-29T10:00:00Z")).not.toBe(
        artifactThumbnailCacheKey("art-1", "2026-11-30T10:00:00Z"),
      );

      const store = new Map<string, Uint8Array>();
      const thumbApi = {
        getArtifactThumbnail: vi.fn(
          async ({ artifactId, updatedAt }: { artifactId: string; updatedAt: string }) =>
            store.get(`${artifactId}@${updatedAt}`),
        ),
        saveArtifactThumbnail: vi.fn(
          async ({
            artifactId,
            updatedAt,
            data,
          }: {
            artifactId: string;
            updatedAt: string;
            data: Uint8Array;
          }) => {
            store.set(`${artifactId}@${updatedAt}`, data);
          },
        ),
      };

      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      const urlV1 = storeArtifactThumbnail(thumbApi, "art-1", "2026-11-29T10:00:00Z", png);
      expect(urlV1).toBeTruthy();
      expect(thumbApi.saveArtifactThumbnail).toHaveBeenCalledTimes(1);

      // 相同 updatedAt 命中内存缓存
      expect(await loadArtifactThumbnail(thumbApi, "art-1", "2026-11-29T10:00:00Z")).toBe(urlV1);
      expect(thumbApi.getArtifactThumbnail).not.toHaveBeenCalled();

      // updatedAt 变化后自然失效，向后端查询并未命中
      expect(
        await loadArtifactThumbnail(thumbApi, "art-1", "2026-11-30T10:00:00Z"),
      ).toBeUndefined();
      expect(thumbApi.getArtifactThumbnail).toHaveBeenCalledWith({
        artifactId: "art-1",
        updatedAt: "2026-11-30T10:00:00Z",
      });
    } finally {
      clearArtifactThumbnailMemoryCache();
      vi.unstubAllGlobals();
    }
  });

  it("内容宽度 --w-page 在标准 / 宽 / 满宽三档生效并作用于 Artifacts 与组曲页", () => {
    const srcDir = path.resolve(import.meta.dirname, "../src");
    const tokensCss = readFileSync(path.join(srcDir, "tokens.css"), "utf8");
    const conversationCss = readFileSync(path.join(srcDir, "conversation.css"), "utf8");
    const pageLibraryCss = readFileSync(path.join(srcDir, "page-library.css"), "utf8");
    const suitesCss = readFileSync(path.join(srcDir, "suites.css"), "utf8");

    expect(tokensCss).toContain("--w-page: 720px;");
    expect(conversationCss).toMatch(
      /:root\[data-content-width="wide"\]\s*\{[^}]*--w-page:\s*960px;/,
    );
    expect(conversationCss).toMatch(
      /:root\[data-content-width="full"\]\s*\{[^}]*--w-page:\s*none;/,
    );
    expect(pageLibraryCss).toMatch(/\.plib-col\s*\{[^}]*max-width:\s*var\(--w-page\);/);
    expect(suitesCss).toMatch(/\.suites-page\s+\.readable\s*\{[^}]*max-width:\s*var\(--w-page\);/);
  });
});
