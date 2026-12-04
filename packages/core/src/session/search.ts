import { setImmediate } from "node:timers/promises";

import { fsErrorCode, type DirEntry, type FileStat, type Platform } from "../platform/index.js";
import type { DurableEvent } from "../protocol/events.js";
import { historySearchSnippet, historySearchText } from "../protocol/history-search-text.js";
import { conversationRewindTarget } from "../protocol/rewind.js";
import { decodeDurableEvent } from "../protocol/schema.js";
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

  async function refresh({ entry, stat }: SearchFile, signal: AbortSignal): Promise<SearchLog> {
    const cached = logs.get(entry.path);
    const same = cached !== undefined && sameFile(cached.stat, stat);
    if (same && cached.stat.size === stat.size && cached.stat.mtimeMs === stat.mtimeMs) {
      return cached;
    }
    const previous = same && cached.stat.size < stat.size && cached.end > 0 ? cached : undefined;
    const log: SearchLog = {
      stat,
      end: previous?.end ?? 0,
      sessionId: previous?.sessionId,
      head: { ...previous?.head },
      fallback: { ...previous?.fallback },
      body: previous?.body.slice() ?? [],
      hasTools: previous?.hasTools ?? false,
    };
    const yieldSlice = yieldAfterSlice(signal);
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
        } else {
          break;
        }
        continue;
      }
      if (log.sessionId === undefined) break;
      log.end = end;
      const type = EVENT_TYPE_PREFIX.exec(text)?.[1];
      if (type === "tool.completed") log.hasTools = true;
      if (type !== undefined && !BODY_TYPES.has(type)) continue;
      const event = decode(text);
      if (event === undefined) continue;
      if (event.type === "tool.completed") {
        log.hasTools = true;
        continue;
      }
      if (end <= LIST_HEAD_BYTES) {
        summarizeLogEvent(log.head, event);
      }
      if (log.head.sawUser !== true) summarizeLogEvent(log.fallback, event);
      const cutoff = conversationRewindTarget(event);
      if (cutoff !== undefined) {
        log.body = log.body.filter(({ seq }) => seq < cutoff);
      } else {
        const bodyText = historySearchText(event);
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
    return log;
  }

  async function readToolMatch(
    candidate: ToolCandidate,
    lowerQuery: string,
    signal: AbortSignal,
  ): Promise<BodyEntry | undefined> {
    const { entry, stat } = candidate.file;
    const yieldSlice = yieldAfterSlice(signal);
    let hit: BodyEntry | undefined;
    for await (const { text } of fs.readLines(entry.path, signal, { start: 0, end: stat.size })) {
      const pause = yieldSlice();
      if (pause !== undefined) await pause;
      const type = EVENT_TYPE_PREFIX.exec(text)?.[1];
      if (
        type !== undefined &&
        type !== "session.rewound" &&
        (hit !== undefined || type !== "tool.completed")
      )
        continue;
      const event = decode(text);
      if (event === undefined) continue;
      if (hit !== undefined) {
        const cutoff = conversationRewindTarget(event);
        if (cutoff !== undefined && hit.seq >= cutoff) hit = undefined;
      } else if (event.type === "tool.completed") {
        const toolText = historySearchText(event);
        if (toolText?.toLowerCase().includes(lowerQuery) === true) {
          hit = { seq: event.seq, text: toolText };
        }
      }
    }
    return hit;
  }

  return async (
    query: string,
    options: SessionSearchOptions = {},
  ): Promise<SessionSearchResult[]> => {
    if (query === "") return [];
    const signal = options.signal ?? new AbortController().signal;
    const lowerQuery = query.toLowerCase();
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
          const [log, customTitle] = await Promise.all([
            refresh(file, signal),
            file.hasTitle ? sidecars.readTitle(id) : undefined,
          ]);
          if (log.sessionId === undefined) return undefined;
          const logSummary = log.head.sawUser === true ? log.head : log.fallback;
          const summary: Pick<SessionSummary, "id" | "mtimeMs" | "firstText"> = {
            id: log.sessionId,
            mtimeMs: file.stat.mtimeMs,
            firstText: customTitle?.title ?? logSummary.title ?? logSummary.firstText,
          };
          const result = { sessionId: summary.id, mtimeMs: summary.mtimeMs };
          const hit = log.body.find(({ text }) => text.toLowerCase().includes(lowerQuery));
          const titleMatches = summary.firstText?.toLowerCase().includes(lowerQuery) === true;
          if (hit !== undefined || titleMatches) bodyFound += 1;
          return { file, summary, result, hit, titleMatches, hasTools: log.hasTools };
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
        if (row.hasTools) toolCandidates.push({ file, summary, titleIndex });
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
          const hit = await readToolMatch(candidate, lowerQuery, signal);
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
        const result = excerpt({ sessionId: summary.id, mtimeMs: summary.mtimeMs }, hit, query);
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
