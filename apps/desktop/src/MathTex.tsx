/**
 * 会话公式渲染组件（ADR-0126 §2/§3/§4）。
 * - 在 `useLayoutEffect` 里对 ref 容器调用 `katex.render` 直接构建 DOM；
 *   禁止字符串渲染与 HTML 注入路径（CSP `style-src 'self'`，ADR-0126 §3）。
 * - KaTeX 与 CSS 动态加载：加载完成前显示源码（等宽、次要色），加载失败保持源码。
 * - 无效公式或不支持的命令（`throwOnError: true` 抛出）只回退本段为源码
 *   （等宽、错误色，原样包含定界符），前后公式不受影响。
 * - `memo` 以 tex/display/source 为键，同一公式不重复排版。
 *
 * DOM 所有权：内层 span 在 React 眼里永远没有子节点，排版产物由 katex.render
 * 独占管理（换 tex 时先 replaceChildren 再重排）；源码回退节点是外层 span 的
 * 兄弟子节点，完全由 React 增删，两者互不越界。
 */
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { loadKatex } from "./math-katex";

type RenderState = "loading" | "rendered" | "failed";

function MathTexView({ tex, display, source }: { tex: string; display: boolean; source: string }) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const [state, setState] = useState<RenderState>("loading");

  useLayoutEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (container === null) return;
    // 换 tex 或重排前清掉上一版排版产物；该容器的子节点不属于 React
    container.replaceChildren();
    setState("loading");
    loadKatex()
      .then((katex) => {
        if (cancelled) return;
        const el = containerRef.current;
        if (el === null) return;
        try {
          // KaTeX 的 DOM 构建路径通过 node.style 赋值定位，不经 HTML 内联
          // style 属性，不受 CSP `style-src 'self'` 限制（ADR-0126 §3）
          katex.render(tex, el, {
            displayMode: display,
            throwOnError: true,
            trust: false,
            output: "htmlAndMathml",
          });
          setState("rendered");
        } catch {
          setState("failed");
        }
      })
      .catch(() => {
        if (!cancelled) setState("failed");
      });
    return () => {
      cancelled = true;
    };
  }, [tex, display]);

  let fallback: ReactNode = null;
  if (state === "loading") {
    fallback = <code className="math-src">{source}</code>;
  } else if (state === "failed") {
    fallback = <code className="math-bad">{source}</code>;
  }
  return (
    <span className={display ? "math-display" : "math-inline"}>
      <span ref={containerRef} />
      {fallback}
    </span>
  );
}

export const MathTex = memo(MathTexView);
