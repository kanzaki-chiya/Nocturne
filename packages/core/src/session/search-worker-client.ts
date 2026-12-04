import { Worker } from "node:worker_threads";

import { resolveWorkerUrl } from "../platform/image-wasm.js";
import type { SessionSearchOptions, SessionSearchProgress, SessionSearchResult } from "./types.js";

export type SearchWorkerRequest =
  | { type: "search"; id: number; query: string; includeArchived: boolean }
  | { type: "cancel"; id: number };

export type SearchWorkerResponse =
  | {
      type: "progress";
      id: number;
      results: SessionSearchResult[];
      progress?: SessionSearchProgress | undefined;
    }
  | { type: "done"; id: number; results: SessionSearchResult[] }
  | { type: "failed"; id: number };

function startSearchWorker(sessionsDir: string): Worker {
  const entry = resolveWorkerUrl(import.meta.url, "search-worker");
  // Node 源码模式需要把本仓库 TS 源文件的 ESM .js 引用映射回 .ts。
  const sourceLoader = String.raw`
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith('file:') && context.parentURL.endsWith('.ts') && specifier.startsWith('.') && specifier.endsWith('.js')) {
    return next(specifier.replace(/\.js$/, '.ts'), context);
  }
  return next(specifier, context);
} });`;
  return new Worker(entry, {
    workerData: sessionsDir,
    ...(entry.pathname.endsWith(".ts")
      ? {
          execArgv: [
            "--experimental-transform-types",
            "--import",
            `data:text/javascript,${encodeURIComponent(sourceLoader)}`,
          ],
        }
      : {}),
  });
}

interface SearchRequest {
  onProgress: SessionSearchOptions["onProgress"];
  resolve(results: SessionSearchResult[]): void;
  reject(error: unknown): void;
  cleanup(): void;
}

export function createSessionSearchWorker(sessionsDir: string, startWorker = startSearchWorker) {
  const requests = new Map<number, SearchRequest>();
  let worker: Worker | undefined;
  let nextId = 0;
  let closed = false;
  let termination: Promise<number> | undefined;

  function remove(id: number): SearchRequest | undefined {
    const request = requests.get(id);
    if (request !== undefined) {
      requests.delete(id);
      request.cleanup();
      if (requests.size === 0) worker?.unref();
    }
    return request;
  }

  function failPending(error: Error): void {
    for (const id of requests.keys()) remove(id)?.reject(error);
  }

  function ensureWorker(): Worker {
    if (worker !== undefined) return worker;
    const current = startWorker(sessionsDir);
    worker = current;
    const onExit = () => {
      if (worker !== current) return;
      worker = undefined;
      failPending(new Error("会话搜索 worker 已退出"));
    };
    current.once("error", onExit);
    current.once("exit", onExit);
    current.on("message", (message: SearchWorkerResponse) => {
      if (worker !== current) return;
      const { id } = message;
      if (message.type === "progress") {
        requests.get(id)?.onProgress?.(message.results, message.progress);
      } else if (message.type === "done") {
        remove(id)?.resolve(message.results);
      } else {
        remove(id)?.reject(new Error("会话搜索失败"));
      }
    });
    return current;
  }

  return {
    async search(
      query: string,
      options: SessionSearchOptions = {},
    ): Promise<SessionSearchResult[]> {
      if (query === "") return [];
      const { signal, onProgress } = options;
      signal?.throwIfAborted();
      if (closed) throw new Error("会话搜索已关闭");
      const current = ensureWorker();
      const id = ++nextId;
      current.ref();
      return new Promise((resolve, reject) => {
        const send = (message: SearchWorkerRequest) => {
          current.postMessage(message);
        };
        const onAbort = () => {
          remove(id)?.reject(signal?.reason);
          send({ type: "cancel", id });
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        requests.set(id, {
          onProgress,
          resolve,
          reject,
          cleanup: () => signal?.removeEventListener("abort", onAbort),
        });
        send({ type: "search", id, query, includeArchived: options.includeArchived === true });
      });
    },
    async close(): Promise<void> {
      closed = true;
      const current = worker;
      worker = undefined;
      failPending(new Error("会话搜索已关闭"));
      termination ??= current?.terminate();
      await termination;
    },
  };
}
