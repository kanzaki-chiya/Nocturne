import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import process from "node:process";
import {
  api,
  createHarness,
  readDaemon,
  type DaemonStart,
  type EnsureDaemonOptions,
  type Harness,
  type HarnessOptions,
  type OpenRequest,
} from "@openartifactsai/harness-kit";
import {
  HOST_PROTOCOL,
  LIBRARY_ROUTES,
  artifactUrl,
  type ArtifactDetail,
  type AttachParams,
  type EmbedOriginsResult,
  type HostTheme,
  type ShellEventParams,
  type ToolCallResult,
  type ToolName,
  type WakeDeliverParams,
  type WakeDeliverResult,
} from "@openartifactsai/protocol";
import {
  stableOpenArtifactUrl,
  openArtifactIdFromUrl,
  type OpenArtifactConnector,
  type OpenArtifactHostEvent,
  type OpenArtifactSessionAccess,
  type OpenArtifactShellEvent,
  type OpenArtifactTheme,
  type OpenArtifactViewTicket,
  type OpenArtifactWakeDelivery,
  type ToolDefinition,
} from "@nocturne/core";
import { OPEN_ARTIFACT_SESSION_ENV } from "@nocturne/core/protocol";
import { createSites, daemonSiteApi, type SiteApi } from "./sites.js";
import { resolveBundledOpenArtifactRuntime } from "./runtime-path.js";
import { sanitizeWakeText, type KnownArtifactMeta } from "./sanitize.js";
import { createOpenArtifactTools } from "./tools.js";
import { createChoiceAccess } from "./choice-access.js";

export interface OpenArtifactConnectorOptions {
  /** 覆盖 Open Artifact home 目录（默认读取 OPEN_ARTIFACTS_HOME 或 ~/.agents/open-artifacts） */
  home?: string | undefined;
  /** 随包交付的 @openartifactsai/cli 运行时目录（缺省自动从环境或依赖解析） */
  runtimeDir?: string | undefined;
  /**
   * 视图嵌入模式：
   * - "view"：桌面端受限独立 Webview（短期票据 + shell.event/shell.command 通道）
   * - "none"：终端/无桌面宿主模式，不声称 caps.open
   */
  embedMode?: "view" | "none" | undefined;
  /** 传给 harness-kit 的 embed.origins（view 模式下通常为空数组，页面通过独立视图和票据通信） */
  embedOrigins?: string[] | undefined;
  /** 缺省 true；仅在首次实际需要时按需启动或发现本地 daemon */
  autoStart?: boolean | undefined;
  /** 传给 ensureDaemon 的底层参数（如自定义 bin / env / spawn / timeoutMs） */
  daemon?: EnsureDaemonOptions | undefined;
  /** 测试注入点：替换 createHarness 以便使用 harness-kit/testing 的假 daemon */
  harnessFactory?: ((options: HarnessOptions) => Promise<Harness>) | undefined;
  siteApi?: SiteApi | undefined;
  /** 诊断日志 */
  log?: ((line: string) => void) | undefined;
}

type RuntimeHandlers = Parameters<NonNullable<OpenArtifactConnector["bindRuntime"]>>[0];

function upstreamUrl(url: string): string {
  const id = openArtifactIdFromUrl(url);
  return id ? artifactUrl(id) : url;
}

function localOriginsFromResult(result: EmbedOriginsResult | undefined): string[] {
  if (!result) return [];
  const out = new Set<string>();
  for (const entry of result.entries) {
    if (entry.remote) continue;
    const raw = entry.origin ?? entry.pattern;
    if (typeof raw === "string" && raw.trim() !== "") {
      out.add(raw.trim());
    }
  }
  return [...out];
}

function wakeDedupeKey(params: WakeDeliverParams): string {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      session: params.session ?? null,
      artifactId: params.artifactId || params.source.artifactId,
      reason: params.source.reason,
      from: params.source.from,
      threads: params.source.threads,
      requests: params.source.requests,
      task: params.source.task ?? null,
      text: sanitizeWakeText(params.text),
    }),
  );
  return hash.digest("hex");
}

