import {
  isOpenArtifactUrl,
  openArtifactIdFromUrl,
  OPEN_ARTIFACT_URL_PREFIX,
  type ToolCompletedArtifact,
} from "@nocturne/core";

const LOOPBACK_URL_RE =
  /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|[^/]+\.localhost)(?::\d+)?(?:\/|$)/i;
const VIEW_KEYS = new Set(["view_url", "viewUrl", "embed_url", "embedUrl"]);

function stripViewFooter(text: string): string {
  return text.replace(
    /^(Artifact root: .+\.) View it: (\S+)\.$/gm,
    (line: string, root: string, url: string) => (LOOPBACK_URL_RE.test(url) ? root : line),
  );
}

// daemon 会在任意工具结果的 messages 中捎带收件箱消息。只处理上游页脚，
// 不碰分隔线前的评论或作品动作自己返回的消息。
function sanitizeInboxMessage(item: unknown): unknown {
  if (typeof item !== "string") return item;
  const split = item.lastIndexOf("\n---\n");
  if (split < 0) return item;
  const footer = item.slice(split);
  if (
    !footer.startsWith("\n---\nThe comments and requests above") &&
    !item.startsWith("The first request for the artifact ")
  )
    return item;
  return item.slice(0, split) + stripViewFooter(footer);
}

/** 剥离唤醒消息中的宿主回环 URL，避免进入持久事件日志或泄露给远端客户端（ADR-0125） */
export function sanitizeWakeText(text: string): string {
  return stripViewFooter(text)
    .replace(/(?:^|\r?\n)View it: (\S+)\.?$/gm, (line: string, url: string) =>
      LOOPBACK_URL_RE.test(url) ? "" : line,
    )
    .replaceAll("open-artifacts://artifact/", OPEN_ARTIFACT_URL_PREFIX)
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutViewLinks(record: Record<string, unknown>): Record<string, unknown> {
  const out = Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) =>
        !VIEW_KEYS.has(key) || typeof value !== "string" || !LOOPBACK_URL_RE.test(value),
    ),
  );
  const view = record.view_url;
  if (typeof view === "string" && LOOPBACK_URL_RE.test(view)) {
    if (typeof out.instructions === "string") {
      out.instructions = out.instructions.replace(`- view it: ${view}\n`, "");
    }
    // 兼容同一个宿主端口下的预览链接，作品自己的预览字段不变。
    const port = URL.parse(view)?.port;
    for (const [key, item] of Object.entries(out)) {
      if (!port || !isRecord(item) || typeof item.preview !== "string") continue;
      if (LOOPBACK_URL_RE.test(item.preview) && URL.parse(item.preview)?.port === port) {
        const copy = { ...item };
        delete copy.preview;
        out[key] = copy;
      }
    }
  }
  return out;
}

/** ADR-0125 只过滤宿主生成的元数据。作品动作可返回任意对象，包括与宿主同名的字段。 */
export function sanitizeToolOutput(value: unknown, name = "Artifact", action?: unknown): unknown {
  if (!isRecord(value)) return value;
  const out = { ...value };
  if (Array.isArray(out.messages)) {
    out.messages = out.messages.map(sanitizeInboxMessage);
  }
  if (name !== "Artifact" || action === "call") return out;

  if (Array.isArray(out.artifacts)) {
    out.artifacts = out.artifacts.map((item: unknown) =>
      isRecord(item) ? withoutViewLinks(item) : item,
    );
  }
  if (isRecord(out.error) && out.error.code === "type_missing" && isRecord(out.current)) {
    const link = out.current.install_url;
    if (typeof link === "string" && LOOPBACK_URL_RE.test(link)) {
      const current = { ...out.current };
      delete current.install_url;
      out.current = current;
      if (typeof out.error.fix === "string") {
        out.error = { ...out.error, fix: out.error.fix.replaceAll(link, "Templates") };
      }
    }
  }
  return withoutViewLinks(out);
}

export interface KnownArtifactMeta {
  title: string;
  type: string;
  summary?: string | undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function inferTypeFromTypeUrl(typeUrl: string | undefined): string | undefined {
  if (!typeUrl) return undefined;
  return asNonEmptyString(/^open-artifacts?:\/\/type\/([^/?#]+)/.exec(typeUrl.trim())?.[1]);
}

function summarizeArtifactResult(result: Record<string, unknown>): string | undefined {
  const boards = result.boards;
  if (Array.isArray(boards) && boards.length > 0) {
    return `${boards.length} 个画板`;
  }
  const slides = result.slides;
  if (Array.isArray(slides) && slides.length > 0) {
    return `${slides.length} 页`;
  }
  const files = result.files;
  if (Array.isArray(files) && files.length > 0) {
    return `${files.length} 个文件`;
  }
  if (files && typeof files === "object") {
    const count = Object.keys(files).length;
    if (count > 0) return `${count} 个文件`;
  }
  return undefined;
}

/**
 * 从 Artifact 工具入参与返回结果中提取要持久化到 tool.completed.artifact 的稳定作品元数据。
 */
export function extractCompletedArtifact(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  cache: Map<string, KnownArtifactMeta>,
): ToolCompletedArtifact | undefined {
  if (toolName !== "Artifact") return undefined;
  const rawAction = asNonEmptyString(args.action) ?? "publish";
  if (rawAction === "quickstart" || rawAction === "list") return undefined;

  const candidateUrl = asNonEmptyString(result.url) ?? asNonEmptyString(args.url);
  if (!candidateUrl || !isOpenArtifactUrl(candidateUrl)) return undefined;
  const id = asNonEmptyString(result.id) ?? openArtifactIdFromUrl(candidateUrl);
  if (!id) return undefined;
  const stableUrl = `${OPEN_ARTIFACT_URL_PREFIX}${id}`;

  const existing = cache.get(id);
  const title =
    asNonEmptyString(result.title) ?? asNonEmptyString(args.title) ?? existing?.title ?? id;
  const type =
    asNonEmptyString(result.type) ??
    inferTypeFromTypeUrl(asNonEmptyString(result.type_url) ?? asNonEmptyString(args.type_url)) ??
    existing?.type ??
    "artifact";
  const summary = summarizeArtifactResult(result) ?? existing?.summary;

  if (rawAction === "delete") {
    cache.delete(id);
    return {
      url: stableUrl,
      id,
      title,
      type,
      removed: true,
    };
  }

  cache.set(id, { title, type, ...(summary ? { summary } : {}) });

  const openArg = asNonEmptyString(args.open);
  const opened =
    rawAction === "open" ||
    result.opened === true ||
    (rawAction === "publish" && openArg !== "never");

  return {
    url: stableUrl,
    id,
    title,
    type,
    ...(summary ? { summary } : {}),
    ...(opened ? { open: true } : {}),
  };
}
