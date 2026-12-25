/**
 * site 权限主体的身份（ADR-0155 第 5 节）：小写主机名，非默认端口一并计入。
 * 国际化域名按 URL 标准转成 punycode，与浏览器报告的主机名一致。
 */
export function siteOf(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  return !parsed.host || parsed.host.includes("*") ? undefined : parsed.host;
}

/**
 * 主机名（可带端口）转成 site 身份；`*` 原样保留。
 * 端口照原样保留：`example.com:443` 只对应 http 网址里写明的 443，不等于 `example.com`。
 * 含路径、账号、通配符或空白时返回 undefined。
 */
export function normalizeSite(input: string): string | undefined {
  if (input === "*") return input;
  if (!input || input.endsWith(":") || /[\s/\\?#@*%]/u.test(input)) return undefined;
  // http 会去掉 :80，改用 https 解析才能留下来
  return siteOf(`${/:0*80$/u.test(input) ? "https" : "http"}://${input}`);
}
