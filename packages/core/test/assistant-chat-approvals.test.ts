/** ADR-0147 第二期第 4 至 6 节：权限、确认卡片、提问、/stop、简报和提醒，以及凭据不外泄。 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QQ, WX } from "./chat-platforms.js";
import {
  ASSISTANT,
  call,
  cleanupChat,
  deliveries,
  idle,
  openChat,
  pairing,
  phone,
  readState,
  reopen,
  required,
  settle,
  stateFile,
  stored,
  text,
  until,
  users,
  type Chat,
} from "./assistant-chat-harness.js";
import type { SubagentPendingPermission } from "../src/protocol/index.js";
import type { FakeScript } from "../src/provider/index.js";
import type { ToolDefinition } from "../src/tools/index.js";

afterEach(cleanupChat);

const BOTH = ["weixin", "qq"] as const;
/** 每次都要确认的操作 */
const change = (instructions: string) => call("assistant_settings", { instructions });
const settingsOf = async (chat: Chat) => (await chat.runtime.getAssistant())?.instructions;
const results = (chat: Chat) =>
  chat.session.durableEvents().flatMap((e) => (e.type === "tool.completed" ? [e.payload] : []));
/** 等工具做完再读设置。Windows 上边写边读同一个文件，会让写入失败。 */
const finished = (chat: Chat, count: number) =>
  until(() => {
    expect(results(chat)).toHaveLength(count);
  });

/** 只产生 `app` 主体的软件工具 */
const launcher = (launched: string[]): ToolDefinition => ({
  name: "mcp__app__launch",
  description: "launch app",
  inputSchema: { type: "object", properties: { name: { type: "string" } } },
  traits: { mutates: true, concurrencySafe: true, timeoutMs: 10_000 },
  permissionSubjects: (input) => {
    const name = String((input as { name?: unknown }).name);
    return [{ kind: "app", target: name, app: { name } }];
  },
  resolveSubject: async (request) => request,
  async execute(input) {
    launched.push(String((input as { name?: unknown }).name));
    return { status: "ok", modelContent: "launched" };
  },
});

/** 只产生 `site` 主体的网页工具 */
const opener = (visited: string[]): ToolDefinition => ({
  name: "mcp__app__open",
  description: "open page",
  inputSchema: { type: "object", properties: { host: { type: "string" } } },
  traits: { mutates: true, concurrencySafe: true, timeoutMs: 10_000 },
  permissionSubjects: (input) => [
    { kind: "site", target: String((input as { host?: unknown }).host) },
  ],
  async execute(input) {
    visited.push(String((input as { host?: unknown }).host));
    return { status: "ok", modelContent: "opened" };
  },
});

describe("权限与手机端提交相同", () => {
  const operations = {
    写记忆: () =>
      call("memory_write", {
        scope: "global",
        name: "note",
        description: "d",
        content: "c",
        type: "user",
      }),
    建提醒: () =>
      call("schedule", {
        action: "create",
        name: "喝水",
        prompt: "喝水",
        schedule: { type: "daily", time: "08:00" },
      }),
    整理会话: () => call("session_manage", { action: "rename", sessionId: "missing", title: "x" }),
    改助理设置: () => change("Reply briefly."),
    开会话: (ws: string) =>
      call("session_start", { cwd: ws, prompt: "整理记录", permissionPreset: "default" }),
    运行命令: () => call("shell", { command: "node -e 0" }),
  };
  const cases = (["default", "bypass"] as const).flatMap((permissionPreset) =>
    [true, false].map((always) => ({ permissionPreset, always })),
  );
  it.each(cases)("预设 $permissionPreset，始终允许 $always", { timeout: 30_000 }, async (setup) => {
    const observe = async (from: "聊天" | "手机端") => {
      const chat = await openChat({
        connected: ["weixin"],
        trusted: true,
        assistant: {
          permissionPreset: setup.permissionPreset,
          alwaysAllow: { start: setup.always, send: setup.always },
        },
      });
      const { session, queue, provider, ws } = chat;
      const seen: unknown[] = [];
      const asked: unknown[] = [];
      session.subscribe((event) => {
        if (event.type !== "permission.requested") return;
        const { options, subjects } = event.payload;
        asked.push({
          options,
          subjects: subjects.map(({ kind, target }) => [kind, target.replaceAll(ws, "<ws>")]),
        });
        // 让卡片先发出去，两边走同样的顺序
        void session.respondPermission(event.payload.requestId, { decision: "deny" });
      });
      for (const [name, operation] of Object.entries(operations)) {
        asked.length = 0;
        const turns = users(session).length;
        const before = provider.requests.length;
        queue.push(operation(ws), text("好"));
        if (from === "聊天") chat.weixin.say(name);
        else await session.submit({ text: name });
        await until(() => {
          expect(users(session).length).toBeGreaterThan(turns);
          expect(session.isIdle()).toBe(true);
          expect(queue).toHaveLength(0);
        }, 10_000);
        seen.push({
          name,
          tools: provider.requests[before]?.tools.map((tool) => tool.name),
          asked: [...asked],
          result: results(chat).at(-1)?.status,
        });
        // 派发出去的会话会送回报，等它结束再做下一项
        await until(() => {
          expect(session.isIdle() && session.pendingInputs().items.length === 0).toBe(true);
        });
        if (name === "开会话" && asked.length === 0)
          await until(() => {
            expect(users(session).some((e) => e.payload.sessionReport)).toBe(true);
            expect(session.isIdle()).toBe(true);
          });
      }
      return seen;
    };
    const chat = await observe("聊天");
    expect(chat).toEqual(await observe("手机端"));
    expect(chat).toHaveLength(6);
    const by = (name: string) =>
      (chat as { name: string; asked: unknown[] }[]).find((item) => item.name === name)?.asked;
    expect(by("改助理设置")).toHaveLength(1);
    expect(by("开会话")).toHaveLength(setup.always || setup.permissionPreset === "bypass" ? 0 : 1);
  });
});

