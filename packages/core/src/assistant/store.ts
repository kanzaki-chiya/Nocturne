import { randomUUID } from "node:crypto";
import { z } from "zod";
import { enqueueConfigWrite, writeJsonAtomic } from "../config/files.js";
import type { Platform } from "../platform/index.js";
import {
  isReasoningEffort,
  PERMISSION_PRESET_NAMES,
  type AssistantConfig,
  type AssistantUpdate,
} from "../protocol/index.js";

export class AssistantError extends Error {
  constructor(
    readonly code:
      | "assistant_busy"
      | "assistant_not_found"
      | "assistant_exists"
      | "invalid_field"
      | "assistant_unavailable",
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "AssistantError";
  }
}

export function createAssistantStore(platform: Platform, home: string) {
  const { fs, paths } = platform;
  const file = paths.join(home, "assistants.json");
  const schema = z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(1),
    model: z.string().regex(/^[^/\s]+\/\S+$/),
    reasoningEffort: z.string().refine(isReasoningEffort).optional(),
    permissionPreset: z.enum(PERMISSION_PRESET_NAMES),
    workspaces: z.array(z.string().refine((dir) => paths.isAbsolute(dir))),
    instructions: z.string(),
  });
  const envelope = z.object({ version: z.literal(1), assistants: z.array(z.unknown()) });

  async function read() {
    const entries = new Map<string, AssistantConfig>();
    if (!(await fs.exists(file))) return { entries, corrupt: false };
    const text = await fs.readTextFile(file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { entries, corrupt: true };
    }
    const data = envelope.safeParse(parsed);
    if (!data.success) return { entries, corrupt: true };
    for (const raw of data.data.assistants) {
      const entry = schema.safeParse(raw);
      if (entry.success && !entries.has(entry.data.id)) entries.set(entry.data.id, entry.data);
    }
    return { entries, corrupt: false };
  }

  return {
    async get(id?: string): Promise<AssistantConfig | undefined> {
      const { entries } = await read();
      return id === undefined ? entries.values().next().value : entries.get(id);
    },
    change(id: string | undefined, input?: Omit<AssistantUpdate, "id"> & { id?: string }) {
      return enqueueConfigWrite(fs, async () => {
        const { entries, corrupt } = await read();
        if (id === undefined && entries.size)
          throw new AssistantError("assistant_exists", "助理已存在");
        if (id !== undefined && !entries.has(id))
          throw new AssistantError("assistant_not_found", "助理不存在");
        const key = id ?? randomUUID();
        // 省略或 undefined 的字段保持原值，null 清除（只用于可选字段）
        let merged: Record<string, unknown> | undefined;
        if (input !== undefined) {
          const kept = Object.entries({ ...entries.get(key) }).filter(
            ([field]) => (input as Record<string, unknown>)[field] !== null,
          );
          const given = Object.entries(input).filter(([, value]) => value != null);
          merged = { ...Object.fromEntries(kept), ...Object.fromEntries(given), id: key };
        }
        const parsed = merged === undefined ? undefined : schema.safeParse(merged);
        if (parsed && !parsed.success)
          throw new AssistantError(
            "invalid_field",
            "助理设置无效",
            String(parsed.error.issues[0]?.path[0] ?? "assistant"),
          );
        const next = parsed?.data;
        if (next) {
          for (const dir of next.workspaces) {
            if ((await fs.stat(dir).catch(() => undefined))?.type !== "directory")
              throw new AssistantError("invalid_field", "工作目录不存在", "workspaces");
          }
          entries.set(key, next);
        } else entries.delete(key);
        if (corrupt) await fs.rename(file, `${file}.corrupt-${randomUUID()}`);
        await writeJsonAtomic(
          fs,
          paths,
          file,
          { version: 1, assistants: [...entries.values()] },
          { dirMode: 0o700 },
        );
        return next;
      });
    },
  };
}
