import { setTimeout as delay } from "node:timers/promises";
import { SessionError } from "../session/errors.js";
import { acquireSessionLock } from "../session/lock.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { enqueueConfigWrite, writeJsonAtomic } from "../config/files.js";
import type { Platform } from "../platform/index.js";
import {
  ASSISTANT_IMAGE_MAX_BYTES,
  isReasoningEffort,
  normalizeAssistantAvatar,
  PERMISSION_PRESET_NAMES,
  type AssistantAvatar,
  type AssistantAvatarImage,
  type AssistantConfig,
  type AssistantUpdate,
} from "../protocol/index.js";
import { parseImageSize, sniffImageMime } from "../tools/image.js";

export class AssistantError extends Error {
  constructor(
    readonly code:
      | "assistant_busy"
      | "assistant_not_found"
      | "assistant_exists"
      | "invalid_field"
      | "no_model"
      | "assistant_unavailable",
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = "AssistantError";
  }
}

/** 文件里的条目。`movedFrom` 是当前段的首个工作目录（null 为没有），只在它与配置不同、等待换段时存在。 */
export interface StoredAssistant extends AssistantConfig {
  movedFrom?: string | null | undefined;
  openingPending?: true | undefined;
}

const IMAGE_EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;

function mergeAvatar(
  before: AssistantAvatar | undefined,
  given: AssistantAvatar | undefined,
): AssistantAvatar | undefined {
  const patch = normalizeAssistantAvatar(given);
  if (!patch) return before;
  const looks = { ...before?.looks };
  for (const [figure, look] of Object.entries(patch.looks ?? {}))
    looks[figure as keyof typeof looks] = { ...looks[figure as keyof typeof looks], ...look };
  return normalizeAssistantAvatar({
    figure: patch.figure ?? before?.figure,
    image: before?.image,
    looks,
  });
}