function toAttachParams(access: OpenArtifactSessionAccess): AttachParams {
  return {
    session: access.sessionId,
    workspace: access.workspace,
    ...(access.title !== undefined ? { title: access.title } : {}),
    role: access.role,
    may: access.may,
  };
}

function extractCommentThreadFromWakeText(
  text: string,
  userText?: string,
): { id: string; where?: string; text: string } | undefined {
  // 0.34 sends thread metadata as lines. Older daemons used a quoted JSON selection.
  const header = /^Comment: (?:#\d+ \()?thread ([\w-]+)\)?\r?$(?:\nWhere: ([^\r\n]+))?/m.exec(text);
  if (header?.[1]) {
    return { id: header[1], ...(header[2] ? { where: header[2] } : {}), text: userText ?? "" };
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("> {")) continue;
    try {
      const parsed = JSON.parse(line.slice(2)) as {
        comment?: {
          id?: unknown;
          where?: unknown;
          messages?: { from?: unknown; text?: unknown }[];
        };
      };
      const comment = parsed.comment;
      if (comment === undefined || typeof comment.id !== "string" || comment.id.trim() === "") {
        continue;
      }
      const msgs = Array.isArray(comment.messages) ? comment.messages : [];
      let userMsg = "";
      for (let i = msgs.length - 1; i >= 0; i -= 1) {
        const candidate = msgs[i];
        if (typeof candidate?.text === "string" && candidate.text.trim() !== "") {
          userMsg = candidate.text.trim();
          if (candidate.from === "user") break;
        }
      }
      const where =
        typeof comment.where === "string" && comment.where.trim() !== ""
          ? comment.where.trim()
          : undefined;
      return {
        id: comment.id.trim(),
        ...(where !== undefined ? { where } : {}),
        text: userMsg,
      };
    } catch {
      // ignore non-JSON blockquote lines
    }
  }
  return undefined;
}

type WakeRequest = WakeDeliverParams["source"]["requests"][number];

/** 页面用 room.sendToAgentSession() 发来的请求：上游给 page 作品的标签固定为 "page"，且没有 userText */
const sentByPage = (request: WakeRequest) =>
  request.label === "page" && request.userText === undefined;

