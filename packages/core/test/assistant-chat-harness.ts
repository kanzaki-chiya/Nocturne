/** 助理聊天入口测试的公共部分：真实 createRuntime、假服务商、假平台、临时 NOCTURNE_HOME。 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, vi } from "vitest";

import { CHAT_STATE_FILE, createChatStore, type StoredChat } from "../src/assistant/chat/store.js";
import type { ChatTiming } from "../src/assistant/chat/hub.js";
import { createCredentialStore, loadConfig, type CredentialStore } from "../src/config/index.js";
import {
  createRuntime,
  type AssistantChatPairing,
  type AssistantConfig,
  type McpConnector,
  type Runtime,
  type RuntimeSession,
} from "../src/index.js";
import { createPlatform } from "../src/platform/index.js";
import { FakeProvider, type FakeScript, type ModelInfo } from "../src/provider/index.js";
import type { ToolDefinition } from "../src/tools/index.js";
import { FakeQq, FakeWeixin, QQ, WX, type Say } from "./chat-platforms.js";

export const ASSISTANT = "assistant-1";
export type PlatformName = "weixin" | "qq";
type Step = FakeScript | (() => FakeScript | Promise<FakeScript>);

const roots: string[] = [];
const cleanups: (() => Promise<unknown>)[] = [];
export async function cleanupChat(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}
export function onCleanup(cleanup: () => Promise<unknown>): void {
  cleanups.push(cleanup);
}
export function tmp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

export function required<T>(value: T | undefined | null): T {
  if (value == null) throw new Error("缺少预期记录");
  return value;
}
export const text = (value: string): FakeScript => [
  { type: "text_delta", text: value },
  { type: "finish", reason: "stop" },
];
export const call = (name: string, input: Record<string, unknown>): FakeScript => [
  { type: "tool_call", toolCallId: `${name}-${Math.random()}`, name, input },
  { type: "finish", reason: "tool_calls" },
];
export const until = (check: () => unknown, timeout = 4000) =>
  vi.waitFor(check, { timeout, interval: 10 });
/** 等一小段时间，确认没有发生多余的动作 */
export const settle = (ms = 150) =>
  // eslint-disable-next-line no-restricted-syntax -- 反向断言：这段时间内不应再有动作
  new Promise((resolve) => setTimeout(resolve, ms));

const MODEL: ModelInfo = {
  ref: { provider: "fake", model: "fake-1" },
  capabilities: {
    toolCalls: true,
    parallelToolCalls: true,
    reasoning: "none",
    imageInput: true,
    promptCache: false,
    editTool: "edit",
  },
};

export function scripted(id = "fake") {
  const queue: Step[] = [];
  const provider = new FakeProvider({
    id,
    models: [{ ...MODEL, ref: { provider: id, model: "fake-1" } }],
    handler: () => {
      const next = queue.shift();
      return typeof next === "function" ? next() : (next ?? text("ok"));
    },
  });
  return { queue, provider };
}

export const FAST: Partial<ChatTiming> = {
  retryMs: 20,
  retryMaxMs: 60,
  textMs: 30,
  mediaMs: 400,
  drainMs: 300,
};

const ACCOUNTS = {
  weixin: (url: string) => ({
    secret: WX.token,
    account: { user: WX.user, bot: WX.bot, api: url },
  }),
  qq: () => ({ secret: QQ.secret, account: { user: QQ.user, app: QQ.app } }),
};

export interface ChatOptions {
  /** 已经连接好的平台。需要走扫码的用例传空数组。 */
  connected?: PlatformName[];
  seed?: Partial<StoredChat>;
  assistant?: Partial<AssistantConfig>;
  settings?: Record<string, unknown>;
  timing?: Partial<ChatTiming>;
  providers?: FakeProvider[];
  scheduler?: boolean;
  background?: boolean;
  trusted?: boolean;
  debug?: boolean;
  credentials?: CredentialStore;
  weixin?: FakeWeixin;
  qq?: FakeQq;
  home?: string;
  ws?: string;
  /** 经本机假 MCP 服务加入的工具 */
  mcpTools?: ToolDefinition[];
  /** 自带的 MCP 连接器 */
  mcp?: McpConnector;
}

export async function memoryCredentials(home: string, backend: "memory" | "none" = "memory") {
  return (await createCredentialStore(createPlatform(), home, { backend })).store;
}

