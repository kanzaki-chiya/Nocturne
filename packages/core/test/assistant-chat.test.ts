/** ADR-0147 第二期：从扫码到回复的完整流程，以及只认扫码人。 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QQ, WX } from "./chat-platforms.js";
import {
  call,
  cleanupChat,
  deliveries,
  idle,
  memoryCredentials,
  online,
  openChat,
  pairing,
  phone,
  readState,
  reopen,
  required,
  seenByModel,
  settle,
  stateFile,
  status,
  stored,
  text,
  tmp,
  until,
  users,
  type Chat,
} from "./assistant-chat-harness.js";

afterEach(cleanupChat);

const BOTH = ["weixin", "qq"] as const;
const command = { command: `node -e "console.log('done-in-shell')"` };

describe.each(BOTH)("%s 完整流程", (platform) => {
  it("扫码、来信、确认、执行、回复", async () => {
    const chat = await openChat({ connected: [], trusted: true });
    const { runtime, session, queue, provider } = chat;
    const me = phone(chat, platform);
    chat.weixin.qr.push({ status: "wait" }, { status: "scaned" }, chat.weixin.confirmed());
    const changes = vi.fn();
    runtime.onAssistantChatsChanged(changes);
    expect((await status(runtime, platform)).status).toBe("disconnected");
    const { states, ends } = pairing(runtime, platform);
    await ends({ state: "connected" });
    expect(states[0]).toMatchObject({ state: "waiting", qr: expect.stringContaining("https://") });
    await until(async () =>
      expect(await status(runtime, platform)).toEqual({
        platform,
        name: platform === "qq" ? "QQ" : "微信",
        status: "connected",
        proactive: platform === "qq",
        briefing: false,
      }),
    );
    expect(changes).toHaveBeenCalled();

    queue.push(call("shell", command), text("跑完了"));
    me.say("跑一下脚本");
    await me.asked("执行命令");
    expect(me.fake.sent.at(-1)?.text).toContain(command.command);
    expect(session.durableEvents().some((e) => e.type === "tool.completed")).toBe(false);
    me.decide(true);
    await me.replied("跑完了");
    expect(session.durableEvents().find((e) => e.type === "tool.completed")).toMatchObject({
      payload: { status: "ok" },
    });
    expect(JSON.stringify(session.durableEvents())).toContain("done-in-shell");

    // 说话的是用户，来源另记在 channel；模型知道来自哪里、不能发文件
    const [first] = users(session);
    expect(first?.payload).toMatchObject({
      origin: "user",
      channel: { platform, connection: expect.any(String), input: expect.any(String) },
    });
    expect(seenByModel(provider, 0)).toContain(
      platform === "qq" ? "Sent from QQ" : "Sent from WeChat",
    );
    expect(seenByModel(provider, 0)).toContain("Files cannot be sent there");
    await until(() => {
      expect(deliveries(session)).toEqual(["sent"]);
    });

    // 系统提示在轮次之间不变
    await session.submit({ text: "电脑上说" });
    expect(provider.requests.at(-1)?.system).toEqual(provider.requests[0]?.system);
    // 电脑上发起的轮次不发到聊天
    const count = me.texts().length;
    await settle();
    expect(me.texts()).toHaveLength(count);
  });

  it("其他账号的消息、编号和按钮都不起作用，也没有回复", async () => {
    const chat = await openChat({ connected: [platform], trusted: true });
    const { session, queue, provider } = chat;
    const me = phone(chat, platform);
    me.say("我是别人", { from: "stranger" });
    if (platform === "weixin") me.say("群里说话", { group: true });
    await settle();
    expect(users(session)).toHaveLength(0);
    expect(provider.requests).toHaveLength(0);
    expect(me.fake.attempts).toHaveLength(0);

    queue.push(call("shell", command), text("没有执行"));
    me.say("跑一下脚本");
    await me.asked("执行命令");
    me.say("1", { from: "stranger" });
    if (platform === "qq") chat.qq.click("允许一次", { from: "stranger" });
    await settle();
    expect(session.durableEvents().some((e) => e.type === "tool.completed")).toBe(false);
    expect(me.fake.attempts).toHaveLength(1);
    me.decide(false);
    await me.replied("没有执行");
    expect(
      session
        .durableEvents()
        .some((e) => e.type === "permission.resolved" && e.payload.action === "deny"),
    ).toBe(true);
  });

  it("断开后停止收发并清理，正在进行的一轮照常跑完但不再发出", async () => {
    const chat = await openChat({ connected: [platform] });
    const { runtime, session, queue } = chat;
    const me = phone(chat, platform);
    const wait = Promise.withResolvers<ReturnType<typeof text>>();
    queue.push(() => wait.promise);
    me.say("慢慢来");
    await until(() => {
      expect(users(session)).toHaveLength(1);
    });
    await runtime.disconnectAssistantChat(platform);
    wait.resolve(text("做完了"));
    await idle(session);
    me.say("还在吗");
    await settle();
    expect(me.texts()).toEqual([]);
    expect(users(session)).toHaveLength(1);
    expect(JSON.stringify(session.durableEvents())).toContain("做完了");
    expect(stored(chat, platform)).toBeUndefined();
    expect((await status(runtime, platform)).status).toBe("disconnected");
    // 微信没有解绑接口，留一份凭据供重新扫码
    expect(chat.credentials.has(`assistant-chat:${platform}`)).toBe(platform === "weixin");
  });

  it("删除助理时连接和状态一起清掉", async () => {
    const chat = await openChat({ connected: [platform] });
    await chat.runtime.deleteAssistant("assistant-1");
    expect(stored(chat, platform)).toBeUndefined();
    expect(chat.credentials.has(`assistant-chat:${platform}`)).toBe(platform === "weixin");
    phone(chat, platform).say("在吗");
    await settle();
    expect(chat.provider.requests).toHaveLength(0);
  });

  it("没有持有助理的后台不连接平台，也不能扫码", async () => {
    const chat = await openChat({ connected: [], scheduler: false });
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, platform).ends({ state: "failed", reason: "unavailable" });
    expect(chat.weixin.requests).toHaveLength(0);
    expect(chat.qq.requests).toHaveLength(0);
  });

  it("登录失效后要求重新扫码，同一个人扫码后接着用", async () => {
    const chat = await openChat({ connected: [platform] });
    const { runtime, session } = chat;
    const me = phone(chat, platform);
    const before = required(stored(chat, platform)).id;
    if (platform === "weixin") {
      chat.weixin.expired = true;
      chat.weixin.wake();
    } else chat.qq.drop(4914);
    await until(async () => expect((await status(runtime, platform)).status).toBe("expired"));
    await session.submit({ text: "助理照常可用" });
    expect(users(session)).toHaveLength(1);

    chat.weixin.expired = false;
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(runtime, platform).ends({ state: "connected" });
    await online(runtime, platform);
    chat.queue.push(text("接上了"));
    me.say("回来了");
    await me.replied("接上了");
    expect(required(stored(chat, platform)).id).toBe(before);
  });
});

describe("状态文件一时写不进去", () => {
  /** 换成同名目录，写入必定失败 */
  function block(chat: Chat) {
    const saved = readState(chat);
    rmSync(stateFile(chat));
    mkdirSync(stateFile(chat));
    return () => {
      rmSync(stateFile(chat), { recursive: true, force: true });
      return saved;
    };
  }

  it("来信等到写进去之后才处理，不丢也不重复", async () => {
    const chat = await openChat({ connected: ["weixin", "qq"] });
    const unblock = block(chat);
    chat.weixin.say("微信来信");
    chat.qq.say("QQ 来信");
    await settle();
    expect(users(chat.session)).toHaveLength(0);
    unblock();
    await phone(chat, "weixin").replied("ok");
    await phone(chat, "qq").replied("ok");
    await settle();
    expect(users(chat.session)).toHaveLength(2);
  });

  it("断开时报错并删掉凭据，再断开一次就清干净", async () => {
    const chat = await openChat({ connected: ["qq"] });
    const unblock = block(chat);
    await expect(chat.runtime.disconnectAssistantChat("qq")).rejects.toThrow();
    expect(await chat.credentials.get("assistant-chat:qq")).toBeUndefined();
    writeFileSync(stateFile(chat), unblock());
    await chat.runtime.disconnectAssistantChat("qq");
    expect(stored(chat, "qq")).toBeUndefined();
    const next = await reopen(chat);
    expect((await status(next.runtime, "qq")).status).toBe("disconnected");
  });
});

