import type {
  AssistantEntry,
  SessionView,
  TurnChanges,
  UserEntry,
  ViewEntry,
} from "@nocturne/core/protocol";

interface TurnEnd {
  last: string;
  reply?: AssistantEntry;
  change?: TurnChanges;
}

/** 按显示顺序定位轮末，同时保留复制、时间和批准所用的最后一段文字。 */
export function turnEndAnchors(
  entries: readonly ViewEntry[],
  users: readonly UserEntry[],
  changes: ReadonlyMap<number, TurnChanges> | undefined,
  currentTurn: SessionView["currentTurn"],
  options: { keepReplyAtText?: boolean; hasReasoning?: (messageId: string) => boolean } = {},
) {
  const turns = new Map<number | string, TurnEnd>();
  let user: UserEntry | undefined;
  let nextUser = 0;
  for (const entry of entries) {
    if (entry.kind === "notice") continue;
    if (entry.kind === "user") {
      user = entry;
      nextUser++;
      if (currentTurn && nextUser === users.length) break;
      const change = changes?.get(user.seq);
      const turn: TurnEnd = { last: user.key };
      if (change && (change.files.length || change.untrackedCalls)) turn.change = change;
      turns.set(user.seq, turn);
      continue;
    }
    // 子命令可能插到它所属的用户消息之前。该消息自身已在它后面，不能让它占用上一轮的位置。
    if (entry.kind === "tool" && entry.seq >= (users[nextUser]?.seq ?? Infinity)) continue;
    const id = user?.seq ?? entry.turnId;
    const turn = turns.get(id);
    if (entry.kind === "assistant" && entry.text.trim() !== "") {
      if (entry.turnId === currentTurn?.turnId) continue;
      if (turn) {
        turn.reply = entry;
        turn.last = entry.key;
      } else {
        // 没有前置用户消息的片段仍按 turnId 分组。
        turns.set(id, { last: entry.key, reply: entry });
      }
    } else if (
      turn &&
      (entry.kind === "tool" || entry.reasoning !== "" || options.hasReasoning?.(entry.messageId))
    ) {
      turn.last = entry.key;
    }
  }

  const changesByKey = new Map<string, TurnChanges>();
  const repliesByKey = new Map<string, AssistantEntry>();
  let latestReplyKey: string | undefined;
  for (const { last, reply, change } of turns.values()) {
    const key = options.keepReplyAtText && reply ? reply.key : last;
    if (change) changesByKey.set(key, change);
    if (reply) {
      repliesByKey.set(key, reply);
      latestReplyKey = reply.key;
    }
  }
  return { changesByKey, repliesByKey, latestReplyKey };
}
