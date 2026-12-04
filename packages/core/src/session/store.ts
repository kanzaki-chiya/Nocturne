/**
 * SessionStore：create / load / list（sessions.md 第 2、4、8 节）。
 * 打开顺序不可调换：先取得排他锁，再读取、截断损坏尾部、校验、追加修复事件。
 */
import { randomBytes } from "node:crypto";
import {
  decodeDurableEvent,
  deriveSessionPages,
  effectiveEvents,
  encodeDurableEvent,
  LOG_FORMAT_VERSION,
  firstUserText,
  type DurableEvent,
  type SessionAgentMeta,
} from "../protocol/index.js";
import { fsErrorCode, type DirEntry, type Platform } from "../platform/index.js";
import { SessionError } from "./errors.js";
import { pageDataDir, prunePageData } from "./page-data.js";
import { acquireSessionLock, lockLooksHeld, type SessionLock } from "./lock.js";
import { foldEvents } from "./fold.js";
import { assertLogHead, parseLogBytes } from "./log-parse.js";
import { isUserActivityMessage, SessionImpl } from "./session.js";
import {
  settlementOrder,
  type CreateSessionInput,
  type LoadSessionOptions,
  type Session,
  type SessionRecovery,
  type SessionStore,
  type SessionSummary,
} from "./types.js";

/** 时间有序的会话 ID：可排序且冲突概率可忽略；工作树子会话也先用它预留 ID（ADR-0075 §2） */
export function newSessionId(now = new Date()): string {
  const t = now.toISOString().replace(/[-:T]/g, "").slice(0, 12); // YYYYMMDDHHmm
  return `${t}-${randomBytes(4).toString("hex")}`;
}

/** 修复事件的 turnId 归属：callId 属于哪个 Turn 的助手消息 */
interface UnsettledFix {
  callId: string;
  turnId: string;
  name: string;
  started: boolean;
  parentCallId?: string | undefined;
}

/**
 * 会话摘要的首句摘要（SessionSummary.firstText）：首条 message.user
 * 的首行文本，优先使用生成的标题。只解码用户消息与标题事件。
 * `sawUser` 标记范围内是否出现过 message.user——list() 用它决定要不要读整份日志
 * （ADR-0051：开头读不到第一条用户消息才回退全文）。
 */
export interface SessionLogSummary {
  firstText?: string | undefined;
  title?: string | undefined;
  sawUser?: boolean | undefined;
  agent?: SessionAgentMeta | undefined;
}

export function summarizeLogEvent(summary: SessionLogSummary, ev: DurableEvent): void {
  if (ev.type === "session.titled" && ev.payload.source !== "user")
    summary.title = ev.payload.title;
  if (
    ev.type === "external.update" &&
    ev.payload.update.sessionUpdate === "session_info_update" &&
    typeof ev.payload.update.title === "string" &&
    ev.payload.update.title.trim() !== ""
  ) {
    summary.title = ev.payload.update.title.trim();
  }
  if (ev.type === "session.config_changed" && ev.payload.agent !== undefined) {
    summary.agent =
      summary.agent === undefined
        ? { ...ev.payload.agent }
        : ev.payload.agent.externalSessionId !== undefined
          ? { ...summary.agent, externalSessionId: ev.payload.agent.externalSessionId }
          : summary.agent;
  }
  if (ev.type === "message.user" && !summary.sawUser && ev.payload.ensembleQuietReminder !== true) {
    summary.sawUser = true;
    summary.firstText = firstUserText(ev.payload);
  }
}

function firstUserTextInLog(logText: string): SessionLogSummary {
  const summary: SessionLogSummary = {};
  for (const line of logText.split("\n")) {
    if (
      !line.includes("message.user") &&
      !line.includes("session.titled") &&
      !line.includes("external.update") &&
      !line.includes("session.config_changed")
    )
      continue;
    try {
      summarizeLogEvent(summary, decodeDurableEvent(line));
    } catch {
      continue;
    }
  }
  return summary;
}

/** list() 对每份日志先读的字节数：够装首行与绝大多数会话的首条用户消息 */
export const LIST_HEAD_BYTES = 64 * 1024;

/**
 * list() 的文件级并发上限：每个文件只做独立的 stat、读头与旁路读取，
 * 串行会随会话数线性拉长启动时间，但不设上限会一次打开过多文件。
 */
const LIST_FILE_CONCURRENCY = 8;

