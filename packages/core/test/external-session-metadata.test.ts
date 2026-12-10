import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDirs } from "../../../scripts/test/process-cleanup.mjs";
import { createRuntime, FakeProvider, type ExternalAgentConnector } from "../src/index.js";
import { decodeDurableEvent, replaySessionView } from "../src/protocol/index.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await removeTempDirs(roots.splice(0));
});

it("持久化外部标题和斜杠命令的变更，重开后沿用最后记录并保留用户改名", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "nct-external-metadata-"));
  roots.push(root);
  const home = path.join(root, "home");
  const sessionsDir = path.join(home, "sessions");
  vi.stubEnv("NOCTURNE_HOME", home);
  const providerCall = vi.fn((): never => {
    throw new Error("外部会话不应调用原生模型");
  });
  const title = (value: string) => ({ sessionUpdate: "session_info_update", title: value });
  const commands = (description: string) => ({
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "compact", description, input: { hint: "summary" } }],
  });
  const firstCommands = commands("x".repeat(65_536));
  const changedCommands = commands("Summarize the current session");
  const usage = { sessionUpdate: "usage_update", used: 1, size: 100 };
  const connector: ExternalAgentConnector = {
    run: vi.fn(async () => {
      throw new Error("unexpected run");
    }),
    probe: vi.fn(async () => {
      throw new Error("unexpected probe");
    }),
    async openSession({ onUpdate, resumeSessionId }) {
      await Promise.all([onUpdate(firstCommands), onUpdate(structuredClone(firstCommands))]);
      await Promise.all([onUpdate(title("首个外部标题")), onUpdate(title(" 首个外部标题 "))]);
      return {
        externalSessionId: "fixture",
        configOptions: [],
        alive: true,
        async prompt() {
          await onUpdate(usage);
          await onUpdate(usage);
          if (resumeSessionId !== undefined) {
            await onUpdate(title("更新的外部标题"));
            await onUpdate(title("更新的外部标题"));
            await onUpdate(changedCommands);
            await onUpdate({
              ...changedCommands,
              availableCommands: [
                {
                  input: { hint: "summary" },
                  description: "Summarize the current session",
                  name: "compact",
                },
              ],
            });
          }
          return { stopReason: "end_turn" };
        },
        setConfigOption: async () => [],
        cancel: () => Promise.resolve(),
        close: () => Promise.resolve(),
      };
    },
  };
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir,
    providers: [new FakeProvider({ handler: providerCall })],
    externalAgents: connector,
    externalAgentConfigs: [
      {
        name: "antigravity",
        command: "unused",
        enabled: true,
        args: [],
        managedAdapter: { recipe: "antigravity", adapterVersion: "native" },
      },
    ],
  });
  try {
    const session = await runtime.createSession({
      agent: { recipe: "antigravity" },
      model: "fixture-model",
    });
    await session.submit({ text: "用户首句" });
    await session.close();
    const id = session.id;
    const listTitle = async () => (await runtime.listSessions())[0]?.firstText;
    expect(await listTitle()).toBe("首个外部标题");
    await runtime.renameSession(id, "用户指定标题");
    const resumed = await runtime.resumeSession(id);
    expect(replaySessionView(resumed.durableEvents()).externalCommands).toEqual([
      { name: "compact", description: "x".repeat(65_536) },
    ]);
    await resumed.submit({ text: "继续" });
    expect(await listTitle()).toBe("用户指定标题");
    expect(replaySessionView(resumed.durableEvents()).title).toBe("用户指定标题");
    expect((await runtime.usageStats({})).longestTurn?.sessionTitle).toBe("用户指定标题");
    await expect(runtime.forkSession(id)).rejects.toMatchObject({ code: "invalid_command" });
    await resumed.close();
    await runtime.renameSession(id, "");
    expect(await listTitle()).toBe("更新的外部标题");
    expect((await runtime.usageStats({})).longestTurn?.sessionTitle).toBe("更新的外部标题");
    expect(providerCall).not.toHaveBeenCalled();

    const log = await readFile(path.join(sessionsDir, `${id}.jsonl`), "utf8");
    const events = log.trimEnd().split("\n").map(decodeDurableEvent);
    const updates = events.flatMap((event) =>
      event.type === "external.update" ? [event.payload.update] : [],
    );
    expect(updates.filter((update) => update.sessionUpdate === "session_info_update")).toEqual([
      title("首个外部标题"),
      title("更新的外部标题"),
    ]);
    expect(
      updates.filter((update) => update.sessionUpdate === "available_commands_update"),
    ).toEqual([firstCommands, changedCommands]);
    expect(updates.filter((update) => update.sessionUpdate === "usage_update")).toHaveLength(4);
    const view = replaySessionView(events);
    expect(view.title).toBe("更新的外部标题");
    expect(view.externalCommands).toEqual([
      { name: "compact", description: "Summarize the current session" },
    ]);
  } finally {
    await runtime.close();
  }
});
