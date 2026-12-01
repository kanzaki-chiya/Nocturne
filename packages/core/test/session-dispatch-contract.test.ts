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
import {
  formatPermissionReportBody,
  formatQuestionReportBody,
  formatSessionFinal,
  formatSessionReport,
} from "../src/session-dispatch.js";

describe("中途回报正文（ADR-0136 §3）", () => {
  it("permission：首行只有操作和目标，requestId、childSessionId 与工具名在后面的行", () => {
    const body = formatPermissionReportBody({
      requestId: "perm-q1",
      childSessionId: "child-1",
      toolName: "shell",
      subjects: [{ kind: "shell", target: "pnpm install\n  --frozen-lockfile=false" }],
    });
    const [first, ...rest] = body.split("\n");
    expect(first).toBe("命令 pnpm install --frozen-lockfile=false");
    expect(first).not.toContain("requestId");
    expect(first).not.toMatch(/等待/);
    expect(rest).toEqual(["工具：shell", "requestId: perm-q1", "childSessionId: child-1"]);
  });

  it("permission：多个主体用顿号连接，没有主体时首行退回工具名", () => {
    expect(
      formatPermissionReportBody({
        requestId: "p",
        toolName: "edit",
        subjects: [
          { kind: "edit", target: "src/a.ts" },
          { kind: "network", target: "example.com" },
        ],
      }).split("\n")[0],
    ).toBe("修改 src/a.ts、网络请求 example.com");
    expect(
      formatPermissionReportBody({ requestId: "p", toolName: "x", subjects: [] }).split("\n")[0],
    ).toBe("x");
  });

  it("question：首行是题目，requestId 在最后一行", () => {
    const body = formatQuestionReportBody({
      requestId: "q-7",
      questions: [{ question: "选择验收方式" }, { question: "是否需要截图" }],
    });
    expect(body.split("\n")).toEqual(["选择验收方式", "是否需要截图", "requestId: q-7"]);
  });
});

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

describe("会话回报格式", () => {
  it("保留整个最终消息的全部文本块，只压缩此前过程到 300 字", () => {
    const assistant = (seq: number, texts: string[]): DurableEvent<"message.assistant"> => ({
      type: "message.assistant",
      sessionId: "target",
      seq,
      time: "2026-11-30T00:00:00Z",
      turnId: "target-turn",
      payload: {
        messageId: `assistant-${seq}`,
        model: { provider: "fake", model: "fake-1" },
        toolCalls: [],
        finishReason: "stop",
        content: texts.map((text) => ({ type: "text", text })),
      },
    });
    const conclusion = "第一部分最终结论".repeat(100);
    const second = "第二部分最终结论";
    expect(
      formatSessionFinal(
        [assistant(1, ["过".repeat(500)]), assistant(2, [conclusion, second])],
        "target-turn",
      ),
    ).toBe(`${"过".repeat(300)}…\n\n${conclusion}\n${second}`);
  });

  it("中文超长正文按 UTF-8 小于等于 64KB，闭合格式与全文提示仍保留", () => {
    const output = formatSessionReport(
      "target",
      [fixtures.created],
      { fromSessionId: "source", dispatchId: "dispatch-1" },
      "final",
      "idle",
      "多字节中文🙂".repeat(20_000),
      "done",
    );
    const text = output.content[0]?.type === "text" ? output.content[0].text : "";
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(text).toMatch(/^<session-report .* outcome="done">\n/);
    expect(text).toMatch(/…\n<\/session-report>\n可用 session_read 读取全文。$/);
    expect(text).not.toContain("�");
  });
});
