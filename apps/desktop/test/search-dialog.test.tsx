import { useState } from "react";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSession, SessionSearchProgress } from "@nocturne/core";
import type { DurableEvent, ScheduleTaskOverview } from "@nocturne/core/protocol";
import { createRuntimeStub } from "@nocturne/core/testing";
import type { RpcClient, RpcParams } from "@nocturne/rpc/client";
import { createMemoryTransportPair, createRpcServer } from "@nocturne/rpc/server";

import { App } from "../src/App";
import type { DesktopHost } from "../src/host";
import {
  designResults,
  SearchDialog,
  type SessionMatch,
  type SettledSearch,
} from "../src/SearchDialog";
import { projectKey, type ProjectNode, type SessionSummary } from "../src/session-tree";
import type { BackendMessage } from "../src/types";

const NOW = new Date("2026-11-02T12:00:00Z").getTime();

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeSession(
  id: string,
  cwd: string,
  mtimeMs: number,
  firstText: string,
  extra?: Partial<SessionSummary>,
): SessionSummary {
  return {
    id,
    createdAt: "2026-11-01T00:00:00Z",
    cwd,
    workspaceRoot: cwd,
    model: { provider: "test", model: "cheap" },
    mtimeMs,
    firstText,
    ...extra,
  };
}

function makeProject(p: string, name: string, count = 1): ProjectNode {
  return {
    key: projectKey(p),
    name,
    path: p,
    count,
    sessions: [],
    moreCount: 0,
    manual: false,
  };
}

function makeSchedule(
  id: string,
  name: string,
  prompt: string,
  startedAt?: string,
): ScheduleTaskOverview {
  return {
    id,
    name,
    prompt,
    workspace: "Z:\\nocturne",
    model: "test/cheap",
    reasoningEffort: "low",
    permissionPreset: "default",
    schedule: { type: "daily", time: "09:00" },
    enabled: true,
    maxDurationMinutes: 60,
    createdAt: "2026-11-01T00:00:00Z",
    running: false,
    ...(startedAt !== undefined
      ? {
          lastRun: {
            id: `run-${id}`,
            taskId: id,
            scheduledAt: startedAt,
            startedAt,
            trigger: "schedule",
            result: "done",
          },
        }
      : {}),
    stats: { last7Days: { runs: 1, skipped: 0 } },
  };
}

