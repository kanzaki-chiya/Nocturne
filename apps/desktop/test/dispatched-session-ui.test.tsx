import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryTransportPair,
  createRpcClient,
  RpcError,
  type RpcSession,
  type SessionOpened,
} from "@nocturne/rpc/client";
import type { DurableEvent, RuntimeEvent } from "@nocturne/core/protocol";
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

function makeUserEvent(sessionId: string, seq: number, text: string): DurableEvent {
  return {
    type: "message.user",
    sessionId,
    seq,
    turnId: `t-${String(seq)}`,
    time: new Date(NOW).toISOString(),
    payload: { messageId: `m-${String(seq)}`, content: [{ type: "text", text }] },
  };
}

function makeFakeRpcSession(
  id: string,
  onSubscribe?: (listener: (event: RuntimeEvent) => void) => void,
) {
  let emit: ((event: RuntimeEvent) => void) | undefined;
  const respondPermission = vi.fn(async () => undefined);
  const respondQuestion = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const session = {
    id,
    close,
    respondPermission,
    respondQuestion,
    turnChanges: vi.fn(async () => []),
    pendingInputs: vi.fn(async () => ({ items: [], paused: false })),
    subscribe: vi.fn(async (listener: (event: RuntimeEvent) => void) => {
      emit = listener;
      onSubscribe?.(listener);
      return { lastSeq: 1, unsubscribe: vi.fn() };
    }),
  } as unknown as RpcSession;
  return {
    session,
    close,
    respondPermission,
    respondQuestion,
    emit: (event: RuntimeEvent) => emit?.(event),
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
        clientOpen: false,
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

  it("手机点开运行中的定时任务会话（openHere: true, clientOpen: false, resumeSession 报 session_locked）：停在只读，不报错", async () => {
    const [transport] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-sched" });

    const resume = vi
      .spyOn(client.runtime, "resumeSession")
      .mockRejectedValue(new RpcError("session_locked", "会话已被占用"));
    const observe = vi
      .spyOn(client.runtime, "observeSession")
      .mockImplementation(async (input, observer) => {
        observer.onEvent(makeUserEvent(input.sessionId, 1, "每日巡检指令"));
        return {
          sessionId: input.sessionId,
          lastSeq: 1,
          cwd: WS,
          workspaceRoot: WS,
          openHere: true,
          tailIgnored: false,
        };
      });
    vi.spyOn(client.runtime, "listSessions").mockResolvedValue([
      makeSummary("sched-run", NOW, {
        firstText: "每日巡检 · 12-26 10:00",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
        schedule: {
          taskId: "t1",
          scheduledAt: new Date(NOW).toISOString(),
          trigger: "manual",
        },
      }),
    ]);

    const sessions = new PhoneSessions(vi.fn());
    await sessions.connected(client);
    await sessions.attentionTarget();
    expect(resume).not.toHaveBeenCalled();

    const entry = await sessions.open("sched-run");
    expect(observe).toHaveBeenCalledTimes(1);
    expect(entry.dead).toBe(false);
    expect(entry.observed).toBe(true);
    expect(entry.view.entries.length).toBe(1);
    await waitFor(() => expect(resume).toHaveBeenCalledWith("sched-run"));
    expect(entry.observed).toBe(true);
    expect(entry.replaying).toBe(false);
    client.close();
  });

  it("列表里有 session_send 旧会话、作品唤醒会话和派发会话（均 openHere: true, clientOpen: false）：手机后台不调用 resumeSession，不产生会话事件", async () => {
    const [transport, server] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-no-bg" });

    const resume = vi
      .spyOn(client.runtime, "resumeSession")
      .mockRejectedValue(new Error("不应后台打开"));
    const list = vi.spyOn(client.runtime, "listSessions").mockResolvedValue([]);
    const onSessionEvent = vi.fn();
    const sessions = new PhoneSessions(vi.fn(), undefined, onSessionEvent);
    await sessions.connected(client);

    list.mockResolvedValue([
      // session_send 唤醒的普通旧会话（无 client 字段）
      makeSummary("old-sent", NOW, {
        firstText: "旧用户会话",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
      }),
      // Open Artifact 评论唤醒的会话（无 client 字段）
      makeSummary("artifact-wake", NOW - 1000, {
        firstText: "作品会话",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
      }),
      // 派发会话
      makeSummary("dispatched-only-core", NOW - 2000, {
        firstText: "派发目标",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
        client: { kind: "session", sessionId: "asst-1" },
      }),
    ]);
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "runtime.sessionsChanged", params: {} }));
    await waitFor(() => expect(sessions.list).toHaveLength(3));
    await sessions.attentionTarget();

    const statuses = resolveSidebarStatuses(sessions.list, {});
    expect(statuses["old-sent"]).toBe("running");
    expect(statuses["artifact-wake"]).toBe("running");
    expect(statuses["dispatched-only-core"]).toBe("running");
    expect(resume).not.toHaveBeenCalled();
    expect(onSessionEvent).not.toHaveBeenCalled();
    client.close();
  });

  it("派发会话 clientOpen: true 时手机后台跟踪它，和普通会话一样接收事件", async () => {
    const [transport, server] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-client-open" });
    const fake = makeFakeRpcSession("dispatched-opened", (listener) => {
      listener({
        type: "turn.started",
        sessionId: "dispatched-opened",
        seq: 1,
        turnId: "t1",
        time: new Date(NOW).toISOString(),
        payload: { turnIndex: 1 },
      });
    });

    const resume = vi.spyOn(client.runtime, "resumeSession").mockResolvedValue({
      session: fake.session,
      opened: {
        sessionId: "dispatched-opened",
        warnings: [],
        lastSeq: 1,
      } as unknown as SessionOpened,
    });
    const list = vi.spyOn(client.runtime, "listSessions").mockResolvedValue([]);
    const onSessionEvent = vi.fn();
    const sessions = new PhoneSessions(vi.fn(), undefined, onSessionEvent);
    await sessions.connected(client);

    list.mockResolvedValue([
      makeSummary("dispatched-opened", NOW, {
        firstText: "电脑已点开的派发会话",
        locked: true,
        openHere: true,
        clientOpen: true,
        status: "running",
        client: { kind: "session", sessionId: "asst-1" },
      }),
    ]);
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "runtime.sessionsChanged", params: {} }));
    await waitFor(() => expect(resume).toHaveBeenCalledWith("dispatched-opened"));
    await sessions.attentionTarget();

    fake.emit({
      type: "turn.completed",
      sessionId: "dispatched-opened",
      seq: 2,
      turnId: "t1",
      time: new Date(NOW + 20_000).toISOString(),
      payload: { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
    });
    expect(onSessionEvent).toHaveBeenCalledWith(
      "dispatched-opened",
      expect.objectContaining({ type: "turn.completed" }),
      true,
      expect.any(Object),
      expect.any(Number),
    );
    client.close();
  });

  it("手机正在只读查看已关闭的派发会话，被重新打开变为 openHere: true（clientOpen: false）时自动升级成实时", async () => {
    const [transport, server] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-upgrade" });
    const fake = makeFakeRpcSession("dispatched-closed");

    const resume = vi.spyOn(client.runtime, "resumeSession").mockResolvedValue({
      session: fake.session,
      opened: {
        sessionId: "dispatched-closed",
        warnings: [],
        lastSeq: 1,
      } as unknown as SessionOpened,
    });
    const observe = vi
      .spyOn(client.runtime, "observeSession")
      .mockImplementation(async (input, observer) => {
        observer.onEvent(makeUserEvent(input.sessionId, 1, "上次的任务"));
        return {
          sessionId: input.sessionId,
          lastSeq: 1,
          cwd: WS,
          workspaceRoot: WS,
          openHere: false,
          tailIgnored: false,
        };
      });
    const list = vi.spyOn(client.runtime, "listSessions").mockResolvedValue([
      makeSummary("dispatched-closed", NOW - 10_000, {
        firstText: "已关闭派发会话",
        locked: false,
        openHere: false,
        clientOpen: false,
        client: { kind: "session", sessionId: "asst-1" },
      }),
    ]);

    const sessions = new PhoneSessions(vi.fn());
    await sessions.connected(client);
    const entry = await sessions.open("dispatched-closed");
    expect(observe).toHaveBeenCalledTimes(1);
    expect(entry.observed).toBe(true);
    expect(resume).not.toHaveBeenCalled();

    // 被 Core 再次唤醒（例如 session_send），openHere 变为 true 但 clientOpen 仍为 false
    list.mockResolvedValue([
      makeSummary("dispatched-closed", NOW, {
        firstText: "已关闭派发会话",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
        client: { kind: "session", sessionId: "asst-1" },
      }),
    ]);
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "runtime.sessionsChanged", params: {} }));
    await waitFor(() => expect(entry.observed).toBe(false));
    expect(resume).toHaveBeenCalledWith("dispatched-closed");
    client.close();
  });

  it("手机点开运行中的派发会话（openHere: true, clientOpen: false）：先只读观察再升级实时，收到增量并能处理确认与提问，历史会话保持只读", async () => {
    const [transport, server] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-live-dispatch" });
    const fake = makeFakeRpcSession("dispatched-live");

    const callOrder: string[] = [];
    const resume = vi.spyOn(client.runtime, "resumeSession").mockImplementation(async (id) => {
      callOrder.push(`resume:${id}`);
      return {
        session: fake.session,
        opened: { sessionId: id, warnings: [], lastSeq: 1 } as unknown as SessionOpened,
      };
    });
    const observe = vi
      .spyOn(client.runtime, "observeSession")
      .mockImplementation(async (input, observer) => {
        callOrder.push(`observe:${input.sessionId}`);
        observer.onEvent(makeUserEvent(input.sessionId, 1, "任务内容"));
        return {
          sessionId: input.sessionId,
          lastSeq: 1,
          cwd: WS,
          workspaceRoot: WS,
          openHere: input.sessionId === "dispatched-live",
          tailIgnored: false,
        };
      });
    const list = vi
      .spyOn(client.runtime, "listSessions")
      .mockResolvedValue([
        makeSummary("hist-1", NOW - 10_000, { openHere: false, clientOpen: false, locked: false }),
      ]);
    const onSessionEvent = vi.fn();
    const sessions = new PhoneSessions(vi.fn(), undefined, onSessionEvent);
    await sessions.connected(client);

    list.mockResolvedValue([
      makeSummary("dispatched-live", NOW, {
        firstText: "派发实时任务",
        locked: true,
        openHere: true,
        clientOpen: false,
        status: "running",
        runningSince: new Date(NOW - 5_000).toISOString(),
        client: { kind: "session", sessionId: "asst-1" },
      }),
      makeSummary("hist-1", NOW - 10_000, { openHere: false, clientOpen: false, locked: false }),
    ]);
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "runtime.sessionsChanged", params: {} }));
    await waitFor(() =>
      expect(sessions.list.some((item) => item.id === "dispatched-live")).toBe(true),
    );
    await sessions.attentionTarget();
    expect(resume).not.toHaveBeenCalled();
    expect(onSessionEvent).not.toHaveBeenCalled();

    // 点开历史关闭会话：保持只读观察
    const histEntry = await sessions.open("hist-1");
    expect(histEntry.observed).toBe(true);
    expect(observe).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();

    // 点开运行中的派发会话：先 observe 再自动升级为 live，能收实时增量、批准确认、回答提问
    const liveEntry = await sessions.open("dispatched-live");
    await waitFor(() => expect(liveEntry.observed).toBe(false));
    expect(callOrder.slice(-2)).toEqual(["observe:dispatched-live", "resume:dispatched-live"]);

    fake.emit({
      type: "message.assistant.delta",
      sessionId: "dispatched-live",
      runId: "r1",
      eseq: 1,
      afterSeq: 1,
      time: new Date(NOW).toISOString(),
      payload: { messageId: "m1", kind: "text", delta: "实时流片段" },
    });
    expect(liveEntry.view.live.assistants[0]?.text).toBe("实时流片段");

    await liveEntry.session.respondPermission("perm-1", { decision: "allow" });
    await liveEntry.session.respondQuestion("q-1", { answers: [{ selected: ["是"] }] });
    expect(fake.respondPermission).toHaveBeenCalledWith("perm-1", { decision: "allow" });
    expect(fake.respondQuestion).toHaveBeenCalledWith("q-1", {
      answers: [{ selected: ["是"] }],
    });
    client.close();
  });

  it("旧后台缺少 clientOpen 字段时依次退回 openHere 与 locked，行为与改动前一致", async () => {
    const [transport] = createMemoryTransportPair();
    const client = createRpcClient(transport, { clientName: "phone-legacy" });
    const fakeHere = makeFakeRpcSession("legacy-open-here");
    const fakeLocked = makeFakeRpcSession("legacy-locked");

    const resume = vi.spyOn(client.runtime, "resumeSession").mockImplementation(async (id) => {
      const target = id === "legacy-open-here" ? fakeHere : fakeLocked;
      return {
        session: target.session,
        opened: { sessionId: id, warnings: [], lastSeq: 0 } as unknown as SessionOpened,
      };
    });
    const observe = vi.spyOn(client.runtime, "observeSession").mockResolvedValue({
      sessionId: "legacy-closed",
      lastSeq: 0,
      cwd: WS,
      workspaceRoot: WS,
      openHere: false,
      tailIgnored: false,
    });
    vi.spyOn(client.runtime, "listSessions").mockResolvedValue([
      makeSummary("legacy-open-here", NOW, {
        openHere: true,
        locked: true,
        client: { kind: "session", sessionId: "asst-1" },
      }),
      makeSummary("legacy-locked", NOW - 1000, { locked: true }),
      makeSummary("legacy-closed", NOW - 2000, { openHere: false, locked: false }),
    ]);

    const sessions = new PhoneSessions(vi.fn());
    await sessions.connected(client);
    await sessions.attentionTarget();
    // 后台跟踪：缺 clientOpen 时回退 openHere（含派发会话）与 locked
    expect(resume.mock.calls.map(([id]) => id)).toEqual(["legacy-open-here", "legacy-locked"]);

    // 点开 openHere: false 且无 clientOpen 的会话：走只读观察
    const closedEntry = await sessions.open("legacy-closed");
    expect(closedEntry.observed).toBe(true);
    expect(observe).toHaveBeenCalledTimes(1);
    client.close();
  });
});
