/** present_options 与 present_result（ADR-0151）：建立方案页和核对页 */
import {
  openArtifactIdFromUrl,
  parseImageSize,
  sniffImageMime,
  type SubjectRequest,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  type ToolScope,
} from "@nocturne/core";
import { artifactUrl, type ToolCallResult } from "@openartifactsai/protocol";
import { realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { choicesPage } from "./choices-page.js";
import { htmlReferences, readSource, reportValue } from "./page-dependencies.js";
import { extractCompletedArtifact, sanitizeToolOutput } from "./sanitize.js";
import type { OpenArtifactToolBackend } from "./tools.js";

export const VERSION = 1;
export const DATA_FILE = "choices.json";
export const SUBMISSION_FILE = "submission.json";
/** 整条消息上限 4096 字节，一半留给评论 */
export const MAX_FIXED_BYTES = 2048;
export const MAX_JSON_BYTES = 1024 * 1024;
/** 与 daemon 的连接单条消息到 16 MiB 就会断开，base64 之后要留出余量 */
export const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_REPORTED = 20;

const IMAGE_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" } as const;
type ContentType = "html" | (typeof IMAGE_TYPES)[keyof typeof IMAGE_TYPES];
const CONTENT_TYPES: readonly unknown[] = ["html", ...Object.values(IMAGE_TYPES)];

interface ContentInput {
  html?: string;
  file?: string;
}
interface OptionInput extends ContentInput {
  name: string;
  recommended?: boolean;
}
interface OptionsInput {
  title: string;
  groups: { name: string; width: number; height: number; options: OptionInput[] }[];
}
interface ResultInput {
  title: string;
  options_url: string;
  groups: ({ name: string } & ContentInput)[];
}

interface PageGroup {
  name: string;
  width: number;
  height: number;
  items: { name?: string; type: ContentType; recommended?: true }[];
}
interface Content {
  label: string;
  type: ContentType;
  bytes: Uint8Array;
}

class ChoicesError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const utf8 = (text: string) => Buffer.byteLength(text, "utf8");
/** 名称只占一行：提交的消息每组一行 */
export const cleanName = (text: string) => text.replace(/[\s\p{Cc}\p{Cs}]+/gu, " ").trim();
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function checkContent(input: ContentInput, label: string): string | undefined {
  if ((input.html === undefined) === (input.file === undefined))
    return `${label}: give exactly one of html and file.`;
  if (input.html !== undefined) {
    if (input.html.trim() === "") return `${label}: html is empty.`;
  } else if (!/\.(?:html?|png|jpe?g|webp)$/i.test(input.file ?? ""))
    return `${label}: file must be .html, .htm, .png, .jpg, .jpeg or .webp.`;
  return undefined;
}

function duplicate(names: string[]): string | undefined {
  return names.find((name, index) => names.indexOf(name) !== index);
}

function checkNames(title: string, names: string[]): string | undefined {
  if (cleanName(title) === "") return "title is empty.";
  if (names.length === 0) return "groups is empty.";
  if (names.includes("")) return "A group name is empty.";
  const twice = duplicate(names);
  return twice === undefined ? undefined : `Two groups are named ${JSON.stringify(twice)}.`;
}

function checkOptions(input: OptionsInput): string | undefined {
  const problem = checkNames(
    input.title,
    input.groups.map((group) => cleanName(group.name)),
  );
  if (problem !== undefined) return problem;
  let fixed = input.groups.length - 1;
  for (const group of input.groups) {
    const label = cleanName(group.name);
    for (const side of [group.width, group.height])
      if (!Number.isSafeInteger(side) || side < 1)
        return `${label}: width and height are positive whole CSS pixels.`;
    if (group.options.length < 2) return `${label}: give at least two options.`;
    const names = group.options.map((option) => cleanName(option.name));
    if (names.includes("")) return `${label}: an option name is empty.`;
    const twice = duplicate(names);
    if (twice !== undefined) return `${label}: two options are named ${JSON.stringify(twice)}.`;
    if (group.options.filter((option) => option.recommended === true).length > 1)
      return `${label}: recommend at most one option.`;
    for (const [index, option] of group.options.entries()) {
      const wrong = checkContent(option, `${label} / ${names[index] ?? ""}`);
      if (wrong !== undefined) return wrong;
    }
    fixed += utf8(`${label}：。`) + names.reduce((max, name) => Math.max(max, utf8(name)), 0);
  }
  return fixed > MAX_FIXED_BYTES
    ? `The group and option names take ${fixed} bytes of the user's reply; the limit is ${MAX_FIXED_BYTES}. Shorten them or use fewer groups.`
    : undefined;
}

function checkResult(input: ResultInput): string | undefined {
  if (openArtifactIdFromUrl(input.options_url) === undefined)
    return "options_url must be the artifact link that present_options returned.";
  const names = input.groups.map((group) => cleanName(group.name));
  const problem = checkNames(input.title, names);
  if (problem !== undefined) return problem;
  for (const [index, group] of input.groups.entries()) {
    const wrong = checkContent(group, names[index] ?? "");
    if (wrong !== undefined) return wrong;
  }
  return undefined;
}

/** 与新建 Artifact 相同的工作区编辑，加上每个 file 的读取 */
function subjects(contents: ContentInput[], scope: ToolScope): SubjectRequest[] {
  return [
    { kind: "edit", target: scope.workspaceRoot },
    ...contents.flatMap(({ file }): SubjectRequest[] =>
      file === undefined ? [] : [{ kind: "read", target: scope.paths.resolve(scope.cwd, file) }],
    ),
  ];
}

async function loadContent(input: ContentInput, label: string, ctx: ToolContext): Promise<Content> {
  if (input.file === undefined) {
    const bytes = Buffer.from(input.html ?? "", "utf8");
    if (bytes.length > MAX_TOTAL_BYTES)
      throw new ChoicesError("too_large", `${label}: HTML is at most ${MAX_TOTAL_BYTES} bytes.`);
    return { label, type: "html", bytes };
  }
  const lexical = ctx.paths.resolve(ctx.cwd, input.file);
  const approved = ctx.subjects.find((s) => s.kind === "read" && s.target === lexical);
  const path = approved?.resolved ?? lexical;
  const where = `${label}: ${input.file}`;
  const stat = await ctx.fs.stat(path).catch(() => undefined);
  if (stat?.type !== "file") throw new ChoicesError("file_not_found", `${where} is not a file.`);
  const html = /\.html?$/i.test(input.file);
  const limit = MAX_TOTAL_BYTES;
  if (stat.size > limit)
    throw new ChoicesError("too_large", `${where} is ${stat.size} bytes; the limit is ${limit}.`);
  const bytes = await ctx.fs.readFile(path).catch(() => {
    throw new ChoicesError("read_failed", `${where} could not be read.`);
  });
  if (html) return { label, type: "html", bytes };
  const mime = sniffImageMime(bytes);
  if (!mime || !(mime in IMAGE_TYPES) || !parseImageSize(bytes, mime))
    throw new ChoicesError("invalid_input", `${where} is not a PNG, JPEG or WebP image.`);
  return { label, type: IMAGE_TYPES[mime as keyof typeof IMAGE_TYPES], bytes };
}

export const itemFile = (group: number, item: number, type: ContentType) =>
  `options/g${group + 1}-${item + 1}.${type}`;

function referenceNotice(contents: Content[]): string {
  const found: string[] = [];
  for (const { label, type, bytes } of contents) {
    if (type !== "html") continue;
    const { external, local } = htmlReferences(Buffer.from(bytes).toString("utf8"));
    for (const address of [...external, ...local])
      found.push(`- ${reportValue(label, 180)}: ${reportValue(address, 320)}`);
  }
  if (found.length === 0) return "";
  const more =
    found.length > MAX_REPORTED ? [`Showing ${MAX_REPORTED} of ${found.length} references.`] : [];
  return [
    "\n\nSome HTML refers to other resources. Only the HTML itself is kept, so files beside it are missing and external ones may be blocked. Inline them and call this tool again:",
    ...found.slice(0, MAX_REPORTED),
    ...more,
  ].join("\n");
}

/** 一次工具调用里对 daemon 的多次请求。收件箱消息会随任意一次结果到来，要一并交给模型 */
function daemonCalls(backend: OpenArtifactToolBackend, ctx: ToolContext) {
  const messages: unknown[] = [];
  return {
    messages,
    async call(args: Record<string, unknown>): Promise<ToolCallResult> {
      const result = await backend.callTool("Artifact", args, {
        sessionId: ctx.sessionId,
        workspace: ctx.cwd,
      });
      if (Array.isArray(result.messages)) messages.push(...(result.messages as unknown[]));
      if (isRecord(result.error)) {
        const { code, message } = result.error;
        throw new ChoicesError(
          typeof code === "string" ? code : "open_artifact_error",
          typeof message === "string" ? message : "Open Artifact tool call failed",
        );
      }
      return result;
    },
  };
}
type DaemonCalls = ReturnType<typeof daemonCalls>;

async function buildPage(
  daemon: DaemonCalls,
  backend: OpenArtifactToolBackend,
  ctx: ToolContext,
  page: { kind: "options" | "result"; title: string; groups: PageGroup[]; contents: Content[][] },
  next: (url: string) => string,
): Promise<ToolResult> {
  const { title } = page;
  const contents = page.contents.flat();
  const total = contents.reduce((sum, { bytes }) => sum + bytes.length, 0);
  if (total > MAX_TOTAL_BYTES)
    throw new ChoicesError(
      "too_large",
      `The page holds ${total} bytes; the limit is ${MAX_TOTAL_BYTES}. Use smaller images.`,
    );
  const files: Record<string, unknown> = {
    "index.html": choicesPage(title),
    [DATA_FILE]: JSON.stringify(
      { version: VERSION, kind: page.kind, title, groups: page.groups },
      null,
      2,
    ),
  };
  for (const [g, group] of page.contents.entries())
    for (const [i, { type, bytes }] of group.entries())
      files[itemFile(g, i, type)] = {
        content: Buffer.from(bytes).toString("base64"),
        encoding: "base64",
      };

  ctx.signal.throwIfAborted();
  const created = await daemon.call({
    action: "publish",
    type_url: "open-artifacts://type/page",
    title,
    open: "never",
  });
  const id = openArtifactIdFromUrl(String(created.url));
  if (id === undefined)
    throw new ChoicesError("open_artifact_error", "Open Artifact returned no link.");
  const url = artifactUrl(id);
  try {
    ctx.signal.throwIfAborted();
    await daemon.call({
      action: "publish",
      url,
      files,
      capabilities: { room: true },
      open: "never",
    });
    ctx.signal.throwIfAborted();
    await daemon.call({ action: "open", url });
    ctx.signal.throwIfAborted();
  } catch (cause) {
    await daemon.call({ action: "delete", url }).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ChoicesError(
        "open_artifact_error",
        `The page could not be built, and its unfinished artifact ${url} could not be deleted: ${reason}`,
      );
    });
    throw cause;
  }

  const { messages } = daemon;
  const result = { url, type: "page", title, ...(messages.length > 0 ? { messages } : {}) };
  const output = sanitizeToolOutput(result);
  const artifact = extractCompletedArtifact(
    "Artifact",
    { action: "publish" },
    result,
    backend.knownArtifacts,
  );
  return {
    status: "ok",
    modelContent: `${JSON.stringify(output, null, 2)}${referenceNotice(contents)}\n\n${next(url)}`,
    output,
    ...(artifact !== undefined ? { artifact: { ...artifact, mobileChoices: true } } : {}),
  };
}

