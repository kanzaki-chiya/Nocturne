import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { resolveMarketPath, safeComponent, type Manifest } from "./marketplace-manifest.js";

const exec = promisify(execFile);
const MAX_BYTES = 256 * 1024 * 1024;
export interface MarketDownloadOptions {
  gitAvailable?: boolean;
  githubRepo?: (slug: string) => string;
  downloadArchive?: (slug: string, ref: string) => Promise<Buffer>;
  now?: () => number;
  localGit?: boolean;
}
async function git(args: string[], cwd?: string, local = false) {
  try {
    return (
      await exec("git", args, {
        cwd,
        windowsHide: true,
        timeout: 90_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: local ? "https:http:ssh:git:file" : "https:http:ssh:git",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "",
          GCM_INTERACTIVE: "Never",
          GIT_LFS_SKIP_SMUDGE: "1",
        },
      })
    ).stdout.trim();
  } catch {
    throw new Error("Git 操作失败");
  }
}
export async function hasGit() {
  try {
    await git(["--version"]);
    return true;
  } catch {
    return false;
  }
}
export async function currentCommit(cwd: string) {
  if (await git(["rev-parse", "--show-prefix"], cwd)) throw new Error("不是仓库根目录");
  return git(["rev-parse", "--verify", "HEAD"], cwd);
}
const slugPattern = /^[\w.-]+\/[\w.-]+$/;
export function githubSlug(url: string) {
  const slug = slugPattern.test(url)
    ? url
    : /^(?:(?:https?|git):\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?$/i.exec(
        url,
      )?.[1];
  if (!slug) return undefined;
  const clean = slug.replace(/\.git$/i, "");
  return clean.split("/").every((s) => safeComponent(s)) ? clean : undefined;
}
export function checkGitSource(
  source: Manifest,
  available: boolean,
  options: MarketDownloadOptions,
) {
  if (!["url", "github", "git-subdir"].includes(String(source.source)))
    throw new Error("不支持此插件来源");
  const input = source.source === "github" ? source.repo : source.url;
  if (
    typeof input !== "string" ||
    !input ||
    input.startsWith("-") ||
    input.includes("::") ||
    /[\r\n\0]/.test(input)
  )
    throw new Error("不支持此 Git 地址");
  const slug = githubSlug(input);
  if (source.source === "url" && slugPattern.test(input)) throw new Error("Git URL 需要完整地址");
  if (source.source === "github" && (!slug || !slugPattern.test(input)))
    throw new Error("无效的 GitHub 仓库名");
  if (
    source.sha !== undefined &&
    (typeof source.sha !== "string" || !/^[0-9a-f]{40}$/.test(source.sha))
  )
    throw new Error("无效的提交");
  if (
    source.ref !== undefined &&
    (typeof source.ref !== "string" ||
      !source.ref ||
      source.ref.startsWith("-") ||
      /[\s~^:?*\[\\]/.test(source.ref) ||
      source.ref.includes(".."))
  )
    throw new Error("无效的引用");
  if (!available && !slug) throw new Error("此来源需要 Git");
  if (
    !slug &&
    !/^(?:https?|ssh|git):\/\//i.test(input) &&
    !/^git@[\w.-]+:[\w./-]+$/.test(input) &&
    !(options.localGit && (path.isAbsolute(input) || input.startsWith("file://")))
  )
    throw new Error("不支持此 Git 地址");
  return {
    url: slug ? (options.githubRepo?.(slug) ?? `https://github.com/${slug}.git`) : input,
    slug,
  };
}

// PAX record lengths include the length field itself and count bytes, not characters.
function paxPath(content: Buffer): string | undefined {
  let path: string | undefined;
  for (let pos = 0; pos < content.length;) {
    const space = content.indexOf(32, pos);
    const length = space < 0 ? "" : content.toString("utf8", pos, space);
    if (!/^[1-9]\d{0,8}$/.test(length)) throw new Error("无效的 pax 记录");
    const end = pos + Number(length);
    if (end > content.length || end <= space + 2 || content[end - 1] !== 10)
      throw new Error("无效的 pax 记录");
    const record = content.subarray(space + 1, end - 1);
    const eq = record.indexOf(61);
    if (eq <= 0) throw new Error("无效的 pax 记录");
    if (record.toString("utf8", 0, eq) === "path")
      path = new TextDecoder("utf-8", { fatal: true }).decode(record.subarray(eq + 1));
    pos = end;
  }
  return path;
}

/** 仅解包 GitHub 的单顶层目录 tar.gz。只创建普通文件/目录，不创建链接。 */
export async function extractGithubArchive(compressed: Buffer, target: string) {
  const bytes = gunzipSync(compressed, { maxOutputLength: MAX_BYTES });
  let prefix: string | undefined;
  let nextPath: string | undefined;
  await mkdir(target, { recursive: false });
  for (let pos = 0; pos + 512 <= bytes.length;) {
    const h = bytes.subarray(pos, pos + 512);
    pos += 512;
    if (h.every((b) => b === 0)) break;
    const text = (s: number, e: number) => h.toString("utf8", s, e).split("\0", 1)[0] ?? "";
    const num = (s: number, e: number) => {
      const v = text(s, e).trim();
      if (!/^[0-7]+$/.test(v)) throw new Error("无效的 tar 头");
      return parseInt(v, 8);
    };
    if (num(148, 156) !== h.reduce((a, b, i) => a + (i >= 148 && i < 156 ? 32 : b), 0))
      throw new Error("tar 校验和不符");
    const size = num(124, 136);
    const content = bytes.subarray(pos, pos + size);
    pos += Math.ceil(size / 512) * 512;
    if (pos > bytes.length) throw new Error("归档截断");
    const type = text(156, 157);
    if (type === "g" || type === "x") {
      const override = paxPath(content);
      if (override !== undefined) {
        if (type === "g") throw new Error("不支持全局 pax 路径");
        nextPath = override;
      }
      continue;
    }
    const pre = text(345, 500);
    const name = nextPath ?? (pre ? pre + "/" : "") + text(0, 100);
    nextPath = undefined;
    const parts = name.replace(/\/$/, "").split("/");
    if (parts.some((s) => !safeComponent(s))) throw new Error("归档路径越界");
    const top = parts.shift();
    prefix ??= top;
    if (top !== prefix) throw new Error("归档包含多个根目录");
    if (
      !parts.length ||
      type === "1" ||
      type === "2" ||
      parts.some((s) => s.toLowerCase() === ".git")
    )
      continue;
    const dest = path.join(target, ...parts);
    if (type === "5") {
      await mkdir(dest, { recursive: true });
      continue;
    }
    if (type !== "0" && type !== "") throw new Error("不支持的 tar 条目");
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, content, { flag: "wx" });
  }
  if (nextPath !== undefined) throw new Error("归档截断");
  if (!prefix) throw new Error("归档为空");
  return prefix;
}
async function downloadArchive(slug: string, ref: string) {
  const res = await fetch(
    `https://api.github.com/repos/${slug}/tarball/${encodeURIComponent(ref)}`,
    { signal: AbortSignal.timeout(90_000) },
  );
  if (!res.ok || !res.body) throw new Error("GitHub 归档下载失败");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    const value: unknown = result.value;
    if (!(value instanceof Uint8Array)) throw new Error("归档数据无效");
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("归档过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
export async function fetchPluginTree(
  source: Manifest,
  dest: string,
  options: MarketDownloadOptions,
) {
  const available = options.gitAvailable ?? (await hasGit());
  const { url, slug } = checkGitSource(source, available, options);
  const sha = typeof source.sha === "string" ? source.sha : undefined;
  const ref = typeof source.ref === "string" ? source.ref : undefined;
  let commit: string;
  if (available) {
    const local = options.localGit === true || options.githubRepo !== undefined;
    await git(["init", "-q", dest]);
    await git(
      [
        "-c",
        "fetch.recurseSubmodules=false",
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        "--depth=1",
        "--",
        url,
        sha ?? ref ?? "HEAD",
      ],
      dest,
      local,
    );
    await git(
      [
        "-c",
        "submodule.recurse=false",
        "-c",
        "core.hooksPath=" + path.join(dest, ".git", "no-hooks"),
        "checkout",
        "--no-recurse-submodules",
        "--detach",
        "FETCH_HEAD",
      ],
      dest,
      local,
    );
    commit = await currentCommit(dest);
  } else {
    if (!slug) throw new Error("此来源需要 Git");
    const prefix = await extractGithubArchive(
      await (options.downloadArchive ?? downloadArchive)(slug, sha ?? ref ?? "HEAD"),
      dest,
    );
    commit = sha ?? /-([0-9a-f]{7,40})$/i.exec(prefix)?.[1] ?? "";
    if (!commit) throw new Error("归档缺少提交标识");
  }
  const root =
    source.source === "git-subdir" && typeof source.path === "string"
      ? await resolveMarketPath(dest, "./" + source.path.replace(/^\.\//, ""))
      : dest;
  if (
    source.source === "git-subdir" &&
    (typeof source.path !== "string" || !source.path || path.isAbsolute(source.path))
  )
    throw new Error("无效的 Git 子目录");
  return { root, commit };
}
