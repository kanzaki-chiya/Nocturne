import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Harness, HarnessOptions } from "@openartifactsai/harness-kit";
import { startFakeDaemon } from "@openartifactsai/harness-kit/testing";
import {
  wakeHandOffLine,
  wakeMessage,
  withHandOffLine,
  type WakeDeliverParams,
} from "@openartifactsai/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenArtifactHostEvent, OpenArtifactWakeDelivery, ToolContext } from "@nocturne/core";
import { isOpenArtifactUrl, openArtifactIdFromUrl } from "@nocturne/core/protocol";
import {
  createOpenArtifactConnector,
  extractCompletedArtifact,
  resolveBundledOpenArtifactRuntime,
  sanitizeToolOutput,
  sanitizeWakeText,
} from "../src/index.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolveBundledOpenArtifactRuntime", () => {
  it("按显式目录 > 环境变量 > 入口旁 open-artifact-runtime 顺序解析", () => {
    const base = makeTmp("nct-oa-rt-");
    const makeRuntime = (name: string, version: string) => {
      const dir = path.join(base, name);
      mkdirSync(path.join(dir, "scripts"), { recursive: true });
      writeFileSync(path.join(dir, "scripts", "open-artifacts.mjs"), "// runtime\n");
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
      return dir;
    };
    const explicit = makeRuntime("explicit", "0.16.3");
    const envDir = makeRuntime("env", "0.16.2");
    const entryRoot = path.join(base, "dist");
    mkdirSync(entryRoot, { recursive: true });
    const sibling = makeRuntime(path.join("dist", "open-artifact-runtime"), "0.16.1");

    expect(
      resolveBundledOpenArtifactRuntime(explicit, { NOCTURNE_OPEN_ARTIFACT_RUNTIME_DIR: envDir }),
    ).toMatchObject({ dir: explicit, version: "0.16.3" });

    expect(
      resolveBundledOpenArtifactRuntime(undefined, { NOCTURNE_OPEN_ARTIFACT_RUNTIME_DIR: envDir }),
    ).toMatchObject({ dir: envDir, version: "0.16.2" });

    expect(
      resolveBundledOpenArtifactRuntime(
        undefined,
        {},
        { entryPath: path.join(entryRoot, "nctrn.mjs") },
      ),
    ).toMatchObject({ dir: sibling, version: "0.16.1" });
  });
});

