/** PR 链接与 `gh pr create` 命令的识别（ADR-0154 第 2 节）；纯函数。 */

export interface PullRequestLink {
  /** 规范链接：`https://github.com/<所有者>/<仓库>/pull/<编号>` */
  url: string;
  /** 比较用；GitHub 的所有者与仓库名不分大小写 */
  key: string;
}

const PULL_REQUEST_URL =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}\/[A-Za-z0-9._-]{1,100}\/pull\/[1-9]\d{0,9}$/;

/** 只认完整的 PR 链接；其他地址（含多余路径、查询串、引号与控制字符）返回 undefined */
export function parsePullRequestUrl(value: unknown): PullRequestLink | undefined {
  // JS 的 $ 不带 m 标志时只匹配串尾，结尾换行也不会通过
  if (typeof value !== "string" || !PULL_REQUEST_URL.test(value)) return undefined;
  return { url: value, key: value.toLowerCase() };
}

/** 输出里单独成行的 PR 链接，按出现顺序去重；夹在句子里的不算 */
export function pullRequestLines(output: string): PullRequestLink[] {
  const found = new Map<string, PullRequestLink>();
  for (const line of output.split(/\r\n|\r|\n/)) {
    const link = parsePullRequestUrl(line.trim());
    if (link !== undefined && !found.has(link.key)) found.set(link.key, link);
  }
  return [...found.values()];
}

/** 命令行里的 gh：允许前面有路径、引号或分隔符，如 `/usr/bin/gh`、`(gh`、`"C:\\…\\gh.exe"` */
const GH_TOKEN = /(?:^|[/\\"'`(){};&|=])gh(?:\.exe|\.cmd)?["']?$/i;
const CREATE_TOKEN = /^(?:create|new)(?![\w-])/;

/** 命令里是否有 `gh pr create`（或别名 `gh pr new`）；子命令之间可以夹选项 */
export function createsPullRequest(command: string): boolean {
  // 反斜杠或反引号续行按空白处理
  const tokens = command
    .replace(/[\\`]\r?\n/g, " ")
    .split(/\s+/)
    .filter((token) => token !== "");
  const skipFlags = (from: number): number => {
    let at = from;
    while (tokens[at]?.startsWith("-") === true) {
      // 只有 -R/--repo 会在这个位置另带一个值
      at += tokens[at] === "-R" || tokens[at] === "--repo" ? 2 : 1;
    }
    return at;
  };
  return tokens.some((token, index) => {
    if (!GH_TOKEN.test(token)) return false;
    const pr = skipFlags(index + 1);
    if (tokens[pr] !== "pr") return false;
    return CREATE_TOKEN.test(tokens[skipFlags(pr + 1)] ?? "");
  });
}
