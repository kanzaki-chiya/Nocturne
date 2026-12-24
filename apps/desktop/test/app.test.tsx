import { StrictMode, type ComponentType } from "react";
import type * as ReactModule from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RPC_PROTOCOL_VERSION } from "@nocturne/rpc/client";
import type { ViewEntry } from "@nocturne/core/protocol";

import { App, shouldBlockGlobalRefresh } from "../src/App";
import { WindowFrame } from "../src/WindowFrame";
import { SESSIONS_CACHE_KEY, writeSessionsCache } from "../src/sessions-cache";
import type { DesktopHost } from "../src/host";
import type { SessionSummary } from "../src/session-tree";
import type { BackendMessage } from "../src/types";

const entryRenderProbe = vi.hoisted(() => ({
  record: undefined as ((entry: ViewEntry) => void) | undefined,
}));

vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof ReactModule>();
  return {
    ...react,
    memo(
      component: ComponentType<{ entry: ViewEntry }>,
      compare?: Parameters<typeof react.memo>[1],
    ) {
      if (component.name !== "EntryView") return react.memo(component, compare);
      return react.memo((props: { entry: ViewEntry }) => {
        entryRenderProbe.record?.(props.entry);
        return react.createElement(component, props);
      }, compare);
    },
  };
});

interface RpcCall {
  backendId: number;
  method: string;
  params: Record<string, unknown>;
}

function replayHost(
  failRpc: readonly string[] = [],
  seedStderr?: (backendId: number, workspace: string) => string[],
  /** 命中 predicate 的请求不应答，暂存到 deferred 由测试放行（模拟晚到的响应） */
  deferRpc?: (request: { method: string; params: Record<string, unknown> }) => boolean,
  /** 命中时以 RuntimeCommandError 形态失败（-32001，data.code 为返回的错误码） */
  rpcError?: (request: {
    method: string;
    params: Record<string, unknown>;
  }) => { code: string; message: string; data?: Record<string, unknown> | undefined } | undefined,
  /** 订阅回放时追加的持久事件（默认没有；用来验证重放不提醒，ADR-0056） */
  seedReplay?: (sessionId: string) => object[],
  /** 新建会话在 subscribe 时不发假回放（更贴近真实 Core） */
  emptyNewSession = false,
  seedTurnChanges?: (sessionId: string) => object[],
  supportsHistoryBoundary = false,
  rpcResult?: (request: Omit<RpcCall, "backendId">) => { result: unknown } | undefined,
) {
  const channels = new Map<number, (message: BackendMessage) => void>();
  /** 被 deferRpc 扣下的请求：respond 把结果发回客户端，reject 模拟拒收 */
  const deferred: {
    request: { id: number; method: string };
    respond: (result: unknown) => void;
    reject: (code: string, message: string) => void;
  }[] = [];
  /** 每个后台的内存 stderr 缓冲（backend_stderr 读取；后台关闭后随之回收） */
  const stderr = new Map<number, string[]>();
  /** backend_stderr 命令的调用记录（backendId） */
  const stderrReads: number[] = [];
  const calls: RpcCall[] = [];
  const models: {
    ref: { provider: string; model: string };
    capabilities: Record<string, unknown>;
    unavailable?: { reason: string };
  }[] = [
    { ref: { provider: "test", model: "cheap" }, capabilities: {} },
    {
      ref: { provider: "test", model: "fancy" },
      capabilities: { reasoningEffort: ["low", "high"] },
    },
  ];
  const cheap = models[0]?.ref ?? { provider: "test", model: "cheap" };
  const sessions: (SessionSummary & { archivedAt?: string })[] = ["alpha", "beta", "gamma"].map(
    (id) => ({
      id,
      createdAt: "2026-10-04T00:00:00Z",
      cwd: `Z:/qa-${id}`,
      workspaceRoot: `Z:/qa-${id}`,
      model: cheap,
      mtimeMs: 100,
      firstText: `${id} 会话`,
    }),
  );
  const workspaces = new Map<number, string>();
  /** 带状态的 Shell：session.setShell 改写、session.shellInfo 返回最新值（与真实后台一致） */
  const shellState = new Map<string, { kind: string; path: string }>();
  const shellFor = (id: string | undefined) => {
    const key = id ?? "";
    return shellState.get(key) ?? { kind: "pwsh", path: "C:/tools/pwsh.exe" };
  };
  /** 持久事件 seq：订阅回放 lastSeq=4，新事件从 5 起递增 */
  let nextSeq = 5;
  const emitEvent = (backendId: number, sessionId: string | undefined, event: object) => {
    const channel = channels.get(backendId);
    channel?.({
      kind: "lines",
      lines: [
        JSON.stringify({
          jsonrpc: "2.0",
          method: "event",
          params: {
            sessionId,
            event: {
              sessionId,
              turnId: `turn-${sessionId}`,
              seq: nextSeq++,
              time: "2026-10-04T00:00:00Z",
              ...event,
            },
          },
        }),
      ],
    });
  };
  /** 外壳推一条 JSON-RPC 通知（providersChanged 等）给客户端 */
  const pushNotify = (backendId: number, method: string, params: object = {}) => {
    channels.get(backendId)?.({
      kind: "lines",
      lines: [JSON.stringify({ jsonrpc: "2.0", method, params })],
    });
  };
  /** 后台进程退出：closed 消息携带 stderr 尾部，随后缓冲回收、通道移除 */
  const close = (backendId: number, code: number | null, tail?: string[]) => {
    const channel = channels.get(backendId);
    const stderrTail = tail ?? stderr.get(backendId) ?? [];
    channels.delete(backendId);
    stderr.delete(backendId);
    workspaces.delete(backendId);
    channel?.({ kind: "closed", code, stderr: stderrTail });
  };
  /** 外壳日志缓冲（app_note 写入、shell_log 读出） */
  const shellLog: string[] = [];
  /** 通知外壳调用：notify 的参数、被撤掉的会话、任务栏闪烁次数（ADR-0056） */
  const notifications: { sessionId: string; title: string; body: string; sound: boolean }[] = [];
  const dismissed: string[] = [];
  const attention = { count: 0 };
  /** 通知被点击的模拟入口：外壳 emit("notify-activated") 的等价物 */
  let activated: ((sessionId: string) => void) | null = null;
  const host: DesktopHost & {
    calls: RpcCall[];
    sessions: typeof sessions;
    workspaces: Map<number, string>;
    providerNotify: typeof pushNotify;
    emitEvent: typeof emitEvent;
    close: typeof close;
    stderrReads: number[];
    shellLog: string[];
    deferred: typeof deferred;
    models: typeof models;
    notifications: typeof notifications;
    dismissed: string[];
    attention: typeof attention;
    activateNotification: (sessionId: string) => void;
  } = {
    calls,
    sessions,
    models,
    workspaces,
    providerNotify: pushNotify,
    emitEvent,
    close,
    stderrReads,
    shellLog,
    deferred,
    notifications,
    dismissed,
    attention,
    activateNotification: (sessionId) => activated?.(sessionId),
    createChannel: (onMessage) => onMessage,
    openUrl: async () => undefined,
    openPath: async () => undefined,
    revealItem: async () => undefined,
    detectEditors: async () => ({ vscode: false, cursor: false }),
    openInEditor: async () => undefined,
    pickFolder: async () => null,
    pickImages: async () => [],
    homeDir: async () => "C:/Users/me",
    appVersion: async () => "0.0.0-test",
    checkUpdate: async () => null,
    relaunch: async () => undefined,
    note: (line) => {
      shellLog.push(line);
    },
    notify: async (input) => {
      notifications.push(input);
      return { shown: true };
    },
    dismissNotification: async (sessionId) => {
      dismissed.push(sessionId);
    },
    requestAttention: async () => {
      attention.count += 1;
    },
    onNotificationActivated: (handler) => {
      activated = handler;
      return () => {
        activated = null;
      };
    },
    invoke: async (command, args) => {
      if (command === "node_probe") return { ok: true };
      if (command === "plain_workspace") return "Z:/plain";
      if (command === "app_note") {
        shellLog.push(String(args?.line ?? ""));
        return;
      }
      if (command === "shell_log") return [...shellLog];
      if (command === "key_diag_log") return [];
      if (command === "backend_open") {
        const channel = args?.channel;
        if (typeof channel !== "function") throw new Error("后台缺少消息通道");
        const id = Math.max(0, ...channels.keys()) + 1;
        channels.set(id, channel as (message: BackendMessage) => void);
        const workspace = String(args?.workspace ?? "");
        workspaces.set(id, workspace);
        stderr.set(
          id,
          seedStderr?.(id, workspace) ?? [`backend-${id} stderr 样例`, `cwd=${workspace}`],
        );
        return id;
      }
      if (command === "backend_close") return;
      if (command === "backend_stderr") {
        const backendId = Number(args?.backendId);
        stderrReads.push(backendId);
        const lines = stderr.get(backendId);
        if (lines === undefined)
          throw Object.assign(new Error("后台不存在或已退出"), { code: "unknown_backend" });
        return lines;
      }
      if (command !== "backend_send") throw new Error(`未处理外壳命令 ${command}`);
      const backendId = Number(args?.backendId);
      const channel = channels.get(backendId);
      if (channel === undefined) throw new Error("后台未打开");
      const request = JSON.parse(String(args?.line)) as {
        id: number;
        method: string;
        params: Record<string, unknown> & { sessionId?: string };
      };
      calls.push({ backendId, method: request.method, params: request.params });
      const id = request.params.sessionId;
      const workspace = workspaces.get(backendId) ?? "";
      let result: unknown = null;
      if (deferRpc?.({ method: request.method, params: request.params }) === true) {
        deferred.push({
          request: { id: request.id, method: request.method },
          respond: (r) => {
            channel({
              kind: "lines",
              lines: [JSON.stringify({ jsonrpc: "2.0", id: request.id, result: r })],
            });
          },
          reject: (code, message) => {
            channel({
              kind: "lines",
              lines: [
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: request.id,
                  error: {
                    code: -32001,
                    message,
                    data: { code, name: "RuntimeCommandError" },
                  },
                }),
              ],
            });
          },
        });
        return;
      }
      const rejected = rpcError?.({ method: request.method, params: request.params });
      if (rejected !== undefined) {
        channel({
          kind: "lines",
          lines: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: {
                code: -32001,
                message: rejected.message,
                data: {
                  code: rejected.code,
                  name: "RuntimeCommandError",
                  ...(rejected.data ?? {}),
                },
              },
            }),
          ],
        });
        return;
      }
      if (failRpc.includes(request.method)) {
        channel({
          kind: "lines",
          lines: [
            JSON.stringify({
              jsonrpc: "2.0",
              id: request.id,
              error: { code: "internal", message: `${request.method} 测试失败` },
            }),
          ],
        });
        return;
      }
      const reply = rpcResult?.(request);
      if (reply !== undefined) {
        channel({
          kind: "lines",
          lines: [JSON.stringify({ jsonrpc: "2.0", id: request.id, result: reply.result })],
        });
        return;
      }
      switch (request.method) {
        case "initialize":
          result = {
            protocolVersion: RPC_PROTOCOL_VERSION,
            nocturneVersion: "test",
            ...(supportsHistoryBoundary ? { sessionHistoryBoundary: true } : {}),
          };
          break;
        case "runtime.listSessions":
          result = sessions;
          break;
        case "runtime.archiveSession": {
          const target = sessions.find((session) => session.id === id);
          if (target !== undefined) target.archivedAt = "2026-10-04T12:00:00Z";
          result = null;
          break;
        }
        case "runtime.unarchiveSession": {
          const target = sessions.find((session) => session.id === id);
          if (target !== undefined) delete target.archivedAt;
          result = null;
          break;
        }
        case "runtime.listModels":
          result = models;
          break;
        case "runtime.listRecentModels":
          result = [cheap];
          break;
        case "runtime.defaultModel":
          result = cheap;
          break;
        case "runtime.listReviewerProviders":
          result = [];
          break;
        case "runtime.updateSettings":
          // 与真实服务端一致：写 settings.json 不推 providersChanged，由桌面端协调
          result = [
            { key: "reasoningEffort", effective: "low" },
            { key: "permissions.preset", effective: "smart", saved: "smart", source: "settings" },
          ];
          break;
        case "runtime.reloadConfig":
          pushNotify(backendId, "runtime.providersChanged");
          break;
        case "runtime.describeSettings":
          result = [
            { key: "reasoningEffort", effective: "low" },
            { key: "permissions.preset", effective: "default" },
          ];
          break;
        case "runtime.createSession":
          result = {
            sessionId: "draft-1",
            meta: { id: "draft-1", cwd: workspace },
            config: {
              model: request.params.model ?? cheap,
              permissionPreset: request.params.permissionPreset ?? "default",
            },
            warnings: [],
            lastSeq: 0,
          };
          break;
        case "runtime.resumeSession":
          result = {
            sessionId: id,
            meta: { id, cwd: `Z:/qa-${id}` },
            config: { model: cheap, permissionPreset: "default" },
            warnings: [],
            lastSeq: 4,
          };
          break;
        case "session.subscribe": {
          const events =
            emptyNewSession && (id === "draft-1" || id === "part")
              ? []
              : [
                  {
                    type: "message.user",
                    payload: {
                      messageId: `user-${id}`,
                      content: [{ type: "text", text: `${id} 正文` }],
                    },
                  },
                  ...(id === "alpha" || id === "beta" || id === "draft-1" || id === "sched-run-1"
                    ? [
                        { type: "turn.started", payload: { turnIndex: 1 } },
                        {
                          type: "tool.started",
                          payload: {
                            callId: `call-${id}`,
                            name: "write",
                            input: { path: `${id}.txt`, content: id },
                            subjects: [{ kind: "edit", target: `${id}.txt` }],
                            permission: { action: "ask", source: "preset" },
                          },
                        },
                        {
                          type: "permission.requested",
                          payload: {
                            requestId: `permission-${id}`,
                            callId: `call-${id}`,
                            subjects: [{ kind: "edit", target: `${id}.txt` }],
                            reason: "等待用户确认",
                            options: ["allow_once", "deny"],
                          },
                        },
                      ]
                    : []),
                  ...(id === undefined ? [] : (seedReplay?.(id) ?? [])),
                ];
          const afterSeq = Number(request.params.afterSeq ?? 0);
          events.forEach((event, index) => {
            const seq = index + 1;
            if (seq <= afterSeq) return;
            channel({
              kind: "lines",
              lines: [
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "event",
                  params: {
                    sessionId: id,
                    event: {
                      ...event,
                      sessionId: id,
                      turnId: `turn-${id}`,
                      seq,
                      time: "2026-10-04T00:00:00Z",
                    },
                  },
                }),
              ],
            });
          });
          // runtime.status 是易失事件不进回放；与真实服务端一致，在回放后以实时事件补发当前状态
          if (id === "alpha" || id === "beta") {
            channel({
              kind: "lines",
              lines: [
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "event",
                  params: {
                    sessionId: id,
                    event: {
                      type: "runtime.status",
                      sessionId: id,
                      time: "2026-10-04T00:00:00Z",
                      payload: { status: "waiting_permission" },
                    },
                  },
                }),
              ],
            });
          }
          result = { lastSeq: 4 };
          break;
        }
        case "session.state":
          result = {
            config: {
              model: cheap,
              permissionPreset: shellState.get(`preset:${id ?? ""}`)?.kind ?? "default",
            },
          };
          break;
        case "session.describeContext":
          result = {
            report: { estimatedTokens: 0, budgetTokens: 1000, totalChars: 0, sections: [] },
          };
          break;
        case "session.reasoningEffortInfo":
          result = { current: "off", effective: "off", available: ["low", "high"] };
          break;
        case "session.shellInfo": {
          const current = shellFor(id);
          result = {
            selected: current.kind,
            source: "settings",
            effective: { kind: current.kind, name: current.kind, path: current.path },
          };
          break;
        }
        case "session.listShells":
          result = [{ kind: "bash", name: "Bash", available: true, executable: "/bin/bash" }];
          break;
        case "session.visionInfo":
          result = { imageInput: true, available: true };
          break;
        case "session.resolveFiles":
          result = (request.params.paths as string[]).map((path) => ({
            input: path,
            absolutePath: "Z:/qa-gamma/" + path,
            relativePath: path,
            withinWorkspace: true,
            exists: true,
            isDirectory: false,
          }));
          break;
        case "session.fileIndex":
          result = [{ path: "src/main.ts", kind: "file" }];
          break;
        case "session.mcpServers":
          result = [];
          break;
        case "session.turnChanges":
          result = id === undefined ? [] : (seedTurnChanges?.(id) ?? []);
          break;
        case "session.submit":
          // 与真实服务端一致：先写持久 message.user 事件（视图随即出现新消息），再返回响应
          emitEvent(backendId, id, {
            type: "message.user",
            payload: {
              messageId: `u-${id}-${nextSeq}`,
              content: [{ type: "text", text: String(request.params.text ?? "") }],
            },
          });
          result = "done";
          break;
        case "session.rewindTargets":
          result = [
            {
              seq: 1,
              firstLine: `${id} 正文`,
              time: "2026-10-04T00:00:00Z",
              text: `${id} 正文`,
              hasImages: false,
              files: [
                { path: `Z:/qa-${id}/${id}.txt`, action: "restore", external: false },
                { path: `Z:/qa-${id}/${id}.log`, action: "untracked", external: false },
              ],
              untrackedCalls: 1,
              untrackedByKind: [{ kind: "shell", count: 1 }],
            },
          ];
          break;
        case "session.rewind":
          // 与真实服务端一致：先写持久 session.rewound 事件，视图随即截断该目标之后的条目
          emitEvent(backendId, id, {
            type: "session.rewound",
            payload: {
              targetSeq: Number(request.params.targetSeq),
              mode: String(request.params.mode),
              files: [],
            },
          });
          result = [];
          break;
        case "session.readAttachment":
          result = { data: "AQID", mimeType: "image/png", bytes: 3 };
          break;
        case "session.readInputHistory":
          result = [];
          break;
        // ADR-0070：待发输入快照（临时状态，订阅后单独取一次）
        case "session.pendingInputs":
          result = { items: [], paused: false };
          break;
        case "session.setShell": {
          const kind = String(request.params.kind ?? "");
          shellState.set(id ?? "", { kind, path: `C:/tools/${kind}.exe` });
          // 真实服务端：切换生效先写持久 config_changed 事件，再返回响应
          emitEvent(backendId, id, {
            type: "session.config_changed",
            payload: { shell: { kind, path: `C:/tools/${kind}.exe` } },
          });
          break;
        }
        case "session.setPermissionPreset": {
          const name = String(request.params.name ?? "default");
          shellState.set(`preset:${id ?? ""}`, { kind: name, path: "" });
          emitEvent(backendId, id, {
            type: "session.config_changed",
            payload: { permissionPreset: name },
          });
          break;
        }
        case "session.recordInputHistory":
        case "session.compact":
        case "session.respondPermission":
        case "session.interrupt":
        case "session.setModel":
        case "session.setReasoningEffort":
        case "provider.setProviderEnabled":
        case "provider.setModelsEnabled":
          break;
        case "schedule.list":
          result = {
            tasks: [
              {
                id: "daily",
                name: "每日提交汇总",
                prompt: "汇总今日提交",
                workspace: "Z:/plain",
                schedule: { type: "daily", time: "09:00" },
                enabled: true,
                maxDurationMinutes: 60,
                createdAt: "2026-10-01T00:00:00.000Z",
                nextRunAt: "2026-10-26T01:00:00.000Z",
                running: false,
                stats: { last7Days: { runs: 1, skipped: 0 } },
              },
            ],
            scheduler: { running: true },
            warnings: [],
          };
          break;
        case "workspace.branches": {
          const targetWs = String(request.params.workspace ?? "");
          if (targetWs === "" || targetWs === "Z:/plain") {
            result = { current: null, branches: [], busy: false, defaultBranch: null };
          } else {
            result = {
              current: "main",
              branches: [
                { name: "main" },
                { name: "fix/style" },
                { name: "feat/auth", worktree: "Z:/other/auth" },
              ],
              busy: true,
              defaultBranch: "main",
            };
          }
          break;
        }
        case "schedule.runNow":
          sessions.push({
            id: "sched-run-1",
            createdAt: "2026-10-04T00:00:00Z",
            cwd: "Z:/plain",
            workspaceRoot: "Z:/plain",
            model: cheap,
            mtimeMs: 4_000,
            firstText: "sched-run-1 会话",
          });
          result = { started: true, sessionId: "sched-run-1" };
          break;
        case "schedule.history":
          result = [
            {
              id: "h-del",
              taskId: "daily",
              scheduledAt: "2026-10-24T01:00:00.000Z",
              trigger: "schedule",
              result: "done",
              sessionId: "deleted-sess",
              durationMs: 60_000,
            },
          ];
          break;
        case "session.unsubscribe":
        case "session.close":
          break;
        default:
          throw new Error(`未处理 RPC 方法 ${request.method}`);
      }
      channel({
        kind: "lines",
        lines: [JSON.stringify({ jsonrpc: "2.0", id: request.id, result })],
      });
    },
  };
  return host;
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  entryRenderProbe.record = undefined;
  cleanup();
  vi.unstubAllGlobals();
});

const cachePaths = { sessionsDir: "Z:/isolated/sessions", plainWorkspace: "Z:/plain" };

it("Artifacts 连续收到 200 个 artifact_changed 时最多读两轮、并发为一并显示最后的标题", async () => {
  const projects = "runtime.listPageProjects";
  const pages = "runtime.listPages";
  const host = replayHost([], undefined, ({ method }) => method === projects || method === pages);
  render(<App host={host} />);
  await screen.findByRole("button", { name: /^alpha 会话/ });
  fireEvent.click(screen.getByRole("button", { name: /^Artifacts/ }));
  const reply = async (method: string, title = "") => {
    await waitFor(() => expect(host.deferred[0]?.request.method).toBe(method));
    const id = "art_200";
    const ref = `open-artifact://artifact/${id}`;
    const item = {
      kind: "artifact",
      ref,
      originKey: ref,
      origin: { sessionId: "alpha", page: id },
      artifact: { id, type: "page", url: ref },
      sessionId: "alpha",
      sessionTitle: "会话",
      page: id,
      projectKey: "alpha",
      updatedAt: "2026-10-01T00:00:00Z",
      title,
    };
    await act(async () =>
      host.deferred
        .shift()
        ?.respond(method === projects ? { projects: [] } : { projectKey: "", items: [item] }),
    );
  };
  await reply(projects);
  await reply(pages, "初稿");
  await screen.findByText("初稿");
  const backend = host.calls.find((call) => call.method === projects)?.backendId;
  if (backend === undefined) throw Error("未打开作品列表");
  const start = host.calls.length;
  let peak = 0;
  for (let i = 1; i <= 200; i++) {
    const id = `art_${i}`;
    await act(async () =>
      host.providerNotify(backend, "openArtifact.event", {
        kind: "artifact_changed",
        id,
        change: "updated",
        sessionId: null,
        artifactType: "page",
        url: `open-artifact://artifact/${id}`,
        title: `标题 ${i}`,
      }),
    );
    peak = Math.max(peak, host.deferred.length);
  }
  const count = (method: string) =>
    host.calls.slice(start).filter((c) => c.method === method).length;
  expect.soft(count(projects)).toBeLessThanOrEqual(2);
  expect(peak).toBe(1);
  await reply(projects);
  // 第一轮项目扫描返回后已过时，不应再发出配套的列表读取。
  await reply(projects);
  await reply(pages, "标题 200");
  await screen.findByText("标题 200");
  expect(count(projects)).toBeLessThanOrEqual(2);
  expect(count(pages)).toBeLessThanOrEqual(2);
  expect(host.deferred).toHaveLength(0);
});

