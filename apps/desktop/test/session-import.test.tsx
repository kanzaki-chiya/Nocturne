import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ImportPage } from "../src/ImportPage";
afterEach(cleanup);
const rows = [
  { id: "a", title: "Alpha", cwd: "/demo/x", updatedAt: 1 },
  { id: "b", title: "Beta", cwd: "/demo/y", updatedAt: 2 },
  { id: "c", title: "Gamma", cwd: "/demo/x", updatedAt: 3 },
];
it("首次请求与重试显示正在加载，读取失败显示原因并可重试", async () => {
  const list = vi.fn().mockRejectedValueOnce(Error("读取失败")).mockResolvedValueOnce(rows);
  render(
    <ImportPage
      runtime={{ listImportableSessions: list, importSession: vi.fn() }}
      onOpen={vi.fn()}
    />,
  );
  expect(screen.getByLabelText("正在加载").classList.contains("sp-spinner")).toBe(true);
  expect((await screen.findByRole("alert")).textContent).toContain("读取失败");
  expect(screen.queryByText("没有可导入的会话")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(screen.getByLabelText("正在加载")).toBeTruthy();
  await screen.findByText("Gamma");
  expect(screen.queryByLabelText("正在加载")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
it("重新进入与切回来源时保留各自列表并静默更新，刷新失败保留原行", async () => {
  const list = vi
    .fn()
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(rows.slice(0, 1))
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(Error("刷新失败"));
  const runtime = { listImportableSessions: list, importSession: vi.fn() };
  const page = (active: boolean) => (
    <ImportPage runtime={runtime} active={active} onOpen={vi.fn()} />
  );
  const view = render(page(true));
  await screen.findByText("Gamma");
  view.rerender(page(false));
  view.rerender(page(true));
  expect(screen.getByText("Gamma")).toBeTruthy();
  expect(screen.queryByLabelText("正在加载")).toBeNull();
  await screen.findByText("Alpha");
  fireEvent.click(screen.getByText("Codex"));
  expect(screen.queryByText("Alpha")).toBeNull();
  await screen.findByText("没有可导入的会话");
  fireEvent.click(screen.getByText("Claude Code"));
  expect(screen.getByText("Alpha")).toBeTruthy();
  expect(screen.queryByText("Gamma")).toBeNull();
  expect(screen.queryByLabelText("正在加载")).toBeNull();
  await screen.findByRole("alert");
  expect(screen.getByText("Alpha")).toBeTruthy();
});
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
