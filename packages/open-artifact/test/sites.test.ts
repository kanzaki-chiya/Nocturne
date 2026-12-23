import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { createRuntime, FakeProvider, type OpenArtifactHostEvent } from "@nocturne/core";
import type { DurableEvent } from "@nocturne/core/protocol";
import { startFakeDaemon } from "@openartifactsai/harness-kit/testing";
import { expect, it, vi } from "vitest";
import { createOpenArtifactConnector, resolveBundledOpenArtifactRuntime } from "../src/index.js";
import type { SiteApi } from "../src/sites.js";

it("同步已授权应用源，只返回连接概要并保留断开冲突的原文", async () => {
  const fake = await startFakeDaemon();
  const application = "https://app.example.com";
  const approvalPage = `${application}/link/device`;
  const approval = `${approvalPage}?user_code=FAKE-APPROVAL`;
  const userCode = "XXXX-XXXX";
  const deviceCode = "FAKE-DEVICE-CODE";
  const warning = "Plain HTTP is enabled for this site.";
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
        return {
          opened: true,
          user_code: userCode,
          device_code: deviceCode,
          verification_uri: approvalPage,
          verification_uri_complete: approval,
          warning,
        };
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
    expect(start).toEqual({ sites: [], pending: "app", userCode, warning });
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
    expect(output).not.toMatch(/device_code|verification_uri/);
    expect(output).not.toContain(deviceCode);
    expect(output).not.toContain(approvalPage);
    expect(output).not.toContain(approval);
    expect(output).not.toContain(token);
    expect(JSON.stringify({ done, events, logs: log.mock.calls })).not.toContain(userCode);
  } finally {
    connector.close();
    await fake.close();
  }
});

it("模型工具保留创建动作，拒绝站点发布参数", async () => {
  const connector = createOpenArtifactConnector();
  const tools = connector.tools({ mainSession: true });
  expect(tools.map((tool) => tool.name)).toEqual([
    "Artifact",
    "ArtifactData",
    "ArtifactComments",
    "present_options",
    "present_result",
  ]);
  const artifact = tools.find((tool) => tool.name === "Artifact");
  if (!artifact) throw new Error("Artifact tool unavailable");
  expect(JSON.stringify(artifact.inputSchema)).not.toMatch(/"share"|"unpublish"|"cloud"/);
  expect(artifact.description).not.toMatch(/remote list|Share panel|open-artifact publish/);
  expect(await artifact.execute({ action: "share", cloud: "app" }, {} as never)).toMatchObject({
    status: "error",
  });
  connector.close();
});

