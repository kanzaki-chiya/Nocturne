/**
 * 权限闸门（tools.md 第 3 节步骤 5、permissions.md 第 7 节）。
 * 求值为 ask 时——
 *   interactive 发出 permission.requested 并等待 respondPermission / 中断，
 *   然后发出 permission.resolved（gate 内部完成，Executor 不再补发）；
 *   非 interactive 直接把 ask 结算为 deny（source: "non_interactive"），不发 requested。
 * smart 先经审查；确认选项由权限层计算，高风险/编码命令与外部 edit 只给一次性选项。
 * remember 生成对应范围的 Grant；项目 Grant 写盘失败时降级为
 * 会话 Grant 并发出 runtime.warning（permissions.md 5.4）。
 */
import type {
  AssistantConfig,
  Grant,
  PermissionOption,
  PermissionReply,
  PermissionSubject,
  SubjectRequest,
} from "../protocol/index.js";
import { grantFromSubject, grantKey, matchGrant } from "./grants.js";
import { isIdentityKind } from "./identity.js";
import {
  findRiskySegment,
  isCompositeShell,
  isOpaquePowerShellCommand,
  normalizePathText,
  shellDialect,
  suggestShellRulePattern,
  validateShellRulePattern,
} from "./pattern.js";
import { budgetUserMessages } from "./review-input.js";
import type { ReviewFactsProvider } from "./review-facts.js";
import type {
  PermissionDecision,
  PermissionPolicy,
  ReviewerRules,
  ReviewFacts,
  ReviewInput,
  SecurityReviewer,
  ReviewResult,
  GateOutcome,
  GateHookContext,
  GateTurnContext,
  HookRunner,
  PermissionGate,
  PermissionRespondOutcome,
  ToolEventSink,
} from "./types.js";

/** gate 侧的授权落点：session 数组就地追加；project 为持久化存储句柄 */
export interface GateGrantSink {
  session: Grant[];
  /** 项目 Grant 存储；缺省时 allow_project 降级为会话授权 */
  project?: { add(grant: Grant): Promise<void> } | undefined;
}

/** 审查输入的来源（ADR-0057 §7）：由 runtime 注入，gate 只在送审时取值并按预算裁剪 */
export interface ReviewInputSources {
  additionalRoots?: (() => readonly string[]) | undefined;
  /** 全部用户消息（按时间顺序）；gate 按 8000 字总预算、单条 2000 字裁剪 */
  userMessages?: (() => string[]) | undefined;
  /** 已加载项目指令文件拼接后的前 2000 字 */
  projectNotes?: (() => string | undefined) | undefined;
  /** 会话开始时读取的 git remote（`name url`）；拿不到为空列表 */
  trustedRemotes?: (() => readonly string[] | Promise<readonly string[]>) | undefined;
  /** 补充事实：查询失败不给，不影响审查；权限层只消费结果 */
  facts?: ReviewFactsProvider | undefined;
  /** 用户追加规则（permission.reviewerRules） */
  reviewerRules?: (() => ReviewerRules | undefined) | undefined;
  /** 工作区与 Nocturne 数据目录，写进提示词环境段 */
  environment?: { workspaceRoot: string; nocturneHome: string } | undefined;
}

