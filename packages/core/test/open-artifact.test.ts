import { DatabaseSync } from "node:sqlite";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as readonlyLog from "../src/session/readonly-log.js";
import {
  createRuntime,
  FakeProvider,
  parseWorkModeSlash,
  replaySessionView,
  userEntryText,
  type OpenArtifactConnector,
  type OpenArtifactHostEvent,
  type OpenArtifactSessionAccess,
  type OpenArtifactWakeDelivery,
  type OpenArtifactWakeResult,
  type ToolDefinition,
} from "../src/index.js";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStubConnector() {
  const synced: OpenArtifactSessionAccess[] = [];
  const written: { paths: readonly string[]; sessionId: string; workspace: string }[] = [];
  const statuses: { sessionId: string; status: "running" | "idle" }[] = [];
  let onWake: ((wake: OpenArtifactWakeDelivery) => Promise<OpenArtifactWakeResult>) | undefined;
  let onHostEvent: ((event: OpenArtifactHostEvent) => void) | undefined;
  const closed = vi.fn();

  const artifactTool: ToolDefinition = {
    name: "Artifact",
    description: "Create or update Open Artifact",
    inputSchema: { type: "object", properties: { action: { type: "string" } } },
    traits: { mutates: true, concurrencySafe: false, suppressFilesWrittenNotify: true },
    permissionSubjects: () => [],
    execute: async () => ({
      status: "ok",
      modelContent: "created",
      output: { url: "open-artifact://artifact/design-1", title: "双方案设计", type: "design" },
      artifact: {
        url: "open-artifact://artifact/design-1",
        id: "design-1",
        title: "双方案设计",
        type: "design",
        summary: "2 个画板",
      },
    }),
  };

  const artifactDataTool: ToolDefinition = {
    name: "ArtifactData",
    description: "Update Open Artifact store",
    inputSchema: { type: "object", properties: { action: { type: "string" } } },
    traits: { mutates: true, concurrencySafe: false, suppressFilesWrittenNotify: true },
    permissionSubjects: (_input, scope) => [{ kind: "edit", target: scope.workspaceRoot }],
    execute: async () => ({
      status: "ok",
      modelContent: "updated",
    }),
  };

  const connector: OpenArtifactConnector = {
    tools: () => [artifactTool, artifactDataTool],
    bindRuntime: (handlers) => {
      onWake = handlers.onWake;
      onHostEvent = handlers.onHostEvent;
    },
    syncSession: async (access) => {
      synced.push(access);
    },
    setSessionStatus: async (sessionId, _ws, status) => {
      statuses.push({ sessionId, status });
    },
    renameSession: async () => undefined,
    detachSession: async () => undefined,
    notifyFilesWritten: async (paths, caller) => {
      written.push({ paths, ...caller });
    },
    readSelectionContext: async () => undefined,
    openView: async (url) => ({
      url,
      id: "design-1",
      title: "双方案设计",
      type: "design",
      embedUrl: "http://127.0.0.1:41234/a/design-1?ticket=t1",
      viewUrl: "http://127.0.0.1:41234/a/design-1",
      view: "v1",
      allowedOrigins: ["http://127.0.0.1:41234"],
    }),
    resolveLocalUrl: async (url) => ({
      url,
      viewUrl: "http://127.0.0.1:41234/a/design-1",
      title: "双方案设计",
      type: "design",
    }),
    getEmbedOrigins: async () => ["http://127.0.0.1:41234"],
    setTheme: async () => undefined,
    closeView: () => undefined,
    close: closed,
  };

  return {
    connector,
    synced,
    written,
    statuses,
    closed,
    triggerWake: (wake: OpenArtifactWakeDelivery) => {
      if (!onWake) throw new Error("onWake not bound");
      return onWake(wake);
    },
    emitHost: (ev: OpenArtifactHostEvent) => onHostEvent?.(ev),
  };
}

