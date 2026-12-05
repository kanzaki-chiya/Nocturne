import { describe, expect, it } from "vitest";
import { createPlatform } from "../src/platform/index.js";
import { builtinTools, createBuiltinRegistry, createToolRegistry } from "../src/tools/index.js";

describe("builtin tool contract invariants", () => {
  const tools = builtinTools();

  it("every builtin tool registers cleanly and matches createBuiltinRegistry().specs()", () => {
    const registry = createToolRegistry();
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      registry.register(tool);
      expect(tool.name).toMatch(/^[A-Za-z][A-Za-z0-9_]*(?:__[A-Za-z0-9_]+)*$/);
      expect(tool.description.trim().length).toBeGreaterThan(0);
      expect(tool.inputSchema).toBeTypeOf("object");
      expect(tool.inputSchema.type).toBe("object");
      expect(typeof tool.traits.mutates).toBe("boolean");
      expect(typeof tool.traits.concurrencySafe).toBe("boolean");
    }

    const expectedNames = tools.map((t) => t.name).sort();
    const builtinSpecNames = createBuiltinRegistry()
      .specs()
      .map((s) => s.name)
      .sort();
    expect(builtinSpecNames).toEqual(expectedNames);
  });

  it("permissionSubjects is synchronous (never returns a Promise) for every builtin tool", () => {
    const { paths } = createPlatform();
    const scope = { cwd: "/ws", workspaceRoot: "/ws", paths };

    for (const tool of tools) {
      let result: unknown;
      try {
        result = tool.permissionSubjects({}, scope);
      } catch {
        // Invalid empty input throwing synchronously is still synchronous (not a Promise).
        continue;
      }
      expect(result).not.toBeInstanceOf(Promise);
      expect(typeof (result as { then?: unknown } | null)?.then).not.toBe("function");
    }
  });

  it("mutating file-editing tools declare edit permissionSubjects for sample path inputs", () => {
    const { paths } = createPlatform();
    const scope = { cwd: "/ws", workspaceRoot: "/ws", paths };
    const byName = new Map(tools.map((t) => [t.name, t]));

    const samples: Record<string, unknown> = {
      write: { path: "notes/a.txt", content: "hello" },
      edit: { path: "notes/a.txt", old: "a", new: "b" },
      apply_patch: {
        input: "*** Begin Patch\n*** Add File: notes/a.txt\n+hello\n*** End Patch",
      },
    };

    for (const [name, input] of Object.entries(samples)) {
      const tool = byName.get(name);
      expect(tool, `missing builtin tool ${name}`).toBeDefined();
      expect(tool?.traits.mutates).toBe(true);
      const subjects = tool?.permissionSubjects(input, scope) ?? [];
      expect(subjects.length).toBeGreaterThan(0);
      expect(subjects.every((s) => s.kind === "edit" && s.target.includes("a.txt"))).toBe(true);
    }
  });
});
