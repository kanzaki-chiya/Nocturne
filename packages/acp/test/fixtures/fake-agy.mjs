import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

const [trace, ...flags] = process.argv.slice(2);
const recipe = flags.find((flag) => flag.startsWith("--recipe="))?.slice(9) ?? "antigravity";
const effort = {
  opencode: ["effort", "default", "low", "medium", "high", "xhigh", "default"],
  omp: ["thinking", "auto", "off", "auto", "low", "medium", "high", "xhigh"],
  pi: ["thought_level", "medium", "low", "medium", "high"],
  antigravity: ["thought_level", "medium", "low", "medium", "high", "xhigh"],
}[recipe];
const sessionId = "fixture-agy-session";
// --commands=a,b 覆盖 antigravity 报告的命令（ADR-0138 2026-12-22 修订 §3 的执行方式映射）
const commandFlag = flags.find((flag) => flag.startsWith("--commands="))?.slice(11);
const antigravityCommands =
  commandFlag === undefined
    ? [{ name: "compact", description: "Compact conversation" }]
    : commandFlag.split(",").map((name) => ({ name, description: `Fixture ${name}` }));
let forks = 0;
let requestId = 1000;
let turn = 0;
let cancelId;
let forms = false;
let steering;
let servers = [];
let cwd;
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
  selector(effort[0], "Thought Level", ...effort.slice(1)),
  ...(recipe === "pi"
    ? []
    : [
        selector(
          "mode",
          "Mode",
          ...(recipe === "opencode"
            ? ["build", "build", "plan"]
            : ["default", "default", "plan", "accept-edits"]),
        ),
      ]),
];
const record = (method, details = {}) =>
  appendFileSync(trace, `${JSON.stringify({ method, pid: process.pid, ...details })}\n`);
