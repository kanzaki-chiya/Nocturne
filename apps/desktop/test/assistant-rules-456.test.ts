import { describe, expect, it } from "vitest";
import type { DurableEvent, ViewEntry } from "@nocturne/core/protocol";
import { buildTimeline, notificationBubbleText } from "../src/assistant-ui";
import { planChat } from "../src/assistant-turns";
import { buildVirtualOffsets, estimateEntryHeight } from "../src/virtual-stream";
import {
  forgetSessionSends,
  rememberSentKeys,
  sentByOtherDevice,
  sentByThisDevice,
} from "../src/local-sends";
import { decideNotification, NOTIFY_DEFAULTS, type NotifyAssistant } from "../src/notify";

const user = (seq: number, fields: Partial<Extract<ViewEntry, { kind: "user" }>> = {}): ViewEntry =>
  ({
    kind: "user",
    key: "u:" + String(seq),
    seq,
    turnId: "t" + String(seq),
    content: [{ type: "text", text: "hi" }],
    ...fields,
  }) as unknown as ViewEntry;
const assistant = (seq: number, text: string, turnId = "t1", extra = {}): ViewEntry =>
  ({
    kind: "assistant",
    key: "a:" + String(seq),
    seq,
    turnId,
    messageId: "m" + String(seq),
    text,
    reasoning: "",
    toolCalls: [],
    finishReason: "stop",
    ...extra,
  }) as unknown as ViewEntry;
const notified = (seq: number, turnId?: string): DurableEvent =>
  ({
    type: "assistant.notified",
    sessionId: "s1",
    seq,
    time: new Date(2026, 11, 18, 8, seq).toISOString(),
    ...(turnId ? { turnId } : {}),
    payload: { title: "提醒", body: "交周报" },
  }) as DurableEvent;

describe("改动四：虚拟列表与画不出来的条目", () => {
  it("空回复估算与实测都为 0，有内容的条目实测 0 不再回退估算", () => {
    const empty = assistant(1, "  ");
    const full = assistant(2, "有内容");
    const entries = [empty, full];
    const keys = entries.map((e) => e.key);
    expect(estimateEntryHeight(empty)).toBe(0);
    expect(estimateEntryHeight(full)).toBeGreaterThan(0);
    const measured = new Map([
      [empty.key, 80],
      [full.key, 0],
    ]);
    const offsets = buildVirtualOffsets(entries, keys, measured);
    expect(offsets[1]).toBe(0);
    expect(offsets[2]).toBe(0);
    const estimated = buildVirtualOffsets(entries, keys, new Map());
    expect(estimated[1]).toBe(0);
    expect(estimated[2]).toBeGreaterThan(0);
  });

  it("有思考或已中断的回复不算空白", () => {
    expect(estimateEntryHeight(assistant(1, "", "t1", { reasoning: "想想" }))).toBeGreaterThan(0);
    expect(
      estimateEntryHeight(assistant(1, "", "t1", { finishReason: "aborted" })),
    ).toBeGreaterThan(0);
  });

  it("助理聊天隐藏空回复；手机隐藏定时触发消息", () => {
    const empty = assistant(3, "");
    const entry = user(1, {
      schedule: {
        taskId: "x",
        kind: "briefing",
        scheduledAt: "2026-12-18T00:00:00.000Z",
        trigger: "schedule",
      },
    });
    const plan = planChat({ entries: [entry, empty], running: false, hideScheduleTrigger: true });
    expect(plan.hidden.has(empty.key)).toBe(true);
    expect(plan.hidden.has(entry.key)).toBe(true);
    const desktop = planChat({ entries: [entry, empty], running: false });
    expect(desktop.hidden.has(entry.key)).toBe(false);
  });
});

