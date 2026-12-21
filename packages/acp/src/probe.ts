import {
  AGENT_METHODS,
  CLIENT_METHODS,
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AnyMessage,
  type ClientConnection,
} from "@agentclientprotocol/sdk";
import {
  NOCTURNE_VERSION,
  externalAgentSessionRecipe,
  type Diagnostics,
  type ExternalAgentConfig,
  type ExternalAgentProbeResult,
  type PipeProcess,
  type Platform,
} from "@nocturne/core";
import { externalSessionEnv } from "./session-env.js";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_COMMANDS_WAIT_MS = 500;

/**
 * 探测目录清理的 rm 重试参数：Windows 上进程终止到 cwd 句柄释放之间存在
 * 几到几十毫秒的异步尾巴（实测 6–16ms），若为进程树没杀干净的孤儿句柄则更久；
 * node:fs rm 的 maxRetries/retryDelay 内部覆盖 EBUSY/EPERM/ENOTEMPTY。
 * 注意 node 的重试节奏实测（v24，Windows）不是固定间隔：
 * 第 n 次重试约在 retryDelay×(1+…+n)+100n 毫秒，全部失败的总时长还叠加
 * maxRetries+1 次尝试本身的耗时。窗口按产品权衡收敛：瞬时尾巴是毫秒级、
 * 孤儿句柄经 stdin EOF 连锁退出通常 1–2 秒，6 次重试（重试时点约
 * 0.1/0.3/0.6/1.0/1.5/2.1 秒）全部覆盖，最坏约 3 秒；更久的占用属于病态，
 * 不值得让用户在界面前多等十秒——按清理失败记诊断，
 * 残留目录由下次探测前的过期清扫兜底。
 */
const PROBE_RM_MAX_RETRIES = 6;
const PROBE_RM_RETRY_DELAY_MS = 100;

/**
 * 过期 acp-probe-* 目录的清扫阈值：早于 10 分钟未动的目录不可能是仍在进行的探测
 * （探测默认超时 10s），清扫失败一律忽略、绝不阻塞探测。
 */
const STALE_PROBE_DIR_MS = 10 * 60 * 1000;