it("列表连续刷新期间逐件改名，删除只关闭对应的作品标签", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByText("alpha 会话"));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  const backend = resumeCalls(host, "alpha")[0]?.backendId;
  if (backend === undefined) throw Error("未打开会话");
  const notify = (event: object) => host.providerNotify(backend, "openArtifact.event", event);
  const tab = (title: string) =>
    screen.queryAllByRole("tab", { hidden: true }).find((el) => el.title === title);
  for (const id of ["a", "b"]) {
    const url = `open-artifact://artifact/${id}`;
    await act(async () =>
      notify({
        kind: "open",
        sessionId: "alpha",
        ticket: {
          id,
          url,
          title: `原名 ${id}`,
          type: "page",
          allowedOrigins: [],
          viewUrl: "",
          embedUrl: "",
        },
      }),
    );
    await waitFor(() => expect(tab(`原名 ${id}`)).toBeDefined());
  }
  fireEvent.click(screen.getByRole("button", { name: /^Artifacts/ }));
  const change = (id: string, action: "updated" | "removed") =>
    notify({
      kind: "artifact_changed",
      sessionId: null,
      id,
      url: `open-artifact://artifact/${id}`,
      title: `新名 ${id}`,
      artifactType: "page",
      change: action,
    });
  await act(async () => {
    change("a", "updated");
    change("b", "updated");
  });
  expect(tab("新名 a")).toBeDefined();
  expect(tab("新名 b")).toBeDefined();
  await act(async () => change("a", "removed"));
  expect(tab("新名 a")).toBeUndefined();
  expect(tab("新名 b")).toBeDefined();
});

it("缓存首帧即显示；只有缓存时不迁移项目或刷新通知，真实列表整体替换并保留同行 DOM", async () => {
  const host = replayHost([], undefined, (request) => request.method === "runtime.listSessions");
  const cachedHost = { ...host, sessionPaths: cachePaths };
  const first = host.sessions[0];
  if (first === undefined) throw new Error("缺少测试会话");
  const ghost = { ...first, id: "deleted", firstText: "已删除的会话" };
  writeSessionsCache(() => localStorage, cachedHost, [...host.sessions, ghost]);
  localStorage.setItem("nocturne.desktop.prefs.v1", JSON.stringify({ projectSort: "activity" }));
  render(<App host={cachedHost} />);
  const alpha = screen.getByRole("button", { name: /^alpha 会话/ });
  expect(screen.getByRole("button", { name: /^已删除的会话/ })).toBeTruthy();
  await waitFor(() => expect(host.deferred).toHaveLength(1));
  expect(storedPrefs().projectOrder).toBeUndefined();
  expect(storedPrefs().projectSort).toBe("activity");
  const globalSettingsReads = () =>
    host.calls.filter(
      (c) => c.method === "runtime.describeSettings" && c.params.workspaceRoot === undefined,
    );
  // 连上后台必须立即首读主题；只有缓存时不能再发起通知设置刷新。
  expect(globalSettingsReads()).toHaveLength(1);
  await act(async () => host.deferred[0]?.respond(host.sessions));
  await waitFor(() => expect(screen.queryByRole("button", { name: /^已删除的会话/ })).toBeNull());
  expect(screen.getByRole("button", { name: /^alpha 会话/ })).toBe(alpha);
  await waitFor(() => expect(storedPrefs().projectOrder).toHaveLength(3));
  // 真实列表接管后才允许第二次全局读取，刷新通知设置。
  await waitFor(() => expect(globalSettingsReads()).toHaveLength(2));
  expect(readCachedIds()).toEqual(["alpha", "beta", "gamma"]);
});

it.each(["对话", "项目内", "项目最近活动"])(
  "%s：缓存首帧按 lastUserMs 而非相反的 mtimeMs 排序，真实列表接管后 sameNodes 与 sameOrder 不变",
  async (section) => {
    const host = replayHost([], undefined, (request) => request.method === "runtime.listSessions");
    host.sessions = host.sessions.map((session, index) => ({
      ...session,
      cwd: section === "对话" ? "Z:/plain" : section === "项目内" ? "Z:/qa-alpha" : session.cwd,
      mtimeMs: (index + 1) * 100,
      lastUserMs: (3 - index) * 100,
    }));
    const cachedHost = { ...host, sessionPaths: cachePaths };
    writeSessionsCache(() => localStorage, cachedHost, host.sessions);
    localStorage.setItem(
      "nocturne.desktop.prefs.v1",
      JSON.stringify({ projectSort: "activity", projectOrder: [] }),
    );
    render(<App host={cachedHost} />);
    const rows = () => [...document.querySelectorAll(".side .irow")];
    const order = () => rows().map((row) => row.querySelector(".t")?.textContent);
    const firstNodes = rows();
    const firstOrder = order();
    expect(firstOrder).toEqual(["alpha 会话", "beta 会话", "gamma 会话"]);
    await waitFor(() => expect(host.deferred).toHaveLength(1));
    await act(async () => host.deferred[0]?.respond([...host.sessions]));
    const sameNodes = rows().every((node, index) => node === firstNodes[index]);
    const sameOrder = JSON.stringify(order()) === JSON.stringify(firstOrder);
    expect(rows()).toHaveLength(firstNodes.length);
    expect(sameNodes).toBe(true);
    expect(sameOrder).toBe(true);
  },
);

function readCachedIds(): string[] {
  const cached = JSON.parse(localStorage.getItem(SESSIONS_CACHE_KEY) ?? "{}") as {
    sessions: { id: string }[];
  };
  return cached.sessions.map((s) => s.id);
}

it("后台未就绪时保留最后一次缓存点击，连上并取得真实列表后自动打开", async () => {
  const host = replayHost();
  let releaseProbe: (value: unknown) => void = () => undefined;
  const probe = new Promise<unknown>((resolve) => {
    releaseProbe = resolve;
  });
  const invoke = host.invoke;
  host.invoke = (command, args) => (command === "node_probe" ? probe : invoke(command, args));
  const cachedHost = { ...host, sessionPaths: cachePaths };
  writeSessionsCache(
    () => localStorage,
    cachedHost,
    host.sessions.map((s) => ({ ...s, locked: true, openHere: true })),
  );
  render(
    <StrictMode>
      <App host={cachedHost} />
    </StrictMode>,
  );
  fireEvent.click(screen.getByRole("button", { name: /^alpha 会话/ }));
  fireEvent.click(screen.getByRole("button", { name: /^beta 会话/ }));
  expect(host.calls).toHaveLength(0);
  expect(screen.queryByText(/打开会话失败|普通对话工作区尚未就绪/)).toBeNull();
  expect(document.querySelector(".side .session-mark")).toBeNull();
  await act(async () => releaseProbe({ ok: true }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("beta 正文");
  expect(resumeCalls(host, "alpha")).toHaveLength(0);
  expect(resumeCalls(host, "beta")).toHaveLength(1);
});

it("缓存中已删除的会话点击后沿用会话不存在错误，真实列表中移除该行", async () => {
  const host = replayHost(
    [],
    undefined,
    (r) => r.method === "runtime.listSessions",
    (r) =>
      r.method === "runtime.resumeSession"
        ? { code: "session_not_found", message: "会话不存在" }
        : undefined,
  );
  const cachedHost = { ...host, sessionPaths: cachePaths };
  const first = host.sessions[0];
  if (first === undefined) throw new Error("缺少测试会话");
  writeSessionsCache(() => localStorage, cachedHost, [
    { ...first, id: "gone", firstText: "gone 会话" },
  ]);
  render(<App host={cachedHost} />);
  fireEvent.click(screen.getByRole("button", { name: /^gone 会话/ }));
  await waitFor(() => expect(host.deferred).toHaveLength(1));
  await act(async () => host.deferred[0]?.respond(host.sessions));
  await screen.findByText("会话不存在");
  expect(screen.queryByRole("button", { name: /^gone 会话/ })).toBeNull();
});

async function reopenCachedGamma(rejectBoundary = false) {
  let held = false;
  let boundaryRejected = false;
  const host = replayHost(
    [],
    undefined,
    ({ method, params }) =>
      held &&
      params.sessionId === "gamma" &&
      (method === "runtime.resumeSession" ||
        (rejectBoundary && boundaryRejected && method === "session.subscribe")),
    ({ method, params }) => {
      if (
        rejectBoundary &&
        held &&
        method === "session.subscribe" &&
        params.sessionId === "gamma" &&
        params.boundary !== undefined
      ) {
        boundaryRejected = true;
        return { code: "session_history_mismatch", message: "边界变化" };
      }
      return undefined;
    },
    (id) =>
      id === "gamma"
        ? [
            {
              type: "tool.started",
              payload: {
                callId: "artifact",
                name: "Artifact",
                input: { action: "publish" },
                subjects: [],
                permission: { action: "allow", source: "preset" },
              },
            },
            {
              type: "tool.completed",
              payload: {
                callId: "artifact",
                name: "Artifact",
                status: "ok",
                modelContent: "",
                artifact: {
                  url: "open-artifact://artifact/fixture-design",
                  id: "fixture-design",
                  title: "设计夹具",
                  type: "design",
                },
              },
            },
            {
              type: "message.assistant",
              payload: {
                messageId: "assistant-gamma",
                content: [{ type: "text", text: "查看 `fixture.txt`" }],
                model: { provider: "test", model: "cheap" },
                toolCalls: [],
                finishReason: "stop",
              },
            },
          ]
        : [],
    false,
    (id) =>
      id === "gamma"
        ? [
            {
              seq: 1,
              files: [
                {
                  path: "Z:/qa-gamma/fixture.txt",
                  status: "modified",
                  added: 1,
                  removed: 0,
                  restorable: true,
                },
              ],
              untrackedCalls: 0,
            },
          ]
        : [],
    true,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByText("gamma 会话"));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("gamma 正文");
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "切换权限预设" }).textContent).toBe("default"),
  );
  const editor = () => screen.getByPlaceholderText<HTMLTextAreaElement>("输入消息");
  await screen.findByRole("button", { name: /设计夹具/ });
  await screen.findByRole("region", { name: "本轮文件更改 1" });
  await waitFor(() => expect(document.querySelector(".file-ref-link")).not.toBeNull());
  await waitFor(() =>
    expect(document.querySelector(".mainpane .head")?.textContent).toContain("main"),
  );
  fireEvent.change(editor(), { target: { value: "上次的草稿" } });
  fireEvent.click(screen.getByText("alpha 会话"));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  await waitFor(() =>
    expect(host.calls).toContainEqual(
      expect.objectContaining({
        method: "session.close",
        params: expect.objectContaining({ sessionId: "gamma" }),
      }),
    ),
  );
  held = true;
  fireEvent.click(screen.getByText("gamma 会话"));
  await waitFor(() => expect(host.deferred).toHaveLength(1));
  const release = async () => {
    if (!rejectBoundary) held = false;
    await act(async () =>
      host.deferred[0]?.respond({
        sessionId: "gamma",
        meta: { id: "gamma", cwd: "Z:/qa-gamma" },
        warnings: [],
        lastSeq: 1,
      }),
    );
  };
  return {
    host,
    editor,
    release,
    unhold: () => {
      held = false;
    },
  };
}

it("续接前的输入框保留上次的草稿，并在组合输入期间原位续接", async () => {
  const { host, editor, release } = await reopenCachedGamma();
  expect(
    within(screen.getByRole("region", { name: "会话消息" })).getByText("gamma 正文"),
  ).toBeTruthy();
  const textarea = editor();
  expect(textarea.value).toBe("上次的草稿");
  const model = screen.getByRole("button", { name: "切换模型" });
  const changes = screen.getByRole("region", { name: "本轮文件更改 1" });
  expect(document.querySelector(".mainpane .head")?.textContent).toContain("main");
  expect(document.querySelector(".file-ref-link")).not.toBeNull();
  expect(screen.getByRole("button", { name: /设计夹具/ })).toBeTruthy();
  expect(screen.queryByText("请在桌面端打开")).toBeNull();
  expect(screen.getByRole("button", { name: "切换权限预设" }).textContent).toBe("default");
  expect(screen.getByRole("button", { name: "切换思考档位" }).textContent).toBe("off");
  expect(screen.getByRole("button", { name: /上下文用量/ })).toBeTruthy();
  const before = host.calls.length;
  for (const control of [
    model,
    within(changes).getByRole("button", { name: /撤销/ }),
    screen.getByRole("button", { name: "重发" }),
  ]) {
    expect(control.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(control);
  }
  expect(host.calls).toHaveLength(before);
  expect(screen.queryByRole("menu")).toBeNull();
  textarea.focus();
  fireEvent.compositionStart(textarea);
  fireEvent.change(textarea, { target: { value: "正在输入中文" } });
  textarea.setSelectionRange(1, 3);
  await release();
  expect(screen.getByRole("region", { name: "本轮文件更改 1" })).toBe(changes);
  expect(model.getAttribute("aria-disabled")).toBeNull();
  expect(editor()).toBe(textarea);
  expect(document.activeElement).toBe(textarea);
  expect([textarea.value, textarea.selectionStart, textarea.selectionEnd]).toEqual([
    "正在输入中文",
    1,
    3,
  ]);
  fireEvent.compositionEnd(textarea);
});

const externalModels = [
  { id: "gemini-fixture", name: "Gemini Fixture" },
  { id: "claude-fixture", name: "Claude Fixture" },
];
const externalGroups = [
  { recipe: "antigravity", displayName: "Antigravity", models: externalModels },
];

async function openExternalGamma(recipe: "antigravity" | "pi" = "antigravity") {
  let model = "gemini-fixture";
  let holdResume = false;
  let holdGroups = false;
  const agent = { recipe };
  const groups =
    recipe === "pi" ? [{ recipe, displayName: "Pi", models: externalModels }] : externalGroups;
  const config = () => ({
    model: { provider: agent.recipe, model },
    permissionPreset: recipe === "pi" ? "default" : "auto-edit",
    reasoningEffort: "medium",
  });
  const opened = () => ({
    sessionId: "gamma",
    meta: { id: "gamma", cwd: "Z:/qa-gamma", agent },
    config: config(),
    warnings: [],
    lastSeq: 2,
  });
  const host = replayHost(
    [],
    undefined,
    ({ method, params }) =>
      (holdResume && method === "runtime.resumeSession" && params.sessionId === "gamma") ||
      (holdGroups && method === "agents.listSessionModels"),
    undefined,
    (id) =>
      id === "gamma"
        ? [
            {
              type: "session.created",
              payload: {
                ...config(),
                agent,
                cwd: "Z:/qa-gamma",
                workspaceRoot: "Z:/qa-gamma",
                formatVersion: 1,
                nocturneVersion: "test",
              },
            },
          ]
        : [],
    false,
    undefined,
    true,
    ({ method, params }) => {
      if (method === "agents.listSessionModels") return { result: groups };
      if (params.sessionId !== "gamma") return undefined;
      if (method === "runtime.resumeSession") return { result: opened() };
      if (method === "session.state") return { result: { config: config() } };
      if (method === "session.reasoningEffortInfo") {
        return { result: { current: "high", effective: "high", available: ["medium", "high"] } };
      }
      if (method === "session.readExternalQuota") {
        return {
          result: {
            groups: [
              {
                name: "其他模型",
                models: ["Other Model"],
                windows: [{ label: "每周", remainingPercent: 75 }],
              },
              {
                name: "当前模型",
                models: externalModels.map(({ name }) => name),
                windows: [{ label: "每周", remainingPercent: 25 }],
              },
            ],
          },
        };
      }
      return undefined;
    },
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByText("gamma 会话"));
  const button = (name: string) => screen.getByRole("button", { name });
  const modelButton = () => button("切换模型");
  const controls = () => ({
    model: modelButton().querySelector(".t")?.textContent,
    icon: modelButton().querySelector(".brand-icon svg path")?.getAttribute("d"),
    effort: screen.queryByRole("button", { name: "切换思考档位" })?.textContent,
    preset: screen.queryByRole("button", { name: "切换权限预设" })?.textContent,
  });
  await waitFor(() =>
    expect(controls()).toMatchObject({
      model: "Gemini Fixture",
      effort: "high",
      preset: recipe === "pi" ? undefined : "auto-edit",
    }),
  );
  async function reopen() {
    const calls = host.calls.length;
    fireEvent.click(screen.getByText("alpha 会话"));
    await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
    await waitFor(() =>
      expect(host.calls.slice(calls)).toContainEqual(
        expect.objectContaining({ method: "session.close", params: { sessionId: "gamma" } }),
      ),
    );
    holdResume = true;
    holdGroups = true;
    fireEvent.click(screen.getByText("gamma 会话"));
    await waitFor(() => expect(host.deferred).toHaveLength(1));
  }
  return {
    button,
    modelButton,
    controls,
    reopen,
    setModel: (id: string) => {
      const backendId = host.calls.find(({ method }) => method === "session.state")?.backendId;
      if (backendId === undefined) throw new Error("夹具会话尚未打开");
      model = id;
      host.emitEvent(backendId, "gamma", { type: "session.config_changed", payload: config() });
    },
    releaseResume: async () => {
      holdResume = false;
      await act(async () => host.deferred[0]?.respond(opened()));
      await waitFor(() =>
        expect(host.deferred[1]?.request.method).toBe("agents.listSessionModels"),
      );
    },
    releaseGroups: async (latest = groups) => {
      holdGroups = false;
      await act(async () => host.deferred[1]?.respond(latest));
    },
  };
}

it("外部会话在等待续接和模型清单时保留控件，并按当前模型名称排序额度", async () => {
  const f = await openExternalGamma();
  const before = f.controls();
  expect(before.icon).toBeTruthy();
  await f.reopen();
  expect(f.modelButton().getAttribute("aria-disabled")).toBe("true");
  expect.soft(f.controls()).toEqual(before);
  await f.releaseResume();
  expect(f.modelButton().getAttribute("aria-disabled")).toBeNull();
  expect.soft(f.controls()).toEqual(before);
  fireEvent.click(screen.getByRole("button", { name: /上下文用量/ }));
  const quota = within(screen.getByRole("dialog", { name: "上下文用量" }));
  await quota.findByRole("region", { name: "当前模型" });
  expect.soft(quota.getAllByRole("region")[0]?.getAttribute("aria-label")).toBe("当前模型");
  const latestGroups = externalGroups.map((group) => ({
    ...group,
    models: [
      ...group.models.filter(({ id }) => id !== "claude-fixture"),
      { id: "new-model", name: "New Model" },
    ],
  }));
  await f.releaseGroups(latestGroups);
  expect(f.controls()).toEqual(before);
  fireEvent.click(screen.getByRole("button", { name: /上下文用量/ }));
  fireEvent.click(f.modelButton());
  expect(screen.getByRole("menuitemradio", { name: /New Model/ })).toBeTruthy();
  expect(screen.queryByRole("menuitemradio", { name: /Claude Fixture/ })).toBeNull();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  fireEvent.click(f.button("切换权限预设"));
  expect(screen.getAllByRole("menuitemradio")).toEqual(
    ["read-only", "default", "auto-edit", "bypass"].map((name) =>
      screen.getByRole("menuitemradio", { name: new RegExp(name) }),
    ),
  );
});

it("外部会话换模型后切回显示新模型，清单移除该模型时恢复原有显示规则", async () => {
  const f = await openExternalGamma();
  act(() => f.setModel("claude-fixture"));
  await waitFor(() => expect(f.controls().model).toBe("Claude Fixture"));
  const changed = f.controls();
  await f.reopen();
  expect.soft(f.controls()).toEqual(changed);
  await f.releaseResume();
  expect.soft(f.controls()).toEqual(changed);
  await f.releaseGroups([{ recipe: "antigravity", displayName: "Antigravity", models: [] }]);
  expect(f.controls().model).toBe("claude-fixture");
});

it("Pi 已建会话及续接期间始终隐藏权限预设并保留思考档位", async () => {
  const f = await openExternalGamma("pi");
  const check = () => {
    expect(screen.queryByRole("button", { name: "切换权限预设" })).toBeNull();
    expect(f.button("切换思考档位").textContent).toBe("high");
  };
  check();
  await f.reopen();
  check();
  await f.releaseResume();
  check();
  await f.releaseGroups();
  check();
});

it("缓存续接前可打开作品卡，并立即显示待提交消息", async () => {
  const { host, editor, release } = await reopenCachedGamma();
  const card = screen.getByRole("button", { name: /设计夹具/ });
  fireEvent.click(card);
  expect(card.classList.contains("is-active")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(editor().value).toBe("");
  const stream = screen.getByRole("region", { name: "会话消息" });
  expect(within(stream).getByText("上次的草稿")).toBeTruthy();
  expect(host.calls.filter(({ method }) => method === "session.submit")).toHaveLength(0);
  await release();
  await waitFor(() =>
    expect(host.calls.filter(({ method }) => method === "session.submit")).toMatchObject([
      { params: { sessionId: "gamma", text: "上次的草稿" } },
    ]),
  );
  expect(within(stream).getAllByText("上次的草稿")).toHaveLength(1);
});

it("续接失败撤下本地消息，重试还原原会话的文字与附件", async () => {
  using _objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-draft");
  using _revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const { host, editor, unhold } = await reopenCachedGamma();
  host.pickImages = async () => [{ name: "恢复附件.png", data: new Uint8Array([1]) }];
  fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
  await screen.findByRole("button", { name: "移除 恢复附件.png" });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  expect(editor().value).toBe("");
  await act(async () => host.deferred[0]?.reject("io", "续接失败夹具"));
  expect(await screen.findByText("续接失败夹具")).toBeTruthy();
  expect(screen.queryByText("上次的草稿")).toBeNull();
  expect(host.calls.filter(({ method }) => method === "session.submit")).toHaveLength(0);
  unhold();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(editor().value).toBe("上次的草稿"));
  expect(screen.getByRole("button", { name: "移除 恢复附件.png" })).toBeTruthy();
  expect(screen.getByText("发送失败：续接失败夹具")).toBeTruthy();
});

it("续接边界失配时清掉历史改动和文件引用，保留已编辑的输入框", async () => {
  const { host, editor, release } = await reopenCachedGamma(true);
  const textarea = editor();
  fireEvent.change(textarea, { target: { value: "边界失配前输入" } });
  expect(document.querySelector(".file-ref-link")).not.toBeNull();
  expect(screen.getByRole("region", { name: "本轮文件更改 1" })).toBeTruthy();
  await release();
  await waitFor(() => expect(host.deferred).toHaveLength(2));
  expect(screen.queryByRole("region", { name: "本轮文件更改 1" })).toBeNull();
  expect(document.querySelector(".file-ref-link")).toBeNull();
  expect(editor()).toBe(textarea);
  expect(textarea.value).toBe("边界失配前输入");
  await act(async () => host.deferred[1]?.respond({ lastSeq: 0 }));
  expect(editor()).toBe(textarea);
  expect(textarea.value).toBe("边界失配前输入");
});

it("缓存期间打开项目等真实列表判断是否已存在，不提前写项目或误移已有项目", async () => {
  const host = replayHost([], undefined, (request) => request.method === "runtime.listSessions");
  host.pickFolder = async () => "Z:/qa-alpha";
  const cachedHost = { ...host, sessionPaths: cachePaths };
  writeSessionsCache(() => localStorage, cachedHost, host.sessions);
  const order = ["z:\\qa-beta", "z:\\qa-alpha", "z:\\qa-gamma"];
  const initialPrefs = JSON.stringify({ projectOrder: order });
  localStorage.setItem("nocturne.desktop.prefs.v1", initialPrefs);
  render(<App host={cachedHost} />);
  await waitFor(() => expect(host.deferred).toHaveLength(1));
  fireEvent.click(screen.getByTitle("打开项目…"));
  await waitFor(() => expect(host.deferred).toHaveLength(2));
  expect(storedPrefs().projects).toEqual([]);
  expect(storedPrefs().projectOrder).toEqual(order);
  await act(async () => {
    for (const request of host.deferred) request.respond(host.sessions);
  });
  await waitFor(() => expect(storedPrefs().projects).toEqual(["Z:/qa-alpha"]));
  expect(storedPrefs().projectOrder).toEqual(order);
});

it.each(["broken", "wrong-scope", "wrong-version"])("%s 缓存首帧忽略，无缓存行为不变", (kind) => {
  const host = replayHost();
  host.invoke = () => new Promise(() => undefined);
  const cachedHost = { ...host, sessionPaths: cachePaths };
  localStorage.setItem(
    SESSIONS_CACHE_KEY,
    kind === "broken"
      ? "{broken"
      : JSON.stringify({
          version: kind === "wrong-version" ? 2 : 1,
          sessionsDir: "Z:/other/sessions",
          sessions: host.sessions,
        }),
  );
  render(<App host={cachedHost} />);
  expect(screen.queryByRole("button", { name: /^alpha 会话/ })).toBeNull();
  expect(document.querySelector(".side")).toBeNull();
  expect(host.shellLog).toContain("[sessions-cache] 忽略不可用的会话列表缓存");
});

it("反复切换待确认会话时只显示当前消息流和当前权限卡片，不残留旧会话", async () => {
  render(<App host={replayHost()} />);
  for (const id of ["alpha", "beta", "alpha", "beta"]) {
    fireEvent.click(
      await screen.findByRole("button", { name: new RegExp(`^${id} (?:会话|正文)`) }),
    );
    await waitFor(() => {
      const stream = screen.getByRole("region", { name: "会话消息" });
      expect(within(stream).getByText(`${id} 正文`)).toBeTruthy();
      const other = id === "alpha" ? "beta" : "alpha";
      expect(within(stream).queryByText(`${other} 正文`)).toBeNull();
      const cards = screen.getAllByRole("region", { name: "权限确认" });
      expect(cards).toHaveLength(1);
      const card = cards[0];
      if (card === undefined) throw new Error("缺少当前会话权限卡片");
      expect(within(card).getByText(`${id}.txt`)).toBeTruthy();
    });
  }
});

it("用户消息操作：复制、编辑并重发（仅对话）、重发与忙时置灰（U-01）", async () => {
  const host = replayHost();
  render(<App host={host} />);
  const clipboard = { writeText: vi.fn(async (_text: string) => undefined) };
  Object.defineProperty(window.navigator, "clipboard", {
    value: clipboard,
    configurable: true,
  });
  // 空闲会话 gamma：复制随时可用
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const stream = () => screen.getByRole("region", { name: "会话消息" });
  await screen.findByRole("region", { name: "会话消息" });
  await within(stream()).findByText("gamma 正文");
  fireEvent.click(within(stream()).getByRole("button", { name: "复制" }));
  await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith("gamma 正文"));

  // 编辑并重发：编辑框带原文、撤回信息取自 rewindTargets，0 轮不显示「将撤回」，选「仅对话」→ mode=conversation
  fireEvent.click(screen.getByRole("button", { name: "编辑并重发" }));
  const box = await screen.findByLabelText<HTMLTextAreaElement>("编辑消息");
  expect(box.value).toBe("gamma 正文");
  await screen.findByText(/将还原 1 个文件：gamma\.txt/);
  expect(screen.queryByText(/将撤回/)).toBeNull();
  expect(screen.getByText(/命令 1 次的改动不还原/)).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "仅对话" }));
  fireEvent.change(box, { target: { value: "改写后的正文" } });
  const editBox = box.closest(".u-edit") as HTMLElement;
  fireEvent.click(within(editBox).getByRole("button", { name: "发送" }));
  await waitFor(() =>
    expect(host.calls.some((call) => call.method === "session.submit")).toBe(true),
  );
  expect(host.calls.find((call) => call.method === "session.rewind")?.params).toMatchObject({
    targetSeq: 1,
    mode: "conversation",
  });
  expect(host.calls.find((call) => call.method === "session.submit")?.params).toMatchObject({
    text: "改写后的正文",
    attachments: [],
  });

  // 重发：在重发后出现的新消息上点「重发」→ 默认「对话和文件」回退该消息
  fireEvent.click(await screen.findByRole("button", { name: "重发" }));
  await waitFor(() =>
    expect(
      host.calls.some((call) => call.method === "session.rewind" && call.params.mode === "both"),
    ).toBe(true),
  );
  const rewoundSeq = host.calls.find(
    (call) => call.method === "session.rewind" && call.params.mode === "both",
  )?.params.targetSeq;
  expect(rewoundSeq).not.toBe(1); // 新消息在重写事件之后的 seq
  expect(
    host.calls.filter((call) => call.method === "session.submit").map((c) => c.params.text),
  ).toEqual(["改写后的正文", "改写后的正文"]);

  // 忙时（等待确认的 alpha）：编辑并重发/重发置灰并提示，复制仍可用
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
      ),
    ).toBe(true),
  );
  await within(stream()).findByText("alpha 正文");
  for (const name of ["编辑并重发", "重发"]) {
    const button = screen.getByRole("button", { name }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("请先等待或按 Esc 中断");
  }
  expect((screen.getByRole("button", { name: "复制" }) as HTMLButtonElement).disabled).toBe(false);
});

