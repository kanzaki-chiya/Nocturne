import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createSessionView,
  type ExternalAgentSessionGroup,
  type ModelRef,
  type SessionView,
} from "@nocturne/core/protocol";
import type { RpcRuntime, RpcSession } from "@nocturne/rpc/client";

import { assistantTarget } from "../src/AssistantPanel";
import { createConversationPresentation } from "../src/conversation-presentation";
import { Conversations, type ConversationBackendPool } from "../src/conversations";
import type { PrefsStore } from "../src/prefs";
import {
  clearModelCatalogCache,
  modelGroups,
  refKey,
  useDraftControls,
  sessionWorkModes,
  useSessionControls,
} from "../src/session-controls";

type ModelInfo = Awaited<ReturnType<RpcRuntime["listModels"]>>[number];

const caps = {
  toolCalls: true,
  parallelToolCalls: true,
  reasoning: "none" as const,
  imageInput: false,
  promptCache: false,
  editTool: "edit" as const,
};

const model = (provider: string, id: string, displayName?: string): ModelInfo => ({
  ref: { provider, model: id },
  ...(displayName !== undefined ? { displayName } : {}),
  capabilities: caps,
});

const ordinaryRef = { provider: "local", model: "ordinary" };
const antigravityModels = [
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    reasoningEffort: ["medium", "high"],
    defaultReasoningEffort: "medium",
    icon: "gemini-color",
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    reasoningEffort: ["low", "medium"],
    defaultReasoningEffort: "low",
    icon: "gemini-color",
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    reasoningEffort: ["high", "xhigh"],
    defaultReasoningEffort: "xhigh",
    icon: "claude-color",
  },
];
const antigravityRef = (id: string): ModelRef => ({ provider: "antigravity", model: id });

function makeExternalRuntime(): RpcRuntime {
  const ordinary = model(ordinaryRef.provider, ordinaryRef.model);
  return {
    listModels: async () => [
      { ...ordinary, capabilities: { ...caps, reasoningEffort: ["minimal", "low"] } },
    ],
    listRecentModels: async () => [],
    defaultModel: async () => ordinaryRef,
    describeSettings: async () => [],
    listExternalAgentSessionGroups: async () => [
      {
        recipe: "antigravity",
        displayName: "Antigravity",
        models: antigravityModels.map(({ id, name, reasoningEffort, defaultReasoningEffort }) => ({
          id,
          name,
          reasoningEffort,
          defaultReasoningEffort,
        })),
      },
      {
        recipe: "other-agent",
        displayName: "Other Agent",
        models: [{ id: "other-model", name: "Other Model" }],
      },
    ],
  } as unknown as RpcRuntime;
}

