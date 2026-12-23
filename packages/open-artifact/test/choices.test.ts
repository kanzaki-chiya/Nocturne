/** present_options 与 present_result（ADR-0151） */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPlatform,
  createRuntime,
  FakeProvider,
  type ToolContext,
  type ToolDefinition,
} from "@nocturne/core";
import { expect, it, onTestFinished } from "vitest";
import { createChoiceTools } from "../src/choices.js";
import { createOpenArtifactConnector } from "../src/index.js";

type Args = Record<string, unknown>;
const platform = createPlatform();
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function lab() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "nct-choices-")));
  const cwd = join(root, "work");
  await mkdir(cwd);
  const children: ChildProcess[] = [];
  const connector = createOpenArtifactConnector({
    home: join(root, "oa"),
    daemon: {
      env: { ...process.env, OPEN_ARTIFACTS_HOME_WORKSPACE: join(root, "files") },
      spawn(start) {
        const child = spawn(process.execPath, [start.bin, ...start.args], {
          env: start.env,
          stdio: "ignore",
          windowsHide: true,
        });
        children.push(child);
        return child;
      },
    },
  });
  onTestFinished(async () => {
    connector.close();
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await done;
      }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const context = (signal = AbortSignal.timeout(30_000)) =>
    ({
      sessionId: "choices",
      cwd,
      workspaceRoot: cwd,
      signal,
      paths: platform.paths,
      fs: platform.fs,
      subjects: [],
    }) as unknown as ToolContext;
  const run = (tool: ToolDefinition, args: unknown, signal?: AbortSignal) =>
    Promise.resolve(tool.execute(args, context(signal)));
  const artifact = async (args: Args) => {
    const result = await run(named(connector.tools({ mainSession: true }), "Artifact"), args);
    if (result.status !== "ok") throw Error(result.modelContent);
    return result.output as Args;
  };
  const urls = async () =>
    ((await artifact({ action: "list" })).artifacts as { url: string }[]).map(({ url }) => url);
  return { root, cwd, connector, run, artifact, urls };
}

function named(tools: ToolDefinition[], name: string): ToolDefinition {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw Error(`Missing ${name}`);
  return tool;
}

const offline = () => {
  const connector = createOpenArtifactConnector({ autoStart: false });
  onTestFinished(() => connector.close());
  return connector;
};

const option = (name: string, more: Args = {}) => ({ name, html: `<p>${name}</p>`, ...more });
const group = (name: string, options: Args[] = [option("甲"), option("乙")], more: Args = {}) => ({
  name,
  width: 320,
  height: 200,
  options,
  ...more,
});
const input = (...groups: Args[]) => ({ title: "账单页方案", groups });

it("只有主会话有这两个工具，外部模型可见，不进代码模式", () => {
  const connector = offline();
  const names = (mainSession: boolean) => connector.tools({ mainSession }).map((t) => t.name);
  const added = ["present_options", "present_result"];
  expect(names(true)).toEqual(expect.arrayContaining(added));
  for (const name of added) {
    expect(names(false)).not.toContain(name);
    expect(named(connector.tools({ mainSession: true }), name).traits).toMatchObject({
      externalAgentExposed: true,
      codeCallable: false,
      mutates: true,
    });
  }
});

it("present_options 拒绝不合规的输入", () => {
  const tool = named(offline().tools({ mainSession: true }), "present_options");
  const check = (value: unknown) => tool.validateInput?.(value as never);
  expect(check(input(group("列表")))).toBeUndefined();
  expect(
    check(input(group("列表", [option("甲", { recommended: true }), option("乙")]), group("汇总"))),
  ).toBeUndefined();
  for (const [bad, reason] of [
    [input(group("列表", [{ name: "甲", html: "x", file: "a.png" }, option("乙")])), "exactly one"],
    [input(group("列表", [{ name: "甲" }, option("乙")])), "exactly one"],
    [input(group("列表", [{ name: "甲", file: "a.gif" }, option("乙")])), "file must be"],
    [input(group("列表", [option("甲")])), "at least two"],
    [
      input(
        group("列表", [option("甲", { recommended: true }), option("乙", { recommended: true })]),
      ),
      "at most one",
    ],
    [input(group("列表"), group(" 列表\n")), "Two groups"],
    [input(group("列表", [option("甲"), option("甲 ")])), "two options"],
    [input(group("\n")), "group name is empty"],
    [input(group("列表", undefined, { width: 0 })), "width and height"],
    [input(group("列表", undefined, { height: 1.5 })), "width and height"],
    [input(), "groups is empty"],
    [{ ...input(group("列表")), title: " " }, "title is empty"],
  ] as const)
    expect(check(bad), JSON.stringify(bad)).toContain(reason);
});

