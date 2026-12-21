import { createHash } from "node:crypto";
import type { Platform } from "../../platform/index.js";
import {
  LOG_FORMAT_VERSION,
  encodeDurableEvent,
  type DurableType,
  type DurablePayload,
  type DurableEvent,
  type ModelRef,
  type ImportSource,
  type ImageAttachment,
} from "../../protocol/index.js";
import { acquireSessionLock } from "../lock.js";
import { newSessionId, type createSessionStore } from "../store.js";
import { claudeReader } from "./claude.js";
import { codexReader } from "./codex.js";
import type { Reader } from "./types.js";

interface Dependencies {
  platform: Platform;
  sessionsDir: string;
  store: ReturnType<typeof createSessionStore>;
  version: string;
  defaultModel(cwd: string): ModelRef;
  images(id: string): (data: string) => Promise<ImageAttachment | undefined>;
}
interface Result {
  sessionId: string;
  skipped: number;
}

export function createSessionImporter(deps: Dependencies) {
  const { platform, sessionsDir, store } = deps;
  const { fs, paths } = platform;
  const readers: Record<ImportSource, Reader> = {
    "claude-code": claudeReader(platform),
    codex: codexReader(platform, sessionsDir),
  };
  const pending = new Map<string, Promise<Result>>();
  async function existing(source: ImportSource) {
    const ids = new Map<string, string>();
    for (const s of await store.list({ includeArchived: true }))
      if (s.imported?.source === source) ids.set(s.imported.sourceId, s.id);
    return ids;
  }
  async function run(source: ImportSource, sourceId: string, key: string) {
    await fs.mkdir(sessionsDir);
    const lock = await acquireSessionLock(
      fs,
      platform,
      paths.join(sessionsDir, `.import-${createHash("sha256").update(key).digest("hex")}.lock`),
    );
    try {
      const found = (await existing(source)).get(sourceId);
      if (found) return { sessionId: found, skipped: 0 };
      const sessionId = newSessionId();
      const save = deps.images(sessionId);
      return await store.writeImport(sessionId, async (path) => {
        let seq = 0,
          skipped = 0,
          turn = 0,
          steps = 0,
          turnId: string | undefined,
          title = "",
          updatedAt = 0,
          activity: { at: number; seq: number } | undefined,
          buffer = "",
          user = false;
        const calls = new Map<string, { name: string; callId: string }>();
        function emit<T extends DurableType>(type: T, at: number, payload: DurablePayload<T>) {
          const event = {
            type,
            sessionId,
            seq: ++seq,
            time: new Date(at).toISOString(),
            turnId,
            payload,
          } as DurableEvent;
          buffer += encodeDurableEvent(event) + "\n";
        }
        for await (const item of readers[source].read(sourceId)) {
          switch (item.kind) {
            case "skip":
              skipped++;
              break;
            case "session": {
              const { cwd } = item.session;
              updatedAt = item.session.updatedAt;
              if (!paths.isAbsolute(cwd)) throw Error("找不到工作目录");
              title = item.session.title;
              emit("session.created", item.createdAt, {
                formatVersion: LOG_FORMAT_VERSION,
                nocturneVersion: deps.version,
                cwd,
                workspaceRoot: cwd,
                model: deps.defaultModel(cwd),
                permissionPreset: "default",
                imported: { source, sourceId, importedAt: new Date().toISOString() },
              });
              break;
            }
            case "start":
              turnId = `imported-${++turn}`;
              steps = 0;
              user = false;
              emit("turn.started", item.at, { turnIndex: turn });
              break;
            case "user": {
              const attachments: ImageAttachment[] = [];
              for (const data of item.images) {
                const att = await save(data);
                if (att) attachments.push(att);
                else skipped++;
              }
              if (item.text.length || attachments.length) {
                emit("message.user", item.at, {
                  messageId: `imported-${seq}`,
                  content: item.text.map((text) => ({ type: "text", text })),
                  ...(attachments.length ? { attachments } : {}),
                  ...(user ? { steer: true } : {}),
                });
                activity = { at: item.at, seq };
                user = true;
              }
              break;
            }
            case "assistant":
              steps++;
              emit("message.assistant", item.at, {
                messageId: `imported-${seq}`,
                content: [{ type: "text", text: item.text }],
                model: { provider: source, model: item.model },
                toolCalls: [],
                finishReason: "stop",
              });
              break;
            case "call": {
              if (calls.has(item.id)) {
                skipped++;
                break;
              }
              const call = { name: item.name, callId: `imported-${seq}` };
              calls.set(item.id, call);
              emit("tool.started", item.at, {
                ...call,
                imported: true,
                input: item.input,
                subjects: [],
                permission: { action: "allow", source: "non_interactive" },
                fileEffects: "none",
              });
              break;
            }
            case "result": {
              const call = calls.get(item.id);
              if (!call) {
                skipped++;
                break;
              }
              calls.delete(item.id);
              emit("tool.completed", item.at, {
                ...call,
                imported: true,
                status: item.error ? "error" : "ok",
                modelContent:
                  typeof item.output === "string" ? item.output : JSON.stringify(item.output),
                output: item.output,
              });
              break;
            }
            case "summary":
              emit("context.compacted", item.at, {
                kind: "summary",
                throughSeq: seq,
                summary: item.text,
              });
              break;
            case "end":
              for (const call of calls.values())
                emit("tool.completed", item.at, {
                  ...call,
                  imported: true,
                  status: "interrupted",
                  modelContent: "",
                });
              calls.clear();
              emit("turn.completed", item.at, {
                reason: "done",
                steps,
                usage: { inputTokens: 0, outputTokens: 0 },
              });
              turnId = undefined;
              break;
          }
          if (buffer.length >= 65536) {
            await fs.appendFile(path, buffer);
            buffer = "";
          }
        }
        if (!turn) throw Error("没有可导入的会话");
        emit("session.titled", updatedAt, { source: "user", title });
        await fs.appendFile(path, buffer);
        return { title, titleSeq: seq, activity, skipped };
      });
    } finally {
      await lock.release();
    }
  }
  return {
    async listImportableSessions(source: ImportSource) {
      const [list, ids] = await Promise.all([readers[source].list(), existing(source)]);
      return list.map((s) => {
        const sessionId = ids.get(s.id);
        return sessionId ? { ...s, sessionId } : s;
      });
    },
    importSession(source: ImportSource, sourceId: string) {
      const key = JSON.stringify([source, sourceId]);
      let job = pending.get(key);
      if (!job) {
        job = run(source, sourceId, key).finally(() => pending.delete(key));
        pending.set(key, job);
      }
      return job;
    },
  };
}
