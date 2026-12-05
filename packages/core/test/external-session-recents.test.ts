import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
  type ExternalAgentConnector,
  type ModelRef,
  type RuntimeSession,
} from "../src/index.js";

const roots: string[] = [];
const sessions: RuntimeSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

async function setup(options?: { recordRecentModel?: (ref: ModelRef) => Promise<void> }) {
  const root = await mkdtemp(path.join(tmpdir(), "nct-ext-recents-"));
  roots.push(root);
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  await mkdir(home);
  await mkdir(workspace);
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      modelsDev: false,
      skills: { sources: { agents: false, claude: false } },
    }),
  );
  await writeFile(
    path.join(home, "external-agents.json"),
    JSON.stringify({
      version: 1,
      agents: [
        {
          name: "antigravity",
          command: "stub-agy",
          args: ["acp"],
          enabled: true,
          managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
        },
      ],
    }),
  );
  const platform = {
    ...createPlatform(),
    homeDir: () => root,
    nocturneHome: () => home,
    env: () => undefined,
  };
  const config = await loadConfig(platform, { nocturneHome: home, env: () => undefined });
  const recordSpy =
    options?.recordRecentModel !== undefined
      ? vi.fn(options.recordRecentModel)
      : vi.fn(config.recordRecentModel.bind(config));
  config.recordRecentModel = recordSpy;

  const diagPath = path.join(root, "diag.jsonl");
  const readDiag = async () => {
    const text = await readFile(diagPath, "utf8").catch(() => "");
    return text
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { kind: string; error?: string });
  };

  const probe = vi.fn<ExternalAgentConnector["probe"]>(async () => ({
    ok: true,
    durationMs: 3,
    agentInfo: { name: "antigravity", version: "1.0.0-stub" },
    configOptions: [
      {
        id: "model",
        name: "Model",
        currentValue: "gemini-4-hydrogen",
        options: [
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
          { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        ],
      },
      {
        id: "thought_level",
        name: "Thought Level",
        currentValue: "medium",
        options: [
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
        ],
      },
    ],
  }));
  const run = vi.fn<ExternalAgentConnector["run"]>(async () => ({
    status: "ok",
    modelContent: "ok",
    output: {
      agent: "antigravity",
      transcriptPath: "",
      stopReason: "end_turn",
      permissionDecisions: { allowed: 0, denied: 0 },
    },
  }));

  const runtime = await createRuntime({
    cwd: workspace,
    sessionsDir: path.join(home, "sessions"),
    config,
    providers: [new FakeProvider({ handler: () => [{ type: "finish", reason: "stop" }] })],
    externalAgents: { run, probe },
    debug: { enabled: true, file: diagPath },
  });

  return { runtime, config, recordSpy, readDiag, home };
}

describe("外部 agent 会话写入 recent-models.json", () => {
  it("新建外部会话、空会话 setAgent、外部会话 setModel 三种情况各写入一次 recents", async () => {
    const f = await setup({ recordRecentModel: async () => undefined });

    // 1. 新建时就是外部会话
    const created = await f.runtime.createSession({
      model: "gemini-4-hydrogen",
      agent: { recipe: "antigravity" },
    });
    sessions.push(created);
    expect(f.recordSpy).toHaveBeenCalledTimes(1);
    expect(f.recordSpy).toHaveBeenLastCalledWith({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });

    // 2. 外部会话内切模型
    await created.setModel("claude-sonnet-5-5");
    expect(f.recordSpy).toHaveBeenCalledTimes(2);
    expect(f.recordSpy).toHaveBeenLastCalledWith({
      provider: "antigravity",
      model: "claude-sonnet-5-5",
    });

    // 3. 空普通会话经 setAgent 变为外部会话
    const ordinary = await f.runtime.createSession({ model: "fake/fake-1" });
    sessions.push(ordinary);
    f.recordSpy.mockClear();

    await ordinary.setAgent({ recipe: "antigravity", model: "gemini-4-hydrogen" });
    expect(f.recordSpy).toHaveBeenCalledTimes(1);
    expect(f.recordSpy).toHaveBeenLastCalledWith({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });
  });

  it("三种路径写入失败时均只记诊断、不阻塞操作", async () => {
    const f = await setup({
      recordRecentModel: async () => {
        throw new Error("disk full");
      },
    });

    const created = await f.runtime.createSession({
      model: "gemini-4-hydrogen",
      agent: { recipe: "antigravity" },
    });
    sessions.push(created);
    await vi.waitFor(async () => {
      const entries = (await f.readDiag()).filter(
        (r) => r.kind === "config.recent_models_write_failed",
      );
      expect(entries).toHaveLength(1);
    });

    await created.setModel("claude-sonnet-5-5");
    await vi.waitFor(async () => {
      const entries = (await f.readDiag()).filter(
        (r) => r.kind === "config.recent_models_write_failed",
      );
      expect(entries).toHaveLength(2);
    });

    const ordinary = await f.runtime.createSession({ model: "fake/fake-1" });
    sessions.push(ordinary);
    await vi.waitFor(async () => {
      const entries = (await f.readDiag()).filter(
        (r) => r.kind === "config.recent_models_write_failed",
      );
      expect(entries).toHaveLength(3);
    });

    await ordinary.setAgent({ recipe: "antigravity", model: "gemini-4-hydrogen" });
    await vi.waitFor(async () => {
      const entries = (await f.readDiag()).filter(
        (r) => r.kind === "config.recent_models_write_failed",
      );
      expect(entries).toHaveLength(4);
      expect(entries[3]).toMatchObject({ error: "disk full" });
    });
  });

  it("真实配置下写入 provider/model 形式并立即可经 listRecentModels 读出", async () => {
    const f = await setup();
    const created = await f.runtime.createSession({
      model: "gemini-4-hydrogen",
      agent: { recipe: "antigravity" },
    });
    sessions.push(created);
    expect(f.runtime.listRecentModels()[0]).toEqual({
      provider: "antigravity",
      model: "gemini-4-hydrogen",
    });

    await created.setModel("claude-sonnet-5-5");
    expect(f.runtime.listRecentModels().slice(0, 2)).toEqual([
      { provider: "antigravity", model: "claude-sonnet-5-5" },
      { provider: "antigravity", model: "gemini-4-hydrogen" },
    ]);

    await vi.waitFor(async () => {
      const raw = JSON.parse(await readFile(path.join(f.home, "recent-models.json"), "utf8")) as {
        version: number;
        models: string[];
      };
      expect(raw.version).toBe(1);
      expect(raw.models.slice(0, 2)).toEqual([
        "antigravity/claude-sonnet-5-5",
        "antigravity/gemini-4-hydrogen",
      ]);
    });
  });
});
