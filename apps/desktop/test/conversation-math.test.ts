import { describe, expect, it } from "vitest";
import type { Token, Tokens } from "marked";

import type { MathToken } from "../src/marked-math";
import { lexMarkdown, lexMarkdownBlocks } from "../src/streaming-markdown";

/** 展平 token 树为 `类型:文本` 列表，便于断言行内结构 */
function flatInline(tokens: readonly Token[]): { type: string; text: string }[] {
  return tokens.map((token) => {
    const tex = (token as { tex?: string }).tex;
    const text = (token as { text?: string }).text;
    return { type: token.type, text: tex ?? text ?? "" };
  });
}

function inlineOf(markdown: string): { type: string; text: string }[] {
  const tokens = lexMarkdown(markdown);
  const first = tokens[0];
  if (first === undefined) return [];
  const inner = (first as Tokens.Paragraph).tokens ?? [first];
  return flatInline(inner);
}

/** 在 token 树里递归找第一个指定类型的 token */
function findToken(tokens: readonly Token[], type: string): Token | undefined {
  for (const token of tokens) {
    if (token.type === type) return token;
    const inner = (token as { tokens?: readonly Token[] }).tokens;
    if (inner !== undefined) {
      const hit = findToken(inner, type);
      if (hit !== undefined) return hit;
    }
    if (token.type === "table") {
      const table = token as Tokens.Table;
      for (const cell of table.header) {
        const hit = findToken(cell.tokens, type);
        if (hit !== undefined) return hit;
      }
      for (const row of table.rows) {
        for (const cell of row) {
          const hit = findToken(cell.tokens, type);
          if (hit !== undefined) return hit;
        }
      }
    }
    if (token.type === "list") {
      for (const item of (token as Tokens.List).items) {
        const hit = findToken(item.tokens, type);
        if (hit !== undefined) return hit;
      }
    }
  }
  return undefined;
}

function mathOf(markdown: string): MathToken | undefined {
  return findToken(lexMarkdown(markdown), "math_inline") as MathToken | undefined;
}

