/**
 * Code Mode（ADR-0137）：`execute` 工具、代码目录与 Turn 级工具视图。
 *
 * - 目录只看工具特性：needsUser / spawnsSubagent / pinResult / codeCallable:false 的工具不进目录，
 *   仍直接列给模型；`execute` 自身声明 codeCallable:false。
 * - 嵌套调用经注入的 CodeToolInvoker 走完整 ToolExecutor 管线；并发按 concurrencySafe 调度。
 */
import type { EditToolKind, ImageAttachment, ToolSpec } from "../protocol/index.js";
import { summarizeInput } from "../protocol/tool-input-summary.js";
import { runCode, type CodeRunner } from "./code-runner.js";
import { TOOL_ABORT_GRACE_MS } from "./executor.js";
import type {
  CodeToolCallResult,
  CodeToolInvoker,
  ToolDefinition,
  ToolRegistry,
  ToolResult,
} from "./types.js";

export const EXECUTE_TOOL_NAME = "execute";

/** 能否进入代码目录（ADR-0137 §3）：只看特性，不按工具名判断 */
export function isCodeCallable(tool: ToolDefinition): boolean {
  const traits = tool.traits;
  return (
    traits.codeCallable !== false &&
    traits.needsUser !== true &&
    traits.spawnsSubagent !== true &&
    traits.pinResult !== true
  );
}

/** 本会话当前工具池中对当前模型可见、可被代码调用的工具 */
export function codeCatalog(pool: ToolRegistry, editTool?: EditToolKind): ToolDefinition[] {
  return pool.specs(editTool).flatMap((spec) => {
    const tool = pool.get(spec.name, editTool);
    return tool !== undefined && isCodeCallable(tool) ? [tool] : [];
  });
}

function compactSchema(schema: unknown): string {
  try {
    return schema === undefined ? "{}" : JSON.stringify(schema);
  } catch {
    return "{}";
  }
}

/** execute 的 description：用法 + 目录（名字、description、紧凑 inputSchema） */
export function executeDescription(catalog: readonly ToolDefinition[]): string {
  const lines = catalog.map(
    (tool) =>
      `### ${tool.name}\n${tool.description.trim()}\ninput: ${compactSchema(tool.inputSchema)}`,
  );
  return [
    "运行一段 JavaScript 来调用工具。code 是 async 函数体：可用 await，用 return 返回结果（非字符串按 JSON 序列化），console.log 的输出按顺序收集，两者合成本次结果。",
    '用 `await tools.<名字>(input)` 或 `tools["<名字>"](input)` 调用下列工具，得到 `{ status, content, output, error }`：status 为 ok、error、denied、cancelled 或 interrupted；content 是完整的结果文本；失败（含权限拒绝、输入无效、超时）不抛异常，看 status。非 ok 时，可从 error?.code 读取已有的错误码。每次调用照常按权限规则判定。',
    "可并发的只读调用可以用 Promise.all 同时发起；会改动状态的调用依次执行。只把需要的部分返回或打印，中间结果不必全部输出。",
    "运行环境没有文件系统、网络、进程、定时器、require 或 import，一切都经工具完成；每次运行都从空环境开始，变量不跨次保留。",
    "",
    "## 可调用的工具",
    "",
    lines.length > 0 ? lines.join("\n\n") : "（无）",
  ].join("\n");
}

