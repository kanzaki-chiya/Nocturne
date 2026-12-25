import type { NotifyAssistant } from "../../desktop/src/notify";
import { beforeEach, expect, it, vi } from "vitest";
import type { RuntimeEvent } from "@nocturne/core/protocol";
import { NOTIFY_DEFAULTS } from "../../desktop/src/notify";
import { shellHost } from "../src/host";
import { LocalNotifications, readNotifyPrefs, saveNotifyPrefs } from "../src/notifications";

beforeEach(() => localStorage.clear());

const start = Date.parse("2026-10-16T00:00:00Z");
function done(seconds: number, recovered = false): RuntimeEvent {
  return {
    type: "turn.completed",
    sessionId: "s",
    seq: 3,
    time: new Date(start + seconds * 1000).toISOString(),
    payload: {
      reason: "done",
      steps: 3,
      usage: { inputTokens: 1, outputTokens: 2 },
      ...(recovered ? { recovered: true } : {}),
    },
  };
}

it("默认本地偏好与独立持久化，不读桌面 settings", () => {
  expect(readNotifyPrefs()).toEqual(NOTIFY_DEFAULTS);
  saveNotifyPrefs({ ...NOTIFY_DEFAULTS, done: false, doneAfterSeconds: 180 });
  expect(readNotifyPrefs()).toMatchObject({ done: false, doneAfterSeconds: 180 });
  localStorage.setItem(
    "nocturne.android.notifications.v1",
    '{"attention":"no","doneAfterSeconds":-5}',
  );
  expect(readNotifyPrefs()).toMatchObject({ attention: true, doneAfterSeconds: 60 });
});

it("仅实时、没在看且达到阈值通知；重放/恢复/用户查看不发，并按电脑会话撤回", () => {
  const showNotification = vi.fn(() => Promise.resolve());
  const dismissNotification = vi.fn(() => Promise.resolve());
  const local = new LocalNotifications({ ...shellHost, showNotification, dismissNotification });
  const emit = (event: RuntimeEvent, live: boolean, watching: boolean) =>
    local.event("computer", "s", event, live, { title: "项目" }, watching, start);
  emit(done(59), true, false);
  emit(done(60), false, false);
  emit(done(60), true, true);
  emit(done(60, true), true, false);
  expect(showNotification).not.toHaveBeenCalled();
  emit(done(60), true, false);
  expect(showNotification).toHaveBeenCalledWith({
    hostId: "computer",
    sessionId: "s",
    kind: "done",
    title: "项目",
    body: "已完成，用时 1 分钟，3 步",
  });
  local.dismiss("computer", "s");
  expect(dismissNotification).toHaveBeenCalledWith("computer", "s");
});

