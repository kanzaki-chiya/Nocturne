/**
 * 助理页展示规则（src/assistant-ui.ts）：日期分隔、触发行、通知行、时间线装饰与设置页的计划解析。
 * 期望值来自 r1218b 任务说明第 4、5 节。
 */
import { describe, expect, it } from "vitest";
import type { DurableEvent, ScheduleTaskOverview, ViewEntry } from "@nocturne/core/protocol";

import {
  assistantTask,
  briefingTime,
  buildTimeline,
  checkMinutes,
  dateSeparatorLabel,
  intervalLabel,
  isAssistantSession,
  isDeliveredNotifyTool,
  notifiedText,
  reminders,
  triggerText,
  userPendingCount,
} from "../src/assistant-ui";

/** 本地时间构造（测试与实现都按运行环境时区） */
function local(y: number, m: number, d: number, h = 0, min = 0): Date {
  return new Date(y, m - 1, d, h, min);
}
const NOW = local(2026, 12, 18, 20, 0);

function user(seq: number, schedule?: Extract<ViewEntry, { kind: "user" }>["schedule"]): ViewEntry {
  return {
    kind: "user",
    key: `u:${seq}`,
    seq,
    turnId: `t${seq}`,
    content: [{ type: "text", text: "Run the daily briefing now." }],
    ...(schedule !== undefined ? { schedule } : {}),
  } as ViewEntry;
}

function reply(seq: number, time: Date, turnId = "t1"): ViewEntry {
  return {
    kind: "assistant",
    key: `a:${seq}`,
    seq,
    time: time.toISOString(),
    turnId,
    messageId: `m${seq}`,
    text: "早上好",
    reasoning: "",
    toolCalls: [],
  } as unknown as ViewEntry;
}

function notified(seq: number, time: Date, turnId?: string): DurableEvent {
  return {
    type: "assistant.notified",
    sessionId: "s1",
    seq,
    time: time.toISOString(),
    ...(turnId !== undefined ? { turnId } : {}),
    payload: { title: "提醒", body: "交周报" },
  } as DurableEvent;
}

describe("dateSeparatorLabel", () => {
  it("今年写 MM-DD", () => {
    expect(dateSeparatorLabel(local(2026, 12, 18, 8), undefined, NOW)).toBe("12-18");
  });
  it("不是今年写 YYYY-MM-DD", () => {
    expect(dateSeparatorLabel(local(2025, 12, 18, 8), undefined, NOW)).toBe("2025-12-18");
  });
  it("与上一条分隔同一天时加时刻", () => {
    expect(dateSeparatorLabel(local(2026, 12, 18, 14, 20), local(2026, 12, 18, 8), NOW)).toBe(
      "12-18 14:20",
    );
    expect(dateSeparatorLabel(local(2026, 12, 18, 14, 20), local(2026, 12, 17, 8), NOW)).toBe(
      "12-18",
    );
  });
});

describe("触发行与通知行文字", () => {
  it("三类任务与本地时刻", () => {
    const at = local(2026, 12, 18, 8, 0).toISOString();
    expect(triggerText({ kind: "briefing", scheduledAt: at, trigger: "schedule" })).toBe(
      "每日简报 · 08:00",
    );
    expect(
      triggerText({
        kind: "check",
        scheduledAt: local(2026, 12, 18, 14).toISOString(),
        trigger: "schedule",
      }),
    ).toBe("定期检查 · 14:00");
    expect(
      triggerText({
        kind: "reminder",
        scheduledAt: local(2026, 12, 18, 9).toISOString(),
        trigger: "schedule",
      }),
    ).toBe("提醒 · 09:00");
  });
  it("补跑与手动沿用「· 补跑」「· 手动」", () => {
    const at = local(2026, 12, 18, 8).toISOString();
    expect(triggerText({ kind: "briefing", scheduledAt: at, trigger: "catchup" })).toBe(
      "每日简报 · 08:00 · 补跑",
    );
    expect(triggerText({ kind: "check", scheduledAt: at, trigger: "manual" })).toBe(
      "定期检查 · 08:00 · 手动",
    );
  });
  it("通知行写「已通知 · 时刻」", () => {
    expect(notifiedText(local(2026, 12, 18, 8, 2).toISOString())).toBe("已通知 · 08:02");
  });
});

