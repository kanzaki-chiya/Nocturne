import { randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createPipeServer, type Server as PipeServer } from "node:net";

import {
  createPlatform,
  createMcpOnDemandTools,
  type McpOpenScope,
  type McpSession,
  type ToolContext,
  type ToolDefinition,
  type ToolScope,
} from "@nocturne/core";
import { afterEach, describe, expect, it } from "vitest";

import { listenFetchSafe } from "../../../scripts/test/ports.mjs";
import {
  createMcpConnector,
  createUserBrowserSource,
  takeUserBrowserBootstrap,
} from "../src/index.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const TOOLS = ["open", "navigate", "read", "click", "list_tabs", "close_tab"];

/** 假外壳：控制管道 + 回环 MCP，行为按 docs/protocols/browser-extension.md。 */
async function fakeShell() {
  const pipe = `nocturne-test-${randomUUID()}`;
  const bootstrap = { pipe, secret: "control-secret" };
  const shell = {
    bootstrap,
    generation: 0,
    controlHits: 0,
    calls: [] as { name: string; caller: Record<string, unknown> }[],
    finished: [] as unknown[],
    released: 0,
    tabs: {} as Record<string, unknown>,
    pickedBrowser: undefined as string | undefined,
    on,
    off,
  };
  let control: PipeServer | undefined;
  const http = createHttpServer((req, res) => {
    void (async () => {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const body = (raw === "" ? {} : JSON.parse(raw)) as Record<string, unknown>;
      const reply = (status: number, value?: unknown) => {
        res.writeHead(status, { "content-type": "application/json", "mcp-session-id": "m1" });
        res.end(value === undefined ? undefined : JSON.stringify(value));
      };
      const auth = req.headers.authorization;
      if (req.url === "/bindings") {
        if (auth !== `Bearer http-${shell.generation}`) return reply(403);
        return reply(200, { bindingId: `b${shell.generation}`, bearer: "bearer" });
      }
      if (auth !== "Bearer bearer" || !req.url?.includes(`/b${shell.generation}`))
        return reply(403);
      if (req.url.endsWith("/finish")) {
        shell.finished.push(body.sessionId);
        return reply(204);
      }
      if (req.url.endsWith("/tab-site")) {
        return reply(
          200,
          shell.tabs[`${String(body.sessionId)}/${String(body.tabId)}`] ?? {
            error: { code: "tab_not_found", message: "没有这个标签" },
          },
        );
      }
      if (req.url.endsWith("/browser")) {
        if (typeof body.tabId === "string" && body.tabId !== "") {
          const entry = shell.tabs[`${String(body.sessionId)}/${body.tabId}`] as
            { browser?: string } | undefined;
          return reply(200, { browser: entry?.browser ?? null });
        }
        return reply(200, { browser: body.browser ?? shell.pickedBrowser ?? null });
      }
      if (req.method === "DELETE") {
        if (req.url.startsWith("/bindings/")) shell.released += 1;
        return reply(204);
      }
      if (req.method === "GET") return reply(405);
      const result = (value: unknown) => {
        reply(200, { jsonrpc: "2.0", id: body.id, result: value });
      };
      const params = (body.params ?? {}) as Record<string, unknown>;
      if (body.method === "initialize")
        return result({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "user_browser", version: "1" },
        });
      if (body.method === "tools/list")
        return result({
          tools: TOOLS.map((name) => ({ name, inputSchema: { type: "object" } })),
        });
      if (body.method === "tools/call") {
        const meta = params._meta as Record<string, Record<string, unknown>>;
        shell.calls.push({ name: String(params.name), caller: meta["nocturne/caller"] ?? {} });
        return result({ content: [{ type: "text", text: "ok" }] });
      }
      return reply(202);
    })();
  });
  const port = await listenFetchSafe(http);
  async function on() {
    shell.generation += 1;
    control = createPipeServer((socket) => {
      shell.controlHits += 1;
      socket.on("error", () => undefined);
      socket.on("data", (data: Buffer) => {
        const length = data.readUInt32LE();
        const { secret } = JSON.parse(data.subarray(4, 4 + length).toString()) as {
          secret: string;
        };
        if (secret !== bootstrap.secret) return socket.end();
        const body = Buffer.from(
          JSON.stringify({ version: 1, port, secret: `http-${shell.generation}` }),
        );
        const head = Buffer.alloc(4);
        head.writeUInt32LE(body.length);
        // 分两次写：读的一侧要自己拼帧
        socket.write(head);
        setTimeout(() => socket.end(body), 5);
      });
    });
    await new Promise<void>((resolve) => control?.listen(`\\\\.\\pipe\\${pipe}`, resolve));
  }
  async function off() {
    const server = control;
    control = undefined;
    if (server) await new Promise((resolve) => server.close(resolve));
  }
  closers.push(async () => {
    await off();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
  });
  return shell;
}