async function guarded(
  ctx: ToolContext,
  daemon: DaemonCalls,
  run: () => Promise<ToolResult>,
): Promise<ToolResult> {
  try {
    return await run();
  } catch (cause) {
    const known = cause instanceof ChoicesError;
    const code = ctx.signal.aborted ? "cancelled" : known ? cause.code : "open_artifact_error";
    const message = cause instanceof Error ? cause.message : String(cause);
    const inbox =
      daemon.messages.length > 0
        ? `\n\n${JSON.stringify(sanitizeToolOutput({ messages: daemon.messages }), null, 2)}`
        : "";
    return { status: "error", modelContent: message + inbox, error: { code, message } };
  }
}

interface Pick {
  width: number;
  height: number;
  chosen: Content;
}

/** 按方案页的提交取出每组选中的内容。文件名由序号和已知类型拼出，不用 submission.json 里的任何路径 */
async function readPicks(
  daemon: DaemonCalls,
  url: string,
  wanted: string[],
): Promise<Map<string, Pick>> {
  const notOptions = () =>
    new ChoicesError("not_options_page", `${url} is not a page made by present_options.`);
  const record = await daemon.call({ action: "read", url });
  if (record.type !== "page" || typeof record.root !== "string" || !isAbsolute(record.root))
    throw notOptions();
  const root = await realpath(record.root).catch(() => {
    throw notOptions();
  });
  const readJson = async (name: string): Promise<unknown> => {
    const bytes = await readSource(join(root, name), MAX_JSON_BYTES).catch(() => undefined);
    if (bytes === undefined) return undefined;
    try {
      return JSON.parse(bytes.toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  };

  const data = await readJson(DATA_FILE);
  if (
    !isRecord(data) ||
    data.version !== VERSION ||
    data.kind !== "options" ||
    !Array.isArray(data.groups)
  )
    throw notOptions();
  const submission = await readJson(SUBMISSION_FILE);
  if (!isRecord(submission) || submission.version !== VERSION || submission.state !== "sent")
    throw new ChoicesError(
      "not_submitted",
      "The user has not submitted this options page yet. End your turn and wait for their picks.",
    );
  const answers: unknown[] = Array.isArray(submission.groups) ? submission.groups : [];

  const groups = data.groups.map((group: unknown) => {
    if (!isRecord(group) || typeof group.name !== "string" || !Array.isArray(group.items))
      throw notOptions();
    return { ...group, name: group.name, items: group.items as unknown[] };
  });
  const names = groups.map((group) => group.name);
  if (!names.length || duplicate(names) !== undefined) throw notOptions();
  if (answers.length !== names.length)
    throw new ChoicesError(
      "invalid_submission",
      "The submitted groups must match the options page exactly.",
    );
  const missing = names.filter((name) => !wanted.includes(name));
  const extra = wanted.filter((name) => !names.includes(name));
  if (missing.length > 0 || extra.length > 0)
    throw new ChoicesError(
      "invalid_input",
      [
        `groups must match the options page: ${JSON.stringify(names)}.`,
        ...(missing.length > 0 ? [`Missing: ${JSON.stringify(missing)}.`] : []),
        ...(extra.length > 0 ? [`Not on the page: ${JSON.stringify(extra)}.`] : []),
      ].join(" "),
    );

  const picks = new Map<string, Pick>();
  for (const [g, group] of groups.entries()) {
    const broken = () =>
      new ChoicesError(
        "invalid_submission",
        `The submission has no usable pick for ${JSON.stringify(group.name)}. Ask the user which option they chose, or show a new options page.`,
      );
    const answer = answers.find((entry) => isRecord(entry) && entry.name === group.name);
    const choice = isRecord(answer) ? answer.choice : undefined;
    const i = group.items.findIndex(
      (item) => isRecord(item) && typeof choice === "string" && item.name === choice,
    );
    const item = group.items[i];
    if (!isRecord(item) || !CONTENT_TYPES.includes(item.type)) throw broken();
    const { width, height } = group as Record<string, unknown>;
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) ||
      width < 1 ||
      height < 1
    )
      throw notOptions();
    const type = item.type as ContentType;
    // options/ 本身也可能被换成链接，readSource 会核对真实路径
    const bytes = await readSource(join(root, itemFile(g, i, type)), MAX_TOTAL_BYTES).catch(
      () => undefined,
    );
    if (bytes === undefined) throw broken();
    picks.set(group.name, {
      width,
      height,
      chosen: { label: `${group.name} / 选定`, type, bytes },
    });
  }
  return picks;
}

