import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createMemoryTransportPair,
  createRpcClient,
  type SessionOpened,
} from "@nocturne/rpc/client";
import type {
  AssistantOverview,
  MemoryEntry,
  MemoryEntryMeta,
  RuntimeEvent,
} from "@nocturne/core/protocol";
import type { ModelInfo } from "../src/rpc-types";

import { PhoneApp } from "../src/web/App";
import type { PhoneConnectionLike } from "../src/web/connection";
import type { PhonePlatform } from "../src/web/platform";
import { memoryStorage } from "../src/web/storage";

const nowIso = new Date(2026, 11, 25, 10, 0).toISOString();
const part1 = { assistantId: "a1", part: 1, sessionId: "as1", createdAt: nowIso };

function makeOverview(overrides: Partial<AssistantOverview> = {}): AssistantOverview {
  return {
    id: "a1",
    name: "助理",
    model: "test/one",
    reasoningEffort: "high",
    permissionPreset: "default",
    workspaces: ["Z:/projects/web-app"],
    instructions: "周末不用发简报。",
    alwaysAllow: { start: true, send: false },
    avatar: {
      figure: "cat",
      looks: {
        cat: { color: "ink", eyes: "slit", glasses: "monocle", acc: "nightcap", pattern: "none" },
      },
    },
    current: part1,
    awaitingApproval: false,
    started: true,
    dispatched: [],
    memoryCount: 1,
    tasks: [
      {
        id: "t-briefing",
        name: "每日简报",
        kind: "briefing",
        prompt: "",
        workspace: null,
        schedule: { type: "daily", time: "08:00" },
        enabled: true,
        maxDurationMinutes: 60,
        createdAt: nowIso,
        running: false,
        stats: { last7Days: { runs: 0, skipped: 0 } },
        target: { assistantId: "a1" },
      },
    ],
    ...overrides,
  };
}

const MODELS: ModelInfo[] = [
  {
    ref: { provider: "test", model: "one" },
    displayName: "Muse Ember 1.1",
    capabilities: {
      toolCalls: true,
      parallelToolCalls: true,
      reasoning: "visible",
      reasoningEffort: ["low", "high"],
      imageInput: true,
      promptCache: false,
      editTool: "edit",
    },
  },
  {
    ref: { provider: "test", model: "two" },
    displayName: "Swift Mini",
    capabilities: {
      toolCalls: true,
      parallelToolCalls: true,
      reasoning: "none",
      imageInput: false,
      promptCache: false,
      editTool: "edit",
    },
  },
];

const clients: ReturnType<typeof createRpcClient>[] = [];

interface HarnessOptions {
  assistantSettings?: boolean;
  overview?: AssistantOverview | null;
  busy?: boolean;
  sessions?: { id: string; cwd: string; firstText: string }[];
  memories?: MemoryEntryMeta[];
  memoryBody?: Record<string, MemoryEntry>;
}

