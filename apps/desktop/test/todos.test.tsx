import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { TodoItem } from "@nocturne/core/protocol";
import { TodoPanel } from "../src/TodoList";
import { Composer } from "../src/Composer";
import { createPrefsStore, PREFS_KEY } from "../src/prefs";

afterEach(() => {
  cleanup();
  localStorage.clear();
});
const items: TodoItem[] = [
  { text: "已完成任务", status: "completed" },
  { text: "正在实现", status: "in_progress" },
  { text: "等待验证", status: "pending" },
];

it("有清单渲染、无清单不渲染；开关在列表下方", () => {
  const { rerender } = render(<TodoPanel items={items} />);
  expect(screen.getByRole("region", { name: "当前任务清单" })).toBeTruthy();
  const list = screen.getByRole("list", { name: "任务清单列表" });
  expect(list.nextElementSibling?.tagName).toBe("BUTTON");
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1");
  rerender(<TodoPanel items={[]} />);
  expect(screen.queryByRole("region", { name: "当前任务清单" })).toBeNull();
});

it("开关隐藏列表、更新 aria-expanded 与 prefs；重新挂载恢复", () => {
  const prefs = createPrefsStore(localStorage);
  const { unmount } = render(<TodoPanel items={items} prefs={prefs} />);
  const toggle = screen.getByRole("button");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.querySelector(".fold-arrow.up")).not.toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("list")).toBeNull();
  expect(JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}")).toMatchObject({
    todosCollapsed: true,
  });
  unmount();
  render(<TodoPanel items={items} prefs={createPrefsStore(localStorage)} />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("list")).toBeTruthy();
  expect(prefs.get().todosCollapsed).toBe(true);
});

it("全部完成开关显示全部完成", () => {
  render(<TodoPanel items={items.map((item) => ({ ...item, status: "completed" }))} />);
  expect(screen.getByRole("button").textContent).toContain("3/3");
  expect(screen.getByText("全部完成").className).toContain("complete");
});

it("草稿不显示常驻清单，会话 Composer 接入清单", () => {
  const props = {
    running: false,
    onSubmit: () => true,
    onInterrupt: () => undefined,
    onSlash: () => true,
    fileRefs: null,
    pickImages: async () => [],
    todos: items,
  };
  const { rerender } = render(<Composer {...props} />);
  expect(screen.queryByRole("region", { name: "当前任务清单" })).toBeNull();
  rerender(<Composer {...props} variant="session" />);
  expect(screen.getByRole("region", { name: "当前任务清单" })).toBeTruthy();
});

