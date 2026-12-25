import type { SessionView } from "@nocturne/core/protocol";

/**
 * 本客户端发出、尚未重启的消息（ADR-0056 修订 2026-12-25）。
 * 只留在内存里，不写日志和协议；正式条目的 key 是 `u:<messageId>`。
 */
const sent = new Map<string, Set<string>>();

export function rememberSentKeys(sessionId: string, keys: Iterable<string>): void {
  let ids = sent.get(sessionId);
  for (const key of keys) {
    if (!key.startsWith("u:")) continue;
    ids ??= new Set<string>();
    sent.set(sessionId, ids);
    ids.add(key.slice(2));
  }
}

export function forgetSessionSends(sessionId: string): void {
  sent.delete(sessionId);
}

/** 本轮里有这台设备发出的用户消息（中途插入也算） */
export function sentByThisDevice(sessionId: string, view: SessionView, turnId: string): boolean {
  const ids = sent.get(sessionId);
  if (ids === undefined || ids.size === 0) return false;
  return view.entries.some(
    (entry) => entry.kind === "user" && entry.turnId === turnId && ids.has(entry.key.slice(2)),
  );
}

/** 本轮里有别处发来的用户消息（不是聊天软件，也不是程序写入的回报等） */
export function sentByOtherDevice(sessionId: string, view: SessionView, turnId: string): boolean {
  if (sentByThisDevice(sessionId, view, turnId)) return false;
  const ids = sent.get(sessionId);
  return view.entries.some(
    (entry) =>
      entry.kind === "user" &&
      entry.turnId === turnId &&
      entry.channel === undefined &&
      entry.schedule === undefined &&
      entry.sessionReport === undefined &&
      entry.subagent === undefined &&
      entry.backgroundShell === undefined &&
      entry.suiteReport === undefined &&
      entry.dispatch === undefined &&
      entry.openArtifactWake === undefined &&
      !ids?.has(entry.key.slice(2)),
  );
}