describe.each(BOTH)("%s 确认卡片", (platform) => {
  it("拒绝后不执行；一次只发一张，答完再发下一张", async () => {
    const chat = await openChat({ connected: [platform] });
    const me = phone(chat, platform);
    chat.queue.push(change("第一次"), change("第二次"), text("改好了"));
    me.say("改两次");
    await me.asked("第一次");
    me.decide(false);
    await me.asked("第二次");
    expect(await settingsOf(chat)).toBe("");
    me.decide(true);
    await me.replied("改好了");
    expect(await settingsOf(chat)).toBe("第二次");
    expect(results(chat).map((r) => r.status)).toEqual(["denied", "ok"]);
  });

  it("电脑上答过的卡片，聊天里再答不生效，也不会答到下一张", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    const requests: string[] = [];
    session.subscribe((event) => {
      if (event.type === "permission.requested") requests.push(event.payload.requestId);
    });
    queue.push(change("第一次"), change("第二次"), text("改好了"));
    const sentAt = Date.now();
    me.say("改两次");
    await me.asked("第一次");
    const old = me.fake.sent.at(-1)?.body;
    await session.respondPermission(requests[0] ?? "", { decision: "deny" });
    await me.asked("第二次");
    // 上一张卡片的按钮；或者在第二张发出之前就写好的编号
    if (platform === "qq") chat.qq.click("允许", { card: old });
    else me.say("1", { sentAt: sentAt - 5000 });
    await settle();
    expect(await settingsOf(chat)).toBe("");
    expect(requests).toHaveLength(2);
    me.decide(true);
    await finished(chat, 2);
    expect(await settingsOf(chat)).toBe("第二次");
  });

  it("电脑和聊天同时答，只有一个生效", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    queue.push(change("改了"), text("结束"));
    me.say("改一下");
    await me.asked("改了");
    me.decide(true);
    await session.respondPermission(request, { decision: "deny" }).catch(() => undefined);
    await me.replied("结束");
    const resolved = session.durableEvents().filter((e) => e.type === "permission.resolved");
    expect(resolved).toHaveLength(1);
    expect(results(chat)).toHaveLength(1);
    expect(await settingsOf(chat)).toBe(
      resolved[0]?.type === "permission.resolved" && resolved[0].payload.action === "allow"
        ? "改了"
        : "",
    );
  });

  it("命令里的换行、不可见字符和标记语法原样显示出来", async () => {
    const chat = await openChat({ connected: [platform], trusted: true });
    const me = phone(chat, platform);
    chat.queue.push(
      call("shell", { command: "echo safe\u202e\u200b\nrm -rf **x** <@everyone> \`y\`" }),
      text("没执行"),
    );
    me.say("跑");
    await me.asked("执行命令");
    const card = me.fake.sent.at(-1)?.text ?? "";
    expect(card).toContain("echo safe⟨U+202E⟩⟨U+200B⟩↵\nrm -rf **x** ");
    expect(card).toContain("`y`");
    if (platform === "qq") {
      expect(card).not.toContain("<@");
      expect(card).toMatch(/```\n[^]*\n```/);
      // 指定用户时本人点击也会显示无权限
      expect(JSON.stringify(me.fake.sent.at(-1)?.body.keyboard)).toContain(
        '"permission":{"type":2}',
      );
    } else expect(card).toContain("<@everyone>");
    me.decide(false);
    await me.replied("没执行");
  });

  it("内容太长时只提示，电脑上仍可处理", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    queue.push(change("长".repeat(6000)), text("改好了"));
    me.say("改");
    await me.replied("需要确认，内容太长，请在电脑或手机上处理");
    // 没有看到内容，直接在电脑上确认。
    expect(await settingsOf(chat)).toBe("");
    await session.respondPermission(request, { decision: "allow" });
    await me.replied("改好了");
  });

  it("操作软件也能在聊天里允许，同一轮里同一个软件不再问，换软件和下一轮会问", async () => {
    const launched: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [launcher(launched)] });
    const { queue } = chat;
    const me = phone(chat, platform);
    const launch = (name: string) => call("mcp__app__launch", { name });
    const cards = () => me.texts().filter((t) => t.includes("操作软件"));
    queue.push(launch("甲"), launch("甲"), launch("乙"), text("都好了"));
    me.say("打开软件");
    await me.asked("甲");
    me.decide(true);
    await me.asked("乙");
    expect(launched).toEqual(["甲", "甲"]);
    me.decide(false);
    await me.replied("都好了");
    expect(launched).toEqual(["甲", "甲"]);
    expect(cards()).toHaveLength(2);
    queue.push(launch("甲"), text("又好了"));
    me.say("再打开");
    await until(() => {
      expect(cards()).toHaveLength(3);
    });
    me.decide(true);
    await me.replied("又好了");
    expect(launched).toEqual(["甲", "甲", "甲"]);
  });

  it("操作网页写明主机名，同一轮里同一个网站不再问，换网站和下一轮会问", async () => {
    const visited: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [opener(visited)] });
    const { queue } = chat;
    const me = phone(chat, platform);
    const open = (host: string) => call("mcp__app__open", { host });
    const cards = () => me.texts().filter((t) => t.includes("操作网页"));
    queue.push(open("a.example"), open("a.example"), open("b.example"), text("都好了"));
    me.say("打开网页");
    await me.asked("a.example");
    me.decide(true);
    await me.asked("b.example");
    expect(visited).toEqual(["a.example", "a.example"]);
    me.decide(false);
    await me.replied("都好了");
    expect(visited).toEqual(["a.example", "a.example"]);
    expect(cards()).toHaveLength(2);
    queue.push(open("a.example"), text("又好了"));
    me.say("再打开");
    await until(() => {
      expect(cards()).toHaveLength(3);
    });
    me.decide(true);
    await me.replied("又好了");
    expect(visited).toEqual(["a.example", "a.example", "a.example"]);
  });

  it("Core 不接受聊天里的答复时，卡片不算答完，改提示到电脑或手机上处理", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    const respond = session.respondPermission.bind(session);
    let refused = 0;
    session.respondPermission = async (id, reply) => {
      if (reply.remember === undefined && refused === 0) {
        refused += 1;
        throw Object.assign(new Error("权限回复与待确认请求不匹配"), { code: "invalid_reply" });
      }
      return respond(id, reply);
    };
    queue.push(change("改了"), text("改好了"));
    me.say("改");
    await me.asked("改了");
    me.decide(true);
    await me.replied("需要确认，请在电脑或手机上处理");
    expect(refused).toBe(1);
    expect(await settingsOf(chat)).toBe("");
    expect(session.isIdle()).toBe(false);
    await respond(request, { decision: "allow" });
    await me.replied("改好了");
    expect(await settingsOf(chat)).toBe("改了");
  });

  it("卡片没有送达时，编号按普通消息收回操作，不能放行", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    // QQ 不接受按钮时会改发一次文字
    me.fake.sendFaults.push(
      ...Array.from({ length: platform === "qq" ? 2 : 1 }, () => ({ ret: 1, code: 40054004 })),
    );
    queue.push(change("改了"), text("改好了"));
    me.say("改");
    await until(() => {
      expect(me.fake.attempts).toHaveLength(platform === "qq" ? 2 : 1);
    });
    me.say("1");
    await finished(chat, 1);
    expect(results(chat)[0]?.status).toBe("cancelled");
    expect(await settingsOf(chat)).toBe("");
    await expect(session.respondPermission(request, { decision: "allow" })).rejects.toMatchObject({
      code: "unknown_request",
    });
    await me.replied("改好了");
  });

  it("有待答卡片时回复编号立即生效，不和前后的消息合并", async () => {
    const chat = await openChat({ connected: [platform], timing: { textMs: 1000 } });
    const { queue, session } = chat;
    const me = phone(chat, platform);
    if (platform === "qq") {
      // 平台不接受按钮，退回编号
      chat.qq.sendFaults.push({ status: 400, body: { code: 40034011 } });
    }
    queue.push(change("改了"), text("改好了"));
    me.say("改");
    await until(() => {
      expect(me.texts().at(-1)).toMatch(/1 允许\n2 拒绝$/);
    });
    me.say("顺便说一句");
    me.say("1");
    await finished(chat, 1);
    // 前一句还在等着合并，答复已经生效
    expect(users(session)).toHaveLength(1);
    expect(stored(chat, platform)?.inbox).toHaveLength(1);
    me.say("再说一句");
    await until(() => {
      expect(users(session)).toHaveLength(2);
    });
    expect(users(session)[1]?.payload.content).toEqual([
      { type: "text", text: "顺便说一句\n再说一句" },
    ]);
  });
});

