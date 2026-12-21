import {
  AGENT_METHODS,
  CLIENT_METHODS,
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type ClientConnection,
  type ContentBlock as AcpContentBlock,
  type ForkSessionResponse,
  type InitializeResponse,
  type McpServer as AcpMcpServer,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import type {
  Diagnostics,
  ExternalAgentProbeResult,
  ExternalAgentSessionHandle,
  ExternalSessionOpenOptions,
  ExternalSessionPromptBlock,
  ExternalSessionPromptResult,
  ExternalSessionPromptTurn,
  PipeProcess,
  Platform,
  Usage,
} from "@nocturne/core";
import { externalSessionEnv } from "./session-env.js";

const DEFAULT_CANCEL_GRACE_MS = 2_000;

export class ExternalSessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ExternalSessionError";
  }
}

function normalizeConfigOptions(
  options: readonly SessionConfigOption[] | null | undefined,
): ExternalAgentProbeResult["configOptions"] {
  if (!options) return [];
  return options.map((option) => ({
    id: option.id,
    name: option.name,
    ...(option.description ? { description: option.description } : {}),
    ...(option.category ? { category: option.category } : {}),
    currentValue: String(option.currentValue),
    options:
      option.type === "select"
        ? option.options.flatMap((entry) =>
            ("group" in entry ? entry.options : [entry]).map(({ value, name, description }) => ({
              value,
              name,
              ...(description ? { description } : {}),
              ...("group" in entry ? { group: entry.name } : {}),
            })),
          )
        : [],
  }));
}

function normalizeRawConfigOptions(
  raw: unknown,
): ExternalAgentProbeResult["configOptions"] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ExternalAgentProbeResult["configOptions"] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.name !== "string") continue;
    const rawOpts = Array.isArray(obj.options) ? obj.options : [];
    const flattened: { value: string; name: string; description?: string; group?: string }[] = [];
    for (const entry of rawOpts) {
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const e = entry as Record<string, unknown>;
      if ("group" in e && Array.isArray(e.options)) {
        const groupName = typeof e.name === "string" ? e.name : undefined;
        for (const sub of e.options) {
          if (sub === null || typeof sub !== "object" || Array.isArray(sub)) continue;
          const s = sub as Record<string, unknown>;
          if (typeof s.value === "string" && typeof s.name === "string") {
            flattened.push({
              value: s.value,
              name: s.name,
              ...(typeof s.description === "string" ? { description: s.description } : {}),
              ...(groupName !== undefined ? { group: groupName } : {}),
            });
          }
        }
      } else if (typeof e.value === "string" && typeof e.name === "string") {
        flattened.push({
          value: e.value,
          name: e.name,
          ...(typeof e.description === "string" ? { description: e.description } : {}),
        });
      }
    }
    out.push({
      id: obj.id,
      name: obj.name,
      ...(typeof obj.description === "string" ? { description: obj.description } : {}),
      ...(typeof obj.category === "string" ? { category: obj.category } : {}),
      currentValue:
        typeof obj.currentValue === "string" ||
        typeof obj.currentValue === "number" ||
        typeof obj.currentValue === "boolean"
          ? String(obj.currentValue)
          : "",
      options: flattened,
    });
  }
  return out;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * 把外部 ACP agent 返回的 usage 归一化为 Nocturne Usage（ADR-0138 §5、§6）。
 * agy 1.5.18 实测：inputTokens 不含 cachedReadTokens（input + output + cachedRead + cachedWrite === totalTokens）；
 * Nocturne 的 Usage.inputTokens 包含缓存读/写 token，此处按和关系自动归一化。
 */
