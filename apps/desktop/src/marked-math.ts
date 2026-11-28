/**
 * 会话 Markdown 数学公式 tokenizer（ADR-0126 §1）。
 *
 * 以 marked 扩展实现行内 `$…$` / `\(…\)` 与块级 `$$…$$` / `\[…\]` 四种定界符，
 * 产出独立 token（`math_inline` / `math_block`）。扩展 tokenizer
 * 在内置 `escape` 之前运行，因此数学内容里的反斜杠不会被 Markdown 转义消费。
 *
 * 单个 `$` 的规则与 Pandoc `tex_math_dollars` 一致：
 * 开定界右侧紧邻非空白、闭定界左侧紧邻非空白且右侧不紧跟数字、同段内开闭、
 * `\$` 为字面美元符。紧跟数字的 `$` 不是闭定界（数学内容里的字面字符），
 * 扫描继续向后找第一个合格闭定界。行内代码、代码围栏、链接目标与自动链接中
 * 的定界符由 marked 的既有优先级自然排除（codespan 先消费反引号段，
 * 链接目标不进 token 流）。
 *
 * 未闭合定界符（流式中途或消息被截断）产出普通 text token，原样保留源码
 * （含反斜杠与换行），渲染层按源码显示；闭合后同位置变为 `math_inline` / `math_block`。
 *
 * 本模块只导出 tokenizer 与类型，注册在 `streaming-markdown.ts` 的共享
 * `Marked` 实例上完成（实例级注册，不污染 `marked` 全局单例）。
 */
import type { Token, TokenizerExtension, Tokens } from "marked";

/** 行内或块级数学 token：tex 为定界符内的 TeX 源码（反斜杠原样保留） */
export interface MathToken extends Tokens.Generic {
  type: "math_inline" | "math_block";
  raw: string;
  tex: string;
}

/**
 * 未闭合定界符不产出数学 token，而是产出普通 text token（ADR-0126 §2：
 * 未闭合按源码原样显示）。text 为从开定界符起的源码原文，反斜杠原样保留；
 * 跨行时带 text/br 子 token，保证软换行在渲染层不丢失。
 */
function verbatimTextToken(raw: string): Tokens.Text {
  const lines = raw.split("\n");
  if (lines.length === 1) {
    return { type: "text", raw, text: raw };
  }
  const tokens: Token[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line !== "") {
      tokens.push({ type: "text", raw: line, text: line });
    }
    if (i < lines.length - 1) {
      tokens.push({ type: "br", raw: "\n" });
    }
  }
  return { type: "text", raw, text: raw, tokens };
}

/**
 * 行内 `$…$` 扫描：开定界右侧紧邻非空白且非 `$`（`$$` 不属于行内 `$…$`），
 * 闭定界取第一个满足「左侧非空白非反斜杠、右侧非数字」的 `$`——紧跟数字的
 * `$` 是数学内容里的字面字符（`$a$5` 整体不识别，`$a$5 与 $b$` 的闭定界
 * 落在 `$b$` 的闭 `$` 上），与 Pandoc 一致。内容可含换行（同段内软换行）。
 * 找不到合格闭定界时不产出 token，`$` 按字面量落入普通文本。
 */
function scanDollarMath(src: string): MathToken | undefined {
  if (!src.startsWith("$") || src[1] === "$") return undefined;
  if (src.length < 2 || /\s/.test(src[1] ?? " ")) return undefined;
  for (let i = 1; i < src.length; i += 1) {
    if (src[i] === "`") {
      // 行内代码区整体跳过：公式不得吞掉 codespan 的开反引号，
      // codespan 里的 $ 也不能当闭定界（与 fence 区同理，配对失败时照常后移）
      const runMatch = /^`+/.exec(src.slice(i));
      const run = runMatch?.[0] ?? "`";
      const end = src.indexOf(run, i + run.length);
      if (end < 0) return undefined;
      i = end + run.length - 1;
      continue;
    }
    if (src[i] !== "$") continue;
    const left = src[i - 1] ?? "";
    if (left === "\\") continue; // `\$` 是内容里的字面 $（TeX 语义），不构成边界
    const right = src[i + 1] ?? "";
    if (/\s/.test(left) || /[0-9]/.test(right)) {
      // 不合格闭定候选：Pandoc 语义下它不是闭定界，但 marked 的行内 lexing
      // 不可逆——开定界失败后 `$` 已被消费为字面量，后续字符无法重新充当
      // 下一段的开定界。越过它只会让 span 跨过本属于文字或下一个 span 的
      // 内容（`$5 到 $20` 与 `$x^2$` 串行）。因此内容中出现任何不合格 `$`
      // 候选即整个 span 不成立，开定界按字面量落入普通文本。
      return undefined;
    }
    const tex = src.slice(1, i);
    if (tex === "") return undefined;
    return { type: "math_inline", raw: src.slice(0, i + 1), tex };
  }
  return undefined;
}

/**
 * 行内 `\(…\)` / `\[…\]` 扫描。闭合取第一个合格闭定界（开闭配对，不贪心），
 * 内容可含换行（同段内软换行）。`\[…\]` 出现在行内时按行内 token 处理；
 * 行首的 `\[…\]` 由块级 tokenizer 优先消费为 `math_block`。
 * 未闭合时产出普通 text token 消费到行内源末尾（即段落末尾），保证公式体
 * 里的反斜杠不被 Markdown 转义吃掉。
 */
