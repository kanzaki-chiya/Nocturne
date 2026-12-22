/**
 * SessionState = fold(durableEvents)（sessions.md 第 2 节）。
 * 唯一事实来源是持久化事件序列；这里没有第二份状态。
 */
import { shellSwitchNote } from "../platform/index.js";
import { summarizeInput } from "../protocol/tool-input-summary.js";
import {
  appendSessionPageFromFile,
  externalAgentSessionRecipe,
  externalAgentTodoItems,
  filterInlinePageFiles,
  formatHookContextEntries,
  formatSubdirInstructions,
  todoItemsFromCompletion,
  noteItemsFromCompletion,
  effectiveEvents,
  reduceGoal,
  reducePlan,
  reducePageComments,
  rewindNote,
  userMessageContent,
  type DurableEvent,
  type GoalState,
  type HookContextEntry,
  type NoteItem,
  type PlanConfig,
  type SessionPage,
  type TodoItem,
  type Usage,
} from "../protocol/index.js";
import type {
  HistoryEntry,
  SessionConfig,
  SessionMeta,
  SessionState,
  UnsettledCall,
} from "./types.js";

import { mcpAvailabilityNote } from "./mcp-note.js";

const ZERO_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
};

export function foldEvents(events: readonly DurableEvent[]): SessionState {
  let meta: SessionMeta | undefined;
  let config: SessionConfig = {
    model: { provider: "", model: "" },
    permissionPreset: "",
  };
  const history: HistoryEntry[] = [];
  const stoppedTasks: { taskId: string; callId: string }[] = [];
  let todos: TodoItem[] = [];
  let notes: NoteItem[] = [];
  const pages: SessionPage[] = [];
  let hookContext:
    { SessionStart?: HookContextEntry[]; SubagentStart?: HookContextEntry[] } | undefined;
  const mcpAvailability: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
  const usage = { ...ZERO_USAGE };
  let openTurn: SessionState["openTurn"];
  const unsettled = new Map<string, UnsettledCall>();
  // tool.started 的规范化输入 → 折叠成 tool 条目的 inputSummary
  const startedInputs = new Map<string, string | undefined>();
  const pinnedResults = new Set<string>();
  const effective = new Set(effectiveEvents(events).map((e) => e.seq));
  // ADR-0076 §2：目标按全部事件推进（回退撤回由 Runtime 另写事件），Turn 是否进行中单独跟踪
  let goal: GoalState | undefined;
  let goalTurnOpen = false;
  let plan: PlanConfig | undefined;
  let codeMode: boolean | undefined;

  for (const event of events) {
    goal = reduceGoal(goal, event, goalTurnOpen);
    plan = reducePlan(plan, event);
    if (event.type === "turn.started") goalTurnOpen = true;
    if (event.type === "turn.completed" || event.type === "external.turn_completed")
      goalTurnOpen = false;
    // ADR-0137：最近一次记录的工具装配模式，按全部事件（含回退撤销的）折叠
    if (event.type === "session.code_mode") codeMode = event.payload.enabled;
    const active = effective.has(event.seq);
    if (event.type === "tool.completed" && event.sessionId === meta?.id) {
      const auxiliary = event.payload.usage;
      if (auxiliary !== undefined) {
        usage.inputTokens += auxiliary.inputTokens;
        usage.outputTokens += auxiliary.outputTokens;
        usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (auxiliary.cacheReadTokens ?? 0);
        usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (auxiliary.cacheWriteTokens ?? 0);
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + (auxiliary.reasoningTokens ?? 0);
      }
    }
    if (
      !active &&
      ![
        "session.created",
        "session.config_changed",
        "message.assistant",
        "permission.reviewed",
      ].includes(event.type)
    )
      continue;
    const turnId = event.turnId;
    reducePageComments(pages, event);
    switch (event.type) {
      case "session.created": {
        const p = event.payload;
        meta = {
          id: event.sessionId,
          cwd: p.cwd,
          workspaceRoot: p.workspaceRoot,
          createdAt: event.time,
          formatVersion: p.formatVersion,
          nocturneVersion: p.nocturneVersion,
          ...(p.parent !== undefined ? { parent: p.parent } : {}),
          ...(p.forkedFrom !== undefined ? { forkedFrom: p.forkedFrom } : {}),
          ...(p.assistant ? { assistant: p.assistant } : {}),
          ...(p.schedule !== undefined ? { schedule: p.schedule } : {}),
          ...(p.client !== undefined ? { client: p.client } : {}),
          ...(p.suite !== undefined ? { suite: p.suite } : {}),
          ...(p.agent !== undefined ? { agent: { ...p.agent } } : {}),
        };
        config = {
          model: p.model,
          permissionPreset: p.permissionPreset,
          ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
        };
        break;
      }
      case "session.config_changed": {
        const p = event.payload;
        if (p.agent !== undefined && meta !== undefined) {
          if (meta.agent === undefined) {
            meta = { ...meta, agent: { ...p.agent } };
          } else if (
            meta.agent.recipe === p.agent.recipe &&
            p.agent.externalSessionId !== undefined
          ) {
            meta = {
              ...meta,
              agent: { ...meta.agent, externalSessionId: p.agent.externalSessionId },
            };
          }
        }
        config = {
          model: p.model ?? config.model,
          permissionPreset: p.permissionPreset ?? config.permissionPreset,
          reasoningEffort: p.reasoningEffort ?? config.reasoningEffort,
          ...(p.shell !== undefined || config.shell !== undefined
            ? { shell: p.shell ?? config.shell }
            : {}),
          ...(config.worktree !== undefined ? { worktree: config.worktree } : {}),
          ...(active && p.worktree !== undefined ? { worktree: p.worktree } : {}),
          ...(config.branch !== undefined ? { branch: config.branch } : {}),
          ...(active && p.branch !== undefined ? { branch: p.branch.current } : {}),
        };
        const isExternalAgent = meta?.agent !== undefined;
        if (active && !isExternalAgent && p.worktree !== undefined) {
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: `[Environment change] Working directory changed from ${p.worktree.previous} to ${p.worktree.current}. Relative paths now resolve from ${p.worktree.current}. Replace absolute paths under the previous directory in earlier context with paths under the new directory. File contents read earlier may now be outdated.`,
          });
        }
        if (
          active &&
          !isExternalAgent &&
          p.worktree === undefined &&
          p.branch?.previous !== undefined
        ) {
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: `[Environment change] Git branch changed from ${p.branch.previous} to ${p.branch.current}. File contents read earlier may now be outdated.`,
          });
        }
        // ADR-0022 第 4 节：shell 切换在历史中该位置留一条给模型的说明；
        // 措辞与环境信息同源（platform/shells.ts），恢复后旧说明原样重建
        if (p.shell !== undefined && active && !isExternalAgent) {
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: shellSwitchNote(p.shell.kind, p.shell.path),
          });
        }
        if (p.mcp !== undefined && p.mcp.length > 0 && active && !isExternalAgent) {
          for (const change of p.mcp) mcpAvailability[change.server] = change.available;
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: mcpAvailabilityNote(p.mcp),
          });
        }
        break;
      }
      case "shell.task_stopped": {
        if (event.payload.source === "user" && event.seq > (meta?.forkedFrom?.seq ?? 0))
          stoppedTasks.push(event.payload);
        break;
      }
      case "turn.started": {
        if (turnId !== undefined) {
          openTurn = { turnId, turnIndex: event.payload.turnIndex };
          if (stoppedTasks.length > 0) {
            const text = stoppedTasks
              .splice(0)
              .map((task) => {
                const started = events.find(
                  (item) => item.type === "tool.started" && item.payload.callId === task.callId,
                );
                const input =
                  started?.type === "tool.started"
                    ? (started.payload.input as { name?: string; command?: string })
                    : undefined;
                const name = (
                  input?.name?.length
                    ? input.name
                    : (input?.command?.split(/\r?\n/)[0] ?? task.taskId)
                ).slice(0, 200);
                return `[Background command] Stopped by the user: ${name} (taskId: ${task.taskId}).`;
              })
              .join("\n");
            history.push({ kind: "note", seq: event.seq, turnId, text });
          }
        }
        break;
      }
      case "message.user": {
        // ADR-0070 §7：清单归档只由非插话的用户消息触发
        if (
          event.payload.steer !== true &&
          todos.length > 0 &&
          todos.every((item) => item.status === "completed")
        )
          todos = [];
        const p = event.payload;
        history.push({
          kind: "user",
          seq: event.seq,
          turnId: turnId ?? "",
          messageId: p.messageId,
          ...(p.localTimeContext ? { localTimeContext: p.localTimeContext } : {}),
          content: userMessageContent(p),
          ...(p.fileRefs !== undefined ? { fileRefs: p.fileRefs } : {}),
          ...(p.skill !== undefined ? { skill: p.skill } : {}),
          ...(p.delegate !== undefined ? { delegate: p.delegate } : {}),
          ...(p.steer === true ? { steer: true as const } : {}),
          ...(p.subagent !== undefined ? { subagent: p.subagent } : {}),
          ...(p.backgroundShell !== undefined ? { backgroundShell: p.backgroundShell } : {}),
          ...(p.ensemble !== undefined ? { ensemble: p.ensemble } : {}),
          ...(p.ensembleQuietReminder === true ? { ensembleQuietReminder: true as const } : {}),
          ...(p.opening ? { opening: true as const } : {}),
          ...(p.suiteReport !== undefined ? { suiteReport: p.suiteReport } : {}),
          ...(p.pageComments !== undefined ? { pageComments: p.pageComments } : {}),
          ...(p.quotes?.length ? { quotes: p.quotes } : {}),
          // ADR-0023：旧日志无 attachments 字段——有值才带上，缺省不落进历史
          ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
          ...(p.files !== undefined ? { files: p.files } : {}),
        });
        break;
      }
      case "message.assistant": {
        const p = event.payload;
        if (active)
          history.push({
            kind: "assistant",
            seq: event.seq,
            turnId: turnId ?? "",
            messageId: p.messageId,
            model: p.model,
            // ADR-0026 §6：协议随历史条目保存；旧日志无此字段
            ...(p.protocol !== undefined ? { protocol: p.protocol } : {}),
            content: p.content,
            toolCalls: p.toolCalls,
            usage: p.usage,
            finishReason: p.finishReason,
          });
        if (p.usage !== undefined) {
          usage.inputTokens += p.usage.inputTokens;
          usage.outputTokens += p.usage.outputTokens;
          usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (p.usage.cacheReadTokens ?? 0);
          usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (p.usage.cacheWriteTokens ?? 0);
          usage.reasoningTokens = (usage.reasoningTokens ?? 0) + (p.usage.reasoningTokens ?? 0);
        }
        for (const call of active ? p.toolCalls : []) {
          unsettled.set(call.callId, {
            callId: call.callId,
            turnId: turnId ?? "",
            name: call.name,
            started: false,
          });
        }
        break;
      }
      case "tool.started": {
        if (event.payload.imported) {
          const { name, input } = event.payload;
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: `[${name}] ${JSON.stringify(input)}`,
          });
          break;
        }
        if (event.payload.pinResult) pinnedResults.add(event.payload.callId);
        const existing = unsettled.get(event.payload.callId);
        if (existing !== undefined) {
          existing.started = true;
        } else if (event.payload.parentCallId !== undefined || meta?.agent !== undefined) {
          // ADR-0137：嵌套调用不在 message.assistant.toolCalls 里，开始执行后才登记，
          // 保证进程中途退出时恢复修复同样为它补一条 tool.completed；
          // ADR-0138：外部 agent 会话的 MCP 工具调用同样没有 toolCalls
          unsettled.set(event.payload.callId, {
            callId: event.payload.callId,
            turnId: turnId ?? "",
            name: event.payload.name,
            started: true,
            parentCallId: event.payload.parentCallId,
          });
        }
        startedInputs.set(
          event.payload.callId,
          summarizeInput(event.payload.target?.input ?? event.payload.input),
        );
        break;
      }
      case "tool.completed": {
        const p = event.payload;
        if (p.imported) {
          history.push({
            kind: "note",
            seq: event.seq,
            turnId,
            text: `[${p.name} ${p.status}] ${p.modelContent}`,
          });
          break;
        }
        // ADR-0137：嵌套调用不是模型发起的调用，不进入模型可见历史（否则成为孤立工具结果）；
        // 模型只看到所属 execute 的调用与结果。清单、笔记工具声明 pinResult，不进入代码目录
        if (p.parentCallId !== undefined) {
          unsettled.delete(p.callId);
          startedInputs.delete(p.callId);
          pinnedResults.delete(p.callId);
          if (p.status === "ok") {
            for (const file of filterInlinePageFiles(p.files)) {
              appendSessionPageFromFile(pages, file, event.seq, {
                sessionId: meta?.id ?? event.sessionId,
                eventSessionId: event.sessionId,
                forkedFrom: meta?.forkedFrom,
              });
            }
          }
          break;
        }
        todos = todoItemsFromCompletion(p) ?? todos;
        notes = noteItemsFromCompletion(p) ?? notes;
        if (p.status === "ok") {
          for (const file of filterInlinePageFiles(p.files)) {
            appendSessionPageFromFile(pages, file, event.seq, {
              sessionId: meta?.id ?? event.sessionId,
              eventSessionId: event.sessionId,
              forkedFrom: meta?.forkedFrom,
            });
          }
        }
        history.push({
          kind: "tool",
          seq: event.seq,
          turnId: turnId ?? "",
          callId: p.callId,
          name: p.name,
          status: p.status,
          modelContent: p.modelContent,
          inputSummary: startedInputs.get(p.callId),
          ...(pinnedResults.has(p.callId) ? { pinResult: true } : {}),
          ...(p.attachments !== undefined ? { attachments: p.attachments } : {}),
          ...(p.files !== undefined ? { files: p.files } : {}),
        });
        unsettled.delete(p.callId);
        startedInputs.delete(p.callId);
        pinnedResults.delete(p.callId);
        break;
      }
      case "instructions.loaded": {
        history.push({
          kind: "note",
          seq: event.seq,
          turnId,
          text: formatSubdirInstructions(event.payload),
          instructions: event.payload,
        });
        break;
      }
      case "context.compacted": {
        history.push({
          kind: "compaction",
          seq: event.seq,
          turnId,
          compactKind: event.payload.kind,
          throughSeq: event.payload.throughSeq,
          summary: event.payload.summary,
        });
        break;
      }
      case "hook.context": {
        const p = event.payload;
        if (p.point === "UserPromptSubmit") {
          if (p.entries.length > 0) {
            history.push({
              kind: "note",
              seq: event.seq,
              turnId,
              text: formatHookContextEntries("UserPromptSubmit", p.entries),
            });
          }
        } else {
          hookContext ??= {};
          hookContext[p.point] = p.entries;
        }
        break;
      }
      case "turn.completed": {
        if (openTurn !== undefined && openTurn.turnId === turnId) {
          openTurn = undefined;
        }
        break;
      }
      case "external.update": {
        const recipe = externalAgentSessionRecipe(event.payload.recipe)?.session;
        const update = event.payload.update;
        if (
          recipe !== undefined &&
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
        ) {
          const toolName = typeof update.name === "string" ? update.name : undefined;
          const mapped = externalAgentTodoItems(recipe, toolName, update.rawInput ?? update.args);
          if (mapped !== undefined) todos = mapped;
        }
        break;
      }
      case "external.question":
        // Answers are conversation facts for replay and do not create a Core tool call.
        break;
      case "external.turn_completed": {
        if (openTurn !== undefined && openTurn.turnId === turnId) {
          openTurn = undefined;
        }
        const u = event.payload.usage;
        if (u !== undefined) {
          usage.inputTokens += u.inputTokens;
          usage.outputTokens += u.outputTokens;
          usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
          usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0);
          usage.reasoningTokens = (usage.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0);
        }
        break;
      }
      case "permission.reviewed": {
        const u = event.payload.usage;
        if (u !== undefined && !event.payload.cached) {
          usage.inputTokens += u.inputTokens;
          usage.outputTokens += u.outputTokens;
          usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0);
          usage.cacheWriteTokens = (usage.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0);
          usage.reasoningTokens = (usage.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0);
        }
        break;
      }
      case "permission.requested":
      case "permission.resolved": {
        // 审计事实，不改变折叠状态
        break;
      }
      case "session.rewound": {
        const text = rewindNote(event.payload);
        if (text !== undefined) history.push({ kind: "note", seq: event.seq, turnId, text });
        break;
      }
    }
  }

  const lastSeq = events.length === 0 ? 0 : (events.at(-1)?.seq ?? 0);
  // 空日志不可能经 SessionStore 校验得到，这里兜底
  meta ??= {
    id: events[0]?.sessionId ?? "",
    cwd: "",
    workspaceRoot: "",
    createdAt: "",
    formatVersion: 0,
    nocturneVersion: "",
  };
  return {
    meta,
    config,
    history,
    ...(Object.keys(mcpAvailability).length > 0 ? { mcpAvailability } : {}),
    ...(goal !== undefined ? { goal } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(codeMode !== undefined ? { codeMode } : {}),
    todos,
    notes,
    pages,
    ...(hookContext !== undefined ? { hookContext } : {}),
    usage,
    lastSeq,
    openTurn,
    unsettledCalls: unsettled,
  };
}