const TRAITS = {
  mainSessionOnly: true,
  externalAgentExposed: true,
  codeCallable: false,
  mutates: true,
  concurrencySafe: false,
  timeoutMs: 120_000,
  // 中断时要等在途的请求回来，再删掉刚建立的作品
  abortGraceMs: 10_000,
  suppressFilesWrittenNotify: true,
} as const;

const CONTENT_SCHEMA = {
  html: { type: "string", description: "Self-contained HTML: inline all CSS, scripts and images." },
  file: {
    type: "string",
    description: "Instead of html: path to a self-contained .html/.htm file or a .png/.jpg/.webp.",
  },
} as const;

function presentOptions(backend: OpenArtifactToolBackend): ToolDefinition {
  const contentsOf = (input: OptionsInput) => input.groups.flatMap((group) => group.options);
  return {
    name: "present_options",
    description:
      "Show the user several UI designs side by side and let them pick one per group. Use it only when an interface genuinely has several reasonable designs for the user to decide between, or when they ask to see options; not for small changes. After calling it, end your turn: their picks arrive as a user message. When the chosen design is built, call present_result so they can check it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "groups"],
      properties: {
        title: { type: "string", description: "Page title." },
        groups: {
          type: "array",
          minItems: 1,
          description: "One group per decision.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "width", "height", "options"],
            properties: {
              name: { type: "string", description: "What is being decided, a few words." },
              width: { type: "integer", description: "CSS pixel width the designs are made for." },
              height: { type: "integer", description: "CSS pixel height that shows them whole." },
              options: {
                type: "array",
                minItems: 2,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["name"],
                  properties: {
                    name: { type: "string", description: "Short name, unique in the group." },
                    ...CONTENT_SCHEMA,
                    recommended: { type: "boolean", description: "At most one per group." },
                  },
                },
              },
            },
          },
        },
      },
    },
    traits: TRAITS,
    validateInput: (input) => checkOptions(input as OptionsInput),
    permissionSubjects: (input, scope) => subjects(contentsOf(input as OptionsInput), scope),
    execute(raw, ctx) {
      const input = raw as OptionsInput;
      const daemon = daemonCalls(backend, ctx);
      return guarded(ctx, daemon, async () => {
        const contents: Content[][] = [];
        const groups: PageGroup[] = [];
        for (const { name, width, height, options } of input.groups) {
          const loaded: Content[] = [];
          for (const option of options)
            loaded.push(
              await loadContent(option, `${cleanName(name)} / ${cleanName(option.name)}`, ctx),
            );
          contents.push(loaded);
          groups.push({
            name: cleanName(name),
            width,
            height,
            items: loaded.map(({ type }, i) => ({
              name: cleanName(options[i]?.name ?? ""),
              type,
              ...(options[i]?.recommended === true ? { recommended: true as const } : {}),
            })),
          });
        }
        return buildPage(
          daemon,
          backend,
          ctx,
          { kind: "options", title: cleanName(input.title), groups, contents },
          (url) =>
            `The options page is ready. End your turn now; the user's picks arrive as a user message. Once built, call present_result with options_url "${url}".`,
        );
      });
    },
  };
}

