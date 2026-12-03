import { Marked, type Token, type Tokens, type TokensList } from "marked";

import { MATH_MARKED_EXTENSIONS } from "./marked-math";

/**
 * 会话 Markdown 共享解析实例（ADR-0126 / ADR-0128 / ADR-0129）。
 * 文件引用收集与分块渲染必须看到同一套 token，统一走这一个实例：
 * - `gfm`/`breaks`：`breaks` 让段落内的单个换行按聊天惯例显示为换行，
 *   而不是被 CommonMark 软换行折叠成空格；多出的 br token 由 markdownNodes 渲染。
 * - 数学扩展（`MATH_MARKED_EXTENSIONS`）提供 `math_inline` / `math_block`
 *   token（ADR-0126 §1）；未闭合定界符产出普通 text token（源码原样）。
 * 注意：必须用实例的 `use` 注册并把 options 交给实例——`marked.lexer(src, options)`
 * 传入裸 options 不会合并已注册扩展，lexer 会静默退回无数学识别的行为。
 * 实例级注册不影响 `marked` 全局单例（TUI 与文档插件的原样行为不变）。
 * `MARKED_OPTIONS` 仅作为这两处共享语义的说明导出，不再作为 lexer 参数传递。
 */
const markdownLexer = new Marked({ gfm: true, breaks: true });
markdownLexer.use({ extensions: MATH_MARKED_EXTENSIONS });

export const MARKED_OPTIONS = { gfm: true, breaks: true } as const;

/** 与会话渲染一致的 Markdown 词法分析入口（含数学扩展） */
export function lexMarkdown(markdown: string): TokensList {
  return markdownLexer.lexer(markdown);
}

type LinkMap = TokensList["links"];

export interface MarkdownBlock {
  /** 在可见顶层块（忽略 space/def）中的稳定位置键，防止插入空行或链接定义导致后续块全部重挂 */
  key: string;
  /** 顶层 token 类型 */
  type: string;
  /** 决定该块渲染结果的规范化内容签名（去掉块尾纯分隔换行，防止下块到达时误触发重渲染） */
  sig: string;
  /** 本块实际引用的后置链接定义签名；不含匹配引用时恒为空串 */
  linksKey: string;
  /** 供 markdownNodes 渲染的 token */
  token: Token;
}

/** 判断 marked 产出的代码块围栏是否已闭合；缩进块和未闭合围栏在流式输出时不启动解析。 */
export function isClosedCodeFence(code: Tokens.Code): boolean {
  if (code.codeBlockStyle === "indented") return false;
  const open = /^ {0,3}(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*)$/.exec(code.raw);
  if (open?.[1] === undefined || open[2] === undefined) return false;
  const fence = open[1];
  const body = open[2].replace(/\r?\n$/, "");
  const lastNewline = body.lastIndexOf("\n");
  const lastLine = lastNewline < 0 ? body : body.slice(lastNewline + 1);
  return new RegExp(`^ {0,3}${fence}[~` + "`" + `]* *$`).test(lastLine);
}

function blockSignature(token: Token): string {
  switch (token.type) {
    case "paragraph":
      return (token as Tokens.Paragraph).text;
    case "code": {
      const code = token as Tokens.Code;
      return `${code.lang ?? ""}\0${isClosedCodeFence(code) ? "1" : "0"}\0${code.text}`;
    }
    default:
      return token.raw.replace(/(?:\r?\n)+$/, "");
  }
}

function linksKeyFor(raw: string, links: LinkMap, linkEntries: readonly string[]): string {
  if (linkEntries.length === 0 || !raw.includes("[")) return "";
  const normalized = raw.toLowerCase().replace(/\s+/g, " ");
  const matched: string[] = [];
  for (const label of linkEntries) {
    if (!normalized.includes(label)) continue;
    const def = links[label];
    if (def === undefined) continue;
    matched.push(`${label}\0${def.href}\0${def.title ?? ""}`);
  }
  return matched.join("\u0001");
}

/** 用同一份词法分析结果生成可复用的顶层块。 */
export function markdownBlocks(lexed: TokensList): MarkdownBlock[] {
  const links: LinkMap = lexed.links;
  const linkLabels = Object.keys(links).sort();

  const visible: Token[] = [];
  for (const token of lexed) {
    if (token.type === "space" || token.type === "def") continue;
    visible.push(token);
  }

  return visible.map((token, index) => ({
    key: `b:${String(index)}`,
    type: token.type,
    sig: blockSignature(token),
    linksKey: linksKeyFor(token.raw, links, linkLabels),
    token,
  }));
}
