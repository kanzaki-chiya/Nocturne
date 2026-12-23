import {
  actionKindOf,
  artifactIdOf,
  type ARTIFACT_ACTIONS,
  TOOL_DESCRIPTIONS,
  TOOL_SCHEMAS,
  typeIdOf,
  type ToolCallResult,
  type ToolName,
} from "@openartifactsai/protocol";
import type {
  JsonSchema,
  SubjectRequest,
  ToolContext,
  ToolDefinition,
  ToolResult,
  ToolScope,
} from "@nocturne/core";
import { createChoiceTools } from "./choices.js";
import { pageDependencyNotice } from "./page-dependencies.js";
import {
  extractCompletedArtifact,
  sanitizeToolOutput,
  type KnownArtifactMeta,
} from "./sanitize.js";

export interface OpenArtifactToolBackend {
  callTool(
    name: ToolName,
    args: Record<string, unknown>,
    caller: { sessionId: string; workspace: string },
  ): Promise<ToolCallResult>;
  findArtifact?(
    id: string,
    signal: AbortSignal,
  ): Promise<{ type: string; root: string } | undefined>;
  knownArtifacts: Map<string, KnownArtifactMeta>;
}

const TOOL_NAMES: readonly ToolName[] = ["Artifact", "ArtifactData", "ArtifactComments"];
const LOCAL_ACTIONS = [
  "quickstart",
  "list",
  "publish",
  "move",
  "read",
  "history",
  "open",
  "call",
  "adopt",
  "import",
  "delete",
] satisfies (typeof ARTIFACT_ACTIONS)[number][];
const allowedActions = new Set<string>(LOCAL_ACTIONS);

