import { EventSourceParserStream } from "eventsource-parser/stream";
import type { ToolContext, CredentialStore } from "@nocturne/core";
import type { GoogleClient, GoogleLogin, Service } from "./google-login.js";

export type Data = Record<string, unknown>;
export function object(v: unknown): Data {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Data) : {};
}
type Context = Pick<ToolContext, "signal" | "sessionId" | "origin" | "askUser">;
const version = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "Nocturne", version: "1.0" },
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
};
async function decode(response: Response, id: number) {
  if (!response.headers.get("content-type")?.includes("text/event-stream"))
    return object(await response.json());
  const reader = response.body
    ?.pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream())
    .getReader();
  if (reader)
    try {
      for (;;) {
        const event = await reader.read();
        if (event.done) break;
        const message = object(JSON.parse(event.value.data));
        if (message.id === id) return message;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  throw new Error("连接失败");
}
function strings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((x) => typeof x === "string" && x.trim() !== "" && !/[\p{Cc}]/u.test(x)) &&
    new Set(value).size === value.length
  );
}
function form(value: unknown) {
  const request = object(value),
    p = object(request.params),
    schema = object(p.requestedSchema),
    fields = Object.entries(object(schema.properties));
  const [key, raw] = fields[0] ?? [],
    field = object(raw),
    labels = field.enumNames,
    values = field.enum;
  if (
    request.method !== "elicitation/create" ||
    p.mode !== "form" ||
    typeof p.message !== "string" ||
    !p.message.trim() ||
    schema.type !== "object" ||
    fields.length !== 1 ||
    !key ||
    field.type !== "string" ||
    !strings(labels) ||
    !strings(values) ||
    values.length !== labels.length ||
    labels.length < 2 ||
    labels.length > 6 ||
    labels.some((x) => x.length > 60) ||
    (schema.required !== undefined &&
      (!Array.isArray(schema.required) || schema.required.some((k) => k !== key)))
  )
    return;
  return {
    key,
    values,
    labels,
    message: p.message + (typeof field.title === "string" ? "\n\n" + field.title : ""),
  };
}
export class GoogleCallError extends Error {}
export function googleConnection(
  client: GoogleClient,
  login: GoogleLogin,
  service: Service,
  store: CredentialStore,
  sessionId: string,
) {
  let seq = 0;
  async function post(method: string, params: Data, signal: AbortSignal, required?: string) {
    const id = ++seq,
      body = JSON.stringify({ id, jsonrpc: "2.0", method, params });
    const send = async (refused?: string) => {
      const tokens = await login.tokens(service, store, refused);
      if (!tokens || (required && !tokens.scopes.includes(required)))
        throw new GoogleCallError("需要登录");
      const res = await (client.fetch ?? fetch)(service.url, {
        method: "POST",
        body,
        signal,
        redirect: "error",
        headers: {
          Authorization: "Bearer " + tokens.access,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": version,
          "Accept-Language": "zh-CN",
        },
      });
      return { res, access: tokens.access };
    };
    const { res: first, access } = await send();
    let res = first;
    if (res.status === 401) {
      await res.body?.cancel();
      res = (await send(access)).res;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new GoogleCallError("连接失败");
    }
    const packet = await decode(res, id);
    if (packet.id !== id || packet.error || !packet.result) throw new GoogleCallError("调用失败");
    return object(packet.result);
  }
  async function call(name: string, args: Data, ctx: Context) {
    const group = service.groups.find((g) => g.read.includes(name) || g.write.includes(name));
    if (!group) throw new GoogleCallError("调用失败");
    const params = { name, arguments: structuredClone(args), _meta: meta };
    const responses = new Map<string, Data>();
    let state: unknown;
    const send = (cancel = false) =>
      post(
        "tools/call",
        {
          ...params,
          ...(responses.size
            ? { requestState: state, inputResponses: Object.fromEntries(responses) }
            : {}),
        },
        cancel
          ? AbortSignal.timeout(3000)
          : AbortSignal.any([ctx.signal, AbortSignal.timeout(client.timeoutMs ?? 60000)]),
        group.scope,
      );
    for (;;) {
      const result = await send();
      if (result.resultType !== "input_required") return result;
      state = result.requestState;
      const entries = Object.entries(object(result.inputRequests));
      const forms = entries.map(([, request]) => form(request));
      const unsupported =
        typeof state !== "string" ||
        !state ||
        !entries.length ||
        entries.length > 4 ||
        forms.some((item) => !item);
      const interactive =
        !unsupported &&
        ctx.origin !== "schedule" &&
        ctx.sessionId === sessionId &&
        !ctx.signal.aborted;
      const reply =
        interactive && ctx.askUser
          ? await ctx
              .askUser({
                questions: forms
                  .filter((f) => f !== undefined)
                  .map((f) => ({
                    externalMarkdown: true,
                    header: service.name,
                    question: f.message,
                    options: f.labels.map((label) => ({ label })),
                    allowText: false,
                    allowAttachments: false,
                  })),
              })
              .catch(() => undefined)
          : undefined;
      let cancelled = false;
      for (const [index, [key]] of entries.entries()) {
        const f = forms[index],
          answer = reply?.kind === "answered" ? reply.answers[index] : undefined;
        const selected =
          answer && "selected" in answer && answer.selected.length === 1
            ? answer.selected[0]
            : undefined;
        const choice = f && selected ? f.values[f.labels.indexOf(selected)] : undefined;
        if (!choice || !f || ctx.signal.aborted) {
          cancelled = true;
          responses.set(key, { action: "cancel" });
        } else responses.set(key, { action: "accept", content: { [f.key]: choice } });
      }
      if (cancelled || unsupported) {
        if (entries.length) await send(true).catch(() => undefined);
        throw new GoogleCallError(unsupported ? "不支持的 Google 确认表单" : "调用已被中断");
      }
    }
  }
  return {
    call,
    list: async (signal: AbortSignal) => {
      const tools: Data[] = [];
      let cursor: unknown;
      do {
        const result = await post(
          "tools/list",
          { _meta: meta, ...(cursor ? { cursor } : {}) },
          signal,
        );
        if (!Array.isArray(result.tools)) throw new GoogleCallError("连接失败");
        tools.push(...result.tools.map(object));
        cursor = result.nextCursor;
      } while (cursor);
      return tools;
    },
  };
}