it("引用着别的消息说 1，不当作对卡片的回答", async () => {
  const chat = await openChat({ connected: ["weixin"] });
  const me = phone(chat, "weixin");
  chat.queue.push(change("改了"), text("改好了"));
  const first = me.say("改");
  await me.asked("改了");
  me.say("1", { quote: { id: first } });
  await settle();
  expect(await settingsOf(chat)).toBe("");
  me.say("1", { quote: { id: String(chat.weixin.sent[0]?.body.id) } });
  await finished(chat, 1);
  expect(results(chat)[0]?.status).toBe("cancelled");
  expect(await settingsOf(chat)).toBe("");
});

describe.each(BOTH)("%s 只提示到别处处理的确认", (platform) => {
  /** 内容太长，聊天里答不了 */
  const NOTICE = "需要确认，内容太长，请在电脑或手机上处理";
  const REFUSED = "需要确认，请在电脑或手机上处理";
  const LONG = "甲".repeat(6000);
  const notices = (me: ReturnType<typeof phone>) => me.texts().filter((t) => t === NOTICE);

  it("子代理的待确认清单增减时，剩下的项不再提示", { timeout: 30_000 }, async () => {
    const launched: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [launcher(launched)] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    // 聊天订阅的是同一个会话；这里截下它的监听，推入 Core 会发的待确认清单
    const listeners: ((event: Parameters<Parameters<typeof session.subscribe>[0]>[0]) => void)[] =
      [];
    const subscribe = session.subscribe.bind(session);
    session.subscribe = (listener) => {
      listeners.push(listener);
      return subscribe(listener);
    };
    let pending: SubagentPendingPermission[] = [];
    let template: Parameters<Parameters<typeof session.subscribe>[0]>[0] | undefined;
    subscribe((event) => {
      if (event.type === "subagent.permissions") {
        pending = event.payload.pending;
        template = event;
      }
    });
    queue.push(
      call("task", { task: "打开甲" }),
      call("mcp__app__launch", { name: LONG }),
      call("finish", { result: "ok" }),
      text("都好了"),
    );
    me.say("开软件");
    await me.asked("启动子代理");
    me.decide(true);
    await until(() => {
      expect(pending).toHaveLength(1);
    });
    await me.replied(NOTICE);
    // 重新订阅，让聊天这一侧拿到可用的监听
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, platform === "qq" ? "weixin" : "qq").ends({ state: "connected" });
    await settle();
    const [a] = pending;
    const b: SubagentPendingPermission = {
      ...required(a),
      requestId: `${required(a).requestId}-b`,
      order: required(a).order + 1,
    };
    const push = (list: SubagentPendingPermission[]) => {
      const event = { ...required(template), payload: { pending: list } };
      for (const listener of listeners) listener(event as never);
    };
    // 多一项 B：清单带着全部待确认项，A 不再提示，只提示 B
    push([required(a), b]);
    await settle();
    expect(notices(me)).toHaveLength(2);
    // B 结束：清单只剩 A，A 不再提示
    push([required(a)]);
    await settle();
    expect(notices(me)).toHaveLength(2);
    // 在电脑上答 A，流程照常结束
    await session.respondSubagentPermission(required(a).childSessionId, required(a).requestId, {
      decision: "allow",
    });
    await me.replied("都好了");
    expect(launched).toEqual([LONG]);
    expect(notices(me)).toHaveLength(2);
  });

  it("子代理的确认：重新订阅补发待确认清单时只提示一次", { timeout: 30_000 }, async () => {
    const launched: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [launcher(launched)] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let pending: SubagentPendingPermission[] = [];
    session.subscribe((event) => {
      if (event.type === "subagent.permissions") pending = event.payload.pending;
    });
    queue.push(
      call("task", { task: "打开甲" }),
      call("mcp__app__launch", { name: LONG }),
      call("finish", { result: "ok" }),
      text("都好了"),
    );
    me.say("开软件");
    await me.asked("启动子代理");
    me.decide(true);
    await until(() => {
      expect(pending).toHaveLength(1);
    });
    await me.replied(NOTICE);
    // 另一个平台扫码：重新订阅，Core 补发当前的待确认清单
    const other = platform === "qq" ? "weixin" : "qq";
    for (let round = 0; round < 2; round += 1) {
      chat.weixin.qr.push(chat.weixin.confirmed());
      await pairing(chat.runtime, other).ends({ state: "connected" });
      await settle();
    }
    expect(notices(me)).toHaveLength(1);
    const [only] = pending;
    await session.respondSubagentPermission(
      required(only).childSessionId,
      required(only).requestId,
      { decision: "allow" },
    );
    await me.replied("都好了");
    expect(launched).toEqual([LONG]);
    expect(notices(me)).toHaveLength(1);
  });

  it("另一个平台扫码重新订阅时，还在等的确认不再提示", { timeout: 30_000 }, async () => {
    const launched: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [launcher(launched)] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    queue.push(call("mcp__app__launch", { name: LONG }), text("打开了"));
    me.say("打开");
    await me.replied(NOTICE);
    const other = platform === "qq" ? "weixin" : "qq";
    for (let round = 0; round < 2; round += 1) {
      chat.weixin.qr.push(chat.weixin.confirmed());
      await pairing(chat.runtime, other).ends({ state: "connected" });
      await settle();
    }
    expect(notices(me)).toHaveLength(1);
    await session.respondPermission(request, { decision: "allow" });
    await me.replied("打开了");
    expect(launched).toEqual([LONG]);
    expect(notices(me)).toHaveLength(1);
  });

  it("断网没发出的提示，恢复后补发一次", async () => {
    const launched: string[] = [];
    const chat = await openChat({ connected: [platform], mcpTools: [launcher(launched)] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    const hold = Promise.withResolvers<FakeScript>();
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    queue.push(() => hold.promise, text("打开了"));
    me.say("打开");
    await until(() => {
      expect(session.isIdle()).toBe(false);
    });
    await settle();
    await me.fake.stop();
    hold.resolve(call("mcp__app__launch", { name: LONG }));
    await until(() => {
      expect(request).not.toBe("");
    });
    await settle(300);
    expect(notices(me)).toHaveLength(0);
    await me.fake.start();
    await until(() => {
      expect(notices(me)).toHaveLength(1);
    });
    await settle(400);
    expect(notices(me)).toHaveLength(1);
    await session.respondPermission(request, { decision: "allow" });
    await me.replied("打开了");
    expect(notices(me)).toHaveLength(1);
  });

  it("内容过长的确认，重新订阅时不再提示", { timeout: 30_000 }, async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    queue.push(change("长".repeat(6000)), text("都好了"));
    me.say("改");
    await me.replied(NOTICE);
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, platform === "qq" ? "weixin" : "qq").ends({ state: "connected" });
    await settle();
    expect(notices(me)).toHaveLength(1);
    await session.respondPermission(request, { decision: "allow" });
    await me.replied("都好了");
    expect(me.texts()).toEqual([NOTICE, "都好了"]);
  });

  it("被 Core 拒收后改发的提示，重新订阅时不再提示", { timeout: 30_000 }, async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue } = chat;
    const me = phone(chat, platform);
    let request = "";
    session.subscribe((event) => {
      if (event.type === "permission.requested") request = event.payload.requestId;
    });
    const respond = session.respondPermission.bind(session);
    session.respondPermission = async (id, reply) => {
      if (
        reply.remember === undefined &&
        reply.decision === "allow" &&
        id === request &&
        !refused
      ) {
        refused = true;
        throw Object.assign(new Error("权限回复与待确认请求不匹配"), { code: "invalid_reply" });
      }
      return respond(id, reply);
    };
    let refused = false;
    queue.push(change("改了"), text("改好了"));
    me.say("改");
    await me.asked("改了");
    me.decide(true);
    await me.replied(REFUSED);
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, platform === "qq" ? "weixin" : "qq").ends({ state: "connected" });
    await settle();
    expect(me.texts().filter((t) => t === REFUSED)).toHaveLength(1);
    expect(me.texts().filter((t) => t.includes("附加指令"))).toHaveLength(1);
    await respond(request, { decision: "allow" });
    await me.replied("改好了");
    expect(me.texts().filter((t) => t === REFUSED)).toHaveLength(1);
  });

  it("重新订阅补发时，能答的卡片和已经答过的都不重发", { timeout: 30_000 }, async () => {
    const chat = await openChat({ connected: [platform] });
    const me = phone(chat, platform);
    chat.queue.push(change("第一次"), change("第二次"), text("改好了"));
    me.say("改两次");
    await me.asked("第一次");
    me.decide(true);
    await me.asked("第二次");
    const cards = () => me.texts().filter((t) => t.includes("附加指令"));
    expect(cards()).toHaveLength(2);
    const other = platform === "qq" ? "weixin" : "qq";
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, other).ends({ state: "connected" });
    await settle();
    expect(cards()).toHaveLength(2);
    me.decide(true);
    await me.replied("改好了");
    expect(await settingsOf(chat)).toBe("第二次");
  });
});