import { ArchivePage } from "../src/ArchivePage";
import { buildSessionTree } from "../src/session-tree";
import { isAssistantSession } from "../src/assistant-ui";
describe("SearchDialog 组件", () => {
  it("助理段不进入普通分组和最近使用，归档搜索能按段和序号打开，命中显示片段和高亮", () => {
    const assistant = { assistantId: "a", part: 1 };
    const rows = [
      makeSession("part", "Z:/only", 1, "第一段", { assistant }),
      makeSession("old", "Z:/only", 2, "第二段", {
        assistant,
        archivedAt: new Date().toISOString(),
      }),
      makeSession("ordinary", "Z:/repo", 3, "普通对话"),
      makeSession("chat", "Z:/home", 4, "助理对话", { assistant }),
      makeSession("daily", "Z:/repo", 5, "检查", {
        assistant,
        schedule: { taskId: "check", scheduledAt: new Date().toISOString(), trigger: "schedule" },
      }),
    ];
    const tree = buildSessionTree(
      rows.filter((s) => !isAssistantSession(s)),
      { pinned: ["part"], projects: [], hidden: [] },
      { plainWorkspace: "Z:/home", collapsed: new Set<string>() },
    );
    expect(tree.pinned).toHaveLength(0);
    expect(tree.chats.rows).toHaveLength(0);
    expect(tree.scheduled.rows).toHaveLength(0);
    expect(tree.projects).toHaveLength(1);
    expect(tree.projects[0]?.sessions).toHaveLength(1);
    const archive = render(
      <ArchivePage
        sessions={[
          ...rows,
          makeSession("archived", "Z:/only", 7, "普通归档", {
            archivedAt: new Date().toISOString(),
          }),
        ]}
        plainWorkspaces={[]}
        onOpen={vi.fn()}
        onRestore={vi.fn()}
      />,
    );
    expect(archive.container.textContent).toContain("普通归档");
    expect(archive.container.textContent).not.toContain("第二段");
    archive.unmount();
    const onOpen = vi.fn();
    const dialog = (query: string) => (
      <SearchDialog
        sessions={rows}
        schedules={[]}
        hiddenProjects={new Set()}
        projects={[]}
        api={{ searchSessions: vi.fn(async () => []) }}
        query={query}
        settled={{
          query,
          matches: query
            ? [
                {
                  sessionId: "old",
                  seq: 12,
                  mtimeMs: 2,
                  snippet: "帮我记下域名续费",
                  ranges: [{ start: 4, end: 6 }],
                },
              ]
            : [],
        }}
        onQueryChange={vi.fn()}
        onSettledChange={vi.fn()}
        onClose={vi.fn()}
        onOpen={onOpen}
      />
    );
    const ui = render(dialog(""));
    expect(ui.container.textContent).not.toContain("第一段");
    expect(ui.container.textContent).toContain("普通对话");
    ui.rerender(dialog("域名"));
    const row = screen.getByRole("option", { name: /第二段/ });
    expect(row.querySelector(".search-row-snippet")?.textContent).toBe("帮我记下域名续费");
    expect(row.querySelector(".search-row-snippet mark")?.textContent).toBe("域名");
    expect(row.textContent).toContain("助理 ·");
    expect(ui.container.textContent).not.toMatch(/Compose|briefing|digest/i);
    fireEvent.click(screen.getByRole("option", { name: /第二段/ }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "old", seq: 12 }));
  });
  function progressive(
    initial: SettledSearch = {
      query: "旧",
      matches: [{ sessionId: "s0", mtimeMs: 3, snippet: "旧片段" }],
    },
  ) {
    const calls: {
      input: RpcParams<"runtime.searchSessions">;
      resolve: (matches: SessionMatch[]) => void;
    }[] = [];
    type Notification = SessionSearchProgress & { searchId: string; results: SessionMatch[] };
    const listeners = new Set<(value: Notification) => void>();
    const captured: ((value: Notification) => void)[] = [];
    const api = {
      searchSessions: vi.fn(
        (input: RpcParams<"runtime.searchSessions">) =>
          new Promise<SessionMatch[]>((resolve) => calls.push({ input, resolve })),
      ),
    };
    const client = {
      onNotification: ((_method, listener) => {
        const handler = listener as (value: Notification) => void;
        listeners.add(handler);
        captured.push(handler);
        return () => listeners.delete(handler);
      }) as RpcClient["onNotification"],
    };
    const onOpen = vi.fn();
    const onSettled = vi.fn();
    function Harness() {
      const [query, setQuery] = useState("旧");
      const [settled, setSettled] = useState(initial);
      return (
        <SearchDialog
          api={api}
          client={client}
          sessions={[
            makeSession("s0", "Z:/repo", 3, "旧标题"),
            makeSession("s1", "Z:/repo", 2, "新会话一"),
            makeSession("s2", "Z:/repo", 1, "新会话二"),
          ]}
          projects={[makeProject("Z:/new", "新项目"), makeProject("Z:/old", "旧项目")]}
          schedules={[
            makeSchedule("new", "新任务", "新内容"),
            makeSchedule("old", "旧任务", "旧内容"),
          ]}
          hiddenProjects={new Set()}
          query={query}
          settled={settled}
          onQueryChange={setQuery}
          onSettledChange={(value) => {
            onSettled(value);
            setSettled(value);
          }}
          onClose={vi.fn()}
          onOpen={onOpen}
        />
      );
    }
    const view = render(<Harness />);
    const notify = (index: number, results: SessionMatch[], progress?: SessionSearchProgress) => {
      const searchId = calls[index]?.input.searchId ?? "missing";
      for (const listener of listeners) listener({ searchId, results, ...progress });
    };
    return { ...view, calls, notify, captured, onOpen, onSettled };
  }

  it("同一标题行补上工具片段和跳转位置，保留节点与键盘选中", async () => {
    vi.useFakeTimers();
    const h = progressive();
    const input = screen.getByRole("textbox", { name: "搜索" });
    fireEvent.change(input, { target: { value: "新" } });
    await act(async () => vi.advanceTimersByTimeAsync(150));
    act(() =>
      h.notify(
        0,
        [
          { sessionId: "s1", mtimeMs: 2 },
          { sessionId: "s2", mtimeMs: 1 },
        ],
        { firstBatchComplete: true },
      ),
    );
    const findRows = () => screen.getAllByRole("option", { name: /新会话/ });
    const rowsBefore = findRows();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    act(() =>
      h.notify(0, [], {
        updates: [
          {
            sessionId: "s2",
            mtimeMs: 1,
            seq: 7,
            snippet: "新工具片段",
            ranges: [{ start: 0, end: 1 }],
          },
        ],
      }),
    );
    const rowsAfter = findRows();
    expect(rowsAfter).toEqual(rowsBefore);
    expect(rowsAfter[1]?.getAttribute("aria-selected")).toBe("true");
    expect(rowsAfter[1]?.querySelector(".search-row-snippet mark")?.textContent).toBe("新");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(h.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "s2", seq: 7 }));
  });

  it("本地立即过滤，旧行用旧词高亮，首批替换后续追加，身份选中不随组变长移动，最终响应校准", async () => {
    vi.useFakeTimers();
    const h = progressive();
    const input = screen.getByRole("textbox", { name: "搜索" });
    fireEvent.change(input, { target: { value: "新" } });
    expect(screen.getByRole("option", { name: /新项目/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /新任务/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /旧项目/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /旧任务/ })).toBeNull();
    const old = screen.getAllByRole("option")[0];
    expect(old?.querySelector("mark")?.textContent).toBe("旧");
    expect(h.calls).toHaveLength(0);
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    act(() => h.notify(0, [{ sessionId: "s1", mtimeMs: 2 }]));
    expect(screen.queryByText("旧标题")).toBeNull();
    const project = screen
      .getAllByRole("option")
      .find((item) => item.textContent?.includes("新项目"));
    if (!project) throw new Error("缺少项目行");
    fireEvent.mouseMove(project);
    expect(project.getAttribute("aria-selected")).toBe("true");
    vi.mocked(Element.prototype.scrollIntoView).mockClear();
    act(() => h.notify(0, [{ sessionId: "s2", mtimeMs: 1 }]));
    expect(screen.getAllByRole("option")).toHaveLength(4);
    expect(project.getAttribute("aria-selected")).toBe("true");
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(h.onOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: `project:${projectKey("Z:/new")}` }),
    );
    await act(async () => h.calls[0]?.resolve([{ sessionId: "s1", mtimeMs: 2 }]));
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(project.getAttribute("aria-selected")).toBe("true");
    fireEvent.change(input, { target: { value: "新会话" } });
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");
  });

  it("第一次查询不显示未过滤的会话；没动过选中时高亮跟随第一行", async () => {
    vi.useFakeTimers();
    const h = progressive({ query: "", matches: [] });
    expect(screen.queryByText("新会话一")).toBeNull();
    const first = screen.getAllByRole("option")[0];
    expect(first?.textContent).toContain("旧项目");
    expect(first?.getAttribute("aria-selected")).toBe("true");
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    act(() => h.notify(0, [{ sessionId: "s1", mtimeMs: 2 }]));
    const rows = screen.getAllByRole("option");
    expect(rows[0]?.textContent).toContain("新会话一");
    expect(rows[0]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(screen.getByRole("textbox", { name: "搜索" }), { key: "Enter" });
    expect(h.onOpen).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: "s1" }));
  });

  it("扫描中空白，结束才显示没有结果；IME冻结本地列表，过期通知与返回和关闭后的通知无效", async () => {
    vi.useFakeTimers();
    const h = progressive({ query: "旧", matches: [] });
    const input = screen.getByRole("textbox", { name: "搜索" });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "新" } });
    expect(screen.getByRole("option", { name: /旧项目/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /新项目/ })).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(h.calls).toHaveLength(0);
    fireEvent.compositionEnd(input);
    expect(screen.getByRole("option", { name: /新项目/ })).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    fireEvent.change(input, { target: { value: "无命中" } });
    expect(screen.queryByText("没有结果")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    act(() => h.notify(0, [{ sessionId: "s0", mtimeMs: 3 }]));
    await act(async () => h.calls[0]?.resolve([{ sessionId: "s0", mtimeMs: 3 }]));
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.queryByText("没有结果")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(screen.queryByText("没有结果")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "项目" }));
    expect(screen.getByText("没有结果")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    await act(async () => h.calls[1]?.resolve([]));
    expect(screen.getByText("没有结果")).toBeTruthy();
    fireEvent.change(input, { target: { value: "关闭" } });
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    h.unmount();
    h.onSettled.mockClear();
    act(() => {
      for (const listener of h.captured)
        listener({
          searchId: h.calls[2]?.input.searchId ?? "",
          results: [{ sessionId: "s0", mtimeMs: 3 }],
        });
    });
    await act(async () => h.calls[2]?.resolve([]));
    expect(h.onSettled).not.toHaveBeenCalled();
  });

  it("空输入显示「最近使用」且全部栏最多 8 条，切栏显示全量，设计栏为空，不调 searchSessions", () => {
    const searchSessions = vi.fn(async () => []);
    const sessions = Array.from({ length: 6 }, (_, i) =>
      makeSession(`s${i}`, "Z:\\repo-a", NOW - (i + 1) * 60_000, `会话 ${i}`),
    );
    const projects = [makeProject("Z:\\repo-a", "repo-a"), makeProject("Z:\\repo-b", "repo-b")];
    const schedules = [
      makeSchedule("t1", "每日巡检", "检查构建", new Date(NOW - 30_000).toISOString()),
      makeSchedule("t2", "周报汇总", "汇总变更", new Date(NOW - 500_000).toISOString()),
    ];

    render(
      <SearchDialog
        api={{ searchSessions }}
        sessions={sessions}
        projects={projects}
        hiddenProjects={new Set()}
        schedules={schedules}
        query=""
        settled={{ query: "", matches: [] }}
        onQueryChange={vi.fn()}
        onSettledChange={vi.fn()}
        onClose={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(searchSessions).not.toHaveBeenCalled();
    expect(screen.getByText("最近使用")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(8);
    expect(designResults()).toEqual([]);

    fireEvent.click(screen.getByRole("tab", { name: "会话" }));
    expect(screen.getAllByRole("option")).toHaveLength(6);

    fireEvent.click(screen.getByRole("tab", { name: "项目" }));
    expect(screen.getAllByRole("option")).toHaveLength(2);

    fireEvent.click(screen.getByRole("tab", { name: "定时任务" }));
    expect(screen.getAllByRole("option")).toHaveLength(2);

    fireEvent.click(screen.getByRole("tab", { name: "设计" }));
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("没有结果")).toBeTruthy();
  });

  it("方向键循环选中，光标在输入框首尾时左右键循环切栏，中间时不切栏", () => {
    const sessions = [
      makeSession("s1", "Z:\\repo", NOW - 1000, "第一条"),
      makeSession("s2", "Z:\\repo", NOW - 2000, "第二条"),
    ];
    render(
      <SearchDialog
        api={{ searchSessions: vi.fn(async () => []) }}
        sessions={sessions}
        projects={[makeProject("Z:\\repo", "repo")]}
        hiddenProjects={new Set()}
        schedules={[]}
        query="abc"
        settled={{
          query: "abc",
          matches: [
            { sessionId: "s1", mtimeMs: NOW - 1000 },
            { sessionId: "s2", mtimeMs: NOW - 2000 },
          ],
        }}
        onQueryChange={vi.fn()}
        onSettledChange={vi.fn()}
        onClose={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox", { name: "搜索" }) as HTMLInputElement;
    input.focus();
    const options = screen.getAllByRole("option");
    expect(options[0]?.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

    // 光标在中间（位置 1）：左右键不切栏
    input.setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");

    // 光标在末尾：ArrowRight 切到「会话」
    input.setSelectionRange(3, 3);
    fireEvent.keyDown(input, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: "会话" }).getAttribute("aria-selected")).toBe("true");

    // 光标在开头：ArrowLeft 切回「全部」，再按一次循环到「定时任务」
    input.setSelectionRange(0, 0);
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "全部" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(input, { key: "ArrowLeft" });
    expect(screen.getByRole("tab", { name: "定时任务" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("输入法组字期间不发起搜索、不响应导航键；150ms 防抖且过期结果不覆盖新结果，等待期间保留上次列表", async () => {
    vi.useFakeTimers();
    const resolvers = new Map<string, (matches: SessionMatch[]) => void>();
    const searchSessions = vi.fn(
      ({ query }: { query: string }) =>
        new Promise<SessionMatch[]>((resolve) => {
          resolvers.set(query, resolve);
        }),
    );
    const sessions = [
      makeSession("s1", "Z:\\repo", NOW - 1000, "旧结果会话"),
      makeSession("s2", "Z:\\repo", NOW - 2000, "新结果会话"),
    ];
    let query = "";
    let settled: SettledSearch = { query: "", matches: [] };
    const onClose = vi.fn();

    const { rerender } = render(
      <SearchDialog
        api={{ searchSessions }}
        sessions={sessions}
        projects={[makeProject("Z:\\repo", "repo")]}
        hiddenProjects={new Set()}
        schedules={[]}
        query={query}
        settled={settled}
        onQueryChange={(next) => {
          query = next;
        }}
        onSettledChange={(next) => {
          settled = next;
        }}
        onClose={onClose}
        onOpen={vi.fn()}
      />,
    );

    const input = screen.getByRole("textbox", { name: "搜索" });
    fireEvent.compositionStart(input);
    query = "旧";
    rerender(
      <SearchDialog
        api={{ searchSessions }}
        sessions={sessions}
        projects={[makeProject("Z:\\repo", "repo")]}
        hiddenProjects={new Set()}
        schedules={[]}
        query={query}
        settled={settled}
        onQueryChange={(next) => {
          query = next;
        }}
        onSettledChange={(next) => {
          settled = next;
        }}
        onClose={onClose}
        onOpen={vi.fn()}
      />,
    );
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(searchSessions).not.toHaveBeenCalled();

    // 结束组字后 150ms 才发起第一次搜索
    fireEvent.compositionEnd(input);
    await act(async () => {
      vi.advanceTimersByTime(140);
    });
    expect(searchSessions).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    expect(searchSessions).toHaveBeenCalledWith({
      query: "旧",
      searchId: expect.any(String),
      includeArchived: true,
    });
    // 从最近使用开始的第一次查询，结果未返回前不把未过滤的会话当结果显示
    expect(screen.queryByRole("option", { name: /旧结果会话/ })).toBeNull();

    // 紧接着输入新查询「新」
    query = "新";
    rerender(
      <SearchDialog
        api={{ searchSessions }}
        sessions={sessions}
        projects={[makeProject("Z:\\repo", "repo")]}
        hiddenProjects={new Set()}
        schedules={[]}
        query={query}
        settled={settled}
        onQueryChange={(next) => {
          query = next;
        }}
        onSettledChange={(next) => {
          settled = next;
        }}
        onClose={onClose}
        onOpen={vi.fn()}
      />,
    );
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(searchSessions).toHaveBeenCalledWith({
      query: "新",
      searchId: expect.any(String),
      includeArchived: true,
    });

    // 新请求先返回
    await act(async () => {
      resolvers.get("新")?.([
        {
          sessionId: "s2",
          mtimeMs: NOW - 2000,
          snippet: "命中了新词内容",
          ranges: [{ start: 3, end: 4 }],
          seq: 2,
        },
      ]);
    });
    rerender(
      <SearchDialog
        api={{ searchSessions }}
        sessions={sessions}
        projects={[makeProject("Z:\\repo", "repo")]}
        hiddenProjects={new Set()}
        schedules={[]}
        query={query}
        settled={settled}
        onQueryChange={(next) => {
          query = next;
        }}
        onSettledChange={(next) => {
          settled = next;
        }}
        onClose={onClose}
        onOpen={vi.fn()}
      />,
    );
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("新结果会话");
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("命中了新词内容");

    // 旧请求晚到，不得覆盖新结果
    await act(async () => {
      resolvers.get("旧")?.([{ sessionId: "s1", mtimeMs: NOW - 1000 }]);
    });
    expect(settled.query).toBe("新");
    expect(settled.matches.map((m) => m.sessionId)).toEqual(["s2"]);
  });

  it("已移除项目（hiddenProjects）及其会话不出现在任何结果里", () => {
    const sessions = [
      makeSession("s-hidden", "Z:\\hidden-repo", NOW - 1000, "隐藏项目会话"),
      makeSession("s-visible", "Z:\\visible-repo", NOW - 2000, "可见项目会话"),
    ];
    const projects = [
      makeProject("Z:\\hidden-repo", "hidden-repo"),
      makeProject("Z:\\visible-repo", "visible-repo"),
    ];
    render(
      <SearchDialog
        api={{ searchSessions: vi.fn(async () => []) }}
        sessions={sessions}
        projects={projects}
        hiddenProjects={new Set([projectKey("Z:\\hidden-repo")])}
        schedules={[]}
        query="项目"
        settled={{
          query: "项目",
          matches: [
            { sessionId: "s-hidden", mtimeMs: NOW - 1000 },
            { sessionId: "s-visible", mtimeMs: NOW - 2000 },
          ],
        }}
        onQueryChange={vi.fn()}
        onSettledChange={vi.fn()}
        onClose={vi.fn()}
        onOpen={vi.fn()}
      />,
    );

    expect(screen.queryByText("隐藏项目会话")).toBeNull();
    expect(screen.getAllByRole("option")[0]?.textContent).toContain("可见项目会话");
  });
});

function createTestHost() {
  const channels = new Map<number, (message: BackendMessage) => void>();
  const clients = new Map<number, ReturnType<typeof createMemoryTransportPair>[0]>();
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const cheap = { provider: "test", model: "cheap" };
  const sessions = [
    makeSession("alpha", "Z:/qa-alpha", NOW - 60_000, "alpha 会话"),
    makeSession("beta", "Z:/qa-beta", NOW - 120_000, "beta 会话"),
    makeSession("archived", "Z:/qa-archived", NOW - 180_000, "旧会话", {
      archivedAt: "2026-10-04T10:00:00Z",
    }),
  ];
  const schedules = [
    makeSchedule("daily", "每日构建检查", "运行 pnpm test 并汇报", "2026-11-02T09:00:00Z"),
  ];
  const makeSessionStub = (sid: string): RuntimeSession => {
    const events: DurableEvent[] = [
      {
        type: "message.user",
        seq: 1,
        sessionId: sid,
        turnId: "t1",
        time: "2026-11-02T00:00:00Z",
        payload: { messageId: "u1", content: [{ type: "text", text: `${sid} 提问` }] },
      },
      {
        type: "turn.started",
        seq: 2,
        sessionId: sid,
        turnId: "t1",
        time: "2026-11-02T00:00:00Z",
        payload: { turnIndex: 1 },
      },
      {
        type: "tool.started",
        seq: 3,
        sessionId: sid,
        turnId: "t1",
        time: "2026-11-02T00:00:00Z",
        payload: {
          callId: "c1",
          name: "read",
          input: { path: "readme.md" },
          subjects: [{ kind: "read", target: "readme.md" }],
          permission: { action: "allow", source: "rule" },
        },
      },
      {
        type: "tool.completed",
        seq: 4,
        sessionId: sid,
        turnId: "t1",
        time: "2026-11-02T00:00:00Z",
        payload: {
          callId: "c1",
          name: "read",
          status: "ok",
          modelContent: "工具输出里包含工具命中词",
        },
      },
    ];
    return {
      id: sid,
      warnings: [],
      durableEvents: () => events,
      subscribe: () => () => undefined,
      state: () => ({
        meta: {
          id: sid,
          formatVersion: 1,
          createdAt: "2026-11-01T00:00:00Z",
          cwd: `Z:/qa-${sid}`,
          workspaceRoot: `Z:/qa-${sid}`,
        },
        config: { model: cheap, permissionPreset: "default" },
        history: [],
        lastSeq: 4,
        turnCount: 1,
        usage: { inputTokens: 0, outputTokens: 0 },
        status: "idle",
      }),
      describeContext: () => ({
        system: [],
        messages: [],
        tools: [],
        report: { estimatedTokens: 0, budgetTokens: 1000, totalChars: 0, sections: [] },
      }),
      shellInfo: () => ({
        selected: "pwsh",
        source: "settings",
        effective: { kind: "pwsh", name: "pwsh", path: "pwsh.exe" },
      }),
      listShells: () => [],
      rewindTargets: () => [],
      turnChanges: () => [],
      listGrants: () => [],
      mcpServers: () => [],
      fileIndex: async () => [],
      reasoningEffortInfo: () => ({ current: "off", effective: "off", available: ["low", "high"] }),
      visionInfo: () => ({ imageInput: true, available: true, model: undefined }),
      pendingInputs: () => ({ items: [], paused: false }),
      describeSkills: () => ({
        skills: [],
        warnings: [],
        budget: {
          usedTokens: 0,
          limitTokens: 4000,
          fullCount: 0,
          nameCount: 0,
          disabledCount: 0,
          basis: "fallback",
        },
        scannedDirs: [],
        homeDir: "C:/Users/me",
      }),
      describeExternalAgents: async () => ({ agents: [], warnings: [] }),
      isIdle: () => true,
      onIdle: () => () => undefined,
      close: async () => undefined,
    } as unknown as RuntimeSession;
  };
  const runtime = createRuntimeStub({
    listSessions: async () => sessions,
    searchSessions: async (query) =>
      query === "工具命中词"
        ? [
            {
              sessionId: "beta",
              mtimeMs: NOW - 120_000,
              snippet: "工具输出里包含工具命中词",
              ranges: [{ start: 7, end: 12 }],
              seq: 4,
            },
          ]
        : query === "旧会话"
          ? [{ sessionId: "archived", mtimeMs: NOW - 180_000 }]
          : [],
    listSchedules: async () => ({ tasks: schedules, scheduler: { running: true }, warnings: [] }),
    scheduleHistory: async () => [],
    listModels: () => [
      {
        ref: cheap,
        capabilities: {
          reasoning: "none",
          imageInput: false,
          promptCache: false,
          toolCalls: true,
          parallelToolCalls: false,
          editTool: "edit",
        },
      },
    ],
    listRecentModels: () => [cheap],
    defaultModel: () => cheap,
    listReviewerProviders: async () => [],
    listSuites: async () => [],
    listGrantWorkspaces: async () => [],
    listGrants: async () => [],
    listSessionGrants: () => [],
    workspaceBranches: async () => ({
      isGit: false,
      current: null,
      branches: [],
      dirty: false,
      busy: false,
    }),
    describeSettings: () => [
      {
        key: "reasoningEffort",
        effective: "low",
        saved: undefined,
        source: "default",
        overridden: false,
      },
      {
        key: "permissions.preset",
        effective: "default",
        saved: undefined,
        source: "default",
        overridden: false,
      },
    ],
    resumeSession: async (id) => makeSessionStub(id),
    listSubagents: async () => [],
    listSubagentWorktrees: async () => [],
    describeSkills: async () => ({
      skills: [],
      warnings: [],
      budget: {
        usedTokens: 0,
        limitTokens: 4000,
        fullCount: 0,
        nameCount: 0,
        disabledCount: 0,
        basis: "fallback",
      },
      scannedDirs: [],
      homeDir: "C:/Users/me",
    }),
    describeExternalAgents: async () => ({ agents: [], warnings: [] }),
    describeMcpServers: async () => ({ servers: [], warnings: [] }),
    describeHooks: async () => ({ hooks: [], warnings: [] }),
    describePlugins: async () => ({ plugins: [], warnings: [] }),
    describeMemory: async () => ({
      global: { enabled: false, dir: "C:/Users/me/.nocturne/memory", entries: [], warnings: [] },
      otherProjects: [],
    }),
    describeModelRoles: () => [],
    getPreference: () => undefined,
    close: async () => undefined,
  });
  const host: DesktopHost & { calls: typeof calls } = {
    calls,
    createChannel: (onMessage) => onMessage,
    openUrl: async () => undefined,
    openPath: async () => undefined,
    revealItem: async () => undefined,
    detectEditors: async () => ({ vscode: false, cursor: false }),
    openInEditor: async () => undefined,
    pickFolder: async () => null,
    pickImages: async () => [],
    homeDir: async () => "C:/Users/me",
    appVersion: async () => "0.0.0-test",
    checkUpdate: async () => null,
    relaunch: async () => undefined,
    note: () => undefined,
    notify: async () => ({ shown: true }),
    dismissNotification: async () => undefined,
    requestAttention: async () => undefined,
    onNotificationActivated: () => () => undefined,
    invoke: async (command, args) => {
      if (command === "node_probe") return { ok: true };
      if (command === "plain_workspace") return "Z:/plain";
      if (command === "app_note") return;
      if (command === "shell_log" || command === "key_diag_log" || command === "backend_stderr")
        return [];
      if (command === "backend_open") {
        const channel = args?.channel as (message: BackendMessage) => void;
        const id = channels.size + 1;
        channels.set(id, channel);
        const [clientEnd, serverEnd] = createMemoryTransportPair();
        const server = createRpcServer({
          nocturneVersion: "test",
          createRuntime: async () => ({ runtime }),
        });
        void server.serve(serverEnd);
        clients.set(id, clientEnd);
        clientEnd.onLine((line) => {
          channels.get(id)?.({ kind: "lines", lines: [line] });
        });
        clientEnd.onClose(() => {
          channels.get(id)?.({ kind: "closed", code: 0, stderr: [] });
        });
        return id;
      }
      if (command === "backend_close") {
        clients.get(Number(args?.backendId))?.close();
        return;
      }
      if (command !== "backend_send") throw new Error(`未处理命令 ${command}`);
      const line = String(args?.line ?? "");
      try {
        const parsed = JSON.parse(line) as { method?: unknown; params?: unknown };
        if (typeof parsed.method === "string") {
          calls.push({
            method: parsed.method,
            params: (parsed.params ?? {}) as Record<string, unknown>,
          });
        }
      } catch {
        // 非 JSON 行不记录
      }
      clients.get(Number(args?.backendId))?.send(line);
    },
  };
  return host;
}

describe("桌面端跨会话搜索集成", () => {
  it("Ctrl+K 开关、终端焦点不打开、设置页内 Esc 只关弹窗不退设置页、打开工具命中自动展开", async () => {
    const host = createTestHost();
    render(<App host={host} />);
    await screen.findByText("alpha 会话");

    // 焦点在 .xterm 内时 Ctrl+K 不打开弹窗
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const termInput = document.createElement("textarea");
    xterm.appendChild(termInput);
    document.body.appendChild(xterm);
    termInput.focus();
    fireEvent.keyDown(termInput, { key: "k", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "搜索" })).toBeNull();
    xterm.remove();

    // 进入设置页，按 Ctrl+K 打开搜索弹窗
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await screen.findByRole("button", { name: /返回/ });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "搜索" });
    expect(dialog).toBeTruthy();

    // 在设置页打开弹窗时按 Esc：只关闭弹窗，仍留在设置页
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "搜索" })).toBeNull();
    expect(screen.getByRole("button", { name: /返回/ })).toBeTruthy();

    // 再次按 Ctrl+K 打开，输入「工具命中词」搜索并回车打开会话结果
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input = await screen.findByRole("textbox", { name: "搜索" });
    fireEvent.change(input, { target: { value: "工具命中词" } });
    await waitFor(
      () => {
        expect(screen.getAllByRole("option")[0]?.textContent).toContain("工具输出里包含工具命中词");
      },
      { timeout: 2000 },
    );
    fireEvent.keyDown(input, { key: "Enter" });

    // 关闭弹窗并离开设置页，打开 beta 会话且工具输出已展开可见
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "搜索" })).toBeNull();
      expect(screen.queryByRole("button", { name: /返回/ })).toBeNull();
    });
    expect(await screen.findByText("工具输出里包含工具命中词")).toBeTruthy();

    // 离开再切回：跳转已作废，工具行回到默认折叠，不再高亮
    fireEvent.click(screen.getByText("alpha 会话"));
    await waitFor(() => {
      expect(screen.queryByText("工具输出里包含工具命中词")).toBeNull();
    });
    const betaRow = document.querySelector<HTMLElement>(
      '[data-project-key="z:\\\\qa-beta"] .nav.sub .item',
    );
    expect(betaRow).not.toBeNull();
    if (betaRow !== null) fireEvent.click(betaRow);
    await waitFor(() => {
      expect(document.querySelector("article.tool, .tool")).not.toBeNull();
    });
    expect(screen.queryByText("工具输出里包含工具命中词")).toBeNull();
    expect(document.querySelector(".search-hit")).toBeNull();

    // 折叠 qa-alpha 项目组，再通过搜索打开该项目：项目组自动展开且不新建会话
    const alphaGroup = document.querySelector<HTMLElement>('[data-project-key="z:\\\\qa-alpha"]');
    alphaGroup?.querySelector<HTMLButtonElement>(".gh-toggle")?.click();
    await waitFor(() => {
      expect(alphaGroup?.querySelector(".nav.sub")).toBeNull();
    });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input2 = await screen.findByRole("textbox", { name: "搜索" });
    fireEvent.change(input2, { target: { value: "qa-alpha" } });
    fireEvent.click(screen.getByRole("tab", { name: "项目" }));
    await waitFor(() => {
      expect(screen.getAllByRole("option")).toHaveLength(1);
    });
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => {
      expect(alphaGroup?.querySelector(".nav.sub")).not.toBeNull();
    });

    // 通过搜索打开定时任务：进入定时任务管理页并选中该任务
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const input3 = await screen.findByRole("textbox", { name: "搜索" });
    fireEvent.change(input3, { target: { value: "pnpm test" } });
    fireEvent.click(screen.getByRole("tab", { name: "定时任务" }));
    await waitFor(() => {
      expect(screen.getAllByRole("option")[0]?.textContent).toContain("每日构建检查");
    });
    fireEvent.keyDown(input3, { key: "Enter" });
    expect(await screen.findByDisplayValue("每日构建检查")).toBeTruthy();
  });

  it("Ctrl+K 有查询时带 includeArchived 搜索，归档会话可打开且无归档徽标；空查询最近使用不含归档", async () => {
    const host = createTestHost();
    render(<App host={host} />);
    await screen.findByText("alpha 会话");
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const dialog = await screen.findByRole("dialog", { name: "搜索" });
    expect(within(dialog).queryByText("旧会话")).toBeNull();

    const input = within(dialog).getByRole("textbox", { name: "搜索" });
    fireEvent.change(input, { target: { value: "旧会话" } });
    await waitFor(() => {
      expect(within(dialog).getAllByRole("option")[0]?.textContent).toContain("旧会话");
    });
    const searchCall = host.calls.find((call) => call.method === "runtime.searchSessions");
    expect(searchCall?.params.includeArchived).toBe(true);
    const option = within(dialog).getAllByRole("option")[0];
    expect(option?.textContent).not.toContain("已归档");
    expect(within(dialog).queryByText("已归档")).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "搜索" })).toBeNull());
    expect(
      host.calls.some(
        (call) => call.method === "runtime.resumeSession" && call.params.sessionId === "archived",
      ),
    ).toBe(true);
  });

  it("手机端（src/web/）不包含跨会话搜索入口也不调用 searchSessions", () => {
    const webDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/web");
    const files = readdirSync(webDir).filter((name) => /\.(ts|tsx)$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = readFileSync(path.join(webDir, file), "utf8");
      expect(content).not.toContain("searchSessions");
      expect(content).not.toContain("SearchDialog");
    }
  });
});