describe("Antigravity 模型菜单", () => {
  afterEach(() => {
    cleanup();
    clearModelCatalogCache();
  });

  it.each(antigravityModels)("$name 的选项与选中后的控件显示相同品牌图标", async ({ id, icon }) => {
    const runtime = makeExternalRuntime();
    const draft = renderHook(() => useDraftControls(runtime, undefined));
    const value = refKey(antigravityRef(id));
    const findOption = () =>
      draft.result.current.controls.model.groups
        .find((group) => group.label === "Antigravity")
        ?.options.find((option) => option.value === value);
    await waitFor(() => expect(findOption()).toBeDefined());
    const option = findOption();
    act(() => draft.result.current.controls.model.onSelect(value));
    expect(draft.result.current.controls.model.icon).toBe(icon);
    expect(option?.icon).toBe(draft.result.current.controls.model.icon);
  });

  it("草稿可在普通模型和外部模型之间切换，控件和建会话选项跟随选择", async () => {
    const runtime = makeExternalRuntime();
    const draft = renderHook(() => useDraftControls(runtime, undefined));
    const groupLabels = () =>
      draft.result.current.controls.model.groups.map((group) => group.label);
    const optionValues = (control: "effort" | "preset") =>
      draft.result.current.controls[control].groups.flatMap((group) =>
        group.options.map((option) => option.value),
      );
    const allGroups = ["local", "Antigravity", "Other Agent"];
    const externalPresets = ["read-only", "default", "auto-edit", "bypass"];
    await waitFor(() => expect(groupLabels()).toEqual(allGroups));

    const gemini = antigravityRef("gemini-4-hydrogen");
    act(() => draft.result.current.controls.model.onSelect(refKey(gemini)));
    expect(groupLabels()).toEqual(allGroups);
    expect(optionValues("effort")).toEqual(["medium", "high"]);
    expect(optionValues("preset")).toEqual(externalPresets);
    act(() => draft.result.current.controls.effort.onSelect("high"));
    expect(draft.result.current.createOptions()).toEqual({
      model: gemini,
      agent: { recipe: "antigravity" },
      reasoningEffort: "high",
    });

    act(() => draft.result.current.controls.model.onSelect(refKey(ordinaryRef)));
    expect(optionValues("effort")).toEqual(["off", "minimal", "low"]);
    expect(draft.result.current.controls.effort.value).toBe("off");
    expect(optionValues("preset")).toEqual([
      "read-only",
      "default",
      "auto-edit",
      "guarded",
      "smart",
      "bypass",
    ]);
    act(() => draft.result.current.controls.effort.onSelect("minimal"));
    act(() => draft.result.current.controls.preset.onSelect("smart"));
    const ordinaryOptions = draft.result.current.createOptions();
    expect(ordinaryOptions).not.toHaveProperty("agent");
    expect(ordinaryOptions).toEqual({
      model: ordinaryRef,
      reasoningEffort: "minimal",
      permissionPreset: "smart",
    });

    const claude = antigravityRef("claude-sonnet-5-5");
    act(() => draft.result.current.controls.model.onSelect(refKey(claude)));
    expect(groupLabels()).toEqual(allGroups);
    expect(optionValues("effort")).toEqual(["high", "xhigh"]);
    expect(draft.result.current.controls.effort.value).toBe("xhigh");
    expect(optionValues("preset")).toEqual(externalPresets);
    expect(draft.result.current.createOptions()).toEqual({
      model: claude,
      agent: { recipe: "antigravity" },
      permissionPreset: "default",
    });
  });

  it("缓存模型名字和档位仅用于同配方同模型的显示，菜单等待实时数据", () => {
    const ref = antigravityRef("gemini-4-hydrogen");
    const presentation = createConversationPresentation();
    presentation.externalModel = { recipe: "antigravity", ref, name: "Gemini 4 Hydrogen" };
    presentation.controls = {
      recipe: "antigravity",
      model: ref,
      preset: "auto-edit",
      effort: { current: "medium", available: ["medium", "high"] },
      shell: undefined,
    };
    const hook = renderHook(
      ({ recipe, model }) => {
        const view = makeView(model);
        view.meta = {
          cwd: "",
          workspaceRoot: "",
          formatVersion: 1,
          nocturneVersion: "test",
          agent: { recipe },
        };
        return useSessionControls(
          undefined,
          undefined,
          view,
          undefined,
          0,
          undefined,
          true,
          false,
          true,
          presentation,
        );
      },
      { initialProps: { recipe: "antigravity", model: ref } },
    );
    const optionValues = (control: "model" | "effort" | "preset") =>
      hook.result.current.controls[control].groups.flatMap((group) =>
        group.options.map((option) => option.value),
      );
    expect(hook.result.current.externalModelName).toBe("Gemini 4 Hydrogen");
    expect(hook.result.current.controls.effort.value).toBe("medium");
    expect(optionValues("model")).toEqual([]);
    expect(optionValues("effort")).toEqual([]);
    expect(optionValues("preset")).toEqual(["read-only", "default", "auto-edit", "bypass"]);
    hook.rerender({ recipe: "different-recipe", model: ref });
    expect(hook.result.current.externalModelName).toBeUndefined();
    expect(hook.result.current.controls.model.label).toBe(ref.model);
    expect(hook.result.current.controls.effort.value).toBeUndefined();
    hook.rerender({ recipe: "antigravity", model: antigravityRef("claude-sonnet-5-5") });
    expect(hook.result.current.externalModelName).toBeUndefined();
    expect(hook.result.current.controls.model.label).toBe("claude-sonnet-5-5");
  });

  it("external leader 空协调者只提供支持 MCP 的外部分组", async () => {
    const runtime = makeExternalRuntime();
    const { session } = makeSession(ordinaryRef);
    const view = makeView(ordinaryRef);
    view.suite = { suiteId: "suite", threads: [], needsAttentionThreads: [] };
    const hook = renderHook(() => useSessionControls(session, runtime, view, undefined));
    await waitFor(() =>
      expect(hook.result.current.controls.model.groups.map((g) => g.label)).toEqual([
        "local",
        "Antigravity",
      ]),
    );
  });
  it("external leader 合奏不依赖命令，忙时、协调者及无 MCP 配方不可选", () => {
    const view = makeView(antigravityRef("gemini-4-hydrogen"));
    view.meta = {
      cwd: "",
      workspaceRoot: "",
      formatVersion: 1,
      nocturneVersion: "test",
      agent: { recipe: "antigravity" },
    };
    expect(sessionWorkModes(view, false)).toEqual(["ensemble"]);
    expect(sessionWorkModes(view, true)).toEqual([]);
    view.suite = { suiteId: "suite", threads: [], needsAttentionThreads: [] };
    expect(sessionWorkModes(view, false)).toEqual([]);
    delete view.suite;
    view.meta.agent = { recipe: "pi" };
    expect(sessionWorkModes(view, false)).toEqual([]);
  });
  it("已有对话的普通会话只列普通模型，已建的外部会话只列自己的配方", async () => {
    const runtime = makeExternalRuntime();
    const { session } = makeSession(ordinaryRef);
    const ordinary = makeView(ordinaryRef);
    ordinary.turnCount = 1;
    const agy = antigravityRef("gemini-4-hydrogen");
    const external = makeView(agy);
    external.turnCount = 1;
    external.meta = {
      cwd: "",
      workspaceRoot: "",
      formatVersion: 1,
      nocturneVersion: "test",
      agent: { recipe: "antigravity" },
    };
    const opened = renderHook(({ view }) => useSessionControls(session, runtime, view, undefined), {
      initialProps: { view: ordinary },
    });
    await waitFor(() =>
      expect(opened.result.current.controls.model.groups.map((group) => group.label)).toEqual([
        "local",
      ]),
    );
    opened.rerender({ view: external });
    await waitFor(() =>
      expect(opened.result.current.controls.model.groups.map((group) => group.label)).toEqual([
        "Antigravity",
      ]),
    );
  });
});