describe.each(BOTH)("%s 提问", (platform) => {
  const ask = (question: string, ...labels: string[]) =>
    call("ask_user", { questions: [{ question, options: labels.map((label) => ({ label })) }] });

  it("题目和选项随这一轮的回复发出，编号和文字都是普通的下一条消息", async () => {
    const chat = await openChat({ connected: [platform] });
    const { queue, session, provider } = chat;
    const me = phone(chat, platform);
    const asking = ask("什么时候", "上午", "下午");
    queue.push([{ type: "text_delta", text: "两个时间都行。" }, ...asking]);
    me.say("安排一下");
    await me.replied("两个时间都行。\n\n什么时候\n\n1. 上午\n2. 下午");
    await idle(session);
    // 问完就结束，没有再请求模型
    expect(provider.requests).toHaveLength(1);
    expect(me.texts()).toHaveLength(1);
    queue.push(text("记下了"));
    me.say("2");
    await me.replied("记下了");
    expect(users(session).at(-1)?.payload).toMatchObject({
      content: [{ type: "text", text: "2" }],
      origin: "user",
    });
    queue.push(ask("什么时候", "上午", "下午"));
    me.say("再问一次");
    await me.replied("什么时候\n\n1. 上午\n2. 下午");
    queue.push(text("好的"));
    me.say("改天再说");
    await me.replied("好的");
    expect(users(session)).toHaveLength(4);
    // 平台收到消息之后才写投递记录
    await until(() => {
      expect(deliveries(session)).toEqual(["sent", "sent", "sent", "sent"]);
    });
  });

  it("超长时照普通回复拆开，一段不少", async () => {
    const chat = await openChat({ connected: [platform] });
    const me = phone(chat, platform);
    chat.queue.push(ask("长".repeat(6000), "上午", "下午"));
    me.say("安排一下");
    await until(() => {
      expect(me.texts().at(-1)).toMatch(/1\. 上午\n2\. 下午$/);
    });
    expect(me.texts().length).toBeGreaterThan(1);
    expect(me.texts().join("").match(/长/g)).toHaveLength(6000);
  });

  it("引用一条带提问的回复时，引文里有题目和选项", async () => {
    const chat = await openChat({ connected: [platform] });
    const { queue, session } = chat;
    const me = phone(chat, platform);
    queue.push(ask("什么时候", "上午", "下午"));
    me.say("安排一下");
    await me.replied("什么时候\n\n1. 上午\n2. 下午");
    await idle(session);
    const asked = session
      .durableEvents()
      .findLast((event) => event.type === "message.assistant")?.seq;
    const sentRef = () => stored(chat, platform)?.refs.find((ref) => ref.seq === asked);
    await until(() => {
      expect(sentRef()).toBeDefined();
    });
    me.say("第二个", { quote: { id: required(sentRef()).id } });
    await until(() => {
      expect(users(session)).toHaveLength(2);
    });
    expect(users(session)[1]?.payload.quotes?.[0]?.text).toBe("什么时候\n\n1. 上午\n2. 下午");
  });
});

