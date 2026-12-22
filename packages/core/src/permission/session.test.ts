import { describe, expect, it, vi } from "vitest";
import type {
  AnnotatedRule,
  Grant,
  PermissionPresetName,
  PermissionRequestedPayload,
  PermissionSubject,
} from "../protocol/index.js";
import { decodeDurableEvent } from "../protocol/schema.js";
import { createPolicyGate } from "./gate.js";
import { grantFromSubject, grantKey, matchGrant } from "./grants.js";
import { createRulePolicy, type RulePolicyOptions } from "./policy.js";
import type { GateTurnContext, PolicyGateOptions } from "./index.js";

const context = { workspaceRoot: "C:/workspace", caseSensitive: false };
const actions = ["read", "start", "send", "interrupt", "answer", "approve"] as const;
const matrix = [
  ["read-only", ["allow", "deny", "deny", "deny", "deny", "deny"]],
  ["default", ["allow", "ask", "ask", "ask", "ask", "ask"]],
  ["auto-edit", ["allow", "ask", "ask", "ask", "ask", "ask"]],
  ["guarded", ["allow", "ask", "ask", "ask", "ask", "ask"]],
  ["smart", ["allow", "ask", "ask", "ask", "ask", "ask"]],
  ["bypass", ["allow", "allow", "allow", "allow", "allow", "allow"]],
] as const;
const subject = (
  action: (typeof actions)[number] = "send",
  facts: Partial<PermissionSubject> = {},
): PermissionSubject => ({
  kind: "session",
  target: `${action}:Target-A`,
  ownDispatch: true,
  ...(action === "approve" ? { replyClass: "deny" as const } : {}),
  ...facts,
});
const allowRule: AnnotatedRule = {
  origin: "cli",
  rule: { kind: "session", pattern: "*", action: "allow" },
};

function setup(
  preset: PermissionPresetName = "smart",
  policyOptions: Partial<RulePolicyOptions> = {},
  gateOptions: PolicyGateOptions = {},
) {
  const requests: PermissionRequestedPayload[] = [];
  const events: string[] = [];
  const grants: Grant[] = [];
  const reviewer = { review: vi.fn(async () => ({ verdict: "allow" as const, reason: "review" })) };
  const policy = createRulePolicy({
    ...context,
    preset,
    grants: { session: grants },
    ...policyOptions,
  });
  const gate = createPolicyGate(policy, {
    ...context,
    interactive: true,
    preset: () => preset,
    reviewer: () => reviewer,
    grants: { session: grants },
    ...gateOptions,
  });
  const turn: GateTurnContext = {
    turnId: "turn",
    events: {
      emit: async (type, payload) => {
        events.push(type);
        if (type === "permission.requested") requests.push(payload as PermissionRequestedPayload);
      },
      emitEphemeral: vi.fn(),
    },
  };
  return {
    gate,
    warnings: turn.events.emitEphemeral,
    policy,
    reviewer,
    requests,
    events,
    grants,
    check: (subjects: PermissionSubject[]) =>
      gate.check(subjects, `call-${events.length}`, new AbortController().signal, turn),
    request: async (count = 1) => {
      await vi.waitFor(() => expect(requests).toHaveLength(count));
      const request = requests.at(-1);
      if (request === undefined) throw new Error("missing permission request");
      return request;
    },
  };
}

