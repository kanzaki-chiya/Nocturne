/** 会话概览里的 GitHub PR（ADR-0154） */

export type PullRequestState = "draft" | "open" | "merged" | "closed";
export type PullRequestChecks = "pending" | "passed" | "failed";

export interface SessionPullRequest {
  url: string;
  number: number;
  /** 来自 GitHub 的外部文字，只当纯文本显示 */
  title: string;
  state: PullRequestState;
  /** 没有检查、已合并或已关闭时缺省 */
  checks?: PullRequestChecks | undefined;
}

export interface SessionPullRequests {
  /** 未合并的在前，其余在后；同一组内编号大的在前 */
  items: SessionPullRequest[];
  /** 「合并或关闭时自动归档」；会话不能归档（子会话、助理、组曲指挥）时缺省 */
  autoArchive?: boolean | undefined;
}

/** 草稿也算未合并 */
export function isPullRequestOpen(item: { state: PullRequestState }): boolean {
  return item.state === "open" || item.state === "draft";
}
