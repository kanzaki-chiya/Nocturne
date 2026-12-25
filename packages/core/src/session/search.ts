import { setImmediate } from "node:timers/promises";

import { fsErrorCode, type DirEntry, type FileStat, type Platform } from "../platform/index.js";
import type { DurableEvent } from "../protocol/events.js";
import { historySearchSnippet, historySearchText } from "../protocol/history-search-text.js";
import { assistantAnswers } from "../protocol/question.js";
import { conversationRewindTarget } from "../protocol/rewind.js";
import { decodeDurableEvent } from "../protocol/schema.js";
import { visibleSessionTitle } from "../protocol/session-title.js";
import {
  LIST_HEAD_BYTES,
  summarizeLogEvent,
  type SessionLogSummary,
  type SessionSummarySidecars,
} from "./store.js";
import type { SessionSearchOptions, SessionSearchResult, SessionSummary } from "./types.js";

const RESULT_LIMIT = 200;
const FILE_CONCURRENCY = 4;
const FILE_SUFFIX = ".jsonl";
const EVENT_TYPE_PREFIX = /^\s*\{\s*"type"\s*:\s*"([a-z_.]+)"/;
const BODY_TYPES = new Set([
  "session.config_changed",
  "session.rewound",
  "session.titled",
  "message.user",
  "message.assistant",
  "external.update",
  "external.question",
]);

interface BodyEntry {
  seq: number;
  text: string;
}

interface SearchLog {
  stat: FileStat;
  end: number;
  sessionId?: string | undefined;
  external: boolean;
  assistant: boolean;
  questions: Map<string, unknown>;
  head: SessionLogSummary;
  fallback: SessionLogSummary;
  body: BodyEntry[];
  hasTools: boolean;
}

interface SearchFile {
  entry: DirEntry;
  stat: FileStat;
  hasTitle: boolean;
  hasArchive: boolean;
}

interface ToolCandidate {
  file: SearchFile;
  summary: Pick<SessionSummary, "id" | "mtimeMs">;
  titleIndex: number | undefined;
  prefixEnd: number;
  cutoff: number;
  tailMatch: ToolMatch | undefined;
}

type ToolMatch = Pick<SessionSearchResult, "snippet" | "ranges"> & { seq: number };

// An ASCII word in the decoded text must also occur in the raw string, unless
// a Unicode escape supplies a letter or lowercasing expands U+0130 to i + dot.
// Unicode regexp folding includes Kelvin sign, which lowercases to ASCII k.
function toolPrefilter(lowerQuery: string): (line: string) => boolean {
  let word = "";
  for (const [part] of lowerQuery.matchAll(/[a-z0-9]+/g)) {
    if (part.length > word.length) word = part;
  }
  if (word === "") {
    const han = /\p{Script=Han}+/u.exec(lowerQuery)?.[0];
    return han === undefined ? () => true : (line) => line.includes(han) || line.includes("\\u");
  }
  const literal = new RegExp(word, word.includes("k") ? "iu" : "i");
  const checkDottedI = word.includes("i");
  return (line) =>
    literal.test(line) || line.includes("\\u") || (checkDottedI && line.includes("İ"));
}

function decode(line: string): DurableEvent | undefined {
  try {
    return decodeDurableEvent(line);
  } catch {
    // 单行损坏或较新的事件类型不会影响其他命中。
    return undefined;
  }
}

function excerpt(result: SessionSearchResult, hit: BodyEntry, query: string): SessionSearchResult {
  const { text, ranges } = historySearchSnippet(hit.text, query);
  return { ...result, snippet: text, ranges, seq: hit.seq };
}

function matchTool(event: DurableEvent, query: string, lowerQuery: string): ToolMatch | undefined {
  const text = historySearchText(event);
  if (text?.toLowerCase().includes(lowerQuery) !== true) return undefined;
  const { text: snippet, ranges } = historySearchSnippet(text, query);
  return { snippet: Buffer.from(snippet, "utf16le").toString("utf16le"), ranges, seq: event.seq };
}

function sameFile(a: FileStat, b: FileStat): boolean {
  return a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

function yieldAfterSlice(signal: AbortSignal): () => Promise<void> | undefined {
  let deadline = performance.now() + 8;
  return () => {
    signal.throwIfAborted();
    if (performance.now() < deadline) return undefined;
    return setImmediate(undefined, { signal }).then(() => {
      deadline = performance.now() + 8;
    });
  };
}

/** 带缓冲前缀的有界并发遍历。consume 返回 false 时停止领取新文件。 */
async function visitInOrder<T, R>(
  items: readonly T[],
  signal: AbortSignal,
  visit: (item: T) => Promise<R>,
  consume: (result: R) => boolean,
): Promise<void> {
  let start = 0;
  let frontier = 0;
  let stopped = false;
  const completed = new Map<number, { result: R }>();
  function deliver(index: number, result: R): void {
    if (stopped) return;
    completed.set(index, { result });
    for (let next = completed.get(frontier); next !== undefined; next = completed.get(frontier)) {
      completed.delete(frontier++);
      if (!consume(next.result)) {
        stopped = true;
        return;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(FILE_CONCURRENCY, items.length) }, async () => {
      while (!stopped && start < items.length) {
        signal.throwIfAborted();
        const index = start++;
        const item = items[index];
        if (item === undefined) return;
        const result = await visit(item);
        signal.throwIfAborted();
        deliver(index, result);
      }
    }),
  );
}

export function createSessionSearch(
  platform: Platform,
  sidecars: SessionSummarySidecars,
  sessionsDir: string,
  prefilter = toolPrefilter,
) {
  const { fs } = platform;
  const logs = new Map<string, SearchLog>();

  async function listFiles(signal: AbortSignal): Promise<SearchFile[]> {
    const entries = await fs.readdir(sessionsDir).catch((error: unknown) => {
      if (fsErrorCode(error) === "ENOENT") return [];
      throw error;
    });
    const candidates = entries.filter(
      ({ type, name }) => type === "file" && name.endsWith(FILE_SUFFIX),
    );
    const present = new Set(candidates.map(({ path }) => path));
    const names = new Set(entries.map(({ name }) => name));
    signal.throwIfAborted();
    for (const file of logs.keys()) if (!present.has(file)) logs.delete(file);
    const files: SearchFile[] = [];
    await visitInOrder(
      candidates,
      signal,
      async (entry) => {
        const stat = await fs.stat(entry.path).catch(() => undefined);
        if (stat?.type !== "file") return undefined;
        const id = entry.name.slice(0, -FILE_SUFFIX.length);
        return {
          entry,
          stat,
          hasTitle: names.has(`${id}.title.json`),
          hasArchive: names.has(`${id}.archive.json`),
        };
      },
      (file) => {
        if (file !== undefined) files.push(file);
        return true;
      },
    );
    return files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  }

  async function refresh(
    { entry, stat }: SearchFile,
    match: (event: DurableEvent) => ToolMatch | undefined,
    couldMatch: (line: string) => boolean,
    signal: AbortSignal,
  ) {
    const cached = logs.get(entry.path);
    const same = cached !== undefined && sameFile(cached.stat, stat);
    if (same && cached.stat.size === stat.size && cached.stat.mtimeMs === stat.mtimeMs) {
      return { log: cached, prefixEnd: cached.hasTools ? cached.end : 0, cutoff: Infinity };
    }
    const previous = same && cached.stat.size < stat.size && cached.end > 0 ? cached : undefined;
    const log: SearchLog = {
      stat,
      end: previous?.end ?? 0,
      sessionId: previous?.sessionId,
      external: previous?.external ?? false,
      assistant: previous?.assistant ?? false,
      questions: new Map(previous?.questions),
      head: { ...previous?.head },
      fallback: { ...previous?.fallback },
      body: previous?.body.slice() ?? [],
      hasTools: previous?.hasTools ?? false,
    };
    const yieldSlice = yieldAfterSlice(signal);
    let tailMatch: ToolMatch | undefined;
    let cutoff = Infinity;
    for await (const { text, end } of fs.readLines(entry.path, signal, {
      start: log.end,
      end: stat.size,
    })) {
      const pause = yieldSlice();
      if (pause !== undefined) await pause;
      if (log.end === 0) {
        const first = decode(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
        log.end = end;
        if (
          first?.type === "session.created" &&
          first.payload.parent === undefined &&
          first.payload.suite?.role !== "coordinator" &&
          first.sessionId === entry.name.slice(0, -FILE_SUFFIX.length)
        ) {
          log.sessionId = first.sessionId;
          log.external = first.payload.agent !== undefined;
          log.assistant = first.payload.assistant !== undefined;
        } else {
          break;
        }
        continue;
      }
      if (log.sessionId === undefined) break;
      log.end = end;
      const type = EVENT_TYPE_PREFIX.exec(text)?.[1];
      if (log.assistant && (type === "tool.started" || type === "tool.completed")) {
        if (type === "tool.started" && !text.includes("ask_user")) continue;
        const event = decode(text);
        if (event?.type === "tool.started") {
          const p = event.payload;
          if ((p.target?.name ?? p.name) === "ask_user")
            log.questions.set(p.callId, p.target?.input ?? p.input);
        } else if (event?.type === "tool.completed") {
          const p = event.payload;
          const input = log.questions.get(p.callId);
          log.questions.delete(p.callId);
          if (p.status === "ok" && (input !== undefined || p.name === "ask_user")) {
            const visible = assistantAnswers(input, p.output)
              .map((line) => line.text)
              .join("\n");
            if (visible) log.body.push({ seq: event.seq, text: visible });
          }
        }
        continue;
      }
      if (type === "tool.completed") {
        log.hasTools = true;
        if (tailMatch !== undefined || !couldMatch(text)) continue;
      } else if (type !== undefined && !BODY_TYPES.has(type)) continue;
      const event = decode(text);
      if (event === undefined) continue;
      if (event.type === "tool.completed") {
        if (log.assistant) continue;
        log.hasTools = true;
        tailMatch ??= match(event);
        continue;
      }
      if (
        event.type === "session.config_changed" &&
        event.payload.agent !== undefined &&
        !log.external
      ) {
        log.external = true;
        if (log.head.sawUser === true) log.fallback = { ...log.head };
      }
      if (end <= LIST_HEAD_BYTES) {
        summarizeLogEvent(log.head, event);
      }
      if (log.external || log.head.sawUser !== true) summarizeLogEvent(log.fallback, event);
      const target = conversationRewindTarget(event);
      if (target !== undefined) {
        log.body = log.body.filter(({ seq }) => seq < target);
        cutoff = Math.min(cutoff, target);
        if (tailMatch !== undefined && tailMatch.seq >= target) tailMatch = undefined;
      } else {
        // ADR-0147：到点投递的助理输入正文是内置指令，界面以触发行代替，不进正文索引。
        const bodyText =
          event.type === "message.user" &&
          (event.payload.schedule !== undefined ||
            (log.assistant && (event.payload.backgroundShell || event.payload.subagent)))
            ? undefined
            : historySearchText(event);
        if (bodyText) {
          // V8 may otherwise keep the entire JSON line alive through a sliced string.
          log.body.push({
            seq: event.seq,
            text: Buffer.from(bodyText, "utf16le").toString("utf16le"),
          });
        }
      }
    }
    signal.throwIfAborted();
    if (logs.get(entry.path) === cached) logs.set(entry.path, log);
    return { log, prefixEnd: previous?.hasTools === true ? previous.end : 0, cutoff, tailMatch };
  }

  async function readToolMatch(
    candidate: ToolCandidate,
    match: (event: DurableEvent) => ToolMatch | undefined,
    couldMatch: (line: string) => boolean,
    signal: AbortSignal,
  ): Promise<ToolMatch | undefined> {
    const {
      file: { entry },
      prefixEnd,
      cutoff,
      tailMatch,
    } = candidate;
    if (prefixEnd === 0) return tailMatch;
    const yieldSlice = yieldAfterSlice(signal);
    let hit: ToolMatch | undefined;
    for await (const { text } of fs.readLines(entry.path, signal, { start: 0, end: prefixEnd })) {
      const pause = yieldSlice();
      if (pause !== undefined) await pause;
      const type = EVENT_TYPE_PREFIX.exec(text)?.[1];
      if (
        type !== undefined &&
        type !== "session.rewound" &&
        (hit !== undefined || type !== "tool.completed")
      )
        continue;
      if (type === "tool.completed" && !couldMatch(text)) continue;
      const event = decode(text);
      if (event === undefined) continue;
      if (hit !== undefined) {
        const cutoff = conversationRewindTarget(event);
        if (cutoff !== undefined && hit.seq >= cutoff) hit = undefined;
      } else if (event.type === "tool.completed" && event.seq < cutoff) {
        hit = match(event);
      }
    }
    return hit ?? tailMatch;
  }

  return async (
    query: string,
    options: SessionSearchOptions = {},
  ): Promise<SessionSearchResult[]> => {
    if (query === "") return [];
    const signal = options.signal ?? new AbortController().signal;
    const lowerQuery = query.toLowerCase();
    const couldMatch = prefilter(lowerQuery);
    const match = (event: DurableEvent) => matchTool(event, query, lowerQuery);
    const files = await listFiles(signal);
    const results: SessionSearchResult[] = [];
    const toolCandidates: ToolCandidate[] = [];
    let pending: SessionSearchResult[] = [];
    let updates: SessionSearchResult[] = [];
    let flushScheduled = false;
    const flush = (firstBatchComplete = false) => {
      flushScheduled = false;
      if (signal.aborted || (pending.length === 0 && updates.length === 0 && !firstBatchComplete))
        return;
      options.onProgress?.(pending, {
        ...(updates.length > 0 ? { updates } : {}),
        ...(firstBatchComplete ? { firstBatchComplete: true } : {}),
      });
      pending = [];
      updates = [];
    };
    const scheduleFlush = () => {
      if (flushScheduled) return;
      flushScheduled = true;
      queueMicrotask(() => {
        flush();
      });
    };
    let bodyFound = 0;
    await visitInOrder(
      files,
      signal,
      async (file) => {
        if (bodyFound >= RESULT_LIMIT) return undefined;
        const id = file.entry.name.slice(0, -FILE_SUFFIX.length);
        try {
          const archivedAt =
            file.hasArchive && options.includeArchived !== true
              ? await sidecars.readArchivedAt(id)
              : undefined;
          if (archivedAt !== undefined) return undefined;
          const [scan, customTitle] = await Promise.all([
            refresh(file, match, couldMatch, signal),
            file.hasTitle ? sidecars.readTitle(id) : undefined,
          ]);
          const { log } = scan;
          if (log.sessionId === undefined) return undefined;
          const logSummary = !log.external && log.head.sawUser === true ? log.head : log.fallback;
          const summary: Pick<SessionSummary, "id" | "mtimeMs" | "firstText"> = {
            id: log.sessionId,
            mtimeMs: file.stat.mtimeMs,
            firstText: log.external
              ? visibleSessionTitle(
                  customTitle?.title ?? logSummary.userTitle,
                  logSummary.title,
                  logSummary.firstText,
                )
              : (customTitle?.title ?? logSummary.title ?? logSummary.firstText),
          };
          const result = { sessionId: summary.id, mtimeMs: summary.mtimeMs };
          const hit = log.body.find(({ text }) => text.toLowerCase().includes(lowerQuery));
          const titleMatches = summary.firstText?.toLowerCase().includes(lowerQuery) === true;
          if (hit !== undefined || titleMatches) bodyFound += 1;
          const { prefixEnd, cutoff, tailMatch } = scan;
          return { file, summary, result, hit, titleMatches, prefixEnd, cutoff, tailMatch };
        } catch {
          signal.throwIfAborted();
          return undefined;
        }
      },
      (row) => {
        if (row === undefined) return true;
        const { result, hit, file, summary } = row;
        if (hit !== undefined) {
          const match = excerpt(result, hit, query);
          results.push(match);
          pending.push(match);
          scheduleFlush();
          return results.length < RESULT_LIMIT;
        }
        let titleIndex: number | undefined;
        if (row.titleMatches) {
          titleIndex = results.length;
          results.push(result);
          pending.push(result);
          scheduleFlush();
        }
        const { prefixEnd, cutoff, tailMatch } = row;
        if (prefixEnd > 0 || tailMatch !== undefined) {
          toolCandidates.push({ file, summary, titleIndex, prefixEnd, cutoff, tailMatch });
        }
        return results.length < RESULT_LIMIT;
      },
    );
    signal.throwIfAborted();
    flush(true);
    const candidates =
      results.length === RESULT_LIMIT
        ? toolCandidates.filter(({ titleIndex }) => titleIndex !== undefined)
        : toolCandidates;
    const remaining = RESULT_LIMIT - results.length;
    let found = 0;
    await visitInOrder(
      candidates,
      signal,
      async (candidate) => {
        if (found >= remaining && candidate.titleIndex === undefined) return undefined;
        try {
          const hit = await readToolMatch(candidate, match, couldMatch, signal);
          if (hit !== undefined && candidate.titleIndex === undefined) found += 1;
          return hit === undefined ? undefined : { candidate, hit };
        } catch {
          signal.throwIfAborted();
          return undefined;
        }
      },
      (row) => {
        if (row === undefined) return true;
        const {
          hit,
          candidate: { titleIndex, summary },
        } = row;
        const result = { sessionId: summary.id, mtimeMs: summary.mtimeMs, ...hit };
        if (titleIndex !== undefined) {
          results[titleIndex] = result;
          updates.push(result);
        } else if (results.length < RESULT_LIMIT) {
          results.push(result);
          pending.push(result);
        }
        if (pending.length > 0 || updates.length > 0) scheduleFlush();
        return true;
      },
    );
    signal.throwIfAborted();
    flush();
    return results;
  };
}
