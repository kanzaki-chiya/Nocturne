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
  if (isMessageComposerInput(active)) {
    return (
      active.value.length > 0 ||
      active.dataset.composerHasText === "true" ||
      isComposingElement(active)
    );
  }
  return true;
}
