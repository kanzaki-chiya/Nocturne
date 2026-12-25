import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDirs } from "../../../scripts/test/process-cleanup.mjs";
import {
  createRuntime,
  FakeProvider,
  type ExternalAgentConnector,
  type McpConnector,
  type McpOpenScope,
  type McpSession,
  type ToolDefinition,
} from "../src/index.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTempDirs(roots.splice(0));
});

it("外部会话每轮结束都调用工具收尾，失败和正常一样", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "nct-external-finish-"));
  roots.push(root);
  const home = path.join(root, "home");
  await mkdir(home);
  vi.stubEnv("NOCTURNE_HOME", home);
  const finishTurn = vi.fn<(sessionId: string, turnId: string) => Promise<void>>(
    async () => undefined,
  );
  const tool: ToolDefinition = {
    name: "mcp__fixture__touch",
    description: "",
    inputSchema: { type: "object" },
    traits: { mutates: false, concurrencySafe: false, externalAgentExposed: true },
    permissionSubjects: () => [],
    finishTurn,
    execute: async () => ({ status: "ok", modelContent: "" }),
  };
  let scope: McpOpenScope | undefined;
  const noop = async () => undefined;
  const mcp = {
    open: async (opened: McpOpenScope) => {
      scope = opened;
      return {
        startup: noop,
        reconcile: noop,
        tools: () => [tool],
        status: () => [],
        applyPendingTools: () => ({ add: [], remove: [] }),
        close: noop,
      } satisfies McpSession;
    },
  } as unknown as McpConnector;
  let fail = false;
  const externalAgents = {
    openSession: async () => ({
      externalSessionId: "fixture",
      configOptions: [],
      alive: true,
      prompt: async () => {
        if (fail) throw new Error("boom");
        return { stopReason: "end_turn" };
      },
      setConfigOption: async () => [],
      cancel: noop,
      close: noop,
    }),
  } as unknown as ExternalAgentConnector;
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir: path.join(home, "sessions"),
    providers: [new FakeProvider({ scripts: [] })],
    mcp,
    externalAgents,
    externalAgentConfigs: [
      {
        name: "antigravity",
        command: "unused",
        args: [],
        enabled: true,
        managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
      },
    ],
  });
  try {
    const session = await runtime.createSession({
      agent: { recipe: "antigravity" },
      model: "fixture-model",
    });
    await session.submit({ text: "第一轮" });
    expect(finishTurn).toHaveBeenCalledExactlyOnceWith(session.id, expect.any(String));
    fail = true;
    await session.submit({ text: "第二轮" });
    expect(finishTurn).toHaveBeenCalledTimes(2);
    expect(finishTurn.mock.calls[0]?.[1]).not.toBe(finishTurn.mock.calls[1]?.[1]);

    await runtime.renameSession(session.id, "我的标题");
    expect(scope?.sessionTitle?.()).toBe("我的标题");
  } finally {
    await runtime.close();
  }
});