function scanParenMath(src: string): MathToken | Tokens.Text | undefined {
  const open = src.startsWith("\\(") ? "\\(" : src.startsWith("\\[") ? "\\[" : null;
  if (open === null) return undefined;
  const close = open === "\\(" ? "\\)" : "\\]";
  for (let i = 2; i < src.length; i += 1) {
    if (src[i] !== "\\") continue;
    if (src[i + 1] === close[1]) {
      // 闭定界：`\)` / `\]`。反斜杠配对按从左到右消耗处理——`\\` 是内容
      // 里的字面反斜杠（见下方的成对跳过），其后单独的 `\` 才构成闭定界
      if (i === 2) return undefined; // 空内容：按普通文本处理
      return {
        type: "math_inline",
        raw: src.slice(0, i + 2),
        tex: src.slice(2, i),
      };
    }
    // 其余 `\x`（含 `\\`）按转义对整体跳过：被转义的字符不参与闭定界判断
    i += 1;
  }
  // 未闭合：消费到行内源末尾（段落边界），整体按源码显示，闭合后重新分词自然接管
  return verbatimTextToken(src);
}

/** 在一行内找最后一个「后随仅为行内空白」的闭定界候选位置；无则 -1 */
function closingColumn(line: string, closer: string, isDollar: boolean): number {
  let closeCol = -1;
  for (let col = 0; col + closer.length <= line.length; col += 1) {
    if (!line.startsWith(closer, col)) continue;
    if (isDollar ? line[col - 1] === "$" : line[col - 1] === "\\") continue;
    if (!/^[ \t]*$/.test(line.slice(col + closer.length))) continue;
    closeCol = col; // 贪心取行内最后一个（与 Pandoc 对 $$ 的行为一致）
  }
  return closeCol;
}

/**
 * 块级 `$$…$$` / `\[…\]` 扫描。开定界必须在行首（至多 3 空格缩进），
 * 闭定界独占行尾（其后只允许行内空白）。内容不许包含空行——空行既是
 * Markdown 段落边界，也是流式输出中公式块的实际结束位置。
 * 未闭合时产出普通 text token，消费到空行或输入末尾。
 */
function scanBlockMath(src: string): MathToken | Tokens.Text | undefined {
  const openMatch = /^ {0,3}(?:\$\$|\\\[)/.exec(src);
  if (openMatch === null) return undefined;
  const indentAndOpen = openMatch[0];
  const isDollar = indentAndOpen.endsWith("$$");
  const closer = isDollar ? "$$" : "\\]";

  const lines = src.split("\n");
  const firstLine = lines[0] ?? "";
  const firstTail = firstLine.slice(indentAndOpen.length);

  // 单行形式：$$x$$ 或 \[x\]
  const inlineClose = closingColumn(firstTail, closer, isDollar);
  if (inlineClose >= 0) {
    const tex = firstTail.slice(0, inlineClose);
    if (tex.trim() === "") return undefined;
    return { type: "math_block", raw: firstLine, tex };
  }

  // 多行形式：逐行追加，空行终止；闭定界必须独占行尾
  const bodyLines: string[] = [firstTail];
  let endRow = -1;
  for (let row = 1; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    if (/^\s*$/.test(line)) break;
    const col = closingColumn(line, closer, isDollar);
    if (col >= 0) {
      endRow = row;
      bodyLines.push(line.slice(0, col));
      break;
    }
    bodyLines.push(line);
  }

  if (endRow >= 0) {
    const tex = bodyLines.join("\n").replace(/\n+$/, "");
    if (tex.trim() === "") return undefined;
    const raw = lines.slice(0, endRow + 1).join("\n");
    return { type: "math_block", raw, tex };
  }

  // 未闭合：消费空行前的全部内容（含中间行换行），按源码显示
  let pendingRows = 1;
  for (let row = 1; row < lines.length; row += 1) {
    if (/^\s*$/.test(lines[row] ?? "")) break;
    pendingRows = row + 1;
  }
  const pendingRaw = lines.slice(0, pendingRows).join("\n");
  return verbatimTextToken(pendingRaw);
}

function mathInlineTokenizer(src: string): MathToken | Tokens.Text | undefined {
  if (src.startsWith("$")) return scanDollarMath(src);
  if (src.startsWith("\\")) return scanParenMath(src);
  return undefined;
}

function mathBlockTokenizer(src: string): MathToken | Tokens.Text | undefined {
  if (!src.startsWith("$$") && !src.startsWith("\\[") && !/^ {1,3}(?:\$\$|\\\[)/.test(src)) {
    return undefined;
  }
  return scanBlockMath(src);
}

/**
 * 数学扩展定义（供 `streaming-markdown.ts` 的共享实例注册）。
 * start 函数只需给出下一个候选字符位置（宁多勿少），精判在 tokenizer 内完成；
 * 返回位置偏早只会让 inlineText 提前收尾，相邻 text token 会被 marked 合并，
 * 不影响输出。
 */
export const MATH_MARKED_EXTENSIONS: TokenizerExtension[] = [
  {
    name: "math_block",
    level: "block",
    start(src: string) {
      const dollar = src.indexOf("$$");
      const bracket = src.indexOf("\\[");
      const hit = Math.min(
        dollar < 0 ? Number.POSITIVE_INFINITY : dollar,
        bracket < 0 ? Number.POSITIVE_INFINITY : bracket,
      );
      return Number.isFinite(hit) ? hit : undefined;
    },
    tokenizer: mathBlockTokenizer,
  },
  {
    name: "math_inline",
    level: "inline",
    start(src: string) {
      const dollar = src.indexOf("$", 1);
      const slash = src.indexOf("\\", 1);
      const hit = Math.min(
        dollar < 0 ? Number.POSITIVE_INFINITY : dollar,
        slash < 0 ? Number.POSITIVE_INFINITY : slash,
      );
      return Number.isFinite(hit) ? hit : undefined;
    },
    tokenizer: mathInlineTokenizer,
  },
];