export interface PolicyGateOptions extends ReviewInputSources {
  /**
   * 是否有能回复权限请求的客户端（permissions.md 第 7 节）；默认 false。
   * 函数形态每次求值时读取（会话级非交互在客户端接管后恢复交互，ADR-0064）。
   */
  interactive?: boolean | (() => boolean) | undefined;
  preset?: (() => string) | undefined;
  reviewer?: (() => SecurityReviewer | undefined) | undefined;
  cwd?: string | undefined;
  /** 默认 20 秒，测试可缩短。 */
  reviewTimeoutMs?: number | undefined;
  /** 新会话内请求 id 的分配器（测试可注入确定性序列） */
  newRequestId?: (callId: string) => string;
  /** Grant 落点与授权键大小写规则 */
  grants?: GateGrantSink | undefined;
  assistantPermissions?: () => AssistantConfig["alwaysAllow"];
  /**
   * 只给「允许」「拒绝」两个选项（助理段和它的子代理，ADR-0147）。
   * 「允许」管这一次；软件、网站、网络主机和只读 MCP 工具管到这一轮结束。
   */
  twoChoices?: boolean | undefined;
  watchAssistantInput?: ((withdraw: () => void) => () => void) | undefined;
  saveAppPermissions?: ((subjects: PermissionSubject[]) => Promise<void>) | undefined;
  caseSensitive?: boolean | undefined;
  /** PermissionRequest Hook 执行器（hooks.md）；缺省时与未启用一致 */
  hooks?: HookRunner | undefined;
  /**
   * 非交互拒绝的附加指引（permissions.md 第 7 节）：子会话用它告诉子模型
   * "无法请求用户确认，受阻操作写进 finish 结果"（subagent.md 7.3）。
   */
  nonInteractiveDenyHint?: string | undefined;
  worktrees?: (() => { current: string; roots: readonly string[] } | undefined) | undefined;
  /** 进入 ask 等待时调用，返回成对恢复函数（在 settle 时触发）；用于等待期间暂停显式超时 */
  pauseTimeouts?: (() => () => void) | undefined;
  /** 请求从等待池移除（respond 结算、cancelAll 或信号中止）时的同步通知 */
  onPendingSettled?: ((requestId: string) => void) | undefined;
  /** 求值前的可选异步刷新（例如刷新同项目面板页面放行清单） */
  beforeEvaluate?: ((subjects: readonly PermissionSubject[]) => Promise<void> | void) | undefined;
}

/** 完整的确认选项集（permissions.md 第 7 节） */
const ASK_OPTIONS: PermissionOption[] = [
  "allow_once",
  "allow_session",
  "allow_project",
  "deny",
  "deny_stop",
];

interface PendingRequest {
  callId: string;
  options: PermissionOption[];
  subjects: PermissionSubject[];
  reason: string;
  ruleSuggestion?: { pattern: string } | undefined;
  /** 命中规则的人读说明（写入 permission.resolved.rule） */
  ruleDesc: string;
  turn: GateTurnContext;
  responding?: boolean | undefined;
  resolve(outcome: GateOutcome): void;
  /** 中断监听器的清理（respond 正常结算后移除，避免悬挂引用） */
  cleanup(): void;
}