it("外部会话隐藏回退、分叉和编辑重发，并复用工具行与确认卡片的标签", async () => {
  const agent = { recipe: "antigravity" };
  const nativeEdit = {
    toolCallId: "native-edit",
    name: "edit_file",
    kind: "edit",
    title: "File notes.txt",
    locations: [{ path: "Z:/qa-gamma/notes.txt" }],
    rawInput: { Path: "Z:/qa-gamma/notes.txt", Target: "old", Replacement: "new" },
  };
  const steps = { steps: [{ title: "检查文件", status: "done" }] };
  const update = (sessionUpdate: string, fields: object) => ({
    type: "external.update",
    payload: { recipe: agent.recipe, update: { sessionUpdate, ...fields } },
  });
  const host = replayHost(
    [],
    undefined,
    undefined,
    undefined,
    (id) =>
      id !== "gamma"
        ? []
        : [
            {
              type: "session.created",
              payload: {
                formatVersion: 1,
                nocturneVersion: "0.72.0",
                cwd: "Z:/qa-gamma",
                workspaceRoot: "Z:/qa-gamma",
                model: { provider: "antigravity", model: "fake" },
                permissionPreset: "default",
                agent,
              },
            },
            { type: "turn.started", payload: { turnIndex: 1 } },
            update("tool_call", { ...nativeEdit, status: "in_progress" }),
            update("tool_call_update", {
              toolCallId: nativeEdit.toolCallId,
              status: "completed",
              content: [
                {
                  type: "diff",
                  path: "/Z:/qa-gamma/notes.txt",
                  oldText: "old\n",
                  newText: "new\n",
                },
              ],
            }),
            update("tool_call", {
              toolCallId: "read",
              name: "read_file",
              kind: "read",
              title: "File readme.txt",
              locations: [{ path: "Z:/qa-gamma/readme.txt" }],
              status: "completed",
            }),
            update("tool_call", {
              toolCallId: "shell",
              name: "run_command",
              kind: "execute",
              title: "Run command",
              rawInput: { CommandLine: "echo ok" },
              status: "completed",
            }),
            update("tool_call", {
              toolCallId: "steps",
              name: "update_steps",
              title: "Run update_steps",
              kind: "other",
              rawInput: steps,
              status: "completed",
            }),
            update("tool_call", {
              toolCallId: "note",
              name: "mcp_nocturne_note_write",
              title: "Run mcp_nocturne_note_write",
              kind: "other",
              status: "in_progress",
            }),
            {
              type: "tool.started",
              payload: {
                callId: "note",
                externalToolCallId: "note",
                name: "note_write",
                input: { add: ["记一条笔记"] },
                subjects: [],
                permission: { action: "allow", source: "rule" },
              },
            },
            {
              type: "tool.completed",
              payload: {
                callId: "note",
                name: "note_write",
                status: "ok",
                modelContent: "笔记已保存",
              },
            },
            update("tool_call", {
              toolCallId: "other",
              name: "unknown_tool",
              title: "Run unknown_tool",
              kind: "other",
              status: "completed",
            }),
            {
              type: "external.turn_completed",
              payload: { recipe: agent.recipe, stopReason: "end_turn" },
            },
            {
              type: "permission.requested",
              payload: {
                requestId: "external-confirm",
                callId: "confirm-edit",
                subjects: [],
                reason: "File notes.txt",
                options: [],
                externalTool: {
                  toolCallId: "confirm-edit",
                  kind: "edit",
                  title: "File notes.txt",
                  paths: ["/Z:/qa-gamma/notes.txt"],
                },
                externalOptions: [
                  { optionId: "allow", name: "Allow", kind: "allow_once" },
                  { optionId: "allow-future", name: "Always Allow", kind: "allow_always" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                  { optionId: "deny-future", name: "Always Deny", kind: "reject_always" },
                ],
              },
            },
          ],
    false,
    (id) =>
      id === "gamma"
        ? [
            {
              seq: 1,
              files: [{ path: "notes.txt", status: "modified", restorable: true, external: false }],
              untrackedCalls: 0,
            },
          ]
        : [],
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const stream = await screen.findByRole("region", { name: "会话消息" });
  await within(stream).findByText("gamma 正文");
  expect(within(stream).getByRole("button", { name: "复制" })).toBeTruthy();
  for (const name of ["撤销", "分叉", "编辑并重发", "重发"]) {
    expect(within(stream).queryByRole("button", { name: new RegExp(name) })).toBeNull();
  }
  expect(within(stream).queryByLabelText(/本轮文件更改/)).toBeNull();
  const edit = within(screen.getByRole("article", { name: "工具 edit_file" }));
  expect(edit.getByText("编辑")).toBeTruthy();
  expect(edit.getByText("notes.txt")).toBeTruthy();
  expect(edit.queryByText(/File notes/)).toBeNull();
  expect(
    within(screen.getByRole("article", { name: "工具 read_file" })).getByText("读取"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("article", { name: "工具 run_command" })).getByText("命令"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("article", { name: "工具 update_steps" })).getByText("任务清单"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("article", { name: "工具 note_write" })).getByText("笔记"),
  ).toBeTruthy();
  expect(
    within(screen.getByRole("article", { name: "工具 unknown_tool" })).getByText(
      "Run unknown_tool",
    ),
  ).toBeTruthy();
  const card = within(screen.getByRole("region", { name: "权限确认" }));
  expect(card.getByText("修改文件")).toBeTruthy();
  expect(card.getByText("notes.txt")).toBeTruthy();
  expect(card.queryByText("File notes.txt")).toBeNull();
  expect(card.getAllByRole("button").map((button) => button.textContent)).toEqual([
    "允许一次",
    "始终允许",
    "拒绝",
    "Always Deny",
  ]);
  fireEvent.click(card.getByRole("button", { name: "允许一次" }));
  await waitFor(() =>
    expect(
      host.calls.find((call) => call.method === "session.respondPermission")?.params,
    ).toMatchObject({ reply: { decision: "allow", externalOptionId: "allow" } }),
  );
});

it("空状态选择模型/档位/预设后，首条消息把选择传给 createSession", async () => {
  const host = replayHost();
  render(<App host={host} />);
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  // 模型 → fancy
  fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /fancy/ }));
  // 档位 → high（fancy 声明了 low/high）
  fireEvent.click(screen.getByRole("button", { name: "切换思考档位" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "high" }));
  // 预设 → smart
  fireEvent.click(screen.getByRole("button", { name: "切换权限预设" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "smart" }));
  fireEvent.change(field, { target: { value: "第一条" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(host.calls.some((call) => call.method === "runtime.createSession")).toBe(true),
  );
  const create = host.calls.find((call) => call.method === "runtime.createSession");
  expect(create?.params).toMatchObject({
    model: { provider: "test", model: "fancy" },
    reasoningEffort: "high",
    permissionPreset: "smart",
  });
});

it("空状态不触碰控件时 createSession 只带解析出的默认模型", async () => {
  const host = replayHost();
  render(<App host={host} />);
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(field, { target: { value: "第一条" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(host.calls.some((call) => call.method === "runtime.createSession")).toBe(true),
  );
  const create = host.calls.find((call) => call.method === "runtime.createSession");
  expect(create?.params).toEqual({
    cwd: "Z:/plain",
    workspaceRoot: "Z:/plain",
    model: { provider: "test", model: "cheap" },
  });
});

it("提问替代输入框，完成后恢复同一草稿输入节点", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(field, { target: { value: "提问前的草稿" } });
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "gamma",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少后台");
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "question.requested",
      seq: undefined,
      payload: { requestId: "q", callId: "q-call", questions: [{ question: "说明" }] },
    }),
  );
  await screen.findByRole("region", { name: "提问" });
  expect(field.closest(".composer")).toHaveProperty("hidden", true);
  expect(document.querySelector(".conversation-requests .qcard")).toBeNull();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "答复" } });
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  await waitFor(() =>
    expect(host.calls.some((c) => c.method === "session.respondQuestion")).toBe(true),
  );
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "tool.completed",
      payload: {
        callId: "q-call",
        name: "ask_user",
        status: "ok",
        modelContent: "回答已接收",
        durationMs: 10,
      },
    }),
  );
  await waitFor(() => expect(field.closest(".composer")).toHaveProperty("hidden", false));
  expect(screen.getByLabelText("消息输入")).toBe(field);
  expect(field.value).toBe("提问前的草稿");
});

it("真实 App/SessionComposer：打字中或组字中弹出提问卡片保留输入框且不抢焦点，清空与发送不中途隐藏，答完后回焦，下个提问重判", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "gamma",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少后台");

  // 1) 打字中弹出提问卡片：输入框不隐藏，焦点与文字不变，按 1/回车不答复提问
  field.focus();
  fireEvent.change(field, { target: { value: "abc" } });
  expect(document.activeElement).toBe(field);
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "question.requested",
      seq: undefined,
      payload: {
        requestId: "q-typing",
        callId: "q-call-1",
        questions: [
          { question: "先处理哪一个？", options: [{ label: "登录页" }, { label: "订单列表" }] },
        ],
      },
    }),
  );
  await screen.findByRole("region", { name: "提问" });
  expect(field.closest(".composer")).toHaveProperty("hidden", false);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe("abc");
  fireEvent.keyDown(field, { key: "1" });
  expect(host.calls.some((c) => c.method === "session.respondQuestion")).toBe(false);

  // 2) 留着输入框时清空与发消息，输入框不中途隐藏
  fireEvent.change(field, { target: { value: "" } });
  expect(field.closest(".composer")).toHaveProperty("hidden", false);
  expect(document.activeElement).toBe(field);
  fireEvent.change(field, { target: { value: "顺手发一句" } });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(field.closest(".composer")).toHaveProperty("hidden", false);
  expect(host.calls.some((c) => c.method === "session.respondQuestion")).toBe(false);

  // 3) 用户去点卡片并提交回答：答完后焦点回到输入框（输入框一直没 hidden 也要回来）
  fireEvent.click(screen.getByRole("radio", { name: /登录页/ }));
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  await waitFor(() =>
    expect(host.calls.some((c) => c.method === "session.respondQuestion")).toBe(true),
  );
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "tool.completed",
      payload: {
        callId: "q-call-1",
        name: "ask_user",
        status: "ok",
        modelContent: "回答已接收",
        durationMs: 10,
      },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("region", { name: "提问" })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(field));

  // 4) 输入框为空但正在组字时弹出第二个提问：同样不隐藏输入框、不抢焦点
  fireEvent.change(field, { target: { value: "" } });
  field.focus();
  fireEvent.compositionStart(field);
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "question.requested",
      seq: undefined,
      payload: {
        requestId: "q-ime",
        callId: "q-call-2",
        questions: [{ question: "继续吗？", options: [{ label: "是" }, { label: "否" }] }],
      },
    }),
  );
  await screen.findByRole("region", { name: "提问" });
  expect(field.closest(".composer")).toHaveProperty("hidden", false);
  expect(document.activeElement).toBe(field);
  fireEvent.compositionEnd(field);

  // 若提问结束时焦点在别的可输入位置，不把焦点抢回输入框
  const otherInput = document.createElement("input");
  document.body.appendChild(otherInput);
  otherInput.focus();
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "tool.completed",
      payload: {
        callId: "q-call-2",
        name: "ask_user",
        status: "ok",
        modelContent: "回答已接收",
        durationMs: 10,
      },
    }),
  );
  await waitFor(() => expect(screen.queryByRole("region", { name: "提问" })).toBeNull());
  expect(document.activeElement).toBe(otherInput);
  otherInput.remove();

  // 5) 没打字（空输入框）时弹出下一个提问：输入框隐藏，卡片拿焦点，数字 1 与回车立刻可用
  field.focus();
  fireEvent.change(field, { target: { value: "" } });
  act(() =>
    host.emitEvent(backendId, "gamma", {
      type: "question.requested",
      seq: undefined,
      payload: {
        requestId: "q-idle",
        callId: "q-call-3",
        questions: [{ question: "选一个", options: [{ label: "甲" }, { label: "乙" }] }],
      },
    }),
  );
  const qcard = await screen.findByRole("region", { name: "提问" });
  expect(field.closest(".composer")).toHaveProperty("hidden", true);
  await waitFor(() => expect(document.activeElement).toBe(qcard));
  const respondBefore = host.calls.filter((c) => c.method === "session.respondQuestion").length;
  fireEvent.keyDown(qcard, { key: "1" });
  fireEvent.keyDown(qcard, { key: "Enter" });
  await waitFor(() =>
    expect(host.calls.filter((c) => c.method === "session.respondQuestion").length).toBe(
      respondBefore + 1,
    ),
  );
});

it("会话内输入框工具栏控件调用真实 setter", async () => {
  const host = replayHost();
  render(<App host={host} />);
  // gamma 是空闲会话：忙时模型锁定的覆盖见 U-03 用例
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  await waitFor(() => expect(screen.getByRole("button", { name: "切换模型" })).toBeTruthy());
  // 模型 chip
  fireEvent.click(screen.getByRole("button", { name: "切换模型" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /fancy/ }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "session.setModel" &&
          (call.params.model as { model?: string }).model === "fancy",
      ),
    ).toBe(true),
  );
  // 档位 chip
  fireEvent.click(screen.getByRole("button", { name: "切换思考档位" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^high/ }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "session.setReasoningEffort" && call.params.level === "high",
      ),
    ).toBe(true),
  );
  // 预设 chip
  fireEvent.click(screen.getByRole("button", { name: "切换权限预设" }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^smart/ }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "session.setPermissionPreset" && call.params.name === "smart",
      ),
    ).toBe(true),
  );
});

it("切换权限预设后按钮文字与菜单勾选立即更新（F-01）", async () => {
  const host = replayHost();
  render(
    <StrictMode>
      <App host={host} />
    </StrictMode>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const pill = await screen.findByRole("button", { name: "切换权限预设" });
  await waitFor(() => expect(pill.textContent).toContain("default"));
  fireEvent.click(pill);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "smart" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "session.setPermissionPreset" && call.params.name === "smart",
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(pill.textContent).toContain("smart"));
  fireEvent.click(pill);
  const item = await screen.findByRole("menuitemradio", { name: "smart" });
  expect(item.getAttribute("aria-checked")).toBe("true");
});

it("忙时（等待确认）档位/预设可切换、模型锁定（U-03）", async () => {
  const host = replayHost();
  render(<App host={host} />);
  // alpha 回放 permission.requested → waiting_permission（忙态）
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  await screen.findAllByText(/等待确认/);
  // 模型仍锁定，其余两项可点
  expect(screen.getByRole("button", { name: "切换模型" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "切换思考档位" })).toHaveProperty("disabled", false);
  expect(screen.getByRole("button", { name: "切换权限预设" })).toHaveProperty("disabled", false);
  // 忙时菜单不写说明，切换仍走真实 RPC
  fireEvent.click(screen.getByRole("button", { name: "切换权限预设" }));
  expect(screen.getByRole("menu").textContent).not.toMatch(/本轮|下一次|等待确认|改文件|命令/);
  // 忙时切换预设走真实 RPC
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /bypass/ }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "session.setPermissionPreset" && call.params.name === "bypass",
      ),
    ).toBe(true),
  );
  // 档位菜单同样不写生效时机
  fireEvent.click(screen.getByRole("button", { name: "切换思考档位" }));
  expect(screen.getByRole("menu").textContent).not.toMatch(/本轮|下一轮|生效/);
});

it("/compact 走真实 RPC，移除命令只给界面提示", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  // resumeSession/subscribe 完成前 DraftPane 仍挂载着同 label 的输入框；等会话流出现再取
  await screen.findByRole("region", { name: "会话消息" });
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(field, { target: { value: "/compact" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(host.calls.some((call) => call.method === "session.compact")).toBe(true),
  );
  expect(host.calls.some((call) => call.method === "session.submit")).toBe(false);
  fireEvent.change(field, { target: { value: "/model" } });
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain("在输入框右下角切换模型"),
  );
  expect(host.calls.some((call) => call.method === "session.submit")).toBe(false);
});

it("草稿控件数据加载失败时在输入框下方显示错误", async () => {
  const host = replayHost(["runtime.listModels"]);
  render(<App host={host} />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("runtime.listModels 测试失败");
});

it("权限卡片聚焦后，焦点在输入框时 Esc 直接拒绝且不中断会话", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const card = await screen.findByRole("region", { name: "权限确认" });
  await waitFor(() => expect(document.activeElement).toBe(card));
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  field.focus();
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "session.respondPermission" &&
          (call.params.reply as { decision?: string }).decision === "deny",
      ),
    ).toBe(true),
  );
  expect(host.calls.some((call) => call.method === "session.interrupt")).toBe(false);
});

