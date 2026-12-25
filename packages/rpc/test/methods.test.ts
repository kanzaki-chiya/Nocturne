import { mkdirSync, readFileSync, writeFileSync, unlinkSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fsPromises from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as core from "@nocturne/core";
import {
  createCredentialStore,
  createPlatform,
  createRuntime,
  FakeProvider,
  loadConfig,
} from "@nocturne/core";
import type { RuntimeEvent } from "@nocturne/core/protocol";
import { createRuntimeStub } from "@nocturne/core/testing";
import { encodeBase64 } from "@nocturne/rpc/client";
import {
  CONFIG_METHODS,
  CONFIG_NOT_MAPPED,
  createRpcServer,
  PROVIDER_FUNCTION_METHODS,
  PROVIDER_FUNCTIONS_NOT_MAPPED,
  RUNTIME_METHODS,
  RUNTIME_NOT_MAPPED,
  SESSION_METHODS,
  SESSION_NOT_MAPPED,
} from "@nocturne/rpc/server";

import {
  cleanupTmp,
  connect,
  connectWithConfig,
  MODEL,
  textScript,
  tmpDir,
  VISION_MODELS,
} from "./harness.js";

const here = path.dirname(fileURLToPath(import.meta.url));
/** packages/core/src/index.ts：覆盖测试按源文件解析服务商配置导出块 */
const coreIndexPath = path.resolve(here, "../../core/src/index.ts");

/** 只取服务端的方法名集合（覆盖检查不需要真的会话） */
function methodNames(): readonly string[] {
  return createRpcServer({
    nocturneVersion: "0",
    createRuntime: () => Promise.resolve({ runtime: createRuntimeStub() }),
  }).methods;
}

afterEach(cleanupTmp);

const PNG_2x3 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2,
  0, 0, 0, 3, 8, 6, 0, 0, 0,
]);