describe("扫码", () => {
  it("没有可用的凭据后端时不请求二维码", async () => {
    const home = tmp("nct-chat-none-");
    const chat = await openChat({
      connected: [],
      credentials: await memoryCredentials(home, "none"),
    });
    const { states, ends } = pairing(chat.runtime, "weixin");
    await ends({ state: "failed", reason: "no_credential_backend" });
    expect(states).toHaveLength(1);
    expect(chat.weixin.requests).toHaveLength(0);
  });

  it("没有返回扫码人标识时连接不成立", async () => {
    const chat = await openChat({ connected: [] });
    chat.weixin.qr.push(chat.weixin.confirmed({ ilink_user_id: undefined }));
    chat.qq.user = undefined;
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "no_user" });
    await pairing(chat.runtime, "qq").ends({ state: "failed", reason: "no_user" });
    expect(chat.credentials.has("assistant-chat:weixin")).toBe(false);
    expect(chat.credentials.has("assistant-chat:qq")).toBe(false);
  });

  it("需要数字时提交，不对时再要一次", async () => {
    const chat = await openChat({ connected: [] });
    chat.weixin.qr.push({ status: "scaned" }, { status: "need_verifycode" });
    const { states, handle, ends } = pairing(chat.runtime, "weixin");
    expect(handle.submitCode("1234")).toBe(false);
    await ends({ state: "code" });
    expect(handle.submitCode("abc")).toBe(false);
    chat.weixin.qr.push({ status: "need_verifycode" });
    expect(handle.submitCode("1234")).toBe(true);
    await ends({ state: "code_wrong" });
    chat.weixin.qr.push(chat.weixin.confirmed());
    expect(handle.submitCode("5678")).toBe(true);
    await ends({ state: "connected" });
    expect(new Set(chat.weixin.codes)).toEqual(new Set(["1234", "5678"]));
    expect(states.map((s) => s.state)).toEqual([
      "waiting",
      "scanned",
      "code",
      "code_wrong",
      "connected",
    ]);
  });

  it("过期和数字输错太多都换新码，第三张失效后停止", async () => {
    const chat = await openChat({ connected: [] });
    chat.weixin.qr.push(
      { status: "expired" },
      { status: "verify_code_blocked" },
      { status: "expired" },
    );
    const { states, ends } = pairing(chat.runtime, "weixin");
    await ends({ state: "failed", reason: "expired" });
    const codes = states.flatMap((s) => (s.state === "waiting" ? [s.qr] : []));
    expect(new Set(codes).size).toBe(3);
    await settle();
    expect(chat.weixin.requests.filter((r) => r.path.endsWith("get_bot_qrcode"))).toHaveLength(3);
    chat.weixin.qr.push(...Array.from({ length: 3 }, () => ({ status: "verify_code_blocked" })));
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "code_blocked" });
  });

  it("取消后不再请求平台，也不再通知；再次开始时前一次作废", async () => {
    const chat = await openChat({ connected: [] });
    const first = pairing(chat.runtime, "weixin");
    await first.ends({ state: "waiting" });
    const second = pairing(chat.runtime, "weixin");
    await first.ends({ state: "failed", reason: "superseded" });
    await second.ends({ state: "waiting" });
    await settle();
    second.handle.cancel();
    const count = chat.weixin.requests.length;
    chat.weixin.qr.push(chat.weixin.confirmed());
    await settle();
    expect(chat.weixin.requests).toHaveLength(count);
    expect(second.states).toHaveLength(1);
    expect((await status(chat.runtime, "weixin")).status).toBe("disconnected");
  });

  it("平台连不上时报网络不通", async () => {
    const chat = await openChat({ connected: [] });
    await chat.weixin.stop();
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "offline" });
  });

  it("返回的接口地址不是平台域名时拒绝，凭据不外发", async () => {
    const chat = await openChat({ connected: [] });
    chat.weixin.qr.push(chat.weixin.confirmed({ baseurl: "https://weixin.qq.com.example.net" }));
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "rejected" });
    chat.weixin.qr.push({ status: "scaned_but_redirect", redirect_host: "evil.example.net" });
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "rejected" });
    expect(chat.credentials.has("assistant-chat:weixin")).toBe(false);
  });
});