it("常规与服务商设置打开时，窗口按钮保持可访问并执行宿主操作", async () => {
  const host = replayHost();
  const invoke = host.invoke;
  const windowCalls: string[] = [];
  host.invoke = async (command, args) => {
    if (command.startsWith("plugin:window|")) {
      windowCalls.push(command);
      return false;
    }
    return invoke(command, args);
  };
  render(
    <WindowFrame host={host}>
      <App host={host} />
    </WindowFrame>,
  );
  const titlebar = document.querySelector<HTMLElement>(".window-titlebar");
  if (titlebar === null) throw new Error("找不到窗口标题栏");
  const brand = titlebar.querySelector(".window-brand");
  expect(brand?.textContent).toBe("Nocturne");
  const brandMark = brand?.querySelector("svg");
  expect(brandMark?.getAttribute("width")).toBe("16");
  expect(brandMark?.getAttribute("height")).toBe("16");
  fireEvent.click(await screen.findByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  for (const page of ["常规", "服务商"]) {
    fireEvent.click(within(nav).getByRole("button", { name: new RegExp(page) }));
    for (const [name, command] of [
      ["最小化", "minimize"],
      ["最大化", "toggle_maximize"],
      ["关闭", "close"],
    ] as const) {
      const button = within(titlebar).getByRole("button", { name });
      expect(button.closest('[inert], [aria-hidden="true"]')).toBeNull();
      expect(button.closest(".window-titlebar")).not.toBeNull();
      windowCalls.length = 0;
      fireEvent.click(button);
      await waitFor(() => expect(windowCalls).toContain(`plugin:window|${command}`));
    }
  }
});

it("设置区接管左栏：返回与 Esc 回到原会话且滚动位置不变", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  const stream = await screen.findByRole("region", { name: "会话消息" });
  await within(stream).findByText("alpha 正文");
  // 用户往上翻过：不再跟随最新，滚动位置由用户决定
  fireEvent.wheel(stream, { deltaY: -100 });
  stream.scrollTop = 120;
  expect(stream.scrollTop).toBe(120);

  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  expect(within(nav).getByRole("button", { name: /常规/ }).getAttribute("aria-current")).toBe(
    "page",
  );
  expect(screen.queryByRole("button", { name: /^beta (?:会话|正文)/ })).toBeNull();
  expect(await screen.findByRole("heading", { name: "常规" })).toBeTruthy();
  // 会话区仍挂载，只是不可交互
  expect(stream.isConnected).toBe(true);
  expect(stream.closest(".mainpane")?.hasAttribute("inert")).toBe(true);

  fireEvent.click(within(nav).getByRole("button", { name: /外观/ }));
  expect(await screen.findByRole("heading", { name: "外观" })).toBeTruthy();
  fireEvent.click(within(nav).getByRole("button", { name: /服务商/ }));
  expect(await screen.findByTestId("providers-page")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /返回/ }));
  await waitFor(() => {
    expect(screen.queryByRole("navigation", { name: "设置" })).toBeNull();
  });
  expect(screen.getByRole("region", { name: "会话消息" })).toBe(stream);
  expect(stream.scrollTop).toBe(120);
  expect(stream.closest(".mainpane")?.hasAttribute("inert")).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await screen.findByRole("navigation", { name: "设置" });
  // 被盖住的会话有待确认权限：设置区里的 Esc 和数字键不能替它作答
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => {
    expect(screen.queryByRole("navigation", { name: "设置" })).toBeNull();
  });
  expect(screen.getByRole("region", { name: "会话消息" })).toBe(stream);
  expect(host.calls.some((c) => c.method === "session.respondPermission")).toBe(false);
  expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
});

it("左侧栏分隔条支持方向键及 Shift 步长，设置模式隐藏，返回恢复宽度", async () => {
  render(<App host={replayHost()} />);
  const settings = await screen.findByRole("button", { name: "设置" });
  const splitter = screen.getByRole("separator", { name: "调整左侧栏宽度" });
  expect(splitter.tabIndex).toBe(0);
  expect(splitter.getAttribute("aria-orientation")).toBe("vertical");
  expect(splitter.getAttribute("aria-valuenow")).toBe("272");
  fireEvent.keyDown(splitter, { key: "ArrowRight" });
  expect(splitter.getAttribute("aria-valuenow")).toBe("288");
  fireEvent.keyDown(splitter, { key: "ArrowLeft" });
  expect(splitter.getAttribute("aria-valuenow")).toBe("272");
  fireEvent.keyDown(splitter, { key: "ArrowRight", shiftKey: true });
  expect(splitter.getAttribute("aria-valuenow")).toBe("336");
  expect(localStorage.getItem("nocturne.desktop.prefs.v1")).toContain('"sidebarWidth":336');
  fireEvent.click(settings);
  expect(screen.queryByRole("separator", { name: "调整左侧栏宽度" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  expect(
    screen.getByRole("separator", { name: "调整左侧栏宽度" }).getAttribute("aria-valuenow"),
  ).toBe("336");
});

it("拖动左侧栏时只更新显示宽度，抬起指针才保存", async () => {
  render(<App host={replayHost()} />);
  await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ });
  const splitter = screen.getByRole("separator", { name: "调整左侧栏宽度" });
  splitter.setPointerCapture = vi.fn();
  splitter.hasPointerCapture = () => true;
  splitter.releasePointerCapture = vi.fn();
  fireEvent.pointerDown(splitter, { button: 0, clientX: 272, pointerId: 1 });
  fireEvent.pointerMove(splitter, { clientX: 310, pointerId: 1 });
  await waitFor(() => expect(splitter.getAttribute("aria-valuenow")).toBe("310"));
  expect(localStorage.getItem("nocturne.desktop.prefs.v1")).not.toContain("sidebarWidth");
  fireEvent.pointerUp(splitter, { clientX: 430, pointerId: 1 });
  expect(splitter.getAttribute("aria-valuenow")).toBe("400");
  expect(localStorage.getItem("nocturne.desktop.prefs.v1")).toContain('"sidebarWidth":400');
});

it("单后台没有跨后台协调：配置变更不发 reloadConfig，providersChanged 通知刷新列表", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  // ADR-0051：自始至终只有一个后台进程
  await waitFor(() => expect(host.workspaces.size).toBe(1));
  const backend = [...host.workspaces.keys()][0] ?? -1;
  const reloads = () => host.calls.filter((c) => c.method === "runtime.reloadConfig").length;
  const lists = () => host.calls.filter((c) => c.method === "runtime.listSessions").length;

  // 设置页保存成功：写操作由同一个后台串行「变更→重载→通知」，前端不再协调其他后台
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  fireEvent.click(await screen.findByRole("combobox", { name: "默认权限预设" }));
  fireEvent.click(screen.getByRole("option", { name: /^smart/ }));
  await waitFor(() =>
    expect(host.calls.some((c) => c.method === "runtime.updateSettings")).toBe(true),
  );
  expect(reloads()).toBe(0);

  // 后台自己的 providersChanged 通知到达 → 会话列表刷新一次，仍无 reloadConfig
  const before = lists();
  host.providerNotify(backend, "runtime.providersChanged");
  await waitFor(() => expect(lists()).toBe(before + 1));
  expect(reloads()).toBe(0);
});

/** 后台日志页的刷新、复制全部在页头「更多」菜单里 */
function logsMenu(page: HTMLElement, name: string): void {
  fireEvent.click(within(page).getByRole("button", { name: "更多" }));
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

it("后台日志页按后台显示 stderr，支持刷新与复制全部", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  fireEvent.click(within(nav).getByRole("button", { name: /后台日志/ }));
  const page = await screen.findByTestId("logs-page");
  // 单后台（ADR-0051）：选择器只有「后台」与「外壳」
  expect(within(page).getByRole("combobox", { name: "后台" }).textContent).toContain("后台");
  // 进入设置时预加载一次；进入日志页保留数据并后台刷新一次。
  await within(page).findByText(/backend-1 stderr 样例/);
  expect(host.stderrReads.length).toBe(2);
  // 手动刷新再拉一次
  logsMenu(page, "刷新");
  await waitFor(() => expect(host.stderrReads.length).toBe(3));
  // 复制全部把日志写进剪贴板
  logsMenu(page, "复制全部");
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("backend-1 stderr 样例\ncwd=Z:/plain"),
  );
});

it("后台日志页的空态与已退出后台的回收", async () => {
  const host = replayHost([], () => []);
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  fireEvent.click(within(nav).getByRole("button", { name: /后台日志/ }));
  const page = await screen.findByTestId("logs-page");
  await within(page).findByText(/暂无 stderr 输出/);
  // 已退出的后台缓冲被回收：直接读报 unknown_backend 文案
  const backend = [...host.workspaces.keys()][0] ?? -1;
  await act(async () => {
    host.close(backend, 0);
  });
  // 后台退出后保留 closed.stderr 快照；即使为空也不切换日志来源。
  await within(page).findByText(/暂无 stderr 输出/);
  fireEvent.click(within(page).getByRole("combobox", { name: "后台" }));
  fireEvent.click(screen.getByRole("option", { name: /外壳/ }));
  await within(page).findByText(/外壳暂无诊断输出/);
  fireEvent.click(within(page).getByRole("combobox", { name: "后台" }));
  fireEvent.click(screen.getByRole("option", { name: /按键诊断/ }));
  await within(page).findByText("暂无记录");
  logsMenu(page, "刷新");
  await within(page).findByText("暂无记录");
});

it("后台退出显示 stderr 尾部与「重启后台」；重启按 afterSeq 恢复会话", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  // 单后台：会话都开在同一个后台进程上
  const backend = await waitFor(() => {
    const id = [...host.workspaces.keys()][0];
    expect(id).toBeDefined();
    return id as number;
  });

  await act(async () => {
    host.close(backend, 1, ["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
  });
  const crash = (await screen.findByText(/后台已退出（退出码 1）/)).closest(".crash");
  if (crash === null) throw new Error("缺少崩溃横幅");
  // 默认只显示最后 5 行，可展开全部
  expect(within(crash as HTMLElement).queryByText(/e1/)).toBeNull();
  expect(within(crash as HTMLElement).getByText(/e7/)).toBeTruthy();
  fireEvent.click(within(crash as HTMLElement).getByRole("button", { name: /展开全部/ }));
  expect(within(crash as HTMLElement).getByText(/e1/)).toBeTruthy();

  // 「查看日志」使用 closed.stderr 快照，不再向已回收的后台拉取。
  const readsBefore = host.stderrReads.length;
  fireEvent.click(within(crash as HTMLElement).getByRole("button", { name: "查看日志" }));
  const logsPage = await screen.findByTestId("logs-page");
  expect(within(logsPage).getByRole("combobox", { name: "后台" }).textContent).toContain("后台");
  await waitFor(() =>
    expect(logsPage.querySelector("pre")?.textContent).toBe("e1\ne2\ne3\ne4\ne5\ne6\ne7"),
  );
  logsMenu(logsPage, "刷新");
  expect(host.stderrReads).toHaveLength(readsBefore);
  fireEvent.keyDown(window, { key: "Escape" });

  // 重启后台：新进程 resumeSession + subscribe { afterSeq: 崩溃前 lastSeq }
  const crashAgain = await screen.findByText(/后台已退出（退出码 1）/);
  fireEvent.click(
    within(crashAgain.closest(".crash") as HTMLElement).getByRole("button", {
      name: "重启后台",
    }),
  );
  await waitFor(() => expect(screen.queryByText(/后台已退出/)).toBeNull());
  const newBackend = await waitFor(() => {
    const id = [...host.workspaces.keys()][0];
    expect(id).toBeDefined();
    return id as number;
  });
  // 假宿主复用回收的 backendId，用第二次 initialize 证明进程确实重启过
  expect(
    host.calls.filter((c) => c.method === "initialize" && c.backendId === newBackend),
  ).toHaveLength(2);
  const sub = host.calls
    .filter(
      (c) =>
        c.method === "session.subscribe" &&
        c.backendId === newBackend &&
        c.params.sessionId === "alpha",
    )
    .at(-1);
  expect(sub?.params.afterSeq).toBe(4);
  // 会话视图续接：消息与权限卡片仍在，可以继续对话
  expect(
    within(screen.getByRole("region", { name: "会话消息" })).getAllByText("alpha 正文"),
  ).toHaveLength(1);
  expect(screen.getByRole("region", { name: "权限确认" })).toBeTruthy();
});

it("后台退出和续接中保留原输入框、草稿、焦点和正文，续接后可发送", async () => {
  let restarting = false;
  const host = replayHost(
    [],
    undefined,
    ({ method, params }) =>
      restarting &&
      ((method === "shell.tasks" && params.sessionId === "alpha") ||
        (method === "session.subscribe" && params.sessionId === "beta")),
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "权限确认" });
  fireEvent.click(await screen.findByRole("button", { name: /^beta (?:会话|正文)/ }));
  const region = await screen.findByRole("region", { name: "会话消息" });
  const message = await within(region).findByText("beta 正文");
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  const draft = "后台恢复后发送的草稿";
  fireEvent.change(field, { target: { value: draft } });
  act(() => {
    field.focus();
    field.setSelectionRange(2, 5);
  });
  const expectEditor = () => {
    expect(screen.queryByLabelText("消息输入")).toBe(field);
    expect(field.value).toBe(draft);
    expect(document.activeElement).toBe(field);
    expect([field.selectionStart, field.selectionEnd]).toEqual([2, 5]);
    expect(screen.getByRole("region", { name: "会话消息" })).toBe(region);
    expect(within(region).getByText("beta 正文")).toBe(message);
  };
  const backend = [...host.workspaces.keys()][0];
  if (backend === undefined) throw new Error("后台未启动");
  await act(async () => {
    host.close(backend, 1);
  });
  expectEditor();
  restarting = true;
  const restart = await screen.findByRole("button", { name: "重启后台" });
  expect(fireEvent.mouseDown(restart)).toBe(false);
  fireEvent.click(restart);
  const subscribe = await waitFor(() => {
    const pending = host.deferred.find(({ request }) => request.method === "session.subscribe");
    if (pending === undefined) throw new Error("未扣住 beta 的订阅");
    return pending;
  });
  const shell = host.deferred.find(({ request }) => request.method === "shell.tasks");
  if (shell === undefined) throw new Error("未扣住 alpha 的 Shell 快照");
  const replacement = host.calls.findLast(
    (call) => call.method === "session.subscribe" && call.params.sessionId === "beta",
  )?.backendId;
  if (replacement === undefined) throw new Error("新后台未订阅 beta");
  await act(async () => {
    host.emitEvent(replacement, "beta", {
      type: "question.requested",
      seq: undefined,
      payload: {
        requestId: "restart-question",
        callId: "restart-call",
        questions: [{ question: "续接后回答", allowText: true, options: [{ label: "默认" }] }],
      },
    });
    shell.respond([]);
  });
  try {
    expectEditor();
    expect(screen.queryByText("正在打开…")).toBeNull();
    for (const label of ["权限确认", "提问"]) {
      const card = document.querySelector(`[aria-label="${label}"]`);
      expect(card?.closest("[inert]")).toBeTruthy();
    }
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText("发送失败：会话所在的后台已退出，请先重启后台");
    expect(field.value).toBe(draft);
    expect(document.activeElement).toBe(field);
    expect(
      host.calls.filter((call) =>
        [
          "session.submit",
          "session.enqueueInput",
          "session.respondPermission",
          "session.respondQuestion",
        ].includes(call.method),
      ),
    ).toEqual([]);
    act(() => field.setSelectionRange(2, 5));
  } finally {
    await act(async () => subscribe.respond({ lastSeq: 4 }));
  }
  await waitFor(() => expect(screen.queryByText(/^后台已退出（退出码/)).toBeNull());
  expectEditor();
  expect(screen.getByRole("region", { name: "权限确认" }).closest("[inert]")).toBeNull();
  const question = screen.getByRole("region", { name: "提问" });
  expect(question.closest("[inert]")).toBeNull();
  fireEvent.click(within(question).getByRole("radio", { name: /其他/ }));
  expect(document.activeElement).toBe(
    within(question).getByRole("textbox", { name: "续接后回答 · 其他" }),
  );
  await act(async () => {
    host.emitEvent(replacement, "beta", {
      type: "turn.completed",
      payload: { reason: "done", steps: 1, usage: { inputTokens: 1, outputTokens: 1 } },
    });
  });
  expect(screen.queryByRole("region", { name: "提问" })).toBeNull();
  act(() => field.focus());
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() =>
    expect(host.calls).toContainEqual(
      expect.objectContaining({
        backendId: replacement,
        method: "session.submit",
        params: expect.objectContaining({ sessionId: "beta", text: draft }),
      }),
    ),
  );
});

it("后台退出后先打开项目死会话，仍以普通对话工作区启动后台", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  const backend = [...host.workspaces.keys()][0];
  if (backend === undefined) throw new Error("后台未启动");
  expect(host.workspaces.get(backend)).toBe("Z:/plain");
  await act(async () => {
    host.close(backend, 1);
  });
  await screen.findByText(/后台已退出（退出码 1）/);
  fireEvent.click(screen.getByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await waitFor(() =>
    expect(host.calls.filter((call) => call.method === "initialize")).toHaveLength(2),
  );
  await waitFor(() =>
    expect(host.calls.filter((call) => call.method === "runtime.resumeSession")).toHaveLength(2),
  );
  expect([...host.workspaces.values()]).toEqual(["Z:/plain"]);
  expect(screen.getByRole("region", { name: "会话消息" }).textContent).toContain("alpha 正文");
});

it("点击会话立即切换选中项并显示「正在打开…」，内容到了再渲染（ADR-0051）", async () => {
  // gamma 的 resumeSession 扣住不应答，模拟慢后台
  const host = replayHost(
    [],
    undefined,
    (request) => request.method === "runtime.resumeSession" && request.params.sessionId === "gamma",
  );
  render(<App host={host} />);
  await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ });

  fireEvent.click(screen.getByRole("button", { name: /^gamma (?:会话|正文)/ }));
  // 侧栏选中项立即是 gamma，会话区显示占位
  await screen.findByText("正在打开…");
  expect(screen.queryByRole("region", { name: "会话消息" })).toBeNull();
  const row = screen.getByRole("button", { name: /^gamma (?:会话|正文)/ });
  await waitFor(() => expect(row.className).toContain("on"));

  // 放行后内容到达
  await act(async () => {
    host.deferred.forEach((d) => {
      if (d.request.method === "runtime.resumeSession") {
        d.respond({
          sessionId: "gamma",
          meta: { id: "gamma", cwd: "Z:/qa-gamma" },
          config: { model: { provider: "test", model: "cheap" }, permissionPreset: "default" },
          warnings: [],
          lastSeq: 4,
        });
      }
    });
  });
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("gamma 正文");
});

it("打开失败时在该会话内显示错误与「重试」，不退回上一个会话", async () => {
  const failing: string[] = [];
  const host = replayHost(failing);
  render(<App host={host} />);
  await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ });

  // 先正常打开 alpha
  fireEvent.click(screen.getByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");

  // gamma 打开失败：选中留在 gamma，占位区显示错误与重试
  failing.push("runtime.resumeSession");
  fireEvent.click(screen.getByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByText("打开会话失败");
  await screen.findByText(/runtime\.resumeSession 测试失败/);
  expect(screen.queryByRole("region", { name: "会话消息" })).toBeNull();
  const gammaRow = screen.getByRole("button", { name: /^gamma (?:会话|正文)/ });
  await waitFor(() => expect(gammaRow.className).toContain("on"));

  // 修复后点「重试」：同一个会话正常打开
  failing.length = 0;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("gamma 正文");
});

/** gamma 记录的模型已从配置里删掉：不带 model 恢复报 invalid_model */
const lostModel = (request: { method: string; params: Record<string, unknown> }) =>
  request.method === "runtime.resumeSession" &&
  request.params.sessionId === "gamma" &&
  request.params.model === undefined
    ? {
        code: "invalid_model",
        message:
          "未配置的 Provider: command；可携带替代模型恢复（resumeSession 的 model 选项 / CLI --model）",
      }
    : undefined;

const resumeCalls = (host: ReturnType<typeof replayHost>, id: string) =>
  host.calls.filter((c) => c.method === "runtime.resumeSession" && c.params.sessionId === id);

it("会话模型已不可用：显示换模型卡片（无「重试」），选模型后带 model 恢复并打开", async () => {
  const host = replayHost([], undefined, undefined, lostModel);
  host.models.push({
    ref: { provider: "test", model: "gone" },
    capabilities: {},
    unavailable: { reason: "账号登录已失效" },
  });
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));

  await screen.findByText("这个会话用的模型已不可用");
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(screen.queryByText("打开会话失败")).toBeNull();
  // Core 原始信息作为次要说明保留
  expect(screen.getByText(/未配置的 Provider: command/)).toBeTruthy();
  // 清单按会话工作区取；默认选中当前生效的默认模型
  const trigger = await screen.findByRole("button", { name: "选择模型" });
  await waitFor(() => expect(trigger.textContent).toContain("test · cheap"));
  expect(
    host.calls.find(
      (c) => c.method === "runtime.listModels" && c.params.workspaceRoot === "Z:/qa-gamma",
    ),
  ).toBeDefined();
  expect(
    host.calls.find(
      (c) => c.method === "runtime.defaultModel" && c.params.workspaceRoot === "Z:/qa-gamma",
    ),
  ).toBeDefined();

  fireEvent.click(trigger);
  const menu = await screen.findByRole("menu", { name: "选择模型" });
  // 不可用模型禁用并附原因
  const gone = within(menu).getByRole("menuitemradio", { name: /gone/ });
  expect((gone as HTMLButtonElement).disabled).toBe(true);
  expect(gone.getAttribute("title")).toBe("账号登录已失效");
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: /fancy/ }));
  expect(trigger.textContent).toContain("test · fancy");

  fireEvent.click(screen.getByRole("button", { name: "用这个模型继续" }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("gamma 正文");
  const resumes = resumeCalls(host, "gamma");
  expect(resumes).toHaveLength(2);
  expect(resumes[1]?.params.model).toEqual({ provider: "test", model: "fancy" });
  expect(screen.queryByText("这个会话用的模型已不可用")).toBeNull();
});

it("会话模型已停用：卡片换文案并给「重新启用」，重新启用后不再说已删除（ADR-0054）", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "gamma"
      ? {
          code: "invalid_model",
          message: "服务商 test 已停用（可在 设置 › 服务商 或 /provider 重新启用）",
          data: { disabled: "provider", model: { provider: "test", model: "cheap" } },
        }
      : undefined,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));

  await screen.findByText("这个会话用的模型已停用");
  expect(screen.queryByText("这个会话用的模型已不可用")).toBeNull();
  expect(screen.getByText(/test\/cheap/)).toBeTruthy();
  // 停用可恢复：次按钮是「重新启用 <服务商>」，不再只是「去配置服务商」
  expect(screen.queryByRole("button", { name: "去配置服务商" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重新启用 test" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "provider.setProviderEnabled" &&
          call.params.provider === "test" &&
          call.params.enabled === true,
      ),
    ).toBe(true),
  );
});

it("双重停用：点一次「重新启用」同时恢复模型与服务商；单模型停用只调模型接口（ADR-0054）", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "gamma"
      ? {
          code: "invalid_model",
          message: "模型 test/cheap 已停用（可在 设置 › 服务商 或 /provider 重新启用）",
          data: {
            disabled: "model",
            model: { provider: "test", model: "cheap" },
            providerDisabled: true,
          },
        }
      : undefined,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));

  await screen.findByText("这个会话用的模型已停用");
  fireEvent.click(screen.getByRole("button", { name: "重新启用 test/cheap" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "provider.setModelsEnabled" &&
          call.params.provider === "test" &&
          call.params.enabled === true,
      ),
    ).toBe(true),
  );
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "provider.setProviderEnabled" &&
          call.params.provider === "test" &&
          call.params.enabled === true,
      ),
    ).toBe(true),
  );
});

it("单模型停用：重新启用只调模型接口，不碰服务商开关（ADR-0054）", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "gamma"
      ? {
          code: "invalid_model",
          message: "模型 test/cheap 已停用（可在 设置 › 服务商 或 /provider 重新启用）",
          data: { disabled: "model", model: { provider: "test", model: "cheap" } },
        }
      : undefined,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));

  await screen.findByText("这个会话用的模型已停用");
  fireEvent.click(screen.getByRole("button", { name: "重新启用 test/cheap" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) =>
          call.method === "provider.setModelsEnabled" &&
          call.params.provider === "test" &&
          call.params.enabled === true,
      ),
    ).toBe(true),
  );
  expect(host.calls.some((call) => call.method === "provider.setProviderEnabled")).toBe(false);
});

