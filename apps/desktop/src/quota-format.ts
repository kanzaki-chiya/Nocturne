import { formatLocalClock } from "./local-time";

/** 订阅额度的显示规则（ADR-0138 §12），上下文弹层与设置页共用。 */

/** 组内先「5 小时」再「每周」，其余窗口保持返回顺序。 */
function quotaWindowOrder(label: string): number {
  if (label === "5 小时") return 0;
  if (label === "每周") return 1;
  return 2;
}

export function sortQuotaWindows<T extends { label: string }>(windows: readonly T[]): T[] {
  return windows.toSorted((a, b) => quotaWindowOrder(a.label) - quotaWindowOrder(b.label));
}

/** 未来的重置时间按本地时区显示：当天省略日期，跨年带年份；已过去或缺失时不显示。 */
export function quotaResetLabel(resetsAt: string | undefined, now: Date): string | undefined {
  if (resetsAt === undefined) return undefined;
  const reset = new Date(resetsAt);
  if (!(reset.getTime() > now.getTime())) return undefined;
  const clock = `${formatLocalClock(reset)} 重置`;
  const day = `${reset.getMonth() + 1}月${reset.getDate()}日`;
  if (reset.getFullYear() !== now.getFullYear()) return `${reset.getFullYear()}年${day} ${clock}`;
  if (reset.getMonth() === now.getMonth() && reset.getDate() === now.getDate()) return clock;
  return `${day} ${clock}`;
}

/** 显示用的整数剩余百分比；条长与读屏数值仍用原始比例。 */
export function quotaDisplayPercent(remainingPercent: number): number {
  return Math.round(remainingPercent);
}

/** 按显示百分比判断低额度。 */
export function isQuotaLow(displayedPercent: number): boolean {
  return displayedPercent < 10;
}
