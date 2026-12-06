/**
 * TUI 斜杠命令 /shell（ADR-0022 第 4 节）：无参打开选择页 overlay，
 * 带种类名直接切换；被 env/config 覆盖时给出提示；未切换时兜底消息。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  createRuntime,
  FakeProvider,
  RuntimeCommandError,
  SessionError,
  type Runtime,
  type RuntimeConfig,
  type RuntimeSession,
  type SessionShellInfo,
} from "@nocturne/core";
import { BUILTIN_SLASH_COMMANDS } from "@nocturne/core/protocol";
import { createRuntimeStub } from "@nocturne/core/testing";

import { contextLines, modelErrorText, runSlash, type ProviderBridge } from "../src/commands.js";
import { SLASH_COMMANDS, cliHelpText, completeSlash, helpLines } from "../src/slash-catalog.js";
import * as browser from "../src/provider-login.js";

it("/mcp 登录总是展示地址；系统浏览器不可用不影响命令", async () => {
  const session = fakeSession({
    mcpServers: () => [{ name: "one", state: "auth_required", toolCount: 0, restarts: 0 }],
  });
  const url = "http://localhost/authorize";
  const open = vi.spyOn(browser, "openLoginBrowser").mockResolvedValue(false);
  try {
    const runtime = createRuntimeStub({
      startMcpLogin: async () => ({
        authorizeUrl: url,
        manualInput: "none",
        expiresAt: 0,
        submitManual: async () => undefined,
        cancel: () => undefined,
        completion: Promise.resolve({ providerId: "one" }),
      }),
      logoutMcpServer: vi.fn(),
    });
    expect(await runSlash("/mcp", session)).toMatchObject({
      text: expect.stringContaining("需要登录"),
    });
    expect(await runSlash("/mcp login one", session, undefined, { runtime })).toMatchObject({
      text: url,
    });
    expect(open).toHaveBeenCalledWith(url);
    await runSlash("/mcp logout one", session, undefined, { runtime });
    expect(runtime.logoutMcpServer).toHaveBeenCalledWith({ id: "one", workspaceRoot: undefined });
  } finally {
    open.mockRestore();
  }
});

it("TUI /agents 为只读列表，保留来源、停用和重名警告", async () => {
  const result = await runSlash(
    "/agents",
    fakeSession({
      describeSkills: () => ({
        skills: [],
        warnings: [],
        budget: {
          usedTokens: 0,
          limitTokens: 8000,
          fullCount: 0,
          nameCount: 0,
          disabledCount: 0,
          basis: "fallback",
        },
        scannedDirs: [],
        homeDir: "",
      }),
      describeExternalAgents: async () => ({
        agents: [
          {
            name: "Model",
            command: "fake",
            args: [],
            enabled: true,
            origin: "user",
            editable: false,
          },
          {
            name: "codex",
            command: "fake",
            args: [],
            enabled: false,
            origin: "app",
            editable: true,
          },
        ],
        warnings: ["配置警告"],
      }),
    }),
  );
  expect(result.kind).toBe("message");
  if (result.kind === "message") {
    expect(result.text).toContain("config.json");
    expect(result.text).toContain("程序管理");
    expect(result.text).toContain("已停用");
    expect(result.text).toContain("与内置命令重名");
    expect(result.text).toContain("配置警告");
    expect(result.text).toContain("费用与额度");
    expect(result.text).toContain("fake");
  }
});

it("TUI /compact：压缩成功静默；排队中被撤回（compaction_interrupted 且未开始）不当错误显示", async () => {
  // 成功路径：不输出消息
  const ok = await runSlash(
    "/compact",
    fakeSession({
      compact: async () => undefined,
      subscribe: () => () => undefined,
    }),
  );
  expect(ok.kind).toBe("none");

  // 排队中被撤回：压缩从未开始（无 runtime.status compacting）→ 静默，不当错误显示
  const interrupted = await runSlash(
    "/compact",
    fakeSession({
      compact: async () => {
        throw new RuntimeCommandError("compaction_interrupted", "压缩被中断");
      },
      subscribe: () => () => undefined,
    }),
  );
  expect(interrupted.kind).toBe("none");

  // 压缩已开始后被停止：不是撤回噪声，照常显示原因
  const stopped = await runSlash(
    "/compact",
    fakeSession({
      compact: async () => {
        throw new RuntimeCommandError("compaction_interrupted", "压缩被中断");
      },
      subscribe: (listener) => {
        listener({
          type: "runtime.status",
          seq: 99,
          time: "2026-11-30T00:00:00.000Z",
          sessionId: "s1",
          payload: { status: "compacting" },
        } as never);
        return () => undefined;
      },
    }),
  );
  expect(stopped.kind).toBe("message");
  if (stopped.kind === "message") expect(stopped.text).toContain("压缩被中断");

  // 其他错误照常显示
  const failed = await runSlash(
    "/compact",
    fakeSession({
      compact: async () => {
        throw new RuntimeCommandError("compaction_failed", "没有可压缩的内容");
      },
      subscribe: () => () => undefined,
    }),
  );
  expect(failed.kind).toBe("message");
  if (failed.kind === "message") expect(failed.text).toContain("没有可压缩的内容");
});

function fakeSession(overrides: Partial<RuntimeSession> = {}): RuntimeSession {
  return {
    id: "s1",
    state: () =>
      ({
        config: { model: { provider: "p", model: "m1" }, permissionPreset: "default" },
      }) as ReturnType<RuntimeSession["state"]>,
    shellInfo: () => ({
      selected: "auto",
      source: "auto",
      effective: { kind: "cmd", name: "cmd.exe", path: "C:\\Windows\\System32\\cmd.exe" },
    }),
    listShells: () => [],
    setShell: () => Promise.resolve(),
    ...overrides,
  } as unknown as RuntimeSession;
}

describe("执行方式命令（ADR-0076）", () => {
  it("双端帮助都列出；补全插入命令名加空格，命令后不再补参数", () => {
    const ctx = { effortLevels: [], providerIds: [] };
    expect(helpLines().join("\n")).toContain("/grill-me");
    expect(cliHelpText()).toContain("/grill-me");
    expect(completeSlash("/gri", ctx).map((item) => item.insert)).toEqual(["/grill-me "]);
    expect(completeSlash("/grill-me ", ctx)).toEqual([]);
    expect(completeSlash("/goa", ctx).map((item) => item.insert)).toEqual(["/goal "]);
    expect(completeSlash("/pla", ctx).map((item) => item.insert)).toEqual(["/plan "]);
    expect(completeSlash("/fug", ctx).map((item) => item.insert)).toEqual(["/fugue "]);
    expect(completeSlash("/boo", ctx)).toEqual([]);
    expect(completeSlash("/ens", ctx).map((item) => item.insert)).toEqual(["/ensemble "]);
    expect(completeSlash("/swa", ctx)).toEqual([]);
    expect(cliHelpText()).toContain("/goal");
    expect(cliHelpText()).toContain("/plan");
    expect(cliHelpText()).toContain("/fugue");
    expect(cliHelpText()).not.toContain("/boost");
    expect(helpLines().join("\n")).toContain("/fugue");
    expect(helpLines().join("\n")).not.toContain("/boost");
    expect(cliHelpText()).toContain("/ensemble");
    expect(helpLines().join("\n")).toContain("/ensemble");
  });

  it("/cadenza 已从 TUI 目录、CLI 帮助和补全中移除", () => {
    const ctx = { effortLevels: [], providerIds: [] };
    expect(helpLines().join("\n")).not.toContain("/cadenza");
    expect(helpLines().join("\n")).not.toContain("华彩");
    expect(cliHelpText()).not.toContain("/cadenza");
    expect(cliHelpText()).not.toContain("华彩");
    expect(completeSlash("/cad", ctx)).toEqual([]);
  });
});

describe("TUI /rename", () => {
  it("共用命令表进入双端帮助和命令名补全，不枚举标题参数", () => {
    const ctx = { effortLevels: [], providerIds: [] };
    expect(helpLines().join("\n")).toContain("/rename");
    expect(cliHelpText()).toContain("/rename");
    expect(completeSlash("/ren", ctx).map((item) => item.insert)).toContain("/rename");
    expect(completeSlash("/rename ", ctx)).toEqual([]);
  });
  it("标题原文内部空格保留，无参清空，锁冲突显示固定提示", async () => {
    const renameSession = vi.fn(async (_id: string, title: string) => {
      if (title === "锁") throw new SessionError("session_locked", "locked");
    });
    const rt = createRuntimeStub({ renameSession });
    const context = { runtime: rt };
    const session = fakeSession();
    expect(await runSlash("/rename  我的  标题  ", session, undefined, context)).toEqual({
      kind: "message",
      text: "会话已改名为「我的  标题」",
    });
    expect(await runSlash("/rename ", session, undefined, context)).toEqual({
      kind: "message",
      text: "会话标题已清空",
    });
    expect(await runSlash("/rename 锁", session, undefined, context)).toEqual({
      kind: "message",
      text: "! 这个会话正在别处打开，关掉后再改名",
    });
    expect(renameSession.mock.calls).toEqual([
      ["s1", "我的  标题"],
      ["s1", ""],
      ["s1", "锁"],
    ]);
  });
});

describe("TUI /shell", () => {
  it("无参数 → shell overlay", async () => {
    const r = await runSlash("/shell", fakeSession());
    expect(r).toEqual({ kind: "overlay", name: "shell" });
  });

  it("/shell <种类> 调 setShell；实际切换后确认行交给 config_changed 事件（返回 none）", async () => {
    const calls: string[] = [];
    let effective: SessionShellInfo["effective"] = {
      kind: "cmd",
      name: "cmd.exe",
      path: "C:\\cmd.exe",
    };
    const session = fakeSession({
      shellInfo: () => ({
        selected: calls.at(-1) ?? "auto",
        source: "settings",
        ...(effective !== undefined ? { effective } : {}),
      }),
      setShell: async (k) => {
        calls.push(k);
        effective = { kind: k, name: k, path: `C:\\x\\${k}.exe` };
      },
    });
    const r = await runSlash("/shell pwsh", session);
    expect(calls).toEqual(["pwsh"]);
    expect(r).toEqual({ kind: "none" });
  });

  it("setShell 后生效未变（同种类）→ 兜底消息", async () => {
    const session = fakeSession({
      shellInfo: () => ({
        selected: "cmd",
        source: "settings",
        effective: { kind: "cmd", name: "cmd.exe", path: "C:\\cmd.exe" },
      }),
      setShell: () => Promise.resolve(),
    });
    const r = await runSlash("/shell cmd", session);
    expect(r).toEqual({ kind: "message", text: "shell 已是 cmd" });
  });

  it("被上层覆盖 → 提示已写入但不生效；未安装 → 显示错误", async () => {
    const overridden = fakeSession({
      shellInfo: () => ({
        selected: "bash",
        source: "env",
        effective: { kind: "cmd", name: "cmd.exe", path: "C:\\cmd.exe" },
        overriddenBy: "env",
      }),
      setShell: () => Promise.resolve(),
    });
    const r = await runSlash("/shell bash", overridden);
    expect(r.kind).toBe("message");
    if (r.kind === "message") {
      expect(r.text).toContain("settings.json");
      expect(r.text).toContain("NOCTURNE_SHELL");
    }

    // 未安装的种类：setShell 在写盘前以 invalid_command 拒绝（ADR-0022）
    const missing = fakeSession({
      setShell: () =>
        Promise.reject(
          new Error("invalid_command: 指定的 shell sh 未安装；可用 shell：pwsh | bash | cmd"),
        ),
    });
    const r2 = await runSlash("/shell sh", missing);
    expect(r2.kind).toBe("message");
    if (r2.kind === "message") expect(r2.text).toContain("sh 未安装");
  });

  it("未知种类 → setShell 抛错显示为消息", async () => {
    const session = fakeSession({
      setShell: () => Promise.reject(new Error("未知 shell：fish")),
    });
    const r = await runSlash("/shell fish", session);
    expect(r.kind).toBe("message");
    if (r.kind === "message") expect(r.text).toContain("未知 shell");
  });
});

describe("TUI /provider model（ADR-0024 第 5 节）", () => {
  const provider = {
    config: {} as unknown as RuntimeConfig,
    reloadConfig: async () => ({}) as unknown as RuntimeConfig,
    updateProviders: () => undefined,
  } satisfies ProviderBridge;

  it("带模型 id 直达编辑页（provider-page + modelTarget）", async () => {
    const r = await runSlash("/provider model corp m1", fakeSession(), provider);
    expect(r).toEqual({
      kind: "provider-page",
      modelTarget: { providerId: "corp", modelId: "m1" },
    });
  });

  it("只给服务商名 → 打开模型列表", async () => {
    const r = await runSlash("/provider model corp", fakeSession(), provider);
    expect(r).toEqual({ kind: "provider-page", modelTarget: { providerId: "corp" } });
  });

  it("缺参数 → 用法提示", async () => {
    const r = await runSlash("/provider model", fakeSession(), provider);
    expect(r).toEqual({
      kind: "message",
      text: "用法：/provider model <服务商> [<模型>] [on|off]",
    });
  });

  it("未知子命令提示列出 model", async () => {
    const r = await runSlash("/provider bogus", fakeSession(), provider);
    expect(r.kind).toBe("message");
    if (r.kind === "message") {
      expect(r.text).toContain("未知子命令 bogus");
      expect(r.text).toContain("model <名称>");
      expect(r.text).not.toContain("image");
    }
  });
});

describe("TUI /provider 启停（ADR-0054 §5）", () => {
  const provider = {
    config: {} as unknown as RuntimeConfig,
    reloadConfig: async () => ({}) as unknown as RuntimeConfig,
    updateProviders: () => undefined,
  } satisfies ProviderBridge;

  const runtime = (): Runtime =>
    createRuntimeStub({
      setProviderEnabled: vi.fn(async () => undefined),
      setModelsEnabled: vi.fn(async () => undefined),
    });

  it("/provider disable <名称> 写停用；enable 写启用", async () => {
    const rt = runtime();
    const off = await runSlash("/provider disable corp", fakeSession(), provider, { runtime: rt });
    expect(rt.setProviderEnabled).toHaveBeenCalledWith({ provider: "corp", enabled: false });
    expect(off).toEqual({ kind: "message", text: "已停用 corp" });

    const on = await runSlash("/provider enable corp", fakeSession(), provider, { runtime: rt });
    expect(rt.setProviderEnabled).toHaveBeenLastCalledWith({ provider: "corp", enabled: true });
    expect(on).toEqual({ kind: "message", text: "已启用 corp" });
  });

  it("/provider model <名称> <模型> on|off 启停单个模型", async () => {
    const rt = runtime();
    const off = await runSlash("/provider model corp m1 off", fakeSession(), provider, {
      runtime: rt,
    });
    expect(rt.setModelsEnabled).toHaveBeenCalledWith({
      provider: "corp",
      models: ["m1"],
      enabled: false,
    });
    expect(off).toEqual({ kind: "message", text: "已停用 corp/m1" });

    const on = await runSlash("/provider model corp m1 on", fakeSession(), provider, {
      runtime: rt,
    });
    expect(rt.setModelsEnabled).toHaveBeenLastCalledWith({
      provider: "corp",
      models: ["m1"],
      enabled: true,
    });
    expect(on).toEqual({ kind: "message", text: "已启用 corp/m1" });
  });

  it("不带 on|off 仍直达编辑页；第三参数非法 → 用法提示", async () => {
    const direct = await runSlash("/provider model corp m1", fakeSession(), provider, {
      runtime: runtime(),
    });
    expect(direct).toEqual({
      kind: "provider-page",
      modelTarget: { providerId: "corp", modelId: "m1" },
    });

    const bad = await runSlash("/provider model corp m1 bogus", fakeSession(), provider, {
      runtime: runtime(),
    });
    expect(bad).toEqual({ kind: "message", text: "用法：/provider model <服务商> <模型> on|off" });
  });

  it("缺名称 → 用法提示", async () => {
    const r = await runSlash("/provider disable", fakeSession(), provider, { runtime: runtime() });
    expect(r).toEqual({ kind: "message", text: "用法：/provider disable <名称>" });
  });
});

describe("modelErrorText（ADR-0054 §3/§5）", () => {
  it("停用型 invalid_model 追加换模型/重新启用；其余原样", () => {
    const disabled = new RuntimeCommandError("invalid_model", "模型 m1 已停用", {
      disabled: "model",
      model: { provider: "corp", model: "m1" },
    });
    expect(modelErrorText(disabled)).toContain("模型 m1 已停用");
    expect(modelErrorText(disabled)).toContain("/model 换模型");
    expect(modelErrorText(disabled)).toContain("/provider model corp m1 on");
    expect(
      modelErrorText(
        new RuntimeCommandError("invalid_model", "服务商已停用", {
          disabled: "provider",
          model: { provider: "corp", model: "m1" },
        }),
      ),
    ).toContain("/provider enable corp");

    expect(modelErrorText(new RuntimeCommandError("invalid_model", "未知模型 x"))).toBe(
      "未知模型 x",
    );
    expect(modelErrorText(new Error("boom"))).toBe("boom");
  });

  it("双重停用同时给出模型与服务商两条重新启用命令", () => {
    const text = modelErrorText(
      new RuntimeCommandError("invalid_model", "模型 corp/m1 已停用", {
        disabled: "model",
        model: { provider: "corp", model: "m1" },
        providerDisabled: true,
      }),
    );
    expect(text).toContain("/provider model corp m1 on");
    expect(text).toContain("/provider enable corp");
  });
});

describe("TUI /context 面板（ADR-0046 第 5 节）", () => {
  const contextSession = (breakdown?: object): RuntimeSession =>
    fakeSession({
      describeContext: () =>
        ({
          report: {
            sections: [
              { name: "system", source: "v1", chars: 100, estimatedTokens: 25 },
              {
                name: "history",
                source: "3 entries",
                chars: 400,
                estimatedTokens: 100,
                ...(breakdown !== undefined ? { breakdown } : {}),
              },
            ],
            totalChars: 500,
            estimatedTokens: 125,
            budgetTokens: 100_000,
          },
          overBudget: false,
        }) as ReturnType<RuntimeSession["describeContext"]>,
    });

  it("history 行下缩进列出细分，为 0 的项省略", () => {
    const text = contextLines(
      contextSession({
        user: { chars: 200, estimatedTokens: 50 },
        assistant: { chars: 0, estimatedTokens: 0 },
        tool: { chars: 150, estimatedTokens: 40 },
        summary: { chars: 50, estimatedTokens: 10 },
      }),
    ).join("\n");
    expect(text).toContain("history");
    expect(text).toContain("    user           200 chars  ~50 tok");
    expect(text).toContain("    tool           150 chars  ~40 tok");
    expect(text).toContain("    summary         50 chars  ~10 tok");
    expect(text).not.toContain("assistant");
  });

  it("差额为正时在末尾列出 other，不为 0 或负数", () => {
    const lines = contextLines(contextSession()).join("\n");
    expect(lines).not.toContain("other");
    const session = fakeSession({
      describeContext: () =>
        ({
          report: {
            sections: [{ name: "system", source: "v1", chars: 100, estimatedTokens: 25 }],
            totalChars: 100,
            estimatedTokens: 90,
            budgetTokens: 100,
            unattributedTokens: 65,
          },
          overBudget: false,
        }) as ReturnType<RuntimeSession["describeContext"]>,
    });
    expect(contextLines(session).join("\n")).toContain("other              0 chars  ~65 tok");
  });

  it("摘要处的子目录说明使用中文标签并带来源路径", () => {
    const original = contextSession().describeContext();
    const session = fakeSession({
      describeContext: () => ({
        ...original,
        report: {
          ...original.report,
          sections: [
            ...original.report.sections,
            {
              name: "subdirInstructions",
              source: "pkg/a/AGENTS.md",
              chars: 160,
              estimatedTokens: 40,
            },
          ],
        },
      }),
    });
    expect(contextLines(session)).toContain(
      "  子目录说明       160 chars  ~40 tok  pkg/a/AGENTS.md",
    );
    expect(contextLines(contextSession()).some((line) => line.includes("子目录说明"))).toBe(false);
  });

  it("无 breakdown（旧报告）时只渲染分区行", () => {
    const text = contextLines(contextSession()).join("\n");
    expect(text).toContain("history");
    expect(text).not.toContain("    user");
  });

  it("明细大于总量时显示的行之和等于总量", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nct-tui-ctx-scale-"));
    vi.stubEnv("NOCTURNE_HOME", dir);
    let runtime: Runtime | undefined;
    try {
      runtime = await createRuntime({
        cwd: dir,
        sessionsDir: path.join(dir, "sessions"),
        providers: [
          new FakeProvider({
            scripts: [
              [
                { type: "text_delta", text: "答".repeat(800) },
                { type: "usage", usage: { inputTokens: 120, outputTokens: 30 } },
              ],
            ],
          }),
        ],
      });
      const session = await runtime.createSession({ model: "fake/fake-1" });
      await session.submit({ text: "问".repeat(400) });
      const outputLines = contextLines(session);
      const totalMatch = /合计 ~(\d+) \/ \d+ tok/.exec(outputLines.at(-1) ?? "");
      expect(totalMatch).not.toBeNull();
      const total = Number(totalMatch?.[1]);
      expect(total).toBe(150);
      const parseTok = (line: string | undefined): number => {
        const m = /~(\d+) tok/.exec(line ?? "");
        expect(m).not.toBeNull();
        return Number(m?.[1]);
      };
      const topRows = outputLines.filter((line) => /^ {2}[a-z]/.test(line));
      const topSum = topRows.reduce((sum, line) => sum + parseTok(line), 0);
      expect(topSum).toBe(total);
      const historyLine = topRows.find((line) => line.startsWith("  history "));
      const historyTokens = parseTok(historyLine);
      const subRows = outputLines.filter((line) => /^ {4}[a-z]/.test(line));
      const subSum = subRows.reduce((sum, line) => sum + parseTok(line), 0);
      expect(subSum).toBe(historyTokens);
      expect(outputLines.join("\n")).not.toContain("other");
    } finally {
      await runtime?.close();
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("内置命令名单", () => {
  it("/search 仅出现在 TUI 命令表与补全中，支持无参或预填查询词", async () => {
    const session = fakeSession({});
    expect(await runSlash("/search", session)).toEqual({ kind: "overlay", name: "search" });
    expect(await runSlash("/search  跨会话  词 ", session)).toEqual({
      kind: "overlay",
      name: "search",
      query: "跨会话  词",
    });
    expect(helpLines().join("\n")).toContain("/search");
    expect(cliHelpText()).not.toContain("/search");
    expect(
      completeSlash("/sea", { effortLevels: [], providerIds: [] }).some(
        (c) => c.insert === "/search",
      ),
    ).toBe(true);
  });

  it("TUI /suite 命令解析、帮助与补全", async () => {
    const session = fakeSession();
    expect(await runSlash("/suite", session)).toEqual({ kind: "overlay", name: "suite" });
    expect(await runSlash("/suite overview", session)).toEqual({ kind: "suite-overview" });
    expect(await runSlash("/suite   插件兼容  ", session)).toEqual({
      kind: "suite-open",
      target: "插件兼容",
    });
    expect(helpLines().join("\n")).toContain("/suite");
    expect(helpLines().join("\n")).toContain("组曲");
    expect(cliHelpText()).not.toContain("/suite");
    expect(
      completeSlash("/sui", { effortLevels: [], providerIds: [] }).some(
        (c) => c.insert === "/suite",
      ),
    ).toBe(true);
  });

  it("TUI 每个斜杠命令都在 Core 的 BUILTIN_SLASH_COMMANDS 里", () => {
    // 技能与命令重名时禁止斜杠调用（skills.md 第 6 节）；新增命令要同步名单
    const builtin = new Set(BUILTIN_SLASH_COMMANDS);
    for (const cmd of SLASH_COMMANDS) {
      expect(builtin.has(cmd.name.slice(1)), cmd.name).toBe(true);
    }
  });
});