describe("微信重新绑定", () => {
  it("断开后用同一账号扫码能恢复，请求二维码时带上留着的凭据", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    await chat.runtime.disconnectAssistantChat("weixin");
    const next = await reopen(chat);
    next.weixin.qr.push({ status: "binded_redirect" });
    await pairing(next.runtime, "weixin").ends({ state: "connected" });
    const request = next.weixin.requests.findLast((r) => r.path.endsWith("get_bot_qrcode"));
    expect(request?.body.local_token_list).toEqual([WX.token]);
    next.queue.push(text("又见面了"));
    next.weixin.say("你好");
    await phone(next, "weixin").replied("又见面了");
  });

  it("换账号扫码会替换旧凭据，旧账号不再有效", async () => {
    const chat = await openChat({ connected: ["weixin"] });
    await chat.runtime.disconnectAssistantChat("weixin");
    chat.weixin.token = "mark-wx-other-token";
    chat.weixin.user = "mark-wx-other-user";
    chat.weixin.qr.push(chat.weixin.confirmed());
    await pairing(chat.runtime, "weixin").ends({ state: "connected" });
    expect(await chat.credentials.get("assistant-chat:weixin")).toContain("mark-wx-other-token");
    expect(await chat.credentials.get("assistant-chat:weixin")).not.toContain(WX.token);
    chat.weixin.say("旧账号", { from: WX.user });
    chat.queue.push(text("新账号好"));
    chat.weixin.say("新账号");
    await phone(chat, "weixin").replied("新账号好");
    expect(users(chat.session)).toHaveLength(1);
  });

  it("没有留凭据或留着的已失效时报失败，原因是已绑定", async () => {
    const chat = await openChat({ connected: [] });
    chat.weixin.qr.push({ status: "binded_redirect" });
    await pairing(chat.runtime, "weixin").ends({ state: "failed", reason: "already_bound" });

    const other = await openChat({ connected: ["weixin"] });
    await other.runtime.disconnectAssistantChat("weixin");
    other.weixin.revoked.add(WX.token);
    other.weixin.qr.push({ status: "binded_redirect" });
    await pairing(other.runtime, "weixin").ends({ state: "failed", reason: "already_bound" });
    expect((await status(other.runtime, "weixin")).status).toBe("disconnected");
  });
});

it("QQ 的 AppSecret 在本机解密，令牌和账号只发给平台", async () => {
  const chat = await openChat({ connected: [] });
  await pairing(chat.runtime, "qq").ends({ state: "connected" });
  expect(await chat.credentials.get("assistant-chat:qq")).toContain(QQ.secret);
  // 扫码完成后才开始连接
  await online(chat.runtime, "qq");
  const sent = chat.qq.requests.find((r) => r.path === "/app/getAppAccessToken");
  expect(sent?.body).toEqual({ appId: QQ.app, clientSecret: QQ.secret });
});
