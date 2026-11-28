import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// mock KaTeX 动态导入：统计加载次数、spy render 调用、验证不使用 renderToString
const renderSpy = vi.fn((tex: string, el: HTMLElement) => {
  const span = el.ownerDocument.createElement("span");
  span.className = "katex";
  span.textContent = tex;
  el.appendChild(span);
});
const renderToStringSpy = vi.fn(() => "<span>should-never-be-used</span>");
const loadState = { count: 0 };

vi.mock("katex", () => {
  loadState.count += 1;
  return {
    default: {
      render: (tex: string, el: HTMLElement) => renderSpy(tex, el),
      renderToString: (tex: string) => renderToStringSpy(tex),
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

describe("KaTeX 加载与调用约束（ADR-0126 §3）", () => {
  it("排版调用 katex.render，不调用 renderToString", async () => {
    renderSpy.mockClear();
    renderToStringSpy.mockClear();
    const { container } = render(<Markdown text={"公式 $x^2$"} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    });
    expect(renderSpy).toHaveBeenCalled();
    expect(renderToStringSpy).not.toHaveBeenCalled();
    // render 的第二个参数是真实 DOM 元素
    const el = renderSpy.mock.calls[0]?.[1];
    expect(el instanceof HTMLElement).toBe(true);
  });

  it("同一 tex 重复渲染父组件时不重复排版（memo）", async () => {
    renderSpy.mockClear();
    const text = "公式 $x^2$ 与文字";
    const { rerender, container } = render(<Markdown text={text} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    });
    const callsAfterFirst = renderSpy.mock.calls.length;
    expect(callsAfterFirst).toBe(1);
    rerender(<Markdown text={text} openUrl={openUrl} />);
    rerender(<Markdown text={text} openUrl={openUrl} />);
    expect(renderSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it("静态扫描：新增数学代码不使用 renderToString / dangerouslySetInnerHTML / innerHTML", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const files = ["src/MathTex.tsx", "src/math-katex.ts", "src/marked-math.ts"];
    for (const file of files) {
      const src = fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
      expect(src).not.toMatch(/renderToString|dangerouslySetInnerHTML|innerHTML/);
    }
  });
});