describe("数学 tokenizer（ADR-0126 §1）", () => {
  describe("四种定界符正例", () => {
    it("行内 $…$", () => {
      const tokens = inlineOf("行内 $2^{k/2}$ 结束");
      expect(tokens).toEqual([
        { type: "text", text: "行内 " },
        { type: "math_inline", text: "2^{k/2}" },
        { type: "text", text: " 结束" },
      ]);
    });

    it("行内 \\(…\\)", () => {
      const tokens = inlineOf("行内 \\(a+b\\) 结束");
      expect(tokens).toEqual([
        { type: "text", text: "行内 " },
        { type: "math_inline", text: "a+b" },
        { type: "text", text: " 结束" },
      ]);
    });

    it("块级 $$…$$ 单行", () => {
      const tokens = lexMarkdown("$$x^2$$");
      expect(tokens[0]?.type).toBe("math_block");
      expect((tokens[0] as MathToken).tex).toBe("x^2");
    });

    it("块级 \\[…\\] 单行", () => {
      const tokens = lexMarkdown("\\[x^2\\]");
      expect(tokens[0]?.type).toBe("math_block");
      expect((tokens[0] as MathToken).tex).toBe("x^2");
    });

    it("块级 $$…$$ 跨多行（含 aligned 与 \\\\ 换行）", () => {
      const tex = "\\begin{aligned}\na &= b \\\\\n &= c\n\\end{aligned}";
      const tokens = lexMarkdown(`$$${tex}\n$$`);
      expect(tokens[0]?.type).toBe("math_block");
      expect((tokens[0] as MathToken).tex).toBe(tex);
    });

    it("块级 \\[…\\] 跨多行", () => {
      const tokens = lexMarkdown(
        "\\[\n(a_{p_1-1},b_{p_1-1})=(1,1),\\qquad\n(a_{p_2},b_{p_2})=(2,2).\n\\]",
      );
      expect(tokens[0]?.type).toBe("math_block");
      expect((tokens[0] as MathToken).tex).toContain("(a_{p_2},b_{p_2})=(2,2).");
    });
  });

  describe("单个 $ 的 Pandoc 规则", () => {
    it("$5 到 $20 不识别（金额）", () => {
      expect(inlineOf("预算从 $5 到 $20 元")).toEqual([
        { type: "text", text: "预算从 $5 到 $20 元" },
      ]);
    });

    it("$3/小时 不识别（无合格闭定界）", () => {
      expect(inlineOf("按 $3/小时 计费")).toEqual([{ type: "text", text: "按 $3/小时 计费" }]);
    });

    it("costs $5, or $10 不识别", () => {
      expect(inlineOf("costs $5, or $10 each")).toEqual([
        { type: "text", text: "costs $5, or $10 each" },
      ]);
    });

    it("\\$x 是字面美元符（转义后无数学）", () => {
      const tokens = inlineOf("价格 \\$x 不变");
      expect(tokens.some((t) => t.type === "math_inline")).toBe(false);
      expect(tokens).toEqual([
        { type: "text", text: "价格 " },
        { type: "escape", text: "$" },
        { type: "text", text: "x 不变" },
      ]);
    });

    it("$2^{k/2}$ 识别", () => {
      expect(mathOf("$2^{k/2}$")?.tex).toBe("2^{k/2}");
    });

    it("$m\\ge4$ 识别且反斜杠保留", () => {
      expect(mathOf("$m\\ge4$")?.tex).toBe("m\\ge4");
    });

    it("$a$5 不识别（闭定界右侧紧跟数字）", () => {
      expect(inlineOf("$a$5")).toEqual([{ type: "text", text: "$a$5" }]);
    });

    it("$a$5 与 $b$ 共存时：$a$5 保持字面，$b$ 排版（单遍 lexing 下首个 $ 无法回溯）", () => {
      // marked 的行内 lexing 不可逆：开头 `$a` 的 span 失败后 `$` 已被消费为字面量，
      // 无法像 Pandoc 那样让第一个 `$` 重新充当下一段的开定界。可达的正确语义是
      // `$a$5` 整体字面、`$b$` 正常排版——这也与「$a$5 不识别」一致。
      const types = inlineOf("$a$5 与 $b$ 共存");
      expect(mathOf("$a$5 与 $b$ 共存")?.tex).toBe("b");
      expect(types.find((t) => t.type === "text")?.text).toContain("$a$5");
    });
  });

  describe("排除场景", () => {
    it("行内代码里的定界符不识别", () => {
      const tokens = inlineOf("写成 `$\\alpha$` 时原样");
      expect(tokens).toEqual([
        { type: "text", text: "写成 " },
        { type: "codespan", text: "$\\alpha$" },
        { type: "text", text: " 时原样" },
      ]);
    });

    it("代码围栏里的定界符不识别", () => {
      const tokens = lexMarkdown("```\n$x^2$ 与 \\(\\alpha\\)\n```");
      expect(tokens[0]?.type).toBe("code");
      expect((tokens[0] as Tokens.Code).text).toBe("$x^2$ 与 \\(\\alpha\\)");
    });

    it("链接目标里的定界符不识别", () => {
      const tokens = inlineOf("[x]($a$) 链接");
      expect(tokens[0]?.type).toBe("link");
      expect(tokens.some((t) => t.type === "math_inline")).toBe(false);
    });

    it("自动链接里的定界符不识别", () => {
      const tokens = inlineOf("看 https://example.com/$a$ 里");
      expect(tokens.some((t) => t.type === "math_inline")).toBe(false);
      expect(tokens[1]?.type).toBe("link");
    });
  });

  describe("容器内的行内公式", () => {
    it("列表项内", () => {
      const tokens = lexMarkdown("- 列表项 $x^2$ 内\n- 第二 \\(y\\)");
      const list = tokens[0] as Tokens.List;
      const firstInner = (list.items[0]?.tokens[0] as Tokens.Text)?.tokens ?? [];
      const secondInner = (list.items[1]?.tokens[0] as Tokens.Text)?.tokens ?? [];
      expect(flatInline(firstInner).map((t) => t.type)).toContain("math_inline");
      expect(flatInline(secondInner).map((t) => t.type)).toContain("math_inline");
    });

    it("引用块内", () => {
      const tokens = lexMarkdown("> 引用里 $a$ 与 \\(b\\)");
      const quote = tokens[0] as Tokens.Blockquote;
      const paragraph = quote.tokens[0] as Tokens.Paragraph;
      const types = flatInline(paragraph.tokens).map((t) => t.type);
      expect(types.filter((t) => t === "math_inline")).toHaveLength(2);
    });

    it("表格表头与单元格内", () => {
      const tokens = lexMarkdown("| 列 $x$ | 列2 |\n| --- | --- |\n| \\(y\\) | z |");
      const table = tokens[0] as Tokens.Table;
      expect(flatInline(table.header[0]?.tokens ?? []).map((t) => t.type)).toContain(
        "math_inline",
      );
      expect(flatInline(table.rows[0]?.[0]?.tokens ?? []).map((t) => t.type)).toContain(
        "math_inline",
      );
    });

    it("加粗内的公式保持独立 token", () => {
      const tokens = lexMarkdown("**加粗 $x^2$ 里**");
      const paragraph = tokens[0] as Tokens.Paragraph;
      const strong = paragraph.tokens[0] as Tokens.Strong;
      expect(flatInline(strong.tokens).map((t) => t.type)).toContain("math_inline");
    });
  });

  describe("反斜杠保留", () => {
    it("\\(\\delta_L\\) 的 tex 为 \\delta_L", () => {
      expect(mathOf("\\(\\delta_L\\)")?.tex).toBe("\\delta_L");
    });

    it("数学内容里的转义美元符原样保留", () => {
      expect(mathOf("$a\\$b$ 美元")?.tex).toBe("a\\$b");
    });
  });

  describe("流式未闭合（ADR-0126 §2）", () => {
    it("$$\\sum_{i=1}^n 未闭合时是普通文本 token 且源码完整", () => {
      const tokens = lexMarkdown("正在推导 $f(n)$ 的上界：$$\\sum_{i=1}^n");
      const last = tokens.at(-1);
      expect(last?.type).toBe("text");
      expect(last?.raw).toBe("$$\\sum_{i=1}^n");
    });

    it("补上 $$ 后同一位置变为块级公式 token", () => {
      const tokens = lexMarkdown("正在推导 $f(n)$ 的上界：$$\\sum_{i=1}^n$$");
      const last = tokens.at(-1);
      expect(last?.type).toBe("math_block");
      expect((last as MathToken).tex).toBe("\\sum_{i=1}^n");
    });

    it("\\( 未闭合保留反斜杠（不被 Markdown 转义吃掉）", () => {
      const tokens = lexMarkdown("前提 \\(\\delta_L,\\delta_R 还是");
      const paragraph = tokens[0] as Tokens.Paragraph;
      const last = paragraph.tokens.at(-1);
      expect(last?.type).toBe("text");
      expect(last?.raw).toBe("\\(\\delta_L,\\delta_R 还是");
    });

    it("多行 $$ 未闭合保留换行结构", () => {
      const tokens = lexMarkdown("$$\n\\begin{aligned}\na &= b");
      const text = tokens[0] as Tokens.Text;
      expect(text.type).toBe("text");
      expect(text.raw).toBe("$$\n\\begin{aligned}\na &= b");
      expect(text.tokens?.some((t) => t.type === "br")).toBe(true);
    });

    it("ADR-0128 分块下未闭合公式到达时，前面已定型块的 key/type/sig 不变", () => {
      const before = lexMarkdownBlocks("第一段 $x^2$ 收尾。\n\n", true);
      const streaming = lexMarkdownBlocks("第一段 $x^2$ 收尾。\n\n$$\\sum_{i=1}^n", true);
      expect(before[0]?.key).toBe("b:0");
      expect(streaming[0]?.key).toBe(before[0]?.key);
      expect(streaming[0]?.type).toBe(before[0]?.type);
      expect(streaming[0]?.sig).toBe(before[0]?.sig);
      expect(streaming[1]?.type).toBe("text");
      const closed = lexMarkdownBlocks("第一段 $x^2$ 收尾。\n\n$$\\sum_{i=1}^n$$", true);
      expect(closed[0]?.key).toBe(before[0]?.key);
      expect(closed[0]?.sig).toBe(before[0]?.sig);
      expect(closed[1]?.type).toBe("math_block");
    });

    it("跨行 $$…$$ 在同一块内，不被切进两个块", () => {
      const md = "$$\\begin{aligned}\na &= b \\\\\n &= c\n\\end{aligned}\n$$";
      const blocks = lexMarkdownBlocks(md, false);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.type).toBe("math_block");
    });

    it("跨行 \\[…\\] 在同一块内", () => {
      const md = "\\[\n(a,b)=(1,1)\n\\]";
      const blocks = lexMarkdownBlocks(md, false);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.type).toBe("math_block");
    });
  });

  describe("边界与贪心规则", () => {
    it("行内公式可跨软换行", () => {
      expect(mathOf("公式 $a +\nb$ 跨行")?.tex).toBe("a +\nb");
    });

    it("$$x^2$$abc 闭定界后紧跟文字时不闭合（按源码显示）", () => {
      const tokens = lexMarkdown("$$x^2$$abc");
      expect(tokens[0]?.type).toBe("text");
    });

    it("数学块不吞掉空行后的段落", () => {
      const tokens = lexMarkdown("$$x^2$$\n\n后续段落");
      expect(tokens.filter((t) => t.type !== "space").map((t) => t.type)).toEqual([
        "math_block",
        "paragraph",
      ]);
    });

    it("列表后的独立数学块单独成块", () => {
      const tokens = lexMarkdown("- 项目\n\n$$x^2$$\n\n后续");
      const types = tokens.filter((t) => t.type !== "space").map((t) => t.type);
      expect(types).toEqual(["list", "math_block", "paragraph"]);
    });
  });
});
