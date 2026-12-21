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
    assistant: { name: "小夜", turnOrigin },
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
  ["用户完成", done(61), "done"],
] as const)("助理%s 用名称，系统通知不引用内置指令", (_, event, kind) => {
  const { emit, showNotification } = assistant(kind === "done" ? "user" : "schedule");
  emit(event);
  expect(showNotification).toHaveBeenCalledWith(expect.objectContaining({ kind, title: "小夜" }));
  expect(JSON.stringify(showNotification.mock.calls)).not.toContain("Prepare today's briefing");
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
