import { describe, expect, it } from "vitest";
import { runCode, type CodeRunRequest } from "../src/tools/code-runner.js";

function request(code: string, overrides: Partial<CodeRunRequest> = {}): CodeRunRequest {
  return {
    code,
    tools: [],
    signal: new AbortController().signal,
    onCall: () => Promise.resolve({ status: "ok", content: "" }),
    onLog: () => undefined,
    ...overrides,
  };
}

describe("Code Mode 运行环境（ADR-0137 §5）", () => {
  it("代码作为 async 函数体执行：return 值按 JSON 序列化、字符串原样，console 按顺序收集", async () => {
    const logs: string[] = [];
    const onLog = (level: string, text: string) => logs.push(`${level}:${text}`);
    expect(
      await runCode(request("console.log('a', 1, {b: 2}); return {x: [1, 2]};", { onLog })),
    ).toEqual({ kind: "ok", value: '{"x":[1,2]}' });
    expect(await runCode(request("return 'plain';"))).toEqual({ kind: "ok", value: "plain" });
    expect(await runCode(request("const x = 1;"))).toEqual({ kind: "ok" });
    expect(logs).toEqual(['log:a 1 {"b":2}']);
  }, 20_000);

  it("tools.<名字> 经宿主往返，输入输出只以 JSON 跨越边界", async () => {
    const calls: { name: string; input: unknown }[] = [];
    const outcome = await runCode(
      request(
        `const a = await tools.grep({ pattern: "x" });
         const b = await tools["read"]({ path: a.content });
         return [a.status, b.content, typeof tools.edit];`,
        {
          tools: ["grep", "read"],
          onCall: (name, input) => {
            calls.push({ name, input });
            return Promise.resolve({ status: "ok", content: name === "grep" ? "f.txt" : "body" });
          },
        },
      ),
    );
    expect(calls).toEqual([
      { name: "grep", input: { pattern: "x" } },
      { name: "read", input: { path: "f.txt" } },
    ]);
    expect(outcome).toEqual({ kind: "ok", value: '["ok","body","undefined"]' });
  }, 20_000);

  it("隔离：require、process、fetch、import()、定时器都不可用", async () => {
    const outcome = await runCode(
      request(`
        const out = {};
        for (const name of ["require", "process", "fetch", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "Deno", "Bun", "std", "os"]) {
          out[name] = typeof globalThis[name];
        }
        try { await import("node:fs"); out.import = "ok"; } catch (e) { out.import = "failed"; }
        try { require("node:fs"); out.requireCall = "ok"; } catch (e) { out.requireCall = "failed"; }
        try { process.exit(1); out.processCall = "ok"; } catch (e) { out.processCall = "failed"; }
        try { await fetch("https://example.com"); out.fetchCall = "ok"; } catch (e) { out.fetchCall = "failed"; }
        try { setTimeout(() => {}, 1); out.timerCall = "ok"; } catch (e) { out.timerCall = "failed"; }
        return out;
      `),
    );
    expect(outcome.kind).toBe("ok");
    const value = JSON.parse((outcome as { value: string }).value) as Record<string, string>;
    expect(value).toMatchObject({
      require: "undefined",
      process: "undefined",
      fetch: "undefined",
      setTimeout: "undefined",
      setInterval: "undefined",
      setImmediate: "undefined",
      Deno: "undefined",
      Bun: "undefined",
      std: "undefined",
      os: "undefined",
      import: "failed",
      requireCall: "failed",
      processCall: "failed",
      fetchCall: "failed",
      timerCall: "failed",
    });
  }, 20_000);

  it("死循环 while (true) {} 能被中断信号停下", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = runCode(request("while (true) {}", { signal: ac.signal }));
    setTimeout(() => ac.abort(), 300);
    expect(await pending).toEqual({ kind: "aborted" });
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 20_000);

  it("代码异常、语法错误、永不结算的 Promise、超出堆上限分别如实报告", async () => {
    expect(await runCode(request("throw new TypeError('boom');"))).toMatchObject({
      kind: "error",
      failure: "code",
      message: expect.stringContaining("TypeError: boom") as unknown,
    });
    expect(await runCode(request("return ((;"))).toMatchObject({ kind: "error", failure: "code" });
    expect(await runCode(request("await new Promise(() => {});"))).toMatchObject({
      kind: "error",
      failure: "stalled",
    });
    expect(
      await runCode(
        request("const a = []; while (true) a.push('x'.repeat(1024));", {
          memoryLimitBytes: 8 * 1024 * 1024,
        }),
      ),
    ).toMatchObject({ kind: "error", failure: "oom" });
  }, 30_000);

  it("代码返回后仍在途的嵌套调用照常结算后才返回", async () => {
    let settled = false;
    const outcome = await runCode(
      request("tools.slow({}); return 'early';", {
        tools: ["slow"],
        onCall: async () => {
          // 测试替身延时：嵌套调用在代码 return 之后才结算
          // eslint-disable-next-line no-restricted-syntax
          await new Promise((resolve) => setTimeout(resolve, 200));
          settled = true;
          return { status: "ok", content: "" };
        },
      }),
    );
    expect(outcome).toEqual({ kind: "ok", value: "early" });
    expect(settled).toBe(true);
  }, 20_000);
});
