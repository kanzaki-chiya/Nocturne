import { useEffect, useRef, useState } from "react";

/**
 * 确认卡片与提问卡片挂载时的焦点守卫：
 * 用户正在打字（非空或正在组字的消息输入框，或消息输入框以外的任意可输入位置）时，
 * 卡片出现不抢走焦点，避免吞字、误触数字快捷键或收起手机软键盘。
 */

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

const composingTargets = new WeakSet<EventTarget>();
let listenersInstalled = false;

function ensureCompositionTracking(): void {
  if (listenersInstalled || typeof document === "undefined") return;
  listenersInstalled = true;
  document.addEventListener(
    "compositionstart",
    (event) => {
      if (event.target !== null) composingTargets.add(event.target);
    },
    true,
  );
  const clear = (event: Event) => {
    if (event.target !== null) composingTargets.delete(event.target);
  };
  document.addEventListener("compositionend", clear, true);
  document.addEventListener("blur", clear, true);
}

ensureCompositionTracking();

export function isEditableTarget(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(target.type.toLowerCase());
  }
  if (target.isContentEditable) return true;
  return target.closest(".xterm") !== null;
}

export function isMessageComposerInput(element: HTMLElement): element is HTMLTextAreaElement {
  return (
    element instanceof HTMLTextAreaElement &&
    (element.hasAttribute("data-composer-input") || element.closest(".cbox, .phone-input") !== null)
  );
}

export function isComposingElement(element: HTMLElement): boolean {
  return element.dataset.composing === "true" || composingTargets.has(element);
}

export function isUserTyping(
  active: Element | null = typeof document === "undefined" ? null : document.activeElement,
): boolean {
  ensureCompositionTracking();
  if (!isEditableTarget(active)) return false;
  if (!active.isConnected || active.closest("[hidden], [inert]") !== null) return false;
  if (isMessageComposerInput(active)) {
    return (
      active.value.length > 0 ||
      active.dataset.composerHasText === "true" ||
      isComposingElement(active)
    );
  }
  return true;
}

export interface QuestionComposerLayout {
  /** 本条提问是否保留输入框不隐藏（恢复中或到达时用户正在打字） */
  keepComposer: boolean;
  /** 输入框是否隐藏（有提问且未保留输入框） */
  composerHidden: boolean;
  /** 提问卡片挂载时是否允许自动聚焦 */
  questionAutoFocus: boolean;
  /** 保留输入框的提问结束且焦点不在其他可输入处时递增，用于把焦点送回输入框 */
  returnFocusNonce: number;
}

/**
 * 桌面会话、合奏成员与组曲线程共用的提问/输入框排版状态：
 * - 同一条提问（按 requestId）在隐藏发生前只判断一次，避免严格模式或重复渲染翻转结果；
 * - 提问到达时若恢复中或用户正在卡片外打字，保留输入框不隐藏，也不自动聚焦提问卡片；
 * - 该提问存续期间清空、发送或失焦均不中途隐藏输入框，下一条提问重新判断；
 * - 提问结束后焦点回到输入框（若焦点已在别的可输入位置则不抢）。
 */
export function useQuestionComposerLayout(
  requestId: string | undefined,
  forceKeep = false,
): QuestionComposerLayout {
  const decidedRef = useRef<{ requestId: string | undefined; keepComposer: boolean }>({
    requestId: undefined,
    keepComposer: false,
  });
  const resolve = (id: string | undefined): boolean => {
    if (id === undefined) {
      decidedRef.current = { requestId: undefined, keepComposer: false };
      return false;
    }
    if (decidedRef.current.requestId === id) return decidedRef.current.keepComposer;
    const active = typeof document === "undefined" ? null : document.activeElement;
    const typingOutsideQuestion = isUserTyping(active) && active?.closest(".qcard") == null;
    const keep = forceKeep || typingOutsideQuestion;
    decidedRef.current = { requestId: id, keepComposer: keep };
    return keep;
  };

  const [layout, setLayout] = useState<{
    requestId: string | undefined;
    keepComposer: boolean;
  }>(() => ({
    requestId,
    keepComposer: resolve(requestId),
  }));

  let keepComposer = layout.keepComposer;
  if (layout.requestId !== requestId) {
    keepComposer = resolve(requestId);
    setLayout({ requestId, keepComposer });
  }

  const [returnFocusNonce, setReturnFocusNonce] = useState(0);
  const previousRef = useRef<{ requestId: string | undefined; keepComposer: boolean }>({
    requestId,
    keepComposer,
  });

  useEffect(() => {
    const prev = previousRef.current;
    previousRef.current = { requestId, keepComposer };
    if (
      prev.requestId !== undefined &&
      prev.keepComposer &&
      requestId === undefined &&
      !isEditableTarget(document.activeElement)
    ) {
      setReturnFocusNonce((n) => n + 1);
    }
  }, [requestId, keepComposer]);

  return {
    keepComposer,
    composerHidden: requestId !== undefined && !keepComposer,
    questionAutoFocus: !forceKeep && !keepComposer,
    returnFocusNonce,
  };
}
