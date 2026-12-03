import type { TurnChanges, UserEntry, ViewEntry } from "@nocturne/core/protocol";

/** Assign each change card using the user-message sequence ranges and the displayed entry order. */
export function turnChangeAnchors(
  entries: readonly ViewEntry[],
  users: readonly UserEntry[],
  changes: ReadonlyMap<number, TurnChanges> | undefined,
  currentTurn: boolean,
): Map<string, TurnChanges> {
  const result = new Map<string, TurnChanges>();
  if (changes === undefined || changes.size === 0) return result;

  const turns = users.map((user, index) => {
    const change = changes.get(user.seq);
    return {
      start: user.seq,
      end: users[index + 1]?.seq ?? Infinity,
      change:
        change !== undefined &&
        (change.files.length > 0 || change.untrackedCalls) &&
        !(currentTurn && index === users.length - 1)
          ? change
          : undefined,
      last: undefined as string | undefined,
      assistant: undefined as string | undefined,
    };
  });

  const firstSeq = users[0]?.seq ?? Infinity;
  let index = 0;
  for (const entry of entries) {
    if (entry.seq < firstSeq) continue;
    const next = turns[index + 1];
    if (next !== undefined && entry.seq >= next.start && entry.seq < next.end) index += 1;
    const current = turns[index];
    if (current === undefined || entry.seq < current.start || entry.seq >= current.end) {
      // Nested tool rows can be inserted before rows with lower event sequences.
      let low = 0;
      let high = turns.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (entry.seq < (turns[mid]?.start ?? Infinity)) high = mid;
        else low = mid + 1;
      }
      index = low - 1;
    }
    const turn = turns[index];
    if (turn?.change === undefined) continue;
    turn.last = entry.key;
    if (entry.kind === "assistant" && entry.text.trim() !== "") turn.assistant = entry.key;
  }

  for (const turn of turns) {
    const key = turn.assistant ?? turn.last;
    if (turn.change !== undefined && key !== undefined) result.set(key, turn.change);
  }
  return result;
}
