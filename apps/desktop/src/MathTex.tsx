/**
 * 会话公式渲染组件（ADR-0126 §2/§3/§4）。
 * - 在 `useLayoutEffect` 里对 ref 容器调用 `katex.render` 直接构建 DOM；
 *   禁止字符串渲染与 HTML 注入路径（CSP `style-src 'self'`，ADR-0126 §3）。
 * - KaTeX 与 CSS 动态加载：加载完成前显示源码（等宽、次要色），加载失败保持源码。
 * - 无效公式或不支持的命令（`throwOnError: true` 抛出）只回退本段为源码
 *   （等宽、错误色，原样包含定界符），前后公式不受影响。
 * - `memo` 以 tex/display/source 为键，同一公式不重复排版。
 *
 * 行内公式与相邻标点不断行（ADR-0126 §4 修订）：KaTeX 行内输出是一串相邻的
 * .katex-base 原子 inline-block，Unicode 行断行规则（CB 类）使原子对象后总允许
 * 断行，覆盖中文收尾标点的禁则；外层 nowrap 又会同时消灭公式内部合法的
 * base 间断行。因此排版完成后把首/末一个 .katex-base 与紧邻标点组成
 * `.math-punct-unit` 原子单元（inline-block + nowrap）：标点在其内部与 base 之间
 * 不存在可断行的边界，公式其余 base 之间的断行能力不受影响。标点 span 放在
 * .katex 层叠之外，继承正文字体与字号。加载中与失败回退状态下标点是普通文本
 * （非原子边界），kinsoku 禁则天然生效，同样不断行。
 *
 * 流式稳定性（ADR-0126 §2 / ADR-0128）：排版与标点绑定分属两个 effect。
 * lead/trail 变化（流式中标点后到）只重跑绑定 effect：撤掉旧单元、把 base
 * 放回原 `.katex-html` 的原位置后按新标点重新绑定，不回到 loading、不清空容器、
 * 不重新排版——同一公式不会因为后续 token 到达而闪源码或重排。
 * tex/display 变化才走完整重排路径（清空容器回退源码）。
 *
 * DOM 所有权：内层 span 在 React 眼里永远没有子节点，排版产物由 katex.render
 * 独占管理（换 tex 时先 replaceChildren 再重排）；`.math-punct-unit` 由绑定
 * effect 创建与清理，React 从不渲染它们。源码回退节点是外层 span 的兄弟子节点，
 * 完全由 React 增删，两者互不越界。
 */
import { memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { loadKatex } from "./math-katex";

type RenderState = "loading" | "rendered" | "failed";

interface UnitRestore {
  /** base 原来的宿主（原始 .katex-html） */
  homeHtml: HTMLElement;
  /** 被移动进单元的 base 元素 */
  base: HTMLElement;
  /** base 在原宿主中原来的位置参照（插入其前） */
  nextSibling: Node | null;
}

/** 单元 → 还原信息（模块级 WeakMap，随单元 GC 自动释放） */
const unitRestore = new WeakMap<HTMLSpanElement, UnitRestore[]>();

/**
 * 把行内公式的首/末 .katex-base 与紧邻标点重组为原子不断行单元。
 * 只在排版产物（container 内的 .katex-html）上操作；结构不满足预期时不动。
 * 移动前记录 base 的原位置，供解绑时精确还原。
 */
function bindAdjacentPunctuation(
  mathEl: HTMLSpanElement,
  lead: string | undefined,
  trail: string | undefined,
): HTMLSpanElement[] {
  const html = mathEl.querySelector<HTMLElement>(".katex-html");
  const katexRoot = mathEl.querySelector<HTMLElement>(".katex");
  if (html === null || katexRoot === null) return [];
  const bases = [...html.querySelectorAll<HTMLElement>(":scope > .katex-base")];
  if (bases.length === 0) return [];

  const created: HTMLSpanElement[] = [];

  const makeUnit = () => {
    const unit = document.createElement("span");
    unit.className = "math-punct-unit";
    const kx = document.createElement("span");
    kx.className = "katex";
    const kh = document.createElement("span");
    kh.className = "katex-html";
    kh.setAttribute("aria-hidden", "true");
    kx.appendChild(kh);
    return { unit, kx, kh };
  };
  const punctSpan = (text: string) => {
    const s = document.createElement("span");
    s.className = "math-punct";
    s.textContent = text;
    return s;
  };

  const firstBase = bases[0];
  const lastBase = bases[bases.length - 1];
  if (firstBase === undefined || lastBase === undefined) return [];

  if (lead !== undefined && trail !== undefined && bases.length === 1) {
    // 单段公式两侧都有标点：整体一个单元，公式不会变得更不可拆
    const { unit, kx, kh } = makeUnit();
    const restore: UnitRestore = {
      homeHtml: html,
      base: firstBase,
      nextSibling: firstBase.nextSibling,
    };
    kh.appendChild(firstBase);
    unit.appendChild(punctSpan(lead));
    unit.appendChild(kx);
    unit.appendChild(punctSpan(trail));
    katexRoot.after(unit);
    unitRestore.set(unit, [restore]);
    created.push(unit);
    return created;
  }
  if (trail !== undefined) {
    const { unit, kx, kh } = makeUnit();
    const restore: UnitRestore = {
      homeHtml: html,
      base: lastBase,
      nextSibling: lastBase.nextSibling,
    };
    kh.appendChild(lastBase);
    unit.appendChild(kx);
    unit.appendChild(punctSpan(trail));
    katexRoot.after(unit);
    unitRestore.set(unit, [restore]);
    created.push(unit);
  }
  if (lead !== undefined) {
    const { unit, kx, kh } = makeUnit();
    const restore: UnitRestore = {
      homeHtml: html,
      base: firstBase,
      nextSibling: firstBase.nextSibling,
    };
    kh.appendChild(firstBase);
    unit.appendChild(punctSpan(lead));
    unit.appendChild(kx);
    katexRoot.before(unit);
    unitRestore.set(unit, [restore]);
    created.push(unit);
  }
  return created;
}

/** 解绑：base 还原到原 .katex-html 的原位置，单元从 DOM 移除 */
function unbindUnit(unit: HTMLSpanElement) {
  const restores = unitRestore.get(unit) ?? [];
  // 逆序还原：lead 与 trail 的移动可能相互影响参照节点
  for (const restore of [...restores].reverse()) {
    const { homeHtml, base, nextSibling } = restore;
    if (!base.isConnected) continue;
    try {
      homeHtml.insertBefore(
        base,
        nextSibling !== null && nextSibling.parentNode === homeHtml ? nextSibling : null,
      );
    } catch {
      /* 结构已被外部清理时放弃还原，单元照常移除 */
    }
  }
  unit.remove();
}

function MathTexView({
  tex,
  display,
  source,
  lead,
  trail,
}: {
  tex: string;
  display: boolean;
  source: string;
  /** 紧邻公式之前的开头标点（渲染态绑入头部单元，回退态按普通文本渲染） */
  lead?: string | undefined;
  /** 紧邻公式之后的收尾标点 */
  trail?: string | undefined;
}) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const [state, setState] = useState<RenderState>("loading");

  // 排版 effect：只随 tex/display 变化重排。lead/trail 不在依赖里——
  // 流式中标点后到不能清空容器重排（ADR-0126 §2 / ADR-0128）。
  useLayoutEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (container === null) return;
    // 换 tex 或重排前清掉上一版排版产物；该容器的子节点不属于 React
    // （.math-punct-unit 是 .katex 的兄弟节点，同在容器内，随 replaceChildren 一并清除）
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

  // 绑定 effect：排版完成后（state=rendered）按当前 lead/trail 同步绑定；
  // lead/trail 变化时先解绑（base 还原原位）再重绑，不触碰排版产物其余部分。
  useLayoutEffect(() => {
    if (state !== "rendered" || display) return;
    if (lead === undefined && trail === undefined) return;
    const container = containerRef.current;
    const host = container?.parentElement;
    if (!(host instanceof HTMLSpanElement)) return;
    // 防御：上一次渲染的旧单元可能残留在容器内（排版产物由排版 effect 重建时
    // 已随容器清空，此处只处理同一份排版产物上的单元）
    const units = bindAdjacentPunctuation(host, lead, trail);
    return () => {
      for (const unit of units) unbindUnit(unit);
    };
  }, [state, display, lead, trail, tex]);

  let fallback: ReactNode = null;
  if (state === "loading") {
    fallback = (
      <>
        {lead}
        <code className="math-src">{source}</code>
        {trail}
      </>
    );
  } else if (state === "failed") {
    fallback = (
      <>
        {lead}
        <code className="math-bad">{source}</code>
        {trail}
      </>
    );
  }
  return (
    <span className={display ? "math-display" : "math-inline"}>
      <span ref={containerRef} />
      {fallback}
    </span>
  );
}

export const MathTex = memo(MathTexView);
