/**
 * 桌面端提问卡片在切换会话与重新订阅时的行为回归：
 * 连接真实 createRuntime + createRpcServer（单后台多连接共用 RuntimeSession），验证：
 * 1. 普通会话等待 ask_user 时切走再切回：closeIfIdle 对 pending 状态不取消订阅，提问卡片保持显示；
 * 2. 普通会话空闲切走进入历史缓存，外部继续触发 ask_user 后切回（走历史预览 + afterSeq 续订）：
 *    仍显示提问卡片且可提交回答；
 * 3. 组曲线程/成员会话标签（useEnsembleMemberSession）切走即卸载取消订阅，切回重新订阅：
 *    仍显示提问卡片且仅有一张卡片。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import {
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
  type FakeScript,
  type Runtime,
} from "@nocturne/core";
import {
  createMemoryTransportPair,
  createRpcClient,
  type LineTransport,
  type RpcClient,
} from "@nocturne/rpc/client";
import { createRpcServer } from "@nocturne/rpc/server";
import { App } from "../src/App";
import { SuiteThreadPane } from "../src/SuiteThreadPane";
import { createAttachmentImageSource } from "../src/attachment-images";
import type { DesktopHost } from "../src/host";
import type { BackendMessage } from "../src/types";

const tempDirs: string[] = [];

afterEach(() => {
  cleanup();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const FAKE_MODEL = { provider: "fake", model: "fake-model" } as const;

const ASK_SCRIPT: FakeScript = [
  {
    type: "tool_call",
    toolCallId: "q-call-1",
    name: "ask_user",
    input: {
      questions: [
        {
          question: "用哪个数据库？",
          header: "选型",
          options: [
            { label: "PostgreSQL", description: "关系型" },
            { label: "SQLite", description: "嵌入式" },
          ],
        },
      ],
    },
  },
  { type: "finish", reason: "tool_calls" },
];

const DONE_SCRIPT: FakeScript = [
  { type: "text_delta", text: "已收到答复" },
  { type: "finish", reason: "stop" },
];

function makeProvider(handler: ConstructorParameters<typeof FakeProvider>[0]["handler"]) {
  return new FakeProvider({
    handler,
    models: [
      {
        ref: FAKE_MODEL,
        capabilities: {
          toolCalls: true,
          parallelToolCalls: false,
          reasoning: "none",
          imageInput: true,
          promptCache: false,
          editTool: "edit",
        },
      },
    ],
  });
}

async function createRealBackend(provider: FakeProvider) {
  const ws = makeTempDir("r1206d-ws-");
  const sessionsDir = makeTempDir("r1206d-sessions-");
  const home = makeTempDir("r1206d-home-");
  const platform = createPlatform();
  const config = await loadConfig(platform, {
    nocturneHome: home,
    env: () => undefined,
  });
  const runtime = await createRuntime({
    cwd: ws,
    sessionsDir,
    providers: [provider],
    interactive: true,
    config,
  });
  const server = createRpcServer({
    nocturneVersion: "test",
    createRuntime: () => Promise.resolve({ runtime, sessionsDir }),
  });
  return { ws, sessionsDir, runtime, server };
}

function createDesktopHost(
  ws: string,
  server: ReturnType<typeof createRpcServer>,
): {
  host: DesktopHost;
  sentRequests: { method: string; params: Record<string, unknown> }[];
  dispose: () => Promise<void>;
} {
  const channels = new Map<number, (message: BackendMessage) => void>();
  const clients = new Map<number, LineTransport>();
  const served: Promise<void>[] = [];
  const sentRequests: { method: string; params: Record<string, unknown> }[] = [];

  const host: DesktopHost = {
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
    note: () => undefined,
    notify: async () => ({ shown: true }),
    dismissNotification: async () => undefined,
    requestAttention: async () => undefined,
    onNotificationActivated: () => () => undefined,
    invoke: async (command, args) => {
      if (command === "node_probe") return { ok: true };
      if (command === "plain_workspace") return ws;
      if (command === "backend_open") {
        const channel = args?.channel;
        if (typeof channel !== "function") throw new Error("后台缺少消息通道");
        const id = Math.max(0, ...channels.keys()) + 1;
        channels.set(id, channel as (m: BackendMessage) => void);
        const [clientEnd, serverEnd] = createMemoryTransportPair();
        served.push(server.serve(serverEnd));
        clients.set(id, clientEnd);
        clientEnd.onLine((line) => {
          channels.get(id)?.({ kind: "lines", lines: [line] });
        });
        clientEnd.onClose(() => {
          channels.get(id)?.({ kind: "closed", code: 0, stderr: [] });
        });
        return id;
      }
      if (command === "backend_send") {
        const id = args?.backendId as number;
        const line = args?.line as string;
        try {
          const parsed = JSON.parse(line) as { method?: string; params?: Record<string, unknown> };
          if (parsed.method !== undefined) {
            sentRequests.push({ method: parsed.method, params: parsed.params ?? {} });
          }
        } catch {
          // 忽略非 JSON 行
        }
        clients.get(id)?.send(line);
        return null;
      }
      if (command === "backend_close") {
        const id = args?.backendId as number;
        clients.get(id)?.close();
        clients.delete(id);
        channels.delete(id);
        return null;
      }
      if (command === "prefs_read") return "{}";
      if (command === "prefs_write") return null;
      return null;
    },
  };

  return {
    host,
    sentRequests,
    async dispose() {
      for (const transport of clients.values()) transport.close();
      clients.clear();
      await Promise.allSettled(served);
    },
  };
}

async function seedSession(runtime: Runtime, ws: string, firstText: string): Promise<string> {
  const session = await runtime.createSession({
    cwd: ws,
    workspaceRoot: ws,
    model: FAKE_MODEL,
  });
  await session.submit({ text: firstText });
  const id = session.id;
  await session.close();
  return id;
}

it("普通会话等待 ask_user 时切走再切回：closeIfIdle 不取消订阅且仍显示提问卡片", async () => {
  const provider = makeProvider((req) => {
    const hasToolResult = req.messages.some((m) => m.role === "tool");
    if (hasToolResult) return DONE_SCRIPT;
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    const text =
      lastUser?.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n") ?? "";
    return text.includes("提问") ? ASK_SCRIPT : DONE_SCRIPT;
  });
  const { ws, runtime, server } = await createRealBackend(provider);
  const idA = await seedSession(runtime, ws, "会话甲");
  await seedSession(runtime, ws, "会话乙");

  const { host, sentRequests, dispose } = createDesktopHost(ws, server);
  try {
    render(<App host={host} />);
    fireEvent.click(await screen.findByRole("button", { name: /^会话甲/ }));
    await screen.findByRole("region", { name: "会话消息" });

    const input = await screen.findByLabelText<HTMLTextAreaElement>("消息输入");
    fireEvent.change(input, { target: { value: "请提问" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await screen.findByRole("region", { name: "提问" });
    expect(screen.getByText("用哪个数据库？")).toBeTruthy();

    // 切到会话乙再切回会话甲
    fireEvent.click(await screen.findByRole("button", { name: /^会话乙/ }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "提问" })).toBeNull());

    // closeIfIdle 对 pending 会话不退订、不关闭
    expect(
      sentRequests.some(
        (req) =>
          (req.method === "session.unsubscribe" || req.method === "session.close") &&
          req.params.sessionId === idA,
      ),
    ).toBe(false);

    fireEvent.click(await screen.findByRole("button", { name: /^会话甲/ }));
    const cards = await screen.findAllByRole("region", { name: "提问" });
    expect(cards).toHaveLength(1);
    expect(screen.getByText("用哪个数据库？")).toBeTruthy();
  } finally {
    cleanup();
    await dispose();
    await runtime.close();
  }
});

it("普通会话空闲切走缓存后由外部触发 ask_user，再切回（afterSeq 续订）仍显示提问卡片", async () => {
  const provider = makeProvider((req) => {
    const hasToolResult = req.messages.some((m) => m.role === "tool");
    if (hasToolResult) return DONE_SCRIPT;
    const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
    const text =
      lastUser?.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n") ?? "";
    return text.includes("触发提问") ? ASK_SCRIPT : DONE_SCRIPT;
  });
  const { ws, runtime, server } = await createRealBackend(provider);
  const idA = await seedSession(runtime, ws, "会话甲");
  await seedSession(runtime, ws, "会话乙");

  const { host, sentRequests, dispose } = createDesktopHost(ws, server);
  const [otherClientEnd, otherServerEnd] = createMemoryTransportPair();
  const otherServed = server.serve(otherServerEnd, { origin: "remote" });
  const otherClient: RpcClient = createRpcClient(otherClientEnd, {
    clientName: "external-driver",
    interactive: false,
  });
  let externalTurn: Promise<unknown> | undefined;
  try {
    render(<App host={host} />);

    // 先打开空闲的会话甲，再切到会话乙，让 closeIfIdle 退订关闭甲并写入历史缓存
    fireEvent.click(await screen.findByRole("button", { name: /^会话甲/ }));
    await screen.findByRole("region", { name: "会话消息" });
    fireEvent.click(await screen.findByRole("button", { name: /^会话乙/ }));
    await waitFor(() =>
      expect(
        sentRequests.some((req) => req.method === "session.close" && req.params.sessionId === idA),
      ).toBe(true),
    );

    // 另一路连接（模拟手机/远端等）在同一后台打开会话甲并让它停在 ask_user
    await otherClient.initialize();
    const { session: otherSession } = await otherClient.runtime.resumeSession(idA);
    let sawQuestion = false;
    await otherSession.subscribe((ev) => {
      if (ev.type === "question.requested") sawQuestion = true;
    });
    externalTurn = otherSession.submit({ text: "触发提问" });
    void externalTurn.catch(() => undefined);
    await vi.waitFor(() => expect(sawQuestion).toBe(true));

    // 用户在桌面端切回会话甲：走历史预览 + afterSeq 续订，应恢复提问卡片
    fireEvent.click(await screen.findByRole("button", { name: /^会话甲/ }));
    const cards = await screen.findAllByRole("region", { name: "提问" });
    expect(cards).toHaveLength(1);
    expect(screen.getByText("用哪个数据库？")).toBeTruthy();

    // 在界面上直接选择并提交回答，Turn 正常收束
    fireEvent.click(screen.getByRole("radio", { name: /PostgreSQL/ }));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "提问" })).toBeNull());
    await externalTurn;
  } finally {
    cleanup();
    otherClient.close();
    await otherServed;
    await dispose();
    await runtime.close();
  }
});

it("组曲线程标签（SuiteThreadPane）停在 ask_user 时切走取消订阅再切回，仍显示提问卡片", async () => {
  const provider = makeProvider((req) => {
    const hasToolResult = req.messages.some((m) => m.role === "tool");
    if (hasToolResult) return DONE_SCRIPT;
    return ASK_SCRIPT;
  });
  const { ws, runtime, server } = await createRealBackend(provider);
  const [clientEnd, serverEnd] = createMemoryTransportPair();
  const served = server.serve(serverEnd);
  const client = createRpcClient(clientEnd, { clientName: "desktop-test", interactive: true });
  const [driverEnd, driverServerEnd] = createMemoryTransportPair();
  const driverServed = server.serve(driverServerEnd, { origin: "remote" });
  const driver = createRpcClient(driverEnd, { clientName: "driver-test", interactive: true });
  try {
    await client.initialize();
    await driver.initialize();
    const { session: driverSession } = await driver.runtime.createSession({
      cwd: ws,
      workspaceRoot: ws,
      model: FAKE_MODEL,
    });
    let sawQuestion = false;
    await driverSession.subscribe((ev) => {
      if (ev.type === "question.requested") sawQuestion = true;
    });
    const pendingTurn = driverSession.submit({ text: "问我" });
    void pendingTurn.catch(() => undefined);
    await vi.waitFor(() => expect(sawQuestion).toBe(true));

    const images = createAttachmentImageSource();
    const coordinatorStub = { sendToThread: vi.fn(async () => undefined) };
    const renderPane = () =>
      render(
        <SuiteThreadPane
          threadId="t-1"
          childSessionId={driverSession.id}
          coordinatorSession={coordinatorStub}
          workspace={ws}
          ensureClient={() => Promise.resolve(client)}
          images={images}
          openUrl={() => undefined}
          pickImages={async () => []}
        />,
      );

    // 首次打开线程标签：即使已在等提问，也应显示提问卡片
    const first = renderPane();
    await screen.findByRole("region", { name: "提问" });
    expect(screen.getByText("用哪个数据库？")).toBeTruthy();

    // 卸载模拟切走线程标签（触发 session.unsubscribe + session.close），再切回重新挂载
    first.unmount();
    renderPane();
    const cards = await screen.findAllByRole("region", { name: "提问" });
    expect(cards).toHaveLength(1);
    expect(screen.getByText("用哪个数据库？")).toBeTruthy();

    // 回答后结束 Turn
    fireEvent.click(screen.getByRole("radio", { name: /PostgreSQL/ }));
    fireEvent.click(screen.getByRole("button", { name: "提交" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "提问" })).toBeNull());
    await pendingTurn;
  } finally {
    cleanup();
    client.close();
    driver.close();
    await Promise.allSettled([served, driverServed]);
    await runtime.close();
  }
});