export function createPolicyGate(
  policy: PermissionPolicy,
  options: PolicyGateOptions = {},
): PermissionGate {
  const pending = new Map<string, PendingRequest>();
  const reviews = new Set<AbortController>();
  const cachedGrants: Grant[] = [];
  const cachedReasons = new Map<string, string>();
  let cachedReviewer: SecurityReviewer | undefined;
  let counter = 0;
  const newRequestId = options.newRequestId ?? ((callId: string) => `perm-${++counter}-${callId}`);
  const caseSensitive = options.caseSensitive ?? true;
  // 本会话最终放行过的 edit 目标（ADR-0057）：只在内存里，会话恢复后从空开始
  const approvedEdits = new Set<string>();
  // 当前 Turn 内被用户拒绝过的调用（按主体集合）：同 Turn 再次出现直接问用户，不再送审
  let deniedTurnId: string | undefined;
  const deniedInTurn = new Set<string>();
  // twoChoices：当前 Turn 内允许过的主体，换 Turn 即失效
  let turnGrantsId: string | undefined;
  const turnGrants: Grant[] = [];
  const grantForTurn = (turnId: string, subjects: readonly PermissionSubject[]) => {
    if (turnGrantsId !== turnId) {
      turnGrantsId = turnId;
      turnGrants.length = 0;
    }
    turnGrants.push(...subjects.map((s) => grantFromSubject(s, caseSensitive)));
  };
  const subjectSetKey = (subjects: readonly PermissionSubject[]): string =>
    subjects
      .map((s) => `${s.kind}|${s.resolved ?? s.target}`)
      .sort()
      .join("\n");
  const recordDenied = (turnId: string, subjects: readonly PermissionSubject[]) => {
    if (deniedTurnId !== turnId) {
      deniedTurnId = turnId;
      deniedInTurn.clear();
    }
    deniedInTurn.add(subjectSetKey(subjects));
  };
  const deniedBefore = (turnId: string, subjects: readonly PermissionSubject[]): boolean =>
    deniedTurnId === turnId && deniedInTurn.has(subjectSetKey(subjects));
  const recordApprovedEdits = (subjects: readonly PermissionSubject[]) => {
    for (const s of subjects) {
      if (s.kind !== "edit") continue;
      approvedEdits.add(normalizePathText(s.target, caseSensitive));
      if (s.resolved !== undefined) approvedEdits.add(normalizePathText(s.resolved, caseSensitive));
    }
  };

  async function emitResolved(
    req: { requestId?: string; callId: string },
    decision: PermissionDecision,
    ruleDesc: string,
    turn: GateTurnContext | undefined,
    extra?: {
      feedback?: string | undefined;
      remember?: "session" | "project" | "always" | "pattern" | undefined;
    },
  ): Promise<void> {
    if (turn === undefined) return;
    await turn.events.emit(
      "permission.resolved",
      {
        requestId: req.requestId,
        callId: req.callId,
        action: decision.action === "allow" ? "allow" : "deny",
        source: decision.source,
        rule: ruleDesc,
        grant: decision.matchedRule?.grant,
        remember: extra?.remember,
        feedback: extra?.feedback,
      },
      { turnId: turn.turnId },
    );
  }

  function settle(requestId: string, outcome: GateOutcome): PendingRequest | undefined {
    const p = pending.get(requestId);
    if (p === undefined) return undefined;
    pending.delete(requestId);
    p.cleanup();
    options.onPendingSettled?.(requestId);
    p.resolve(outcome);
    return p;
  }

  /** 逐次询问会在同一轮里反复出现的主体；混有其他主体的请求只算一次 */
  const lastsForTurn = (subjects: PermissionSubject[]) =>
    subjects.length > 0 &&
    subjects.every(
      (s) =>
        s.kind === "network" ||
        (s.kind === "mcp" && s.readOnly === true) ||
        !confirmationOptions([s]).includes("allow_once"),
    );
  function confirmationOptions(subjects: PermissionSubject[]): PermissionOption[] {
    if (subjects.some((s) => s.kind === "site")) {
      if (subjects.every((s) => s.kind === "site"))
        return ["allow_session", "allow_always", "deny"];
      const others = confirmationOptions(subjects.filter((s) => s.kind !== "site"));
      return others.includes("allow_session") ? ["allow_session", "deny"] : ["deny"];
    }
    // 提权会话操作的一次性约束优先于混合主体（包括 unresolved app）的选项。
    if (
      subjects.some(
        (s) => (s.kind === "session" && s.elevated === true) || s.builtinAccess === "write",
      )
    ) {
      return ["allow_once", "deny", "deny_stop"];
    }
    if (subjects.some((subject) => subject.appUnresolved)) return ["allow_session", "deny"];
    if (subjects.length > 0 && subjects.every((subject) => subject.kind === "app")) {
      return ["allow_session", "allow_always", "deny"];
    }
    const once = subjects.some(
      (s) =>
        (s.kind === "edit" && s.where === "outside") ||
        (s.kind === "shell" &&
          (isOpaquePowerShellCommand(s.target) ||
            findRiskySegment(s.target, shellDialect(s.shell), s.shellRisk, s.shellRiskByDialect) !==
              undefined)),
    );
    if (once || subjects.some((s) => s.kind === "memory" || s.kind === "assistant"))
      return ["allow_once", "deny", "deny_stop"];
    // ADR-0064：Grant 只按 target（动作:任务名）精确匹配、不看指令内容；定时任务会留下
    // 以后无人值守执行的东西，所以不提供落盘的项目级授权，只给本次与本会话
    if (subjects.some((s) => s.kind === "schedule" || s.kind === "session")) {
      return ASK_OPTIONS.filter((option) => option !== "allow_project");
    }
    return ASK_OPTIONS;
  }

  let reviewedRoots: readonly string[] | undefined;
  async function review(
    reviewer: SecurityReviewer,
    evaluation: ReturnType<PermissionPolicy["evaluate"]>,
    signal: AbortSignal,
  ) {
    const roots = options.additionalRoots?.();
    if (reviewer !== cachedReviewer || roots !== reviewedRoots) {
      reviewedRoots = roots;
      cachedGrants.length = 0;
      cachedReasons.clear();
      cachedReviewer = reviewer;
    }
    const subjects =
      evaluation.reviewSubjects ??
      evaluation.subjects.map((s) => ({
        kind: s.kind,
        target: s.resolved ?? s.target,
        where: s.where,
      }));
    const reviewTargets = subjects.map((s) => ({ kind: s.kind, target: s.target }));
    const cached =
      reviewTargets.length > 0 &&
      reviewTargets.every((s) => matchGrant(cachedGrants, s, caseSensitive));
    const started = Date.now();
    const firstTarget = reviewTargets[0];
    if (cached) {
      return {
        result: {
          verdict: "allow",
          reason:
            (firstTarget === undefined
              ? undefined
              : cachedReasons.get(`${firstTarget.kind}:${grantKey(firstTarget, caseSensitive)}`)) ??
            "本会话已审查放行",
        } as ReviewResult,
        cached,
        durationMs: 0,
        reviewTargets,
      };
    }
    const controller = new AbortController();
    reviews.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.reviewTimeoutMs ?? 20_000);
    const onAbort = () => {
      controller.abort();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let rejectAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => {
        reject(new Error(timedOut ? "安全审查超时" : "安全审查已中止"));
      };
      controller.signal.addEventListener("abort", rejectAbort, { once: true });
    });
    if (signal.aborted) controller.abort();
    let result: ReviewResult;
    try {
      result = await Promise.race([
        (async () => {
          // 补充事实与可信 remote 的查询失败都不影响审查，只是不给
          let facts: ReviewFacts | undefined;
          try {
            facts = await options.facts?.(subjects, controller.signal);
          } catch {
            facts = undefined;
          }
          let trustedRemotes: string[] | undefined;
          try {
            const remotes = await options.trustedRemotes?.();
            trustedRemotes = remotes === undefined ? undefined : [...remotes];
          } catch {
            trustedRemotes = [];
          }
          const projectNotes = options.projectNotes?.();
          const reviewerRules = options.reviewerRules?.();
          const input: ReviewInput = {
            subjects,
            cwd: options.cwd ?? "",
            userMessages: budgetUserMessages(options.userMessages?.() ?? []),
            ...(projectNotes !== undefined ? { projectNotes } : {}),
            ...(trustedRemotes !== undefined ? { trustedRemotes } : {}),
            ...(facts !== undefined ? { facts } : {}),
            ...(options.environment !== undefined
              ? {
                  environment: {
                    ...options.environment,
                    ...(roots ? { additionalRoots: roots } : {}),
                  },
                }
              : {}),
            ...(reviewerRules !== undefined ? { reviewerRules } : {}),
          };
          return reviewer.review(input, controller.signal);
        })(),
        aborted,
      ]);
      if (
        !["allow", "block", "unsure"].includes(result.verdict) ||
        typeof result.reason !== "string" ||
        !result.reason.trim()
      ) {
        result = { verdict: "unsure", reason: "安全审查输出格式错误" };
      }
    } catch (error) {
      result = {
        verdict: "unsure",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      controller.signal.removeEventListener("abort", rejectAbort);
      reviews.delete(controller);
    }
    return {
      result,
      cached: false,
      durationMs: Date.now() - started,
      reviewTargets,
      cancelled: controller.signal.aborted && !timedOut,
    };
  }

  async function checkInner(
    subjects: PermissionSubject[],
    callId: string,
    signal: AbortSignal,
    turn?: GateTurnContext,
    hookCtx?: GateHookContext,
  ): Promise<GateOutcome> {
    const isAborted = () => signal.aborted;
    // Hook 强制 ask（PreToolUse decision:"ask"）：跳过 Grant 与 autoApproveAsk
    // 求值——Hook 要求的确认不能被既有授权或 --yes 自动放行（permissions.md 5.5）
    const forceAsk = hookCtx?.forceAsk === true;
    if (options.beforeEvaluate !== undefined) {
      await options.beforeEvaluate(subjects);
    }
    const evaluation = policy.evaluate(subjects, {
      assistantPermissions: options.assistantPermissions?.(),
      ...(turn !== undefined && turn.turnId === turnGrantsId ? { turnGrants } : {}),
      ...(forceAsk ? { skipApprovals: true } : {}),
      session: {
        cwd: options.cwd,
        approvedEdits,
        ...(options.worktrees !== undefined ? { worktrees: options.worktrees() } : {}),
      },
    });
    const resultNotice = evaluation.resultNotice;
    const withNotice = (out: GateOutcome): GateOutcome =>
      resultNotice !== undefined && out.decision.action === "allow"
        ? { ...out, resultNotice }
        : out;
    let decision = evaluation.decision;
    // forceAsk 下规则层的 allow/ask 都走确认流程；deny 不受影响直接返回
    if (forceAsk && decision.action !== "deny") {
      decision = {
        action: "ask",
        source: decision.source,
        reason: `Hook 要求确认${hookCtx.askReason !== undefined ? `（${hookCtx.askReason}）` : ""}：${decision.reason}`,
        matchedRule: decision.matchedRule,
      };
    }
    if (isAborted()) {
      return {
        subjects: evaluation.subjects,
        decision: { action: "deny", source: "cancelled", reason: "权限判定期间被中断" },
        cancelled: true,
      };
    }
    if (decision.action !== "ask") {
      if (decision.source === "grant") {
        await emitResolved(
          { callId },
          decision,
          decision.matchedRule?.description ?? decision.reason,
          turn,
        );
        return withNotice({
          subjects: evaluation.subjects,
          decision,
          resolvedEmitted: turn !== undefined,
        });
      }
      return withNotice({ subjects: evaluation.subjects, decision });
    }

    // PermissionRequest Hook（hooks.md 第 3 节）：在交互/非交互分支之前运行——
    // 非交互模式下 Hook 的 allow 同样生效；只能放行 ask，碰不到 deny
    if (options.hooks !== undefined) {
      const out = await options.hooks.run(
        "PermissionRequest",
        {
          turnId: turn?.turnId,
          callId,
          tool: hookCtx?.tool,
          input: hookCtx?.input,
          subjects: evaluation.subjects.map((subject) => {
            const copy = { ...subject };
            delete copy.detail;
            return copy;
          }),
          permission: {
            action: "ask",
            reason: decision.reason,
            rule: decision.matchedRule?.description,
          },
        },
        signal,
      );
      if (
        out?.action === "deny" ||
        (out?.action === "allow" &&
          !evaluation.subjects.some(
            (subject) =>
              subject.builtinAccess !== undefined ||
              subject.kind === "memory" ||
              isIdentityKind(subject.kind) ||
              (subject.kind === "session" && subject.elevated === true),
          ))
      ) {
        const hookDecision: PermissionDecision = {
          action: out.action,
          source: "hook",
          reason:
            out.action === "allow"
              ? (out.reason ?? "PermissionRequest Hook 放行")
              : (out.reason ?? "PermissionRequest Hook 拒绝"),
        };
        await emitResolved({ callId }, hookDecision, "hook PermissionRequest", turn);
        return withNotice({
          subjects: evaluation.subjects,
          decision: hookDecision,
          resolvedEmitted: turn !== undefined,
        });
      }
    }

    if (isAborted()) {
      return {
        subjects: evaluation.subjects,
        decision: { action: "deny", source: "cancelled", reason: "权限判定期间被中断" },
        cancelled: true,
      };
    }
    const reviewer = options.preset?.() === "smart" ? options.reviewer?.() : undefined;
    // 本 Turn 里你拒绝过主体集合相同的调用：不再送审，直接问你（ADR-0057）
    const rejectedBefore = turn !== undefined && deniedBefore(turn.turnId, evaluation.subjects);
    if (reviewer !== undefined && rejectedBefore) {
      decision = {
        ...decision,
        reason: `${decision.reason}；本 Turn 你已拒绝过同样的调用，不再送审`,
      };
    }
    if (reviewer !== undefined && !forceAsk && !rejectedBefore && evaluation.userOnly !== true) {
      const reviewed = await review(reviewer, evaluation, signal);
      if (isAborted() || reviewed.cancelled) {
        return {
          subjects: evaluation.subjects,
          decision: { action: "deny", source: "cancelled", reason: "安全审查期间被中断" },
          cancelled: true,
        };
      }
      const { result, cached, durationMs } = reviewed;
      await turn?.events.emit(
        "permission.reviewed",
        {
          callId,
          backend: reviewer.backend ?? "custom",
          model: reviewer.model,
          verdict: result.verdict,
          reason: result.reason,
          durationMs,
          cached,
          usage: cached ? undefined : result.usage,
        },
        { turnId: turn.turnId },
      );
      if (result.verdict === "allow" && result.cacheable !== false && !cached) {
        for (const s of reviewed.reviewTargets) {
          cachedGrants.push(grantFromSubject(s, caseSensitive));
          cachedReasons.set(`${s.kind}:${grantKey(s, caseSensitive)}`, result.reason);
        }
      }
      if (result.verdict !== "unsure") {
        const reviewedDecision: PermissionDecision = {
          action: result.verdict === "allow" ? "allow" : "deny",
          source: "reviewer",
          reason: result.reason,
        };
        await emitResolved({ callId }, reviewedDecision, `安全审查：${result.reason}`, turn);
        return withNotice({
          subjects: evaluation.subjects,
          decision: reviewedDecision,
          resolvedEmitted: turn !== undefined,
        });
      }
      decision = { ...decision, reason: `${decision.reason}；审查：交给你确认 — ${result.reason}` };
    }

    // 非交互：ask 一律拒绝，不发 permission.requested
    const interactive =
      typeof options.interactive === "function" ? options.interactive() : options.interactive;
    if (interactive !== true || turn === undefined) {
      const hint = options.nonInteractiveDenyHint;
      return {
        subjects: evaluation.subjects,
        decision: {
          action: "deny",
          source: "non_interactive",
          reason:
            `非交互模式：需确认的操作被拒绝（${decision.reason}）` +
            (hint !== undefined ? `；${hint}` : ""),
          matchedRule: decision.matchedRule,
        },
      };
    }

    if (hookCtx?.preview) {
      const detail = await hookCtx.preview();
      signal.throwIfAborted();
      for (const subject of evaluation.subjects) subject.detail = detail;
    }
    // ask：先登记等待中的请求（客户端可能在 requested 事件回调里同步回复），
    // 再发 permission.requested，然后等待 respond / 中断
    const requestId = newRequestId(callId);
    const ruleDesc = decision.matchedRule?.description ?? decision.reason;
    let resolveWait!: (outcome: GateOutcome) => void;
    const waitPromise = new Promise<GateOutcome>((resolve) => {
      resolveWait = resolve;
    });
    const onAbort = () => {
      settle(requestId, {
        subjects: evaluation.subjects,
        decision: {
          action: "deny",
          source: "cancelled",
          reason: "等待权限回复期间被中断",
        },
        cancelled: true,
      });
    };
    const unwatch = options.watchAssistantInput?.(() => {
      if (pending.get(requestId)?.responding) return;
      settle(requestId, {
        subjects: evaluation.subjects,
        decision: {
          action: "deny",
          source: "cancelled",
          reason: "用户没有确认，发来了新消息。操作没有执行，仍然需要时可以重新请求确认。",
        },
        cancelled: true,
      });
    });
    const resumeTimeouts = options.pauseTimeouts?.();
    let cleaned = false;
    const reqOptions: PermissionOption[] = options.twoChoices
      ? ["allow_once", "deny"]
      : confirmationOptions(evaluation.subjects);
    const single = evaluation.subjects.length === 1 ? evaluation.subjects[0] : undefined;
    const ruleSuggestion =
      single?.kind === "shell" &&
      !isCompositeShell(single.target, shellDialect(single.shell)) &&
      reqOptions.includes("allow_project") &&
      evaluation.userOnly !== true &&
      !forceAsk
        ? { pattern: suggestShellRulePattern(single.target, shellDialect(single.shell)) }
        : undefined;
    pending.set(requestId, {
      callId,
      options: reqOptions,
      subjects: evaluation.subjects,
      reason: decision.reason,
      ruleSuggestion,
      ruleDesc,
      turn,
      resolve: resolveWait,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        signal.removeEventListener("abort", onAbort);
        unwatch?.();
        resumeTimeouts?.();
      },
    });
    if (isAborted()) onAbort();
    else signal.addEventListener("abort", onAbort);

    const events: ToolEventSink = turn.events;
    try {
      await events.emit(
        "permission.requested",
        {
          requestId,
          callId,
          ...(turn.parentCallId !== undefined
            ? {
                parentCallId: turn.parentCallId,
                ...(turn.toolName !== undefined ? { name: turn.toolName } : {}),
              }
            : {}),
          subjects: evaluation.subjects,
          reason: decision.reason,
          options: reqOptions,
          ...(ruleSuggestion !== undefined ? { ruleSuggestion } : {}),
        },
        { turnId: turn.turnId },
      );
    } catch (e) {
      // 持久化失败等：清掉等待项后继续抛出，由 Executor 按异常路径处理
      settle(requestId, {
        subjects: evaluation.subjects,
        decision: {
          action: "deny",
          source: "cancelled",
          reason: "permission.requested 发出失败",
        },
        cancelled: true,
      });
      throw e;
    }

    const outcome = await waitPromise;

    // gate 内部发出 permission.resolved；Executor 不再补发
    await emitResolved({ requestId, callId }, outcome.decision, ruleDesc, turn, {
      feedback: outcome.feedback,
      remember: outcome.remember,
    });
    return withNotice({ ...outcome, resolvedEmitted: true });
  }

  async function respondDetailed(
    requestId: string,
    reply: PermissionReply,
  ): Promise<PermissionRespondOutcome> {
    const p = pending.get(requestId);
    if (p === undefined || p.responding) return "unknown_request";
    if (
      reply.decision === "allow" &&
      reply.remember !== undefined &&
      p.subjects.some((s) => s.builtinAccess === "write")
    )
      return "invalid_reply";
    let validatedPattern: string | undefined;
    if (reply.decision === "allow" && reply.remember === "pattern") {
      const single = p.subjects.length === 1 ? p.subjects[0] : undefined;
      if (
        p.ruleSuggestion === undefined ||
        !p.options.includes("allow_project") ||
        single?.kind !== "shell" ||
        typeof reply.pattern !== "string"
      ) {
        return "invalid_reply";
      }
      const validation = validateShellRulePattern(
        reply.pattern,
        single.target,
        shellDialect(single.shell),
      );
      if (!validation.ok) return "invalid_reply";
      validatedPattern = validation.pattern;
    } else {
      const selected: PermissionOption =
        reply.decision === "allow"
          ? reply.remember === "always"
            ? "allow_always"
            : reply.remember === "project"
              ? "allow_project"
              : reply.remember === "session"
                ? "allow_session"
                : "allow_once"
          : reply.stop
            ? "deny_stop"
            : "deny";
      if (!p.options.includes(selected)) return "invalid_reply";
    }
    p.responding = true;
    try {
      let remember: "session" | "project" | "always" | "pattern" | undefined;
      if (reply.decision === "allow" && reply.remember !== undefined) {
        const grants = p.subjects.map((s) => grantFromSubject(s, caseSensitive));
        const sink = options.grants;
        if (reply.remember === "pattern") {
          if (sink?.project !== undefined && validatedPattern !== undefined) {
            try {
              await sink.project.add({
                kind: "shell",
                target: validatedPattern,
                createdAt: new Date().toISOString(),
                match: "pattern",
              });
              if (pending.get(requestId) !== p) return "unknown_request";
              remember = "pattern";
            } catch (e) {
              if (pending.get(requestId) !== p) return "unknown_request";
              // 写盘失败降级为会话精确 Grant（permissions.md 5.4、ADR-0106）
              sink.session.push(...grants);
              remember = "session";
              p.turn.events.emitEphemeral(
                "runtime.warning",
                {
                  code: "grant_persist_failed",
                  message: `项目授权写入失败，已降级为本会话授权：${e instanceof Error ? e.message : String(e)}`,
                },
                { turnId: p.turn.turnId },
              );
            }
          } else {
            // 无项目存储时降级为会话精确 Grant
            sink?.session.push(...grants);
            remember = "session";
          }
        } else if (reply.remember === "always") {
          try {
            if (options.saveAppPermissions === undefined) throw new Error("用户规则存储不可用");
            await options.saveAppPermissions(p.subjects);
            if (pending.get(requestId) !== p) return "unknown_request";
            remember = "always";
          } catch (e) {
            if (pending.get(requestId) !== p) return "unknown_request";
            sink?.session.push(...grants);
            remember = "session";
            p.turn.events.emitEphemeral(
              "runtime.warning",
              {
                code: "app_permission_save_failed",
                message: `${p.subjects[0]?.kind === "site" ? "网站" : "软件"}授权写入失败，已降级为本会话授权：${e instanceof Error ? e.message : String(e)}`,
              },
              { turnId: p.turn.turnId },
            );
          }
        } else if (reply.remember === "project" && sink?.project !== undefined) {
          try {
            for (const g of grants) {
              if (pending.get(requestId) !== p) return "unknown_request";
              await sink.project.add(g);
            }
            if (pending.get(requestId) !== p) return "unknown_request";
            remember = "project";
          } catch (e) {
            if (pending.get(requestId) !== p) return "unknown_request";
            // 写盘失败降级为会话 Grant（permissions.md 5.4）
            sink.session.push(...grants);
            remember = "session";
            p.turn.events.emitEphemeral(
              "runtime.warning",
              {
                code: "grant_persist_failed",
                message: `项目授权写入失败，已降级为本会话授权：${e instanceof Error ? e.message : String(e)}`,
              },
              { turnId: p.turn.turnId },
            );
          }
        } else {
          // remember === "session"，或无项目存储时的降级
          sink?.session.push(...grants);
          remember = "session";
        }
      }
      if (pending.get(requestId) !== p) return "unknown_request";
      if (reply.decision === "deny") recordDenied(p.turn.turnId, p.subjects);
      else if (options.twoChoices && lastsForTurn(p.subjects))
        grantForTurn(p.turn.turnId, p.subjects);
      const decision: PermissionDecision =
        reply.decision === "allow"
          ? {
              action: "allow",
              source: "user",
              reason:
                remember === "always"
                  ? "用户允许：始终允许（已写入用户规则）"
                  : remember === "project" || remember === "pattern"
                    ? "用户允许：本项目始终允许（已写入授权）"
                    : remember === "session"
                      ? "用户允许：本会话内允许"
                      : "用户允许一次",
            }
          : {
              action: "deny",
              source: "user",
              reason:
                reply.feedback !== undefined && reply.feedback.length > 0
                  ? `用户拒绝：${reply.feedback}`
                  : "用户拒绝",
            };
      settle(requestId, {
        subjects: p.subjects,
        decision,
        stopTurn: reply.decision === "deny" && reply.stop === true,
        feedback: reply.feedback,
        remember,
      });
      return "ok";
    } finally {
      if (pending.get(requestId) === p) p.responding = false;
    }
  }

  return {
    async check(subjects, callId, signal, turn, hookCtx): Promise<GateOutcome> {
      const outcome = await checkInner(subjects, callId, signal, turn, hookCtx);
      // edit 主体最终放行时记录目标，供 policy 判断「运行工作区代码」是否仍可信
      if (outcome.decision.action === "allow") recordApprovedEdits(outcome.subjects);
      return outcome;
    },

    additionalRoots: options.additionalRoots,
    checkLexical(request: SubjectRequest) {
      // permissions.md 4.4：枚举结果位于已解析根目录之下，词法路径即可判定
      const evaluation = policy.evaluate(
        [
          {
            kind: request.kind,
            target: request.target,
            builtinAccess: request.builtinAccess,
            elevated: request.elevated,
            ownDispatch: request.ownDispatch,
            replyClass: request.replyClass,
            resolved: request.target,
            shell: request.shell,
            shellRisk: request.shellRisk,
            shellRiskByDialect: request.shellRiskByDialect,
          },
        ],
        {
          session: {
            cwd: options.cwd,
            approvedEdits,
            ...(options.worktrees !== undefined ? { worktrees: options.worktrees() } : {}),
          },
        },
      );
      return evaluation.decision.action;
    },

    respondDetailed,

    async respond(requestId, reply) {
      return (await respondDetailed(requestId, reply)) === "ok";
    },

    requiresUser(requestId) {
      return pending.get(requestId)?.subjects.some((s) => s.builtinAccess === "write") === true;
    },
    hasPending(requestId) {
      return pending.has(requestId);
    },

    cancelAll() {
      for (const controller of reviews) controller.abort();
      cachedGrants.length = 0;
      cachedReasons.clear();
      turnGrants.length = 0;
      for (const [requestId, p] of [...pending.entries()]) {
        settle(requestId, {
          subjects: p.subjects,
          decision: {
            action: "deny",
            source: "cancelled",
            reason: "会话关闭，等待中的权限请求被取消",
          },
          cancelled: true,
        });
      }
    },
  };
}
