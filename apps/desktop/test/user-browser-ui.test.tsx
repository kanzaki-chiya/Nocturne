/**
 * 「我的浏览器」设置页、网站图标缓存、确认卡片、工具行与相关展示点（ADR-0155 / r1226b）。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PendingPermission,
  PermissionRule,
  ToolEntry,
  RuntimeEvent,
} from "@nocturne/core/protocol";
import type { RpcSites, SitesDescription } from "@nocturne/rpc/client";

import { BrowserSettingsPage } from "../src/BrowserSettingsPage";
import {
  Conversation,
  PermissionCard,
  deniedLine,
  toolArgument,
  toolMeta,
} from "../src/Conversation";
import { ensembleActivityParts } from "../src/ensemble-ui";
import type { UserBrowserHost, UserBrowserStatus } from "../src/host";
import { decideNotification, NOTIFY_DEFAULTS } from "../src/notify";
import { createPrefsStore } from "../src/prefs";
import { clearSiteIconCacheForTest, siteIconResolver } from "../src/site-icon";
import { suiteThreadSecondary } from "../src/suite-ui";

afterEach(() => {
  cleanup();
  clearSiteIconCacheForTest();
});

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

function makeUserBrowserHost(initial: UserBrowserStatus[]) {
  let current = initial.map((item) => ({ ...item }));
  const listeners = new Set<() => void>();
  const host: UserBrowserHost & {
    emitChanged: (next: UserBrowserStatus[]) => void;
  } = {
    status: vi.fn(async () => current.map((item) => ({ ...item }))),
    consent: vi.fn(async (browser) => ({
      storeUrl:
        browser === "chrome"
          ? "https://chromewebstore.google.com/detail/test-chrome-id"
          : "https://microsoftedge.microsoft.com/addons/detail/test-edge-id",
    })),
    openStore: vi.fn(async () => undefined),
    setEnabled: vi.fn(async (browser, enabled) => {
      current = current.map((item) => (item.browser === browser ? { ...item, enabled } : item));
      for (const listener of listeners) listener();
    }),
    siteIcon: vi.fn(async (site: string) =>
      site === "github.com" ? "data:image/png;base64,R0lGODlhAQABAAAAACw=" : null,
    ),
    onChanged: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    emitChanged: (next) => {
      current = next.map((item) => ({ ...item }));
      for (const listener of listeners) listener();
    },
  };
  return host;
}

function makeSitesRpc(initial: PermissionRule[] = []): RpcSites {
  let rules = [...initial];
  const listeners = new Set<(description: SitesDescription) => void>();
  return {
    describe: vi.fn(async () => ({ rules: [...rules] })),
    setPermission: vi.fn(async ({ site, action }) => {
      rules = rules.filter((r) => r.pattern !== site);
      if (action !== null) rules = [...rules, { kind: "site", pattern: site, action }];
      const desc = { rules: [...rules] };
      for (const listener of listeners) listener(desc);
      return desc;
    }),
    onChanged: (handler) => {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };
}

describe("设置 › 浏览器 › 我的浏览器", () => {
  it("status 为空时整组不显示", async () => {
    const userBrowser = makeUserBrowserHost([]);
    const sites = makeSitesRpc();
    render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={1}
      />,
    );
    await waitFor(() => expect(userBrowser.status).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "我的浏览器" })).toBeNull();
  });

  it("未连接显示「安装扩展」，确认后调用 consent 并用对应浏览器打开商店页，无商店地址不报错", async () => {
    const userBrowser = makeUserBrowserHost([
      { browser: "chrome", connected: false, enabled: false, online: false },
      { browser: "edge", connected: false, enabled: false, online: false },
    ]);
    const sites = makeSitesRpc();
    render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={1}
      />,
    );
    const group = await screen.findByRole("region", { name: "我的浏览器" });
    const installButtons = within(group).getAllByRole("button", { name: "安装扩展" });
    expect(installButtons).toHaveLength(2);
    // 没连上时第二张网站卡片不出现
    expect(within(group).queryByText("其他网站")).toBeNull();

    const [chromeInstall, edgeInstall] = installButtons;
    if (chromeInstall === undefined || edgeInstall === undefined) {
      throw new Error("缺少安装扩展按钮");
    }

    // 点 Chrome 的「安装扩展」先弹确认，取消不调 consent
    fireEvent.click(chromeInstall);
    const dialog = screen.getByRole("dialog", { name: "启用 Chrome" });
    expect(
      within(dialog).getByText("模型能在允许的网站里，用你登录的账号替你点击和输入。"),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(userBrowser.consent).not.toHaveBeenCalled();

    // 再点并确认「仍然启用」：调 consent，并用 chrome 打开商店页
    fireEvent.click(chromeInstall);
    fireEvent.click(screen.getByRole("button", { name: "仍然启用" }));
    await waitFor(() => expect(userBrowser.consent).toHaveBeenCalledWith("chrome"));
    await waitFor(() =>
      expect(userBrowser.openStore).toHaveBeenCalledWith(
        "chrome",
        "https://chromewebstore.google.com/detail/test-chrome-id",
      ),
    );

    // 开发版没有商店地址时只完成登记，不报错，不调 openStore
    userBrowser.consent = vi.fn(async () => ({ storeUrl: null }));
    userBrowser.openStore = vi.fn(async () => undefined);
    fireEvent.click(edgeInstall);
    expect(screen.getByRole("dialog", { name: "启用 Edge" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "仍然启用" }));
    await waitFor(() => expect(userBrowser.consent).toHaveBeenCalledWith("edge"));
    expect(userBrowser.openStore).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("连上后自动变成打开的开关且出现网站卡片，开关切换不再确认", async () => {
    const userBrowser = makeUserBrowserHost([
      { browser: "chrome", connected: false, enabled: false, online: false },
      { browser: "edge", connected: false, enabled: false, online: false },
    ]);
    const sites = makeSitesRpc([
      { kind: "site", pattern: "github.com", action: "allow" },
      { kind: "site", pattern: "mail.example.com", action: "deny" },
    ]);
    render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={1}
      />,
    );
    await screen.findByRole("region", { name: "我的浏览器" });
    userBrowser.emitChanged([
      { browser: "chrome", connected: true, enabled: true, online: true },
      { browser: "edge", connected: false, enabled: false, online: false },
    ]);

    const chromeSwitch = await screen.findByRole("switch", { name: "Chrome" });
    expect(chromeSwitch.getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByText("其他网站")).toBeTruthy();
    expect(await screen.findByText("github.com")).toBeTruthy();

    // 关掉再打开不再弹确认框
    fireEvent.click(chromeSwitch);
    await waitFor(() => expect(userBrowser.setEnabled).toHaveBeenCalledWith("chrome", false));
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.queryByText("其他网站")).toBeNull());

    fireEvent.click(screen.getByRole("switch", { name: "Chrome" }));
    await waitFor(() => expect(userBrowser.setEnabled).toHaveBeenCalledWith("chrome", true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("其他网站")).toBeTruthy();
  });

  it("添加网站支持主机名和完整网址、校验非法输入、去重、Esc 收起、回车提交", async () => {
    const userBrowser = makeUserBrowserHost([
      { browser: "chrome", connected: true, enabled: true, online: true },
    ]);
    const sites = makeSitesRpc([{ kind: "site", pattern: "github.com", action: "allow" }]);
    render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={1}
      />,
    );
    const addBtn = await screen.findByRole("button", { name: /\+ 添加网站/ });
    fireEvent.click(addBtn);
    const input = screen.getByRole("textbox", { name: "添加网站" });
    expect(input.getAttribute("placeholder")).toBeNull();

    // 非法输入：不关闭，标错误样式，无说明文字
    fireEvent.change(input, { target: { value: "not a valid host" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(screen.getByRole("textbox", { name: "添加网站" }).getAttribute("aria-invalid")).toBe(
      "true",
    );
    expect(screen.getByRole("textbox", { name: "添加网站" }).className).toContain("err");
    expect(sites.setPermission).not.toHaveBeenCalled();

    // Esc 收起
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "添加网站" })).toBeNull();

    // 已在列表里的不重复添加（也不覆盖原 allow 规则）
    fireEvent.click(screen.getByRole("button", { name: /\+ 添加网站/ }));
    const input2 = screen.getByRole("textbox", { name: "添加网站" });
    fireEvent.change(input2, { target: { value: "https://GitHub.com/owner/repo?q=1" } });
    fireEvent.keyDown(input2, { key: "Enter" });
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "添加网站" })).toBeNull());
    expect(sites.setPermission).not.toHaveBeenCalled();

    // 完整网址带非默认端口 -> 规范主机名，新加为 ask
    fireEvent.click(screen.getByRole("button", { name: /\+ 添加网站/ }));
    const input3 = screen.getByRole("textbox", { name: "添加网站" });
    fireEvent.change(input3, { target: { value: "http://LocalHost:3000/app?token=1" } });
    fireEvent.keyDown(input3, { key: "Enter" });
    await waitFor(() =>
      expect(sites.setPermission).toHaveBeenCalledWith({ site: "localhost:3000", action: "ask" }),
    );
  });

  it("网站图标同一次运行只取一次；离线时不请求图标", async () => {
    const userBrowser = makeUserBrowserHost([
      { browser: "chrome", connected: true, enabled: true, online: false },
    ]);
    const sites = makeSitesRpc([{ kind: "site", pattern: "github.com", action: "allow" }]);
    const { unmount } = render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={1}
      />,
    );
    await screen.findByText("github.com");
    expect(userBrowser.siteIcon).not.toHaveBeenCalled();

    // 浏览器上线后只取一次
    userBrowser.emitChanged([{ browser: "chrome", connected: true, enabled: true, online: true }]);
    await waitFor(() => expect(userBrowser.siteIcon).toHaveBeenCalledWith("github.com"));
    expect(userBrowser.siteIcon).toHaveBeenCalledTimes(1);

    // 重新挂载页面也不会再请求同一个网站
    unmount();
    render(
      <BrowserSettingsPage
        prefs={createPrefsStore(memory())}
        userBrowser={userBrowser}
        sites={sites}
        relaunch={async () => undefined}
        version={2}
      />,
    );
    await screen.findByText("github.com");
    expect(userBrowser.siteIcon).toHaveBeenCalledTimes(1);
  });
});

describe("网站确认卡片与工具行", () => {
  it("确认卡片显示图标、主机名和路径（无查询参数），无路径不显示分隔点，取不到图标显示首字母", async () => {
    const fetchIcon = vi.fn(async (site: string) =>
      site === "acme.feishu.cn" ? "data:image/png;base64,R0lGODlhAQABAAAAACw=" : null,
    );
    const resolveSiteIcon = siteIconResolver(fetchIcon);
    const withPath: PendingPermission = {
      requestId: "r1",
      callId: "c1",
      toolName: "mcp__user_browser__open",
      subjects: [
        {
          kind: "site",
          target: "acme.feishu.cn",
          detail: "/docx/Kx2dWk7qPo?secret=1",
          browser: "chrome",
        },
      ],
      reason: "按权限规则需要确认",
      options: ["allow_session", "allow_always", "deny"],
    };
    const { container, rerender } = render(
      <PermissionCard pending={withPath} cwd="Z:/ws" resolveSiteIcon={resolveSiteIcon} />,
    );
    expect(screen.getByText("操作网页")).toBeTruthy();
    expect(container.querySelector(".ask-site .app-name")?.textContent).toBe("acme.feishu.cn");
    expect(container.querySelector(".ask-site .title")?.textContent).toBe("/docx/Kx2dWk7qPo");
    expect(container.textContent).not.toContain("secret=1");
    await waitFor(() =>
      expect(container.querySelector(".ask-site .app-ic img")?.getAttribute("src")).toBe(
        "data:image/png;base64,R0lGODlhAQABAAAAACw=",
      ),
    );

    // 无路径（或根路径 /）时不渲染 .title（不出现分隔点），且无图标接口时显示首字母
    const withoutPath: PendingPermission = {
      ...withPath,
      requestId: "r2",
      subjects: [{ kind: "site", target: "mail.example.com" }],
    };
    rerender(<PermissionCard pending={withoutPath} cwd="Z:/ws" hidePersistentPermissions />);
    expect(container.querySelector(".ask-site .title")).toBeNull();
    expect(container.querySelector(".ask-site .app-ic img")).toBeNull();
    expect(container.querySelector(".ask-site .app-ic")?.textContent).toBe("M");
  });

  it("工具行按浏览器显示 Chrome / Edge / 浏览器，四种状态和 list_tabs / close_tab 均正确", () => {
    const entry = (
      action: string,
      status: ToolEntry["status"],
      subjects: ToolEntry["subjects"],
    ): ToolEntry => ({
      kind: "tool",
      key: `t:${action}:${status}`,
      seq: 1,
      turnId: "t1",
      callId: `c:${action}:${status}`,
      name: `mcp__user_browser__${action}`,
      status,
      input: {},
      subjects,
      permission: undefined,
      resolution: undefined,
      liveOutput: "",
      result: undefined,
    });

    for (const status of ["awaiting_permission", "running", "ok", "error"] as const) {
      const chromeOpen = entry("open", status, [
        { kind: "site", target: "acme.feishu.cn", browser: "chrome" },
      ]);
      expect(toolMeta(chromeOpen.name ?? "", chromeOpen.subjects).label).toBe("Chrome");
      expect(toolArgument(chromeOpen, "Z:/ws")).toBe("open · acme.feishu.cn");

      const edgeClick = entry("click", status, [
        { kind: "site", target: "github.com", browser: "edge" },
      ]);
      expect(toolMeta(edgeClick.name ?? "", edgeClick.subjects).label).toBe("Edge");
      expect(toolArgument(edgeClick, "Z:/ws")).toBe("click · github.com");
    }

    // 旧日志没有 browser 字段：显示「浏览器」不报错
    const legacy = entry("open", "ok", [{ kind: "site", target: "github.com" }]);
    expect(toolMeta(legacy.name ?? "", legacy.subjects).label).toBe("浏览器");
    expect(toolArgument(legacy, "Z:/ws")).toBe("open · github.com");

    // list_tabs / close_tab 没有主机名时只显示动作
    const listTabs = entry("list_tabs", "ok", []);
    expect(toolMeta(listTabs.name ?? "", listTabs.subjects).label).toBe("浏览器");
    expect(toolArgument(listTabs, "Z:/ws")).toBe("list_tabs");

    const closeTab = entry("close_tab", "ok", []);
    expect(toolMeta(closeTab.name ?? "", closeTab.subjects).label).toBe("浏览器");
    expect(toolArgument(closeTab, "Z:/ws")).toBe("close_tab");

    // 拒绝行
    expect(
      deniedLine(
        entry("open", "denied", [{ kind: "site", target: "acme.feishu.cn", browser: "chrome" }]),
        "Z:/ws",
      ),
    ).toBe("✕ 已拒绝Chrome open · acme.feishu.cn");
  });

  it("系统通知、合奏活动与组曲线程面板正确显示网站与浏览器工具", () => {
    const permEvent: RuntimeEvent = {
      sessionId: "s1",
      seq: 1,
      time: "2026-12-26T00:00:00Z",
      turnId: "t1",
      type: "permission.requested",
      payload: {
        requestId: "r1",
        callId: "c1",
        name: "mcp__user_browser__open",
        subjects: [
          {
            kind: "site",
            target: "acme.feishu.cn",
            detail: "/docx/Kx2dWk7qPo",
            browser: "chrome",
          },
        ],
        reason: "需要确认",
        options: ["allow_session", "allow_always", "deny"],
      },
    };
    const decision = decideNotification({
      seen: new Map(),
      event: permEvent,
      live: true,
      session: { title: "周会" },
      watching: false,
      prefs: NOTIFY_DEFAULTS,
    });
    expect(decision?.body).toContain("操作网页");
    expect(decision?.body).toContain("acme.feishu.cn");

    expect(
      ensembleActivityParts({
        kind: "tool",
        tool: "mcp__user_browser__open",
        detail: "https://acme.feishu.cn/docx/Kx2dWk7qPo",
      }).tag,
    ).toBe("浏览器");

    expect(
      suiteThreadSecondary({
        group: "running",
        status: "working",
        pendingPermissions: [],
        hasPendingQuestion: false,
        toolActivity: { tool: "mcp__user_browser__open", detail: "acme.feishu.cn" },
      }).text,
    ).toContain("浏览器");
  });
});

// Keep Conversation imported check clean for type usage
void Conversation;