/** list() 的过滤条件（与 SessionStore.list 的参数同型） */
type SessionListFilter = NonNullable<Parameters<SessionStore["list"]>[0]>;

/**
 * 读日志头部（ADR-0051）：最多 LIST_HEAD_BYTES；文件更短即全文。
 * 截断时丢弃最后一个不完整行（可能切在多字节字符中间），不作为坏记录处理；
 * 返回完整行文本与是否被截断。
 */
async function readLogHead(
  fs: Platform["fs"],
  path: string,
  size: number,
): Promise<{ text: string; truncated: boolean }> {
  const head = await fs.readFileSlice(path, LIST_HEAD_BYTES);
  if (head.length >= size) {
    return { text: new TextDecoder().decode(head), truncated: false };
  }
  let end = head.length;
  while (end > 0 && head[end - 1] !== 0x0a) end -= 1;
  return { text: new TextDecoder().decode(head.subarray(0, end)), truncated: true };
}

export interface SessionStoreDeps {
  platform: Platform;
  /** 会话目录：<NOCTURNE_HOME>/sessions */
  sessionsDir: string;
  onTitleDiagnostic?: ((id: string, reason: string) => void) | undefined;
  /** 归档旁路损坏、写入或删除失败（ADR-0080）；不参与正常控制流。 */
  onArchiveDiagnostic?:
    | ((
        id: string,
        reason: "invalid_sidecar" | "write_failed" | "delete_failed",
        error?: string,
      ) => void)
    | undefined;
  /** 活动时间旁路损坏、写入或删除失败；不参与正常控制流。 */
  onActivityDiagnostic?:
    | ((
        id: string,
        reason: "invalid_sidecar" | "write_failed" | "delete_failed",
        error?: string,
      ) => void)
    | undefined;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface LoadedLog {
  events: DurableEvent[];
  /** 截断的尾部另存文件名（仅文件名，不含目录） */
  truncatedTail?: string | undefined;
}

export interface SessionSummarySidecars {
  readTitle(id: string): Promise<{ title: string; seq: number } | undefined>;
  readArchivedAt(id: string): Promise<string | undefined>;
}

export function createSessionStore(deps: SessionStoreDeps): SessionStore & SessionSummarySidecars {
  const { platform, sessionsDir } = deps;
  const { fs, paths } = platform;

  function logPath(id: string): string {
    return paths.join(sessionsDir, `${id}.jsonl`);
  }
  function lockPath(id: string): string {
    return paths.join(sessionsDir, `${id}.lock`);
  }
  function titlePath(id: string): string {
    return paths.join(sessionsDir, `${id}.title.json`);
  }
  async function writeTitle(id: string, title: string, seq: number): Promise<void> {
    if (!title) {
      await fs.unlink(titlePath(id)).catch((e: unknown) => {
        if (fsErrorCode(e) !== "ENOENT") throw e;
      });
      return;
    }
    const temp = `${titlePath(id)}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify({ title, seq }));
      await fs.rename(temp, titlePath(id));
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  }
  async function readTitle(id: string): Promise<{ title: string; seq: number } | undefined> {
    if (!(await fs.exists(titlePath(id)))) return undefined;
    try {
      const data: unknown = JSON.parse(await fs.readTextFile(titlePath(id)));
      if (
        typeof data === "object" &&
        data !== null &&
        "title" in data &&
        "seq" in data &&
        typeof data.title === "string" &&
        data.title.length > 0 &&
        typeof data.seq === "number" &&
        Number.isSafeInteger(data.seq) &&
        data.seq > 0
      )
        return { title: data.title, seq: data.seq };
    } catch (e) {
      if (fsErrorCode(e) === "ENOENT") return undefined;
    }
    // 旁路只是缓存；忽略损坏内容并留诊断。
    deps.onTitleDiagnostic?.(id, "invalid_sidecar");
    return undefined;
  }
  async function reconcileTitle(id: string, events: readonly DurableEvent[]): Promise<void> {
    const last = events
      .filter((e) => e.type === "session.titled" && e.payload.source === "user")
      .at(-1);
    const expected =
      last?.type === "session.titled" ? { title: last.payload.title, seq: last.seq } : undefined;
    const actual = await readTitle(id);
    if (expected?.title) {
      if (actual?.title !== expected.title || actual.seq !== expected.seq)
        await writeTitle(id, expected.title, expected.seq);
    } else if (await fs.exists(titlePath(id))) await writeTitle(id, "", 0);
  }

  function activityPath(id: string): string {
    return paths.join(sessionsDir, `${id}.activity.json`);
  }
  async function writeActivity(id: string, at: number, seq: number): Promise<void> {
    const target = activityPath(id);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify({ at, seq }));
      await fs.rename(temp, target);
    } catch (error) {
      deps.onActivityDiagnostic?.(id, "write_failed", errorText(error));
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  }
  async function removeActivity(id: string): Promise<void> {
    try {
      await fs.unlink(activityPath(id));
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT") return;
      deps.onActivityDiagnostic?.(id, "delete_failed", errorText(error));
    }
  }
  async function readActivity(id: string): Promise<{ at: number; seq: number } | undefined> {
    const target = activityPath(id);
    if (!(await fs.exists(target))) return undefined;
    try {
      const data: unknown = JSON.parse(await fs.readTextFile(target));
      if (
        typeof data === "object" &&
        data !== null &&
        "at" in data &&
        "seq" in data &&
        typeof data.at === "number" &&
        Number.isFinite(data.at) &&
        data.at >= 0 &&
        typeof data.seq === "number" &&
        Number.isSafeInteger(data.seq) &&
        data.seq > 0
      ) {
        return { at: data.at, seq: data.seq };
      }
    } catch (e) {
      if (fsErrorCode(e) === "ENOENT") return undefined;
    }
    // 旁路只是缓存；忽略损坏内容并记诊断。
    deps.onActivityDiagnostic?.(id, "invalid_sidecar");
    return undefined;
  }
  async function reconcileActivity(id: string, events: readonly DurableEvent[]): Promise<void> {
    // 分叉不继承源会话的活动时间：只统计分叉之后在本会话写入的用户消息。
    let forkBoundarySeq = 0;
    if (events[0]?.type === "session.created" && events[0].payload.forkedFrom !== undefined) {
      const forkRewind = events.findLast(
        (e) => e.type === "session.rewound" && e.payload.fork === true,
      );
      forkBoundarySeq = forkRewind?.seq ?? events[0].payload.forkedFrom.seq;
    }
    const last = events
      .filter(
        (e): e is DurableEvent<"message.user"> =>
          e.seq > forkBoundarySeq && e.type === "message.user" && isUserActivityMessage(e.payload),
      )
      .at(-1);
    const at = last !== undefined ? Date.parse(last.time) : NaN;
    const expected = last !== undefined && Number.isFinite(at) ? { at, seq: last.seq } : undefined;
    const actual = await readActivity(id);
    if (expected !== undefined) {
      if (actual?.at !== expected.at || actual.seq !== expected.seq) {
        await writeActivity(id, expected.at, expected.seq);
      }
    } else if (await fs.exists(activityPath(id))) {
      await removeActivity(id);
    }
  }

  function assertSessionId(id: string): void {
    if (!SESSION_ID_PATTERN.test(id)) throw new SessionError("invalid_session_id", "无效的会话 ID");
  }
  /** 归档旁路；路径只在 ID 校验之后构造（与 renameClosed 同一正则，ADR-0080） */
  function archivePath(id: string): string {
    assertSessionId(id);
    return paths.join(sessionsDir, `${id}.archive.json`);
  }
  async function writeArchivedAt(id: string, archivedAt: string): Promise<void> {
    const target = archivePath(id);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(temp, JSON.stringify({ archivedAt }));
      await fs.rename(temp, target);
    } catch (error) {
      deps.onArchiveDiagnostic?.(id, "write_failed", errorText(error));
      throw error;
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  }
  async function removeArchivedAt(id: string): Promise<boolean> {
    const target = archivePath(id);
    try {
      await fs.unlink(target);
      return true;
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT") return false;
      deps.onArchiveDiagnostic?.(id, "delete_failed", errorText(error));
      throw error;
    }
  }
  async function readArchivedAt(id: string): Promise<string | undefined> {
    if (!SESSION_ID_PATTERN.test(id)) return undefined;
    const target = archivePath(id);
    if (!(await fs.exists(target))) return undefined;
    try {
      const data: unknown = JSON.parse(await fs.readTextFile(target));
      if (
        typeof data === "object" &&
        data !== null &&
        "archivedAt" in data &&
        typeof data.archivedAt === "string" &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
          data.archivedAt,
        ) &&
        !Number.isNaN(Date.parse(data.archivedAt))
      )
        return data.archivedAt;
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT") return undefined;
    }
    // 损坏按未归档处理；留诊断，不阻止列表或发送。
    deps.onArchiveDiagnostic?.(id, "invalid_sidecar");
    return undefined;
  }
  /**
   * 只读日志首行（归档/恢复不调用 loadEvents：不能截断损坏尾部或追加修复事件）。
   * 首行超过头部窗口时回退读整份。
   */
  async function readFirstEvent(id: string): Promise<DurableEvent> {
    let text: string;
    try {
      const head = await fs.readFileSlice(logPath(id), LIST_HEAD_BYTES);
      text = new TextDecoder().decode(head);
      if (!text.includes("\n") && head.length >= LIST_HEAD_BYTES) {
        text = await fs.readTextFile(logPath(id));
      }
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT")
        throw new SessionError("session_not_found", `会话不存在: ${id}`);
      throw error;
    }
    let event: DurableEvent;
    try {
      event = decodeDurableEvent(text.split("\n", 1)[0] ?? "");
    } catch {
      throw new SessionError("session_log_corrupt", "日志第一行不是合法的 session.created");
    }
    if (event.type !== "session.created")
      throw new SessionError("session_log_corrupt", "日志第一行不是 session.created");
    return event;
  }
  async function assertRootSession(id: string): Promise<void> {
    const first = await readFirstEvent(id);
    if ("parent" in first.payload && first.payload.parent !== undefined)
      throw new SessionError("invalid_command", "子会话不能归档或恢复");
  }

  /**
   * 读取日志为字节 → 处理损坏尾部 → 逐行校验（sessions.md 第 4 节第 2、3 步）。
   * 损坏尾部：文件不以换行符结束，或最后一行无法解析为合法事件。
   * 尾部字节另存为 <id>.jsonl.tail-<ts>，然后物理截断日志。
   */
  async function loadEvents(id: string): Promise<LoadedLog> {
    let buf: Uint8Array;
    try {
      buf = await fs.readFile(logPath(id));
    } catch (e) {
      if (fsErrorCode(e) === "ENOENT") {
        throw new SessionError("session_not_found", `会话不存在: ${id}`);
      }
      throw e;
    }

    const { events, tailStart } = parseLogBytes(buf);

    let truncatedTail: string | undefined;
    if (tailStart >= 0) {
      const tailBytes = buf.subarray(tailStart);
      const tailName = `${id}.jsonl.tail-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await fs.writeFile(paths.join(sessionsDir, tailName), tailBytes);
      await fs.truncate(logPath(id), tailStart);
      truncatedTail = tailName;
    }

    assertLogHead(events);
    return { events, truncatedTail };
  }