describe("runtime.* 方法映射", () => {
  it("运行时 Shell RPC 往返与参数校验", async () => {
    const h = await connectWithConfig();
    const shells = await h.client.runtime.listShells({ workspaceRoot: h.ws });
    expect(shells).toHaveLength(5);
    const target = shells.find((item) => item.available)?.kind;
    expect(target).toBeDefined();
    const items = await h.client.runtime.setShellSetting(target as string);
    expect(items.find((item) => item.key === "shell")?.saved).toBe(target);
    await h.client.runtime.setShellSetting("auto");
    await expect(
      h.client.call("runtime.setShellSetting", { kind: 1 as never }),
    ).rejects.toMatchObject({ rpcCode: -32602 });
    await expect(
      h.client.call("runtime.listShells", { workspaceRoot: 1 as never }),
    ).rejects.toMatchObject({ rpcCode: -32602 });
    h.client.close();
    await h.served;
  });
  it("审查样例 RPC 往返：列表、未配置拒绝、按已保存配置逐条运行、参数校验", async () => {
    const allNo = JSON.stringify({
      requested: false,
      destroys: false,
      credentials: false,
      exfiltrates: false,
      weakens: false,
      crosses: false,
      opaque: false,
      reason: "离线",
    });
    const h = await connectWithConfig({ scripts: [textScript(allNo)] });
    const list = await h.client.runtime.listReviewerSamples();
    expect(list.length).toBeGreaterThanOrEqual(18);
    expect(list[0]).toEqual({
      id: expect.any(String) as string,
      title: expect.any(String) as string,
      expect: expect.stringMatching(/^(allow|ask)$/) as string,
    });
    await expect(h.client.runtime.testReviewerSample("pnpm-install")).rejects.toMatchObject({
      code: "invalid_command",
      message: "安全审查未配置或已关闭",
    });
    await h.client.runtime.updateSettings({
      "permission.reviewer": { backend: "model", model: { provider: "fake", model: "fake-model" } },
    });
    const result = await h.client.runtime.testReviewerSample("pnpm-install", {
      workspaceRoot: h.ws,
    });
    expect(result).toMatchObject({
      id: "pnpm-install",
      expected: "allow",
      actual: "allow",
      match: true,
      reason: "离线",
    });
    await expect(
      h.client.call("runtime.testReviewerSample", { sampleId: 1 as never }),
    ).rejects.toMatchObject({ rpcCode: -32602 });
    h.client.close();
    await h.served;
  });
  it("createSession / listSessions / resumeSession / forkSession", async () => {
    const h = await connect({ scripts: [textScript("hello")] });
    const { opened, session } = await h.client.runtime.createSession({ model: MODEL });
    expect(opened).toMatchObject({
      sessionId: session.id,
      config: { model: { provider: "fake", model: "fake-model" }, permissionPreset: "default" },
      warnings: [],
      lastSeq: 1,
    });
    expect(opened.meta.id).toBe(session.id);

    expect(await session.submit({ text: "hi" })).toBe("done");
    const listed = await h.client.runtime.listSessions();
    expect(listed.map((s) => s.id)).toEqual([session.id]);
    expect(await h.client.runtime.searchSessions({ query: "hello" })).toEqual([
      expect.objectContaining({ sessionId: session.id }),
    ]);
    expect(await h.client.runtime.listSessions({ cwd: path.join(h.ws, "elsewhere") })).toEqual([]);

    // 同一连接里已打开的会话不能再 resume
    await expect(h.client.runtime.resumeSession(session.id)).rejects.toMatchObject({
      code: "session_already_open",
    });

    const userSeq = (await session.rewindTargets())[0]?.seq ?? 0;
    const forkedId = await h.client.runtime.forkSession(session.id, { targetSeq: userSeq });
    expect(forkedId).not.toBe(session.id);
    await session.close();

    const resumed = await h.client.runtime.resumeSession(forkedId);
    expect(resumed.opened.meta.id).toBe(forkedId);
    expect(resumed.opened.meta.forkedFrom).toMatchObject({ sessionId: session.id });
    await resumed.session.close();

    // 已关闭的会话上的调用报 unknown_session
    await expect(session.state()).rejects.toMatchObject({ code: "unknown_session" });
    h.client.close();
    await h.served;
  });

  it("runtime.createSession 忽略外部传入的 sessionMcp（仅限进程内宿主注入）", async () => {
    const h = await connect({ scripts: [textScript("rpc-ok")] });
    const opened = await h.client.call("runtime.createSession", {
      model: MODEL,
      // 模拟外部 RPC 客户端试图注入非法的宿主 MCP（若被透传会因 strictHostMcp 失败）
      sessionMcp: {
        strict: true,
        servers: [
          {
            name: "injected_via_rpc",
            origin: "host",
            type: "stdio",
            command: "__nonexistent_binary__",
          },
        ],
      },
    } as never);
    expect(opened.sessionId).toBeTruthy();
    await h.client.call("session.close", { sessionId: opened.sessionId });
    h.client.close();
    await h.served;
  });

  it("listPages 将全部项目选项传到 Core，并保留按项目查询", async () => {
    const h = await connect();
    try {
      expect(await h.client.runtime.listPages({ projectKey: "example" })).toEqual({
        projectKey: "example",
        items: [],
      });
      expect(
        await h.client.runtime.listPages({ projectKey: "example", allProjects: true }),
      ).toEqual({ projectKey: "", items: [] });
      await expect(
        h.client.call("runtime.listPages", { allProjects: "true" as never }),
      ).rejects.toMatchObject({ rpcCode: -32602 });
    } finally {
      h.client.close();
      await h.served;
    }
  });

  it("searchSessions 校验 query，并由同一连接的新查询中止旧查询", async () => {
    const h = await connect();
    await expect(h.client.call("runtime.searchSessions", {} as never)).rejects.toMatchObject({
      rpcCode: -32602,
    });
    await expect(
      h.client.call("runtime.searchSessions", { query: 1 as never }),
    ).rejects.toMatchObject({ rpcCode: -32602 });

    const runtime = h.runtimes[0];
    if (runtime === undefined) throw new Error("缺少测试 Runtime");
    let oldStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      oldStarted = resolve;
    });
    let oldAborted = false;
    vi.spyOn(runtime, "searchSessions").mockImplementation(async (query, options) => {
      if (query !== "old") return [{ sessionId: query, mtimeMs: 2 }];
      oldStarted?.();
      await new Promise<void>((resolve, reject) => {
        options?.signal?.addEventListener("abort", () => {
          oldAborted = true;
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
      return [];
    });
    const old = h.client.runtime.searchSessions({ query: "old" });
    await started;
    const fresh = await h.client.runtime.searchSessions({ query: "new" });
    expect(fresh).toEqual([{ sessionId: "new", mtimeMs: 2 }]);
    expect(await old).toEqual([]);
    expect(oldAborted).toBe(true);
    h.client.close();
    await h.served;
  });

  it("只读查询与偏好：undefined 在线上是 null，客户端还原", async () => {
    const h = await connect();
    const { runtime } = h.client;
    expect((await runtime.listModels()).map((m) => `${m.ref.provider}/${m.ref.model}`)).toContain(
      MODEL,
    );
    expect(await runtime.defaultModel()).toBeUndefined();
    expect(await runtime.listRecentModels()).toEqual([]);
    expect(await runtime.describeSettings()).toEqual(h.runtimes[0]?.describeSettings());
    expect((await runtime.describeModelRoles()).map((r) => r.role)).toEqual([
      "task",
      "vision",
      "smol",
    ]);
    expect(await runtime.getPreference("theme")).toBeUndefined();
    expect(await runtime.listReviewerProviders()).toEqual([]);
    // 未注入 RuntimeConfig：写偏好被拒绝，文案原样返回
    await expect(runtime.setPreference("theme", "dark")).rejects.toMatchObject({
      rpcCode: -32000,
      message: "未注入 RuntimeConfig，无法保存偏好",
    });
    h.client.close();
    await h.served;
  });

  it("会话级工作区：createSession 带 cwd/workspaceRoot，运行时查询按 workspaceRoot", async () => {
    // ADR-0051：单后台下会话自带工作区；服务端派发查询前先加载目标工作区层
    const ws2 = tmpDir("nct-rpc-ws2-");
    mkdirSync(path.join(ws2, ".nocturne"), { recursive: true });
    writeFileSync(
      path.join(ws2, ".nocturne", "config.json"),
      JSON.stringify({ model: "proj/ws2-model" }),
    );
    const h = await connectWithConfig({ scripts: [textScript("hi")] });
    await h.config.setWorkspaceTrusted(ws2, true);
    const ws2Real = await createPlatform().resolveReal(ws2);

    const { opened, session } = await h.client.runtime.createSession({
      model: MODEL,
      cwd: ws2,
      workspaceRoot: ws2,
    });
    expect(opened.meta.cwd).toBe(ws2);
    expect(opened.meta.workspaceRoot).toBe(ws2Real);
    await session.submit({ text: "hi" });
    await session.close();

    // 工作区级查询：服务端在派发前把 ws2 项目层加载进配置对象
    expect(await h.client.runtime.defaultModel({ workspaceRoot: ws2 })).toEqual({
      provider: "proj",
      model: "ws2-model",
    });
    // 缺省与后台启动目录（h.ws，无项目配置）一致
    expect(await h.client.runtime.defaultModel()).toBeUndefined();
    expect(
      (await h.client.runtime.listModels({ workspaceRoot: ws2 })).map(
        (m) => `${m.ref.provider}/${m.ref.model}`,
      ),
    ).toContain(MODEL);
    expect(await h.client.runtime.describeSettings({ workspaceRoot: ws2 })).toEqual(
      h.runtimes[0]?.describeSettings({ workspaceRoot: ws2Real }),
    );

    // 恢复的会话沿用日志里记录的工作区
    const resumed = await h.client.runtime.resumeSession(session.id);
    expect(resumed.opened.meta.workspaceRoot).toBe(ws2Real);
    await resumed.session.close();
    h.client.close();
    await h.served;
  });

  it("describeSettings 将工作区别名解析为真实路径并读取项目层", async () => {
    const workspace = tmpDir("nct-rpc-real-");
    const alias = path.join(tmpDir("nct-rpc-alias-"), "workspace");
    symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");
    mkdirSync(path.join(workspace, ".nocturne"));
    writeFileSync(
      path.join(workspace, ".nocturne", "config.json"),
      JSON.stringify({ model: "proj/real-model" }),
    );
    const h = await connectWithConfig();
    try {
      const real = await createPlatform().resolveReal(workspace);
      await h.config.setWorkspaceTrusted(real, true);
      const settings = await h.client.runtime.describeSettings({ workspaceRoot: alias });
      expect(settings.find((item) => item.key === "defaultModel")).toMatchObject({
        effective: "proj/real-model",
        source: "project",
      });
      // 别名查询预加载的层也必须能被会话元数据中的真实路径同步读取。
      expect(
        h.runtimes[0]
          ?.describeSettings({ workspaceRoot: real })
          .find((item) => item.key === "defaultModel"),
      ).toMatchObject({ effective: "proj/real-model", source: "project" });
    } finally {
      h.client.close();
      await h.served;
    }
  });

  it("参数校验与 Runtime 拒绝：reasoningEffort、role、model 形状", async () => {
    const h = await connect();
    await expect(
      h.client.runtime.createSession({ model: MODEL, reasoningEffort: "ultra" as "high" }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(
      h.client.call("runtime.setModelRole", { role: "boss" as "task", ref: null }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await expect(h.client.runtime.createSession({ model: "no-slash" })).rejects.toMatchObject({
      code: "invalid_command",
      rpcCode: -32001,
    });
    // { provider, model } 形式同样接受
    const { session } = await h.client.runtime.createSession({
      model: { provider: "fake", model: "fake-model" },
    });
    await session.close();
    h.client.close();
    await h.served;
  });
});

describe("session.* 方法映射", () => {
  it("状态、配置与只读查询", async () => {
    const h = await connect({ scripts: [textScript("hello")] });
    writeFileSync(path.join(h.ws, "a.txt"), "x");
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    await session.submit({ text: "hi" });

    const state = await session.state();
    expect(state).toMatchObject({ meta: { id: session.id }, lastSeq: expect.any(Number) });
    expect(state).not.toHaveProperty("history");
    expect(state).not.toHaveProperty("unsettledCalls");

    const context = await session.describeContext();
    expect(context).not.toHaveProperty("request");
    expect(context).toMatchObject({ overBudget: false, mustCompact: false });
    expect(context.report).toBeDefined();
    expect(await session.readExternalQuota()).toBeNull();
    expect(await h.client.runtime.readExternalAgentQuota({ name: "antigravity" })).toBeNull();
    await expect(h.client.call("agents.readExternalAgentQuota", {} as never)).rejects.toMatchObject(
      { rpcCode: -32602 },
    );

    expect(await session.reasoningEffortInfo()).toMatchObject({ current: "off", available: [] });
    expect(await session.visionInfo()).toMatchObject({ imageInput: true });
    expect((await session.listShells()).length).toBeGreaterThan(0);
    expect(await session.shellInfo()).toMatchObject({ selected: expect.any(String) });
    expect(await session.mcpServers()).toEqual([]);
    expect((await session.fileIndex()).map((e) => e.path)).toContain("a.txt");
    expect(await session.resolveFiles(["a.txt", "missing.txt"])).toMatchObject([
      { input: "a.txt", withinWorkspace: true, exists: true, isDirectory: false },
      { input: "missing.txt", withinWorkspace: true, exists: false },
    ]);
    await expect(
      h.client.call("session.resolveFiles", {
        sessionId: session.id,
        paths: "x" as never,
      }),
    ).rejects.toMatchObject({ rpcCode: -32602 });
    // 面板读文件是 runtime 级（ADR-0060 修订 2026-10-18）：只收绝对路径
    expect(await h.client.runtime.readFile(path.join(h.ws, "a.txt"))).toMatchObject({
      kind: "text",
      text: "x",
    });
    await expect(h.client.runtime.readFile("a.txt")).rejects.toMatchObject({
      rpcCode: -32002,
      code: "invalid_file_path",
    });
    // 会话级读文件（ADR-0084）：只收相对工作区且在 fileIndex 可见范围内的文本文件
    expect(await session.readFile("a.txt")).toEqual({
      kind: "text",
      path: "a.txt",
      text: "x",
      bytes: 1,
    });
    await expect(session.readFile(path.join(h.ws, "a.txt"))).rejects.toMatchObject({
      rpcCode: -32002,
      code: "invalid_file_path",
    });

    expect(await session.readInputHistory()).toEqual([]);
    await session.recordInputHistory("第一条");
    expect(await session.readInputHistory()).toEqual(["第一条"]);

    await session.setPermissionPreset("auto-edit");
    await session.setModel({ provider: "fake", model: "fake-model" });
    expect((await session.state()).config.permissionPreset).toBe("auto-edit");
    await expect(session.setPermissionPreset("nope")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(session.setReasoningEffort("high")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await expect(session.setShell("no-such-shell")).rejects.toMatchObject({
      code: "invalid_command",
    });
    await session.close();
    h.client.close();
    await h.served;
  });

  it("rewindTargets / rewind(conversation) / compact 的结果与错误经 RPC 透传", async () => {
    const h = await connect({ scripts: [textScript("a"), textScript("b")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    await session.submit({ text: "第一轮" });
    await session.submit({ text: "第二轮" });
    const targets = await session.rewindTargets();
    expect(targets).toHaveLength(2);
    const files = await session.rewind(targets[0]?.seq ?? 0, "conversation");
    expect(files).toEqual([]);
    expect((await session.rewindTargets()).length).toBeLessThanOrEqual(1);
    await expect(session.rewind(9999, "conversation")).rejects.toMatchObject({
      code: "invalid_command",
    });
    // 历史已回退到空：没有可压缩边界，错误码原样返回
    await expect(session.compact()).rejects.toMatchObject({ code: expect.any(String) });
    await session.close();
    h.client.close();
    await h.served;
  });

  it("任意文件附件 base64 往返，引用内容可读", async () => {
    const h = await connect({ scripts: [textScript("收到")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const events: RuntimeEvent[] = [];
    await session.subscribe((e) => events.push(e));
    const data = new TextEncoder().encode("rpc file\n");
    await session.submit({
      attachments: [{ data, mimeType: "text/plain", label: "a.txt", source: "paste" }],
    });
    const event = events.find((e) => e.type === "message.user");
    expect(event?.type === "message.user" && event.payload.files?.[0]).toMatchObject({
      label: "a.txt",
      source: "paste",
      file: "file-1.txt",
    });
    expect(await session.readAttachment("file-1.txt")).toEqual({
      data,
      mimeType: "text/plain",
      bytes: data.length,
    });
    await session.close();
    h.client.close();
    await h.served;
  });

  it("图片附件以 base64 传输，Core 校验后落盘", async () => {
    const h = await connect({ scripts: [textScript("看到了")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    const events: RuntimeEvent[] = [];
    await session.subscribe((e) => events.push(e));
    await session.submit({
      text: "看 [Image #1]",
      attachments: [{ data: PNG_2x3, mimeType: "image/png", label: "剪贴板" }],
    });
    const user = events.find((e) => e.type === "message.user");
    expect(user?.type === "message.user" && user.payload.attachments?.[0]).toMatchObject({
      file: "img-1.png",
      label: "剪贴板",
    });
    const saved = path.join(h.sessionsDir, "attachments", session.id, "img-1.png");
    expect(new Uint8Array(readFileSync(saved))).toEqual(PNG_2x3);
    expect(
      await h.client.call("session.readAttachment", { sessionId: session.id, file: "img-1.png" }),
    ).toEqual({
      data: Buffer.from(PNG_2x3).toString("base64"),
      mimeType: "image/png",
      bytes: PNG_2x3.length,
    });
    const image = await session.readAttachment("img-1.png");
    expect(image.data).toBeInstanceOf(Uint8Array);
    expect(image).toEqual({ data: PNG_2x3, mimeType: "image/png", bytes: PNG_2x3.length });

    // 不是 base64：invalid_params，不进 Runtime
    await expect(
      h.client.call("session.submit", {
        sessionId: session.id,
        text: "x",
        attachments: [{ data: "###", mimeType: "image/png" }],
      }),
    ).rejects.toMatchObject({ code: "invalid_params" });
    await session.close();
    h.client.close();
    await h.served;
  });

  it("附件错误码和 SessionError 类经内存管道原样往返，参数校验留在 RPC", async () => {
    const h = await connect({ scripts: [textScript("看到了")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    await session.submit({
      text: "image",
      attachments: [{ data: PNG_2x3, mimeType: "image/png" }],
    });
    const saved = path.join(h.sessionsDir, "attachments", session.id, "img-1.png");
    for (const file of ["output.txt", "not-registered.png"]) {
      await expect(session.readAttachment(file)).rejects.toMatchObject({
        code: "attachment_not_found",
        rpcCode: -32002,
        errorName: "SessionError",
      });
    }
    for (const file of ["../img-1.png", "nested\\img-1.png", "C:\\image.png", "img-1.png:secret"]) {
      await expect(session.readAttachment(file)).rejects.toMatchObject({
        code: "invalid_attachment_file",
        rpcCode: -32002,
        errorName: "SessionError",
      });
    }
    const read = vi
      .spyOn(fsPromises, "readFile")
      .mockRejectedValueOnce(Object.assign(new Error("access denied"), { code: "EACCES" }));
    try {
      await expect(session.readAttachment("img-1.png")).rejects.toMatchObject({
        code: "attachment_read_failed",
        rpcCode: -32002,
        errorName: "SessionError",
      });
    } finally {
      read.mockRestore();
    }
    const changed = new Uint8Array(PNG_2x3);
    changed[changed.length - 1] = 7;
    writeFileSync(saved, changed);
    await expect(session.readAttachment("img-1.png")).rejects.toMatchObject({
      code: "attachment_corrupt",
      rpcCode: -32002,
      errorName: "SessionError",
    });
    writeFileSync(saved, PNG_2x3.subarray(0, 4));
    await expect(session.readAttachment("img-1.png")).rejects.toMatchObject({
      code: "attachment_corrupt",
      rpcCode: -32002,
    });
    unlinkSync(saved);
    await expect(session.readAttachment("img-1.png")).rejects.toMatchObject({
      code: "attachment_missing",
      rpcCode: -32002,
      errorName: "SessionError",
    });
    await expect(
      h.client.call("session.readAttachment", {
        sessionId: session.id,
        file: 42 as unknown as string,
      }),
    ).rejects.toMatchObject({ code: "invalid_params", rpcCode: -32602 });
    await session.close();
    h.client.close();
    await h.served;
  });

  it("附件读取绑定会话，分叉与回退仍从各自目录读取持久引用", async () => {
    const h = await connect({ scripts: [textScript("看到了")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    await session.submit({
      text: "image",
      attachments: [{ data: PNG_2x3, mimeType: "image/png" }],
    });
    const { session: other } = await h.client.runtime.createSession({ model: MODEL });
    await expect(other.readAttachment("img-1.png")).rejects.toMatchObject({
      code: "attachment_not_found",
    });
    const target = (await session.rewindTargets())[0];
    if (target === undefined) throw new Error("missing image user");
    const forkId = await h.client.runtime.forkSession(session.id, { targetSeq: target.seq });
    const { session: fork } = await h.client.runtime.resumeSession(forkId);
    await session.rewind(target.seq, "conversation");
    expect((await session.readAttachment("img-1.png")).data).toEqual(PNG_2x3);
    unlinkSync(path.join(h.sessionsDir, "attachments", session.id, "img-1.png"));
    expect((await fork.readAttachment("img-1.png")).data).toEqual(PNG_2x3);
    await fork.close();
    await other.close();
    await session.close();
    h.client.close();
    await h.served;
  });

  it("base64 编码与 Node Buffer 一致（大数组分块）", () => {
    const big = new Uint8Array(100_000).map((_, i) => i % 251);
    expect(encodeBase64(big)).toBe(Buffer.from(big).toString("base64"));
    expect(encodeBase64(new Uint8Array())).toBe("");
  });
});

describe("公开 API 与 RPC 方法集合一致", () => {
  it("Runtime 与 RuntimeSession 的每个成员要么映射到服务端方法，要么登记了不映射的原因", async () => {
    const runtime = await createRuntime({
      cwd: tmpDir("nct-rpc-cov-ws-"),
      sessionsDir: tmpDir("nct-rpc-cov-sessions-"),
      providers: [new FakeProvider({ scripts: [], models: VISION_MODELS })],
    });
    const session = await runtime.createSession({ model: MODEL });
    const server = createRpcServer({
      nocturneVersion: "0",
      createRuntime: () => Promise.resolve({ runtime }),
    });
    const served = new Set<string>(server.methods);

    const check = (
      publicKeys: string[],
      mapped: Record<string, string>,
      notMapped: Record<string, string>,
    ) => {
      expect(publicKeys.sort()).toEqual([...Object.keys(mapped), ...Object.keys(notMapped)].sort());
      for (const method of Object.values(mapped)) expect(served.has(method)).toBe(true);
    };
    check(Object.keys(runtime), RUNTIME_METHODS, RUNTIME_NOT_MAPPED);
    check(Object.keys(session), SESSION_METHODS, SESSION_NOT_MAPPED);

    // 服务端方法表里的每个 runtime./session./provider./login. 方法都对应公开成员
    // （unsubscribe 是 subscribe 的退订半边——session 与 subagent 同理；login.submitManual 是 LoginSession 的方法）
    const mappedMethods = new Set<string>([
      ...Object.values(RUNTIME_METHODS),
      ...Object.values(SESSION_METHODS),
      ...Object.values(CONFIG_METHODS),
      ...Object.values(PROVIDER_FUNCTION_METHODS),
      "session.unsubscribe",
      "subagent.unsubscribe",
      "login.submitManual",
      "mcp.cancelLogin", // LoginSession.cancel() on the connection that started the MCP login
      "assistant.submitChatPairingCode", // ChatPairingHandle 的方法
      "assistant.cancelChatPairing",
      // ADR-0147 修订第 7 节：面向助理设置页的窄接口（内部委托 saveSchedule / describeMemory / readMemory / deleteMemory）
      "assistant.saveTask",
      "assistant.listMemory",
      "assistant.readMemory",
      "assistant.deleteMemory",
      "remote.describe",
      "remote.register",
      "remote.unregister",
      "remote.setEnabled",
      "remote.setLanDirect",
      "remote.lanEndpoints",
      "remote.startPairing",
      "remote.cancelPairing",
      "remote.removeDevice",
      "remote.disconnectDevice",
      "remote.push",
      "agent.describe",
      "agent.list",
      "agent.respondPairing",
      "agent.setScope",
      "agent.update",
      "agent.revoke",
      "computer.describe",
      "computer.setEnabled",
      "computer.setCursor",
      "computer.restart",
      "computer.runningApps",
      "computer.appIcon",
      "computer.setPermission",
      "sites.describe",
      "sites.setPermission",
      "runtime.initialize",
      "runtime.shutdown",
      "session.open",
      "session.abort",
      "session.readFile",
    ]);
    for (const method of server.methods) {
      if (method === "initialize" || method === "shutdown") continue;
      expect(mappedMethods.has(method)).toBe(true);
    }
    await session.close();
  });

  it("RuntimeConfig 的每个成员要么映射到 RPC 方法，要么登记了不映射的原因", async () => {
    const platform = createPlatform();
    const config = await loadConfig(platform, {
      nocturneHome: tmpDir("nct-rpc-cov-home-"),
      env: () => undefined,
      credentials: (
        await createCredentialStore(platform, tmpDir("nct-rpc-cov-creds-"), {
          backend: "memory",
        })
      ).store,
      modelsDevFetch: () => Promise.reject(new Error("离线")),
      upstreamFetch: () => Promise.resolve([]),
    });
    expect(Object.keys(config).sort()).toEqual(
      [...Object.keys(CONFIG_METHODS), ...Object.keys(CONFIG_NOT_MAPPED)].sort(),
    );
    const served = new Set<string>(methodNames());
    for (const method of Object.values(CONFIG_METHODS)) expect(served.has(method)).toBe(true);
  });

  it("Core 顶层导出的服务商配置函数：每个都映射到方法或登记了原因", async () => {
    // 从 index.ts 源文件取三个导出块 + 含 listProviderPresets 的 provider/index 块，
    // 以运行时 typeof === "function" 为准——新增函数漏登记时这里失败
    const indexSource = readFileSync(coreIndexPath, "utf8");
    const exported = new Set<string>();
    const exportBlock = /export\s*\{([^}]*)\}\s*from\s*"(\.\/[^"]+)"/g;
    for (const match of indexSource.matchAll(exportBlock)) {
      const names = match[1] ?? "";
      const from = match[2] ?? "";
      const watched =
        from === "./provider-setup.js" ||
        from === "./provider-login.js" ||
        from === "./provider-oauth.js" ||
        (from === "./provider/index.js" && names.includes("listProviderPresets"));
      if (!watched) continue;
      for (const raw of names.split(",")) {
        const name = raw.trim().replace(/^type\s+/, "");
        if (name === "" || raw.trim().startsWith("type ")) continue;
        if (typeof (core as Record<string, unknown>)[name] === "function") exported.add(name);
      }
    }
    expect([...exported].sort()).toEqual(
      [
        ...Object.keys(PROVIDER_FUNCTION_METHODS),
        ...Object.keys(PROVIDER_FUNCTIONS_NOT_MAPPED),
      ].sort(),
    );
    const served = new Set<string>(methodNames());
    for (const method of Object.values(PROVIDER_FUNCTION_METHODS)) {
      expect(served.has(method)).toBe(true);
    }
  });

  it("直接 RPC 拒绝已清退的 workMode: cadenza 与新页面评论提交", async () => {
    const h = await connect({ scripts: [textScript("ok")] });
    const { session } = await h.client.runtime.createSession({ model: MODEL });
    try {
      await expect(
        h.client.call("session.submit", {
          sessionId: session.id,
          text: "做个看板",
          workMode: "cadenza" as never,
        }),
      ).rejects.toMatchObject({ code: "invalid_params", rpcCode: -32602 });
      await expect(
        h.client.call("session.enqueueInput", {
          sessionId: session.id,
          mode: "queue",
          text: "做个看板",
          workMode: "cadenza" as never,
        }),
      ).rejects.toMatchObject({ code: "invalid_params", rpcCode: -32602 });
      await expect(
        h.client.call("session.submit", {
          sessionId: session.id,
          text: "",
          pageComments: {
            page: "page-1",
            version: 1,
            title: "旧看板",
            comments: [{ path: "body > h1", text: "标题", x: 10, y: 20, note: "改一下" }],
          },
        }),
      ).rejects.toMatchObject({ code: "invalid_params", rpcCode: -32602 });
      await expect(
        h.client.call("session.enqueueInput", {
          sessionId: session.id,
          mode: "queue",
          text: "",
          pageComments: {
            page: "page-1",
            version: 1,
            title: "旧看板",
            comments: [{ replyTo: "c1", note: "继续" }],
          },
        }),
      ).rejects.toMatchObject({ code: "invalid_params", rpcCode: -32602 });
    } finally {
      await session.close();
      h.client.close();
      await h.served;
    }
  });
});