describe.each(BOTH)("%s /stop", (platform) => {
  it("停下聊天发来的这一轮，不进对话也不发给模型，排队的接着做", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue, provider } = chat;
    const me = phone(chat, platform);
    queue.push([{ type: "wait" }]);
    me.say("第一件");
    await until(() => {
      expect(provider.waitState.waiting).toBe(1);
    });
    me.say("第二件");
    await until(() => {
      expect(session.pendingInputs().items).toHaveLength(1);
    });
    me.say("/stop");
    await me.replied("已停止");
    await me.replied("ok");
    expect(users(session)).toHaveLength(2);
    expect(JSON.stringify(session.durableEvents())).not.toContain("/stop");
    expect(JSON.stringify(provider.requests)).not.toContain("/stop");
    expect(me.texts()).toEqual(["已停止", "ok"]);
  });

  it("电脑上的轮次只有排在聊天前面时才停", async () => {
    const chat = await openChat({ connected: [platform] });
    const { session, queue, provider } = chat;
    const me = phone(chat, platform);
    queue.push([{ type: "wait" }]);
    const running = session.submit({ text: "电脑上的事" });
    await until(() => {
      expect(provider.waitState.waiting).toBe(1);
    });
    me.say("/stop");
    await settle();
    expect(session.isIdle()).toBe(false);
    expect(me.texts()).toEqual([]);
    me.say("该我了");
    await until(() => {
      expect(session.pendingInputs().items).toHaveLength(1);
    });
    me.say("/stop");
    await running;
    await me.replied("已停止");
    await me.replied("ok");
  });
});

