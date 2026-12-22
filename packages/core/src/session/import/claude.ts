import {
  fsErrorCode,
  type FileStat,
  type FileSystem,
  type Platform,
} from "../../platform/index.js";
import type { ImportableSession } from "../../protocol/index.js";
import { object, rows, shareList, str, time, type Item, type Reader, type Row } from "./types.js";

const metadata = new Set([
  "attachment",
  "system",
  "custom-title",
  "ai-title",
  "file-history-snapshot",
  "queue-operation",
  "progress",
  "summary",
  "last-prompt",
  "permission-mode",
  "agent-name",
  "agent-color",
  "pr-link",
  "tag",
  "mode",
  "worktree-state",
]);
function parse(text: string) {
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}
function blocks(row: Row) {
  const content = object(row.message).content;
  return typeof content === "string" ? [{ type: "text", text: content } as Row] : rows(content);
}
function texts(row: Row) {
  return blocks(row)
    .filter((b) => b.type === "text")
    .map((b) => str(b.text))
    .filter(Boolean);
}

function firstLine(row: Row) {
  return texts(row).join("\n").trim().split(/\r?\n/)[0] ?? "";
}

function parentOf(r: Row) {
  // 压缩边界重新开始物理链，逻辑父节点仍指向压缩前的主线。
  return r.type === "system" && r.subtype === "compact_boundary"
    ? str(r.logicalParentUuid) || str(r.parentUuid)
    : str(r.parentUuid);
}

// 只在完整行上解码 UTF-8。跨多个块的长行在找到行首后一次拼接。
async function* backwards(fs: FileSystem, path: string, end: number) {
  const parts: Buffer[] = [];
  let size = 128 * 1024;
  while (end > 0) {
    const start = Math.max(0, end - size);
    const data = await fs.readFileSlice(path, end - start, start);
    const block = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const starts: number[] = [];
    for (let i = block.indexOf(10); i !== -1; i = block.indexOf(10, i + 1)) starts.push(i + 1);
    let to = block.length;
    for (const from of starts.reverse()) {
      const line = block.subarray(from, to);
      if (parts.length) {
        parts.push(line);
        yield Buffer.concat(parts.reverse());
        parts.length = 0;
      } else if (line.length) yield line;
      to = from - 1;
    }
    if (to) parts.push(block.subarray(0, to));
    end = start;
    size = 1024 * 1024;
  }
  if (parts.length) yield Buffer.concat(parts.reverse());
}

const titleMarker = Buffer.from('-title"');
async function describe(
  platform: Platform,
  path: string,
  id: string,
  stat: FileStat,
): Promise<ImportableSession | undefined> {
  let cwd = "",
    custom = "",
    generated = "",
    first = "";
  const branch = new Set<string>();
  let updatedAt: number | undefined;
  let parent = "";
  let nextText = "";
  for await (const line of backwards(platform.fs, path, stat.size)) {
    // 标题可能在分支之外；其余行只需检查当前父节点。
    if (
      updatedAt !== undefined &&
      !line.includes(titleMarker) &&
      !(parent && line.includes(parent)) &&
      !line.includes("\\u")
    )
      continue;
    const row = parse(line.toString());
    const visible = !row.isSidechain && !row.isMeta;
    if (visible && row.type === "custom-title") custom ||= str(row.customTitle).trim();
    if (visible && row.type === "ai-title") generated ||= str(row.aiTitle).trim();
    const uuid = str(row.uuid);
    const message = visible && (row.type === "user" || row.type === "assistant");
    if (uuid && (updatedAt === undefined ? message : uuid === parent)) {
      branch.add(uuid);
      const next = parentOf(row);
      parent = branch.has(next) ? "" : next;
      if (message) {
        updatedAt ??= time(row.timestamp, stat.mtimeMs);
        cwd ||= str(row.cwd);
      }
      if (row.type === "user" && !row.isCompactSummary) {
        // 对应 scan 的第二遍：从首个可见用户节点开始，取分支上第一条非空正文。
        const text = firstLine(row);
        if (text) nextText = text;
        if (visible) first = nextText;
      }
    }
    if (custom && cwd) break;
  }
  if (updatedAt === undefined) return;
  // 父节点可能写在子节点之后。缺少确定标题或目录时用完整索引消解乱序引用。
  if (parent && (!cwd || (!custom && !generated))) return (await scan(platform, path, id))?.session;
  if (!cwd || !platform.paths.isAbsolute(cwd)) return;
  return { id, cwd, updatedAt, title: custom || generated || first || "未命名会话" };
}

