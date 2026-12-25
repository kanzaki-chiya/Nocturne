/** ADR-0147 修订（2026-12-25）改动一：聊天软件插话后的分段投递与确认收件人。 */
import { describe, expect, it } from "vitest";
import type { FakeScript } from "../src/provider/index.js";
import { deliveries, idle, openChat, phone, seenByModel } from "./assistant-chat-harness.js";
import { call, pause, text, until } from "./assistant-harness.js";

describe("聊天插话", () => {
  it("微信插进电脑的一轮：只发它插进来之后的回复，前面不补发", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    const { queue, session, provider } = chat;
    const first = pause();
    queue.push(first.step, call("shell", { command: "echo hi" }), text("最后回复"));
    const running = session.submit({ text: "电脑开始" });
    await until(() => expect(provider.requests).toHaveLength(1));
    await session.enqueueInput("queue", { text: "电脑补充" });
    chat.weixin.say("微信补充");
    await until(() => expect(session.pendingInputs().items).toHaveLength(2));
    first.release(text("插话前的回复"));
    await phone(chat, "weixin").asked("执行命令");
    // 微信只看到它插进来之后那一段的确认，不补收前面那段
    expect(chat.weixin.texts().join("\n")).not.toContain("插话前的回复");
    expect(chat.weixin.texts().join("\n")).toContain("执行命令");
    // 确认卡发到插进来的聊天；允许后这一轮继续跑
    chat.weixin.say("1");
    await running;
    await phone(chat, "weixin").replied("最后回复");
    await idle(session);
    expect(chat.weixin.texts().join("\n")).toContain("最后回复");
  }, 20_000);

  it("插话后的回复发给最后参与的聊天，原来的聊天不再收到", async () => {
    const chat = await openChat({ connected: ["qq"] });
    const { queue, session, provider } = chat;
    const hold = pause();
    queue.push(hold.step, text("两段都回复"));
    const running = session.submit({ text: "电脑先问" });
    await until(() => expect(provider.requests).toHaveLength(1));
    await session.enqueueInput("steer", { text: "电脑又补一句" });
    chat.qq.say("QQ 插话");
    await until(() => expect(session.pendingInputs().items).toHaveLength(2));
    hold.release(text("前半"));
    await running;
    await phone(chat, "qq").replied("两段都回复");
    expect(chat.qq.texts().join("\n")).not.toContain("前半");
    await idle(session);
  }, 20_000);

  it("聊天插话后下一句回复会看到前面所有插话", async () => {
    const chat = await openChat({ connected: ["qq"] });
    const { queue, session, provider } = chat;
    const hold = Promise.withResolvers<FakeScript>();
    queue.push(() => hold.promise, text("都看到"));
    const running = session.submit({ text: "电脑第一句" });
    await until(() => expect(provider.requests).toHaveLength(1));
    chat.qq.say("QQ 插话");
    await until(() => expect(session.pendingInputs().items).toHaveLength(1));
    hold.resolve(text("记下了"));
    await running;
    await phone(chat, "qq").replied("都看到");
    expect(seenByModel(provider, 1)).toContain("电脑第一句");
    expect(seenByModel(provider, 1)).toContain("QQ 插话");
    await until(() => expect(deliveries(session)).toEqual(["sent"]));
    await idle(session);
  }, 20_000);
});
