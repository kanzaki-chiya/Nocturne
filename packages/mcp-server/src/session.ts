/* eslint-disable @typescript-eslint/no-deprecated -- 原始 JSON Schema 由会话工具注册表提供 */
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

export async function runSessionMcpStdioServer(options: {
  endpoint: string;
  token: string;
  version: string;
}): Promise<void> {
  const socket = createConnection(options.endpoint);
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  let nextId = 0;
  const disconnected = new Error("Nocturne 会话 MCP 连接已关闭");
  const fail = () => {
    for (const request of pending.values()) request.reject(disconnected);
    pending.clear();
    socket.destroy();
  };
  socket.on("error", fail);
  socket.on("close", fail);
  lines.on("line", (line) => {
    try {
      const response = JSON.parse(line) as {
        id: number;
        result?: unknown;
        error?: { message: string };
      };
      const request = pending.get(response.id);
      if (request === undefined) return;
      pending.delete(response.id);
      if (response.error === undefined) request.resolve(response.result);
      else request.reject(new Error(response.error.message));
    } catch {
      fail();
    }
  });
  const call = <T>(method: string, params?: unknown, signal?: AbortSignal): Promise<T> => {
    if (socket.destroyed) return Promise.reject(disconnected);
    const id = ++nextId;
    const cancel = () => {
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (!socket.destroyed)
        socket.write(`${JSON.stringify({ method: "cancel", params: { requestId: id } })}\n`);
      request.reject(new Error("cancelled"));
    };
    return new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", cancel, { once: true });
      pending.set(id, {
        resolve: (value) => {
          resolve(value as T);
        },
        reject,
      });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    }).finally(() => signal?.removeEventListener("abort", cancel));
  };

  try {
    await call("auth", { token: options.token });
    const server = new Server(
      { name: "nocturne", version: options.version },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => call<{ tools: Tool[] }>("tools.list"));
    server.setRequestHandler(
      CallToolRequestSchema,
      async ({ params }, { signal }): Promise<CallToolResult> => {
        const result = await call<{
          modelContent: string;
          isError: boolean;
          images?: { type: "image"; mimeType: string; data: string }[];
        }>(
          "tools.call",
          {
            name: params.name,
            arguments: params.arguments,
          },
          signal,
        );
        return {
          content: [{ type: "text", text: result.modelContent }, ...(result.images ?? [])],
          isError: result.isError,
        };
      },
    );
    const transport = new StdioServerTransport();
    const { promise: closed, resolve } = Promise.withResolvers<undefined>();
    const finish = () => {
      resolve(undefined);
    };
    process.stdin.once("end", finish);
    process.stdin.once("close", finish);
    socket.once("close", finish);
    server.onclose = finish;
    try {
      await server.connect(transport);
      if (process.stdin.readableEnded || socket.destroyed) finish();
      await closed;
    } finally {
      process.stdin.off("end", finish);
      process.stdin.off("close", finish);
      socket.off("close", finish);
      await server.close();
    }
  } finally {
    lines.close();
    fail();
  }
}
