import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImportPage } from "../src/ImportPage";
afterEach(cleanup);
const rows = [
  { id: "a", title: "Alpha", cwd: "/demo/x", updatedAt: 1 },
  { id: "b", title: "Beta", cwd: "/demo/y", updatedAt: 2 },
  { id: "c", title: "Gamma", cwd: "/demo/x", updatedAt: 3 },
];
it("来源切换、空列表、搜索和项目与行的时间排序", async () => {
  const { container } = render(
    <ImportPage
      runtime={{
        listImportableSessions: async (s) => (s === "codex" ? [] : rows),
        importSession: vi.fn(),
      }}
      onOpen={vi.fn()}
    />,
  );
  await screen.findByText("Gamma");
  expect(Array.from(container.querySelectorAll(".ghead h2"), (e) => e.textContent)).toEqual([
    "x",
    "y",
  ]);
  expect(Array.from(container.querySelectorAll(".archive-open"), (e) => e.textContent)).toEqual([
    "Gamma",
    "Alpha",
    "Beta",
  ]);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "ALPH" } });
  expect(screen.queryByText("Beta")).toBeNull();
  expect(screen.getByText("Alpha")).toBeTruthy();
  fireEvent.click(screen.getByText("Codex"));
  await screen.findByText("没有可导入的会话");
  fireEvent.click(screen.getByText("Claude Code"));
  await screen.findByText("Beta");
});
it("导入中禁用、原文显示失败、重试后打开", async () => {
  const open = vi.fn();
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => {
    fail = reject;
  });
  const run = vi
    .fn()
    .mockReturnValueOnce(pending)
    .mockResolvedValue({ sessionId: "native", skipped: 0 });
  render(
    <ImportPage
      runtime={{ listImportableSessions: async () => rows.slice(0, 1), importSession: run }}
      onOpen={open}
    />,
  );
  fireEvent.click(await screen.findByText("导入"));
  expect(screen.getByRole("button", { name: "导入中" }).hasAttribute("disabled")).toBe(true);
  fail(Error("fixture failure"));
  await screen.findByText("fixture failure");
  fireEvent.click(screen.getByText("导入"));
  fireEvent.click(await screen.findByText("打开"));
  expect(open).toHaveBeenCalledWith("native");
  expect(screen.queryByText("fixture failure")).toBeNull();
});