it("打开时其他错误码仍是「打开会话失败 + 重试」", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "gamma"
      ? { code: "session_log_corrupt", message: "会话日志损坏" }
      : undefined,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByText("打开会话失败");
  expect(screen.getByText("会话日志损坏")).toBeTruthy();
  expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
  expect(screen.queryByText("这个会话用的模型已不可用")).toBeNull();
});

it("换模型后仍失败：留在换模型卡片并显示新的错误", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "gamma"
      ? request.params.model === undefined
        ? { code: "invalid_model", message: "未配置的 Provider: command" }
        : { code: "invalid_model", message: "替代模型同样无法解析：未配置的 Provider: test" }
      : undefined,
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const trigger = await screen.findByRole("button", { name: "选择模型" });
  await waitFor(() => expect(trigger.textContent).toContain("test · cheap"));
  fireEvent.click(trigger);
  fireEvent.click(
    within(await screen.findByRole("menu", { name: "选择模型" })).getByRole("menuitemradio", {
      name: /fancy/,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "用这个模型继续" }));

  await screen.findByText(/替代模型同样无法解析/);
  expect(screen.getByText("这个会话用的模型已不可用")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  expect(screen.queryByRole("region", { name: "会话消息" })).toBeNull();
  // 卡片沿用刚才的选择
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "选择模型" }).textContent).toContain("test · fancy"),
  );
  expect(resumeCalls(host, "gamma")).toHaveLength(2);
});

it("模型清单为空时换模型卡片只有「去配置服务商」", async () => {
  const host = replayHost([], undefined, undefined, lostModel);
  host.models.length = 0;
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await screen.findByText("这个会话用的模型已不可用");
  await screen.findByText(/当前配置里没有可用的模型/);
  expect(screen.queryByRole("button", { name: "用这个模型继续" })).toBeNull();
  expect(screen.queryByRole("button", { name: "选择模型" })).toBeNull();
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "去配置服务商" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  expect(within(nav).getByRole("button", { name: /服务商/ }).className).toContain("on");
});

it("崩溃恢复：模型不可用的会话不阻塞其余会话，点开是换模型卡片", async () => {
  let lost = false;
  const host = replayHost([], undefined, undefined, (request) =>
    lost &&
    request.method === "runtime.resumeSession" &&
    request.params.sessionId === "alpha" &&
    request.params.model === undefined
      ? { code: "invalid_model", message: "未配置的 Provider: command" }
      : undefined,
  );
  render(<App host={host} />);
  // alpha、beta 都在等权限确认，切走后仍保持打开
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alpha 正文");
  fireEvent.click(screen.getByRole("button", { name: /^beta (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("beta 正文");
  const backend = [...host.workspaces.keys()][0];
  if (backend === undefined) throw new Error("后台未启动");

  await act(async () => {
    host.close(backend, 1);
  });
  lost = true;
  const crash = (await screen.findByText(/后台已退出（退出码 1）/)).closest(".crash");
  fireEvent.click(within(crash as HTMLElement).getByRole("button", { name: "重启后台" }));

  // beta 照常续接；alpha 失败但不中断其余会话
  await screen.findByText(/用的模型已不可用，点开它选一个模型继续/);
  expect(host.calls.filter((c) => c.method === "initialize")).toHaveLength(2);
  const betaSub = host.calls
    .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "beta")
    .at(-1);
  expect(betaSub?.params.afterSeq).toBe(4);
  expect(screen.getByRole("region", { name: "会话消息" }).textContent).toContain("beta 正文");

  fireEvent.click(screen.getByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByText("这个会话用的模型已不可用");
  expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  const trigger = await screen.findByRole("button", { name: "选择模型" });
  await waitFor(() => expect(trigger.textContent).toContain("test · cheap"));
  fireEvent.click(screen.getByRole("button", { name: "用这个模型继续" }));
  // 换模型恢复：沿用崩溃前的视图并按 lastSeq 续接订阅
  await waitFor(() =>
    expect(screen.getByRole("region", { name: "会话消息" }).textContent).toContain("alpha 正文"),
  );
  const alphaSub = host.calls
    .filter((c) => c.method === "session.subscribe" && c.params.sessionId === "alpha")
    .at(-1);
  expect(alphaSub?.params.afterSeq).toBe(4);
  expect(resumeCalls(host, "alpha").at(-1)?.params.model).toEqual({
    provider: "test",
    model: "cheap",
  });
  await waitFor(() => expect(screen.queryByText(/后台已退出/)).toBeNull());
});

it("0.62.0 内嵌页面的更新保留内嵌，实时和回放都不打开面板", async () => {
  const pageVersion = (version: number, display: "inline" | "panel") => ({
    type: "tool.completed",
    payload: {
      callId: `page-call-${version}`,
      name: "render_html",
      status: "ok",
      modelContent: "ok",
      durationMs: 5,
      files: [
        {
          type: "file",
          file: `file-${version}.html`,
          bytes: 3,
          sha256: "a".repeat(64),
          label: "图表.html",
          mimeType: "text/html",
          source: "upload",
          inline: { title: "图表", page: "page-1", display, version },
        },
      ],
    },
  });
  const first = pageVersion(1, "inline");
  const second = pageVersion(2, "panel");
  const host = replayHost([], undefined, undefined, undefined, (id) =>
    id === "gamma" ? [first, second] : [],
  );
  const { container } = render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  const messages = await screen.findByRole("region", { name: "会话消息" });
  await within(messages).findByText("alpha 正文");
  const backend = host.calls.find(
    (call) => call.method === "session.subscribe" && call.params.sessionId === "alpha",
  );
  if (backend === undefined) throw new Error("缺少 alpha 会话订阅");
  const panelButton = () => screen.getByRole("button", { name: "右侧面板" });

  await act(async () => host.emitEvent(backend.backendId, "alpha", first));
  await waitFor(() => expect(messages.querySelector(".inline-page iframe")).not.toBeNull());
  expect(panelButton().getAttribute("aria-pressed")).toBe("false");

  await act(async () => host.emitEvent(backend.backendId, "alpha", second));
  expect(messages.querySelectorAll(".inline-page")).toHaveLength(2);
  expect(messages.querySelectorAll(".page-entry-row")).toHaveLength(0);
  expect(panelButton().getAttribute("aria-pressed")).toBe("false");
  expect(container.querySelector(".page-ver-count")).toBeNull();

  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const historical = await screen.findByRole("region", { name: "会话消息" });
  await within(historical).findByText("gamma 正文");
  expect(historical.querySelectorAll(".inline-page")).toHaveLength(2);
  expect(historical.querySelectorAll(".page-entry-row")).toHaveLength(0);
  expect(panelButton().getAttribute("aria-pressed")).toBe("false");
});

it("面板最大化可还原，关闭面板和切换会话都会重置", async () => {
  const { container } = render(<App host={replayHost()} />);
  const select = async (name: "alpha" | "beta") => {
    fireEvent.click(
      await screen.findByRole("button", { name: new RegExp(`^${name} (?:会话|正文)`) }),
    );
    await within(await screen.findByRole("region", { name: "会话消息" })).findByText(
      `${name} 正文`,
    );
  };
  const togglePanel = () => fireEvent.click(screen.getByRole("button", { name: "右侧面板" }));
  const maximize = () => fireEvent.click(screen.getByRole("button", { name: "最大化面板" }));
  const isMaximized = () => container.querySelector(".body")?.classList.contains("panel-maximized");
  await select("alpha");
  togglePanel();
  maximize();
  expect(isMaximized()).toBe(true);
  expect(container.querySelector(".main")?.hasAttribute("hidden")).toBe(true);
  expect(screen.getByRole("tab", { name: "新标签页" })).toBeDefined();
  expect(screen.queryByRole("separator", { name: "调整面板宽度" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "还原面板" }));
  expect(isMaximized()).toBe(false);
  expect(container.querySelector(".main")?.hasAttribute("hidden")).toBe(false);
  expect(screen.getByRole("separator", { name: "调整面板宽度" })).toBeDefined();

  maximize();
  fireEvent.keyDown(window, { key: "b", ctrlKey: true });
  await waitFor(() => expect(isMaximized()).toBe(false));
  togglePanel();
  maximize();
  await select("beta");
  expect(isMaximized()).toBe(false);
  await select("alpha");
  expect(screen.getByRole("button", { name: "最大化面板" })).toBeDefined();
  expect(isMaximized()).toBe(false);
});

// ── 项目折叠与手动排序 ──────────────────────────────────────────────

const projectNames = () =>
  [...document.querySelectorAll(".side .gname")].map((el) => el.textContent ?? "");
const storedPrefs = () =>
  JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
    projectSort?: string;
    projectOrder?: string[];
    collapsedProjects?: string[];
    projects?: string[];
  };

it("手动折叠和展开项目后，重新挂载仍保持选择", async () => {
  const first = render(<App host={replayHost()} />);
  await screen.findByText("alpha 会话");
  fireEvent.click(screen.getByText("qa-alpha"));
  expect(screen.queryByText("alpha 会话")).toBeNull();
  expect(storedPrefs().collapsedProjects).toEqual(["z:\\qa-alpha"]);
  first.unmount();

  const second = render(<App host={replayHost()} />);
  await screen.findByText("beta 会话");
  expect(screen.queryByText("alpha 会话")).toBeNull();
  fireEvent.click(screen.getByText("qa-alpha"));
  expect(screen.getByText("alpha 会话")).toBeTruthy();
  second.unmount();

  render(<App host={replayHost()} />);
  expect(await screen.findByText("alpha 会话")).toBeTruthy();
});

it("搜索临时展开项目后，手动折叠其他项目仍保留原来的折叠偏好", async ({ onTestFinished }) => {
  if (!Object.hasOwn(Element.prototype, "scrollIntoView")) {
    Element.prototype.scrollIntoView = vi.fn();
    onTestFinished(() => {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    });
  }
  const first = render(<App host={replayHost()} />);
  fireEvent.click(await screen.findByText("qa-alpha"));
  fireEvent.click(screen.getByText("搜索"));
  fireEvent.click(await screen.findByRole("tab", { name: "项目" }));
  fireEvent.click(await screen.findByRole("option", { name: /qa-alpha/ }));
  expect(await screen.findByText("alpha 会话")).toBeTruthy();
  expect(storedPrefs().collapsedProjects).toEqual(["z:\\qa-alpha"]);
  fireEvent.click(screen.getByText("qa-beta"));
  first.unmount();

  render(<App host={replayHost()} />);
  await screen.findByText("gamma 会话");
  expect(screen.queryByText("alpha 会话")).toBeNull();
  expect(screen.queryByText("beta 会话")).toBeNull();
});

it("「＋」打开新项目后排在项目列表第一位", async () => {
  const host = replayHost();
  host.pickFolder = async () => "Z:/fresh";
  render(<App host={host} />);
  await waitFor(() => expect(projectNames()).toEqual(["qa-alpha", "qa-beta", "qa-gamma"]));
  // 首次拿到会话列表即初始化手动顺序（新数据缺省就是手动）
  await waitFor(() => expect(storedPrefs().projectOrder).toHaveLength(3));
  expect(storedPrefs().projectSort).toBe("manual");

  fireEvent.click(screen.getByTitle("打开项目…"));
  await waitFor(() => expect(projectNames()).toEqual(["fresh", "qa-alpha", "qa-beta", "qa-gamma"]));
  expect(storedPrefs().projectOrder?.[0]).toBe("z:\\fresh");
});

it("「＋」打开一个已可见的项目不移动它的位置", async () => {
  const host = replayHost();
  host.pickFolder = async () => "Z:/qa-gamma";
  render(<App host={host} />);
  await waitFor(() => expect(projectNames()).toEqual(["qa-alpha", "qa-beta", "qa-gamma"]));
  await waitFor(() => expect(storedPrefs().projectOrder).toHaveLength(3));
  const lists = () => host.calls.filter((c) => c.method === "runtime.listSessions").length;
  const before = lists();

  fireEvent.click(screen.getByTitle("打开项目…"));
  await waitFor(() => expect(lists()).toBe(before + 1));
  expect(projectNames()).toEqual(["qa-alpha", "qa-beta", "qa-gamma"]);
  expect(storedPrefs().projectOrder).toEqual(["z:\\qa-alpha", "z:\\qa-beta", "z:\\qa-gamma"]);
});

it("旧数据（projectSort activity、无 projectOrder）迁移为手动并保持升级前的顺序", async () => {
  localStorage.setItem(
    "nocturne.desktop.prefs.v1",
    JSON.stringify({ pinned: [], projects: ["Z:/manual"], hidden: [], projectSort: "activity" }),
  );
  const host = replayHost();
  render(<App host={host} />);
  await waitFor(() =>
    expect(storedPrefs().projectOrder).toEqual([
      "z:\\qa-alpha",
      "z:\\qa-beta",
      "z:\\qa-gamma",
      "z:\\manual",
    ]),
  );
  expect(storedPrefs().projectSort).toBe("manual");
  expect(projectNames()).toEqual(["qa-alpha", "qa-beta", "qa-gamma", "manual"]);
});

/** 等这一拍已排队的 promise 链与 React 更新跑完：setImmediate 在微任务清空后执行，不猜墙钟 */
const flushAsync = () =>
  act(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

it("一次切换只刷新一次会话列表", async () => {
  const host = replayHost();
  render(<App host={host} />);
  await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ });
  const lists = () => host.calls.filter((c) => c.method === "runtime.listSessions").length;
  const boot = lists();
  expect(boot).toBeGreaterThan(0);

  fireEvent.click(screen.getByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("gamma 正文");
  await waitFor(() => expect(lists()).toBe(boot + 1));
  // 切换只应触发一次刷新：把这一拍跑完仍没有第二次
  await flushAsync();
  expect(lists()).toBe(boot + 1);

  fireEvent.click(screen.getByRole("button", { name: /^beta (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("beta 正文");
  await waitFor(() => expect(lists()).toBe(boot + 2));
  await flushAsync();
  expect(lists()).toBe(boot + 2);
});

it("工具输出、思考增量和侧栏刷新复用 App 历史行", async () => {
  const started = (callId: string, name: string, input: object) => ({
    type: "tool.started",
    payload: { callId, name, input, subjects: [], permission: { action: "allow", source: "rule" } },
  });
  const completed = (callId: string, name: string) => ({
    type: "tool.completed",
    payload: { callId, name, status: "ok", modelContent: "完成", durationMs: 5 },
  });
  const host = replayHost([], undefined, undefined, undefined, (id) =>
    id !== "gamma"
      ? []
      : [
          {
            type: "message.assistant",
            payload: {
              messageId: "history-reply",
              content: [{ type: "text", text: "历史正文" }],
              toolCalls: [],
              finishReason: "stop",
            },
          },
          started("old-read", "session_read", { sessionId: "beta" }),
          completed("old-read", "session_read"),
          {
            type: "session.dispatched",
            payload: { dispatchId: "d1", targetSessionId: "beta", action: "start" },
          },
          {
            type: "message.user",
            payload: {
              messageId: "history-report",
              content: [{ type: "text", text: "收到会话回报" }],
              sessionReport: {
                dispatchId: "d1",
                targetSessionId: "beta",
                kind: "final",
                status: "idle",
                turnOutcome: "done",
              },
            },
          },
          started("live-shell", "shell", { command: "git status" }),
        ],
  );
  const entryRenders = vi.fn<(key: string) => void>();
  entryRenderProbe.record = (entry) => entryRenders(entry.key);
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const stream = await screen.findByRole("region", { name: "会话消息" });
  await within(stream).findByText("历史正文");
  const shell = await within(stream).findByRole("article", { name: "工具 shell" });
  const history = new Set(["u:user-gamma", "a:history-reply", "t:old-read", "u:history-report"]);
  const historicalRenders = () =>
    entryRenders.mock.calls.map(([key]) => key).filter((key) => history.has(key));
  expect(new Set(historicalRenders())).toEqual(history);
  const backend = host.calls.find(
    (call) => call.method === "runtime.resumeSession" && call.params.sessionId === "gamma",
  );
  if (backend === undefined) throw new Error("缺少会话后台");
  await flushAsync();
  const emit = (event: object) =>
    act(async () => {
      host.emitEvent(backend.backendId, "gamma", {
        seq: undefined,
        afterSeq: 7,
        runId: "live",
        ...event,
      });
    });
  entryRenders.mockClear();
  await emit({
    type: "tool.progress",
    eseq: 1,
    payload: { callId: "live-shell", stream: "stdout", chunk: "新工具输出" },
  });
  expect(within(shell).getByText("新工具输出")).toBeTruthy();
  expect(historicalRenders(), "工具输出").toEqual([]);
  entryRenders.mockClear();
  await emit({
    type: "message.assistant.delta",
    eseq: 2,
    payload: { messageId: "live-think", kind: "reasoning", delta: "分析新输出" },
  });
  expect(historicalRenders(), "思考增量").toEqual([]);
  const thinking = stream.querySelector(".think-h");
  if (thinking === null) throw new Error("缺少新思考行");
  fireEvent.click(thinking);
  expect(within(stream).getByText("分析新输出")).toBeTruthy();
  entryRenders.mockClear();
  const alpha = host.sessions.find((item) => item.id === "alpha");
  if (alpha === undefined) throw new Error("缺少侧栏会话");
  alpha.firstText = "侧栏新标题";
  await act(async () => host.providerNotify(backend.backendId, "runtime.providersChanged"));
  await screen.findByRole("button", { name: "侧栏新标题" });
  expect(historicalRenders(), "侧栏刷新").toEqual([]);

  const beta = host.sessions.find((item) => item.id === "beta");
  if (beta === undefined) throw new Error("缺少工具引用的会话");
  beta.firstText = "工具引用新标题";
  entryRenders.mockClear();
  await act(async () => host.providerNotify(backend.backendId, "runtime.providersChanged"));
  expect(await within(stream).findByText("工具引用新标题")).toBeTruthy();
  expect(new Set(historicalRenders())).toEqual(new Set(["t:old-read"]));
});

// ── 自动更新（ADR-0050 第 3 节）──────────────────────────────

/** 让假宿主的更新检查返回一个可用的新版本 */
function serveUpdate(
  host: ReturnType<typeof replayHost>,
  opts?: {
    version?: string;
    notes?: string | null;
    changelog?: { version: string; notes: string }[];
    failInstall?: unknown;
    onInstall?: (
      onProgress?: (downloaded: number, total: number | undefined) => void,
    ) => Promise<void>;
  },
) {
  const install = vi.fn(async (onProgress?: (d: number, t: number | undefined) => void) => {
    if (opts?.onInstall !== undefined) {
      await opts.onInstall(onProgress);
      return;
    }
    if (opts?.failInstall !== undefined) throw opts.failInstall;
  });
  host.checkUpdate = async () => ({
    version: opts?.version ?? "9.9.9",
    notes: opts?.notes === undefined ? "### 修复\n- 修好了一些事" : opts.notes,
    ...(opts?.changelog !== undefined ? { changelog: opts.changelog } : {}),
    downloadAndInstall: install,
  });
  return install;
}

it("发现新版本时弹出跨版本更新日志弹窗（无 .updbar）；「稍后」与 Esc 关闭弹窗", async () => {
  const host = replayHost();
  host.appVersion = async () => "0.48.0";
  serveUpdate(host, {
    version: "0.50.0",
    notes: "### 桌面端\n- 新增 A",
    changelog: [
      { version: "0.48.0", notes: "- 旧版" },
      { version: "0.49.0", notes: "### 桌面端\n- 改进 B" },
      { version: "0.50.0", notes: "### 桌面端\n- 新增 A" },
    ],
  });
  const { unmount } = render(<App host={host} />);
  const dialog = await screen.findByRole("dialog", { name: "发现新版本 v0.50.0" });
  expect(document.querySelector(".updbar")).toBeNull();
  expect(screen.queryByRole("status", { name: "发现新版本" })).toBeNull();
  // 按版本从新到旧列出当前版本（不含）到最新版本（含）之间的小标题
  const subheadings = within(dialog)
    .getAllByRole("heading", { level: 4 })
    .map((el) => el.textContent);
  expect(subheadings).toEqual(["v0.50.0", "v0.49.0"]);
  expect(dialog.textContent).toContain("新增 A");
  expect(dialog.textContent).toContain("改进 B");
  expect(dialog.textContent).not.toContain("旧版");

  // 「稍后」关闭本次运行弹窗；pendingUpdate 仍留在 prefs 里，下次启动再提示
  fireEvent.click(within(dialog).getByRole("button", { name: "稍后" }));
  expect(screen.queryByRole("dialog", { name: "发现新版本 v0.50.0" })).toBeNull();
  const stored = JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
    pendingUpdate?: { version?: string; changelog?: { version: string }[] };
  };
  expect(stored.pendingUpdate?.version).toBe("0.50.0");
  expect(stored.pendingUpdate?.changelog?.map((e) => e.version)).toEqual(["0.50.0", "0.49.0"]);

  // 下次启动从 pendingNotice() 恢复弹窗，按 Esc 关闭
  unmount();
  render(<App host={host} />);
  const reopened = await screen.findByRole("dialog", { name: "发现新版本 v0.50.0" });
  expect(reopened).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "发现新版本 v0.50.0" })).toBeNull();
});

it("自动检查失败不出 UI，原因写进外壳日志", async () => {
  const host = replayHost();
  host.checkUpdate = async () => {
    throw new Error("endpoint 404");
  };
  render(<App host={host} />);
  await screen.findByLabelText("消息输入");
  await waitFor(() =>
    expect(host.shellLog.some((line) => line.includes("endpoint 404"))).toBe(true),
  );
  expect(document.querySelector(".updbar")).toBeNull();
  expect(screen.queryByRole("dialog", { name: /^发现新版本/ })).toBeNull();
});

it("有运行中的会话时点「立即更新」先在弹窗内确认，「取消」回到更新日志", async () => {
  const host = replayHost();
  const install = serveUpdate(host);
  render(<App host={host} />);
  // alpha 有未决权限卡片 → 非 idle
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "权限确认" });
  const dialog = await screen.findByRole("dialog", { name: "发现新版本 v9.9.9" });
  fireEvent.click(within(dialog).getByRole("button", { name: "立即更新" }));
  expect(dialog.textContent).toMatch(/将中断\s*1\s*个正在运行的会话/);
  // 取消：留在同一个弹窗并回到更新日志、没有开始安装
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(dialog.textContent).not.toContain("将中断");
  expect(within(dialog).getByRole("heading", { level: 4, name: "v9.9.9" })).toBeTruthy();
  expect(dialog.textContent).toContain("修好了一些事");
  expect(install).not.toHaveBeenCalled();
  // 确认后真正下载安装
  fireEvent.click(within(dialog).getByRole("button", { name: "立即更新" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "继续更新" }));
  await waitFor(() => expect(install).toHaveBeenCalled());
});

it("没有运行中的会话时直接下载安装；下载中禁用 Esc/遮罩，失败留在弹窗并可重试", async () => {
  const host = replayHost();
  let finishInstall!: () => void;
  let rejectNext = true;
  const install = serveUpdate(host, {
    onInstall: (onProgress) =>
      new Promise<void>((resolve, reject) => {
        onProgress?.(5 * 1048576, 10 * 1048576);
        finishInstall = () => {
          if (rejectNext) {
            reject(new Error("Invalid encoding in minisign data"));
          } else {
            resolve();
          }
        };
      }),
  });
  render(<App host={host} />);
  const dialog = await screen.findByRole("dialog", { name: "发现新版本 v9.9.9" });
  // gamma 会话是 idle；不打开任何会话也没有 running Turn
  fireEvent.click(within(dialog).getByRole("button", { name: "立即更新" }));
  expect(dialog.textContent).not.toContain("将中断");
  // 下载期间显示进度且隐藏按钮，Esc 与点遮罩均不关闭
  await waitFor(() => expect(dialog.textContent).toContain("已下载 5 / 10 MB"));
  expect(within(dialog).queryByRole("button")).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  const backdrop = dialog.parentElement;
  if (backdrop !== null) fireEvent.mouseDown(backdrop);
  expect(screen.getByRole("dialog", { name: "发现新版本 v9.9.9" })).toBeTruthy();

  finishInstall();
  await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  // 界面只显示中文说明，原始英文信息进外壳日志，按钮换成「稍后」「重试」
  await waitFor(() => expect(dialog.textContent).toContain("签名校验失败，已取消安装"));
  expect(dialog.textContent).not.toContain("minisign");
  expect(host.shellLog.some((line) => line.includes("Invalid encoding in minisign data"))).toBe(
    true,
  );
  expect(within(dialog).getByRole("button", { name: "稍后" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "重试" })).toBeTruthy();
  // pendingUpdate 恢复，下次启动仍提示
  const stored = JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
    pendingUpdate?: { version?: string };
  };
  expect(stored.pendingUpdate?.version).toBe("9.9.9");
  rejectNext = false;
  fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
  finishInstall();
  await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
});

