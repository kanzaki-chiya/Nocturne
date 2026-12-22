import { createHash } from "node:crypto";
import type { Platform } from "./platform/index.js";
import { externalRecord, normalizeExternalPath } from "./protocol/external-update.js";
import type { ExternalUpdatePayload, ImageAttachment } from "./protocol/index.js";
import type { AttachmentStore } from "./tools/attachments.js";
import {
  IMAGE_MAX_BYTES,
  MCP_IMAGE_MAX_BYTES,
  MCP_IMAGE_MAX_COUNT,
  MCP_IMAGE_MAX_EDGE,
  MCP_IMAGE_TOTAL_MAX_BYTES,
  parseImageSize,
  sniffImageMime,
} from "./tools/image.js";

interface ToolImages {
  kind?: string;
  paths?: string[];
  images?: Record<string, unknown>[];
}

export function createExternalToolImages(
  { fs, paths }: Pick<Platform, "fs" | "paths">,
  store: AttachmentStore | undefined,
) {
  const pending = new Map<string, ToolImages>();
  // agent 也可能另开一次原生 read 回传刚收到的图片，两个调用没有共同的 id。
  const sent = new Set<string>();

  async function saveImage(
    data: Uint8Array,
    signal: AbortSignal,
    declaredMime?: unknown,
    label?: string,
  ): Promise<ImageAttachment | undefined> {
    if (data.byteLength > IMAGE_MAX_BYTES) return undefined;
    const mimeType = sniffImageMime(data);
    if (
      mimeType === undefined ||
      (declaredMime !== undefined && declaredMime !== mimeType) ||
      parseImageSize(data, mimeType) === undefined
    )
      return undefined;
    if (sent.size && sent.has(createHash("sha256").update(data).digest("hex"))) return undefined;
    return store?.save({ data, mimeType, label, source: "read", signal }).catch(() => undefined);
  }

  async function saveLocation(path: string, signal: AbortSignal) {
    if (!paths.isAbsolute(path) || signal.aborted) return undefined;
    try {
      const stat = await fs.stat(path);
      if (stat.type !== "file" || stat.size > IMAGE_MAX_BYTES) return undefined;
      const data = await fs.readFileSlice(path, stat.size + 1);
      if (data.byteLength !== stat.size) return undefined;
      return await saveImage(data, signal, undefined, paths.basename(path));
    } catch {
      return undefined;
    }
  }

  return {
    clear() {
      pending.clear();
      sent.clear();
    },
    async forMcp(attachments: readonly ImageAttachment[] = [], signal: AbortSignal) {
      const images: { type: "image"; data: string; mimeType: string }[] = [];
      let total = 0;
      for (const att of attachments.slice(0, MCP_IMAGE_MAX_COUNT)) {
        if (signal.aborted) break;
        if (att.bytes > MCP_IMAGE_MAX_BYTES || total + att.bytes > MCP_IMAGE_TOTAL_MAX_BYTES)
          continue;
        const data = await store?.load(att).catch(() => undefined);
        if (data?.length !== att.bytes || sniffImageMime(data) !== att.mimeType) continue;
        const size = parseImageSize(data, att.mimeType);
        if (!size || Math.max(size.width, size.height) > MCP_IMAGE_MAX_EDGE) continue;
        total += data.length;
        images.push({
          type: "image",
          data: Buffer.from(data).toString("base64"),
          mimeType: att.mimeType,
        });
        sent.add(att.sha256);
      }
      return images;
    },
    async update(
      update: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<Omit<ExternalUpdatePayload, "recipe">> {
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        const image = externalRecord(update.content);
        if (image?.type !== "image" || !("data" in image)) return { update };
        const { data: _data, ...metadata } = image;
        return { update: { ...update, content: metadata } };
      }

      const images: Record<string, unknown>[] = [];
      const content: unknown[] | undefined = Array.isArray(update.content)
        ? update.content.map((item: unknown) => {
            const wrapper = externalRecord(item);
            const image = wrapper?.type === "content" ? externalRecord(wrapper.content) : undefined;
            if (image?.type !== "image" || !("data" in image)) return item;
            images.push(image);
            const { data: _data, ...metadata } = image;
            return { ...wrapper, content: metadata };
          })
        : undefined;
      const persisted = images.length > 0 ? { ...update, content } : update;
      const callId = update.toolCallId;
      if (typeof callId !== "string" || store === undefined) return { update: persisted };

      const call = pending.get(callId) ?? {};
      if (typeof update.kind === "string") call.kind = update.kind;
      if (Array.isArray(update.locations)) {
        call.paths = update.locations.flatMap((item: unknown) => {
          const path = externalRecord(item)?.path;
          return typeof path === "string" ? [normalizeExternalPath(path)] : [];
        });
      }
      if (content !== undefined) call.images = images;

      if (update.status !== "completed") {
        if (update.status === "failed" || update.status === "cancelled") pending.delete(callId);
        else pending.set(callId, call);
        return { update: persisted };
      }

      pending.delete(callId);
      const attachments: ImageAttachment[] = [];
      for (const image of call.images ?? []) {
        const { data, mimeType } = image;
        if (
          signal.aborted ||
          typeof data !== "string" ||
          typeof mimeType !== "string" ||
          data.length > Math.ceil(IMAGE_MAX_BYTES / 3) * 4
        )
          continue;
        const saved = await saveImage(Buffer.from(data, "base64"), signal, mimeType);
        if (saved !== undefined) attachments.push(saved);
      }
      if (call.kind === "read") {
        for (const path of new Set(call.paths)) {
          const saved = await saveLocation(path, signal);
          if (saved !== undefined) attachments.push(saved);
        }
      }
      return attachments.length > 0 ? { update: persisted, attachments } : { update: persisted };
    },
  };
}
