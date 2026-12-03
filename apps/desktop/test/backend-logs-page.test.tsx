// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BackendLogsPage } from "../src/BackendLogsPage";
import { Icon } from "../src/ui";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

/** 单独渲染一个图标，取它的路径，用来比对按钮里画的是哪个图标 */
function iconPath(name: "check" | "more"): string | null {
  const { container, unmount } = render(<Icon name={name} />);
  const d = container.querySelector("path")?.getAttribute("d") ?? null;
  unmount();
  return d;
}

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

it("「刷新」进行中：「更多」转圈、aria-busy、title「读取中…」，可聚焦；结束后恢复", async () => {
  let release: (lines: string[]) => void = () => undefined;
  let calls = 0;
  const fetchStderr = vi.fn(async () => {
    calls += 1;
    if (calls === 1) return ["line one"];
    return new Promise<string[]>((resolve) => {
      release = resolve;
    });
  });
  render(
    <BackendLogsPage
      backends={[{ backendId: 1, label: "对话（常驻）" }]}
      fetchStderr={fetchStderr}
    />,
  );
  await screen.findByText(/line one/);
  const more = within(screen.getByRole("banner")).getByRole("button", {
    name: "更多",
  }) as HTMLButtonElement;
  expect(more.getAttribute("aria-busy")).toBeNull();
  expect(more.querySelector(".spin")).toBeNull();

  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "刷新" }));
  await waitFor(() => expect(more.getAttribute("aria-busy")).toBe("true"));
  expect(more.title).toBe("读取中…");
  expect(more.getAttribute("aria-label")).toBe("更多");
  expect(more.querySelector(".spin")).not.toBeNull();
  expect(more.disabled).toBe(false);
  more.focus();
  expect(document.activeElement).toBe(more);

  await act(async () => {
    release(["line two"]);
  });
  await screen.findByText(/line two/);
  expect(more.getAttribute("aria-busy")).toBeNull();
  expect(more.title).toBe("");
  expect(more.querySelector(".spin")).toBeNull();
});

it("「复制全部」成功后「更多」换成勾、title「已复制」，2 秒后恢复", async () => {
  const checkPath = iconPath("check");
  const morePath = iconPath("more");
  expect(checkPath).not.toBe(morePath);
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(
    <BackendLogsPage
      backends={[{ backendId: 1, label: "对话（常驻）" }]}
      fetchStderr={async () => ["line one"]}
    />,
  );
  await screen.findByText(/line one/);
  const more = within(screen.getByRole("banner")).getByRole("button", {
    name: "更多",
  }) as HTMLButtonElement;
  const drawn = () => more.querySelector("path")?.getAttribute("d") ?? null;
  expect(drawn()).toBe(morePath);
  expect(more.title).toBe("");

  vi.useFakeTimers();
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "复制全部" }));
  await act(async () => {
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenCalledWith("line one");
  expect(drawn()).toBe(checkPath);
  expect(more.title).toBe("已复制");
  expect(more.getAttribute("aria-label")).toBe("更多");
  expect(more.getAttribute("aria-busy")).toBeNull();

  act(() => {
    vi.advanceTimersByTime(1999);
  });
  expect(drawn()).toBe(checkPath);
  expect(more.title).toBe("已复制");
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(drawn()).toBe(morePath);
  expect(more.title).toBe("");
});