/** 并发调度：concurrencySafe 的调用可同时执行；其余调用独占，按到达顺序排队 */
export function createCallScheduler(): {
  acquire(concurrent: boolean, signal: AbortSignal): Promise<(() => void) | undefined>;
} {
  let running = 0;
  let exclusive = false;
  const queue: { concurrent: boolean; grant: () => void }[] = [];
  const pump = (): void => {
    while (queue.length > 0) {
      const head = queue[0];
      if (head === undefined) return;
      if (head.concurrent ? exclusive : running > 0) return;
      queue.shift();
      running += 1;
      if (!head.concurrent) exclusive = true;
      head.grant();
    }
  };
  return {
    acquire(concurrent, signal) {
      if (signal.aborted) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        let released = false;
        const entry = {
          concurrent,
          grant: () => {
            signal.removeEventListener("abort", onAbort);
            resolve(() => {
              if (released) return;
              released = true;
              running -= 1;
              if (!concurrent) exclusive = false;
              pump();
            });
          },
        };
        const onAbort = (): void => {
          const index = queue.indexOf(entry);
          if (index < 0) return;
          queue.splice(index, 1);
          resolve(undefined);
          pump();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        queue.push(entry);
        pump();
      });
    },
  };
}

export interface ExecuteToolDeps {
  catalog: readonly ToolDefinition[];
  invoker: CodeToolInvoker;
  /** 测试注入：缺省为 worker + QuickJS */
  run?: CodeRunner | undefined;
  memoryLimitBytes?: number | undefined;
}

interface ExecuteInput {
  code: string;
}

// 默认 30,000 字符预算保留约 15,000 字符尾部，整段摘要都能留在尾部。
const CALL_SUMMARY_MAX_CHARS = 4_000;
const CALL_SUMMARY_HEADING = "[嵌套调用摘要]";

interface CallSummaryLine {
  index: number;
  ok: boolean;
  text: string;
}

function formatCallSummary(lines: CallSummaryLine[], readonlySuccesses: number): string {
  if (lines.length === 0 && readonlySuccesses === 0) return "";
  lines.sort((a, b) => a.index - b.index);
  const failed = lines.filter((line) => !line.ok);
  const changed = lines.filter((line) => line.ok);
  const readonlyLine = readonlySuccesses > 0 ? `另有 ${readonlySuccesses} 次只读调用成功` : "";
  const omitted = (ok: number, failed: number) =>
    `省略 ${ok} 次成功状态变更、${failed} 次未成功调用`;
  const reserved = [CALL_SUMMARY_HEADING, omitted(changed.length, failed.length), readonlyLine]
    .filter(Boolean)
    .join("\n").length;
  let remaining = CALL_SUMMARY_MAX_CHARS - reserved;
  const selected: CallSummaryLine[] = [];
  let omittedFailed = failed.length;
  let omittedChanged = changed.length;
  for (const line of [...failed, ...changed.toReversed()]) {
    const length = line.text.length + 1;
    if (length > remaining) continue;
    selected.push(line);
    remaining -= length;
    if (line.ok) omittedChanged -= 1;
    else omittedFailed -= 1;
  }
  selected.sort((a, b) => a.index - b.index);
  return [
    CALL_SUMMARY_HEADING,
    ...selected.map((line) => line.text),
    omittedChanged || omittedFailed ? omitted(omittedChanged, omittedFailed) : "",
    readonlyLine,
  ]
    .filter(Boolean)
    .join("\n");
}

function textResult(
  status: "ok" | "error",
  modelContent: string,
  extra: { code?: string; output: unknown; savedImages: ImageAttachment[]; summary?: string },
): ToolResult {
  const images = extra.savedImages.length > 0 ? { savedImages: extra.savedImages } : {};
  return status === "ok"
    ? { status: "ok", modelContent, output: extra.output, ...images }
    : {
        status: "error",
        modelContent: [modelContent, extra.summary].filter(Boolean).join("\n\n"),
        output: extra.output,
        ...images,
        error: { code: extra.code ?? "code_error", message: modelContent.slice(0, 500) },
      };
}

function executeSpec(catalog: readonly ToolDefinition[]): ToolSpec {
  return {
    name: EXECUTE_TOOL_NAME,
    description: executeDescription(catalog),
    inputSchema: {
      type: "object",
      required: ["code"],
      additionalProperties: false,
      properties: {
        code: { type: "string", minLength: 1, description: "async 函数体（JavaScript）" },
      },
    },
  };
}