describe("ADR-0136 §4 session preset matrix", () => {
  for (const [preset, expected] of matrix) {
    it.each(actions.map((action, index) => ({ action, expected: expected[index] })))(
      `${preset} $action → $expected`,
      ({ action, expected }) => {
        const result = createRulePolicy({ ...context, preset }).evaluate([subject(action)]);
        expect(result.decision.action).toBe(expected);
        expect(result.userOnly).not.toBe(true);
      },
    );
    for (const action of actions) {
      it(`${preset} elevated ${action} → ${preset === "read-only" ? "deny" : "ask/userOnly"}`, () => {
        const result = createRulePolicy({ ...context, preset }).evaluate([
          subject(action, { elevated: true }),
        ]);
        expect(result.decision.action).toBe(preset === "read-only" ? "deny" : "ask");
        if (preset !== "read-only") expect(result.userOnly).toBe(true);
      });
    }
  }

  it("smart ordinary session operation is reviewed", async () => {
    const s = setup();
    expect((await s.check([subject()])).decision.source).toBe("reviewer");
    expect(s.reviewer.review).toHaveBeenCalledOnce();
    expect(s.requests).toHaveLength(0);
  });

  it("elevated facts survive schema, evaluation, lexical checks and requested event; no reviewer or Hook approval", async () => {
    const input = subject("approve", {
      elevated: true,
      replyClass: "deny",
      detail: "title\ncwd\nprompt",
    });
    const event = decodeDurableEvent(
      JSON.stringify({
        type: "permission.requested",
        sessionId: "caller",
        seq: 1,
        time: "now",
        payload: {
          requestId: "request",
          callId: "call",
          subjects: [input],
          reason: "ask",
          options: ["deny"],
        },
      }),
    );
    if (event.type !== "permission.requested") throw new Error("wrong event type");
    const parsed = event.payload.subjects[0];
    if (parsed === undefined) throw new Error("missing subject");
    expect(parsed).toEqual(input);
    const hooks = { run: vi.fn(async () => ({ action: "allow" as const })) };
    const s = setup("smart", { rules: [allowRule], autoApproveAsk: true }, { hooks });
    expect(s.policy.evaluate([parsed]).subjects).toEqual([input]);
    expect(s.gate.checkLexical(input)).toBe("ask");
    const check = s.check([parsed]);
    const request = await s.request();
    expect(request.subjects).toEqual([input]);
    expect(request.options).toEqual(["allow_once", "deny", "deny_stop"]);
    expect(s.reviewer.review).not.toHaveBeenCalled();
    expect(hooks.run).toHaveBeenCalledOnce();
    expect(await s.gate.respondDetailed?.(request.requestId, { decision: "allow" })).toBe("ok");
    expect((await check).decision.source).toBe("user");
    expect(s.grants).toHaveLength(0);
  });

  it.each(["session", "project"] as const)(
    "elevated ignores previous %s Grant and --yes",
    (scope) => {
      const input = subject("send", { elevated: true });
      const policy = createRulePolicy({
        ...context,
        preset: "smart",
        rules: [allowRule],
        autoApproveAsk: true,
        grants: { [scope]: [grantFromSubject(input, false)] },
      });
      expect(policy.evaluate([input])).toMatchObject({
        decision: { action: "ask" },
        userOnly: true,
      });
    },
  );

  it("elevated preserves explicit deny", () => {
    const policy = createRulePolicy({
      ...context,
      preset: "smart",
      rules: [{ origin: "user", rule: { kind: "session", pattern: "send:*", action: "deny" } }],
    });
    expect(policy.evaluate([subject("send", { elevated: true })]).decision.action).toBe("deny");
  });

  it.each(["default", "auto-edit", "guarded", "smart", "bypass"] as const)(
    "%s noninteractive elevated ask is denied without request or review",
    async (preset) => {
      const s = setup(preset, {}, { interactive: false });
      expect((await s.check([subject("send", { elevated: true })])).decision).toMatchObject({
        action: "deny",
        source: "non_interactive",
      });
      expect(s.requests).toHaveLength(0);
      expect(s.reviewer.review).not.toHaveBeenCalled();
    },
  );

  it("ordinary noninteractive ask is denied when no reviewer is configured", async () => {
    const s = setup("default", {}, { interactive: false });
    expect((await s.check([subject()])).decision.source).toBe("non_interactive");
  });

  it("any elevated subject prevents review of mixed calls", async () => {
    const s = setup();
    const check = s.check([subject(), subject("interrupt", { elevated: true })]);
    const request = await s.request();
    expect(s.reviewer.review).not.toHaveBeenCalled();
    await s.gate.respond?.(request.requestId, { decision: "deny" });
    await check;
  });

  it.each([false, true])(
    "mixed unresolved app and elevated session remains once-only (appFirst=%s)",
    async (appFirst) => {
      const s = setup("default");
      const app: PermissionSubject = { kind: "app", target: "unknown.exe", appUnresolved: true };
      const elevated = subject("send", { elevated: true });
      const check = s.check(appFirst ? [app, elevated] : [elevated, app]);
      const request = await s.request();
      expect(request.options).toEqual(["allow_once", "deny", "deny_stop"]);
      expect(
        await s.gate.respondDetailed?.(request.requestId, {
          decision: "allow",
          remember: "session",
        }),
      ).toBe("invalid_reply");
      expect(s.gate.hasPending?.(request.requestId)).toBe(true);
      expect(s.grants).toEqual([]);
      expect(await s.gate.respondDetailed?.(request.requestId, { decision: "allow" })).toBe("ok");
      expect((await check).decision).toMatchObject({ action: "allow", source: "user" });
      expect(s.grants).toEqual([]);
    },
  );

  it("unresolved app alone keeps session-only options and writes only its session Grant", async () => {
    const s = setup("default");
    const app: PermissionSubject = { kind: "app", target: "unknown.exe", appUnresolved: true };
    const check = s.check([app]);
    const request = await s.request();
    expect(request.options).toEqual(["allow_session", "deny"]);
    expect(
      await s.gate.respondDetailed?.(request.requestId, {
        decision: "allow",
        remember: "session",
      }),
    ).toBe("ok");
    expect((await check).decision.action).toBe("allow");
    expect(s.grants).toEqual([expect.objectContaining({ kind: "app", target: "unknown.exe" })]);
  });

  it("target authorization key preserves action, case, separators and detail independence", () => {
    const input = subject("start", { target: "start:C:\\Workspace\\A/../B", detail: "original" });
    const grant = grantFromSubject(input, false, "now");
    expect(grantKey(input, false)).toBe("start:C:\\Workspace\\A/../B");
    expect(grant.target).toBe(input.target);
    expect(matchGrant([grant], { ...input, detail: "changed" }, false)).toBe(grant);
    for (const target of [
      "start:c:\\Workspace\\A/../B",
      "start:C:/Workspace/B",
      "send:C:\\Workspace\\A/../B",
    ]) {
      expect(matchGrant([grant], { ...input, target }, false)).toBeUndefined();
    }
  });

  it("session Grant authorizes only the same action and target; project Grant is ignored", () => {
    const input = subject();
    const grant = grantFromSubject(input, false);
    const policy = createRulePolicy({ ...context, grants: { session: [grant] } });
    expect(policy.evaluate([input]).decision).toMatchObject({ action: "allow", source: "grant" });
    expect(policy.evaluate([subject("interrupt")]).decision.action).toBe("ask");
    expect(policy.evaluate([subject("send", { target: "send:Target-B" })]).decision.action).toBe(
      "ask",
    );
    expect(
      createRulePolicy({ ...context, grants: { project: [grant] } }).evaluate([input]).decision
        .action,
    ).toBe("ask");
  });

  it.each([false, true])(
    "session confirmation excludes persistent grants (elevated=%s)",
    async (elevated) => {
      const project = { add: vi.fn(async (_grant: Grant) => undefined) };
      const s = setup("default", {}, { grants: { session: [], project } });
      const check = s.check([subject("send", { elevated })]);
      const request = await s.request();
      expect(request.options).toEqual(
        elevated
          ? ["allow_once", "deny", "deny_stop"]
          : ["allow_once", "allow_session", "deny", "deny_stop"],
      );
      if (elevated) {
        expect(
          await s.gate.respondDetailed?.(request.requestId, {
            decision: "allow",
            remember: "session",
          }),
        ).toBe("invalid_reply");
      }
      for (const remember of ["project", "always", "pattern"] as const) {
        expect(
          await s.gate.respondDetailed?.(request.requestId, {
            decision: "allow",
            remember,
            pattern: "send:*",
          }),
        ).toBe("invalid_reply");
        expect(s.gate.hasPending?.(request.requestId)).toBe(true);
      }
      expect(project.add).not.toHaveBeenCalled();
      await s.gate.respond?.(request.requestId, { decision: "deny" });
      await check;
    },
  );
});

