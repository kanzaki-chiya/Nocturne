/**
 * 执行管线（tools.md 第 3 节）。九步：
 *   1 查找 → 2 校验 → 2.5 PreToolUse Hook → 2.6 输入预检 → 3 权限主体
 *   → 4 解析资源 → 5 权限 → 6 tool.started → 7 执行 → 7.5 PostToolUse
 *   → 8 归一化 → 9 tool.completed
 * 无论在哪一步结束，都恰好产生一个 tool.completed。
 */
import type { ValidateFunction } from "ajv";

import type {
  FileAttachment,
  ImageAttachment,
  ImageMimeType,
  InlinePageMeta,
  PermissionSubject,
  SubjectRequest,
  ToolCallRef,
} from "../protocol/index.js";
import { attachmentReferences, saveInputAttachments } from "./file-attachments.js";
import { applyBudget, truncationNote } from "./budget.js";
import { createPausableTimeout } from "./pausable-timeout.js";
import { createSchemaCompiler } from "./schema.js";
import { writeSpill } from "./spill.js";
import type {
  AskUserRequest,
  ExecutionScope,
  ToolDefinition,
  ToolExecution,
  ToolExecutor,
  ToolRegistry,
  ToolResult,
} from "./types.js";

const PATH_KINDS = new Set(["read", "edit"]);

const schemas = createSchemaCompiler({ allErrors: true, useDefaults: true, strict: false });
/** null 表示 inputSchema 无法编译：跳过本地校验，由工具自身（MCP 服务端）校验 */
const validators = new WeakMap<ToolDefinition, ValidateFunction | null>();

