/**
 * runTurn（agent-loop.md 第 2 节）。
 * 核心不变量：
 * - finish 是 Turn 的唯一出口；出口前结算所有未完成的工具调用
 * - 每个 message.assistant.toolCalls 中的 callId 恰好一个 tool.completed
 * - 持久化失败（session_failed）：立即停止，不再尝试写入（3.6）
 */
import type { BackgroundShellResult, SubagentResult } from "../protocol/events.js";
import type { EnsemblePostDelivery } from "../protocol/ensemble.js";
import type { SuiteReportDelivery } from "../protocol/suite.js";
import { randomUUID } from "node:crypto";

import {
  attachmentsToLoad,
  buildContext,
  runSummaryWithFallback,
  type CompactionPlan,
} from "../context/index.js";
import { clampReasoningEffort, isProviderError, type ProviderError } from "../provider/index.js";
import type {
  AgentDelegation,
  ContentBlock,
  FileRef,
  FileAttachment,
  FinishReason,
  ImageAttachment,
  LoopGuardConfig,
  MessageQuote,
  OpenArtifactWakeSnapshot,
  PageCommentsSnapshot,
  PermissionReviewedPayload,
  RuntimeStatus,
  SessionDispatchSource,
  SessionReportDelivery,
  SkillSnapshot,
  ToolCallRef,
  TurnEndReason,
  Usage,
  WorkModeSnapshot,
} from "../protocol/index.js";
import {
  advanceLoopGuard,
  DEFAULT_LOOP_GUARD,
  loopGuardArgs,
  loopGuardSignature,
  type LoopGuardRun,
} from "../protocol/index.js";
import { SessionError, settlementOrder } from "../session/index.js";
import { createExecutionScope, type ExecutionScope } from "../tools/index.js";
import { preparedContent, type PreparedInput } from "../protocol/input.js";
import { consumeStream, EmptyResponseError, type StreamAccumulation } from "./stream.js";
import type { TurnDeps } from "./types.js";
import { describeImages } from "./roles.js";
import { runHookContextSnapshot } from "./hook-context.js";
import { loadSubdirInstructions } from "./subdir-instructions.js";

function isPersistenceFailure(e: unknown): boolean {
  return e instanceof SessionError && (e.code === "session_failed" || e.code === "session_closed");
}

/**
 * Provider 请求失败的用户可读提示（provider-setup.md 第 1 节）。
 * 向导不做连接测试：密钥/地址/模型 id 的校验推迟到首次真实请求，
 * 这里按 ProviderError.kind 翻译为补救命令。CLI 与 TUI 都渲染
 * turn.completed.error.message，翻译只在这里做一份。
 */
export function providerFailureHint(
  e: ProviderError,
  providerId: string,
  sent?: {
    reasoningEffort?: string | undefined;
    producedOutput?: boolean;
    retries?: number;
  },
): string {
  switch (e.kind) {
    case "auth":
      return `密钥可能无效：${e.message}（可用 /provider key ${providerId} 更新密钥）`;
    case "network":
    case "timeout":
      if (sent?.producedOutput === true) {
        return `服务商响应流中途断开，已重试 ${sent.retries ?? 0} 次仍失败：${e.message}。可发送「继续」接着做`;
      }
      return `服务地址不通：${e.message}（可运行 nctrn setup 检查或更新服务商配置）`;
    case "invalid_request":
      // ADR-0018 第 5 节：请求带思考参数时的 400 给档位定向提示
      // （档位声明与实际服务可能不一致——用户声明是声明方的判断）
      if (sent?.reasoningEffort !== undefined) {
        return (
          `该模型可能不支持档位 ${sent.reasoningEffort}：` +
          `${e.message}（可用 /provider thinking ${providerId} 或配置文件调整；` +
          `/effort off 关闭思考后再试）`
        );
      }
      return `模型 id 或地址路径可能有误：${e.message}（可运行 nctrn setup 检查配置，或用 /model 切换模型）`;
    default:
      return e.message;
  }
}

function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