function titleFixture() {
  const cwd = makeTmp("titles-");
  const sessionsDir = path.join(cwd, "sessions");
  mkdirSync(sessionsDir);
  const stub = makeStubConnector();
  const start = () =>
    createRuntime({
      cwd,
      sessionsDir,
      openArtifact: stub.connector,
      providers: [new FakeProvider({})],
    });
  function write(sessionId: string, id: string, title: string, time = "2026-01-01T00:00:00.000Z") {
    const log = path.join(sessionsDir, `${sessionId}.jsonl`);
    const created = {
      type: "session.created",
      sessionId,
      seq: 1,
      time,
      payload: {
        formatVersion: 1,
        nocturneVersion: "0.81.0",
        cwd,
        workspaceRoot: cwd,
        model: { provider: "fake", model: "fake-model" },
        permissionPreset: "default",
      },
    };
    const done = {
      type: "tool.completed",
      sessionId,
      turnId: "t",
      time,
      seq: 2,
      payload: {
        callId: "one",
        name: "Artifact",
        status: "ok",
        modelContent: "",
        durationMs: 1,
        artifact: { id, url: `open-artifact://artifact/${id}`, title, type: "page" },
      },
    };
    writeFileSync(log, JSON.stringify(created) + "\n" + JSON.stringify(done) + "\n");
    return log;
  }
  function change(id: string, title: string, change: "updated" | "removed" = "updated") {
    stub.emitHost({
      kind: "artifact_changed",
      sessionId: null,
      id,
      title,
      change,
      artifactType: "page",
      url: `open-artifact://artifact/${id}?private=never-store`,
    });
  }
  return { stub, start, write, change, sessionsDir };
}

describe("作品库标题", () => {
  it("同一作品跨会话与热缓存改名，重启保留，之后的会话事件优先，删除清理标题", async () => {
    const { stub, start, write, change, sessionsDir } = titleFixture();
    const file = write("s1", "art_1", "初稿");
    const original = readFileSync(file);
    write("s2", "art_1", "定稿", "2026-01-02T00:00:00Z");
    const open = vi.spyOn(stub.connector, "openView");
    const resolve = vi.spyOn(stub.connector, "resolveLocalUrl");
    let rt = await start();
    const items = async () => (await rt.listPages({ allProjects: true })).items;
    try {
      const first = await items();
      expect(first).toMatchObject([{ title: "定稿", sessionId: "s2" }]);
      change("art_1", "山顶观星计划");
      expect(await items()).toEqual([{ ...first[0], title: "山顶观星计划" }]);
      await rt.close();
      rt = await start();
      expect((await rt.listPages()).items).toMatchObject([{ title: "山顶观星计划" }]);
      expect(
        readFileSync(path.join(sessionsDir, "artifact-titles.db")).includes("never-store"),
      ).toBe(false);
      write("s3", "art_1", "后来的会话标题", new Date(Date.now() + 1000).toISOString());
      expect(await items()).toMatchObject([{ title: "后来的会话标题" }]);
      rmSync(path.join(sessionsDir, "s3.jsonl"));
      change("art_1", "", "removed");
      await rt.close();
      rt = await start();
      expect(await items()).toEqual(first);
      expect(open).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
      expect(stub.synced).toEqual([]);
      expect(readFileSync(file)).toEqual(original);
    } finally {
      await rt.close();
    }
  });
  it("两个后台同时改名，写锁释放后各自的更新都能从另一个后台读到", async () => {
    const first = titleFixture();
    first.write("one", "art_a", "旧甲");
    first.write("two", "art_b", "旧乙");
    const second = makeStubConnector();
    const a = await first.start();
    const b = await createRuntime({
      cwd: path.dirname(first.sessionsDir),
      sessionsDir: first.sessionsDir,
      openArtifact: second.connector,
      providers: [new FakeProvider({})],
    });
    const lock = new DatabaseSync(path.join(first.sessionsDir, "artifact-titles.db"));
    try {
      lock.exec("BEGIN IMMEDIATE");
      first.change("art_a", "新甲");
      second.emitHost({
        kind: "artifact_changed",
        change: "updated",
        sessionId: null,
        id: "art_b",
        url: "open-artifact://artifact/art_b",
        title: "新乙",
        artifactType: "page",
      });
      expect((await a.listPages()).items.map((i) => i.title)).toContain("新甲");
      lock.exec("ROLLBACK");
      for (const runtime of [a, b])
        await vi.waitFor(async () =>
          expect((await runtime.listPages()).items.map((i) => i.title).sort()).toEqual(
            ["新甲", "新乙"].sort(),
          ),
        );
    } finally {
      lock.close();
      await Promise.all([a.close(), b.close()]);
    }
    const reopened = await first.start();
    try {
      expect((await reopened.listPages()).items.map((i) => i.title).sort()).toEqual(
        ["新甲", "新乙"].sort(),
      );
    } finally {
      await reopened.close();
    }
  });
  it.each(["corrupt", "unavailable"])("标题库 %s 不影响列表或当前进程收到的改名", async (mode) => {
    const { start, write, change, sessionsDir } = titleFixture();
    write("s1", "a", "旧名");
    const db = path.join(sessionsDir, "artifact-titles.db");
    if (mode === "corrupt") writeFileSync(db, "broken");
    else mkdirSync(db);
    const rt = await start();
    try {
      expect((await rt.listPages()).items).toMatchObject([{ title: "旧名" }]);
      change("a", "新名");
      expect((await rt.listPages()).items).toMatchObject([{ title: "新名" }]);
    } finally {
      await rt.close();
    }
  });
});