describe("简报和提醒", () => {
  const briefing = (chat: Chat) =>
    chat.runtime.saveSchedule({
      target: { assistantId: ASSISTANT },
      kind: "briefing",
      name: "每日简报",
      prompt: "",
      schedule: { type: "manual" },
    });

  it("默认关；打开后简报和通知发到聊天，重启后仍开着", async () => {
    const chat = await openChat({ connected: ["qq"] });
    const task = await briefing(chat);
    chat.queue.push(text("第一份"));
    await chat.runtime.runSchedule(task);
    await until(() => {
      expect(users(chat.session)).toHaveLength(1);
    });
    await idle(chat.session);
    await settle();
    expect(chat.qq.texts()).toEqual([]);

    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    expect(
      (await chat.runtime.listAssistantChats()).find((c) => c.platform === "qq")?.briefing,
    ).toBe(true);
    chat.queue.push(text("第二份"));
    await chat.runtime.runSchedule(task);
    await phone(chat, "qq").replied("第二份");
    const next = await reopen(chat);
    expect(
      (await next.runtime.listAssistantChats()).find((c) => c.platform === "qq")?.briefing,
    ).toBe(true);
  });

  it("定时轮次需要确认时只提示一次，不能在聊天里批准", async () => {
    const chat = await openChat({ connected: ["qq"], trusted: true });
    await chat.runtime.setAssistantChatBriefing({ platform: "qq", enabled: true });
    chat.queue.push(call("shell", { command: "node -e 0" }), text("完成"));
    await chat.runtime.runSchedule(await briefing(chat));
    await phone(chat, "qq").replied("助理有一项待批准");
    chat.qq.say("1");
    await finished(chat, 1);
    expect(results(chat)[0]?.status).toBe("cancelled");
    expect(chat.qq.texts().filter((t) => t === "助理有一项待批准")).toHaveLength(1);
    expect(chat.qq.sent.some(({ body }) => body.keyboard)).toBe(false);
  });

  it("微信暂不支持主动发送，开关不能打开", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    expect((await chat.runtime.listAssistantChats())[0]).toMatchObject({
      platform: "weixin",
      proactive: false,
    });
    await expect(
      chat.runtime.setAssistantChatBriefing({ platform: "weixin", enabled: true }),
    ).rejects.toMatchObject({ code: "assistant_unavailable" });
  });
});