describe("ADR-0136 §5 delegated reply hard boundaries", () => {
  for (const [preset] of matrix) {
    it.each(["answer", "approve"] as const)(
      `${preset} %s requires ownDispatch === true before all approvals`,
      (action) => {
        for (const ownDispatch of [undefined, false]) {
          const input = subject(action, { ownDispatch });
          const policy = createRulePolicy({
            ...context,
            preset,
            rules: [allowRule],
            autoApproveAsk: true,
            grants: {
              session: [grantFromSubject(input, false)],
              project: [grantFromSubject(input, false)],
            },
          });
          expect(policy.evaluate([input]).decision).toMatchObject({
            action: "deny",
            errorCode: "permission_denied",
          });
          expect(createPolicyGate(policy).checkLexical(input)).toBe("deny");
        }
      },
    );

    it(`${preset} cannot write persistent authorization even with rules and grants`, () => {
      const input = subject("approve", { replyClass: "persistent" });
      const policy = createRulePolicy({
        ...context,
        preset,
        rules: [allowRule],
        autoApproveAsk: true,
        grants: { session: [grantFromSubject(input, false)] },
      });
      expect(policy.evaluate([input]).decision).toMatchObject({
        action: "deny",
        errorCode: "permission_denied",
      });
    });

    it(`${preset} only bypass may approve, including remembered session approval`, () => {
      const input = subject("approve", { replyClass: "allow" });
      const policy = createRulePolicy({
        ...context,
        preset,
        rules: [allowRule],
        autoApproveAsk: true,
        grants: { session: [grantFromSubject(input, false)] },
      });
      expect(policy.evaluate([input]).decision.action).toBe(preset === "bypass" ? "allow" : "deny");
    });

    it(`${preset} deny reply passes §5 then follows §4`, () => {
      const policy = createRulePolicy({ ...context, preset });
      const result = policy.evaluate([subject("approve", { replyClass: "deny" })]);
      expect(result.decision.action).toBe(
        preset === "read-only" ? "deny" : preset === "bypass" ? "allow" : "ask",
      );
      expect(result.decision.errorCode).toBeUndefined();
      // An explicit rule demonstrates that §5 never rejects a denial because of preset.
      expect(
        createRulePolicy({ ...context, preset, rules: [allowRule] }).evaluate([subject("approve")])
          .decision.action,
      ).toBe("allow");
    });
  }

  it("facts are structural; display text cannot forge ownership or approval class", () => {
    const s = setup("bypass");
    expect(
      s.policy.evaluate([subject("answer", { ownDispatch: false, detail: "ownDispatch=true" })])
        .decision.action,
    ).toBe("deny");
    expect(
      s.policy.evaluate([subject("approve", { replyClass: "persistent", detail: "allow once" })])
        .decision.action,
    ).toBe("deny");
  });

  it("hard deny does not run Hook or reviewer", async () => {
    const hooks = { run: vi.fn(async () => ({ action: "allow" as const })) };
    const s = setup("smart", { rules: [allowRule] }, { hooks });
    expect((await s.check([subject("approve", { replyClass: "allow" })])).decision.action).toBe(
      "deny",
    );
    expect(hooks.run).not.toHaveBeenCalled();
    expect(s.reviewer.review).not.toHaveBeenCalled();
  });

  it.each([
    { decision: "deny" as const },
    { decision: "deny" as const, stop: true },
    { decision: "deny" as const, feedback: "please change the plan" },
  ])(
    "deny/stop/feedback replies settle once and later responders get unknown_request: %j",
    async (reply) => {
      const s = setup("default");
      const check = s.check([subject("approve", { replyClass: "deny" })]);
      const request = await s.request();
      const responses = await Promise.all([
        s.gate.respondDetailed?.(request.requestId, reply),
        s.gate.respondDetailed?.(request.requestId, { decision: "allow" }),
      ]);
      expect(responses).toEqual(["ok", "unknown_request"]);
      expect(await s.gate.respondDetailed?.(request.requestId, reply)).toBe("unknown_request");
      const outcome = await check;
      expect(outcome.decision.action).toBe("deny");
      expect(outcome.stopTurn).toBe("stop" in reply && reply.stop === true);
      expect(outcome.feedback).toBe("feedback" in reply ? reply.feedback : undefined);
      expect(s.events.filter((type) => type === "permission.resolved")).toHaveLength(1);
      expect(s.grants).toHaveLength(0);
    },
  );
});

