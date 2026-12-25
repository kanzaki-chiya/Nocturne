/** ADR-0147 修订（2026-12-25）第 5 节：助理给已有会话换模型，正在跑就停下、换好、接着做。 */
import { cpSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeProvider, type FakeScript } from "../src/provider/index.js";
import type { ModelInfo } from "../src/provider/types.js";
import type { PermissionReply } from "../src/protocol/index.js";
import { replaySessionView } from "../src/protocol/index.js";
import type { CreateSessionOptions, RuntimeSession } from "../src/index.js";
import {
  call,
  completions,
  idle,
  openAssistant,
  required,
  scripted,
  text,
  tmp,
  until,
  userInputs,
  userTexts,
} from "./assistant-harness.js";

const opened: RuntimeSession[] = [];
afterEach(async () => {
  for (const session of opened.splice(0)) await session.close().catch(() => undefined);
});

const NEXT = "模型已换成 next/smart，接着做刚才的任务。";
const reports = (session: RuntimeSession) =>
  userInputs(session).flatMap(({ payload }) =>
    payload.sessionReport ? [payload.sessionReport] : [],
  );
const modelOf = (session: RuntimeSession) => {
  const { model, reasoningEffort } = replaySessionView(session.durableEvents()).config;
  return `${model?.provider}/${model?.model}${reasoningEffort ? `@${reasoningEffort}` : ""}`;
};
const held: FakeScript = [{ type: "text_delta", text: "做到一半" }, { type: "wait" }];

async function setup(
  options: Parameters<typeof openAssistant>[0] = {},
  session: Partial<CreateSessionOptions> = {},
) {
  const target = scripted("target");
  const queue: FakeScript[] = [];
  const base = required(new FakeProvider({ id: "next" }).models()[0]);
  const model = (name: string, more: Partial<ModelInfo> = {}): ModelInfo => ({
    ...base,
    ref: { provider: "next", model: name },
    ...more,
  });
  const next = new FakeProvider({
    id: "next",
    models: [
      model("smart", {
        capabilities: { ...base.capabilities, reasoningEffort: ["low", "high"] },
      }),
      model("gone", { unavailable: { reason: "已经下架" } }),
    ],
    handler: () => queue.shift() ?? text("接着做完了"),
  });
  const a = await openAssistant({ providers: [target.provider, next], ...options });
  const other = await a.runtime.createSession({
    model: "target/fake-1",
    cwd: a.ws,
    permissionPreset: "default",
    ...session,
  });
  opened.push(other);
  const tool = async (name: string, input: Record<string, unknown>) => {
    a.queue.push(call(name, { sessionId: other.id, ...input }), text("好"));
    await a.session.submit({ text: name });
    const done = a.session.durableEvents().findLast((e) => e.type === "tool.completed");
    if (done?.type !== "tool.completed") throw new Error("没有工具结果");
    return done.payload;
  };
  const change = (input: Record<string, unknown> = { model: "next/smart" }) =>
    tool("session_manage", { action: "set_model", ...input });
  /** 用户自己开启、停在半路的一轮 */
  const working = async (value = "长事") => {
    target.queue.push(held);
    const running = other.submit({ text: value });
    await until(() => expect(target.provider.waitState.waiting).toBe(1));
    return running;
  };
  return { ...a, target, next, nextQueue: queue, other, tool, change, working };
}

