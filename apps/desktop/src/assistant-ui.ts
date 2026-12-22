/**
 * 助理页（ADR-0147、docs/apps/desktop.md「助理」）的展示规则：纯数据与纯函数，不依赖 React。
 * 时间一律按运行环境的本地时区。
 */
import type {
  AssistantTaskKind,
  DurableEvent,
  SchedulePlan,
  ScheduleTaskOverview,
  ScheduleTrigger,
  ToolEntry,
  ViewEntry,
} from "@nocturne/core/protocol";

import { formatLocalClock } from "./local-time";

export type AssistantNotifiedEvent = Extract<DurableEvent, { type: "assistant.notified" }>;

/** 助理段：带 `SessionSummary.assistant` 的会话，不进普通会话列表 */
export function isAssistantSession(summary: { assistant?: unknown }): boolean {
  return summary.assistant !== undefined;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parse(time: string | undefined): Date | undefined {
  if (time === undefined) return undefined;
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/**
 * 日期分隔的文字：`12-18`；不是今年的写 `2025-12-18`；与上一条分隔同一天的加上时刻
 * `12-18 14:20`。
 */
export function dateSeparatorLabel(time: Date, previous: Date | undefined, now: Date): string {
  const day = `${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
  const dated = time.getFullYear() === now.getFullYear() ? day : `${time.getFullYear()}-${day}`;
  return previous !== undefined && localDayKey(previous) === localDayKey(time)
    ? `${dated} ${formatLocalClock(time)}`
    : dated;
}

const KIND_LABELS: Record<AssistantTaskKind, string> = {
  briefing: "每日简报",
  check: "定期检查",
  reminder: "提醒",
};

export function assistantKindLabel(kind: AssistantTaskKind): string {
  return KIND_LABELS[kind];
}

/** 定时触发行：`每日简报 · 08:00`，补跑与手动沿用「· 补跑」「· 手动」 */
export function triggerText(schedule: {
  kind: AssistantTaskKind;
  scheduledAt: string;
  trigger: ScheduleTrigger;
}): string {
  const at = parse(schedule.scheduledAt);
  const clock = at === undefined ? "" : ` · ${formatLocalClock(at)}`;
  const suffix =
    schedule.trigger === "catchup" ? " · 补跑" : schedule.trigger === "manual" ? " · 手动" : "";
  return `${KIND_LABELS[schedule.kind]}${clock}${suffix}`;
}

/** 通知记录行：`已通知 · 08:02`（时刻取事件 time） */
export function notifiedText(time: string): string {
  const at = parse(time);
  return at === undefined ? "已通知" : `已通知 · ${formatLocalClock(at)}`;
}

function effectiveName(entry: ToolEntry): string | undefined {
  return entry.target?.name ?? entry.name;
}

/** 成功的 notify_user 由通知记录行代替，不再另显示工具行；失败的照常显示 */
export function isDeliveredNotifyTool(entry: ViewEntry): boolean {
  return entry.kind === "tool" && effectiveName(entry) === "notify_user" && entry.status === "ok";
}

export type TimelineMark =
  | { kind: "date"; key: string; label: string }
  | { kind: "notified"; key: string; event: AssistantNotifiedEvent };

export interface TimelineInput {
  entries: readonly ViewEntry[];
  /** 用户消息的事件时间（seq → ISO）；UserEntry 本身不带时间 */
  userTimes?: ReadonlyMap<number, string> | undefined;
  records?: readonly DurableEvent[] | undefined;
  /** 本段开始时间（段摘要的 createdAt） */
  partStart: string | undefined;
  /** 上一段最后一条日期分隔的时间；第一段没有 */
  previousSeparator?: Date | undefined;
  now: Date;
  /** 桌面：段与段之间不留痕迹，只在跨到新的一天时加日期，文字由它给出 */
  dayLabel?: ((at: Date, now: Date) => string) | undefined;
}

export interface Timeline {
  head: TimelineMark[];
  /** 条目下标 → 插在它前面的分隔与通知行 */
  before: Map<number, TimelineMark[]>;
  /** 排在全部条目之后的通知行 */
  tail: TimelineMark[];
  /** 本段最后一条分隔的时间（下一段用来判断是否同一天） */
  lastSeparator: Date | undefined;
}

function entryTime(
  entry: ViewEntry,
  userTimes: ReadonlyMap<number, string> | undefined,
): string | undefined {
  if (userTimes?.has(entry.seq)) return userTimes.get(entry.seq);
  if (entry.kind === "assistant") return entry.time;
  if (entry.kind === "user") return entry.schedule?.scheduledAt;
  return undefined;
}

/**
 * 一段的时间线装饰：段开头一条日期分隔；同一段里跨到新的一天（本地时间）时，在当天第一条
 * 内容前再加一条；`assistant.notified` 按 seq 插到对应位置（忙时直接提醒没有 turnId，
 * 也只按 seq 定位，不并入正在运行的轮次）。`assistant.approval_expired` 已经生成 notice，
 * 这里不重复。
 */
export function buildTimeline(input: TimelineInput): Timeline {
  let lastSeparator = input.previousSeparator;
  const { dayLabel } = input;
  const start = dayLabel ? undefined : parse(input.partStart);
  const head: TimelineMark[] = [];
  let currentDay = dayLabel && lastSeparator ? localDayKey(lastSeparator) : undefined;
  const separate = (at: Date, key: string, into: TimelineMark[]) => {
    into.push({
      kind: "date",
      key,
      label: dayLabel?.(at, input.now) ?? dateSeparatorLabel(at, lastSeparator, input.now),
    });
    lastSeparator = at;
    currentDay = localDayKey(at);
  };
  if (start !== undefined) separate(start, "date:start", head);
  const records = (input.records ?? [])
    .filter((event): event is AssistantNotifiedEvent => event.type === "assistant.notified")
    .slice()
    .sort((a, b) => a.seq - b.seq);
  let next = 0;
  const placeRecords = (beforeSeq: number, into: TimelineMark[]) => {
    for (; next < records.length; next += 1) {
      const record = records[next];
      if (record === undefined || record.seq >= beforeSeq) return;
      const at = parse(record.time);
      if (at !== undefined && localDayKey(at) !== currentDay) {
        separate(at, `date:n${record.seq}`, into);
      }
      into.push({ kind: "notified", key: `notified:${record.seq}`, event: record });
    }
  };
  const before = new Map<number, TimelineMark[]>();
  input.entries.forEach((entry, index) => {
    const marks: TimelineMark[] = [];
    placeRecords(entry.seq, marks);
    const at = parse(entryTime(entry, input.userTimes));
    if (
      at !== undefined &&
      localDayKey(at) !== currentDay &&
      (start === undefined || at >= start)
    ) {
      separate(at, `date:e${entry.seq}`, marks);
    }
    if (marks.length > 0) before.set(index, marks);
  });
  const tail: TimelineMark[] = [];
  placeRecords(Number.POSITIVE_INFINITY, tail);
  return { head, before, tail, lastSeparator };
}

// ── 设置页 ──

export const CHECK_INTERVALS: readonly { minutes: number; label: string }[] = [
  { minutes: 30, label: "每 30 分钟" },
  { minutes: 60, label: "每 1 小时" },
  { minutes: 120, label: "每 2 小时" },
  { minutes: 240, label: "每 4 小时" },
  { minutes: 480, label: "每 8 小时" },
  { minutes: 720, label: "每 12 小时" },
];

export const DEFAULT_BRIEFING_TIME = "08:00";
export const DEFAULT_CHECK_MINUTES = 120;

/** 设置页控件能表达的简报计划：每天一次；其他计划照实显示文字，不改写 */
export function briefingTime(plan: SchedulePlan): string | undefined {
  return plan.type === "daily" ? plan.time : undefined;
}

/** 设置页控件能表达的检查计划：固定间隔（值不在选项里时照实显示「每 N 分钟」） */
export function checkMinutes(plan: SchedulePlan): number | undefined {
  return plan.type === "interval" ? plan.minutes : undefined;
}

export function intervalLabel(minutes: number): string {
  return CHECK_INTERVALS.find((item) => item.minutes === minutes)?.label ?? `每 ${minutes} 分钟`;
}

/** 某类助理任务（简报、检查）：模型可能另建同类任务，取最早建的那个 */
export function assistantTask(
  tasks: readonly ScheduleTaskOverview[],
  kind: AssistantTaskKind,
): ScheduleTaskOverview | undefined {
  return tasks
    .filter((task) => (task.kind ?? "reminder") === kind)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
}

export function reminders(tasks: readonly ScheduleTaskOverview[]): ScheduleTaskOverview[] {
  return tasks.filter((task) => (task.kind ?? "reminder") === "reminder");
}

/** 「待确认」：等权限确认，或当前段视图里有待确认的请求或待回答的提问 */
export function assistantPending(
  awaitingApproval: boolean | undefined,
  status: "idle" | "running" | "pending" | undefined,
): boolean {
  return awaitingApproval === true || status === "pending";
}

/** 用户自己发的消息；定时输入和会话回报不算 */
export function isOwnMessage(entry: { schedule?: unknown; sessionReport?: unknown }): boolean {
  return entry.schedule === undefined && entry.sessionReport === undefined;
}

/** 关闭窗口提醒只数用户自己写的待发输入；定时输入由 Core 产生 */
export function userPendingCount(items: readonly { schedule?: unknown }[]): number {
  return items.filter((item) => item.schedule === undefined).length;
}