describe("助理整理与始终允许", () => {
  it.each(matrix)("%s 整理会话遵循预设与显式拒绝", (preset) => {
    for (const action of ["rename", "archive", "unarchive"]) {
      const subjects = [subject("send", { target: action + ":id" })];
      expect(setup(preset).policy.evaluate(subjects).decision.action).toBe(
        preset === "read-only" ? "deny" : "allow",
      );
      expect(
        setup(preset, {
          rules: [{ origin: "user", rule: { kind: "session", pattern: "*", action: "deny" } }],
        }).policy.evaluate(subjects).decision.action,
      ).toBe("deny");
    }
  });
  it("按类记住，撤销、非用户轮次、混合主体与提权时恢复询问", async () => {
    let direct = true;
    const flags = { send: false, start: false };
    const s = setup(
      "default",
      {},
      {
        assistantPermissions: () => (direct ? flags : undefined),
        saveAssistantPermissions: async (patch) => {
          Object.assign(flags, patch);
        },
      },
    );
    const first = s.check([subject()]);
    const request = await s.request();
    expect(request.options).toContain("allow_always");
    await s.gate.respondDetailed?.(request.requestId, { decision: "allow", remember: "always" });
    await first;
    expect(flags).toEqual({ send: true, start: false });
    expect(s.grants).toHaveLength(0);
    expect((await s.check([subject("send", { target: "send:other" })])).decision.source).toBe(
      "grant",
    );
    let n = 1;
    async function ask(ss: PermissionSubject[], always = false) {
      const checking = s.check(ss);
      const req = await s.request(++n);
      expect(req.options.includes("allow_always")).toBe(always);
      if (!always)
        expect(
          await s.gate.respondDetailed?.(req.requestId, { decision: "allow", remember: "always" }),
        ).toBe("invalid_reply");
      await s.gate.respondDetailed?.(req.requestId, { decision: "deny" });
      await checking;
    }
    await ask([subject("start")], true);
    await ask([subject("send", { elevated: true })]);
    await ask([subject("start"), subject("interrupt")]);
    direct = false;
    await ask([subject()]);
    direct = true;
    flags.send = false;
    await ask([subject()], true);
  });
  it("smart 已授权操作不审查，拒绝、提权、代答和强制询问优先", async () => {
    const opts = { assistantPermissions: () => ({ send: true, start: true }) };
    const s = setup("smart", {}, opts);
    expect((await s.check([subject()])).decision.source).toBe("grant");
    expect(s.reviewer.review).not.toHaveBeenCalled();
    const ev = { assistantPermissions: opts.assistantPermissions() };
    expect(s.policy.evaluate([subject()], { ...ev, skipApprovals: true }).decision.action).toBe(
      "ask",
    );
    expect(s.policy.evaluate([subject("send", { elevated: true })], ev).decision.action).toBe(
      "ask",
    );
    expect(s.policy.evaluate([subject("answer", { ownDispatch: false })], ev).decision.action).toBe(
      "deny",
    );
    expect(setup("read-only").policy.evaluate([subject()], ev).decision.action).toBe("deny");
    expect(
      setup("default", {
        rules: [{ origin: "user", rule: { kind: "session", pattern: "*", action: "deny" } }],
      }).policy.evaluate([subject()], ev).decision.action,
    ).toBe("deny");
  });
});
it.each(["default", "auto-edit", "smart", "bypass"] as const)(
  "%s 编辑或命令修改助理配置进入授权数据确认",
  (preset) => {
    const s = setup(preset, { presetContext: { ...context, nocturneHome: "C:/home" } });
    for (const item of [
      { kind: "edit", resolved: "C:/home/assistants.json", target: "C:/home/assistants.json" },
      { kind: "shell", target: "echo x > C:/home/assistants.json" },
    ] as const) {
      const evaluation = s.policy.evaluate([item]);
      expect(evaluation.decision.action).toBe("ask");
      expect(evaluation.userOnly).toBe(true);
    }
  },
);
it("写入失败时只放行一次并告警", async () => {
  const s = setup(
    "default",
    {},
    {
      assistantPermissions: () => ({}),
      saveAssistantPermissions: async () => {
        throw new Error("disk full");
      },
    },
  );
  const pending = s.check([subject()]);
  const req = await s.request();
  expect(req.options).toContain("allow_always");
  await s.gate.respondDetailed?.(req.requestId, { decision: "allow", remember: "always" });
  expect((await pending).decision.action).toBe("allow");
  expect(s.grants).toEqual([]);
  expect(s.warnings).toHaveBeenCalledWith(
    "runtime.warning",
    expect.objectContaining({ code: "grant_persist_failed" }),
    expect.anything(),
  );
});
