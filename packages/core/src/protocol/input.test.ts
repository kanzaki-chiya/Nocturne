import { describe, expect, it } from "vitest";
import { isFreshTurnInput, type PreparedInput } from "./input.js";

const base: PreparedInput = { content: [], appended: [] };

describe("isFreshTurnInput", () => {
  it("普通输入、用户插话和定时任务输入算新输入", () => {
    expect(isFreshTurnInput(base)).toBe(true);
    expect(
      isFreshTurnInput({ ...base, origin: "user", channel: { platform: "qq", connection: "c" } }),
    ).toBe(true);
    expect(
      isFreshTurnInput({
        ...base,
        origin: "schedule",
        schedule: {
          taskId: "t",
          kind: "reminder",
          trigger: "schedule",
          scheduledAt: "2026-01-01T00:00:00Z",
        },
      }),
    ).toBe(true);
  });

  it("Runtime 代写但由用户点出来的输入算新输入", () => {
    expect(
      isFreshTurnInput({
        ...base,
        workMode: { name: "plan", body: "", source: "runtime" },
        userAction: true,
      }),
    ).toBe(true);
  });

  it("后台命令、子代理结果、会话汇报和其他自动唤起不算", () => {
    for (const input of [
      { ...base, backgroundShell: { callId: "c", taskId: "t", status: "exited" } },
      { ...base, subagent: { callId: "c", childSessionId: "s", status: "ok" } },
      {
        ...base,
        sessionReport: {
          dispatchId: "d",
          fromSessionId: "s",
          sessionTitle: "常态",
          status: "done",
          summary: "摘要",
        },
      },
      { ...base, dispatch: { dispatchId: "d", fromSessionId: "s" } },
      { ...base, ensemble: {} },
      { ...base, ensembleQuietReminder: true },
      { ...base, suiteReport: {} },
      { ...base, openArtifactWake: {} },
      { ...base, workMode: { name: "ensemble", body: "", source: "runtime" } },
      { ...base, opening: true },
    ] as PreparedInput[]) {
      expect(isFreshTurnInput(input)).toBe(false);
    }
  });
});
