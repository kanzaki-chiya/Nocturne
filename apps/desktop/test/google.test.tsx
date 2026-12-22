import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { McpPage } from "../src/McpPage";
import { fakeServer, withInit } from "./fake-server";
afterEach(cleanup);
async function page(enabled: boolean) {
  const openUrl = vi.fn(async () => undefined);
  const f = fakeServer(
    withInit({
      "mcp.describeMcpServers": {
        servers: [],
        warnings: [],
        ...(enabled
          ? {
              builtins: [
                { id: "gmail", name: "Gmail", needsLogin: true, loggedIn: false },
                { id: "calendar", name: "Google 日历", needsLogin: true, loggedIn: false },
              ],
            }
          : {}),
      },
      "provider.describeProviderSetup": { credential: { backend: { available: true } } },
      "mcp.startLogin": { loginId: "fake", authorizeUrl: "http://localhost/authorize" },
      "mcp.cancelLogin": null,
    }),
  );
  await f.initialize();
  render(
    <McpPage
      client={f.client}
      openUrl={openUrl}
      version={0}
      onChanged={() => undefined}
      workspaceRoot={undefined}
    />,
  );
  return openUrl;
}
it("无客户端不展示 Google", async () => {
  await page(false);
  await screen.findAllByText("添加服务器");
  expect(screen.queryByText("Gmail")).toBeNull();
  expect(screen.queryByText("Google 日历")).toBeNull();
});
it.each(["邮件", "日程"])("%s 登录必须先说明并等待继续", async (kind) => {
  const open = await page(true);
  await screen.findByText("Gmail");
  const buttons = screen.getAllByText("登录");
  expect(buttons).toHaveLength(2);
  expect(screen.queryByRole("switch")).toBeNull();
  const entry = buttons[kind === "邮件" ? 0 : 1];
  if (!entry) throw Error("登录");
  fireEvent.click(entry);
  await screen.findByText(
    kind + "内容会发给你选用的模型服务商，用来回答你的问题。Nocturne 的开发者看不到。",
  );
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("继续"));
  await screen.findByText("取消登录");
  expect(open).toHaveBeenCalledWith("http://localhost/authorize");
});
