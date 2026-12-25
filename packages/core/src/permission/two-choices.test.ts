/** ADR-0147 修订（2026-12-25）第 2 节：助理的确认只有「允许」「拒绝」，部分允许管到本轮结束。 */
import { describe, expect, it, vi } from "vitest";

import type {
  AnnotatedRule,
  Grant,
  PermissionPresetName,
  PermissionReply,
  PermissionRequestedPayload,
  PermissionSubject,
} from "../protocol/index.js";
import { createPolicyGate, createRulePolicy } from "./index.js";
import type { GateHookContext, GateTurnContext } from "./types.js";

const base = { workspaceRoot: "C:/ws", caseSensitive: false, nocturneHome: "C:/home" };
const network = (target = "example.com"): PermissionSubject => ({ kind: "network", target });
const app = (target = "excel.exe"): PermissionSubject => ({ kind: "app", target });
const site = (target = "example.com"): PermissionSubject => ({ kind: "site", target });
const mcp = (target = "docs/search", readOnly = true): PermissionSubject => ({
  kind: "mcp",
  target,
  ...(readOnly ? { readOnly } : {}),
});
const shell = (target = "echo hi"): PermissionSubject => ({ kind: "shell", target, shell: "bash" });

function setup(
  options: {
    preset?: PermissionPresetName;
    rules?: AnnotatedRule[];
    twoChoices?: boolean;
    watchAssistantInput?: ((withdraw: () => void) => () => void) | undefined;
  } = {},
) {
  const requests: PermissionRequestedPayload[] = [];
  const grants: Grant[] = [];
  const project = vi.fn(async () => undefined);
  const save = vi.fn(async () => undefined);
  const gate = createPolicyGate(
    createRulePolicy({
      ...base,
      preset: options.preset ?? "default",
      rules: options.rules ?? [],
      grants: { session: grants },
    }),
    {
      interactive: true,
      caseSensitive: false,
      twoChoices: options.twoChoices ?? true,
      ...(options.watchAssistantInput !== undefined
        ? { watchAssistantInput: options.watchAssistantInput }
        : {}),
      grants: { session: grants, project: { add: project } },
      saveAppPermissions: save,
    },
  );
  const turn = (turnId: string): GateTurnContext => ({
    turnId,
    events: {
      emit: async (type, payload) => {
        if (type === "permission.requested") requests.push(payload as PermissionRequestedPayload);
      },
      emitEphemeral: vi.fn(),
    },
  });
  let calls = 0;
  const check = (subjects: PermissionSubject[], turnId = "t1", hook?: GateHookContext) =>
    gate.check(subjects, `c${++calls}`, new AbortController().signal, turn(turnId), hook);
  const respond = (requestId: string, reply: PermissionReply) =>
    gate.respondDetailed?.(requestId, reply);
  /** 这次调用会弹出确认；回答后返回请求 */
  async function asked(
    subjects: PermissionSubject[],
    turnId = "t1",
    reply: PermissionReply = { decision: "allow" },
    hook?: GateHookContext,
  ) {
    const before = requests.length;
    const checking = check(subjects, turnId, hook);
    await vi.waitFor(() => expect(requests).toHaveLength(before + 1));
    const request = requests.at(-1);
    if (!request) throw new Error("没有确认");
    expect(await respond(request.requestId, reply)).toBe("ok");
    expect((await checking).decision.action).toBe(reply.decision);
    return request;
  }
  /** 这次调用不再询问 */
  async function silent(subjects: PermissionSubject[], turnId = "t1") {
    const before = requests.length;
    const outcome = await check(subjects, turnId);
    expect(outcome.decision.action).toBe("allow");
    expect(requests).toHaveLength(before);
  }
  return { gate, grants, project, save, requests, check, respond, asked, silent };
}

