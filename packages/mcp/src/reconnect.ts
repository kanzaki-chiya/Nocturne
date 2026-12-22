/** HTTP 重连失败后的冷却时长：冷却期内不再发起连接尝试 */
export const HTTP_RETRY_COOLDOWN_MS = 30_000;
/** Turn 边界恢复尝试的最长等待：超时后转入后台，结果下一次 Turn 边界应用 */
const TURN_RECONNECT_WAIT_MS = 3_000;

export async function waitForReconnect(attempts: Promise<void>, signal?: AbortSignal) {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TURN_RECONNECT_WAIT_MS);
    timer.unref();
  });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    if (signal === undefined) return;
    onAbort = resolve;
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([attempts, waited, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}