function validatorFor(
  tool: ToolDefinition,
  scope: Pick<ExecutionScope, "diagnostics">,
): ValidateFunction | null {
  let v = validators.get(tool);
  if (v === undefined) {
    try {
      v = schemas.compile(tool.inputSchema);
    } catch (e) {
      v = null;
      scope.diagnostics?.record("tool.schema_unsupported", {
        name: tool.name,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    validators.set(tool, v);
  }
  return v;
}

function errorResult(code: string, message: string): ToolResult {
  return { status: "error", modelContent: message, error: { code, message } };
}

/** 权限主体解析失败时给模型看的错误：有码的走「码: 说明」，没有码的保留原说明。 */
export function resolveFailure(error: unknown): { code: string; message: string } {
  const code =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: code ?? "resource_unavailable",
    message: code === undefined ? `无法解析权限主体：${message}` : `${code}: ${message}`,
  };
}

/** 步骤 4：把未解析主体经 platform 解析为真实路径（路径类主体） */
export async function resolveSubjects(
  requests: SubjectRequest[],
  scope: Pick<ExecutionScope, "platform">,
  resolver?: (request: SubjectRequest) => Promise<PermissionSubject>,
): Promise<PermissionSubject[]> {
  const subjects: PermissionSubject[] = [];
  for (const req of requests) {
    if (req.kind === "app") {
      try {
        subjects.push(
          resolver === undefined
            ? { ...req, appUnresolved: true }
            : { ...req, ...(await resolver(req)) },
        );
      } catch {
        subjects.push({
          ...req,
          appUnresolved: true,
          elevated: req.elevated,
          ownDispatch: req.ownDispatch,
          replyClass: req.replyClass,
        });
      }
    } else if (!PATH_KINDS.has(req.kind) && resolver !== undefined) {
      // 非路径、非 app 主体（如 subagent）：工具可经 resolveSubject 在权限判定前
      // 异步精确化（ADR-0127 第五阶段返工：task worker 续派把占位 external:worker:<id>
      // 改写为精确执行者 external:<agent 名>）。解析失败只紧不松——保留原主体，
      // 通配规则仍可拦截，不放宽为"未解析即放行"。
      try {
        subjects.push({ ...req, ...(await resolver(req)) });
      } catch (error) {
        if (req.kind === "session" || req.kind === "site") throw error;
        subjects.push({
          kind: req.kind,
          target: req.target,
          detail: req.detail,
          ...(req.browser !== undefined ? { browser: req.browser } : {}),
          shell: req.shell,
          shellCwd:
            req.shellCwd === undefined ? undefined : await scope.platform.resolveReal(req.shellCwd),
          shellRisk: req.shellRisk,
          shellRiskByDialect: req.shellRiskByDialect,
          readOnly: req.readOnly,
          elevated: req.elevated,
          ownDispatch: req.ownDispatch,
          replyClass: req.replyClass,
        });
      }
    } else if (PATH_KINDS.has(req.kind)) {
      const resolved = await scope.platform.resolveReal(req.target);
      subjects.push({
        kind: req.kind,
        target: req.target,
        resolved,
        detail: req.detail,
        ...(req.switchesWorktree === true ? { switchesWorktree: true } : {}),
      });
    } else {
      subjects.push({
        kind: req.kind,
        target: req.target,
        detail: req.detail,
        ...(req.browser !== undefined ? { browser: req.browser } : {}),
        shell: req.shell,
        shellCwd:
          req.shellCwd === undefined ? undefined : await scope.platform.resolveReal(req.shellCwd),
        shellRisk: req.shellRisk,
        shellRiskByDialect: req.shellRiskByDialect,
        ...(req.builtinAccess && { builtinAccess: req.builtinAccess }),
        ...(req.builtinAction && { builtinAction: req.builtinAction }),
        readOnly: req.readOnly,
        elevated: req.elevated,
        ownDispatch: req.ownDispatch,
        replyClass: req.replyClass,
      });
    }
  }
  return subjects;
}

/** 读取中止状态：函数边界避免 TS 属性收窄把后续检查误判为恒假（信号是异步变化的） */
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * 执行器兜底计时器在生效超时上再加的小余量：让工具自带的超时
 * （task 的 launcher/connector、shell 的 spawn、MCP 的 callTool）先触发、
 * 给出更具体的超时说明；工具不响应 signal 时才轮到执行器结算。
 */
const EXECUTOR_TIMEOUT_GRACE_MS = 1_000;

/**
 * `combined`（中断或超时）触发后等待工具自行结束的宽限期（毫秒）。
 * 超出后执行器放弃等待，按中断/超时规则结算。
 */
export const TOOL_ABORT_GRACE_MS = 2_000;

export interface ToolExecutorOptions {
  /** 覆盖中断/超时后的宽限期（毫秒，默认 `TOOL_ABORT_GRACE_MS`）。 */
  abortGraceMs?: number | undefined;
  sensitiveForModel?: (subjects: readonly PermissionSubject[]) => boolean;
}

const GRACE_EXPIRED = Symbol("grace_expired");

/**
 * 等待工具执行完成；`signal` 中止后若工具在 `graceMs` 内仍未结束，
 * 返回 `GRACE_EXPIRED` 放弃等待，并吸收被放弃 Promise 的后续 rejection。
 */
async function awaitWithAbortGrace<T>(
  run: () => Promise<T>,
  signal: AbortSignal,
  graceMs: number,
): Promise<T | typeof GRACE_EXPIRED> {
  // async 包装：同步异常转为 rejected promise，且保留原抛出值
  const execPromise = (async () => await run())();
  // 被宽限期放弃后若延迟 reject，不能成为未处理的 rejection
  execPromise.catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const grace = new Promise<typeof GRACE_EXPIRED>((resolve) => {
    const arm = () => {
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        resolve(GRACE_EXPIRED);
      }, graceMs);
    };
    if (signal.aborted) {
      arm();
    } else {
      onAbort = arm;
      signal.addEventListener("abort", arm, { once: true });
    }
  });

  try {
    return await Promise.race([execPromise, grace]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function abortSettlement(
  toolName: string,
  scopeSignal: AbortSignal,
  timeoutSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { status: "cancelled" | "error"; result: ToolResult } | undefined {
  if (aborted(scopeSignal)) {
    return { status: "cancelled", result: errorResult("cancelled", "调用已被中断") };
  }
  if (timeoutSignal && aborted(timeoutSignal)) {
    return {
      status: "error",
      result: errorResult("timeout", `工具 "${toolName}" 超过 ${timeoutMs}ms 超时`),
    };
  }
  return undefined;
}

/**
 * 读取输入里的超时覆盖（tool-api.md 第 1 节）：声明 traits.maxTimeoutMs
 * 即「可由输入覆盖」；输入字段固定为 inputSchema 里声明的 timeoutMs，
 * 值为正整数时取 min(输入值, maxTimeoutMs)，否则由 traits.timeoutMs 兜底。
 * 未声明 maxTimeoutMs 的工具（shell、MCP 包装等）不受输入影响——
 * 它们的超时由工具自己的计时器实现，执行器只留兜底。
 */
function timeoutMsOverrideOf(tool: ToolDefinition, input: unknown): number | undefined {
  if (tool.traits.maxTimeoutMs === undefined && !tool.traits.inputTimeoutMs) return undefined;
  const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties;
  if (properties?.timeoutMs === undefined) return undefined;
  const requested = (input as { timeoutMs?: unknown }).timeoutMs;
  if (typeof requested !== "number" || !Number.isInteger(requested) || requested <= 0) {
    return undefined;
  }
  return tool.traits.maxTimeoutMs === undefined
    ? requested
    : Math.min(requested, tool.traits.maxTimeoutMs);
}

export function createToolExecutor(
  registry: ToolRegistry,
  options?: ToolExecutorOptions,
): ToolExecutor {
  const abortGraceMs = Math.max(0, options?.abortGraceMs ?? TOOL_ABORT_GRACE_MS);
  return {
    async execute(call: ToolCallRef, scope: ExecutionScope): Promise<ToolExecution> {
      const startedAt = Date.now();
      const { turnId } = scope;
      let stopTurn = false;
      let started: true | undefined;
      let target: ToolExecution["target"];
      // 结果附件的来源（ADR-0023）与输出预算上限（ADR-0067）：找到目标工具后按其声明更新；
      // finish 闭包先于 tool 定义，不能反向收窄，故单独持有
      let attachmentSource: ImageAttachment["source"] = "read";
      let maxModelChars: number | undefined;
      let maxOutputChars: number | undefined;
      let toolUi: ToolDefinition["ui"];
      let sensitiveForModel = false;

      /** 步骤 9：唯一出口——归一化 + 发出恰好一个 tool.completed */
      async function finish(
        status: ToolExecution["status"],
        result: ToolResult,
      ): Promise<ToolExecution> {
        const budget = applyBudget(result, maxModelChars, maxOutputChars);
        // 超预算时把完整输出落盘到本会话附件目录（tools.md 第 4 节）；
        // 写盘失败降级为普通截断，并在 modelContent 里如实说明
        let spillPath: string | undefined;
        let modelContent = budget.result.modelContent;
        if (budget.truncated) {
          if (scope.attachmentsDir !== undefined) {
            try {
              spillPath = await writeSpill({
                fs: scope.platform.fs,
                paths: scope.platform.paths,
                attachmentsDir: scope.attachmentsDir,
                sessionId: scope.sessionId,
                callId: call.callId,
                content: result.modelContent,
              });
            } catch {
              spillPath = undefined;
            }
          }
          // 说明总长、截在哪里、剩余部分怎么读（日志分析：skill 被截断 6 次、模型一次也没去读）
          modelContent +=
            "\n\n" +
            (budget.span !== undefined
              ? truncationNote(result.modelContent, budget.span, budget.maxChars, spillPath)
              : spillPath !== undefined
                ? `[完整输出已写入 ${spillPath}（本会话内可用 read 查看）]`
                : "[完整输出未保留：落盘不可用或写入失败]");
        }
        // 图片附件落盘（ADR-0023 第 2 节）：字节经 AttachmentStore 存入会话
        // 附件目录，tool.completed 只带 ImageAttachment 引用。单张失败不拖垮
        // 结果——成功的照常引用，失败的在 modelContent 末尾注明并记诊断
        let attachments: ImageAttachment[] | undefined;
        const attSpecs = result.attachments;
        if (attSpecs !== undefined && attSpecs.length > 0) {
          const source = attachmentSource;
          attachments = [];
          for (const att of attSpecs) {
            if (scope.attachments === undefined) {
              modelContent += "\n\n[图片附件保存失败：附件目录不可用]";
              scope.diagnostics?.record("tool.attachment_failed", {
                callId: call.callId,
                name: call.name,
                error: "附件目录不可用",
              });
              continue;
            }
            try {
              attachments.push(
                await scope.attachments.save({
                  data: att.data,
                  mimeType: att.mimeType,
                  source,
                  signal: scope.signal,
                  ...(att.label !== undefined ? { label: att.label } : {}),
                }),
              );
            } catch (e) {
              const why = e instanceof Error ? e.message : String(e);
              modelContent += `\n\n[图片附件保存失败：${why}]`;
              scope.diagnostics?.record("tool.attachment_failed", {
                callId: call.callId,
                name: call.name,
                error: why,
              });
            }
          }
          if (attachments.length === 0) attachments = undefined;
        }
        await scope.events.emit(
          "tool.completed",
          {
            callId: call.callId,
            name: call.name,
            status,
            modelContent,
            output: budget.result.output,
            error: budget.result.status === "error" ? budget.result.error : undefined,
            truncated: budget.truncated || undefined,
            spillPath,
            ...(attachments?.length || result.savedImages?.length
              ? { attachments: [...(attachments ?? []), ...(result.savedImages ?? [])] }
              : {}),
            ...(result.files?.length ? { files: result.files } : {}),
            ...(toolUi !== undefined ? { ui: toolUi } : {}),
            ...(result.artifact !== undefined ? { artifact: result.artifact } : {}),
            ...(sensitiveForModel ? { sensitiveForModel: true as const } : {}),
            ...(result.usage === undefined
              ? {}
              : { usage: result.usage, usageModel: result.usageModel }),
            durationMs: Date.now() - startedAt,
            ...(scope.parentCallId !== undefined ? { parentCallId: scope.parentCallId } : {}),
          },
          { turnId },
        );
        const recorded = [...(attachments ?? []), ...(result.savedImages ?? [])];
        return {
          status,
          result: { ...budget.result, modelContent },
          stopTurn,
          ...(started === true ? { started } : {}),
          ...(target !== undefined ? { target } : {}),
          fullModelContent: result.modelContent,
          ...(recorded.length > 0 ? { attachments: recorded } : {}),
        };
      }

      if (scope.signal.aborted) {
        return finish("cancelled", errorResult("cancelled", "调用已被中断"));
      }

      // 1. 查找（ADR-0035 §5：按当前模型的编辑工具能力筛可见性——
      // 未对模型暴露的工具按 unknown_tool 结算，可用列表同口径）
      const entryTool = registry.get(call.name, scope.editTool);
      if (entryTool === undefined) {
        const names = registry
          .specs(scope.editTool)
          .map((t) => t.name)
          .join(", ");
        return finish(
          "error",
          errorResult("unknown_tool", `未知工具 "${call.name}"。可用工具：${names || "（无）"}`),
        );
      }
      attachmentSource = entryTool.origin === "mcp" ? "mcp" : "read";
      maxModelChars = entryTool.traits.maxModelChars;
      maxOutputChars = entryTool.traits.maxOutputChars;
      toolUi = entryTool.ui;

      // 2. 校验并规范化输入（若带 traits.dispatch 则在顶层输入校验后解析为目标工具与目标输入，ADR-0067 §2）
      if (call.input === undefined || call.input === null) {
        return finish(
          "error",
          errorResult(
            "invalid_input",
            `工具 "${call.name}" 的输入缺失或无法解析${call.rawInput !== undefined ? `：${call.rawInput.slice(0, 200)}` : ""}`,
          ),
        );
      }
      const entryInput: unknown = structuredClone(call.input);
      const entryValidate = validatorFor(entryTool, scope);
      if (entryValidate !== null && !entryValidate(entryInput)) {
        const detail = schemas.errorsText(entryValidate.errors);
        return finish(
          "error",
          errorResult("invalid_input", `工具 "${call.name}" 输入不符合 schema：${detail}`),
        );
      }

      let tool: ToolDefinition = entryTool;
      let input: unknown = entryInput;
      if (entryTool.traits.dispatch !== undefined) {
        let dispatched;
        try {
          dispatched = await entryTool.traits.dispatch(entryInput, scope.signal);
        } catch (e) {
          return finish(
            "error",
            errorResult(
              "invalid_input",
              `工具 "${call.name}" 分派失败：${e instanceof Error ? e.message : String(e)}`,
            ),
          );
        }
        if (aborted(scope.signal)) {
          return finish("cancelled", errorResult("cancelled", "调用已被中断"));
        }
        if ("error" in dispatched) {
          return finish("error", errorResult(dispatched.code ?? "unknown_tool", dispatched.error));
        }
        const targetTool =
          typeof dispatched.tool === "string"
            ? registry.get(dispatched.tool, scope.editTool)
            : dispatched.tool;
        if (targetTool === undefined) {
          const targetName =
            typeof dispatched.tool === "string" ? dispatched.tool : dispatched.tool.name;
          const names = registry
            .specs(scope.editTool)
            .map((t) => t.name)
            .join(", ");
          return finish(
            "error",
            errorResult(
              "unknown_tool",
              `未知目标工具 "${targetName}"。可用工具：${names || "（无）"}`,
            ),
          );
        }
        tool = targetTool;
        target = { name: tool.name, input: dispatched.input ?? {}, mutates: tool.traits.mutates };
        input = structuredClone(target.input);
        attachmentSource = tool.origin === "mcp" ? "mcp" : "read";
        maxModelChars = tool.traits.maxModelChars;
        maxOutputChars = tool.traits.maxOutputChars;
        toolUi = tool.ui;
        const targetValidate = validatorFor(tool, scope);
        if (targetValidate !== null && !targetValidate(input)) {
          const detail = schemas.errorsText(targetValidate.errors);
          return finish(
            "error",
            errorResult(
              "invalid_input",
              `工具 "${tool.name}" 输入不符合 schema：${detail}\n目标工具 inputSchema：${JSON.stringify(tool.inputSchema)}`,
            ),
          );
        }
      }
      const validate = target !== undefined ? validatorFor(tool, scope) : entryValidate;

      // 2.5 PreToolUse Hook（hooks.md 第 4 节）：在输入校验之后、主体解析之前运行。
      // 只能收紧——无 allow；deny/ask 经权限层语义处理，updatedInput 重新校验。
      // ADR-0067 §2：代理调用时 Hook 看到的工具名是目标工具名。
      let hookAskReason: string | undefined;
      if (scope.hooks !== undefined) {
        const hookOut = await scope.hooks.run(
          "PreToolUse",
          { turnId, callId: call.callId, tool: tool.name, input },
          scope.signal,
        );
        if (hookOut?.decision === "deny") {
          const reason = hookOut.reason ?? "PreToolUse Hook 拒绝";
          await scope.events.emit(
            "permission.resolved",
            {
              callId: call.callId,
              action: "deny",
              source: "hook",
              rule: "hook PreToolUse",
            },
            { turnId },
          );
          return finish("denied", errorResult("permission_denied", `Hook 拒绝：${reason}`));
        }
        if (hookOut?.updatedInput !== undefined) {
          const updated = structuredClone(hookOut.updatedInput);
          if (validate !== null && !validate(updated)) {
            const detail = schemas.errorsText(validate.errors);
            return finish(
              "error",
              errorResult(
                "invalid_input",
                `工具 "${tool.name}" 经 Hook 修改后的输入不符合 schema：${detail}`,
              ),
            );
          }
          input = updated;
        }
        if (hookOut?.decision === "ask") {
          hookAskReason = hookOut.reason ?? "PreToolUse Hook 要求确认";
        }
      }

      // 2.6 输入预检（tool-api.md 第 1 节 validateInput）：可选纯函数，作用在
      // Hook 修改后的输入上；返回错误说明即以 invalid_input 拒绝——不请求权限、
      // 不发 tool.started，由 finish 统一发出恰好一个 tool.completed。
      if (tool.validateInput !== undefined) {
        let message: string | undefined;
        try {
          message = tool.validateInput(input, scope);
        } catch (e) {
          return finish(
            "error",
            errorResult("tool_failed", `工具 "${tool.name}" validateInput 抛出异常：${String(e)}`),
          );
        }
        if (message !== undefined) {
          return finish("error", errorResult("invalid_input", message));
        }
      }

      // 3. 权限主体（纯函数）
      let requests: SubjectRequest[];
      try {
        requests = tool.permissionSubjects(input, scope);
      } catch (e) {
        return finish(
          "error",
          errorResult(
            "tool_failed",
            `工具 "${tool.name}" permissionSubjects 抛出异常：${String(e)}`,
          ),
        );
      }

      // 4. 解析资源（唯一做 I/O 的准备步骤）
      let subjects: PermissionSubject[];
      try {
        const resolver = tool.resolveSubject;
        subjects = await resolveSubjects(
          requests,
          scope,
          resolver === undefined ? undefined : (request) => resolver(request, scope, input),
        );
      } catch (e) {
        const failure = resolveFailure(e);
        return finish("error", errorResult(failure.code, failure.message));
      }

      sensitiveForModel = options?.sensitiveForModel?.(subjects) ?? false;
      // 5. 权限（闸门封装 ask 的等待与取消）
      if (aborted(scope.signal)) {
        return finish("cancelled", errorResult("cancelled", "调用已被中断"));
      }
      const preview = tool.confirmationPreview?.bind(tool);
      const askUser = scope.askUser;
      const gateStart = Date.now();
      let outcome;
      try {
        outcome = await scope.gate.check(
          subjects,
          call.callId,
          scope.signal,
          {
            turnId,
            events: scope.events,
            ...(scope.parentCallId !== undefined
              ? { parentCallId: scope.parentCallId, toolName: call.name }
              : {}),
          },
          {
            forceAsk: hookAskReason !== undefined,
            askReason: hookAskReason,
            preview:
              preview === undefined
                ? undefined
                : () =>
                    preview(input, {
                      signal: scope.signal,
                      sessionId: scope.sessionId,
                      origin: scope.origin,
                      ...(askUser && {
                        askUser: (req: AskUserRequest) =>
                          askUser.ask(
                            call.callId,
                            req,
                            { turnId, events: scope.events },
                            scope.signal,
                          ),
                      }),
                      async read(subject) {
                        const read = await scope.gate.check([subject], call.callId, scope.signal, {
                          turnId,
                          events: scope.events,
                        });
                        if (read.decision.action !== "allow") throw new Error(read.decision.reason);
                      },
                    }),
            tool: tool.name,
            input,
          },
        );
      } catch (e) {
        if (aborted(scope.signal)) {
          return finish("cancelled", errorResult("cancelled", "调用已被中断"));
        }
        return finish(
          "error",
          errorResult("tool_failed", `权限判定异常：${e instanceof Error ? e.message : String(e)}`),
        );
      }
      // 等待 ask 回复期间被中断（resolved 已由 gate 发出）
      if (outcome.cancelled === true) {
        return finish("cancelled", errorResult("cancelled", outcome.decision.reason));
      }
      const { decision } = outcome;
      scope.diagnostics?.record("tool.permission", {
        callId: call.callId,
        tool: tool.name,
        subjects: subjects.map((s) => ({ kind: s.kind, target: s.target })),
        action: decision.action,
        source: decision.source,
        rule: decision.matchedRule?.description,
        durationMs: Date.now() - gateStart,
      });
      if (decision.action !== "allow") {
        stopTurn = outcome.stopTurn === true;
        const otherWorktree = decision.errorCode === "other_worktree";
        // events.md：被规则直接拒绝的调用发出 permission.resolved（ask 流程已由 gate 发出）
        if (outcome.resolvedEmitted !== true) {
          await scope.events.emit(
            "permission.resolved",
            {
              callId: call.callId,
              action: "deny",
              source: decision.source,
              rule: decision.matchedRule?.description ?? decision.reason,
              ...(otherWorktree ? { code: "other_worktree" as const } : {}),
            },
            { turnId },
          );
        }
        return finish(
          "denied",
          errorResult(
            otherWorktree ? "other_worktree" : "permission_denied",
            `权限拒绝：${decision.reason}`,
          ),
        );
      }

      // 6. tool.started（写入成功后才继续执行；代理调用记录可选 target: { name, input }）
      await scope.events.emit(
        "tool.started",
        {
          callId: call.callId,
          ...(call.externalToolCallId !== undefined
            ? { externalToolCallId: call.externalToolCallId }
            : {}),
          name: call.name,
          input: target !== undefined ? entryInput : input,
          ...(target !== undefined ? { target: { name: target.name, input } } : {}),
          subjects: outcome.subjects,
          mutates: tool.traits.mutates,
          fileEffects: tool.traits.fileEffects,
          pinResult: tool.traits.pinResult,
          permission: {
            action: decision.action,
            source: decision.source,
            rule: decision.matchedRule?.description,
            grant: decision.matchedRule?.grant,
          },
          ...(scope.parentCallId !== undefined ? { parentCallId: scope.parentCallId } : {}),
        },
        { turnId },
      );

      // 7. 执行（AbortSignal 传播到工具；超时并入口径）
      // 生效超时：可由输入覆盖时取输入值（封顶 maxTimeoutMs），否则取声明默认值；
      // 兜底计时器在生效值外加余量，让工具自带的超时先触发。
      const timeoutMs = timeoutMsOverrideOf(tool, input) ?? tool.traits.timeoutMs;
      const execTimeout =
        timeoutMs === undefined
          ? undefined
          : createPausableTimeout(timeoutMs + EXECUTOR_TIMEOUT_GRACE_MS);
      const timeoutSignal = execTimeout?.signal;
      const combined = timeoutSignal
        ? AbortSignal.any([scope.signal, timeoutSignal])
        : scope.signal;
      const pauseTimeouts = (): (() => void) => {
        execTimeout?.pause();
        const resumeParent = scope.pauseTimeouts?.();
        let resumed = false;
        return () => {
          if (resumed) return;
          resumed = true;
          resumeParent?.();
          execTimeout?.resume();
        };
      };
      // ADR-0032：提问通道注入（与 gate 同手法）——工具只见 askUser 能力；
      // 缺省该字段时声明 needsUser 的工具按 not_interactive 结算
      const questionBroker = scope.askUser;
      const attachmentStore = scope.attachments;
      let abandoned = false;
      const toolCtx = {
        ...(scope.origin ? { origin: scope.origin } : {}),
        cwd: scope.cwd,
        workspaceRoot: scope.workspaceRoot,
        paths: scope.paths,
        sessionId: scope.sessionId,
        turnId,
        callId: scope.contextCallId ?? call.callId,
        signal: combined,
        subjects: outcome.subjects,
        permissions: {
          additionalRoots: scope.gate.additionalRoots,
          check: (req: SubjectRequest) => scope.gate.checkLexical(req),
        },
        fs: scope.platform.fs,
        process: scope.platform.process,
        readState: scope.readState,
        ...(questionBroker !== undefined
          ? {
              askUser: async (request: AskUserRequest) => {
                const resume = request.questions.some((q) => q.externalMarkdown)
                  ? pauseTimeouts()
                  : undefined;
                const reply = await questionBroker
                  .ask(call.callId, request, { turnId, events: scope.events }, combined)
                  .finally(() => resume?.());
                if (reply.kind === "answered") {
                  for (const answer of reply.answers) {
                    if ("declined" in answer || !answer.attachments?.length) continue;
                    if (!scope.attachments || !scope.attachmentsDir)
                      throw new Error("附件存储不可用");
                    const saved = await saveInputAttachments(
                      scope.attachments,
                      answer.attachments,
                      true,
                      combined,
                    );
                    answer.files = saved.files;
                    answer.images = saved.attachments;
                    answer.references = attachmentReferences(saved.files, (file) =>
                      scope.paths.join(scope.attachmentsDir ?? "", scope.sessionId, file),
                    );
                    delete answer.attachments;
                  }
                }
                return reply;
              },
            }
          : {}),
        ...(scope.schedule !== undefined ? { schedule: scope.schedule } : {}),
        ...(scope.sessions !== undefined ? { sessions: scope.sessions } : {}),
        ...(scope.notes !== undefined ? { notes: scope.notes } : {}),
        ...(scope.history !== undefined ? { history: scope.history } : {}),
        ...(scope.pages !== undefined ? { pages: scope.pages } : {}),
        ...(scope.projectPages !== undefined ? { projectPages: scope.projectPages } : {}),
        pauseTimeouts,
        ...(scope.attachmentsDir !== undefined
          ? (() => {
              const attachmentsDir = scope.attachmentsDir;
              return {
                attachmentPath: (file: string) =>
                  scope.paths.join(attachmentsDir, scope.sessionId, file),
              };
            })()
          : {}),
        ...(attachmentStore !== undefined
          ? {
              saveFileAttachment: (input: {
                data: Uint8Array;
                mimeType?: string | undefined;
                label: string;
                inline?: InlinePageMeta | undefined;
              }) =>
                attachmentStore.saveFile({
                  data: input.data,
                  mimeType: input.mimeType,
                  label: input.label,
                  source: "upload",
                  ...(input.inline !== undefined ? { inline: input.inline } : {}),
                }),
              loadFileAttachment: (att: Pick<FileAttachment, "file" | "sha256">) =>
                attachmentStore.load(att),
              saveImageAttachment: (input: {
                data: Uint8Array;
                mimeType: ImageMimeType;
                label?: string | undefined;
                signal?: AbortSignal | undefined;
              }) =>
                attachmentStore.save({
                  data: input.data,
                  mimeType: input.mimeType,
                  source: attachmentSource,
                  signal: input.signal ?? combined,
                  ...(input.label !== undefined ? { label: input.label } : {}),
                }),
            }
          : {}),
        ...(scope.shellEnvStrip !== undefined ? { shellEnvStrip: scope.shellEnvStrip } : {}),
        shell: scope.shell,
        progress: (chunk: string, stream?: "stdout" | "stderr" | "info") => {
          if (abandoned) return;
          scope.events.emitEphemeral(
            "tool.progress",
            { callId: call.callId, stream: stream ?? "info", chunk },
            { turnId },
          );
        },
      };

      const effectiveAbortGraceMs = Math.max(0, tool.traits.abortGraceMs ?? abortGraceMs);
      let result: ToolResult;
      let executionStatus: "error" | "cancelled" | undefined;
      const execStart = Date.now();
      const trackFileCheckpoints = tool.traits.suppressFilesWrittenNotify !== true;
      if (trackFileCheckpoints) {
        await scope.checkpoint?.("before", call.callId, outcome.subjects, scope.sessionId);
      }
      try {
        const execOutcome = await awaitWithAbortGrace(
          () => {
            started = true;
            return tool.execute(input, toolCtx);
          },
          combined,
          effectiveAbortGraceMs,
        );
        if (execOutcome === GRACE_EXPIRED) {
          abandoned = true;
          const settled = abortSettlement(tool.name, scope.signal, timeoutSignal, timeoutMs) ?? {
            status: "cancelled" as const,
            result: errorResult("cancelled", "调用已被中断"),
          };
          executionStatus = settled.status;
          result = settled.result;
        } else {
          result = execOutcome;
          if (result.status === "ok" && outcome.resultNotice !== undefined) {
            result = {
              ...result,
              modelContent: `${result.modelContent}\n${outcome.resultNotice}`,
            };
          }
        }
      } catch (e) {
        const settled = abortSettlement(tool.name, scope.signal, timeoutSignal, timeoutMs);
        if (settled !== undefined) {
          executionStatus = settled.status;
          result = settled.result;
        } else {
          executionStatus = "error";
          result = errorResult(
            "tool_failed",
            `工具 "${tool.name}" 抛出异常：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      } finally {
        execTimeout?.dispose();
        if (trackFileCheckpoints) {
          await scope.checkpoint?.("after", call.callId, outcome.subjects, scope.sessionId);
        }
      }
      if (executionStatus !== undefined) return finish(executionStatus, result);
      if (aborted(scope.signal)) {
        return finish("cancelled", result);
      }

      scope.diagnostics?.record("tool.exec", {
        callId: call.callId,
        tool: tool.name,
        status: result.status,
        durationMs: Date.now() - execStart,
        modelChars: result.modelContent.length,
      });

      // 7.4 文件写入通知（ADR-0125）：按 edit 权限主体提取写入路径通知外部连接器（不按工具名分支）；
      // 声明了 suppressFilesWrittenNotify 的工具自身已完成同步，不重复上报 agent.wrote。
      if (
        result.status === "ok" &&
        tool.traits.suppressFilesWrittenNotify !== true &&
        scope.onFilesWritten !== undefined
      ) {
        const written = [
          ...new Set(
            outcome.subjects
              .filter((s) => s.kind === "edit")
              .map((s) => s.resolved ?? s.target)
              .filter((p) => p.length > 0),
          ),
        ];
        if (written.length > 0) {
          try {
            await scope.onFilesWritten(written, scope.sessionId, scope.cwd);
          } catch (e) {
            scope.diagnostics?.record("tool.files_written_notify_failed", {
              callId: call.callId,
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }
      }

      // 7.5 PostToolUse Hook（hooks.md）：观察结果、追加反馈；不修改结果本体
      if (scope.hooks !== undefined) {
        const hookOut = await scope.hooks.run(
          "PostToolUse",
          {
            turnId,
            callId: call.callId,
            tool: tool.name,
            input,
            result: {
              status: result.status,
              modelContent: result.modelContent.slice(0, 4_000),
              error: result.status === "error" ? result.error : undefined,
            },
          },
          scope.signal,
        );
        if (hookOut?.feedback !== undefined && hookOut.feedback !== "") {
          result = {
            ...result,
            modelContent: `${result.modelContent}\n\n[hook] ${hookOut.feedback.slice(0, 4_000)}`,
          };
        }
      }
      const execution = await finish(result.status, result);
      return execution.status === "ok"
        ? { ...execution, approvedSubjects: outcome.subjects }
        : execution;
    },
  };
}
