import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  escapeMarkdownQuote,
  formatMemoryQuoteLine,
  type DurableEvent,
} from "@nocturne/core/protocol";

import { Markdown } from "../src/Conversation";
import { buildTimeline } from "../src/assistant-ui";
import { decideNotification, NOTIFY_DEFAULTS, sessionMarkFor } from "../src/notify";

afterEach(cleanup);

describe("助理整理记忆的原话 Markdown 渲染（第 13 条）与事件静默（第 20 条）", () => {
  it("带 *、<、反引号、链接、公式、转义符、1) 列表与空行后 4 空格缩进的原话经共用 Markdown 组件渲染后与原文一致", () => {
    const quotes = [
      "以后不要用 *斜体* 或 **粗体**，也别写 _下划线_ 和 ~~删除线~~",
      "报错里有 <script>alert(1)</script> 和 a < b > c",
      "运行 `pnpm test` 或者 ```echo hi``` 都可以",
      "文档看 [官网](https://example.com/docs) 或 https://example.com/a?x=1&y=2 和 www.example.com",
      "邮箱是 alice@example.com，本地路径 C:\\Users\\test\\file.txt",
      "公式原文是 $x^2 + y^2$ 以及 \\(a+b\\) 和 \\[c+d\\]",
      "表格符号 a | b | c 和 ![图片](https://example.com/a.png)",
      "1. 第一项 - 不是列表 # 不是标题",
      "1) 用右括号编号的条目",
    ];
    const multilineQuotes = [
      {
        raw: "步骤如下：\n1) 先跑测试\n2) 再看日志",
        expectedParts: ["2026-12-26：步骤如下：", "1) 先跑测试", "2) 再看日志"],
      },
      {
        raw: "第一段说明\n\n    缩进四格的普通文字",
        expectedParts: ["2026-12-26：第一段说明", "缩进四格的普通文字"],
      },
      {
        raw: "第一段说明\n\n\t制表符缩进的普通文字",
        expectedParts: ["2026-12-26：第一段说明", "制表符缩进的普通文字"],
      },
    ];
    const description =
      "整理文档时，命令行保持 `pnpm test` 写法，链接用 [文档](URL) 形式，不要用 *星号* 或 <尖括号>，1) 保持原样。";
    const body = [
      escapeMarkdownQuote(description),
      "",
      "## 原话",
      "",
      ...quotes.map((q) => formatMemoryQuoteLine("2026-12-26", q)),
      ...multilineQuotes.map((q) => formatMemoryQuoteLine("2026-12-26", q.raw)),
    ].join("\n");

    const openUrl = vi.fn();
    const { container } = render(<Markdown text={body} openUrl={openUrl} />);

    // 结论段（正文第一段）原样显示，不吃掉 [文档](URL)、反引号、星号、尖括号或 1)
    const firstParagraph = container.querySelector("p");
    expect(firstParagraph?.textContent).toBe(description);

    // 列表里只应有最外层原话条目，不应嵌套 <ol> 或代码块 <pre>/<code>
    expect(container.querySelectorAll("ol").length).toBe(0);
    expect(container.querySelectorAll("pre, code").length).toBe(0);
    expect(container.querySelectorAll("a").length).toBe(0);
    expect(container.querySelectorAll("em, strong, del").length).toBe(0);

    const items = [...container.querySelectorAll(":scope > div > ul > li, ul > li")].map(
      (li) => li.textContent ?? "",
    );
    expect(items.length).toBe(quotes.length + multilineQuotes.length);
    for (let i = 0; i < quotes.length; i += 1) {
      expect(items[i]).toBe(`2026-12-26：${quotes[i]}`);
    }
    for (const [i, mq] of multilineQuotes.entries()) {
      const text = items[quotes.length + i] ?? "";
      for (const part of mq.expectedParts) {
        expect(text).toContain(part);
      }
      expect(text).not.toContain("复制");
    }
  });

  it("assistant.memory_consolidated 不触发桌面通知、未读留痕或时间线条目", () => {
    const ev: DurableEvent = {
      type: "assistant.memory_consolidated",
      sessionId: "asst-s1",
      seq: 5,
      time: "2026-12-26T08:00:00.000Z",
      payload: {
        through: { sessionId: "asst-s1", seq: 4 },
        saved: ["briefing-time"],
        deleted: [],
        rejected: 0,
        usage: { inputTokens: 100, outputTokens: 20 },
        model: "fake/fake-1",
      },
    };
    expect(sessionMarkFor(ev)).toBeNull();
    expect(
      decideNotification({
        event: ev,
        prefs: NOTIFY_DEFAULTS,
        live: true,
        watching: false,
        session: { title: "助理" },
        assistant: { name: "助理" },
      }),
    ).toBeNull();
    const timeline = buildTimeline({
      entries: [],
      records: [],
      now: new Date("2026-12-26T09:00:00.000Z"),
    });
    expect(timeline.before.size).toBe(0);
    expect(timeline.tail).toEqual([]);
  });
});