function presentResult(backend: OpenArtifactToolBackend): ToolDefinition {
  return {
    name: "present_result",
    description:
      "Show the finished UI beside the design the user picked on a present_options page, for them to accept or reject each group. Call it once the picks are built, with a rendering of the real result (a screenshot file is best). After calling it, end your turn: their verdict arrives as a user message.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "options_url", "groups"],
      properties: {
        title: { type: "string", description: "Page title." },
        options_url: {
          type: "string",
          description: "Artifact link of the submitted options page.",
        },
        groups: {
          type: "array",
          minItems: 1,
          description: "The result for every group of the options page.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name"],
            properties: {
              name: { type: "string", description: "Group name as on the options page." },
              ...CONTENT_SCHEMA,
            },
          },
        },
      },
    },
    traits: TRAITS,
    validateInput: (input) => checkResult(input as ResultInput),
    permissionSubjects: (input, scope) => subjects((input as ResultInput).groups, scope),
    execute(raw, ctx) {
      const input = raw as ResultInput;
      const daemon = daemonCalls(backend, ctx);
      return guarded(ctx, daemon, async () => {
        const names = input.groups.map((group) => cleanName(group.name));
        const url = artifactUrl(openArtifactIdFromUrl(input.options_url) ?? "");
        const picks = await readPicks(daemon, url, names);
        const contents: Content[][] = [];
        const groups: PageGroup[] = [];
        for (const [name, { width, height, chosen }] of picks) {
          const given = input.groups[names.indexOf(name)] ?? {};
          const result = await loadContent(given, `${name} / 成品`, ctx);
          contents.push([chosen, result]);
          groups.push({
            name,
            width,
            height,
            items: [{ type: chosen.type }, { type: result.type }],
          });
        }
        return buildPage(
          daemon,
          backend,
          ctx,
          { kind: "result", title: cleanName(input.title), groups, contents },
          () =>
            "The page is ready. End your turn now; the user's verdict arrives as a user message.",
        );
      });
    },
  };
}

export function createChoiceTools(backend: OpenArtifactToolBackend): ToolDefinition[] {
  return [presentOptions(backend), presentResult(backend)];
}
