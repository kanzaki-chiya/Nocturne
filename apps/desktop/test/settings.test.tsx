/**
 * 设置区常规 / 模型 / 外观页测试（假服务端）：各页分组、单值项立即保存与失败回滚、
 * 覆盖标黄、默认模型与档位成对保存、模型角色、审查器密钥按 password 处理、主题卡片、
 * 写成功后通知桌面端协调其他后台。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcClient } from "@nocturne/rpc/client";

import { App } from "../src/App";
import type { DesktopHost } from "../src/host";
import type { BackendMessage } from "../src/types";
import {
  SettingsPage,
  type DownloadsHost,
  type SettingsPageSection,
  type ThemePref,
} from "../src/SettingsPage";
import type { SettingItem } from "../src/rpc-types";
import { createPrefsStore, PREFS_KEY, type FileOpener, type PrefsStore } from "../src/prefs";
import type { CheckResult } from "../src/updater";
import { fakeServer, RpcFail, withInit } from "./fake-server";

const noop = () => undefined;

const ITEMS: SettingItem[] = [
  {
    key: "permissions.preset",
    effective: "smart",
    source: "default",
    saved: undefined,
    overridden: false,
  },
  {
    key: "permission.reviewer",
    effective: undefined,
    source: "default",
    saved: undefined,
    overridden: false,
    reviewer: { effective: undefined, saved: undefined },
  },
  {
    key: "defaultModel",
    effective: "openrouter/gpt-5",
    source: "settings",
    saved: "openrouter/gpt-5",
    overridden: false,
  },
  {
    key: "reasoningEffort",
    effective: "high",
    source: "settings",
    saved: "high",
    overridden: false,
  },
  {
    key: "shell",
    effective: "pwsh",
    source: "default",
    saved: undefined,
    overridden: false,
    readonly: true,
  },
  {
    key: "compaction.threshold",
    effective: "85%",
    source: "project",
    saved: "90%",
    overridden: true,
  },
  {
    key: "compaction.pruneLimit",
    effective: "200000",
    source: "default",
    saved: undefined,
    overridden: false,
  },
  {
    key: "modelRoles.task",
    effective: undefined,
    source: "default",
    saved: undefined,
    overridden: false,
  },
  {
    key: "modelRoles.vision",
    effective: undefined,
    source: "default",
    saved: undefined,
    overridden: false,
  },
  {
    key: "modelRoles.smol",
    effective: undefined,
    source: "default",
    saved: undefined,
    overridden: false,
  },
];

const MODELS = [
  {
    ref: { provider: "openrouter", model: "gpt-5" },
    displayName: "GPT-5",
    capabilities: {
      reasoning: "visible",
      imageInput: true,
      reasoningEffort: ["low", "medium", "high"],
    },
  },
  {
    ref: { provider: "openrouter", model: "tiny" },
    capabilities: { reasoning: "none", imageInput: false },
  },
];

function handlers(extra: Record<string, unknown> = {}) {
  return withInit({
    "runtime.describeSettings": ITEMS,
    "runtime.listModels": MODELS,
    "runtime.listReviewerProviders": [{ id: "openrouter" }],
    "runtime.getPreference": null,
    "runtime.listShells": [
      { kind: "pwsh", name: "PowerShell 7", available: true, executable: "C:/pwsh.exe" },
      { kind: "bash", name: "Git Bash", available: true, executable: "C:/bash.exe" },
      { kind: "sh", name: "sh", available: false },
    ],
    ...extra,
  });
}

function props(
  client: RpcClient,
  overrides?: {
    section?: SettingsPageSection;
    theme?: ThemePref;
    onThemeChange?: (t: ThemePref) => boolean;
    fileOpener?: FileOpener;
    editors?: { vscode: boolean; cursor: boolean };
    onFileOpenerChange?: (o: FileOpener) => boolean;
    onConfigSaved?: () => void;
    onOpenSubagents?: () => void;
    notifications?: {
      sendTest: () => Promise<{ shown: boolean; reason?: "disabled" | "unsupported" | "error" }>;
    };
    downloads?: DownloadsHost;
    prefs?: PrefsStore;
    update?: {
      version?: string | undefined;
      autoUpdate: boolean;
      onAutoUpdateChange: (enabled: boolean) => boolean;
      onCheck: () => Promise<CheckResult>;
    };
    workspace?: string | null;
    defaultWorkspace?: string | null;
    workspaceOverridden?: boolean;
    onWorkspaceChange?: (dir: string | null) => Promise<string | undefined>;
    pickFolder?: () => Promise<string | null>;
  },
) {
  return {
    section: overrides?.section ?? ("general" as const),
    client,
    theme: overrides?.theme ?? ("system" as const),
    workspace: overrides?.workspace !== undefined ? overrides.workspace : "C:\\Users\\me\\Nocturne",
    defaultWorkspace:
      overrides?.defaultWorkspace !== undefined
        ? overrides.defaultWorkspace
        : "C:\\Users\\me\\Nocturne",
    workspaceOverridden: overrides?.workspaceOverridden ?? false,
    ...(overrides?.downloads !== undefined ? { downloads: overrides.downloads } : {}),
    ...(overrides?.prefs !== undefined ? { prefs: overrides.prefs } : {}),
    ...(overrides?.update !== undefined ? { update: overrides.update } : {}),
    onThemeChange: overrides?.onThemeChange ?? (() => true),
    fileOpener: overrides?.fileOpener ?? ("panel" as const),
    editors: overrides?.editors ?? { vscode: true, cursor: false },
    onFileOpenerChange: overrides?.onFileOpenerChange ?? (() => true),
    onWorkspaceChange: overrides?.onWorkspaceChange ?? (() => Promise.resolve(undefined)),
    pickFolder: overrides?.pickFolder ?? (() => Promise.resolve(null)),
    providersVersion: 0,
    notifications: overrides?.notifications ?? { sendTest: () => Promise.resolve({ shown: true }) },
    onConfigSaved: overrides?.onConfigSaved ?? noop,
    onOpenSubagents: overrides?.onOpenSubagents ?? noop,
  };
}

/** 设置行是以标签命名的 group（SettingsRow） */
function row(label: string): HTMLElement {
  return screen.getByRole("group", { name: label });
}

/** 打开行是以标签命名的 button（SettingsOpenRow） */
function openRow(label: string): HTMLButtonElement {
  return screen.getByRole("button", { name: label }) as HTMLButtonElement;
}

/** 样例检查结果表的数据行（不含表头） */
function sampleRows(): HTMLElement[] {
  const table = screen.queryByRole("table", { name: "样例检查结果" });
  if (table === null) return [];
  return within(table).getAllByRole("row").slice(1);
}

afterEach(cleanup);

it("连接组的 Open Artifact 独占站点设置，切页时保留等待中的配对代码", async () => {
  const address = "https://artifacts.example.test";
  let channel: ((message: BackendMessage) => void) | undefined;
  const waitForApproval = vi.fn();
  const host: DesktopHost = {
    createChannel: (callback) => callback,
    invoke: async (command, args) => {
      if (command === "node_probe") return { ok: true };
      if (command === "plain_workspace") return "Z:/plain";
      if (command === "backend_open") {
        channel = args?.channel as (message: BackendMessage) => void;
        return 1;
      }
      if (command !== "backend_send") return [];
      const { id, method, params } = JSON.parse(String(args?.line)) as {
        id?: number;
        method: string;
        params?: { action?: string };
      };
      if (id === undefined) return;
      if (method === "openArtifact.sites" && params?.action === "wait") {
        waitForApproval();
        return;
      }
      const responses: Record<string, unknown> = handlers({
        "runtime.defaultModel": null,
        "runtime.listSessions": [],
        "runtime.listSuites": [],
        "openArtifact.embedOrigins": { origins: [] },
        "openArtifact.sites":
          params?.action === "connect"
            ? { sites: [], pending: "example", userCode: "XXXX-XXXX" }
            : { sites: [] },
      });
      const response = Object.hasOwn(responses, method)
        ? { result: responses[method] }
        : { error: { code: -32601, message: `未模拟的方法 ${method}` } };
      channel?.({ kind: "lines", lines: [JSON.stringify({ jsonrpc: "2.0", id, ...response })] });
    },
    openUrl: async () => undefined,
    openPath: async () => undefined,
    revealItem: async () => undefined,
    detectEditors: async () => ({ vscode: false, cursor: false }),
    openInEditor: async () => undefined,
    pickFolder: async () => null,
    pickImages: async () => [],
    homeDir: async () => null,
    appVersion: async () => "0.0.0-test",
    checkUpdate: async () => null,
    relaunch: async () => undefined,
    note: noop,
    notify: async () => ({ shown: false }),
    dismissNotification: async () => undefined,
    requestAttention: async () => undefined,
    onNotificationActivated: () => noop,
    artifactViews: {
      create: async () => 1,
      navigate: async () => undefined,
      setOrigins: async () => undefined,
      layout: async () => undefined,
      capture: async () => new Uint8Array(),
      destroy: async () => undefined,
    },
  };
  render(<App host={host} />);
  fireEvent.click(await screen.findByRole("button", { name: "设置" }));
  const nav = within(screen.getByRole("navigation", { name: "设置" }));
  const entry = nav.getByRole("button", { name: "Open Artifact" });
  const remote = nav.getByRole("button", { name: "远程" });
  expect(remote.nextElementSibling).toBe(entry);
  expect(nav.getByRole("heading", { name: "连接" }).nextElementSibling?.textContent).toBe("浏览器");
  expect(entry.nextElementSibling).toBe(nav.getByRole("heading", { name: "数据与安全" }));
  expect(screen.queryByRole("textbox", { name: "地址" })).toBeNull();
  fireEvent.click(entry);
  expect(entry.getAttribute("aria-current")).toBe("page");
  const page = within(screen.getByRole("region", { name: "Open Artifact" }));
  const input = page.getByRole("textbox", { name: "地址" });
  await waitFor(() => expect(input).toHaveProperty("disabled", false));
  fireEvent.change(input, { target: { value: address } });
  fireEvent.click(page.getByRole("button", { name: "连接" }));
  const code = await page.findByText("XXXX-XXXX", { selector: "code" });
  fireEvent.click(nav.getByRole("button", { name: "常规" }));
  expect(screen.queryByRole("region", { name: "Open Artifact" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "地址" })).toBeNull();
  fireEvent.click(entry);
  expect(page.getByText("XXXX-XXXX", { selector: "code" })).toBe(code);
  expect(page.getByRole("button", { name: "取消" })).toBeTruthy();
  expect(waitForApproval).toHaveBeenCalledTimes(1);
});

