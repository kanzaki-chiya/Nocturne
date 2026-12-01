/**
 * Code Mode 运行环境宿主（ADR-0137 §4、§5）：每次 `execute` 调用起一个 worker，
 * 转发嵌套工具调用、收集 console 输出；中断时直接终止 worker。代码结束（或被中断）后
 * 等全部在途的嵌套调用结算再返回，保证它们先于所属 execute 结算。
 */
import { Worker } from "node:worker_threads";
import { resolveCodeWorkerUrl } from "../platform/index.js";
import type { CodeWorkerCallResult, CodeWorkerData, CodeWorkerMessage } from "./code-worker.js";

/** 引擎堆上限默认 512 MiB（ADR-0137 §5）：资源保护，不是时长或步数限制 */
export const CODE_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;

export interface CodeRunRequest {
  code: string;
  tools: readonly string[];
  signal: AbortSignal;
  memoryLimitBytes?: number | undefined;
  /** 嵌套调用；返回值按 JSON 交回代码。不得抛出（抛出按 error 状态交回） */
  onCall(name: string, input: unknown): Promise<unknown>;
  onLog(level: string, text: string): void;
}

export type CodeRunOutcome =
  | { kind: "ok"; value?: string | undefined }
  | { kind: "error"; failure: "code" | "oom" | "stalled" | "crashed"; message: string }
  | { kind: "aborted" };

export type CodeRunner = (request: CodeRunRequest) => Promise<CodeRunOutcome>;

export const runCode: CodeRunner = async (request) => {
  if (request.signal.aborted) return { kind: "aborted" };
  const data: CodeWorkerData = {
    code: request.code,
    tools: [...request.tools],
    memoryLimitBytes: request.memoryLimitBytes ?? CODE_MEMORY_LIMIT_BYTES,
  };
  const worker = new Worker(resolveCodeWorkerUrl(import.meta.url), { workerData: data });
  const inflight = new Set<Promise<void>>();
  let stopped = false;
  const isStopped = (): boolean => stopped;

  const outcome = await new Promise<CodeRunOutcome>((resolve) => {
    const stop = (result: CodeRunOutcome): void => {
      if (stopped) return;
      stopped = true;
      request.signal.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => undefined);
      resolve(result);
    };
    const onAbort = (): void => {
      stop({ kind: "aborted" });
    };
    request.signal.addEventListener("abort", onAbort, { once: true });

    worker.on("message", (message: CodeWorkerMessage) => {
      if (stopped) return;
      switch (message.type) {
        case "log":
          request.onLog(message.level, message.text);
          return;
        case "call": {
          let input: unknown;
          try {
            input = JSON.parse(message.input) as unknown;
          } catch {
            input = undefined;
          }
          const task = (async () => {
            let value: unknown;
            try {
              value = await request.onCall(message.name, input);
            } catch (error) {
              value = {
                status: "error",
                content: error instanceof Error ? error.message : String(error),
              };
            }
            // 等待期间 stop() 可能已执行；经函数读取，避免沿用 await 之前的收窄
            if (isStopped()) return;
            let text: string;
            try {
              text = value === undefined ? "null" : JSON.stringify(value);
            } catch {
              text = "null";
            }
            const reply: CodeWorkerCallResult = { type: "result", id: message.id, value: text };
            worker.postMessage(reply);
          })();
          inflight.add(task);
          void task.finally(() => inflight.delete(task));
          return;
        }
        case "done":
          stop(
            message.ok
              ? { kind: "ok", ...(message.value !== undefined ? { value: message.value } : {}) }
              : { kind: "error", failure: message.kind, message: message.message },
          );
          return;
      }
    });
    worker.on("error", (error: Error) => {
      stop({ kind: "error", failure: "crashed", message: error.message });
    });
    worker.on("exit", (code) => {
      stop({ kind: "error", failure: "crashed", message: `运行环境意外退出（code=${code}）` });
    });
    if (request.signal.aborted) onAbort();
  });

  // 代码已结束或被中断：在途的嵌套调用照常结算（中断时它们共享同一中断信号），之后才返回
  while (inflight.size > 0) await Promise.allSettled([...inflight]);
  return outcome;
};
