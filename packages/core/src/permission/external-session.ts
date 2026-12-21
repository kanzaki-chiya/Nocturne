/**
 * 外部 agent 会话的权限判定层（ADR-0138 §3）。
 *
 * - 预设白名单判定：只在配方 `presetMap` 内的预设可选（guarded、smart 不可选）。
 * - 外部 agent 发来的 `session/request_permission`：
 *   - 命中 Nocturne 经 MCP 提供的工具（按配方识别并核对当前工具列表）→ 自动答复允许，
 *     后续实际执行仍走 Nocturne 自己的 `ToolExecutor` 权限与 Hooks 管线；
 *   - 其余请求 → 发出 `permission.requested`（只含对方给出的选项），用户选择原样回传，
 *     不写入任何 Nocturne Grant 或规则。
 *
 * 判定逻辑集中于权限层，connector 与界面不自行决定是否放行。
 */
import {
  externalAgentAllowedPresets,
  parseExternalAgentMcpToolName,
  type ExternalAgentSessionRecipe,
  type ExternalPermissionOption,
  type PermissionPresetName,
  type PermissionReply,
} from "../protocol/index.js";
import type { GateTurnContext, PermissionRespondOutcome } from "./types.js";

export interface ExternalPermissionRequestInput {
  toolCallId: string;
  name?: string | undefined;
  title?: string | undefined;
  kind?: string | undefined;
  paths?: string[] | undefined;
  rawInput?: unknown;
  options: readonly ExternalPermissionOption[];
}

export type ExternalPermissionAutoDecision =
  | { action: "auto_allow"; optionId: string; mcpToolName: string }
  | { action: "ask" }
  | { action: "cancel"; reason: string };

export type ExternalPermissionOutcome =
  { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

function pickAllowOption(
  options: readonly ExternalPermissionOption[],
): ExternalPermissionOption | undefined {
  return (
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind?.startsWith("allow") === true) ??
    options.find((opt) => opt.optionId.toLowerCase() === "allow")
  );
}

function pickRejectOption(
  options: readonly ExternalPermissionOption[],
): ExternalPermissionOption | undefined {
  return (
    options.find((opt) => opt.kind === "reject_once") ??
    options.find((opt) => opt.kind?.startsWith("reject") === true) ??
    options.find((opt) => opt.optionId.toLowerCase() === "deny")
  );
}

function isAllowOption(
  option: ExternalPermissionOption,
  fallbackDecision: "allow" | "deny",
): boolean {
  if (option.kind !== undefined) {
    if (option.kind.startsWith("allow")) return true;
    if (option.kind.startsWith("reject") || option.kind.startsWith("deny")) return false;
  }
  const lower = option.optionId.toLowerCase();
  if (lower.includes("allow")) return true;
  if (lower.includes("deny") || lower.includes("reject")) return false;
  return fallbackDecision === "allow";
}

/** 校验权限预设是否在外部 agent 配方允许的集合内（ADR-0138 §3）。 */
export function isExternalPermissionPresetAllowed(
  sessionRecipe: ExternalAgentSessionRecipe,
  preset: string,
): preset is PermissionPresetName {
  return externalAgentAllowedPresets(sessionRecipe).includes(preset as PermissionPresetName);
}

/**
 * 外部 agent 权限请求的纯判定函数（ADR-0138 §3）：
 * - 调用 Nocturne MCP 工具 → auto_allow（后续在 Nocturne 侧经完整权限管线判定）；
 * - 其他请求 → ask（交由用户从对方给出的选项里选择）；
 * - 无任何选项 → cancel。
 */
export function evaluateExternalPermissionRequest(
  sessionRecipe: ExternalAgentSessionRecipe,
  request: ExternalPermissionRequestInput,
  providesTool: (name: string) => boolean,
): ExternalPermissionAutoDecision {
  const mcpToolName = parseExternalAgentMcpToolName(sessionRecipe, request.name, request.rawInput);
  if (mcpToolName !== undefined && providesTool(mcpToolName)) {
    const allowOption = pickAllowOption(request.options);
    if (allowOption !== undefined) {
      return { action: "auto_allow", optionId: allowOption.optionId, mcpToolName };
    }
  }
  if (request.options.length === 0) {
    return { action: "cancel", reason: "外部 agent 未提供确认选项" };
  }
  return { action: "ask" };
}

export interface ExternalPermissionGateOptions {
  sessionRecipe: ExternalAgentSessionRecipe;
  providesTool: (name: string) => boolean;
  interactive: boolean | (() => boolean);
  newRequestId?: ((toolCallId: string) => string) | undefined;
}

export interface ExternalPermissionGate {
  handleRequest(
    input: ExternalPermissionRequestInput,
    turn: GateTurnContext,
    signal: AbortSignal,
  ): Promise<ExternalPermissionOutcome>;
  respond(requestId: string, reply: PermissionReply): Promise<PermissionRespondOutcome>;
  hasPending(requestId: string): boolean;
  cancelAll(): void;
}

interface PendingExternalPermission {
  requestId: string;
  toolCallId: string;
  options: readonly ExternalPermissionOption[];
  turn: GateTurnContext;
  responding: boolean;
  resolve(outcome: ExternalPermissionOutcome): void;
}