describe("改动五：通知显示成气泡并按回复隐藏", () => {
  it("同一轮有后续回复时隐藏；没有回复或提醒始终显示", () => {
    const entries = [
      user(1),
      assistant(2, "第一次说"),
      user(5, { steer: true, turnId: "t1" }),
      assistant(6, "继续说完", "t1"),
    ];
    const timeline = buildTimeline({
      entries,
      records: [notified(3, "t1"), notified(4), notified(7, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    // seq3 后面同一轮有回复 -> 隐藏；seq4 没有轮次 -> 显示；seq7 在该轮最后没有后续回复 -> 显示
    const keys = [
      ...(timeline.before.get(2) ?? []).map((m) => m.key),
      ...(timeline.before.get(3) ?? []).map((m) => m.key),
      ...timeline.tail.map((m) => m.key),
    ];
    expect(keys).not.toContain("notified:3");
    expect(keys).toContain("notified:4");
    expect(keys).toContain("notified:7");
  });

  it("检查有回复时隐藏通知；提醒带回复也显示气泡", () => {
    const check = user(1, {
      schedule: {
        taskId: "c",
        kind: "check",
        scheduledAt: "2026-12-18T00:00:00.000Z",
        trigger: "schedule",
      },
    });
    const checked = buildTimeline({
      entries: [check, assistant(3, "检查完了，有一项更新", "t1")],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    expect(
      [...(checked.before.get(1) ?? []), ...checked.tail].some((m) => m.key === "notified:2"),
    ).toBe(false);
  });

  it("提醒带回复也显示气泡；简报不显示通知；正在进行的轮次先不显示", () => {
    const reminder = user(1, {
      schedule: {
        taskId: "r",
        kind: "reminder",
        scheduledAt: "2026-12-18T00:00:00.000Z",
        trigger: "schedule",
      },
    });
    const reminderReply = assistant(3, "好的", "t1");
    const shown = buildTimeline({
      entries: [reminder, reminderReply],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    expect(
      [...(shown.before.get(1) ?? []), ...shown.tail].some((m) => m.key === "notified:2"),
    ).toBe(true);
    const briefing = user(1, {
      schedule: {
        taskId: "b",
        kind: "briefing",
        scheduledAt: "2026-12-18T00:00:00.000Z",
        trigger: "schedule",
      },
    });
    const hidden = buildTimeline({
      entries: [briefing, assistant(3, "简报", "t1")],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    expect(
      [...(hidden.before.get(1) ?? []), ...hidden.tail].some((m) => m.key === "notified:2"),
    ).toBe(false);
    const running = buildTimeline({
      entries: [user(1), assistant(3, "", "t1")],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
      currentTurnId: "t1",
    });
    expect(running.tail.some((m) => m.key === "notified:2")).toBe(false);
  });

  it("正文已包含标题只写正文，否则标题正文各一行", () => {
    expect(notificationBubbleText({ title: "提醒", body: "交周报" })).toBe("提醒\n交周报");
    expect(notificationBubbleText({ title: "提醒", body: "提醒：交周报" })).toBe("提醒：交周报");
  });

  it("旧日志中的通知记录按同一规则：有后续回复隐藏，没有回复显示气泡", () => {
    const reply = assistant(4, "检查结果已整理", "t1");
    const hidden = buildTimeline({
      entries: [user(1, { turnId: "t1" }), reply],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    expect((hidden.before.get(1) ?? []).some((mark) => mark.key === "notified:2")).toBe(false);
    expect(hidden.tail.some((mark) => mark.key === "notified:2")).toBe(false);

    const shown = buildTimeline({
      entries: [user(1, { turnId: "t1" })],
      records: [notified(2, "t1")],
      now: new Date(2026, 11, 18, 20),
    });
    const mark = shown.tail.find((item) => item.key === "notified:2");
    expect(mark?.kind).toBe("notified");
    if (mark?.kind === "notified")
      expect(notificationBubbleText(mark.event.payload)).toBe("提醒\n交周报");
  });
});

describe("改动六：发消息的设备不看阈值", () => {
  const view = {
    entries: [
      user(1, { key: "u:m1", turnId: "t1" }),
      user(2, { key: "u:m2", turnId: "t1", steer: true }),
    ],
  } as unknown as Parameters<typeof sentByThisDevice>[1];
  const event = (seconds: number, turnId = "t1") =>
    ({
      type: "turn.completed",
      sessionId: "s1",
      seq: 9,
      turnId,
      time: new Date(Date.parse("2026-10-12T10:00:00.000Z") + seconds * 1000).toISOString(),
      payload: { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
    }) as never;
  const base = (flags: Partial<NotifyAssistant>, turnId = "t1") =>
    ({
      name: "小夜",
      turnOrigin: "user",
      view: () => ({
        entries: [{ kind: "assistant", turnId, text: "**好了**" }],
        assistantRecords: [],
      }),
      ...flags,
    }) as unknown as NotifyAssistant;
  const decide = (
    seconds: number,
    flags: Partial<NotifyAssistant>,
    prefs = NOTIFY_DEFAULTS,
    watching = false,
    turnId = "t1",
  ) =>
    decideNotification({
      event: event(seconds, turnId),
      live: true,
      watching,
      prefs,
      session: { title: "会话" },
      turnStartedAt: Date.parse("2026-10-12T10:00:00.000Z"),
      assistant: base(flags, turnId),
    });
  const sentView = (entries: Parameters<typeof user>[1][]) =>
    ({ entries: entries.map((fields) => user(fields?.seq ?? 1, fields)) }) as unknown as Parameters<
      typeof sentByThisDevice
    >[1];

  it("本设备发的消息不看阈值；其他设备不满阈值只给手机远程提醒；都不满足则静默", () => {
    expect(decide(1, { sentByThisDevice: true })).toEqual({
      kind: "done",
      title: "小夜",
      body: "好了",
    });
    expect(decide(1, { sentByOtherDevice: true })).toEqual({
      kind: "done",
      title: "小夜",
      body: "好了",
      remoteOnly: true,
    });
    expect(decide(90, { sentByOtherDevice: true })).toEqual({
      kind: "done",
      title: "小夜",
      body: "好了",
    });
    expect(decide(1, {})).toBeNull();
  });

  it("总开关、完成开关和在看静默照旧", () => {
    expect(decide(1, { sentByThisDevice: true }, { ...NOTIFY_DEFAULTS, done: false })).toBeNull();
    expect(
      decide(1, { sentByThisDevice: true }, { ...NOTIFY_DEFAULTS, enabled: false }),
    ).toBeNull();
    expect(decide(1, { sentByThisDevice: true }, NOTIFY_DEFAULTS, true)).toBeNull();
  });

  it("经典本地消息按 messageId 归轮次，插入也算；聊天软件与别的设备分开", () => {
    rememberSentKeys("s1", ["u:m1", "a:x"]);
    expect(sentByThisDevice("s1", view, "t1")).toBe(true);
    expect(sentByOtherDevice("s1", view, "t1")).toBe(true);
    expect(sentByThisDevice("other-session", view, "t1")).toBe(false);
    expect(sentByOtherDevice("other-session", view, "t1")).toBe(true);
    const chat = {
      entries: [
        user(1, {
          key: "u:m9",
          turnId: "t9",
          channel: { platform: "weixin", connection: "weixin" },
        }),
      ],
    } as unknown as Parameters<typeof sentByOtherDevice>[1];
    expect(sentByOtherDevice("s1", chat, "t9")).toBe(false);
    expect(
      sentByOtherDevice(
        "s1",
        { entries: [] } as unknown as Parameters<typeof sentByOtherDevice>[1],
        "t1",
      ),
    ).toBe(false);
    forgetSessionSends("s1");
    expect(sentByThisDevice("s1", view, "t1")).toBe(false);
    expect(sentByOtherDevice("s1", view, "t1")).toBe(true);
  });

  it("中途插入的消息只按本轮 messageId 算本设备发出", () => {
    const midView = sentView([{ seq: 2, key: "u:local-steer", turnId: "t1", steer: true }]);
    rememberSentKeys("mid", ["u:local-steer"]);
    try {
      expect(sentByThisDevice("mid", midView, "t1")).toBe(true);
      expect(sentByOtherDevice("mid", midView, "t1")).toBe(false);
      expect(
        decide(1, {
          sentByThisDevice: sentByThisDevice("mid", midView, "t1"),
          sentByOtherDevice: sentByOtherDevice("mid", midView, "t1"),
        }),
      ).toEqual({ kind: "done", title: "小夜", body: "好了" });
    } finally {
      forgetSessionSends("mid");
    }
  });

  it.each(["briefing", "check", "reminder"] as const)(
    "插进 %s 定时轮次的本地消息也算本设备发出",
    (kind) => {
      const sessionId = "sched-" + kind;
      const localKey = "u:local-" + kind;
      const scheduledView = sentView([
        {
          seq: 1,
          key: "u:scheduled-" + kind,
          turnId: "t1",
          origin: "schedule",
          schedule: {
            taskId: "task-" + kind,
            kind,
            trigger: "schedule",
            scheduledAt: "2026-10-12T10:00:00.000Z",
          },
        },
        { seq: 2, key: localKey, turnId: "t1", steer: true },
      ]);
      rememberSentKeys(sessionId, [localKey]);
      try {
        expect(sentByThisDevice(sessionId, scheduledView, "t1")).toBe(true);
        expect(sentByOtherDevice(sessionId, scheduledView, "t1")).toBe(false);
        expect(decide(1, { sentByThisDevice: true, sentByOtherDevice: false })).toEqual({
          kind: "done",
          title: "小夜",
          body: "好了",
        });
      } finally {
        forgetSessionSends(sessionId);
      }
    },
  );

  it("插进会话回报轮次的本地消息也算本设备发出", () => {
    const reportView = sentView([
      {
        seq: 1,
        key: "u:report",
        turnId: "t1",
        sessionReport: {
          dispatchId: "d",
          targetSessionId: "s2",
          kind: "final",
          status: "idle",
        },
      },
      { seq: 2, key: "u:local-in-report", turnId: "t1", steer: true },
    ]);
    rememberSentKeys("report-turn", ["u:local-in-report"]);
    try {
      expect(sentByThisDevice("report-turn", reportView, "t1")).toBe(true);
      expect(sentByOtherDevice("report-turn", reportView, "t1")).toBe(false);
    } finally {
      forgetSessionSends("report-turn");
    }
  });

  it("同一轮有两台设备的消息时，两台都识别且本设备立即提醒", () => {
    const bothView = sentView([
      { seq: 1, key: "u:desktop-sent", turnId: "t1" },
      { seq: 2, key: "u:phone-sent", turnId: "t1", steer: true },
    ]);
    rememberSentKeys("both", ["u:desktop-sent"]);
    try {
      expect(sentByThisDevice("both", bothView, "t1")).toBe(true);
      expect(sentByOtherDevice("both", bothView, "t1")).toBe(true);
      expect(decide(1, { sentByThisDevice: true, sentByOtherDevice: true })).toEqual({
        kind: "done",
        title: "小夜",
        body: "好了",
      });
    } finally {
      forgetSessionSends("both");
    }
  });

  it("消息没赶上这一轮时不算本地来源，下一轮才按本设备发出处理", () => {
    const nextView = sentView([{ seq: 3, key: "u:next-local", turnId: "t2" }]);
    rememberSentKeys("next-turn", ["u:next-local"]);
    try {
      expect(sentByThisDevice("next-turn", nextView, "t1")).toBe(false);
      expect(sentByOtherDevice("next-turn", nextView, "t1")).toBe(false);
      expect(decide(1, { sentByThisDevice: false, sentByOtherDevice: false })).toBeNull();
      expect(sentByThisDevice("next-turn", nextView, "t2")).toBe(true);
      expect(sentByOtherDevice("next-turn", nextView, "t2")).toBe(false);
      expect(
        decide(
          1,
          {
            sentByThisDevice: sentByThisDevice("next-turn", nextView, "t2"),
            sentByOtherDevice: sentByOtherDevice("next-turn", nextView, "t2"),
          },
          NOTIFY_DEFAULTS,
          false,
          "t2",
        ),
      ).toEqual({ kind: "done", title: "小夜", body: "好了" });
    } finally {
      forgetSessionSends("next-turn");
    }
  });

  it("手机网页发来的消息在桌面不满阈值只走远程推送；聊天软件发来的不触发", () => {
    const phoneView = sentView([{ seq: 1, key: "u:from-phone-web", turnId: "t1" }]);
    expect(sentByThisDevice("desktop-no-send", phoneView, "t1")).toBe(false);
    expect(sentByOtherDevice("desktop-no-send", phoneView, "t1")).toBe(true);
    expect(
      decide(1, {
        sentByThisDevice: sentByThisDevice("desktop-no-send", phoneView, "t1"),
        sentByOtherDevice: sentByOtherDevice("desktop-no-send", phoneView, "t1"),
      }),
    ).toEqual({ kind: "done", title: "小夜", body: "好了", remoteOnly: true });

    const chatView = sentView([
      {
        seq: 1,
        key: "u:from-chat",
        turnId: "t1",
        channel: { platform: "weixin", connection: "weixin" },
      },
    ]);
    expect(sentByThisDevice("desktop-no-send", chatView, "t1")).toBe(false);
    expect(sentByOtherDevice("desktop-no-send", chatView, "t1")).toBe(false);
    expect(decide(1, { sentByThisDevice: false, sentByOtherDevice: false })).toBeNull();
  });
});

describe("插话规则：简报被打断后的显示", () => {
  it("简报卡片只放插话之前的那段正文，之后回复另成普通气泡", () => {
    const head = user(1, {
      turnId: "t1",
      schedule: {
        taskId: "brief-1",
        kind: "briefing",
        trigger: "schedule",
        scheduledAt: new Date(2026, 11, 18, 8, 0).toISOString(),
      },
    });
    const first = assistant(2, "早上好，今天有三件事", "t1");
    const steer = user(3, { turnId: "t1", steer: true });
    const second = assistant(4, "明天多云转晴", "t1");
    const plan = planChat({ entries: [head, first, steer, second], running: false });
    expect(plan.groups).toHaveLength(2);
    expect(plan.groups[0]?.briefing).toBeDefined();
    expect(plan.groups[0]?.reply?.key).toBe(first.key);
    expect(plan.cards.get(first.key)).toBeDefined();
    expect(plan.cards.has(second.key)).toBe(false);
    expect(plan.hidden.has(head.key)).toBe(true);
    expect(plan.hidden.has(second.key)).toBe(false);
    expect(plan.groups[1]?.turnIds.has("t1")).toBe(true);
    expect(plan.groups[1]?.briefing).toBeUndefined();
  });
});