export async function runTurn(
  deps: TurnDeps,
  content: ContentBlock[],
  attachments?: ImageAttachment[],
  fileRefs?: FileRef[],
  skill?: SkillSnapshot,
  delegate?: AgentDelegation,
  files?: FileAttachment[],
  subagent?: SubagentResult,
  workMode?: WorkModeSnapshot,
  backgroundShell?: BackgroundShellResult,
  ensemble?: EnsemblePostDelivery,
  ensembleQuietReminder?: true,
  suiteReport?: SuiteReportDelivery,
  pageComments?: PageCommentsSnapshot,
  pageCommentScreenshotIndices?: ReadonlySet<number>,
  quotes?: MessageQuote[],
  openArtifactWake?: OpenArtifactWakeSnapshot,
  dispatch?: SessionDispatchSource,
  sessionReport?: SessionReportDelivery,
): Promise<TurnEndReason | "failed"> {
  const { session, signal, config } = deps;
  const counters = { message: 0, call: 0 };
  // turnIndex 由日志推导（恢复后继续递增）；turnId 编号与之一致，
  // 避免恢复后 turnId 重新从 1 开始造成的误导（唯一性由随机后缀保证）
  const turnIndex = session.durableEvents().filter((e) => e.type === "turn.started").length + 1;
  const id = (kind: "message" | "call") =>
    deps.newId !== undefined
      ? deps.newId(kind)
      : `${kind}-${++counters[kind]}-${randomUUID().slice(0, 8)}`;

  const turnId =
    deps.newId !== undefined ? deps.newId("turn") : `turn-${turnIndex}-${randomUUID().slice(0, 8)}`;
  // ADR-0023：sha256 → base64 的 Turn 内缓存，避免每个 Step 重复读盘/编码；
  // 加载失败记 null，本 Turn 内不再重试；每请求最多 20 张，无需另设上限
  const imageCache = new Map<string, string | null>();
  const turnUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
  let steps = 0;
  let callSeq = 0;
  const nextCallId = () => `${turnId}-call-${++callSeq}`;

  const status = (s: RuntimeStatus) => {
    session.emitEphemeral("runtime.status", { status: s }, { turnId });
  };

  /**
   * 安全点取走插话（ADR-0070 §2）：`takeSteers` 同步移除条目并发布快照，
   * 这里按提交顺序逐条写 `message.user(steer)`。中断信号已触发时不消费。
   * 写完后、返回前调用 `afterSteers`（ADR-0086）：下一次请求之前的通用边界，
   * 不区分插话来源。`continueTurn` 不走这里。
   * 返回是否写入了插话（安全点 2 据此决定是否继续下一个 Step）。
   */
  async function deliverSteers(): Promise<boolean> {
    if (deps.takeSteers === undefined || aborted(signal)) return false;
    const taken = deps.takeSteers();
    for (const item of taken) await writeSteer(item);
    if (taken.length > 0) await deps.afterSteers?.(signal);
    return taken.length > 0;
  }

  /** 安全点 2 的续跑（§3.10）：注入点给出内容就写成插话，返回是否继续 */
  async function deliverContinuation(): Promise<boolean> {
    if (deps.continueTurn === undefined || aborted(signal)) return false;
    const item = await deps.continueTurn(signal);
    if (item === undefined || aborted(signal)) return false;
    await writeSteer(item);
    return true;
  }

  async function writeSteer(item: PreparedInput): Promise<void> {
    await session.emit(
      "message.user",
      {
        messageId: id("message"),
        content: preparedContent(item),
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        ...(item.files?.length ? { files: item.files } : {}),
        ...(item.fileRefs?.length ? { fileRefs: item.fileRefs } : {}),
        ...(item.skill !== undefined ? { skill: item.skill } : {}),
        ...(item.delegate !== undefined ? { delegate: item.delegate } : {}),
        ...(item.subagent !== undefined ? { subagent: item.subagent } : {}),
        ...(item.backgroundShell !== undefined ? { backgroundShell: item.backgroundShell } : {}),
        ...(item.ensemble !== undefined ? { ensemble: item.ensemble } : {}),
        ...(item.ensembleQuietReminder === true ? { ensembleQuietReminder: true as const } : {}),
        ...(item.suiteReport !== undefined ? { suiteReport: item.suiteReport } : {}),
        ...(item.dispatch !== undefined ? { dispatch: item.dispatch } : {}),
        ...(item.sessionReport !== undefined ? { sessionReport: item.sessionReport } : {}),
        ...(item.workMode !== undefined ? { workMode: item.workMode } : {}),
        ...(item.pageComments !== undefined ? { pageComments: item.pageComments } : {}),
        ...(item.openArtifactWake !== undefined ? { openArtifactWake: item.openArtifactWake } : {}),
        ...(item.quotes?.length ? { quotes: item.quotes } : {}),
        steer: true,
      },
      { turnId, pageCommentScreenshotIndices: item.pageCommentScreenshotIndices },
    );
  }

  const addUsage = (u: Usage | undefined) => {
    if (u === undefined) return;
    turnUsage.inputTokens += u.inputTokens;
    turnUsage.outputTokens += u.outputTokens;
    turnUsage.cacheReadTokens += u.cacheReadTokens ?? 0;
    turnUsage.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    turnUsage.reasoningTokens += u.reasoningTokens ?? 0;
  };

  let cleanedUp = false;
  async function cleanupTurn() {
    if (cleanedUp) return;
    cleanedUp = true;
    const cleanups = new Set(
      deps.tools.list().flatMap((tool) => (tool.finishTurn === undefined ? [] : [tool.finishTurn])),
    );
    for (const cleanup of cleanups) {
      try {
        await cleanup(session.id, turnId);
      } catch (error) {
        deps.execEnv.diagnostics?.record("tool.cleanup_failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }

  /** Turn 唯一出口：结算未完成调用 → turn.completed（持久化失败时直接返回） */
  async function finish(
    reason: TurnEndReason,
    error?: { code: string; message: string },
  ): Promise<TurnEndReason> {
    await cleanupTurn();
    if (session.health !== "ok") return reason; // 3.6：无法再可靠写入
    // 结算本 Turn 中尚未 tool.completed 的调用（ADR-0137：嵌套调用先于所属 execute）
    for (const call of settlementOrder(session.state().unsettledCalls.values())) {
      if (call.turnId !== turnId) continue;
      await session.emit(
        "tool.completed",
        {
          callId: call.callId,
          name: call.name,
          status: "cancelled",
          modelContent: `[调用未执行：Turn 以 ${reason} 结束]`,
          error: {
            code: reason === "aborted" ? "cancelled" : "turn_ended",
            message: `Turn 以 ${reason} 结束，调用被结算`,
          },
          ...(call.parentCallId !== undefined ? { parentCallId: call.parentCallId } : {}),
        },
        { turnId },
      );
    }
    await session.emit(
      "turn.completed",
      { reason, steps, usage: { ...turnUsage }, error },
      { turnId },
    );
    // TurnEnd Hook（hooks.md）：仅通知，无效果；失败已在 runner 内降级
    await deps.execEnv.hooks
      ?.run("TurnEnd", { turnId, reason, steps, usage: { ...turnUsage } })
      .catch(() => undefined);
    await session.flush().catch(() => undefined);
    if (deps.deferIdle !== undefined) deps.deferIdle(turnId);
    else status("idle");
    return reason;
  }

  /** 写入 assistant 消息（完整或中断时的部分内容） */
  async function emitAssistant(
    acc: StreamAccumulation,
    messageId: string,
    finishReason: FinishReason | "aborted",
  ): Promise<void> {
    addUsage(acc.usage);
    if (acc.content.length === 0 && acc.toolCalls.length === 0) return;
    await session.emit(
      "message.assistant",
      {
        messageId,
        model: deps.model.model.ref,
        // ADR-0026 §6：记录产生本条消息的生效协议；无协议的 Provider 不写
        ...(deps.model.model.protocol !== undefined ? { protocol: deps.model.model.protocol } : {}),
        content: acc.content,
        toolCalls: acc.toolCalls,
        usage: acc.usage,
        ...(acc.timing !== undefined ? { timing: acc.timing } : {}),
        finishReason,
      },
      { turnId },
    );
  }

  function executionScope(): ExecutionScope {
    const state = session.state();
    return createExecutionScope(deps.execEnv, {
      ...(deps.execEnv.currentDirectory?.() ?? {
        cwd: state.meta.cwd,
        workspaceRoot: state.meta.workspaceRoot,
      }),
      sessionId: session.id,
      turnId,
      signal,
      events: {
        emit: async (type, payload, options) => {
          await session.emit(type, payload, options ?? {});
          if (type === "permission.reviewed")
            addUsage((payload as PermissionReviewedPayload).usage);
        },
        emitEphemeral: (type, payload, options) => {
          session.emitEphemeral(type, payload, options ?? {});
        },
      },
      // ADR-0035 §5：每次调用按当时模型的编辑工具能力筛选——
      // 模型切换后下一次调用即生效
      editTool: deps.model.model.capabilities.editTool,
    });
  }

  // context.md 6.5 + ADR-0065：配额按「两次模型请求之间」计（每次 message.assistant
  // 写入后清零）；摘要一旦失败，本 Turn 内不再尝试摘要（summaryFailed 保持为 true）。
  let pruneAttempted = false;
  let summaryAttempted = false;
  let summaryFailed = false;
  let forceCompaction = false;
  /** 最近一次请求实际携带的思考档位（invalid_request 定向提示用） */
  let sentEffort: string | undefined;
  // 思考档位快照（ADR-0018 §3）：Turn 开始时对会话意图按模型可用集合
  // 就近降档一次并固定，本 Turn 内所有模型请求一致使用。Turn 中途的
  // 档位变更只写持久化配置（session.config_changed），不影响本 Turn
  // 请求，下一 Turn 生效——同一助手回合（含工具循环）内切换思考模式
  // 违反 Anthropic 对 thinking 的单一模式约束（off→启用会被拒）。
  const turnEffort = clampReasoningEffort(
    session.state().config.reasoningEffort,
    deps.model.model.capabilities.reasoningEffort,
  );

  // ADR-0063：重复调用保护。判定点在第 4 步每次工具结算之后（同一步里
  // 并行/串行的调用各算一次）：达到 stopAt 立即 finish，不再发下一次请求，
  // 中间不会插入其他模型输出。Builder 用同一份协议层实现在投影里重建
  // 第 warnAt 次的说明，因此这里不写事件、不改工具结果。
  const loopGuard: LoopGuardConfig | false = config.loopGuard ?? DEFAULT_LOOP_GUARD;
  let loopRun: LoopGuardRun | undefined;
  /**
   * 记录一次工具结果并返回触发停止时的错误；未达到 stopAt 返回 undefined。
   * 只按签名计数——不读工具名做分支。入参与结果都取持久化事件里的同一份数据：
   * 入参来自 `message.assistant.toolCalls`（`rawInput` 兜底），结果正文取
   * `tool.completed.modelContent`（执行器交给模型、已含截断说明的那份）。
   */
  function trackLoop(
    call: ToolCallRef,
    status: string,
    modelContent: string,
  ): { message: string } | undefined {
    if (loopGuard === false) return undefined;
    // 与 Builder 的重建口径一致：取消/恢复补写的结算不算"工具返回的结果"
    if (status === "cancelled") return undefined;
    const args = loopGuardArgs(call);
    loopRun = advanceLoopGuard(loopRun, loopGuardSignature(call.name, args, modelContent));
    if (loopRun.count < loopGuard.stopAt) return undefined;
    return {
      message: `检测到重复调用：${call.name} 连续 ${loopRun.count} 次返回相同结果，已停止这一轮`,
    };
  }

  /**
   * 执行一次 L2 摘要计划：成功写 context.compacted(kind="summary") 并返回 true；
   * 沿用前缀失败（非中断）时在 runSummaryWithFallback 内回退文本转录再试一次；
   * 两种形式都失败或中断不写任何压缩事件（context.md 6.6），返回 false。
   */
  async function runSummaryPlan(plan: CompactionPlan): Promise<boolean> {
    let result: Awaited<ReturnType<typeof runSummaryWithFallback>>;
    try {
      result = await runSummaryWithFallback({
        model: deps.model,
        plan,
        history: session.state().history,
        sessionId: deps.rootSessionId ?? session.id,
        signal,
        firstEventTimeoutMs: config.firstEventTimeoutMs,
        idleTimeoutMs: config.idleTimeoutMs,
        diagnostics: deps.execEnv.diagnostics,
        turnId,
      });
    } catch {
      return false;
    }
    if (aborted(signal)) return false;
    await session.emit(
      "context.compacted",
      { kind: "summary", throughSeq: plan.throughSeq, ...result, model: deps.model.model.ref },
      { turnId },
    );
    return true;
  }

  try {
    // ── 开始 ──
    await session.emit("turn.started", { turnIndex }, { turnId });
    const userEvent = await session.emit(
      "message.user",
      {
        messageId: id("message"),
        content,
        ...(dispatch !== undefined ? { dispatch } : {}),
        ...(sessionReport !== undefined ? { sessionReport } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(files?.length ? { files } : {}),
        ...(subagent !== undefined ? { subagent } : {}),
        ...(backgroundShell !== undefined ? { backgroundShell } : {}),
        ...(ensemble !== undefined ? { ensemble } : {}),
        ...(ensembleQuietReminder === true ? { ensembleQuietReminder: true as const } : {}),
        ...(suiteReport !== undefined ? { suiteReport } : {}),
        ...(fileRefs?.length ? { fileRefs } : {}),
        ...(skill ? { skill } : {}),
        ...(delegate ? { delegate } : {}),
        ...(workMode ? { workMode } : {}),
        ...(pageComments ? { pageComments } : {}),
        ...(openArtifactWake ? { openArtifactWake } : {}),
        ...(quotes?.length ? { quotes } : {}),
      },
      { turnId, pageCommentScreenshotIndices },
    );

    // UserPromptSubmit Hook（hooks.md 第 1 节）：仅在由用户输入发起时触发，
    // 在 message.user 写入后、TurnStart 之前运行；block 时丢弃 additionalContext。
    const shouldRunUserPrompt =
      deps.userPrompt !== false &&
      session.state().meta.parent === undefined &&
      subagent === undefined &&
      backgroundShell === undefined &&
      ensemble === undefined &&
      ensembleQuietReminder !== true &&
      suiteReport === undefined &&
      sessionReport === undefined &&
      workMode?.source !== "runtime";
    if (shouldRunUserPrompt && deps.execEnv.hooks !== undefined) {
      const explicitPrompt = deps.userPrompt === false ? undefined : deps.userPrompt;
      const promptText =
        explicitPrompt !== undefined
          ? explicitPrompt.text
          : content
              .filter((b): b is { type: "text"; text: string } => b.type === "text")
              .map((b) => b.text)
              .join("\n");
      const promptSkill = explicitPrompt?.skill;
      const promptHook = await deps.execEnv.hooks
        .run(
          "UserPromptSubmit",
          {
            turnId,
            text: promptText,
            ...(promptSkill !== undefined ? { skill: promptSkill } : {}),
          },
          signal,
        )
        .catch(() => undefined);
      if (promptHook?.block === true) {
        return await finish("error", {
          code: "hook_blocked",
          message: promptHook.reason ?? "UserPromptSubmit Hook 拦截",
        });
      }
      if (promptHook?.contextEntries !== undefined && promptHook.contextEntries.length > 0) {
        await session.emit(
          "hook.context",
          { point: "UserPromptSubmit", entries: promptHook.contextEntries },
          { turnId },
        );
      }
    }

    // TurnStart Hook（hooks.md 第 1 节）：block → Turn 以 error(hook_blocked) 结算
    const startHook = await deps.execEnv.hooks
      ?.run(
        "TurnStart",
        {
          turnId,
          text: userEvent.payload.content
            .filter((b): b is { type: "text"; text: string } => b.type === "text")
            .map((b) => b.text)
            .join("\n"),
        },
        signal,
      )
      .catch(() => undefined);
    if (startHook?.block === true) {
      return await finish("error", {
        code: "hook_blocked",
        message: startHook.reason ?? "TurnStart Hook 拦截",
      });
    }

    await deps.prepareTools?.(signal);
    // ── Step 循环 ──
    for (;;) {
      if (aborted(signal)) return await finish("aborted");
      // 3.8：maxSteps 未配置时不限步数——不会因步数上限结束；正常由模型
      // stop 或用户中断收尾，其他失败/拒绝出口遵循原有规则
      if (config.maxSteps !== undefined && steps >= config.maxSteps) {
        return await finish("max_steps");
      }
      steps += 1;

      // 1. 构建上下文（纯计算）
      await describeImages(deps, turnId);
      status("thinking");
      const state = session.state();
      // ADR-0023：把将进入请求的图片附件引用经 AttachmentStore 读为
      // base64 交给 Builder（Loop 做 I/O，Builder 纯计算）。store 缺失
      // 视同全部缺失（attachmentData 为空 Map → 缺失占位 + 诊断）。
      const imageRefs = attachmentsToLoad(state.history, deps.model.model, session.durableEvents());
      let attachmentData: ReadonlyMap<string, string> | undefined;
      if (imageRefs.length > 0) {
        const store = deps.execEnv.attachments;
        const data = new Map<string, string>();
        for (const ref of imageRefs) {
          let b64 = imageCache.get(ref.sha256);
          if (b64 === undefined) {
            const bytes = store !== undefined ? await store.load(ref) : undefined;
            b64 = bytes === undefined ? null : Buffer.from(bytes).toString("base64");
            imageCache.set(ref.sha256, b64);
          }
          if (b64 !== null) data.set(ref.sha256, b64);
        }
        attachmentData = data;
      }
      const memorySnapshot = deps.memory?.();
      const gitPreferences = deps.gitPreferences?.();
      const built = buildContext({
        ...(memorySnapshot !== undefined ? { memory: memorySnapshot } : {}),
        ...(gitPreferences !== undefined ? { gitPreferences } : {}),
        skills: deps.skills,
        ...(state.hookContext !== undefined ? { hookContext: state.hookContext } : {}),
        history: state.history,
        todos: state.todos,
        notes: state.notes,
        model: deps.model.model,
        tools: deps.tools.specs(deps.model.model.capabilities.editTool),
        instructions: deps.instructions,
        environment: deps.environment,
        events: session.durableEvents(),
        compactionThreshold: deps.compactionThreshold,
        compactionPruneLimit: deps.compactionPruneLimit,
        loopGuard,
        compactionState: { pruneAttempted, summaryAttempted, force: forceCompaction },
        ...(deps.basePrompt !== undefined ? { basePrompt: deps.basePrompt } : {}),
        ...(attachmentData !== undefined ? { attachmentData } : {}),
      });
      if (built.missingAttachments !== undefined) {
        for (const att of built.missingAttachments) {
          deps.execEnv.diagnostics?.record("context.attachment_missing", {
            turnId,
            file: att.file,
            sha256: att.sha256,
          });
        }
      }
      deps.execEnv.diagnostics?.record("context.build", {
        turnId,
        sections: built.report.sections.map((s) => ({
          name: s.name,
          chars: s.chars,
          estimatedTokens: s.estimatedTokens,
          truncated: s.truncated,
        })),
        totalChars: built.report.totalChars,
        estimatedTokens: built.report.estimatedTokens,
        budgetTokens: built.report.budgetTokens,
        overBudget: built.overBudget,
        compaction: built.compaction?.kind,
      });
      // 6.5 + ADR-0065：执行压缩计划——两次模型请求之间 L1 修剪 / L2 摘要各至多一次；
      // 预防性摘要失败降级为未压缩继续且本 Turn 不再摘要，必须压缩失败走 6.6 报错
      const plan = built.compaction;
      if (plan?.kind === "prune" && !pruneAttempted) {
        pruneAttempted = true;
        forceCompaction = false;
        status("compacting");
        await session.emit(
          "context.compacted",
          { kind: "prune", throughSeq: plan.throughSeq },
          { turnId },
        );
        continue;
      }
      if (plan?.kind === "summary" && !summaryAttempted) {
        summaryAttempted = true;
        status("compacting");
        const ok = await runSummaryPlan(plan);
        if (aborted(signal)) return await finish("aborted");
        if (ok) {
          await runHookContextSnapshot(
            session,
            deps.execEnv.hooks,
            "SessionStart",
            { resumed: false, source: "compact" },
            signal,
          );
          if (aborted(signal)) return await finish("aborted");
          await deps.refreshMemory?.();
          if (aborted(signal)) return await finish("aborted");
          pruneAttempted = true;
          forceCompaction = false;
          continue;
        }
        summaryFailed = true;
        if (built.mustCompact) {
          return await finish("error", {
            code: "compaction_failed",
            message:
              `上下文超出预算（估算 ${built.report.estimatedTokens} / 预算 ${built.report.budgetTokens} token）` +
              `且摘要压缩失败；请使用 /compact 压缩或切换到更大窗口的模型`,
          });
        }
      }
      if (built.overBudget || built.mustCompact) {
        // 6.6：必须压缩却没有可行路径 → 明确报错，不静默截断
        return await finish("error", {
          code: "compaction_failed",
          message: `上下文超出预算（估算 ${built.report.estimatedTokens} / 预算 ${built.report.budgetTokens} token）；请使用 /compact 压缩或切换到更大窗口的模型`,
        });
      }

      // 2. 调用模型并消费流（toolChoice 注入点：subagent.md 第 2 节兜底轮）
      const messageId = id("message");
      // 思考档位（ADR-0018）：使用 Turn 开始时快照的 turnEffort，本 Turn
      // 内请求档位固定不变；off / 无可用档 → 不携带（适配器 omit）。
      // 强制 toolChoice 轮（子代理 finish 兜底轮）Runtime 不携带档位，
      // 整轮关闭思考——适配器层 toolChoice+档位共存时丢弃 toolChoice，
      // 故此处先行规避。
      const effort = deps.toolChoice === undefined ? turnEffort : undefined;
      sentEffort = effort;
      const request = {
        ...built.request,
        // ADR-0031 §3：Runtime 为每个模型请求填会话 ID（子代理填根会话 ID）
        sessionId: deps.rootSessionId ?? session.id,
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        ...(deps.toolChoice !== undefined ? { toolChoice: deps.toolChoice } : {}),
      };
      const outcome = await consumeStream(deps, request, turnId, messageId, nextCallId);

      if (outcome.kind === "aborted") {
        await emitAssistant(outcome.acc, messageId, "aborted");
        return await finish("aborted");
      }
      if (outcome.kind === "failed") {
        await emitAssistant(outcome.acc, messageId, "aborted");
        const e = outcome.error;
        // 6.5：Provider 报告 context_overflow → 逐档升级：
        // 先 L1 修剪（有新边界时），否则 L2 摘要；都不可用才按 6.6 结束
        if (isProviderError(e) && e.kind === "context_overflow") {
          if (!pruneAttempted || !summaryAttempted) {
            forceCompaction = true;
            continue;
          }
          return await finish("error", {
            code: "compaction_failed",
            message: `Provider 报告上下文溢出且无可行压缩路径：${e.message}；请使用 /compact 或切换更大窗口的模型`,
          });
        }
        return await finish("error", {
          code:
            e instanceof EmptyResponseError
              ? "provider_empty_response"
              : isProviderError(e)
                ? `provider_${e.kind}`
                : "provider_error",
          message: isProviderError(e)
            ? providerFailureHint(e, deps.model.model.ref.provider, {
                reasoningEffort: sentEffort,
                producedOutput: outcome.producedOutput,
                retries: outcome.retries,
              })
            : e instanceof Error
              ? e.message
              : String(e),
        });
      }

      // 3. emit message.assistant，按结束原因分流
      const reason = outcome.finishReason;
      await emitAssistant(outcome.acc, messageId, reason);
      // ADR-0065 §1/§2：模型请求完成（message.assistant 写入）后清零本窗口的
      // 修剪与摘要标记；若本 Turn 摘要已失败过，则 summaryAttempted 保持为 true。
      pruneAttempted = false;
      summaryAttempted = summaryFailed;

      if (reason === "length") return await finish("truncated");
      if (reason === "content_filter") return await finish("refused");
      if (reason === "other") {
        return await finish("error", {
          code: "unexpected_finish",
          message: "Provider 以意外原因结束",
        });
      }
      const toolCalls = outcome.acc.toolCalls;
      if (reason === "stop" && toolCalls.length === 0) {
        // 安全点 2（ADR-0070 §2）：有待消费的插话就不结束 Turn——不打断纯文本
        // 输出，写入插话后继续下一个 Step；maxSteps 照常计数
        if (await deliverSteers()) continue;
        // §3.10：注入点决定是否续跑（例如目标模式的核对说明）
        if (await deliverContinuation()) continue;
        return await finish("done");
      }
      if (reason === "tool_calls" && toolCalls.length === 0) {
        return await finish("error", {
          code: "unexpected_finish",
          message: "Provider 报告 tool_calls 但未给出工具调用",
        });
      }
      // stop/tool_calls 且存在调用 → 按模型给出的顺序执行

      // 4. 执行工具
      for (const call of toolCalls) {
        if (aborted(signal)) break;
        status("running_tool");
        const scope = executionScope();
        const execution = await deps.executor.execute(call, scope);
        if (execution.approvedSubjects?.length) {
          const state = session.state();
          const loaded = await loadSubdirInstructions({
            platform: scope.platform,
            workspaceRoot: scope.workspaceRoot,
            instructionWorkspaceRoot: deps.instructionWorkspaceRoot ?? state.meta.workspaceRoot,
            instructions: deps.instructions,
            history: state.history,
            subjects: execution.approvedSubjects,
          });
          if (loaded !== undefined) await session.emit("instructions.loaded", loaded, { turnId });
        }
        if (execution.stopTurn) {
          return await finish("aborted");
        }
        // ADR-0063：重复调用保护在每次 tool.completed 之后判定——达到 stopAt
        // 立即结束 Turn，不再发下一次请求；剩余调用由 finish 结算。
        const loop = trackLoop(call, execution.status, execution.result.modelContent);
        if (loop !== undefined) {
          return await finish("error", { code: "loop_detected", message: loop.message });
        }
        // 注入的结束谓词（subagent.md 第 2 节）：调用方判定 Turn 已完成，
        // 正常 done 收尾——Agent Loop 不读工具名
        if (deps.shouldFinish?.(session.state(), turnId) === true) {
          return await finish("done");
        }
        status("thinking");
      }
      if (aborted(signal)) return await finish("aborted");
      // 安全点 1（ADR-0070 §2）：一个 Step 的工具调用全部结算后、下一次请求前
      // 消费插话；build 会把它们随后带给模型（3.1）
      await deliverSteers();
      // 回到循环顶部：工具结果已持久化，下一次 build 带给模型（3.1）
    }
  } catch (e) {
    if (isPersistenceFailure(e)) {
      // 3.6：会话进入 failed，立即停止，不再写入任何事件
      return "failed";
    }
    if (aborted(signal)) {
      try {
        return await finish("aborted");
      } catch (inner) {
        if (!isPersistenceFailure(inner)) throw inner;
        return "failed";
      }
    }
    // Runtime 内部错误：记录并结束 Turn，不把堆栈交给模型（3.4）
    try {
      session.emitEphemeral(
        "runtime.error",
        {
          code: "runtime_internal",
          message: e instanceof Error ? e.message : String(e),
        },
        { turnId },
      );
      return await finish("error", {
        code: "runtime_internal",
        message: e instanceof Error ? e.message : String(e),
      });
    } catch (inner) {
      if (!isPersistenceFailure(inner)) throw inner;
      return "failed";
    }
  } finally {
    await cleanupTurn();
  }
}