async function mountPhone(opts: HarnessOptions = {}) {
  const [transport, server] = createMemoryTransportPair();
  const client = createRpcClient(transport, { clientName: "phone" });
  clients.push(client);
  const api = client.runtime;

  let currentOverview: AssistantOverview | null =
    opts.overview !== undefined ? opts.overview : makeOverview();
  let currentMemories: MemoryEntryMeta[] = opts.memories ?? [
    { name: "weekly-note", description: "周末简报偏好", type: "user", updatedAt: nowIso },
  ];
  const memoryBody: Record<string, MemoryEntry> = opts.memoryBody ?? {
    "weekly-note": {
      scope: "assistant",
      name: "weekly-note",
      description: "周末简报偏好",
      type: "user",
      content: "周末不发简报，周一早上九点汇总。",
      raw: "---\nname: weekly-note\n---\n\n周末不发简报，周一早上九点汇总。",
      updatedAt: nowIso,
    },
  };

  const getAssistant = vi
    .spyOn(api, "getAssistant")
    .mockImplementation(async () => currentOverview);
  const updateAssistant = vi.spyOn(api, "updateAssistant").mockImplementation(async (patch) => {
    if (!currentOverview) throw new Error("助理不存在");
    const nextWorkspaces = [...currentOverview.workspaces];
    for (const r of patch.removeWorkspaces ?? []) {
      const idx = nextWorkspaces.indexOf(r);
      if (idx >= 0) nextWorkspaces.splice(idx, 1);
    }
    for (const a of patch.addWorkspaces ?? []) {
      if (!nextWorkspaces.includes(a)) nextWorkspaces.push(a);
    }
    currentOverview = {
      ...currentOverview,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.reasoningEffort === null
        ? { reasoningEffort: undefined }
        : patch.reasoningEffort !== undefined
          ? { reasoningEffort: patch.reasoningEffort }
          : {}),
      ...(patch.permissionPreset !== undefined ? { permissionPreset: patch.permissionPreset } : {}),
      ...(patch.instructions !== undefined ? { instructions: patch.instructions } : {}),
      ...(patch.alwaysAllow !== undefined
        ? { alwaysAllow: { ...currentOverview.alwaysAllow, ...patch.alwaysAllow } }
        : {}),
      ...(patch.avatar !== undefined
        ? {
            avatar: {
              ...currentOverview.avatar,
              ...patch.avatar,
              looks: { ...currentOverview.avatar?.looks, ...patch.avatar.looks },
            },
          }
        : {}),
      workspaces: nextWorkspaces,
    };
    return currentOverview;
  });
  const saveAssistantTask = vi.spyOn(api, "saveAssistantTask").mockImplementation(async (input) => {
    const task = {
      id: `t-${input.kind}`,
      name: input.kind === "briefing" ? "每日简报" : "定期检查",
      kind: input.kind,
      prompt: "",
      workspace: null,
      schedule: input.schedule ?? { type: "daily", time: "08:00" },
      enabled: input.enabled,
      maxDurationMinutes: 60,
      createdAt: nowIso,
      running: false,
      stats: { last7Days: { runs: 0, skipped: 0 } },
      target: { assistantId: input.id },
    };
    if (currentOverview) {
      const others = currentOverview.tasks.filter((t) => t.kind !== input.kind);
      currentOverview = { ...currentOverview, tasks: [...others, task] };
    }
    return task;
  });
  let avatarImageData: {
    mimeType: "image/png" | "image/jpeg" | "image/webp";
    data: string;
  } | null = null;
  const setAssistantImage = vi
    .spyOn(api, "setAssistantImage")
    .mockImplementation(async ({ data }) => {
      avatarImageData = { mimeType: "image/webp", data };
      if (!currentOverview) throw new Error("not found");
      currentOverview = {
        ...currentOverview,
        avatar: {
          ...currentOverview.avatar,
          figure: "image",
          image: "uploaded-hash.webp",
        },
      };
      return currentOverview;
    });
  vi.spyOn(api, "readAssistantImage").mockImplementation(async () => avatarImageData);
  const listAssistantMemory = vi.spyOn(api, "listAssistantMemory").mockImplementation(async () => ({
    entries: currentMemories,
  }));
  const readAssistantMemory = vi
    .spyOn(api, "readAssistantMemory")
    .mockImplementation(async ({ name }) => {
      const found = memoryBody[name];
      if (!found) throw new Error("记忆不存在");
      return found;
    });
  const deleteAssistantMemory = vi
    .spyOn(api, "deleteAssistantMemory")
    .mockImplementation(async ({ name }) => {
      currentMemories = currentMemories.filter((m) => m.name !== name);
      if (currentOverview) {
        currentOverview = { ...currentOverview, memoryCount: currentMemories.length };
      }
    });
  vi.spyOn(api, "listModels").mockResolvedValue(MODELS);
  vi.spyOn(api, "listAssistantParts").mockResolvedValue([part1]);
  const sessionList = (
    opts.sessions ?? [
      { id: "plain1", cwd: "Z:/nocturne-home/workspace", firstText: "普通对话消息" },
      { id: "s1", cwd: "Z:/projects/web-app", firstText: "改首页" },
      { id: "s2", cwd: "Z:/projects/api-server", firstText: "修接口" },
    ]
  ).map((s, idx) => ({
    id: s.id,
    cwd: s.cwd,
    workspaceRoot: s.cwd,
    createdAt: nowIso,
    mtimeMs: 1000 + idx,
    model: { provider: "test", model: "one" },
    locked: false,
    firstText: s.firstText,
  }));
  vi.spyOn(api, "listSessions").mockResolvedValue([
    ...sessionList,
    {
      id: "as1",
      cwd: "Z:/nocturne-home/assistant-workspace",
      workspaceRoot: "Z:/nocturne-home/assistant-workspace",
      createdAt: nowIso,
      mtimeMs: 2000,
      model: { provider: "test", model: "one" },
      locked: false,
      assistant: { assistantId: "a1", part: 1 },
      firstText: "你好",
    },
  ]);

  vi.spyOn(api, "resumeSession").mockImplementation(async (id) => {
    const session = client.session(id);
    vi.spyOn(session, "close").mockResolvedValue(undefined);
    vi.spyOn(session, "turnChanges").mockResolvedValue([]);
    vi.spyOn(session, "pendingInputs").mockResolvedValue({ paused: false, items: [] });
    vi.spyOn(session, "subscribe").mockImplementation(async (fn, subOpts) => {
      const afterSeq = subOpts?.afterSeq ?? 0;
      if (afterSeq < 1) {
        fn({
          type: "message.user",
          sessionId: id,
          seq: 1,
          time: nowIso,
          turnId: "t1",
          payload: { messageId: "m1", content: [{ type: "text", text: "今天还有什么没做完" }] },
        } as RuntimeEvent);
      }
      if (afterSeq < 2) {
        fn({
          type: "message.assistant",
          sessionId: id,
          seq: 2,
          time: nowIso,
          turnId: "t1",
          payload: {
            messageId: "m2",
            model: { provider: "test", model: "one" },
            content: [{ type: "text", text: "两个会话还在跑，订单列表那个等你确认。" }],
            toolCalls: [],
            finishReason: "stop",
          },
        } as RuntimeEvent);
      }
      if (opts.busy && afterSeq < 3) {
        fn({
          type: "turn.started",
          sessionId: id,
          seq: 3,
          time: nowIso,
          turnId: "t2",
          payload: { turnIndex: 2 },
        } as RuntimeEvent);
      }
      return { lastSeq: opts.busy ? 3 : 2, unsubscribe: async () => undefined };
    });
    return {
      session,
      opened: { warnings: [], lastSeq: opts.busy ? 3 : 2 } as unknown as SessionOpened,
    };
  });

  const storage = memoryStorage();
  await storage.putHost({ hostId: "h1", hostPub: "pub", name: "工作电脑", pairedAt: 1 });

  let connState: PhoneConnectionLike["state"] = "online";
  let connChanged: (() => void) | undefined;
  let connOptions: Parameters<NonNullable<PhonePlatform["createConnection"]>>[0] | undefined;
  let androidBack: (() => void) | undefined;

  const platform: PhonePlatform = {
    relay: "page",
    isForeground: () => true,
    onAndroidBack(fn) {
      androidBack = fn;
      return () => {
        androidBack = undefined;
      };
    },
    createConnection(options) {
      connOptions = options;
      connChanged = options.changed;
      return {
        get state() {
          return connState;
        },
        message: "",
        sessionsDir: "Z:/nocturne-home/sessions",
        assistantSettings: opts.assistantSettings ?? true,
        visibility: vi.fn(),
        stop: vi.fn(),
        start() {
          void options.connected(client);
        },
      };
    },
  };

  const rendered = render(<PhoneApp storage={storage} platform={platform} />);
  await waitFor(() => expect(api.listSessions).toHaveBeenCalled());
  await waitFor(() => expect(getAssistant).toHaveBeenCalled());

  const openAssistant = async () => {
    fireEvent.click(await screen.findByText("助理"));
    await screen.findByPlaceholderText("输入消息");
  };

  const pushRemoteOverview = (next: AssistantOverview | null) => {
    currentOverview = next;
    act(() => {
      server.send(JSON.stringify({ jsonrpc: "2.0", method: "assistant.changed", params: {} }));
    });
  };

  const disconnect = () => {
    act(() => {
      connState = "offline";
      connOptions?.disconnected("网络断开");
      connChanged?.();
    });
  };

  const reconnect = async () => {
    await act(async () => {
      connState = "online";
      await connOptions?.connected(client);
      connChanged?.();
    });
  };

  return {
    ...rendered,
    api,
    updateAssistant,
    setAssistantImage,
    saveAssistantTask,
    listAssistantMemory,
    readAssistantMemory,
    deleteAssistantMemory,
    openAssistant,
    pushRemoteOverview,
    disconnect,
    reconnect,
    pressAndroidBack: () => {
      act(() => {
        androidBack?.();
      });
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
      unobserve = vi.fn();
    },
  );
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("手机助理设置页（ADR-0147 修订第 7 节）", () => {
  it("进入设置页并逐层返回，对话草稿与滚动位置保持不变", async () => {
    const p = await mountPhone();
    await p.openAssistant();

    // 输入草稿并设置滚动位置
    const composer = screen.getByPlaceholderText("输入消息") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "还没发出去的草稿" } });
    const scrollEl = p.container.querySelector(".conversation-scroll") as HTMLElement;
    expect(scrollEl).toBeTruthy();
    Object.defineProperty(scrollEl, "scrollHeight", { value: 1200, configurable: true });
    Object.defineProperty(scrollEl, "clientHeight", { value: 500, configurable: true });
    Object.defineProperty(scrollEl, "scrollTop", {
      value: 700,
      writable: true,
      configurable: true,
    });
    fireEvent.scroll(scrollEl);
    scrollEl.scrollTop = 240;
    fireEvent.scroll(scrollEl);

    // 点顶部的形象/名称进入设置页
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    // 进入选择形象 → 编辑形象
    fireEvent.click(screen.getByRole("button", { name: "编辑形象" }));
    await screen.findByLabelText("名称");
    fireEvent.click(screen.getByRole("button", { name: "编辑黑猫" }));
    await screen.findByRole("tab", { name: "配饰" });

    // 修改配饰与颜色
    fireEvent.click(screen.getByRole("tab", { name: "配饰" }));
    fireEvent.click(screen.getByRole("button", { name: "皇冠" }));
    await waitFor(() =>
      expect(p.updateAssistant).toHaveBeenCalledWith(
        expect.objectContaining({
          avatar: expect.objectContaining({
            looks: expect.objectContaining({ cat: expect.objectContaining({ acc: "crown" }) }),
          }),
        }),
      ),
    );

    // 逐层返回：编辑形象 → 选择形象 → 设置主页 → 对话页
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.getByLabelText("名称")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.getByText("始终允许")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.queryByText("始终允许")).toBeNull());

    // 草稿和滚动位置完好保留
    expect((screen.getByPlaceholderText("输入消息") as HTMLTextAreaElement).value).toBe(
      "还没发出去的草稿",
    );
    expect(scrollEl.scrollTop).toBe(240);
  });

  it("保存失败时在对应行显示原因、文字保留，且离开前提交失败留在原页", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("附加指令");

    // 附加指令保存失败
    p.updateAssistant.mockRejectedValueOnce(
      Object.assign(new Error("指令格式不对"), {
        data: { code: "invalid_field", field: "instructions" },
      }),
    );
    const notes = screen.getByRole("textbox", { name: "附加指令" }) as HTMLTextAreaElement;
    fireEvent.change(notes, { target: { value: "保留这段没存上的话" } });
    // 直接点返回触发离开前提交：失败应留在设置页
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await screen.findByText("指令格式不对");
    expect(screen.getByText("始终允许")).toBeTruthy();
    expect(notes.value).toBe("保留这段没存上的话");

    // 再次返回时重试成功，离开设置页
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.queryByText("始终允许")).toBeNull());
  });

  it("助理忙时模型、思考档位和权限禁用，其他设置仍可修改；空闲换模型清除不适用档位", async () => {
    const busyPhone = await mountPhone({ busy: true });
    await busyPhone.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    expect((screen.getByRole("button", { name: "模型" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "思考档位" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "权限" }) as HTMLButtonElement).disabled).toBe(true);

    // 忙时仍可改「始终允许」
    const sendSwitch = screen.getByRole("switch", { name: "发送消息" });
    expect((sendSwitch as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(sendSwitch);
    await waitFor(() =>
      expect(busyPhone.updateAssistant).toHaveBeenCalledWith({
        id: "a1",
        alwaysAllow: { send: true },
      }),
    );

    cleanup();

    // 空闲时切换为不支持 high 档位的模型，自动清除 reasoningEffort
    const idlePhone = await mountPhone({ busy: false });
    await idlePhone.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Swift Mini" }));
    await waitFor(() =>
      expect(idlePhone.updateAssistant).toHaveBeenCalledWith({
        id: "a1",
        model: "test/two",
        reasoningEffort: null,
      }),
    );
  });

  it("连点定期检查开关只建一个任务", async () => {
    let resolveSave!: () => void;
    const p = await mountPhone({
      overview: makeOverview({ tasks: [] }),
    });
    p.saveAssistantTask.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSave = () =>
            resolve({
              id: "t-check",
              name: "定期检查",
              kind: "check",
              prompt: "",
              workspace: null,
              schedule: { type: "interval", minutes: 120 },
              enabled: true,
              maxDurationMinutes: 60,
              createdAt: nowIso,
              running: false,
              stats: { last7Days: { runs: 0, skipped: 0 } },
              target: { assistantId: "a1" },
            });
        }),
    );

    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    const checkSwitch = await screen.findByRole("switch", { name: "定期检查" });
    fireEvent.click(checkSwitch);
    fireEvent.click(checkSwitch);
    expect(p.saveAssistantTask).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSave();
    });
  });

  it("添加目录排除普通对话与已添加目录；没有可添加项目时不显示添加目录", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("工作目录");

    // 已有 web-app，普通对话被排除，只剩 api-server 可添加
    fireEvent.click(screen.getByRole("button", { name: /添加目录/ }));
    const popover = await screen.findByRole("dialog", { name: "添加目录" });
    expect(within(popover).queryByText("普通对话")).toBeNull();
    expect(within(popover).queryByText("web-app")).toBeNull();
    fireEvent.click(within(popover).getByRole("menuitemradio", { name: "api-server" }));

    await waitFor(() =>
      expect(p.updateAssistant).toHaveBeenCalledWith({
        id: "a1",
        addWorkspaces: ["Z:/projects/api-server"],
      }),
    );

    // 所有项目都已添加后，不再显示「添加目录」
    await waitFor(() => expect(screen.queryByText("添加目录")).toBeNull());
  });

  it("助理记忆：列表、正文与确认删除", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    fireEvent.click(await screen.findByText("助理记忆"));

    // 列表页
    fireEvent.click(await screen.findByText("weekly-note"));
    await screen.findByText("周末不发简报，周一早上九点汇总。");

    // 删除前必须确认
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(p.deleteAssistantMemory).not.toHaveBeenCalled();
    const dlg = await screen.findByRole("dialog", { name: "删除 weekly-note？" });
    fireEvent.click(within(dlg).getByRole("button", { name: "删除" }));

    await waitFor(() =>
      expect(p.deleteAssistantMemory).toHaveBeenCalledWith({ id: "a1", name: "weekly-note" }),
    );
    await waitFor(() => expect(screen.queryByText("weekly-note")).toBeNull());
  });

  it("断开连接时设置页不能修改，重连后恢复", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    p.disconnect();
    await waitFor(() =>
      expect((screen.getByRole("switch", { name: "新建会话" }) as HTMLButtonElement).disabled).toBe(
        true,
      ),
    );
    expect(
      (screen.getByRole("textbox", { name: "附加指令" }) as HTMLTextAreaElement).disabled,
    ).toBe(true);

    await p.reconnect();
    await waitFor(() =>
      expect((screen.getByRole("switch", { name: "新建会话" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    expect(
      (screen.getByRole("textbox", { name: "附加指令" }) as HTMLTextAreaElement).disabled,
    ).toBe(false);
  });

  it("旧电脑不支持 assistantSettings 时，形象和名称不能点、不是按钮", async () => {
    const p = await mountPhone({ assistantSettings: false });
    await p.openAssistant();
    const face = p.container.querySelector(".assistant-face");
    expect(face?.tagName).toBe("H1");
    expect(p.container.querySelector(".assistant-face-trigger")).toBeNull();
    expect(screen.queryByRole("button", { name: "助理" })).toBeNull();
  });

  it("电脑上改了设置后手机页面更新，但不覆盖正在输入的内容", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    const notes = (await screen.findByRole("textbox", { name: "附加指令" })) as HTMLTextAreaElement;

    // 用户正在编辑附加指令（尚未失焦提交）
    fireEvent.change(notes, { target: { value: "用户正在打的字" } });

    // 电脑端改了助理名称、权限和附加指令
    p.pushRemoteOverview(
      makeOverview({
        name: "电脑改的名字",
        permissionPreset: "smart",
        instructions: "电脑写的指令",
      }),
    );

    await waitFor(() => expect(screen.getByRole("heading", { name: "电脑改的名字" })).toBeTruthy());
    expect(screen.getByText("smart")).toBeTruthy();
    // 正在输入的附加指令不被覆盖
    expect(notes.value).toBe("用户正在打的字");
  });

  it("电脑上删除了助理时自动离开设置页", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    p.pushRemoteOverview(null);
    await waitFor(() => expect(screen.queryByText("始终允许")).toBeNull());
    await waitFor(() => expect(screen.getByText("项目")).toBeTruthy());
  });

  for (const mode of ["返回按钮", "安卓返回键", "浏览器后退"] as const) {
    it(`断线且有未保存附加指令时，通过${mode}可直接退出，重连后再进仍保留文字并可提交`, async () => {
      const p = await mountPhone();
      await p.openAssistant();
      fireEvent.click(screen.getByRole("button", { name: "助理" }));
      const notes = (await screen.findByRole("textbox", {
        name: "附加指令",
      })) as HTMLTextAreaElement;

      fireEvent.change(notes, { target: { value: "断线前没来得及存的字" } });
      p.disconnect();
      await waitFor(() => expect(notes.disabled).toBe(true));

      if (mode === "返回按钮") {
        fireEvent.click(screen.getByRole("button", { name: "返回" }));
      } else if (mode === "安卓返回键") {
        p.pressAndroidBack();
      } else {
        await act(async () => {
          history.back();
        });
      }

      // 应已离开设置页回到助理对话页，且断线期间未发写请求
      await waitFor(() => expect(screen.queryByText("始终允许")).toBeNull());
      expect(p.updateAssistant).not.toHaveBeenCalled();

      // 重连后再次进入设置页，未保存的字仍在，失焦后照常提交
      await p.reconnect();
      fireEvent.click(screen.getByRole("button", { name: "助理" }));
      const reopened = (await screen.findByRole("textbox", {
        name: "附加指令",
      })) as HTMLTextAreaElement;
      expect(reopened.value).toBe("断线前没来得及存的字");
      fireEvent.blur(reopened);
      await waitFor(() =>
        expect(p.updateAssistant).toHaveBeenCalledWith({
          id: "a1",
          instructions: "断线前没来得及存的字",
        }),
      );
    });
  }

  it("改名称后同步到设置页与助理对话页", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    fireEvent.click(screen.getByRole("button", { name: "编辑形象" }));
    const nameInput = (await screen.findByRole("textbox", { name: "名称" })) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "夜猫助手" } });
    fireEvent.blur(nameInput);

    await waitFor(() =>
      expect(p.updateAssistant).toHaveBeenCalledWith({ id: "a1", name: "夜猫助手" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "夜猫助手" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "夜猫助手" })).toBeTruthy());
  });

  it("每个形象保留各自的搭配，切换后再切回不丢失", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");

    fireEvent.click(screen.getByRole("button", { name: "编辑形象" }));
    await screen.findByRole("textbox", { name: "名称" });

    // 1. 编辑黑猫的配饰和颜色
    fireEvent.click(screen.getByRole("button", { name: "编辑黑猫" }));
    fireEvent.click(await screen.findByRole("tab", { name: "配饰" }));
    fireEvent.click(screen.getByRole("button", { name: "皇冠" }));
    fireEvent.click(screen.getByRole("button", { name: "紫色" }));
    await waitFor(() =>
      expect(p.updateAssistant).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "a1",
          avatar: expect.objectContaining({
            figure: "cat",
            looks: expect.objectContaining({
              cat: expect.objectContaining({ acc: "crown", color: "purple" }),
            }),
          }),
        }),
      ),
    );

    // 2. 返回并切换到猫头鹰，为猫头鹰设置不同配饰和颜色
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(await screen.findByRole("button", { name: "猫头鹰" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑猫头鹰" }));
    fireEvent.click(await screen.findByRole("tab", { name: "配饰" }));
    fireEvent.click(screen.getByRole("button", { name: "蝴蝶结" }));
    fireEvent.click(screen.getByRole("button", { name: "绿色" }));
    await waitFor(() =>
      expect(p.updateAssistant).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "a1",
          avatar: expect.objectContaining({
            figure: "owl",
            looks: expect.objectContaining({
              cat: expect.objectContaining({ acc: "crown", color: "purple" }),
              owl: expect.objectContaining({ acc: "bow", color: "green" }),
            }),
          }),
        }),
      ),
    );

    // 3. 切回黑猫，确认黑猫之前的搭配仍在
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(await screen.findByRole("button", { name: "黑猫" }));
    fireEvent.click(await screen.findByRole("button", { name: "编辑黑猫" }));
    fireEvent.click(await screen.findByRole("tab", { name: "配饰" }));
    expect(screen.getByRole("button", { name: "皇冠" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "紫色" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("上传图片调用 setAssistantImage 并换成新图，上传失败显示原因", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 200, height: 100, close: vi.fn() })),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb, type) => {
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const blob = new Blob([bytes], { type: type ?? "image/webp" });
      Object.defineProperty(blob, "arrayBuffer", {
        value: async () => bytes.buffer,
      });
      cb(blob);
    });

    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    await screen.findByText("始终允许");
    fireEvent.click(screen.getByRole("button", { name: "编辑形象" }));
    await screen.findByRole("textbox", { name: "名称" });

    const fileInput = p.container.querySelector(
      '.phone-assistant-settings input[type="file"]',
    ) as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    // 上传合法图片：调用 setAssistantImage，页面换成新图片
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "cat.png", {
      type: "image/png",
    });
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    await waitFor(() =>
      expect(p.setAssistantImage).toHaveBeenCalledWith({
        id: "a1",
        data: btoa(String.fromCharCode(1, 2, 3, 4)),
      }),
    );
    await waitFor(() => {
      const imgs = p.container.querySelectorAll("img.assistant-photo");
      expect(imgs.length).toBeGreaterThan(0);
      expect(imgs[0]?.getAttribute("src")).toBe(
        "data:image/webp;base64," + btoa(String.fromCharCode(1, 2, 3, 4)),
      );
    });

    // 上传不支持格式：在页面显示原因，不再调用 setAssistantImage
    p.setAssistantImage.mockClear();
    const badFile = new File(["<svg/>"], "bad.svg", { type: "image/svg+xml" });
    fireEvent.change(fileInput, { target: { files: [badFile] } });
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("只支持 PNG、JPEG、WebP 图片"),
    );
    expect(p.setAssistantImage).not.toHaveBeenCalled();

    // 服务端拒绝上传：页面显示服务端原因
    p.setAssistantImage.mockRejectedValueOnce(new Error("图片不能超过 1 MB"));
    fireEvent.change(fileInput, { target: { files: [pngFile] } });
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("图片不能超过 1 MB"),
    );
  });

  it("点击每日简报时间输入框调用原生时间选择器", async () => {
    const p = await mountPhone();
    await p.openAssistant();
    fireEvent.click(screen.getByRole("button", { name: "助理" }));
    const timeInput = (await screen.findByLabelText("时间")) as HTMLInputElement;
    const showPicker = vi.fn();
    Object.defineProperty(timeInput, "showPicker", { value: showPicker, configurable: true });
    fireEvent.click(timeInput);
    expect(showPicker).toHaveBeenCalledTimes(1);
  });
});