export function createExecuteTool(deps: ExecuteToolDeps): ToolDefinition<ExecuteInput> {
  const byName = new Map(deps.catalog.map((tool) => [tool.name, tool]));
  const run = deps.run ?? runCode;
  return {
    ...executeSpec(deps.catalog),
    traits: {
      // 可能经嵌套调用改变状态；文件改动由嵌套调用各自记录、追踪与计数，execute 不重复计入
      mutates: true,
      fileEffects: "none",
      concurrencySafe: false,
      codeCallable: false,
      // 中断后等嵌套调用按各自宽限结算，再结算 execute
      abortGraceMs: TOOL_ABORT_GRACE_MS * 2 + 1_000,
    },
    permissionSubjects: () => [],
    async execute(input, ctx) {
      const scheduler = createCallScheduler();
      const logs: string[] = [];
      const images = new Map<number, ImageAttachment[]>();
      const summaryLines: CallSummaryLine[] = [];
      let readonlySuccesses = 0;
      let calls = 0;
      const runOutcome = await run({
        code: input.code,
        tools: [...byName.keys()],
        signal: ctx.signal,
        memoryLimitBytes: deps.memoryLimitBytes,
        onLog(level, text) {
          const line = level === "log" || level === "info" ? text : `[${level}] ${text}`;
          logs.push(line);
          ctx.progress(line, "info");
        },
        async onCall(name, callInput): Promise<CodeToolCallResult> {
          const index = ++calls;
          const tool = byName.get(name);
          const input = callInput ?? {};
          const record = (
            result: Awaited<ReturnType<CodeToolInvoker["invoke"]>>,
          ): CodeToolCallResult => {
            const { target, started, attachments, ...reply } = result;
            const ok = reply.status === "ok";
            if (ok && !(target?.mutates ?? tool?.traits.mutates)) {
              readonlySuccesses += 1;
            } else {
              const args = summarizeInput(target === undefined ? input : target.input);
              let status: string = reply.status;
              if (reply.status === "cancelled" && started !== true) status = "未执行";
              if (reply.status === "error" && reply.error !== undefined) {
                status += ` (${reply.error.code.slice(0, 120)})`;
              }
              const text = [`- ${target?.name ?? name}`, args, "—", status]
                .filter(Boolean)
                .join(" ")
                .replace(/[\r\n]+/g, " ");
              summaryLines.push({ index, ok, text });
            }
            if (attachments?.length) images.set(index, attachments);
            return reply;
          };
          if (tool === undefined) {
            return record({
              status: "error",
              content: `未知工具 "${name}"`,
              error: { code: "unknown_tool" },
            });
          }
          const release = await scheduler.acquire(tool.traits.concurrencySafe, ctx.signal);
          if (release === undefined || ctx.signal.aborted) {
            release?.();
            return record({ status: "cancelled", content: "调用已被中断" });
          }
          try {
            return record(
              await deps.invoker.invoke({ callId: `${ctx.callId}-n${index}`, name, input }, ctx),
            );
          } catch (error) {
            record({ status: "error", content: "", error: { code: "tool_failed" } });
            throw error;
          } finally {
            release();
          }
        },
      });
      const savedImages = [...images.entries()]
        .sort(([a], [b]) => a - b)
        .flatMap(([, list]) => list);
      const output = { calls };
      const printed = logs.join("\n");
      const outcome =
        runOutcome.kind === "ok" && ctx.signal.aborted ? { kind: "aborted" as const } : runOutcome;
      const summary =
        outcome.kind === "ok" ? "" : formatCallSummary(summaryLines, readonlySuccesses);
      switch (outcome.kind) {
        case "ok": {
          const body = [printed, outcome.value ?? ""].filter((part) => part !== "").join("\n\n");
          return textResult("ok", body === "" ? "[代码已执行，没有输出]" : body, {
            output,
            savedImages,
          });
        }
        case "aborted":
          return textResult("error", [printed, "调用已被中断"].filter(Boolean).join("\n\n"), {
            code: "cancelled",
            summary,
            output,
            savedImages,
          });
        case "error": {
          const heading =
            outcome.failure === "oom"
              ? "运行环境内存超出上限"
              : outcome.failure === "crashed"
                ? "运行环境异常退出"
                : "代码执行出错";
          return textResult(
            "error",
            [printed, `${heading}：${outcome.message}`].filter(Boolean).join("\n\n"),
            {
              code:
                outcome.failure === "oom" || outcome.failure === "crashed"
                  ? "tool_failed"
                  : "code_error",
              summary,
              output,
              savedImages,
            },
          );
        }
      }
    },
  };
}

