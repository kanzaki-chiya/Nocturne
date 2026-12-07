import { mkdir, mkdtemp, readFile, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, assert, expect, it, vi } from "vitest";
import { removeTempDirs } from "../../../scripts/test/process-cleanup.mjs";
import { createRuntime, FakeProvider, type ExternalAgentConnector } from "../src/index.js";
import {
  decodeDurableEvent,
  IMAGE_MAX_BYTES,
  replaySessionView,
  type DurableEvent,
} from "../src/protocol/index.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTskAAAAASUVORK5CYII=",
  "base64",
);
const binaryMessage = "Showing binary file of type image/jpeg";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTempDirs(roots.splice(0));
});

async function runExternal(
  updates: Record<string, unknown>[] | ((root: string) => Promise<Record<string, unknown>[]>),
) {
  const root = await mkdtemp(path.join(tmpdir(), "nct-external-images-"));
  roots.push(root);
  const home = path.join(root, "home");
  const sessionsDir = path.join(home, "sessions");
  await mkdir(home);
  vi.stubEnv("NOCTURNE_HOME", home);
  const notifications = typeof updates === "function" ? await updates(root) : updates;
  const connector: ExternalAgentConnector = {
    run: vi.fn(async () => {
      throw new Error("unexpected subagent call");
    }),
    probe: vi.fn(async () => {
      throw new Error("unexpected probe");
    }),
    async openSession({ onUpdate }) {
      return {
        externalSessionId: "fixture",
        configOptions: [],
        alive: true,
        async prompt() {
          for (const update of notifications) await onUpdate(update);
          return { stopReason: "end_turn" };
        },
        setConfigOption: async () => [],
        cancel: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        close: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      };
    },
  };
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir,
    providers: [new FakeProvider({ scripts: [] })],
    externalAgents: connector,
    externalAgentConfigs: [
      {
        name: "antigravity",
        command: "unused",
        args: [],
        enabled: true,
        managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
      },
    ],
  });
  try {
    const session = await runtime.createSession({
      agent: { recipe: "antigravity" },
      model: "fixture-model",
    });
    const sessionId = session.id;
    await session.submit({ text: "Read the fixture" });
    await session.close();
    const log = await readFile(path.join(sessionsDir, `${sessionId}.jsonl`), "utf8");
    const events = log.trimEnd().split("\n").map(decodeDurableEvent);
    const attachments = events.flatMap((event) =>
      event.type === "external.update" ? (event.payload.attachments ?? []) : [],
    );
    const downloaded = await Promise.all(
      attachments.map(({ file }) => runtime.readSessionAttachment({ sessionId, file })),
    );
    const entries = replaySessionView(events).entries.filter((entry) => entry.kind === "tool");
    expect(entries).toHaveLength(1);
    return { events, log, attachments, downloaded, entry: entries[0] };
  } finally {
    await runtime.close();
  }
}

const resultText = { type: "content", content: { type: "text", text: binaryMessage } };

function completedRead(file: string): Record<string, unknown> {
  const location = process.platform === "win32" ? `/${file.replaceAll("\\", "/")}` : file;
  return {
    sessionUpdate: "tool_call_update",
    toolCallId: "read-1",
    status: "completed",
    kind: "read",
    locations: [{ path: location }],
    content: [resultText],
    rawOutput: binaryMessage,
  };
}

it("ACP 图片结算时落盘，日志保留块元数据和文本", async () => {
  const image = {
    type: "image",
    mimeType: "image/png",
    data: png.toString("base64"),
    uri: "fixture:image",
  };
  const update = {
    sessionUpdate: "tool_call",
    toolCallId: "image-1",
    kind: "other",
    status: "completed",
    content: [{ type: "content", content: image, _meta: { fixture: true } }, resultText],
  };
  const { events, log, attachments, downloaded, entry } = await runExternal([update]);
  expect(attachments).toEqual([
    expect.objectContaining({ mimeType: "image/png", width: 1, height: 1 }),
  ]);
  assert(downloaded[0] !== undefined);
  expect(Buffer.from(downloaded[0].data)).toEqual(png);
  expect(entry?.result).toMatchObject({ status: "ok", modelContent: binaryMessage, attachments });
  const persisted = events.find((event) => event.type === "external.update");
  expect(persisted?.payload).toMatchObject({
    update: {
      ...update,
      content: [
        {
          type: "content",
          content: { type: "image", mimeType: "image/png", uri: "fixture:image" },
          _meta: { fixture: true },
        },
        resultText,
      ],
    },
  });
  expect(log).not.toContain(image.data);
  expect(update.content[0]?.content).toHaveProperty("data", image.data);
});