const send = (fields) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...fields })}\n`);
const reply = (id, result) => send({ id, result });
const update = (sessionUpdate, fields) =>
  send({ method: "session/update", params: { sessionId, update: { sessionUpdate, ...fields } } });
const chunk = (kind, text) => update(`agent_${kind}_chunk`, { content: { type: "text", text } });
function startup() {
  if (!flags.includes("--startup")) return;
  chunk("message", "After handshake");
  update("available_commands_update", {
    availableCommands: [{ name: "startup", description: "Start" }],
  });
  update("usage_update", { used: 9, size: 100 });
  update("session_info_update", { title: "Fixture title" });
  update("config_option_update", { configOptions });
}
const request = (method, params) =>
  new Promise((resolve) => {
    const id = String(requestId++);
    pending.set(id, resolve);
    send({ id, method, params });
  });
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
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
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
    if (name === undefined) return;
    const called = await call("tools.call", { name, arguments: args });
    return called.result?.isError === false ? "completed" : "failed";
  } finally {
    lines.close();
    socket.destroy();
  }
}

function completeSteering() {
  const active = steering;
  steering = undefined;
  for (const text of active.texts) chunk("message", text);
  reply(active.id, {
    stopReason: "end_turn",
    usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
  });
}

async function prompt(id, params) {
  const ordinal = ++turn;
  record("session/prompt", { prompt: params.prompt });
  if (flags.includes("--leader")) {
    const action = params.prompt.find((b) => b.text?.startsWith("do-"))?.text;
    const charter = { owns: "sample", handsOff: "other", doneWhen: "checked" };
    const local = "fake/fake-1";
    const call = async (name, args) =>
      record("fixture.result", { name, status: await invokeMcp(name, args) });
    if (servers.length) await invokeMcp();
    if (["do-init", "do-team", "do-reject"].includes(action)) {
      await call("ensemble_init", { title: "Board" });
      if (action === "do-team") {
        await call("ensemble_add_member", { name: "one", charter });
        await call("ensemble_add_member", { name: "two", charter, model: local });
      }
      if (action === "do-reject")
        await call("ensemble_add_member", { name: "reader", charter, preset: "explore" });
    } else if (action === "do-end") {
      await call("ensemble_end", {});
      await call("ensemble_read", {});
    } else if (action === "do-inherit") {
      await call("thread_start", { title: "Task", task: "Verify" });
    } else if (action === "do-thread" || action === "do-explore") {
      await call("thread_start", {
        title: "Task",
        task: "Verify",
        ...(action === "do-thread" ? { model: local } : { preset: "explore" }),
      });
    } else if (action === "do-hold") await new Promise((resolve) => setTimeout(resolve, 450));
    else if (["do-forward", "do-other", "do-unknown"].includes(action)) {
      const rawInput = {
        ServerName: action === "do-other" ? "other" : "nocturne",
        ToolName: action === "do-unknown" ? "ensemble_post" : "note_write",
        Arguments: { add: ["fixture"] },
      };
      const tool = {
        toolCallId: "forward-" + id,
        name: "call_mcp_tool",
        title: "MCP",
        kind: "other",
        rawInput,
        args: rawInput,
        status: "in_progress",
      };
      update("tool_call", tool);
      const choice = await ask(tool);
      if (choice.outcome.optionId === "allow") await call(rawInput.ToolName, rawInput.Arguments);
      update("tool_call_update", { ...tool, status: "completed" });
    }
    chunk("message", "OK");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (flags.includes("--resident")) {
    const body = params.prompt.map((block) => block.text).join(" ");
    if (body.includes("fixture-error")) throw new Error("fixture-error");
    chunk("message", "earlier");
    const tool = { toolCallId: `read-${id}`, title: "Fixture read", kind: "read" };
    update("tool_call", { ...tool, status: "in_progress" });
    if (body.includes("fixture-ask")) await ask(tool);
    if (body.includes("fixture-browser")) {
      await invokeMcp("mcp__desktop_browser__open", {});
      await invokeMcp("mcp__desktop_browser__read", { tabId: "first" });
    } else if (body.includes("fixture-post")) {
      if ((await invokeMcp("ensemble_post", { text: "fixture-reply" })) !== "completed")
        throw new Error("post failed");
    } else if (servers.length) await invokeMcp();
    if (body.includes("fixture-hold")) await new Promise((resolve) => setTimeout(resolve, 450));
    update("tool_call_update", { toolCallId: tool.toolCallId, status: "completed" });
    chunk("message", "final ");
    chunk("message", "answer");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  const text = params.prompt[0]?.text;
  if (recipe !== "antigravity") {
    if (text === "mcp") {
      const choice = await ask({
        toolCallId: "fixture-mcp",
        ...(recipe === "omp"
          ? { name: "bash", title: "$ mcp__nocturne_note_write --add hi" }
          : {
              name: "execute",
              title: "execute",
              rawInput: { code: "return tools.nocturne.note_write(...)" },
            }),
        kind: "other",
      });
      record("fixture.mcp-permission", { choice });
    }
    if (text === "approve") {
      const answer = await request("elicitation/create", {
        sessionId,
        mode: "form",
        message: "Plan",
        requestedSchema: {
          type: "object",
          required: ["choice"],
          properties: {
            choice: { type: "string", title: "Plan", enum: ["Approve and execute", "Refine plan"] },
          },
        },
      });
      if (answer?.content?.choice === "Approve and execute") {
        configOptions.find((item) => item.id === "mode").currentValue = "default";
        update("current_mode_update", { currentModeId: "default" });
        update("config_option_update", { configOptions });
      }
    }
    if (text === "unmapped") {
      update("current_mode_update", { currentModeId: "custom" });
      update("config_option_update", {
        configOptions: [selector("mode", "Mode", "custom", "custom")],
      });
    }
    if (text === "mode-only") update("current_mode_update", { currentModeId: "plan" });
    if (text === "config-only") update("config_option_update", { configOptions });
    if (text === "queue-first") {
      await new Promise((resolve) => setTimeout(resolve, 350));
      record("fixture.first-finished");
      if (recipe === "omp") {
        update("plan", {
          entries: [{ content: "Check paths", status: "completed", priority: "medium" }],
        });
      }
    }
    chunk("message", `Fixture response: ${text}`);
    reply(id, { stopReason: "end_turn" });
    return;
  }
  // B1/B4/B5: phase2-ab.log:126–131,248–255,275–281. Elicitation is
  // linked to a tool row, cancellation settles the prompt, and peers
  // without the form capability get an ordinary chat message.
  if (text?.startsWith("question-start")) {
    if (!forms) {
      chunk("message", "Red or Blue? 1. Red 2. Blue");
      reply(id, { stopReason: "end_turn" });
      return;
    }
    cancelId = id;
    const caseName = text.split(" ")[1];
    const form = async (suffix) => {
      const toolCallId = "fixture-question-" + suffix;
      update("tool_call", {
        toolCallId,
        title: "Run ask_question",
        kind: "other",
        status: "in_progress",
      });
      update("tool_call_update", { toolCallId, status: "pending" });
      const choice = {
        type: "string",
        title: "Red or Blue?",
        oneOf: [
          { const: "1", title: "Red" },
          { const: "2", title: "Blue" },
        ],
      };
      const properties =
        caseName === "unsupported"
          ? { nested: { type: "object" } }
          : caseName === "required"
            ? {
                amount: { type: "integer", title: "How many?", minimum: 3 },
                text: { type: "string", title: "Name?" },
              }
            : {
                q1: choice,
                q1_other: {
                  type: "string",
                  title: "Other",
                  description: "Optional free-form answer to: Red or Blue?",
                },
              };
      const pendingAnswer = request("elicitation/create", {
        sessionId,
        toolCallId,
        mode: "form",
        message: "The agent has a question.",
        requestedSchema: {
          type: "object",
          properties,
          ...(caseName === "required" ? { required: ["amount", "text"] } : {}),
        },
      });
      if (caseName === "exit") setTimeout(() => process.exit(1), 300);
      const answer = await pendingAnswer;
      record("fixture.elicitation", answer);
      update("tool_call_update", { toolCallId, title: "Run ask_question", status: "completed" });
      return answer;
    };
    const response = await Promise.all(
      caseName === "parallel" ? [form("a"), form("b")] : [form("a")],
    );
    if (cancelId !== id) return;
    cancelId = undefined;
    chunk("message", JSON.stringify(response));
    reply(id, { stopReason: "end_turn" });
    return;
  }
  // A1: phase2-ab.log:19–45. The first request settles early, updates keep
  // flowing, and the final request returns usage.
  if (text?.startsWith("steering-start")) {
    steering = { id, texts: [], waiting: false, timer: undefined };
    chunk("message", "before steer");
    if (text === "steering-start-permission") {
      steering.waiting = true;
      const choice = await ask({
        toolCallId: "steering-permission",
        title: "Fixture permission",
        kind: "other",
        status: "pending",
      });
      record("fixture.permission", { choice });
      if (!steering) return;
      steering.waiting = false;
    }
    steering.timer = setTimeout(completeSteering, 1500);
    return;
  }
  if (steering) {
    // A3: phase2-ab.log:95–105. Prompts sent before the permission reply fail.
    if (steering.waiting || text === "steer-reject")
      throw new Error("Can't add this prompt to session");
    clearTimeout(steering.timer);
    const previous = steering.id;
    steering.id = id;
    steering.texts.push(text);
    if (flags.includes("--steer-primary-error")) {
      send({ id: previous, error: { code: -32603, message: "Fixture original request failed" } });
    } else if (!flags.includes("--steer-stall") && !flags.includes("--steer-cancel")) {
      reply(previous, { stopReason: "end_turn" });
      steering.timer = setTimeout(completeSteering, 300);
    } else {
      steering.previous = previous;
    }
    return;
  }
  // "fs {ops:[...]}"：按 op 真实写文件，并以原生工具 diff 报告（只还原文件测试用）
  if (text?.startsWith("fs ")) {
    const { ops } = JSON.parse(text.slice(3));
    for (const [index, op] of ops.entries()) {
      const toolCallId = `fs-${process.pid}-${ordinal}-${index}`;
      if (op.kind === "execute") {
        update("tool_call", {
          toolCallId,
          title: "Run command",
          kind: "execute",
          status: "in_progress",
        });
        update("tool_call_update", { toolCallId, status: "completed" });
        continue;
      }
      const target = path.resolve(cwd, op.path);
      mkdirSync(path.dirname(target), { recursive: true });
      if (op.content === null) rmSync(target, { force: true });
      else writeFileSync(target, op.content);
      const acpPath = process.platform === "win32" ? `/${target.replaceAll("\\", "/")}` : target;
      update("tool_call", { toolCallId, title: "Edit", kind: "edit", status: "in_progress" });
      update("tool_call_update", {
        toolCallId,
        kind: "edit",
        status: "completed",
        content: [
          {
            type: "diff",
            path: acpPath,
            ...(op.oldText === undefined ? {} : { oldText: op.oldText }),
            newText: op.newText,
          },
        ],
      });
    }
    chunk("message", "Fixture fs done.");
    reply(id, { stopReason: "end_turn" });
    return;
  }
  if (text === "clear-commands") update("available_commands_update", { availableCommands: [] });
  if (text === "exit") process.exit(3);
  if (text === "cancel") {
    cancelId = id;
    chunk("thought", "Waiting to be cancelled");
    return;
  }
  update("session_info_update", { title: "Fixture title" });
  chunk("thought", "Inspect the fixture file.");
  const filename = path.join(cwd, "notes.txt");
  const acpPath = process.platform === "win32" ? `/${filename.replaceAll("\\", "/")}` : filename;
  const editInput = { Path: filename, Target: "old", Replacement: "new" };
  const edit = {
    toolCallId: `native-edit-${process.pid}-${ordinal}`,
    name: "edit_file",
    title: "File notes.txt",
    kind: "edit",
    status: "in_progress",
    rawInput: editInput,
    args: editInput,
    locations: [{ path: filename }],
  };
  update("tool_call", edit);
  if (text === "permission") {
    const choice = await ask(edit);
    record("fixture.permission", { choice });
  }
  update("tool_call_update", {
    ...edit,
    toolCallId: edit.toolCallId,
    status: "completed",
    title: `File ${acpPath}`,
    locations: [{ path: acpPath }],
    content: [{ type: "diff", path: acpPath, oldText: "old\n", newText: "new\n" }],
  });
  const steps = {
    steps: [
      { status: "done", title: "Inspect" },
      { status: "in_progress", title: "Verify" },
    ],
  };
  const todo = {
    toolCallId: `fixture-steps-${process.pid}-${ordinal}`,
    name: "update_steps",
    title: "Run update_steps",
    kind: "other",
    status: "in_progress",
    args: steps,
    rawInput: steps,
  };
  update("tool_call", todo);
  update("tool_call_update", { ...todo, status: "completed" });
  if (text === "mcp" && servers.length > 0) {
    const args = { add: ["Fixture note"] };
    const name = `mcp_${servers[0].name}_note_write`;
    const rawInput = { ...args, toolSummary: "Save fixture note" };
    const tool = {
      toolCallId: `host-note-${process.pid}-${ordinal}`,
      name,
      title: `Run ${name}`,
      kind: "other",
      status: "in_progress",
      rawInput,
      args: rawInput,
    };
    update("tool_call", tool);
    const choice = await ask(tool);
    record("fixture.mcp-permission", { choice });
    const status =
      choice.outcome.optionId === "allow" ? await invokeMcp("note_write", args) : "failed";
    update("tool_call_update", { ...tool, status });
  }
  chunk("message", "Fixture response.");
  update("usage_update", { used: 80, size: 1000 });
  reply(id, {
    stopReason: "end_turn",
    usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 10, thoughtTokens: 6 },
  });
}

record("fixture.start", {
  flags,
  ...(flags.includes("--check-env")
    ? {
        envMatches: process.env.GEMINI_API_KEY === "fixture-only-model-key",
        unrelatedAbsent: process.env.UNRELATED_FIXTURE_VAR === undefined,
      }
    : {}),
});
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
    cwd: params?.cwd,
    keys: Object.keys(params ?? {}),
    clientInfo: params?.clientInfo,
    mcpCount: params?.mcpServers?.length,
    configId: params?.configId,
    value: params?.value,
    sessionId: params?.sessionId,
  });
  switch (method) {
    case "initialize":
      forms = params.clientCapabilities?.elicitation?.form != null;
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: "agy-fixture", version: "1.5.18" },
        agentCapabilities:
          recipe === "pi"
            ? { loadSession: true }
            : flags.includes("--fork")
              ? { loadSession: true, sessionCapabilities: { resume: {}, fork: {}, close: {} } }
              : { sessionCapabilities: { resume: {} } },
      });
      break;
    case "session/new":
      cwd = params.cwd;
      servers = params.mcpServers;
      if (flags.includes("--startup")) chunk("message", "Before handshake");
      reply(id, { sessionId, configOptions });
      startup();
      if (recipe === "antigravity") {
        update("available_commands_update", { availableCommands: antigravityCommands });
      } else {
        setTimeout(
          () =>
            update("available_commands_update", {
              availableCommands: [{ name: recipe, description: "Fixture command" }],
            }),
          30,
        );
      }
      break;
    case "session/fork": {
      if (flags.includes("--fork-fails")) {
        send({ id, error: { code: -32603, message: "Fixture fork failed" } });
        break;
      }
      const forkedId = `fixture-agy-fork-${++forks}`;
      // 分叉出的会话也会推更新；连接器只该转发当前会话的
      send({
        method: "session/update",
        params: {
          sessionId: forkedId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "forked-only", description: "Forked" }],
          },
        },
      });
      reply(id, { sessionId: forkedId, configOptions });
      break;
    }
    case "session/close":
      if (flags.includes("--close-fails"))
        send({ id, error: { code: -32603, message: "Fixture close failed" } });
      else reply(id, {});
      break;
    case "session/load":
    case "session/resume":
      if (
        flags.includes("--resume-fork-fails") &&
        method === "session/resume" &&
        String(params.sessionId).startsWith("fixture-agy-fork-")
      ) {
        send({ id, error: { code: -32602, message: "Fixture fork not resumable" } });
      } else if (
        (params.sessionId !== sessionId &&
          !String(params.sessionId).startsWith("fixture-agy-fork-")) ||
        flags.includes("--fail-resume")
      ) {
        send({ id, error: { code: -32602, message: "Fixture session unavailable" } });
      } else {
        cwd = params.cwd;
        servers = params.mcpServers;
        // 模拟远端保留了第一项已接受的模型，但第二项档位被拒。
        if (flags.includes("--reject-effort")) configOptions[0].currentValue = "fixture-second";
        if (method === "session/load") {
          chunk("message", "Already persisted transcript");
          update("user_message_chunk", { content: { type: "text", text: "Replayed user turn" } });
        }
        reply(id, { configOptions });
        startup();
      }
      break;
    case "session/set_config_option":
      if (flags.includes("--reject-effort") && params.value === "high") {
        send({ id, error: { code: -32602, message: "Fixture rejected effort" } });
        break;
      }
      if (flags.includes("--reject-model") && params.value === "fixture-second") {
        send({ id, error: { code: -32602, message: "Fixture rejected model" } });
        break;
      }
      configOptions.find((option) => option.id === params.configId).currentValue = params.value;
      if (params.configId === "mode" && recipe === "omp")
        update("current_mode_update", { currentModeId: params.value });
      reply(id, { configOptions });
      update("config_option_update", { configOptions });
      break;
    case "session/cancel":
      // A2: phase2-ab.log:65–71. One notification cancels both requests;
      // only the first response carries usage.
      if (steering && !flags.includes("--steer-stall")) {
        clearTimeout(steering.timer);
        if (steering.previous !== undefined) {
          reply(steering.previous, {
            stopReason: "cancelled",
            usage: { inputTokens: 19, outputTokens: 1, totalTokens: 20 },
          });
        }
        reply(steering.id, { stopReason: "cancelled" });
        steering = undefined;
      }
      if (cancelId !== undefined) {
        reply(cancelId, { stopReason: "cancelled" });
        cancelId = undefined;
      }
      break;
    default:
      send({ id, error: { code: -32601, message: "Unknown fixture method" } });
  }
});
