import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// 本文件内从不渲染含公式的消息：mock 工厂的调用次数就是动态 import 是否发生的证据
const loadState = { count: 0 };
vi.mock("katex", () => {
  loadState.count += 1;
  return {
    default: {
      render: vi.fn(),
      renderToString: vi.fn(),
      ParseError: class ParseError extends Error {},
      version: "0.19.1-mock",
    },
  };
});

import { Markdown } from "../src/Conversation";

afterEach(() => {
  cleanup();
});

const openUrl = vi.fn();

describe("无公式会话不加载 KaTeX（ADR-0126 §3）", () => {
  it("普通文本、代码、表格、链接消息不触发 katex 动态导入", async () => {
    const { container } = render(
      <Markdown
        text={
          "普通文字 $5 到 $20 金额。\n\n```js\nconst x = 1;\n```\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n[链接](https://example.com) 与 `代码`"
        }
        openUrl={openUrl}
      />,
    );
    // 冲刷掉全部同步布局 effect 与微任务；MathTex 的加载触发点是 useLayoutEffect，
    // 若存在公式 token，import() 在 render 提交时就会同步发起
    await act(async () => undefined);
    expect(container.querySelector(".math-inline")).toBeNull();
    expect(container.querySelector(".math-display")).toBeNull();
    expect(loadState.count).toBe(0);
  });
});