function sourceUrl(input: Record<string, unknown>): URL | null | undefined {
  const args = input.args;
  let source: unknown;
  if (input.action === "import") source = input.source;
  else if (input.action === "call" && input.name === "capture") {
    source = args && typeof args === "object" && "source" in args ? args.source : undefined;
  } else return undefined;
  if (typeof source !== "string" || !/^https?:\/\//i.test(source.trim())) return null;
  const url = URL.parse(source);
  return url && !url.username && !url.password ? url : null;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function collectSubjects(
  toolName: ToolName,
  rawInput: unknown,
  scope: ToolScope,
): SubjectRequest[] {
  const input =
    rawInput && typeof rawInput === "object" ? (rawInput as Record<string, unknown>) : {};
  const action = nonEmptyString(input.action);
  const kind = actionKindOf(toolName, action);
  const subjects: SubjectRequest[] = [];

  if (kind === "read") {
    if (toolName === "ArtifactData") {
      const outFile = nonEmptyString(input.out_file);
      if (outFile) {
        subjects.push({ kind: "edit", target: scope.paths.resolve(scope.cwd, outFile) });
      }
    }
    return subjects;
  }

  if (kind === "ui") {
    return subjects;
  }

  if (kind === "person") {
    subjects.push({
      kind: "mcp",
      target: `open-artifact/${toolName}/${action ?? "share"}`,
      readOnly: false,
    });
    return subjects;
  }

  if (kind === "remove") {
    subjects.push({ kind: "edit", target: scope.workspaceRoot });
    subjects.push({
      kind: "mcp",
      target: `open-artifact/${toolName}/${action ?? "delete"}`,
      readOnly: false,
    });
    return subjects;
  }

  // write / call / 未知动作均归入写权限检查，保证 read-only 预设拒绝、default 预设确认、auto-edit 放行
  if (toolName === "Artifact") {
    const folder = nonEmptyString(input.folder);
    subjects.push({
      kind: "edit",
      target: folder ? scope.paths.resolve(scope.cwd, folder) : scope.workspaceRoot,
    });
    const source = sourceUrl(input);
    if (source) subjects.push({ kind: "network", target: source.host, detail: source.href });
    if (
      action === "call" &&
      input.name === "media" &&
      input.args !== null &&
      typeof input.args === "object" &&
      "kind" in input.args
    ) {
      subjects.push({ kind: "mcp", target: "open-artifact/Artifact/media", readOnly: false });
    }
  } else {
    subjects.push({ kind: "edit", target: scope.workspaceRoot });
  }

  if (toolName === "ArtifactData") {
    const filePath = nonEmptyString(input.file_path);
    if (filePath) {
      subjects.push({ kind: "read", target: scope.paths.resolve(scope.cwd, filePath) });
    }
    const writes = input.writes;
    if (Array.isArray(writes)) {
      for (const item of writes) {
        if (item && typeof item === "object") {
          const itemPath = nonEmptyString((item as Record<string, unknown>).file_path);
          if (itemPath) {
            subjects.push({ kind: "read", target: scope.paths.resolve(scope.cwd, itemPath) });
          }
        }
      }
    }
  }

  return subjects;
}

function buildToolDescription(name: ToolName): string {
  const base = TOOL_DESCRIPTIONS[name];
  if (name === "Artifact") {
    const local = base
      .split("\n")
      .filter((line) => !line.startsWith("- ") || allowedActions.has(line.split(" ")[1] ?? ""))
      .join("\n")
      .replace(
        'panel "share" or "export" opens its Share panel or Export tab for them.',
        'panel "export" opens its Export tab.',
      );
    return `${local} Use Artifact (not render_html) for standalone editable artifacts such as Design canvases, HTML Pages, Slides, Dashboards, Docs, Sheets, and Whiteboards; render_html is only for inline charts inside a chat reply.`;
  }
  return base;
}

function toolSchema(name: ToolName): JsonSchema {
  const schema = TOOL_SCHEMAS[name];
  if (name !== "Artifact") return { ...schema };
  const properties = { ...schema.properties };
  delete properties.cloud;
  properties.action = {
    type: "string",
    enum: [...LOCAL_ACTIONS],
  };
  properties.panel = { type: "string", enum: ["export"] };
  return { ...schema, properties };
}

async function externalDependencyNotice(
  args: Record<string, unknown>,
  result: ToolCallResult,
  backend: OpenArtifactToolBackend,
  signal: AbortSignal,
): Promise<string> {
  const action = args.action ?? "publish";
  if (action === "quickstart" || action === "list" || action === "delete" || signal.aborted) {
    return "";
  }
  try {
    // Only use a root supplied by the daemon, never a type action's return value.
    const recordResult =
      (action === "publish" && !args.url) ||
      action === "adopt" ||
      action === "import" ||
      (action === "read" && !args.path && !args.paths);
    if (recordResult) {
      const type = nonEmptyString(result.type) ?? typeIdOf(result.type_url);
      const root = nonEmptyString(result.root);
      if (type) return type === "page" && root ? await pageDependencyNotice(root, signal) : "";
    }

    const id = artifactIdOf(result.url ?? args.url);
    if (!id) return "";
    const record = await backend.findArtifact?.(id, signal);
    return record?.type === "page" ? await pageDependencyNotice(record.root, signal) : "";
  } catch {
    // An unavailable artifact or a failed advisory check must not change the tool's result.
    return "";
  }
}

export function createOpenArtifactTools(
  backend: OpenArtifactToolBackend,
  scope: { mainSession: boolean },
): ToolDefinition[] {
  const tools = TOOL_NAMES.map((name): ToolDefinition => ({
    name,
    description: buildToolDescription(name),
    inputSchema: toolSchema(name),
    traits: {
      externalAgentExposed: true,
      mutates: true,
      concurrencySafe: false,
      timeoutMs: 120_000,
      suppressFilesWrittenNotify: true,
    },
    permissionSubjects(input: unknown, scope: ToolScope): SubjectRequest[] {
      return collectSubjects(name, input, scope);
    },
    async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
      const args =
        input && typeof input === "object" ? { ...(input as Record<string, unknown>) } : {};
      if (
        name === "Artifact" &&
        ((args.action !== undefined &&
          (typeof args.action !== "string" || !allowedActions.has(args.action))) ||
          "cloud" in args ||
          "lan" in args ||
          "role" in args ||
          (args.panel !== undefined && args.panel !== "export"))
      ) {
        return {
          status: "error",
          modelContent: "Site sharing is managed by the person.",
          error: { code: "not_granted", message: "Site sharing is managed by the person." },
        };
      }
      if (name === "Artifact" && sourceUrl(args) === null) {
        const message = "Expected an HTTP or HTTPS source URL without credentials.";
        return {
          status: "error",
          modelContent: message,
          error: { code: "invalid_input", message },
        };
      }
      let rawResult: ToolCallResult;
      try {
        rawResult = await backend.callTool(name, args, {
          sessionId: ctx.sessionId,
          workspace: ctx.cwd,
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
          status: "error",
          modelContent: `Open Artifact ${name} failed: ${message}`,
          error: {
            code: "open_artifact_error",
            message,
          },
        };
      }

      const sanitized = sanitizeToolOutput(rawResult, name, args.action);
      const errObj =
        rawResult.error && typeof rawResult.error === "object" ? rawResult.error : undefined;
      if (errObj !== undefined) {
        const code = nonEmptyString(errObj.code) ?? "open_artifact_error";
        const message = nonEmptyString(errObj.message) ?? "Open Artifact tool call failed";
        return {
          status: "error",
          modelContent: JSON.stringify(sanitized, null, 2),
          output: sanitized,
          error: { code, message },
        };
      }

      const artifact = extractCompletedArtifact(name, args, rawResult, backend.knownArtifacts);
      const notice =
        name === "Artifact"
          ? await externalDependencyNotice(args, rawResult, backend, ctx.signal)
          : "";
      return {
        status: "ok",
        modelContent: JSON.stringify(sanitized, null, 2) + notice,
        output: sanitized,
        ...(artifact !== undefined ? { artifact } : {}),
      };
    },
  }));
  return scope.mainSession ? [...tools, ...createChoiceTools(backend)] : tools;
}
