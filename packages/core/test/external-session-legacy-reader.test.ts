import { expect, it, vi } from "vitest";
import type * as protocol from "../src/protocol/index.js";
import { parseLogBytes } from "../src/session/log-parse.js";

vi.mock("../src/protocol/index.js", async (importOriginal) => {
  const schema = await importOriginal<typeof protocol>();
  return {
    ...schema,
    decodeDurableEvent(line: string) {
      if (line.includes('"type":"external.update"')) {
        throw new schema.EventParseError(
          "unknown_event_type",
          "不认识的持久化事件类型: external.update",
        );
      }
      return schema.decodeDurableEvent(line);
    },
  };
});

it("旧版解析器遇到 external.update 时返回 session_log_newer，包括日志尾行", () => {
  const sessionId = "fixture-external";
  const time = "2026-12-02T00:00:00.000Z";
  const log =
    [
      {
        type: "session.created",
        sessionId,
        seq: 1,
        time,
        payload: {
          formatVersion: 1,
          nocturneVersion: "0.72.0",
          cwd: "/workspace",
          workspaceRoot: "/workspace",
          model: { provider: "antigravity", model: "fixture-model" },
          permissionPreset: "default",
          agent: { recipe: "antigravity" },
        },
      },
      {
        type: "external.update",
        sessionId,
        seq: 2,
        time,
        payload: {
          recipe: "antigravity",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Fixture reply" },
          },
        },
      },
    ]
      .map((event) => JSON.stringify(event))
      .join("\n") + "\n";
  expect(() => parseLogBytes(new TextEncoder().encode(log))).toThrow(
    expect.objectContaining({ code: "session_log_newer" }),
  );
});
