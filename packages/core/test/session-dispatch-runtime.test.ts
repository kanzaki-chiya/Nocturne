import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntime, type Runtime } from "../src/index.js";
import { FakeProvider, type FakeScript } from "../src/provider/index.js";
import type { PermissionReply, SubagentPendingPermission } from "../src/protocol/index.js";
import { replaySessionView } from "../src/protocol/index.js";
import { loadConfig } from "../src/config/index.js";
import { createPlatform } from "../src/platform/index.js";
import type { ToolDefinition } from "../src/tools/index.js";

const roots: string[] = [];
const runtimes: Runtime[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close().catch(() => undefined);
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temporaryDirectory = (prefix: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(directory);
  return directory;
};

async function permissionFixture(preset: "default" | "bypass" | "read-only", owned = true) {
  const workspace = temporaryDirectory("nct-dispatch-reply-ws-");
  const sessionsDir = temporaryDirectory("nct-dispatch-reply-sessions-");
  let action: { name: string; input: unknown } | undefined;
  const sourceProvider = new FakeProvider({
    handler: () => {
      if (action) {
        const call = action;
        action = undefined;
        return [
          { type: "tool_call", toolCallId: "reply-target", ...call },
          { type: "finish", reason: "tool_calls" },
        ];
      }
      return [
        { type: "text_delta", text: "请求已处理。" },
        { type: "finish", reason: "stop" },
      ];
    },
  });
  const targetProvider = new FakeProvider({
    id: "target",
    scripts: [
      [
        {
          type: "tool_call",
          toolCallId: "target-write",
          name: "write",
          input: { path: path.join(workspace, "change.txt"), content: "changed" },
        },
        { type: "finish", reason: "tool_calls" },
      ],
      [
        { type: "text_delta", text: "目标执行结束。" },
        { type: "finish", reason: "stop" },
      ],
    ],
  });
  const runtime = await createRuntime({
    cwd: workspace,
    sessionsDir,
    providers: [sourceProvider, targetProvider],
    interactive: true,
    turn: { retryBaseDelayMs: 1 },
  });
  runtimes.push(runtime);
  const source = await runtime.createSession({ model: "fake/fake-1", permissionPreset: preset });
  const target = await runtime.createSession({
    model: "target/fake-1",
    permissionPreset: "default",
    ...(owned ? { client: { kind: "session" as const, sessionId: source.id } } : {}),
  });
  source.subscribe((event) => {
    if (event.type === "permission.requested")
      void source.respondPermission(event.payload.requestId, { decision: "allow" });
  });
  const targetTurn = target.submit({ text: "修改目标文件" });
  await vi.waitFor(
    () =>
      expect(target.durableEvents().some((event) => event.type === "permission.requested")).toBe(
        true,
      ),
    { timeout: 5_000, interval: 10 },
  );
  const requested = target.durableEvents().find((event) => event.type === "permission.requested");
  if (requested?.type !== "permission.requested") throw new Error("缺少目标请求");
  return {
    source,
    target,
    targetTurn,
    requestId: requested.payload.requestId,
    runtime,
    outsideFile: path.join(workspace, "change.txt"),
    invoke: async (name: string, input: unknown) => {
      action = { name, input };
      const before = source.durableEvents().at(-1)?.seq ?? 0;
      await source.submit({ text: "回复目标会话" });
      return source
        .durableEvents()
        .find(
          (event) =>
            event.seq > before && event.type === "tool.completed" && event.payload.name === name,
        );
    },
  };
}

describe("ADR-0136 Runtime 派发", () => {
  it("派发记录与消费轮次绑定，并在目标结束后自动送达最终回报", async () => {
    const workspace = temporaryDirectory("nct-dispatch-ws-");
    const sessionsDir = temporaryDirectory("nct-dispatch-sessions-");
    const dispatchInput = { sessionId: "", prompt: "完成指定任务" };
    const sourceScripts: FakeScript[] = [
      [
        { type: "tool_call", toolCallId: "send-1", name: "session_send", input: dispatchInput },
        { type: "finish", reason: "tool_calls" },
      ],
      [
        { type: "text_delta", text: "已收到目标回报。" },
        { type: "finish", reason: "stop" },
      ],
    ];
    const targetScripts: FakeScript[] = [
      [
        { type: "text_delta", text: "目标工作已完成。" },
        { type: "finish", reason: "stop" },
      ],
    ];
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir,
      providers: [
        new FakeProvider({ scripts: sourceScripts }),
        new FakeProvider({ id: "target", scripts: targetScripts }),
      ],
      interactive: true,
      permissions: { autoApproveAsk: true },
      turn: { retryBaseDelayMs: 1 },
    });
    runtimes.push(runtime);
    const target = await runtime.createSession({ model: "target/fake-1" });
    dispatchInput.sessionId = target.id;
    const source = await runtime.createSession({ model: "fake/fake-1" });
    source.subscribe((event) => {
      if (event.type === "permission.requested")
        void source.respondPermission(event.payload.requestId, { decision: "allow" });
    });

    await source.submit({ text: "请派发工作并等待回报" });
    await vi.waitFor(
      () => {
        const reports = source
          .durableEvents()
          .filter(
            (event) =>
              event.type === "message.user" && event.payload.sessionReport?.kind === "final",
          );
        expect(reports).toHaveLength(1);
      },
      { timeout: 5_000, interval: 10 },
    );

    const sourceEvents = source.durableEvents();
    const dispatched = sourceEvents.find((event) => event.type === "session.dispatched");
    expect(dispatched).toMatchObject({
      type: "session.dispatched",
      payload: { targetSessionId: target.id, action: "send" },
    });
    expect(replaySessionView(source.durableEvents()).dispatches).toEqual([]);
    const delivered = sourceEvents.find(
      (event) => event.type === "message.user" && event.payload.sessionReport?.kind === "final",
    );
    expect(delivered).toMatchObject({
      type: "message.user",
      payload: { sessionReport: { targetSessionId: target.id, kind: "final", status: "idle" } },
    });
    if (delivered?.type === "message.user") {
      expect(delivered.payload.content).toContainEqual(
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("目标工作已完成。"),
        }),
      );
    }
    expect(
      target
        .durableEvents()
        .some(
          (event) =>
            event.type === "message.user" && event.payload.dispatch?.fromSessionId === source.id,
        ),
    ).toBe(true);

    const before = source
      .durableEvents()
      .filter((event) => event.type === "message.user" && event.payload.sessionReport).length;
    // 回报在 turn.completed 时就送出，目标还要把日志落盘才空闲
    await vi.waitFor(() => expect(target.isIdle()).toBe(true), { timeout: 5_000, interval: 10 });
    await target.submit({ text: "后续由用户发起的独立轮次" });
    expect(
      source
        .durableEvents()
        .filter((event) => event.type === "message.user" && event.payload.sessionReport),
    ).toHaveLength(before);
  });

  it("目标忙碌时将派发排到下一轮，并把回报绑定到消费派发的轮次", async () => {
    const workspace = temporaryDirectory("nct-dispatch-busy-ws-");
    const sessionsDir = temporaryDirectory("nct-dispatch-busy-sessions-");
    const dispatchInput = { sessionId: "", prompt: "排队任务" };
    const sourceProvider = new FakeProvider({
      scripts: [
        [
          {
            type: "tool_call",
            toolCallId: "send-busy",
            name: "session_send",
            input: dispatchInput,
          },
          { type: "finish", reason: "tool_calls" },
        ],
        [
          { type: "text_delta", text: "任务已排队，等待回报。" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const targetProvider = new FakeProvider({
      id: "target",
      scripts: [
        [
          { type: "wait", ms: 3_000 },
          { type: "text_delta", text: "原有轮次完成。" },
          { type: "finish", reason: "stop" },
        ],
        [
          { type: "text_delta", text: "排队任务完成。" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir,
      providers: [sourceProvider, targetProvider],
      interactive: true,
      permissions: { autoApproveAsk: true },
      turn: { retryBaseDelayMs: 1 },
    });
    runtimes.push(runtime);
    const target = await runtime.createSession({ model: "target/fake-1" });
    dispatchInput.sessionId = target.id;
    const source = await runtime.createSession({ model: "fake/fake-1" });

    const originalTurn = target.submit({ text: "先完成正在进行的工作" });
    await vi.waitFor(() => expect(targetProvider.waitState.waiting).toBe(1), {
      timeout: 5_000,
      interval: 10,
    });
    await source.submit({ text: "给忙碌目标排入任务" });
    expect(targetProvider.requests).toHaveLength(1);
    await originalTurn;
    await vi.waitFor(
      () => {
        expect(
          source
            .durableEvents()
            .some(
              (event) =>
                event.type === "message.user" && event.payload.sessionReport?.kind === "final",
            ),
        ).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );

    const targetUsers = target.durableEvents().filter((event) => event.type === "message.user");
    const dispatchedInput = targetUsers.find(
      (event) => event.payload.dispatch?.fromSessionId === source.id,
    );
    expect(dispatchedInput?.turnId).not.toBe(targetUsers[0]?.turnId);
    expect(target.durableEvents().filter((event) => event.type === "turn.completed")).toHaveLength(
      2,
    );
    expect(targetProvider.requests).toHaveLength(2);
    const sourceReport = source
      .durableEvents()
      .find(
        (event) => event.type === "message.user" && event.payload.sessionReport?.kind === "final",
      );
    expect(sourceReport).toMatchObject({
      payload: { sessionReport: { targetSessionId: target.id, status: "idle" } },
    });
    if (sourceReport?.type === "message.user") {
      expect(sourceReport.payload.content).toContainEqual(
        expect.objectContaining({ type: "text", text: expect.stringContaining("排队任务完成。") }),
      );
    }
  }, 15_000);

  it("session_start 立即返回新会话，并在首轮结束后送达回报", async () => {
    const workspace = temporaryDirectory("nct-dispatch-start-ws-");
    const sessionsDir = temporaryDirectory("nct-dispatch-start-sessions-");
    const sourceProvider = new FakeProvider({
      scripts: [
        [
          {
            type: "tool_call",
            toolCallId: "start-session",
            name: "session_start",
            input: {
              cwd: workspace,
              prompt: "新会话任务",
              model: "target/fake-1",
              title: "派发目标",
            },
          },
          { type: "finish", reason: "tool_calls" },
        ],
        [
          { type: "text_delta", text: "已派发，等待自动回报。" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const targetProvider = new FakeProvider({
      id: "target",
      scripts: [
        [
          { type: "text_delta", text: "新会话已完成。" },
          { type: "finish", reason: "stop" },
        ],
      ],
    });
    const config = await loadConfig(createPlatform(), {
      nocturneHome: temporaryDirectory("nct-dispatch-home-"),
    });
    await config.setWorkspaceTrusted(workspace, true);
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir,
      providers: [sourceProvider, targetProvider],
      config,
      interactive: true,
      permissions: { autoApproveAsk: true },
      turn: { retryBaseDelayMs: 1 },
    });
    runtimes.push(runtime);
    const source = await runtime.createSession({ model: "fake/fake-1" });

    await source.submit({ text: "启动子任务会话" });
    expect(
      source
        .durableEvents()
        .find((event) => event.type === "tool.completed" && event.payload.name === "session_start"),
    ).toMatchObject({ type: "tool.completed", payload: { status: "ok" } });
    await vi.waitFor(
      () => {
        expect(
          source
            .durableEvents()
            .some(
              (event) =>
                event.type === "message.user" && event.payload.sessionReport?.kind === "final",
            ),
        ).toBe(true);
      },
      { timeout: 5_000, interval: 10 },
    );

    const started = source
      .durableEvents()
      .find((event) => event.type === "tool.completed" && event.payload.name === "session_start");
    expect(started).toMatchObject({ type: "tool.completed", payload: { status: "ok" } });
    const targetId =
      started?.type === "tool.completed"
        ? (started.payload.output as { sessionId: string }).sessionId
        : "";
    const targetLog: unknown[] = readFileSync(path.join(sessionsDir, `${targetId}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(targetLog[0]).toMatchObject({
      type: "session.created",
      payload: { client: { kind: "session", sessionId: source.id } },
    });
    expect(targetLog).toContainEqual(
      expect.objectContaining({
        type: "message.user",
        payload: expect.objectContaining({
          dispatch: expect.objectContaining({ fromSessionId: source.id }),
        }),
      }),
    );
    expect(
      source
        .durableEvents()
        .some(
          (event) =>
            event.type === "message.user" &&
            event.payload.sessionReport?.targetSessionId === targetId,
        ),
    ).toBe(true);
  }, 15_000);

  it("派发启动会话的子代理确认按真实父会话归属，并透传实际拒绝回复类别", async () => {
    const workspace = temporaryDirectory("nct-dispatch-permission-ws-");
    const sessionsDir = temporaryDirectory("nct-dispatch-permission-sessions-");
    const config = await loadConfig(createPlatform(), {
      nocturneHome: temporaryDirectory("nct-dispatch-permission-home-"),
    });
    await config.setWorkspaceTrusted(workspace, true);
    let pending: SubagentPendingPermission | undefined;
    let targetHandleReady!: (session: Awaited<ReturnType<Runtime["resumeSession"]>>) => void;
    const targetHandle = new Promise<Awaited<ReturnType<Runtime["resumeSession"]>>>((resolve) => {
      targetHandleReady = resolve;
    });
    let sourceCall = 0;
    let targetSessionId = "";
    const sourceProvider = new FakeProvider({
      handler: (request) => {
        sourceCall++;
        if (sourceCall === 1) {
          return [
            {
              type: "tool_call",
              toolCallId: "start-permission-target",
              name: "session_start",
              input: {
                cwd: workspace,
                prompt: "执行带权限的子任务",
                model: "target/fake-1",
                permissionPreset: "default",
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (pending && request.messages.at(-1)?.role !== "tool") {
          return [
            {
              type: "tool_call",
              toolCallId: "respond-child-deny",
              name: "session_respond_permission",
              input: {
                sessionId: targetSessionId,
                requestId: pending.requestId,
                childSessionId: pending.childSessionId,
                reply: { decision: "deny", feedback: "请先确认修改范围" },
              },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return [
          { type: "text_delta", text: "权限请求已处理。" },
          { type: "finish", reason: "stop" },
        ];
      },
    });
    let parentStarted = false;
    const targetProvider = new FakeProvider({
      id: "target",
      handler: (request) => {
        const last = request.messages.at(-1);
        if (request.tools.some((tool) => tool.name === "finish")) {
          for (const name of [
            "session_list",
            "session_read",
            "model_list",
            "session_start",
            "session_send",
            "session_interrupt",
            "session_answer",
            "session_respond_permission",
          ])
            expect(request.tools.map((tool) => tool.name)).not.toContain(name);
          if (last?.role === "tool")
            return [
              {
                type: "tool_call",
                toolCallId: "finish-child",
                name: "finish",
                input: { result: "子任务根据拒绝意见结束" },
              },
              { type: "finish", reason: "tool_calls" },
            ];
          return [
            {
              type: "tool_call",
              toolCallId: "child-write",
              name: "write",
              input: { path: "permission-target.txt", content: "not written" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (last?.role === "tool")
          return [
            { type: "text_delta", text: "子任务已完成。" },
            { type: "finish", reason: "stop" },
          ];
        if (!parentStarted) {
          parentStarted = true;
          return [
            { type: "wait", ms: 1_000 },
            {
              type: "tool_call",
              toolCallId: "start-child",
              name: "task",
              input: { task: "尝试写入 permission-target.txt" },
            },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return [
          {
            type: "tool_call",
            toolCallId: "start-child",
            name: "task",
            input: { task: "尝试写入 permission-target.txt" },
          },
          { type: "finish", reason: "tool_calls" },
        ];
      },
    });
    const runtime = await createRuntime({
      cwd: workspace,
      sessionsDir,
      providers: [sourceProvider, targetProvider],
      config,
      interactive: true,
      turn: { retryBaseDelayMs: 1 },
    });
    runtimes.push(runtime);
    const watchTarget = (target: Awaited<ReturnType<Runtime["resumeSession"]>>) => {
      target.subscribe((event) => {
        if (event.type === "permission.requested")
          void target.respondPermission(event.payload.requestId, { decision: "allow" });
        if (event.type === "subagent.permissions" && event.payload.pending.length > 0)
          pending = event.payload.pending[0];
      });
      targetHandleReady(target);
    };
    const source = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "default",
    });
    source.subscribe((event) => {
      if (
        event.type === "tool.completed" &&
        event.payload.name === "session_start" &&
        event.payload.output
      ) {
        const targetId = (event.payload.output as { sessionId?: string }).sessionId;
        if (targetId) {
          targetSessionId = targetId;
          void runtime.resumeSession(targetId).then(watchTarget);
        }
      }
      if (event.type === "permission.requested")
        void source.respondPermission(event.payload.requestId, { decision: "allow" });
    });
    await source.submit({ text: "创建目标会话并转发子代理确认" });
    const target = await targetHandle;
    await vi.waitFor(() => expect(pending).toBeDefined(), { timeout: 5_000, interval: 10 });
    await vi.waitFor(
      () =>
        expect(
          source
            .durableEvents()
            .some(
              (event) =>
                event.type === "message.user" && event.payload.sessionReport?.kind === "permission",
            ),
        ).toBe(true),
      { timeout: 5_000, interval: 10 },
    );
    await vi.waitFor(
      () =>
        expect(
          source
            .durableEvents()
            .some(
              (event) =>
                event.type === "tool.completed" &&
                event.payload.name === "session_respond_permission",
            ),
        ).toBe(true),
      { timeout: 5_000, interval: 10 },
    );

    const permissionTool = source
      .durableEvents()
      .find(
        (event) =>
          event.type === "permission.requested" &&
          event.payload.subjects.some(
            (subject) => subject.kind === "session" && subject.target === `approve:${target.id}`,
          ),
      );
    expect(permissionTool).toMatchObject({
      type: "permission.requested",
      payload: {
        subjects: [
          expect.objectContaining({
            kind: "session",
            target: `approve:${target.id}`,
            ownDispatch: true,
            replyClass: "deny",
          }),
        ],
      },
    });
    expect(pending?.parentCallId).toBeTruthy();
    expect(pending?.childSessionId).toBeTruthy();
    const forwardedReport = source
      .durableEvents()
      .find(
        (event) =>
          event.type === "message.user" &&
          event.payload.sessionReport?.kind === "permission" &&
          event.payload.content.some(
            (part) =>
              part.type === "text" &&
              part.text.includes(`childSessionId: ${pending?.childSessionId}`),
          ),
      );
    expect(forwardedReport).toBeDefined();
    const forwardedText =
      forwardedReport?.type === "message.user" &&
      forwardedReport.payload.content[0]?.type === "text"
        ? forwardedReport.payload.content[0].text
        : "";
    // 正文首行（<session-report …> 之后）只写操作和目标，代答标识在后面的行
    const bodyFirst = forwardedText.split("\n")[1] ?? "";
    expect(bodyFirst).not.toBe("");
    expect(bodyFirst).not.toContain("requestId");
    expect(bodyFirst).not.toContain("childSessionId");
    expect(forwardedText.split("\n").slice(2)).toContain(`requestId: ${pending?.requestId}`);
  }, 20_000);

  it.each<{
    label: string;
    preset: "default" | "bypass" | "read-only";
    reply: PermissionReply;
    expected: "ok" | "denied";
    replyClass: "deny" | "allow" | "persistent";
  }>([
    {
      label: "deny",
      preset: "default",
      reply: { decision: "deny" },
      expected: "ok",
      replyClass: "deny",
    },
    {
      label: "stop",
      preset: "default",
      reply: { decision: "deny", stop: true },
      expected: "ok",
      replyClass: "deny",
    },
    {
      label: "feedback",
      preset: "default",
      reply: { decision: "deny", feedback: "修改范围不对" },
      expected: "ok",
      replyClass: "deny",
    },
    {
      label: "allow/default",
      preset: "default",
      reply: { decision: "allow" },
      expected: "denied",
      replyClass: "allow",
    },
    {
      label: "allow+stop/default",
      preset: "default",
      reply: { decision: "allow", stop: true },
      expected: "denied",
      replyClass: "allow",
    },
    {
      label: "allow+feedback/default",
      preset: "default",
      reply: { decision: "allow", feedback: "仍是允许" },
      expected: "denied",
      replyClass: "allow",
    },
    {
      label: "allow+project+feedback",
      preset: "bypass",
      reply: { decision: "allow", remember: "project", feedback: "持久授权" },
      expected: "denied",
      replyClass: "persistent",
    },
    {
      label: "allow+always+stop",
      preset: "bypass",
      reply: { decision: "allow", remember: "always", stop: true },
      expected: "denied",
      replyClass: "persistent",
    },
    {
      label: "allow+pattern+feedback",
      preset: "bypass",
      reply: {
        decision: "allow",
        remember: "pattern",
        pattern: "change.txt",
        feedback: "持久规则",
      },
      expected: "denied",
      replyClass: "persistent",
    },
    {
      label: "session/default",
      preset: "default",
      reply: { decision: "allow", remember: "session" },
      expected: "denied",
      replyClass: "allow",
    },
    {
      label: "allow/bypass",
      preset: "bypass",
      reply: { decision: "allow" },
      expected: "ok",
      replyClass: "allow",
    },
    {
      label: "session/bypass",
      preset: "bypass",
      reply: { decision: "allow", remember: "session" },
      expected: "ok",
      replyClass: "allow",
    },
    {
      label: "project",
      preset: "bypass",
      reply: { decision: "allow", remember: "project" },
      expected: "denied",
      replyClass: "persistent",
    },
    {
      label: "always",
      preset: "bypass",
      reply: { decision: "allow", remember: "always" },
      expected: "denied",
      replyClass: "persistent",
    },
    {
      label: "deny/read-only",
      preset: "read-only",
      reply: { decision: "deny" },
      expected: "denied",
      replyClass: "deny",
    },
  ])("真实回复 $label 按权限边界结算", async ({ preset, reply, expected, replyClass }) => {
    const fixture = await permissionFixture(preset);
    const event = await fixture.invoke("session_respond_permission", {
      sessionId: fixture.target.id,
      requestId: fixture.requestId,
      reply,
    });
    expect(event).toMatchObject({ type: "tool.completed", payload: { status: expected } });
    if (expected === "denied")
      expect(event).toMatchObject({ payload: { error: { code: "permission_denied" } } });
    const approval = fixture.source
      .durableEvents()
      .find((event) => event.type === "permission.requested");
    if (preset !== "bypass" && expected === "ok")
      expect(approval).toMatchObject({
        payload: {
          subjects: [expect.objectContaining({ ownDispatch: true, elevated: false, replyClass })],
        },
      });
    if (expected === "ok") await fixture.targetTurn;
    else {
      expect(
        fixture.target.durableEvents().some((event) => event.type === "permission.resolved"),
      ).toBe(false);
      expect(existsSync(fixture.outsideFile)).toBe(false);
      if (replyClass === "persistent")
        expect(fixture.runtime.listSessionGrants({ sessionId: fixture.source.id })).toEqual([]);
      await fixture.target.respondPermission(fixture.requestId, { decision: "deny" });
      await fixture.targetTurn;
    }
  });

  it("真实用户先处理目标确认后，会话工具重复代答返回 unknown_request", async () => {
    const fixture = await permissionFixture("bypass");
    await fixture.target.respondPermission(fixture.requestId, {
      decision: "deny",
      feedback: "用户已经决定",
    });
    await fixture.targetTurn;
    const event = await fixture.invoke("session_respond_permission", {
      sessionId: fixture.target.id,
      requestId: fixture.requestId,
      reply: { decision: "allow" },
    });
    expect(event).toMatchObject({
      type: "tool.completed",
      payload: { status: "error", error: { code: "unknown_request" } },
    });
    expect(
      fixture.target.durableEvents().filter((event) => event.type === "permission.resolved"),
    ).toHaveLength(1);
  });

  it("真实非本人发起的目标拒绝代答", async () => {
    const fixture = await permissionFixture("bypass", false);
    const event = await fixture.invoke("session_respond_permission", {
      sessionId: fixture.target.id,
      requestId: fixture.requestId,
      reply: { decision: "deny" },
    });
    expect(event).toMatchObject({
      type: "tool.completed",
      payload: { status: "denied", error: { code: "permission_denied" } },
    });
    await fixture.target.respondPermission(fixture.requestId, { decision: "deny" });
    await fixture.targetTurn;
  });

  it.each(["project", "pattern", "always"] as const)(
    "真实持久存储支持用户 %s，对话代答不新增授权",
    async (remember) => {
      async function fixture() {
        const workspace = temporaryDirectory("nct-dispatch-sink-ws-");
        const home = temporaryDirectory("nct-dispatch-sink-home-");
        const sessionsDir = temporaryDirectory("nct-dispatch-sink-sessions-");
        const marker = path.join(workspace, "operation.txt");
        const config = await loadConfig(createPlatform(), {
          nocturneHome: home,
          env: () => undefined,
        });
        await config.setWorkspaceTrusted(workspace, true);
        const probe: ToolDefinition = {
          name: "mcp__audit__probe",
          description: "Isolated permission probe",
          inputSchema: { type: "object", properties: {} },
          traits: { mutates: true, concurrencySafe: false },
          permissionSubjects: () =>
            remember === "always"
              ? [{ kind: "app", target: "DispatchAuditApp", app: { name: "DispatchAuditApp" } }]
              : remember === "project"
                ? [{ kind: "edit", target: path.join(workspace, "operation.txt"), where: "inside" }]
                : [{ kind: "shell", target: "git switch audit-branch" }],
          resolveSubject: async (request) => request,
          async execute() {
            writeFileSync(marker, "performed");
            return { status: "ok", modelContent: "probe completed" };
          },
        };
        let action: unknown;
        const sourceProvider = new FakeProvider({
          handler: () => {
            const input = action;
            action = undefined;
            return input
              ? [
                  {
                    type: "tool_call",
                    toolCallId: "reply",
                    name: "session_respond_permission",
                    input,
                  },
                  { type: "finish", reason: "tool_calls" },
                ]
              : [
                  { type: "text_delta", text: "代答已结算。" },
                  { type: "finish", reason: "stop" },
                ];
          },
        });
        const targetProvider = new FakeProvider({
          id: "target",
          scripts: [
            [
              { type: "tool_call", toolCallId: "probe", name: probe.name, input: {} },
              { type: "finish", reason: "tool_calls" },
            ],
            [
              { type: "text_delta", text: "目标已结算。" },
              { type: "finish", reason: "stop" },
            ],
          ],
        });
        const runtime = await createRuntime({
          cwd: workspace,
          sessionsDir,
          config,
          providers: [sourceProvider, targetProvider],
          interactive: true,
          mcpServers: [{ name: "audit", command: "fake", origin: "user" }],
          mcp: {
            probe: async () => ({ ok: true, durationMs: 0, tools: [] }),
            open: async () => ({
              startup: async () => undefined,
              reconcile: async () => undefined,
              tools: () => [probe],
              status: () => [],
              applyPendingTools: () => ({ add: [], remove: [] }),
              close: async () => undefined,
            }),
          },
        });
        runtimes.push(runtime);
        const source = await runtime.createSession({
          model: "fake/fake-1",
          permissionPreset: "bypass",
        });
        const target = await runtime.createSession({
          model: "target/fake-1",
          permissionPreset: "default",
          client: { kind: "session", sessionId: source.id },
        });
        const targetTurn = target.submit({ text: "执行隔离权限探针" });
        await vi.waitFor(() =>
          expect(replaySessionView(target.durableEvents()).pendingPermission).toBeDefined(),
        );
        const request = target
          .durableEvents()
          .find((event) => event.type === "permission.requested");
        if (request?.type !== "permission.requested") throw new Error("missing target request");
        if (remember === "pattern")
          expect(request.payload.ruleSuggestion).toEqual({ pattern: "git switch audit-branch" });
        const reply: PermissionReply = {
          decision: "allow",
          remember,
          ...(remember === "pattern" ? { pattern: "git switch audit-branch" } : {}),
        };
        return {
          runtime,
          source,
          target,
          targetTurn,
          config,
          workspace,
          home,
          marker,
          request,
          reply,
          invoke: async () => {
            action = { sessionId: target.id, requestId: request.payload.requestId, reply };
            await source.submit({ text: "尝试持久代答" });
          },
        };
      }
      const control = await fixture();
      await control.target.respondPermission(control.request.payload.requestId, control.reply);
      await vi.waitFor(() =>
        expect(replaySessionView(control.target.durableEvents()).pendingPermission).toBeUndefined(),
      );
      await control.targetTurn;
      expect(existsSync(control.marker)).toBe(true);
      if (remember === "always") {
        const fresh = await loadConfig(createPlatform(), {
          nocturneHome: control.home,
          env: () => undefined,
        });
        expect(fresh.appPermissions?.list()).toContainEqual(
          expect.objectContaining({ kind: "app", pattern: "DispatchAuditApp", action: "allow" }),
        );
      } else {
        const fresh = await loadConfig(createPlatform(), {
          nocturneHome: control.home,
          env: () => undefined,
        });
        expect((await fresh.forWorkspace(control.workspace)).grants.list()).toContainEqual(
          expect.objectContaining({
            kind: remember === "project" ? "edit" : "shell",
            target:
              remember === "pattern"
                ? "git switch audit-branch"
                : expect.stringMatching(/\/operation\.txt$/),
            ...(remember === "pattern" ? { match: "pattern" } : {}),
          }),
        );
      }

      const restricted = await fixture();
      const userBefore = restricted.config.appPermissions?.list();
      const grantsBefore = await restricted.runtime.listGrants({ workspace: restricted.workspace });
      await restricted.invoke();
      expect(restricted.source.durableEvents()).toContainEqual(
        expect.objectContaining({
          type: "tool.completed",
          payload: expect.objectContaining({
            name: "session_respond_permission",
            status: "denied",
            error: expect.objectContaining({ code: "permission_denied" }),
          }),
        }),
      );
      expect(
        replaySessionView(restricted.target.durableEvents()).pendingPermission?.requestId,
      ).toBe(restricted.request.payload.requestId);
      expect(existsSync(restricted.marker)).toBe(false);
      expect(await restricted.runtime.listGrants({ workspace: restricted.workspace })).toEqual(
        grantsBefore,
      );
      const fresh = await loadConfig(createPlatform(), {
        nocturneHome: restricted.home,
        env: () => undefined,
      });
      expect(fresh.appPermissions?.list()).toEqual(userBefore);
      expect(restricted.runtime.listSessionGrants({ sessionId: restricted.target.id })).toEqual([]);
      await restricted.target.respondPermission(restricted.request.payload.requestId, {
        decision: "deny",
      });
      await restricted.targetTurn;
    },
  );
});
