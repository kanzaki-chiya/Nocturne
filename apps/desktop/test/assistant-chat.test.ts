import { it, expect } from "vitest";
import type { ViewEntry, ScheduleTaskOverview } from "@nocturne/core/protocol";
import { planChat, sessionLinkId } from "../src/assistant-turns";
import {
  assistantActivity,
  assistantSessionRow,
  assistantMood,
  upcomingTasks,
  workspaceLabels,
  type AssistantSessionSource,
} from "../src/assistant-activity";
const now = Date.UTC(2026, 11, 22, 10);
const day = 86400000;
const source: AssistantSessionSource = {
  now,
  statuses: { pending: "pending", run: "running" },
  sessions: ["pending", "run", "end", "old", "archive", "other", "week"].map((id, i) => ({
    id,
    firstText: id,
    cwd: "Z:/fixture/app",
    workspaceRoot: "Z:/fixture/app",
    model: { provider: "fake", model: "fake" },
    createdAt: new Date(now).toISOString(),
    mtimeMs: now - ({ old: 7 * day + 1, week: 7 * day, run: 9 * day, pending: 9 * day }[id] ?? i),
    ...(id === "archive" ? { archivedAt: new Date(now).toISOString() } : {}),
  })),
};
it("跨段派发按状态、日期排序，七天内含边界，归档和已删除不出现", () => {
  const work = assistantActivity(
    ["old", "archive", "pending", "run", "week", "end", "end", "deleted"],
    source,
  );
  expect(work.pending.map((r) => r.id)).toEqual(["pending"]);
  expect(work.sessions.map((r) => r.id)).toEqual(["run", "end", "week"]);
  expect(assistantActivity([], source)).toEqual({ pending: [], sessions: [] });
  expect(assistantSessionRow("deleted", source)).toBeUndefined();
  expect(assistantSessionRow("run", source)?.tone).toBe("run");
  expect(assistantSessionRow("run", { ...source, statuses: { run: "pending" } })?.when).toBe(
    "待确认",
  );
  expect(workspaceLabels(["Z:/a/app", "Z:/b/app", "Z:/a/web"])).toEqual(["a/app", "b/app", "web"]);
});
it("接下来按下次触发时间升序排列，暂停与无下次运行的任务不出现", () => {
  const rows = [
    { id: "later", enabled: true, nextRunAt: "2026-12-23T01:00:00Z" },
    { id: "now", enabled: true, nextRunAt: "2026-12-22T00:00:00Z" },
    { id: "off", enabled: false, nextRunAt: "2026-12-22T00:00:00Z" },
    { enabled: true },
  ] as ScheduleTaskOverview[];
  expect(upcomingTasks(rows).map((r) => r.id)).toEqual(["now", "later"]);
});
it("等待优先于运行，运行优先于休眠，三十分钟整打盹", () => {
  const state = { now, activeAt: now - 1800000, running: true, waiting: true };
  expect(assistantMood(state)).toBe("wait");
  expect(assistantMood({ ...state, waiting: false })).toBe("busy");
  expect(assistantMood({ ...state, waiting: false, running: false })).toBe("sleep");
  expect(assistantMood({ ...state, waiting: false, running: false, activeAt: now - 1799999 })).toBe(
    "idle",
  );
});
const entries = [
  {
    kind: "user",
    key: "q",
    seq: 1,
    schedule: { kind: "briefing", scheduledAt: "2026-12-22T08:00:00" },
  },
  {
    kind: "tool",
    name: "session_start",
    status: "ok",
    result: { output: { sessionId: "run" } },
    key: "a",
    seq: 2,
  },
  {
    kind: "tool",
    name: "session_send",
    status: "ok",
    input: { sessionId: "run" },
    key: "b",
    seq: 3,
  },
  {
    kind: "tool",
    name: "session_send",
    status: "error",
    input: { sessionId: "other" },
    key: "c",
    seq: 4,
  },
  { kind: "assistant", key: "r", seq: 5, turnId: "t", text: "**今天**", reasoning: "想一想" },
] as unknown as ViewEntry[];
it("完成的简报只保留回复卡和成功派发的唯一会话，失败行一并收起，过程可以展开", () => {
  const input = { part: "p", entries, running: false, toggled: {} };
  const p = planChat(input);
  expect(p.groups[0]?.sessions).toEqual(["run"]);
  expect(p.cards.get("r")?.clock).toBe("08:00");
  expect([...p.hidden]).toEqual(["q", "a", "b", "c"]);
  expect(p.groups[0]?.process).toBe(true);
  const expanded = planChat({ ...input, toggled: { "p:1": true } });
  expect([...expanded.hidden]).toEqual(["q"]);
  expect(planChat({ ...input, targets: [5] }).hidden.has("b")).toBe(true);
  expect(planChat({ ...input, targets: [4] }).hidden.has("c")).toBe(false);
  expect(planChat({ ...input, targets: [3], toggled: { "p:1": false } }).hidden.has("b")).toBe(
    false,
  );
  const active = planChat({ ...input, running: true, entries: entries.slice(0, 4) });
  expect(active.hidden.has("a")).toBe(true);
  expect(active.hidden.has("b")).toBe(true);
  expect(active.hidden.has("c")).toBe(true);
  expect(active.active?.process).toBe(false);
  expect(active.cards.size).toBe(0);
});
it("会话链接只接受单个非空标识，删除后不再生成行", () => {
  expect(sessionLinkId("nocturne://session/run")).toBe("run");
  for (const link of [
    "nocturne://session/",
    "nocturne://session/a/b",
    "nocturne://session/abc?test",
    "https://session/a",
  ])
    expect(sessionLinkId(link)).toBeUndefined();
  expect(assistantSessionRow("deleted", source)).toBeUndefined();
});
