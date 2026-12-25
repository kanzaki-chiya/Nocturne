/** ADR-0147 修订（2026-12-25）：给助理的每条消息都直接插话，聊天软件同规则。 */
import { afterEach, describe, expect, it } from "vitest";

import type { FakeScript } from "../src/provider/index.js";
import {
  call,
  cleanupChat,
  idle,
  openChat,
  phone,
  scripted,
  settle,
  text,
  until,
  users,
} from "./assistant-chat-harness.js";

afterEach(cleanupChat);
const modes = (session: { pendingInputs(): { items: { mode: string }[] } }) =>
  session.pendingInputs().items.map((item) => item.mode);

describe("聊天软件也一律直接插话", () => {
  it("电脑开着的一轮里微信和 QQ 各插一条：同一个安全点送达，各自收到回复", async () => {
    const chat = await openChat({ connected: ["weixin", "qq"] });
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise, text("都收到了"));
    const running = chat.session.submit({ text: "电脑开始" });
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    chat.weixin.say("微信插一句");
    chat.qq.say("QQ 插一句");
    await until(() => expect(chat.session.pendingInputs().items).toHaveLength(2));
    expect(modes(chat.session)).toEqual(["steer", "steer"]);
    expect(
      chat.session
        .pendingInputs()
        .items.map((item) => item.channel?.platform)
        .sort(),
    ).toEqual(["qq", "weixin"]);
    held.resolve(text("第一段"));
    await running;
    await phone(chat, "weixin").replied("都收到了");
    await phone(chat, "qq").replied("都收到了");
    expect(chat.weixin.texts()).toEqual(["都收到了"]);
    expect(phone(chat, "qq").texts()).toEqual(["都收到了"]);
    await settle();
    expect(chat.weixin.texts()).toEqual(["都收到了"]);
    expect(users(chat.session).map((e) => e.payload.steer === true)).toEqual([false, true, true]);
  });

  it("聊天发起的一轮里模型写完一段再插电脑消息：两段都按顺序发回聊天", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise, text("第二段也发给你"));
    const me = phone(chat, "weixin");
    me.say("帮我看看");
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    await chat.session.enqueueInput("queue", { text: "再补一句" });
    await until(() => expect(chat.session.pendingInputs().items).toHaveLength(1));
    expect(modes(chat.session)).toEqual(["steer"]);
    held.resolve(text("第一段是完整回复"));
    await until(() => expect(me.texts()).toEqual(["第一段是完整回复", "第二段也发给你"]));
    await settle();
    expect(me.texts()).toEqual(["第一段是完整回复", "第二段也发给你"]);
  });

  it("同一个聊天在助理忙时连发三条：合成一条插话，不拆成三轮", async () => {
    const chat = await openChat({ connected: ["weixin"], timing: { textMs: 120 } });
    const held = Promise.withResolvers<FakeScript>();
    chat.queue.push(() => held.promise, text("三条都看到了"));
    const running = chat.session.submit({ text: "电脑占着" });
    await until(() => expect(chat.provider.requests).toHaveLength(1));
    chat.weixin.say("第一句");
    chat.weixin.say("第二句");
    chat.weixin.say("第三句");
    await until(() => expect(chat.session.pendingInputs().items).toHaveLength(1));
    expect(chat.session.pendingInputs().items[0]).toMatchObject({
      mode: "steer",
      text: "第一句\n第二句\n第三句",
    });
    held.resolve(text("先做一段"));
    await running;
    await phone(chat, "weixin").replied("三条都看到了");
    expect(users(chat.session).filter((e) => e.payload.channel)).toHaveLength(1);
  });

  it("会话回报开启的一轮进行时电脑和微信各插一条：同一轮送达，来源按用户算", async () => {
    const main = scripted();
    const target = scripted("target");
    const chat = await openChat({
      connected: ["weixin"],
      providers: [main.provider, target.provider],
      assistant: { alwaysAllow: { send: true } },
    });
    const { runtime, session } = chat;
    const other = await runtime.createSession({
      model: "target/fake-1",
      permissionPreset: "default",
    });
    const report = Promise.withResolvers<FakeScript>();
    target.queue.push(() => report.promise);
    const held = Promise.withResolvers<FakeScript>();
    main.queue.push(
      call("session_send", { sessionId: other.id, prompt: "处理" }),
      text("派出去了"),
      () => held.promise,
      text("回报后的回复"),
    );
    const me = phone(chat, "weixin");
    me.say("去派活");
    await me.replied("派出去了");
    await idle(session);
    report.resolve(text("完成"));
    await until(() => expect(main.provider.requests).toHaveLength(3));
    expect(
      main.provider.requests[2]?.messages.some((m) => JSON.stringify(m).includes("完成")),
    ).toBe(true);
    await session.enqueueInput("queue", { text: "电脑补充" });
    me.say("微信补充");
    await until(() => expect(session.pendingInputs().items).toHaveLength(2));
    expect(modes(session)).toEqual(["steer", "steer"]);
    held.resolve(text("回报第一段"));
    await idle(session);
    await me.replied("回报后的回复");
    // 回报本身继承了聊天来源，这一段和插话后的回复都属于这个聊天
    expect(me.texts()).toEqual(["派出去了", "回报第一段", "回报后的回复"]);
    expect(
      users(session)
        .filter((e) => e.payload.steer)
        .map((e) => e.payload.origin),
    ).toEqual(["user", "user"]);
    expect(main.provider.requests.at(-1)?.tools.some((t) => t.name === "session_manage")).toBe(
      true,
    );
    await settle();
  });

  it(
    "后台结果开启的一轮里电脑和微信各插一条：同一轮做完，回复发回原聊天",
    { timeout: 20_000 },
    async () => {
      const chat = await openChat({
        connected: ["weixin"],
        background: true,
        trusted: true,
        assistant: { permissionPreset: "bypass" },
      });
      const held = Promise.withResolvers<FakeScript>();
      chat.queue.push(
        call("shell", { command: 'node -e "setTimeout(()=>{},500)"', background: true, name: "w" }),
        text("启动了"),
        () => held.promise,
        text("后台回报后的回复"),
      );
      const me = phone(chat, "weixin");
      me.say("跑一下");
      await me.replied("启动了");
      await until(() => expect(chat.provider.requests).toHaveLength(3), 8000);
      await chat.session.enqueueInput("queue", { text: "电脑补充" });
      me.say("微信补充");
      await until(() => expect(chat.session.pendingInputs().items).toHaveLength(2));
      expect(modes(chat.session)).toEqual(["steer", "steer"]);
      held.resolve(text("后台第一段"));
      await idle(chat.session);
      await me.replied("后台回报后的回复");
      expect(me.texts()).toEqual(["启动了", "后台第一段", "后台回报后的回复"]);
      expect(
        users(chat.session)
          .filter((e) => e.payload.steer)
          .map((e) => e.payload.origin),
      ).toEqual(["user", "user"]);
    },
  );
});