it("固定文字恰好 2048 字节可用，多一个字节拒绝", () => {
  const tool = named(offline().tools({ mainSession: true }), "present_options");
  // 「g：<方案名>。」：组名 1 字节，两个标点各 3 字节
  const named2048 = (bytes: number) =>
    input(group("g", [option("x".repeat(bytes - 7)), option("乙")]));
  expect(tool.validateInput?.(named2048(2048) as never)).toBeUndefined();
  expect(tool.validateInput?.(named2048(2049) as never)).toContain("2049 bytes");
  // 汉字按 3 字节算，两行之间的换行也算：2 × (3 + 3 + 1011 + 3) + 1 = 2041，再加两个 3 字节字符共 2047
  const wide = (extra: string) =>
    input(
      group("甲", [option("字".repeat(337)), option("乙")]),
      group("乙", [option("字".repeat(337) + extra), option("乙")]),
    );
  expect(tool.validateInput?.(wide("字字") as never)).toBeUndefined();
  expect(tool.validateInput?.(wide("字字字") as never)).toContain("2050 bytes");
});

it("权限主体与新建 Artifact 相同，每个文件另加读取", () => {
  const tools = offline().tools({ mainSession: true });
  const cwd = tmpdir();
  const scope = { cwd, workspaceRoot: cwd, paths: platform.paths };
  const outside = join(cwd, "..", "elsewhere.png");
  const create = named(tools, "Artifact").permissionSubjects(
    { action: "publish", type_url: "open-artifacts://type/page", title: "t" },
    scope,
  );
  expect(
    named(tools, "present_options").permissionSubjects(
      input(
        group("列表", [option("甲"), { name: "乙", file: "b.png" }, { name: "丙", file: outside }]),
      ),
      scope,
    ),
  ).toEqual([
    ...create,
    { kind: "read", target: platform.paths.resolve(cwd, "b.png") },
    { kind: "read", target: platform.paths.resolve(cwd, outside) },
  ]);
  expect(
    named(tools, "present_result").permissionSubjects(
      {
        title: "t",
        options_url: "open-artifacts://artifact/art_a",
        groups: [{ name: "a", file: "r.png" }],
      },
      scope,
    ),
  ).toEqual([...create, { kind: "read", target: platform.paths.resolve(cwd, "r.png") }]);
});