export interface CodeModeTools {
  /** 交给 Agent Loop：目录内的工具换成 execute，目录外的照旧；list() 仍含全池（收尾按 finishTurn 清理） */
  model: ToolRegistry;
  /** 交给嵌套调用的执行器：只能查到当前目录里的工具 */
  nested: ToolRegistry;
  /** 按工具池现状重新生成目录与 execute（Turn 边界：MCP 与合奏工具装卸应用之后调用） */
  refresh(): void;
  catalog(): readonly ToolDefinition[];
}

/** 预览或读取 Turn 工具规格。Turn 内使用已装配的 execute，目录仅在边界刷新。 */
export function codeModeSpecs(
  pool: ToolRegistry,
  editTool: EditToolKind | undefined,
  { name, description, inputSchema }: ToolSpec = executeSpec(codeCatalog(pool, editTool)),
): ToolSpec[] {
  return [
    { name, description, inputSchema },
    ...pool.specs(editTool).filter((spec) => {
      if (spec.name === name) return false;
      const tool = pool.get(spec.name, editTool);
      return tool !== undefined && !isCodeCallable(tool);
    }),
  ];
}

/** Turn 级工具视图（ADR-0137 §3） */
export function createCodeModeTools(
  pool: ToolRegistry,
  options: Omit<ExecuteToolDeps, "catalog"> & { editTool: () => EditToolKind | undefined },
): CodeModeTools {
  let catalog: readonly ToolDefinition[] = [];
  let names = new Set<string>();
  let execute!: ToolDefinition;
  const refresh = (): void => {
    catalog = codeCatalog(pool, options.editTool());
    names = new Set(catalog.map((tool) => tool.name));
    execute = createExecuteTool({ ...options, catalog });
  };
  refresh();
  const model: ToolRegistry = {
    register: (tool) => {
      pool.register(tool);
    },
    unregister: (name) => {
      pool.unregister(name);
    },
    get(name, editTool) {
      if (name === execute.name) return execute;
      const tool = pool.get(name, editTool);
      return tool !== undefined && !isCodeCallable(tool) ? tool : undefined;
    },
    list: () => [execute, ...pool.list().filter((tool) => tool.name !== execute.name)],
    specs(editTool) {
      return codeModeSpecs(pool, editTool, execute);
    },
  };
  const nested: ToolRegistry = {
    register: (tool) => {
      pool.register(tool);
    },
    unregister: (name) => {
      pool.unregister(name);
    },
    get(name, editTool) {
      if (!names.has(name)) return undefined;
      const tool = pool.get(name, editTool);
      return tool !== undefined && isCodeCallable(tool) ? tool : undefined;
    },
    list: () => pool.list().filter((tool) => names.has(tool.name) && isCodeCallable(tool)),
    specs(editTool) {
      return pool.specs(editTool).filter((spec) => {
        if (!names.has(spec.name)) return false;
        const tool = pool.get(spec.name, editTool);
        return tool !== undefined && isCodeCallable(tool);
      });
    },
  };
  return { model, nested, refresh, catalog: () => catalog };
}
