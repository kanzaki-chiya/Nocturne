import { fsErrorCode, type Platform } from "../../platform/index.js";
import {
  object,
  rows,
  shareList,
  str,
  time,
  type Reader,
  type Row,
  type Item,
  type ImportImage,
} from "./types.js";

// app-server 的一行可包含整个会话。把 turns 数组逐项拆出，其余信封（包括
// 可能在数组之后的线程元数据）仍用 JSON.parse 校验。引号内的括号不参与计数。
async function* replies(
  stream: AsyncIterable<Buffer>,
  writeTurn?: (turn: string) => Promise<void>,
) {
  const decoder = new TextDecoder();
  let head = "",
    part = "",
    depth = 0,
    quoted = false,
    escaped = false,
    inTurns = false;
  for await (const bytes of stream) {
    const chunk = decoder.decode(bytes, { stream: true });
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === '"') quoted = false;
        continue;
      }
      if (c === '"') {
        quoted = true;
        continue;
      }
      if (c === "\n") {
        if (inTurns || depth !== 0) throw Error("会话文件无法解析");
        head += chunk.slice(start, i);
        start = i + 1;
        if (head.trim()) yield object(JSON.parse(head));
        head = "";
        continue;
      }
      if (c === "[" && depth === 3 && writeTurn) {
        head += chunk.slice(start, i + 1);
        start = i + 1;
        if (/"turns"\s*:\s*\[$/.test(head)) inTurns = true;
      }
      if (inTurns && depth === 4 && (c === "," || c === "]")) {
        part += chunk.slice(start, i);
        if (part.trim() && writeTurn) await writeTurn(part);
        part = "";
        start = i + 1;
        if (c === "]") {
          head += "]";
          inTurns = false;
        }
      }
      if (c === "[" || c === "{") depth++;
      else if (c === "]" || c === "}") depth--;
    }
    if (inTurns) part += chunk.slice(start);
    else head += chunk.slice(start);
  }
}

async function withServer<T>(
  platform: Platform,
  run: (call: (method: string, params: Row) => Promise<Row>) => Promise<T>,
  writeTurn?: (turn: string) => Promise<void>,
) {
  const home = platform.env("CODEX_HOME");
  const child = platform.process.spawnPipe("codex", ["app-server"], {
    envMode: "minimal",
    env: home ? { CODEX_HOME: home } : {},
    timeoutMs: 120000,
  });
  const exit = child.wait().catch(() => undefined);
  const drain = (async () => {
    for await (const _chunk of child.stderr) {
      // 持续排空管道，不把来源程序的诊断写入日志。
    }
  })().catch(() => undefined);
  const responses = replies(child.stdoutRaw, writeTurn);
  let id = 0;
  function send(msg: Row) {
    child.stdin.write(JSON.stringify(msg) + "\n");
  }
  async function call(method: string, params: Row) {
    send({ method, id: ++id, params });
    for (;;) {
      const result = await responses.next();
      if (result.done) throw child.spawnError ?? Error("无法读取 Codex 会话");
      const msg = result.value;
      if (msg.id !== id || msg.method) continue;
      if (msg.error) throw Error(str(object(msg.error).message) || "无法读取 Codex 会话");
      return object(msg.result);
    }
  }
  try {
    await call("initialize", { clientInfo: { name: "nocturne", version: "1.0.0" } });
    send({ method: "initialized" });
    return await run(call);
  } finally {
    child.stdin.end();
    await responses.return(undefined);
    await Promise.all([exit, drain]);
  }
}