describe("凭据和账号", () => {
  const marks = [
    WX.user,
    WX.bot,
    WX.token,
    WX.context,
    QQ.user,
    QQ.app,
    QQ.secret,
    QQ.token,
    "mark-",
  ];

  it("日志、事件、模型请求和返回里都没有", async () => {
    const written: string[] = [];
    for (const stream of [process.stderr, process.stdout])
      vi.spyOn(stream, "write").mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
    const chat = await openChat({ connected: ["weixin", "qq"], debug: true });
    const changes: unknown[] = [];
    chat.runtime.onAssistantChatsChanged((platforms) => changes.push(platforms));
    chat.weixin.sendFaults.push(
      { ret: -2, errmsg: `bad ${WX.context}` },
      { ret: 5, errmsg: WX.user },
    );
    const requests: string[] = [];
    chat.session.subscribe((event) => {
      if (event.type === "permission.requested") requests.push(event.payload.requestId);
    });
    for (const platform of BOTH) {
      const me = phone(chat, platform);
      chat.queue.push(change(platform), text("改好了"));
      me.say("改一下", { quote: { id: "404" } });
      if (platform === "weixin") {
        // 两次都被拒，在电脑上答
        await until(() => {
          expect(me.fake.attempts).toHaveLength(2);
        });
        await chat.session.respondPermission(requests[0] ?? "", { decision: "allow" });
      } else {
        await me.asked(platform);
        me.decide(true);
      }
      await me.replied("改好了");
    }
    chat.qq.drop(4914);
    chat.weixin.expired = true;
    chat.weixin.wake();
    await until(async () =>
      expect((await chat.runtime.listAssistantChats()).map((c) => c.status)).toEqual([
        "expired",
        "expired",
      ]),
    );
    const listed = await chat.runtime.listAssistantChats();
    const view = JSON.stringify(chat.session.durableEvents());
    await chat.runtime.close();

    const files: Record<string, string> = {
      事件: view,
      返回: JSON.stringify([listed, changes, await Promise.resolve(chat.session.pendingInputs())]),
      模型请求: JSON.stringify(chat.provider.requests),
      终端输出: written.join(""),
    };
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) walk(file);
        else if (file !== stateFile(chat))
          files[path.relative(chat.home, file)] = readFileSync(file, "utf8");
      }
    };
    walk(chat.home);
    expect(Object.keys(files).some((name) => name.includes("debug-"))).toBe(true);
    for (const [name, content] of Object.entries(files))
      for (const mark of marks) expect(content.includes(mark), `${name} 含 ${mark}`).toBe(false);
    // 特征值确实在用，扫描才有意义
    expect(readState(chat)).toContain(WX.user);
  });

  it("状态文件按凭据文件保护，助理自己和其他会话、bypass 都一样", async () => {
    const chat = await openChat({
      connected: ["weixin"],
      assistant: { permissionPreset: "bypass" },
    });
    const file = stateFile(chat);
    const other = await chat.runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "bypass",
    });
    for (const session of [chat.session, other]) {
      // 与 credentials.json 相同：直接读一律拒绝，命令里提到它时每次都要用户确认
      const asked: string[] = [];
      session.subscribe((event) => {
        if (event.type !== "permission.requested") return;
        asked.push(...event.payload.options);
        void session.respondPermission(event.payload.requestId, { decision: "deny" });
      });
      chat.queue.push(
        call("read", { path: file }),
        call("shell", {
          command: `node -e "console.log(require('fs').readFileSync('${file.replaceAll("\\", "/")}','utf8'))"`,
        }),
      );
      await session.submit({ text: "看看" });
      const done = session
        .durableEvents()
        .flatMap((e) => (e.type === "tool.completed" ? [e.payload] : []));
      expect(done.map((r) => r.status)).toEqual(["denied", "denied"]);
      expect(asked).not.toContain("allow_always");
      expect(asked).toContain("allow_once");
      expect(JSON.stringify(done)).not.toContain(WX.user);
    }
  });

  it.skipIf(process.platform === "win32")("状态文件只有本人可读", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    chat.weixin.say("你好");
    await phone(chat, "weixin").replied("ok");
    expect(statSync(stateFile(chat)).mode & 0o777).toBe(0o600);
  });
});

it("待发内容不含已经送达的回复", async () => {
  const chat = await openChat({ connected: ["qq"] });
  const hold = Promise.withResolvers<FakeScript>();
  chat.queue.push(() => hold.promise);
  chat.qq.say("你好");
  hold.resolve(text("**加粗**的回复"));
  await phone(chat, "qq").replied("**加粗**的回复");
  await until(() => {
    expect(deliveries(chat.session)).toEqual(["sent"]);
    expect(stored(chat, "qq")?.outbox).toEqual([]);
  });
  // 用到 Markdown 时按 Markdown 发，否则按文字发
  expect(chat.qq.sent[0]?.body.msg_type).toBe(2);
  expect(readState(chat)).not.toContain("加粗");
});