it("真实 daemon：建立方案页，提交后按选中的内容建立核对页", async () => {
  const { cwd, connector, run, artifact, urls } = await lab();
  const tools = connector.tools({ mainSession: true });
  const [present, verify] = [named(tools, "present_options"), named(tools, "present_result")];
  const title = '</title><script>alert(1)</script>"\n账单';
  const evil = '</script><script>alert(2)</script>"';
  const source =
    '<h1>表格 €😀</h1><img src="side.png"><script src="https://cdn.invalid/a.js"></script>\r\n';
  await writeFile(join(cwd, "table.html"), source);
  await writeFile(join(cwd, "shot.png"), PNG);
  await writeFile(join(cwd, "fake.png"), "<html>not an image</html>");

  const fake = await run(
    present,
    input(group("列表", [option("甲"), { name: "乙", file: "fake.png" }])),
  );
  expect(fake).toMatchObject({ status: "error", error: { code: "invalid_input" } });
  const missing = await run(
    present,
    input(group("列表", [option("甲"), { name: "乙", file: "no.png" }])),
  );
  expect(missing).toMatchObject({ status: "error", error: { code: "file_not_found" } });
  expect(await urls()).toEqual([]);

  const made = await run(present, {
    title,
    groups: [
      group("列表", [option("按天", { recommended: true }), { name: "表格", file: "table.html" }]),
      group(evil, [option(evil), { name: "图", file: "shot.png" }]),
    ],
  });
  expect(made.status).toBe("ok");
  expect(made.artifact).toMatchObject({ type: "page", open: true });
  const url = (made.output as { url: string }).url;
  expect(made.modelContent).toContain("End your turn");
  expect(made.modelContent).toContain('"列表 / 表格": "side.png"');
  expect(made.modelContent).toContain("side.png");
  expect(made.modelContent).toContain("https://cdn.invalid/a.js");
  expect(made.modelContent).not.toMatch(/https?:\/\/(127\.0\.0\.1|localhost)/);

  const { root } = (await artifact({ action: "read", url })) as { root: string };
  const page = await readFile(join(root, "index.html"), "utf8");
  expect(page).toContain(
    '<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;" 账单</title>',
  );
  expect(page).not.toContain("alert(2)");
  expect(await readFile(join(root, "options/g1-2.html"), "utf8")).toBe(source);
  expect(await readFile(join(root, "options/g2-2.png"))).toEqual(PNG);

  const submit = (doc: unknown) =>
    artifact({
      action: "publish",
      url,
      open: "never",
      files: { "submission.json": typeof doc === "string" ? doc : JSON.stringify(doc) },
    });
  const picks = (first: unknown, second: unknown, more: Args = {}) => ({
    version: 1,
    state: "sent",
    groups: [
      { name: "列表", choice: first, comment: "" },
      { name: evil, choice: second, comment: "" },
    ],
    ...more,
  });
  const result = (names = ["列表", evil], options_url = url) =>
    run(verify, {
      title: "核对",
      options_url,
      groups: names.map((name) => ({ name, html: "<p>成品</p>" })),
    });
  const code = async (...args: Parameters<typeof result>) => {
    const response = await result(...args);
    return response.status === "error" ? response.error.code : response.status;
  };

  expect(await code()).toBe("not_submitted");
  await submit(picks("表格", "图", { state: "pending" }));
  expect(await code()).toBe("not_submitted");
  await submit(picks("表格", "图", { version: 2 }));
  expect(await code()).toBe("not_submitted");
  await submit("{ bad");
  expect(await code()).toBe("not_submitted");
  await submit(`${JSON.stringify(picks("表格", "图"))}${" ".repeat(1024 * 1024)}`);
  expect(await code()).toBe("not_submitted");
  for (const choice of ["不存在", "../../secret", "g1-2.html", 1, null, { type: "html" }]) {
    await submit(picks(choice, "图"));
    expect(await code(), String(choice)).toBe("invalid_submission");
  }

  // 多带的路径和类型不起作用
  await submit({
    ...picks("表格", "图"),
    groups: picks("表格", "图").groups.map((entry) => ({
      ...entry,
      file: "../../secret.html",
      type: "../../secret",
    })),
  });
  expect(await code(["列表"])).toBe("invalid_input");
  const extra = await result(["列表", evil, "多出来的"]);
  expect(extra).toMatchObject({ status: "error", error: { code: "invalid_input" } });
  expect(extra.modelContent).toContain("多出来的");

  const done = await result([evil, "列表"]);
  expect(done).toMatchObject({ status: "ok", artifact: { type: "page", open: true } });
  const checkUrl = (done.output as { url: string }).url;
  const check = (await artifact({ action: "read", url: checkUrl })) as { root: string };
  expect(await readFile(join(check.root, "options/g1-1.html"))).toEqual(Buffer.from(source));
  expect(await readFile(join(check.root, "options/g2-1.png"))).toEqual(PNG);
  expect(await readFile(join(check.root, "options/g1-2.html"), "utf8")).toBe("<p>成品</p>");

  // 核对页和普通页面都不是方案页
  expect(await code(undefined, checkUrl)).toBe("not_options_page");
  const plain = await artifact({
    action: "publish",
    type_url: "open-artifacts://type/page",
    title: "普通页面",
    open: "never",
  });
  expect(await code(undefined, plain.url as string)).toBe("not_options_page");
  expect((await urls()).sort()).toEqual([url, checkUrl, plain.url].sort());
});

it("第二次写入失败或执行中被中断时，只删除刚建立的作品", async () => {
  const { connector, run, artifact, urls } = await lab();
  const kept = (
    await artifact({
      action: "publish",
      type_url: "open-artifacts://type/page",
      title: "账单页方案",
      open: "never",
    })
  ).url;
  expect(connector.tools({ mainSession: true })).not.toHaveLength(0);

  const attempt = async (
    during: (args: Args) => Promise<Args | undefined>,
    signal?: AbortSignal,
  ) => {
    const actions: unknown[] = [];
    const tool = named(
      createChoiceTools({
        knownArtifacts: new Map(),
        async callTool(_name: string, args: Args) {
          actions.push(args.action);
          return (await during(args)) ?? (await artifact(args));
        },
      } as unknown as Parameters<typeof createChoiceTools>[0]),
      "present_options",
    );
    return { result: await run(tool, input(group("列表")), signal), actions };
  };

  const failed = await attempt(async (args) =>
    args.files ? { error: { code: "write_failed", message: "disk full" } } : undefined,
  );
  expect(failed.result).toMatchObject({ status: "error", error: { code: "write_failed" } });
  expect(failed.actions).toEqual(["publish", "publish", "delete"]);
  expect(await urls()).toEqual([kept]);

  for (const [when, actions] of [
    ["create", ["publish", "delete"]],
    ["write", ["publish", "publish", "delete"]],
  ] as const) {
    const stop = new AbortController();
    const stopped = await attempt(async (args) => {
      if (args.action !== "publish" || (when === "write") !== Boolean(args.files)) return undefined;
      const done = await artifact(args);
      stop.abort();
      return done;
    }, stop.signal);
    expect(stopped.result).toMatchObject({ status: "error", error: { code: "cancelled" } });
    expect(stopped.actions).toEqual(actions);
    expect(await urls()).toEqual([kept]);
  }

  const refused = await attempt(async () => ({ error: { code: "not_granted", message: "no" } }));
  expect(refused.actions).toEqual(["publish"]);
  expect(await urls()).toEqual([kept]);
});