export function createExternalPermissionGate(
  options: ExternalPermissionGateOptions,
): ExternalPermissionGate {
  const pending = new Map<string, PendingExternalPermission>();
  let counter = 0;
  const newRequestId =
    options.newRequestId ?? ((toolCallId: string) => `ext-perm-${++counter}-${toolCallId}`);
  const isInteractive = () =>
    typeof options.interactive === "function" ? options.interactive() : options.interactive;

  return {
    async handleRequest(input, turn, signal): Promise<ExternalPermissionOutcome> {
      const auto = evaluateExternalPermissionRequest(
        options.sessionRecipe,
        input,
        options.providesTool,
      );
      if (auto.action === "auto_allow") {
        return { outcome: "selected", optionId: auto.optionId };
      }
      if (auto.action === "cancel") {
        return { outcome: "cancelled" };
      }
      const isAborted = () => signal.aborted;
      if (isAborted()) {
        return { outcome: "cancelled" };
      }
      if (!isInteractive()) {
        const rejected = pickRejectOption(input.options);
        await turn.events.emit(
          "permission.resolved",
          {
            callId: input.toolCallId,
            action: "deny",
            source: "non_interactive",
            rule: "非交互环境拒绝外部 agent 确认请求",
            ...(rejected !== undefined
              ? { externalOptionId: rejected.optionId, externalOptionName: rejected.name }
              : {}),
          },
          { turnId: turn.turnId },
        );
        return rejected !== undefined
          ? { outcome: "selected", optionId: rejected.optionId }
          : { outcome: "cancelled" };
      }

      const requestId = newRequestId(input.toolCallId);
      const reason = input.title ?? input.name ?? "外部 agent 请求确认";
      let resolve: (outcome: ExternalPermissionOutcome) => void = () => undefined;
      const promise = new Promise<ExternalPermissionOutcome>((settle) => {
        resolve = settle;
      });
      let settled = false;
      const finish = (outcome: ExternalPermissionOutcome) => {
        if (settled) return;
        settled = true;
        pending.delete(requestId);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      const onAbort = () => {
        if (settled) return;
        void turn.events
          .emit(
            "permission.resolved",
            { requestId, callId: input.toolCallId, action: "deny", source: "cancelled" },
            { turnId: turn.turnId },
          )
          .catch(() => undefined);
        finish({ outcome: "cancelled" });
      };
      const request: PendingExternalPermission = {
        requestId,
        toolCallId: input.toolCallId,
        options: input.options,
        turn,
        responding: false,
        resolve: finish,
      };
      pending.set(requestId, request);
      try {
        await turn.events.emit(
          "permission.requested",
          {
            requestId,
            callId: input.toolCallId,
            subjects: [],
            reason,
            options: [],
            externalOptions: input.options.map((opt) => ({
              optionId: opt.optionId,
              name: opt.name,
              ...(opt.kind !== undefined ? { kind: opt.kind } : {}),
            })),
            externalTool: {
              toolCallId: input.toolCallId,
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.kind !== undefined ? { kind: input.kind } : {}),
              ...(input.paths !== undefined ? { paths: input.paths } : {}),
              ...(input.rawInput !== undefined ? { rawInput: input.rawInput } : {}),
            },
          },
          { turnId: turn.turnId },
        );
      } catch (error) {
        finish({ outcome: "cancelled" });
        throw error;
      }
      if (!request.responding && pending.has(requestId)) {
        signal.addEventListener("abort", onAbort, { once: true });
        if (isAborted()) onAbort();
        else
          turn.events.emitEphemeral(
            "runtime.status",
            { status: "waiting_permission" },
            { turnId: turn.turnId },
          );
      }
      return await promise;
    },

    async respond(requestId, reply): Promise<PermissionRespondOutcome> {
      const entry = pending.get(requestId);
      if (entry === undefined || entry.responding) return "unknown_request";
      let selected: ExternalPermissionOption | undefined;
      if (reply.externalOptionId !== undefined) {
        selected = entry.options.find((opt) => opt.optionId === reply.externalOptionId);
      } else {
        selected =
          reply.decision === "allow"
            ? pickAllowOption(entry.options)
            : pickRejectOption(entry.options);
      }
      if (selected === undefined) return "invalid_reply";
      entry.responding = true;
      const action = isAllowOption(selected, reply.decision) ? "allow" : "deny";
      // ADR-0138 §3：用户选择原样回给外部 agent，不写入 Nocturne Grant 或规则。
      try {
        await entry.turn.events.emit(
          "permission.resolved",
          {
            requestId: entry.requestId,
            callId: entry.toolCallId,
            action,
            source: "user",
            rule: selected.name,
            externalOptionId: selected.optionId,
            externalOptionName: selected.name,
          },
          { turnId: entry.turn.turnId },
        );
        entry.turn.events.emitEphemeral(
          "runtime.status",
          { status: "thinking" },
          { turnId: entry.turn.turnId },
        );
      } finally {
        entry.resolve({ outcome: "selected", optionId: selected.optionId });
      }
      return "ok";
    },

    hasPending(requestId): boolean {
      return pending.has(requestId);
    },

    cancelAll(): void {
      for (const entry of [...pending.values()]) {
        void entry.turn.events
          .emit(
            "permission.resolved",
            {
              requestId: entry.requestId,
              callId: entry.toolCallId,
              action: "deny",
              source: "cancelled",
            },
            { turnId: entry.turn.turnId },
          )
          .catch(() => undefined);
        entry.resolve({ outcome: "cancelled" });
      }
    },
  };
}
