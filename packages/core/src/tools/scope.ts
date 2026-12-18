/** ExecutionScope 的组装：Agent Loop 经此把会话级环境与 Turn 级参数合并 */
import type { ExecutionEnvironment, ExecutionScope, TurnCallScope } from "./types.js";

export function createExecutionScope(
  env: ExecutionEnvironment,
  call: TurnCallScope,
): ExecutionScope {
  return {
    ...(env.assistantOrigin ? { origin: env.assistantOrigin() } : {}),
    cwd: call.cwd,
    workspaceRoot: call.workspaceRoot,
    paths: env.platform.paths,
    sessionId: call.sessionId,
    turnId: call.turnId,
    signal: call.signal,
    platform: env.platform,
    gate: env.gate,
    readState: env.readState,
    events: call.events,
    checkpoint: env.checkpoint,
    onFilesWritten: env.onFilesWritten,
    attachmentsDir: env.attachmentsDir,
    attachments: env.attachments,
    hooks: env.hooks,
    diagnostics: env.diagnostics,
    shellEnvStrip: env.shellEnvStrip,
    // ADR-0022：每次调用组装 scope 时取当前生效 shell，不在 Turn 开始快照
    shell: env.shell?.current(),
    askUser: env.askUser,
    schedule: env.schedule,
    notes: env.notes,
    history: env.history,
    pages: env.pages,
    sessions: env.sessions,
    projectPages: env.projectPages,
    pauseTimeouts: env.pauseTimeouts,
    // ADR-0035 §5：能力值随调用传入，模型切换后下一次调用即生效
    editTool: call.editTool,
  };
}