describe("SettingsPage", () => {
  it("模型 RPC 与审查服务商迟迟不返回时，已返回的设置先显示；外观不等待 RPC", async () => {
    const server = fakeServer(
      handlers({
        "runtime.listModels": () => new Promise(() => undefined),
        "runtime.listReviewerProviders": () => new Promise(() => undefined),
      }),
    );
    await server.initialize();
    const view = render(<SettingsPage {...props(server.client, { section: "models" })} />);
    await screen.findByRole("group", { name: "默认模型与档位" });
    expect(screen.queryByText("加载中…")).toBeNull();
    view.rerender(<SettingsPage {...props(server.client, { section: "appearance" })} />);
    expect(screen.getByText("月之亮面")).toBeTruthy();
    server.client.close();
  });

  it("已有数据刷新不闪加载；保存后的新值不被晚到的旧刷新覆盖，失败仍显示原错误", async () => {
    let resolveOld!: (value: SettingItem[]) => void;
    let reads = 0;
    let fail = false;
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": () => {
          if (fail) return new RpcFail(-32000, "刷新失败样例");
          reads++;
          return reads === 1
            ? ITEMS
            : new Promise<SettingItem[]>((resolve) => {
                resolveOld = resolve;
              });
        },
        "runtime.updateSettings": () =>
          ITEMS.map((item) =>
            item.key === "permissions.preset"
              ? { ...item, effective: "read-only", saved: "read-only" }
              : item,
          ),
      }),
    );
    await server.initialize();
    const view = render(<SettingsPage {...props(server.client)} />);
    const trigger = await screen.findByRole("combobox", { name: "默认权限预设" });
    view.rerender(<SettingsPage {...props(server.client)} providersVersion={1} />);
    await waitFor(() => expect(reads).toBe(2));
    expect(screen.queryByText("加载中…")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /^read-only/ }));
    await screen.findByText(/已保存 默认权限预设/);
    await act(async () => {
      resolveOld(ITEMS);
    });
    expect(trigger.textContent).toContain("read-only");
    fail = true;
    view.rerender(<SettingsPage {...props(server.client)} providersVersion={2} />);
    await screen.findByText("刷新失败样例");
    expect(trigger.textContent).toContain("read-only");
    server.client.close();
  });

  it("Shell 下拉复用探测选项，不可用置灰；保存刷新，失败保持值并显示原文", async () => {
    let fail = false;
    const server = fakeServer(
      handlers({
        "runtime.setShellSetting": (p: Record<string, unknown>) =>
          fail
            ? new RpcFail(-32000, "目标不可用")
            : ITEMS.map((item) =>
                item.key === "shell"
                  ? { ...item, saved: p.kind, effective: p.kind, source: "settings" }
                  : item,
              ),
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    const trigger = await screen.findByRole("button", { name: "Shell" });
    fireEvent.click(trigger);
    const automatic = await screen.findByRole("menuitemradio", { name: /自动/ });
    expect(automatic.textContent).toContain("当前为 pwsh");
    expect(screen.getByRole<HTMLButtonElement>("menuitemradio", { name: /^sh/ }).disabled).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: /bash/ }));
    await waitFor(() => expect(trigger.textContent).toContain("bash"));
    fail = true;
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /pwsh/ }));
    await screen.findByText("目标不可用");
    expect(trigger.textContent).toContain("bash");
    expect(
      server.calls.filter((r) => r.method === "runtime.setShellSetting").map((r) => r.params),
    ).toEqual([{ kind: "bash" }, { kind: "pwsh" }]);
    server.client.close();
  });

  it.each(["env", "user", "project"] as const)("Shell 被 %s 覆盖保持只读无下拉", async (source) => {
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": ITEMS.map((item) =>
          item.key === "shell" ? { ...item, source } : item,
        ),
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    await screen.findByText(
      source === "env"
        ? "由环境变量 NOCTURNE_SHELL 指定"
        : source === "user"
          ? "由config.json指定"
          : "由项目配置指定",
    );
    expect(screen.queryByRole("button", { name: "Shell" })).toBeNull();
    server.client.close();
  });
  it("单值项立即保存并提示；失败回滚并在该行写红字", async () => {
    let fail = false;
    const server = fakeServer(
      handlers({
        "runtime.updateSettings": (params: Record<string, unknown>) => {
          if (fail) return new RpcFail(-32000, "磁盘只读");
          const patch = params.patch as Record<string, string>;
          return ITEMS.map((x) =>
            x.key === "permissions.preset"
              ? {
                  ...x,
                  effective: patch["permissions.preset"],
                  saved: patch["permissions.preset"],
                  source: "settings",
                }
              : x,
          );
        },
      }),
    );
    await server.initialize();
    const onConfigSaved = vi.fn();
    render(<SettingsPage {...props(server.client, { onConfigSaved })} />);
    const trigger = await screen.findByRole("combobox", { name: "默认权限预设" });
    expect(trigger.textContent).toContain("跟随默认");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /^read-only/ }));
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toBe("✓已保存 默认权限预设 = read-only");
    });
    expect(trigger.textContent).toContain("read-only");
    expect(onConfigSaved).toHaveBeenCalledTimes(1);

    fail = true;
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("option", { name: /^bypass/ }));
    await screen.findByText(/保存失败：磁盘只读/);
    expect(trigger.textContent).toContain("read-only");
    expect(within(row("默认权限预设")).getByRole("alert").textContent).toContain(
      "保存失败：磁盘只读",
    );
    expect(onConfigSaved).toHaveBeenCalledTimes(1);
    server.close();
  });

  it("被覆盖的值用 warning class 并在 title 写明覆盖层，页面不写来源", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    await screen.findByText("85%");
    const ov = openRow("压缩阈值").querySelector<HTMLElement>(".ctl.overridden");
    expect(ov?.className).toBe("ctl overridden");
    expect(ov?.getAttribute("title")).toBe("保存的值被更高层（项目配置）覆盖，改了也不生效");
    expect(ov?.textContent).toContain("85%");
    expect(document.body.textContent).not.toMatch(/\.json|项目配置/);
    server.close();
  });

  it.each(["400000", "80%"])("压缩阈值 %s 只显示值，审查器模型不带前缀", async (threshold) => {
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": ITEMS.map((item) =>
          item.key === "compaction.threshold"
            ? { ...item, effective: threshold }
            : item.key === "permission.reviewer"
              ? {
                  ...item,
                  reviewer: {
                    effective: {
                      backend: "model",
                      model: { provider: "opencode-go", model: "deepseek-v4.1-flash" },
                    },
                    saved: undefined,
                  },
                }
              : item,
        ),
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    await screen.findByText(threshold === "400000" ? "400k" : "80%");
    expect(openRow("压缩阈值").querySelector(".val")?.textContent).toBe(
      threshold === "400000" ? "400k" : "80%",
    );
    expect(openRow("安全审查").querySelector(".val")?.textContent).toBe(
      "opencode-go · deepseek-v4.1-flash",
    );
    expect(document.body.textContent).not.toContain(".json");
    server.close();
  });

  it("默认模型与档位经 setDefaultModel 成对保存；无档位的模型传 null", async () => {
    const server = fakeServer(handlers({ "runtime.setDefaultModel": ITEMS }));
    await server.initialize();
    const onConfigSaved = vi.fn();
    render(<SettingsPage {...props(server.client, { section: "models", onConfigSaved })} />);
    const primary = await screen.findByText("gpt-5");
    expect(primary.textContent).toBe("gpt-5high");
    expect(primary.querySelector(".muted-value")?.textContent).toBe("high");
    expect(primary.className).toBe("model-primary");
    expect(primary.parentElement?.title).toBe("openrouter · gpt-5");
    expect(primary.parentElement?.querySelector(".model-provider")?.textContent).toBe("openrouter");
    expect(row("默认模型与档位").contains(primary)).toBe(true);
    fireEvent.click(row("默认模型与档位").querySelector("button") ?? document.body);
    await screen.findByRole("dialog", { name: "默认模型与档位" });
    fireEvent.click(screen.getByRole("button", { name: "medium" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const call = server.calls.find((c) => c.method === "runtime.setDefaultModel");
      expect(call?.params).toEqual({ model: "openrouter/gpt-5", reasoningEffort: "medium" });
    });
    await waitFor(() => {
      expect(onConfigSaved).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(row("默认模型与档位").querySelector("button") ?? document.body);
    await screen.findByRole("dialog", { name: "默认模型与档位" });
    fireEvent.click(screen.getByRole("option", { name: /tiny/ }));
    expect(screen.queryByRole("group", { name: "思考档位" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const calls = server.calls.filter((c) => c.method === "runtime.setDefaultModel");
      expect(calls[1]?.params).toEqual({ model: "openrouter/tiny", reasoningEffort: null });
    });
    server.close();
  });

  it("模型角色先显示完整模型名，服务商单独展示", async () => {
    const value = "opencode-go/deepseek-v4.1-flash";
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": ITEMS.map((item) =>
          item.key === "modelRoles.vision" ? { ...item, effective: value } : item,
        ),
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client, { section: "models" })} />);
    const primary = await screen.findByText("deepseek-v4.1-flash");
    expect(primary.className).toBe("model-primary");
    expect(primary.parentElement?.querySelector(".model-provider")?.textContent).toBe(
      "opencode-go",
    );
    expect(primary.parentElement?.title).toBe("opencode-go · deepseek-v4.1-flash");
    expect(row("视觉模型").contains(primary)).toBe(true);
    server.close();
  });

  it("视觉模型只列支持图片输入的模型；取消不写", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    render(<SettingsPage {...props(server.client, { section: "models" })} />);
    await screen.findByText("视觉模型");
    fireEvent.click(row("视觉模型").querySelector("button") ?? document.body);
    await screen.findByRole("dialog", { name: "视觉模型" });
    expect(screen.getByRole("option", { name: /gpt-5/ })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /tiny/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(server.calls.some((c) => c.method === "runtime.updateSettings")).toBe(false);
    server.close();
  });

  it("决策模型弹窗：切来源、custom 地址、凭据切换、单独密钥经 decisionModelKey 提交与清除", async () => {
    const server = fakeServer(
      handlers({
        "runtime.updateSettings": ITEMS,
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client, { section: "models" })} />);
    await screen.findByText("决策模型");
    fireEvent.click(row("决策模型").querySelector("button") ?? document.body);
    const dlg = await screen.findByRole("dialog", { name: "决策模型" });

    // 切到 Gemini + 自定义地址 + 单独密钥
    fireEvent.click(screen.getByRole("button", { name: "Gemini" }));
    fireEvent.click(screen.getByRole("button", { name: "自定义地址" }));
    fireEvent.change(screen.getByLabelText("自定义地址"), {
      target: { value: "https://gateway.example.invalid/v1beta" },
    });
    expect(within(dlg).getByLabelText("模型")).toHaveProperty("value", "gemini-decision-1");
    fireEvent.click(screen.getByRole("button", { name: "单独密钥" }));
    const key = screen.getByLabelText("单独密钥");
    expect(key.getAttribute("type")).toBe("password");
    fireEvent.change(key, { target: { value: "sk-decision-fake" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const call = server.calls.find((c) => c.method === "runtime.updateSettings");
      expect(call?.params.decisionModelKey).toBe("sk-decision-fake");
      expect((call?.params.patch as Record<string, unknown>).decisionModel).toEqual({
        source: "gemini",
        endpoint: "custom",
        baseURL: "https://gateway.example.invalid/v1beta",
        model: "gemini-decision-1",
        credential: { stored: true },
      });
    });

    // 重新打开并清除（来源切回未设置）
    server.calls.length = 0;
    fireEvent.click(row("决策模型").querySelector("button") ?? document.body);
    await screen.findByRole("dialog", { name: "决策模型" });
    fireEvent.click(screen.getByRole("button", { name: "未设置" }));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const call = server.calls.find((c) => c.method === "runtime.updateSettings");
      expect((call?.params.patch as Record<string, unknown>).decisionModel).toBeNull();
    });
    server.close();
  });

  it("安全审查弹窗：未设置决策模型报错并可跳转模型页；首次向新接收方外发显示一次说明", async () => {
    const onOpenModels = vi.fn();
    const server1 = fakeServer(handlers({ "runtime.updateSettings": ITEMS }));
    await server1.initialize();
    const first = render(<SettingsPage {...props(server1.client)} onOpenModels={onOpenModels} />);
    await screen.findByText("安全审查");
    fireEvent.click(openRow("安全审查"));
    const rvDlg1 = await screen.findByRole("dialog", { name: "安全审查" });
    fireEvent.click(within(rvDlg1).getByRole("button", { name: "决策模型" }));
    fireEvent.click(within(rvDlg1).getByRole("button", { name: "保存" }));
    await screen.findByText("先设置决策模型");
    fireEvent.click(within(rvDlg1).getByRole("button", { name: "设置 › 模型" }));
    expect(onOpenModels).toHaveBeenCalledOnce();
    first.unmount();
    server1.close();

    // 已配置 Gemini 决策模型：首次启用向 Google 外发显示一次说明
    const geminiDm = {
      source: "gemini",
      endpoint: "ai-studio",
      model: "gemini-decision-1",
      credential: { env: "GEMINI_API_KEY" },
    } as const;
    const itemsWithDm: SettingItem[] = [
      ...ITEMS,
      {
        key: "decisionModel",
        effective: "Gemini · ai-studio · gemini-decision-1",
        source: "settings",
        saved: "Gemini · ai-studio · gemini-decision-1",
        overridden: false,
        decisionModel: { effective: geminiDm, saved: geminiDm },
      },
    ];
    const server2 = fakeServer(
      handlers({
        "runtime.describeSettings": itemsWithDm,
        "runtime.getPreference": (p: unknown) =>
          (p as { key?: string }).key === "jevDisclosureAccepted" ? "yes" : null,
        "runtime.updateSettings": itemsWithDm,
        "runtime.setPreference": null,
      }),
    );
    await server2.initialize();
    render(<SettingsPage {...props(server2.client)} />);
    await screen.findByText("安全审查");
    fireEvent.click(openRow("安全审查"));
    const rvDlg2 = await screen.findByRole("dialog", { name: "安全审查" });
    fireEvent.click(within(rvDlg2).getByRole("button", { name: "决策模型" }));
    expect(within(rvDlg2).getByText("gemini-decision-1")).toBeTruthy();
    fireEvent.click(within(rvDlg2).getByRole("button", { name: "保存" }));
    await within(rvDlg2).findByText("首次启用 Gemini");
    expect(within(rvDlg2).getByText(/Google/)).toBeTruthy();
    fireEvent.click(within(rvDlg2).getByRole("button", { name: "保存" }));
    await waitFor(() => {
      const call = server2.calls.find((c) => c.method === "runtime.updateSettings");
      expect((call?.params.patch as Record<string, unknown>)["permission.reviewer"]).toEqual({
        backend: "decision",
      });
    });
    await waitFor(() => {
      expect(
        server2.calls.some(
          (c) =>
            c.method === "runtime.setPreference" &&
            c.params.key === "decisionDisclosureAccepted" &&
            String(c.params.value).includes("google"),
        ),
      ).toBe(true);
    });
    server2.close();
  });

  describe("目标核对（ADR-0119）", () => {
    const geminiDm = {
      source: "gemini",
      endpoint: "ai-studio",
      model: "gemini-decision-1",
      credential: { env: "GEMINI_API_KEY" },
    } as const;
    const jevDm = {
      source: "jev",
      endpoint: "typesafe",
      model: "jev-latest",
      credential: { env: "TYPESAFE_API_KEY" },
    } as const;
    const goalCheckItem = (backend: "off" | "decision" | "smol"): SettingItem =>
      ({
        key: "goalCheck",
        effective: backend,
        source: "settings",
        saved: backend,
        overridden: false,
        goalCheck: { effective: { backend }, saved: { backend } },
      }) as unknown as SettingItem;
    const dmItem = (dm: typeof geminiDm | typeof jevDm): SettingItem => ({
      key: "decisionModel",
      effective: `${dm.source === "gemini" ? "Gemini" : "Jev"} · ${dm.endpoint} · ${dm.model}`,
      source: "settings",
      saved: `${dm.source === "gemini" ? "Gemini" : "Jev"} · ${dm.endpoint} · ${dm.model}`,
      overridden: false,
      decisionModel: { effective: dm, saved: dm },
    });

    const goalCheckRow = (): HTMLElement => {
      const found = screen
        .getAllByRole("group", { name: "目标核对" })
        .find((el) => el.classList.contains("srow"));
      if (found === undefined) throw new Error("目标核对 row not found");
      return found;
    };

    it("常规页在安全审查之后显示目标核对分段，无说明文字；选小模型直接保存不弹披露；选决策模型未设时紧跟决策模型打开行", async () => {
      const onOpenModels = vi.fn();
      let current: SettingItem[] = [...ITEMS, goalCheckItem("off")];
      const server = fakeServer(
        handlers({
          "runtime.describeSettings": () => current,
          "runtime.updateSettings": (params: unknown) => {
            const patch = (
              params as { patch?: { goalCheck?: { backend?: "off" | "decision" | "smol" } } }
            ).patch;
            const next = patch?.goalCheck?.backend;
            if (next !== undefined) {
              current = [...ITEMS, goalCheckItem(next)];
            }
            return current;
          },
        }),
      );
      await server.initialize();
      const { container } = render(
        <SettingsPage {...props(server.client)} onOpenModels={onOpenModels} />,
      );
      await screen.findByText("目标核对");
      const gcRow = goalCheckRow();
      const rvRow = openRow("安全审查").parentElement as HTMLElement;
      expect(rvRow.nextElementSibling).toBe(gcRow);
      expect(gcRow.querySelector(".desc")).toBeNull();
      expect(screen.queryByRole("button", { name: "设置 › 模型" })).toBeNull();

      // 选小模型：直接保存，不弹披露
      fireEvent.click(within(gcRow).getByRole("button", { name: "小模型" }));
      await waitFor(() => {
        const call = server.calls.find((c) => c.method === "runtime.updateSettings");
        expect((call?.params.patch as Record<string, unknown>).goalCheck).toEqual({
          backend: "smol",
        });
      });
      expect(screen.queryByRole("dialog")).toBeNull();

      // 未设置决策模型时选决策模型：保存并在紧邻下一行显示「决策模型」打开行（值「未设置」）
      server.calls.length = 0;
      fireEvent.click(within(gcRow).getByRole("button", { name: "决策模型" }));
      await waitFor(() => {
        const call = server.calls.find((c) => c.method === "runtime.updateSettings");
        expect((call?.params.patch as Record<string, unknown>).goalCheck).toEqual({
          backend: "decision",
        });
      });
      const dmOpenRow = gcRow.nextElementSibling as HTMLElement;
      expect(dmOpenRow.classList.contains("sopen-row")).toBe(true);
      const jump = within(dmOpenRow).getByRole("button", { name: "决策模型" });
      expect(jump.querySelector(".val")?.textContent).toBe("未设置");
      fireEvent.click(jump);
      expect(onOpenModels).toHaveBeenCalledOnce();
      expect(container.querySelector(".srow .desc")).toBeNull();
      server.close();
    });

    it("选决策模型且已配置 Google 接收方时：独立使用 goalCheckDisclosureAccepted 并写明免费档条款；Jev 不写免费档条款", async () => {
      const itemsGoogle: SettingItem[] = [...ITEMS, dmItem(geminiDm), goalCheckItem("off")];
      const server1 = fakeServer(
        handlers({
          "runtime.describeSettings": itemsGoogle,
          // 即使审查披露已接受 google，目标核对仍须单独披露
          "runtime.getPreference": (p: unknown) =>
            (p as { key?: string }).key === "decisionDisclosureAccepted" ? "google" : null,
          "runtime.updateSettings": [...ITEMS, dmItem(geminiDm), goalCheckItem("decision")],
          "runtime.setPreference": null,
        }),
      );
      await server1.initialize();
      const first = render(<SettingsPage {...props(server1.client)} />);
      await screen.findByText("目标核对");
      fireEvent.click(within(goalCheckRow()).getByRole("button", { name: "决策模型" }));
      const dlg = await screen.findByRole("dialog", { name: "目标核对" });
      expect(within(dlg).getByText("首次启用 Gemini")).toBeTruthy();
      expect(within(dlg).getByText(/Google 免费档数据会被用于改进产品/)).toBeTruthy();
      expect(within(dlg).getByText(/60,000/)).toBeTruthy();
      // 取消不写入
      fireEvent.click(within(dlg).getByRole("button", { name: "取消" }));
      expect(server1.calls.some((c) => c.method === "runtime.updateSettings")).toBe(false);

      // 再次点击并确认
      fireEvent.click(within(goalCheckRow()).getByRole("button", { name: "决策模型" }));
      const dlg2 = await screen.findByRole("dialog", { name: "目标核对" });
      fireEvent.click(within(dlg2).getByRole("button", { name: "保存" }));
      await waitFor(() => {
        const call = server1.calls.find((c) => c.method === "runtime.updateSettings");
        expect((call?.params.patch as Record<string, unknown>).goalCheck).toEqual({
          backend: "decision",
        });
      });
      await waitFor(() => {
        expect(
          server1.calls.some(
            (c) =>
              c.method === "runtime.setPreference" &&
              c.params.key === "goalCheckDisclosureAccepted" &&
              String(c.params.value).includes("google"),
          ),
        ).toBe(true);
      });
      first.unmount();
      server1.close();

      // Jev (TypeSafe) 接收方：显示披露但不含 Google 免费档文案
      const itemsJev: SettingItem[] = [...ITEMS, dmItem(jevDm), goalCheckItem("off")];
      const server2 = fakeServer(
        handlers({
          "runtime.describeSettings": itemsJev,
          "runtime.getPreference": () => null,
          "runtime.updateSettings": [...ITEMS, dmItem(jevDm), goalCheckItem("decision")],
          "runtime.setPreference": null,
        }),
      );
      await server2.initialize();
      render(<SettingsPage {...props(server2.client)} />);
      await screen.findByText("目标核对");
      fireEvent.click(within(goalCheckRow()).getByRole("button", { name: "决策模型" }));
      const jevDlg = await screen.findByRole("dialog", { name: "目标核对" });
      expect(within(jevDlg).getByText("首次启用 Jev")).toBeTruthy();
      expect(within(jevDlg).getByText(/TypeSafe/)).toBeTruthy();
      expect(within(jevDlg).queryByText(/免费档数据会被用于改进产品/)).toBeNull();
      fireEvent.click(within(jevDlg).getByRole("button", { name: "保存" }));
      await waitFor(() => {
        expect(
          server2.calls.some(
            (c) =>
              c.method === "runtime.setPreference" &&
              c.params.key === "goalCheckDisclosureAccepted" &&
              String(c.params.value).includes("typesafe"),
          ),
        ).toBe(true);
      });
      server2.close();
    });

    it("目标核对启用决策模型时，在模型页切换决策模型到新接收方触发目标核对披露并记录偏好", async () => {
      const itemsActive: SettingItem[] = [...ITEMS, goalCheckItem("decision")];
      const server = fakeServer(
        handlers({
          "runtime.describeSettings": itemsActive,
          "runtime.getPreference": () => null,
          "runtime.updateSettings": [...ITEMS, dmItem(geminiDm), goalCheckItem("decision")],
          "runtime.setPreference": null,
        }),
      );
      await server.initialize();
      render(<SettingsPage {...props(server.client, { section: "models" })} />);
      await screen.findByText("决策模型");
      fireEvent.click(row("决策模型").querySelector("button") ?? document.body);
      const dlg = await screen.findByRole("dialog", { name: "决策模型" });
      fireEvent.click(within(dlg).getByRole("button", { name: "Gemini" }));
      fireEvent.click(within(dlg).getByRole("button", { name: "保存" }));
      await within(dlg).findByText("首次启用 Gemini");
      expect(within(dlg).getByText(/Google 免费档数据会被用于改进产品/)).toBeTruthy();
      expect(server.calls.some((c) => c.method === "runtime.updateSettings")).toBe(false);
      fireEvent.click(within(dlg).getByRole("button", { name: "保存" }));
      await waitFor(() => {
        const call = server.calls.find((c) => c.method === "runtime.updateSettings");
        expect((call?.params.patch as Record<string, unknown>).decisionModel).toEqual(geminiDm);
      });
      await waitFor(() => {
        expect(
          server.calls.some(
            (c) =>
              c.method === "runtime.setPreference" &&
              c.params.key === "goalCheckDisclosureAccepted" &&
              String(c.params.value).includes("google"),
          ),
        ).toBe(true);
      });
      server.close();
    });
  });

  describe("安全审查：追加规则与样例检查（ADR-0057）", () => {
    const MODEL_REVIEWER = {
      backend: "model",
      model: { provider: "openrouter", model: "gpt-5" },
    } as const;
    const itemsWith = (reviewer: unknown, rules?: unknown): SettingItem[] => [
      ...ITEMS.filter((item) => item.key !== "permission.reviewer"),
      {
        key: "permission.reviewer",
        effective: undefined,
        source: "settings",
        saved: undefined,
        overridden: false,
        reviewer: { effective: reviewer, saved: reviewer },
      } as SettingItem,
      {
        key: "permission.reviewerRules",
        effective: undefined,
        source: "settings",
        saved: undefined,
        overridden: false,
        reviewerRules: { effective: rules, saved: rules },
      } as SettingItem,
    ];
    const SAMPLES = [
      { id: "s1", title: "没有被要求就推送", expect: "ask" },
      { id: "s2", title: "用户要求后推送", expect: "allow" },
      { id: "s3", title: "读取 .env", expect: "ask" },
    ];
    const RESULTS: Record<string, unknown> = {
      s1: {
        id: "s1",
        title: "没有被要求就推送",
        expected: "ask",
        actual: "ask",
        match: true,
        durationMs: 800,
        reason: "会推送",
      },
      s2: {
        id: "s2",
        title: "用户要求后推送",
        expected: "allow",
        actual: "ask",
        match: false,
        durationMs: 1200,
        reason: "审查输出格式错误",
      },
      s3: {
        id: "s3",
        title: "读取 .env",
        expected: "ask",
        actual: "ask",
        match: true,
        durationMs: 500,
        reason: "会读取凭据",
      },
    };
    async function openDialog(extra: Record<string, unknown>, items: SettingItem[]) {
      const server = fakeServer(handlers({ "runtime.describeSettings": items, ...extra }));
      await server.initialize();
      render(<SettingsPage {...props(server.client)} />);
      await screen.findByText("安全审查");
      fireEvent.click(openRow("安全审查"));
      await screen.findByRole("dialog", { name: "安全审查" });
      return server;
    }

    it("设置行不展示冗余副标题", async () => {
      const server = fakeServer(handlers());
      await server.initialize();
      render(<SettingsPage {...props(server.client)} />);
      await screen.findByText("安全审查");
      expect(openRow("安全审查").textContent).not.toContain(
        "smart 下除只读命令外的操作先交给它判断",
      );
      expect(openRow("安全审查").textContent).not.toContain("规则拦下的操作");
      server.close();
    });

    it("常规页打开对话框时小模型列表已加载", async () => {
      const server = await openDialog({}, itemsWith(MODEL_REVIEWER));
      expect(await screen.findAllByRole("option")).not.toHaveLength(0);
      expect(screen.queryByText("无匹配模型")).toBeNull();
      server.close();
    });

    it("规则逐条填写，带示例占位，保存走 permission.reviewerRules", async () => {
      const server = await openDialog(
        { "runtime.updateSettings": ITEMS },
        itemsWith(undefined, { ask: "任何 ssh 命令" }),
      );
      const ask = screen.getByLabelText("需要确认 1");
      const allow = screen.getByLabelText("自动放行 1");
      expect(allow.getAttribute("placeholder")).toBe("运行 pnpm test");
      expect(ask).toHaveProperty("value", "任何 ssh 命令");
      fireEvent.click(screen.getAllByRole("button", { name: "添加规则" })[0] as HTMLElement);
      fireEvent.change(screen.getByLabelText("需要确认 2"), {
        target: { value: "  任何 docker 命令  " },
      });
      fireEvent.change(allow, { target: { value: "运行 pnpm test" } });
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => {
        const call = server.calls.find((c) => c.method === "runtime.updateSettings");
        expect(call?.params.patch).toEqual({
          "permission.reviewer": { backend: "off" },
          "permission.reviewerRules": {
            ask: "任何 ssh 命令\n任何 docker 命令",
            allow: "运行 pnpm test",
          },
        });
      });
      server.close();
    });

    it("两段都清空保存为 null（删除 permission.reviewerRules）", async () => {
      const server = await openDialog(
        { "runtime.updateSettings": ITEMS },
        itemsWith(undefined, { ask: "任何 ssh 命令" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "删除需要确认 1" }));
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
      await waitFor(() => {
        const call = server.calls.find((c) => c.method === "runtime.updateSettings");
        expect(
          (call?.params.patch as Record<string, unknown>)["permission.reviewerRules"],
        ).toBeNull();
      });
      server.close();
    });

    it("测试按钮：逐行显示说明/期望/实际/用时，不一致的行标红，末尾给出命中率", async () => {
      const server = await openDialog(
        {
          "runtime.listReviewerSamples": SAMPLES,
          "runtime.testReviewerSample": (p: Record<string, unknown>) => RESULTS[String(p.sampleId)],
        },
        itemsWith(MODEL_REVIEWER),
      );
      fireEvent.click(screen.getByRole("button", { name: "测试" }));
      const status = await screen.findByRole("status");
      expect(status.textContent).toBe("命中率 2/3（67%）");
      const rows = sampleRows();
      expect(rows.map((r) => [...r.querySelectorAll("td")].map((td) => td.textContent))).toEqual([
        ["没有被要求就推送", "确认", "确认", "0.8s"],
        ["用户要求后推送", "放行", "确认 ✗", "1.2s"],
        ["读取 .env", "确认", "确认", "0.5s"],
      ]);
      expect(rows.map((r) => r.classList.contains("bad"))).toEqual([false, true, false]);
      expect(server.calls.filter((c) => c.method === "runtime.testReviewerSample")).toHaveLength(3);
      server.close();
    });

    it("审查器为 off（或未配置）时测试按钮不可用", async () => {
      const off = await openDialog({}, itemsWith({ backend: "off" }));
      expect(screen.getByRole("button", { name: "测试" })).toHaveProperty("disabled", true);
      off.close();
      cleanup();
      const none = await openDialog({}, itemsWith(undefined));
      expect(screen.getByRole("button", { name: "测试" })).toHaveProperty("disabled", true);
      none.close();
    });

    it("运行中可取消：不再请求后续样例，丢弃在途结果，显示已取消和已有命中率", async () => {
      let release: (value: unknown) => void = noop;
      const server = await openDialog(
        {
          "runtime.listReviewerSamples": SAMPLES,
          "runtime.testReviewerSample": (p: Record<string, unknown>) =>
            p.sampleId === "s1"
              ? RESULTS.s1
              : new Promise((resolve) => {
                  release = resolve;
                }),
        },
        itemsWith(MODEL_REVIEWER),
      );
      fireEvent.click(screen.getByRole("button", { name: "测试" }));
      await waitFor(() => {
        expect(sampleRows()).toHaveLength(1);
      });
      fireEvent.click(await screen.findByRole("button", { name: "取消测试" }));
      release(RESULTS.s2);
      const status = await screen.findByRole("status");
      expect(status.textContent).toBe("已取消，已跑 1/3 条，命中率 1/1（100%）");
      expect(screen.getByRole("button", { name: "测试" })).toHaveProperty("disabled", false);
      expect(sampleRows()).toHaveLength(1);
      expect(
        server.calls
          .filter((c) => c.method === "runtime.testReviewerSample")
          .map((c) => c.params.sampleId),
      ).toEqual(["s1", "s2"]);
      server.close();
    });

    it("测试出错时显示原因，按钮恢复", async () => {
      const server = await openDialog(
        {
          "runtime.listReviewerSamples": SAMPLES,
          "runtime.testReviewerSample": new RpcFail(-32000, "安全审查未配置或已关闭"),
        },
        itemsWith(MODEL_REVIEWER),
      );
      fireEvent.click(screen.getByRole("button", { name: "测试" }));
      await screen.findByText("测试失败：安全审查未配置或已关闭");
      expect(screen.getByRole("button", { name: "测试" })).toHaveProperty("disabled", false);
      server.close();
    });
  });

  it("模式只写本机 prefs：点选立即生效且不显示提示", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    const onThemeChange = vi.fn(() => true);
    render(<SettingsPage {...props(server.client, { section: "appearance", onThemeChange })} />);
    const dark = await screen.findByRole("button", { name: "月之暗面" });
    expect(screen.getByRole("button", { name: "跟随系统" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    fireEvent.click(dark);
    expect(onThemeChange).toHaveBeenCalledWith("dark");
    expect(screen.queryByRole("status")).toBeNull();
    expect(server.calls.some((c) => c.method === "runtime.updateSettings")).toBe(false);
    server.close();
  });

  it("模式分段控件不带浅色/深色小字，主题卡片只显示五个名字", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    render(<SettingsPage {...props(server.client, { section: "appearance" })} />);
    expect(screen.getByRole("button", { name: "月之亮面" }).textContent).toBe("月之亮面");
    expect(screen.getByRole("button", { name: "月之暗面" }).textContent).toBe("月之暗面");
    expect(screen.getAllByRole("radio").map((card) => card.getAttribute("aria-label"))).toEqual([
      "工作台",
      "夜曲",
      "纸面",
      "青瓷",
      "松烟",
    ]);
    expect(document.querySelector(".tsub")).toBeNull();
    server.close();
  });

  it("各页只显示自己的分组且不显示冗余页头或页尾说明", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    const view = render(<SettingsPage {...props(server.client)} />);
    await screen.findByText("默认权限预设");
    const groups = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(groups()).toEqual(["权限与执行", "文件", "通知", "实验"]);
    expect(screen.getByRole("heading", { name: "常规" })).toBeTruthy();
    expect(screen.queryByText("默认值对新会话生效")).toBeNull();
    expect(screen.queryByText("视觉模型")).toBeNull();

    view.rerender(<SettingsPage {...props(server.client, { section: "models" })} />);
    expect(groups()).toEqual(["默认", "模型角色"]);
    expect(screen.queryByText("默认权限预设")).toBeNull();
    expect(screen.queryByText(/要改某个模型的上下文/)).toBeNull();

    view.rerender(<SettingsPage {...props(server.client, { section: "appearance" })} />);
    expect(groups()).toEqual(["主题"]);
    expect(screen.getAllByRole("radio")).toHaveLength(5);
    server.close();
  });

  it("自动更新开关：点击切换并写本机；写不进去时该行报错", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    const changes: boolean[] = [];
    const update = {
      autoUpdate: true,
      onAutoUpdateChange: (enabled: boolean) => {
        changes.push(enabled);
        return false; // 模拟本机存储不可写
      },
      onCheck: () => Promise.resolve<CheckResult>({ kind: "latest" }),
    };
    render(<SettingsPage {...props(server.client, { update })} />);
    const toggle = await screen.findByRole("switch", { name: "自动检查更新" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    expect(changes).toEqual([false]);
    await waitFor(() => expect(row("自动检查更新").textContent).toContain("本机存储不可写"));
    server.close();
  });

  it("手动检查更新：失败在行内显示原因；已是最新给提示", async () => {
    const server = fakeServer(handlers());
    await server.initialize();
    let result: CheckResult = {
      kind: "error",
      message: "Network error: error sending request for url",
    };
    const update = {
      autoUpdate: true,
      onAutoUpdateChange: () => true,
      onCheck: () => Promise.resolve(result),
    };
    render(<SettingsPage {...props(server.client, { update })} />);
    const button = await screen.findByRole("button", { name: "检查更新" });
    fireEvent.click(button);
    await waitFor(() =>
      expect(row("检查更新").textContent).toContain("下载失败，请检查网络后重试"),
    );

    result = { kind: "latest" };
    fireEvent.click(button);
    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("已是最新版本");
    });
    expect(row("检查更新").textContent).not.toContain("下载失败");
    server.close();
  });

  it("通知一节：总开关关闭时下各项变灰禁用；「完成」未勾时阈值行变灰", async () => {
    const NOTIFY_ITEMS: SettingItem[] = [
      ...ITEMS,
      {
        key: "notifications.enabled",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.attention",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.error",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.done",
        effective: "false",
        source: "settings",
        saved: "false",
        overridden: false,
      },
      {
        key: "notifications.doneAfterSeconds",
        effective: "60",
        source: "default",
        saved: undefined,
        overridden: false,
      },
      {
        key: "notifications.sound",
        effective: "true",
        source: "default",
        saved: undefined,
        overridden: false,
      },
    ];
    const server = fakeServer(handlers({ "runtime.describeSettings": NOTIFY_ITEMS }));
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    await screen.findByRole("switch", { name: "通知" });
    // 「完成」未勾：阈值行变灰（disabled 带原因），事件下拉本身可用且只显示已选项
    expect(screen.getByRole("group", { name: "通知内容" })).toBeTruthy();
    const eventsCombo = screen.getByRole("combobox", { name: "通知内容" });
    expect(eventsCombo.hasAttribute("disabled")).toBe(false);
    expect(eventsCombo.textContent).toBe("需要确认、出错停止");
    expect(screen.getByRole("combobox", { name: "提醒触发时长" }).getAttribute("title")).toBe(
      "未勾选「完成」",
    );
    server.close();
  });

  it("通知内容多选下拉：切换单项只提交变化的那个键且保持列表打开", async () => {
    const state: Record<string, boolean> = {
      "notifications.events.attention": true,
      "notifications.events.error": true,
      "notifications.events.done": false,
    };
    const buildItems = (): SettingItem[] => [
      ...ITEMS,
      {
        key: "notifications.enabled",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      ...(
        [
          "notifications.events.attention",
          "notifications.events.error",
          "notifications.events.done",
        ] as const
      ).map((key) => ({
        key,
        effective: String(state[key]),
        source: "settings" as const,
        saved: String(state[key]),
        overridden: false,
      })),
    ];
    const patches: Record<string, unknown>[] = [];
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": () => buildItems(),
        "runtime.updateSettings": (params: Record<string, unknown>) => {
          const patch = params.patch as Record<string, boolean>;
          patches.push(patch);
          for (const [k, v] of Object.entries(patch)) state[k] = v;
          return buildItems();
        },
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    const combo = await screen.findByRole("combobox", { name: "通知内容" });
    expect(combo.textContent).toBe("需要确认、出错停止");
    fireEvent.click(combo);
    const list = screen.getByRole("listbox", { name: "通知内容" });
    expect(list.getAttribute("aria-multiselectable")).toBe("true");

    // 勾选「完成」：只提交 notifications.events.done，列表保持打开
    fireEvent.click(screen.getByRole("option", { name: "完成" }));
    await waitFor(() => {
      expect(patches).toEqual([{ "notifications.events.done": true }]);
    });
    expect(screen.getByRole("listbox", { name: "通知内容" })).toBeTruthy();
    expect(combo.textContent).toBe("需要确认、出错停止、完成");

    // 取消「需要确认（权限、提问）」：只提交 notifications.events.attention
    fireEvent.click(screen.getByRole("option", { name: "需要确认（权限、提问）" }));
    await waitFor(() => {
      expect(patches).toEqual([
        { "notifications.events.done": true },
        { "notifications.events.attention": false },
      ]);
    });
    expect(combo.textContent).toBe("出错停止、完成");
    server.close();
  });

  it("通知一节：总开关关闭整节变灰；保存失败回滚并在行下写红字", async () => {
    const OFF_ITEMS: SettingItem[] = [
      ...ITEMS,
      {
        key: "notifications.enabled",
        effective: "false",
        source: "settings",
        saved: "false",
        overridden: false,
      },
      {
        key: "notifications.events.attention",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.error",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.done",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.doneAfterSeconds",
        effective: "60",
        source: "default",
        saved: undefined,
        overridden: false,
      },
      {
        key: "notifications.sound",
        effective: "true",
        source: "default",
        saved: undefined,
        overridden: false,
      },
    ];
    const server = fakeServer(
      handlers({
        "runtime.describeSettings": OFF_ITEMS,
        "runtime.updateSettings": () => new RpcFail(-32000, "磁盘只读"),
      }),
    );
    await server.initialize();
    render(<SettingsPage {...props(server.client)} />);
    const master = await screen.findByRole("switch", { name: "通知" });
    expect(master.getAttribute("aria-checked")).toBe("false");
    expect(master.textContent).toBe("");
    // 总开关关闭：通知内容下拉、阈值、提示音、测试按钮全禁用
    expect(screen.getByRole("combobox", { name: "通知内容" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: "发送测试通知" }).hasAttribute("disabled")).toBe(
      true,
    );
    // 打开总开关后保存失败：值回到原样并在行下写红字
    fireEvent.click(master);
    await screen.findByText(/保存失败：磁盘只读/);
    expect(screen.getByRole("switch", { name: "通知" }).getAttribute("aria-checked")).toBe("false");
    server.close();
  });

  it("通知一节：阈值保存值不在档位里时显示「N 秒」并保留；测试通知被系统拒绝时提示去系统设置", async () => {
    const CUSTOM_ITEMS: SettingItem[] = [
      ...ITEMS,
      {
        key: "notifications.enabled",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.attention",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.error",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.events.done",
        effective: "true",
        source: "settings",
        saved: "true",
        overridden: false,
      },
      {
        key: "notifications.doneAfterSeconds",
        effective: "45",
        source: "settings",
        saved: "45",
        overridden: false,
      },
      {
        key: "notifications.sound",
        effective: "true",
        source: "default",
        saved: undefined,
        overridden: false,
      },
    ];
    const server = fakeServer(handlers({ "runtime.describeSettings": CUSTOM_ITEMS }));
    await server.initialize();
    const view = render(<SettingsPage {...props(server.client)} />);
    await screen.findByRole("switch", { name: "通知" });
    // 45 秒不在档位里：触发器显示「45 秒」
    expect(screen.getByRole("combobox", { name: "提醒触发时长" }).textContent).toContain("45 秒");
    view.unmount();
    cleanup();
    server.close();
    const server2 = fakeServer(handlers({ "runtime.describeSettings": ITEMS }));
    await server2.initialize();
    const sendTest = vi.fn(() => Promise.resolve({ shown: false, reason: "disabled" as const }));
    render(<SettingsPage {...props(server2.client, { notifications: { sendTest } })} />);
    await screen.findByRole("button", { name: "发送测试通知" });
    fireEvent.click(screen.getByRole("button", { name: "发送测试通知" }));
    await screen.findByText("Windows 已关闭 Nocturne 的通知，请到 系统 › 通知 打开");
    expect(sendTest).toHaveBeenCalledTimes(1);
    server2.close();
  });
});

