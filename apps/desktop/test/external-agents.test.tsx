import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExternalAgentOverview, ExternalSessionQuota } from "@nocturne/core/protocol";
import { probeCache, quotaCache } from "../src/external-agent-probe";
import { EXTERNAL_AGENT_PRESETS, ExternalAgentsPage } from "../src/ExternalAgentsPage";
import { fakeServer, RpcFail, withInit as initHandlers } from "./fake-server";

const withInit = (handlers: Parameters<typeof initHandlers>[0]) =>
  initHandlers({ "runtime.describeSettings": [], "runtime.listModels": [], ...handlers });

afterEach(cleanup);
const managed: ExternalAgentOverview = {
  name: "managed",
  command: "node",
  args: ["fake-acp"],
  enabled: true,
  origin: "app",
  editable: true,
  path: "home/external-agents.json",
};
const manual: ExternalAgentOverview = {
  ...managed,
  name: "manual",
  origin: "user",
  editable: false,
  path: "home/config.json",
};

/** ADR-0130：未配置的受管默认行（Core describe 合成） */
const claudeDefault: ExternalAgentOverview = {
  name: "claude-code",
  command: "",
  args: [],
  enabled: false,
  origin: "app",
  editable: false,
  managed: {
    recipe: "claude-code",
    displayName: "Claude Code",
    adapterPackage: "@agentclientprotocol/claude-agent-acp",
    adapterVersion: "0.113.0",
    installUrl: "https://code.claude.com/docs/en/setup",
    unconfigured: true,
  },
};

/** 一次性启用成功后保存的受管条目 */
const claudeConfigured: ExternalAgentOverview = {
  name: "claude-code",
  command: "node",
  args: ["C:/Users/x/.nocturne/acp-adapters/claude-code/0.113.0/node_modules/x/dist/index.js"],
  enabled: true,
  origin: "app",
  editable: true,
  managedAdapter: { recipe: "claude-code", adapterVersion: "0.113.0" },
  managed: { ...(claudeDefault.managed ?? {}), unconfigured: false } as NonNullable<
    ExternalAgentOverview["managed"]
  >,
};

/** ADR-0132：六个配方的未配置默认行（Core describe 按配方表顺序合成） */
const sixRecipeDefaults: ExternalAgentOverview[] = [
  claudeDefault,
  {
    name: "codex",
    command: "",
    args: [],
    enabled: false,
    origin: "app",
    editable: false,
    managed: {
      recipe: "codex",
      displayName: "Codex",
      adapterPackage: "@agentclientprotocol/codex-acp",
      adapterVersion: "2.12.1",
      installUrl: "https://developers.openai.com/codex/cli",
      unconfigured: true,
    },
  },
  {
    name: "opencode",
    command: "",
    args: [],
    enabled: false,
    origin: "app",
    editable: false,
    managed: {
      recipe: "opencode",
      displayName: "opencode",
      cliCommand: "opencode acp",
      installUrl: "https://opencode.ai/docs/",
      unconfigured: true,
    },
  },
  {
    name: "pi",
    command: "",
    args: [],
    enabled: false,
    origin: "app",
    editable: false,
    managed: {
      recipe: "pi",
      displayName: "Pi",
      adapterPackage: "pi-acp",
      adapterVersion: "0.0.35",
      installUrl: "https://pi.dev/",
      unconfigured: true,
    },
  },
  {
    name: "omp",
    command: "",
    args: [],
    enabled: false,
    origin: "app",
    editable: false,
    managed: {
      recipe: "omp",
      displayName: "Oh My Pi",
      cliCommand: "omp acp",
      installUrl: "https://omp.sh/",
      unconfigured: true,
    },
  },
  {
    name: "antigravity",
    command: "",
    args: [],
    enabled: false,
    origin: "app",
    editable: false,
    managed: {
      recipe: "antigravity",
      displayName: "Antigravity",
      cliCommand: "agy acp",
      installUrl: "https://antigravity.google/docs/getting-started",
      unconfigured: true,
    },
  },
];

const prepareProbe = {
  ok: true,
  durationMs: 3500,
  agentInfo: { name: "claude-agent-acp", version: "0.113.0" },
  configOptions: [
    {
      id: "model",
      name: "Model",
      currentValue: "default",
      options: [
        { value: "claude-opus-4-5", name: "Opus 4.5" },
        { value: "claude-sonnet-4-5", name: "Sonnet 4.5" },
      ],
    },
  ],
};

