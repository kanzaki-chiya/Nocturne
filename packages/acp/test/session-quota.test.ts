import { readFileSync } from "node:fs";
import os from "node:os";
import { createPlatform, type PipeProcess } from "@nocturne/core";
import { describe, expect, it, vi } from "vitest";
import { parseUsageCommandJson, readExternalSessionQuota } from "../src/session-quota.js";

// agy 1.5.22 group data from the task sample, wrapped in the existing command envelope.
const output = readFileSync(new URL("./fixtures/agy-usage.json", import.meta.url), "utf8");

describe("external session quota", () => {
  it("normalizes names, model lists, remaining percentages and reset times from the sample", () => {
    expect(parseUsageCommandJson(output)).toEqual({
      groups: [
        {
          name: "Gemini",
          models: [
            "Gemini 4 Neon",
            "Gemini 4 Carbon",
            "Gemini 4 Hydrogen",
            "Orchestrator (Neon)",
            "Orchestrator (Carbon)",
            "Orchestrator (Argon)",
          ],
          windows: [
            {
              label: "每周",
              remainingPercent: expect.closeTo(91.7186439037323, 10),
              resetsAt: "2026-12-08T10:04:50.000Z",
            },
            { label: "5 小时", remainingPercent: 100, resetsAt: "2026-12-03T23:45:38.000Z" },
          ],
        },
        {
          name: "Claude 和 GPT",
          models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
          windows: [
            { label: "每周", remainingPercent: 100 },
            { label: "5 小时", remainingPercent: 100 },
          ],
        },
      ],
    });
  });

  it.each([undefined, "Other description: Model A", "Models within this group:  ,  "])(
    "keeps an unknown group and its windows when the description is %s",
    (description) => {
      const raw = {
        status: "SUCCESS",
        conversation_id: "",
        num_turns: 0,
        usage: { total_tokens: 0 },
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Other Models",
                description,
                buckets: [
                  { window: "weekly", remaining_fraction: 0.099, reset_time: "not a date" },
                  { window: "5h", remaining_fraction: 0.1, reset_time: "1970-12-31T23:59:59Z" },
                  { window: "new", name: "Daily Limit", remaining_fraction: 0.45 },
                ],
              },
            ],
          },
        },
      };
      expect(parseUsageCommandJson(JSON.stringify(raw))).toEqual({
        groups: [
          {
            name: "Other Models",
            windows: [
              { label: "每周", remainingPercent: 9.9 },
              { label: "5 小时", remainingPercent: 10 },
              { label: "Daily Limit", remainingPercent: 45 },
            ],
          },
        ],
      });
    },
  );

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

  it.each(["exit", "error"] as const)(
    "removes the temp directory after a timeout and late %s",
    async (outcome) => {
      const platform = createPlatform();
      const cwd = await platform.fs.mkdtemp(platform.paths.join(os.tmpdir(), "nctrn-quota-test-"));
      const exit = Promise.withResolvers<Awaited<ReturnType<PipeProcess["wait"]>>>();
      const child: PipeProcess = {
        pid: 0,
        stdin: { write: vi.fn(), end: vi.fn() },
        stdoutRaw: (async function* () {
          yield Buffer.from(output);
        })(),
        stderr: (async function* () {
          yield "";
        })(),
        wait: () => exit.promise,
        exited: () => exit.promise,
        kill: vi.fn(async () => {
          if (outcome === "error") exit.reject(new Error("fixture output failed after timeout"));
          else exit.resolve({ code: 1, signal: null, timedOut: true, killed: true });
          // The result settles before the caller resumes after kill().
          await Promise.resolve();
        }),
        detachOutput: vi.fn(),
      };
      vi.spyOn(platform.fs, "mkdtemp").mockResolvedValue(cwd);
      vi.spyOn(platform.process, "spawnPipe").mockReturnValue(child);
      try {
        const config = { name: "fixture", command: process.execPath, args: [], enabled: true };
        const spec = { format: "usage_command_json" as const, args: [] };
        await expect(
          readExternalSessionQuota(platform, config, spec, new AbortController().signal, 10),
        ).resolves.toBeNull();
        expect(child.kill).toHaveBeenCalledOnce();
        expect(child.detachOutput).toHaveBeenCalledOnce();
        await expect(platform.fs.stat(cwd)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await platform.fs.rm(cwd, { recursive: true, force: true });
      }
    },
  );
});
