import { describe, expect, it } from "vitest";
import type { DurableEvent, PreparedInput } from "../protocol/index.js";
import { inheritedChannel, inheritedOrigin } from "./origin.js";

describe("按日志恢复助理输入的启动来源", () => {
  const base = { time: "2026-12-18T10:00:00Z", sessionId: "parent", turnId: "first" };
  const empty: PreparedInput = { content: [], appended: [] };
  it.each(["schedule", "user"] as const)(
    "跨轮次的子代理、命令、派发回报和目标从 %s 起步，只认启动之前的用户插话",
    (origin) => {
      const other = origin === "schedule" ? "user" : "schedule";
      const events: DurableEvent[] = [
        {
          ...base,
          seq: 1,
          type: "message.user",
          payload: {
            messageId: "initial",
            origin,
            content: [],
            workMode: { name: "goal", body: "goal" },
          },
        },
        {
          ...base,
          seq: 2,
          type: "message.user",
          payload: { messageId: "steer", origin: other, steer: true, content: [] },
        },
        {
          ...base,
          seq: 3,
          type: "tool.completed",
          payload: {
            name: "task",
            status: "ok",
            callId: "child",
            modelContent: "",
            output: { childSessionId: "child-id" },
          },
        },
        {
          ...base,
          seq: 4,
          type: "tool.completed",
          payload: {
            name: "shell",
            status: "ok",
            callId: "bg",
            modelContent: "",
            output: { taskId: "job-id" },
          },
        },
        {
          ...base,
          seq: 5,
          type: "session.dispatched",
          payload: { dispatchId: "send", targetSessionId: "other", action: "send" },
        },
        {
          ...base,
          seq: 6,
          turnId: "later",
          type: "message.user",
          payload: { messageId: "later", origin: other, content: [] },
        },
      ];
      const inputs: PreparedInput[] = [
        {
          ...empty,
          subagent: { callId: "child", childSessionId: "child-id", status: "interrupted" },
        },
        { ...empty, backgroundShell: { callId: "bg", taskId: "job-id", status: "interrupted" } },
        {
          ...empty,
          sessionReport: {
            dispatchId: "send",
            targetSessionId: "other",
            kind: "final",
            status: "idle",
          },
        },
        { ...empty, workMode: { name: "goal", body: "continue", source: "runtime" } },
      ];
      for (const input of inputs) {
        expect(inheritedOrigin(events, input)).toBe(input.workMode ? origin : "user");
        expect(inheritedOrigin(events.slice(1), input)).toBe("schedule");
      }
      expect(
        inheritedOrigin(events, {
          ...empty,
          dispatch: { dispatchId: "send", fromSessionId: "other" },
        }),
      ).toBe("schedule");
      expect(
        inheritedOrigin(events, {
          ...empty,
          openArtifactWake: {
            artifactId: "id",
            artifactUrl: "url",
            title: "a",
            reason: "task",
            fromKind: "system",
            summary: "s",
          },
        }),
      ).toBe("schedule");
      expect(inheritedOrigin(events, empty)).toBe("schedule");
    },
  );

  it("后台命令、子代理和派发回报带回发起它的聊天，不带来信标识；查不到或不是用户发起时没有", () => {
    const channel = { platform: "qq", connection: "c1" };
    const launch = (turnId: string, origin: "user" | "schedule", chat: boolean): DurableEvent[] => {
      const at = { ...base, turnId };
      const completed = (name: string, output: unknown) => ({
        ...at,
        seq: 2,
        type: "tool.completed" as const,
        payload: { name, status: "ok" as const, callId: name, modelContent: "", output },
      });
      return [
        {
          ...at,
          seq: 1,
          type: "message.user",
          payload: {
            messageId: turnId,
            origin,
            content: [],
            ...(chat
              ? { channel: { ...channel, input: "i1", sentAt: base.time, quoteMissing: true } }
              : {}),
          },
        },
        completed("shell", { taskId: "job" }),
        completed("task", { childSessionId: "child" }),
        {
          ...at,
          seq: 3,
          type: "session.dispatched",
          payload: { dispatchId: "send", targetSessionId: "other", action: "send" },
        },
      ];
    };
    const inputs: PreparedInput[] = [
      { ...empty, backgroundShell: { callId: "shell", taskId: "job", status: "exited" } },
      { ...empty, subagent: { callId: "task", childSessionId: "child", status: "ok" } },
      {
        ...empty,
        sessionReport: {
          dispatchId: "send",
          targetSessionId: "other",
          kind: "final",
          status: "idle",
        },
      },
    ];
    for (const input of inputs) {
      expect(inheritedChannel(launch("a", "user", true), input)).toEqual(channel);
      expect(inheritedChannel(launch("a", "user", false), input)).toBeUndefined();
      expect(inheritedChannel(launch("a", "schedule", true), input)).toBeUndefined();
      expect(inheritedChannel([], input)).toBeUndefined();
    }
  });
});