const kinds: [string, PermissionSubject][] = [
  ["命令", shell()],
  ["高风险命令", shell("rm -rf /")],
  ["工作目录外编辑", { kind: "edit", target: "D:/x.txt", resolved: "D:/x.txt", where: "outside" }],
  ["网络", network()],
  ["只读 MCP", mcp()],
  ["可写 MCP", mcp("docs/write", false)],
  ["内置写操作", { ...mcp("docs/write", false), builtinAccess: "write" }],
  ["软件", app()],
  ["无法识别的软件", { ...app("PID 99"), appUnresolved: true }],
  ["网站", site()],
  ["会话", { kind: "session", target: "start:x", ownDispatch: true }],
  ["更高权限的会话", { kind: "session", target: "send:x", ownDispatch: true, elevated: true }],
  ["定时任务", { kind: "schedule", target: "create:x" }],
  ["记忆", { kind: "memory", target: "write:assistant:x" }],
  ["助理设置", { kind: "assistant", target: "update" }],
];
const others: PermissionReply[] = [
  { decision: "allow", remember: "session" },
  { decision: "allow", remember: "project" },
  { decision: "allow", remember: "always" },
  { decision: "allow", remember: "pattern", pattern: "echo *" },
  { decision: "deny", stop: true },
];

describe("只有两个选项", () => {
  it.each(kinds)("%s", async (_, subject) => {
    const s = setup();
    const checking = s.check([subject]);
    await vi.waitFor(() => expect(s.requests).toHaveLength(1));
    const request = s.requests[0];
    if (!request) throw new Error("没有确认");
    expect(request.options).toEqual(["allow_once", "deny"]);
    expect(request.ruleSuggestion).toBeUndefined();
    for (const reply of others)
      expect(await s.respond(request.requestId, reply)).toBe("invalid_reply");
    expect(await s.respond(request.requestId, { decision: "allow" })).toBe("ok");
    expect((await checking).decision.action).toBe("allow");
    expect(s.grants).toEqual([]);
    expect(s.project).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
  });
});

const lasting: [string, PermissionSubject, PermissionSubject][] = [
  ["网络按主机", network(), network("other.example")],
  ["只读 MCP 按工具", mcp(), mcp("docs/list")],
  ["软件按程序", app(), app("notepad.exe")],
  ["网站按主机", site(), site("other.example")],
];

describe("管到这一轮结束的允许", () => {
  it.each(lasting)("%s：同一轮不再问，换一个会问，下一轮会问", async (_, first, second) => {
    const s = setup();
    await s.asked([first]);
    await s.silent([first]);
    await s.asked([second]);
    await s.silent([first]);
    await s.asked([first], "t2");
    // 前一轮的允许不会因为再次询问而恢复
    await s.asked([second], "t2");
    expect(s.grants).toEqual([]);
    expect(s.project).not.toHaveBeenCalled();
    expect(s.save).not.toHaveBeenCalled();
  });

  it.each([
    ["命令", shell()],
    ["可写 MCP", mcp("docs/write", false)],
  ] as [string, PermissionSubject][])("%s 每次都问", async (_, subject) => {
    const s = setup();
    await s.asked([subject]);
    await s.asked([subject]);
  });

  it("无法识别的软件不按目标匹配，每次都问", async () => {
    const s = setup();
    const unknown: PermissionSubject = { ...app("PID 99"), appUnresolved: true };
    await s.asked([unknown]);
    await s.asked([unknown]);
  });

  it("混有其他主体的请求只算一次", async () => {
    const s = setup();
    await s.asked([network(), shell()]);
    await s.asked([network()]);
    await s.silent([network()]);
    await s.asked([app(), shell()]);
    await s.asked([app()]);
    // 都能管到本轮结束的主体一起问，各自记住
    await s.asked([network("a.example"), mcp()], "t2");
    await s.silent([network("a.example")], "t2");
    await s.silent([mcp()], "t2");
  });

  it("拒绝不留下允许", async () => {
    const s = setup();
    await s.asked([network()], "t1", { decision: "deny" });
    await s.asked([network()]);
  });

  it("等待中被停止时不留下允许", async () => {
    const s = setup();
    const stop = new AbortController();
    const checking = s.gate.check([network()], "x", stop.signal, {
      turnId: "t1",
      events: { emit: async () => undefined, emitEphemeral: () => undefined },
    });
    await Promise.resolve();
    stop.abort();
    expect((await checking).cancelled).toBe(true);
    await s.asked([network()]);
  });

  it("拒绝规则和 Hook 强制询问优先", async () => {
    const denied: AnnotatedRule[] = [];
    const s = setup({ rules: denied });
    await s.asked([network()]);
    await s.asked([network()], "t1", { decision: "allow" }, { forceAsk: true });
    const strict = setup({
      rules: [{ origin: "user", rule: { kind: "network", pattern: "*", action: "deny" } }],
    });
    expect((await strict.check([network()])).decision.action).toBe("deny");
    expect(
      createRulePolicy({
        ...base,
        rules: [{ origin: "user", rule: { kind: "network", pattern: "*", action: "deny" } }],
      }).evaluate([network()], {
        turnGrants: [{ kind: "network", target: "example.com", createdAt: "" }],
      }).decision.action,
    ).toBe("deny");
  });

  it("用户拒绝的网站不会被本轮的允许放行", async () => {
    const rules: AnnotatedRule[] = [
      { origin: "user", rule: { kind: "site", pattern: "example.com", action: "deny" } },
    ];
    const strict = setup({ rules });
    await strict.asked([site("other.example")]);
    expect((await strict.check([site()])).decision.action).toBe("deny");
    const turnGrants: Grant[] = [{ kind: "site", target: "example.com", createdAt: "" }];
    const decide = (user: AnnotatedRule[]) =>
      createRulePolicy({ ...base, rules: user }).evaluate([site()], { turnGrants }).decision.action;
    expect(decide([])).toBe("allow");
    expect(decide(rules)).toBe("deny");
  });
});