export function createAssistantStore(platform: Platform, home: string) {
  const { fs, paths } = platform;
  const file = paths.join(home, "assistants.json");
  const imageDir = (id: string) => paths.join(home, "assistants", id);
  const schema = z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(1),
    model: z.string().regex(/^[^/\s]+\/\S+$/),
    reasoningEffort: z.string().refine(isReasoningEffort).optional(),
    permissionPreset: z.enum(PERMISSION_PRESET_NAMES),
    workspaces: z.array(z.string().refine((dir) => paths.isAbsolute(dir))),
    instructions: z.string(),
    // 形象只影响显示：不认识的标识逐项丢弃，不让整条配置失效
    alwaysAllow: z
      .object({ start: z.boolean().optional(), send: z.boolean().optional() })
      .optional(),
    avatar: z.unknown().transform(normalizeAssistantAvatar).optional(),
    openingPending: z.literal(true).optional().catch(undefined),
    movedFrom: z.string().nullable().optional().catch(undefined),
  });
  const envelope = z.object({ version: z.literal(1), assistants: z.array(z.unknown()) });

  function parse(raw: unknown) {
    const result = schema.safeParse(raw);
    if (!result.success) return result;
    const { avatar, movedFrom, ...rest } = result.data;
    const data: StoredAssistant = {
      ...rest,
      ...(avatar ? { avatar } : {}),
      ...(movedFrom !== undefined ? { movedFrom } : {}),
    };
    return { success: true as const, data };
  }

  async function read() {
    const entries = new Map<string, StoredAssistant>();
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
      const entry = parse(raw);
      if (entry.success && !entries.has(entry.data.id)) entries.set(entry.data.id, entry.data);
    }
    return { entries, corrupt: false };
  }

  // 不同窗口可能各有一个后台，本进程的写队列只覆盖同一个 FileSystem。
  async function lockConfig() {
    await fs.mkdir(home, { mode: 0o700 });
    const lockPath = paths.join(home, "assistants.lock");
    for (let attempt = 0; ; attempt++) {
      try {
        return await acquireSessionLock(fs, platform, lockPath);
      } catch (error) {
        if (!(error instanceof SessionError) || error.code !== "session_locked" || attempt >= 100)
          throw error;
        await delay(20);
      }
    }
  }

  /** 读取、修改、写回在同一个写入队列里完成，并发保存不丢字段 */
  function commit<R>(change: (entries: Map<string, StoredAssistant>) => Promise<R> | R) {
    return enqueueConfigWrite(fs, async () => {
      const lock = await lockConfig();
      try {
        const { entries, corrupt } = await read();
        const result = await change(entries);
        if (corrupt) await fs.rename(file, `${file}.corrupt-${randomUUID()}`);
        await writeJsonAtomic(
          fs,
          paths,
          file,
          { version: 1, assistants: [...entries.values()] },
          { dirMode: 0o700 },
        );
        return result;
      } finally {
        await lock.release();
      }
    });
  }

  function existing(entries: Map<string, StoredAssistant>, id: string): StoredAssistant {
    const entry = entries.get(id);
    if (!entry) throw new AssistantError("assistant_not_found", "助理不存在");
    return entry;
  }

  async function checked(raw: Record<string, unknown>, known: readonly string[]) {
    const parsed = parse(raw);
    if (!parsed.success)
      throw new AssistantError(
        "invalid_field",
        "助理设置无效",
        String(parsed.error.issues[0]?.path[0] ?? "assistant"),
      );
    // 只检查新加的目录：已有目录暂时不在时，仍能改名称或移除其他目录
    for (const dir of parsed.data.workspaces) {
      if (known.some((old) => paths.equals(old, dir))) continue;
      if ((await fs.stat(dir).catch(() => undefined))?.type !== "directory")
        throw new AssistantError("invalid_field", "工作目录不存在", "workspaces");
    }
    return parsed.data;
  }

  const sameDir = (a: string | null, b: string | null) =>
    a === null || b === null ? a === b : paths.equals(a, b);

  return {
    async get(id?: string): Promise<StoredAssistant | undefined> {
      const { entries } = await read();
      return id === undefined ? entries.values().next().value : entries.get(id);
    },
    create(input: Omit<AssistantConfig, "id">): Promise<StoredAssistant> {
      return commit(async (entries) => {
        if (entries.size) throw new AssistantError("assistant_exists", "助理已存在");
        const next = await checked({ ...input, id: randomUUID() }, []);
        next.openingPending = true;
        entries.set(next.id, next);
        return next;
      });
    },
    update({
      id,
      avatar,
      alwaysAllow,
      addWorkspaces,
      removeWorkspaces,
      ...input
    }: AssistantUpdate): Promise<StoredAssistant> {
      return commit(async (entries) => {
        const before = existing(entries, id);
        // 省略或 undefined 的字段保持原值，null 清除（只用于可选字段）
        const merged: Record<string, unknown> = Object.fromEntries(
          Object.entries({
            ...before,
            ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
          }).filter(([, value]) => value !== null),
        );
        if (addWorkspaces || removeWorkspaces) {
          const dirs = (input.workspaces ?? before.workspaces).filter(
            (dir) => !removeWorkspaces?.some((old) => paths.equals(old, dir)),
          );
          for (const dir of addWorkspaces ?? [])
            if (!dirs.some((old) => paths.equals(old, dir))) dirs.push(dir);
          merged.workspaces = dirs;
        }
        if (alwaysAllow !== undefined)
          merged.alwaysAllow = { ...before.alwaysAllow, ...alwaysAllow };
        merged.avatar = mergeAvatar(before.avatar, avatar);
        const next = await checked(merged, before.workspaces);
        const origin =
          before.movedFrom === undefined ? (before.workspaces[0] ?? null) : before.movedFrom;
        if (sameDir(origin, next.workspaces[0] ?? null)) delete next.movedFrom;
        else next.movedFrom = origin;
        entries.set(id, next);
        return next;
      });
    },
    /** 保存后应用失败时放回原值；创建失败时传 undefined */
    restore(id: string, before: StoredAssistant | undefined): Promise<void> {
      return commit((entries) => {
        if (before) entries.set(id, before);
        else entries.delete(id);
      });
    },
    claimOpening(id: string) {
      return commit((entries) => {
        const entry = existing(entries, id);
        if (!entry.openingPending) return false;
        delete entry.openingPending;
        return true;
      });
    },
    /** 新段已经用上当前的首个工作目录 */
    settle(id: string): Promise<void> {
      return commit((entries) => {
        const entry = entries.get(id);
        if (entry) delete entry.movedFrom;
      });
    },
    async remove(id: string): Promise<void> {
      await commit((entries) => {
        existing(entries, id);
        entries.delete(id);
      });
      await fs.rm(imageDir(id), { recursive: true, force: true }).catch(() => undefined);
    },
    async setImage(id: string, base64: string): Promise<StoredAssistant> {
      const invalid = (message: string) => new AssistantError("invalid_field", message, "avatar");
      // base64 每 4 个字符对应 3 个字节，解码前先挡住明显超限的输入
      if (base64.length > (ASSISTANT_IMAGE_MAX_BYTES / 3) * 4 + 4)
        throw invalid("图片不能超过 1 MB");
      const data = Buffer.from(base64, "base64");
      if (data.length > ASSISTANT_IMAGE_MAX_BYTES) throw invalid("图片不能超过 1 MB");
      const mime = sniffImageMime(data);
      if (mime === undefined || mime === "image/gif" || !parseImageSize(data, mime))
        throw invalid("只支持 PNG、JPEG、WebP 图片");
      const name = `${createHash("sha256").update(data).digest("hex").slice(0, 16)}.${IMAGE_EXTENSIONS[mime]}`;
      let old: string | undefined;
      const next = await commit(async (entries) => {
        const entry = existing(entries, id);
        await fs.mkdir(imageDir(id), { mode: 0o700 });
        await fs.writeFile(paths.join(imageDir(id), name), data);
        old = entry.avatar?.image;
        entry.avatar = { ...entry.avatar, figure: "image", image: name };
        return entry;
      });
      if (old !== undefined && old !== name)
        await fs.unlink(paths.join(imageDir(id), old)).catch(() => undefined);
      return next;
    },
    async readImage(id: string): Promise<AssistantAvatarImage | null> {
      const name = (await read()).entries.get(id)?.avatar?.image;
      if (name === undefined) return null;
      const data = await fs.readFile(paths.join(imageDir(id), name)).catch(() => undefined);
      const mimeType = data && sniffImageMime(data);
      if (!data || !mimeType || mimeType === "image/gif") return null;
      return { mimeType, data: Buffer.from(data).toString("base64") };
    },
  };
}