function ignoreMissing(error: unknown) {
  if (fsErrorCode(error) !== "ENOENT") throw error;
}

// 第一遍只保留父指针与字节位置。最后一条主线消息决定分支，末尾标题等不改变叶子。
async function scan(platform: Platform, path: string, id: string) {
  const { fs } = platform;
  const stat = await fs.lstat(path);
  if (stat.type !== "file") return;
  const range = { start: 0, end: stat.size, includeTail: true };
  const nodes = new Map<
    string,
    { parent: string; end: number; cwd: string; at: number; message: boolean; user: boolean }
  >();
  let leaf = "",
    custom = "",
    generated = "",
    skipped = 0;
  for await (const line of fs.readLines(path, undefined, range)) {
    const r = parse(line.text);
    const parent = parentOf(r);
    if (r.isSidechain || r.isMeta) {
      if (str(r.uuid))
        nodes.set(str(r.uuid), {
          parent,
          end: line.end,
          cwd: "",
          at: 0,
          message: false,
          user: false,
        });
      continue;
    }
    if (r.type === "custom-title") custom = str(r.customTitle).trim() || custom;
    if (r.type === "ai-title") generated = str(r.aiTitle).trim() || generated;
    const message = r.type === "user" || r.type === "assistant";
    if (!message && !metadata.has(str(r.type))) skipped++;
    const uuid = str(r.uuid);
    if (!uuid) {
      if (message) skipped++;
      continue;
    }
    nodes.set(uuid, {
      parent,
      end: line.end,
      cwd: str(r.cwd),
      at: time(r.timestamp, stat.mtimeMs),
      message,
      user: r.type === "user" && !r.isCompactSummary,
    });
    if (message) leaf = uuid;
  }
  const branch = new Set<number>();
  let cwd = "",
    createdAt = stat.mtimeMs,
    firstUser = 0;
  const updatedAt = nodes.get(leaf)?.at ?? stat.mtimeMs;
  while (leaf) {
    const node = nodes.get(leaf);
    if (!node || branch.has(node.end)) break;
    branch.add(node.end);
    leaf = node.parent;
    if (node.message) {
      cwd ||= node.cwd;
      createdAt = node.at;
      if (node.user) firstUser = node.end;
    }
  }
  if (!cwd || !platform.paths.isAbsolute(cwd)) return;
  let title = custom || generated;
  if (!title && firstUser) {
    for await (const line of fs.readLines(path, undefined, range)) {
      if (line.end < firstUser || !branch.has(line.end)) continue;
      const r = parse(line.text);
      if (r.type === "user" && !r.isCompactSummary) title = firstLine(r);
      if (title) break;
    }
  }
  return {
    session: { id, cwd, title: title || "未命名会话", updatedAt },
    range,
    branch,
    createdAt,
    skipped,
  };
}

interface CachedFile {
  stat: FileStat;
  session: ImportableSession | undefined;
}

