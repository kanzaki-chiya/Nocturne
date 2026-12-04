import type { ExternalAgentProbeResult, ExternalSessionQuota } from "@nocturne/core/protocol";

export interface ProbeRecord {
  result: ExternalAgentProbeResult;
  at: string;
}

// 测试结果只在本次应用运行内保留（不持久化，同 ADR-0047 第 4 节）；放在模块级，
// 切换设置页、保存表单后不丢失
export const probeCache = new Map<string, ProbeRecord>();

// 详情页的订阅额度同样只保留本次应用运行内的上次结果（按 agent 名），重新进入先显示它
export const quotaCache = new Map<string, ExternalSessionQuota>();

export function formatTime(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