/** best-effort 清扫 nocturneHome 下过期的 acp-probe-* 残留目录；任何失败静默忽略。 */
async function sweepStaleProbeDirs(platform: Platform, nocturneHome: string): Promise<void> {
  let entries;
  try {
    entries = await platform.fs.readdir(nocturneHome);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_PROBE_DIR_MS;
  await Promise.all(
    entries
      .filter((entry) => entry.type === "directory" && entry.name.startsWith("acp-probe-"))
      .map(async (entry) => {
        try {
          const stat = await platform.fs.lstat(entry.path);
          if (stat.type !== "directory" || stat.mtimeMs >= cutoff) return;
          await platform.fs.rm(entry.path, {
            recursive: true,
            force: true,
            maxRetries: 2,
            retryDelay: PROBE_RM_RETRY_DELAY_MS,
          });
        } catch {
          /* 过期清扫尽力而为：失败留给下一次 */
        }
      }),
  );
}

/** PATHEXT 候选：去掉空项，按不区分大小写去重；全空时回退默认值。 */
function pathExtensions(value: string | undefined): string[] {
  const seen = new Set<string>();
  const extensions = (value ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim())
    .filter((extension) => {
      const key = extension.toUpperCase();
      if (!extension || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return extensions.length > 0 ? extensions : [".COM", ".EXE", ".BAT", ".CMD"];
}

/** 探测仅握手与建立会话，绝不调用 prompt 或 authenticate。 */
export async function probeAgent(
  platform: Platform,
  config: ExternalAgentConfig,
  input: { nocturneHome: string; timeoutMs?: number | undefined; signal?: AbortSignal },
  diagnostics?: Diagnostics,
): Promise<ExternalAgentProbeResult> {
  const started = Date.now();
  const result: ExternalAgentProbeResult = { ok: false, durationMs: 0, configOptions: [] };
  let cwd: string | undefined;
  let proc: PipeProcess | undefined;
  let connection: ClientConnection | undefined;
  let abortInput: (() => void) | undefined;
  let stopped = false;
  let commandsTimer: ReturnType<typeof setTimeout> | undefined;
  const failed = Promise.withResolvers<never>();
  void failed.promise.catch(() => undefined);
  const onAbort = () => {
    failed.reject(input.signal?.reason);
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    failed.reject(
      Object.assign(new Error(`外部 agent ${config.name} 探测超时`), { code: "timeout" }),
    );
  }, input.timeoutMs ?? PROBE_TIMEOUT_MS);
  const wait = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, failed.promise]);
  try {
    input.signal?.throwIfAborted();
    // 先清扫上次遗留的过期探测目录（best-effort，不阻塞探测）；
    // 在分配本次目录之前执行，不可能误删本次目录。
    await wait(sweepStaleProbeDirs(platform, input.nocturneHome).catch(() => undefined));
    const env = externalSessionEnv(platform, config);
    const windows = process.platform === "win32";
    const envValue = (name: string) =>
      Object.entries(env ?? {}).find(([key]) => key.toUpperCase() === name)?.[1] ??
      platform.env(name);
    const hasPath = /[/\\]/.test(config.command);
    const directories = hasPath
      ? [""]
      : (envValue("PATH") ?? "").split(windows ? ";" : ":").filter(Boolean);
    // Windows 不执行无扩展名文件，只试 PATHEXT；npm 目录里的同名 sh 脚本不能抢在 .cmd 之前命中。
    const extensions =
      windows && !/\.[^/\\.]+$/.test(config.command) ? pathExtensions(envValue("PATHEXT")) : [""];
    let command: string | undefined;
    for (const directory of directories) {
      for (const extension of extensions) {
        const candidate = platform.paths.resolve(
          directory.replace(/^"|"$/g, ""),
          config.command + extension,
        );
        try {
          if ((await wait(platform.fs.stat(candidate))).type === "file") {
            command = candidate;
            break;
          }
        } catch (error) {
          input.signal?.throwIfAborted();
          if (error instanceof Error && "code" in error && error.code === "timeout") throw error;
        }
      }
      if (command !== undefined) break;
    }
    if (command === undefined)
      throw Object.assign(new Error(`PATH 中未找到外部 agent 命令 ${config.command}`), {
        code: "external_agent_not_installed",
      });
    await wait(platform.fs.mkdir(input.nocturneHome, { mode: 0o700 }));
    // 目录分配必须等待完成，避免超时后迟到的目录无人清理。
    cwd = await platform.fs.mkdtemp(platform.paths.join(input.nocturneHome, "acp-probe-"));
    await wait(Promise.resolve());
    input.signal?.throwIfAborted();
    proc = platform.process.spawnPipe(command, config.args, { cwd, envMode: "minimal", env });
    const processHandle = proc;
    void processHandle.exited().then(() => {
      if (!stopped)
        failed.reject(
          Object.assign(new Error(`外部 agent ${config.name} 探测进程退出`), {
            code: "external_agent_crashed",
          }),
        );
    });
    void (async () => {
      try {
        for await (const _chunk of processHandle.stderr) {
          /* drain */
        }
      } catch {
        /* 非协议通道 */
      }
    })();
    const iterator = processHandle.stdoutRaw[Symbol.asyncIterator]();
    const incoming = new ReadableStream<Uint8Array>({
      start(controller) {
        abortInput = () => {
          controller.error(new Error("ACP 探测连接已关闭"));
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
        processHandle.stdin.write(decoder.decode(chunk, { stream: true }));
      },
      close() {
        processHandle.stdin.end();
      },
    });
    let rawModels: ExternalAgentProbeResult["models"];
    const baseStream = ndJsonStream(outgoing, incoming);
    const tappedReadable = baseStream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          if (
            "result" in message &&
            message.result !== null &&
            typeof message.result === "object" &&
            !Array.isArray(message.result)
          ) {
            const res = message.result as Record<string, unknown>;
            if (
              res.models !== null &&
              typeof res.models === "object" &&
              !Array.isArray(res.models)
            ) {
              const m = res.models as Record<string, unknown>;
              if (Array.isArray(m.availableModels)) {
                const availableModels = m.availableModels
                  .filter(
                    (entry): entry is Record<string, unknown> =>
                      entry !== null &&
                      typeof entry === "object" &&
                      !Array.isArray(entry) &&
                      typeof (entry as Record<string, unknown>).modelId === "string",
                  )
                  .map((entry) => ({
                    modelId: entry.modelId as string,
                    ...(typeof entry.name === "string" ? { name: entry.name } : {}),
                  }));
                rawModels = {
                  ...(typeof m.currentModelId === "string"
                    ? { currentModelId: m.currentModelId }
                    : {}),
                  availableModels,
                };
              }
            }
          }
          controller.enqueue(message);
        },
      }),
    );
    const recipe = externalAgentSessionRecipe(config.managedAdapter?.recipe ?? "");
    type Commands = NonNullable<ExternalAgentProbeResult["commands"]>;
    const commandsBySession = new Map<string, Commands>();
    const commandsReceived = Promise.withResolvers<Commands>();
    let probeSessionId: string | undefined;
    connection = client()
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        if (recipe === undefined || params.update.sessionUpdate !== "available_commands_update")
          return;
        const commands = params.update.availableCommands.map(({ name, description }) => ({
          name,
          ...(typeof description === "string" ? { description } : {}),
        }));
        if (params.sessionId === probeSessionId) commandsReceived.resolve(commands);
        else if (probeSessionId === undefined) commandsBySession.set(params.sessionId, commands);
      })
      .connect({ writable: baseStream.writable, readable: tappedReadable });
    void connection.closed.then(
      () => {
        if (!stopped)
          failed.reject(
            Object.assign(new Error(`外部 agent ${config.name} 探测连接关闭`), {
              code: "external_agent_crashed",
            }),
          );
      },
      () => {
        // closed reject（连接异常关闭）：只意味着探测中断，
        // initialize/session_new 的 await 会以各自错误结算，不需要在这里处理。
      },
    );
    const initialized = await wait(
      connection.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "nocturne", version: NOCTURNE_VERSION },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    );
    if (initialized.agentInfo)
      result.agentInfo = {
        name: initialized.agentInfo.name,
        version: initialized.agentInfo.version,
        ...(initialized.agentInfo.title ? { title: initialized.agentInfo.title } : {}),
      };
    // ADR-0138 2026-12-22 修订 §1：分叉能力只看 agent 自己的声明，随模型一起缓存
    if (initialized.agentCapabilities?.sessionCapabilities?.fork != null) result.fork = true;
    result.authMethods = (initialized.authMethods ?? []).map(({ id, name, description }) => ({
      id,
      name,
      ...(description ? { description } : {}),
    }));
    const session = await wait(
      connection.agent.request(AGENT_METHODS.session_new, { cwd, mcpServers: [] }),
    );
    result.configOptions = (session.configOptions ?? []).map((option) => ({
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
    if (rawModels !== undefined) result.models = rawModels;
    if (recipe !== undefined) {
      probeSessionId = session.sessionId;
      result.commands =
        commandsBySession.get(probeSessionId) ??
        (await wait(
          Promise.race([
            commandsReceived.promise,
            new Promise<Commands>((resolve) => {
              commandsTimer = setTimeout(() => {
                resolve([]);
              }, PROBE_COMMANDS_WAIT_MS);
            }),
          ]),
        ).catch(() => []));
    }
    result.ok = true;
  } catch (error) {
    const code =
      error instanceof RequestError && error.code === -32000
        ? "external_agent_auth_required"
        : error instanceof Error && "code" in error && typeof error.code === "string"
          ? error.code
          : "external_agent_failed";
    // 认证引导（ADR-0132 §认证引导）：认证失败发生在 initialize，此时没有成功结果
    // 可读——authMethods 由对方的错误载荷携带（opencode 实测：data.authMethods[0].
    // description 是 "Run `opencode auth login` in the terminal"）。逐字引用原文，
    // 不发明我们自己的登录指引；对方没给描述时退回通用文案。
    let authHint: string | undefined;
    if (code === "external_agent_auth_required" && error instanceof RequestError) {
      const methods = (error.data as { authMethods?: { description?: unknown }[] } | undefined)
        ?.authMethods;
      authHint = methods?.find(
        (method) => typeof method.description === "string" && method.description.length > 0,
      )?.description as string | undefined;
    }
    result.error = {
      code,
      message:
        code === "external_agent_auth_required"
          ? authHint !== undefined && authHint.length > 0
            ? `外部 agent ${config.name} 需要认证。${authHint}`
            : `外部 agent ${config.name} 需要认证，请先在该命令行工具中登录后重试`
          : error instanceof Error
            ? error.message
            : String(error),
    };
  } finally {
    stopped = true;
    input.signal?.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    clearTimeout(commandsTimer);
    // 收尾任何一步抛错都不能盖掉探测结果（无论成功还是真实失败原因），
    // 也不能产生未处理的 rejection——逐步独立捕获，只有目录清理失败记一条诊断。
    try {
      await proc?.kill();
    } catch {
      /* 进程清理失败：探测结果不受影响 */
    }
    try {
      connection?.close();
    } catch {
      /* 连接关闭失败：同上 */
    }
    try {
      proc?.detachOutput();
    } catch {
      /* 输出管道分离失败：同上 */
    }
    try {
      abortInput?.();
    } catch {
      /* 输入流中止失败：同上 */
    }
    try {
      proc?.stdin.end();
    } catch {
      /* stdin 结束失败：同上 */
    }
    if (cwd !== undefined) {
      try {
        // Windows 上进程终止到 cwd 句柄释放有毫秒级异步尾巴，
        // 树没杀干净时窗口更大：EBUSY/EPERM/ENOTEMPTY 由 node:fs 内部按重试参数覆盖。
        await platform.fs.rm(cwd, {
          recursive: true,
          force: true,
          maxRetries: PROBE_RM_MAX_RETRIES,
          retryDelay: PROBE_RM_RETRY_DELAY_MS,
        });
      } catch (error) {
        diagnostics?.record("external_agent.probe_cleanup_failed", {
          agent: config.name,
          cwd,
          error: error instanceof Error ? error.message : String(error),
          // 键名不能用 code——诊断通道会把 code 当作 OAuth 授权码脱敏成 "***"
          ...((error as { code?: string } | null)?.code !== undefined
            ? { errorCode: (error as { code?: string }).code }
            : {}),
        });
      }
    }
    result.durationMs = Date.now() - started;
  }
  return result;
}
