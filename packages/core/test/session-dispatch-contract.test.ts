import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createSessionView,
  decodeDurableEvent,
  encodeDurableEvent,
  isHighestPermissionPreset,
  LOG_FORMAT_VERSION,
  lowerPermissionPreset,
  presetRank,
  reduceSessionView,
  replaySessionView,
  type DurableEvent,
  type PermissionPresetName,
} from "../src/protocol/index.js";

const fixtures = JSON.parse(
  readFileSync(new URL("./fixtures/session-dispatch.json", import.meta.url), "utf8"),
) as Record<"created" | "sessionCreated" | "dispatched" | "report", DurableEvent>;

describe("session dispatch protocol (ADR-0136)", () => {
  it.each(["created", "sessionCreated", "dispatched", "report"] as const)(
    "decodes the independent %s fixture without a format version bump",
    (name) => {
      expect(LOG_FORMAT_VERSION).toBe(1);
      expect(decodeDurableEvent(JSON.stringify(fixtures[name]))).toEqual(fixtures[name]);
    },
  );

  it("preserves an old agent client without an id", () => {
    const raw = structuredClone(fixtures.created);
    if (raw.type !== "session.created" || raw.payload.client?.kind !== "agent")
      throw new Error("invalid fixture");
    delete raw.payload.client.id;
    expect(decodeDurableEvent(JSON.stringify(raw))).toEqual(raw);
  });

  it("preserves permission facts through log encoding and decoding", () => {
    const event: DurableEvent<"permission.requested"> = {
      type: "permission.requested",
      sessionId: "source",
      seq: 2,
      time: "2026-11-30T00:00:01Z",
      payload: {
        requestId: "request-1",
        callId: "call-1",
        reason: "session facts",
        options: ["deny"],
        subjects: [
          {
            kind: "session",
            target: "approve:target",
            elevated: true,
            ownDispatch: true,
            replyClass: "persistent",
          },
        ],
      },
    };
    expect(decodeDurableEvent(encodeDurableEvent(event))).toEqual(event);
  });

  it.each(["permission", "question"] as const)(
    "keeps dispatch pending after a %s notification",
    (kind) => {
      const report = structuredClone(fixtures.report);
      if (report.type !== "message.user" || !report.payload.sessionReport)
        throw new Error("invalid fixture");
      report.payload.sessionReport.kind = kind;
      const view = replaySessionView([fixtures.created, fixtures.dispatched, report]);
      expect(view.dispatches).toEqual([
        { dispatchId: "dispatch-1", targetSessionId: "target", action: "start" },
      ]);
    },
  );

  it("clears only the matching dispatch on final delivery and retains message metadata", () => {
    const view = createSessionView();
    const events = [fixtures.created, fixtures.dispatched, fixtures.report];
    for (const event of events) reduceSessionView(view, event);
    expect(view.dispatches).toEqual([]);
    expect(view.entries.at(-1)).toMatchObject({
      kind: "user",
      dispatch: { fromSessionId: "another-source", dispatchId: "dispatch-incoming" },
      sessionReport: { dispatchId: "dispatch-1", kind: "final", turnOutcome: "done" },
    });
    expect(replaySessionView(events)).toEqual(view);
  });

  it("does not settle another target's dispatch", () => {
    const report = structuredClone(fixtures.report);
    if (report.type !== "message.user" || !report.payload.sessionReport)
      throw new Error("invalid fixture");
    report.payload.sessionReport.targetSessionId = "unrelated-target";
    expect(
      replaySessionView([fixtures.created, fixtures.dispatched, report]).dispatches,
    ).toHaveLength(1);
  });

  it("restores pending dispatches when rewinding the final report", () => {
    const view = replaySessionView([fixtures.created, fixtures.dispatched, fixtures.report]);
    reduceSessionView(view, {
      type: "session.rewound",
      sessionId: "source",
      seq: 4,
      time: "2026-11-30T00:00:03Z",
      payload: { targetSeq: 3, mode: "conversation", files: [] },
    });
    expect(view.dispatches).toEqual([
      { dispatchId: "dispatch-1", targetSessionId: "target", action: "start" },
    ]);
  });

  it("does not inherit pending dispatches into a fork", () => {
    const created = structuredClone(fixtures.created);
    if (created.type !== "session.created") throw new Error("invalid fixture");
    created.payload.forkedFrom = { sessionId: "old-source", seq: 3 };
    expect(replaySessionView([created, fixtures.dispatched]).dispatches).toEqual([]);
  });
});

describe("shared permission preset ordering", () => {
  const order: PermissionPresetName[] = [
    "read-only",
    "default",
    "auto-edit",
    "guarded",
    "smart",
    "bypass",
  ];
  it("keeps the established RPC order and chooses the lower preset in either direction", () => {
    for (const [i, a] of order.entries()) {
      expect(presetRank(a)).toBe(i);
      expect(isHighestPermissionPreset(a)).toBe(a === "bypass");
      for (const [j, b] of order.entries()) {
        expect(lowerPermissionPreset(a, b)).toBe(order[Math.min(i, j)]);
      }
    }
  });
});