describe("Core Runtime Open Artifact integration (ADR-0125)", () => {
  it("关闭的方案会话并发读取只解析一次，追加、打开、删除和回退后重新核对", async () => {
    const cwd = makeTmp("choice-log-");
    const { connector } = makeStubConnector();
    let owner: Parameters<NonNullable<OpenArtifactConnector["bindRuntime"]>>[0]["choiceOwner"];
    connector.bindRuntime = (handlers) => {
      owner = handlers.choiceOwner;
    };
    const tool = connector.tools({ mainSession: true })[0];
    if (!tool) throw Error();
    let removed = false;
    tool.execute = async () => ({
      status: "ok",
      modelContent: "ok",
      output: {},
      artifact: {
        id: "a",
        url: "open-artifact://artifact/a",
        type: "page",
        title: "方案",
        mobileChoices: true,
        removed,
      },
    });
    const read = async ({ sessionId }: { sessionId: string }) => {
      const state = await owner?.(sessionId, "key");
      return {
        title: "方案",
        kind: "options" as const,
        groups: [],
        canSubmit: state?.canSubmit === true,
        ownerHere: true,
      };
    };
    connector.choices = {
      read,
      submit: read,
      readItem: async () => ({ data: new Uint8Array(), bytes: 0, mimeType: "text/html" }),
    };
    let step = 0;
    const sessionsDir = path.join(cwd, "sessions");
    const runtime = await createRuntime({
      cwd,
      sessionsDir,
      openArtifact: connector,
      providers: [
        new FakeProvider({
          handler: () =>
            ++step % 2
              ? [
                  {
                    type: "tool_call",
                    toolCallId: `c${step}`,
                    name: "Artifact",
                    input: { action: "create" },
                  },
                  { type: "finish", reason: "tool_calls" },
                ]
              : [
                  { type: "text_delta", text: "ok" },
                  { type: "finish", reason: "stop" },
                ],
        }),
      ],
    });
    const session = await runtime.createSession({
      model: "fake/fake-model",
      permissionPreset: "auto-edit",
    });
    const ref = { sessionId: session.id, artifactId: "a" };
    const refresh = () => runtime.readArtifactChoices(ref);
    const spy = vi.spyOn(readonlyLog, "readLogReadonly");
    try {
      await session.submit({ text: "建立" });
      await session.close();
      spy.mockClear();
      await Promise.all([
        refresh(),
        refresh(),
        runtime.readArtifactChoiceItem({ ...ref, group: 0, item: 0 }),
      ]);
      expect((await refresh()).canSubmit).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      const file = path.join(sessionsDir, `${session.id}.jsonl`);
      const user = session.durableEvents().find((e) => e.type === "message.user");
      if (!user) throw Error();
      appendFileSync(
        file,
        JSON.stringify({
          ...user,
          seq: session.durableEvents().length + 1,
          payload: {
            ...user.payload,
            openArtifactWake: {
              artifactUrl: "open-artifact://artifact/a",
              artifactId: "a",
              title: "方案",
              reason: "request",
              fromKind: "owner",
              summary: "确认",
              dedupeKey: "key",
            },
          },
        }) + "\n",
      );
      expect((await owner?.(session.id, "key"))?.received).toBe(true);
      expect(spy).toHaveBeenCalledTimes(2);
      const active = await runtime.resumeSession(session.id);
      removed = true;
      await active.submit({ text: "删除" });
      const target = active.durableEvents().findLast((e) => e.type === "message.user");
      if (!target) throw Error();
      await expect(refresh()).rejects.toMatchObject({ code: "invalid_command" });
      await active.close();
      await expect(refresh()).rejects.toMatchObject({ code: "invalid_command" });
      const resumed = await runtime.resumeSession(session.id);
      await resumed.rewind(target.seq, "conversation");
      expect((await refresh()).canSubmit).toBe(true);
      await resumed.close();
      expect((await refresh()).canSubmit).toBe(true);
      rmSync(file);
      await expect(refresh()).rejects.toMatchObject({ code: "invalid_command" });
    } finally {
      spy.mockRestore();
      await runtime.close();
    }
  });
  it("只允许有效事件中带标记的作品，关闭后只读观察和分叉均保留标记", async () => {
    const cwd = makeTmp("choices-core-");
    const { connector } = makeStubConnector();
    const tool = connector.tools({ mainSession: true })[0];
    if (!tool) throw Error();
    const art = { id: "page1", title: "列表", type: "page", url: "open-artifact://artifact/page1" };
    let action: "old" | "create" | "delete" = "old";
    tool.execute = async () => ({
      status: "ok",
      modelContent: "ok",
      output: {},
      artifact: {
        ...art,
        ...(action === "create"
          ? { mobileChoices: true as const }
          : action === "delete"
            ? { removed: true }
            : {}),
      },
    });
    const read = vi.fn(async () => ({
      title: "列表",
      kind: "options" as const,
      groups: [],
      canSubmit: true,
      ownerHere: true,
    }));
    connector.choices = { read, submit: read, readItem: vi.fn() };
    let step = 0;
    const runtime = await createRuntime({
      cwd,
      sessionsDir: path.join(cwd, "sessions"),
      openArtifact: connector,
      interactive: false,
      providers: [
        new FakeProvider({
          handler: () =>
            ++step % 2
              ? [
                  {
                    type: "tool_call",
                    toolCallId: `c${step}`,
                    name: "Artifact",
                    input: { action: "create" },
                  },
                  { type: "finish", reason: "tool_calls" },
                ]
              : [
                  { type: "text_delta", text: "ok" },
                  { type: "finish", reason: "stop" },
                ],
        }),
      ],
    });
    const session = await runtime.createSession({
      model: "fake/fake-model",
      permissionPreset: "auto-edit",
    });
    const input = { sessionId: session.id, artifactId: art.id };
    const denied = async (sessionId: string) => {
      const ref = { ...input, sessionId };
      await expect(runtime.readArtifactChoices(ref)).rejects.toMatchObject({
        code: "invalid_command",
      });
      await expect(
        runtime.readArtifactChoiceItem({ ...ref, group: 0, item: 0 }),
      ).rejects.toMatchObject({ code: "invalid_command" });
      await expect(runtime.submitArtifactChoices({ ...ref, answers: [] })).rejects.toMatchObject({
        code: "invalid_command",
      });
    };
    try {
      await session.submit({ text: "普通作品" });
      expect(
        replaySessionView(session.durableEvents()).artifacts[0]?.mobileChoices,
      ).toBeUndefined();
      await denied(session.id);
      action = "create";
      await session.submit({ text: "方案" });
      const fork = await runtime.forkSession(session.id);
      const other = await runtime.createSession({ model: "fake/fake-model" });
      await other.close();
      await denied(other.id);
      expect(read).not.toHaveBeenCalled();
      expect(replaySessionView(session.durableEvents()).artifacts[0]?.mobileChoices).toBe(true);
      action = "delete";
      await session.submit({ text: "删除" });
      await session.close();
      await denied(session.id);
      const observe = () =>
        runtime.observeSession({ sessionId: fork }, { onEvent: () => undefined });
      const before = await observe();
      expect(before.openHere).toBe(false);
      await expect(
        runtime.readArtifactChoices({ ...input, sessionId: fork }),
      ).resolves.toMatchObject({ title: "列表" });
      expect(await observe()).toMatchObject({ openHere: false, lastSeq: before.lastSeq });
    } finally {
      await session.close();
      await runtime.close();
    }
  });
  it("支持 /artifact 斜杠命令解析、权限同步、作品持久化同库、文件写入通知与评论唤醒去重/隔离", async () => {
    expect(parseWorkModeSlash("/artifact 做一份双方案设计")).toEqual({
      kind: "submit",
      workMode: "artifact",
      text: "做一份双方案设计",
    });

    const cwd = makeTmp("nct-oa-core-ws-");
    const home = makeTmp("nct-oa-core-home-");
    const sessionsDir = path.join(home, "sessions");
    writeFileSync(path.join(cwd, "note.txt"), "hello\n");

    let step = 0;
    const provider = new FakeProvider({
      handler: () => {
        if (step === 0) {
          step++;
          return [
            { type: "tool_call", toolCallId: "c1", name: "Artifact", input: { action: "create" } },
            {
              type: "tool_call",
              toolCallId: "c1b",
              name: "ArtifactData",
              input: { action: "set" },
            },
            {
              type: "tool_call",
              toolCallId: "c2",
              name: "write",
              input: { path: path.join(cwd, "out.txt"), content: "v1" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (step === 1) {
          step++;
          return [
            { type: "text_delta", text: "已创建双方案设计。" },
            { type: "finish", reason: "stop" },
          ];
        }
        step++;
        return [
          { type: "text_delta", text: "已按画板评论更新。" },
          { type: "finish", reason: "stop" },
        ];
      },
    });

    const stub = makeStubConnector();
    const runtime = await createRuntime({
      cwd,
      workspaceRoot: cwd,
      sessionsDir,
      providers: [provider],
      openArtifact: stub.connector,
      interactive: false,
    });

    const hostEvents: OpenArtifactHostEvent[] = [];
    runtime.onOpenArtifactEvent((ev) => hostEvents.push(ev));

    try {
      const session = await runtime.createSession({
        model: "fake/fake-model",
        permissionPreset: "auto-edit",
      });

      // 切换权限预设应同步到 Open Artifact 会话权限
      await session.setPermissionPreset("read-only");
      expect(stub.synced.at(-1)?.may).toEqual({
        create: false,
        modify: false,
        remove: false,
        reply: false,
      });
      await session.setPermissionPreset("auto-edit");
      expect(stub.synced.at(-1)?.may.create).toBe(true);

      // 提交 /artifact 任务
      await session.submit({ text: "做一份双方案设计", workMode: "artifact" });

      // 验证 notifyFilesWritten 收到了 write 工具写入的真实路径，但未把 ArtifactData 的 workspaceRoot 误报为文件写入，
      // 且未对目录作用域 edit 权限主体写入 checkpoint 警告（如「不是普通文件」）
      expect(stub.written).toEqual([
        {
          sessionId: session.id,
          workspace: cwd,
          paths: [path.join(cwd, "out.txt")],
        },
      ]);
      const dirCheckpoints = session
        .durableEvents()
        .filter((ev) => ev.type === "checkpoint.file" && ev.payload.path === cwd);
      expect(dirCheckpoints).toEqual([]);

      // 页面库应列出新 Open Artifact 作品并携带稳定 open-artifact:// 标识
      const lib = await runtime.listPages({ workspaceRoot: cwd });
      const artifactItem = lib.items.find((item) => item.kind === "artifact");
      expect(artifactItem).toMatchObject({
        kind: "artifact",
        ref: "open-artifact://artifact/design-1",
        title: "双方案设计",
        sessionId: session.id,
        artifact: {
          id: "design-1",
          type: "design",
          url: "open-artifact://artifact/design-1",
        },
      });

      // 非所有者评论（collaborator）不唤醒模型，而是发 notice 宿主事件
      const collabResult = await stub.triggerWake({
        sessionId: session.id,
        workspace: cwd,
        artifactUrl: "open-artifact://artifact/design-1",
        artifactId: "design-1",
        title: "双方案设计",
        text: "外部审阅意见",
        reason: "comment",
        fromKind: "collaborator",
        fromName: "Alice",
        summary: "外部审阅意见",
        dedupeKey: "dedupe-collab-1",
      });
      expect(collabResult.status).toBe("delivered");
      expect(hostEvents.some((e) => e.kind === "notice" && e.fromKind === "collaborator")).toBe(
        true,
      );

      // 所有者评论唤醒归属会话；重复投递按 dedupeKey 去重
      const ownerWake: OpenArtifactWakeDelivery = {
        sessionId: session.id,
        workspace: cwd,
        artifactUrl: "open-artifact://artifact/design-1",
        artifactId: "design-1",
        title: "双方案设计",
        text: "把画板 1 按钮改主色",
        reason: "comment",
        fromKind: "owner",
        summary: "把画板 1 按钮改主色",
        threads: [{ id: "t-1", where: "画板 1", text: "把画板 1 按钮改主色" }],
        dedupeKey: "dedupe-owner-1",
      };
      const wake1 = await stub.triggerWake(ownerWake);
      expect(["resumed", "delivered", "queued"]).toContain(wake1.status);

      // 相同 dedupeKey 再次重连补投不会二次提交
      const wakeDup = await stub.triggerWake(ownerWake);
      expect(wakeDup.status).toBe("delivered");

      // 关闭会话后收到新评论：Core 自动从磁盘恢复并投递，且客户端随后 resumeSession 直接交接不报 session_locked
      const closedId = session.id;
      await session.close();
      const wakeAfterClose = await stub.triggerWake({
        ...ownerWake,
        text: "关闭后追加的评论",
        summary: "关闭后追加的评论",
        dedupeKey: "dedupe-owner-after-close",
      });
      expect(wakeAfterClose.status).toBe("resumed");
      const resumed = await runtime.resumeSession(closedId);
      expect(resumed.id).toBe(closedId);
      await resumed.close();
    } finally {
      await runtime.close();
      expect(stub.closed).toHaveBeenCalledTimes(1);
    }
  });

  it("跨 Runtime 重建后按持久 dedupeKey 阻止同一 wake 重复投递，同时允许相同正文的独立新评论", async () => {
    const cwd = makeTmp("nct-oa-dedupe-ws-");
    const home = makeTmp("nct-oa-dedupe-home-");
    const sessionsDir = path.join(home, "sessions");

    const waitForIdle = (s: { isIdle(): boolean; onIdle(cb: () => void): () => void }) =>
      s.isIdle()
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const unsub = s.onIdle(() => {
              unsub();
              resolve();
            });
          });

    let turnCount = 0;
    const makeProvider = () =>
      new FakeProvider({
        handler: () => {
          turnCount++;
          return [
            { type: "text_delta", text: `reply-${turnCount}` },
            { type: "finish", reason: "stop" },
          ];
        },
      });

    // 1. Runtime #1：收到评论唤醒并完成持久落盘（模拟 ACK 在网络层丢失）
    const stub1 = makeStubConnector();
    const runtime1 = await createRuntime({
      cwd,
      workspaceRoot: cwd,
      sessionsDir,
      providers: [makeProvider()],
      openArtifact: stub1.connector,
      interactive: false,
    });
    let sessionId: string;
    const wakeComment1: OpenArtifactWakeDelivery = {
      sessionId: "",
      workspace: cwd,
      artifactUrl: "open-artifact://artifact/design-1",
      artifactId: "design-1",
      title: "双方案设计",
      text: "把详情页副标题改成蓝色",
      reason: "comment",
      fromKind: "owner",
      summary: "把详情页副标题改成蓝色",
      threads: [
        { id: "th-100", where: "Detail · #detail-subtitle", text: "把详情页副标题改成蓝色" },
      ],
      dedupeKey: "dedupe-key-thread-100",
    };
    try {
      const session1 = await runtime1.createSession({
        model: "fake/fake-model",
        permissionPreset: "auto-edit",
      });
      sessionId = session1.id;
      wakeComment1.sessionId = sessionId;

      const firstDelivery = await stub1.triggerWake(wakeComment1);
      expect(firstDelivery.status).toBe("delivered");
      await waitForIdle(session1);
      expect(turnCount).toBe(1);

      const persisted1 = session1
        .durableEvents()
        .flatMap((ev) =>
          ev.type === "message.user" && ev.payload.openArtifactWake !== undefined
            ? [ev.payload.openArtifactWake]
            : [],
        );
      expect(persisted1).toHaveLength(1);
      expect(persisted1[0]?.dedupeKey).toBe("dedupe-key-thread-100");
      // 确认 userEntryText 剥离附带给模型的上下文块，仅显示干净用户评论
      const view1 = replaySessionView(session1.durableEvents());
      const wakeUserEntry = view1.entries.find(
        (e) => e.kind === "user" && e.openArtifactWake !== undefined,
      );
      expect(wakeUserEntry?.kind).toBe("user");
      if (wakeUserEntry?.kind === "user") {
        expect(userEntryText(wakeUserEntry)).toBe("把详情页副标题改成蓝色");
      }
      await session1.close();
    } finally {
      await runtime1.close();
    }

    // 2. 重建 Runtime #2（内存去重表完全清空）：daemon 补投同一条评论（会话未打开 + 已打开两种状态）
    const stub2 = makeStubConnector();
    const runtime2 = await createRuntime({
      cwd,
      workspaceRoot: cwd,
      sessionsDir,
      providers: [makeProvider()],
      openArtifact: stub2.connector,
      interactive: false,
    });
    try {
      // 会话未在内存中打开时补投：从磁盘恢复检查到持久 dedupeKey，静默 ACK 且不产生新 Turn，也不残留会话锁
      const redeliverClosed = await stub2.triggerWake(wakeComment1);
      expect(redeliverClosed.status).toBe("delivered");
      expect(turnCount).toBe(1);

      // 确认临时恢复的会话已释放锁，客户端可正常 resumeSession
      const session2 = await runtime2.resumeSession(sessionId);
      // 会话已打开状态下再次补投同一 dedupeKey：同样不产生新 Turn
      const redeliverOpen = await stub2.triggerWake(wakeComment1);
      expect(redeliverOpen.status).toBe("delivered");
      await waitForIdle(session2);
      expect(turnCount).toBe(1);

      // 3. 发送第二条正文完全相同但来自独立新评论（不同 thread.id / dedupeKey）的 wake：必须正常投递并开启第 2 轮
      const wakeComment2: OpenArtifactWakeDelivery = {
        ...wakeComment1,
        threads: [
          { id: "th-101", where: "Detail · #detail-subtitle", text: "把详情页副标题改成蓝色" },
        ],
        dedupeKey: "dedupe-key-thread-101",
      };
      const secondDelivery = await stub2.triggerWake(wakeComment2);
      expect(secondDelivery.status).toBe("delivered");
      await waitForIdle(session2);
      expect(turnCount).toBe(2);

      const wakeMessages = session2
        .durableEvents()
        .flatMap((ev) =>
          ev.type === "message.user" && ev.payload.openArtifactWake !== undefined
            ? [ev.payload.openArtifactWake]
            : [],
        );
      expect(wakeMessages).toHaveLength(2);
      expect(wakeMessages.map((w) => w.dedupeKey)).toEqual([
        "dedupe-key-thread-100",
        "dedupe-key-thread-101",
      ]);
      await session2.close();
    } finally {
      await runtime2.close();
    }
  });
});
