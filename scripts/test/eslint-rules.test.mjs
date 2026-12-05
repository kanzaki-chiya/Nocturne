import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));

describe("custom eslint enforcement rules", () => {
  const eslint = new ESLint({ cwd: rootDir });

  async function lint(code, relPath) {
    const [res] = await eslint.lintText(code, { filePath: resolve(rootDir, relPath) });
    return res?.messages.map((m) => m.message) ?? [];
  }

  it("blocks raw server.listen(0, ...) in test files", async () => {
    const msgs = await lint(
      'server.listen(0, "127.0.0.1", () => {});\n',
      "packages/core/test/synthetic.test.ts",
    );
    expect(msgs.some((m) => m.includes("listenFetchSafe"))).toBe(true);
  });

  it("blocks hand-cast `as unknown as Runtime` in test files", async () => {
    const msgs = await lint(
      "const r = {} as unknown as Runtime;\nvoid r;\n",
      "packages/core/test/synthetic.test.ts",
    );
    expect(msgs.some((m) => m.includes("createRuntimeStub"))).toBe(true);
  });

  it("blocks process-kill-by-name commands in scripts and tests", async () => {
    const msgs = await lint(
      // eslint-disable-next-line no-restricted-syntax -- fixture verifying the kill-by-name lint rule
      'const cmd = "taskkill /IM nocturne-desktop.exe /F";\nvoid cmd;\n',
      "scripts/synthetic.mjs",
    );
    expect(msgs.some((m) => m.includes("禁止按进程名结束进程"))).toBe(true);
  });

  it("blocks keyboard shortcut hints inside desktop JSX placeholder attributes", async () => {
    const bad = await lint(
      'export function Box() { return <input placeholder="搜索 (Ctrl+K)" />; }\n',
      "apps/desktop/src/ArchivePage.tsx",
    );
    expect(bad.some((m) => m.includes("placeholder 不写快捷键提示"))).toBe(true);

    const ok = await lint(
      'export function Box() { return <input placeholder="搜索" />; }\n',
      "apps/desktop/src/ArchivePage.tsx",
    );
    expect(ok.some((m) => m.includes("placeholder 不写快捷键提示"))).toBe(false);
  });
});