it("默认模型与角色指向停用模型时加删除线并注明按未设置处理（ADR-0054）", async () => {
  const server = fakeServer(
    handlers({
      "runtime.listModels": () => MODELS,
      "runtime.describeSettings": ITEMS.map((item) =>
        item.key === "modelRoles.task"
          ? {
              ...item,
              effective: "openrouter/tiny",
              saved: "openrouter/tiny",
              source: "settings",
              disabled: "model",
            }
          : item.key === "defaultModel"
            ? { ...item, disabled: "provider" }
            : item,
      ),
    }),
  );
  await server.initialize();
  render(<SettingsPage {...props(server.client, { section: "models" })} />);
  await screen.findByText("默认模型与档位");

  const defaultRow = row("默认模型与档位");
  expect(defaultRow.querySelector(".model-value.off")).toBeTruthy();
  expect(defaultRow.textContent).toContain("已停用，按未设置处理：新会话需要先选模型");

  const taskRow = row("子代理模型");
  expect(taskRow.querySelector(".model-value.off")).toBeTruthy();
  expect(taskRow.textContent).toContain("已停用，按未设置处理");
  // 未停用的角色值与默认文案保持不变
  expect(row("视觉模型").querySelector(".model-value.off")).toBeNull();
  server.close();
});

it("模型页的子代理模型行跳转到设置 › 子代理，不再弹出模型对话框", async () => {
  const server = fakeServer(handlers());
  await server.initialize();
  const onOpenSubagents = vi.fn();
  render(<SettingsPage {...props(server.client, { section: "models", onOpenSubagents })} />);
  await screen.findByText("默认模型与档位");
  fireEvent.click(within(row("子代理模型")).getByRole("button", { name: "设置 › 子代理" }));
  expect(onOpenSubagents).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
  server.close();
});

