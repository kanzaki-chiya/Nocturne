import type { Diagnostics } from "../protocol/index.js";
import type { ToolRegistry } from "./types.js";

/** 一轮结束时的工具收尾；共用同一个收尾函数的工具只调用一次，失败只记诊断。 */
export async function finishTurnTools(
  tools: Pick<ToolRegistry, "list">,
  sessionId: string,
  turnId: string,
  diagnostics: Diagnostics | undefined,
): Promise<void> {
  const cleanups = new Set(tools.list().flatMap((tool) => tool.finishTurn ?? []));
  for (const cleanup of cleanups) {
    try {
      await cleanup(sessionId, turnId);
    } catch (error) {
      diagnostics?.record("tool.cleanup_failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}
