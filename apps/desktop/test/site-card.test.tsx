import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PendingPermission } from "@nocturne/core/protocol";
import { PermissionCard } from "../src/Conversation";

const pending: PendingPermission = {
  toolName: "mcp__user_browser__open",
  requestId: "website",
  callId: "call",
  subjects: [{ kind: "site", target: "example.org:8080" }],
  reason: "",
  options: ["allow_session", "allow_always", "deny"],
};
afterEach(cleanup);
it.each([
  ["本会话允许", { decision: "allow", remember: "session" }],
  ["始终允许 example.org:8080", { decision: "allow", remember: "always" }],
  ["拒绝", { decision: "deny" }],
] as const)("网站确认 %s", async (label, expected) => {
  const respond = vi.fn(async () => undefined);
  render(<PermissionCard pending={pending} onRespond={respond} cwd="Z:/project" />);
  expect(screen.getByText("操作网页")).toBeTruthy();
  expect(screen.getByText("example.org:8080")).toBeTruthy();
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    expect.stringContaining("本会话允许"),
    expect.stringContaining("始终允许 example.org:8080"),
    expect.stringContaining("拒绝"),
  ]);
  fireEvent.click(screen.getByText(label));
  await waitFor(() => expect(respond).toHaveBeenCalledWith(expected));
});
it("手机对未知类别保留主机名和可用选项", () => {
  const unknown = {
    ...pending,
    subjects: [{ kind: "future", target: "example.org:8080" }],
  } as unknown as PendingPermission;
  render(<PermissionCard pending={unknown} hidePersistentPermissions cwd="Z:/project" />);
  expect(screen.getByText("example.org:8080")).toBeTruthy();
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual([
    expect.stringContaining("本会话允许"),
    expect.stringContaining("拒绝"),
  ]);
});
