import type { ExternalAgentProbeResult } from "@nocturne/core/protocol";

export interface ProbeRecord {
  result: ExternalAgentProbeResult;
  at: string;
}

// 测试结果只在本次应用运行内保留（不持久化，同 ADR-0047 第 4 节）；放在模块级，
// 切换设置页、保存表单后不丢失
export const probeCache = new Map<string, ProbeRecord>();

export function formatTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
