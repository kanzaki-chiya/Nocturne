/** 允许转发的调试命令：只列外壳实际用到的，其余拒绝（ADR-0155 第 2 节）。 */
export const FORWARDED_COMMANDS: ReadonlySet<string> = new Set([
  "Accessibility.getFullAXTree",
  "DOM.focus",
  "DOM.getBoxModel",
  "DOM.getNodeForLocation",
  "DOM.resolveNode",
  "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent",
  "Input.insertText",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.getNavigationHistory",
  "Page.navigate",
  "Page.navigateToHistoryEntry",
  "Runtime.callFunctionOn",
  "Runtime.evaluate",
]);
