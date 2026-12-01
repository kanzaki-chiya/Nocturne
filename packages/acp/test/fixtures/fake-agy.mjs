import { appendFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const [trace, ...flags] = process.argv.slice(2);
const sessionId = "fixture-agy-session";
let requestId = 1000;
let turn = 0;
let cancelId;
let servers = [];
const pending = new Map();
const selector = (id, name, currentValue, ...options) => ({
  id,
  name,
  currentValue,
  type: "select",
  options: options.map((value) => ({ value, name: value })),
});
const configOptions = [
  selector("model", "Model", "fixture-model", "fixture-model", "fixture-second"),
  selector("thought_level", "Thought Level", "medium", "low", "medium", "high", "xhigh"),
  selector("mode", "Mode", "default", "default", "plan", "accept-edits"),
];
const record = (method, details = {}) =>
  appendFileSync(trace, `${JSON.stringify({ method, pid: process.pid, ...details })}\n`);
const send = (fields) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`);
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, fields) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const chunk = (kind, text) => update(`agent_${kind}_chunk`, { content: { type: "text", text } });
const ask = (toolCall) =>
  new Promise((resolve) => {
    const id = requestId++;
    pending.set(id, resolve);
    send({
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "exact-allow", name: "Allow Once", kind: "allow_once" },
          { optionId: "exact-deny", name: "Reject Once", kind: "reject_once" },
        ],
      },
    });
  });

async function invokeMcp(name, args) {
  const env = Object.fromEntries(servers[0].env.map(({ name, value }) => [name, value]));
  const socket = createConnection(env.NOCTURNE_SESSION_MCP_ENDPOINT);
  const lines = createInterface({ input: socket });
  const iterator = lines[Symbol.asyncIterator]();
  let id = 0;
  const call = async (method, params) => {
    socket.write(`${JSON.stringify({ id: ++id, method, params })}\n`);
    return JSON.parse((await iterator.next()).value);
  };
  try {
    const auth = await call("auth", { token: env.NOCTURNE_SESSION_MCP_TOKEN });
    if (auth.error !== undefined) throw new Error("fixture MCP authentication failed");
    const listed = await call("tools.list");
    record("fixture.mcp-tools", { names: listed.result.tools.map((tool) => tool.name) });
    const called = await call("tools.call", { name, arguments: args });
    return called.result?.isError === false ? "completed" : "failed";
  } finally {
    lines.close();
    socket.destroy();
  }
}

async function prompt(id, params) {
  const ordinal = ++turn;
  record("session/prompt", { prompt: params.prompt });
  const text = params.prompt[0]?.text;
  if (text === "exit") process.exit(3);
  if (text === "cancel") {
    cancelId = id;
    chunk("thought", "Waiting to be cancelled");
    return;
  }
  update("session_info_update", { title: "Fixture title" });
  chunk("thought", "Inspect the fixture file.");
  const edit = {
    toolCallId: ordinal === 1 ? "native-edit" : `native-edit-${ordinal}`,
    name: "replace_file_content",
    title: "Editing fixture.txt",
    kind: "edit",
    status: "in_progress",
    rawInput: {},
  };
  update("tool_call", edit);
  if (text === "permission") {
    const choice = await ask(edit);
    record("fixture.permission", { choice });
  }
  update("tool_call_update", {
    toolCallId: edit.toolCallId,
    status: "completed",
    content: [{ type: "diff", path: "fixture.txt", oldText: "old\n", newText: "new\n" }],
  });
  const steps = {
    steps: [
      { status: "done", title: "Inspect" },
      { status: "in_progress", title: "Verify" },
    ],
  };
  update("tool_call", {
    toolCallId: `fixture-steps-${ordinal}`,
    name: "update_steps",
    title: "Updating steps",
    status: "in_progress",
    args: steps,
  });
  update("tool_call_update", { toolCallId: `fixture-steps-${ordinal}`, status: "completed" });
  if (text === "mcp" && servers.length > 0) {
    const args = { add: ["Fixture note"] };
    const tool = {
      toolCallId: "host-note",
      name: "mcp_nocturne_note_write",
      title: "Writing a note",
      status: "in_progress",
      rawInput: args,
    };
    update("tool_call", tool);
    const choice = await ask(tool);
    record("fixture.mcp-permission", { choice });
    const status =
      choice.outcome.optionId === "exact-allow" ? await invokeMcp("note_write", args) : "failed";
    update("tool_call_update", { toolCallId: tool.toolCallId, status });
  }
  chunk("message", "Fixture response.");
  update("usage_update", { used: 80, size: 1000 });
  reply(id, {
    stopReason: "end_turn",
    usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 10, thoughtTokens: 6 },
  });
}

record("fixture.start", { flags });
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) {
    pending.get(id)?.(result);
    pending.delete(id);
    return;
  }
  if (method === "session/prompt") {
    void prompt(id, params).catch((error) =>
      send({ id, error: { code: -32603, message: error.message } }),
    );
    return;
  }
  record(method, {
    keys: Object.keys(params ?? {}),
    clientInfo: params?.clientInfo,
    mcpCount: params?.mcpServers?.length,
    configId: params?.configId,
    value: params?.value,
  });
  switch (method) {
    case "initialize":
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: "agy-fixture", version: "1.5.18" },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      });
      break;
    case "session/new":
      servers = params.mcpServers;
      reply(id, { sessionId, configOptions });
      update("available_commands_update", {
        availableCommands: [{ name: "compact", description: "Compact conversation" }],
      });
      break;
    case "session/resume":
      if (params.sessionId !== sessionId || flags.includes("--fail-resume")) {
        send({ id, error: { code: -32602, message: "Fixture session unavailable" } });
      } else reply(id, { configOptions });
      break;
    case "session/set_config_option":
      configOptions.find((option) => option.id === params.configId).currentValue = params.value;
      reply(id, { configOptions });
      update("config_option_update", { configOptions });
      break;
    case "session/cancel":
      if (cancelId !== undefined) reply(cancelId, { stopReason: "cancelled" });
      break;
    default:
      send({ id, error: { code: -32601, message: "Unknown fixture method" } });
  }
});