export function claudeReader(platform: Platform): Reader {
  const { fs, paths } = platform;
  let cache = new Map<string, CachedFile>();
  async function* files(listing = false) {
    const directories = (path: string) =>
      fs.readdir(path).catch((error: unknown) => {
        if (listing) ignoreMissing(error);
        return [];
      });
    const root = paths.join(
      str(platform.env("CLAUDE_CONFIG_DIR")) || paths.join(platform.homeDir(), ".claude"),
      "projects",
    );
    for (const project of await directories(root)) {
      if (project.type !== "directory") continue;
      for (const f of await directories(project.path)) {
        if (
          f.type === "file" &&
          /^[\w-]+\.jsonl$/.test(f.name) &&
          !/(token|oauth|credential|auth)/i.test(f.name)
        )
          yield { id: f.name.slice(0, -6), path: f.path };
      }
    }
  }
  return {
    list: shareList(async () => {
      const next = new Map<string, CachedFile>();
      const entries = [];
      for await (const file of files(true)) entries.push(file);
      const work = entries.entries();
      const list = new Array<ImportableSession | undefined>(entries.length);
      // 少量并发隐藏打开文件的等待，按枚举顺序返回。失败时等在途任务结束再允许重试。
      async function worker() {
        for (const [index, { path, id }] of work) {
          try {
            const stat = await fs.lstat(path);
            if (stat.type !== "file") continue;
            const old = cache.get(path);
            const session =
              old?.stat.size === stat.size && old.stat.mtimeMs === stat.mtimeMs
                ? old.session
                : await describe(platform, path, id, stat);
            next.set(path, { stat, session });
            list[index] = session;
          } catch (error) {
            ignoreMissing(error);
          }
        }
      }
      const results = await Promise.allSettled([worker(), worker(), worker()]);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      cache = next;
      return list.filter((row) => row !== undefined);
    }),
    async *read(id): AsyncGenerator<Item> {
      for await (const f of files()) {
        if (f.id !== id) continue;
        const info = await scan(platform, f.path, id);
        if (!info) break;
        yield { kind: "session", session: info.session, createdAt: info.createdAt };
        for (let i = 0; i < info.skipped; i++) yield { kind: "skip" };
        let active = false,
          last = info.createdAt;
        for await (const line of fs.readLines(f.path, undefined, info.range)) {
          if (!info.branch.has(line.end)) continue;
          const row = parse(line.text);
          if (row.isMeta || row.isSidechain || (row.type !== "user" && row.type !== "assistant"))
            continue;
          const at = time(row.timestamp, last);
          const text = texts(row);
          if (row.isCompactSummary) {
            if (active) yield { kind: "end", at: last };
            active = false;
            if (text.length) yield { kind: "summary", at, text: text.join("\n") };
            else yield { kind: "skip" };
            continue;
          }
          const images: string[] = [];
          const parts: Item[] = [];
          for (const b of blocks(row)) {
            switch (b.type) {
              case "text":
                if (row.type === "assistant" && str(b.text))
                  parts.push({
                    kind: "assistant",
                    at,
                    text: str(b.text),
                    model: str(object(row.message).model) || "unknown",
                  });
                break;
              case "thinking":
              case "redacted_thinking":
                break;
              case "image":
                if (row.type === "user" && str(object(b.source).data))
                  images.push(str(object(b.source).data));
                else yield { kind: "skip" };
                break;
              case "tool_use":
              case "server_tool_use":
                if (str(b.id) && str(b.name))
                  parts.push({
                    kind: "call",
                    at,
                    id: str(b.id),
                    name: str(b.name),
                    input: b.input ?? {},
                  });
                else yield { kind: "skip" };
                break;
              case "tool_result":
                parts.push({
                  kind: "result",
                  id: str(b.tool_use_id),
                  at,
                  error: b.is_error === true,
                  output: b.content ?? "",
                });
                break;
              default:
                yield { kind: "skip" };
            }
          }
          const user = row.type === "user" && (text.length > 0 || images.length > 0);
          if (!user && !parts.length) continue;
          if (user && active && !parts.some((p) => p.kind === "result")) {
            yield { kind: "end", at: last };
            active = false;
          }
          if (!active) {
            yield { kind: "start", at };
            active = true;
          }
          yield* parts;
          if (user) yield { kind: "user", at, text, images };
          last = at;
        }
        if (active) yield { kind: "end", at: last };
        return;
      }
      throw Error("找不到会话");
    },
  };
}
