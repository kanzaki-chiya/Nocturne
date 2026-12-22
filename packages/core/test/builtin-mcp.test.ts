import { expect, it, vi } from "vitest";
import {
  createRulePolicy,
  createPolicyGate,
  type GateTurnContext,
} from "../src/permission/index.js";
import { PERMISSION_PRESET_NAMES, type PermissionRequestedPayload } from "../src/protocol/index.js";
const write = { kind: "mcp", target: "trusted/write", builtinAccess: "write" } as const;
const read = { kind: "mcp", target: "trusted/read", builtinAccess: "read" } as const;
const base = { workspaceRoot: process.cwd(), caseSensitive: true };
it.each(PERMISSION_PRESET_NAMES)("内置主体 %s 读默认放行，写只由用户批准", (preset) => {
  for (const override of [false, true]) {
    const policy = createRulePolicy({
      ...base,
      preset,
      ...(override
        ? {
            autoApproveAsk: true,
            rules: [
              {
                origin: "user" as const,
                rule: { kind: "mcp" as const, pattern: "*", action: "allow" as const },
              },
            ],
            grants: { session: [{ ...write, createdAt: new Date().toISOString() }] },
          }
        : {}),
    });
    expect(policy.evaluate([read]).decision.action).toBe("allow");
    expect(policy.evaluate([write])).toMatchObject({ decision: { action: "ask" }, userOnly: true });
  }
});
it("内置主体遵守用户拒绝和询问", () => {
  for (const action of ["deny", "ask"] as const) {
    const policy = createRulePolicy({
      ...base,
      preset: "bypass",
      rules: [{ origin: "user", rule: { kind: "mcp", pattern: "*", action } }],
    });
    for (const subject of [read, write])
      expect(policy.evaluate([subject]).decision.action).toBe(action);
  }
});
it("非交互拒绝，嵌套调用不能记住，伪造回复不结算", async () => {
  const policy = createRulePolicy({ ...base, preset: "bypass", autoApproveAsk: true });
  const signal = new AbortController().signal;
  expect((await createPolicyGate(policy).check([write], "call", signal)).decision.action).toBe(
    "deny",
  );
  const requests: PermissionRequestedPayload[] = [];
  const turn: GateTurnContext = {
    turnId: "t",
    parentCallId: "outer",
    toolName: "inner",
    events: {
      async emit(type, payload) {
        if (type === "permission.requested") requests.push(payload as PermissionRequestedPayload);
      },
      emitEphemeral: vi.fn(),
    },
  };
  const gate = createPolicyGate(policy, { interactive: true });
  const pending = gate.check([write], "inner", signal, turn);
  await vi.waitFor(() => expect(requests.length).toBe(1));
  const q = requests[0];
  if (!q) throw Error("missing request");
  expect(q.options).toEqual(["allow_once", "deny", "deny_stop"]);
  for (const remember of ["session", "project", "always", "pattern"] as const)
    expect(await gate.respondDetailed?.(q.requestId, { decision: "allow", remember })).toBe(
      "invalid_reply",
    );
  await gate.respond?.(q.requestId, { decision: "allow" });
  expect((await pending).decision.action).toBe("allow");
});