const scope = (title?: string): McpOpenScope => ({
  servers: [],
  cwd: process.cwd(),
  workspaceRoot: process.cwd(),
  sessionId: "root",
  sessionTitle: () => title,
  platform: createPlatform(),
  emitServer: () => undefined,
  warn: () => undefined,
});
const toolScope = (sessionId: string) => ({ sessionId }) as unknown as ToolScope;
const context = (sessionId: string, sites: string[]) =>
  ({
    sessionId,
    turnId: "turn",
    callId: randomUUID(),
    signal: new AbortController().signal,
    subjects: sites.map((target) => ({ kind: "site", target })),
  }) as unknown as ToolContext;

async function openSession(
  shell: Awaited<ReturnType<typeof fakeShell>>,
  title?: string,
): Promise<McpSession> {
  const session = await createMcpConnector({
    runtimeServers: [createUserBrowserSource(shell.bootstrap)],
  }).open(scope(title));
  closers.push(() => session.close());
  await session.startup();
  return session;
}
async function nextTurn(session: McpSession) {
  await session.prepareTurn?.(new AbortController().signal);
  return session.applyPendingTools();
}
function tool(session: McpSession, name: string): ToolDefinition {
  const found = session.tools().find((item) => item.name === `mcp__user_browser__${name}`);
  if (found === undefined) throw new Error(`没有工具 ${name}`);
  return found;
}

it("启动凭证读出即删，不合规的当作没有", () => {
  const value = JSON.stringify({ version: 1, pipe: "nocturne-user-browser-ab12", secret: "s" });
  const env: NodeJS.ProcessEnv = { NOCTURNE_USER_BROWSER_BOOTSTRAP: value };
  expect(takeUserBrowserBootstrap(env)).toEqual({
    pipe: "nocturne-user-browser-ab12",
    secret: "s",
  });
  expect(env).not.toHaveProperty("NOCTURNE_USER_BROWSER_BOOTSTRAP");
  for (const raw of [
    "{",
    JSON.stringify({ version: 2, pipe: "p", secret: "s" }),
    JSON.stringify({ version: 1, pipe: "..\\evil", secret: "s" }),
    JSON.stringify({ version: 1, pipe: "p", secret: "" }),
  ]) {
    const other: NodeJS.ProcessEnv = { NOCTURNE_USER_BROWSER_BOOTSTRAP: raw };
    expect(takeUserBrowserBootstrap(other)).toBeUndefined();
    expect(other).not.toHaveProperty("NOCTURNE_USER_BROWSER_BOOTSTRAP");
  }
});

