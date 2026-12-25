import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryTransportPair,
  createRpcClient,
  type RpcSession,
  type SessionOpened,
} from "@nocturne/rpc/client";
import type { RuntimeEvent } from "@nocturne/core/protocol";
import { assistantActivity, assistantSessionRow } from "../src/assistant-activity";
import { buildSessionTree, resolveSidebarStatuses, type SessionSummary } from "../src/session-tree";
import { Sidebar, type SidebarProps } from "../src/Sidebar";
import { PhoneSessions } from "../src/web/sessions";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const WS = "Z:/proj";
const NOW = Date.parse("2026-12-26T10:00:00Z");

const noop = () => undefined;

function sidebarProps(overrides?: Partial<SidebarProps>): SidebarProps {
  return {
    tree: {
      pinned: [],
      chats: { rows: [], moreCount: 0 },
      scheduled: { rows: [], moreCount: 0 },
      projects: [],
      newProjectKeys: [],
    },
    pinnedIds: new Set(),
    selectedId: null,
    collapsed: new Set(),
    onSelectSession: noop,
    onToggleCollapse: noop,
    onExpandProject: noop,
    onCollapseProject: noop,
    onExpandChats: noop,
    onCollapseChats: noop,
    projectSort: "activity",
    hiddenProjects: [],
    onSetSort: noop,
    onMoveProject: noop,
    onPin: noop,
    onUnpin: noop,
    onRename: async () => undefined,
    onArchive: noop,
    onHideProject: noop,
    onRestoreProject: noop,
    onOpenProject: noop,
    onNewSession: noop,
    ...overrides,
  };
}

function makeSummary(
  id: string,
  mtimeMs: number,
  extra: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    id,
    cwd: WS,
    workspaceRoot: WS,
    createdAt: new Date(mtimeMs).toISOString(),
    mtimeMs,
    model: { provider: "p", model: "m" },
    locked: false,
    firstText: id,
    ...extra,
  };
}