/** 评论作为请求发来时，正文里它所在的那条请求 */
function commentRequest(text: string, requests: readonly WakeRequest[]): WakeRequest | undefined {
  const comment = text.search(/^Comment: (?:#\d+ \()?thread /m);
  const id = [...text.slice(0, Math.max(comment, 0)).matchAll(/^Request: (\S+)\r?$/gm)].at(-1)?.[1];
  return requests.find((request) => request.id === id) ?? requests[0];
}

/** ADR-0151 第 6 节：所有者的气泡显示完整原文，每条请求和同时到达的评论都列出 */
function ownerText(
  source: WakeDeliverParams["source"],
  comment: { request: WakeRequest | undefined; text: string } | undefined,
): string | undefined {
  const { requests } = source;
  if (
    requests.length === 0 ||
    (requests.length === 1 &&
      source.threads.length === 0 &&
      !requests.some((request) => request.userText !== undefined || sentByPage(request)))
  )
    return undefined;
  const said = requests.map((request) => {
    if (request.userText !== undefined) return request.userText;
    if (sentByPage(request)) return request.text;
    if (comment?.request === request && comment.text !== "") return comment.text;
    // 与上游 summary 同样的一行写法
    return `${request.label || "Request"} on "${source.title}": ${request.text}`
      .replace(/\s+/g, " ")
      .slice(0, 120);
  });
  const shown = [...source.threads.map((thread) => thread.text), ...said].filter(
    (text) => text !== "",
  );
  return shown.length > 0 ? shown.join("\n\n") : undefined;
}

function toWakeDelivery(params: WakeDeliverParams): OpenArtifactWakeDelivery {
  const from = params.source.from;
  const fromKind = from.kind;
  const fromName = from.kind === "collaborator" ? from.name : undefined;
  let threads =
    params.source.threads.length > 0
      ? params.source.threads.map((t) => ({
          id: t.id,
          ...(t.where ? { where: t.where } : {}),
          text: t.text,
        }))
      : undefined;
  let summary = params.source.summary;
  let comment: { request: WakeRequest | undefined; text: string } | undefined;
  if (
    threads === undefined &&
    (fromKind !== "owner" ||
      !params.source.requests.length ||
      !params.source.requests.every(sentByPage))
  ) {
    const request = commentRequest(params.text, params.source.requests);
    const extracted = extractCommentThreadFromWakeText(
      params.text,
      fromKind === "owner" ? request?.userText : undefined,
    );
    if (extracted !== undefined) {
      threads = [extracted];
      comment = { request, text: extracted.text };
      if (extracted.text !== "") {
        summary = sanitizeWakeText(extracted.text);
      }
    }
  }
  if (fromKind === "owner") summary = ownerText(params.source, comment) ?? summary;
  return {
    sessionId: params.session ?? null,
    workspace: params.workspace ?? null,
    artifactUrl: stableOpenArtifactUrl(params.artifact || params.source.url),
    artifactId: params.artifactId || params.source.artifactId,
    title: params.source.title,
    text: sanitizeWakeText(params.text),
    reason: params.source.reason,
    fromKind,
    ...(fromName !== undefined ? { fromName } : {}),
    summary,
    ...(threads !== undefined ? { threads } : {}),
    dedupeKey: wakeDedupeKey(params),
  };
}

function toShellEvent(event: ShellEventParams["event"]): OpenArtifactShellEvent | undefined {
  switch (event.openArtifacts) {
    case "shell_hello":
      return {
        type: "ready",
        id: event.id,
        title: event.title,
        artifactType: event.type,
      };
    case "place":
      return { type: "place", hash: event.hash };
    case "saved":
      return {
        type: "saved",
        state: event.state,
        leaveLosesWork: event.leaveLosesWork,
      };
    case "open_session":
      return { type: "open_session", sessionId: event.session };
    case "new_session":
      return { type: "new_session", prompt: event.prompt };
    case "open_external":
      return { type: "open_external", url: event.url };
    case "saved_file":
      return { type: "saved_file", path: event.path };
    case "close":
      return { type: "close" };
    default:
      return undefined;
  }
}

function openApprovalLink(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (
    !url.searchParams.has("user_code") &&
    url.pathname !== "/link/device" &&
    !url.pathname.startsWith("/auth/")
  )
    return false;
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password)
    return true;
  const [program, args] =
    process.platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url.href]]
      : [process.platform === "darwin" ? "open" : "xdg-open", [url.href]];
  const child = spawn(program, args, { detached: true, windowsHide: true, stdio: "ignore" });
  child.on("error", () => undefined);
  child.unref();
  return true;
}

