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

export function dateSeparatorLabel(time: Date, now: Date): string {
  const day = pad(time.getMonth() + 1) + "-" + pad(time.getDate());
  return time.getFullYear() === now.getFullYear() ? day : `${time.getFullYear()}-${day}`;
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

/** 没有回复时的通知气泡：标题、正文各占一行；正文已经包含标题时只显示正文 */
export function notificationBubbleText(payload: { title: string; body: string }): string {
  const title = payload.title.trim();
  const body = payload.body.trim();
  if (title === "") return body;
  if (body === "") return title;
  return body.includes(title) ? body : `${title}\n${body}`;
}

/**
 * 通知内容在对话里是否显示：简报只留卡片；同一轮在通知之后还有回复时只显示回复；
 * 提醒始终显示（ADR-0147 修订第 6 节）。
 */
function showsNotification(
  record: AssistantNotifiedEvent,
  entries: readonly ViewEntry[],
  currentTurnId: string | undefined,
): boolean {
  const turnId = record.turnId;
  if (turnId === undefined) return true;
  const schedule = entries.find(
    (entry): entry is Extract<ViewEntry, { kind: "user" }> =>
      entry.kind === "user" && entry.turnId === turnId && entry.schedule !== undefined,
  )?.schedule;
  if (schedule?.kind === "briefing") return false;
  if (schedule?.kind === "reminder") return true;
  if (currentTurnId === turnId) return false;
  return !entries.some(
    (entry) =>
      entry.kind === "assistant" &&
      entry.turnId === turnId &&
      entry.seq > record.seq &&
      entry.text.trim() !== "",
  );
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
  /** 上一段最后一条日期分隔的时间；第一段没有 */
  previousSeparator?: Date | undefined;
  now: Date;
  /** 只有日期变化时才插入分隔。 */
  dayLabel?: ((at: Date, now: Date) => string) | undefined;
  currentTurnId?: string | undefined;
}

export interface Timeline {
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
 * 时间线装饰：跨到新的一天（本地时间）时，在当天第一条
 * 内容前再加一条；`assistant.notified` 按 seq 插到对应位置（忙时直接提醒没有 turnId，
 * 也只按 seq 定位，不并入正在运行的轮次）。`assistant.approval_expired` 已经生成 notice，
 * 这里不重复。
 */
export function buildTimeline(input: TimelineInput): Timeline {
  let lastSeparator = input.previousSeparator;
  const { dayLabel } = input;
  let currentDay = lastSeparator ? localDayKey(lastSeparator) : undefined;
  const separate = (at: Date, key: string, into: TimelineMark[]) => {
    into.push({
      kind: "date",
      key,
      label: dayLabel?.(at, input.now) ?? dateSeparatorLabel(at, input.now),
    });
    lastSeparator = at;
    currentDay = localDayKey(at);
  };
  const records = (input.records ?? [])
    .filter(
      (event): event is AssistantNotifiedEvent =>
        event.type === "assistant.notified" &&
        showsNotification(event, input.entries, input.currentTurnId),
    )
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
    if (at !== undefined && localDayKey(at) !== currentDay) {
      separate(at, `date:e${entry.seq}`, marks);
    }
    if (marks.length > 0) before.set(index, marks);
  });
  const tail: TimelineMark[] = [];
  placeRecords(Number.POSITIVE_INFINITY, tail);
  return { before, tail, lastSeparator };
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
export function isOwnMessage(entry: {
  schedule?: unknown;
  sessionReport?: unknown;
  backgroundShell?: unknown;
  subagent?: unknown;
  opening?: unknown;
  origin?: unknown;
  openArtifactWake?: unknown;
}): boolean {
  return (
    !entry.schedule &&
    !entry.sessionReport &&
    !entry.backgroundShell &&
    !entry.subagent &&
    !entry.opening &&
    !entry.openArtifactWake &&
    entry.origin !== "schedule"
  );
}

/** 关闭窗口提醒只数用户自己写的待发输入；定时输入由 Core 产生 */
export function userPendingCount(items: readonly { schedule?: unknown }[]): number {
  return items.filter((item) => item.schedule === undefined).length;
}
