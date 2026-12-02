import { readFileSync } from "node:fs";
import { createPlatform } from "@nocturne/core";
import { describe, expect, it } from "vitest";
import { parseUsageCommandJson, readExternalSessionQuota } from "../src/session-quota.js";

// agy 1.5.18, probe/phase2-c.log:22, with descriptive metadata removed.
const output = readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8");

describe("external session quota", () => {
  it("normalizes each window from the measured JSON response", () => {
    expect(parseUsageCommandJson(output)).toEqual({
      groups: [
        {
          name: "Gemini Models",
          windows: [
            { label: "每周", remainingPercent: 93 },
            { label: "5 小时", remainingPercent: 92 },
          ],
        },
        {
          name: "Claude and GPT models",
          windows: [
            { label: "每周", remainingPercent: 100 },
            { label: "5 小时", remainingPercent: 100 },
          ],
        },
      ],
    });
    expect(
      parseUsageCommandJson(output.replace('"window": "weekly"', '"window": "new"'))?.groups[0]
        ?.windows[0]?.label,
    ).toBe("Weekly Limit Remaining");
  });

  it("ignores unknown formats and results associated with a conversation or token use", () => {
    for (const source of [
      "invalid",
      "{}",
      output.replace('"conversation_id": ""', '"conversation_id": "new"'),
      output.replace('"total_tokens": 0', '"total_tokens": 1'),
    ]) {
      expect(parseUsageCommandJson(source)).toBeNull();
    }
  });

  it("returns no quota for a nonzero exit, a timeout or cancellation", async () => {
    const platform = createPlatform();
    const config = { name: "fixture", command: process.execPath, args: [], enabled: true };
    const spec = (source: string) => ({
      format: "usage_command_json" as const,
      args: ["-e", source],
    });
    const controller = new AbortController();
    const runner = (source: string, timeout?: number) =>
      readExternalSessionQuota(platform, config, spec(source), controller.signal, timeout);
    const print = "process.stdout.write(" + JSON.stringify(output) + ");";
    await expect(runner(print)).resolves.toEqual(parseUsageCommandJson(output));
    await expect(runner(print + "process.exitCode = 1;")).resolves.toBeNull();
    await expect(runner("setInterval(() => {}, 1000);", 100)).resolves.toBeNull();
    const result = runner("setInterval(() => {}, 1000);");
    controller.abort();
    await expect(result).resolves.toBeNull();
  }, 15_000);
});