it("设置 › 常规 手动检查发现新版本也打开更新弹窗；按 Esc 只关闭弹窗不退出设置", async () => {
  localStorage.setItem("nocturne.desktop.prefs.v1", JSON.stringify({ autoUpdate: false }));
  const host = replayHost();
  serveUpdate(host, {
    version: "1.2.0",
    notes: "### 修复\n- 手动检查发现的新版",
  });
  render(<App host={host} />);
  await screen.findByLabelText("消息输入");
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  fireEvent.click(await screen.findByRole("button", { name: "检查更新" }));
  const dialog = await screen.findByRole("dialog", { name: "发现新版本 v1.2.0" });
  expect(dialog.textContent).toContain("手动检查发现的新版");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: "发现新版本 v1.2.0" })).toBeNull();
  expect(screen.getByRole("navigation", { name: "设置" })).toBeTruthy();
});

/** 后台会话的一条实时 turn.completed（time 用给定时刻，算用时） */
const turnError = (at: string, message = "服务商响应流中途断开，已重试 4 次仍失败") => ({
  type: "turn.completed",
  time: at,
  payload: {
    reason: "error",
    steps: 4,
    usage: { inputTokens: 1, outputTokens: 1 },
    error: { code: "stream_aborted", message },
  },
});

it("后台会话出错时发系统通知 + 任务栏闪烁 + 侧栏留痕；点通知切回该会话并撤掉（ADR-0056）", async () => {
  const host = replayHost();
  render(<App host={host} />);
  // 打开 alpha（订阅上）再切到 gamma：alpha 成为后台会话，仍然收事件
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  fireEvent.click(screen.getByRole("button", { name: /^gamma (?:会话|正文)/ }));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("gamma 正文"),
    ).toBeTruthy(),
  );
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少 alpha 的后台");
  // 窗口失焦（用户去看别的东西了）后 alpha 出错
  act(() => {
    fireEvent(window, new Event("blur"));
    host.emitEvent(backendId, "alpha", turnError("2026-10-04T00:26:00Z"));
  });
  await waitFor(() => expect(host.notifications).toHaveLength(1));
  expect(host.notifications[0]).toEqual({
    sessionId: "alpha",
    title: "alpha 正文",
    body: "出错停止，用时 26 分钟：服务商响应流中途断开，已重试 4 次仍失败",
    sound: true,
  });
  expect(host.attention.count).toBe(1);
  // 侧栏留痕：alpha 行出错标签；当前会话 gamma 不受影响
  const errRow = screen.getByText("出错").closest(".item");
  if (!(errRow instanceof HTMLElement)) throw new Error("缺少出错标签所在行");
  expect(errRow.textContent).toContain("alpha 会话");
  // 点通知：切到 alpha、撤掉通知、清掉留痕
  act(() => host.activateNotification("alpha"));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("alpha 正文"),
    ).toBeTruthy(),
  );
  await waitFor(() => expect(screen.queryByText("出错")).toBeNull());
  expect(host.dismissed).toContain("alpha");
});

it("PR 只在概览可见且收到实时轮次结束时带 afterTurn，包括外部 agent", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    const host = replayHost(
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      false,
      ({ method }) =>
        method === "runtime.sessionPullRequests" ? { result: { items: [] } } : undefined,
    );
    render(<App host={host} />);
    fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
    await screen.findByRole("region", { name: "会话消息" });
    const calls = () => host.calls.filter((c) => c.method === "runtime.sessionPullRequests");
    expect(calls()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "会话概览" }));
    await waitFor(() => expect(calls()).toHaveLength(1));
    expect(calls()[0]?.params).toEqual({ sessionId: "alpha" });
    const id = calls()[0]?.backendId;
    if (id === undefined) throw new Error("缺少概览查询的后台");
    act(() => host.emitEvent(id, "alpha", turnError("2026-12-25T01:00:00Z")));
    await waitFor(() => expect(calls()).toHaveLength(2));
    act(() =>
      host.emitEvent(id, "alpha", {
        type: "external.turn_completed",
        time: "2026-12-25T01:01:00Z",
        payload: { recipe: "pi", stopReason: "end_turn" },
      }),
    );
    await waitFor(() => expect(calls()).toHaveLength(3));
    for (const call of calls().slice(1))
      expect(call.params).toEqual({ sessionId: "alpha", afterTurn: true });
  } finally {
    focus.mockRestore();
  }
});

it("前台正看着的会话出错不发通知；重放读到的 turn.completed 也不发（ADR-0056）", async () => {
  // 回放里带一条 turn.completed(error)：打开 alpha 时它就是历史，不提醒也不留痕
  const host = replayHost(undefined, undefined, undefined, undefined, (id) =>
    id === "alpha" ? [turnError("2026-10-04T00:26:00Z")] : [],
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  expect(host.notifications).toHaveLength(0);
  expect(screen.queryByText("出错")).toBeNull();

  // 在看（有焦点 + 正显示 alpha）时来的实时错误同样不提醒
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少 alpha 的后台");
  act(() => {
    fireEvent(window, new Event("focus"));
    host.emitEvent(backendId, "alpha", turnError("2026-10-04T01:00:00Z"));
  });
  await waitFor(() =>
    expect(host.calls.filter((c) => c.method === "session.subscribe").length).toBeGreaterThan(0),
  );
  expect(host.notifications).toHaveLength(0);
  expect(screen.queryByText("出错")).toBeNull();
});

it("后台会话正常跑完只给标签、不打扰；切到该会话后标签消失（ADR-0056）", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  fireEvent.click(screen.getByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少 alpha 的后台");
  act(() => {
    fireEvent(window, new Event("blur"));
    host.emitEvent(backendId, "alpha", {
      type: "turn.completed",
      time: "2026-10-04T00:00:10Z",
      payload: { reason: "done", steps: 12, usage: { inputTokens: 1, outputTokens: 1 } },
    });
  });
  // 10 秒不到缺省阈值 60 秒：不通知，但侧栏照样留痕
  await waitFor(() => expect(screen.getByText("已完成")).toBeTruthy());
  expect(host.notifications).toHaveLength(0);
  const doneRow = screen.getByText("已完成").closest(".item");
  if (!(doneRow instanceof HTMLElement)) throw new Error("缺少已完成标签所在行");
  expect(doneRow.textContent).toContain("alpha 会话");
  fireEvent.click(doneRow);
  await waitFor(() => expect(screen.queryByText("已完成")).toBeNull());
});

it("设置页盖住会话时仍通知；设置页获焦不撤销，返回会话才撤销", async () => {
  const host = replayHost();
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await screen.findByRole("navigation", { name: "设置" });
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少 alpha 的后台");
  host.dismissed.length = 0;
  act(() => {
    fireEvent(window, new Event("focus"));
    host.emitEvent(backendId, "alpha", turnError("2026-10-04T00:26:00Z"));
  });
  await waitFor(() => expect(host.notifications).toHaveLength(1));
  act(() => fireEvent(window, new Event("focus")));
  expect(host.dismissed).not.toContain("alpha");
  act(() => host.activateNotification("alpha"));
  await waitFor(() => expect(host.dismissed).toContain("alpha"));
  expect(screen.queryByRole("navigation", { name: "设置" })).toBeNull();
});

it("定时任务页：立即运行先刷新会话列表再打开新会话；历史指向已删除会话时留在定时任务页并提示", async () => {
  const host = replayHost();
  render(<App host={host} />);
  await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ });

  fireEvent.click(screen.getByRole("button", { name: /^定时任务/ }));
  const page = await screen.findByRole("region", { name: "定时任务" });
  fireEvent.click(await within(page).findByRole("button", { name: /每日提交汇总/ }));
  await within(page).findByDisplayValue("每日提交汇总");

  // 1) 历史里指向已删除会话：留在定时任务页并提示「这次运行的会话已删除」
  fireEvent.click(within(page).getByRole("tab", { name: "历史" }));
  fireEvent.click(await within(page).findByRole("button", { name: "打开会话 →" }));
  expect(await within(page).findByRole("alert")).toHaveProperty(
    "textContent",
    "这次运行的会话已删除",
  );
  expect(screen.getByRole("region", { name: "定时任务" })).toBeTruthy();

  // 2) 立即运行：新建的会话尚不在旧 sessions 中，先刷新列表再打开该会话并关闭定时任务页
  fireEvent.click(within(page).getByRole("button", { name: "立即运行" }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "定时任务" })).toBeNull());
  const stream = await screen.findByRole("region", { name: "会话消息" });
  expect(await within(stream).findByText("sched-run-1 正文")).toBeTruthy();
});

it("定时任务页：会话概览与右侧面板按钮置灰，回到会话后恢复", async () => {
  const host = replayHost();
  render(
    <WindowFrame host={host}>
      <App host={host} />
    </WindowFrame>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  await waitFor(() => expect(button("右侧面板").disabled).toBe(false));
  expect(button("会话概览").disabled).toBe(false);

  fireEvent.click(screen.getByRole("button", { name: /^定时任务/ }));
  await screen.findByRole("region", { name: "定时任务" });
  expect(button("右侧面板").disabled).toBe(true);
  expect(button("会话概览").disabled).toBe(true);

  fireEvent.click(screen.getByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await waitFor(() => expect(screen.queryByRole("region", { name: "定时任务" })).toBeNull());
  expect(button("右侧面板").disabled).toBe(false);
  expect(button("会话概览").disabled).toBe(false);
});

function archiveSessionRow(title: string) {
  const row = [...document.querySelectorAll<HTMLElement>(".irow")].find((element) =>
    (element.textContent ?? "").startsWith(title),
  );
  if (row === undefined) throw new Error(`缺少会话行 ${title}`);
  const menu = row.querySelector<HTMLButtonElement>(".imenu");
  if (menu === null) throw new Error(`缺少会话菜单 ${title}`);
  fireEvent.click(menu);
  fireEvent.click(screen.getByRole("button", { name: "归档" }));
}

function fakeSession(
  id: string,
  cwd: string,
  firstText: string,
  mtimeMs: number,
  archivedAt?: string,
): SessionSummary & { archivedAt?: string } {
  return {
    id,
    createdAt: "2026-10-01T00:00:00Z",
    cwd,
    workspaceRoot: cwd,
    model: { provider: "test", model: "cheap" },
    mtimeMs,
    firstText,
    ...(archivedAt === undefined ? {} : { archivedAt }),
  };
}

it("切换会话保留未发送草稿，发送或归档后不再填入", async () => {
  const host = replayHost();
  render(<App host={host} />);
  async function open(id: string) {
    fireEvent.click(
      await screen.findByRole("button", { name: new RegExp("^" + id + " (?:会话|正文)") }),
    );
    await within(await screen.findByRole("region", { name: "会话消息" })).findByText(id + " 正文");
    return screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  }
  const draft = "这条先留在 gamma";
  fireEvent.change(await open("gamma"), { target: { value: draft } });
  await open("alpha");
  expect((await open("gamma")).value).toBe(draft);

  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        ({ method, params }) =>
          method === "session.submit" && params.sessionId === "gamma" && params.text === draft,
      ),
    ).toBe(true),
  );
  await open("alpha");
  const restored = await open("gamma");
  expect(restored.value).toBe("");
  fireEvent.change(restored, { target: { value: "归档时丢弃这条" } });
  archiveSessionRow("gamma");
  await waitFor(() => expect(screen.queryByRole("button", { name: /^gamma 会话/ })).toBeNull());

  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  fireEvent.click(within(nav).getByRole("button", { name: "已归档的会话" }));
  const title = await screen.findByRole("button", { name: "gamma 会话" });
  const row = title.closest(".archive-row");
  if (!(row instanceof HTMLElement)) throw new Error("缺少 gamma 的归档行");
  fireEvent.click(within(row).getByRole("button", { name: "恢复" }));
  await waitFor(() => expect(title.isConnected).toBe(false));
  fireEvent.keyDown(window, { key: "Escape" });
  expect((await open("gamma")).value).toBe("");
});

it("从侧栏移除项目时清除会话草稿，并保留其他项目的草稿", async () => {
  const host = replayHost();
  host.pickFolder = async () => "Z:/qa-gamma";
  render(<App host={host} />);
  async function open(id: string) {
    fireEvent.click(
      await screen.findByRole("button", { name: new RegExp("^" + id + " (?:会话|正文)") }),
    );
    await within(await screen.findByRole("region", { name: "会话消息" })).findByText(id + " 正文");
    return screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  }
  fireEvent.change(await open("alpha"), { target: { value: "保留 alpha" } });
  fireEvent.change(await open("gamma"), { target: { value: "移除 gamma" } });
  fireEvent.contextMenu(screen.getByRole("button", { name: "qa-gamma" }));
  fireEvent.click(await screen.findByRole("button", { name: "从列表移除" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: /^gamma 会话/ })).toBeNull());
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息输入").value).toBe("");

  expect((await open("alpha")).value).toBe("保留 alpha");
  fireEvent.click(screen.getByTitle("打开项目…"));
  expect((await open("gamma")).value).toBe("");
});

it("会话菜单归档：移除置顶、行消失，全部归档后项目节点仍保留（ADR-0080）", async () => {
  const host = replayHost();
  host.sessions.splice(
    0,
    host.sessions.length,
    fakeSession("a1", "Z:/shared", "一号会话", 300),
    fakeSession("a2", "Z:/shared", "二号会话", 200),
  );
  localStorage.setItem(
    "nocturne.desktop.prefs.v1",
    JSON.stringify({ pinned: ["a2"], projects: [], hidden: [], expanded: [], collapsed: [] }),
  );
  render(<App host={host} />);
  await screen.findByText("一号会话");
  expect(screen.getByText("二号会话")).toBeTruthy();

  archiveSessionRow("二号会话");
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "runtime.archiveSession" && call.params.sessionId === "a2",
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(screen.queryByText("二号会话")).toBeNull());
  const stored = JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
    pinned?: string[];
  };
  expect(stored.pinned).toEqual([]);

  archiveSessionRow("一号会话");
  await waitFor(() => expect(screen.queryByText("一号会话")).toBeNull());
  await waitFor(() => {
    expect(
      Array.from(document.querySelectorAll<HTMLElement>("[data-project-key]")).some(
        (element) => element.dataset.projectKey === "z:\\shared",
      ),
    ).toBe(true);
  });
});

it("归档当前会话后依次跳到同项目下一条（含折叠）、同项目上一条、侧栏第一条、新会话页", async () => {
  const host = replayHost();
  host.sessions.splice(
    0,
    host.sessions.length,
    fakeSession("p1", "Z:/proj", "p1 会话", 700),
    fakeSession("p2", "Z:/proj", "p2 会话", 600),
    fakeSession("p3", "Z:/proj", "p3 会话", 500),
    fakeSession("p4", "Z:/proj", "p4 会话", 400),
    fakeSession("p5", "Z:/proj", "p5 会话", 300),
    fakeSession("p6", "Z:/proj", "p6 会话", 200),
    fakeSession("p7", "Z:/proj", "p7 会话", 150),
    fakeSession("g1", "Z:/other", "g1 会话", 100),
  );
  render(<App host={host} />);

  // 1. 中间一条（p2）→ 同项目下一条（p3）
  fireEvent.click(await screen.findByRole("button", { name: /^p2 (?:会话|正文)/ }));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("p2 正文"),
    ).toBeTruthy(),
  );
  archiveSessionRow("p2");
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("p3 正文"),
    ).toBeTruthy(),
  );

  // 2. 显示的最后一条（p6）且折叠里还有（p7）→ 同项目折叠里的下一条（p7）
  expect(screen.getByRole("button", { name: "展开显示（还有 1 个）" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^p7 (?:会话|正文)/ })).toBeNull();
  fireEvent.click(await screen.findByRole("button", { name: /^p6 (?:会话|正文)/ }));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("p6 正文"),
    ).toBeTruthy(),
  );
  archiveSessionRow("p6");
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("p7 正文"),
    ).toBeTruthy(),
  );

  // 3. 真正的最后一条（p7）→ 同项目的上一条（p5）
  archiveSessionRow("p7");
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("p5 正文"),
    ).toBeTruthy(),
  );

  cleanup();
  const second = replayHost();
  second.sessions.splice(
    0,
    second.sessions.length,
    fakeSession("q1", "Z:/one", "q1 会话", 300),
    fakeSession("q0", "Z:/two", "q0 置顶", 250),
    fakeSession("r1", "Z:/two", "r1 会话", 200),
    fakeSession("r2", "Z:/two", "r2 会话", 100),
  );
  localStorage.setItem(
    "nocturne.desktop.prefs.v1",
    JSON.stringify({ pinned: ["q0"], projects: [], hidden: [], expanded: [], collapsed: [] }),
  );
  render(<App host={second} />);
  // 不显示在项目行里的置顶会话（q0，属于 Z:/two）→ 同项目第一条（r1，而非排在前面的 Z:/one 的 q1）
  fireEvent.click(await screen.findByRole("button", { name: /^q0 (?:置顶|正文)/ }));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("q0 正文"),
    ).toBeTruthy(),
  );
  archiveSessionRow("q0");
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("r1 正文"),
    ).toBeTruthy(),
  );

  fireEvent.click(await screen.findByRole("button", { name: /^q1 (?:会话|正文)/ }));
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("q1 正文"),
    ).toBeTruthy(),
  );
  archiveSessionRow("q1");
  // 4. 同项目只有这一条且侧栏有别的会话：切到侧栏第一条（r1）
  await waitFor(() =>
    expect(
      within(screen.getByRole("region", { name: "会话消息" })).getByText("r1 正文"),
    ).toBeTruthy(),
  );

  cleanup();
  const last = replayHost();
  last.sessions.splice(0, last.sessions.length, fakeSession("z1", "Z:/only", "z1 会话", 100));
  render(<App host={last} />);
  fireEvent.click(await screen.findByRole("button", { name: /^z1 (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("z1 正文");
  archiveSessionRow("z1");
  // 5. 整个侧栏没有别的会话：回到新会话页
  expect(await screen.findByText("有什么可以帮你？")).toBeTruthy();
  const heroMark = document.querySelector(".hero-mark svg");
  expect(heroMark?.getAttribute("width")).toBe("36");
  expect(heroMark?.getAttribute("height")).toBe("36");
  await waitFor(() => expect(screen.queryByRole("region", { name: "会话消息" })).toBeNull());
});

it("有待发输入的会话提前禁用归档（行状态仍为空闲）", async () => {
  const host = replayHost();
  host.sessions.splice(
    0,
    host.sessions.length,
    fakeSession("waiting", "Z:/waiting", "waiting 会话", 100),
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^waiting (?:会话|正文)/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("waiting 正文");
  const waitingBackend = host.calls.find(
    (call) => call.method === "runtime.resumeSession" && call.params.sessionId === "waiting",
  )?.backendId;
  if (waitingBackend === undefined) throw new Error("缺少 waiting 后台");
  act(() => {
    host.emitEvent(waitingBackend, "waiting", {
      type: "input.pending",
      time: "2026-10-04T00:00:02Z",
      payload: {
        items: [{ id: "p1", text: "待发", mode: "queue", attachments: [] }],
        paused: false,
      },
    });
  });
  await waitFor(() => {
    const row = screen.getByRole("button", { name: /^waiting (?:会话|正文)/ }).closest(".irow");
    const menu = row?.querySelector<HTMLButtonElement>(".imenu");
    if (menu === null || menu === undefined) throw new Error("缺少等待会话菜单");
    fireEvent.click(menu);
  });
  expect((screen.getByRole("button", { name: "归档" }) as HTMLButtonElement).disabled).toBe(true);
});

it("设置 › 已归档的会话：分组包含隐藏项目，恢复取消 hidden 且不置顶，点标题离开设置并打开", async () => {
  const host = replayHost();
  host.sessions.splice(
    0,
    host.sessions.length,
    fakeSession("v1", "Z:/secret", "隐藏项目会话", 200, "2026-10-04T11:00:00Z"),
    fakeSession("v2", "Z:/visible", "可见项目会话", 100, "2026-10-04T10:00:00Z"),
  );
  localStorage.setItem(
    "nocturne.desktop.prefs.v1",
    JSON.stringify({
      pinned: ["v1"],
      hidden: ["Z:/secret"],
      projects: [],
      expanded: [],
      collapsed: [],
    }),
  );
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  fireEvent.click(within(nav).getByRole("button", { name: "已归档的会话" }));
  const page = await screen.findByRole("heading", { name: "已归档的会话" });
  const root = page.closest(".spage") as HTMLElement;
  expect(within(root).getByText("secret")).toBeTruthy();
  expect(within(root).getByText("visible")).toBeTruthy();
  expect(
    (within(root).getByRole("textbox", { name: "搜索" }) as HTMLInputElement).getAttribute(
      "placeholder",
    ),
  ).toBeNull();

  const archivedRow = within(root).getByText("隐藏项目会话").closest(".archive-row");
  if (archivedRow === null) throw new Error("缺少归档行");
  fireEvent.click(within(archivedRow as HTMLElement).getByRole("button", { name: "恢复" }));
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "runtime.unarchiveSession" && call.params.sessionId === "v1",
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(screen.queryByText("隐藏项目会话")).toBeNull());
  const stored = JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
    pinned?: string[];
    hidden?: string[];
  };
  expect(stored.pinned).toEqual([]);
  expect(stored.hidden).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "可见项目会话" }));
  await waitFor(() => expect(screen.queryByRole("heading", { name: "已归档的会话" })).toBeNull());
  await waitFor(() =>
    expect(
      host.calls.some(
        (call) => call.method === "runtime.resumeSession" && call.params.sessionId === "v2",
      ),
    ).toBe(true),
  );
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("v2 正文");
  // 打开归档会话后侧栏没有选中行；发消息由 Core 自动恢复
  expect(document.querySelector(".tree .item.on")).toBeNull();
});