describe("派发会话在桌面左栏、助理页与手机端的呈现", () => {
  it("桌面左栏把未打开但后台运行中的派发会话排在运行中一组最前、显示转圈且不标锁，助理页会话行显示运行中", () => {
    const sessions: SessionSummary[] = [
      // 6 条较新的空闲会话，若派发会话被误当空闲会被折叠在 5 条之后
      ...Array.from({ length: 6 }, (_, i) =>
        makeSummary(`idle-${i}`, NOW - (i + 1) * 1000, { firstText: `空闲会话 ${i}` }),
      ),
      makeSummary("dispatched-1", NOW - 60_000, {
        firstText: "派发目标",
        locked: true,
        openHere: true,
        status: "running",
        runningSince: new Date(NOW - 30_000).toISOString(),
        client: { kind: "session", sessionId: "asst-1" },
      }),
    ];

    // 桌面未打开该派发会话（openedStatuses 为空）
    const statuses = resolveSidebarStatuses(sessions, {});
    expect(statuses["dispatched-1"]).toBe("running");

    const tree = buildSessionTree(
      sessions,
      { pinned: [], projects: [WS], hidden: [], projectSort: "activity" },
      {
        plainWorkspace: null,
        expanded: new Set(),
        collapsed: new Set(),
        now: NOW,
        statuses,
      },
    );
    const project = tree.projects[0];
    expect(project?.sessions[0]).toMatchObject({
      id: "dispatched-1",
      title: "派发目标",
      status: "running",
      locked: false,
    });

    const { container } = render(<Sidebar {...sidebarProps({ tree })} />);
    const items = [...container.querySelectorAll(".irow .item")];
    expect(items[0]?.querySelector(".t")?.textContent?.trim()).toBe("派发目标");
    expect(items[0]?.querySelector(".row-spin")).not.toBeNull();
    expect(items[0]?.getAttribute("title") ?? "").not.toContain("🔒");

    // 助理页的会话行与活动分组显示运行中（非绿点结束态）
    const row = assistantSessionRow("dispatched-1", { sessions, statuses, now: NOW });
    expect(row).toMatchObject({
      id: "dispatched-1",
      title: "派发目标",
      tone: "run",
    });
    const activity = assistantActivity(["dispatched-1"], { sessions, statuses, now: NOW });
    expect(activity.sessions[0]).toMatchObject({ id: "dispatched-1", tone: "run" });
  });

  it("手机收到 runtime.sessionsChanged 后立刻看到运行中的派发会话状态、不静默打开触发系统通知，点开后实时订阅，历史会话保持只读观察", async () => {
    const [transport, server] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-test" });

    let liveEmit: ((event: RuntimeEvent) => void) | undefined;
    const resume = vi.spyOn(client.runtime, "resumeSession").mockImplementation(async (id) => {
      const session = {
        id,
        close: vi.fn(async () => undefined),
        turnChanges: vi.fn(async () => []),
        pendingInputs: vi.fn(async () => ({ items: [], paused: false })),
        subscribe: vi.fn(async (listener: (event: RuntimeEvent) => void) => {
          liveEmit = listener;
          return { lastSeq: 0, unsubscribe: vi.fn() };
        }),
      } as unknown as RpcSession;
      return {
        session,
        opened: { sessionId: id, warnings: [], lastSeq: 0 } as unknown as SessionOpened,
      };
    });
    const observe = vi.spyOn(client.runtime, "observeSession").mockResolvedValue({
      sessionId: "hist-1",
      lastSeq: 1,
      cwd: WS,
      workspaceRoot: WS,
      openHere: false,
      tailIgnored: false,
    });
    const list = vi
      .spyOn(client.runtime, "listSessions")
      .mockResolvedValue([makeSummary("hist-1", NOW - 10_000, { openHere: false, locked: false })]);
    const onSessionEvent = vi.fn();
    const sessions = new PhoneSessions(vi.fn(), undefined, onSessionEvent);
    await sessions.connected(client);

    // 后台派发新会话并推送 sessionsChanged
    list.mockResolvedValue([
      makeSummary("dispatched-live", NOW, {
        firstText: "派发实时任务",
        locked: true,
        openHere: true,
        status: "running",
        runningSince: new Date(NOW - 5_000).toISOString(),
        client: { kind: "session", sessionId: "asst-1" },
      }),
      makeSummary("hist-1", NOW - 10_000, { openHere: false, locked: false }),
    ]);
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "runtime.sessionsChanged", params: {} }));

    await waitFor(() =>
      expect(sessions.list.some((item) => item.id === "dispatched-live")).toBe(true),
    );
    await sessions.attentionTarget();
    // 未点开时状态立即可见，且不后台静默 resume 派发会话（不产生额外系统通知）
    const statuses = resolveSidebarStatuses(sessions.list, {});
    expect(statuses["dispatched-live"]).toBe("running");
    expect(resume).not.toHaveBeenCalled();
    expect(onSessionEvent).not.toHaveBeenCalled();

    // 点开历史关闭会话：仍走只读 session.observe
    const histEntry = await sessions.open("hist-1");
    expect(histEntry.observed).toBe(true);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();

    // 点开运行中的派发会话：走实时 resumeSession + subscribe，能看到实时增量
    const liveEntry = await sessions.open("dispatched-live");
    expect(liveEntry.observed).not.toBe(true);
    expect(resume).toHaveBeenCalledWith("dispatched-live");
    liveEmit?.({
      type: "message.assistant.delta",
      sessionId: "dispatched-live",
      runId: "r1",
      eseq: 1,
      afterSeq: 0,
      time: new Date(NOW).toISOString(),
      payload: { messageId: "m1", kind: "text", delta: "实时流片段" },
    });
    expect(liveEntry.view.live.assistants[0]?.text).toBe("实时流片段");

    client.close();
  });
});
