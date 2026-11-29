import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionView, reduceSessionView, type RuntimeEvent } from "@nocturne/core/protocol";
import type { RpcSession } from "@nocturne/rpc/client";

import { Conversation, Markdown } from "../src/Conversation";
import { MathTex } from "../src/MathTex";
import { createAttachmentImageSource } from "../src/attachment-images";

afterEach(() => {
  cleanup();
});

const openUrl = vi.fn();

/** 断言 a 在文档序中位于 b 之前（a 后随 b） */
function expectBefore(a: Element | null | undefined, b: Element | null | undefined) {
  expect(a).not.toBeNull();
  expect(b).not.toBeNull();
  if (a == null || b == null) return;
  expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

async function renderInlineMath(markdown: string) {
  const view = render(<Markdown text={markdown} openUrl={openUrl} />);
  await waitFor(() => {
    expect(view.container.querySelector(".math-inline .katex")).not.toBeNull();
  });
  return view;
}

/** 真正排版完成后（state=rendered）的等待：源码回退消失 */
async function waitRendered(container: HTMLElement) {
  await waitFor(() => {
    expect(container.querySelector(".math-inline .katex")).not.toBeNull();
    expect(container.querySelector(".math-src")).toBeNull();
    expect(container.querySelector(".math-bad")).toBeNull();
  });
}

describe("行内公式与相邻标点不断行（ADR-0126 §4 修订）", () => {
  it("公式后接「。」：标点绑进末段原子单元，与最后一个 base 同处一个 nowrap 单元", async () => {
    const { container } = await renderInlineMath(
      "邻接矩阵的谱半径为 $\\lambda_{\\max} = 2$。下一句",
    );
    await waitRendered(container);
    const unit = container.querySelector(".math-punct-unit");
    expect(unit).not.toBeNull();
    const punct = unit?.querySelector(".math-punct");
    expect(punct?.textContent).toBe("。");
    // 标点不在 KaTeX 字体层叠内（保持正文字体）
    expect(punct?.closest(".katex")).toBeNull();
    // 末段 base（含 2）在单元内，且在标点之前
    const unitBases = unit?.querySelectorAll(".katex-base") ?? [];
    expect(unitBases.length).toBe(1);
    expect(unitBases[0]?.textContent).toContain("2");
    expectBefore(unitBases[0], punct);
    // 公式其余部分仍在原 .katex-html 里（λmax= 段），即没有把整段公式包进一个单元
    const inline = container.querySelector(".math-inline");
    const rootHtml = inline?.querySelector(":scope > span > .katex > .katex-html");
    expect(rootHtml?.querySelectorAll(":scope > .katex-base").length).toBe(1);
    // 文本流里不再重复出现「。」（标点只在单元内一份）
    expect(inline?.parentElement?.textContent?.match(/。/g)?.length).toBe(1);
    // 单元是 inline-block + nowrap（css 类绑定，jsdom 无布局但断言类存在）
    expect(unit?.className).toBe("math-punct-unit");
  });

  it("公式后接「，」「.」「)」同样绑定", async () => {
    for (const punct of ["，", ".", ")"]) {
      const { container, unmount } = await renderInlineMath(`结果 $x^2$${punct}继续`);
      await waitRendered(container);
      const unit = container.querySelector(".math-punct-unit");
      expect(unit?.querySelector(".math-punct")?.textContent).toBe(punct);
      unmount();
    }
  });

  it("连续标点（。」）整体绑定为一个收尾单元", async () => {
    const { container } = await renderInlineMath("数值 $x$。」结束");
    await waitRendered(container);
    expect(container.querySelector(".math-punct-unit .math-punct")?.textContent).toBe("。」");
  });

  it("公式前接「（」：开括号绑进首段单元，位于第一个 base 之前", async () => {
    const { container } = await renderInlineMath("填充文本（$x^2$）之后");
    await waitRendered(container);
    // $x^2$ 只有一段 base，两侧标点合并进同一个单元，不额外损失可断行性
    const units = [...container.querySelectorAll(".math-punct-unit")];
    expect(units.length).toBe(1);
    const unit = units[0];
    const puncts = unit === undefined ? [] : [...unit.querySelectorAll(".math-punct")];
    expect(puncts.map((p) => p.textContent)).toEqual(["（", "）"]);
    const base = unit?.querySelector(".katex-base");
    expect(base).not.toBeNull();
    // 顺序：开括号 → base → 闭括号
    expectBefore(puncts[0], base);
    expectBefore(base, puncts[1]);
  });

  it("多段公式两侧标点分别绑进首、尾两个单元", async () => {
    const { container } = await renderInlineMath("填充文本（$a = b$）之后");
    await waitRendered(container);
    const units = [...container.querySelectorAll(".math-punct-unit")];
    expect(units.length).toBe(2);
    const leadUnit = units[0];
    const puncts = leadUnit === undefined ? [] : [...leadUnit.querySelectorAll(".math-punct")];
    expect(puncts.length).toBe(1);
    expect(puncts[0]?.textContent).toBe("（");
    const base = leadUnit?.querySelector(".katex-base");
    expect(base).not.toBeNull();
    expectBefore(puncts[0], base);
    const trailUnit = units[1];
    const trailPunct = trailUnit?.querySelector(".math-punct");
    expect(trailPunct?.textContent).toBe("）");
    const trailBase = trailUnit?.querySelector(".katex-base");
    expect(trailBase).not.toBeNull();
    expectBefore(trailBase, trailPunct);
  });

  it("公式与标点之间有空格时不绑定", async () => {
    const { container } = await renderInlineMath("结果 $x^2$ 。继续");
    await waitRendered(container);
    expect(container.querySelector(".math-punct-unit")).toBeNull();
    expect(container.querySelector(".math-punct")).toBeNull();
  });

  it("长公式内部断行点保留：只有末段进单元，其余 base 留在原 .katex-html", async () => {
    const { container } = await renderInlineMath("推导 $a + b + c + d + e + f = g$。结束");
    await waitRendered(container);
    const inline = container.querySelector(".math-inline");
    // 长公式有多个 base；移走末段后原位应还剩多个
    const rootHtml = inline?.querySelector(":scope > span > .katex > .katex-html");
    const remaining = rootHtml?.querySelectorAll(":scope > .katex-base").length ?? 0;
    expect(remaining).toBeGreaterThanOrEqual(2);
    // 单元内只有一段
    expect(container.querySelectorAll(".math-punct-unit .katex-base").length).toBe(1);
  });

  it("加载中状态：标点作为普通文本紧邻源码回退（kinsoku 自然绑定），不产生单元", async () => {
    // 渲染后不做 await，此时 KaTeX 动态导入尚未完成，处于 loading 回退
    const { container } = render(
      <Markdown text={"邻接矩阵的谱半径为 $\\lambda_{\\max} = 2$。下一句"} openUrl={openUrl} />,
    );
    const src = container.querySelector(".math-src");
    expect(src).not.toBeNull();
    // 标点直接在源码之后（同一文本流，非原子边界）
    expect(src?.nextSibling?.textContent).toBe("。");
    expect(container.querySelector(".math-punct-unit")).toBeNull();
    // 排版完成后切换为单元绑定
    await waitRendered(container);
    expect(container.querySelector(".math-punct-unit")).not.toBeNull();
    expect(container.querySelector(".math-src")).toBeNull();
  });

  it("失败回退状态：标点紧邻错误源码，不产生单元", async () => {
    const { container } = render(<Markdown text={"前文 $\\frac{a}{$。后文"} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-bad")).not.toBeNull();
    });
    const bad = container.querySelector(".math-bad");
    expect(bad?.nextSibling?.textContent).toBe("。");
    expect(container.querySelector(".math-punct-unit")).toBeNull();
  });

  it("标点落在加粗等其他 token 里时不处理（不绑定、不吞字）", async () => {
    const { container } = await renderInlineMath("结果 $x^2$ **加粗。** 继续");
    await waitRendered(container);
    // 加粗里的句号原样保留，未被拆分
    const strong = container.querySelector("strong");
    expect(strong?.textContent).toBe("加粗。");
    expect(container.querySelector(".math-punct-unit")).toBeNull();
  });

  it("整条消息复制得到原始 Markdown（标点不丢、无附加字符）", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const session = {
      id: "math-punct-copy",
      resolveFiles: vi.fn(() => Promise.resolve([])),
      readAttachment: vi.fn(() =>
        Promise.resolve({ data: new Uint8Array(), mimeType: "text/plain", bytes: 0 }),
      ),
      respondPermission: vi.fn(() => Promise.resolve()),
      respondSubagentPermission: vi.fn(() => Promise.resolve()),
      respondQuestion: vi.fn(() => Promise.resolve()),
    } as unknown as RpcSession;
    const body = "邻接矩阵的谱半径为 $\\lambda_{\\max} = 2$。（$x^2$）同理。";

    const view = createSessionView();
    let seq = 1;
    const emit = (ev: Record<string, unknown>) => {
      reduceSessionView(view, {
        time: "2026-11-29T10:00:00.000Z",
        ...(ev.durable === true ? { seq: seq++ } : {}),
        ...ev,
      } as unknown as RuntimeEvent);
    };
    emit({ type: "turn.started", durable: true, turnId: "t1", payload: { turnIndex: 1 } });
    emit({
      type: "message.user",
      durable: true,
      turnId: "t1",
      payload: { messageId: "u1", content: [{ type: "text", text: "复制测试" }] },
    });
    emit({
      type: "message.assistant",
      durable: true,
      turnId: "t1",
      payload: {
        messageId: "m1",
        content: [{ type: "text", text: body }],
        toolCalls: [],
        model: { provider: "fake", model: "fake-1" },
        finishReason: "stop",
      },
    });
    emit({
      type: "turn.completed",
      durable: true,
      turnId: "t1",
      payload: {
        turnIndex: 1,
        reason: "done",
        steps: 1,
        usage: { inputTokens: 1, outputTokens: 2 },
      },
    });

    const { container } = render(
      <Conversation
        session={session}
        view={view}
        openUrl={openUrl}
        cwd="Z:/project"
        subscribeEvents={() => () => undefined}
        images={createAttachmentImageSource()}
        busy={false}
      />,
    );
    await waitFor(() => {
      expect(container.querySelector(".math-punct-unit")).not.toBeNull();
    });

    const { fireEvent, screen } = await import("@testing-library/react");
    fireEvent.click(screen.getByRole("button", { name: "复制回复" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(body));
  });

  it("DOM 文本不含 U+2060 等附加字符，标点在可选择的文本树里各出现一次", async () => {
    const { container } = await renderInlineMath("谱半径为 $\\lambda_{\\max} = 2$。（$x^2$）。");
    await waitRendered(container);
    const text = container.textContent ?? "";
    expect(text).not.toContain("⁠");
    expect(text.match(/。/g)?.length).toBe(2);
    expect(text.match(/（/g)?.length).toBe(1);
    expect(text.match(/）/g)?.length).toBe(1);
    // aria-hidden 不丢：拼接单元不出现在辅助技术重复朗读路径
    const unitHtml = container.querySelector(".math-punct-unit .katex-html");
    expect(unitHtml?.getAttribute("aria-hidden")).toBe("true");
  });

  it("重复渲染不产生重复单元（memo + 清理）", async () => {
    const text = "结果 $x^2$。继续";
    const { container, rerender } = render(<Markdown text={text} openUrl={openUrl} />);
    await waitFor(() => {
      expect(container.querySelector(".math-punct-unit")).not.toBeNull();
    });
    rerender(<Markdown text={text} openUrl={openUrl} />);
    rerender(<Markdown text={text} openUrl={openUrl} />);
    // 等待所有排版 effect 链冲刷一轮；期间若清理失效会短暂出现两份单元
    await vi.waitFor(
      () => {
        expect(container.querySelectorAll(".math-punct-unit").length).toBe(1);
      },
      { timeout: 2000 },
    );
  });
});

describe("流式中标点后到不闪源码（ADR-0126 §2 / ADR-0128）", () => {
  it("已排好的公式只有 trail 变化时：不插入源码节点、容器不被清空", async () => {
    // 先渲染无标点的公式并等排版完成（KaTeX 已加载，模拟流式中的稳定帧）
    const view = render(
      <MathTex tex={"\\lambda_{\\max} = 2"} display={false} source={"$\\lambda_{\\max} = 2$"} />,
    );
    const host = view.container.querySelector(".math-inline");
    expect(host).not.toBeNull();
    await waitFor(() => {
      expect(host?.querySelector(".katex")).not.toBeNull();
      expect(host?.querySelector(".math-src")).toBeNull();
    });

    // MutationObserver 旁观整个 trail 变化过程：
    // 记录 .math-src/.math-bad 是否被插入过，以及容器（排版产物宿主）是否被清空过
    const inner = host?.querySelector("span");
    const events: string[] = [];
    const childCounts: number[] = [];
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes) {
          if (node instanceof Element) {
            if (node.classList.contains("math-src") || node.querySelector?.(".math-src")) {
              events.push("inserted:.math-src");
            }
            if (node.classList.contains("math-bad") || node.querySelector?.(".math-bad")) {
              events.push("inserted:.math-bad");
            }
          }
        }
        if (rec.target === inner && rec.type === "childList") {
          childCounts.push(inner.childNodes.length);
        }
      }
    });
    if (host) observer.observe(host, { childList: true, subtree: true });

    // 模拟流式：下一个分片带来「。」——rerender 自身属同步提交（rerender 内置 act
    // 只包裹同步部分），之后的排版/绑定链不整体包 act，waitFor 逐次轮询微任务边界
    view.rerender(
      <MathTex
        tex={"\\lambda_{\\max} = 2"}
        display={false}
        source={"$\\lambda_{\\max} = 2$"}
        trail={"。"}
      />,
    );

    await waitFor(() => {
      expect(host?.querySelector(".math-punct-unit .math-punct")?.textContent).toBe("。");
    });
    // 让可能的滞后微任务全部冲刷，确保观察覆盖整个异步过程
    await vi.waitFor(
      () => {
        expect(host?.querySelector(".math-src")).toBeNull();
      },
      { timeout: 1000 },
    );
    observer.disconnect();

    // 打印原始观察结果（报告引用）
    console.log("FLICKER-OBSERVE", JSON.stringify({ events, childCounts }));

    expect(
      events,
      `流式 trail 变化过程中不应插入源码回退节点，实际事件: ${events.join(",")}`,
    ).toEqual([]);
    expect(
      childCounts.some((c) => c === 0),
      `排版容器不应被清空过，childCounts: ${childCounts.join(",")}`,
    ).toBe(false);
  });
});
