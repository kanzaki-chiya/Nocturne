/**
 * 常驻子会话共享层（ADR-0097）：
 * 为合奏成员与组曲线程提供中性的会话句柄、打开规格、工作树操作接口与 callId 前缀判定。
 * 只依赖 protocol 与 tools 的 ToolDefinition 类型，不依赖 ensemble 或 suites。
 */
import type {
  DurableEvent,
  ExternalAgentSessionModel,
  ModelRef,
  PreparedInput,
  ReasoningEffort,
  RuntimeEvent,
  SessionSuiteMeta,
  SubagentChanges,
  TurnEndReason,
} from "../protocol/index.js";
import type { ToolDefinition } from "../tools/index.js";

/** 常驻子会话归属类型 */
export type ResidentKind = "ensemble" | "suite";

export interface ResidentExternalModel extends ModelRef {
  name: string;
  options: ExternalAgentSessionModel;
}

export function selectExternalResident(
  models: readonly ResidentExternalModel[],
  key: string | undefined,
  preset: "general" | "explore",
  effort: ReasoningEffort | undefined,
) {
  const match = models.find((m) => `${m.provider}/${m.model}` === key);
  if (!match) return undefined;
  if (preset === "explore") return { ok: false as const, message: `${key}: explore` };
  const levels = match.options.reasoningEffort ?? [];
  if (effort !== undefined && !levels.includes(effort))
    return { ok: false as const, message: `${key}: ${effort} (${levels.join(" | ")})` };
  return {
    ok: true as const,
    modelRef: { provider: match.provider, model: match.model },
    recipe: match.provider,
    preset,
    effort: effort ?? match.options.defaultReasoningEffort,
    profile: undefined,
  };
}

export function residentToolActivity(update: Record<string, unknown>) {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
  if (update.status === "completed" || update.status === "failed") return null;
  return typeof update.title === "string" ? { tool: update.title } : undefined;
}

const RESIDENT_PREFIXES: Record<ResidentKind, string> = {
  ensemble: "ensemble:",
  suite: "suite:",
};

/** 生成常驻子会话 `session.created.parent.callId` */
export function residentCallId(kind: ResidentKind, name: string): string {
  return `${RESIDENT_PREFIXES[kind]}${name}`;
}

/** 按 `session.created.parent.callId` 判定常驻子会话类型；非已知前缀返回 undefined */
export function residentKindOf(callId: string | undefined): ResidentKind | undefined {
  if (callId === undefined) return undefined;
  if (callId.startsWith(RESIDENT_PREFIXES.ensemble)) return "ensemble";
  if (callId.startsWith(RESIDENT_PREFIXES.suite)) return "suite";
  return undefined;
}

/** 常驻子会话的独立工作树句柄 */
export interface ResidentWorktreeHandle {
  childSessionId: string;
  parentSessionId: string;
  repository: string;
  worktree: string;
  branch: string;
  base: string;
  snapshot: boolean;
  cwd: string;
  workspaceRoot: string;
  task: string;
  includeSkipped: boolean;
  skippedSymlinks?: string[] | undefined;
  applied?: boolean | undefined;
  changes?: SubagentChanges | undefined;
}

/** 受Runtime托管的常驻子会话句柄 */
export interface ResidentChildSession {
  readonly id: string;
  readonly recipe?: string | undefined;
  closeExternalProcess?(): Promise<void>;
  isBusy(): boolean;
  hasActivePendingInputs(): boolean;
  deliverInput(input: PreparedInput, forcePaused?: boolean): Promise<void>;
  resumeFromModelChange(modelKey: string): Promise<void>;
  setModelAndEffort(model: ModelRef, effort?: ReasoningEffort): Promise<void>;
  interruptAndWait(): Promise<void>;
  clearPendingInputs(): void;
  subscribe(listener: (event: RuntimeEvent) => void): () => void;
  durableEvents?(): readonly DurableEvent[];
  closeUnderlying(): Promise<void>;
}

/** 打开或恢复常驻子会话的规格 */
export interface ResidentChildOpenSpec {
  kind: ResidentKind;
  recipe?: string | undefined;
  childSessionId: string;
  name: string;
  create: boolean;
  cwd: string;
  workspaceRoot: string;
  model: ModelRef;
  reasoningEffort?: ReasoningEffort | undefined;
  preset: "general" | "explore";
  worktreePath?: string | undefined;
  suite?: SessionSuiteMeta | undefined;
  extraTools: ToolDefinition[];
  basePrompt(): string;
  onTurnLifecycle: {
    onTurnStarting(): void;
    onTurnCompleted(
      reason: TurnEndReason,
      error?: { code: string; message: string },
    ): Promise<void>;
  };
}

/** 常驻子会话的工作树操作接口（由 core/index 注入） */
export interface ResidentWorktreeOps {
  inspectRepository(cwd: string): Promise<string>;
  create(input: {
    childSessionId: string;
    repository: string;
    cwd: string;
    workspaceRoot: string;
    task: string;
  }): Promise<ResidentWorktreeHandle>;
  loadRecord(childSessionId: string): Promise<ResidentWorktreeHandle | undefined>;
  listParentRecords(): Promise<ResidentWorktreeHandle[]>;
  checkpoint(
    record: ResidentWorktreeHandle,
    commitMessage?: string,
  ): Promise<SubagentChanges | undefined>;
  currentHead(worktreePath: string): Promise<string>;
  isOnBranch(record: ResidentWorktreeHandle): Promise<boolean>;
  resetToCommit(worktreePath: string, commitSha: string): Promise<string>;
  markApplied(record: ResidentWorktreeHandle, appliedHead: string): Promise<void>;
  remove(record: ResidentWorktreeHandle, removeBranch: boolean): Promise<void>;
  cleanupMerged(): Promise<void>;
}