describe("外部 agent 设置页", () => {
  it("预设只填命令、不强制 approval、默认停用", () => {
    expect(EXTERNAL_AGENT_PRESETS).toEqual([
      {
        name: "omp",
        command: "omp",
        args: ["acp"],
        enabled: false,
        description: "omp ACP 子代理",
      },
      {
        name: "codex",
        command: "npx",
        args: ["@agentclientprotocol/codex-acp"],
        enabled: false,
        description: "Codex ACP 子代理",
      },
    ]);
  });

  it("列表行点行进详情、面包屑返列表、行内开关不导航；不可编辑的更多菜单只有测试连接", async () => {
    let agents = [managed, manual];
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({
          agents,
          warnings: ["忽略项目外部 agent"],
        }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.setExternalAgentEnabled": (params: Record<string, unknown>) => {
          agents = agents.map((a) =>
            a.name === params.name ? { ...a, enabled: Boolean(params.enabled) } : a,
          );
          return null;
        },
        "agents.probeExternalAgent": {
          ok: true,
          durationMs: 25,
          agentInfo: { name: "Fake", version: "1" },
          authMethods: [{ id: "login", name: "Local login", description: "ignored desc" }],
          configOptions: [],
        },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot="/work" version={0} />);
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });

    // 列表行内 switch 切换不进入详情
    const rowSwitch = screen.getByRole("switch", { name: "启用 managed" });
    fireEvent.click(rowSwitch);
    await waitFor(() =>
      expect(
        f.calls.some(
          (call) =>
            call.method === "agents.setExternalAgentEnabled" &&
            call.params.name === "managed" &&
            call.params.enabled === false,
        ),
      ).toBe(true),
    );
    expect(screen.getByRole("heading", { level: 1, name: "外部 Agent" })).toBeTruthy();

    // 点击列表行进入详情，再点面包屑返回列表
    fireEvent.click(screen.getByRole("button", { name: /managed/ }));
    await screen.findByRole("heading", { level: 1, name: /managed/ });
    expect(screen.queryByText(/外部费用计在其自己的账号/)).toBeNull();
    expect(screen.getByRole("button", { name: "更多" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "外部 Agent" }));
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });

    // 只读外部 agent：列表排在后，进详情的更多菜单只有测试连接，开关禁用并保留来源 title
    fireEvent.click(screen.getByRole("button", { name: /manual/ }));
    await screen.findByRole("heading", { level: 1, name: /manual/ });
    expect(document.querySelector("p.desc")).toBeNull();
    const badge = screen.getByText("只读", { selector: ".badge" });
    expect(badge.getAttribute("title")).toBe("来自 home/config.json，请修改该文件");
    const sw = screen.getByRole("switch", { name: "启用 agent" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("title")).toBe("来自 home/config.json，请修改该文件");
    expect(screen.queryByRole("button", { name: "测试连接" })).toBeNull();
    const more = screen.getByRole("button", { name: "更多" });
    fireEvent.click(more);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["测试连接"]);

    // 探测连接：最近测试组显示结果、时间、登录方式（无 description）与可配置选项数
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    expect(document.activeElement).toBe(more);
    await screen.findByText("Local login");
    expect(screen.queryByText(/ignored desc/)).toBeNull();
    const probeRegion = screen.getByRole("region", { name: "最近测试" });
    expect(probeRegion.textContent).toContain("连接成功Fake 1");
    expect(probeRegion.textContent).toMatch(/\d{2}:\d{2}:\d{2} · 25 ms/);
    expect(probeRegion.textContent).toContain("0 项");
    expect(
      f.calls
        .filter((call) => call.method === "agents.probeExternalAgent")
        .map((call) => call.params),
    ).toEqual([{ name: "manual" }]);
    f.close();
  });

  it("手写条目详情「测试连接」进行中：「更多」转圈、aria-busy、title「处理中…」，可聚焦；结束后恢复", async () => {
    let release: (value: unknown) => void = () => undefined;
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [manual], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.probeExternalAgent": () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot="/work" version={0} />);
    fireEvent.click(await screen.findByRole("button", { name: /manual/ }));
    await screen.findByRole("heading", { level: 1, name: /manual/ });
    const more = screen.getByRole("button", { name: "更多" }) as HTMLButtonElement;
    expect(more.getAttribute("aria-busy")).toBeNull();
    expect(more.querySelector(".spin")).toBeNull();

    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "测试连接" }));
    await waitFor(() => expect(more.getAttribute("aria-busy")).toBe("true"));
    expect(more.title).toBe("处理中…");
    expect(more.getAttribute("aria-label")).toBe("更多");
    expect(more.querySelector(".spin")).not.toBeNull();
    expect(more.disabled).toBe(false);
    more.focus();
    expect(document.activeElement).toBe(more);

    release({
      ok: true,
      durationMs: 25,
      agentInfo: { name: "Fake", version: "1" },
      authMethods: [],
      configOptions: [],
    });
    await waitFor(() => expect(more.getAttribute("aria-busy")).toBeNull());
    expect(more.title).toBe("");
    expect(more.querySelector(".spin")).toBeNull();
    f.close();
  });

  it("草稿探测与700项搜索下拉，create保存包括不透明配置值", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.probeExternalAgent": {
          ok: true,
          durationMs: 1,
          configOptions: [
            {
              id: "model",
              name: "模型",
              currentValue: "model-0",
              options: Array.from({ length: 700 }, (_, i) => ({
                value: `model-${i}`,
                name: `模型 ${i}`,
              })),
            },
          ],
        },
        "agents.saveExternalAgent": managed,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    // 空外部组不显示
    expect(screen.queryByRole("region", { name: /外部 Agent/ })).toBeNull();
    const [add] = screen.getAllByRole("button", { name: "添加 Agent" });
    if (add === undefined) throw new Error("外部 agent 添加入口不存在");
    fireEvent.click(add);
    await screen.findByRole("heading", { level: 1, name: /添加外部 Agent/ });
    fireEvent.click(screen.getByRole("combobox", { name: "外部 agent 预设" }));
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: /omp/ }));
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    await screen.findByRole("combobox", { name: "模型" });
    fireEvent.click(screen.getByRole("combobox", { name: "模型" }));
    fireEvent.change(screen.getByRole("textbox", { name: "搜索模型" }), {
      target: { value: "699" },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "搜索模型" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(f.calls.some((call) => call.method === "agents.saveExternalAgent")).toBe(true),
    );
    expect(f.calls.find((call) => call.method === "agents.saveExternalAgent")?.params).toEqual({
      mode: "create",
      name: "omp",
      config: {
        command: "omp",
        args: ["acp"],
        enabled: false,
        description: "omp ACP 子代理",
        env: {},
        configOptions: { model: "model-699" },
      },
    });
    expect(
      f.calls.find((call) => call.method === "agents.probeExternalAgent")?.params,
    ).toMatchObject({ config: { name: "omp", command: "omp", enabled: false } });
    expect(f.calls.some((call) => call.method === "runtime.reloadConfig")).toBe(false);
    f.close();
  });

  it("同名配置选项显示对方给的说明或值，可按值搜索，测试结果保存后保留", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [managed], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.probeExternalAgent": {
          ok: true,
          durationMs: 1,
          agentInfo: { name: "omp", version: "18.6.0" },
          configOptions: [
            {
              id: "model",
              name: "Model",
              currentValue: "a/grok",
              options: [
                { value: "a/grok", name: "Grok 4.7", description: "a/grok" },
                { value: "b/grok", name: "Grok 4.7" },
              ],
            },
          ],
        },
        "agents.saveExternalAgent": managed,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    fireEvent.click(await screen.findByRole("button", { name: /managed/ }));
    fireEvent.click(await screen.findByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    const model = await screen.findByRole("combobox", { name: "Model" });
    // id 与名称只差大小写时不重复显示
    expect(screen.queryByText("model", { selector: "code" })).toBeNull();
    expect(screen.queryByText(/使用 agent 默认值/)).toBeNull();
    fireEvent.click(model);
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "✓Grok 4.7a/grok",
      "Grok 4.7b/grok",
    ]);
    fireEvent.change(screen.getByRole("textbox", { name: "搜索Model" }), {
      target: { value: "b/" },
    });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole("textbox", { name: "搜索Model" }), { key: "Enter" });
    expect(model.textContent).toBe("Grok 4.7");
    expect((screen.getByRole("textbox", { name: "JSON" }) as HTMLTextAreaElement).value).toContain(
      '"b/grok"',
    );
    expect(screen.queryByText(/已指定/)).toBeNull();
    expect(screen.queryByText(/使用 agent 默认值/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(f.calls.some((call) => call.method === "agents.saveExternalAgent")).toBe(true),
    );
    await waitFor(() => expect(screen.getAllByText("omp 18.6.0").length).toBeGreaterThan(0));
    f.close();
  });

  it("toggle、replace、更多菜单删除确认后回列表和失败保持草稿；名称锁定", async () => {
    let agents = [managed];
    let reject = true;
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.setExternalAgentEnabled": () => {
          agents = [{ ...managed, enabled: false }];
          return null;
        },
        "agents.saveExternalAgent": () => {
          if (reject) return new RpcFail(-32005, "名称重名", { field: "name" });
          return managed;
        },
        "agents.deleteExternalAgent": () => {
          agents = [];
          return null;
        },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    fireEvent.click(await screen.findByRole("button", { name: /managed/ }));
    await screen.findByRole("heading", { level: 1, name: /managed/ });
    fireEvent.click(screen.getByRole("switch", { name: "启用 agent" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "启用 agent" }).getAttribute("aria-checked")).toBe(
        "false",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "编辑" }));
    expect((screen.getByLabelText(/^名称/) as HTMLInputElement).disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "描述" }), {
      target: { value: "保持草稿" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("alert");
    expect((screen.getByRole("textbox", { name: "描述" }) as HTMLInputElement).value).toBe(
      "保持草稿",
    );
    reject = false;
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByRole("heading", { level: 1, name: /managed/ });
    expect(f.calls.find((call) => call.method === "agents.saveExternalAgent")?.params.mode).toBe(
      "replace",
    );
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    const dialog = await screen.findByRole("dialog", { name: "删除 managed？" });
    expect(dialog.textContent).not.toContain("不会卸载命令行工具");
    fireEvent.click(within(dialog).getByRole("button", { name: "删除" }));
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    expect(screen.queryByRole("region", { name: /外部 Agent/ })).toBeNull();
    expect(f.calls.find((call) => call.method === "agents.deleteExternalAgent")?.params).toEqual({
      name: "managed",
    });
    expect(f.calls.some((call) => call.method === "runtime.reloadConfig")).toBe(false);
    f.close();
  });

  it("表单字段名对齐、启用开关切换后保存正确的 enabled 值", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.saveExternalAgent": managed,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    const [add] = screen.getAllByRole("button", { name: "添加 Agent" });
    if (add === undefined) throw new Error("外部 agent 添加入口不存在");
    fireEvent.click(add);
    await screen.findByRole("heading", { level: 1, name: /添加外部 Agent/ });

    fireEvent.change(screen.getByRole("textbox", { name: "名称" }), {
      target: { value: "custom" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "命令" }), { target: { value: "node" } });
    fireEvent.change(screen.getByRole("textbox", { name: "参数" }), {
      target: { value: "--acp\n--stdio" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "模式 id" }), {
      target: { value: "code" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "环境变量" }), {
      target: { value: '{"FOO": "bar"}' },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "JSON" }), {
      target: { value: '{"model": "m1"}' },
    });

    const enableSwitch = screen.getByRole("switch", { name: "启用" });
    expect(enableSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(enableSwitch);
    expect(enableSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(f.calls.some((call) => call.method === "agents.saveExternalAgent")).toBe(true),
    );
    expect(f.calls.find((call) => call.method === "agents.saveExternalAgent")?.params).toEqual({
      mode: "create",
      name: "custom",
      config: {
        command: "node",
        args: ["--acp", "--stdio"],
        enabled: true,
        mode: "code",
        env: { FOO: "bar" },
        configOptions: { model: "m1" },
      },
    });
    f.close();
  });

  it("ADR-0130：浏览页不写配置——只发起 describe 查询", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [claudeDefault], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    // 受管默认行：展示名 + 适配器包名与版本 + 关闭的开关
    expect(screen.getByText("Claude Code")).toBeTruthy();
    expect(screen.getByText(/@agentclientprotocol\/claude-agent-acp 0\.113\.0/)).toBeTruthy();
    // eslint-disable-next-line no-restricted-syntax -- 反向断言「浏览不产生任何写调用」：没有可等待的正向事件，用固定静默窗口兜底
    await new Promise((resolve) => setTimeout(resolve, 100));
    const writeMethods = new Set([
      "agents.saveExternalAgent",
      "agents.deleteExternalAgent",
      "agents.setExternalAgentEnabled",
      "agents.prepareExternalAgent",
      "agents.probeExternalAgent",
    ]);
    expect(f.calls.filter((call) => writeMethods.has(call.method))).toEqual([]);
    f.close();
  });

  it("ADR-0130：打开受管开关走一次性启用，成功后开关变启用且记录握手结果", async () => {
    let agents = [claudeDefault];
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () => {
          agents = [claudeConfigured];
          return {
            ok: true,
            durationMs: 4200,
            usedNetwork: true,
            agent: claudeConfigured,
            probe: prepareProbe,
          };
        },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        f.calls.some(
          (call) =>
            call.method === "agents.prepareExternalAgent" && call.params.name === "claude-code",
        ),
      ).toBe(true),
    );
    // 不走通用启停路径
    expect(f.calls.some((call) => call.method === "agents.setExternalAgentEnabled")).toBe(false);
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "启用 Claude Code" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    f.close();
  });

  it("ADR-0130：CLI 缺失时原处给出安装引导与重试机会，配置不写", async () => {
    let agents = [claudeDefault];
    let attempts = 0;
    const openedUrls: string[] = [];
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () => {
          attempts++;
          if (attempts === 1)
            return {
              ok: false,
              durationMs: 30,
              usedNetwork: false,
              stage: "discover",
              error: { code: "cli_not_found", message: "未在本机发现 Claude Code 命令行工具" },
            };
          agents = [claudeConfigured];
          return {
            ok: true,
            durationMs: 4200,
            usedNetwork: true,
            agent: claudeConfigured,
            probe: prepareProbe,
          };
        },
      }),
    );
    await f.initialize();
    render(
      <ExternalAgentsPage
        client={f.client}
        workspaceRoot={undefined}
        version={0}
        openUrl={(url) => openedUrls.push(url)}
      />,
    );
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    fireEvent.click(toggle);
    // 失败后开关回弹到关闭，给出安装引导
    await screen.findByText(/未在本机发现 Claude Code 命令行工具/);
    {
      const sw = screen.getByRole("switch", { name: "启用 Claude Code" });
      expect(sw.getAttribute("aria-checked")).toBe("false");
      // fix2：忙碌态随失败一并结束
      expect(sw.getAttribute("aria-busy")).toBeNull();
      expect(sw.classList.contains("busy")).toBe(false);
      expect(sw).toHaveProperty("disabled", false);
    }
    fireEvent.click(screen.getByRole("button", { name: "官方安装指南" }));
    expect(openedUrls).toEqual(["https://code.claude.com/docs/en/setup"]);
    // 原处重试成功后启用
    fireEvent.click(screen.getByRole("switch", { name: "启用 Claude Code" }));
    await waitFor(() => expect(attempts).toBe(2));
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "启用 Claude Code" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(screen.queryByText(/未在本机发现/)).toBeNull();
    f.close();
  });

  it("ADR-0130：受管详情按 mockup 呈现——启用开关、连接组、模型组", async () => {
    let agents = [claudeDefault];
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () => {
          agents = [claudeConfigured];
          return {
            ok: true,
            durationMs: 4200,
            usedNetwork: true,
            agent: claudeConfigured,
            probe: prepareProbe,
          };
        },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "启用 Claude Code" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    // 进详情：面包屑「外部 Agent › Claude Code」
    fireEvent.click(screen.getByRole("button", { name: /Claude Code/ }));
    await screen.findByRole("heading", { level: 1, name: /Claude Code/ });
    expect(screen.getByRole("button", { name: "外部 Agent" })).toBeTruthy();
    // 连接组三行
    expect(screen.getByText("ACP 适配器")).toBeTruthy();
    expect(screen.getByText("@agentclientprotocol/claude-agent-acp")).toBeTruthy();
    expect(screen.getByText("适配器版本")).toBeTruthy();
    expect(screen.getByText("0.113.0")).toBeTruthy();
    expect(screen.getByText("连接测试")).toBeTruthy();
    // 握手结果带来连接成功与模型组（名称 + id）
    expect(screen.getByText("连接成功")).toBeTruthy();
    expect(screen.getByRole("region", { name: "模型 · 2" })).toBeTruthy();
    expect(screen.getByText("Opus 4.5")).toBeTruthy();
    expect(screen.getByText("claude-opus-4-5")).toBeTruthy();
    // 受管条目不提供编辑/删除入口
    expect(screen.queryByRole("button", { name: "更多" })).toBeNull();
    // 面包屑返回列表
    fireEvent.click(screen.getByRole("button", { name: "外部 Agent" }));
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    f.close();
  });

  it("fix1：准备中副标题始终是包名与版本，不显示上一次的连接成功，无状态说明句", async () => {
    let agents = [claudeDefault];
    // 慢准备：prepare 挂起直到手动放行
    let resolvePrepare: ((value: unknown) => void) | undefined;
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () =>
          new Promise((resolve) => {
            resolvePrepare = resolve;
          }),
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    fireEvent.click(toggle);
    // 准备中：开关禁用（进行态），副标题仍是包名版本，无「正在准备」说明句
    await waitFor(() => {
      const sw = screen.getByRole("switch", { name: "启用 Claude Code" });
      expect(sw).toHaveProperty("disabled", true);
    });
    // fix2：准备中开关乐观呈现「开」且带忙碌标记
    {
      const sw = screen.getByRole("switch", { name: "启用 Claude Code" });
      expect(sw.getAttribute("aria-checked")).toBe("true");
      expect(sw.getAttribute("aria-busy")).toBe("true");
      expect(sw.classList.contains("busy")).toBe(true);
    }
    expect(screen.getByText(/@agentclientprotocol\/claude-agent-acp 0\.113\.0/)).toBeTruthy();
    expect(screen.queryByText(/正在准备/)).toBeNull();
    expect(screen.queryByText(/连接成功/)).toBeNull();
    // 放行成功结果
    agents = [claudeConfigured];
    resolvePrepare?.({
      ok: true,
      durationMs: 100,
      usedNetwork: true,
      agent: claudeConfigured,
      probe: prepareProbe,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "启用 Claude Code" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    // 稳定启用态：开关可交互（不残留禁用）
    await waitFor(() => {
      const sw = screen.getByRole("switch", { name: "启用 Claude Code" });
      expect(sw).toHaveProperty("disabled", false);
    });
    f.close();
  });

  it("fix1：未配置的受管默认行开关恒为关闭态", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": { agents: [claudeDefault], warnings: [] },
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    f.close();
  });

  it("fix1：失败引导内有「重试」入口，点击重新发起一次性启用", async () => {
    let agents = [claudeDefault];
    let attempts = 0;
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () => {
          attempts++;
          if (attempts === 1)
            return {
              ok: false,
              durationMs: 30,
              usedNetwork: false,
              stage: "discover",
              error: { code: "cli_not_found", message: "未在本机发现 Claude Code 命令行工具" },
            };
          agents = [claudeConfigured];
          return {
            ok: true,
            durationMs: 4200,
            usedNetwork: true,
            agent: claudeConfigured,
            probe: prepareProbe,
          };
        },
      }),
    );
    await f.initialize();
    render(
      <ExternalAgentsPage
        client={f.client}
        workspaceRoot={undefined}
        version={0}
        openUrl={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("switch", { name: "启用 Claude Code" }));
    await screen.findByText(/未在本机发现 Claude Code 命令行工具/);
    // 重试按钮存在且可用，点击后重新发起 prepare
    const retry = screen.getByRole("button", { name: "重试" });
    fireEvent.click(retry);
    await waitFor(() => expect(attempts).toBe(2));
    await waitFor(() =>
      expect(
        screen.getByRole("switch", { name: "启用 Claude Code" }).getAttribute("aria-checked"),
      ).toBe("true"),
    );
    expect(screen.queryByText(/未在本机发现/)).toBeNull();
    f.close();
  });

  it("ADR-0130：离开页面后迟到的 prepare 结果被丢弃，不报错、不残留状态更新", async () => {
    let agents = [claudeDefault];
    // 慢准备：结果在组件卸载后才到达
    let resolvePrepare: ((value: unknown) => void) | undefined;
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.prepareExternalAgent": () =>
          new Promise((resolve) => {
            resolvePrepare = resolve;
          }),
      }),
    );
    await f.initialize();
    const { unmount } = render(
      <ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />,
    );
    const toggle = await screen.findByRole("switch", { name: "启用 Claude Code" });
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(f.calls.some((call) => call.method === "agents.prepareExternalAgent")).toBe(true),
    );
    unmount();
    agents = [claudeConfigured];
    resolvePrepare?.({
      ok: true,
      durationMs: 100,
      usedNetwork: true,
      agent: claudeConfigured,
      probe: prepareProbe,
    });
    // eslint-disable-next-line no-restricted-syntax -- 反向断言「迟到结果没有任何副作用」：没有可等待的正向事件
    await new Promise((resolve) => setTimeout(resolve, 150));
    // 不应再发起任何额外写/刷新调用（prepare 本身是点击发起的，允许在列）
    const writes = f.calls.filter((call) =>
      ["agents.saveExternalAgent", "agents.setExternalAgentEnabled"].includes(call.method),
    );
    expect(writes).toEqual([]);
    f.close();
  });

  it("ADR-0132：六个配方默认行按固定顺序渲染，原生行用 CLI 副标题，适配器行用包名+版本", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: sixRecipeDefaults, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    // 六行按配方表顺序全部出现
    const switches = await screen.findAllByRole("switch", { name: /^启用 / });
    const names = switches.map((sw) => sw.getAttribute("aria-label") ?? "");
    expect(names).toEqual([
      "启用 Claude Code",
      "启用 Codex",
      "启用 opencode",
      "启用 Pi",
      "启用 Oh My Pi",
      "启用 Antigravity",
    ]);
    // 适配器型行：副标题是包名+固定版本
    expect(screen.getByText("@agentclientprotocol/codex-acp 2.12.1")).toBeTruthy();
    expect(screen.getByText("pi-acp 0.0.35")).toBeTruthy();
    // 原生行：副标题是 CLI 调用形态
    expect(screen.getByText("opencode acp")).toBeTruthy();
    expect(screen.getByText("omp acp")).toBeTruthy();
    expect(screen.getByText("agy acp")).toBeTruthy();
    // 品牌图标：六行 leading 槽里渲染出内联 SVG（claude/codex/opencode/pi/omp/antigravity）
    const brandIcons = document.querySelectorAll(".slist-row .brand-icon svg");
    expect(brandIcons.length).toBeGreaterThanOrEqual(6);
    f.close();
  });

  it("ADR-0132：原生配方详情页没有适配器行，启动方式一行展示 CLI 调用形态", async () => {
    const ompConfigured: ExternalAgentOverview = {
      name: "omp",
      command: "Z:/omp/omp.exe",
      args: ["acp"],
      enabled: true,
      origin: "app",
      editable: true,
      managedAdapter: { recipe: "omp" },
      managed: {
        recipe: "omp",
        displayName: "Oh My Pi",
        cliCommand: "omp acp",
        installUrl: "https://omp.sh/",
        unconfigured: false,
      },
    };
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [ompConfigured], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    // omp 品牌 SVG 也带 <title>Oh My Pi</title>，行名按类名精确匹配
    const rowName = (await screen.findAllByText("Oh My Pi")).find(
      (node) => node.className === "slist-name",
    );
    if (rowName === undefined) throw new Error("Oh My Pi 行名元素缺失");
    fireEvent.click(rowName);
    // 启动方式行存在，适配器行不存在
    expect(await screen.findByText("启动方式")).toBeTruthy();
    expect(screen.getByText("omp acp")).toBeTruthy();
    expect(screen.queryByText("ACP 适配器")).toBeNull();
    expect(screen.queryByText("适配器版本")).toBeNull();
    f.close();
  });

  it("ADR-0132：适配器型配方详情页保留适配器行（对照组）", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [claudeConfigured], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    fireEvent.click(await screen.findByText("Claude Code"));
    expect(await screen.findByText("ACP 适配器")).toBeTruthy();
    expect(screen.getByText("@agentclientprotocol/claude-agent-acp")).toBeTruthy();
    expect(screen.queryByText("启动方式")).toBeNull();
    f.close();
  });

  it("cliCommand 缺失的退化配置不回退到任何文字：副标题不渲染，详情启动方式为占位符", async () => {
    // 手写 managedAdapter 标记而 managed 元数据缺 cliCommand（理论上配方表恒有值，
    // 防回归的是界面不为此发明替代文案——提示词禁止新增界面文字）。
    const degenerateOmp: ExternalAgentOverview = {
      name: "omp",
      command: "Z:/omp/omp.exe",
      args: ["acp"],
      enabled: false,
      origin: "app",
      editable: true,
      managedAdapter: { recipe: "omp" },
      managed: {
        recipe: "omp",
        displayName: "Oh My Pi",
        installUrl: "https://omp.sh/",
        unconfigured: false,
      },
    };
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [degenerateOmp], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    expect(await screen.findByText("Oh My Pi")).toBeTruthy();
    // 行上没有副标题（slist-desc 不渲染），页面上任何位置都不出现替代文案
    const row = (await screen.findAllByText("Oh My Pi"))
      .find((node) => node.className === "slist-name")
      ?.closest(".slist-row");
    expect(row).toBeTruthy();
    expect(row?.querySelector(".slist-desc")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("CLI 原生");
    // 详情页启动方式同样不发明文案，用占位符
    const rowName = (await screen.findAllByText("Oh My Pi")).find(
      (node) => node.className === "slist-name",
    );
    if (rowName === undefined) throw new Error("Oh My Pi 行名元素缺失");
    fireEvent.click(rowName);
    expect(await screen.findByText("启动方式")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toContain("CLI 原生");
    f.close();
  });
});

