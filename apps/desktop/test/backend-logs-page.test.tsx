// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BackendLogsPage } from "../src/BackendLogsPage";

afterEach(cleanup);

it("页头是后台下拉 + 更多，刷新与复制全部在更多菜单里", async () => {
  const fetchStderr = vi.fn(async () => ["line one", "line two"]);
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(
    <BackendLogsPage
      backends={[{ backendId: 1, label: "对话（常驻）" }]}
      fetchStderr={fetchStderr}
    />,
  );
  await screen.findByText(/line one/);
  const header = screen.getByRole("banner");
  expect(within(header).getByRole("combobox", { name: "后台" })).toBeTruthy();
  expect(within(header).queryByRole("button", { name: "刷新" })).toBeNull();
  expect(within(header).queryByRole("button", { name: "复制全部" })).toBeNull();
  const more = within(header).getByRole("button", { name: "更多" });

  fireEvent.click(more);
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
    "刷新",
    "复制全部",
  ]);
  fireEvent.click(screen.getByRole("menuitem", { name: "刷新" }));
  await waitFor(() => expect(fetchStderr).toHaveBeenCalledTimes(2));
  expect(document.activeElement).toBe(more);

  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "复制全部" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("line one\nline two"));
});