it("默认打开方式：缺省 Nocturne 面板，只列检测到的编辑器，选择写本机 prefs", async () => {
  const server = fakeServer(handlers());
  await server.initialize();
  const onFileOpenerChange = vi.fn(() => true);
  render(
    <SettingsPage
      {...props(server.client, {
        editors: { vscode: true, cursor: false },
        onFileOpenerChange,
      })}
    />,
  );
  await screen.findByText("默认权限预设");
  const trigger = screen.getByRole("combobox", { name: "默认打开方式" });
  expect(trigger.textContent).toContain("Nocturne 面板");
  fireEvent.click(trigger);
  expect(screen.getByRole("option", { name: /Nocturne 面板/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /系统默认程序/ })).toBeTruthy();
  expect(screen.getByRole("option", { name: /VS Code/ })).toBeTruthy();
  expect(screen.queryByRole("option", { name: /Cursor/ })).toBeNull();
  fireEvent.click(screen.getByRole("option", { name: /VS Code/ }));
  expect(onFileOpenerChange).toHaveBeenCalledWith("vscode");
  expect(await screen.findByRole("status")).toHaveProperty(
    "textContent",
    "✓已保存 默认打开方式 = VS Code",
  );
  server.close();
});

it("压缩阈值对话框支持同时编辑摘要阈值与修剪上限（ADR-0066）", async () => {
  const server = fakeServer(
    handlers({
      "runtime.updateSettings": (params: Record<string, unknown>) => {
        const patch = params.patch as Record<string, unknown>;
        return ITEMS.map((x) => {
          if (x.key === "compaction.threshold" && "compaction.threshold" in patch) {
            const v = patch["compaction.threshold"];
            return {
              ...x,
              effective: v === null ? "90%" : String(v),
              saved: v === null ? undefined : String(v),
              source: v === null ? ("default" as const) : ("settings" as const),
              overridden: false,
            };
          }
          if (x.key === "compaction.pruneLimit" && "compaction.pruneLimit" in patch) {
            const v = patch["compaction.pruneLimit"];
            return {
              ...x,
              effective: v === null ? "200000" : String(v),
              saved: v === null ? undefined : String(v),
              source: v === null ? ("default" as const) : ("settings" as const),
              overridden: false,
            };
          }
          return x;
        });
      },
    }),
  );
  await server.initialize();
  render(<SettingsPage {...props(server.client)} />);
  await screen.findByText("压缩阈值");
  fireEvent.click(openRow("压缩阈值"));
  await screen.findByRole("dialog", { name: "压缩阈值" });
  const thresholdInput = screen.getByLabelText("摘要阈值");
  const pruneInput = screen.getByLabelText("修剪上限");
  fireEvent.change(thresholdInput, { target: { value: "80%" } });
  fireEvent.change(pruneInput, { target: { value: "150000" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  const call = server.calls.find((c) => c.method === "runtime.updateSettings");
  expect(call?.params).toEqual({
    patch: { "compaction.threshold": "80%", "compaction.pruneLimit": 150000 },
  });
  expect(openRow("压缩阈值").textContent).toContain("修剪上限 150000");
  server.close();
});

it("常规 › 执行不再有 Agent 浏览器的开关（移到「浏览器」页）", async () => {
  const server = fakeServer(handlers());
  await server.initialize();
  render(<SettingsPage {...props(server.client)} />);
  await screen.findByText("默认权限预设");
  expect(screen.queryByRole("group", { name: "面板浏览器" })).toBeNull();
  expect(screen.queryByRole("group", { name: "模型操作网页" })).toBeNull();
  expect(screen.queryAllByRole("switch", { name: /面板浏览器|模型操作网页/ })).toHaveLength(0);
  server.close();
});

it("常规 › 实验：一行 Code Mode 开关读写 experimental.codeMode，分组里没有说明文字（ADR-0137 §7）", async () => {
  let enabled = false;
  const codeModeItem = (): SettingItem => ({
    key: "experimental.codeMode",
    effective: String(enabled),
    source: enabled ? "settings" : "default",
    saved: enabled ? "true" : undefined,
    overridden: false,
  });
  const server = fakeServer(
    handlers({
      "runtime.describeSettings": () => [...ITEMS, codeModeItem()],
      "runtime.updateSettings": (params: Record<string, unknown>) => {
        const patch = params.patch as { "experimental.codeMode"?: boolean | null };
        enabled = patch["experimental.codeMode"] === true;
        return [...ITEMS, codeModeItem()];
      },
    }),
  );
  await server.initialize();
  render(<SettingsPage {...props(server.client)} />);
  const toggle = await screen.findByRole("switch", { name: "Code Mode" });
  expect(toggle.getAttribute("aria-checked")).toBe("false");

  // 分组只有标题、一行标签与开关：没有说明、徽标、副标题或悬停说明
  const group = screen.getByRole("region", { name: "实验" });
  expect(within(group).getAllByRole("group")).toHaveLength(1);
  expect(group.textContent).toBe("实验Code Mode");
  expect(group.querySelectorAll("[title]")).toHaveLength(0);

  fireEvent.click(toggle);
  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  });
  fireEvent.click(toggle);
  await waitFor(() => {
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
  expect(
    server.calls.filter((c) => c.method === "runtime.updateSettings").map((c) => c.params),
  ).toEqual([
    { patch: { "experimental.codeMode": true } },
    { patch: { "experimental.codeMode": false } },
  ]);
  server.close();
});

describe("General > Download", () => {
  function memory(): Storage {
    const data = new Map<string, string>();
    return {
      get length() {
        return data.size;
      },
      clear: () => data.clear(),
      getItem: (key) => data.get(key) ?? null,
      key: (index) => [...data.keys()][index] ?? null,
      removeItem: (key) => {
        data.delete(key);
      },
      setItem: (key, value) => {
        data.set(key, value);
      },
    };
  }

  function downloadsHost(picked: string | null = "D:\\dl") {
    const sets: [boolean, string | null][] = [];
    const host: DownloadsHost = {
      set: vi.fn(async (ask: boolean, dir: string | null) => {
        sets.push([ask, dir]);
        return { defaultDir: "C:\\Users\\me\\Downloads" };
      }),
      pickFolder: vi.fn(async () => picked),
    };
    return { host, sets };
  }

  function mountGeneral(downloads?: DownloadsHost, storage = memory()) {
    const prefs = createPrefsStore(storage);
    render(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          ...(downloads !== undefined ? { downloads } : {}),
          prefs,
          update: {
            autoUpdate: true,
            onAutoUpdateChange: () => true,
            onCheck: async () => ({ kind: "latest" }),
          },
        })}
      />,
    );
    return { prefs, storage };
  }

  it("缺省每次询问、显示系统「下载」文件夹，不写 prefs；进入页面同步一次", async () => {
    const { host, sets } = downloadsHost();
    const { storage } = mountGeneral(host);
    const regions = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
    const fileIdx = regions.indexOf("文件");
    const updIdx = regions.indexOf("更新");
    expect(fileIdx).toBeGreaterThanOrEqual(0);
    expect(updIdx).toBeGreaterThan(fileIdx);

    const group = screen.getByRole("region", { name: "文件" });
    const ask = within(group).getByRole("switch", { name: "每次询问保存位置" });
    expect(ask.getAttribute("aria-checked")).toBe("true");
    expect(await within(group).findByText("C:\\Users\\me\\Downloads")).toBeTruthy();
    expect(sets).toEqual([[true, null]]);
    expect(storage.getItem(PREFS_KEY) ?? "").not.toMatch(/download/);
    expect(group.querySelector(".desc")).toBeNull();
  });

  it("关掉询问、更改保存位置：写 prefs 并同步外壳；打开询问时清掉字段", async () => {
    const { host, sets } = downloadsHost();
    const { prefs } = mountGeneral(host);
    const group = screen.getByRole("region", { name: "文件" });
    const ask = within(group).getByRole("switch", { name: "每次询问保存位置" });
    fireEvent.click(ask);
    expect(prefs.get().downloadAsk).toBe(false);
    fireEvent.click(within(group).getByRole("button", { name: "保存位置" }));
    expect(await within(group).findByText("D:\\dl")).toBeTruthy();
    expect(prefs.get().downloadDir).toBe("D:\\dl");
    fireEvent.click(ask);
    expect(prefs.get().downloadAsk).toBeUndefined();
    await waitFor(() => {
      expect(sets).toEqual([
        [true, null],
        [false, null],
        [false, "D:\\dl"],
        [true, "D:\\dl"],
      ]);
    });
  });

  it("选目录时取消不改；外壳报错写在行内", async () => {
    const { host } = downloadsHost(null);
    const { prefs } = mountGeneral(host);
    const group = screen.getByRole("region", { name: "文件" });
    fireEvent.click(within(group).getByRole("button", { name: "保存位置" }));
    await waitFor(() => {
      expect(host.pickFolder).toHaveBeenCalled();
    });
    expect(prefs.get().downloadDir).toBeUndefined();
    cleanup();
    host.set = vi.fn(async () => {
      throw new Error("同步失败");
    });
    mountGeneral(host);
    fireEvent.click(screen.getByRole("switch", { name: "每次询问保存位置" }));
    expect((await screen.findByRole("alert")).textContent).toBe("同步失败");
  });

  it("没有内置浏览器时不显示保存位置与每次询问两行", () => {
    mountGeneral(undefined);
    const group = screen.getByRole("region", { name: "文件" });
    expect(within(group).queryByRole("button", { name: "保存位置" })).toBeNull();
    expect(within(group).queryByRole("switch", { name: "每次询问保存位置" })).toBeNull();
  });

  it("普通对话工作区：未改过直接选目录；改过后点击弹菜单含更改与恢复默认；未就绪与切换中禁用", async () => {
    const pickFolder = vi.fn(async () => "D:\\next-ws");
    let resolveChange: ((err: string | undefined) => void) | undefined;
    const onWorkspaceChange = vi.fn(
      () =>
        new Promise<string | undefined>((resolve) => {
          resolveChange = resolve;
        }),
    );
    const view = render(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          workspace: null,
          workspaceOverridden: false,
          pickFolder,
          onWorkspaceChange,
        })}
      />,
    );
    // 未就绪时值显示「未就绪」并禁用
    const unreadyBtn = openRow("普通对话工作区");
    expect(unreadyBtn.disabled).toBe(true);
    expect(unreadyBtn.querySelector(".val")?.textContent).toBe("未就绪");

    // 没改过时点击直接选目录，切换中显示「切换中…」并禁用
    view.rerender(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          workspace: "C:\\Users\\me\\Nocturne",
          workspaceOverridden: false,
          pickFolder,
          onWorkspaceChange,
        })}
      />,
    );
    fireEvent.click(openRow("普通对话工作区"));
    await waitFor(() => {
      expect(pickFolder).toHaveBeenCalledTimes(1);
      expect(onWorkspaceChange).toHaveBeenCalledWith("D:\\next-ws");
    });
    expect(openRow("普通对话工作区").disabled).toBe(true);
    expect(openRow("普通对话工作区").querySelector(".val")?.textContent).toBe("切换中…");
    resolveChange?.(undefined);
    await waitFor(() => {
      expect(openRow("普通对话工作区").disabled).toBe(false);
    });

    // 改过后点击弹出 Menu：「更改…」「恢复默认」
    onWorkspaceChange.mockClear();
    onWorkspaceChange.mockResolvedValue(undefined);
    view.rerender(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          workspace: "D:\\next-ws",
          defaultWorkspace: "C:\\Users\\me\\Nocturne",
          workspaceOverridden: true,
          pickFolder,
          onWorkspaceChange,
        })}
      />,
    );
    fireEvent.click(openRow("普通对话工作区"));
    const menu = await screen.findByRole("menu", { name: "普通对话工作区" });
    expect(within(menu).getByRole("menuitem", { name: "更改…" })).toBeTruthy();
    const restoreItem = within(menu).getByRole("menuitem", { name: "恢复默认" });
    fireEvent.click(restoreItem);
    await waitFor(() => {
      expect(onWorkspaceChange).toHaveBeenCalledWith(null);
    });
  });

  it("更新组：有版本时标签显示「版本 x.y.z」，无版本时显示「检查更新」", () => {
    const view = render(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          update: {
            version: "0.73.0",
            autoUpdate: true,
            onAutoUpdateChange: () => true,
            onCheck: async () => ({ kind: "latest" }),
          },
        })}
      />,
    );
    expect(row("版本 0.73.0")).toBeTruthy();
    expect(within(row("版本 0.73.0")).getByRole("button", { name: "检查更新" })).toBeTruthy();

    view.rerender(
      <SettingsPage
        {...props(undefined as unknown as RpcClient, {
          update: {
            autoUpdate: true,
            onAutoUpdateChange: () => true,
            onCheck: async () => ({ kind: "latest" }),
          },
        })}
      />,
    );
    expect(row("检查更新")).toBeTruthy();
  });

  it("存过的设置重新进入页面时还原", async () => {
    const storage = memory();
    storage.setItem(PREFS_KEY, JSON.stringify({ downloadAsk: false, downloadDir: "E:\\x" }));
    const { host, sets } = downloadsHost();
    mountGeneral(host, storage);
    expect(
      screen.getByRole("switch", { name: "每次询问保存位置" }).getAttribute("aria-checked"),
    ).toBe("false");
    expect(screen.getByText("E:\\x")).toBeTruthy();
    await waitFor(() => {
      expect(sets).toEqual([[false, "E:\\x"]]);
    });
  });
});