const notified = {
  type: "assistant.notified",
  sessionId: "s",
  seq: 4,
  time: new Date(start).toISOString(),
  payload: { title: "日程", body: "周会" },
} as RuntimeEvent;
const permission = {
  type: "permission.requested",
  payload: { subjects: [{ kind: "shell", target: "pwd" }] },
} as RuntimeEvent;
const forwarded = {
  type: "subagent.permissions",
  eseq: 2,
  payload: {
    pending: [
      { childSessionId: "child", requestId: "r", subjects: [{ kind: "shell", target: "pwd" }] },
    ],
  },
} as RuntimeEvent;
const question = {
  type: "question.requested",
  eseq: 1,
  payload: { questions: [{ question: "几点？" }] },
} as RuntimeEvent;
const failed = {
  ...done(61),
  payload: { reason: "error", error: { message: "失败", code: "error" } },
} as RuntimeEvent;
function assistant(turnOrigin: "schedule" | "user" = "schedule") {
  const showNotification = vi.fn(() => Promise.resolve());
  const local = new LocalNotifications({ ...shellHost, showNotification });
  const meta = {
    firstText: "Prepare today's briefing from available connections.",
    assistant: {
      name: "小夜",
      turnOrigin,
      view: () => ({ entries: [{ kind: "assistant", text: "**周报**已整理", turnId: "t" }] }),
    } as unknown as NotifyAssistant,
  };
  return {
    local,
    showNotification,
    emit: (event: RuntimeEvent, live = true, watching = false) =>
      local.event("host", "s", event, live, meta, watching, start),
  };
}
it("实时已通知仅受总开关控制，使用事件标题与正文", () => {
  const { emit, local, showNotification } = assistant();
  local.prefs = { ...local.prefs, attention: false, error: false, done: false };
  emit(notified);
  expect(showNotification).toHaveBeenCalledWith({
    hostId: "host",
    sessionId: "s",
    kind: "assistant",
    title: "日程",
    body: "周会",
  });
  local.prefs = { ...local.prefs, enabled: false };
  emit(notified);
  expect(showNotification).toHaveBeenCalledOnce();
});
it.each([
  ["确认", permission, "attention"],
  ["提问", question, "attention"],
  ["子代理转发", forwarded, "attention"],
  ["定时出错", failed, "error"],
  ["用户完成", { ...done(61), turnId: "t" }, "done"],
] as const)("助理%s 用名称，系统通知不引用内置指令", (_, event, kind) => {
  const { emit, showNotification } = assistant(kind === "done" ? "user" : "schedule");
  emit(event);
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ kind, title: "小夜" }));
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain("Prepare today's briefing");
  if (kind === "done")
    expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ body: "周报已整理" }));
  if (event === forwarded) {
    emit(forwarded);
    expect(showNotification).toHaveBeenCalledOnce();
  }
});
it("定时完成、在看、回放、重连快照均静默", () => {
  const { emit, showNotification } = assistant();
  emit(done(61));
  for (const e of [permission, forwarded, question, notified, failed]) {
    emit(e, false);
    emit(e, true, true);
  }
  emit(forwarded);
  expect(showNotification).not.toHaveBeenCalled();
});
it.each([
  "短轮次",
  "定时",
  "重复提醒",
  "正在看目标",
  "正在看助理",
  "确认已处理",
  "提醒工具",
  "关闭完成",
  "关闭出错",
  "关闭确认",
  "多条",
  "正文为空",
  "等待确认",
  "目标失败",
  "通知工具未成功",
] as const)("助理回报 %s", (mode) => {
  const attention = mode === "确认已处理" || mode === "关闭确认" || mode === "等待确认";
  const error = mode === "关闭出错" || mode === "目标失败";
  const report = {
    kind: "user",
    turnId: "a",
    content: [{ type: "text", text: '<session-report title="分页">结果</session-report>' }],
    sessionReport: {
      kind: attention ? "permission" : "final",
      targetSessionId: "s1",
      status: attention ? "waiting_for_permission" : error ? "error" : "idle",
    },
  };
  const assistant = {
    name: "助理",
    turnOrigin: mode === "定时" ? "schedule" : "user",
    view: () => ({
      entries: [
        report,
        ...(mode === "多条"
          ? [{ ...report, sessionReport: { ...report.sessionReport, targetSessionId: "s2" } }]
          : []),
        ...(mode === "通知工具未成功"
          ? [{ kind: "tool", name: "notify_user", turnId: "a", status: "error" }]
          : []),
        {
          kind: "assistant",
          turnId: "a",
          text: mode === "正文为空" ? "" : "**修复** [分页](nocturne://session/s1)",
        },
      ],
      assistantRecords: mode === "提醒工具" ? [{ type: "assistant.notified", turnId: "a" }] : [],
    }),
    target: (id: string) => ({
      watching: mode === "正在看目标" || (mode === "多条" && id === "s1"),
      pending: mode !== "确认已处理",
    }),
  } as unknown as NotifyAssistant;
  const prefs = {
    ...NOTIFY_DEFAULTS,
    done: mode !== "关闭完成",
    attention: mode !== "关闭确认",
    error: mode !== "关闭出错",
  };
  const event = {
    ...done(mode === "短轮次" ? 1 : 90),
    sessionId: "a",
    turnId: "a",
  } as RuntimeEvent;
  const showNotification = vi.fn<typeof shellHost.showNotification>(() => Promise.resolve());
  const local = new LocalNotifications({ ...shellHost, showNotification });
  local.prefs = prefs;
  if (mode === "重复提醒") {
    local.event("pc", "s1", { ...done(62), sessionId: "s1" }, true, {}, false, start);
    showNotification.mockClear();
  }
  local.event("pc", "a", event, true, { assistant }, mode === "正在看助理", start);
  expect(showNotification.mock.calls.length).toBe(
    ["短轮次", "定时", "多条", "正文为空", "等待确认", "目标失败"].includes(mode) ? 1 : 0,
  );
  const result = showNotification.mock.calls.at(0)?.[0];
  if (["短轮次", "定时", "多条", "正文为空", "等待确认", "目标失败"].includes(mode))
    expect(result).toMatchObject({
      kind: attention ? "attention" : error ? "error" : "done",
      title: "助理",
      body: mode === "正文为空" ? "分页 已完成" : "修复 分页",
    });
  else expect(result).toBeFalsy();
});

it("发消息的设备不看阈值；别的设备发来的完成只走远程推送", () => {
  const showNotification = vi.fn<typeof shellHost.showNotification>(() => Promise.resolve());
  const local = new LocalNotifications({ ...shellHost, showNotification });
  const view = (() => ({
    entries: [{ kind: "assistant", turnId: "a", text: "好了" }],
  })) as unknown as NonNullable<NotifyAssistant["view"]>;
  const event = { ...done(1), sessionId: "a", turnId: "a" } as RuntimeEvent;
  local.event(
    "pc",
    "a",
    event,
    true,
    { assistant: { name: "小夜", turnOrigin: "user", view, sentByThisDevice: true } },
    false,
    start,
  );
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ body: "好了" }));
  showNotification.mockClear();
  local.event(
    "pc",
    "a",
    event,
    true,
    { assistant: { name: "小夜", turnOrigin: "user", view, sentByOtherDevice: true } },
    false,
    start,
  );
  expect(showNotification).not.toHaveBeenCalled();
});
