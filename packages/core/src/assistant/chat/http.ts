import { ChatError } from "./types.js";

type Json = Record<string, unknown>;

export const record = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
export const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(record) : []);

/** 平台 id 超过安全整数时保留原文，避免丢精度后误判重复 */
export function parseJson(source: string): unknown {
  const reviver = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)
      ? (context?.source ?? value)
      : value;
  return JSON.parse(source, reviver);
}

/** 连接建立之前就失败的错误码：请求确定没有发出 */
const NOT_SENT =
  /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT|CERT_.+|ERR_TLS_.+|DEPTH_ZERO_.+|SELF_SIGNED_.+|UNABLE_TO_.+)$/;

function networkError(error: unknown): ChatError {
  if (error instanceof ChatError) return error;
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === "string" && NOT_SENT.test(code)) return new ChatError("offline", code);
    // 代理拒绝建立隧道，请求没有离开本机
    if (/when HTTP Tunneling/i.test(cause.message)) return new ChatError("offline", "proxy");
    if (cause instanceof AggregateError) {
      const inner = cause.errors.map(networkError);
      if (inner[0] && inner.every((e) => e.kind === "offline")) return inner[0];
    }
  }
  return new ChatError("unknown", "network");
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | undefined;
  headers?: Record<string, string> | undefined;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
}

export interface ChatResponse {
  status: number;
  body: Json;
  /** 平台时钟，精确到秒；没有 Date 响应头时用本机时间 */
  at: number;
}

const MAX_JSON_BYTES = 4 * 1024 * 1024;

async function readLimited(response: Response, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => new ChatError("rejected", "too_large");
  if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body)
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      // 退出循环会取消响应流
      if (size > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
  return Buffer.concat(chunks, size);
}

export type ChatHttp = ReturnType<typeof createChatHttp>;

/**
 * 只连平台自己的域名：每个请求、跳转和平台返回的地址都要过 `trusted`。
 * `testHosts` 只能从代码参数传入。
 */
export function createChatHttp(domains: readonly string[], testHosts: readonly string[] = []) {
  function trusted(address: string): URL {
    const url = URL.canParse(address) ? new URL(address) : undefined;
    const host = url?.hostname.toLowerCase();
    if (
      url &&
      host &&
      (testHosts.includes(url.host) ||
        ((url.protocol === "https:" || url.protocol === "wss:") &&
          url.port === "" &&
          url.username === "" &&
          url.password === "" &&
          domains.some((domain) => host === domain || host.endsWith(`.${domain}`))))
    )
      return url;
    throw new ChatError("rejected", "untrusted_host");
  }

  async function exchange<T>(
    address: string,
    options: RequestOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const url = trusted(address);
    const timeout = AbortSignal.timeout(options.timeoutMs);
    const { signal } = options;
    try {
      const response = await fetch(url, {
        method: options.method ?? "GET",
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: options.headers ?? {},
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      return await read(response);
    } catch (error) {
      if (signal?.aborted) throw new ChatError("unknown", "aborted");
      if (timeout.aborted) throw new ChatError("unknown", "timeout");
      throw networkError(error);
    }
  }

  return {
    trusted,
    json: (address: string, options: RequestOptions): Promise<ChatResponse> =>
      exchange(address, options, async (response) => {
        if (response.status >= 300 && response.status < 400)
          throw new ChatError("rejected", "redirect");
        const source = Buffer.from(await readLimited(response, MAX_JSON_BYTES)).toString("utf8");
        let body: unknown;
        try {
          body = parseJson(source);
        } catch {
          body = undefined;
        }
        const at = Date.parse(response.headers.get("date") ?? "");
        return {
          status: response.status,
          body: record(body),
          at: Number.isNaN(at) ? Date.now() : at,
        };
      }),
    async download(
      address: string,
      maxBytes: number,
      options: Pick<RequestOptions, "headers" | "signal" | "timeoutMs">,
    ): Promise<Uint8Array> {
      let next = address;
      for (let hop = 0; hop < 4; hop++) {
        const result = await exchange(next, options, async (response) => {
          const location = response.headers.get("location");
          if (response.status >= 300 && response.status < 400 && location) {
            await response.body?.cancel();
            return new URL(location, next).href;
          }
          if (!response.ok) throw new ChatError("rejected", response.status);
          return readLimited(response, maxBytes);
        });
        if (typeof result !== "string") return result;
        next = result;
      }
      throw new ChatError("rejected", "redirect");
    },
  };
}
