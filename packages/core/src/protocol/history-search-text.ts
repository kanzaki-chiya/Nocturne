import type { DurableEvent } from "./events.js";
import type { HistorySearchRange } from "./history-recall.js";
import { unwrapEnsemblePostText } from "./ensemble.js";
import { userEntryText } from "./view.js";
import { formatQuestionAnswers } from "./question.js";

const SNIPPET_BEFORE = 14;
const SNIPPET_AFTER = 160;

function matchRanges(text: string, lowerQuery: string): HistorySearchRange[] {
  const lower = text.toLowerCase();
  const ranges: HistorySearchRange[] = [];
  let offset = 0;
  while (offset <= lower.length - lowerQuery.length) {
    const start = lower.indexOf(lowerQuery, offset);
    if (start < 0) break;
    ranges.push({ start, end: start + lowerQuery.length });
    offset = start + lowerQuery.length;
  }
  return ranges;
}

export function historySearchSnippet(
  text: string,
  query: string,
  maxMatchChars = query.length,
): { text: string; ranges: HistorySearchRange[] } {
  const lowerQuery = query.toLowerCase();
  const normalized = text.replace(/\s+/g, " ").trim();
  // Keep the original whitespace if collapsing it would hide the match.
  const source = normalized.toLowerCase().includes(lowerQuery) ? normalized : text;
  const first = source.toLowerCase().indexOf(lowerQuery);
  const start = Math.max(0, first - SNIPPET_BEFORE);
  const end = Math.min(
    source.length,
    first + Math.min(query.length, maxMatchChars) + SNIPPET_AFTER,
  );
  const prefix = start > 0 ? "…" : "";
  const suffix = end < source.length ? "…" : "";
  const body = source.slice(start, end);
  const ranges = matchRanges(body, lowerQuery).map((range) => ({
    start: range.start + prefix.length,
    end: range.end + prefix.length,
  }));
  return { text: `${prefix}${body}${suffix}`, ranges };
}

export function historySearchText(event: DurableEvent): string | undefined {
  if (event.type === "external.question") {
    return formatQuestionAnswers(event.payload.questions, event.payload.answers ?? []);
  }
  if (event.type === "external.update") {
    const { sessionUpdate, content } = event.payload.update;
    if (
      sessionUpdate === "agent_message_chunk" &&
      content !== null &&
      typeof content === "object" &&
      "text" in content &&
      typeof content.text === "string"
    ) {
      return content.text;
    }
    return undefined;
  }
  if (event.type === "message.user") {
    if (event.payload.ensembleQuietReminder === true || event.payload.opening) return undefined;
    const text = userEntryText(event.payload);
    return event.payload.ensemble === undefined ? text : unwrapEnsemblePostText(text);
  }
  if (event.type === "message.assistant") {
    return event.payload.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
  }
  if (event.type === "tool.completed") return event.payload.modelContent;
  return undefined;
}
