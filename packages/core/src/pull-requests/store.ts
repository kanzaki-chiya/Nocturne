/**
 * 会话名下的 PR 旁路文件 `<sessionsDir>/<id>.pulls.json`（ADR-0154 第 7 节）。
 * 只存链接与开关，标题和状态留在内存；三项都没有时不建文件。
 */
import { randomBytes } from "node:crypto";

import { fsErrorCode, type Platform } from "../platform/index.js";
import {
  acquireSessionLock,
  assertSafeSessionId,
  PULL_REQUESTS_SUFFIX,
  pullRequestsPath,
  SessionError,
} from "../session/index.js";
import { parsePullRequestUrl, type PullRequestLink } from "./links.js";

export interface PullRequestRecord {
  /** 会话名下的 PR */
  pulls: readonly PullRequestLink[];
  /** 用户移除的 PR，不再显示也不再记录 */
  removed: readonly PullRequestLink[];
  autoArchive: boolean;
}

export type PullRequestStoreProblem = "invalid_sidecar" | "read_failed" | "write_failed";

export interface PullRequestStore {
  /** 文件不存在或损坏时返回空记录 */
  read(id: string): Promise<PullRequestRecord>;
  /** 同一会话的修改依次执行；内容没变不写，变空则删除文件 */
  update(id: string, change: (record: PullRequestRecord) => PullRequestRecord): Promise<void>;
  delete(id: string): Promise<void>;
  /** 有旁路文件的会话；文件名不是合法会话 id 的略过 */
  list(): Promise<string[]>;
  /** 等待已开始的写入结束 */
  settle(): Promise<void>;
}

const EMPTY: PullRequestRecord = { pulls: [], removed: [], autoArchive: false };

function uniqueLinks(links: readonly PullRequestLink[]): PullRequestLink[] {
  return [...new Map(links.map((link) => [link.key, link])).values()];
}

/** 结构不对返回 undefined；个别不合法的链接只丢弃它自己 */
function decode(text: string): PullRequestRecord | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const { pulls, removed, autoArchive } = data as Record<string, unknown>;
  const links = (value: unknown): PullRequestLink[] | undefined => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) return undefined;
    return uniqueLinks(value.flatMap((item) => parsePullRequestUrl(item) ?? []));
  };
  const pullLinks = links(pulls);
  const removedLinks = links(removed);
  if (pullLinks === undefined || removedLinks === undefined) return undefined;
  if (autoArchive !== undefined && typeof autoArchive !== "boolean") return undefined;
  return { pulls: pullLinks, removed: removedLinks, autoArchive: autoArchive === true };
}

function encode(record: PullRequestRecord): string | undefined {
  if (record.pulls.length === 0 && record.removed.length === 0 && !record.autoArchive)
    return undefined;
  return JSON.stringify({
    pulls: record.pulls.map((link) => link.url),
    removed: record.removed.map((link) => link.url),
    autoArchive: record.autoArchive,
  });
}

export function createPullRequestStore(options: {
  platform: Platform;
  sessionsDir: string;
  onProblem?: ((id: string, problem: PullRequestStoreProblem) => void) | undefined;
}): PullRequestStore {
  const { platform, sessionsDir, onProblem } = options;
  const { fs } = platform;
  const chains = new Map<string, Promise<void>>();

  /** 读不出来（被占用等）时抛出：不能把它当成空记录再覆盖回去 */
  async function load(id: string): Promise<PullRequestRecord> {
    let text: string;
    try {
      text = await fs.readTextFile(pullRequestsPath(platform.paths, sessionsDir, id));
    } catch (error) {
      if (fsErrorCode(error) === "ENOENT") return EMPTY;
      onProblem?.(id, "read_failed");
      throw error;
    }
    const record = decode(text);
    if (record !== undefined) return record;
    onProblem?.(id, "invalid_sidecar");
    return EMPTY;
  }

  async function remove(id: string): Promise<void> {
    await fs.unlink(pullRequestsPath(platform.paths, sessionsDir, id)).catch((error: unknown) => {
      if (fsErrorCode(error) !== "ENOENT") throw error;
    });
  }

  async function save(id: string, content: string | undefined): Promise<void> {
    const target = pullRequestsPath(platform.paths, sessionsDir, id);
    const temp = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      if (content === undefined) {
        await remove(id);
        return;
      }
      await fs.writeFile(temp, content);
      await fs.rename(temp, target);
    } catch (error) {
      onProblem?.(id, "write_failed");
      throw error;
    } finally {
      if (content !== undefined) await fs.unlink(temp).catch(() => undefined);
    }
  }

  // 只读观察者也能操作菜单。不同 Runtime 共用旁路写锁，不占用会话日志的锁。
  async function lockRecord(id: string) {
    const path = pullRequestsPath(platform.paths, sessionsDir, id) + ".lock";
    for (let attempt = 0; ; attempt++) {
      try {
        return await acquireSessionLock(fs, platform, path);
      } catch (error) {
        if (!(error instanceof SessionError) || error.code !== "session_locked" || attempt >= 40)
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  function serialized(id: string, work: () => Promise<void>): Promise<void> {
    const run = (chains.get(id) ?? Promise.resolve()).then(async () => {
      const lock = await lockRecord(id);
      try {
        await work();
      } finally {
        await lock.release();
      }
    });
    const settled = run.catch(() => undefined);
    chains.set(id, settled);
    void settled.then(() => {
      if (chains.get(id) === settled) chains.delete(id);
    });
    return run;
  }

  return {
    async read(id) {
      assertSafeSessionId(id);
      await chains.get(id);
      return load(id);
    },
    update(id, change) {
      return serialized(id, async () => {
        assertSafeSessionId(id);
        const before = await load(id);
        const changed = change(before);
        const next = encode({
          pulls: uniqueLinks(changed.pulls),
          removed: uniqueLinks(changed.removed),
          autoArchive: changed.autoArchive,
        });
        if (next !== encode(before)) await save(id, next);
      });
    },
    delete(id) {
      return serialized(id, async () => {
        assertSafeSessionId(id);
        await remove(id);
      });
    },
    async list() {
      let entries;
      try {
        entries = await fs.readdir(sessionsDir);
      } catch (error) {
        if (fsErrorCode(error) === "ENOENT") return [];
        throw error;
      }
      return entries.flatMap((entry) => {
        if (entry.type !== "file" || !entry.name.endsWith(PULL_REQUESTS_SUFFIX)) return [];
        const id = entry.name.slice(0, -PULL_REQUESTS_SUFFIX.length);
        try {
          assertSafeSessionId(id);
          return [id];
        } catch {
          return [];
        }
      });
    },
    async settle() {
      await Promise.all(chains.values());
    },
  };
}
