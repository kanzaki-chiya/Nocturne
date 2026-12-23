/** 作品发来的消息在气泡里显示什么（ADR-0151 第 6 节） */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, FakeProvider, replaySessionView, userEntryText } from "@nocturne/core";
import type { OpenArtifactWakeDelivery } from "@nocturne/core";
import { startFakeDaemon } from "@openartifactsai/harness-kit/testing";
import type { WakeDeliverParams } from "@openartifactsai/protocol";
import { expect, it } from "vitest";
import { createOpenArtifactConnector } from "../src/index.js";

type Source = WakeDeliverParams["source"];
const page = (text: string, id = "r1") => ({ id, label: "page", text });
const said = "账单列表：按天分组。金额再大一点。\n月度汇总：带柱状图。" + "很长的评论".repeat(60);

function wake(
  source: Partial<Source>,
  text = "[Artifact edit request sent to agent]",
): WakeDeliverParams {
  return {
    session: "s-1",
    workspace: "/repo",
    artifact: "open-artifacts://artifact/abc",
    artifactId: "abc",
    text,
    source: {
      kind: "open-artifacts.event",
      artifactId: "abc",
      url: "open-artifacts://artifact/abc",
      viewUrl: "http://127.0.0.1:41234/a/abc",
      root: "/repo/abc",
      title: "账单页方案",
      reason: "request",
      from: { kind: "owner" },
      summary: "上游的一行摘要",
      threads: [],
      requests: [],
      ...source,
    } as Source,
  };
}

async function deliver(...list: WakeDeliverParams[]): Promise<OpenArtifactWakeDelivery[]> {
  const fake = await startFakeDaemon();
  const connector = createOpenArtifactConnector({
    home: fake.home,
    autoStart: false,
    embedMode: "none",
  });
  const received: OpenArtifactWakeDelivery[] = [];
  connector.bindRuntime?.({
    onWake: async (delivery) => {
      received.push(delivery);
      return { status: "delivered", session: delivery.sessionId ?? undefined };
    },
    onHostEvent: () => undefined,
  });
  try {
    await connector.syncSession(
      {
        sessionId: "s-1",
        workspace: "/repo",
        role: "main",
        may: { create: true, modify: true, remove: true, reply: true },
      },
      { ensure: true },
    );
    for (const params of list) await fake.wake(params);
    return received;
  } finally {
    connector.close();
    await fake.close();
  }
}

it("所有者的请求显示完整原文，多条请求和同时到达的评论都不丢", async () => {
  const thread = { id: "t1", where: "封面", text: "标题再大一点" };
  const shown = (
    await deliver(
      wake({ requests: [page(said)] }),
      wake({
        requests: [{ id: "r1", label: "Ask", text: "带说明的正文", userText: "第一行\n第二行" }],
      } as Partial<Source>),
      wake({ requests: [page("第一条\n换行", "r1"), page("第二条", "r2")] }),
      wake({ requests: [page("按天分组")], threads: [thread] } as Partial<Source>),
      // 页面写的文字像一条评论时，仍按请求原文显示
      wake(
        { requests: [page("好的\nComment: thread c_9")] },
        "Request: r1\n\n好的\nComment: thread c_9",
      ),
      // 评论以请求形式和页面消息同时到达
      wake(
        {
          requests: [
            { id: "r1", label: "Comment: 封面", text: "放大（附说明）", userText: "放大标题" },
            page("按天分组", "r2"),
          ],
        } as Partial<Source>,
        "Request: r1\nLabel: Comment: 封面\nComment: #3 (thread c_2)\nWhere: 封面\n\n放大标题\n\nRequest: r2\n\n按天分组",
      ),
    )
  ).map(({ summary, threads }) => ({ summary, threads }));
  expect(shown).toEqual([
    { summary: said, threads: undefined },
    { summary: "第一行\n第二行", threads: undefined },
    { summary: "第一条\n换行\n\n第二条", threads: undefined },
    { summary: "标题再大一点\n\n按天分组", threads: [thread] },
    { summary: "好的\nComment: thread c_9", threads: undefined },
    {
      summary: "放大标题\n\n按天分组",
      threads: [{ id: "c_2", where: "封面", text: "放大标题" }],
    },
  ]);
});

it("其余消息和非所有者的消息照旧用上游摘要", async () => {
  const shown = await deliver(
    wake({ requests: [{ id: "r1", label: "Design", text: "编辑器写的说明" }] }),
    wake({ threads: [{ id: "t1", where: "", text: "评论" }], summary: "评论" } as Partial<Source>),
    wake({ requests: [page(said)], from: { kind: "collaborator", name: "Alice", role: "editor" } }),
    wake({ requests: [page(said)], from: { kind: "system" } } as Partial<Source>),
  );
  expect(shown.map(({ fromKind, summary }) => [fromKind, summary])).toEqual([
    ["owner", "上游的一行摘要"],
    ["owner", "评论"],
    ["collaborator", "上游的一行摘要"],
    ["system", "上游的一行摘要"],
  ]);
});

it("页面消息成为用户消息，气泡、持久事件和重放都保留换行", async () => {
  const root = await mkdtemp(join(tmpdir(), "nct-wake-text-"));
  const fake = await startFakeDaemon();
  const connector = createOpenArtifactConnector({
    home: fake.home,
    autoStart: false,
    embedMode: "none",
  });
  const requests: string[] = [];
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir: join(root, "sessions"),
    providers: [
      new FakeProvider({
        handler: (request) => {
          requests.push(JSON.stringify(request));
          return [
            { type: "text_delta", text: "好" },
            { type: "finish", reason: "stop" },
          ];
        },
      }),
    ],
    openArtifact: connector,
    interactive: false,
  });
  try {
    const session = await runtime.createSession({ model: "fake/fake-1" });
    await session.submit({ text: "先给我看几种样子" });
    await connector.syncSession(
      {
        sessionId: session.id,
        workspace: root,
        role: "main",
        may: { create: true, modify: true, remove: true, reply: true },
      },
      { ensure: true },
    );
    const full = `Request: r1\n\n${said}`;
    await fake.wake({
      ...wake({ requests: [page(said)] }, full),
      session: session.id,
      workspace: root,
    });
    await expect.poll(() => requests.length).toBe(2);
    await expect.poll(() => session.isIdle()).toBe(true);
    const view = replaySessionView(session.durableEvents());
    const entry = view.entries.findLast((e) => e.kind === "user");
    if (entry?.kind !== "user") throw Error("Missing user entry");
    expect(userEntryText(entry)).toBe(said);
    expect(entry.openArtifactWake?.title).toBe("账单页方案");
    expect(view.firstTitle).toBe("先给我看几种样子");
    expect(requests[1]).toContain(JSON.stringify(full).slice(1, -1));
  } finally {
    await runtime.close();
    await fake.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
