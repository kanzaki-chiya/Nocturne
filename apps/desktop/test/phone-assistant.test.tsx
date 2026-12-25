import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createMemoryTransportPair,
  createRpcClient,
  type SessionOpened,
} from "@nocturne/rpc/client";
import type { AssistantOverview, RuntimeEvent, UserEntry } from "@nocturne/core/protocol";
import { PhoneApp } from "../src/web/App";
import { memoryStorage } from "../src/web/storage";
import { PhoneSessions } from "../src/web/sessions";
import { phoneProjects, projectSessions } from "../src/web/projects";
import { sessionInputHistory } from "../src/web/SessionHeaderTools";
import type { PhoneObserver, PhonePlatform } from "../src/web/platform";

const instruction = "Prepare today's briefing from available connections.";
const time = new Date(2026, 11, 18, 8).toISOString();
const schedule = {
  kind: "briefing",
  trigger: "schedule",
  taskId: "daily",
  scheduledAt: time,
} as const;
const part = (n: number) => ({ assistantId: "a", part: n, sessionId: `p${n}`, createdAt: time });
const overview = (n: number): AssistantOverview => ({
  id: "a",
  name: "小夜",
  current: part(n),
  awaitingApproval: false,
  started: true,
  dispatched: [],
  memoryCount: 0,
  tasks: [],
  model: "p/m",
  permissionPreset: "smart",
  instructions: "",
  workspaces: [],
});
const summary = (n: number) => ({
  id: n ? `p${n}` : "normal",
  cwd: "Z:/work",
  workspaceRoot: "Z:/work",
  createdAt: time,
  mtimeMs: n + 1,
  model: { provider: "p", model: "m" },
  locked: false,
  ...(n
    ? { assistant: { assistantId: "a", part: n }, firstText: instruction }
    : { firstText: "常规" }),
});
const request = {
  type: "permission.requested",
  sessionId: "p2",
  time,
  seq: 6,
  turnId: "t",
  payload: {
    requestId: "r",
    callId: "c",
    subjects: [{ kind: "shell", target: "pwd" }],
    options: ["allow_once", "allow_session", "allow_always", "deny"],
  },
} as Extract<RuntimeEvent, { type: "permission.requested" }>;
const user = (id: string, seq: number, text: string) =>
  ({
    type: "message.user",
    sessionId: id,
    seq,
    time,
    turnId: "t",
    payload: {
      messageId: String(seq),
      content: [{ type: "text", text }],
      ...(text === instruction ? { schedule, origin: "schedule" } : {}),
    },
  }) as RuntimeEvent;
