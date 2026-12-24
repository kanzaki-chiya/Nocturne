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
it("完成的简报只保留回复卡和成功派发的唯一会话，失败行始终隐藏", () => {
  const input = { entries, running: false };
  const p = planChat(input);
  expect(p.groups[0]?.sessions).toEqual(["run"]);
  expect(p.cards.get("r")?.clock).toBe("08:00");
  expect([...p.hidden]).toEqual(["q", "a", "b", "c"]);
  expect(p.tails.get("r")?.reply?.key).toBe("r");
  const active = planChat({ ...input, running: true, entries: entries.slice(0, 4) });
  expect(active.hidden.has("a")).toBe(true);
  expect(active.hidden.has("b")).toBe(true);
  expect(active.hidden.has("c")).toBe(true);
  expect(active.active?.sessions).toEqual(["run"]);
  expect(active.cards.size).toBe(0);
});
it("运行中与结束后均隐藏代码子命令、失败和被拒工具，只保留页面、作品与回答", () => {
  const items = [
    { key: "code", name: "execute" },
    { key: "nested", name: "shell", parentCallId: "code" },
    { key: "failed", status: "error", result: { error: { code: "invalid_input" } } },
    { key: "denied", status: "denied" },
    { key: "running", status: "running" },
    { key: "page", inlineFiles: [{ file: "index.html" }] },
    { key: "art", result: { artifact: { title: "星图" } } },
    { key: "answer", target: { name: "ask_user" } },
  ].map((item) => ({ kind: "tool", status: "ok", ...item })) as unknown as ViewEntry[];
  for (const running of [true, false]) {
    const plan = planChat({ entries: items, running });
    expect([...plan.hidden]).toEqual(["code", "nested", "failed", "denied", "running"]);
    expect(plan.tails.size).toBe(0);
  }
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