function describe(t: Row) {
  if (
    t.parentThreadId ||
    str(t.source).startsWith("subAgent") ||
    object(t.source).subAgent ||
    !str(t.id) ||
    !str(t.cwd)
  )
    return;
  return {
    id: str(t.id),
    cwd: str(t.cwd),
    title: str(t.name).trim() || str(str(t.preview).trim().split(/\r?\n/)[0]) || "未命名会话",
    updatedAt: time(Number(t.updatedAt) * 1000, 0),
  };
}
function* convert(turn: Row, model: string, fallback: number): Generator<Item> {
  const start = time(Number(turn.startedAt ?? NaN) * 1000, fallback),
    end = time(Number(turn.completedAt ?? NaN) * 1000, start);
  yield { kind: "start", at: start };
  for (const [i, b] of rows(turn.items).entries()) {
    const at = time(b.startedAtMs, start),
      id = str(b.id) || String(i);
    let name = str(b.type),
      input: unknown,
      output: unknown;
    switch (b.type) {
      case "userMessage": {
        const text: string[] = [],
          images: ImportImage[] = [];
        for (const block of rows(b.content)) {
          if (block.type === "text" && str(block.text)) text.push(str(block.text));
          else if (block.type === "image" && /^data:image\/[^;]+;base64,/.test(str(block.url)))
            images.push(str(block.url).slice(str(block.url).indexOf(",") + 1));
          else if (block.type === "localImage") images.push({ path: str(block.path) });
          else yield { kind: "skip" };
        }
        if (text.length || images.length) yield { kind: "user", text, images, at };
        continue;
      }
      case "agentMessage":
        if (str(b.text)) yield { kind: "assistant", at, text: str(b.text), model };
        else yield { kind: "skip" };
        continue;
      case "reasoning":
        continue;
      case "contextCompaction": {
        const text = str(b.summary);
        if (text.trim()) yield { kind: "summary", at, text };
        else yield { kind: "skip" };
        continue;
      }
      case "commandExecution":
        input = { command: b.command, cwd: b.cwd, commandActions: b.commandActions };
        output = b.aggregatedOutput;
        break;
      case "fileChange":
        input = { changes: b.changes };
        output = b.output ?? b.changes;
        break;
      case "mcpToolCall":
        name = str(b.tool) || name;
        input = b.arguments;
        output = b.result ?? b.error;
        break;
      case "webSearch":
        input = { query: b.query, action: b.action };
        output = b.results;
        break;
      case "imageView":
        input = { path: b.path };
        output = b.output;
        break;
      default:
        yield { kind: "skip" };
        continue;
    }
    yield { kind: "call", at, id, name, input: input ?? {} };
    yield {
      kind: "result",
      id,
      at: time(b.completedAtMs, at),
      output: output ?? "",
      ...(b.type === "imageView" ? { image: { path: str(b.path) } } : {}),
      error: !!b.error || b.status === "failed" || b.status === "declined",
    };
  }
  yield { kind: "end", at: end };
}

export function codexReader(platform: Platform, sessionsDir: string): Reader {
  const { fs, paths } = platform;
  return {
    list: shareList(async () => {
      return withServer(platform, async (call) => {
        const sessions = [];
        const seen = new Set<string>();
        let cursor = "";
        do {
          const result = await call("thread/list", {
            limit: 100,
            cursor: cursor || null,
            modelProviders: [],
            sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
            useStateDbOnly: true,
            sortKey: "updated_at",
          });
          if (!Array.isArray(result.data)) throw Error("无法读取 Codex 会话");
          for (const t of rows(result.data)) {
            const s = describe(t);
            if (s) sessions.push(s);
          }
          cursor = str(result.nextCursor);
          if (seen.has(cursor)) break;
          seen.add(cursor);
        } while (cursor);
        return sessions;
      }).catch((error: unknown) => {
        if (fsErrorCode(error) === "ENOENT") return [];
        throw error;
      });
    }),
    async *read(id): AsyncGenerator<Item> {
      const dir = await fs.mkdtemp(paths.join(sessionsDir, ".codex-"));
      const path = paths.join(dir, "turns");
      try {
        await fs.createExclusive(path, "");
        const result = await withServer(
          platform,
          (call) => call("thread/read", { threadId: id, includeTurns: true }),
          async (raw) => {
            await fs.appendFile(path, raw + "\n");
          },
        );
        const thread = object(result.thread),
          session = describe(thread);
        if (session?.id !== id || !Array.isArray(thread.turns)) throw Error("找不到会话");
        const createdAt = time(Number(thread.createdAt) * 1000, session.updatedAt);
        yield { kind: "session", session, createdAt };
        for await (const { text } of fs.readLines(path))
          yield* convert(
            object(JSON.parse(text)),
            str(thread.model).trim() || "unknown",
            createdAt,
          );
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  };
}