it.each(["idle", "pending", "rejected"])(
  "Open Artifact 连接为 %s 时，前台、后台和子代理 shell 独立执行并继承各自的会话标识",
  async (state) => {
    const root = await mkdtemp(join(tmpdir(), "nct-oa-independent-shell-"));
    vi.stubEnv("NOCTURNE_HOME", join(root, "nocturne"));
    const unavailable = new Error("Test harness unavailable");
    const startup = Promise.withResolvers<never>();
    const harnessFactory = vi.fn(async () => {
      if (state === "rejected") throw unavailable;
      return startup.promise;
    });
    const connector = createOpenArtifactConnector({ home: join(root, "oa"), harnessFactory });
    const command = `${process.platform === "win32" ? "& " : ""}"${process.execPath}" -e "console.log('shell-session='+process.env.NOCTURNE_SESSION_ID)"`;
    const done = { type: "finish", reason: "tool_calls" } as const;
    let parentStarted = false;
    let childStarted = false;
    const provider = new FakeProvider({
      handler: (request) => {
        if (request.tools.some((tool) => tool.name === "finish")) {
          if (childStarted) {
            return [
              {
                type: "tool_call",
                toolCallId: "finish",
                name: "finish",
                input: { result: "done" },
              },
              done,
            ];
          }
          childStarted = true;
          return [
            { type: "tool_call", toolCallId: "child-shell", name: "shell", input: { command } },
            done,
          ];
        }
        if (parentStarted)
          return [
            { type: "text_delta", text: "done" },
            { type: "finish", reason: "stop" },
          ];
        parentStarted = true;
        return [
          { type: "tool_call", toolCallId: "foreground", name: "shell", input: { command } },
          {
            type: "tool_call",
            toolCallId: "background",
            name: "shell",
            input: { command, background: true },
          },
          {
            type: "tool_call",
            toolCallId: "task",
            name: "task",
            input: { task: "Run the test command" },
          },
          done,
        ];
      },
    });
    const runtime = await createRuntime({
      cwd: root,
      sessionsDir: join(root, "sessions"),
      providers: [provider],
      openArtifact: connector,
      shell: { background: true },
      interactive: false,
      permissions: { autoApproveAsk: true },
    });
    let connection: Promise<unknown> | undefined;
    try {
      const session = await runtime.createSession({
        model: "fake/fake-1",
        permissionPreset: "auto-edit",
      });
      expect(harnessFactory).not.toHaveBeenCalled();
      if (state !== "idle") {
        connection = connector
          .resolveLocalUrl("open-artifact://artifact/art_test")
          .catch((error: unknown) => error);
        expect(harnessFactory).toHaveBeenCalledTimes(1);
        if (state === "rejected") expect(await connection).toBe(unavailable);
      }
      const submission = session.submit({ text: "Run the shell checks" });
      try {
        await vi.waitFor(
          async () => {
            const calls = session
              .durableEvents()
              .filter((event) => event.type === "tool.completed");
            const foreground = calls.find(
              (event) =>
                event.payload.name === "shell" &&
                event.payload.modelContent?.includes(`shell-session=${session.id}`),
            );
            expect(foreground?.payload.status).toBe("ok");
            const [background] = session.shellTasks();
            expect(background).toMatchObject({ status: "exited", exitCode: 0 });
            if (!background) throw new Error("Missing background command");
            expect(await readFile(background.logPath, "utf8")).toContain(
              `shell-session=${session.id}`,
            );
            const task = calls.find((event) => event.payload.name === "task");
            expect(task?.payload.status).toBe("ok");
            const { childSessionId, childLogPath } = task?.payload.output as {
              childSessionId: string;
              childLogPath: string;
            };
            expect(childSessionId).not.toBe(session.id);
            const childEvents = (await readFile(childLogPath, "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as DurableEvent);
            const childShell = childEvents.find(
              (event) => event.type === "tool.completed" && event.payload.name === "shell",
            );
            expect(childShell).toMatchObject({
              payload: {
                status: "ok",
                modelContent: expect.stringContaining(`shell-session=${childSessionId}`),
              },
            });
          },
          { timeout: 8_000 },
        );
        expect(harnessFactory).toHaveBeenCalledTimes(state === "idle" ? 0 : 1);
      } finally {
        if (state !== "rejected" && harnessFactory.mock.calls.length > 0)
          startup.reject(unavailable);
        session.interrupt();
        await submission;
      }
    } finally {
      await runtime.close();
      await connection;
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
  20_000,
);

it("三个随包版本一致，实际 daemon 与模型 shell 拒绝发布、分享、管理站点和改设置", async ({
  onTestFinished,
}) => {
  const require = createRequire(import.meta.url);
  const installed = require.resolve("@openartifactsai/cli/package.json");
  const bundled = resolveBundledOpenArtifactRuntime(dirname(installed));
  if (!bundled) throw new Error("Bundled CLI unavailable");
  for (const name of ["cli", "harness-kit", "protocol"]) {
    const manifest = require(`@openartifactsai/${name}/package.json`) as { version: string };
    expect(manifest.version).toBe("0.34.1");
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  // Upstream agent-session.ts detects both fields from the shipped harness profiles.
  const profiles = join(bundled.dir, "vendor", "harnesses");
  for (const file of await readdir(profiles)) {
    if (!file.endsWith(".json")) continue;
    const profile = JSON.parse(await readFile(join(profiles, file), "utf8")) as {
      markers?: string[];
      sessionEnv?: string;
    };
    for (const marker of profile.markers ?? []) vi.stubEnv(marker, undefined);
    if (profile.sessionEnv) vi.stubEnv(profile.sessionEnv, undefined);
  }
  const root = await mkdtemp(join(tmpdir(), "nct-oa-shell-"));
  const home = join(root, "oa-home");
  vi.stubEnv("NOCTURNE_HOME", join(root, "nocturne"));
  vi.stubEnv("OPEN_ARTIFACT_HOME", home);
  vi.stubEnv("OPEN_ARTIFACTS_HOME", home);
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
        OPEN_ARTIFACTS_REMOTE: "",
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
  const cases = [
    ["publish art_test --remote app", "Publishing an artifact to a site"],
    ["share art_test --site local", "Sharing an artifact to the web"],
    ["site remove app", "Removing a site"],
    ["config set location home", "Changing an Open Artifacts setting"],
  ] as const;
  const prefix =
    process.platform === "win32"
      ? `& { $env:OPEN_ARTIFACTS_HOME='${home}'; & `
      : `OPEN_ARTIFACTS_HOME='${home}' `;
  const command = cases
    .map(
      ([args]) =>
        `${prefix}"${process.execPath}" "${bundled.entry}" ${args}${process.platform === "win32" ? " }" : ""}`,
    )
    .join("; ");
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
    expect(await runtime.openArtifactSites({ action: "list" })).toEqual({ sites: [] });
    expect(
      JSON.parse(await readFile(join(home, "harnesses", "nocturne.json"), "utf8")),
    ).toMatchObject({
      source: "adapter",
      sessionEnv: "NOCTURNE_SESSION_ID",
    });
    const submit = session.submit({ text: "Run the test command" });
    try {
      await vi.waitFor(
        () => {
          const completed = session
            .durableEvents()
            .find((event) => event.type === "tool.completed" && event.payload.name === "shell");
          for (const [, reason] of cases) {
            expect(completed).toMatchObject({
              payload: {
                modelContent: expect.stringMatching(
                  new RegExp(
                    `${reason}[^\\n]*agent session \\(nocturne: NOCTURNE_SESSION_ID is set\\)`,
                  ),
                ),
              },
            });
          }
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
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