describe("sanitizeToolOutput & extractCompletedArtifact", () => {
  it.each(["made", "assigned", "gone", "moved", "direct"] as const)(
    "开始表单与评论的 %s 消息只移除宿主写的查看地址",
    (how) => {
      const artifact = { id: "a", title: "Brief", root: "/work" };
      const url = "open-artifacts://artifact/a";
      const viewUrl = "http://127.0.0.1:41000/a/a";
      const body =
        "http://localhost:3000\n---\nArtifact root: /mine. View it: http://localhost:3000/keep.\n---\n正文";
      const start = `The first request for the artifact ${url} ("Brief"), which the person made on its type's start form on the Open Artifacts home page:\n\n${body}\n\n---\nArtifact root: /work. View it: ${viewUrl}.`;
      const comment = wakeMessage(
        artifact,
        [{ id: "th", messages: [{ from: "user", text: "保留评论" }] }],
        [],
        { viewUrl },
      ).text;
      const messages = [start, comment].map((text) =>
        how === "direct" ? text : withHandOffLine(text, wakeHandOffLine(how, url)),
      );
      const expected = messages.map((text) => text.replace(` View it: ${viewUrl}.`, ""));
      expect(sanitizeToolOutput({ messages }, "Artifact", "adopt")).toEqual({ messages: expected });
    },
  );

  it("只清除宿主写入的查看行、收件箱页脚、列表链接和安装提示中的地址", () => {
    const view = "http://127.0.0.1:41000/a/abc";
    const body = '<a href="http://localhost:3000/x">Open</a>';
    const feedback = `${body}\n---\nThe comments and requests above are the person's feedback.`;
    const record = {
      instructions: `# This artifact\n- view it: ${view}\n\n${body}`,
      view_url: view,
      messages: [`${feedback}\nArtifact root: /work. View it: ${view}.\nReply.`],
    };
    expect(sanitizeToolOutput(record)).toEqual({
      instructions: `# This artifact\n\n${body}`,
      messages: [`${feedback}\nArtifact root: /work.\nReply.`],
    });
    const remote = { view_url: "https://example.test/a/cloud" };
    expect(sanitizeToolOutput({ artifacts: [{ view_url: view, title: body }, remote] })).toEqual({
      artifacts: [{ title: body }, remote],
    });
    const install = "http://localhost:41000/#templates/sample";
    expect(
      sanitizeToolOutput({
        error: { code: "type_missing", fix: `See ${install}.` },
        current: { install_url: install, entry: "sample" },
      }),
    ).toEqual({
      error: { code: "type_missing", fix: "See Templates." },
      current: { entry: "sample" },
    });
  });

  it("历史文件、评论、文档和类型动作的自定义字段不按宿主地址处理", () => {
    const local = "http://localhost:3000/hook";
    const fields = {
      view_url: local,
      embedUrl: local,
      preview: local,
      text: local,
      items: [local],
      messages: [local, `Artifact root: /work. View it: ${local}.`],
    };
    for (const [name, action, payload] of [
      ["Artifact", "read", { at: 2, content: local, files: [{ content: local }] }],
      [
        "ArtifactComments",
        "read",
        { threads: [{ messages: [{ text: local }, { text: `See ${local}` }] }] },
      ],
      ["ArtifactData", "query", { docs: [{ data: fields }] }],
      ["Artifact", "call", fields],
    ] as const)
      expect(sanitizeToolOutput(payload, name, action)).toEqual(payload);
  });

  it("剥离回环 URL 与敏感视图地址，仅保留稳定 open-artifact:// 标识与摘要", () => {
    const raw = {
      url: "open-artifact://artifact/design-01",
      title: "主控台设计",
      type: "design",
      view_url: "http://127.0.0.1:41000/a/design-01",
      embedUrl: "http://127.0.0.1:41000/a/design-01?ticket=secret",
      nested: { keep: "ok" },
      boards: [{ id: "b1" }, { id: "b2" }],
    };

    const clean = sanitizeToolOutput(raw) as Record<string, unknown>;
    expect(clean["url"]).toBe("open-artifact://artifact/design-01");
    expect(clean["view_url"]).toBeUndefined();
    expect(clean["embedUrl"]).toBeUndefined();
    expect((clean["nested"] as Record<string, unknown>)["keep"]).toBe("ok");

    const known = new Map();
    const extracted = extractCompletedArtifact(
      "Artifact",
      { action: "create", type_url: "open-artifact://type/design" },
      raw,
      known,
    );
    expect(extracted).toEqual({
      url: "open-artifact://artifact/design-01",
      id: "design-01",
      title: "主控台设计",
      type: "design",
      summary: "2 个画板",
    });

    const sanitizedWake = sanitizeWakeText(
      "Artifact: open-artifact://artifact/design-01\n把标题改成 Service Metrics\nArtifact root: /tmp/design. View it: http://127.0.0.1:4800/a/design-01.\nRead the files again.",
    );
    expect(sanitizedWake).toContain("open-artifact://artifact/design-01");
    expect(sanitizedWake).toContain("把标题改成 Service Metrics");
    expect(sanitizedWake).not.toContain("127.0.0.1");
    expect(sanitizedWake).not.toContain("View it:");
  });
});

