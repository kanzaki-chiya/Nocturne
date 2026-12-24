import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

interface Title {
  title: string;
  at: number;
}

/** 作品页改名不产生会话事件。独立缓存只补标题，不决定作品归属、可见性和顺序。 */
export function createArtifactTitles(file: string) {
  const pending = new Map<string, Title>();
  let writing: Promise<void> | undefined;
  let reader: DatabaseSync | undefined;
  let version: number | undefined;
  let saved = new Map<string, Title>();

  function read() {
    try {
      reader ??= new DatabaseSync(file, { readOnly: true });
      const current = Number(reader.prepare("PRAGMA data_version").get()?.data_version);
      if (version !== current) {
        const titles = new Map<string, Title>();
        for (const row of reader.prepare("SELECT id, title, at FROM titles").all()) {
          if (
            typeof row.id === "string" &&
            typeof row.title === "string" &&
            row.title.trim() &&
            typeof row.at === "number" &&
            Number.isSafeInteger(row.at) &&
            Number.isFinite(new Date(row.at).valueOf())
          )
            titles.set(row.id, { title: row.title, at: row.at });
        }
        saved = titles;
        version = current;
      }
    } catch {
      reader?.close();
      reader = undefined;
      version = undefined;
    }
    return saved;
  }

  function flush() {
    const db = new DatabaseSync(file);
    try {
      db.exec(
        "BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS titles(id TEXT PRIMARY KEY, title TEXT NOT NULL, at INTEGER NOT NULL) STRICT",
      );
      const update = db.prepare(`INSERT INTO titles VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET
        title=excluded.title, at=excluded.at WHERE excluded.at >= titles.at`);
      const remove = db.prepare("DELETE FROM titles WHERE id=? AND at<=?");
      for (const [id, { title, at }] of pending) {
        if (title) update.run(id, title, at);
        else remove.run(id, at);
      }
      db.exec("COMMIT");
      pending.clear();
    } finally {
      db.close();
    }
  }

  async function write() {
    // 合并同一批推送。多后台争用时让出事件循环，列表始终可读内存中的新值。
    for (let attempt = 0; attempt <= 100; attempt++) {
      await delay(attempt === 0 ? 0 : 20);
      try {
        flush();
        return;
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) return; // SQLITE_BUSY 之外的错误仅保留内存值
      }
    }
  }

  return {
    remember(id: string, title: string | undefined, at: number) {
      if (
        !id ||
        /[/?#\\]/.test(id) ||
        !Number.isSafeInteger(at) ||
        (title !== undefined && !title.trim())
      )
        return;
      const previous = pending.get(id);
      if (previous && previous.at > at) return;
      pending.set(id, { title: title?.trim() ?? "", at });
      writing ??= write().finally(() => {
        writing = undefined;
      });
    },
    snapshot() {
      const titles = read();
      if (!pending.size) return titles;
      const merged = new Map(titles);
      for (const [id, row] of pending) {
        if ((merged.get(id)?.at ?? 0) > row.at) continue;
        if (row.title) merged.set(id, row);
        else merged.delete(id);
      }
      return merged;
    },
    async close() {
      await writing;
      reader?.close();
      reader = undefined;
    },
  };
}
