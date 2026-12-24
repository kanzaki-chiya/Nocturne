/** 平台接口和长连接都经过系统代理（与桌面后台相同的 configureEnvProxy）。 */
import { createServer, request as httpRequest } from "node:http";
import * as http from "node:http";
import { connect } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

import { listenFetchSafe } from "../../../scripts/test/ports.mjs";
import { configureEnvProxy } from "../src/platform/proxy.js";
import { cleanupChat, onCleanup, openChat, phone } from "./assistant-chat-harness.js";

afterEach(cleanupChat);

it("微信接口、QQ 接口和 QQ 长连接都走代理", async () => {
  const targets: string[] = [];
  const proxy = createServer((request, response) => {
    targets.push(new URL(request.url ?? "").host);
    const upstream = httpRequest(
      request.url ?? "",
      { method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on("error", () => response.destroy());
    request.pipe(upstream);
  });
  proxy.on("connect", (request, socket, head) => {
    targets.push(request.url ?? "");
    const [host, port] = (request.url ?? "").split(":");
    const upstream = connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    for (const [one, two] of [
      [upstream, socket],
      [socket, upstream],
    ] as const) {
      one.on("error", () => two.destroy());
      one.on("close", () => two.destroy());
    }
  });
  const port = await listenFetchSafe(proxy);
  onCleanup(() => {
    proxy.closeAllConnections();
    return new Promise((resolve) => proxy.close(resolve));
  });
  const url = `http://127.0.0.1:${port}`;
  // 开发机上可能设了直连名单
  vi.stubEnv("NO_PROXY", "");
  vi.stubEnv("no_proxy", "");
  let restore: (() => void) | undefined;
  onCleanup(() => {
    restore?.();
    return Promise.resolve();
  });
  const warning = configureEnvProxy(
    { http_proxy: url, https_proxy: url },
    {
      setGlobalProxyFromEnv: (env) => {
        restore = (
          http as unknown as { setGlobalProxyFromEnv: (env: unknown) => () => void }
        ).setGlobalProxyFromEnv(env);
      },
    },
  );
  expect(warning).toBeUndefined();

  const chat = await openChat({ connected: ["weixin", "qq"] });
  for (const platform of ["weixin", "qq"] as const) {
    const me = phone(chat, platform);
    me.say("你好");
    await me.replied("ok");
  }
  const hosts = [chat.weixin, chat.qq].map((platform) => new URL(platform.url).host);
  expect(new Set(targets)).toEqual(new Set(hosts));
  // 长连接占着一条隧道，接口请求另走
  expect(chat.qq.logins).toEqual([2]);
  expect(targets.filter((target) => target === hosts[1]).length).toBeGreaterThan(1);
});
