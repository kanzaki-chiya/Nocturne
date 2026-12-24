/**
 * assistant.*Chat* 方法和通知（rpc.md）：只限本机，二维码只发给发起的连接，
 * 返回和广播不带凭据与账号。平台用 Core 测试里的本机假服务。
 */
import { afterEach, expect, it, vi } from "vitest";

import type { RpcClient } from "@nocturne/rpc/client";
import { REMOTE_METHODS } from "@nocturne/rpc/server";

import { FakeQq, FakeWeixin } from "../../core/test/chat-platforms.js";
import type { RpcServerNotifications } from "../src/shared/methods.js";
import { cleanupTmp, connectManyWithConfig, MODEL, until } from "./harness.js";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  cleanupTmp();
});

function watch(client: RpcClient) {
  const pairing: RpcServerNotifications["assistant.chatPairing"][] = [];
  const changed: RpcServerNotifications["assistant.chatsChanged"][] = [];
  client.onNotification("assistant.chatPairing", (state) => pairing.push(state));
  client.onNotification("assistant.chatsChanged", (state) => changed.push(state));
  return { pairing, changed };
}

async function open() {
  const weixin = new FakeWeixin();
  const qq = new FakeQq();
  await weixin.start();
  await qq.start();
  const h = await connectManyWithConfig({
    scheduler: true,
    assistantChat: {
      weixin: { api: weixin.url, cdn: `${weixin.url}/c2c` },
      qq: { portal: qq.url, api: qq.url },
    },
  });
  stops.push(
    async () => {
      await h.client.shutdown();
      await h.served;
    },
    () => weixin.stop(),
    () => qq.stop(),
  );
  await h.client.runtime.createAssistant({ model: MODEL });
  return { h, weixin, api: h.client.runtime };
}

it("扫码、状态广播、断开都只在本机，二维码只给发起的连接", async () => {
  const { h, weixin, api } = await open();
  const local = watch(h.client);
  const phone = await h.add();
  const remote = watch(phone.client);
  expect(REMOTE_METHODS.filter((method) => /chat/i.test(method))).toEqual([]);
  const denied = { code: "remote_not_allowed" };
  await expect(phone.client.runtime.listAssistantChats()).rejects.toMatchObject(denied);
  await expect(
    phone.client.runtime.startAssistantChatPairing({ platform: "weixin", pairingId: "x" }),
  ).rejects.toMatchObject(denied);
  await expect(phone.client.runtime.disconnectAssistantChat("weixin")).rejects.toMatchObject(
    denied,
  );

  expect(await api.listAssistantChats()).toEqual([
    { platform: "weixin", name: "微信", status: "disconnected", proactive: false, briefing: false },
    { platform: "qq", name: "QQ", status: "disconnected", proactive: true, briefing: false },
  ]);
  weixin.qr.push({ status: "scaned" }, { status: "need_verifycode" });
  await api.startAssistantChatPairing({ platform: "weixin", pairingId: "p1" });
  await expect(
    api.startAssistantChatPairing({ platform: "weixin", pairingId: "p1" }),
  ).rejects.toMatchObject({ message: expect.stringContaining("pairingId") });
  await until(() => local.pairing.at(-1)?.state === "code", "等待输入数字");
  expect(local.pairing[0]).toMatchObject({ pairingId: "p1", state: "waiting" });
  expect(await api.submitAssistantChatPairingCode({ pairingId: "other", code: "12" })).toBe(false);
  weixin.qr.push(weixin.confirmed());
  expect(await api.submitAssistantChatPairingCode({ pairingId: "p1", code: "12" })).toBe(true);
  await until(() => local.pairing.at(-1)?.state === "connected", "连接成功");
  await until(() => local.changed.at(-1)?.platforms[0]?.status === "connected", "广播已连接");
  await expect(
    api.setAssistantChatBriefing({ platform: "weixin", enabled: true }),
  ).rejects.toMatchObject({ code: "assistant_unavailable" });
  await api.disconnectAssistantChat("weixin");
  await until(() => local.changed.at(-1)?.platforms[0]?.status === "disconnected", "广播已断开");
  expect(remote.pairing).toEqual([]);
  expect(remote.changed).toEqual([]);
  expect(JSON.stringify([local.changed, await api.listAssistantChats()])).not.toContain("mark-");
  expect(JSON.stringify(h.diagnostics)).not.toContain("mark-");
});

it("取消后停止请求平台；未知平台和未知扫码报错或返回 false", async () => {
  const { h, weixin, api } = await open();
  const { pairing } = watch(h.client);
  await api.startAssistantChatPairing({ platform: "weixin", pairingId: "p1" });
  await until(() => pairing.length > 0, "二维码");
  await vi.waitFor(() =>
    expect(weixin.requests.some((r) => r.path.endsWith("get_qrcode_status"))).toBe(true),
  );
  await api.cancelAssistantChatPairing({ pairingId: "p1" });
  await api.cancelAssistantChatPairing({ pairingId: "p1" });
  const count = weixin.requests.length;
  // eslint-disable-next-line no-restricted-syntax -- 反向断言：取消后不应再请求平台
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(weixin.requests).toHaveLength(count);
  expect(pairing).toHaveLength(1);
  await expect(
    api.startAssistantChatPairing({ platform: "icq", pairingId: "p2" }),
  ).rejects.toMatchObject({ code: "invalid_command" });
});