it("只读预设拒绝，工作区外的文件要确认；定时任务和子代理看不到这两个工具", async () => {
  const { root, cwd, connector, urls } = await lab();
  await writeFile(join(root, "outside.png"), PNG);
  const offered: string[][] = [];
  const finish = (text: string) => [
    { type: "text_delta" as const, text },
    { type: "finish" as const, reason: "stop" as const },
  ];
  const call = (name: string, args: unknown) => [
    { type: "tool_call" as const, name, input: args, toolCallId: `c${offered.length}` },
    { type: "finish" as const, reason: "tool_calls" as const },
  ];
  let next: ReturnType<typeof call> | undefined;
  const provider = new FakeProvider({
    handler: (request) => {
      offered.push((request.tools ?? []).map((tool) => tool.name));
      const now = next ?? finish("好");
      next = undefined;
      return now;
    },
  });
  const runtime = await createRuntime({
    cwd,
    workspaceRoot: cwd,
    sessionsDir: join(root, "sessions"),
    providers: [provider],
    openArtifact: connector,
    interactive: true,
  });
  try {
    const model = "fake/fake-1";
    const args = input(
      group("列表", [option("甲"), { name: "乙", file: join(root, "outside.png") }]),
    );
    const readonly = await runtime.createSession({ model, permissionPreset: "read-only" });
    next = call("present_options", input(group("列表")));
    await readonly.submit({ text: "看几种方案" });
    const statuses = (session: typeof readonly) =>
      session
        .durableEvents()
        .flatMap((e) => (e.type === "tool.completed" ? [e.payload.status] : []));
    expect(statuses(readonly)).toEqual(["denied"]);
    expect(offered[0]).toEqual(expect.arrayContaining(["present_options", "present_result"]));

    const session = await runtime.createSession({ model, permissionPreset: "auto-edit" });
    const asked: string[] = [];
    let decision: "deny" | "allow" = "deny";
    session.subscribe((e) => {
      if (e.type !== "permission.requested") return;
      asked.push(...e.payload.subjects.map((s) => `${s.kind} ${s.target}`));
      void session.respondPermission(e.payload.requestId, { decision });
    });
    next = call("present_options", args);
    await session.submit({ text: "看几种方案" });
    expect(asked).toContain(`read ${join(root, "outside.png")}`);
    expect(statuses(session)).toEqual(["denied"]);
    decision = "allow";
    next = call("present_options", args);
    await session.submit({ text: "可以读" });
    expect(statuses(session)).toEqual(["denied", "ok"]);
    expect(await urls()).toHaveLength(1);

    offered.length = 0;
    const scheduled = await runtime.createSession({
      model,
      schedule: { taskId: "t1", scheduledAt: new Date().toISOString(), trigger: "manual" },
    });
    await scheduled.submit({ text: "定时" });
    next = call("task", { task: "只回一句话" });
    const parent = await runtime.createSession({ model, permissionPreset: "auto-edit" });
    parent.subscribe((e) => {
      if (e.type === "permission.requested")
        void parent.respondPermission(e.payload.requestId, { decision: "allow" });
    });
    await parent.submit({ text: "派一个子代理" });
    expect(offered.length).toBeGreaterThanOrEqual(4);
    const without = offered.filter((names) => !names.includes("present_options"));
    // 定时任务一次、子代理一次；父会话派出前后的两次都有
    expect(without).toHaveLength(offered.length - 2);
    for (const names of without) expect(names).not.toContain("present_result");
    expect(offered[0]).not.toContain("present_options");
  } finally {
    await runtime.close();
  }
});
