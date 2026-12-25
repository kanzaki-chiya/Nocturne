/**
 * 桌面和手机助理对话按输入分组，决定简报卡片、会话行和回复操作（ADR-0147 第 6 节）。
 */
import {
  inlineFilesOfTool,
  type AssistantEntry,
  type ToolEntry,
  type ViewEntry,
} from "@nocturne/core/protocol";

import { dateSeparatorLabel } from "./assistant-ui";
import { formatLocalClock } from "./local-time";

const SESSION_LINK = /^nocturne:\/\/session\/([^/?#\s]+)$/;

/** 助理回复里指向会话的链接（ADR-0147 修订第 6 节） */
export function sessionLinkId(href: string): string | undefined {
  return SESSION_LINK.exec(href)?.[1];
}

const toolName = (entry: ToolEntry) => entry.target?.name ?? entry.name;

/** 工具行里带有给用户看的内容（内嵌页面、作品、提问的回答），始终显示 */
function showsContent(entry: ToolEntry): boolean {
  return (
    (toolName(entry) === "ask_user" && entry.status === "ok") ||
    inlineFilesOfTool(entry).length > 0 ||
    entry.result?.artifact !== undefined
  );
}

/** 成功的 session_start、session_send 对应的会话 */
function dispatchedSession(entry: ToolEntry): string | undefined {
  if (entry.status !== "ok") return undefined;
  const name = toolName(entry);
  if (
    name === "session_manage" &&
    (entry.result?.output as { watching?: boolean } | undefined)?.watching === true
  )
    return (entry.result?.output as { sessionId: string }).sessionId;
  const source =
    name === "session_start"
      ? entry.result?.output
      : name === "session_send"
        ? (entry.target?.input ?? entry.input)
        : undefined;
  const id = (source as { sessionId?: unknown } | null | undefined)?.sessionId;
  return typeof id === "string" ? id : undefined;
}

export interface ChatGroup {
  turnIds: ReadonlySet<string>;
  running: boolean;
  /** 最后一条有文字的回复：复制和时间取它 */
  reply: AssistantEntry | undefined;
  /** 本组里派过活的会话，按首次出现的顺序，不重复 */
  sessions: string[];
  /** 已结束的简报：回复放进卡片 */
  briefing: { clock: string } | undefined;
}

export interface ChatPlan {
  groups: ChatGroup[];
  /** 不显示的条目 */
  hidden: ReadonlySet<string>;
  /** 放进简报卡片的条目 → 时刻 */
  cards: ReadonlyMap<string, { clock: string }>;
  /** 条目 key → 排在它后面的那一组的尾部 */
  tails: ReadonlyMap<string, ChatGroup>;
  /** 正在进行的一组：尾部排在实时内容之后 */
  active: ChatGroup | undefined;
}

export function planChat(input: {
  entries: readonly ViewEntry[];
  running: boolean;
  /** 手机上不显示定时触发消息（ADR-0147 修订第 6 节） */
  hideScheduleTrigger?: boolean | undefined;
}): ChatPlan {
  const { entries } = input;
  const slices: ViewEntry[][] = [];
  for (const entry of entries) {
    const head = slices.at(-1)?.[0];
    const leavesBriefing =
      head?.kind === "user" &&
      head.schedule?.kind === "briefing" &&
      entry.kind === "user" &&
      !entry.sessionReport &&
      !entry.subagent &&
      !entry.backgroundShell;
    if ((entry.kind === "user" && !entry.steer) || leavesBriefing || slices.length === 0)
      slices.push([]);
    slices.at(-1)?.push(entry);
  }
  const hidden = new Set<string>();
  for (const entry of entries) {
    if (entry.kind === "user" && (entry.backgroundShell || entry.subagent)) hidden.add(entry.key);
    if (input.hideScheduleTrigger && entry.kind === "user" && entry.schedule) hidden.add(entry.key);
    if (entry.kind === "assistant" && entry.text.trim() === "") hidden.add(entry.key);
    if (
      entry.kind === "notice" &&
      (entry.subtype === "compacted" ||
        (entry.subtype === "turn_end" &&
          (entry.payload as { reason?: string } | undefined)?.reason === "aborted"))
    )
      hidden.add(entry.key);
  }
  const cards = new Map<string, { clock: string }>();
  const tails = new Map<string, ChatGroup>();
  const groups: ChatGroup[] = [];
  let active: ChatGroup | undefined;

  slices.forEach((items, index) => {
    const running = input.running && index === slices.length - 1;
    const tools = items.filter((item) => item.kind === "tool");
    const replies = items.filter((item) => item.kind === "assistant");
    const reply = replies.findLast((item) => item.text.trim() !== "");
    const head = items[0];
    const schedule = head?.kind === "user" ? head.schedule : undefined;
    const group: ChatGroup = {
      turnIds: new Set(replies.map((item) => item.turnId)),
      running,
      reply,
      sessions: [
        ...new Set(tools.map(dispatchedSession).filter((id): id is string => id !== undefined)),
      ],
      briefing:
        schedule?.kind === "briefing" && reply !== undefined && !running
          ? { clock: formatLocalClock(new Date(schedule.scheduledAt)) }
          : undefined,
    };
    groups.push(group);
    if (group.briefing && reply && head) {
      cards.set(reply.key, group.briefing);
      hidden.add(head.key);
    }
    for (const tool of tools) if (!showsContent(tool)) hidden.add(tool.key);
    if (running) active = group;
    else if (reply || group.sessions.length > 0) {
      // 尾随工具可能各占一个手机虚拟列表节点，操作行要和回复在同一节点里。
      const end = items.findLast((item) => !hidden.has(item.key)) ?? items.at(-1);
      if (end) tails.set(end.key, group);
    }
  });
  return { groups, hidden, cards, tails, active };
}

/** 对话页的日期：今天、昨天，其余沿用日期分隔的写法 */
export function chatDateLabel(at: Date, now: Date): string {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (at.toDateString() === now.toDateString()) return "今天";
  if (at.toDateString() === yesterday.toDateString()) return "昨天";
  return dateSeparatorLabel(at, now);
}