it("设置 › 浏览器「重启应用」与关闭窗口共用待发输入提醒：取消留下，确认调 restartApp，无待发直接重启", async () => {
  const host = replayHost();
  const restartApp = vi.fn(async () => undefined);
  host.restartApp = restartApp;
  host.agentBrowser = {
    watch: () => Promise.resolve({ shellGeneration: 1, revision: 0, enabled: true, tabs: [] }),
    uiState: async () => undefined,
    presented: async () => undefined,
    control: async () => ({ revision: 1 }),
    dialog: async () => undefined,
    status: async () => ({ enabled: true, restartRequired: true }),
    setEnabled: async (enabled) => ({ enabled, restartRequired: true }),
  };
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^alpha (?:会话|正文)/ }));
  await screen.findByRole("region", { name: "会话消息" });
  const backendId = host.calls.find(
    (c) => c.method === "runtime.resumeSession" && c.params.sessionId === "alpha",
  )?.backendId;
  if (backendId === undefined) throw new Error("缺少 alpha 的后台");

  act(() => {
    host.emitEvent(backendId, "alpha", {
      type: "input.pending",
      time: "2026-10-04T00:00:02Z",
      payload: {
        items: [{ id: "p1", text: "待发 1", mode: "queue", attachments: [] }],
        paused: false,
      },
    });
  });

  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  const nav = await screen.findByRole("navigation", { name: "设置" });
  fireEvent.click(within(nav).getByRole("button", { name: /浏览器/ }));
  const restartBtn = await screen.findByRole("button", { name: "重启应用" });

  // 有待发输入时点「重启应用」：弹提醒，取消后留下
  fireEvent.click(restartBtn);
  const dialog = await screen.findByRole("dialog", { name: "还有 1 条没发出" });
  expect(within(dialog).getByRole("button", { name: "仍然重启" })).toBeTruthy();
  expect(restartApp).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getByRole("button", { name: "留在这里" }));
  expect(screen.queryByRole("dialog", { name: "还有 1 条没发出" })).toBeNull();
  expect(restartApp).not.toHaveBeenCalled();

  // 再次点击并确认「仍然重启」：调 restartApp
  fireEvent.click(restartBtn);
  fireEvent.click(
    within(await screen.findByRole("dialog", { name: "还有 1 条没发出" })).getByRole("button", {
      name: "仍然重启",
    }),
  );
  await waitFor(() => expect(restartApp).toHaveBeenCalledTimes(1));

  // 无待发输入时点「重启应用」：直接调 restartApp
  act(() => {
    host.emitEvent(backendId, "alpha", {
      type: "input.pending",
      time: "2026-10-04T00:00:03Z",
      payload: { items: [], paused: false },
    });
  });
  fireEvent.click(restartBtn);
  await waitFor(() => expect(restartApp).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("新会话页托盘与分支选择：普通对话不显示分支 chip，项目托盘显示当前分支，同目录 busy 时仍可选，发送首条消息传 branch，失败时保留草稿并显示错误（ADR-0085）", async () => {
  let failCreate = false;
  const host = replayHost([], undefined, undefined, (req) => {
    if (req.method === "runtime.createSession" && failCreate) {
      return { code: "invalid_command", message: "目标工作树目录已存在：Z:/qa-alpha-wt/conflict" };
    }
    return undefined;
  });

  const { container } = render(<App host={host} />);
  // 初始是普通对话草稿：托盘只有工作区，没有分支按钮
  const dirBtn = await screen.findByRole("button", { name: "切换目录" });
  expect(container.querySelector(".tray")?.contains(dirBtn)).toBe(true);
  expect(screen.queryByRole("button", { name: "选择分支" })).toBeNull();

  // 切换到项目 qa-alpha 草稿
  fireEvent.click(dirBtn);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /qa-alpha/ }));

  const projBranchBtn = await screen.findByRole("button", { name: "选择分支" });
  expect(container.querySelector(".tray")?.contains(projBranchBtn)).toBe(true);
  await waitFor(() => expect(projBranchBtn.textContent).toBe("main"));
  expect((projBranchBtn as HTMLButtonElement).disabled).toBe(false);

  // 打开分支菜单，选定新建分支但尚未发消息时不会调 createSession
  fireEvent.click(projBranchBtn);
  const menu = await screen.findByRole("menu");
  // 即使有工作树占用项，也未被禁用
  const occupiedOpt = within(menu).getByRole("menuitemradio", { name: "feat/auth" });
  expect((occupiedOpt as HTMLButtonElement).disabled).toBe(false);

  const searchInput = within(menu).getByRole("textbox");
  fireEvent.change(searchInput, { target: { value: "r1110e/new-feature" } });
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: "新建分支 r1110e/new-feature" }));
  expect(projBranchBtn.textContent).toBe("r1110e/new-feature");
  expect(host.calls.some((c) => c.method === "runtime.createSession")).toBe(false);

  // 模拟创建失败：输入草稿并发送，会话不创建，草稿保留，错误显示在 composer-error
  failCreate = true;
  const textarea = screen.getByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(textarea, { target: { value: "我的首条草稿消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("目标工作树目录已存在");
  expect(textarea.value).toBe("我的首条草稿消息");
  // ADR-0123 修订：错误提示归属 .cw（与输入卡片同列），位于托盘下方而非 .composer 底部
  const cw = document.querySelector(".cw");
  expect(cw).not.toBeNull();
  expect(alert.parentElement).toBe(cw);
  const cwChildren = Array.from(cw?.children ?? []).map((el) => el.className.split(" ")[0]);
  expect(cwChildren.indexOf("tray")).toBeGreaterThanOrEqual(0);
  expect(cwChildren.indexOf("composer-error")).toBeGreaterThan(cwChildren.indexOf("tray"));

  // 恢复成功后再发：createSession 收到 branch: { name: "r1110e/new-feature", create: true }
  failCreate = false;
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  await waitFor(() =>
    expect(
      host.calls.filter((c) => c.method === "runtime.createSession").at(-1)?.params,
    ).toMatchObject({
      cwd: "Z:/qa-alpha",
      workspaceRoot: "Z:/qa-alpha",
      branch: { name: "r1110e/new-feature", create: true },
    }),
  );
});

it("新会话发送后侧栏立即出现并选中、输入框显示中断；拒收回到新会话页后侧栏不留", async () => {
  const host = replayHost(
    [],
    undefined,
    (req) => req.method === "session.submit",
    undefined,
    undefined,
    true,
  );
  render(<App host={host} />);
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(field, { target: { value: "新会话首条" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));

  // createSession 返回后、session.submit 尚未返回：侧栏立即出现且选中，输入框可中断
  await waitFor(() => {
    const sidebar = document.querySelector("aside");
    expect(sidebar?.textContent).toContain("新会话首条");
    expect(sidebar?.querySelector(".item.on")?.textContent).toContain("新会话首条");
    expect(screen.getByRole("button", { name: "中断" })).toBeTruthy();
    expect(document.querySelector(".desktop-status")).toBeNull();
  });

  // 拒收：回到新会话页并恢复草稿，侧栏不再留下该会话
  const held = host.deferred.find((item) => item.request.method === "session.submit");
  if (held === undefined) throw new Error("缺少卡住的 submit");
  act(() => {
    held.reject("invalid_command", "图片超过 6400 万像素");
  });
  await waitFor(() => {
    expect(screen.getByLabelText<HTMLTextAreaElement>("消息输入").value).toBe("新会话首条");
    expect(screen.getByRole("alert").textContent).toContain("图片超过 6400 万像素");
    expect(document.querySelector("aside")?.textContent).not.toContain("新会话首条");
  });
});

it("创建失败发生在切走后，草稿只在原新会话页恢复", async () => {
  const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
  render(<App host={host} />);
  const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
  fireEvent.change(field, { target: { value: "保留原工作区的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送" }));
  const creation = await waitFor(() => {
    const request = host.deferred.find((item) => item.request.method === "runtime.createSession");
    if (request === undefined) throw new Error("没有待创建的会话");
    return request;
  });
  fireEvent.click(await screen.findByRole("button", { name: /^beta (?:会话|正文)/ }));
  await act(async () => creation.reject("io", "创建失败：合成夹具"));
  const region = await screen.findByRole("region", { name: "会话消息" });
  await within(region).findByText("beta 正文");
  expect(screen.getByLabelText<HTMLTextAreaElement>("消息输入").value).toBe("");
  expect(
    host.calls.filter(
      (call) => call.method === "session.submit" || call.method === "session.enqueueInput",
    ),
  ).toEqual([]);
  fireEvent.click(screen.getByRole("button", { name: "新会话" }));
  await waitFor(() =>
    expect(screen.getByLabelText<HTMLTextAreaElement>("消息输入").value).toBe("保留原工作区的草稿"),
  );
  expect(screen.getByRole("alert").textContent).toContain("创建失败：合成夹具");
});

describe("新会话拒收草稿", () => {
  const editor = () => screen.getByLabelText<HTMLTextAreaElement>("消息输入");
  const input = (value: string) => fireEvent.change(editor(), { target: { value } });
  const send = (value: string) => {
    input(value);
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
  };
  const held = (host: ReturnType<typeof replayHost>, method: string, index = 0) =>
    waitFor(() => {
      const request = host.deferred.filter((item) => item.request.method === method)[index];
      if (request === undefined) throw new Error(`缺少待处理的 ${method}`);
      return request;
    });
  const newDraft = async () => {
    fireEvent.click(screen.getByRole("button", { name: "新会话" }));
    await screen.findByRole("heading", { name: "有什么可以帮你？" });
  };
  const switchToBeta = async () => {
    fireEvent.click(await screen.findByRole("button", { name: /^beta (?:会话|正文)/ }));
    const region = await screen.findByRole("region", { name: "会话消息" });
    await within(region).findByText("beta 正文");
  };
  const chooseDirectory = async (name: RegExp) => {
    fireEvent.click(await screen.findByRole("button", { name: "切换目录" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  };
  const chooseAlpha = async () => {
    await chooseDirectory(/qa-alpha/);
    await screen.findByRole("heading", { name: /要在 qa-alpha 里做什么/ });
  };

  it("同页换目录后失败的草稿只在原工作区恢复一次", async () => {
    const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
    render(<App host={host} />);
    await screen.findByLabelText("消息输入");
    send("甲草稿");
    const creation = await held(host, "runtime.createSession");
    const original = editor();
    await chooseDirectory(/qa-alpha/);
    await act(async () => creation.reject("io", "创建失败甲"));
    await screen.findByRole("heading", { name: /要在 qa-alpha 里做什么/ });
    expect(editor()).toBe(original);
    expect.soft(editor().value).toBe("");
    expect.soft(screen.queryByText(/创建失败甲/)).toBeNull();
    await chooseDirectory(/普通对话/);
    await waitFor(() => expect(editor().value).toBe("甲草稿"));
    expect(screen.getByRole("alert").textContent).toContain("创建失败甲");
    input("");
    input("还未发送的文字");
    await chooseDirectory(/qa-alpha/);
    await screen.findByRole("heading", { name: /要在 qa-alpha 里做什么/ });
    expect(editor().value).toBe("还未发送的文字");
    input("");
    await chooseDirectory(/普通对话/);
    await screen.findByRole("heading", { name: "有什么可以帮你？" });
    expect(editor().value).toBe("");
  });

  it("发送清空输入时保留等待恢复的草稿，下次进入时才填回", async () => {
    const host = replayHost(
      [],
      undefined,
      (req) => req.method === "session.submit",
      undefined,
      undefined,
      true,
    );
    render(<App host={host} />);
    await screen.findByLabelText("消息输入");
    send("前一条");
    const first = await held(host, "session.submit");
    await switchToBeta();
    await newDraft();
    input("后一条");
    await act(async () => first.reject("io", "前一条被拒"));
    expect(editor().value).toBe("后一条");
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    const second = await held(host, "session.submit", 1);
    await act(async () => second.respond(null));
    await newDraft();
    expect(editor().value).toBe("前一条");
    expect(screen.getByRole("alert").textContent).toContain("前一条被拒");
    await switchToBeta();
    await newDraft();
    expect(editor().value).toBe("前一条");
  });

  it("连发失败按发送顺序恢复两条草稿，切走后或仍在原页都保留", async () => {
    using createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-draft");
    using revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    for (const leave of [true, false]) {
      const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
      let index = 0;
      host.pickImages = async () => [
        { name: `草稿附件${++index}.png`, data: new Uint8Array([index]) },
      ];
      const view = render(<App host={host} />);
      await screen.findByLabelText("消息输入");
      const attachWithMode = async (mode: "目标" | "计划", name: string) => {
        fireEvent.click(screen.getByRole("button", { name: "添加" }));
        const menu = await screen.findByRole("menu", { name: "添加" });
        fireEvent.click(within(menu).getByRole("menuitem", { name: mode }));
        fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
        await screen.findByRole("button", { name: `移除 ${name}` });
      };
      await attachWithMode("目标", "草稿附件1.png");
      send("第一条");
      await attachWithMode("计划", "草稿附件2.png");
      send("第二条");
      const creation = await held(host, "runtime.createSession");
      if (leave)
        fireEvent.click(await screen.findByRole("button", { name: /^beta (?:会话|正文)/ }));
      await act(async () => creation.reject("io", "两条都失败"));
      if (leave) {
        const region = await screen.findByRole("region", { name: "会话消息" });
        await within(region).findByText("beta 正文");
        await newDraft();
      }
      await waitFor(() => expect.soft(editor().value).toBe("第一条\n\n第二条"));
      expect(screen.getByRole("alert").textContent).toContain("两条都失败");
      expect(screen.getByRole("button", { name: "取消计划" })).toBeTruthy();
      expect(
        screen
          .getAllByRole("button", { name: /移除 草稿附件/ })
          .map((button) => button.getAttribute("aria-label")),
      ).toEqual(["移除 草稿附件1.png", "移除 草稿附件2.png"]);
      expect(host.calls.filter((call) => call.method === "runtime.createSession")).toHaveLength(1);
      view.unmount();
    }
    expect(revokeObjectUrl).toHaveBeenCalledTimes(createObjectUrl.mock.calls.length);
  });

  it("一直在原草稿页时失败只恢复一次，清空再回来仍为空", async () => {
    const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
    render(<App host={host} />);
    await screen.findByLabelText("消息输入");
    send("原页草稿");
    const creation = await held(host, "runtime.createSession");
    await act(async () => creation.reject("io", "原页失败"));
    expect(editor().value).toBe("原页草稿");
    expect(screen.getByRole("alert").textContent).toContain("原页失败");
    input("");
    await switchToBeta();
    await newDraft();
    expect(editor().value).toBe("");
  });

  it.each([true, false])(
    "已显示的草稿切换目录时保留输入且原目录无副本（改过：%s）",
    async (edited) => {
      using objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-draft");
      using revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
      host.pickImages = async () => [{ name: "随草稿移动.png", data: new Uint8Array([1]) }];
      const view = render(<App host={host} />);
      const field = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
      fireEvent.click(screen.getByRole("button", { name: "添加" }));
      const menu = await screen.findByRole("menu", { name: "添加" });
      fireEvent.click(within(menu).getByRole("menuitem", { name: "计划" }));
      fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
      await screen.findByRole("button", { name: "移除 随草稿移动.png" });
      send("甲草稿");
      const creation = await held(host, "runtime.createSession");
      await act(async () => creation.reject("io", "甲草稿失败"));
      await waitFor(() => expect(editor().value).toBe("甲草稿"));
      const value = edited ? "甲草稿，又补了一大段" : "甲草稿";
      if (edited) input(value);
      await chooseAlpha();
      expect(editor()).toBe(field);
      expect.soft(editor().value).toBe(value);
      expect.soft(screen.queryByRole("button", { name: "移除 随草稿移动.png" })).toBeTruthy();
      expect.soft(screen.queryByRole("button", { name: "取消计划" })).toBeTruthy();
      await chooseDirectory(/普通对话/);
      await screen.findByRole("heading", { name: "有什么可以帮你？" });
      expect.soft(editor().value).toBe(value);
      await chooseAlpha();
      input("");
      const attachment = screen.queryByRole("button", { name: "移除 随草稿移动.png" });
      if (attachment !== null) fireEvent.click(attachment);
      await chooseDirectory(/普通对话/);
      await screen.findByRole("heading", { name: "有什么可以帮你？" });
      expect(editor().value).toBe("");
      expect(screen.queryByRole("button", { name: "移除 随草稿移动.png" })).toBeNull();
      view.unmount();
      expect(revokeObjectUrl).toHaveBeenCalledTimes(objectUrl.mock.calls.length);
    },
  );

  it("已显示的草稿修改并移除附件后按卸载时的目录保存", async () => {
    using objectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture-draft");
    using revokeObjectUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const host = replayHost([], undefined, (req) => req.method === "runtime.createSession");
    host.pickImages = async () => [
      { name: "留下.png", data: new Uint8Array([1]) },
      { name: "删掉.png", data: new Uint8Array([2]) },
    ];
    const view = render(<App host={host} />);
    await screen.findByLabelText("消息输入");
    fireEvent.click(screen.getByRole("button", { name: "添加文件" }));
    await screen.findByRole("button", { name: "移除 删掉.png" });
    send("原文字");
    const creation = await held(host, "runtime.createSession");
    await act(async () => creation.reject("io", "发送失败夹具"));
    await waitFor(() => expect(editor().value).toBe("原文字"));
    await chooseAlpha();
    input("改后的文字");
    const attachment = screen.queryByRole("button", { name: "移除 删掉.png" });
    if (attachment !== null) fireEvent.click(attachment);
    await switchToBeta();
    await newDraft();
    expect.soft(editor().value).toBe("");
    await chooseAlpha();
    expect(editor().value).toBe("改后的文字");
    expect(screen.getByRole("button", { name: "移除 留下.png" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "移除 删掉.png" })).toBeNull();
    view.unmount();
    expect(revokeObjectUrl).toHaveBeenCalledTimes(objectUrl.mock.calls.length);
  });

  it.each([true, false])("较早发送的失败晚到时只合并未修改的草稿（改过：%s）", async (edited) => {
    const host = replayHost(
      [],
      undefined,
      (req) => req.method === "session.submit",
      undefined,
      undefined,
      true,
    );
    render(
      <StrictMode>
        <App host={host} />
      </StrictMode>,
    );
    await screen.findByLabelText("消息输入");
    send("先发");
    const first = await held(host, "session.submit");
    await switchToBeta();
    await newDraft();
    send("后发");
    const second = await held(host, "session.submit", 1);
    await act(async () => second.reject("io", "后发先失败"));
    await waitFor(() => expect(editor().value).toBe("后发"));
    if (edited) input("后发，已经修改");
    await act(async () => first.reject("io", "先发后失败"));
    if (edited) {
      expect(editor().value).toBe("后发，已经修改");
      await switchToBeta();
      await newDraft();
      expect(editor().value).toBe("后发，已经修改");
      input("");
      await waitFor(() => expect(editor().value).toBe("先发"));
      expect(screen.getByRole("alert").textContent).toContain("先发后失败");
    } else {
      await waitFor(() => expect(editor().value).toBe("先发\n\n后发"));
      expect(screen.getByRole("alert").textContent).toContain("后发先失败");
    }
  });
});

const LEGACY_OPEN_ERROR = "日志包含不认识的持久化事件类型: swarm.created";

it("旧格式会话留在列表里，打开只显示 Runtime 原文，归档后其它会话仍可打开", async () => {
  const host = replayHost([], undefined, undefined, (request) =>
    request.method === "runtime.resumeSession" && request.params.sessionId === "legacy"
      ? { code: "session_log_newer", message: LEGACY_OPEN_ERROR }
      : undefined,
  );
  host.sessions.splice(
    0,
    host.sessions.length,
    fakeSession("legacy", "Z:/shared", "旧合奏要改订单页", 300),
    fakeSession("alive", "Z:/shared", "可搜索的好会话", 200),
  );
  render(<App host={host} />);
  await screen.findByText("旧合奏要改订单页");
  expect(screen.getByText("可搜索的好会话")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /^旧合奏要改订单页/ }));
  expect((await screen.findByRole("heading", { name: "打开会话失败" })).textContent).toBe(
    "打开会话失败",
  );
  expect(screen.getByText(LEGACY_OPEN_ERROR).className).toContain("lead");
  expect(
    screen.getByText(LEGACY_OPEN_ERROR).textContent?.match(/不认识的持久化事件类型/g),
  ).toHaveLength(1);
  expect(document.querySelector(".nodecard")?.textContent).not.toContain("旧格式");
  expect(document.querySelector(".nodecard")?.textContent).not.toContain("迁移");
  expect(screen.getByText("可搜索的好会话")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /^可搜索的好会话/ }));
  await within(await screen.findByRole("region", { name: "会话消息" })).findByText("alive 正文");

  archiveSessionRow("旧合奏要改订单页");
  await waitFor(() =>
    expect(document.querySelector("aside")?.textContent ?? "").not.toContain("旧合奏要改订单页"),
  );
  expect(document.querySelector("aside")?.textContent).toContain("alive 正文");
});

it("桌面读取 appearance.customThemes 与 themePreset，settingsChanged 重读并更新 Prefs 缓存与样式", async () => {
  const fog = { id: "c-fog", name: "雾蓝", bg: "#f6f8fa", text: "#16202a", accent: "#2f6db5" };
  const moss = { id: "c-moss", name: "苔绿", bg: "#11140f", text: "#e5eadf", accent: "#a3c98a" };
  const baseHost = replayHost();
  let preset = "c-fog";
  let customThemes = [fog];
  const channels = new Map<number, (message: BackendMessage) => void>();
  const host: DesktopHost = {
    ...baseHost,
    invoke: async (command, args) => {
      if (command === "backend_open") {
        const channel = args?.channel as (message: BackendMessage) => void;
        const wrapped: (message: BackendMessage) => void = (msg) => channel(msg);
        const orig = baseHost.invoke(command, {
          ...args,
          channel: wrapped,
        });
        const id = await orig;
        channels.set(id as number, channel);
        return id;
      }
      if (command === "backend_send") {
        const line = JSON.parse(String(args?.line ?? "{}")) as {
          id?: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (line.method === "runtime.describeSettings") {
          baseHost.calls.push({
            backendId: Number(args?.backendId ?? 0),
            method: line.method,
            params: line.params ?? {},
          });
          channels.get(Number(args?.backendId ?? 0))?.({
            kind: "lines",
            lines: [
              JSON.stringify({
                jsonrpc: "2.0",
                id: line.id,
                result: [
                  { key: "appearance.themePreset", effective: preset },
                  { key: "appearance.customThemes", effective: JSON.stringify(customThemes) },
                ],
              }),
            ],
          });
          return;
        }
      }
      return baseHost.invoke(command, args);
    },
  };
  const readDesktopPrefs = () =>
    JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}") as {
      themePreset?: string;
      customTheme?: unknown;
    };
  localStorage.setItem("nocturne.desktop.prefs.v1", JSON.stringify({ theme: "light" }));
  try {
    render(<App host={host} />);
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--a-bg")).toBe("#f6f8fa");
    });
    expect(readDesktopPrefs().themePreset).toBe("c-fog");
    expect(readDesktopPrefs().customTheme).toEqual(fog);

    preset = "c-moss";
    customThemes = [fog, moss];
    act(() => {
      baseHost.providerNotify(1, "runtime.settingsChanged");
    });
    await waitFor(() => {
      expect(document.documentElement.style.getPropertyValue("--a-bg")).toBe("#f8faf7");
    });
    expect(readDesktopPrefs().themePreset).toBe("c-moss");
    expect(readDesktopPrefs().customTheme).toEqual(moss);
  } finally {
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme");
  }
});