describe("buildTimeline", () => {
  it("段开头一条分隔；通知按 seq 插入，没有 turnId 的直接提醒也独立成行", () => {
    const start = local(2026, 12, 18, 7, 0);
    const entries = [
      user(2, {
        taskId: "b",
        kind: "briefing",
        scheduledAt: local(2026, 12, 18, 8).toISOString(),
        trigger: "schedule",
      }),
      reply(5, local(2026, 12, 18, 8, 1)),
      user(9),
      reply(12, local(2026, 12, 18, 9, 30), "t9"),
    ];
    const timeline = buildTimeline({
      entries,
      records: [
        notified(6, local(2026, 12, 18, 8, 2), "t1"),
        notified(10, local(2026, 12, 18, 9, 0)),
      ],
      userTimes: new Map([[9, local(2026, 12, 18, 9, 0).toISOString()]]),
      partStart: start.toISOString(),
      now: NOW,
    });
    expect(timeline.head).toEqual([{ kind: "date", key: "date:start", label: "12-18" }]);
    expect(timeline.before.get(2)?.map((mark) => mark.key)).toEqual(["notified:6"]);
    expect(timeline.before.get(3)?.map((mark) => mark.key)).toEqual(["notified:10"]);
    expect(timeline.tail).toEqual([]);
  });

  it("同一段跨到新的一天时，在当天第一条内容前加分隔", () => {
    const timeline = buildTimeline({
      entries: [
        reply(3, local(2026, 12, 18, 23, 0)),
        user(7),
        reply(8, local(2026, 12, 19, 0, 10)),
      ],
      userTimes: new Map([[7, local(2026, 12, 19, 0, 5).toISOString()]]),
      partStart: local(2026, 12, 18, 22).toISOString(),
      now: NOW,
    });
    expect(timeline.before.get(0)).toBeUndefined();
    expect(timeline.before.get(1)).toEqual([{ kind: "date", key: "date:e7", label: "12-19" }]);
    expect(timeline.before.get(2)).toBeUndefined();
  });

  it("末尾的通知进 tail；跨天的通知前也有分隔", () => {
    const timeline = buildTimeline({
      entries: [reply(3, local(2026, 12, 18, 9))],
      records: [notified(4, local(2026, 12, 19, 8, 0))],
      partStart: local(2026, 12, 18, 8).toISOString(),
      now: NOW,
    });
    expect(timeline.tail.map((mark) => (mark.kind === "date" ? mark.label : mark.key))).toEqual([
      "12-19",
      "notified:4",
    ]);
  });

  it("与上一段最后一条分隔同一天时写时刻；lastSeparator 给下一段用", () => {
    const first = buildTimeline({
      entries: [],
      partStart: local(2026, 12, 18, 8).toISOString(),
      now: NOW,
    });
    const second = buildTimeline({
      entries: [],
      partStart: local(2026, 12, 18, 14, 20).toISOString(),
      previousSeparator: first.lastSeparator,
      now: NOW,
    });
    expect(second.head[0]).toEqual({ kind: "date", key: "date:start", label: "12-18 14:20" });
  });

  it("approval_expired 不重复生成行", () => {
    const expired = {
      type: "assistant.approval_expired",
      sessionId: "s1",
      seq: 4,
      time: local(2026, 12, 18, 9).toISOString(),
      payload: { requestId: "r", callId: "c", targets: [] },
    } as DurableEvent;
    const timeline = buildTimeline({
      entries: [reply(5, local(2026, 12, 18, 9, 1))],
      records: [expired],
      partStart: local(2026, 12, 18, 8).toISOString(),
      now: NOW,
    });
    expect(timeline.before.get(0)).toBeUndefined();
    expect(timeline.tail).toEqual([]);
  });
});

describe("其他规则", () => {
  it("只按 SessionSummary.assistant 判定助理段", () => {
    expect(isAssistantSession({ assistant: { assistantId: "a", part: 1 } })).toBe(true);
    expect(isAssistantSession({})).toBe(false);
  });

  it("成功的 notify_user 由通知行代替，失败的仍显示工具行", () => {
    const tool = (status: "ok" | "error") =>
      ({
        kind: "tool",
        key: "t:c",
        seq: 3,
        turnId: "t",
        callId: "c",
        name: "notify_user",
        status,
      }) as unknown as ViewEntry;
    expect(isDeliveredNotifyTool(tool("ok"))).toBe(true);
    expect(isDeliveredNotifyTool(tool("error"))).toBe(false);
  });

  it("计划解析：控件表达不了的计划返回 undefined，间隔不在选项里照实显示", () => {
    expect(briefingTime({ type: "daily", time: "08:00" })).toBe("08:00");
    expect(briefingTime({ type: "weekdays", time: "08:00" })).toBeUndefined();
    expect(checkMinutes({ type: "interval", minutes: 90 })).toBe(90);
    expect(checkMinutes({ type: "hourly" })).toBeUndefined();
    expect(intervalLabel(120)).toBe("每 2 小时");
    expect(intervalLabel(90)).toBe("每 90 分钟");
  });

  it("按 kind 取简报、检查和提醒任务", () => {
    const task = (
      id: string,
      kind: "briefing" | "check" | "reminder" | undefined,
      createdAt: string,
    ) => ({ id, kind, createdAt }) as unknown as ScheduleTaskOverview;
    const tasks = [
      task("b2", "briefing", "2026-12-02"),
      task("b1", "briefing", "2026-12-01"),
      task("r1", undefined, "2026-12-03"),
      task("c1", "check", "2026-12-04"),
    ];
    expect(assistantTask(tasks, "briefing")?.id).toBe("b1");
    expect(assistantTask(tasks, "check")?.id).toBe("c1");
    expect(reminders(tasks).map((item) => item.id)).toEqual(["r1"]);
  });

  it("关窗提醒只数用户的待发输入", () => {
    const entries = [
      { origin: "user" },
      { origin: "schedule" },
      { origin: "schedule", schedule: { kind: "check" } },
    ];
    expect(userPendingCount(entries)).toBe(2);
  });
});
