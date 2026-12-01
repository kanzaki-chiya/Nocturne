/**
 * Code Mode 运行环境（ADR-0137 §5）：在 node:worker_threads 的 worker 中用 QuickJS（WebAssembly）
 * 执行 `execute` 的代码。worker 不向代码暴露任何宿主能力——只有 `tools`、`console` 与语言内置对象；
 * 工具调用经消息往返交给主线程执行。中断时主线程直接终止 worker，纯 CPU 死循环也能停下。
 *
 * 本文件作为 worker 入口独立打包：只能 import npm 包与纯类型。
 */
import { parentPort, workerData } from "node:worker_threads";
import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten-core";

export interface CodeWorkerData {
  code: string;
  /** 代码目录中的工具名（tools.<名字>） */
  tools: string[];
  /** 引擎堆上限（字节） */
  memoryLimitBytes: number;
}

/** 主线程 → worker：嵌套调用的结果（JSON 文本） */
export interface CodeWorkerCallResult {
  type: "result";
  id: number;
  value: string;
}

export type CodeWorkerFailureKind = "code" | "oom" | "stalled";

/** worker → 主线程 */
export type CodeWorkerMessage =
  | { type: "call"; id: number; name: string; input: string }
  | { type: "log"; level: string; text: string }
  | { type: "done"; ok: true; value?: string | undefined }
  | { type: "done"; ok: false; kind: CodeWorkerFailureKind; message: string };

/**
 * 代码之前执行的引导脚本：把宿主函数收进闭包后建立冻结的 `tools` 与 `console`，
 * 宿主函数本身不留在全局对象上。工具输入、输出只以 JSON 文本跨越边界。
 */
const PRELUDE = `(function (call, log, namesJson) {
  "use strict";
  const format = (value) => {
    if (typeof value === "string") return value;
    try {
      const text = JSON.stringify(value);
      return text === undefined ? String(value) : text;
    } catch {
      return String(value);
    }
  };
  const tools = Object.create(null);
  for (const name of JSON.parse(namesJson)) {
    tools[name] = (input) =>
      call(name, JSON.stringify(input === undefined ? {} : input)).then((text) => JSON.parse(text));
  }
  Object.freeze(tools);
  const line = (level) => (...args) => {
    log(level, args.map(format).join(" "));
  };
  const console = Object.freeze({
    log: line("log"),
    info: line("info"),
    warn: line("warn"),
    error: line("error"),
    debug: line("debug"),
  });
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, writable: false, configurable: false });
  define("tools", tools);
  define("console", console);
})`;

/** 代码作为 async 函数体执行；与首行同一行开头，错误行号与代码一致 */
function wrapCode(code: string): string {
  return (
    `(async () => {${code}\n})().then((value) => value === undefined ? undefined : ` +
    `typeof value === "string" ? value : (JSON.stringify(value) ?? String(value)))`
  );
}

function describe(error: unknown): { kind: CodeWorkerFailureKind; message: string } {
  if (typeof error === "object" && error !== null) {
    const record = error as { name?: unknown; message?: unknown; stack?: unknown };
    const name = typeof record.name === "string" ? record.name : "Error";
    const message = typeof record.message === "string" ? record.message : JSON.stringify(error);
    const stack =
      typeof record.stack === "string" && record.stack !== "" ? `\n${record.stack}` : "";
    return {
      kind: /out of memory/i.test(message) ? "oom" : "code",
      message: `${name}: ${message}${stack}`.trimEnd(),
    };
  }
  const message = String(error);
  return { kind: /out of memory/i.test(message) ? "oom" : "code", message };
}

async function main(): Promise<void> {
  const port = parentPort;
  if (port === null) return;
  const data = workerData as CodeWorkerData;
  let finished = false;
  const post = (message: CodeWorkerMessage): void => {
    if (finished) return;
    if (message.type === "done") finished = true;
    port.postMessage(message);
  };

  try {
    const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(data.memoryLimitBytes);
    // 不提供模块加载器：import() 一律失败
    const vm = runtime.newContext();
    const pending = new Map<number, QuickJSDeferredPromise>();
    let nextId = 1;

    const callFn = vm.newFunction("call", (nameHandle, inputHandle) => {
      const name = vm.getString(nameHandle);
      const input = vm.getString(inputHandle);
      const id = nextId++;
      const deferred = vm.newPromise();
      pending.set(id, deferred);
      post({ type: "call", id, name, input });
      return deferred.handle;
    });
    const logFn = vm.newFunction("log", (levelHandle, textHandle) => {
      post({ type: "log", level: vm.getString(levelHandle), text: vm.getString(textHandle) });
    });
    const namesHandle = vm.newString(JSON.stringify(data.tools));
    const prelude = vm.unwrapResult(vm.evalCode(PRELUDE, "prelude.js"));
    vm.unwrapResult(vm.callFunction(prelude, vm.undefined, callFn, logFn, namesHandle)).dispose();
    prelude.dispose();
    namesHandle.dispose();
    callFn.dispose();
    logFn.dispose();

    const evaluated = vm.evalCode(wrapCode(data.code), "execute.js");
    if (evaluated.error !== undefined) {
      const error: unknown = vm.dump(evaluated.error);
      evaluated.error.dispose();
      post({ type: "done", ok: false, ...describe(error) });
      return;
    }
    const result: QuickJSHandle = evaluated.value;

    const settle = (): void => {
      if (finished) return;
      const jobs = runtime.executePendingJobs();
      if (jobs.error !== undefined) {
        const error: unknown = vm.dump(jobs.error);
        jobs.error.dispose();
        const failure = describe(error);
        if (failure.kind === "oom") {
          post({ type: "done", ok: false, ...failure });
          return;
        }
      }
      const state = vm.getPromiseState(result);
      if (state.type === "pending") {
        // 没有在途的工具调用，主 Promise 却不会再推进：代码在等一个永远不会结算的 Promise
        if (pending.size === 0)
          post({
            type: "done",
            ok: false,
            kind: "stalled",
            message: "代码在等待一个永远不会结算的 Promise（运行环境没有定时器与事件）",
          });
        return;
      }
      if (state.type === "fulfilled") {
        const value: unknown = vm.dump(state.value);
        state.value.dispose();
        post({
          type: "done",
          ok: true,
          ...(typeof value === "string" ? { value } : {}),
        });
        return;
      }
      const error: unknown = vm.dump(state.error);
      state.error.dispose();
      post({ type: "done", ok: false, ...describe(error) });
    };

    port.on("message", (message: CodeWorkerCallResult) => {
      if (finished) return;
      const deferred = pending.get(message.id);
      if (deferred === undefined) return;
      pending.delete(message.id);
      try {
        const value = vm.newString(message.value);
        deferred.resolve(value);
        value.dispose();
        deferred.dispose();
        settle();
      } catch (error) {
        post({ type: "done", ok: false, ...describe(error) });
      }
    });
    settle();
  } catch (error) {
    post({ type: "done", ok: false, ...describe(error) });
  }
}

void main();
