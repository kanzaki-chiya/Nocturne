/**
 * 外部 agent 会话运行时控制器（ADR-0138 §2、§3、§4、§5）。
 *
 * 每个外部 agent 会话持有独立实例：
 * - 独立外部 agent 进程（首次发消息启动，常驻到会话关闭或应用退出；绝不共享或池化）；
 * - 独立单会话本机 IPC 服务（供 `nctrn mcp-session` 凭一次性令牌回连，暴露声明了
 *   `traits.externalAgentExposed` 的 Nocturne 工具，执行走现有 ToolExecutor 管线）；
 * - 权限判定完全委托给权限层 `createExternalPermissionGate`（不在此处写放行分支）。
 */
import { randomBytes } from "node:crypto";
import {
  externalAgentAllowedPresets,
  externalAgentPresetConfigOption,
  externalAgentPresetLaunchArgs,
  externalAgentReasoningEfforts,
  externalAgentSessionRecipe,
  externalAvailableCommands,
  hasExternalCommand,
  isExternalAgentReasoningEffort,
  isFreshTurnInput,
  parseExternalAgentMcpToolName,
  preparedContent,
  rewindNote,
  steerMessage,
  type ContentBlock,
  type Diagnostics,
  type DurableEvent,
  type ExternalAgentConfig,
  type ExternalAvailableCommand,
  type ExternalAgentRecipe,
  type ExternalAgentSessionRecipe,
  type ExternalQuestionAnswer,
  type ExternalSessionQuota,
  type PermissionReply,
  type PermissionPresetName,
  type PreparedInput,
  type ReasoningEffort,
  type TurnEndReason,
} from "./protocol/index.js";
import type { ExternalQuotaReader } from "./external-quota-reader.js";
import { createExternalToolImages } from "./external-tool-images.js";
import type { ReservedSteer } from "./pending-inputs.js";
import { externalQuestionForm } from "./external-question.js";
import {
  createLocalIpcServer,
  LocalIpcError,
  type LocalIpcServer,
  type Platform,
} from "./platform/index.js";
import {
  createExternalPermissionGate,
  type ExternalPermissionGate,
  type PermissionRespondOutcome,
  type ToolEventSink,
} from "./permission/index.js";
import type { Session } from "./session/index.js";
import { createCallScheduler, finishTurnTools } from "./tools/index.js";
import type {
  ExecutionEnvironment,
  ExecutionScope,
  ExternalAgentConnector,
  ExternalAgentSessionHandle,
  ExternalSessionElicitation,
  ExternalSessionElicitationReply,
  ExternalSessionMcpServerSpec,
  ExternalSessionPromptBlock,
  ExternalSessionPromptResult,
  QuestionBroker,
  ToolExecutor,
  ToolRegistry,
} from "./tools/types.js";

export interface SessionMcpCommandSpec {
  command: string;
  args: readonly string[];
}

export interface ExternalAgentSessionControllerOptions {
  recipeName: string;
  session: Session;
  platform: Platform;
  nocturneHome: string;
  nocturneVersion: string;
  connector: ExternalAgentConnector | undefined;
  sessionMcpCommand: SessionMcpCommandSpec | undefined;
  /** 每轮和插话边界准备 MCP；renewBrowser 表示这是用户或定时任务的新输入。 */
  prepareTools(signal: AbortSignal, renewBrowser: boolean): Promise<void>;
  getAgentConfig: (recipeName: string) => ExternalAgentConfig | undefined;
  onPresetChanged: (preset: PermissionPresetName) => Promise<void>;
  currentCwd: () => string;
  currentWorkspaceRoot: () => string;
  interactive: () => boolean;
  tools: ToolRegistry;
  roleTools: () => readonly string[];
  commands: () => ExternalAvailableCommand[] | undefined;
  withRolePrompt: (input: PreparedInput) => PreparedInput;
  executor: ToolExecutor;
  execEnv: ExecutionEnvironment;
  diagnostics?: Diagnostics | undefined;
  closeSignal: AbortSignal;
  /** Runtime 级额度读取（ADR-0138 §12），与设置页和其他会话共用缓存 */
  quotaReader: ExternalQuotaReader;
  reserveSteer: () => ReservedSteer | undefined;
  questions: QuestionBroker;
}

export interface ExternalAgentSessionController {
  readonly recipe: ExternalAgentRecipe & { session: ExternalAgentSessionRecipe };
  readonly alive: boolean;
  availableReasoningEfforts(): ReasoningEffort[] | undefined;
  currentReasoningEffort(): ReasoningEffort | undefined;
  readQuota(): Promise<ExternalSessionQuota | null>;
  deliverSteers(): void;
  startForCommands(signal: AbortSignal): Promise<void>;
  closeProcess(): Promise<void>;
  runTurn(prepared: PreparedInput, signal: AbortSignal): Promise<TurnEndReason>;
  /**
   * 在本会话的 agent 进程上分叉当前 agent 会话并关闭分叉出的会话，返回它的 id
   * （ADR-0138 2026-12-22 修订 §1）。进程没在运行时先接回。agent 没有声明 fork 时报 invalid_command。
   */
  fork(): Promise<string>;
  applyModel(modelId: string): Promise<void>;
  applyEffort(effort: string): Promise<void>;
  applyPreset(preset: string, busy: boolean): Promise<void>;
  respondPermission(requestId: string, reply: PermissionReply): Promise<PermissionRespondOutcome>;
  hasPendingPermission(requestId: string): boolean;
  dispose(): Promise<void>;
}

