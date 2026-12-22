import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RpcSession } from "@nocturne/rpc/client";
import { QuestionCard, PermissionCard } from "../src/Conversation";
import { PluginsPage } from "../src/PluginsPage";
import { McpPage } from "../src/McpPage";
import { fakeServer, withInit } from "./fake-server";
afterEach(cleanup);
it.each([false, true])("Google 提问离开后仍可答复，同时挂载另一端=%s", async (other) => {
  const respondQuestion = vi.fn<RpcSession["respondQuestion"]>().mockResolvedValue(undefined);
  const pending = {
    requestId: "q",
    callId: "c",
    questions: [
      {
        externalMarkdown: true as const,
        header: "Gmail",
        question: "**发送邮件？**",
        options: [{ label: "发送" }, { label: "拒绝" }],
      },
    ],
  };
  const mount = () =>
    render(
      <QuestionCard pending={pending} session={{ respondQuestion } as unknown as RpcSession} />,
    );
  const first = mount();
  if (other) mount();
  first.unmount();
  await Promise.resolve();
  expect(respondQuestion).not.toHaveBeenCalled();
  if (!other) mount();
  fireEvent.click(screen.getByText("发送"));
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  expect(respondQuestion).toHaveBeenCalledWith("q", { answers: [{ selected: ["发送"] }] });
});
it("Google 写确认只显示操作与内容", () => {
  render(
    <PermissionCard
      pending={{
        requestId: "r",
        callId: "c",
        toolName: "mcp__google_gmail__send_message",
        subjects: [
          {
            kind: "mcp",
            target: "google_gmail/send_message",
            builtinAccess: "write",
            builtinAction: "Gmail · 发送邮件",
            detail: "主题：测试",
          },
        ],
        reason: "允许一次",
        options: ["allow_once", "deny"],
      }}
      cwd="Z:/test"
    />,
  );
  expect(screen.getByText("Gmail · 发送邮件")).toBeTruthy();
  expect(screen.getByText("主题：测试")).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/google_gmail|send_message|调用 MCP/u);
});
async function page(enabled: boolean, mcp = false) {
  const openUrl = vi.fn(async () => undefined);
  const f = fakeServer(
    withInit({
      "mcp.describeMcpServers": {
        servers: [],
        warnings: [],
      },
      "plugins.describePlugins": {
        warnings: [],
        plugins: enabled
          ? ["gmail", "calendar"].map((id) => ({
              id: "nocturne:google-" + id + "@builtin",
              host: "nocturne",
              name: "google-" + id,
              displayName: id === "gmail" ? "Gmail" : "Google 日历",
              source: "builtin",
              state: "on",
              marketplace: "builtin",
              root: "",
              version: "",
              hooks: [],
              unsupported: [],
              skills: [],
              warnings: [],
              mcpServers: [
                {
                  id: "google_" + id,
                  consent: id === "gmail" ? "mail" : "calendar",
                  needsLogin: true,
                  loggedIn: false,
                },
              ],
            }))
          : [],
      },
      "skills.describeSkills": { skills: [] },
      "provider.describeProviderSetup": { credential: { backend: { available: true } } },
      "mcp.startLogin": { loginId: "fake", authorizeUrl: "http://localhost/authorize" },
      "mcp.cancelLogin": null,
    }),
  );
  await f.initialize();
  render(
    !mcp ? (
      <PluginsPage client={f.client} openUrl={openUrl} version={0} openDirectory={vi.fn()} />
    ) : (
      <McpPage
        client={f.client}
        openUrl={openUrl}
        version={0}
        onChanged={() => undefined}
        workspaceRoot={undefined}
      />
    ),
  );
  return openUrl;
}
it("无客户端不展示 Google", async () => {
  await page(false, true);
  await screen.findAllByText("添加服务器");
  expect(screen.queryByText("Gmail")).toBeNull();
  expect(screen.queryByText("Google 日历")).toBeNull();
});
it.each(["邮件", "日程"])("%s 登录必须先说明并等待继续", async (kind) => {
  const open = await page(true);
  await screen.findByText("Gmail");
  const buttons = screen.getAllByText("登录");
  expect(buttons).toHaveLength(2);
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  const entry = buttons[kind === "邮件" ? 0 : 1];
  if (!entry) throw Error("登录");
  fireEvent.click(entry);
  await screen.findByText(
    kind + "内容会发给你选用的模型服务商，用来回答你的问题。Nocturne 的开发者看不到。",
  );
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "取消" }));
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("继续"));
  await screen.findByText("取消登录");
  expect(open).toHaveBeenCalledWith("http://localhost/authorize");
});

it("MCP 只在来自插件中列出启用的服务器", async () => {
  await page(true, true);
  await screen.findByText("来自插件");
  expect(screen.getAllByText("Gmail")).toHaveLength(1);
  expect(screen.getAllByText("Google 日历")).toHaveLength(1);
  expect(screen.getAllByText("登录")).toHaveLength(2);
});
it("插件详情页登录也先询问", async () => {
  const open = await page(true);
  fireEvent.click(await screen.findByText("Gmail"));
  await screen.findByText("MCP 服务器");
  fireEvent.click(screen.getByText("登录"));
  await screen.findByText("隐私政策");
  expect(open).not.toHaveBeenCalled();
});