  /**
   * 恢复修复（sessions.md 第 6 节）：未结算调用补 tool.completed(interrupted)，
   * 未结束 Turn 补 turn.completed(error/process_exited/recovered)。
   * 修复事件直接追加到日志（此刻还没有 Session 对象可 emit）。
   */
  async function repair(
    id: string,
    events: DurableEvent[],
  ): Promise<{ events: DurableEvent[]; recovery: SessionRecovery | undefined }> {
    const state = foldEvents(events);
    // ADR-0137：嵌套调用先于所属 execute 结算
    const fixes: UnsettledFix[] = settlementOrder(state.unsettledCalls.values());
    const openTurn = state.openTurn;
    if (fixes.length === 0 && openTurn === undefined) {
      return { events, recovery: undefined };
    }

    let seq = state.lastSeq;
    const appended: DurableEvent[] = [];
    const append = <T extends DurableEvent["type"]>(
      type: T,
      turnId: string | undefined,
      payload: Extract<DurableEvent, { type: T }>["payload"],
    ) => {
      seq += 1;
      appended.push({
        type,
        sessionId: id,
        seq,
        time: new Date().toISOString(),
        ...(turnId !== undefined ? { turnId } : {}),
        payload,
      } as DurableEvent);
    };

    for (const fix of fixes) {
      append("tool.completed", fix.turnId, {
        callId: fix.callId,
        name: fix.name,
        status: "interrupted",
        modelContent: fix.started ? "该工具可能已部分执行，请先检查当前状态再继续" : "工具未执行",
        ...(fix.parentCallId !== undefined ? { parentCallId: fix.parentCallId } : {}),
      });
    }
    if (openTurn !== undefined) {
      if (state.meta.agent !== undefined) {
        append("external.turn_completed", openTurn.turnId, {
          recipe: state.meta.agent.recipe,
          stopReason: "error",
          error: { code: "process_exited", message: "进程在 Turn 结束前退出" },
          recovered: true,
        });
      } else {
        append("turn.completed", openTurn.turnId, {
          reason: "error",
          steps: 0,
          usage: { inputTokens: 0, outputTokens: 0 },
          error: { code: "process_exited", message: "进程在 Turn 结束前退出" },
          recovered: true,
        });
      }
    }

    const text = appended.map((e) => `${encodeDurableEvent(e)}\n`).join("");
    await fs.appendFile(logPath(id), text);
    return {
      events: [...events, ...appended],
      recovery: {
        interruptedCalls: fixes.length,
        recoveredTurns: openTurn !== undefined ? 1 : 0,
      },
    };
  }

