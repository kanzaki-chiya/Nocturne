/** 会话名下 PR 的旁路文件路径（ADR-0154）；内容由 pull-requests 模块读写 */
import type { PathOps } from "../platform/index.js";
import { assertSafeSessionId } from "./readonly-log.js";

export const PULL_REQUESTS_SUFFIX = ".pulls.json";

/** 会话 id 通过校验后才构造路径 */
export function pullRequestsPath(paths: PathOps, sessionsDir: string, id: string): string {
  assertSafeSessionId(id);
  return paths.join(sessionsDir, `${id}${PULL_REQUESTS_SUFFIX}`);
}
