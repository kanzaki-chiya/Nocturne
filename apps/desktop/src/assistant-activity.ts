/**
 * 助理派过活的会话与接下来的任务（ADR-0147 修订第 6–8 节）：会话行、面板「活动」分组和形象表情
 * 共用的规则。纯函数，不依赖 React。
 */
import { userEntryText, type ScheduleTaskOverview, type ViewEntry } from "@nocturne/core/protocol";

import type { AssistantMood } from "./assistant-avatar";
import { formatLocalClock } from "./local-time";
import { parseSessionReport, sessionReportDotTone } from "./session-report-ui";
import {
  formatRelative,
  projectName,
  type SessionMark,
  type SessionStatus,
  type SessionSummary,
} from "./session-tree";

const DAY = 86_400_000;
/** 结束超过 7 天的会话不再列在「活动」里 */
const RECENT_MS = 7 * DAY;
/** 空闲满 30 分钟后打盹 */
export const SLEEP_AFTER_MS = 30 * 60_000;

export type AssistantSessionTone = "warn" | "run" | "ok" | "err" | "pause";

export interface AssistantSessionRow {
  id: string;
  title: string;
  project: string;
  cwd: string;
  tone: AssistantSessionTone;
  /** 「待确认」、已运行的时长或结束时刻 */
  when: string;
}

export interface AssistantSessionSource {
  sessions: readonly SessionSummary[];
  statuses: Readonly<Record<string, SessionStatus>>;
  marks?: Readonly<Record<string, SessionMark>> | undefined;
  /** 会话 id → 助理最近一次收到的回报的结局 */
  outcomes?: ReadonlyMap<string, "ok" | "err" | "pause"> | undefined;
  now: number;
}

/** 今天只写时刻；昨天、明天加上日子；再远写日期 */
export function formatDayClock(ms: number, now: number): string {
  const at = new Date(ms);
  const today = new Date(now);
  const day = (offset: number) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset).toDateString();
  const clock = formatLocalClock(at);
  if (at.toDateString() === day(0)) return clock;
  if (at.toDateString() === day(-1)) return `昨天 ${clock}`;
  if (at.toDateString() === day(1)) return `明天 ${clock}`;
  const date = `${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
  return at.getFullYear() === today.getFullYear()
    ? `${date} ${clock}`
    : `${at.getFullYear()}-${date} ${clock}`;
}

/** 助理收到的最终回报，后到的覆盖先到的 */
export function reportOutcomes(
  parts: readonly (readonly ViewEntry[])[],
): Map<string, "ok" | "err" | "pause"> {
  const outcomes = new Map<string, "ok" | "err" | "pause">();
  for (const entries of parts)
    for (const entry of entries) {
      if (entry.kind !== "user" || entry.sessionReport?.kind !== "final") continue;
      const id = parseSessionReport(userEntryText(entry))?.sessionId;
      const tone = sessionReportDotTone(entry.sessionReport);
      if (id !== undefined && tone !== "ask") outcomes.set(id, tone);
    }
  return outcomes;
}

function toRow(session: SessionSummary, source: AssistantSessionSource): AssistantSessionRow {
  const status = source.statuses[session.id] ?? "idle";
  const base = {
    id: session.id,
    title: session.firstText ?? "未命名会话",
    project: projectName(session.cwd),
    cwd: session.cwd,
  };
  if (status === "pending") return { ...base, tone: "warn", when: "待确认" };
  if (status === "running") {
    const since = session.runningSince === undefined ? NaN : Date.parse(session.runningSince);
    return {
      ...base,
      tone: "run",
      when: Number.isNaN(since) ? "运行中" : formatRelative(since, source.now),
    };
  }
  return {
    ...base,
    tone:
      source.marks?.[session.id] === "error" ? "err" : (source.outcomes?.get(session.id) ?? "ok"),
    when: formatDayClock(session.mtimeMs, source.now),
  };
}

/** 单个会话的一行；会话已删除时没有 */
export function assistantSessionRow(
  id: string,
  source: AssistantSessionSource,
): AssistantSessionRow | undefined {
  const session = source.sessions.find((item) => item.id === id);
  return session === undefined ? undefined : toRow(session, source);
}

export interface AssistantActivity {
  /** 正在等确认或回答的会话 */
  pending: AssistantSessionRow[];
  /** 其余会话：运行中的在前，其余按时间倒序 */
  sessions: AssistantSessionRow[];
}

export function assistantActivity(
  dispatched: readonly string[],
  source: AssistantSessionSource,
): AssistantActivity {
  const ids = new Set(dispatched);
  const status = (session: SessionSummary) => source.statuses[session.id] ?? "idle";
  const listed = source.sessions
    .filter(
      (session) =>
        ids.has(session.id) &&
        session.archivedAt === undefined &&
        (status(session) !== "idle" || source.now - session.mtimeMs <= RECENT_MS),
    )
    .sort(
      (a, b) =>
        Number(status(b) === "running") - Number(status(a) === "running") || b.mtimeMs - a.mtimeMs,
    );
  return {
    pending: listed.filter((s) => status(s) === "pending").map((s) => toRow(s, source)),
    sessions: listed.filter((s) => status(s) !== "pending").map((s) => toRow(s, source)),
  };
}

/** 「接下来」：启用中的任务按下次运行时间排列 */
export function upcomingTasks(
  tasks: readonly ScheduleTaskOverview[],
): (ScheduleTaskOverview & { nextRunAt: string })[] {
  return tasks
    .filter(
      (task): task is ScheduleTaskOverview & { nextRunAt: string } =>
        task.enabled && task.nextRunAt !== undefined,
    )
    .sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt));
}

/** 表情：等待 → 干活 → 打盹 → 空闲，取第一个成立的 */
export function assistantMood(state: {
  waiting: boolean;
  running: boolean;
  /** 最近一次活动的时间；不知道时不打盹 */
  activeAt: number | undefined;
  now: number;
}): AssistantMood {
  if (state.waiting) return "wait";
  if (state.running) return "busy";
  return state.activeAt !== undefined && state.now - state.activeAt >= SLEEP_AFTER_MS
    ? "sleep"
    : "idle";
}

/** 工作目录只显示文件夹名，同名时带上级目录 */
export function workspaceLabels(paths: readonly string[]): string[] {
  const names = paths.map(projectName);
  return paths.map((path, index) => {
    const name = names[index] ?? path;
    if (names.filter((other) => other.toLowerCase() === name.toLowerCase()).length < 2)
      return name || path;
    const parts = path.split(/[\\/]+/).filter(Boolean);
    return parts.length > 1 ? parts.slice(-2).join("/") : path;
  });
}
