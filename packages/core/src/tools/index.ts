export * from "./types.js";
export { createPausableTimeout, type PausableTimeout } from "./pausable-timeout.js";
export { createSkillTool } from "./builtin/skill.js";
export { createToolRegistry } from "./registry.js";
export {
  createToolExecutor,
  resolveSubjects,
  TOOL_ABORT_GRACE_MS,
  type ToolExecutorOptions,
} from "./executor.js";
export { createExecutionScope } from "./scope.js";
export { finishTurnTools } from "./finish-turn.js";
export {
  EXECUTE_TOOL_NAME,
  codeCatalog,
  codeModeSpecs,
  createCallScheduler,
  createCodeModeTools,
  createExecuteTool,
  executeDescription,
  isCodeCallable,
  type CodeModeTools,
  type ExecuteToolDeps,
} from "./code-mode.js";
export {
  CODE_MEMORY_LIMIT_BYTES,
  runCode,
  type CodeRunOutcome,
  type CodeRunRequest,
  type CodeRunner,
} from "./code-runner.js";
export { createAttachmentStore, type AttachmentStore } from "./attachments.js";
export {
  IMAGE_MAX_BYTES,
  IMAGE_MAX_PIXELS,
  IMAGE_TARGET_MAX_BYTES,
  SUPPORTED_IMAGE_FORMATS,
  ImageCorruptError,
  ImageTooLargeError,
  exceedsImageHardLimit,
  needsImageProcessing,
  parseImageSize,
  planImageProcessing,
  shouldTileImage,
  sniffImageMime,
} from "./image.js";
export {
  DEFAULT_IMAGE_WORKER_IDLE_MS,
  createImageProcessor,
  type EncodedImageTile,
  type ImageProcessor,
  type ProcessImageInput,
} from "./image-processor.js";
export { createPolicyGate } from "./gate.js";
export { createQuestionBroker, type QuestionBrokerOptions } from "./question.js";
export { createReadStateStore } from "./readstate.js";
export {
  applyBudget,
  capOutput,
  truncateModelContent,
  DEFAULT_MAX_MODEL_CHARS,
  MAX_OUTPUT_CHARS,
} from "./budget.js";
export { readTool } from "./builtin/read.js";
export { grepTool } from "./builtin/grep.js";
export { globTool } from "./builtin/glob.js";
export { writeTool } from "./builtin/write.js";
export { editTool } from "./builtin/edit.js";
export { applyPatchTool, parsePatch } from "./builtin/apply-patch.js";
export { shellTool } from "./builtin/shell.js";
export { todoWriteTool } from "./builtin/todo-write.js";
export { noteWriteTool } from "./builtin/note-write.js";
export {
  renderHtmlTool,
  MAX_INLINE_HTML_BYTES,
  MAX_INLINE_HTML_IMAGES,
  MAX_INLINE_HTML_SAVED_BYTES,
  MAX_INLINE_HTML_TITLE_CHARS,
  applyHtmlEdits,
  isSvgImage,
  replaceImageReferences,
  sanitizeInlineHtmlLabel,
  type RenderHtmlEdit,
  type RenderHtmlInput,
  type RenderHtmlOutput,
} from "./builtin/render-html.js";
export { askUserTool, createAssistantAskTool } from "./builtin/ask-user.js";
export { createNotifyUserTool } from "./builtin/notify-user.js";
export {
  assistantScheduleTool,
  scheduleTool,
  scheduleSubjectDetail,
  type ScheduleToolInput,
} from "./builtin/schedule.js";
export { sessionTools } from "./builtin/sessions.js";
export { webFetchTool } from "./builtin/web-fetch.js";
export { diffLines } from "./builtin/diff.js";
export { createTaskTool } from "./builtin/task.js";
export { createSwitchWorktreeTool } from "./builtin/switch-worktree.js";
export {
  createMemoryTools,
  type MemoryDeleteInput,
  type MemoryReadInput,
  type MemoryToolDeps,
  type MemoryWriteInput,
} from "./builtin/memory.js";
export {
  createMcpOnDemandTools,
  estimateMcpToolsTokens,
  MAX_MCP_SEARCH_RESULTS,
  MCP_CALL_TOOL_NAME,
  MCP_SEARCH_TOOL_NAME,
  MCP_TOOL_SEARCH_AUTO_THRESHOLD,
  mcpServerOfTool,
  searchMcpTools,
  shouldEnableMcpToolSearch,
  tokenizeMcpQuery,
  type McpSearchMatch,
  type McpSearchOutput,
  type McpToolSearchMode,
} from "./mcp-on-demand.js";
export type { GateGrantSink } from "./gate.js";

import type { ToolDefinition, ToolRegistry } from "./types.js";
import { createToolRegistry } from "./registry.js";
import { readTool } from "./builtin/read.js";
import { grepTool } from "./builtin/grep.js";
import { globTool } from "./builtin/glob.js";
import { writeTool } from "./builtin/write.js";
import { editTool } from "./builtin/edit.js";
import { applyPatchTool } from "./builtin/apply-patch.js";
import { shellTool } from "./builtin/shell.js";
import { todoWriteTool } from "./builtin/todo-write.js";
import { noteWriteTool } from "./builtin/note-write.js";
import { historyReadTool, historySearchTool } from "./builtin/history.js";
import { renderHtmlTool } from "./builtin/render-html.js";
import { askUserTool } from "./builtin/ask-user.js";
import { scheduleTool } from "./builtin/schedule.js";
import { sessionTools } from "./builtin/sessions.js";
import { webFetchTool } from "./builtin/web-fetch.js";

/** 内置工具集：Phase 2 起含写入与 shell（权限层决定是否放行） */
export function builtinTools(): ToolDefinition[] {
  return [
    readTool,
    grepTool,
    globTool,
    writeTool,
    editTool,
    // ADR-0035 §5：apply_patch 与 edit/write 互斥，靠 traits.editTool 按
    // 模型能力筛选；三套编辑工具都注册，暴露谁由 specs/get 决定
    applyPatchTool,
    shellTool,
    todoWriteTool,
    noteWriteTool,
    historyReadTool,
    historySearchTool,
    renderHtmlTool,
    askUserTool,
    scheduleTool,
    ...sessionTools,
    webFetchTool,
  ];
}

export function createBuiltinRegistry(): ToolRegistry {
  const registry = createToolRegistry();
  for (const tool of builtinTools()) registry.register(tool);
  return registry;
}