it("模型列表未探测到时，下次打开模型选择器重试", async () => {
  const missing = {
    recipe: "antigravity",
    displayName: "Antigravity",
    models: [],
    error: { code: "timeout", message: "Fixture timeout" },
  };
  const listExternalAgentSessionGroups = vi
    .fn()
    .mockResolvedValueOnce([missing])
    .mockResolvedValue([
      {
        recipe: missing.recipe,
        displayName: missing.displayName,
        models: [{ id: "fixture-model", name: "Fixture" }],
      },
    ]);
  const runtime = {
    listModels: async () => [model("local", "ordinary")],
    listRecentModels: async () => [],
    defaultModel: async () => ({ provider: "local", model: "ordinary" }),
    describeSettings: async () => [],
    listExternalAgentSessionGroups,
  } as unknown as RpcRuntime;
  const draft = renderHook(() => useDraftControls(runtime, undefined));
  await waitFor(() =>
    expect(draft.result.current.controls.model.groups.map((group) => group.label)).toEqual([
      "local",
    ]),
  );
  expect(listExternalAgentSessionGroups).toHaveBeenCalledTimes(1);
  act(() => {
    draft.result.current.controls.model.onOpen?.();
  });
  await waitFor(() =>
    expect(draft.result.current.controls.model.groups.map((group) => group.label)).toEqual([
      "local",
      "Antigravity",
    ]),
  );
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeView(ref: ModelRef): SessionView {
  const view = createSessionView();
  view.config.model = ref;
  return view;
}

function makeSession(ref: ModelRef) {
  const setModel = vi.fn(async () => undefined);
  const session = {
    state: vi.fn(async () => ({ config: { model: ref } })),
    reasoningEffortInfo: vi.fn(async () => ({
      available: ["low", "high"],
      current: "low",
      effective: "low",
    })),
    shellInfo: vi.fn(async () => ({})),
    setModel,
  } as unknown as RpcSession;
  return { session, setModel };
}

describe("modelGroups（U-06）", () => {
  it("最近使用在前，其余按服务商分组且组序为首见顺序", () => {
    const models = [
      model("anthropic", "claude-a"),
      model("openai", "gpt-a"),
      model("anthropic", "claude-b"),
      model("zhipu", "glm-a"),
      model("openai", "gpt-b"),
    ];
    const groups = modelGroups(models, [
      { provider: "openai", model: "gpt-b" },
      { provider: "anthropic", model: "claude-b" },
    ]);
    expect(groups.map((g) => g.label)).toEqual(["最近使用", "anthropic", "openai", "zhipu"]);
    expect(groups[0]?.options.map((o) => o.value)).toEqual(["openai/gpt-b", "anthropic/claude-b"]);
    // 已进最近使用的模型不再出现在服务商组里
    expect(groups[1]?.options.map((o) => o.value)).toEqual(["anthropic/claude-a"]);
    expect(groups[2]?.options.map((o) => o.value)).toEqual(["openai/gpt-a"]);
    expect(groups[3]?.options.map((o) => o.value)).toEqual(["zhipu/glm-a"]);
  });

  it("recents 引用清单外模型时跳过且不产生空组", () => {
    const groups = modelGroups(
      [model("p1", "m1")],
      [
        { provider: "ghost", model: "gone" },
        { provider: "p1", model: "m1" },
      ],
    );
    expect(groups.map((g) => g.label)).toEqual(["最近使用"]);
  });

  it("没有最近使用时只有服务商组", () => {
    const groups = modelGroups([model("b", "m2"), model("a", "m1")], []);
    expect(groups.map((g) => g.label)).toEqual(["b", "a"]);
  });

  it("refKey 与菜单 value 一致（选择回传可反查模型）", () => {
    expect(refKey({ provider: "p", model: "m" })).toBe("p/m");
  });

  it("modelGroups 为每项填充纯字符串 icon 键（品牌或 box_3 回退）", () => {
    const groups = modelGroups(
      [model("kiro", "claude-opus-5.5"), model("group", "never-stuck")],
      [],
    );
    expect(groups[0]?.options[0]?.icon).toBe("claude-color");
    expect(groups[1]?.options[0]?.icon).toBe("box_3");
  });
});

describe("useSessionControls 模型清单缓存", () => {
  afterEach(() => {
    cleanup();
    clearModelCatalogCache();
  });

  const hydrogenRef: ModelRef = { provider: "devin", model: "gemini-4-hydrogen" };
  const sonnetRef: ModelRef = { provider: "anthropic", model: "claude-sonnet" };
  const flush = async () => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it("助理输入框三项选择写入助理配置，忙时全部禁用", async () => {
    const { session } = makeSession(hydrogenRef);
    const view = makeView(hydrogenRef);
    const updateAssistant = vi.fn();
    const runtime = { ...makeExternalRuntime(), updateAssistant };
    const overview = {
      id: "a",
      name: "助理",
      model: refKey(hydrogenRef),
      permissionPreset: "default",
      workspaces: [],
      instructions: "",
      tasks: [],
      awaitingApproval: false,
      awaitingAnswer: false,
      started: true,
      dispatched: [],
      memoryCount: 0,
    };
    const hook = renderHook(
      (busy: boolean) =>
        useSessionControls(
          session,
          runtime,
          view,
          undefined,
          0,
          "/ws",
          false,
          false,
          false,
          undefined,
          assistantTarget(runtime, overview, busy),
        ),
      { initialProps: false },
    );
    await flush();
    for (const [key, value] of [
      ["model", "local/ordinary"],
      ["effort", "low"],
      ["preset", "smart"],
    ] as const) {
      await act(async () => {
        await hook.result.current.controls[key].onSelect(value);
      });
      await flush();
    }
    expect(updateAssistant.mock.calls.map((c) => c[0])).toMatchObject([
      { id: "a", model: "local/ordinary" },
      { id: "a", reasoningEffort: "low" },
      { id: "a", permissionPreset: "smart" },
    ]);
    hook.rerender(true);
    for (const key of ["model", "effort", "preset"] as const)
      expect(hook.result.current.controls[key].disabled).toBeTruthy();
  });
  it("第一次打开无缓存时先显示原始模型 ID，清单返回后更新为显示名", async () => {
    const pendingModels = deferred<ModelInfo[]>();
    const runtime = {
      listModels: vi.fn(() => pendingModels.promise),
      listRecentModels: vi.fn(async () => []),
    } as unknown as RpcRuntime;
    const { session } = makeSession(hydrogenRef);
    const view = makeView(hydrogenRef);

    const hook = renderHook(() => useSessionControls(session, runtime, view, undefined, 0, "/ws"));

    expect(hook.result.current.controls.model.label).toBe("gemini-4-hydrogen");
    expect(hook.result.current.controls.model.icon).toBe("gemini-color");
    expect(hook.result.current.controls.model.groups).toEqual([]);
    expect(hook.result.current.controls.effort.heading).toBe("思考档位（gemini-4-hydrogen）");

    pendingModels.resolve([model("devin", "gemini-4-hydrogen", "Gemini 4 Hydrogen · Devin")]);
    await flush();

    expect(hook.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");
    expect(hook.result.current.controls.effort.heading).toBe(
      "思考档位（Gemini 4 Hydrogen · Devin）",
    );
  });

  it("切换会话且清单请求未返回时，标签、图标、下拉分组、档位标题与 onSelect 均使用缓存", async () => {
    const catalog = [
      model("devin", "gemini-4-hydrogen", "Gemini 4 Hydrogen · Devin"),
      model("anthropic", "claude-sonnet", "Claude Sonnet"),
    ];
    let hold = false;
    const pendingNext = deferred<ModelInfo[]>();
    const runtime = {
      listModels: vi.fn(() => (hold ? pendingNext.promise : Promise.resolve(catalog))),
      listRecentModels: vi.fn(async () => [sonnetRef]),
    } as unknown as RpcRuntime;

    const first = makeSession(hydrogenRef);
    const view1 = makeView(hydrogenRef);
    const hook = renderHook(
      ({ s, v }) => useSessionControls(s, runtime, v, undefined, 0, "/ws-a"),
      { initialProps: { s: first.session, v: view1 } },
    );
    await flush();
    expect(hook.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");

    // 切到新会话，同时让 listModels 挂起不返回
    hold = true;
    const second = makeSession(hydrogenRef);
    const view2 = makeView(hydrogenRef);
    await act(async () => {
      hook.rerender({ s: second.session, v: view2 });
    });

    expect(hook.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");
    expect(hook.result.current.controls.model.icon).toBe("gemini-color");
    expect(hook.result.current.controls.effort.heading).toBe(
      "思考档位（Gemini 4 Hydrogen · Devin）",
    );
    expect(hook.result.current.controls.model.groups.map((g) => g.label)).toEqual([
      "最近使用",
      "devin",
    ]);
    expect(hook.result.current.controls.model.groups[0]?.options.map((o) => o.label)).toEqual([
      "Claude Sonnet",
    ]);

    // snapshot 为 null 时选择模型也用缓存反查 info.ref
    await act(async () => {
      hook.result.current.controls.model.onSelect("anthropic/claude-sonnet");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(second.setModel).toHaveBeenCalledWith(sonnetRef);

    // 桌面端切换会话会按 key 重挂组件：新挂载首帧同样直接命中缓存
    const third = makeSession(hydrogenRef);
    const remounted = renderHook(() =>
      useSessionControls(third.session, runtime, makeView(hydrogenRef), undefined, 0, "/ws-a"),
    );
    expect(remounted.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");
    expect(remounted.result.current.controls.effort.heading).toBe(
      "思考档位（Gemini 4 Hydrogen · Devin）",
    );
  });

  it("缓存按工作区区分，工作区 A 的清单不用于工作区 B，未传工作区使用固定键", async () => {
    const catalogA = [model("devin", "gemini-4-hydrogen", "Gemini A")];
    const catalogDefault = [model("devin", "gemini-4-hydrogen", "Gemini Default")];
    let hold = false;
    const runtime = {
      listModels: vi.fn((scope?: { workspaceRoot?: string }) => {
        if (hold) return deferred<ModelInfo[]>().promise;
        if (scope?.workspaceRoot === "/ws-a") return Promise.resolve(catalogA);
        if (scope === undefined) return Promise.resolve(catalogDefault);
        return Promise.resolve([]);
      }),
      listRecentModels: vi.fn(async () => []),
    } as unknown as RpcRuntime;

    const firstA = makeSession(hydrogenRef);
    const hookA = renderHook(() =>
      useSessionControls(firstA.session, runtime, makeView(hydrogenRef), undefined, 0, "/ws-a"),
    );
    await flush();
    expect(hookA.result.current.controls.model.label).toBe("Gemini A");

    const firstDefault = makeSession(hydrogenRef);
    const hookDefault = renderHook(() =>
      useSessionControls(firstDefault.session, runtime, makeView(hydrogenRef), undefined, 0),
    );
    await flush();
    expect(hookDefault.result.current.controls.model.label).toBe("Gemini Default");

    // 之后所有 listModels 请求挂起，验证工作区 B 不复用 A，未传工作区命中固定键
    hold = true;
    const sessionB = makeSession(hydrogenRef);
    const hookB = renderHook(() =>
      useSessionControls(sessionB.session, runtime, makeView(hydrogenRef), undefined, 0, "/ws-b"),
    );
    expect(hookB.result.current.controls.model.label).toBe("gemini-4-hydrogen");
    expect(hookB.result.current.controls.model.groups).toEqual([]);

    const secondDefault = makeSession(hydrogenRef);
    const hookDefault2 = renderHook(() =>
      useSessionControls(secondDefault.session, runtime, makeView(hydrogenRef), undefined, 0),
    );
    expect(hookDefault2.result.current.controls.model.label).toBe("Gemini Default");
  });

  it("providersVersion 变化后重新拉取并覆盖缓存，切会话使用新清单", async () => {
    let version = 0;
    let hold = false;
    const runtime = {
      listModels: vi.fn(() => {
        if (hold) return deferred<ModelInfo[]>().promise;
        return Promise.resolve([
          model("devin", "gemini-4-hydrogen", version === 0 ? "Gemini Old" : "Gemini New"),
        ]);
      }),
      listRecentModels: vi.fn(async () => []),
    } as unknown as RpcRuntime;

    const first = makeSession(hydrogenRef);
    const view = makeView(hydrogenRef);
    const hook = renderHook(
      ({ s, providersVersion }) =>
        useSessionControls(s, runtime, view, undefined, providersVersion, "/ws-a"),
      { initialProps: { s: first.session, providersVersion: 0 } },
    );
    await flush();
    expect(hook.result.current.controls.model.label).toBe("Gemini Old");

    version = 1;
    await act(async () => {
      hook.rerender({ s: first.session, providersVersion: 1 });
    });
    await flush();
    expect(hook.result.current.controls.model.label).toBe("Gemini New");

    hold = true;
    const second = makeSession(hydrogenRef);
    await act(async () => {
      hook.rerender({ s: second.session, providersVersion: 1 });
    });
    expect(hook.result.current.controls.model.label).toBe("Gemini New");
    expect(hook.result.current.controls.effort.heading).toBe("思考档位（Gemini New）");
  });

  it("只读观察模式（observed）切会话在清单未返回前同样使用缓存", async () => {
    let hold = false;
    const runtime = {
      listModels: vi.fn(() =>
        hold
          ? deferred<ModelInfo[]>().promise
          : Promise.resolve([model("devin", "gemini-4-hydrogen", "Gemini 4 Hydrogen · Devin")]),
      ),
      listRecentModels: vi.fn(async () => [hydrogenRef]),
    } as unknown as RpcRuntime;

    const first = makeSession(hydrogenRef);
    const view = makeView(hydrogenRef);
    const hook = renderHook(
      ({ s }) => useSessionControls(s, runtime, view, undefined, 0, "/ws-obs", false, true),
      { initialProps: { s: first.session } },
    );
    await flush();
    expect(first.session.state).not.toHaveBeenCalled();
    expect(hook.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");

    hold = true;
    const second = makeSession(hydrogenRef);
    await act(async () => {
      hook.rerender({ s: second.session });
    });
    expect(second.session.state).not.toHaveBeenCalled();
    expect(hook.result.current.controls.model.label).toBe("Gemini 4 Hydrogen · Devin");
    expect(hook.result.current.controls.effort.heading).toBe(
      "思考档位（Gemini 4 Hydrogen · Devin）",
    );
    expect(hook.result.current.controls.model.groups[0]?.label).toBe("最近使用");
  });
});

function makePrefs(lastEffort?: string): PrefsStore {
  const state = { lastEffort };
  return {
    get: () => state as ReturnType<PrefsStore["get"]>,
    update: vi.fn((patch: { lastEffort?: string }) => {
      if (patch.lastEffort !== undefined) state.lastEffort = patch.lastEffort;
      return state as ReturnType<PrefsStore["get"]>;
    }),
  } as unknown as PrefsStore;
}

const antigravitySampleGroup: ExternalAgentSessionGroup = {
  recipe: "antigravity",
  displayName: "Antigravity",
  allowedPresets: ["read-only", "default", "auto-edit", "bypass"],
  models: [
    {
      id: "gemini-4-hydrogen",
      name: "Gemini 4 Hydrogen",
      reasoningEffort: ["medium", "high"],
      defaultReasoningEffort: "medium",
    },
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5",
      reasoningEffort: ["high", "xhigh"],
      defaultReasoningEffort: "xhigh",
    },
  ],
};

const sampleExternalGroups: ExternalAgentSessionGroup[] = [
  antigravitySampleGroup,
  {
    recipe: "other-agent",
    displayName: "Other Agent",
    allowedPresets: ["default"],
    models: [{ id: "other-model", name: "Other Model" }],
  },
];

describe("外部 agent 模型进最近使用（modelGroups）", () => {
  const models = [
    model("anthropic", "claude-a", "Claude A"),
    model("openai", "gpt-a", "GPT A"),
    model("anthropic", "claude-b", "Claude B"),
  ];

  it("普通和外部条目混排按 recents 顺序，外部条目带 label/detail/icon 且从原分组去掉", () => {
    const recents: ModelRef[] = [
      antigravityRef("gemini-4-hydrogen"),
      { provider: "openai", model: "gpt-a" },
      { provider: "other-agent", model: "other-model" },
    ];
    const groups = modelGroups(models, recents, sampleExternalGroups);

    expect(groups.map((g) => g.label)).toEqual(["最近使用", "anthropic", "Antigravity"]);
    expect(groups[0]?.options).toEqual([
      {
        value: "antigravity/gemini-4-hydrogen",
        label: "Gemini 4 Hydrogen",
        detail: "Antigravity",
        icon: "gemini-color",
      },
      {
        value: "openai/gpt-a",
        label: "GPT A",
        detail: "openai",
        title: "gpt-a",
        icon: "openai",
      },
      {
        value: "other-agent/other-model",
        label: "Other Model",
        detail: "Other Agent",
        icon: "box_3",
      },
    ]);
    // 进了最近使用的外部模型不再出现在自己分组；Other Agent 唯一模型进最近后不留空组
    expect(groups[2]?.options).toEqual([
      {
        value: "antigravity/claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        icon: "claude-color",
      },
    ]);
  });

  it("外部分组未加载、配方已停用或模型不在列表里时不出现，且已有行顺序不乱", () => {
    const recents: ModelRef[] = [
      antigravityRef("gemini-4-hydrogen"),
      { provider: "openai", model: "gpt-a" },
      antigravityRef("removed-model"),
      { provider: "disabled-agent", model: "m1" },
      { provider: "anthropic", model: "claude-b" },
    ];
    const beforeLoad = modelGroups(models, recents, []);
    expect(beforeLoad.map((g) => g.label)).toEqual(["最近使用", "anthropic"]);
    expect(beforeLoad[0]?.options.map((o) => o.value)).toEqual([
      "openai/gpt-a",
      "anthropic/claude-b",
    ]);

    const afterLoad = modelGroups(models, recents, [antigravitySampleGroup]);
    expect(afterLoad[0]?.options.map((o) => o.value)).toEqual([
      "antigravity/gemini-4-hydrogen",
      "openai/gpt-a",
      "anthropic/claude-b",
    ]);
  });

  it("同一个 key 同时命中普通模型和外部模型时按普通模型处理", () => {
    const collidingOrdinary = model("antigravity", "gemini-4-hydrogen", "Ordinary Custom");
    const groups = modelGroups(
      [collidingOrdinary, model("openai", "gpt-a")],
      [antigravityRef("gemini-4-hydrogen")],
      [antigravitySampleGroup],
    );
    expect(groups[0]?.label).toBe("最近使用");
    expect(groups[0]?.options[0]).toEqual({
      value: "antigravity/gemini-4-hydrogen",
      label: "Ordinary Custom",
      detail: "antigravity",
      title: "gemini-4-hydrogen",
      icon: "gemini-color",
    });
  });
});

describe("草稿默认跟随最近使用外部模型（useDraftControls）", () => {
  afterEach(() => {
    cleanup();
    clearModelCatalogCache();
  });

  it("recents 第一条是外部模型时默认选它，档位与预设按外部模型规则，未加载时不先显示普通模型", async () => {
    const pendingExternal = deferred<ExternalAgentSessionGroup[]>();
    const runtime = {
      listModels: vi.fn(async () => [
        {
          ...model("local", "ordinary", "Ordinary"),
          capabilities: { ...caps, reasoningEffort: ["low"] },
        },
      ]),
      listRecentModels: vi.fn(async () => [
        antigravityRef("gemini-4-hydrogen"),
        { provider: "local", model: "ordinary" },
      ]),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => [{ key: "permissions.preset", effective: "smart" }]),
      listExternalAgentSessionGroups: vi.fn(() => pendingExternal.promise),
    } as unknown as RpcRuntime;

    const prefs = makePrefs("high");
    const draft = renderHook(() => useDraftControls(runtime, prefs));

    // 普通清单已返回，但外部分组未到达：不得先显示普通模型，保持加载中状态
    await waitFor(() => expect(runtime.listModels).toHaveBeenCalled());
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(draft.result.current.loading).toBe(true);
    expect(draft.result.current.controls.model.label).toBe("模型 —");
    expect(draft.result.current.controls.model.value).toBeUndefined();

    // 外部分组到达后直接选中外部模型，不经普通模型跳变
    await act(async () => {
      pendingExternal.resolve(sampleExternalGroups);
      await pendingExternal.promise;
    });
    await waitFor(() => expect(draft.result.current.loading).toBe(false));
    expect(draft.result.current.controls.model.value).toBe("antigravity/gemini-4-hydrogen");
    expect(draft.result.current.controls.model.label).toBe("Gemini 4 Hydrogen");
    expect(draft.result.current.controls.model.icon).toBe("gemini-color");
    // lastEffort="high" 在 ["medium","high"] 内，直接采用
    expect(draft.result.current.controls.effort.value).toBe("high");
    expect(
      draft.result.current.controls.effort.groups.flatMap((g) => g.options.map((o) => o.value)),
    ).toEqual(["medium", "high"]);
    // smart 不在外部 agent 预设集合内，回落 default
    expect(draft.result.current.controls.preset.value).toBe("default");
    expect(
      draft.result.current.controls.preset.groups.flatMap((g) => g.options.map((o) => o.value)),
    ).toEqual(["read-only", "default", "auto-edit", "bypass"]);
    expect(draft.result.current.createOptions()).toEqual({
      model: antigravityRef("gemini-4-hydrogen"),
      agent: { recipe: "antigravity" },
      reasoningEffort: "high",
    });
  });

  it("lastEffort 不在外部模型可用集合内时回落 defaultReasoningEffort", async () => {
    const runtime = {
      listModels: vi.fn(async () => [model("local", "ordinary")]),
      listRecentModels: vi.fn(async () => [antigravityRef("claude-sonnet-5-5")]),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => []),
      listExternalAgentSessionGroups: vi.fn(async () => sampleExternalGroups),
    } as unknown as RpcRuntime;

    const draft = renderHook(() => useDraftControls(runtime, makePrefs("minimal")));
    await waitFor(() =>
      expect(draft.result.current.controls.model.value).toBe("antigravity/claude-sonnet-5-5"),
    );
    expect(draft.result.current.controls.effort.value).toBe("xhigh");
    expect(draft.result.current.createOptions()).toEqual({
      model: antigravityRef("claude-sonnet-5-5"),
      agent: { recipe: "antigravity" },
    });
  });

  it("按配方切换新会话的命令、思考档位和权限菜单", async () => {
    const groups: ExternalAgentSessionGroup[] = [
      { ...antigravitySampleGroup, commands: [{ name: "usage" }] },
      ...[
        { recipe: "opencode", displayName: "opencode", command: "review" },
        { recipe: "omp", displayName: "Oh My Pi", command: "compact" },
        { recipe: "pi", displayName: "Pi", command: "tree" },
      ].map(({ recipe, displayName, command }): ExternalAgentSessionGroup => ({
        recipe,
        displayName,
        allowedPresets: recipe === "pi" ? [] : ["read-only", "default"],
        models: [
          { id: "provider/model", name: "External Model", reasoningEffort: ["low", "high"] },
        ],
        commands: [{ name: command }],
      })),
    ];
    const runtime = {
      listModels: vi.fn(async () => [model("local", "ordinary")]),
      listRecentModels: vi.fn(async () => []),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => []),
      listExternalAgentSessionGroups: vi.fn(async () => groups),
    } as unknown as RpcRuntime;
    const draft = renderHook(() => useDraftControls(runtime, undefined));
    await waitFor(() =>
      expect(draft.result.current.controls.model.groups.map((group) => group.label)).toEqual(
        expect.arrayContaining(["Antigravity", "opencode", "Oh My Pi", "Pi"]),
      ),
    );
    expect(draft.result.current.externalCommands).toBeUndefined();
    act(() => draft.result.current.controls.model.onSelect("antigravity/gemini-4-hydrogen"));
    expect(draft.result.current.externalCommands).toEqual([{ name: "usage" }]);
    expect(draft.result.current.controls.preset.hidden).toBe(false);
    expect(draft.result.current.controls.effort.hidden).toBe(false);
    act(() => draft.result.current.controls.model.onSelect("pi/provider/model"));
    expect(draft.result.current.externalCommands).toEqual([{ name: "tree" }]);
    expect(draft.result.current.controls.preset.hidden).toBe(true);
    expect(draft.result.current.controls.effort.hidden).toBe(false);
    expect(draft.result.current.controls.preset.groups[0]?.options).toEqual([]);
    expect(
      draft.result.current.controls.effort.groups[0]?.options.map((option) => option.value),
    ).toEqual(["low", "high"]);
    expect(draft.result.current.createOptions()).toEqual({
      model: { provider: "pi", model: "provider/model" },
      agent: { recipe: "pi" },
    });
  });

  it.each([
    ["加载失败（reject）", () => Promise.reject(new Error("probe failed"))],
    ["配方已停用（返回空组）", () => Promise.resolve([] as ExternalAgentSessionGroup[])],
    [
      "模型不在报告列表里",
      () =>
        Promise.resolve([
          {
            recipe: "antigravity",
            displayName: "Antigravity",
            allowedPresets: ["read-only", "default", "auto-edit", "bypass"],
            models: [{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
          },
        ] as ExternalAgentSessionGroup[]),
    ],
  ])("外部分组 %s 时按 recents 顺序取下一条可用模型", async (_label, loader) => {
    const runtime = {
      listModels: vi.fn(async () => [
        model("local", "ordinary", "Ordinary"),
        model("openai", "fallback", "Fallback"),
      ]),
      listRecentModels: vi.fn(async () => [
        antigravityRef("gemini-4-hydrogen"),
        { provider: "openai", model: "fallback" },
      ]),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => []),
      listExternalAgentSessionGroups: vi.fn(loader),
    } as unknown as RpcRuntime;

    const draft = renderHook(() => useDraftControls(runtime, undefined));
    await waitFor(() => expect(draft.result.current.loading).toBe(false));
    expect(draft.result.current.controls.model.value).toBe("openai/fallback");
    expect(draft.result.current.createOptions()).toEqual({
      model: { provider: "openai", model: "fallback" },
    });
  });

  it("用户在草稿里手动选过模型后，外部分组晚到不覆盖用户选择", async () => {
    const pendingExternal = deferred<ExternalAgentSessionGroup[]>();
    const runtime = {
      listModels: vi.fn(async () => [model("local", "ordinary", "Ordinary")]),
      listRecentModels: vi.fn(async () => [antigravityRef("gemini-4-hydrogen")]),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => []),
      listExternalAgentSessionGroups: vi.fn(() => pendingExternal.promise),
    } as unknown as RpcRuntime;

    const draft = renderHook(() => useDraftControls(runtime, undefined));
    await waitFor(() =>
      expect(draft.result.current.controls.model.groups.map((g) => g.label)).toEqual(["local"]),
    );
    act(() => draft.result.current.controls.model.onSelect("local/ordinary"));
    expect(draft.result.current.loading).toBe(false);
    expect(draft.result.current.controls.model.value).toBe("local/ordinary");

    await act(async () => {
      pendingExternal.resolve(sampleExternalGroups);
      await pendingExternal.promise;
    });
    expect(draft.result.current.controls.model.value).toBe("local/ordinary");
    expect(draft.result.current.createOptions()).toEqual({
      model: { provider: "local", model: "ordinary" },
    });
  });

  it("以默认外部模型发送草稿时经 createSession 建出外部会话", async () => {
    const createdSession = {
      id: "ext-sess-1",
      subscribe: vi.fn(async () => ({ unsubscribe: () => undefined, lastSeq: 0 })),
      submit: vi.fn(async () => ({ turnId: "t1", status: "done" })),
      turnChanges: vi.fn(async () => []),
      recordInputHistory: vi.fn(async () => undefined),
      pendingInputs: vi.fn(async () => ({ items: [], paused: false })),
      mcpStatus: vi.fn(async () => []),
      close: vi.fn(async () => undefined),
      state: vi.fn(async () => ({
        id: "ext-sess-1",
        config: { model: antigravityRef("gemini-4-hydrogen"), permissionPreset: "default" },
        meta: { cwd: "/ws", workspaceRoot: "/ws", agent: { recipe: "antigravity" } },
      })),
    } as unknown as RpcSession;
    const createSession = vi.fn(async () => ({
      session: createdSession,
      opened: { warnings: [] },
    }));
    const runtime = {
      listModels: vi.fn(async () => [model("local", "ordinary")]),
      listRecentModels: vi.fn(async () => [antigravityRef("gemini-4-hydrogen")]),
      defaultModel: vi.fn(async () => ({ provider: "local", model: "ordinary" })),
      describeSettings: vi.fn(async () => []),
      listExternalAgentSessionGroups: vi.fn(async () => sampleExternalGroups),
      createSession,
    } as unknown as RpcRuntime;

    const draft = renderHook(() => useDraftControls(runtime, undefined));
    await waitFor(() => expect(draft.result.current.loading).toBe(false));
    const createOpts = draft.result.current.createOptions();
    expect(createOpts).toEqual({
      model: antigravityRef("gemini-4-hydrogen"),
      agent: { recipe: "antigravity" },
    });

    const pool = {
      ensure: vi.fn(async () => ({ runtime })),
    } as unknown as ConversationBackendPool;
    const controller = new Conversations(
      pool,
      () => "/ws",
      () => undefined,
      () => undefined,
    );
    await controller.submitInput({ text: "hello", attachments: [] }, "steer", createOpts);

    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/ws",
        workspaceRoot: "/ws",
        model: { provider: "antigravity", model: "gemini-4-hydrogen" },
        agent: { recipe: "antigravity" },
      }),
    );
  });
});

describe("会话内选择最近使用的外部模型与缓存刷新（useSessionControls）", () => {
  afterEach(() => {
    cleanup();
    clearModelCatalogCache();
  });

  it("空普通会话选中「最近使用」里的外部条目调用 setAgent；外部会话切模型调用 setModel", async () => {
    const setAgent = vi.fn(async () => undefined);
    const setModel = vi.fn(async () => undefined);
    const session = {
      state: vi.fn(async () => ({ config: { model: ordinaryRef } })),
      reasoningEffortInfo: vi.fn(async () => ({
        available: ["low"],
        current: "low",
        effective: "low",
      })),
      shellInfo: vi.fn(async () => ({})),
      setAgent,
      setModel,
    } as unknown as RpcSession;
    const runtime = {
      listModels: vi.fn(async () => [model("local", "ordinary", "Ordinary")]),
      listRecentModels: vi.fn(async () => [antigravityRef("gemini-4-hydrogen")]),
      listExternalAgentSessionGroups: vi.fn(async () => sampleExternalGroups),
    } as unknown as RpcRuntime;

    const emptyView = makeView(ordinaryRef);
    const hook = renderHook(
      ({ view }) => useSessionControls(session, runtime, view, undefined, 0, "/ws"),
      { initialProps: { view: emptyView } },
    );
    await waitFor(() =>
      expect(hook.result.current.controls.model.groups[0]?.label).toBe("最近使用"),
    );
    expect(hook.result.current.controls.model.groups[0]?.options[0]).toEqual({
      value: "antigravity/gemini-4-hydrogen",
      label: "Gemini 4 Hydrogen",
      detail: "Antigravity",
      icon: "gemini-color",
    });
    // 已进最近使用，不再在 Antigravity 原分组重复
    expect(
      hook.result.current.controls.model.groups
        .find((g) => g.label === "Antigravity")
        ?.options.map((o) => o.value),
    ).toEqual(["antigravity/claude-sonnet-5-5"]);

    await act(async () => {
      await hook.result.current.controls.model.onSelect("antigravity/gemini-4-hydrogen");
    });
    expect(setAgent).toHaveBeenCalledWith({
      recipe: "antigravity",
      model: "gemini-4-hydrogen",
    });
    expect(setModel).not.toHaveBeenCalled();

    // 外部会话只列本 agent 分组，切模型调用 setModel
    const extView = makeView(antigravityRef("gemini-4-hydrogen"));
    extView.meta = {
      cwd: "/ws",
      workspaceRoot: "/ws",
      formatVersion: 1,
      nocturneVersion: "test",
      agent: { recipe: "antigravity" },
    };
    hook.rerender({ view: extView });
    await waitFor(() =>
      expect(hook.result.current.controls.model.groups.map((g) => g.label)).toEqual([
        "Antigravity",
      ]),
    );
    await act(async () => {
      await hook.result.current.controls.model.onSelect("antigravity/claude-sonnet-5-5");
    });
    expect(setModel).toHaveBeenCalledWith("antigravity/claude-sonnet-5-5");
  });

  it("选过外部模型后刷新 modelCatalogCache 里的 recents，下次打开菜单即可在最近使用中看到", async () => {
    let currentRecents: ModelRef[] = [];
    const setAgent = vi.fn(async () => {
      currentRecents = [antigravityRef("gemini-4-hydrogen")];
    });
    const sessionA = {
      state: vi.fn(async () => ({ config: { model: ordinaryRef } })),
      reasoningEffortInfo: vi.fn(async () => ({
        available: [],
        current: "off",
        effective: "off",
      })),
      shellInfo: vi.fn(async () => ({})),
      setAgent,
      setModel: vi.fn(async () => undefined),
    } as unknown as RpcSession;

    let holdListModels = false;
    const runtime = {
      listModels: vi.fn(() =>
        holdListModels
          ? deferred<ModelInfo[]>().promise
          : Promise.resolve([model("local", "ordinary", "Ordinary")]),
      ),
      listRecentModels: vi.fn(async () => currentRecents),
      listExternalAgentSessionGroups: vi.fn(async () => sampleExternalGroups),
    } as unknown as RpcRuntime;

    // 先在 /ws-other 缓存一份旧的空 recents
    const sessionOther = makeSession(ordinaryRef).session;
    const hookOther = renderHook(() =>
      useSessionControls(sessionOther, runtime, makeView(ordinaryRef), undefined, 0, "/ws-other"),
    );
    await waitFor(() =>
      expect(hookOther.result.current.controls.model.groups.map((g) => g.label)).toEqual([
        "local",
        "Antigravity",
        "Other Agent",
      ]),
    );

    // 在 /ws-main 选外部模型 -> Core 记录 recent -> refresh 刷新缓存（包括 /ws-other）
    const hookMain = renderHook(() =>
      useSessionControls(sessionA, runtime, makeView(ordinaryRef), undefined, 0, "/ws-main"),
    );
    await waitFor(() =>
      expect(hookMain.result.current.controls.model.groups.map((g) => g.label)).toEqual([
        "local",
        "Antigravity",
        "Other Agent",
      ]),
    );
    await act(async () => {
      await hookMain.result.current.controls.model.onSelect("antigravity/gemini-4-hydrogen");
    });

    // 切回 /ws-other 且 listModels 挂起时，缓存里的 recents 已刷新，打开菜单即可看到外部模型
    holdListModels = true;
    const sessionOther2 = makeSession(ordinaryRef).session;
    const hookOther2 = renderHook(() =>
      useSessionControls(sessionOther2, runtime, makeView(ordinaryRef), undefined, 0, "/ws-other"),
    );
    await waitFor(() =>
      expect(hookOther2.result.current.controls.model.groups[0]?.label).toBe("最近使用"),
    );
    expect(hookOther2.result.current.controls.model.groups[0]?.options[0]?.value).toBe(
      "antigravity/gemini-4-hydrogen",
    );

    // 即使在已打开会话里，外部 recents 变动后点击打开菜单（onOpen）也会刷新 recents
    currentRecents = [antigravityRef("claude-sonnet-5-5"), antigravityRef("gemini-4-hydrogen")];
    act(() => {
      hookOther.result.current.controls.model.onOpen?.();
    });
    await waitFor(() =>
      expect(hookOther.result.current.controls.model.groups[0]?.options[0]?.value).toBe(
        "antigravity/claude-sonnet-5-5",
      ),
    );
  });

  it("key 同时命中普通模型与外部模型时，空会话选中走普通 setModel 而非 setAgent", async () => {
    const collidingRef = antigravityRef("gemini-4-hydrogen");
    const setAgent = vi.fn(async () => undefined);
    const setModel = vi.fn(async () => undefined);
    const session = {
      state: vi.fn(async () => ({ config: { model: ordinaryRef } })),
      reasoningEffortInfo: vi.fn(async () => ({ available: [], current: "off", effective: "off" })),
      shellInfo: vi.fn(async () => ({})),
      setAgent,
      setModel,
    } as unknown as RpcSession;
    const runtime = {
      listModels: vi.fn(async () => [
        model("local", "ordinary"),
        model("antigravity", "gemini-4-hydrogen", "Ordinary Custom"),
      ]),
      listRecentModels: vi.fn(async () => [collidingRef]),
      listExternalAgentSessionGroups: vi.fn(async () => sampleExternalGroups),
    } as unknown as RpcRuntime;

    const hook = renderHook(() =>
      useSessionControls(session, runtime, makeView(ordinaryRef), undefined, 0, "/ws-collide"),
    );
    await waitFor(() =>
      expect(hook.result.current.controls.model.groups[0]?.label).toBe("最近使用"),
    );
    await act(async () => {
      await hook.result.current.controls.model.onSelect("antigravity/gemini-4-hydrogen");
    });
    expect(setModel).toHaveBeenCalledWith(collidingRef);
    expect(setAgent).not.toHaveBeenCalled();
  });
});