it("外观页「减少动态效果」读写 prefs.reduceMotion 并同步 data-reduce-motion，无 startViewTransition 时直接换主题", async () => {
  const host = replayHost();
  localStorage.setItem("nocturne.desktop.prefs.v1", JSON.stringify({ theme: "dark" }));
  try {
    render(<App host={host} />);
    fireEvent.click(await screen.findByRole("button", { name: "设置" }));
    fireEvent.click(await screen.findByRole("button", { name: "外观" }));

    const toggle = await screen.findByRole("switch", { name: "减少动态效果" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.hasAttribute("data-reduce-motion")).toBe(false);

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(document.documentElement.hasAttribute("data-reduce-motion")).toBe(true);
    });
    expect(JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}").reduceMotion).toBe(
      true,
    );

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(document.documentElement.hasAttribute("data-reduce-motion")).toBe(false);
    });
    expect(
      "reduceMotion" in JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}"),
    ).toBe(false);

    // jsdom 没有 startViewTransition 时切换模式与预设卡也能直接应用
    fireEvent.click(screen.getByRole("button", { name: "月之亮面" }));
    await waitFor(() => {
      expect(document.documentElement.dataset.theme).toBe("light");
    });
    fireEvent.click(screen.getByRole("radio", { name: "纸面" }));
    await waitFor(() => {
      expect(
        JSON.parse(localStorage.getItem("nocturne.desktop.prefs.v1") ?? "{}").themePreset,
      ).toBe("paper");
    });
  } finally {
    document.documentElement.removeAttribute("style");
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.removeAttribute("data-reduce-motion");
  }
});

it("侧栏对未在 conversations.opened 里的运行中会话排到分组最前并显示运行标记，结束后回到原序", async () => {
  const host = replayHost();
  const base = host.sessions[0];
  if (base === undefined) throw new Error("缺少测试会话");
  host.sessions.splice(
    0,
    host.sessions.length,
    {
      ...base,
      id: "newer",
      cwd: "Z:/plain",
      workspaceRoot: "Z:/plain",
      mtimeMs: 2000,
      lastUserMs: 2000,
      firstText: "newer 会话",
    },
    {
      ...base,
      id: "older",
      cwd: "Z:/plain",
      workspaceRoot: "Z:/plain",
      mtimeMs: 1000,
      lastUserMs: 1000,
      firstText: "older 会话",
    },
  );
  const { container } = render(<App host={host} />);
  const rowSummary = () =>
    [...container.querySelectorAll(".side .irow .item")].map((btn) => ({
      title: btn.querySelector(".t")?.textContent?.trim(),
      running: btn.querySelector(".row-spin") !== null,
    }));

  // 列表项缺少 status 字段（旧后台）时按 activityMs 降序且无运行标记
  await waitFor(() => {
    expect(rowSummary()).toEqual([
      { title: "newer 会话", running: false },
      { title: "older 会话", running: false },
    ]);
  });

  // 未打开的会话在后台醒来运行：收到 sessionsChanged 后顶到最前并显示运行标记
  const older = host.sessions.find((s) => s.id === "older");
  if (older === undefined) throw new Error("缺少 older 会话");
  older.openHere = true;
  older.status = "running";
  act(() => {
    host.providerNotify(1, "runtime.sessionsChanged");
  });
  await waitFor(() => {
    expect(rowSummary()).toEqual([
      { title: "older 会话", running: true },
      { title: "newer 会话", running: false },
    ]);
  });

  // 本轮结束不再带 status：回到按 activityMs 排序的位置，运行标记消失
  delete older.status;
  act(() => {
    host.providerNotify(1, "runtime.sessionsChanged");
  });
  await waitFor(() => {
    expect(rowSummary()).toEqual([
      { title: "newer 会话", running: false },
      { title: "older 会话", running: false },
    ]);
  });
});

it("全局按键仅在非开发模式且焦点不在终端时拦截 Ctrl+R，F5 与开发模式放行", async () => {
  const host = replayHost();
  const { container } = render(
    <div>
      <App host={host} />
      <div className="xterm">
        <textarea aria-label="终端输入" />
      </div>
    </div>,
  );
  await waitFor(() => expect(container.querySelector("button")).toBeTruthy());
  const button = container.querySelector("button");
  if (!(button instanceof HTMLButtonElement)) throw new Error("expected button");
  button.focus();
  const ctrlRBtn = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, cancelable: true });
  Object.defineProperty(ctrlRBtn, "target", { value: button });
  expect(shouldBlockGlobalRefresh(ctrlRBtn, false)).toBe(true);
  expect(shouldBlockGlobalRefresh(ctrlRBtn, true)).toBe(false);

  const f5Btn = new KeyboardEvent("keydown", { key: "F5", cancelable: true });
  Object.defineProperty(f5Btn, "target", { value: button });
  expect(shouldBlockGlobalRefresh(f5Btn, false)).toBe(false);

  const xtermInput = screen.getByLabelText("终端输入");
  xtermInput.focus();
  const ctrlRXterm = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, cancelable: true });
  Object.defineProperty(ctrlRXterm, "target", { value: xtermInput });
  expect(shouldBlockGlobalRefresh(ctrlRXterm, false)).toBe(false);
});

it("打开设置与同类覆盖页时关闭轮次列表并隐藏刻度，返回后保持阅读位置与收起状态", async () => {
  const host = replayHost(undefined, undefined, undefined, undefined, (sessionId) => {
    if (sessionId !== "gamma") return [];
    const base = Date.parse("2026-10-04T00:00:00Z");
    return [
      {
        sessionId,
        turnId: "t1",
        time: new Date(base + 1000).toISOString(),
        type: "message.user",
        payload: { messageId: "u1", content: [{ type: "text", text: "第一轮问题" }] },
      },
      {
        sessionId,
        turnId: "t1",
        time: new Date(base + 2000).toISOString(),
        type: "message.assistant",
        payload: { messageId: "m1", content: [{ type: "text", text: "第一轮回答" }] },
      },
      {
        sessionId,
        turnId: "t2",
        time: new Date(base + 3000).toISOString(),
        type: "message.user",
        payload: { messageId: "u2", content: [{ type: "text", text: "第二轮问题" }] },
      },
      {
        sessionId,
        turnId: "t2",
        time: new Date(base + 4000).toISOString(),
        type: "message.assistant",
        payload: { messageId: "m2", content: [{ type: "text", text: "第二轮回答" }] },
      },
      {
        sessionId,
        turnId: "t3",
        time: new Date(base + 5000).toISOString(),
        type: "message.user",
        payload: { messageId: "u3", content: [{ type: "text", text: "第三轮问题" }] },
      },
      {
        sessionId,
        turnId: "t3",
        time: new Date(base + 6000).toISOString(),
        type: "message.assistant",
        payload: { messageId: "m3", content: [{ type: "text", text: "第三轮回答" }] },
      },
    ];
  });
  const { container } = render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: /^gamma (?:会话|正文)/ }));
  const stream = await screen.findByRole("region", { name: "会话消息" });
  await within(stream).findByText("第三轮回答");
  fireEvent.wheel(stream, { deltaY: -100 });
  stream.scrollTop = 140;

  // 展开轮次列表
  const nav = await screen.findByRole("navigation", { name: "轮次" });
  fireEvent.mouseEnter(nav);
  expect(screen.getByRole("button", { name: "第一轮问题" })).toBeTruthy();

  // 1) 打开设置页：关闭轮次列表并隐藏刻度，阅读位置与会话保留挂载
  fireEvent.click(screen.getByRole("button", { name: "设置" }));
  await screen.findByRole("navigation", { name: "设置" });
  expect(screen.queryByRole("navigation", { name: "轮次" })).toBeNull();
  expect(container.querySelector(".turn-ticks")).toBeNull();
  expect(container.querySelector(".turn-list")).toBeNull();
  expect(stream.isConnected).toBe(true);
  expect(stream.scrollTop).toBe(140);

  // 设置页内按 Alt+↑ 不跳动后台会话
  const altUp = new KeyboardEvent("keydown", {
    key: "ArrowUp",
    altKey: true,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    window.dispatchEvent(altUp);
  });
  expect(altUp.defaultPrevented).toBe(false);

  // 返回会话：刻度恢复、列表保持收起、原滚动位置保留
  fireEvent.click(screen.getByRole("button", { name: /返回/ }));
  await waitFor(() => {
    expect(screen.queryByRole("navigation", { name: "设置" })).toBeNull();
  });
  expect(screen.getByRole("navigation", { name: "轮次" })).toBeTruthy();
  expect(container.querySelector(".turn-ticks")).not.toBeNull();
  expect(container.querySelector(".turn-list")).toBeNull();
  expect(stream.scrollTop).toBe(140);

  // 2) 打开定时任务、组曲、Artifacts 等同类覆盖页：同样关闭列表并隐藏刻度
  for (const label of [/^定时任务/, /^组曲/, /^Artifacts/]) {
    const reopenedNav = screen.getByRole("navigation", { name: "轮次" });
    fireEvent.mouseEnter(reopenedNav);
    expect(screen.getByRole("button", { name: "第一轮问题" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => {
      expect(screen.queryByRole("navigation", { name: "轮次" })).toBeNull();
    });
    expect(container.querySelector(".turn-ticks")).toBeNull();
    expect(container.querySelector(".turn-list")).toBeNull();
    expect(stream.scrollTop).toBe(140);

    fireEvent.click(screen.getByRole("button", { name: /^gamma / }));
    await waitFor(() => {
      expect(screen.getByRole("navigation", { name: "轮次" })).toBeTruthy();
    });
    expect(container.querySelector(".turn-list")).toBeNull();
    expect(stream.scrollTop).toBe(140);
  }
});

describe("助理段的恢复与打不开（r1218b 返工一）", () => {
  const createdAt = "2026-10-04T00:00:00Z";
  const part = { assistantId: "a", part: 1, sessionId: "part", createdAt };
  /** 带一个助理的假后台：当前段 part 的回放只有一条用户消息 */
  function assistantHost(
    options: {
      locked?: () => boolean;
      failResume?: () => boolean;
      deferResume?: () => boolean;
      first?: boolean;
      computer?: boolean;
      feed?: () => object[];
      related?: () => object[];
    } = {},
  ) {
    let exists = !options.first;
    const state = { model: "test/cheap", updates: [] as Record<string, unknown>[] };
    const overview = () => ({
      id: "a",
      name: "小助理",
      model: state.model,
      permissionPreset: "default",
      instructions: "",
      workspaces: [],
      current: part,
      awaitingApproval: false,
      dispatched: options.related ? ["target"] : [],
      started: !options.first,
      memoryCount: 0,
      tasks: [],
    });
    const host = replayHost(
      [],
      undefined,
      ({ method, params }) =>
        method === "runtime.resumeSession" &&
        params.sessionId === "part" &&
        options.deferResume?.() === true,
      ({ method, params }) =>
        method === "runtime.resumeSession" &&
        params.sessionId === "part" &&
        options.failResume?.() === true
          ? { code: "invalid_model", message: "模型 test/gone 已停用" }
          : undefined,
      options.feed,
      !!options.first,
      undefined,
      false,
      ({ method, params }) => {
        if (options.related && method === "runtime.listSessions")
          return { result: options.related() };
        if (options.computer && method === "computer.describe")
          return {
            result: {
              state: {
                enabled: true,
                state: "running",
                active: { sessionId: "part", app: { name: "记事本" } },
              },
            },
          };
        if (method === "schedule.list" && options.locked?.())
          return {
            result: { tasks: [], warnings: [], scheduler: { running: false, reason: "locked" } },
          };
        if (method === "assistant.get") return { result: exists ? overview() : null };
        if (method === "assistant.create") {
          exists = true;
          return { result: overview() };
        }
        if (method === "assistant.listParts") return { result: [part] };
        if (method === "assistant.update") {
          state.updates.push(params);
          if (typeof params.model === "string") state.model = params.model;
          const backend = [...host.workspaces.keys()][0];
          if (backend !== undefined) host.providerNotify(backend, "assistant.changed");
          return { result: overview() };
        }
        return undefined;
      },
    );
    return Object.assign(host, { state });
  }
  const partCalls = (host: ReturnType<typeof assistantHost>, method: string, from = 0) =>
    host.calls.slice(from).filter((c) => c.method === method && c.params.sessionId === "part");
  const backendOf = async (host: ReturnType<typeof assistantHost>) =>
    waitFor(() => {
      const id = [...host.workspaces.keys()][0];
      expect(id).toBeDefined();
      return id as number;
    });
  const openAssistant = () => {
    fireEvent.click(screen.getByRole("button", { name: /^助理/ }));
  };

  it.each(["看看哪些会话还没做完", "每天早上给我发简报", "设一个提醒"])(
    "首次打开仅建一次，点选发送 %s",
    async (text) => {
      const host = assistantHost({ first: true });
      render(<App host={host} />);
      await backendOf(host);
      expect(host.calls.some((c) => c.method === "assistant.create")).toBe(false);
      const again = screen.getByRole("button", { name: /^助理/ });
      fireEvent.click(again);
      fireEvent.click(again);
      const button = await screen.findByRole("button", { name: text });
      expect(host.calls.filter((c) => c.method === "assistant.create")).toHaveLength(1);
      expect(document.querySelector(".assistant-face.large")).toBeTruthy();
      expect(screen.queryByText("创建")).toBeNull();
      fireEvent.click(button);
      await waitFor(() => expect(host.calls.some((c) => c.params.text === text)).toBe(true));
      await waitFor(() => expect(screen.queryByRole("button", { name: text })).toBeNull());
      expect(document.querySelector(".assistant-face.large")).toBeNull();
    },
  );
  it("助理开场只显示问候，不显示内部输入", async () => {
    const host = assistantHost({
      feed: () => [
        {
          type: "message.user",
          payload: {
            messageId: "in",
            opening: true,
            origin: "schedule",
            content: [{ type: "text", text: "内部开场正文" }],
          },
        },
        {
          type: "message.assistant",
          payload: {
            messageId: "out",
            content: [{ type: "text", text: "从哪件事开始？" }],
            toolCalls: [],
          },
        },
      ],
    });
    const { container } = render(<App host={host} />);
    await backendOf(host);
    openAssistant();
    expect(await screen.findByText("从哪件事开始？")).toBeTruthy();
    expect(container.textContent).not.toContain("内部开场正文");
  });
  it("助理会话行和链接跟随后台状态变化，删除后只留下文字", async () => {
    let status: "running" | "pending" | "deleted" = "running";
    const host = assistantHost({
      related: () =>
        status === "deleted"
          ? []
          : [
              {
                id: "target",
                cwd: "Z:/fixture",
                workspaceRoot: "Z:/fixture",
                createdAt,
                model: { provider: "test", model: "cheap" },
                firstText: "检查分页",
                mtimeMs: Date.now(),
                status,
              },
            ],
      feed: () => [
        ...["a", "b"].map((callId) => ({
          type: "tool.completed",
          payload: {
            callId,
            name: "session_start",
            status: "ok",
            output: { sessionId: "target" },
            modelContent: "ok",
          },
        })),
        {
          type: "message.assistant",
          payload: {
            messageId: "reply",
            content: [
              {
                type: "text",
                text: "[检查分页](nocturne://session/target) 和 [失效](nocturne://session/a/b)",
              },
            ],
            toolCalls: [],
          },
        },
      ],
    });
    const { container } = render(<App host={host} />);
    const backend = await backendOf(host);
    await waitFor(() => expect(partCalls(host, "session.subscribe")).toHaveLength(1));
    openAssistant();
    await waitFor(() => expect(container.querySelectorAll(".assistant-session")).toHaveLength(1));
    expect(container.querySelectorAll(".assistant-link")).toHaveLength(1);
    expect(container.querySelector(".assistant-session .assistant-spin")).toBeTruthy();
    expect(screen.getByText("失效").closest("button,a")).toBeNull();
    status = "pending";
    act(() => host.providerNotify(backend, "runtime.sessionsChanged"));
    await waitFor(() =>
      expect(container.querySelector(".assistant-session")?.textContent).toContain("待确认"),
    );
    expect(screen.getByRole("button", { name: /^助理/ }).textContent).toContain("待确认");
    status = "deleted";
    act(() => host.providerNotify(backend, "runtime.sessionsChanged"));
    await waitFor(() => expect(container.querySelector(".assistant-session")).toBeNull());
    expect(container.querySelector(".assistant-link")).toBeNull();
    expect(screen.getByText("检查分页").closest("a,button")).toBeNull();
  });
  it("助理面板与文件面板互斥，关闭文件面板恢复助理面板", async () => {
    const host = assistantHost();
    const { container } = render(<App host={host} />);
    await waitFor(() => expect(partCalls(host, "session.subscribe")).toHaveLength(1));
    openAssistant();
    fireEvent.click(await screen.findByRole("button", { name: "小助理" }));
    await screen.findByRole("tab", { name: "活动" });
    fireEvent.keyDown(window, { key: "t", code: "KeyT", ctrlKey: true });
    await waitFor(() => expect(container.querySelector(".side-panel")).toBeTruthy());
    await waitFor(() => expect(screen.queryByRole("tab", { name: "活动" })).toBeNull());
    fireEvent.keyDown(window, { key: "b", code: "KeyB", ctrlKey: true });
    await screen.findByRole("tab", { name: "活动" });
  });
  it("助理操控时打开面板仍可停止正在操作的应用", async () => {
    const host = assistantHost({ computer: true });
    render(<App host={host} />);
    await waitFor(() => expect(partCalls(host, "session.subscribe")).toHaveLength(1));
    openAssistant();
    const status = await screen.findByText("记事本");
    expect(status.closest(".mainpane")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "小助理" }));
    await screen.findByRole("tab", { name: "活动" });
    expect(status.closest(".assistant-panel")).toBeNull();
    const controls = status.parentElement;
    if (!controls) throw new Error("缺少电脑操控状态行");
    fireEvent.click(within(controls).getByText("停止"));
    await waitFor(() => expect(partCalls(host, "session.interrupt")).toHaveLength(1));
  });
  it.each(["定时任务", "助理"])("调度接手：已打开的%s页自动解除占用提示", async (page) => {
    let locked = true;
    const host = assistantHost({ locked: () => locked, failResume: () => locked });
    render(<App host={host} />);
    const backend = await backendOf(host);
    await waitFor(() => expect(partCalls(host, "runtime.resumeSession")).toHaveLength(1));
    if (page === "助理") openAssistant();
    else fireEvent.click(await screen.findByRole("button", { name: /^定时任务/ }));
    await screen.findByText(/另一个 Nocturne 正在调度/);
    locked = false;
    act(() => {
      host.providerNotify(backend, "assistant.changed");
      host.providerNotify(backend, "schedule.changed");
    });
    await waitFor(() => expect(screen.queryByText(/另一个 Nocturne 正在调度/)).toBeNull());
    if (page === "助理") {
      await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文");
      expect(partCalls(host, "session.subscribe")).toHaveLength(1);
    }
  });
  async function crashAfterSubscribed(host: ReturnType<typeof assistantHost>) {
    await waitFor(() => expect(partCalls(host, "session.subscribe")).toHaveLength(1));
    const backend = await backendOf(host);
    await act(async () => {
      host.close(backend, 1);
    });
    await screen.findByText(/后台已退出（退出码 1）/);
    return host.calls.length;
  }
  async function expectLiveNotification(host: ReturnType<typeof assistantHost>) {
    const backend = await backendOf(host);
    act(() => {
      fireEvent(window, new Event("blur"));
      host.emitEvent(backend, "part", {
        type: "assistant.notified",
        payload: { title: "到期提醒", body: "续费 NAS 域名" },
      });
    });
    await waitFor(() =>
      expect(host.notifications).toContainEqual(
        expect.objectContaining({ sessionId: "part", title: "到期提醒", body: "续费 NAS 域名" }),
      ),
    );
  }

  it("点「重启后台」：助理当前段只恢复一次，横幅收起，之后的实时通知照常发出", async () => {
    const host = assistantHost();
    render(<App host={host} />);
    const mark = await crashAfterSubscribed(host);
    fireEvent.click(screen.getByRole("button", { name: "重启后台" }));
    await waitFor(() => expect(screen.queryByText(/后台已退出/)).toBeNull());
    await waitFor(() => expect(partCalls(host, "session.subscribe", mark)).toHaveLength(1));
    await act(async () => {
      // 反向断言：留出一段时间，确认常开段的自动恢复没有在「重启后台」之后再续接一次
      // eslint-disable-next-line no-restricted-syntax
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(partCalls(host, "runtime.resumeSession", mark)).toHaveLength(1);
    expect(partCalls(host, "session.subscribe", mark)).toHaveLength(1);
    await expectLiveNotification(host);
    expect(host.notifications).toHaveLength(1);
  });

  it("打开其他会话拉起新后台：助理当前段随后自动恢复，横幅收起，能收到实时通知", async () => {
    const host = assistantHost();
    render(<App host={host} />);
    const mark = await crashAfterSubscribed(host);
    fireEvent.click(screen.getByRole("button", { name: /^alpha (?:会话|正文)/ }));
    await waitFor(() => expect(partCalls(host, "session.subscribe", mark)).toHaveLength(1));
    expect(partCalls(host, "runtime.resumeSession", mark)).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText(/后台已退出/)).toBeNull());
    await expectLiveNotification(host);
    openAssistant();
    expect(
      await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文"),
    ).toBeTruthy();
  });

  it("后台没在运行时点「助理」显示已有内容，不是空白页", async () => {
    const host = assistantHost();
    render(<App host={host} />);
    await crashAfterSubscribed(host);
    openAssistant();
    expect(
      await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文"),
    ).toBeTruthy();
    expect(screen.getByText("小助理")).toBeTruthy();
  });

  it("助理页输入框占位与普通会话一致，为「输入消息」", async () => {
    const host = assistantHost();
    render(<App host={host} />);
    await waitFor(() => expect(partCalls(host, "session.subscribe")).toHaveLength(1));
    openAssistant();
    await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文");
    expect(screen.getByLabelText("消息输入").getAttribute("placeholder")).toBe("输入消息");
  });

  it("当前段正在打开时显示名称按钮和「正在打开…」，打开后显示内容", async () => {
    let defer = true;
    const host = assistantHost({ deferResume: () => defer });
    render(<App host={host} />);
    await waitFor(() => expect(host.deferred).toHaveLength(1));
    openAssistant();
    expect(await screen.findByRole("status")).toHaveProperty("textContent", "正在打开…");
    expect(screen.getByRole("button", { name: "小助理" })).toBeTruthy();
    defer = false;
    await act(async () =>
      host.deferred[0]?.respond({
        sessionId: "part",
        meta: { id: "part", cwd: "Z:/qa-part" },
        config: { model: { provider: "test", model: "cheap" }, permissionPreset: "default" },
        warnings: [],
        lastSeq: 4,
      }),
    );
    expect(
      await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文"),
    ).toBeTruthy();
  });

  it("当前段因模型不可用打不开：名称按钮仍在，进设置换模型后自动重新打开", async () => {
    let broken = true;
    const host = assistantHost({ failResume: () => broken });
    render(<App host={host} />);
    await waitFor(() => expect(partCalls(host, "runtime.resumeSession")).toHaveLength(1));
    openAssistant();
    expect(await screen.findByText("模型 test/gone 已停用")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "小助理" }));
    fireEvent.click(await screen.findByRole("tab", { name: "设置" }));
    broken = false;
    fireEvent.click(await screen.findByRole("combobox", { name: "模型" }));
    fireEvent.click(await screen.findByRole("option", { name: "fancy" }));
    await waitFor(() =>
      expect(host.state.updates).toContainEqual(expect.objectContaining({ model: "test/fancy" })),
    );
    await waitFor(() => expect(partCalls(host, "runtime.resumeSession")).toHaveLength(2));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      await within(await screen.findByRole("region", { name: "会话消息" })).findByText("part 正文"),
    ).toBeTruthy();
    expect(screen.queryByText("模型 test/gone 已停用")).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });
});