export function normalizeAcpUsage(raw: unknown): Usage | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const rawInput = finiteNumber(obj.inputTokens);
  const rawOutput = finiteNumber(obj.outputTokens);
  const cacheRead = finiteNumber(obj.cachedReadTokens ?? obj.cacheReadTokens);
  const cacheWrite = finiteNumber(obj.cachedWriteTokens ?? obj.cacheWriteTokens);
  const reasoning = finiteNumber(obj.thoughtTokens ?? obj.reasoningTokens);
  const total = finiteNumber(obj.totalTokens);
  if (rawInput === undefined && rawOutput === undefined && total === undefined) return undefined;
  const inBase = rawInput ?? 0;
  const outBase = rawOutput ?? 0;
  const cr = cacheRead ?? 0;
  const cw = cacheWrite ?? 0;
  const excludesCached =
    cr + cw > 0 &&
    ((total !== undefined && inBase + outBase + cr + cw === total) || inBase < cr + cw);
  const inputTokens = excludesCached ? inBase + cr + cw : inBase;
  return {
    inputTokens,
    outputTokens: outBase,
    ...(cr > 0 ? { cacheReadTokens: cr } : {}),
    ...(cw > 0 ? { cacheWriteTokens: cw } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}

function translatePromptBlocks(blocks: readonly ExternalSessionPromptBlock[]): AcpContentBlock[] {
  return blocks.map((block): AcpContentBlock => {
    if (block.type === "image") {
      return {
        type: "image",
        data: block.data,
        mimeType: block.mimeType,
      };
    }
    return {
      type: "text",
      text: block.text,
    };
  });
}

function formatAuthError(agentName: string, error: unknown): ExternalSessionError {
  if (error instanceof RequestError && error.code === -32000) {
    const methods = (error.data as { authMethods?: { description?: unknown }[] } | undefined)
      ?.authMethods;
    const authHint = methods?.find(
      (method) => typeof method.description === "string" && method.description.length > 0,
    )?.description as string | undefined;
    return new ExternalSessionError(
      "external_agent_auth_required",
      authHint !== undefined && authHint.length > 0
        ? `外部 agent ${agentName} 需要认证。${authHint}`
        : `外部 agent ${agentName} 需要认证，请先在该命令行工具中登录后重试`,
    );
  }
  if (error instanceof ExternalSessionError) return error;
  return new ExternalSessionError(
    "external_agent_failed",
    error instanceof Error ? error.message : String(error),
  );
}

/**
 * 启动并持有单个外部 agent 会话的 ACP 进程（ADR-0138 §2、§8）。
 * - 每会话独立进程，不复用进程池；
 * - 绝不添加 --disable-telemetry / --ide-mcp-port 等禁用参数；
 * - 绝不通过 systemPrompt 追加任何内容；
 * - 绝不修改 PATH 或注入 hook；
 * - MCP 只经 session/new 和 session/resume 的 mcpServers 传入。
 */
export async function openExternalAgentSession(
  platform: Platform,
  options: ExternalSessionOpenOptions,
  diagnostics?: Diagnostics,
  cancelGraceMs = DEFAULT_CANCEL_GRACE_MS,
): Promise<ExternalAgentSessionHandle> {
  const { config } = options;
  const launchArgs = [...config.args, ...(options.extraArgs ?? [])];
  const proc: PipeProcess = platform.process.spawnPipe(config.command, launchArgs, {
    cwd: options.cwd,
    envMode: "minimal",
    env: externalSessionEnv(platform, config),
  });

  let alive = true;
  let stopped = false;
  let abortInput: (() => void) | undefined;
  let externalSessionId = options.resumeSessionId ?? "";
  let replaying = options.resumeSessionId !== undefined && options.restore === "load";
  let promptSent = false;
  /** session/fork 进行中：期间只转发当前会话的更新，分叉出的会话推来的更新丢弃 */
  let forking = false;
  let canFork = false;
  let canClose = false;
  let currentConfigOptions: ExternalAgentProbeResult["configOptions"] = [];
  let updateChain: Promise<void> = Promise.resolve();
  const rawPermToolCalls = new Map<string, Record<string, unknown>>();
  const interactionIds = new Set<string | number>();
  const exitWaiters = new Set<(err: ExternalSessionError) => void>();

  const failPending = (err: ExternalSessionError): void => {
    for (const reject of exitWaiters) reject(err);
    exitWaiters.clear();
  };

  void proc.exited().then((exit) => {
    alive = false;
    if (!stopped) {
      const err = new ExternalSessionError(
        "external_agent_crashed",
        `外部 agent ${config.name} 进程退出（${exit.code ?? exit.signal ?? "异常退出"}）`,
      );
      failPending(err);
      options.onExit?.({ code: exit.code, signal: exit.signal });
    }
  });

  // stderr 持续排空，绝不混入协议或日志。
  void (async () => {
    try {
      for await (const _chunk of proc.stderr) {
        /* drain */
      }
    } catch {
      /* stderr 不参与协议 */
    }
  })();

  const cleanup = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    alive = false;
    try {
      await proc.kill();
    } catch {
      /* 忽略进程树清理异常 */
    }
    try {
      connection.close();
    } catch {
      /* 忽略连接关闭异常 */
    }
    try {
      proc.detachOutput();
    } catch {
      /* 忽略输出分离异常 */
    }
    try {
      abortInput?.();
    } catch {
      /* 忽略流中止异常 */
    }
    try {
      proc.stdin.end();
    } catch {
      /* 忽略 stdin 关闭异常 */
    }
    await updateChain.catch(() => undefined);
  };

  const iterator = proc.stdoutRaw[Symbol.asyncIterator]();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      abortInput = () => {
        controller.error(new Error("ACP 会话连接已关闭"));
      };
    },
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
  });
  const decoder = new TextDecoder();
  const outgoing = new WritableStream<Uint8Array>({
    write(chunk) {
      proc.stdin.write(decoder.decode(chunk, { stream: true }));
    },
    close() {
      proc.stdin.end();
    },
  });
  const stream = ndJsonStream(outgoing, input);
  const wire = stream.writable.getWriter();
  const requestOutput = new WritableStream<AnyMessage>({
    async write(message) {
      if ("method" in message && message.method === AGENT_METHODS.session_prompt) promptSent = true;
      await wire.write(message);
      if (!("method" in message) && message.id != null && interactionIds.delete(message.id)) {
        options.onInteractionSettled?.();
      }
    },
    close: () => wire.close(),
    abort: (reason: unknown) => wire.abort(reason),
  });
  const rawTap = stream.readable.pipeThrough(
    new TransformStream<AnyMessage, AnyMessage>({
      transform(message, controller) {
        if ("method" in message && !stopped) {
          if (message.method === CLIENT_METHODS.session_update) {
            const params = message.params as { sessionId?: unknown; update?: unknown } | undefined;
            const foreign =
              forking &&
              typeof params?.sessionId === "string" &&
              params.sessionId !== externalSessionId;
            if (
              !foreign &&
              params?.update !== null &&
              typeof params?.update === "object" &&
              !Array.isArray(params.update)
            ) {
              const rawUpdate = structuredClone(params.update) as Record<string, unknown>;
              if (rawUpdate.sessionUpdate === "config_option_update") {
                const normalized = normalizeRawConfigOptions(rawUpdate.configOptions);
                if (normalized !== undefined) currentConfigOptions = normalized;
              }
              const kind = rawUpdate.sessionUpdate;
              const startupMessage = !promptSent && kind === "agent_message_chunk";
              const history =
                replaying &&
                kind !== "available_commands_update" &&
                kind !== "usage_update" &&
                kind !== "plan" &&
                kind !== "session_info_update" &&
                kind !== "config_option_update" &&
                kind !== "current_mode_update";
              if (!startupMessage && !history) {
                updateChain = updateChain
                  .then(() => options.onUpdate(rawUpdate))
                  .catch((err: unknown) => {
                    diagnostics?.record("external_session.update_error", {
                      agent: config.name,
                      error: err instanceof Error ? err.message : String(err),
                    });
                  });
              }
            }
          } else if (message.method === CLIENT_METHODS.session_request_permission) {
            if ("id" in message && message.id != null) interactionIds.add(message.id);
            const params = message.params as { toolCall?: unknown } | undefined;
            if (
              params?.toolCall !== null &&
              typeof params?.toolCall === "object" &&
              !Array.isArray(params.toolCall)
            ) {
              const rawTc = structuredClone(params.toolCall) as Record<string, unknown>;
              if (typeof rawTc.toolCallId === "string") {
                rawPermToolCalls.set(rawTc.toolCallId, rawTc);
              }
            }
          } else if (
            message.method === CLIENT_METHODS.elicitation_create &&
            "id" in message &&
            message.id != null
          ) {
            interactionIds.add(message.id);
          }
        }
        controller.enqueue(message);
      },
    }),
  );

  const app = client()
    .onNotification(CLIENT_METHODS.session_update, () => undefined)
    .onRequest(CLIENT_METHODS.elicitation_create, async ({ params }) => {
      await updateChain;
      const toolCallId =
        "toolCallId" in params && typeof params.toolCallId === "string"
          ? params.toolCallId
          : undefined;
      return (
        (await options.onElicitation?.({
          mode: params.mode,
          message: params.message,
          inSession:
            externalSessionId !== "" &&
            "sessionId" in params &&
            params.sessionId === externalSessionId &&
            !("requestId" in params),
          toolCallId,
          requestedSchema: "requestedSchema" in params ? params.requestedSchema : undefined,
        })) ?? { action: "cancel" as const }
      );
    })
    .onRequest(CLIENT_METHODS.session_request_permission, async ({ params }) => {
      await updateChain;
      const tc = params.toolCall;
      const rawTc = rawPermToolCalls.get(tc.toolCallId);
      rawPermToolCalls.delete(tc.toolCallId);
      const name =
        (typeof tc.name === "string" && tc.name.length > 0 ? tc.name : undefined) ??
        (typeof rawTc?.name === "string" && rawTc.name.length > 0 ? rawTc.name : undefined);
      const title =
        (typeof tc.title === "string" && tc.title.length > 0 ? tc.title : undefined) ??
        (typeof rawTc?.title === "string" && rawTc.title.length > 0 ? rawTc.title : undefined);
      const kind =
        (typeof tc.kind === "string" && tc.kind.length > 0 ? tc.kind : undefined) ??
        (typeof rawTc?.kind === "string" && rawTc.kind.length > 0 ? rawTc.kind : undefined);
      const rawInput = tc.rawInput ?? rawTc?.rawInput ?? rawTc?.args;
      const outcome = await options.onPermissionRequest({
        toolCallId: tc.toolCallId,
        ...(name !== undefined ? { name } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(tc.locations != null ? { paths: tc.locations.map((item) => item.path) } : {}),
        ...(rawInput !== undefined ? { rawInput } : {}),
        options: params.options.map((opt) => ({
          optionId: opt.optionId,
          name: opt.name,
          kind: opt.kind,
        })),
      });
      return {
        outcome:
          outcome.outcome === "selected"
            ? { outcome: "selected", optionId: outcome.optionId }
            : { outcome: "cancelled" },
      };
    });

  const connection: ClientConnection = app.connect({ writable: requestOutput, readable: rawTap });
  void connection.closed.then(
    () => {
      alive = false;
      if (!stopped) {
        failPending(
          new ExternalSessionError(
            "external_agent_crashed",
            `外部 agent ${config.name} 连接已关闭`,
          ),
        );
      }
    },
    () => {
      alive = false;
    },
  );

  const raceExit = <T>(promise: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (!alive) {
        reject(
          new ExternalSessionError(
            "external_agent_crashed",
            `外部 agent ${config.name} 进程已退出`,
          ),
        );
        return;
      }
      const onExit = (err: ExternalSessionError) => {
        reject(err);
      };
      exitWaiters.add(onExit);
      promise.then(
        (val) => {
          exitWaiters.delete(onExit);
          resolve(val);
        },
        (err: unknown) => {
          exitWaiters.delete(onExit);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });

  const acpMcpServers: AcpMcpServer[] = options.mcpServers.map((server) => ({
    name: server.name,
    command: server.command,
    args: [...server.args],
    env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
  }));

  let agentInfo: { name: string; version: string; title?: string | undefined } | undefined;
  try {
    const initialized = await raceExit<InitializeResponse>(
      connection.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: options.clientInfo,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(options.onElicitation === undefined ? {} : { elicitation: { form: {} } }),
        },
      }),
    );
    if (initialized.agentInfo) {
      agentInfo = {
        name: initialized.agentInfo.name,
        version: initialized.agentInfo.version,
        ...(initialized.agentInfo.title ? { title: initialized.agentInfo.title } : {}),
      };
    }

    canFork = initialized.agentCapabilities?.sessionCapabilities?.fork != null;
    canClose = initialized.agentCapabilities?.sessionCapabilities?.close != null;

    if (options.resumeSessionId !== undefined) {
      const resumeSessionId = options.resumeSessionId;
      const restoreBy = async (load: boolean) => {
        replaying = load;
        return raceExit(
          connection.agent.request(
            load ? AGENT_METHODS.session_load : AGENT_METHODS.session_resume,
            {
              sessionId: resumeSessionId,
              cwd: options.cwd,
              mcpServers: acpMcpServers,
            },
          ),
        );
      };
      try {
        let resumed: Awaited<ReturnType<typeof restoreBy>>;
        try {
          resumed = await restoreBy(replaying);
        } catch (err) {
          // ADR-0138 2026-12-22 修订 §1：分叉出的会话 resume 接不回时改用 load，回放不转发
          if (
            replaying ||
            options.loadFallback !== true ||
            initialized.agentCapabilities?.loadSession !== true
          )
            throw err;
          resumed = await restoreBy(true);
        }
        replaying = false;
        externalSessionId = options.resumeSessionId;
        currentConfigOptions = normalizeConfigOptions(resumed.configOptions);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new ExternalSessionError(
          "external_session_resume_failed",
          `恢复外部会话 ${options.resumeSessionId} 失败：${detail}`,
        );
      }
    } else {
      const created = await raceExit(
        connection.agent.request(AGENT_METHODS.session_new, {
          cwd: options.cwd,
          mcpServers: acpMcpServers,
        }),
      );
      externalSessionId = created.sessionId;
      currentConfigOptions = normalizeConfigOptions(created.configOptions);
    }

    for (const item of options.initialConfigOptions ?? []) {
      const existing = currentConfigOptions.find((opt) => opt.id === item.configId);
      if (existing === undefined) continue;
      if (existing.currentValue === item.value) continue;
      if (existing.options.length > 0 && !existing.options.some((opt) => opt.value === item.value))
        continue;
      const updated = await raceExit(
        connection.agent.request(AGENT_METHODS.session_set_config_option, {
          sessionId: externalSessionId,
          configId: item.configId,
          value: item.value,
        }),
      );
      currentConfigOptions = normalizeConfigOptions(updated.configOptions);
    }
    // 初始模型切换也会回推整组配置。在交出句柄前处理完这些旧模式快照。
    await updateChain;
  } catch (err) {
    await cleanup();
    throw formatAuthError(config.name, err);
  }

  const activeConnection = connection;
  function beginPromptTurn(signal: AbortSignal): ExternalSessionPromptTurn {
    const aborted = () => signal.aborted;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelForceResolve!: (res: ExternalSessionPromptResult) => void;
    const cancelForcePromise = new Promise<ExternalSessionPromptResult>((resolve) => {
      cancelForceResolve = resolve;
    });
    const onAbort = () => {
      void activeConnection.agent
        .notify(AGENT_METHODS.session_cancel, { sessionId: externalSessionId })
        .catch(() => undefined);
      graceTimer = setTimeout(() => {
        void cleanup().finally(() => {
          cancelForceResolve({ stopReason: "cancelled" });
        });
      }, cancelGraceMs);
      graceTimer.unref();
    };
    if (!signal.aborted) signal.addEventListener("abort", onAbort, { once: true });

    const send = async (
      blocks: readonly ExternalSessionPromptBlock[],
    ): Promise<ExternalSessionPromptResult> => {
      if (aborted()) return { stopReason: "cancelled" };
      try {
        const result = await Promise.race([
          raceExit(
            activeConnection.agent.request(AGENT_METHODS.session_prompt, {
              sessionId: externalSessionId,
              prompt: translatePromptBlocks(blocks),
            }),
          ).then((res): ExternalSessionPromptResult => {
            const rawUsage =
              res.usage !== undefined && res.usage !== null && typeof res.usage === "object"
                ? (structuredClone(res.usage) as Record<string, unknown>)
                : undefined;
            const usage = normalizeAcpUsage(rawUsage);
            return {
              stopReason: res.stopReason,
              ...(usage !== undefined ? { usage } : {}),
              ...(rawUsage !== undefined ? { rawUsage } : {}),
            };
          }),
          cancelForcePromise,
        ]);
        await updateChain;
        return aborted() ? { ...result, stopReason: "cancelled" } : result;
      } catch (err) {
        await updateChain;
        if (aborted()) return { stopReason: "cancelled" };
        throw formatAuthError(config.name, err);
      }
    };

    return {
      prompt: send,
      steer: send,
      close() {
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        signal.removeEventListener("abort", onAbort);
      },
    };
  }

  return {
    get externalSessionId() {
      return externalSessionId;
    },
    get agentInfo() {
      return agentInfo;
    },
    get configOptions() {
      return currentConfigOptions;
    },
    get alive() {
      return alive && !stopped;
    },
    get waitingForReply() {
      return interactionIds.size > 0;
    },
    get canFork() {
      return canFork;
    },
    beginPromptTurn,

    async fork(mcpServers): Promise<string> {
      if (!alive || stopped) {
        throw new ExternalSessionError(
          "external_agent_crashed",
          `外部 agent ${config.name} 进程已退出`,
        );
      }
      forking = true;
      let forkedId: string;
      try {
        const forked = await raceExit<ForkSessionResponse>(
          activeConnection.agent.request(AGENT_METHODS.session_fork, {
            sessionId: externalSessionId,
            cwd: options.cwd,
            mcpServers: mcpServers.map((server) => ({
              name: server.name,
              command: server.command,
              args: [...server.args],
              env: Object.entries(server.env).map(([name, value]) => ({ name, value })),
            })),
          }),
        );
        forkedId = forked.sessionId;
        if (!forkedId || forkedId === externalSessionId)
          throw new Error("外部 agent 会话不支持分叉");
        await raceExit(
          activeConnection.agent.request(AGENT_METHODS.session_close, { sessionId: forkedId }),
        );
        return forkedId;
      } finally {
        forking = false;
      }
    },

    async prompt(
      blocks: readonly ExternalSessionPromptBlock[],
      signal: AbortSignal,
    ): Promise<ExternalSessionPromptResult> {
      const turn = beginPromptTurn(signal);
      try {
        return await turn.prompt(blocks);
      } finally {
        turn.close();
      }
    },

    async setConfigOption(configId: string, value: string) {
      if (!alive || stopped) {
        throw new ExternalSessionError(
          "external_agent_crashed",
          `外部 agent ${config.name} 进程已退出`,
        );
      }
      try {
        const updated = await raceExit(
          activeConnection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId: externalSessionId,
            configId,
            value,
          }),
        );
        currentConfigOptions = normalizeConfigOptions(updated.configOptions);
        return currentConfigOptions;
      } catch (err) {
        if (err instanceof RequestError && err.code !== -32000) {
          throw new ExternalSessionError(
            "external_agent_config_rejected",
            `外部 agent ${config.name} 拒绝配置项 ${configId}=${value}：${err.message}`,
          );
        }
        throw formatAuthError(config.name, err);
      }
    },

    async cancel(): Promise<void> {
      if (!alive || stopped) return;
      await activeConnection.agent
        .notify(AGENT_METHODS.session_cancel, { sessionId: externalSessionId })
        .catch(() => undefined);
    },

    async close(closeSession = false): Promise<void> {
      if (closeSession && alive && !stopped && canClose) {
        const signal = AbortSignal.timeout(2000);
        await Promise.race([
          raceExit(
            activeConnection.agent.request(AGENT_METHODS.session_close, {
              sessionId: externalSessionId,
            }),
          ),
          new Promise<void>((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          }),
        ]).catch(() => undefined);
      }
      await cleanup();
    },
  };
}