interface TrackedExternalMcpCall {
  toolCallId: string;
  toolName: string;
  rawInput?: unknown;
  consumed: boolean;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function promptTokenTotal(result: ExternalSessionPromptResult): number {
  const total = result.rawUsage?.totalTokens;
  if (typeof total === "number" && Number.isFinite(total)) return total;
  const usage = result.usage;
  return usage === undefined
    ? -1
    : usage.inputTokens +
        usage.outputTokens +
        (usage.cacheReadTokens ?? 0) +
        (usage.cacheWriteTokens ?? 0) +
        (usage.reasoningTokens ?? 0);
}

function stripAgentWrapperArgs(raw: unknown): unknown {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const copy = { ...(raw as Record<string, unknown>) };
  delete copy.toolSummary;
  return copy;
}

export function externalSlashCommand(input: {
  content?: readonly ContentBlock[] | undefined;
  text?: string | undefined;
}): string | undefined {
  const first = input.content?.find((block) => block.type === "text" && block.text.length > 0);
  const text = first?.type === "text" ? first.text : input.text;
  return text?.match(/^\/\S+/)?.[0];
}

/**
 * 发给 agent 的正文（ADR-0138 2026-12-22 修订 §3）：选了执行方式时把命令放在最前面，
 * 「命令 + 空格 + 用户文字」；末尾的命令快照块不再重复发送。其余与 message.user 相同。
 */
export function externalPromptContent(
  prepared: PreparedInput,
  notes: ContentBlock[] = [],
): ContentBlock[] {
  const command = prepared.workMode?.body;
  if (
    prepared.workMode === undefined ||
    prepared.workMode.name === "ensemble" ||
    command === undefined
  )
    return [...notes, ...preparedContent(prepared)];
  const text = prepared.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("");
  return [
    { type: "text", text: `${command} ${text}` },
    ...prepared.content.filter((block) => block.type !== "text"),
    ...notes,
    ...(prepared.prepended ?? []),
    ...prepared.appended.slice(0, -1),
  ];
}

/**
 * 只还原文件之后还没告诉 agent 的说明（ADR-0138 2026-12-22 修订 §5）：最后一条 message.user
 * 之后的每次 `session.rewound(files)` 各一条。之后已有用户消息的视为已经附过。
 */
export function pendingExternalRewindNotes(events: readonly DurableEvent[]): string[] {
  const notes: string[] = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event === undefined || event.type === "message.user") break;
    if (event.type !== "session.rewound" || event.payload.mode !== "files") continue;
    const note = rewindNote(event.payload);
    if (note !== undefined) notes.unshift(note);
  }
  return notes;
}

function mapStopReasonToTurnEnd(stopReason: string): TurnEndReason {
  if (stopReason === "cancelled" || stopReason === "aborted") return "aborted";
  if (stopReason === "max_tokens" || stopReason === "length") return "truncated";
  if (stopReason === "refusal" || stopReason === "refused") return "refused";
  if (stopReason === "error") return "error";
  return "done";
}

function externalModeUpdate(update: Record<string, unknown>): string | undefined {
  if (update.sessionUpdate === "current_mode_update") {
    return typeof update.currentModeId === "string" ? update.currentModeId : undefined;
  }
  if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
    for (const item of update.configOptions as unknown[]) {
      if (item === null || typeof item !== "object") continue;
      if (
        "id" in item &&
        item.id === "mode" &&
        "currentValue" in item &&
        typeof item.currentValue === "string"
      ) {
        return item.currentValue;
      }
    }
  }
  return undefined;
}

