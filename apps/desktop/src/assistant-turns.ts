/**
 * 助理对话页的分组规则（ADR-0147 修订第 6 节）：一条输入和它之后的内容为一组，决定过程收起、
 * 简报卡片和会话行。纯函数，不依赖 React；手机不用这里的规则。
 */
import {
  inlineFilesOfTool,
  isHiddenToolResult,
  type AssistantEntry,
  type ToolEntry,
  type ViewEntry,
} from "@nocturne/core/protocol";

import { dateSeparatorLabel, isDeliveredNotifyTool } from "./assistant-ui";
import { formatLocalClock } from "./local-time";

const SESSION_LINK = /^nocturne:\/\/session\/([^/?#\s]+)$/;

/** 助理回复里指向会话的链接（ADR-0147 修订第 6 节） */
export function sessionLinkId(href: string): string | undefined {
  return SESSION_LINK.exec(href)?.[1];
}

const toolName = (entry: ToolEntry) => entry.target?.name ?? entry.name;

/** 工具行里带有给用户看的内容（内嵌页面、作品、提问的回答），不算过程，始终显示 */
function showsContent(entry: ToolEntry): boolean {
  return (
    toolName(entry) === "ask_user" ||
    inlineFilesOfTool(entry).length > 0 ||
    entry.result?.artifact !== undefined
  );
}

/** 成功的 session_start、session_send 对应的会话 */
function dispatchedSession(entry: ToolEntry): string | undefined {
  if (entry.status !== "ok") return undefined;
  const name = toolName(entry);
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
  key: string;
  seqs: ReadonlySet<number>;
  turnIds: ReadonlySet<string>;
  running: boolean;
  /** 有可以收起的过程 */
  process: boolean;
  expanded: boolean;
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
  /** 思考块不显示的助理条目 */
  noThink: ReadonlySet<string>;
  /** 放进简报卡片的条目 → 时刻 */
  cards: ReadonlyMap<string, { clock: string }>;
  /** 条目 key → 排在它后面的那一组的尾部 */
  tails: ReadonlyMap<string, ChatGroup>;
  /** 正在进行的一组：尾部排在实时内容之后 */
  active: ChatGroup | undefined;
}

export function planChat(input: {
  part: string;
  entries: readonly ViewEntry[];
  running: boolean;
  /** 已经有正在接收的回复或工具调用：前面的步骤都不再是当前这一步 */
  live?: boolean | undefined;
  /** 用户手动展开或收起过的组 */
  toggled: Readonly<Record<string, boolean>>;
  /** 搜索命中的条目：所在的组自动展开 */
  targets?: readonly (number | undefined)[] | undefined;
}): ChatPlan {
  const { entries, toggled } = input;
  const slices: { key: string; items: ViewEntry[] }[] = [];
  for (const entry of entries) {
    if (entry.kind === "user" || slices.length === 0)
      slices.push({
        key: `${input.part}:${entry.kind === "user" ? entry.seq : "start"}`,
        items: [],
      });
    slices.at(-1)?.items.push(entry);
  }
  if (slices.length === 0 && input.running) slices.push({ key: `${input.part}:start`, items: [] });
  const hidden = new Set<string>();
  const noThink = new Set<string>();
  const cards = new Map<string, { clock: string }>();
  const tails = new Map<string, ChatGroup>();
  const groups: ChatGroup[] = [];
  let active: ChatGroup | undefined;
  // 换段时写进新段开头的摘要：分段不显示给用户
  const seed = entries[0];
  if (seed?.kind === "notice" && seed.subtype === "compacted") hidden.add(seed.key);
  slices.forEach(({ key, items }, index) => {
    const running = input.running && index === slices.length - 1;
    const seqs = new Set<number>();
    for (const item of items) {
      seqs.add(item.seq);
      if (item.kind === "tool" && item.completedSeq !== undefined) seqs.add(item.completedSeq);
    }
    const tools = items.filter((item) => item.kind === "tool");
    const replies = items.filter((item) => item.kind === "assistant");
    const thinking = replies.filter((item) => item.reasoning !== "");
    const steps = tools.filter(
      (item) =>
        item.status !== "error" &&
        !showsContent(item) &&
        !isDeliveredNotifyTool(item) &&
        !isHiddenToolResult(item.status, item.result?.error?.code),
    );
    const expanded =
      toggled[key] ?? input.targets?.some((seq) => seq !== undefined && seqs.has(seq)) ?? false;
    const reply = replies.findLast((item) => item.text.trim() !== "");
    const head = items[0];
    const schedule = head?.kind === "user" ? head.schedule : undefined;
    const group: ChatGroup = {
      key,
      seqs,
      turnIds: new Set(replies.map((item) => item.turnId)),
      running,
      process: steps.length > 0 || thinking.length > 0,
      expanded,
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
    if (!expanded) {
      // 进行中只留当前这一步：正在运行的工具，或刚刚结束、后面还没有新内容的那一步
      const last = running && !input.live ? items.at(-1) : undefined;
      for (const step of steps)
        if (step !== last && !(running && ["running", "awaiting_permission"].includes(step.status)))
          hidden.add(step.key);
      for (const item of thinking)
        if (item !== last || item.text.trim() !== "") noThink.add(item.key);
    }
    if (running) active = group;
    else {
      const end = items.at(-1);
      if (end) tails.set(end.key, group);
    }
  });
  return { groups, hidden, noThink, cards, tails, active };
}

/** 对话页的日期：今天、昨天，其余沿用日期分隔的写法 */
export function chatDateLabel(at: Date, now: Date): string {
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (at.toDateString() === now.toDateString()) return "今天";
  if (at.toDateString() === yesterday.toDateString()) return "昨天";
  return dateSeparatorLabel(at, undefined, now);
}
