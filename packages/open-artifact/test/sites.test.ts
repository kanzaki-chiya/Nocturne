import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { createRuntime, FakeProvider, type OpenArtifactHostEvent } from "@nocturne/core";
import { startFakeDaemon } from "@open-artifact/harness-kit/testing";
import { expect, it, vi } from "vitest";
import { createOpenArtifactConnector, resolveBundledOpenArtifactRuntime } from "../src/index.js";
import type { SiteApi } from "../src/sites.js";

it("同步已授权应用源，只返回连接概要并保留断开冲突的原文", async () => {
  const fake = await startFakeDaemon();
  const application = "https://app.example.com";
  const approval = `${application}/link/device?user_code=FAKE-APPROVAL`;
  const token = "FAKE-ACCESS-TOKEN";
  const conflict = "1 artifact is published to app: art_test.";
  let connected = false;
  let published = false;
  const call = vi.fn<SiteApi>(async (method) => {
    switch (method) {
      case "remotes":
        return {
          remotes: connected
            ? [{ name: "app", host: application, signedIn: true, access_token: token, approval }]
            : [],
          cloud: { default: connected ? "app" : null },
        };
      case "remotes.add":
        return { opened: true, verification_uri_complete: approval };
      case "remotes.add.wait":
        connected = true;
        return { status: "done", user: { name: "Owner" }, access_token: token };
      case "remotes.remove":
        if (published) return { code: "conflict", message: conflict };
        connected = false;
        return { removed: "app" };
      case "cloud.settings":
        return { cloud: { default: "app", publish: "manual" } };
      default:
        throw new Error("unexpected API method");
    }
  });
  const log = vi.fn();
  const connector = createOpenArtifactConnector({
    home: fake.home,
    autoStart: false,
    siteApi: call,
    log,
  });
  const updateSites = connector.sites;
  if (!updateSites) throw new Error("Sites API unavailable");
  const events: OpenArtifactHostEvent[] = [];
  connector.bindRuntime?.({
    onHostEvent: (event) => events.push(event),
    onWake: async () => ({ status: "failed" }),
  });
  try {
    const start = await updateSites({ action: "connect", address: application });
    expect(start).toEqual({ sites: [], pending: "app" });
    expect(await connector.getEmbedOrigins()).toEqual([fake.url]);
    expect(call).toHaveBeenCalledWith("remotes.add", {
      name: "app",
      host: application,
      browse: true,
    });
    const done = await updateSites({ action: "wait", name: "app" });
    expect(done).toEqual({ sites: [{ name: "app", origin: application, isDefault: true }] });
    expect(await connector.getEmbedOrigins()).toEqual([fake.url, application]);
    expect(events.at(-1)).toEqual({ kind: "origins", allowedOrigins: [fake.url, application] });
    await updateSites({ action: "default", name: "app" });
    expect(call).toHaveBeenCalledWith("cloud.settings", { default: "app" });
    published = true;
    await expect(updateSites({ action: "disconnect", name: "app" })).rejects.toThrow(conflict);
    expect(call).toHaveBeenCalledWith("remotes.remove", { name: "app" });
    expect(await connector.getEmbedOrigins()).toContain(application);
    published = false;
    await updateSites({ action: "disconnect", name: "app" });
    expect(await connector.getEmbedOrigins()).toEqual([fake.url]);
    expect(events.at(-1)).toEqual({ kind: "origins", allowedOrigins: [fake.url] });
    const output = JSON.stringify({ start, done, events, logs: log.mock.calls });
    expect(output).not.toContain(approval);
    expect(output).not.toContain(token);
  } finally {
    connector.close();
    await fake.close();
  }
});

it("模型工具保留创建动作，拒绝站点发布参数", async () => {
  const connector = createOpenArtifactConnector();
  const tools = connector.tools({ mainSession: true });
  expect(tools.map((tool) => tool.name)).toEqual(["Artifact", "ArtifactData", "ArtifactComments"]);
  const artifact = tools.find((tool) => tool.name === "Artifact");
  if (!artifact) throw new Error("Artifact tool unavailable");
  expect(JSON.stringify(artifact.inputSchema)).not.toMatch(/"share"|"unpublish"|"cloud"/);
  expect(artifact.description).not.toMatch(/remote list|Share panel|open-artifact publish/);
  expect(await artifact.execute({ action: "share", cloud: "app" }, {} as never)).toMatchObject({
    status: "error",
  });
  connector.close();
});

it("三个随包版本一致，实际 daemon 与模型 shell 拒绝站点发布", async () => {
  const require = createRequire(import.meta.url);
  const installed = require.resolve("@open-artifact/cli/package.json");
  const bundled = resolveBundledOpenArtifactRuntime(dirname(installed));
  if (!bundled) throw new Error("Bundled CLI unavailable");
  for (const name of ["cli", "harness-kit", "protocol"]) {
    const manifest = require(`@open-artifact/${name}/package.json`) as { version: string };
    expect(manifest.version).toBe("0.19.2");
  }
  const root = await mkdtemp(join(tmpdir(), "nct-oa-shell-"));
  const home = join(root, "oa-home");
  vi.stubEnv("NOCTURNE_HOME", join(root, "nocturne"));
  vi.stubEnv("OPEN_ARTIFACT_HOME", home);
  const daemonProcesses: ChildProcess[] = [];
  const connector = createOpenArtifactConnector({
    embedMode: "none",
    home,
    runtimeDir: bundled.dir,
    daemon: {
      bin: bundled.entry,
      timeoutMs: 6_000,
      env: {
        ...process.env,
        OPEN_ARTIFACT_PORT: "0",
        OPEN_ARTIFACT_BROWSER: "none",
        OPEN_ARTIFACT_REMOTE: "",
      },
      spawn(start) {
        const child = spawn(process.execPath, [start.bin, ...start.args], {
          env: start.env,
          stdio: "ignore",
        });
        daemonProcesses.push(child);
        return child;
      },
    },
  });
  let calls = 0;
  const prefix =
    process.platform === "win32"
      ? `& { $env:OPEN_ARTIFACT_HOME='${home}'; & `
      : `OPEN_ARTIFACT_HOME='${home}' `;
  const command = `${prefix}"${process.execPath}" "${bundled.entry}" publish art_test --remote app${process.platform === "win32" ? " }" : ""}`;
  const provider = new FakeProvider({
    handler: async () =>
      calls++ === 0
        ? [
            { type: "tool_call", toolCallId: "publish-test", name: "shell", input: { command } },
            { type: "finish", reason: "tool_calls" },
          ]
        : [{ type: "finish", reason: "stop" }],
  });
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir: join(root, "sessions"),
    providers: [provider],
    openArtifact: connector,
    interactive: false,
    permissions: { autoApproveAsk: true },
  });
  try {
    const session = await runtime.createSession({
      model: "fake/fake-1",
      permissionPreset: "auto-edit",
    });
    const submit = session.submit({ text: "Run the test command" });
    try {
      await vi.waitFor(
        () => {
          const completed = session
            .durableEvents()
            .find((event) => event.type === "tool.completed" && event.payload.name === "shell");
          expect(JSON.stringify(completed)).toContain("Publishing an artifact to a site");
          expect(JSON.stringify(completed)).toContain("nocturne");
        },
        { timeout: 10_000 },
      );
    } finally {
      session.interrupt();
      await submit;
    }
    expect(daemonProcesses.some((child) => child.pid && child.exitCode === null)).toBe(true);
  } finally {
    await runtime.close();
    await Promise.all(
      daemonProcesses.map(async (child) => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill();
        await exited;
      }),
    );
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