function spawnHiddenDaemon(start: DaemonStart) {
  mkdirSync(dirname(start.logFile), { recursive: true });
  const fd = openSync(start.logFile, "a");
  try {
    const child = spawn(process.execPath, [start.bin, ...start.args], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
      env: { ...start.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    child.on("error", () => undefined);
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

export function createOpenArtifactConnector(
  options: OpenArtifactConnectorOptions = {},
): OpenArtifactConnector {
  const embedMode = options.embedMode ?? "view";
  const createHarnessFn = options.harnessFactory ?? createHarness;
  const sites = createSites(options.siteApi ?? daemonSiteApi(options.home));
  const useSites =
    embedMode === "view" && (options.harnessFactory === undefined || options.siteApi !== undefined);
  const knownArtifacts = new Map<string, KnownArtifactMeta>();
  const sessionAccessMap = new Map<string, OpenArtifactSessionAccess>();
  const activeViews = new Map<string, string>();
  let currentTheme: HostTheme = { scheme: "light" };
  let cachedLocalOrigins: string[] = [];
  let cachedSiteOrigins: string[] = [];
  let siteRefresh: Promise<void> | undefined;
  let siteTimer: ReturnType<typeof setInterval> | undefined;
  const allowedOrigins = () => [...new Set([...cachedLocalOrigins, ...cachedSiteOrigins])];
  let runtimeHandlers: RuntimeHandlers | undefined;
  let harnessPromise: Promise<Harness> | undefined;
  let harnessInstance: Harness | undefined;
  let closed = false;

  const hostHelloCommand = (theme: HostTheme) => ({
    openArtifacts: "host_hello" as const,
    caps: {
      sessions: true,
      toolbar: true,
      switcher: true,
    },
    agentName: "Nocturne",
    harness: "nocturne",
    protocol: HOST_PROTOCOL,
    theme,
  });

  const emitHostEvent = (event: OpenArtifactHostEvent): void => {
    runtimeHandlers?.onHostEvent(event);
  };

  const refreshSiteOrigins = (): Promise<void> => {
    if (!useSites) return Promise.resolve();
    siteRefresh ??= (async () => {
      if (closed) return;
      const next = await sites.origins().then(
        (origins) => origins.sort(),
        () => [],
      );
      if ((closed as boolean) || JSON.stringify(next) === JSON.stringify(cachedSiteOrigins)) return;
      cachedSiteOrigins = next;
      emitHostEvent({ kind: "origins", allowedOrigins: allowedOrigins() });
    })().finally(() => {
      siteRefresh = undefined;
    });
    return siteRefresh;
  };

  const refreshLocalOrigins = async (harness: Harness): Promise<string[]> => {
    try {
      const res = await harness.embedOrigins();
      const next = localOriginsFromResult(res);
      cachedLocalOrigins = next;
      return next;
    } catch {
      return cachedLocalOrigins;
    }
  };

  const buildTicket = async (
    harness: Harness,
    request: OpenRequest,
  ): Promise<OpenArtifactViewTicket> => {
    await Promise.all([refreshLocalOrigins(harness), refreshSiteOrigins()]);
    const id = openArtifactIdFromUrl(request.url) ?? request.url;
    const cached = knownArtifacts.get(id);
    if (request.view) {
      activeViews.set(request.view, stableOpenArtifactUrl(request.url));
    }
    return {
      url: stableOpenArtifactUrl(request.url),
      id,
      ...(request.title !== undefined
        ? { title: request.title }
        : cached?.title !== undefined
          ? { title: cached.title }
          : {}),
      ...(cached?.type !== undefined ? { type: cached.type } : {}),
      embedUrl: request.embedUrl,
      viewUrl: request.viewUrl,
      ...(request.view !== undefined ? { view: request.view } : {}),
      allowedOrigins: allowedOrigins(),
    };
  };

  const attachTrackedSessions = async (harness: Harness): Promise<void> => {
    for (const access of sessionAccessMap.values()) {
      await harness.attach(toAttachParams(access)).catch(() => undefined);
    }
  };

  // 只在已有连接建立时补齐断线期间的改名。翻页时后到的实时报告（包括删除）优先。
  let syncing: Set<string> | undefined;
  async function syncTitles(harness: Harness) {
    const connected = () => harness.connected && !closed;
    if (!runtimeHandlers || !connected()) return;
    const prior = runtimeHandlers.artifactTitles?.();
    const seen = new Set<string>();
    const changed = new Set<string>();
    syncing = changed;
    let cursor: string | undefined;
    try {
      do {
        const page = await harness.call("Artifact", {
          action: "list",
          scope: "all",
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        if (syncing !== changed || !connected() || page.error || !Array.isArray(page.artifacts))
          return;
        for (const row of page.artifacts as (Record<string, unknown> | null)[]) {
          if (
            !row ||
            typeof row.url !== "string" ||
            typeof row.title !== "string" ||
            !row.title.trim() ||
            typeof row.type !== "string" ||
            typeof row.updatedAt !== "string" ||
            !Number.isFinite(Date.parse(row.updatedAt))
          )
            continue;
          const id = openArtifactIdFromUrl(row.url);
          if (!id) continue;
          seen.add(id);
          if (changed.has(id)) continue;
          const existing = knownArtifacts.get(id);
          const cached = prior?.get(id);
          const updatedAt = Date.parse(row.updatedAt);
          if (cached && cached.at > updatedAt) {
            knownArtifacts.set(id, { ...existing, title: cached.title, type: row.type });
            continue;
          }
          knownArtifacts.set(id, { ...existing, title: row.title, type: row.type });
          if (cached?.title === row.title && cached.at === updatedAt) continue;
          runtimeHandlers.onHostEvent(
            {
              kind: "artifact_changed",
              sessionId: null,
              id,
              url: stableOpenArtifactUrl(row.url),
              title: row.title,
              artifactType: row.type,
              change: "updated",
            },
            row.updatedAt,
          );
        }
        if (page.next_cursor === undefined) {
          // 缺页、重复或不完整的响应都不能用来判断删除。
          if (prior && page.total === seen.size) {
            for (const [id, cached] of prior) {
              if (seen.has(id) || changed.has(id)) continue;
              knownArtifacts.delete(id);
              runtimeHandlers.onHostEvent(
                {
                  kind: "artifact_changed",
                  sessionId: null,
                  id,
                  url: stableOpenArtifactUrl(artifactUrl(id)),
                  title: cached.title,
                  artifactType: "artifact",
                  change: "removed",
                },
                new Date(cached.at).toISOString(),
              );
            }
          }
          return;
        }
        if (
          typeof page.next_cursor !== "string" ||
          Number(page.next_cursor) <= Number(cursor ?? 0) ||
          !Number.isSafeInteger(Number(page.next_cursor))
        )
          return;
        cursor = page.next_cursor;
      } while (connected());
    } finally {
      if (syncing === changed) syncing = undefined;
    }
  }

  const ensureHarness = async (): Promise<Harness> => {
    if (closed) {
      throw new Error("Open Artifact connector has been closed");
    }
    if (harnessInstance !== undefined) {
      if (!harnessInstance.connected) {
        await harnessInstance.ready();
      }
      return harnessInstance;
    }
    harnessPromise ??= (async () => {
      const bundled = resolveBundledOpenArtifactRuntime(options.runtimeDir);
      const harnessOpts: HarnessOptions = {
        harness: "nocturne",
        agentName: "Nocturne",
        commands: ["artifact"],
        profile: { sessionEnv: OPEN_ARTIFACT_SESSION_ENV },
        caps: {
          tools: "native",
          library: "own",
          wake: { resume: true, mode: "auto" },
          commands: { names: ["artifact"] },
        },
        ...(bundled !== undefined
          ? {
              runtime: {
                dir: bundled.dir,
                version: bundled.version,
                update: "bundled",
              },
            }
          : {}),
        ...(options.home !== undefined ? { home: options.home } : {}),
        ...(options.autoStart !== undefined ? { autoStart: options.autoStart } : {}),
        daemon: {
          ...options.daemon,
          spawn: options.daemon?.spawn ?? spawnHiddenDaemon,
        },
        ...(options.log !== undefined ? { log: options.log } : {}),
        ...(embedMode === "view"
          ? {
              embed: {
                mode: "view",
                origins: options.embedOrigins ?? [],
                remote: "deny",
              },
              open: async (request: OpenRequest) => {
                const h = harnessInstance;
                const ticket =
                  h !== undefined
                    ? await buildTicket(h, request)
                    : {
                        url: stableOpenArtifactUrl(request.url),
                        id: openArtifactIdFromUrl(request.url) ?? request.url,
                        ...(request.title !== undefined ? { title: request.title } : {}),
                        embedUrl: request.embedUrl,
                        viewUrl: request.viewUrl,
                        ...(request.view !== undefined ? { view: request.view } : {}),
                        allowedOrigins: allowedOrigins(),
                      };
                if (request.view) {
                  activeViews.set(request.view, stableOpenArtifactUrl(request.url));
                }
                emitHostEvent({
                  kind: "open",
                  sessionId: request.session ?? null,
                  ticket,
                });
                return true;
              },
            }
          : {}),
        wake: async (params: WakeDeliverParams): Promise<WakeDeliverResult> => {
          if (runtimeHandlers === undefined) {
            return { status: "failed" };
          }
          const delivery = toWakeDelivery(params);
          const answer = await runtimeHandlers.onWake(delivery);
          const daemonStatus = answer.status === "queued" ? "delivered" : answer.status;
          return {
            status: daemonStatus,
            ...(answer.session !== undefined ? { session: answer.session } : {}),
          };
        },
      };

      const harness = await createHarnessFn(harnessOpts);
      // close() 可能在异步 createHarnessFn 期间被调用
      if (closed as boolean) {
        harness.close();
        throw new Error("Open Artifact connector closed during startup");
      }
      harnessInstance = harness;

      let initializing = true;
      harness.on("state", (state) => {
        if (state !== "connected") syncing = undefined;
        if (state === "disconnected" && !closed) {
          cachedLocalOrigins = [];
          cachedSiteOrigins = [];
          activeViews.clear();
          emitHostEvent({ kind: "origins", allowedOrigins: [] });
        }
        if (state === "connected") {
          if (!initializing) void syncTitles(harness).catch(() => undefined);
          void Promise.all([refreshLocalOrigins(harness), refreshSiteOrigins()]).then(() => {
            emitHostEvent({ kind: "origins", allowedOrigins: allowedOrigins() });
          });
        }
      });

      harness.on("event", (event) => {
        if (event.type === "embed/origins") {
          const next = localOriginsFromResult(event);
          cachedLocalOrigins = next;
          emitHostEvent({ kind: "origins", allowedOrigins: allowedOrigins() });
        }
      });

      harness.on("shell", (params) => {
        const artifactUrl =
          params.event.openArtifacts === "shell_hello"
            ? stableOpenArtifactUrl(params.event.artifact)
            : (activeViews.get(params.view) ?? "");
        if (params.event.openArtifacts === "shell_hello") {
          activeViews.set(params.view, artifactUrl);
          knownArtifacts.set(params.event.id, {
            title: params.event.title,
            type: params.event.type,
          });
          void harness
            .shellCommand(params.view, hostHelloCommand(currentTheme))
            .catch(() => undefined);
        } else if (params.event.openArtifacts === "close") {
          activeViews.delete(params.view);
        }
        if (params.event.openArtifacts === "open_external" && openApprovalLink(params.event.url))
          return;
        const mapped = toShellEvent(params.event);
        if (mapped !== undefined) {
          emitHostEvent({
            kind: "shell",
            view: params.view,
            artifactUrl,
            event: mapped,
          });
        }
      });

      harness.on("artifact", (report) => {
        if (closed) return;
        syncing?.add(report.artifact.id);
        if (report.change === "removed") {
          knownArtifacts.delete(report.artifact.id);
        } else {
          knownArtifacts.set(report.artifact.id, {
            title: report.artifact.title,
            type: report.artifact.type,
          });
        }
        runtimeHandlers?.onHostEvent(
          {
            kind: "artifact_changed",
            sessionId: report.session ?? null,
            url: stableOpenArtifactUrl(report.artifact.url),
            id: report.artifact.id,
            title: report.artifact.title,
            artifactType: report.artifact.type,
            change: report.change,
          },
          report.change === "removed" ? undefined : report.artifact.updatedAt,
        );
      });

      if (!harness.connected) {
        await harness.ready();
      }
      initializing = false;
      void syncTitles(harness).catch(() => undefined);
      await Promise.all([refreshLocalOrigins(harness), refreshSiteOrigins()]);
      if (useSites) {
        siteTimer = setInterval(() => {
          if (activeViews.size > 0) void refreshSiteOrigins();
        }, 5_000);
        siteTimer.unref();
      }
      await attachTrackedSessions(harness);
      return harness;
    })().catch((err: unknown) => {
      harnessPromise = undefined;
      harnessInstance = undefined;
      throw err;
    });
    return await harnessPromise;
  };

  const ensureSessionAttached = async (
    harness: Harness,
    sessionId: string,
    workspace: string,
  ): Promise<void> => {
    const existing = sessionAccessMap.get(sessionId);
    const access: OpenArtifactSessionAccess = existing ?? {
      sessionId,
      workspace,
      role: "main",
      may: { create: true, modify: true, remove: true, reply: true },
    };
    const next: OpenArtifactSessionAccess =
      access.workspace === workspace ? access : { ...access, workspace };
    sessionAccessMap.set(sessionId, next);
    await harness.attach(toAttachParams(next)).catch(() => undefined);
  };

  const callTool = async (
    name: ToolName,
    args: Record<string, unknown>,
    caller: { sessionId: string; workspace: string },
  ): Promise<ToolCallResult> => {
    const harness = await ensureHarness();
    await ensureSessionAttached(harness, caller.sessionId, caller.workspace);
    return await harness.call(name, args, {
      session: caller.sessionId,
      workspace: caller.workspace,
    });
  };

  const artifactDetail = async (id: string, signal: AbortSignal) => {
    const daemon = await readDaemon(
      options.home ??
        options.daemon?.env?.OPEN_ARTIFACTS_HOME ??
        options.daemon?.env?.OPEN_ARTIFACT_HOME,
    );
    if (!daemon || signal.aborted) return undefined;
    const detail = await api<ArtifactDetail | { code: string } | null>(
      daemon,
      LIBRARY_ROUTES.artifact,
      undefined,
      {
        query: { id },
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]),
      },
    );
    // null 表示确认不存在，undefined 表示暂时无法判断。
    if (detail === null) return null;
    if ("code" in detail) return detail.code === "not_found" ? null : undefined;
    if (detail.folderMissing) return null;
    if (detail.id !== id || typeof detail.type !== "string" || typeof detail.root !== "string")
      return undefined;
    return detail;
  };

  const findArtifact = async (id: string, signal: AbortSignal) => {
    const detail = await artifactDetail(id, signal);
    return detail ? { type: detail.type, root: detail.root } : undefined;
  };

  return {
    choices: createChoiceAccess({
      async detail(id) {
        await ensureHarness();
        const detail = await artifactDetail(id, AbortSignal.timeout(3000));
        if (detail !== null && detail?.type !== "page") throw Error();
        return detail;
      },
      async publish(args) {
        return (await ensureHarness()).call("Artifact", args);
      },
      async owner(id, key) {
        if (!runtimeHandlers?.choiceOwner) throw Error();
        return runtimeHandlers.choiceOwner(id, key);
      },
      async send(params, dedupeKey) {
        if (!runtimeHandlers) return false;
        const answer = await runtimeHandlers.onWake({ ...toWakeDelivery(params), dedupeKey });
        return ["delivered", "resumed", "queued"].includes(answer.status);
      },
      closed: () => closed,
    }),
    tools(scope: { mainSession: boolean }): ToolDefinition[] {
      return createOpenArtifactTools({ callTool, findArtifact, knownArtifacts }, scope);
    },

    bindRuntime(handlers: RuntimeHandlers): void {
      runtimeHandlers = handlers;
    },

    async syncSession(
      access: OpenArtifactSessionAccess,
      opts?: { ensure?: boolean },
    ): Promise<void> {
      sessionAccessMap.set(access.sessionId, access);
      if (harnessInstance === undefined && opts?.ensure !== true) {
        return;
      }
      const harness = await ensureHarness();
      await harness.attach(toAttachParams(access));
    },

    async setSessionStatus(
      sessionId: string,
      workspace: string,
      status: "running" | "idle",
    ): Promise<void> {
      const harness = harnessInstance;
      if (!harness?.connected) return;
      await harness.status({ session: sessionId, workspace }, status);
    },

    async renameSession(sessionId: string, workspace: string, title: string): Promise<void> {
      const prev = sessionAccessMap.get(sessionId);
      if (prev !== undefined) {
        sessionAccessMap.set(sessionId, { ...prev, workspace, title });
      }
      const harness = harnessInstance;
      if (!harness?.connected) return;
      await harness.rename({ session: sessionId, workspace }, title);
    },

    async detachSession(sessionId: string, workspace: string): Promise<void> {
      sessionAccessMap.delete(sessionId);
      const harness = harnessInstance;
      if (!harness?.connected) return;
      await harness.detach({ session: sessionId, workspace });
    },

    async notifyFilesWritten(
      paths: readonly string[],
      caller: { sessionId: string; workspace: string },
    ): Promise<void> {
      if (paths.length === 0) return;
      const harness = harnessInstance;
      if (!harness?.connected) return;
      await harness.wrote([...paths], {
        session: caller.sessionId,
        workspace: caller.workspace,
      });
    },

    async readSelectionContext(
      url: string,
      caller: { sessionId: string; workspace: string },
    ): Promise<string | undefined> {
      const harness = harnessInstance;
      if (!harness?.connected) return undefined;
      try {
        const ctx = await harness.context(upstreamUrl(url), {
          session: caller.sessionId,
          workspace: caller.workspace,
        });
        const block = harness.contextBlock(ctx);
        return block.trim() !== "" ? block : undefined;
      } catch {
        return undefined;
      }
    },

    async openView(
      url: string,
      opts?: { theme?: OpenArtifactTheme | undefined },
    ): Promise<OpenArtifactViewTicket> {
      if (opts?.theme !== undefined) {
        currentTheme = {
          scheme: opts.theme.scheme,
          ...(opts.theme.accent !== undefined ? { accent: opts.theme.accent } : {}),
        };
      }
      const harness = await ensureHarness();
      const request = await harness.view(upstreamUrl(url));
      return await buildTicket(harness, request);
    },

    async resolveLocalUrl(url: string): Promise<{
      url: string;
      viewUrl: string;
      title?: string | undefined;
      type?: string | undefined;
    }> {
      const harness = await ensureHarness();
      const viewUrl = await harness.viewUrl(upstreamUrl(url));
      if (viewUrl === null) {
        throw new Error(`未找到本地 Open Artifact 作品：${url}`);
      }
      const id = openArtifactIdFromUrl(url);
      const cached = id !== undefined ? knownArtifacts.get(id) : undefined;
      return {
        url: stableOpenArtifactUrl(url),
        viewUrl,
        ...(cached?.title !== undefined ? { title: cached.title } : {}),
        ...(cached?.type !== undefined ? { type: cached.type } : {}),
      };
    },

    async getEmbedOrigins(): Promise<string[]> {
      if (harnessInstance !== undefined) {
        await Promise.all([refreshLocalOrigins(harnessInstance), refreshSiteOrigins()]);
      }
      return allowedOrigins();
    },

    async sites(input) {
      await ensureHarness();
      const result = await sites.update(input);
      if (input.action === "connect" || input.action === "wait" || input.action === "disconnect") {
        await siteRefresh;
        await refreshSiteOrigins();
      }
      return result;
    },

    async setTheme(theme: OpenArtifactTheme): Promise<void> {
      currentTheme = {
        scheme: theme.scheme,
        ...(theme.accent !== undefined ? { accent: theme.accent } : {}),
      };
      const harness = harnessInstance;
      if (!harness?.connected) return;
      const command = hostHelloCommand(currentTheme);
      await Promise.all(
        [...activeViews.keys()].map((view) =>
          harness.shellCommand(view, command).catch(() => undefined),
        ),
      );
    },

    closeView(view: string): void {
      activeViews.delete(view);
    },

    close(): void {
      closed = true;
      clearInterval(siteTimer);
      activeViews.clear();
      // 普通退出只断开自己的连接，绝不关闭 daemon（ADR-0125）
      harnessInstance?.close();
      harnessInstance = undefined;
      harnessPromise = undefined;
    },
  };
}