it("桌面端经 Composer 切换会话：A 收起，切到 B 点开，再切回 A，A 仍收起", () => {
  const prefs = createPrefsStore(localStorage);
  const baseProps = {
    variant: "session" as const,
    running: false,
    onSubmit: () => true,
    onInterrupt: () => undefined,
    onSlash: () => true,
    fileRefs: null,
    pickImages: async () => [],
    todos: items,
    prefs,
  };
  const toggleButton = () => {
    const button = screen.getByRole("region", { name: "当前任务清单" }).querySelector("button");
    if (button === null) throw new Error("缺少任务清单开关按钮");
    return button;
  };
  const { rerender } = render(<Composer key="a" {...baseProps} sessionId="session-a" />);
  const toggleA = toggleButton();
  expect(toggleA.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(toggleA);
  expect(toggleA.getAttribute("aria-expanded")).toBe("false");

  rerender(<Composer key="b" {...baseProps} sessionId="session-b" />);
  const toggleB = toggleButton();
  expect(toggleB.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggleB);
  expect(toggleB.getAttribute("aria-expanded")).toBe("true");

  rerender(<Composer key="a" {...baseProps} sessionId="session-a" />);
  expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
});

it("B 第一次显示清单时采用最近一次选择并立即记下，之后在 A 点击不影响 B", () => {
  const prefs = createPrefsStore(localStorage);
  const baseProps = {
    variant: "session" as const,
    running: false,
    onSubmit: () => true,
    onInterrupt: () => undefined,
    onSlash: () => true,
    fileRefs: null,
    pickImages: async () => [],
    prefs,
  };
  const toggleButton = () => {
    const button = screen.getByRole("region", { name: "当前任务清单" }).querySelector("button");
    if (button === null) throw new Error("缺少任务清单开关按钮");
    return button;
  };
  // A 收起，最近一次选择变为收起
  const { rerender } = render(
    <Composer key="a1" {...baseProps} sessionId="session-a" todos={items} />,
  );
  fireEvent.click(toggleButton());
  expect(prefs.get().todosCollapsed).toBe(true);

  // B 先没有清单（不记录），随后首次出现清单时采用最近一次选择（收起）并立即记下
  rerender(<Composer key="b1" {...baseProps} sessionId="session-b" todos={[]} />);
  expect(prefs.get().todosCollapsedSessions?.["session-b"]).toBeUndefined();
  rerender(<Composer key="b1" {...baseProps} sessionId="session-b" todos={items} />);
  expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
  expect(prefs.get().todosCollapsedSessions?.["session-b"]).toBe(true);

  // 切回 A 点开，最近一次选择变为展开，但 B 已记下，切回 B 仍收起
  rerender(<Composer key="a2" {...baseProps} sessionId="session-a" todos={items} />);
  fireEvent.click(toggleButton());
  expect(prefs.get().todosCollapsed).toBe(false);
  rerender(<Composer key="b2" {...baseProps} sessionId="session-b" todos={items} />);
  expect(toggleButton().getAttribute("aria-expanded")).toBe("false");
});

it("只有旧的 todosCollapsed 时升级后新会话沿用该选择，之后按会话独立", () => {
  localStorage.setItem(PREFS_KEY, JSON.stringify({ todosCollapsed: true }));
  const prefs = createPrefsStore(localStorage);
  const { rerender } = render(<TodoPanel items={items} prefs={prefs} sessionId="legacy-a" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  // legacy-a 首次显示已记下为收起
  expect(prefs.get().todosCollapsedSessions).toEqual({ "legacy-a": true });
  rerender(<TodoPanel items={items} prefs={prefs} sessionId="legacy-b" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  rerender(<TodoPanel items={items} prefs={prefs} sessionId="legacy-a" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
});

it("清单更新、清空后又有新清单，当前会话收起状态不变；重新读取存储后仍在", () => {
  const prefs = createPrefsStore(localStorage);
  const { rerender, unmount } = render(
    <TodoPanel items={items} prefs={prefs} sessionId="session-a" />,
  );
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  // 清单更新
  rerender(
    <TodoPanel
      items={[...items, { text: "新增事项", status: "pending" }]}
      prefs={prefs}
      sessionId="session-a"
    />,
  );
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  // 清空后再出现新清单
  rerender(<TodoPanel items={[]} prefs={prefs} sessionId="session-a" />);
  expect(screen.queryByRole("region", { name: "当前任务清单" })).toBeNull();
  rerender(
    <TodoPanel
      items={[{ text: "新一轮任务", status: "in_progress" }]}
      prefs={prefs}
      sessionId="session-a"
    />,
  );
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  // 模拟重启重新读取存储
  unmount();
  render(
    <TodoPanel
      items={[{ text: "新一轮任务", status: "in_progress" }]}
      prefs={createPrefsStore(localStorage)}
      sessionId="session-a"
    />,
  );
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
});

it("存储损坏或写入抛错时不报错，退回默认且本次运行点击有效", () => {
  localStorage.setItem(PREFS_KEY, "{broken");
  const brokenStorage = {
    length: 0,
    clear: () => undefined,
    key: () => null,
    removeItem: () => undefined,
    getItem: () => "{broken",
    setItem: () => {
      throw new Error("quota");
    },
  } as Storage;
  const prefs = createPrefsStore(brokenStorage);
  const { rerender } = render(<TodoPanel items={items} prefs={prefs} sessionId="session-a" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  expect(prefs.persistent).toBe(false);
  rerender(<TodoPanel items={items} prefs={prefs} sessionId="session-b" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("true");
  rerender(<TodoPanel items={items} prefs={prefs} sessionId="session-a" />);
  expect(screen.getByRole("button").getAttribute("aria-expanded")).toBe("false");
});