it("发消息同时收回同一时间等待的多张确认卡片", async () => {
  const withdraws = new Set<() => void>();
  const s = setup({
    watchAssistantInput: (withdraw) => {
      withdraws.add(withdraw);
      return () => withdraws.delete(withdraw);
    },
  });
  const first = s.check([shell("echo a")]);
  const second = s.check([network()]);
  await vi.waitFor(() => expect(s.requests).toHaveLength(2));
  expect(withdraws.size).toBe(2);
  for (const withdraw of withdraws) withdraw();
  await expect(first).resolves.toMatchObject({
    cancelled: true,
    decision: {
      action: "deny",
      source: "cancelled",
      reason: "用户没有确认，发来了新消息。操作没有执行，仍然需要时可以重新请求确认。",
    },
  });
  await expect(second).resolves.toMatchObject({
    cancelled: true,
    decision: {
      action: "deny",
      source: "cancelled",
      reason: "用户没有确认，发来了新消息。操作没有执行，仍然需要时可以重新请求确认。",
    },
  });
  for (const request of s.requests)
    expect(await s.respond(request.requestId, { decision: "allow" })).toBe("unknown_request");
  expect(s.grants).toEqual([]);
});

it("其他会话不受影响：允许一次不会管到本轮结束，也没有本轮允许", async () => {
  const s = setup({ twoChoices: false });
  const request = await s.asked([network()]);
  expect(request.options).toEqual([
    "allow_once",
    "allow_session",
    "allow_project",
    "deny",
    "deny_stop",
  ]);
  await s.asked([network()]);
});

it("其他会话的网站确认仍是本会话允许、始终允许、拒绝", async () => {
  const s = setup({ twoChoices: false });
  const checking = s.check([site()]);
  await vi.waitFor(() => expect(s.requests).toHaveLength(1));
  const request = s.requests[0];
  if (!request) throw new Error("没有确认");
  expect(request.options).toEqual(["allow_session", "allow_always", "deny"]);
  expect(await s.respond(request.requestId, { decision: "allow" })).toBe("invalid_reply");
  expect(await s.respond(request.requestId, { decision: "allow", remember: "session" })).toBe("ok");
  expect((await checking).decision.action).toBe("allow");
  expect(s.grants).toMatchObject([{ kind: "site", target: "example.com" }]);
});