const clients: ReturnType<typeof createRpcClient>[] = [];
function computer(queued = false, futureReplay = false, active = false) {
  const [transport, server] = createMemoryTransportPair();
  const client = createRpcClient(transport, { clientName: "phone" });
  clients.push(client);
  const api = client.runtime;
  const get = vi.spyOn(api, "getAssistant").mockResolvedValue(overview(2));
  const change = (n: number) => {
    get.mockResolvedValue(overview(n));
    server.send(JSON.stringify({ jsonrpc: "2.0", method: "assistant.changed", params: {} }));
  };
  vi.spyOn(api, "listSessions").mockResolvedValue([
    { ...summary(0), locked: active },
    summary(1),
    summary(2),
  ]);
  vi.spyOn(api, "listAssistantParts").mockResolvedValue([part(1), part(2)]);
  vi.spyOn(api, "observeSession").mockImplementation(async ({ sessionId }, options) => {
    options.onEvent(user(sessionId, 1, "早先的消息") as Parameters<typeof options.onEvent>[0]);
    return {} as Awaited<ReturnType<typeof api.observeSession>>;
  });
  const calls = new Map<string, (e: RuntimeEvent) => void>();
  const closed = vi.fn();
  const submit = vi.fn();
  const respond = vi.fn();
  const unsubscribe = vi.fn();
  const resume = vi.spyOn(api, "resumeSession").mockImplementation(async (id) => {
    const session = client.session(id);
    vi.spyOn(session, "respondPermission").mockImplementation(async (...args) => {
      respond(id, ...args);
    });
    vi.spyOn(session, "submit").mockImplementation(async (input) => {
      submit(id, input);
      calls.get(id)?.(user(id, 4, input.text ?? ""));
      return "done" as const;
    });
    vi.spyOn(session, "close").mockImplementation(async () => {
      closed(id);
    });
    vi.spyOn(session, "turnChanges").mockResolvedValue([]);
    vi.spyOn(session, "pendingInputs").mockResolvedValue({
      paused: false,
      items:
        queued && id === "p2"
          ? [
              {
                id: "q",
                mode: "queue",
                text: instruction,
                attachments: 0,
                schedule,
                createdAt: time,
                paused: false,
              },
            ]
          : [],
    });
    vi.spyOn(session, "subscribe").mockImplementation(async (fn) => {
      calls.set(id, fn);
      if (active && id === "normal")
        fn({
          type: "turn.started",
          seq: 1,
          sessionId: id,
          turnId: "other",
          time,
          payload: { turnIndex: 1 },
        } as RuntimeEvent);
      if (id === "p2") {
        fn(user(id, 1, instruction));
        fn({
          type: "assistant.notified",
          sessionId: id,
          seq: 2,
          time: futureReplay ? new Date(Date.now() + 60000).toISOString() : time,
          payload: { title: "日程", body: "周会" },
        } as RuntimeEvent);
        fn({ ...user(id, 3, "收到"), time: new Date(2026, 11, 19, 8).toISOString() });
      }
      return {
        lastSeq: 3,
        unsubscribe: async () => {
          unsubscribe(id);
        },
      };
    });
    return { session, opened: { warnings: [], lastSeq: 3 } as unknown as SessionOpened };
  });
  return { client, get, change, calls, closed, resume, submit, respond, unsubscribe };
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function phone(c = computer()) {
  const storage = memoryStorage();
  await storage.putHost({ hostId: "h", hostPub: "pub", name: "电脑", pairedAt: 1 });
  const dismiss = vi.fn(),
    event = vi.fn<NonNullable<PhoneObserver["sessionEvent"]>>();
  let notify: ((target: { hostId: string; sessionId: string }) => void) | undefined;
  const platform: PhonePlatform = {
    relay: "page",
    isForeground: () => true,
    dismissNotification: dismiss,
    observer: { sessionEvent: event },
    onNotificationTarget(fn) {
      notify = fn;
      return () => {
        notify = undefined;
      };
    },
    createConnection(options) {
      return {
        state: "online",
        message: "",
        sessionsDir: undefined,
        visibility: vi.fn(),
        stop: vi.fn(),
        start() {
          void options.connected(c.client);
        },
      };
    },
  };
  const { container } = render(<PhoneApp storage={storage} platform={platform} />);
  await waitFor(() => expect(c.client.runtime.listSessions).toHaveBeenCalled());
  return {
    ...c,
    container,
    dismiss,
    event,
    open: (sessionId: string) =>
      act(async () => {
        notify?.({ hostId: "h", sessionId });
      }),
  };
}
it("手机首页仅列助理入口，审批到达才有待确认", async () => {
  const p = await phone();
  expect(
    [...p.container.querySelectorAll(".phone-row b")].slice(0, 3).map((x) => x.textContent),
  ).toEqual(["助理", "定时任务", "组曲"]);
  expect(screen.queryByText("待确认")).toBeNull();
  act(() => p.calls.get("p2")?.(request));
  expect(screen.getByText("待确认").closest("button")?.textContent).toContain("助理");
  expect(p.container.querySelector(".phone-sheet")).toBeNull();
});
it.each(["未创建", "旧电脑"])("%s 不显示助理与遗留段", async (mode) => {
  const c = computer();
  if (mode === "旧电脑") c.get.mockRejectedValue(new Error("Method not found"));
  else c.get.mockResolvedValue(null);
  const p = await phone(c);
  expect(p.get).toHaveBeenCalledOnce();
  expect(screen.queryByText("助理")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("1 个会话")).toBeTruthy();
});
it("项目、会话、计数、最近时间和徽标排除助理", () => {
  const list = [summary(0), summary(2), { ...summary(1), cwd: "Z:/private" }];
  expect(phoneProjects(list, undefined)).toMatchObject([{ count: 1, latest: 1 }]);
  expect(projectSessions(list, "Z:/work", undefined, { p2: "pending" }).map((x) => x.id)).toEqual([
    "normal",
  ]);
});
it("空闲常开，切走普通会话会关闭，连续换段只订阅一次，重连跟随新段", async () => {
  const c = computer(),
    s = new PhoneSessions(vi.fn());
  await s.connected(c.client);
  await s.attentionTarget();
  await s.open("normal");
  s.setSelected(undefined);
  await vi.waitFor(() => expect(s.opened.has("normal")).toBe(false));
  expect([...s.opened.keys()]).toEqual(["p2"]);
  expect(s.observedSessions()).toEqual([{ id: "p2", status: "idle", title: "小夜" }]);
  expect(JSON.stringify(s.observedSessions())).not.toContain(instruction);
  expect(c.closed).toHaveBeenCalledWith("normal");
  c.change(3);
  c.change(3);
  await vi.waitFor(() => expect(s.opened.has("p3")).toBe(true));
  expect(c.closed).toHaveBeenCalledWith("p2");
  expect(c.unsubscribe.mock.calls.filter(([id]) => id === "p2")).toHaveLength(1);
  expect(c.resume.mock.calls.map(([id]) => id)).toEqual(["p2", "normal", "p3"]);
  s.disconnected();
  const next = computer();
  next.get.mockResolvedValue(overview(4));
  await s.connected(next.client);
  await s.attentionTarget();
  expect([...s.opened.keys()]).toEqual(["p4"]);
  expect(next.resume).toHaveBeenCalledOnce();
  s.disconnected();
  const again = computer();
  again.get.mockResolvedValue(overview(4));
  await s.connected(again.client);
  await s.attentionTarget();
  expect(again.resume.mock.calls.map(([id]) => id)).toEqual(["p4"]);
  expect([...s.opened.keys()]).toEqual(["p4"]);
});
it("切换电脑丢弃旧连接迟到的概览", async () => {
  const s = new PhoneSessions(vi.fn()),
    c = computer(),
    next = computer();
  let resolve!: (v: AssistantOverview) => void;
  c.get.mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const connecting = s.connected(c.client);
  s.clear();
  next.get.mockResolvedValue(overview(5));
  await s.connected(next.client);
  resolve(overview(2));
  await connecting;
  await s.attentionTarget();
  expect([...s.opened.keys()]).toEqual(["p5"]);
  expect(c.resume).not.toHaveBeenCalled();
});
it("助理聊天隐藏触发、保留通知和跨日分隔，隐藏待发简报，输入框历史不泄露", async () => {
  const p = await phone(computer(true));
  await p.open("p2");
  expect(p.container.querySelector(".conversation-virtual-list")?.textContent).toMatch(
    /日程\s*周会.*收到/s,
  );
  expect(p.container.querySelector(".assistant-record")).toBeNull();
  expect(p.container.querySelector(".assistant-chat")).toBeTruthy();
  expect(p.container.querySelector(".assistant-face svg")).toBeTruthy();
  expect(p.container.querySelector(".assistant-name")?.tagName).toBe("SPAN");
  expect(p.container.querySelector(".conversation-virtual-list")?.textContent).not.toContain(
    "每日简报 ·",
  );
  expect(p.container.querySelector(".pi-row,.todo-panel")).toBeNull();
  expect(p.container.textContent).not.toContain("每日简报 · 08:00");
  expect(p.container.innerHTML).not.toContain(instruction);
  expect(
    p.container.querySelector(
      '.phone-header-tools button,[aria-label="切换模型"],[aria-label="切换思考档位"],[aria-label="切换权限预设"],[aria-label*="分叉"]',
    ),
  ).toBeNull();
  const input = screen.getByPlaceholderText("输入消息") as HTMLTextAreaElement;
  fireEvent.keyDown(input, { key: "ArrowUp" });
  input.setSelectionRange(0, 0);
  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(input.value).toBe("收到");
  fireEvent.change(input, { target: { value: "草稿" } });
  p.change(3);
  await waitFor(() => expect(p.calls.has("p3")).toBe(true));
  expect((screen.getByPlaceholderText("输入消息") as HTMLTextAreaElement).value).toBe("草稿");
});
it("输入历史排除定时输入，保留普通输入", () => {
  const entry: UserEntry = {
    kind: "user",
    seq: 1,
    turnId: "t",
    key: "u",
    content: [{ type: "text", text: instruction }],
    schedule,
  };
  expect(
    sessionInputHistory([
      entry,
      { ...entry, schedule: undefined, content: [{ type: "text", text: "普通输入" }] },
    ]),
  ).toEqual(["普通输入"]);
});
it("普通会话与侧边栏不出现助理确认，安卓入口直达助理并撤通知，在看状态只随助理页", async () => {
  const p = await phone();
  await p.open("normal");
  expect(p.calls.has("p2")).toBe(true);
  act(() => p.calls.get("p2")?.(request));
  expect(p.event.mock.lastCall?.[5]).toBe(false);
  expect(p.container.querySelector(".phone-sheet")).toBeNull();
  fireEvent.click(screen.getByLabelText("侧边栏"));
  expect(p.container.innerHTML).not.toContain(instruction);
  const push = vi.spyOn(history, "pushState");
  await p.open("p2");
  expect(push.mock.calls.map(([state]) => state.kind)).toEqual(["assistant"]);
  expect(p.dismiss).toHaveBeenCalledWith("h", "p2");
  expect(screen.queryByLabelText("权限面板")).toBeNull();
  expect(screen.getByLabelText("权限确认").closest(".conversation-scroll")).not.toBeNull();
  expect(screen.queryByText("始终允许")).toBeNull();
  expect(p.container.querySelector("h1")?.textContent).toBe("小夜");
  act(() => p.calls.get("p2")?.({ ...request, seq: 7 }));
  expect(p.event.mock.lastCall?.[5]).toBe(true);
  expect(p.event.mock.lastCall?.[4]).toMatchObject({
    assistant: { name: "小夜", turnOrigin: "schedule" },
  });
  expect(JSON.stringify(p.event.mock.lastCall?.[4])).not.toContain(instruction);
  await act(async () => {
    fireEvent.click(screen.getByText("允许"));
  });
  expect(p.respond).toHaveBeenCalledWith("p2", "r", expect.objectContaining({ decision: "allow" }));
});
it("电脑时钟快时，助理打开前的通知仍是回放，订阅后的才实时", async () => {
  const p = await phone(computer(false, true));
  const replay = p.event.mock.calls.find((args) => args[2].type === "assistant.notified");
  expect(replay?.[3]).toBe(false);
  const record = replay?.[2];
  if (record?.type !== "assistant.notified") throw new Error("缺少回放记录");
  act(() => p.calls.get("p2")?.({ ...record, seq: 4 }));
  expect(p.event.mock.lastCall?.[3]).toBe(true);
});
it("助理开场不进手机消息流，隐藏触发行并显示用户消息", async () => {
  const p = await phone();
  await p.open("p2");
  const hidden = user("p2", 4, "内部开场正文");
  if (hidden.type !== "message.user") throw new Error("缺少输入");
  act(() => {
    p.calls.get("p2")?.({
      ...hidden,
      payload: { ...hidden.payload, opening: true, origin: "schedule" },
    });
    p.calls.get("p2")?.(user("p2", 5, "下一条可见"));
  });
  expect(await screen.findByText("下一条可见")).toBeTruthy();
  expect(p.container.textContent).not.toContain("内部开场正文");
  expect(p.container.textContent).not.toContain("每日简报 · 08:00");
});
it("助理 /review 在当前段按原文发送", async () => {
  const p = await phone();
  await p.open("p2");
  fireEvent.change(screen.getByPlaceholderText("输入消息"), { target: { value: "/review src" } });
  await act(async () => {
    fireEvent.click(screen.getByLabelText("发送"));
  });
  expect(p.submit).toHaveBeenCalledWith("p2", expect.objectContaining({ text: "/review src" }));
});
it("首页打开失败后重试，在当前段发送并显示消息", async () => {
  const c = computer();
  c.resume.mockRejectedValueOnce(new Error("模型不可用"));
  const p = await phone(c);
  fireEvent.click(screen.getByText("助理"));
  expect(screen.getByRole("alert").textContent).toBe("模型不可用");
  fireEvent.click(screen.getByText("重试"));
  const input = await screen.findByPlaceholderText("输入消息");
  fireEvent.change(input, { target: { value: "新消息" } });
  await act(async () => {
    fireEvent.click(screen.getByLabelText("发送"));
  });
  expect(p.submit).toHaveBeenCalledWith("p2", expect.objectContaining({ text: "新消息" }));
  expect(screen.getByText("新消息")).toBeTruthy();
});
it("安卓点已归档旧段只读定位，清两段通知并返回首页", async () => {
  const c = computer();
  vi.mocked(c.client.runtime.listSessions).mockResolvedValue([summary(0), summary(2)]);
  const p = await phone(c);
  await p.open("p1");
  expect(history.state.kind).toBe("assistant");
  expect(p.container.querySelector('[data-part="p1"]')?.textContent).toContain("早先的消息");
  expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  expect(p.dismiss).toHaveBeenCalledWith("h", "p1");
  expect(p.dismiss).toHaveBeenCalledWith("h", "p2");
  history.back();
  await screen.findByText("定时任务");
  expect(history.state.kind).toBe("home");
});
it("Web Push 直达助理，返回首页", async () => {
  history.replaceState(null, "", "/?attention");
  const push = vi.spyOn(history, "pushState");
  const p = await phone();
  await screen.findByRole("heading", { name: "小夜" });
  expect(push.mock.calls.map(([state]) => state.kind)).toEqual(["assistant"]);
  expect(p.container.querySelector("h1")?.textContent).toBe("小夜");
  history.back();
  await screen.findByText("定时任务");
  expect(history.state.kind).toBe("home");
});
it("定时任务历史打开只读旧段，返回定时任务", async () => {
  const c = computer(),
    api = c.client.runtime;
  vi.spyOn(api, "listSchedules").mockResolvedValue({
    scheduler: { running: true },
    warnings: [],
    tasks: [
      {
        id: "daily",
        name: "日程简报",
        prompt: "",
        workspace: null,
        model: "p/m",
        permissionPreset: "smart",
        maxDurationMinutes: 60,
        createdAt: time,
        schedule: { type: "daily", time: "08:00" },
        enabled: true,
        running: false,
        stats: { last7Days: { runs: 1, skipped: 0 } },
        target: { assistantId: "a" },
        kind: "briefing",
      },
    ],
  });
  vi.spyOn(api, "scheduleHistory").mockResolvedValue([
    {
      id: "h1",
      taskId: "daily",
      scheduledAt: time,
      trigger: "schedule",
      result: "done",
      sessionId: "p1",
    },
  ]);
  const p = await phone(c);
  const push = vi.spyOn(history, "pushState");
  fireEvent.click(screen.getByText("定时任务"));
  fireEvent.click(await screen.findByText("日程简报"));
  expect(screen.queryByText("立即运行")).toBeNull();
  fireEvent.click(await screen.findByText("历史"));
  const open = await screen.findByText("打开会话 →");
  await act(async () => {
    fireEvent.click(open);
  });
  expect(push.mock.calls.map(([state]) => state.kind)).toEqual(["schedules", "assistant"]);
  expect(p.container.querySelector('[data-part="p1"]')?.textContent).toContain("早先的消息");
  expect(c.resume).not.toHaveBeenCalledWith("p1");
  history.back();
  await screen.findByText("日程简报");
  expect(history.state.kind).toBe("schedules");
});
it("短段触屏下拉追加旧段，按原段坐标校正，旧段无修改操作", async () => {
  const p = await phone();
  await p.open("p2");
  const stream = screen.getByRole("region", { name: "会话消息" });
  const current = p.container.querySelector<HTMLElement>('[data-part="p2"]');
  expect(current).toBeTruthy();
  if (!current) throw new Error("缺少当前段");
  vi.spyOn(current, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, p.container.querySelector(".assistant-part") ? 240 : 0, 390, 300),
  );
  Object.defineProperty(stream, "scrollHeight", { get: () => 540 });
  fireEvent.touchStart(stream, { touches: [{ clientY: 20 }] });
  fireEvent.touchMove(stream, { touches: [{ clientY: 70 }] });
  await screen.findByText("早先的消息");
  expect(stream.scrollTop).toBe(240);
  expect(
    p.container.querySelector(
      '.assistant-part [aria-label*="编辑"],.assistant-part [aria-label*="回退"],.assistant-part [aria-label*="分叉"]',
    ),
  ).toBeNull();
});
it("形象按文件名合并请求，失败不重试，换电脑不复用", async () => {
  const store = new PhoneSessions(vi.fn());
  const a = computer();
  store.client = a.client;
  const read = vi
    .spyOn(a.client.runtime, "readAssistantImage")
    .mockResolvedValue({ mimeType: "image/png", data: "AA==" });
  const image = () => store.avatarImage("a", "same.png");
  expect(await Promise.all([image(), image()])).toEqual([
    "data:image/png;base64,AA==",
    "data:image/png;base64,AA==",
  ]);
  expect(read).toHaveBeenCalledOnce();
  store.clear();
  const b = computer();
  store.client = b.client;
  const old = vi
    .spyOn(b.client.runtime, "readAssistantImage")
    .mockRejectedValue(new Error("remote_not_allowed"));
  expect(await image()).toBeUndefined();
  expect(await image()).toBeUndefined();
  expect(old).toHaveBeenCalledOnce();
});
it("手机收到会话链接，打开后返回原位置", async () => {
  const p = await phone();
  await p.open("p2");
  act(() =>
    p.calls.get("p2")?.({
      type: "message.assistant",
      turnId: "t",
      sessionId: "p2",
      seq: 5,
      time,
      payload: {
        messageId: "m",
        model: { provider: "p", model: "m" },
        content: [
          { type: "text", text: "[查看](nocturne://session/normal)" },
          { type: "reasoning", text: "隐藏思考" },
        ],
        toolCalls: [],
        finishReason: "stop",
      },
    } as RuntimeEvent),
  );
  await screen.findByText("常规");
  expect(p.container.textContent).not.toContain("隐藏思考");
  const stream = screen.getByRole("region", { name: "会话消息" });
  Object.defineProperties(stream, { scrollHeight: { value: 1200 }, clientHeight: { value: 820 } });
  stream.scrollTop = 71;
  fireEvent.wheel(stream, { deltaY: -50 });
  fireEvent.scroll(stream);
  fireEvent.click(await screen.findByText("常规"));
  await screen.findByLabelText("侧边栏");
  history.back();
  await waitFor(() => expect(history.state.kind).toBe("assistant"));
  expect(screen.getByRole("region", { name: "会话消息" })).toBe(stream);
  expect(stream.scrollTop).toBe(71);
});
it("手机工具运行、嵌套调用失败及无回复结束均不显示操作行", async () => {
  const p = await phone(computer(false, false, true));
  await p.open("p2");
  const emit = (type: string, seq: number, payload: object) =>
    p.calls.get("p2")?.({ type, seq, sessionId: "p2", turnId: "t", time, payload } as RuntimeEvent);
  const quiet = () => {
    expect(p.container.querySelector(".tool,.chat-process,.chat-tail")).toBeNull();
    expect(p.container.textContent).not.toContain("隐藏的子命令");
  };
  act(() => {
    emit("turn.started", 4, { turnIndex: 1 });
    emit("tool.started", 5, {
      name: "execute",
      callId: "code",
      input: { code: "run()" },
      subjects: [],
      permission: { action: "allow", source: "user" },
    });
    emit("tool.started", 6, {
      name: "shell",
      callId: "sub",
      parentCallId: "code",
      input: { command: "隐藏的子命令" },
      subjects: [],
      permission: { action: "allow", source: "user" },
    });
  });
  await waitFor(() => expect(p.container.querySelector(".assistant-replying")).toBeTruthy());
  quiet();
  act(() => {
    emit("tool.completed", 7, {
      name: "shell",
      callId: "sub",
      status: "error",
      error: { code: "failed", message: "隐藏的子命令" },
    });
    emit("tool.completed", 8, { name: "execute", callId: "code", status: "ok" });
    emit("turn.completed", 9, { reason: "done", usage: { inputTokens: 10, outputTokens: 1 } });
  });
  await waitFor(() => expect(p.container.querySelector(".assistant-replying")).toBeNull());
  quiet();
});
it("手机等待回复时显示气泡，未导航的目标会话实时变为待确认", async () => {
  const p = await phone(computer(false, false, true));
  await p.open("p2");
  const emit = (type: string, seq: number, payload: object) =>
    p.calls.get("p2")?.({ type, seq, sessionId: "p2", turnId: "t", time, payload } as RuntimeEvent);
  act(() => emit("turn.started", 4, { turnIndex: 1 }));
  await waitFor(() =>
    expect(p.container.querySelector(".assistant-replying")?.textContent).toBe("正在回复…"),
  );
  act(() => {
    emit("tool.started", 5, {
      callId: "send",
      name: "session_send",
      input: { sessionId: "normal", prompt: "继续" },
      subjects: [],
      permission: { action: "allow", source: "user" },
    });
    emit("tool.completed", 6, {
      callId: "send",
      name: "session_send",
      status: "ok",
      output: { sessionId: "normal" },
    });
  });
  const row = () => p.container.querySelector(".assistant-session")?.textContent;
  await waitFor(() => expect(row()).toContain("运行中"));
  act(() => p.calls.get("normal")?.({ ...request, sessionId: "normal", turnId: "other", seq: 2 }));
  await waitFor(() => expect(row()).toContain("待确认"));
  expect(history.state.kind).toBe("assistant");
});
it.each([false, true])("手机加载上传图片或用默认形象，拒绝读取=%s", async (fail) => {
  const c = computer();
  c.get.mockResolvedValue({
    ...overview(2),
    avatar: { figure: "image", image: "0123456789abcdef.png" },
  });
  const get = vi.spyOn(c.client.runtime, "readAssistantImage");
  if (fail) get.mockRejectedValue(new Error("remote_not_allowed"));
  else get.mockResolvedValue({ mimeType: "image/png", data: "AA==" });
  const p = await phone(c);
  await p.open("p2");
  await waitFor(() => expect(get).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(
      p.container.querySelector(fail ? ".assistant-face svg" : ".assistant-face img"),
    ).toBeTruthy(),
  );
  expect(screen.queryByRole("alert")).toBeNull();
});