describe("换模型", { timeout: 20_000 }, () => {
  it("空闲时直接换，不开新的一轮", async () => {
    const f = await setup();
    expect((await f.change({ model: "next/smart", reasoningEffort: "high" })).output).toMatchObject(
      {
        changed: true,
        resumed: false,
        from: { model: "target/fake-1" },
        to: { model: "next/smart", reasoningEffort: "high" },
      },
    );
    expect(modelOf(f.other)).toBe("next/smart@high");
    expect(userTexts(f.other)).toEqual([]);
    await idle(f.session);
    expect(reports(f.session)).toEqual([]);
  });

  it("没有打开的会话先打开再换，换完放开", async () => {
    const f = await setup();
    await f.other.close();
    expect((await f.change()).output).toMatchObject({ changed: true, resumed: false });
    const again = await f.runtime.resumeSession(f.other.id);
    opened.push(again);
    expect(modelOf(again)).toBe("next/smart");
  });

  it("正在跑：停下、换好、在原会话接着做，做完回报一次", async () => {
    const f = await setup();
    const running = f.working();
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    expect((await f.change()).output).toMatchObject({ changed: true, resumed: true });
    expect(await running).toBe("aborted");
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(userTexts(f.other)).toEqual(["长事", NEXT]);
    expect(completions(f.other)).toEqual(["aborted", "done"]);
    expect(f.next.requests).toHaveLength(1);
    expect(reports(f.session)[0]).toMatchObject({
      kind: "final",
      targetSessionId: f.other.id,
      turnOutcome: "done",
    });
    expect(replaySessionView(f.session.durableEvents()).dispatches).toEqual([]);
  });

  it("只换档位时写档位", async () => {
    const f = await setup({}, { model: "next/smart" });
    f.nextQueue.push(held);
    void f.other.submit({ text: "长事" });
    await until(() => expect(f.next.waitState.waiting).toBe(1));
    await f.change({ reasoningEffort: "high" });
    await until(() =>
      expect(userTexts(f.other)).toEqual(["长事", "思考档位已换成 high，接着做刚才的任务。"]),
    );
    expect(modelOf(f.other)).toBe("next/smart@high");
  });

  it("排队的消息排在后面、不暂停；期间别的客户端发来的也抢不到前面", async () => {
    const f = await setup();
    void f.working();
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.other.enqueueInput("queue", { text: "第二件" });
    await f.other.enqueueInput("steer", { text: "第三件" });
    const refused: unknown[] = [];
    const sent: Promise<unknown>[] = [];
    f.other.subscribe((e) => {
      if (e.type !== "turn.completed" || e.payload.reason !== "aborted") return;
      sent.push(f.other.submit({ text: "抢跑" }).catch((error: unknown) => refused.push(error)));
      sent.push(f.other.enqueueInput("queue", { text: "第四件" }));
    });
    await f.change();
    await Promise.all(sent);
    expect(refused).toMatchObject([{ code: "session_busy" }]);
    await until(() =>
      expect(userTexts(f.other)).toEqual(["长事", NEXT, "第二件", "第三件", "第四件"]),
    );
    await idle(f.other);
    expect(userInputs(f.other).some((e) => e.payload.steer)).toBe(false);
    expect(f.other.pendingInputs()).toEqual({ items: [], paused: false });
  });

  it("原来已经暂停的消息仍然暂停", async () => {
    const f = await setup();
    void f.working("先停下的");
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.other.enqueueInput("queue", { text: "暂停着的" });
    f.other.interrupt();
    await idle(f.other);
    expect(f.other.pendingInputs().paused).toBe(true);
    await f.change();
    await idle(f.session);
    expect(modelOf(f.other)).toBe("next/smart");
    expect(f.other.pendingInputs()).toMatchObject({
      paused: true,
      items: [{ text: "暂停着的", paused: true }],
    });
    expect(userTexts(f.other)).toEqual(["先停下的"]);
  });

  it("停在确认上：原来的确认作废，接着做时重新提出", async () => {
    const f = await setup();
    f.target.queue.push(call("shell", { command: "echo hi" }));
    f.nextQueue.push(call("shell", { command: "echo hi" }));
    const asked = () =>
      f.other
        .durableEvents()
        .flatMap((e) => (e.type === "permission.requested" ? [e.payload.requestId] : []));
    void f.other.submit({ text: "跑" });
    await until(() => expect(asked()).toHaveLength(1));
    await f.change();
    await until(() => expect(asked()).toHaveLength(2));
    await expect(
      f.other.respondPermission(required(asked()[0]), { decision: "allow" }),
    ).rejects.toMatchObject({ code: "unknown_request" });
    await f.other.respondPermission(required(asked()[1]), { decision: "deny" });
    await until(() => expect(reports(f.session).at(-1)?.kind).toBe("final"));
  });

  it("正在压缩时等压缩结束再换，不写接着做的消息", async () => {
    const f = await setup();
    await f.other.submit({ text: "零" });
    const step = Promise.withResolvers<FakeScript>();
    f.target.queue.push(() => step.promise);
    const compacting = f.other.compact().catch(() => undefined);
    await until(() => expect(f.target.provider.requests).toHaveLength(2));
    const changed = f.change();
    await until(() => expect(f.queue).toHaveLength(1));
    expect(modelOf(f.other)).toBe("target/fake-1");
    step.resolve(text("摘要"));
    await compacting;
    expect((await changed).output).toMatchObject({ changed: true, resumed: false });
    expect(modelOf(f.other)).toBe("next/smart");
    expect(userTexts(f.other)).toEqual(["零"]);
  });

  it.each([
    ["模型不存在", { model: "next/none" }, "invalid_model"],
    ["模型不可用", { model: "next/gone" }, "invalid_model"],
    ["档位不适用", { model: "next/smart", reasoningEffort: "max" }, "invalid_command"],
    ["没有这个档位", { reasoningEffort: "ultra" }, "invalid_command"],
  ])("%s：直接报错，正在进行的一轮照常", async (_, input, code) => {
    const f = await setup();
    f.target.queue.push([{ type: "wait", ms: 800 }, ...text("照常做完")]);
    const running = f.other.submit({ text: "长事" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    expect((await f.change(input)).error?.code).toBe(code);
    expect(await running).toBe("done");
    expect(modelOf(f.other)).toBe("target/fake-1");
    expect(userTexts(f.other)).toEqual(["长事"]);
  });

  it("与现在相同时什么都不做", async () => {
    const f = await setup();
    f.target.queue.push([{ type: "wait", ms: 500 }, ...text("照常做完")]);
    const running = f.other.submit({ text: "长事" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    expect((await f.change({ model: "target/fake-1" })).output).toMatchObject({ changed: false });
    expect(await running).toBe("done");
  });

  it("停下之后没换成：错误里写明，原来的派发补报中断，排队的消息暂停", async () => {
    const f = await setup();
    f.target.queue.push(held);
    await f.tool("session_send", { prompt: "长事" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.other.enqueueInput("queue", { text: "后面的" });
    const internal = (
      f.other as unknown as Record<symbol, { emit: (...args: unknown[]) => Promise<unknown> }>
    )[Symbol.for("nocturne.core.internalSession")];
    const emit = required(internal).emit.bind(internal);
    const spy = vi.spyOn(required(internal), "emit").mockImplementation((...args) => {
      const [type, payload] = args as [string, { model?: unknown }];
      return type === "session.config_changed" && payload.model
        ? Promise.reject(new Error("写不进去"))
        : emit(...args);
    });
    const { status, error } = await f.change();
    spy.mockRestore();
    expect(status).toBe("error");
    expect(error?.message).toContain("当前这一轮已经停下，模型没有换：写不进去");
    expect(modelOf(f.other)).toBe("target/fake-1");
    await until(() => expect(reports(f.session)).toHaveLength(1));
    expect(reports(f.session)[0]).toMatchObject({ kind: "final", turnOutcome: "aborted" });
    expect(f.other.pendingInputs()).toMatchObject({ paused: true, items: [{ text: "后面的" }] });
    await idle(f.other);
  });

  it("原来就是助理派发的一轮：沿用原来的派发，不报已中断", async () => {
    const f = await setup();
    f.target.queue.push(held);
    await f.tool("session_send", { prompt: "长事" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.change();
    await until(() => expect(reports(f.session)).toHaveLength(1));
    await idle(f.session);
    const dispatched = f.session.durableEvents().filter((e) => e.type === "session.dispatched");
    expect(dispatched).toHaveLength(1);
    expect(reports(f.session)).toMatchObject([{ kind: "final", turnOutcome: "done" }]);
    expect(userTexts(f.other)).toEqual(["长事", NEXT]);
  });

  it("盯着的会话换模型：不报已中断，接着做的一轮做完只报一次", async () => {
    const f = await setup();
    void f.working();
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.tool("session_manage", { action: "watch" });
    await f.change();
    await until(() => expect(replaySessionView(f.session.durableEvents()).dispatches).toEqual([]));
    await idle(f.session);
    expect(reports(f.session)).toMatchObject([{ kind: "final", turnOutcome: "done" }]);
  });

  it("别的会话派发的一轮照常收到中断回报", async () => {
    const f = await setup();
    const from = await f.runtime.createSession({
      model: "fake/fake-1",
      cwd: f.ws,
      permissionPreset: "bypass",
    });
    opened.push(from);
    f.target.queue.push(held);
    f.queue.push(call("session_send", { sessionId: f.other.id, prompt: "长事" }), text("派了"));
    await from.submit({ text: "派活" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    await f.change();
    await until(() => expect(reports(from)).toMatchObject([{ turnOutcome: "aborted" }]));
    await until(() => expect(reports(f.session)).toMatchObject([{ turnOutcome: "done" }]));
  });

  it("目标有进行中的目标模式：换模型不停止目标", async () => {
    const f = await setup();
    f.target.queue.push(held);
    void f.other.submit({ text: "全部修好", workMode: "goal" });
    await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
    f.nextQueue.push(held);
    await f.change();
    await until(() => expect(f.next.waitState.waiting).toBe(1));
    expect(replaySessionView(f.other.durableEvents()).goal?.status).toBe("active");
    f.other.interrupt();
    await idle(f.other);
    expect(replaySessionView(f.other.durableEvents()).goal?.status).toBe("stopped");
  });

  describe("同一轮带着两个派活时换模型", () => {
    type Fixture = Awaited<ReturnType<typeof setup>>;
    /** 第二件并进第一件正在跑的一轮，停在半路 */
    async function twoDispatches(f: Fixture) {
      const step = Promise.withResolvers<FakeScript>();
      f.target.queue.push(() => step.promise, held);
      await f.tool("session_send", { prompt: "第一件" });
      await until(() => expect(f.target.provider.requests).toHaveLength(1));
      await f.tool("session_send", { prompt: "第二件" });
      await f.other.updateInput(required(f.other.pendingInputs().items[0]).id, { mode: "steer" });
      step.resolve(call("read", { path: "missing.txt" }));
      await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
      const inputs = userInputs(f.other);
      expect(inputs).toHaveLength(2);
      expect(new Set(inputs.map((e) => e.turnId)).size).toBe(1);
    }
    /** 每个派活恰好一份最终回报，活动里不留 */
    async function settled(session: RuntimeSession, turnOutcome: string) {
      const ids = session
        .durableEvents()
        .flatMap((e) => (e.type === "session.dispatched" ? [e.payload.dispatchId] : []));
      expect(ids).toHaveLength(2);
      await until(() => expect(replaySessionView(session.durableEvents()).dispatches).toEqual([]));
      await idle(session);
      const got = reports(session).map((r) => [r.dispatchId, r.kind, r.turnOutcome]);
      expect(got.toSorted()).toEqual(ids.map((id) => [id, "final", turnOutcome]).toSorted());
    }
    /** 复制一份此刻的日志重新打开，等于进程在这一刻消失 */
    async function crashed(f: Fixture) {
      const home = tmp("nct-ah-crash-");
      cpSync(f.home, home, { recursive: true });
      for (const name of readdirSync(home, { recursive: true, encoding: "utf8" }))
        if (name.endsWith(".lock")) rmSync(path.join(home, name));
      return openAssistant({ home, ws: f.ws, providers: [scripted("target").provider] });
    }

    it("正常完成：都收尾，重开后不再回报", async () => {
      const f = await setup();
      await twoDispatches(f);
      await f.change();
      await settled(f.session, "done");
      expect(userTexts(f.other)).toEqual(["第一件", "第二件", NEXT]);
      await settled((await crashed(f)).session, "done");
    });

    it("都收尾后放开目标会话", async () => {
      const f = await setup();
      await twoDispatches(f);
      const locks = () =>
        readdirSync(f.home, { recursive: true, encoding: "utf8" }).filter(
          (name) => name.includes(f.other.id) && name.endsWith(".lock"),
        );
      // 客户端关掉它，但还有没结束的派活，要等做完才真正关闭
      await f.other.close();
      expect(locks()).not.toEqual([]);
      await f.change();
      await settled(f.session, "done");
      await until(() => expect(locks()).toEqual([]));
    });

    it("换好后出错", async () => {
      const f = await setup();
      await twoDispatches(f);
      f.nextQueue.push([{ type: "throw", error: new Error("接着做时出错") }]);
      await f.change();
      await settled(f.session, "error");
    });

    it.each(["用户中断", "助理停掉"])("换好后%s", async (way) => {
      const f = await setup();
      await twoDispatches(f);
      f.nextQueue.push(held);
      await f.change();
      await until(() => expect(f.next.waitState.waiting).toBe(1));
      expect(reports(f.session)).toEqual([]);
      if (way === "用户中断") f.other.interrupt();
      else await f.tool("session_interrupt", {});
      await settled(f.session, "aborted");
    });

    it("换好后再换一次", async () => {
      const f = await setup();
      await twoDispatches(f);
      f.nextQueue.push(held);
      await f.change();
      await until(() => expect(f.next.waitState.waiting).toBe(1));
      await f.change({ model: "target/fake-1" });
      await settled(f.session, "done");
      expect(modelOf(f.other)).toBe("target/fake-1");
    });

    it("没能接着做：都按中断回报", async () => {
      const f = await setup();
      await twoDispatches(f);
      const internal = required(
        (f.other as unknown as Record<symbol, { emit: (...args: unknown[]) => Promise<unknown> }>)[
          Symbol.for("nocturne.core.internalSession")
        ],
      );
      const emit = internal.emit.bind(internal);
      const spy = vi.spyOn(internal, "emit").mockImplementation((...args) => {
        const [type, payload] = args as [string, { model?: unknown }];
        return type === "session.config_changed" && payload.model
          ? Promise.reject(new Error("写不进去"))
          : emit(...args);
      });
      expect((await f.change()).status).toBe("error");
      spy.mockRestore();
      await settled(f.session, "aborted");
    });

    it("接着做到一半时进程消失：重开后都按中断回报", async () => {
      const f = await setup();
      await twoDispatches(f);
      f.nextQueue.push(held);
      await f.change();
      await until(() => expect(f.next.waitState.waiting).toBe(1));
      await settled((await crashed(f)).session, "aborted");
    });

    it("已经做完、助理还没收到回报时进程消失：重开后都按做完回报", async () => {
      const f = await setup();
      await twoDispatches(f);
      // 助理这一轮不结束，回报一直等着
      f.queue.push(
        call("session_manage", {
          action: "set_model",
          sessionId: f.other.id,
          model: "next/smart",
        }),
        held,
      );
      void f.session.submit({ text: "换模型" });
      await until(() => expect(userTexts(f.other)).toContain(NEXT));
      await idle(f.other);
      expect(reports(f.session)).toEqual([]);
      await settled((await crashed(f)).session, "done");
    });
  });

  describe("权限", () => {
    const answering = (session: RuntimeSession, reply: PermissionReply) => {
      const cards: { detail: string; options: readonly string[] }[] = [];
      session.subscribe((e) => {
        if (e.type !== "permission.requested") return;
        cards.push({
          detail: e.payload.subjects.map((s) => `${s.target}\n${s.detail ?? ""}`).join(),
          options: e.payload.options ?? [],
        });
        void session.respondPermission(e.payload.requestId, reply);
      });
      return cards;
    };

    it("read-only 拒绝，bypass 放行", async () => {
      const f = await setup({ assistant: { permissionPreset: "read-only" } });
      expect((await f.change()).status).toBe("denied");
      expect(modelOf(f.other)).toBe("target/fake-1");
    });

    it("default 询问，卡片写明会话、前后的模型和会停下；拒绝时不动", async () => {
      const f = await setup({
        assistant: { permissionPreset: "default", alwaysAllow: { send: true } },
      });
      const cards = answering(f.session, { decision: "deny" });
      f.target.queue.push([{ type: "wait", ms: 800 }, ...text("照常做完")]);
      const running = f.other.submit({ text: "长事" });
      await until(() => expect(f.target.provider.waitState.waiting).toBe(1));
      await f.change({ model: "next/smart", reasoningEffort: "high" });
      expect(cards).toHaveLength(1);
      expect(cards[0]?.options).toEqual(["allow_once", "deny"]);
      for (const part of [
        `model:${f.other.id}`,
        "长事",
        "模型：target/fake-1 → next/smart",
        "思考档位：未设置 → high",
        "会停下当前这一轮",
      ])
        expect(cards[0]?.detail).toContain(part);
      expect(await running).toBe("done");
      expect(modelOf(f.other)).toBe("target/fake-1");
    });

    it("目标权限更高时每次由用户确认", async () => {
      const f = await setup(
        { assistant: { permissionPreset: "smart" } },
        { permissionPreset: "bypass" },
      );
      const cards = answering(f.session, { decision: "allow" });
      await f.change();
      await f.change({ model: "target/fake-1" });
      expect(cards).toHaveLength(2);
      expect(modelOf(f.other)).toBe("target/fake-1");
    });

    it("助理段不能作为目标", async () => {
      const f = await setup();
      f.queue.push(
        call("session_manage", {
          action: "set_model",
          sessionId: f.session.id,
          model: "next/smart",
        }),
        text("好"),
      );
      await f.session.submit({ text: "换自己" });
      const done = f.session.durableEvents().findLast((e) => e.type === "tool.completed");
      expect(done?.type === "tool.completed" && done.payload.status).toBe("error");
      expect(modelOf(f.session)).toBe("fake/fake-1");
    });
  });
});