  /**
   * list() 的单文件摘要（sessions.md 第 8 节）：只读日志开头（ADR-0051）——
   * 取首行与第一条用户消息就停；首行被截断（超长首行）或开头里找不到第一条
   * 用户消息时，再读整份。单个文件的任何异常都在这里吞掉：列表是只读操作，
   * 一个坏文件不阻塞其他会话。
   */
  async function summarizeEntry(
    entry: DirEntry,
    filter: SessionListFilter,
  ): Promise<SessionSummary | undefined> {
    try {
      const stat = await fs.stat(entry.path);
      const head = await readLogHead(fs, entry.path, stat.size);
      let text = head.text;
      let event: DurableEvent;
      try {
        event = decodeDurableEvent(text.split("\n", 1)[0] ?? "");
      } catch (e) {
        if (!head.truncated) throw e;
        text = await fs.readTextFile(entry.path);
        event = decodeDurableEvent(text.split("\n", 1)[0] ?? "");
      }
      if (event.type !== "session.created") return undefined;
      if (event.payload.parent !== undefined && filter.includeSubagents !== true) {
        return undefined;
      }
      if (event.payload.suite?.role === "coordinator" && filter.includeSuiteCoordinators !== true) {
        return undefined;
      }
      if (filter.cwd !== undefined && !paths.equals(event.payload.cwd, filter.cwd)) {
        return undefined;
      }
      const id = entry.name.slice(0, -".jsonl".length);
      // 归档旁路只按文件名读取；非法文件名不是本应用生成的会话，按未归档处理。
      const archivedAt = SESSION_ID_PATTERN.test(id) ? await readArchivedAt(id) : undefined;
      if (filter.includeArchived !== true && archivedAt !== undefined) return undefined;
      let scan = firstUserTextInLog(text);
      if (!scan.sawUser && head.truncated && text === head.text) {
        text = await fs.readTextFile(entry.path);
        scan = firstUserTextInLog(text);
      }
      const firstText = (await readTitle(id))?.title ?? scan.title ?? scan.firstText;
      const lastUserMs = SESSION_ID_PATTERN.test(id) ? (await readActivity(id))?.at : undefined;
      const agent = event.payload.agent
        ? scan.agent?.externalSessionId !== undefined
          ? { ...event.payload.agent, externalSessionId: scan.agent.externalSessionId }
          : event.payload.agent
        : scan.agent;
      return {
        id: event.sessionId,
        createdAt: event.time,
        cwd: event.payload.cwd,
        workspaceRoot: event.payload.workspaceRoot,
        model: event.payload.model,
        mtimeMs: stat.mtimeMs,
        ...(lastUserMs !== undefined ? { lastUserMs } : {}),
        ...(archivedAt !== undefined ? { archivedAt } : {}),
        locked: await lockLooksHeld(fs, platform, lockPath(id)),
        ...(event.payload.parent !== undefined ? { parent: event.payload.parent } : {}),
        ...(event.payload.forkedFrom !== undefined ? { forkedFrom: event.payload.forkedFrom } : {}),
        ...(event.payload.schedule !== undefined ? { schedule: event.payload.schedule } : {}),
        ...(event.payload.client !== undefined ? { client: event.payload.client } : {}),
        ...(event.payload.suite !== undefined ? { suite: event.payload.suite } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(firstText !== undefined ? { firstText } : {}),
      };
    } catch {
      // 列表是只读操作：单个损坏文件不阻塞其他会话
      return undefined;
    }
  }

  return {
    readTitle,
    readArchivedAt,
    archivedAt: readArchivedAt,
    async setArchivedAt(id, archivedAt) {
      assertSessionId(id);
      if (archivedAt === undefined) await removeArchivedAt(id);
      else await writeArchivedAt(id, archivedAt);
    },
    removeArchivedAt,
    async archiveClosed(id) {
      // 先校验 ID 再构造任何路径；先取锁，再只读首行（不加载/修复日志）
      assertSessionId(id);
      const lock = await acquireSessionLock(fs, platform, lockPath(id));
      try {
        await assertRootSession(id);
        const archivedAt = new Date().toISOString();
        await writeArchivedAt(id, archivedAt);
        return archivedAt;
      } finally {
        await lock.release();
      }
    },
    async unarchiveClosed(id) {
      assertSessionId(id);
      await assertRootSession(id);
      await removeArchivedAt(id);
    },
    async renameClosed(id, title) {
      assertSessionId(id);
      const lock = await acquireSessionLock(fs, platform, lockPath(id));
      try {
        const { events } = await loadEvents(id);
        if (events[0]?.type === "session.created" && events[0].payload.parent !== undefined)
          throw new SessionError("invalid_command", "子会话不能改名");
        const session = new SessionImpl({
          id,
          logPath: logPath(id),
          fs,
          events,
          onTitle: (value, seq) => writeTitle(id, value, seq),
        });
        await session.emit("session.titled", { title, source: "user" });
        await session.close();
      } finally {
        await lock.release();
      }
    },
    async fork(source, targetSeq) {
      await source.flush();
      const events = [...source.durableEvents()];
      const first = events[0];
      if (first?.type !== "session.created")
        throw new SessionError("session_log_corrupt", "日志第一行不是 session.created");
      if (first.payload.suite?.role === "coordinator")
        throw new SessionError("invalid_command", "组曲指挥会话不支持分叉");
      if (source.state().meta.agent !== undefined)
        throw new SessionError("invalid_command", "外部 agent 会话不支持分叉");
      const id = newSessionId();
      const lock = await acquireSessionLock(fs, platform, lockPath(id));
      const pendingLog = `${logPath(id)}.fork`;
      const copied: string[] = [];
      const sourcePageDir = pageDataDir(platform, sessionsDir, source.id);
      const pageFiles = new Set(
        deriveSessionPages(
          targetSeq === undefined
            ? events
            : effectiveEvents(events).filter((event) => event.seq < targetSeq),
        ).map(({ page }) => `${page}.json`),
      );
      async function copyDirectory(from: string, to: string): Promise<void> {
        let entries;
        try {
          entries = await fs.readdir(from);
        } catch (error) {
          if (fsErrorCode(error) === "ENOENT") return;
          throw error;
        }
        await fs.mkdir(to);
        for (const entry of entries) {
          if (from === sourcePageDir && (entry.type !== "file" || !pageFiles.has(entry.name)))
            continue;
          const dest = paths.join(to, entry.name);
          if (entry.type === "directory") await copyDirectory(entry.path, dest);
          else if (entry.type === "file") {
            await fs.createExclusive(dest, await fs.readFile(entry.path));
            copied.push(dest);
          } else throw new Error(`无法复制会话数据：${entry.path}`);
        }
      }
      try {
        events[0] = {
          ...first,
          sessionId: id,
          time: new Date().toISOString(),
          payload: {
            ...first.payload,
            parent: undefined,
            // 分叉是用户亲自开的会话：不继承定时任务来源（ADR-0064），也就不再是无人值守
            schedule: undefined,
            suite: undefined,
            forkedFrom: { sessionId: source.id, seq: targetSeq ?? source.state().lastSeq },
          },
        };
        for (const dir of ["attachments", "checkpoints"])
          await copyDirectory(
            paths.join(sessionsDir, dir, source.id),
            paths.join(sessionsDir, dir, id),
          );
        await fs.createExclusive(
          pendingLog,
          events.map((e) => `${encodeDurableEvent(e)}\n`).join(""),
        );
        const fork = new SessionImpl({ id, logPath: pendingLog, fs, events });
        try {
          if (targetSeq !== undefined)
            await fork.emit("session.rewound", {
              targetSeq,
              mode: "conversation",
              files: [],
              fork: true,
            });
          await fork.flush();
          await fs.rename(pendingLog, logPath(id));
          await reconcileTitle(id, events);
        } finally {
          await fork.close();
        }
        return id;
      } catch (error) {
        await fs.unlink(pendingLog).catch(() => undefined);
        await fs.unlink(logPath(id)).catch(() => undefined);
        await fs.unlink(titlePath(id)).catch(() => undefined);
        await fs.unlink(activityPath(id)).catch(() => undefined);
        for (const file of copied) await fs.unlink(file).catch(() => undefined);
        throw error;
      } finally {
        await lock.release();
      }
    },
    async create(input: CreateSessionInput): Promise<Session> {
      await fs.mkdir(sessionsDir);
      const id = input.id ?? newSessionId();
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid session ID");
      const lock = await acquireSessionLock(fs, platform, lockPath(id));
      try {
        await fs.writeFile(logPath(id), "");
        const session = new SessionImpl({
          id,
          logPath: logPath(id),
          fs,
          events: [],
          onClose: () => lock.release(),
          onTitle: (value, seq) => writeTitle(id, value, seq),
          onActivity: (at, seq) => writeActivity(id, at, seq),
        });
        await session.emit("session.created", {
          formatVersion: LOG_FORMAT_VERSION,
          nocturneVersion: input.nocturneVersion,
          cwd: input.cwd,
          workspaceRoot: input.workspaceRoot,
          model: input.model,
          permissionPreset: input.permissionPreset,
          ...(input.reasoningEffort !== undefined
            ? { reasoningEffort: input.reasoningEffort }
            : {}),
          ...(input.parent !== undefined ? { parent: input.parent } : {}),
          ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
          ...(input.client !== undefined ? { client: input.client } : {}),
          ...(input.suite !== undefined ? { suite: input.suite } : {}),
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
        });
        return session;
      } catch (e) {
        await lock.release();
        throw e;
      }
    },

    async load(id: string, options: LoadSessionOptions = {}): Promise<Session> {
      // 先锁后读（sessions.md 第 4 节顺序不可调换）
      const lock: SessionLock = await acquireSessionLock(fs, platform, lockPath(id), options);
      try {
        const loaded = await loadEvents(id);
        await reconcileTitle(id, loaded.events);
        await reconcileActivity(id, loaded.events);
        const repaired = await repair(id, loaded.events);
        await prunePageData(
          platform,
          sessionsDir,
          id,
          new Set(deriveSessionPages(repaired.events).map(({ page }) => page)),
        );
        const recovery: SessionRecovery | undefined =
          repaired.recovery !== undefined || loaded.truncatedTail !== undefined
            ? {
                interruptedCalls: repaired.recovery?.interruptedCalls ?? 0,
                recoveredTurns: repaired.recovery?.recoveredTurns ?? 0,
                ...(loaded.truncatedTail !== undefined
                  ? { truncatedTail: loaded.truncatedTail }
                  : {}),
              }
            : undefined;
        return new SessionImpl({
          id,
          logPath: logPath(id),
          fs,
          events: repaired.events,
          ...(recovery !== undefined ? { recovery } : {}),
          onClose: () => lock.release(),
          onTitle: (value, seq) => writeTitle(id, value, seq),
          onActivity: (at, seq) => writeActivity(id, at, seq),
        });
      } catch (e) {
        await lock.release();
        throw e;
      }
    },

    async list(filter = {}): Promise<SessionSummary[]> {
      let entries;
      try {
        entries = await fs.readdir(sessionsDir);
      } catch (e) {
        if (fsErrorCode(e) === "ENOENT") return [];
        throw e;
      }
      const files = entries.filter(
        (entry) => entry.type === "file" && entry.name.endsWith(".jsonl"),
      );
      // 逐文件独立的只读扫描，最多 LIST_FILE_CONCURRENCY 个并发；结果按 readdir 顺序
      // 落位，下面的排序又是稳定的，所以 createdAt 相同时的次序与串行遍历一致。
      const found = new Array<SessionSummary | undefined>(files.length);
      let next = 0;
      const workers = Array.from(
        { length: Math.min(LIST_FILE_CONCURRENCY, files.length) },
        async () => {
          while (next < files.length) {
            const index = next++;
            const entry = files[index];
            if (entry !== undefined) found[index] = await summarizeEntry(entry, filter);
          }
        },
      );
      await Promise.all(workers);
      const summaries = found.filter((summary): summary is SessionSummary => summary !== undefined);
      summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return summaries;
    },
  };
}