describe("外部 agent 详情的订阅额度", () => {
  const agy: ExternalAgentOverview = {
    name: "antigravity",
    command: "C:/Tools/agy/bin/agy.exe",
    args: ["acp"],
    enabled: true,
    origin: "app",
    editable: true,
    managedAdapter: { recipe: "antigravity" },
    managed: {
      recipe: "antigravity",
      displayName: "Antigravity",
      cliCommand: "agy acp",
      installUrl: "https://antigravity.google/docs/getting-started",
      unconfigured: false,
    },
  };
  const sample: ExternalSessionQuota = {
    groups: [
      {
        name: "Gemini",
        models: ["Gemini 4 Hydrogen"],
        windows: [
          {
            label: "每周",
            remainingPercent: 91.7186439037323,
            resetsAt: "2026-12-08T10:04:50.000Z",
          },
          { label: "5 小时", remainingPercent: 100, resetsAt: "2026-12-03T23:45:38.000Z" },
        ],
      },
      {
        name: "Claude 和 GPT",
        models: ["Claude Sonnet 5.5"],
        windows: [
          { label: "每周", remainingPercent: 100, resetsAt: "1970-01-01T00:00:00.000Z" },
          { label: "5 小时", remainingPercent: 100 },
        ],
      },
    ],
  };
  const single = (name: string, remainingPercent = 50): ExternalSessionQuota => ({
    groups: [{ name, windows: [{ label: "每周", remainingPercent }] }],
  });

  beforeEach(() => {
    quotaCache.clear();
    probeCache.clear();
  });

  /** 逐次挂起的额度应答：测试按调用序号放行 */
  function quotaQueue() {
    const pending: ((value: unknown) => void)[] = [];
    return {
      handler: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
      resolve(index: number, value: unknown) {
        pending[index]?.(value);
      },
      get count() {
        return pending.length;
      },
    };
  }

  async function openDetail(name: string) {
    const rowName = (await screen.findAllByText(name)).find(
      (node) => node.className === "slist-name",
    );
    if (rowName === undefined) throw new Error(name + " 行名元素缺失");
    fireEvent.click(rowName);
    await screen.findByRole("heading", { level: 1, name: new RegExp(name) });
  }

  function back() {
    fireEvent.click(screen.getByRole("button", { name: "外部 Agent" }));
  }

  const quotaRegions = () =>
    screen
      .queryAllByRole("region")
      .map((region) => region.getAttribute("aria-label"))
      .filter((label) => label !== "连接" && !label?.startsWith("模型"));

  const settle = () =>
    // eslint-disable-next-line no-restricted-syntax -- 反向断言：结果到达后界面没有变化，没有可等待的正向事件
    new Promise((resolve) => setTimeout(resolve, 50));

  it("连接之后、模型之前按返回顺序每组一张卡片，窗口顺序、重置时间与读屏名称与弹层一致", async () => {
    vi.stubEnv("TZ", "Asia/Shanghai");
    vi.setSystemTime(new Date("2026-12-03T22:00:00Z"));
    try {
      const f = fakeServer(
        withInit({
          "agents.describeExternalAgents": () => ({ agents: [agy], warnings: [] }),
          "skills.describeSkills": { skills: [], warnings: [] },
          "agents.readExternalAgentQuota": sample,
          "agents.probeExternalAgent": prepareProbe,
        }),
      );
      await f.initialize();
      render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
      await openDetail("Antigravity");
      fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
      const gemini = await screen.findByRole("region", { name: "Gemini" });
      await screen.findByRole("region", { name: "模型 · 2" });
      expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual([
        "连接",
        "Gemini",
        "Claude 和 GPT",
        "模型 · 2",
      ]);
      expect(
        within(gemini)
          .getAllByRole("group")
          .map((row) => row.textContent),
      ).toEqual(["5 小时07:45 重置剩余 100%", "每周12月8日 18:04 重置剩余 92%"]);
      expect(
        within(gemini)
          .getAllByRole("progressbar")
          .map((bar) => [bar.getAttribute("aria-label"), bar.getAttribute("aria-valuenow")]),
      ).toEqual([
        ["Gemini 5 小时", "100"],
        ["Gemini 每周", "91.7186439037323"],
      ]);
      const claude = screen.getByRole("region", { name: "Claude 和 GPT" });
      expect(within(claude).queryAllByText(/重置$/)).toEqual([]);
      expect(
        within(claude)
          .getAllByRole("progressbar")
          .map((bar) => bar.getAttribute("aria-label")),
      ).toEqual(["Claude 和 GPT 5 小时", "Claude 和 GPT 每周"]);
      expect(screen.queryByText("额度")).toBeNull();
      expect(f.calls.filter((call) => call.method === "agents.readExternalAgentQuota")).toEqual([
        { method: "agents.readExternalAgentQuota", params: { name: "antigravity" } },
      ]);
      f.close();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { remainingPercent: 9.4, text: "剩余 9%", warning: true },
    { remainingPercent: 9.9, text: "剩余 10%", warning: false },
  ])(
    "低额度按显示百分比用警告样式（$remainingPercent%）",
    async ({ remainingPercent, text, warning }) => {
      const f = fakeServer(
        withInit({
          "agents.describeExternalAgents": () => ({ agents: [agy], warnings: [] }),
          "skills.describeSkills": { skills: [], warnings: [] },
          "agents.readExternalAgentQuota": single("Gemini", remainingPercent),
        }),
      );
      await f.initialize();
      render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
      await openDetail("Antigravity");
      const bar = await screen.findByRole("progressbar", { name: "Gemini 每周" });
      const row = bar.closest(".srow");
      expect(row?.classList.contains("quota-low")).toBe(warning);
      expect(row?.querySelector(".quota-remaining")?.textContent).toBe(text);
      expect(bar.firstElementChild?.getAttribute("style")).toBe(
        "width: " + String(remainingPercent) + "%;",
      );
      f.close();
    },
  );

  it.each([
    ["没有数据", () => null],
    ["读取失败", () => new RpcFail(-32000, "boom")],
    ["读取中", () => new Promise(() => undefined)],
  ])("%s时不显示额度分组，也不占位", async (_label, answer) => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [agy], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.readExternalAgentQuota": answer,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await openDetail("Antigravity");
    await waitFor(() =>
      expect(f.calls.some((call) => call.method === "agents.readExternalAgentQuota")).toBe(true),
    );
    await settle();
    expect(quotaRegions()).toEqual([]);
    expect(screen.queryAllByRole("progressbar")).toEqual([]);
    expect(screen.queryByText(/读取中|加载/)).toBeNull();
    f.close();
  });

  it("停用后立即消失，重新启用后重新读取再出现", async () => {
    let agents = [agy];
    const queue = quotaQueue();
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents, warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.readExternalAgentQuota": queue.handler,
        "agents.setExternalAgentEnabled": () => {
          agents = [{ ...agy, enabled: false }];
          return null;
        },
        "agents.prepareExternalAgent": () => {
          agents = [agy];
          return { ok: true, usedNetwork: false, agent: agy };
        },
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await openDetail("Antigravity");
    await waitFor(() => expect(queue.count).toBe(1));
    queue.resolve(0, single("Gemini"));
    await screen.findByRole("region", { name: "Gemini" });
    fireEvent.click(screen.getByRole("switch", { name: "启用 Antigravity" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Gemini" })).toBeNull());
    expect(queue.count).toBe(1);
    fireEvent.click(screen.getByRole("switch", { name: "启用 Antigravity" }));
    await waitFor(() => expect(queue.count).toBe(2));
    expect(quotaRegions()).toEqual([]);
    queue.resolve(1, single("Gemini 新"));
    await screen.findByRole("region", { name: "Gemini 新" });
    f.close();
  });

  it("离开详情或切到另一个 agent 后，迟到的结果不显示", async () => {
    const other: ExternalAgentOverview = {
      ...agy,
      name: "agy-two",
      managed: { ...(agy.managed ?? {}), displayName: "Agy Two" } as NonNullable<
        ExternalAgentOverview["managed"]
      >,
    };
    const queue = quotaQueue();
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [agy, other], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.readExternalAgentQuota": queue.handler,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await openDetail("Antigravity");
    await waitFor(() => expect(queue.count).toBe(1));
    back();
    await openDetail("Agy Two");
    await waitFor(() => expect(queue.count).toBe(2));
    queue.resolve(0, single("来自 Antigravity"));
    await settle();
    expect(quotaRegions()).toEqual([]);
    back();
    await screen.findByRole("heading", { level: 1, name: "外部 Agent" });
    queue.resolve(1, single("来自 Agy Two"));
    await settle();
    await openDetail("Agy Two");
    await waitFor(() => expect(queue.count).toBe(3));
    expect(quotaRegions()).toEqual([]);
    queue.resolve(2, single("Agy Two 新"));
    await screen.findByRole("region", { name: "Agy Two 新" });
    expect(
      f.calls
        .filter((call) => call.method === "agents.readExternalAgentQuota")
        .map((call) => call.params.name),
    ).toEqual(["antigravity", "agy-two", "agy-two"]);
    f.close();
  });

  it("重新进入先显示上次结果，读到新结果再替换，读取失败或无数据保留上次结果", async () => {
    const queue = quotaQueue();
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({ agents: [agy], warnings: [] }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.readExternalAgentQuota": queue.handler,
      }),
    );
    await f.initialize();
    const page = render(
      <ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />,
    );
    await openDetail("Antigravity");
    await waitFor(() => expect(queue.count).toBe(1));
    queue.resolve(0, single("第一次"));
    await screen.findByRole("region", { name: "第一次" });
    page.unmount();

    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await openDetail("Antigravity");
    expect(screen.getByRole("region", { name: "第一次" })).toBeTruthy();
    await waitFor(() => expect(queue.count).toBe(2));
    queue.resolve(1, single("第二次"));
    await screen.findByRole("region", { name: "第二次" });
    expect(screen.queryByRole("region", { name: "第一次" })).toBeNull();

    back();
    await openDetail("Antigravity");
    await waitFor(() => expect(queue.count).toBe(3));
    queue.resolve(2, new RpcFail(-32000, "boom"));
    await settle();
    expect(quotaRegions()).toEqual(["第二次"]);
    back();
    await openDetail("Antigravity");
    await waitFor(() => expect(queue.count).toBe(4));
    queue.resolve(3, null);
    await settle();
    expect(quotaRegions()).toEqual(["第二次"]);
    f.close();
  });

  it("不支持额度的配方与已停用的条目不发请求", async () => {
    const f = fakeServer(
      withInit({
        "agents.describeExternalAgents": () => ({
          agents: [claudeConfigured, { ...agy, enabled: false }],
          warnings: [],
        }),
        "skills.describeSkills": { skills: [], warnings: [] },
        "agents.readExternalAgentQuota": sample,
      }),
    );
    await f.initialize();
    render(<ExternalAgentsPage client={f.client} workspaceRoot={undefined} version={0} />);
    await openDetail("Claude Code");
    back();
    await openDetail("Antigravity");
    await settle();
    expect(f.calls.some((call) => call.method === "agents.readExternalAgentQuota")).toBe(false);
    expect(quotaRegions()).toEqual([]);
    f.close();
  });
});
