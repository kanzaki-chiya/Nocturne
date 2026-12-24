import { randomBytes } from "node:crypto";
import { linkSync, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { createServer, connect, type Server, type Socket } from "node:net";
import { resolve, join } from "node:path";
import { hash } from "./store.js";
import type { RelayServer } from "./server.js";

export function adminAddress(dataDir: string): string {
  const dir = resolve(dataDir);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\nocturne-relay-${hash(dir).slice(0, 16)}`
    : join(dir, "admin.sock");
}
export interface AdminRequest {
  command: string;
  id?: string;
  host?: string;
  note?: string;
  expires?: string;
}
export interface AdminResponse {
  ok: boolean;
  output: string;
}
function duration(input: string): number {
  const match = /^(\d+)(h|d)$/.exec(input);
  if (!match) throw new Error("有效期必须使用 h 或 d 单位");
  const value = Number(match[1]) * (match[2] === "h" ? 3600000 : 86400000);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("有效期必须为正数");
  return value;
}
const time = (value: number): string => new Date(value).toLocaleString();
export async function executeAdmin(relay: RelayServer, req: AdminRequest): Promise<AdminResponse> {
  try {
    let output: string;
    switch (req.command) {
      case "invite create":
        output = await relay.store.invite(
          relay.config.publicOrigin,
          duration(req.expires ?? "7d"),
          req.note,
        );
        break;
      case "invite list":
        output =
          relay.store.data.invites
            .filter((i) => !i.usedAt && i.expiresAt > Date.now())
            .map((i) => `${i.hash.slice(0, 8)}\t${i.note ?? ""}\t${time(i.expiresAt)}`)
            .join("\n") || "暂无有效邀请";
        break;
      case "host list":
        output =
          relay.store.data.hosts
            .map(
              (h) =>
                `${h.id}\t${h.note ?? ""}\t${time(h.createdAt)}\t${h.revokedAt ? "已吊销" : "有效"}`,
            )
            .join("\n") || "暂无电脑";
        break;
      case "device list":
        output =
          relay.store.data.devices
            .filter((d) => !req.host || d.hostId === req.host)
            .map(
              (d) =>
                `${d.id}\t${d.hostId}\t${d.name}\t${time(d.createdAt)}\t${d.revokedAt ? "已吊销" : "有效"}`,
            )
            .join("\n") || "暂无设备";
        break;
      case "host revoke":
      case "device revoke":
        if (!req.id) throw new Error("缺少 id");
        await relay.revoke(req.command === "host revoke" ? "host" : "device", req.id);
        output = "已吊销";
        break;
      default:
        throw new Error("未知管理命令");
    }
    return { ok: true, output };
  } catch (error) {
    return { ok: false, output: error instanceof Error ? error.message : "管理命令失败" };
  }
}
const occupied = "该数据目录已有中继在运行";

async function probe(address: string): Promise<BigIntStats | undefined> {
  const file = lstatSync(address, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isSocket()) throw new Error(`${address} 不是 socket`);
  await new Promise<void>((done, reject) => {
    const client = connect(address);
    client.once("connect", () => {
      client.destroy();
      reject(new Error(occupied));
    });
    client.setTimeout(1000, () => {
      client.destroy();
      reject(new Error(`连接 ${address} 超时`));
    });
    client.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") done();
      else reject(error);
    });
  });
  return file;
}

function removeIfSame(address: string, file: BigIntStats, checkChangeTime: boolean): boolean {
  const current = lstatSync(address, { bigint: true, throwIfNoEntry: false });
  if (
    !current?.isSocket() ||
    current.dev !== file.dev ||
    current.ino !== file.ino ||
    (checkChangeTime && current.ctimeNs !== file.ctimeNs)
  )
    return false;
  unlinkSync(address);
  return true;
}

async function listen(server: Server, dir: string): Promise<(() => void) | undefined> {
  const address = adminAddress(dir);
  const windows = process.platform === "win32";
  if (!windows) await mkdir(dir, { recursive: true, mode: 0o700 });
  const stale = windows ? undefined : await probe(address);
  // Node 关闭时会无条件删除监听路径。用私有名字监听，再以硬链接独占公开路径。
  const path = windows ? address : join(dir, randomBytes(7).toString("base64url"));
  try {
    await new Promise<void>((done, reject) => {
      server.once("error", reject);
      server.listen(path, () => {
        server.removeListener("error", reject);
        done();
      });
    });
    if (windows) return;
    await chmod(path, 0o600);
    const own = lstatSync(path, { bigint: true });
    // 最后一次核对、删除和独占创建之间不让出事件循环。link 不会覆盖已有文件。
    if (stale && !removeIfSame(address, stale, true)) throw new Error(occupied);
    linkSync(path, address);
    // 增减硬链接会更新 ctime。监听期间内核仍持有自己的 inode。
    const release = (): void => {
      removeIfSame(address, own, false);
    };
    try {
      unlinkSync(path);
    } catch (error) {
      release();
      throw error;
    }
    return release;
  } catch (error) {
    if (server.listening) server.close();
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" || code === "EEXIST") throw new Error(occupied);
    throw error;
  }
}

export async function startAdmin(
  relay: RelayServer,
): Promise<{ close(callback?: () => void): void }> {
  const clients = new Set<Socket>();
  const server = createServer((socket) => {
    if (!relay.http.listening) {
      socket.destroy();
      return;
    }
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    let buffer = "",
      size = 0;
    socket.setTimeout(10000, () => {
      socket.destroy();
    });
    socket.on("error", () => {
      /* 无效管理连接不影响服务。 */
    });
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (!relay.http.listening || size > 16384) {
        socket.destroy();
        return;
      }
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      socket.pause();
      void (async () => {
        let result: AdminResponse;
        try {
          result = await executeAdmin(relay, JSON.parse(buffer.slice(0, index)) as AdminRequest);
        } catch {
          result = { ok: false, output: "管理请求格式错误" };
        }
        socket.end(`${JSON.stringify(result)}\n`);
      })();
    });
  });
  const release = await listen(server, relay.config.dataDir);
  return {
    close(callback) {
      for (const socket of clients) socket.destroy();
      try {
        release?.();
      } finally {
        server.close(callback);
      }
    },
  };
}
export function requestAdmin(dataDir: string, request: AdminRequest): Promise<AdminResponse> {
  return new Promise((done, reject) => {
    const socket = connect(adminAddress(dataDir));
    let buffer = "";
    const fail = (): void => {
      socket.destroy();
      reject(new Error("中继未运行"));
    };
    socket.on("error", fail);
    socket.setTimeout(10000, fail);
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 1024 * 1024) {
        fail();
        return;
      }
      if (buffer.includes("\n")) {
        try {
          done(JSON.parse(buffer.split("\n")[0] ?? "") as AdminResponse);
          socket.end();
        } catch {
          fail();
        }
      }
    });
    socket.on("end", () => {
      if (!buffer.includes("\n")) fail();
    });
  });
}
