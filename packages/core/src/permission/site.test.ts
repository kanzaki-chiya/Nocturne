import { describe, expect, it, vi } from "vitest";
import { createPolicyGate, createRulePolicy, PERMISSION_PRESET_NAMES } from "./index.js";
import type { GateTurnContext, HookRunner, SecurityReviewer } from "./types.js";
import { durableEventSchema, normalizeSite, parseSiteInput, siteOf } from "../protocol/index.js";
import type { AnnotatedRule, Grant, PermissionSubject } from "../protocol/index.js";

const ctx = { workspaceRoot: "C:/ws", caseSensitive: false, nocturneHome: "C:/home" };
const site = (target = "github.com"): PermissionSubject => ({ kind: "site", target });
const rule = (
  pattern: string,
  action: "allow" | "ask" | "deny",
  origin: AnnotatedRule["origin"] = "user",
): AnnotatedRule => ({ origin, rule: { kind: "site", pattern, action } });
const decide = (rules: AnnotatedRule[], target?: string) =>
  createRulePolicy({ ...ctx, rules }).evaluate([site(target)]).decision.action;

function setup(
  options: {
    save?: (subjects: PermissionSubject[]) => Promise<void>;
    hooks?: HookRunner;
    reviewer?: SecurityReviewer;
    interactive?: boolean;
    preset?: "smart" | "bypass";
    grants?: Grant[];
  } = {},
) {
  const events: { type: string; payload: unknown }[] = [];
  const grants = options.grants ?? [];
  const preset = options.preset ?? "bypass";
  const save = vi.fn(options.save ?? (() => Promise.resolve()));
  const gate = createPolicyGate(
    createRulePolicy({ ...ctx, preset, rules: [], grants: { session: grants } }),
    {
      interactive: options.interactive ?? true,
      preset: () => preset,
      caseSensitive: false,
      grants: { session: grants },
      saveAppPermissions: save,
      hooks: options.hooks,
      reviewer: () => options.reviewer,
    },
  );
  const turn: GateTurnContext = {
    turnId: "turn",
    events: {
      emit: async (type, payload) => {
        events.push({ type, payload });
      },
      emitEphemeral: vi.fn((type, payload) => {
        events.push({ type, payload });
      }),
    },
  };
  const requests = () => events.filter((event) => event.type === "permission.requested");
  return {
    grants,
    events,
    save,
    requests,
    check: (subjects = [site()]) =>
      gate.check(subjects, `call-${events.length}`, new AbortController().signal, turn),
    async request(count = 1) {
      await vi.waitFor(() => expect(requests()).toHaveLength(count));
      return requests().at(-1)?.payload as { requestId: string; options: string[] };
    },
    respond: (id: string, reply: Parameters<NonNullable<typeof gate.respond>>[1]) => {
      if (gate.respond === undefined) throw new Error("缺少交互闸门");
      return gate.respond(id, reply);
    },
    cancelAll: () => gate.cancelAll?.(),
  };
}

