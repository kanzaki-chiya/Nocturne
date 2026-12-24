import path from "node:path";
import { tmpdir } from "node:os";
import { buildEnvironmentBlock, promptContextFromInput } from "./reviewer-questions.js";
import { expect, it } from "vitest";
import { createRulePolicy } from "./index.js";
const home = "C:/Users/u/.nocturne";
const workspaceRoot = home + "/assistant-workspace";
const ctx = { workspaceRoot, caseSensitive: false, presetContext: { nocturneHome: home } };
const file = (target: string, kind: "read" | "edit" = "edit", resolved = target) => ({
  kind,
  target,
  resolved,
});
it.each(["auto-edit", "bypass"] as const)("多根保护 %s", (preset) => {
  let extra: string[] = [];
  const sensitive = home + "/credentials.json";
  const policy = createRulePolicy({
    ...ctx,
    preset,
    additionalRoots: () => extra,
    protectedPaths: { resolved: [sensitive], lexical: [sensitive] },
  });
  for (extra of [[], ["C:/Users/u"], ["C:/"]]) {
    const act = (p: string) => policy.evaluate([file(p)]).decision.action;
    expect(act(workspaceRoot + "/notes.md")).toBe("allow");
    expect(act(workspaceRoot + "/.nocturne/config.json")).toBe("ask");
    for (const p of ["assistants.json", "trust.json", "grants/x.json"])
      expect(act(home + "/" + p)).toBe("ask");
    expect(act(sensitive)).toBe("deny");
  }
});
it("多根读写、真实路径边界、逐根相对规则及交叠拒绝", () => {
  let extra = ["C:/ws", "C:/other", "C:/ws/sub"];
  const policy = createRulePolicy({
    ...ctx,
    preset: "auto-edit",
    additionalRoots: () => extra,
    rules: [
      { origin: "user", rule: { kind: "edit", pattern: "blocked/**", action: "deny" } },
      { origin: "user", rule: { kind: "edit", pattern: "sub/blocked/**", action: "allow" } },
    ],
  });
  const act = (...files: ReturnType<typeof file>[]) => policy.evaluate(files).decision.action;
  for (const root of extra) {
    expect(act(file(root + "/ok"), file(root + "/ok", "read"))).toBe("allow");
    expect(act(file(root + "/blocked/x"))).toBe("deny");
  }
  expect(act(file("c:/WS/ok"))).toBe("allow");
  expect(act(file("C:/ws2/x"))).toBe("ask");
  expect(act(file("C:/ws/link/x", "read", "C:/out/x"))).toBe("ask");
  extra = [];
  expect(act(file("C:/ws/ok"))).toBe("ask");
});
it("多根 smart 删除与代码执行仍区分根外和高风险命令", () => {
  const policy = createRulePolicy({
    ...ctx,
    preset: "smart",
    additionalRoots: () => ["C:/ws", "C:/other"],
  });
  const check = (target: string) =>
    policy.evaluate([{ kind: "shell", target }], { session: { cwd: workspaceRoot } });
  expect(check("rm -rf C:/other/dist").userOnly).toBe(false);
  expect(check("rm -rf C:/other2/dist").userOnly).toBe(true);
  expect(check("rm -rf C:/other/src").userOnly).toBe(true);
  expect(check("node C:/ws/main.js").decision.action).toBe("allow");
});

it("多根不扩展隔离工作树，审查器收到当前范围", () => {
  const root = path.join(tmpdir(), "child-worktree");
  const other = path.join(tmpdir(), "another-project");
  const policy = createRulePolicy({
    workspaceRoot: root,
    worktree: { root, cwd: root },
    additionalRoots: () => [other],
    caseSensitive: false,
    preset: "auto-edit",
  });
  expect(
    policy.evaluate([{ kind: "shell", target: "git status", shellCwd: other }]).decision.action,
  ).toBe("deny");
  expect(policy.evaluate([file(path.join(other, "outside.md"))]).decision.action).not.toBe("allow");
  const block = buildEnvironmentBlock(
    promptContextFromInput({
      cwd: workspaceRoot,
      environment: { workspaceRoot, nocturneHome: home, additionalRoots: ["C:/ws", "C:/other"] },
    }),
  );
  for (const dir of [workspaceRoot, "C:/ws", "C:/other"]) expect(block).toContain(dir);
});

it("额外根为 / 时相对规则和主根内的嵌套保护都生效", () => {
  const primary = "/home/user/.nocturne/assistant-workspace";
  const policy = createRulePolicy({
    workspaceRoot: primary,
    caseSensitive: true,
    additionalRoots: () => ["/"],
    preset: "auto-edit",
    rules: [{ origin: "user", rule: { kind: "edit", pattern: "private/**", action: "deny" } }],
  });
  const check = (p: string) => policy.evaluate([file(p)]).decision.action;
  expect(check("/private/file")).toBe("deny");
  expect(check("/tmp/public")).toBe("allow");
  expect(check(primary + "/note")).toBe("allow");
  expect(check(primary + "/.nocturne/config.json")).toBe("ask");
});