describe.skipIf(process.platform !== "win32")("用户浏览器来源", () => {
  it("开关从下一轮起生效，关着时模型看不到这组工具", async () => {
    const shell = await fakeShell();
    const session = await openSession(shell);
    expect(await nextTurn(session)).toEqual({ add: [], remove: [] });
    expect(session.tools()).toEqual([]);
    expect(session.status()).toMatchObject([{ name: "user_browser", state: "stopped" }]);

    await shell.on();
    expect((await nextTurn(session)).add.map((item) => item.name)).toEqual(
      TOOLS.map((name) => `mcp__user_browser__${name}`),
    );
    // 没有变化的一轮不替换工具
    expect(await nextTurn(session)).toEqual({ add: [], remove: [] });

    await shell.off();
    expect((await nextTurn(session)).remove).toHaveLength(TOOLS.length);
    expect(session.tools()).toEqual([]);

    // 再打开时端口口令换了，要重新绑定
    await shell.on();
    expect((await nextTurn(session)).add).toHaveLength(TOOLS.length);
    expect((await tool(session, "read").execute({}, context("root", ["a.test"]))).status).toBe(
      "ok",
    );
  });

  it("外部会话也能用，不用经过主会话的准备", async () => {
    const shell = await fakeShell();
    const session = await openSession(shell);
    await shell.on();
    await session.prepareExternalTurn?.(new AbortController().signal);
    session.applyPendingTools();
    expect(session.tools()).toHaveLength(TOOLS.length);
    expect(session.tools().every((item) => item.traits.externalAgentExposed)).toBe(true);
  });

  it("open 和 navigate 按目标网址判定，其余按标签当前网址，列出和关闭不判定", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell);
    await nextTurn(session);
    const url = "https://User:pw@GitHub.com:8443/a/b?token=1#x";
    for (const name of ["open", "navigate"]) {
      const item = tool(session, name);
      const [request] = item.permissionSubjects({ url, tabId: "t1" }, toolScope("root"));
      expect(request).toEqual({ kind: "site", target: "github.com:8443", detail: "/a/b" });
      if (request === undefined) throw new Error("没有判定对象");
      // open 和 navigate 的 resolveSubject 只补浏览器名，不改主机名和路径，外壳不可达也不失败
      expect(await item.resolveSubject?.(request, toolScope("root"), { url, tabId: "t1" })).toEqual(
        request,
      );
      expect(item.validateInput?.({ url })).toBeUndefined();
      for (const wrong of ["github.com", "file:///c:/x", "about:blank", "javascript:1", 3])
        expect(item.validateInput?.({ url: wrong })).toContain("http");
    }
    for (const name of ["list_tabs", "close_tab"])
      expect(tool(session, name).permissionSubjects({ tabId: "t1" }, toolScope("root"))).toEqual(
        [],
      );

    shell.tabs["child/t1"] = { site: "a.test", path: "/inbox" };
    shell.tabs["child/t2"] = { error: { code: "tab_closed", message: "标签已关闭" } };
    const read = tool(session, "read");
    const resolve = async (sessionId: string, tabId: string) => {
      const [request] = read.permissionSubjects({ tabId }, toolScope(sessionId));
      if (request === undefined) throw new Error("没有判定对象");
      return read.resolveSubject?.(request, toolScope(sessionId), { tabId });
    };
    expect(await resolve("child", "t1")).toEqual({
      kind: "site",
      target: "a.test",
      detail: "/inbox",
    });
    await expect(resolve("child", "t2")).rejects.toMatchObject({ code: "tab_closed" });
    await expect(resolve("root", "t1")).rejects.toMatchObject({ code: "tab_not_found" });
    await shell.off();
    await nextTurn(session);
    await expect(resolve("child", "t1")).rejects.toMatchObject({ code: "browser_disabled" });
  });

  it("调用带上判定过的主机名和会话标题", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell, "整理文档");
    await nextTurn(session);
    await tool(session, "click").execute({ tabId: "t" }, context("child", ["a.test"]));
    expect(shell.calls).toEqual([
      {
        name: "click",
        caller: expect.objectContaining({
          sessionId: "child",
          turnId: "turn",
          sites: ["a.test"],
          title: "整理文档",
        }) as unknown,
      },
    ]);
  });

  it("同一轮根会话和子代理共用一个根轮次，用户下一条消息后换新", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell);
    await nextTurn(session);
    const call = async (sessionId: string) => {
      await tool(session, "read").execute({ tabId: "t" }, context(sessionId, ["a.test"]));
      return shell.calls.at(-1)?.caller.rootTurn;
    };
    const first = await call("root");
    expect(typeof first).toBe("string");
    expect(await call("child")).toBe(first);
    await nextTurn(session);
    const second = await call("root");
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
    expect(await call("child")).toBe(second);
    await session.prepareExternalTurn?.(new AbortController().signal);
    expect(await call("root")).not.toBe(second);
  });

  it("后台结果自动唤起的轮次不换根轮次，新的用户输入才换", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell);
    await session.prepareTurn?.(new AbortController().signal, { renewBrowser: true });
    session.applyPendingTools();
    const call = async () => {
      await tool(session, "read").execute({ tabId: "t" }, context("root", ["a.test"]));
      return shell.calls.at(-1)?.caller.rootTurn;
    };
    const first = await call();
    for (const external of [false, true]) {
      for (const renewBrowser of [false, false]) {
        const signal = new AbortController().signal;
        if (external) await session.prepareExternalTurn?.(signal, { renewBrowser });
        else await session.prepareTurn?.(signal, { renewBrowser });
        session.applyPendingTools();
        expect(await call()).toBe(first);
      }
    }
    await session.prepareTurn?.(new AbortController().signal, { renewBrowser: true });
    session.applyPendingTools();
    const second = await call();
    expect(second).not.toBe(first);
    await session.prepareExternalTurn?.(new AbortController().signal, { renewBrowser: true });
    session.applyPendingTools();
    const third = await call();
    expect(third).not.toBe(second);
  });

  it("外部会话插话只换根轮次，不重新读管道，也不动工具", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell);
    await nextTurn(session);
    const read = tool(session, "read");
    const call = async () => {
      await read.execute({ tabId: "t" }, context("root", ["a.test"]));
      return shell.calls.at(-1)?.caller.rootTurn;
    };
    const first = await call();
    // 关掉开关：重新准备会收掉工具
    await shell.off();
    session.renewBrowser?.();
    expect(session.applyPendingTools()).toEqual({ add: [], remove: [] });
    expect(tool(session, "read")).toBe(read);
    const second = await call();
    expect(typeof second).toBe("string");
    expect(second).not.toBe(first);
  });

  it("一轮结束只通知用过这组工具的会话，按需模式也通知", async () => {
    const shell = await fakeShell();
    await shell.on();
    const session = await openSession(shell);
    await nextTurn(session);
    const { callTool } = createMcpOnDemandTools(session.tools());
    const finish = async (sessionId: string) => callTool.finishTurn?.(sessionId, "turn");
    await finish("root");
    expect(shell.finished).toEqual([]);
    await tool(session, "read").execute({ tabId: "t" }, context("child", ["a.test"]));
    await finish("root");
    await finish("child");
    await finish("child");
    expect(shell.finished).toEqual(["child"]);
    await session.close();
    expect(shell.released).toBe(1);
  });

  it("site 主体带浏览器名（open/navigate/tab 工具），未知时省略，不带网址和标题", async () => {
    const shell = await fakeShell();
    shell.tabs["root/t-chrome"] = {
      site: "acme.feishu.cn",
      path: "/docx/Kx2dWk7qPo",
      browser: "chrome",
    };
    shell.tabs["root/t-edge"] = {
      site: "github.com",
      path: "/",
      browser: "edge",
    };
    await shell.on();
    const session = await openSession(shell);
    await nextTurn(session);

    const read = tool(session, "read");
    const resolvedRead = await read.resolveSubject?.(
      { kind: "site", target: "" },
      { sessionId: "root" } as ToolScope,
      { tabId: "t-chrome" },
    );
    expect(resolvedRead).toEqual({
      kind: "site",
      target: "acme.feishu.cn",
      detail: "/docx/Kx2dWk7qPo",
      browser: "chrome",
    });

    const openTool = tool(session, "open");
    expect(
      openTool.permissionSubjects?.(
        { url: "https://acme.feishu.cn/docx/Kx2dWk7qPo?from=tab", browser: "edge" },
        {} as ToolScope,
      ),
    ).toEqual([
      {
        kind: "site",
        target: "acme.feishu.cn",
        detail: "/docx/Kx2dWk7qPo",
        browser: "edge",
      },
    ]);

    // open 未指定 browser 时通过 /browser 解析；未知时省略 browser
    shell.pickedBrowser = "chrome";
    const openAuto = await openTool.resolveSubject?.(
      { kind: "site", target: "acme.feishu.cn", detail: "/docx/Kx2dWk7qPo" },
      { sessionId: "root" } as ToolScope,
      { url: "https://acme.feishu.cn/docx/Kx2dWk7qPo" },
    );
    expect(openAuto).toEqual({
      kind: "site",
      target: "acme.feishu.cn",
      detail: "/docx/Kx2dWk7qPo",
      browser: "chrome",
    });

    shell.pickedBrowser = undefined;
    const openUnknown = await openTool.resolveSubject?.(
      { kind: "site", target: "acme.feishu.cn" },
      { sessionId: "root" } as ToolScope,
      { url: "https://acme.feishu.cn/" },
    );
    expect(openUnknown).toEqual({ kind: "site", target: "acme.feishu.cn" });

    // navigate 按已有标签取浏览器名
    const navTool = tool(session, "navigate");
    const navResolved = await navTool.resolveSubject?.(
      { kind: "site", target: "notion.so" },
      { sessionId: "root" } as ToolScope,
      { tabId: "t-edge", url: "https://notion.so/" },
    );
    expect(navResolved).toEqual({ kind: "site", target: "notion.so", browser: "edge" });
  });
});