describe("ADR-0155 site 主体的身份", () => {
  it.each([
    ["https://GitHub.com/a?b=1", "github.com"],
    ["https://github.com:443/", "github.com"],
    ["http://github.com:80/", "github.com"],
    ["http://github.com:443/", "github.com:443"],
    ["https://github.com:8443/", "github.com:8443"],
    ["https://user:secret@github.com/", "github.com"],
    ["https://例子.测试/", "xn--fsqu00a.xn--0zwm56d"],
    ["http://[::1]:3000/", "[::1]:3000"],
    ["https://%2A/", undefined],
    ["about:blank", undefined],
    ["chrome://settings", undefined],
    ["file:///C:/a.html", undefined],
    ["javascript:alert(1)", undefined],
    ["data:text/html,x", undefined],
    ["", undefined],
  ])("%s → %s", (url, expected) => {
    expect(siteOf(url)).toBe(expected);
  });
  it.each([
    ["GitHub.com", "github.com"],
    ["github.com:8443", "github.com:8443"],
    ["github.com:443", "github.com:443"],
    ["github.com:80", "github.com:80"],
    ["例子.测试", "xn--fsqu00a.xn--0zwm56d"],
    ["*", "*"],
    ["*.github.com", undefined],
    ["github.com/a", undefined],
    ["user@github.com", undefined],
    ["", undefined],
    [" github.com", undefined],
  ])("用户写的 %s → %s", (input, expected) => {
    expect(normalizeSite(input)).toBe(expected);
  });

  it.each([
    ["notion.so", "notion.so"],
    ["  Notion.SO  ", "notion.so"],
    ["example.org:8080", "example.org:8080"],
    ["https://GitHub.com/owner/repo?tab=readme#top", "github.com"],
    ["https://github.com:443/path", "github.com"],
    ["http://github.com:80/path", "github.com"],
    ["http://localhost:3000/app?x=1", "localhost:3000"],
    ["https://acme.feishu.cn:8443/docx/Kx2dWk7qPo", "acme.feishu.cn:8443"],
    ["例子.测试", "xn--fsqu00a.xn--0zwm56d"],
    ["http://[::1]:8080/a", "[::1]:8080"],
    ["*", undefined],
    ["", undefined],
    ["   ", undefined],
    ["*.github.com", undefined],
    ["ftp://example.com", undefined],
    ["chrome://settings", undefined],
    ["javascript:alert(1)", undefined],
    ["not a host", undefined],
    ["a..b.com", undefined],
    ["github.com/path", undefined],
  ])("添加网站输入 %s → %s", (input, expected) => {
    expect(parseSiteInput(input)).toBe(expected);
  });

  it("site 主体支持 browser 字段且兼容不含 browser 的旧日志", async () => {
    const withBrowser = durableEventSchema.parse({
      v: 1,
      seq: 1,
      time: "2026-12-26T00:00:00Z",
      sessionId: "s1",
      turnId: "t1",
      type: "tool.started",
      payload: {
        callId: "c1",
        name: "mcp__user_browser__open",
        input: { url: "https://acme.feishu.cn/docx/Kx2dWk7qPo" },
        subjects: [
          {
            kind: "site",
            target: "acme.feishu.cn",
            detail: "/docx/Kx2dWk7qPo",
            browser: "chrome",
          },
        ],
        permission: { action: "allow", source: "user" },
      },
    });
    expect(withBrowser.type).toBe("tool.started");
    if (withBrowser.type === "tool.started") {
      expect(withBrowser.payload.subjects[0]).toMatchObject({
        kind: "site",
        target: "acme.feishu.cn",
        browser: "chrome",
      });
    }

    const legacy = durableEventSchema.parse({
      v: 1,
      seq: 2,
      time: "2026-12-26T00:00:00Z",
      sessionId: "s1",
      turnId: "t1",
      type: "tool.started",
      payload: {
        callId: "c2",
        name: "mcp__user_browser__open",
        input: { url: "https://acme.feishu.cn/" },
        subjects: [{ kind: "site", target: "acme.feishu.cn" }],
        permission: { action: "allow", source: "user" },
      },
    });
    expect(legacy.type).toBe("tool.started");
  });
});

