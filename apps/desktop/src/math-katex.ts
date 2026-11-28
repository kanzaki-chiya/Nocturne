/**
 * KaTeX 按需加载（ADR-0126 §3）：脚本、样式与字体经 Vite 打包为本地资产，
 * 首次遇到公式时才动态加载；没有公式的会话不会触发这两个 import。
 * 只使用 `render`（直接构建 DOM 的路径）；HTML 字符串注入路径
 * 在 CSP `style-src 'self'` 下不可用，按 ADR-0126 §3 禁止引入。
 */
import type katexDefault from "katex";

export type Katex = typeof katexDefault;

let loading: Promise<Katex> | null = null;

/** 加载 KaTeX 模块与其 CSS；并发调用共享同一个 Promise */
export function loadKatex(): Promise<Katex> {
  loading ??= Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(
    ([katex]) => katex.default,
  );
  return loading;
}
