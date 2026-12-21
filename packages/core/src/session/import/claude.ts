import type { Platform } from "../../platform/index.js";
import { object, rows, str, time, type Item, type Reader, type Row } from "./types.js";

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
    // 压缩边界重新开始物理链，逻辑父节点仍指向压缩前的主线。
    const parent =
      r.type === "system" && r.subtype === "compact_boundary"
        ? str(r.logicalParentUuid) || str(r.parentUuid)
        : str(r.parentUuid);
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
      if (r.type === "user" && !r.isCompactSummary)
        title = texts(r).join("\n").trim().split(/\r?\n/)[0] ?? "";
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

export function claudeReader(platform: Platform): Reader {
  const { fs, paths } = platform;
  async function* files() {
    const root = paths.join(
      str(platform.env("CLAUDE_CONFIG_DIR")) || paths.join(platform.homeDir(), ".claude"),
      "projects",
    );
    for (const project of await fs.readdir(root).catch(() => [])) {
      if (project.type !== "directory") continue;
      for (const f of await fs.readdir(project.path).catch(() => [])) {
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
    async list() {
      const list = [];
      for await (const f of files()) {
        const info = await scan(platform, f.path, f.id).catch(() => undefined);
        if (info) list.push(info.session);
      }
      return list;
    },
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
