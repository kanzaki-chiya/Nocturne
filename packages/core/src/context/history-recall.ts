import { effectiveEvents, type DurableEvent, type HistoryEntry } from "../protocol/index.js";
import {
  HISTORY_READ_DEFAULT_CHARS,
  HISTORY_SEARCH_DEFAULT_LIMIT,
  type HistoryAccess,
  type HistoryReadInput,
  type HistoryReadPage,
  type HistorySearchHit,
  type HistorySearchInput,
  type HistorySearchPage,
} from "../protocol/history-recall.js";
import { historySearchSnippet, historySearchText } from "../protocol/history-search-text.js";
import { renderTranscript } from "./build.js";

/** Stops a page between assistant steps, keeping parallel calls and all their results together. */
export function readHistory(
  events: readonly DurableEvent[],
  entries: readonly HistoryEntry[],
  { fromSeq, toSeq = events.at(-1)?.seq, maxChars = HISTORY_READ_DEFAULT_CHARS }: HistoryReadInput,
): HistoryReadPage | { error: string } {
  if (
    toSeq === undefined ||
    toSeq < fromSeq ||
    !events.some((event) => event.seq === fromSeq) ||
    !events.some((event) => event.seq === toSeq)
  ) {
    const range = events.length === 0 ? "无" : `${events[0]?.seq}–${events.at(-1)?.seq}`;
    return { error: `历史范围无效。当前有效 seq 范围为 ${range}，回退撤销的事件不可读取。` };
  }

  const resultIndexes = new Map<string, number>();
  for (const [index, entry] of entries.entries()) {
    if (entry.kind === "tool") resultIndexes.set(entry.callId, index);
  }

  const parts: string[] = [];
  let chars = 0;
  for (let start = 0; start < entries.length;) {
    const first = entries[start];
    if (first === undefined || first.seq > toSeq) break;
    let end = start;
    for (let index = start; index <= end; index++) {
      const entry = entries[index];
      if (entry?.kind !== "assistant") continue;
      for (const call of entry.toolCalls) {
        end = Math.max(end, resultIndexes.get(call.callId) ?? end);
      }
    }
    if ((entries[end]?.seq ?? first.seq) >= fromSeq) {
      const text = renderTranscript(entries.slice(start, end + 1), "", undefined, true);
      if (text !== "") {
        const needed = text.length + (parts.length === 0 ? 0 : 2);
        if (chars + needed > maxChars) {
          if (parts.length === 0) {
            return {
              error: `seq ${first.seq} 起的完整条目需要 ${needed} 字符，超过 maxChars=${maxChars}。`,
            };
          }
          return { text: parts.join("\n\n"), nextSeq: first.seq };
        }
        parts.push(text);
        chars += needed;
      }
    }
    start = end + 1;
  }
  return { text: parts.join("\n\n") };
}

export function searchHistory(
  events: readonly DurableEvent[],
  { query, before, limit = HISTORY_SEARCH_DEFAULT_LIMIT }: HistorySearchInput,
): HistorySearchPage {
  const lower = query.toLowerCase();
  const hits: HistorySearchHit[] = [];
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event === undefined || (before !== undefined && event.seq >= before)) continue;
    // ADR-0137：嵌套调用的结果不在模型可见历史里，history_read 读不到，搜索也不命中
    if (event.type === "tool.completed" && event.payload.parentCallId !== undefined) continue;
    const text =
      event.type === "context.compacted" && event.payload.kind === "summary"
        ? event.payload.summary
        : historySearchText(event);
    if (!text?.toLowerCase().includes(lower)) continue;
    if (hits.length === limit) return { hits, hasMore: true };
    const snippet = historySearchSnippet(text, query, 500);
    const match = { seq: event.seq, snippet: snippet.text, ranges: snippet.ranges };
    switch (event.type) {
      case "message.user":
        hits.push({ ...match, kind: "user" });
        break;
      case "message.assistant":
        hits.push({ ...match, kind: "assistant" });
        break;
      case "tool.completed":
        hits.push({ ...match, kind: "tool", name: event.payload.name });
        break;
      case "context.compacted":
        hits.push({ ...match, kind: "summary" });
        break;
    }
  }
  return { hits, hasMore: false };
}

export function createHistoryAccess(source: {
  durableEvents(): readonly DurableEvent[];
  state(): { history: readonly HistoryEntry[] };
}): HistoryAccess {
  const beforeCall = (callId: string): DurableEvent[] => {
    const active = effectiveEvents(source.durableEvents());
    // The current assistant step has an unsettled call. Exclude that entire step so
    // explicit bounds, default bounds, and search all see the same closed prefix.
    const step = active.findLastIndex(
      (event) =>
        event.type === "message.assistant" &&
        event.payload.toolCalls.some((call) => call.callId === callId),
    );
    return step < 0 ? [] : active.slice(0, step);
  };
  return {
    read(input, callId) {
      const events = beforeCall(callId);
      const end = events.at(-1)?.seq ?? 0;
      return readHistory(
        events,
        source
          .state()
          .history.filter((entry) => entry.seq <= end && !(entry.kind === "user" && entry.opening)),
        input,
      );
    },
    search: (input, callId) => searchHistory(beforeCall(callId), input),
  };
}