export async function openChat(options: ChatOptions = {}) {
  const home = options.home ?? tmp("nct-chat-home-");
  const ws = options.ws ?? tmp("nct-chat-ws-");
  vi.stubEnv("NOCTURNE_HOME", home);
  const weixin = options.weixin ?? new FakeWeixin();
  const qq = options.qq ?? new FakeQq();
  for (const platform of [weixin, qq])
    if (!platform.server.listening) {
      await platform.start();
      onCleanup(() => platform.stop());
    }
  const credentials = options.credentials ?? (await memoryCredentials(home));
  if (options.home === undefined) {
    writeFileSync(
      path.join(home, "settings.json"),
      JSON.stringify({ model: "fake/fake-1", ...options.settings }),
    );
    const assistant: AssistantConfig = {
      id: ASSISTANT,
      name: "助理",
      model: "fake/fake-1",
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
      ...options.assistant,
    };
    writeFileSync(
      path.join(home, "assistants.json"),
      JSON.stringify({ version: 1, assistants: [assistant] }),
    );
    const chats: Record<string, StoredChat> = {};
    for (const platform of options.connected ?? []) {
      const credential = ACCOUNTS[platform](weixin.url);
      await credentials.set(`assistant-chat:${platform}`, JSON.stringify(credential));
      chats[platform] = {
        id: `connection-${platform}`,
        assistant: ASSISTANT,
        account: credential.account,
        since: Date.now() - 3_600_000,
        adapter: {},
        seen: [],
        inbox: [],
        outbox: [],
        refs: [],
        done: { session: "", seq: 0 },
        ...options.seed,
      };
    }
    if (options.connected?.length) await createChatStore(createPlatform(), home).write(chats);
  }
  const config = await loadConfig(createPlatform(), { nocturneHome: home, credentials });
  if (options.trusted) await config.setWorkspaceTrusted(ws, true);
  const { queue, provider } = scripted();
  const runtime = await createRuntime({
    cwd: ws,
    sessionsDir: path.join(home, "sessions"),
    providers: options.providers ?? [provider],
    config,
    interactive: true,
    scheduler: options.scheduler ?? true,
    version: "1.2.3",
    ...(options.background ? { shell: { background: true } } : {}),
    ...(options.debug ? { debug: { enabled: true } } : {}),
    turn: { retryBaseDelayMs: 1 },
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
    assistantChat: {
      weixin: { api: weixin.url, cdn: `${weixin.url}/c2c` },
      qq: { portal: qq.url, api: qq.url },
      timing: { ...FAST, ...options.timing },
    },
  });
  onCleanup(() => runtime.close());
  const session = runtime.currentAssistantSession();
  const chat = { home, ws, weixin, qq, credentials, queue, provider, runtime };
  if (options.connected) for (const platform of options.connected) await online(runtime, platform);
  return { ...chat, session: session as RuntimeSession };
}
export type Chat = Awaited<ReturnType<typeof openChat>>;

export const status = async (runtime: Runtime, platform: PlatformName) =>
  required((await runtime.listAssistantChats()).find((item) => item.platform === platform));
export const online = (runtime: Runtime, platform: PlatformName) =>
  until(async () => expect((await status(runtime, platform)).status).toBe("connected"));

/** 关掉再打开同一个 NOCTURNE_HOME；`between` 在两次之间执行 */
export async function reopen(chat: Chat, options: ChatOptions = {}, between?: () => unknown) {
  await chat.runtime.close();
  await between?.();
  return openChat({
    home: chat.home,
    ws: chat.ws,
    weixin: chat.weixin,
    qq: chat.qq,
    credentials: chat.credentials,
    ...options,
  });
}

export const stateFile = (chat: Pick<Chat, "home">) => path.join(chat.home, CHAT_STATE_FILE);
export const readState = (chat: Pick<Chat, "home">) => readFileSync(stateFile(chat), "utf8");
export const stored = (chat: Pick<Chat, "home">, platform: PlatformName) =>
  (JSON.parse(readState(chat)) as { chats: Record<string, StoredChat> }).chats[platform];

export const users = (session: RuntimeSession) =>
  session.durableEvents().filter((event) => event.type === "message.user");
export const deliveries = (session: RuntimeSession) =>
  session
    .durableEvents()
    .flatMap((event) =>
      event.type === "assistant.chat_delivery" && event.payload.requestId === undefined
        ? [event.payload.status]
        : [],
    );
export const idle = (session: RuntimeSession) =>
  until(() => {
    expect(session.isIdle()).toBe(true);
  });
/** 模型在第 `index` 次请求里看到的全部消息 */
export const seenByModel = (provider: FakeProvider, index: number) =>
  JSON.stringify(provider.requests.at(index)?.messages);

/** 两个平台说法相同的操作 */
export function phone(chat: Chat, platform: PlatformName) {
  const fake = platform === "weixin" ? chat.weixin : chat.qq;
  return {
    fake,
    say: (value: string, options?: Say) => fake.say(value, options),
    texts: () => fake.texts(),
    /** 对最后一张确认卡片作答 */
    decide(allow: boolean) {
      if (platform === "qq") chat.qq.click(allow ? "允许" : "拒绝");
      else chat.weixin.say(allow ? "1" : "2");
    },
    replied: (value: string) =>
      until(() => {
        expect(fake.texts()).toContain(value);
      }),
    /** 等到一张确认卡片 */
    asked: (content: string) =>
      until(() => {
        const card = fake.sent.at(-1);
        expect(card?.text).toContain(content);
        if (platform === "qq") expect(card?.body.keyboard).toBeDefined();
        else expect(card?.text).toMatch(/\n\n1 允许\n2 拒绝$/);
      }),
  };
}

/** 扫码并收集全部进度 */
export function pairing(runtime: Runtime, platform: PlatformName) {
  const states: AssistantChatPairing[] = [];
  const handle = runtime.pairAssistantChat(platform, (state) => states.push(state));
  return {
    states,
    handle,
    ends: (state: Partial<AssistantChatPairing>, timeout?: number) =>
      until(() => {
        expect(states.at(-1)).toMatchObject(state);
      }, timeout),
  };
}
