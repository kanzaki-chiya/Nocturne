import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  renderHook,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RpcRuntime } from "@nocturne/rpc/client";
import type { AssistantOverview, ScheduleTaskOverview } from "@nocturne/core/protocol";
import { AssistantSettings } from "../src/AssistantSettings";
import { useAssistantHistory } from "../src/assistant-history";
import type { BackendPool } from "../src/backends";
import type { Conversations } from "../src/conversations";
import { useAssistant } from "../src/use-assistant";
import { PendingInputs } from "../src/PendingInputs";
afterEach(cleanup);
const current = {
  assistantId: "a",
  part: 2,
  sessionId: "second",
  createdAt: new Date().toISOString(),
};
const base: AssistantOverview = {
  id: "a",
  name: "助理",
  model: "test/one",
  permissionPreset: "default",
  reasoningEffort: "high",
  instructions: "",
  workspaces: [],
  current,
  awaitingApproval: false,
  memoryCount: 0,
  tasks: [],
};
function fixture(overview: AssistantOverview | null = base) {
  const saveSchedule = vi.fn(),
    updateAssistant = vi.fn(),
    createAssistant = vi.fn(async () => ({ id: "a" })),
    onCreated = vi.fn(),
    onBack = vi.fn(),
    reload = vi.fn();
  const deleteSchedule = vi.fn();
  const deleteMemory = vi.fn();
  const memory = { name: "notes", description: "条目", type: "user", updatedAt: current.createdAt };
  const api = {
    deleteSchedule,
    deleteMemory,
    describeMemory: async () => ({
      assistant: { dir: "Z:/temp", entries: deleteMemory.mock.calls.length ? [] : [memory] },
    }),
    readMemory: async () => ({ ...memory, content: "记忆正文" }),
    saveSchedule,
    updateAssistant,
    createAssistant,
    listModels: async () =>
      ["one", "two"].map((model) => ({
        ref: { provider: "test", model },
        capabilities: { reasoningEffort: model === "one" ? ["low", "high"] : [] },
      })),
    defaultModel: async () => ({ provider: "test", model: "one" }),
    listRecentModels: async () => [],
    describeSettings: async () => [{ key: "permissions.preset", effective: "smart" }],
  } as unknown as RpcRuntime;
  render(
    <AssistantSettings
      api={api}
      overview={overview}
      workspace={null}
      busy={false}
      locked={false}
      pick={async () => "/work"}
      openUrl={vi.fn()}
      onBack={onBack}
      reload={reload}
      error={undefined}
      onCreated={onCreated}
    />,
  );
  return {
    saveSchedule,
    updateAssistant,
    createAssistant,
    onCreated,
    onBack,
    reload,
    deleteSchedule,
    deleteMemory,
  };
}
const toggle = (name: string) => screen.getByRole("switch", { name });
async function select(label: string, name: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  fireEvent.click(await screen.findByRole("option", { name }));
}
it.each([true, false])("先建助理再建已开启任务，失败保留助理 %s", async (fail) => {
  const f = fixture(null);
  if (fail) f.saveSchedule.mockRejectedValueOnce(new Error("任务失败"));
  const submit = screen.getByRole("button", { name: "创建" });
  await waitFor(() => expect(submit.hasAttribute("disabled")).toBe(false));
  expect(toggle("每日简报").getAttribute("aria-checked")).toBe("true");
  expect(toggle("定期检查").getAttribute("aria-checked")).toBe("false");
  fireEvent.click(submit);
  fireEvent.click(submit);
  await waitFor(() => expect(f.onCreated).toHaveBeenCalledWith(fail ? "任务失败" : undefined));
  expect(f.createAssistant).toHaveBeenCalledExactlyOnceWith({
    name: "助理",
    permissionPreset: "smart",
    model: "test/one",
    instructions: "",
    workspaces: [],
  });
  expect(f.saveSchedule).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "briefing",
      target: { assistantId: "a" },
      prompt: "",
      schedule: { type: "daily", time: "08:00" },
    }),
  );
});
it("开关保存失败回滚，连点只建一个检查，选择间隔后再打开", async () => {
  const f = fixture();
  await select("间隔", "每 4 小时");
  f.saveSchedule.mockRejectedValueOnce(new Error("未保存"));
  const button = toggle("定期检查");
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText("未保存");
  expect(button.getAttribute("aria-checked")).toBe("false");
  expect(f.saveSchedule).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      kind: "check",
      schedule: { type: "interval", minutes: 240 },
      enabled: true,
    }),
  );
});
it("按错误码定位行，输入保留重试，多行回车不提交，目录用选择结果", async () => {
  const f = fixture();
  const name = screen.getByRole("textbox", { name: "名称" });
  fireEvent.blur(name);
  expect(f.updateAssistant).not.toHaveBeenCalled();
  f.updateAssistant.mockRejectedValueOnce(
    Object.assign(new Error("无效"), { data: { code: "invalid_field", field: "name" } }),
  );
  fireEvent.change(name, { target: { value: "新名字" } });
  fireEvent.blur(name);
  await screen.findByText("无效");
  expect(screen.getByDisplayValue("新名字")).toBe(name);
  name.focus();
  fireEvent.keyDown(name, { key: "Enter" });
  await waitFor(() => expect(f.updateAssistant).toHaveBeenCalledTimes(2));
  const note = screen.getByRole("textbox", { name: "附加指令" });
  fireEvent.change(note, { target: { value: "一\n二" } });
  fireEvent.keyDown(note, { key: "Enter" });
  expect(f.updateAssistant).toHaveBeenCalledTimes(2);
  fireEvent.blur(note);
  expect(f.updateAssistant).toHaveBeenLastCalledWith({ id: "a", instructions: "一\n二" });
  fireEvent.click(screen.getByText("添加目录"));
  await waitFor(() =>
    expect(f.updateAssistant).toHaveBeenCalledWith({ id: "a", workspaces: ["/work"] }),
  );
});
it("下拉失败回到真实模型，切换到无档位模型清除档位，权限与档位即时保存", async () => {
  const f = fixture();
  f.updateAssistant.mockRejectedValueOnce(
    Object.assign(new Error("conflict"), { data: { code: "assistant_busy" } }),
  );
  await select("模型", "two");
  await screen.findByText("助理正忙");
  expect(f.updateAssistant).toHaveBeenCalledWith({
    id: "a",
    model: "test/two",
    reasoningEffort: null,
  });
  expect(screen.getByRole("combobox", { name: "模型" }).textContent).toContain("one");
  await select("思考档位", "low");
  await select("权限", "smart");
  expect(f.updateAssistant).toHaveBeenCalledWith({ id: "a", reasoningEffort: "low" });
  expect(f.updateAssistant).toHaveBeenCalledWith({ id: "a", permissionPreset: "smart" });
});
it("时间失焦更新已有任务，关闭不改自定义计划", async () => {
  const f = fixture({
    ...base,
    tasks: [
      {
        id: "b",
        name: "早报",
        kind: "briefing",
        prompt: "补充",
        enabled: true,
        schedule: { type: "daily", time: "07:30" },
      },
      {
        id: "c",
        name: "周检",
        kind: "check",
        prompt: "",
        enabled: true,
        schedule: { type: "weekly", day: "wed", time: "09:00" },
      },
    ] as ScheduleTaskOverview[],
  });
  fireEvent.change(screen.getByLabelText("时间"), { target: { value: "09:15" } });
  fireEvent.blur(screen.getByLabelText("时间"));
  fireEvent.click(toggle("定期检查"));
  await waitFor(() => expect(f.saveSchedule).toHaveBeenCalledTimes(2));
  expect(f.saveSchedule).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "b",
      prompt: "补充",
      schedule: { type: "daily", time: "09:15" },
    }),
  );
  expect(f.saveSchedule).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "c",
      enabled: false,
      schedule: { type: "weekly", day: "wed", time: "09:00" },
    }),
  );
});
it("提醒二次确认，记忆查看正文后用原对话框确认删除并刷新计数", async () => {
  const f = fixture({
    ...base,
    memoryCount: 1,
    tasks: [
      {
        id: "rem",
        name: "周报",
        kind: "reminder",
        schedule: { type: "once", at: "2026-12-22T10:00" },
      },
    ] as ScheduleTaskOverview[],
  });
  fireEvent.click(screen.getByRole("button", { name: "删除 周报" }));
  expect(f.deleteSchedule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("确认删除"));
  await waitFor(() => expect(f.deleteSchedule).toHaveBeenCalledWith({ id: "rem" }));
  fireEvent.click(screen.getByText("查看"));
  fireEvent.click(await screen.findByText("notes"));
  await screen.findByText("记忆正文");
  fireEvent.click(screen.getByRole("button", { name: "删除" }));
  expect(f.deleteMemory).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "删除" }));
  await waitFor(() =>
    expect(f.deleteMemory).toHaveBeenCalledWith({ scope: "assistant", key: "a", name: "notes" }),
  );
  await waitFor(() => expect(f.reload).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("notes")).toBeNull();
});
it("后台握手、换段、重连都绑定正确的段，旧连接后到的结果不回滚", async () => {
  let connect: (client: unknown) => void = () => undefined;
  const pool = {
    get: () => undefined,
    onClient: (fn: typeof connect) => {
      connect = fn;
      return () => undefined;
    },
  } as unknown as BackendPool;
  const ensureOpen = vi.fn(async () => undefined);
  const setPinned = vi.fn();
  const conversations = { ensureOpen, setPinned } as unknown as Conversations;
  const client = (id: string) => {
    const changed = new Map<string, () => void>();
    const getAssistant = vi.fn(async (): Promise<AssistantOverview> => ({
      ...base,
      current: { ...current, sessionId: id },
    }));
    return {
      changed,
      runtime: { getAssistant, listSchedules: async () => ({}) },
      onNotification: (name: string, fn: () => void) => {
        changed.set(name, fn);
        return () => changed.delete(name);
      },
    };
  };
  const first = client("one"),
    second = client("three");
  renderHook(() => useAssistant(pool, conversations));
  act(() => connect(first));
  await waitFor(() => expect(ensureOpen).toHaveBeenCalledWith("one", ""));
  first.runtime.getAssistant.mockResolvedValueOnce(base);
  act(() => first.changed.get("assistant.changed")?.());
  await waitFor(() => expect(setPinned).toHaveBeenCalledWith(new Set(["second"])));
  let finish: () => void = () => undefined;
  first.runtime.getAssistant.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(base);
      }),
  );
  act(() => first.changed.get("schedule.changed")?.());
  act(() => connect(second));
  await waitFor(() => expect(ensureOpen).toHaveBeenCalledWith("three", ""));
  await act(async () => {
    finish();
  });
  expect(first.changed.size).toBe(0);
  expect(setPinned).toHaveBeenLastCalledWith(new Set(["three"]));
});
it("按 Esc 先提交正在编辑的输入框；组字中的 Esc 不处理；保存失败留在设置页保留文字", async () => {
  const f = fixture();
  const name = screen.getByRole("textbox", { name: "名称" });
  fireEvent.change(name, { target: { value: "新名字" } });
  fireEvent.keyDown(name, { key: "Escape", isComposing: true });
  expect(f.updateAssistant).not.toHaveBeenCalled();
  expect(f.onBack).not.toHaveBeenCalled();
  fireEvent.keyDown(name, { key: "Escape" });
  await waitFor(() => expect(f.onBack).toHaveBeenCalledOnce());
  expect(f.updateAssistant).toHaveBeenCalledWith({ id: "a", name: "新名字" });
  expect(f.updateAssistant.mock.invocationCallOrder[0]).toBeLessThan(
    f.onBack.mock.invocationCallOrder[0] ?? 0,
  );
  cleanup();
  const g = fixture();
  g.updateAssistant.mockRejectedValueOnce(new Error("写入失败"));
  const notes = screen.getByRole("textbox", { name: "附加指令" });
  fireEvent.change(notes, { target: { value: "每天提醒我" } });
  fireEvent.keyDown(notes, { key: "Escape" });
  await screen.findByText("写入失败");
  expect(g.onBack).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox", { name: "附加指令" }) as HTMLTextAreaElement).value).toBe(
    "每天提醒我",
  );
});
it("保存进行中再次修改并失焦，上一次结束后提交最新值", async () => {
  const f = fixture();
  let finish: () => void = () => undefined;
  f.updateAssistant.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const name = screen.getByRole("textbox", { name: "名称" });
  fireEvent.change(name, { target: { value: "一" } });
  fireEvent.blur(name);
  await waitFor(() => expect(f.updateAssistant).toHaveBeenCalledTimes(1));
  fireEvent.change(name, { target: { value: "二" } });
  fireEvent.blur(name);
  await act(async () => {
    await Promise.resolve();
  });
  expect(f.updateAssistant).toHaveBeenCalledTimes(1);
  await act(async () => {
    finish();
  });
  await waitFor(() => expect(f.updateAssistant).toHaveBeenCalledTimes(2));
  expect(f.updateAssistant).toHaveBeenLastCalledWith({ id: "a", name: "二" });
  expect((name as HTMLInputElement).value).toBe("二");
});
it("向上加载进行中从搜索打开更早的段，当前加载结束后继续加载到目标段", async () => {
  const first = { ...current, sessionId: "first", part: 1 };
  const middle = { ...current, sessionId: "middle", part: 2 };
  const latest = { ...current, sessionId: "latest", part: 3 };
  const releases = new Map<string, () => void>();
  const observeSession = vi.fn(
    ({ sessionId }: { sessionId: string }) =>
      new Promise<void>((resolve) => {
        releases.set(sessionId, resolve);
      }),
  );
  const api = {
    observeSession,
    readSessionAttachment: vi.fn(),
    listAssistantParts: async () => [first, middle, latest],
  } as unknown as RpcRuntime;
  const overview = { ...base, current: latest };
  const h = renderHook(
    ({ hit }: { hit: { sessionId: string; seq?: number; nonce: number } | null }) =>
      useAssistantHistory(api, overview, true, hit),
    { initialProps: { hit: null as { sessionId: string; seq?: number; nonce: number } | null } },
  );
  void h.result.current.load();
  await waitFor(() => expect(releases.has("middle")).toBe(true));
  h.rerender({ hit: { sessionId: "first", seq: 3, nonce: 1 } });
  await act(async () => {
    releases.get("middle")?.();
  });
  await waitFor(() => expect(releases.has("first")).toBe(true));
  await act(async () => {
    releases.get("first")?.();
  });
  await waitFor(() =>
    expect(h.result.current.parts.map((p) => p.part.sessionId)).toEqual(["first", "middle"]),
  );
  expect(h.result.current.hit).toMatchObject({ sessionId: "first", seq: 3 });
});
it("待发定时项只允许撤回", () => {
  const cancel = vi.fn();
  const now = new Date(2026, 11, 18, 8).toISOString();
  const { container } = render(
    <PendingInputs
      desktop
      running
      snapshot={{
        items: [
          {
            id: "1",
            createdAt: now,
            paused: false,
            mode: "queue",
            attachments: 0,
            text: "private instructions",
            schedule: { kind: "briefing", trigger: "schedule", scheduledAt: now, taskId: "b" },
          },
        ],
        paused: false,
      }}
      onUpdate={vi.fn()}
      onCancel={cancel}
      onResume={vi.fn()}
    />,
  );
  expect(container.textContent).toContain("每日简报 · 08:00");
  expect(container.innerHTML).not.toContain("private instructions");
  expect(screen.queryByLabelText("立即发送")).toBeNull();
  expect(screen.queryByLabelText("编辑")).toBeNull();
  fireEvent.click(screen.getByLabelText("取消"));
  expect(cancel).toHaveBeenCalledWith("1");
});
it("初始不观察，加载上一段及换段只用 observe，附件走只读接口", async () => {
  const old = { ...current, sessionId: "first", part: 1 };
  const observeSession = vi.fn();
  const readSessionAttachment = vi.fn();
  const api = {
    observeSession,
    readSessionAttachment,
    listAssistantParts: async () => [old, current],
  } as unknown as RpcRuntime;
  const h = renderHook(
    (overview: AssistantOverview) => useAssistantHistory(api, overview, true, null),
    { initialProps: base },
  );
  expect(observeSession).not.toHaveBeenCalled();
  await act(async () => {
    await h.result.current.load();
  });
  expect(observeSession).toHaveBeenCalledWith({ sessionId: "first" }, expect.anything());
  await h.result.current.parts[0]?.session.readAttachment("file");
  expect(readSessionAttachment).toHaveBeenCalledWith({ sessionId: "first", file: "file" });
  h.rerender({ ...base, current: { ...current, part: 3, sessionId: "third" } });
  await waitFor(() =>
    expect(h.result.current.parts.map((p) => p.part.sessionId)).toEqual(["first", "second"]),
  );
});
