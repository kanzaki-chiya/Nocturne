/**
 * 单会话本机 IPC 服务（ADR-0138 §4）：为外部 agent 的 stdio MCP 子命令提供回连通道。
 *
 * - 只服务单个会话，首条消息必须通过一次性令牌鉴权（恒定时间比较）；
 * - Windows 使用随机命名管道，POSIX 使用 0600 权限的 Unix Domain Socket；
 * - 令牌不进入错误消息或任何日志。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import process from "node:process";

const MAX_LINE_BYTES = 16 * 1024 * 1024;

export interface LocalIpcErrorShape {
  code: string;
  message: string;
}

export class LocalIpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "LocalIpcError";
  }
}

export interface LocalIpcServerOptions {
  nocturneHome: string;
  /** 一次性鉴权令牌；调用方经环境变量传给子进程 */
  token: string;
  onRequest(method: string, params: unknown, signal: AbortSignal): Promise<unknown>;
}

export interface LocalIpcServer {
  readonly endpoint: string;
  close(): Promise<void>;
}

function tokensEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

interface IncomingRpcMessage {
  id?: string | number;
  method?: unknown;
  params?: unknown;
}

function writeJsonLine(socket: net.Socket, payload: unknown): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    /* 远端断开忽略 */
  }
}

export async function createLocalIpcServer(
  options: LocalIpcServerOptions,
): Promise<LocalIpcServer> {
  const suffix = randomBytes(12).toString("hex");
  const isWin = process.platform === "win32";
  let endpoint: string;
  if (isWin) {
    endpoint = `\\\\.\\pipe\\nocturne-session-mcp-${suffix}`;
  } else {
    const runDir = path.join(options.nocturneHome, "run");
    await mkdir(runDir, { recursive: true, mode: 0o700 });
    endpoint = path.join(runDir, `session-mcp-${suffix}.sock`);
  }

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let authed = false;
    let firstMessage = true;
    let buffer = "";
    const pending = new Map<string | number, AbortController>();

    const handleLine = (line: string): void => {
      let msg: IncomingRpcMessage;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("invalid message");
        }
        msg = parsed;
      } catch {
        writeJsonLine(socket, {
          error: { code: "invalid_json", message: "无法解析请求" },
        });
        socket.destroy();
        return;
      }
      const id = msg.id;
      const method = typeof msg.method === "string" ? msg.method : "";

      if (firstMessage) {
        firstMessage = false;
        const token =
          msg.params !== null &&
          typeof msg.params === "object" &&
          !Array.isArray(msg.params) &&
          typeof (msg.params as { token?: unknown }).token === "string"
            ? (msg.params as { token: string }).token
            : undefined;
        if (method !== "auth" || token === undefined || !tokensEqual(token, options.token)) {
          writeJsonLine(socket, {
            id,
            error: { code: "unauthorized", message: "会话 MCP 鉴权失败" },
          });
          socket.destroy();
          return;
        }
        authed = true;
        writeJsonLine(socket, { id, result: { ok: true } });
        return;
      }

      if (!authed) {
        writeJsonLine(socket, {
          id,
          error: { code: "unauthorized", message: "会话 MCP 未完成鉴权" },
        });
        socket.destroy();
        return;
      }

      if (method === "cancel") {
        const requestId = (msg.params as { requestId?: unknown } | null)?.requestId;
        if (typeof requestId === "number" || typeof requestId === "string")
          pending.get(requestId)?.abort();
        return;
      }
      if ((typeof id !== "number" && typeof id !== "string") || pending.has(id)) {
        socket.destroy();
        return;
      }
      const controller = new AbortController();
      pending.set(id, controller);
      void options
        .onRequest(method, msg.params, controller.signal)
        .then(
          (result) => {
            writeJsonLine(socket, { id, result });
          },
          (err: unknown) => {
            const code = err instanceof LocalIpcError ? err.code : "internal_error";
            const message = err instanceof Error ? err.message : String(err);
            writeJsonLine(socket, { id, error: { code, message } });
          },
        )
        .finally(() => pending.delete(id));
    };

    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) {
        socket.destroy();
        return;
      }
      let idx = buffer.indexOf("\n");
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          handleLine(line);
        }
        idx = buffer.indexOf("\n");
      }
    });
    socket.on("close", () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
      sockets.delete(socket);
    });
    socket.on("error", () => {
      sockets.delete(socket);
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpoint);
  });

  if (!isWin) {
    await chmod(endpoint, 0o600).catch(() => undefined);
  }

  let closed = false;
  return {
    endpoint,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      if (!isWin) {
        await unlink(endpoint).catch(() => undefined);
      }
    },
  };
}
