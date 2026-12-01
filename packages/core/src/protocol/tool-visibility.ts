import type { ToolEntryStatus } from "./view.js";

export const QUIET_TOOL_ERROR_CODES: ReadonlySet<string> = new Set([
  "file_not_found",
  "not_read",
  "stale_file",
  "invalid_input",
  "no_match",
  "unknown_tool",
  "not_unique",
  "is_directory",
  "invalid_argument",
  "binary_file",
]);

/** 对话的显示规则，不改变工具条目、模型上下文或会话日志。 */
export function isHiddenToolResult(status: ToolEntryStatus, code: string | undefined): boolean {
  return status === "error"
    ? code !== undefined && QUIET_TOOL_ERROR_CODES.has(code)
    : status === "denied" && code === "other_worktree";
}
