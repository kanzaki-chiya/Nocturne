/** 助理段测试共用：隔离的 NOCTURNE_HOME、已有助理、按顺序消费的模型脚本。 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, vi } from "vitest";

import { loadConfig } from "../src/config/index.js";
import {
  createRuntime,
  type AssistantConfig,
  type FakeHandler,
  type McpConnector,
  type Runtime,
  type RuntimeSession,
  type ToolDefinition,
} from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.close().catch(() => undefined);
  vi.unstubAllEnvs();
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

export const tmp = (prefix: string): string => {
  const d = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(d);
  return d;
};
export function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("缺少预期记录");
  return value;
}

export const text = (value: string): FakeScript => [
  { type: "text_delta", text: value },
  { type: "finish", reason: "stop" },
];
export const call = (
  name: string,
  input: Record<string, unknown>,
  toolCallId = name,
): FakeScript => [
  { type: "tool_call", toolCallId, name, input },
  { type: "finish", reason: "tool_calls" },
];
/** 同一步里的多个调用 */
export const calls = (...items: [name: string, input: Record<string, unknown>][]): FakeScript => [
  ...items.map(([name, input], index) => ({
    type: "tool_call" as const,
    toolCallId: `${name}-${index}`,
    name,
    input,
  })),
  { type: "finish", reason: "tool_calls" },
];

export type Step = FakeScript | (() => FakeScript | Promise<FakeScript>);

/** 依次消费 queue，用完后回一句话 */
export function scripted(id = "fake") {
  const queue: Step[] = [];
  const provider = new FakeProvider({
    id,
    handler: () => {
      const next = queue.shift();
      return typeof next === "function" ? next() : (next ?? text("ok"));
    },
  });
  return { queue, provider };
}

export const assistant: AssistantConfig = {
  id: "existing-assistant",
  name: "日程",
  model: "fake/fake-1",
  permissionPreset: "bypass",
  workspaces: [],
  instructions: "",
};

export async function openAssistant(
  options: {
    assistant?: Partial<AssistantConfig> | undefined;
    settings?: Record<string, unknown> | undefined;
    home?: string | undefined;
    ws?: string | undefined;
    providers?: FakeProvider[] | undefined;
    background?: boolean | undefined;
    subagent?: { background?: boolean | undefined } | undefined;
    /** 经本机假 MCP 服务加入的工具 */
    mcpTools?: ToolDefinition[] | undefined;
    /** 自带的 MCP 连接器 */
    mcp?: McpConnector | undefined;
    /** 按请求内容分派脚本（需要区分主会话与子会话时） */
    handler?: FakeHandler | undefined;
  } = {},
) {
  const home = options.home ?? tmp("nct-ah-home-");
  const ws = options.ws ?? tmp("nct-ah-ws-");
  vi.stubEnv("NOCTURNE_HOME", home);
  if (!options.home) {
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ model: "fake/fake-1", ...options.settings }),
    );
    writeFileSync(
      path.join(home, "assistants.json"),
      JSON.stringify({ version: 1, assistants: [{ ...assistant, ...options.assistant }] }),
    );
  }
  const scriptedProvider = scripted();
  const provider =
    options.handler === undefined
      ? scriptedProvider.provider
      : new FakeProvider({ handler: options.handler });
  const { queue } = scriptedProvider;
  const config = await loadConfig(createPlatform(), { nocturneHome: home });
  const runtime = await createRuntime({
    cwd: ws,
    sessionsDir: path.join(home, "sessions"),
    providers: [provider, ...(options.providers ?? [])],
    config,
    interactive: true,
    scheduler: true,
    ...(options.background ? { shell: { background: true } } : {}),
    ...(options.subagent ? { subagent: options.subagent } : {}),
    ...(options.mcpTools
      ? {
          mcpServers: [{ name: "app", command: "fake", origin: "user" as const }],
          mcp: {
            probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
            open: async () => ({
              startup: async () => undefined,
              reconcile: async () => undefined,
              tools: () => options.mcpTools ?? [],
              status: () => [],
              applyPendingTools: () => ({ add: [], remove: [] }),
              close: async () => undefined,
            }),
          },
        }
      : {}),
    ...(options.mcp ? { mcp: options.mcp } : {}),
    turn: { retryBaseDelayMs: 1 },
  });
  runtimes.push(runtime);
  const session = required(runtime.currentAssistantSession());
  return { runtime, session, home, ws, queue, provider, config };
}

export const until = (check: () => unknown) => vi.waitFor(check, { timeout: 5_000, interval: 10 });
export const idle = (session: RuntimeSession) =>
  until(() => {
    expect(session.isIdle()).toBe(true);
  });
export const userInputs = (session: RuntimeSession) =>
  session.durableEvents().flatMap((e) => (e.type === "message.user" ? [e] : []));
export const userTexts = (session: RuntimeSession) =>
  userInputs(session).map(({ payload }) =>
    payload.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
  );
export const completions = (session: RuntimeSession) =>
  session.durableEvents().flatMap((e) => (e.type === "turn.completed" ? [e.payload.reason] : []));
/** 让模型停在这一步，直到放行 */
export function pause() {
  const held = Promise.withResolvers<FakeScript>();
  return { step: () => held.promise, release: held.resolve };
}
