/**
 * 工具输入摘要，供上下文修剪占位与 Code Mode 失败说明复用。
 * 截断参数中的原始类型字段，与工具名无关。
 */
const INPUT_SUMMARY_VALUE_MAX = 60;
const INPUT_SUMMARY_MAX = 120;

export function summarizeInput(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
  if (typeof input === "object" && !Array.isArray(input)) {
    const parts = Object.entries(input)
      .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
      .map(([k, v]) => `${k}=${trunc(String(v), INPUT_SUMMARY_VALUE_MAX)}`);
    if (parts.length === 0) return trunc(JSON.stringify(input), INPUT_SUMMARY_MAX);
    return trunc(parts.join(" "), INPUT_SUMMARY_MAX);
  }
  return trunc(JSON.stringify(input), INPUT_SUMMARY_MAX);
}
