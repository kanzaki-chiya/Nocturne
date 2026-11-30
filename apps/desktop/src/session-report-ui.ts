/**
 * 会话间派发回报（ADR-0136 §7）的纯逻辑：解析 `<session-report>` 文本、回报行状态圆点。
 * 不依赖 React 或 DOM。
 */
import { firstSuiteLine, type SessionReportDelivery } from "@nocturne/core/protocol";

/** 回报行状态圆点色调；与组曲汇报行共用 `.suite-dot` 色板，另加 err */
export type SessionReportDotTone = "ok" | "ask" | "pause" | "err";

export interface ParsedSessionReport {
  sessionId?: string | undefined;
  title?: string | undefined;
  status?: string | undefined;
  outcome?: string | undefined;
  /** 正文首个非空行 */
  line: string;
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseSessionReport(text: string): ParsedSessionReport | undefined {
  const match = /^<session-report\b([^>]*)>([\s\S]*?)<\/session-report>\s*$/u.exec(text.trim());
  if (!match) return undefined;
  const attrs: Record<string, string> = {};
  const attrRe = /(\w+)="([^"]*)"/gu;
  let attrMatch: RegExpExecArray | null;
  while ((attrMatch = attrRe.exec(match[1] ?? "")) !== null) {
    const key = attrMatch[1];
    const val = attrMatch[2];
    if (key !== undefined && val !== undefined) attrs[key] = unescapeXmlAttr(val);
  }
  return {
    ...(attrs.session !== undefined ? { sessionId: attrs.session } : {}),
    ...(attrs.title !== undefined ? { title: attrs.title } : {}),
    ...(attrs.status !== undefined ? { status: attrs.status } : {}),
    ...(attrs.outcome !== undefined ? { outcome: attrs.outcome } : {}),
    line: firstSuiteLine(match[2] ?? "") ?? "",
  };
}

/**
 * 中途回报（确认、提问）用等待色；最终回报按这一轮的结局：
 * 出错 / 拒答 → err，中断 / 截断 / 步数上限 / 队列暂停 → pause，其余 → ok。
 */
export function sessionReportDotTone(
  report: Pick<SessionReportDelivery, "kind" | "status" | "turnOutcome">,
): SessionReportDotTone {
  if (report.kind !== "final") return "ask";
  if (report.status === "error" || report.turnOutcome === "error") return "err";
  if (report.turnOutcome === "refused") return "err";
  if (report.status === "paused") return "pause";
  if (
    report.turnOutcome === "aborted" ||
    report.turnOutcome === "truncated" ||
    report.turnOutcome === "max_steps"
  )
    return "pause";
  return "ok";
}