it("read 结算时按文件内容保存 locations 指向的图片，支持稀疏更新", async () => {
  const result = await runExternal(async (root) => {
    const file = path.join(root, "hi_3.jpg");
    await writeFile(file, png);
    const { kind, locations, ...completion } = completedRead(file);
    return [
      { sessionUpdate: "tool_call", toolCallId: "read-1", status: "in_progress", kind, locations },
      completion,
    ];
  });
  expect(result.attachments).toEqual([
    expect.objectContaining({
      file: "img-1.png",
      label: "hi_3.jpg",
      mimeType: "image/png",
      source: "read",
    }),
  ]);
  assert(result.downloaded[0] !== undefined);
  expect(Buffer.from(result.downloaded[0].data)).toEqual(png);
  expect(result.entry?.result).toMatchObject({
    status: "ok",
    modelContent: binaryMessage,
    attachments: result.attachments,
  });
});

it.each(["non-image", "missing", "too-many-bytes", "too-many-pixels", "corrupt"])(
  "read 跳过 %s，保留原有工具结果",
  async (kind) => {
    const { attachments, entry } = await runExternal(async (root) => {
      const file = path.join(root, "fixture.jpg");
      if (kind === "non-image") await writeFile(file, "plain text");
      if (kind === "too-many-bytes") {
        await writeFile(file, png);
        await truncate(file, IMAGE_MAX_BYTES + 1);
      }
      if (kind === "too-many-pixels") {
        const oversized = Buffer.from(png);
        oversized.writeUInt32BE(8_001, 16);
        oversized.writeUInt32BE(8_000, 20);
        await writeFile(file, oversized);
      }
      if (kind === "corrupt") await writeFile(file, png.subarray(0, 8));
      return [completedRead(file)];
    });
    expect(attachments).toEqual([]);
    expect(entry?.result).toMatchObject({
      status: "ok",
      modelContent: binaryMessage,
      output: binaryMessage,
    });
    expect(entry?.result).not.toHaveProperty("attachments");
  },
);

it("旧 external.update 日志照常回放原有文本", () => {
  const event = decodeDurableEvent(
    JSON.stringify({
      type: "external.update",
      seq: 1,
      sessionId: "old-session",
      turnId: "old-turn",
      time: "2026-12-06T07:02:00.000Z",
      payload: { recipe: "antigravity", update: completedRead("/original/hi_3.jpg") },
    }),
  );
  const entry = replaySessionView([event]).entries[0];
  assert(entry?.kind === "tool");
  expect(entry.result?.modelContent).toBe(binaryMessage);
  expect(entry.result).not.toHaveProperty("attachments");
});

it("已有原生关联的工具行只显示 tool.completed 的附件", () => {
  const envelope = { sessionId: "fixture", turnId: "turn-1", time: "2026-12-06T07:02:00.000Z" };
  const initial: DurableEvent<"external.update"> = {
    ...envelope,
    seq: 1,
    type: "external.update",
    payload: {
      recipe: "antigravity",
      update: { sessionUpdate: "tool_call", toolCallId: "read-1", status: "in_progress" },
    },
  };
  const image = {
    type: "image",
    file: "img-1.png",
    mimeType: "image/png",
    bytes: png.byteLength,
    sha256: "0".repeat(64),
    source: "mcp",
  } as const;
  const entryEvents: DurableEvent[] = [
    initial,
    {
      ...envelope,
      seq: 2,
      type: "tool.started",
      payload: {
        callId: "native-1",
        externalToolCallId: "read-1",
        name: "read",
        input: {},
        subjects: [],
        permission: { action: "allow", source: "rule" },
      },
    },
    {
      ...envelope,
      seq: 3,
      type: "tool.completed",
      payload: {
        callId: "native-1",
        name: "read",
        status: "ok",
        modelContent: "native image",
        output: undefined,
        attachments: [image],
      },
    },
    {
      ...initial,
      seq: 4,
      payload: {
        ...initial.payload,
        update: completedRead("/original/hi_3.jpg"),
        attachments: [{ ...image, file: "img-2.png", source: "read" }],
      },
    },
  ];
  const entries = replaySessionView(entryEvents).entries.filter((entry) => entry.kind === "tool");
  expect(entries).toHaveLength(1);
  expect(entries[0]?.result?.attachments).toEqual([image]);
});