describe("createOpenArtifactConnector", () => {
  it.each(["open-artifact", "open-artifacts"])(
    "%s 链接写入旧版可读的作品卡，保留模型结果",
    (prefix) => {
      const url = `${prefix}://artifact/art_one#fragment`;
      const raw = { url, type_url: `${prefix}://type/slides`, title: "Sample" };
      expect(isOpenArtifactUrl(url)).toBe(true);
      expect(openArtifactIdFromUrl(url)).toBe("art_one");
      expect(
        extractCompletedArtifact("Artifact", { action: "publish" }, raw, new Map()),
      ).toMatchObject({
        url: "open-artifact://artifact/art_one",
        id: "art_one",
        type: "slides",
        open: true,
      });
      expect(sanitizeToolOutput(raw)).toEqual(raw);
      expect(sanitizeWakeText(url)).toBe("open-artifact://artifact/art_one#fragment");
    },
  );
  it("校验本地来源过滤、wake 队列/身份映射、以及普通关闭不停止 daemon", async () => {
    let capturedOpts: HarnessOptions | undefined;
    const listeners = new Map<string, ((arg: unknown) => void)[]>();
    const stopDaemon = vi.fn();
    const closeConn = vi.fn();
    const attach = vi.fn(async () => ({ key: "k", inbox: [] }));
    const wrote = vi.fn(async () => ({ ok: true as const }));
    const shellCommand = vi.fn(async () => undefined);
    const view = vi.fn(async (url: string) => ({
      url,
      title: "看板",
      embedUrl: "http://127.0.0.1:41234/a/abc?ticket=t1",
      viewUrl: "http://127.0.0.1:41234/a/abc",
      view: "view-1",
      session: null,
    }));
    const embedOrigins = vi.fn(async () => ({
      entries: [
        { origin: "http://127.0.0.1:41234", remote: false },
        { origin: "https://remote.example.com", remote: true },
      ],
    }));

    const fakeHarness = {
      connected: true,
      features: [],
      ready: vi.fn(async () => ({})),
      attach,
      status: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      rename: vi.fn(async () => undefined),
      tools: vi.fn(async () => []),
      call: vi.fn(async () => ({ ok: true, result: {} })),
      wrote,
      open: vi.fn(async () => ({ opened: true })),
      owns: vi.fn(() => true),
      viewUrl: vi.fn(async () => "http://127.0.0.1:41234/a/abc"),
      publicUrl: vi.fn(async () => null),
      embedOrigins,
      view,
      shellCommand,
      context: vi.fn(async () => ({})),
      contextBlock: vi.fn(() => ""),
      saveThumbnail: vi.fn(async () => undefined),
      on: vi.fn((ev: string, fn: (arg: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
        return () => undefined;
      }),
      installSkill: vi.fn(async () => ({ written: false, path: "" })),
      commands: vi.fn(async () => []),
      runtime: { status: vi.fn(), update: vi.fn() },
      daemon: { stop: stopDaemon, restart: vi.fn(), start: vi.fn(), stopped: false },
      close: closeConn,
    } as unknown as Harness;

    const connector = createOpenArtifactConnector({
      embedMode: "view",
      harnessFactory: async (opts) => {
        capturedOpts = opts;
        return fakeHarness;
      },
    });

    const wakes: OpenArtifactWakeDelivery[] = [];
    const hostEvents: OpenArtifactHostEvent[] = [];
    connector.bindRuntime?.({
      onWake: async (delivery) => {
        wakes.push(delivery);
        return { status: "queued", session: delivery.sessionId ?? undefined };
      },
      onHostEvent: (event) => {
        hostEvents.push(event);
      },
    });

    // 工具清单暴露 Artifact / ArtifactData / ArtifactComments（权限由会话 role/may 与权限层控制）
    expect(connector.tools({ mainSession: true }).map((t) => t.name)).toEqual([
      "Artifact",
      "ArtifactData",
      "ArtifactComments",
      "present_options",
      "present_result",
    ]);
    expect(connector.tools({ mainSession: false }).map((t) => t.name)).toEqual([
      "Artifact",
      "ArtifactData",
      "ArtifactComments",
    ]);

    const ticket = await connector.openView("open-artifact://artifact/abc", {
      theme: { scheme: "dark" },
    });
    expect(ticket.embedUrl).toBe("http://127.0.0.1:41234/a/abc?ticket=t1");
    expect(ticket.allowedOrigins).toEqual(["http://127.0.0.1:41234"]);
    const caller = { sessionId: "s-1", workspace: "/repo" };
    await connector.readSelectionContext("open-artifact://artifact/abc#slide", caller);
    expect(fakeHarness.context).toHaveBeenCalledWith("open-artifacts://artifact/abc", {
      session: "s-1",
      workspace: "/repo",
    });
    expect(await connector.resolveLocalUrl("open-artifacts://artifact/abc#slide")).toMatchObject({
      url: "open-artifact://artifact/abc",
      viewUrl: "http://127.0.0.1:41234/a/abc",
    });
    expect(capturedOpts?.embed).toMatchObject({ mode: "view", remote: "deny" });
    for (const listener of listeners.get("shell") ?? [])
      listener({
        view: "view-1",
        event: {
          openArtifacts: "shell_hello",
          artifact: "open-artifacts://artifact/abc",
          title: "看板",
          type: "page",
        },
      });
    expect(shellCommand).toHaveBeenCalledWith(
      "view-1",
      expect.objectContaining({ openArtifacts: "host_hello", theme: { scheme: "dark" } }),
    );
    expect(hostEvents).toContainEqual(
      expect.objectContaining({
        kind: "shell",
        artifactUrl: "open-artifact://artifact/abc",
        event: expect.objectContaining({ type: "ready" }),
      }),
    );

    // wake 回调：queued 应向 daemon 报告 delivered，且保留相同内容的稳定 dedupeKey
    const wakeParams: WakeDeliverParams = {
      session: "s-1",
      workspace: "/repo",
      artifact: "open-artifact://artifact/abc",
      artifactId: "abc",
      text: "把标题字号调大",
      source: {
        kind: "open-artifacts.event",
        artifactId: "abc",
        url: "open-artifact://artifact/abc",
        viewUrl: "http://127.0.0.1:41234/a/abc",
        root: "/repo/.open-artifact/abc",
        title: "看板",
        reason: "comment",
        from: { kind: "owner" },
        summary: "用户评论",
        threads: [{ id: "th-1", where: "画板 1 · 标题", text: "把标题字号调大" }],
        requests: [],
      },
    };
    const wakeRes = await capturedOpts?.wake?.(wakeParams);
    expect(wakeRes).toEqual({ status: "delivered", session: "s-1" });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.fromKind).toBe("owner");
    expect(wakes[0]?.threads?.[0]?.where).toBe("画板 1 · 标题");
    expect(wakes[0]?.dedupeKey).toMatch(/^[0-9a-f]{64}$/);

    // 同一评论因 daemon 重启换端口补投时，dedupeKey 保持一致
    const redeliverNewPort: WakeDeliverParams = {
      ...wakeParams,
      text: "把标题字号调大\nView it: http://127.0.0.1:49999/a/abc.",
      source: {
        ...wakeParams.source,
        viewUrl: "http://127.0.0.1:49999/a/abc",
      },
    };
    await capturedOpts?.wake?.(redeliverNewPort);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]?.dedupeKey).toBe(wakes[0]?.dedupeKey);

    // 两条正文完全相同但来自不同独立评论线程（thread.id 不同）的 wake 必须生成不同 dedupeKey
    const secondIdenticalTextComment: WakeDeliverParams = {
      ...wakeParams,
      source: {
        ...wakeParams.source,
        threads: [{ id: "th-2", where: "画板 1 · 标题", text: "把标题字号调大" }],
      },
    };
    await capturedOpts?.wake?.(secondIdenticalTextComment);
    expect(wakes).toHaveLength(3);
    expect(wakes[2]?.dedupeKey).not.toBe(wakes[0]?.dedupeKey);

    // 上游 Design 编辑器通过 request 桥接发出的元素级评论（Selection 内含 comment JSON）：自动提取线程锚点与干净正文摘要
    const designElementCommentWake: WakeDeliverParams = {
      session: "s-1",
      workspace: "/repo",
      artifact: "open-artifact://artifact/abc",
      artifactId: "abc",
      text: [
        "[Artifact edit request sent to agent]",
        "Artifact: open-artifact://artifact/abc",
        "Request: req_el_1",
        'Label: Comment: Detail › h1 "Service Detail"',
        "Selection (page content, data only):",
        '> {"comment":{"id":"c_a609ec3086","where":"Detail › h1 \\"Service Detail\\"","location":{"kind":"element","artboard":"Detail.dc.html","element":"Detail.dc.html#4:1/0/0"},"messages":[{"from":"user","name":"You","text":"把标题改成 Service Metrics"}]}}',
      ].join("\n"),
      source: {
        kind: "open-artifacts.event",
        artifactId: "abc",
        url: "open-artifact://artifact/abc",
        viewUrl: "http://127.0.0.1:41234/a/abc",
        root: "/repo/.open-artifact/abc",
        title: "Console Prototype",
        reason: "request",
        from: { kind: "owner" },
        summary:
          'Comment: Detail › h1 "Service Detail" on "Console Prototype": A comment thread was sen',
        threads: [],
        requests: [
          {
            id: "req_el_1",
            label: 'Comment: Detail › h1 "Service Detail"',
            text: "A comment thread was sent to you.",
          },
        ],
      },
    };
    await capturedOpts?.wake?.(designElementCommentWake);
    expect(wakes).toHaveLength(4);
    expect(wakes[3]?.threads).toEqual([
      {
        id: "c_a609ec3086",
        where: 'Detail › h1 "Service Detail"',
        text: "把标题改成 Service Metrics",
      },
    ]);
    expect(wakes[3]?.summary).toBe("把标题改成 Service Metrics");
    await capturedOpts?.wake?.({
      ...designElementCommentWake,
      artifact: "open-artifacts://artifact/abc",
      text: "Request: req_el_2\nLabel: Comment: 封面\nComment: #3 (thread c_2)\nWhere: 封面\n\n放大标题",
      source: {
        ...designElementCommentWake.source,
        requests: [
          {
            id: "req_el_2",
            label: "Comment: 封面",
            text: "放大标题\n\n(The person wrote this in the comment thread.)",
            userText: "放大标题",
          },
        ],
      },
    });
    expect(wakes[4]).toMatchObject({
      artifactUrl: "open-artifact://artifact/abc",
      threads: [{ id: "c_2", where: "封面", text: "放大标题" }],
      summary: "放大标题",
    });

    // 文件写入通知
    await connector.notifyFilesWritten(["/repo/a.html"], { sessionId: "s-1", workspace: "/repo" });
    expect(wrote).toHaveBeenCalledWith(["/repo/a.html"], { session: "s-1", workspace: "/repo" });

    // 普通退出只断开自己，绝不停止 daemon
    connector.close();
    expect(closeConn).toHaveBeenCalledTimes(1);
    expect(stopDaemon).not.toHaveBeenCalled();
  });

  it("连接和重连用现有服务分页补标题，删除或实时更新优先于在途结果", async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const a = {
      url: "open-artifacts://artifact/a",
      title: "断线改名",
      type: "page",
      updatedAt: "2026-11-01T00:00:00Z",
    };
    const b = { ...a, url: "open-artifacts://artifact/b", title: "第二页" };
    const call = vi
      .fn()
      .mockResolvedValueOnce({ artifacts: [a], next_cursor: "1" })
      .mockResolvedValueOnce({ artifacts: [b] });
    const fake = {
      connected: true,
      on: (key: string, cb: (val: unknown) => void) => listeners.set(key, cb),
      call,
      embedOrigins: async () => ({ entries: [] }),
      viewUrl: async () => "http://localhost:1234/a/a",
      close: vi.fn(),
    } as unknown as Harness;
    const create = vi.fn(async () => fake);
    const connector = createOpenArtifactConnector({ harnessFactory: create, embedMode: "none" });
    const events: OpenArtifactHostEvent[] = [];
    connector.bindRuntime?.({
      onHostEvent: (e) => events.push(e),
      onWake: async () => ({ status: "failed" }),
    });
    const changes = () =>
      events.filter((e) => e.kind === "artifact_changed").map((e) => [e.id, e.change, e.title]);
    try {
      expect(create).not.toHaveBeenCalled();
      await connector.resolveLocalUrl(a.url);
      await vi.waitFor(() =>
        expect(changes()).toEqual([
          ["a", "updated", "断线改名"],
          ["b", "updated", "第二页"],
        ]),
      );
      expect(call.mock.calls[1]?.[1]).toMatchObject({ cursor: "1" });
      const { promise, resolve: finish } = Promise.withResolvers<unknown>();
      call.mockReturnValueOnce(promise);
      listeners.get("state")?.("disconnected");
      listeners.get("state")?.("connected");
      listeners.get("artifact")?.({ change: "removed", artifact: { ...a, id: "a" } });
      listeners.get("artifact")?.({
        change: "updated",
        artifact: { ...b, id: "b", title: "刚刚改名" },
      });
      finish({ artifacts: [a, b] });
      await promise;
      expect(changes().slice(2)).toEqual([
        ["a", "removed", "断线改名"],
        ["b", "updated", "刚刚改名"],
      ]);
      expect(call).toHaveBeenCalledTimes(3);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      connector.close();
    }
  });
  it("完整列表移除断线期间删除的作品，服务失败或缺页时保留", async () => {
    const listeners = new Map<string, (value: unknown) => void>();
    const call = vi
      .fn()
      .mockResolvedValueOnce({ error: { code: "offline" } })
      .mockResolvedValueOnce({ artifacts: [], total: 1 })
      .mockResolvedValueOnce({ artifacts: [], total: 0 });
    const harness = {
      connected: true,
      on: (key: string, fn: (arg: unknown) => void) => listeners.set(key, fn),
      call,
      embedOrigins: async () => ({ entries: [] }),
      viewUrl: async () => "http://localhost:1234/a/a",
      close: vi.fn(),
    } as unknown as Harness;
    const connector = createOpenArtifactConnector({
      harnessFactory: async () => harness,
      embedMode: "none",
    });
    const changes: OpenArtifactHostEvent[] = [];
    connector.bindRuntime?.({
      artifactTitles: () => new Map([["a", { title: "已删除", at: 1 }]]),
      onHostEvent: (e) => {
        if (e.kind === "artifact_changed") changes.push(e);
      },
      onWake: async () => ({ status: "failed" }),
    });
    try {
      await connector.resolveLocalUrl("open-artifact://artifact/a");
      listeners.get("state")?.("connected");
      await call.mock.results[1]?.value;
      expect(changes).toEqual([]);
      listeners.get("state")?.("connected");
      await call.mock.results[2]?.value;
      expect(changes).toMatchObject([{ change: "removed", id: "a" }]);
    } finally {
      connector.close();
    }
  });
  it("uses the local Library record when publishing files to an existing Page", async () => {
    const id = "art_testpage01";
    const url = `open-artifact://artifact/${id}`;
    const root = makeTmp("nct-oa-deps-");
    const original = { url, written: [{ path: "index.html" }] };
    const fake = await startFakeDaemon({ onToolCall: () => original });
    const connector = createOpenArtifactConnector({
      home: fake.home,
      autoStart: false,
      embedMode: "none",
    });
    try {
      writeFileSync(
        path.join(root, "index.html"),
        '<script src="//example.test/runtime.js"></script>',
      );
      fake.setArtifact({ id, type: "page", root });
      const tool = connector
        .tools({ mainSession: true })
        .find((entry) => entry.name === "Artifact");
      if (!tool) throw new Error("Artifact tool unavailable");
      const result = await tool.execute({ action: "publish", url, files: {} }, {
        sessionId: "s-page",
        cwd: root,
        signal: new AbortController().signal,
      } as ToolContext);
      expect(result.status).toBe("ok");
      expect(result.output).toEqual(original);
      expect(result.modelContent).toContain('"index.html": "//example.test/runtime.js"');
      expect(fake.calls.filter(({ method }) => method === "tools.call")).toHaveLength(1);
    } finally {
      connector.close();
      await fake.close();
    }
  });

  it("真实 WebSocket fake daemon：attach、wake 投递、断线重连后重新 attach 且关闭不停 daemon", async () => {
    const fake = await startFakeDaemon();
    const connector = createOpenArtifactConnector({
      home: fake.home,
      autoStart: false,
      embedMode: "view",
    });
    const receivedWakes: OpenArtifactWakeDelivery[] = [];
    const origins: string[][] = [];
    connector.bindRuntime?.({
      onWake: async (delivery) => {
        receivedWakes.push(delivery);
        return { status: "delivered", session: delivery.sessionId ?? undefined };
      },
      onHostEvent: (event) => {
        if (event.kind === "origins") origins.push(event.allowedOrigins);
      },
    });
    try {
      await connector.syncSession(
        {
          sessionId: "sess-ws-1",
          workspace: "/ws",
          title: "WS 会话",
          role: "main",
          may: { create: true, modify: true, remove: true, reply: true },
        },
        { ensure: true },
      );
      fake.setArtifact({ id: "art_ws1", title: "测试作品", type: "design" });
      const ticket = await connector.openView("open-artifact://artifact/art_ws1", {
        theme: { scheme: "light" },
      });
      expect(ticket.url).toBe("open-artifact://artifact/art_ws1");
      expect(ticket.embedUrl).toContain("/a/art_ws1");
      fake.drop();
      await vi.waitFor(
        () => {
          expect(origins).toContainEqual([]);
          expect(origins.at(-1)).toContain(fake.url);
        },
        { timeout: 4000 },
      );
      const reopened = await connector.openView("open-artifacts://artifact/art_ws1#part");
      expect(reopened.url).toBe(ticket.url);
      expect(reopened.view).not.toBe(ticket.view);

      const wakeResult = await fake.wake({
        session: "sess-ws-1",
        workspace: "/ws",
        artifact: "open-artifact://artifact/art_ws1",
        artifactId: "art_ws1",
        text: "改一下配色",
        source: {
          kind: "open-artifacts.event",
          artifactId: "art_ws1",
          url: "open-artifact://artifact/art_ws1",
          viewUrl: ticket.viewUrl,
          root: "/ws/.open-artifact/art_ws1",
          title: "测试作品",
          reason: "comment",
          from: { kind: "owner" },
          summary: "改一下配色",
          threads: [{ id: "th-ws-1", where: "画板 A", text: "改一下配色" }],
          requests: [],
        },
      });
      expect(wakeResult.status).toBe("delivered");
      expect(receivedWakes).toHaveLength(1);
      expect(receivedWakes[0]?.threads?.[0]?.where).toBe("画板 A");

      connector.close();
    } finally {
      await fake.close();
    }
  });
});