export function createExternalAgentSessionController(
  options: ExternalAgentSessionControllerOptions,
): ExternalAgentSessionController {
  const selectedRecipe = externalAgentSessionRecipe(options.recipeName);
  if (selectedRecipe === undefined) {
    throw new Error(`配方 ${options.recipeName} 不支持外部 agent 会话`);
  }
  const recipe = selectedRecipe;
  const sessionRecipe = recipe.session;
  const modePresets = new Map<string, PermissionPresetName>();
  if (sessionRecipe.syncPresetFromMode) {
    for (const preset of externalAgentAllowedPresets(sessionRecipe)) {
      const option = externalAgentPresetConfigOption(sessionRecipe, preset);
      if (option?.configId === "mode") modePresets.set(option.value, preset);
    }
  }
  const { session, platform, nocturneHome, nocturneVersion, tools, executor, execEnv } = options;
  const toolImages = createExternalToolImages(platform, execEnv.attachments);
  const scheduler = createCallScheduler();
  const pendingCalls = new Map<string, AbortController>();
  let promptController: AbortController | undefined;

  const permGate: ExternalPermissionGate = createExternalPermissionGate({
    sessionRecipe,
    providesTool,
    interactive: options.interactive,
  });

  const toolEventSink: ToolEventSink = {
    async emit(type, payload, emitOpts) {
      await session.emit(type, payload, emitOpts);
    },
    emitEphemeral(type, payload, emitOpts) {
      session.emitEphemeral(type, payload, emitOpts);
    },
  };

  let handle: ExternalAgentSessionHandle | undefined;
  let currentTools: string[] = [];
  let currentLaunchArgs: readonly string[] = [];
  let ipcServer: LocalIpcServer | undefined;
  let activeTurnId: string | undefined;
  let activeTurnSignal: AbortSignal | undefined;
  let questionAbort: AbortController | undefined;
  let questionChain: Promise<unknown> = Promise.resolve();
  let answeringQuestion = false;
  let turnCounter = session.durableEvents().filter((event) => event.type === "turn.started").length;
  let mcpCallCounter = 0;
  let disposed = false;
  let pendingRestartForPreset = false;
  let deliverSteers: (() => void) | undefined;

  const trackedMcpCalls = new Map<string, TrackedExternalMcpCall[]>();

  function elicit(request: ExternalSessionElicitation): Promise<ExternalSessionElicitationReply> {
    const turnId = activeTurnId;
    const signal = questionAbort?.signal;
    const form =
      request.mode === "form" && request.inSession
        ? externalQuestionForm(request.requestedSchema, request.message.trim())
        : undefined;
    if (form === undefined) {
      session.emitEphemeral(
        "runtime.warning",
        {
          code: "external_question_unsupported",
          message: "外部 agent 提问表单不受支持",
        },
        { turnId },
      );
      return Promise.resolve({ action: "cancel" });
    }
    if (turnId === undefined || signal === undefined) return Promise.resolve({ action: "cancel" });
    const task = questionChain.then(async (): Promise<ExternalSessionElicitationReply> => {
      const aborted = () => signal.aborted;
      const { questions } = form;
      let requestId = "external-question-" + randomBytes(12).toString("hex");
      const callId = request.toolCallId ?? requestId;
      let reply: ExternalSessionElicitationReply = { action: "cancel" };
      let answers: ExternalQuestionAnswer[] | undefined;
      answeringQuestion = true;
      try {
        while (!aborted()) {
          const response = await options.questions.ask(
            callId,
            { questions, externalRequestId: requestId },
            { turnId, events: toolEventSink },
            signal,
          );
          if (response.kind !== "answered" || aborted()) break;
          const mapped = form.reply(response.answers);
          if (mapped.action === "retry") {
            requestId = "external-question-" + randomBytes(12).toString("hex");
            continue;
          }
          answers = response.answers.map((answer) =>
            "declined" in answer
              ? { declined: true }
              : {
                  selected: answer.selected,
                  ...(answer.text !== undefined ? { text: answer.text } : {}),
                },
          );
          reply = mapped;
          break;
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        answeringQuestion = false;
      }
      await session.emit(
        "external.question",
        {
          requestId,
          toolCallId: request.toolCallId,
          message: request.message,
          questions,
          action: reply.action,
          answers,
        },
        { turnId },
      );
      if (!signal.aborted)
        session.emitEphemeral("runtime.status", { status: "thinking" }, { turnId });
      return reply;
    });
    questionChain = task.catch(() => undefined);
    return task;
  }

  function trackUpdateForMcpCorrelation(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (toolCallId && (update.status === "failed" || update.status === "cancelled"))
      pendingCalls.get(toolCallId)?.abort();
    const rawName = typeof update.name === "string" ? update.name : undefined;
    const raw = update.rawInput ?? update.args;
    const innerName = parseExternalAgentMcpToolName(sessionRecipe, rawName, raw);
    if (toolCallId === undefined || innerName === undefined || !providesTool(innerName)) return;
    const status = typeof update.status === "string" ? update.status : undefined;
    const list = trackedMcpCalls.get(innerName) ?? [];
    if (status === "completed" || status === "failed" || status === "cancelled") {
      const next = list.filter((item) => item.toolCallId !== toolCallId);
      if (next.length === 0) trackedMcpCalls.delete(innerName);
      else trackedMcpCalls.set(innerName, next);
      return;
    }
    const existing = list.find((item) => item.toolCallId === toolCallId);
    const forward = sessionRecipe.mcpForwarder;
    const rawInput =
      forward && rawName === forward.name
        ? (raw as Record<string, unknown>)[forward.arguments]
        : raw;
    if (existing !== undefined) {
      if (rawInput !== undefined) existing.rawInput = rawInput;
    } else {
      list.push({ toolCallId, toolName: innerName, rawInput, consumed: false });
      trackedMcpCalls.set(innerName, list);
    }
  }

  function claimExternalToolCallId(toolName: string, args: unknown): string | undefined {
    const list = trackedMcpCalls.get(toolName);
    if (list === undefined || list.length === 0) return undefined;
    const unconsumed = list.filter((item) => !item.consumed);
    if (unconsumed.length === 0) return undefined;
    let chosen: TrackedExternalMcpCall | undefined;
    if (unconsumed.length > 1) {
      const wanted = JSON.stringify(args ?? {});
      chosen = unconsumed.find(
        (item) => JSON.stringify(stripAgentWrapperArgs(item.rawInput) ?? {}) === wanted,
      );
    }
    chosen ??= unconsumed[0];
    if (chosen === undefined) return undefined;
    chosen.consumed = true;
    return chosen.toolCallId;
  }

  function exposedTools() {
    const role = options.roleTools();
    return tools
      .list()
      .filter((tool) => tool.traits.externalAgentExposed === true || role.includes(tool.name));
  }

  function providesTool(name: string): boolean {
    return currentTools.includes(name) && exposedTools().some((tool) => tool.name === name);
  }

  function toolNames(): string[] {
    return options.sessionMcpCommand && sessionRecipe.mcpServerName
      ? exposedTools()
          .map((t) => t.name)
          .sort()
      : [];
  }

  function buildExecutionScope(turnId: string, signal: AbortSignal): ExecutionScope {
    const dirs = execEnv.currentDirectory?.() ?? {
      cwd: options.currentCwd(),
      workspaceRoot: options.currentWorkspaceRoot(),
    };
    return {
      cwd: dirs.cwd,
      workspaceRoot: dirs.workspaceRoot,
      paths: platform.paths,
      shell: execEnv.shell?.current(),
      sessionId: session.id,
      turnId,
      signal,
      platform: execEnv.platform,
      gate: execEnv.gate,
      readState: execEnv.readState,
      events: toolEventSink,
      checkpoint: execEnv.checkpoint,
      onFilesWritten: execEnv.onFilesWritten,
      attachmentsDir: execEnv.attachmentsDir,
      attachments: execEnv.attachments,
      hooks: execEnv.hooks,
      diagnostics: execEnv.diagnostics,
      shellEnvStrip: execEnv.shellEnvStrip,
      askUser: execEnv.askUser,
      schedule: execEnv.schedule,
      notes: execEnv.notes,
      history: execEnv.history,
      pages: execEnv.pages,
      sessions: execEnv.sessions,
      projectPages: execEnv.projectPages,
      pauseTimeouts: execEnv.pauseTimeouts,
    };
  }

  async function openIpcServer(): Promise<ExternalSessionMcpServerSpec[]> {
    const serverName = sessionRecipe.mcpServerName;
    if (options.sessionMcpCommand === undefined || serverName === undefined) return [];
    // MCP 客户端可以缓存工具说明。进程存续期间保持同一份清单，执行仍核对当前角色和模型。
    const advertised = exposedTools().map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    currentTools = advertised.map((tool) => tool.name).sort();
    const token = randomBytes(32).toString("hex");
    ipcServer = await createLocalIpcServer({
      nocturneHome,
      token,
      async onRequest(method, params, requestSignal) {
        if (method === "tools.list") {
          return { tools: advertised.filter((tool) => providesTool(tool.name)) };
        }
        if (method === "tools.call") {
          const turnId = activeTurnId;
          if (!turnId || !activeTurnSignal || !promptController || activeTurnSignal.aborted) {
            throw new LocalIpcError("cancelled", "调用已被中断");
          }
          const req =
            params !== null && typeof params === "object" && !Array.isArray(params)
              ? (params as { name?: unknown; arguments?: unknown })
              : undefined;
          const toolName = typeof req?.name === "string" ? req.name : "";
          const exposed = exposedTools().find((t) => t.name === toolName);
          if (exposed === undefined || !currentTools.includes(toolName)) {
            throw new LocalIpcError("unknown_tool", `工具 ${toolName} 未对外部 agent 暴露`);
          }
          const args = req?.arguments ?? {};
          const externalToolCallId = claimExternalToolCallId(toolName, args);
          const contextCallId = `ext-mcp-${++mcpCallCounter}`;
          const callId = externalToolCallId ?? contextCallId;
          const call = new AbortController();
          if (externalToolCallId) pendingCalls.set(externalToolCallId, call);
          const signal = AbortSignal.any([
            activeTurnSignal,
            options.closeSignal,
            promptController.signal,
            requestSignal,
            call.signal,
          ]);
          const release = await scheduler.acquire(exposed.traits.concurrencySafe, signal);
          try {
            if (!release || signal.aborted || activeTurnId !== turnId)
              throw new LocalIpcError("cancelled", "调用已被中断");
            if (!providesTool(toolName))
              throw new LocalIpcError("unknown_tool", `工具 ${toolName} 未对外部 agent 暴露`);
            session.emitEphemeral("runtime.status", { status: "running_tool" }, { turnId });
            const scope = buildExecutionScope(turnId, signal);
            if (exposed.origin === "mcp") scope.contextCallId = contextCallId;
            const execution = await executor.execute(
              {
                callId,
                ...(externalToolCallId !== undefined ? { externalToolCallId } : {}),
                name: toolName,
                input: args,
              },
              scope,
            );
            const images = await toolImages.forMcp(execution.attachments, signal);
            return {
              status: execution.status,
              isError: execution.status !== "ok",
              modelContent: execution.result.modelContent,
              ...(images.length ? { images } : {}),
              ...(execution.result.status === "error" ? { error: execution.result.error } : {}),
            };
          } finally {
            release?.();
            if (externalToolCallId) pendingCalls.delete(externalToolCallId);
            if (!signal.aborted && activeTurnId === turnId) {
              session.emitEphemeral("runtime.status", { status: "thinking" }, { turnId });
            }
          }
        }
        throw new LocalIpcError("unknown_method", `不支持的方法: ${method}`);
      },
    });
    return [
      {
        name: serverName,
        command: options.sessionMcpCommand.command,
        args: [...options.sessionMcpCommand.args],
        env: {
          NOCTURNE_SESSION_MCP_ENDPOINT: ipcServer.endpoint,
          NOCTURNE_SESSION_MCP_TOKEN: token,
        },
      },
    ];
  }

  function buildInitialConfigOptions(): { configId: string; value: string }[] {
    const state = session.state();
    const list: { configId: string; value: string }[] = [];
    if (state.config.model.model.length > 0) {
      list.push({ configId: sessionRecipe.modelConfigId, value: state.config.model.model });
    }
    if (
      sessionRecipe.reasoningEffortConfigId !== undefined &&
      state.config.reasoningEffort !== undefined &&
      (state.config.reasoningEffort !== "off" || sessionRecipe.reasoningEffortSource !== undefined)
    ) {
      list.push({
        configId: sessionRecipe.reasoningEffortConfigId,
        value: state.config.reasoningEffort,
      });
    }
    const presetOpt = externalAgentPresetConfigOption(sessionRecipe, state.config.permissionPreset);
    if (presetOpt !== undefined) {
      list.push(presetOpt);
    }
    return list;
  }

  async function closeHandle(): Promise<void> {
    const current = handle;
    const server = ipcServer;
    handle = undefined;
    ipcServer = undefined;
    currentLaunchArgs = [];
    currentTools = [];
    if (current !== undefined) {
      await current.close(session.state().meta.parent !== undefined).catch(() => undefined);
    }
    toolImages.clear();
    await server?.close().catch(() => undefined);
  }

  async function ensureProcess(
    forceRestart = false,
    signal = options.closeSignal,
    renewBrowser = false,
  ): Promise<ExternalAgentSessionHandle> {
    if (disposed) throw new Error("会话已关闭");
    if (sessionRecipe.mcpServerName && options.sessionMcpCommand)
      await options.prepareTools(signal, renewBrowser);
    signal.throwIfAborted();
    const state = session.state();
    const desiredLaunchArgs = externalAgentPresetLaunchArgs(
      sessionRecipe,
      state.config.permissionPreset,
    );
    if (
      !forceRestart &&
      !pendingRestartForPreset &&
      handle !== undefined &&
      handle.alive &&
      sameStringArray(currentTools, toolNames()) &&
      sameStringArray(currentLaunchArgs, desiredLaunchArgs)
    ) {
      return handle;
    }
    pendingRestartForPreset = false;
    await closeHandle();

    const agentConfig = options.getAgentConfig(recipe.name);
    if (agentConfig?.enabled !== true) {
      throw Object.assign(new Error(`外部 agent ${recipe.displayName} 未启用`), {
        code: "external_agent_disabled",
      });
    }
    if (options.connector?.openSession === undefined) {
      throw Object.assign(new Error("外部 agent 会话连接器不可用"), {
        code: "external_agent_unavailable",
      });
    }

    const resumeSessionId = state.meta.agent?.externalSessionId;
    const mcpServers = await openIpcServer();

    const opened = await options.connector
      .openSession({
        config: agentConfig,
        extraArgs: desiredLaunchArgs,
        cwd: options.currentCwd(),
        mcpServers,
        ...(resumeSessionId !== undefined ? { resumeSessionId } : {}),
        ...(sessionRecipe.restore !== undefined ? { restore: sessionRecipe.restore } : {}),
        // ADR-0138 2026-12-22 修订 §1：分叉出的会话 resume 接不回时改用 load
        ...(resumeSessionId !== undefined && state.meta.forkedFrom !== undefined
          ? { loadFallback: true }
          : {}),
        initialConfigOptions: buildInitialConfigOptions(),
        clientInfo: { name: "nocturne", version: nocturneVersion },
        async onUpdate(update) {
          if (disposed || session.health !== "ok") return;
          trackUpdateForMcpCorrelation(update);
          const turnId = activeTurnId;
          const payload = await toolImages.update(update, activeTurnSignal ?? options.closeSignal);
          await session.emitExternalUpdate(
            { recipe: recipe.name, ...payload },
            turnId !== undefined ? { turnId } : {},
          );
          if (handle !== undefined && modePresets.size > 0) {
            const mode = externalModeUpdate(update);
            const preset = mode === undefined ? undefined : modePresets.get(mode);
            if (preset !== undefined && preset !== session.state().config.permissionPreset) {
              await options.onPresetChanged(preset);
            }
          }
          if (activeTurnId !== undefined && !answeringQuestion) {
            const kind = update.sessionUpdate;
            if (kind === "tool_call" && update.status === "in_progress") {
              session.emitEphemeral(
                "runtime.status",
                { status: "running_tool" },
                { turnId: activeTurnId },
              );
            } else if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
              session.emitEphemeral(
                "runtime.status",
                { status: "thinking" },
                { turnId: activeTurnId },
              );
            }
          }
        },
        async onPermissionRequest(request) {
          if (!activeTurnId || !activeTurnSignal || activeTurnSignal.aborted)
            return { outcome: "cancelled" };
          return permGate.handleRequest(
            request,
            { turnId: activeTurnId, events: toolEventSink },
            activeTurnSignal,
          );
        },
        onInteractionSettled() {
          deliverSteers?.();
        },
        ...(sessionRecipe.elicitation === "form" ? { onElicitation: elicit } : {}),
        onExit(info) {
          promptController?.abort();
          questionAbort?.abort();
          if (handle?.alive === false) handle = undefined;
          options.diagnostics?.record("external_session.process_exited", {
            sessionId: session.id,
            recipe: recipe.name,
            exitCode: info.code,
            signal: info.signal,
          });
        },
      })
      .catch(async (error: unknown) => {
        await closeHandle();
        throw error;
      });

    handle = opened;
    currentLaunchArgs = [...desiredLaunchArgs];
    if (resumeSessionId === undefined && opened.externalSessionId.length > 0) {
      await session.emit("session.config_changed", {
        agent: { recipe: recipe.name, externalSessionId: opened.externalSessionId },
      });
    }
    return opened;
  }

  // 日志始终按快照顺序保存。发给 agent 时命令必须领先于角色、引用和文件还原说明。
  function prepareMessage(input: PreparedInput, notes: ContentBlock[] = []) {
    if (!input.workMode && options.roleTools().length > 0) {
      const command = externalSlashCommand(input);
      if (command && hasExternalCommand(options.commands(), command)) {
        return {
          prepared: input,
          blocks: [...input.content, ...notes, ...(input.prepended ?? []), ...input.appended],
        };
      }
    }
    const prepared = options.withRolePrompt(input);
    return { prepared, blocks: externalPromptContent(prepared, notes) };
  }

  async function buildPromptBlocks(
    prepared: PreparedInput,
    blocks: ContentBlock[],
  ): Promise<ExternalSessionPromptBlock[]> {
    const out: ExternalSessionPromptBlock[] = [];
    for (const block of blocks) {
      if (block.type === "text" && block.text.length > 0) {
        out.push({ type: "text", text: block.text });
      }
    }
    const attachments = prepared.attachments ?? [];
    if (attachments.length > 0 && execEnv.attachments !== undefined) {
      for (const att of attachments) {
        try {
          const loaded = await execEnv.attachments.load(att);
          if (loaded !== undefined) {
            out.push({
              type: "image",
              data: Buffer.from(loaded).toString("base64"),
              mimeType: att.mimeType,
            });
          }
        } catch {
          /* 读取失败不阻塞文本发送 */
        }
      }
    }
    if (out.length === 0) out.push({ type: "text", text: "" });
    return out;
  }

  async function promptTurn(
    procHandle: ExternalAgentSessionHandle,
    blocks: ExternalSessionPromptBlock[],
    turnId: string,
    signal: AbortSignal,
  ): Promise<ExternalSessionPromptResult> {
    if (
      sessionRecipe.steering !== "concurrent_prompt" ||
      procHandle.beginPromptTurn === undefined
    ) {
      return procHandle.prompt(blocks, signal);
    }
    const failed = new AbortController();
    const turnSignal = AbortSignal.any([signal, options.closeSignal, failed.signal]);
    const turn = procHandle.beginPromptTurn(turnSignal);
    const inFlight = new Set<number>();
    let next = 0;
    let last: { index: number; result: ExternalSessionPromptResult } | undefined;
    let measured: ExternalSessionPromptResult | undefined;
    let failure: { error: unknown } | undefined;
    let preparing = false;
    let staged: ExternalSessionPromptBlock[] | undefined;
    let resolve!: () => void;
    const settled = new Promise<void>((done) => {
      resolve = done;
    });

    function fail(error: unknown): void {
      failure ??= { error };
      failed.abort();
    }

    function track(send: () => Promise<ExternalSessionPromptResult>): void {
      const index = next++;
      inFlight.add(index);
      void send()
        .then(
          (result) => {
            if (last === undefined || index > last.index) last = { index, result };
            if (measured === undefined || promptTokenTotal(result) >= promptTokenTotal(measured))
              measured = result;
          },
          (error: unknown) => {
            if (index === 0) fail(error);
            else if (!turnSignal.aborted) {
              session.emitEphemeral(
                "runtime.warning",
                {
                  code: "external_steer_failed",
                  message: error instanceof Error ? error.message : String(error),
                },
                { turnId },
              );
            }
          },
        )
        .finally(() => {
          inFlight.delete(index);
          pump();
        });
    }

    async function stage(item: ReservedSteer): Promise<void> {
      const stopped = () => turnSignal.aborted;
      const messageId = randomBytes(12).toString("hex");
      const { prepared: input, blocks } = prepareMessage(item.input);
      const message = steerMessage(input, messageId);
      const prompt = await buildPromptBlocks(input, blocks).catch((error: unknown) => {
        item.restore();
        throw error;
      });
      if (
        turnSignal.aborted ||
        !procHandle.alive ||
        procHandle.waitingForReply ||
        pendingRestartForPreset ||
        !sameStringArray(currentTools, toolNames())
      ) {
        item.restore();
        return;
      }
      await options.prepareTools(turnSignal, isFreshTurnInput(input));
      if (stopped()) {
        item.restore();
        return;
      }
      await session
        .emit("message.user", message, {
          turnId,
          pageCommentScreenshotIndices: item.input.pageCommentScreenshotIndices,
        })
        .catch((error: unknown) => {
          item.restore();
          throw error;
        });
      staged = prompt;
    }

    function pump(): void {
      if (deliverSteers !== pump || preparing) return;
      if (!turnSignal.aborted && procHandle.alive && !procHandle.waitingForReply) {
        if (staged !== undefined) {
          const prompt = staged;
          staged = undefined;
          track(() => turn.steer(prompt));
        }
        if (!pendingRestartForPreset && sameStringArray(currentTools, toolNames())) {
          // Reserve the slot before publishing the changed queue or preparing attachments.
          preparing = true;
          const item = options.reserveSteer();
          if (item !== undefined) {
            void stage(item)
              .catch(fail)
              .finally(() => {
                preparing = false;
                pump();
              });
            return;
          }
          preparing = false;
        }
      }
      if (inFlight.size !== 0 || (staged !== undefined && !turnSignal.aborted && procHandle.alive))
        return;
      deliverSteers = undefined;
      if (staged !== undefined) {
        staged = undefined;
        session.emitEphemeral(
          "runtime.warning",
          { code: "external_steer_failed", message: "本轮已结束，插话未发送给外部 agent" },
          { turnId },
        );
      }
      resolve();
    }

    deliverSteers = pump;
    turnSignal.addEventListener("abort", pump, { once: true });
    try {
      track(() => turn.prompt(blocks));
      pump();
      await settled;
      if (failure !== undefined) throw failure.error;
      return {
        stopReason: turnSignal.aborted ? "cancelled" : (last?.result.stopReason ?? "error"),
        usage: measured?.usage,
        rawUsage: measured?.rawUsage,
      };
    } finally {
      deliverSteers = undefined;
      turnSignal.removeEventListener("abort", pump);
      turn.close();
    }
  }

  return {
    recipe,
    async startForCommands(signal) {
      await ensureProcess(false, signal);
      // available_commands_update 可晚于 session/new；未实现命令上报的 agent 也能继续收取正文。
      if (options.commands() !== undefined) return;
      const stop = AbortSignal.any([signal, options.closeSignal, AbortSignal.timeout(1000)]);
      if (stop.aborted) return;
      await new Promise<void>((resolve) => {
        const off = session.subscribe((event) => {
          if (
            event.type === "external.update" &&
            externalAvailableCommands(event.payload.update) !== undefined
          )
            done();
        });
        function done() {
          off();
          stop.removeEventListener("abort", done);
          resolve();
        }
        stop.addEventListener("abort", done, { once: true });
      });
    },
    deliverSteers: () => deliverSteers?.(),
    closeProcess: closeHandle,
    get alive() {
      return handle?.alive === true;
    },
    availableReasoningEfforts() {
      if (handle === undefined) return undefined;
      return (
        externalAgentReasoningEfforts(sessionRecipe, handle.configOptions) ??
        (sessionRecipe.reasoningEffortSource === undefined ? undefined : [])
      );
    },
    currentReasoningEffort() {
      const value = handle?.configOptions.find(
        (item) => item.id === sessionRecipe.reasoningEffortConfigId,
      )?.currentValue;
      if (value === undefined || !isExternalAgentReasoningEffort(value)) return undefined;
      return this.availableReasoningEfforts()?.includes(value) === true ? value : undefined;
    },
    readQuota() {
      const config = options.getAgentConfig(recipe.name);
      const spec = sessionRecipe.quota;
      if (disposed || options.closeSignal.aborted || config === undefined || spec === undefined) {
        return Promise.resolve(null);
      }
      return options.quotaReader.read(config, spec, options.closeSignal);
    },

    async runTurn(input, signal): Promise<TurnEndReason> {
      turnCounter += 1;
      const turnId = `turn-${turnCounter}-${randomBytes(4).toString("hex")}`;
      const messageId = `msg-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
      const rewindNotes = pendingExternalRewindNotes(session.durableEvents());
      const { prepared, blocks } = prepareMessage(
        input,
        rewindNotes.map((text) => ({ type: "text", text })),
      );
      await session.emit("turn.started", { turnIndex: turnCounter }, { turnId });
      await session.emit(
        "message.user",
        {
          messageId,
          content: preparedContent(prepared),
          ...(prepared.ensemble !== undefined ? { ensemble: prepared.ensemble } : {}),
          ...(prepared.ensembleQuietReminder ? { ensembleQuietReminder: true } : {}),
          ...(prepared.suiteReport ? { suiteReport: prepared.suiteReport } : {}),
          ...(prepared.externalRolePrompt ? { externalRolePrompt: true } : {}),
          ...(prepared.attachments?.length ? { attachments: prepared.attachments } : {}),
          ...(prepared.files?.length ? { files: prepared.files } : {}),
          ...(prepared.fileRefs?.length ? { fileRefs: prepared.fileRefs } : {}),
          ...(prepared.skill !== undefined ? { skill: prepared.skill } : {}),
          ...(prepared.workMode !== undefined ? { workMode: prepared.workMode } : {}),
          ...(prepared.quotes?.length ? { quotes: prepared.quotes } : {}),
          ...(prepared.openArtifactWake !== undefined
            ? { openArtifactWake: prepared.openArtifactWake }
            : {}),
          ...(prepared.dispatch !== undefined ? { dispatch: prepared.dispatch } : {}),
          ...(prepared.sessionReport !== undefined
            ? { sessionReport: prepared.sessionReport }
            : {}),
        },
        { turnId },
      );

      activeTurnId = turnId;
      activeTurnSignal = signal;
      questionAbort = new AbortController();
      const cancelQuestions = () => questionAbort?.abort();
      signal.addEventListener("abort", cancelQuestions, { once: true });
      options.closeSignal.addEventListener("abort", cancelQuestions, { once: true });
      if (signal.aborted || options.closeSignal.aborted) cancelQuestions();
      trackedMcpCalls.clear();
      session.emitEphemeral("runtime.status", { status: "thinking" }, { turnId });

      try {
        const promptBlocks = await buildPromptBlocks(prepared, blocks);
        const procHandle = await ensureProcess(false, signal, isFreshTurnInput(prepared));
        signal.throwIfAborted();
        promptController = new AbortController();
        const result = await promptTurn(procHandle, promptBlocks, turnId, signal).finally(() => {
          promptController?.abort();
          promptController = undefined;
        });
        cancelQuestions();
        await questionChain;
        await session.emit(
          "external.turn_completed",
          {
            recipe: recipe.name,
            stopReason: result.stopReason,
            ...(result.usage !== undefined ? { usage: result.usage } : {}),
            ...(result.rawUsage !== undefined ? { rawUsage: result.rawUsage } : {}),
          },
          { turnId },
        );
        await session.flush();
        session.emitEphemeral("runtime.status", { status: "idle" });
        return mapStopReasonToTurnEnd(result.stopReason);
      } catch (err) {
        cancelQuestions();
        await questionChain;
        const code =
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          typeof (err as { code?: unknown }).code === "string"
            ? (err as { code: string }).code
            : "external_agent_failed";
        const message = err instanceof Error ? err.message : String(err);
        if (session.health === "ok") {
          await session
            .emit(
              "external.turn_completed",
              {
                recipe: recipe.name,
                stopReason: signal.aborted ? "cancelled" : "error",
                ...(!signal.aborted ? { error: { code, message } } : {}),
              },
              { turnId },
            )
            .catch(() => undefined);
          await session.flush().catch(() => undefined);
        }
        if (!signal.aborted) {
          session.emitEphemeral("runtime.error", { code, message });
        }
        session.emitEphemeral("runtime.status", { status: "idle" });
        return signal.aborted ? "aborted" : "error";
      } finally {
        signal.removeEventListener("abort", cancelQuestions);
        options.closeSignal.removeEventListener("abort", cancelQuestions);
        questionAbort = undefined;
        activeTurnId = undefined;
        activeTurnSignal = undefined;
        trackedMcpCalls.clear();
        toolImages.clear();
        await finishTurnTools(options.tools, session.id, turnId, options.diagnostics);
        if (pendingRestartForPreset && !disposed) {
          pendingRestartForPreset = false;
          await closeHandle();
        }
      }
    },

    async fork(): Promise<string> {
      const unsupported = () =>
        Object.assign(new Error("外部 agent 会话不支持分叉"), { code: "invalid_command" });
      if (session.state().meta.agent?.externalSessionId === undefined) throw unsupported();
      const procHandle = await ensureProcess();
      if (procHandle.canFork !== true || procHandle.fork === undefined) throw unsupported();
      // 分叉出的会话立即关闭，不给它接 MCP；它第一次发送时在自己的进程里接回
      return procHandle.fork([]);
    },

    async applyModel(modelId: string): Promise<void> {
      if (handle?.alive) {
        await handle.setConfigOption(sessionRecipe.modelConfigId, modelId);
      }
    },

    async applyEffort(effort: string): Promise<void> {
      if (handle?.alive && sessionRecipe.reasoningEffortConfigId !== undefined) {
        await handle.setConfigOption(sessionRecipe.reasoningEffortConfigId, effort);
      }
    },

    async applyPreset(preset: string, busy: boolean): Promise<void> {
      const nextLaunchArgs = externalAgentPresetLaunchArgs(sessionRecipe, preset);
      if (!handle?.alive) return;
      if (!sameStringArray(currentLaunchArgs, nextLaunchArgs)) {
        if (busy) {
          pendingRestartForPreset = true;
          return;
        }
        // ADR-0138 §3：进出 bypass 重启外部 agent 进程并经 session/resume 接回
        await ensureProcess(true);
        return;
      }
      const opt = externalAgentPresetConfigOption(sessionRecipe, preset);
      if (opt !== undefined) {
        await handle.setConfigOption(opt.configId, opt.value);
      }
    },

    respondPermission(requestId, reply) {
      return permGate.respond(requestId, reply);
    },

    hasPendingPermission(requestId) {
      return permGate.hasPending(requestId);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      questionAbort?.abort();
      permGate.cancelAll();
      await closeHandle();
    },
  };
}
