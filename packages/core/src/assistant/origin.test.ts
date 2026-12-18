import { describe, expect, it } from "vitest";
import type { DurableEvent, PreparedInput } from "../protocol/index.js";
import { inheritedOrigin } from "./origin.js";

describe("按日志恢复助理输入的启动来源", () => {
  const base = { time: "2026-12-18T10:00:00Z", sessionId: "parent", turnId: "first" };
  const empty: PreparedInput = { content: [], appended: [] };
  it.each(["schedule", "user"] as const)(
    "跨轮次的子代理、命令、派发回报和目标继承 %s，忽略插话",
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
        expect(inheritedOrigin(events, input)).toBe(origin);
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
});