describe("ADR-0155 site 权限", () => {
  it.each(PERMISSION_PRESET_NAMES)("%s 下默认询问，--yes 不能代为允许", (preset) => {
    const policy = createRulePolicy({ ...ctx, preset, autoApproveAsk: true });
    expect(policy.evaluate([site()])).toMatchObject({
      decision: { action: "ask" },
      userOnly: true,
    });
  });
  it("没有主机名时拒绝，通配允许也不行", () => {
    for (const target of ["", "*", "a/b", "%2a", "a:", "https://example.com"])
      expect(decide([rule("*", "allow")], target)).toBe("deny");
  });
  it("精确规则覆盖其他网站，子域名、www 和端口各算一个网站", () => {
    const rules = [rule("*", "deny"), rule("github.com", "allow")];
    expect(decide(rules)).toBe("allow");
    for (const other of ["gist.github.com", "www.github.com", "github.com:8443"])
      expect(decide(rules, other)).toBe("deny");
  });
  it("手写规则的大小写和国际化域名按同一身份匹配", () => {
    expect(decide([rule("GitHub.com", "allow")])).toBe("allow");
    expect(decide([rule("github.com", "allow")], "GITHUB.COM")).toBe("allow");
    expect(decide([rule("例子.测试", "allow")], "xn--fsqu00a.xn--0zwm56d")).toBe("allow");
  });
  it("项目规则只能收紧，泛类别与 app 规则不能放行", () => {
    expect(decide([rule("*", "allow", "project")])).toBe("ask");
    expect(decide([rule("github.com", "allow"), rule("*", "deny", "project")])).toBe("deny");
    expect(decide([{ origin: "user", rule: { kind: "*", pattern: "*", action: "allow" } }])).toBe(
      "ask",
    );
    expect(decide([{ origin: "user", rule: { kind: "app", pattern: "*", action: "allow" } }])).toBe(
      "ask",
    );
  });
  it("不接受项目 Grant，会话 Grant 只覆盖同一网站", () => {
    const grant: Grant = { kind: "site", target: "github.com", createdAt: "now" };
    const policy = (grants: { project?: Grant[]; session?: Grant[] }, target?: string) =>
      createRulePolicy({ ...ctx, grants }).evaluate([site(target)]).decision.action;
    expect(policy({ project: [grant] })).toBe("ask");
    expect(policy({ session: [grant] })).toBe("allow");
    expect(policy({ session: [grant] }, "www.github.com")).toBe("ask");
  });
  it("只有三个选项，没有允许一次；会话允许供共用授权的子代理沿用", async () => {
    const parent = setup();
    const pending = parent.check();
    const request = await parent.request();
    expect(request.options).toEqual(["allow_session", "allow_always", "deny"]);
    expect(await parent.respond(request.requestId, { decision: "allow" })).toBe(false);
    expect(
      await parent.respond(request.requestId, { decision: "allow", remember: "session" }),
    ).toBe(true);
    expect((await pending).decision.action).toBe("allow");
    const child = setup({ grants: parent.grants, interactive: false });
    expect((await child.check()).decision).toMatchObject({ action: "allow", source: "grant" });
    expect((await child.check([site("example.com")])).decision).toMatchObject({
      action: "deny",
      source: "non_interactive",
    });
  });
  it("始终允许写用户规则；写入失败降级为会话授权并告警", async () => {
    const ok = setup();
    const first = ok.check();
    await ok.respond((await ok.request()).requestId, { decision: "allow", remember: "always" });
    expect((await first).remember).toBe("always");
    expect(ok.save).toHaveBeenCalledWith([site()]);

    const failed = setup({ save: () => Promise.reject(new Error("disk full")) });
    const second = failed.check();
    await failed.respond((await failed.request()).requestId, {
      decision: "allow",
      remember: "always",
    });
    expect((await second).remember).toBe("session");
    expect(failed.events).toContainEqual(
      expect.objectContaining({
        type: "runtime.warning",
        payload: expect.objectContaining({ code: "app_permission_save_failed" }),
      }),
    );
    expect((await failed.check()).decision.source).toBe("grant");
  });
  it("与其他主体混合时没有始终允许，伪造回复被拒绝", async () => {
    const s = setup();
    const pending = s.check([site(), { kind: "shell", target: "git push" }]);
    const request = await s.request();
    expect(request.options).toEqual(["allow_session", "deny"]);
    expect(await s.respond(request.requestId, { decision: "allow", remember: "always" })).toBe(
      false,
    );
    s.cancelAll();
    await pending;
  });
  it.each([
    ["app", ["allow_session", "deny"]],
    ["memory", ["deny"]],
  ] as const)("混合 %s 只保留双方都支持的选项", async (kind, expected) => {
    const s = setup();
    const pending = s.check([site(), { kind, target: "example" }]);
    const request = await s.request();
    expect(request.options).toEqual(expected);
    expect(await s.respond(request.requestId, { decision: "allow", remember: "always" })).toBe(
      false,
    );
    await s.respond(request.requestId, { decision: "deny" });
    expect((await pending).decision.action).toBe("deny");
    expect(s.save).not.toHaveBeenCalled();
  });
  it("PermissionRequest Hook 不能允许，可以拒绝", async () => {
    const hook = (action: "allow" | "deny"): HookRunner => ({
      run: () => Promise.resolve({ action }),
    });
    const allowed = setup({ hooks: hook("allow") });
    const pending = allowed.check();
    await allowed.request();
    allowed.cancelAll();
    expect((await pending).decision.action).toBe("deny");
    const denied = setup({ hooks: hook("deny") });
    expect((await denied.check()).decision).toMatchObject({ action: "deny", source: "hook" });
  });
  it("smart 不送安全审查，直接问用户", async () => {
    const review = vi.fn(() => Promise.resolve({ verdict: "allow" as const, reason: "ok" }));
    const s = setup({ preset: "smart", reviewer: { review } });
    const pending = s.check();
    await s.request();
    expect(review).not.toHaveBeenCalled();
    s.cancelAll();
    await pending;
  });
});
