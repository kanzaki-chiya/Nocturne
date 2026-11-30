import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcError } from "@nocturne/rpc/client";
import type { ScheduleListResult, ScheduleTaskOverview } from "@nocturne/core/protocol";

import { SchedulePage, type SchedulePageApi } from "../src/SchedulePage";
import { formatScheduleWhen } from "../src/schedule-format";

const task = (patch?: Partial<ScheduleTaskOverview>): ScheduleTaskOverview => ({
  id: "daily",
  name: "每日提交汇总",
  prompt: "汇总 main 分支过去 24 小时的提交。",
  workspace: "Z:\\nocturne",
  model: "deepseek/flash",
  reasoningEffort: "medium",
  permissionPreset: "smart",
  schedule: { type: "weekdays", time: "09:00" },
  enabled: true,
  maxDurationMinutes: 60,
  createdAt: "2026-10-01T00:00:00.000Z",
  nextRunAt: "2026-10-27T01:00:00.000Z",
  running: false,
  lastRun: {
    id: "h1",
    taskId: "daily",
    scheduledAt: "2026-10-25T01:00:00.000Z",
    trigger: "catchup",
    result: "done",
    startedAt: "2026-10-25T01:03:00.000Z",
    endedAt: "2026-10-25T01:05:00.000Z",
    durationMs: 120_000,
  },
  stats: { last7Days: { runs: 4, skipped: 2 }, averageDurationMs: 160_000 },
  ...patch,
});

const paused = task({
  id: "deps",
  name: "依赖更新检查",
  enabled: false,
  schedule: { type: "weekly", day: "mon", time: "10:00" },
  nextRunAt: undefined,
  lastRun: undefined,
  stats: { last7Days: { runs: 0, skipped: 0 } },
});

function list(): ScheduleListResult {
  return {
    tasks: [task(), paused],
    scheduler: { running: true },
    warnings: [],
  };
}

function api(overrides?: Partial<SchedulePageApi>): SchedulePageApi {
  return {
    listSchedules: vi.fn(async () => list()),
    saveSchedule: vi.fn(async (input) => task({ name: input.name, prompt: input.prompt })),
    deleteSchedule: vi.fn(async () => undefined),
    runSchedule: vi.fn(async () => ({ started: true as const, sessionId: "s1" })),
    scheduleHistory: vi.fn(async () => [
      {
        id: "h1",
        taskId: "daily",
        scheduledAt: "2026-10-24T01:00:00.000Z",
        trigger: "catchup" as const,
        result: "done" as const,
        sessionId: "s1",
        durationMs: 161_000,
        startedAt: "2026-10-25T01:03:00.000Z",
      },
      {
        id: "h2",
        taskId: "daily",
        scheduledAt: "2026-10-23T01:00:00.000Z",
        trigger: "schedule" as const,
        result: "skipped" as const,
        reason: "missed" as const,
      },
    ]),
    listModels: vi.fn(async () => [
      { ref: { provider: "deepseek", model: "flash" }, displayName: "flash" },
    ]),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

/** 列表里点任务行进入详情，等表单填好 */
async function openTask(name = "每日提交汇总"): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: new RegExp(name) }));
  return screen.findByDisplayValue(name);
}

describe("定时任务页", () => {
  it("启用与已暂停分组，选中后看到计划、统计和无人值守说明", async () => {
    render(
      <SchedulePage
        api={api()}
        workspaces={[
          { path: null, label: "普通对话" },
          { path: "Z:\\nocturne", label: "nocturne" },
        ]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(await screen.findByRole("group", { name: "启用" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "已暂停" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /依赖更新检查/ }).textContent).toContain("已暂停");
    expect(await openTask()).toBeTruthy();
    const page = screen.getByRole("region", { name: "定时任务" });
    expect(within(page).getByLabelText("指令")).toHaveProperty(
      "value",
      "汇总 main 分支过去 24 小时的提交。",
    );
    expect(page.textContent).toContain("工作日 09:00");
    expect(page.textContent).toContain("运行 4 次 · 跳过 2 次");
    expect(page.textContent).not.toContain("无人值守");
    fireEvent.click(within(page).getByRole("combobox", { name: "权限" }));
    const listbox = screen.getByRole("listbox");
    expect(
      within(listbox).getByText("跟随工作区默认权限预设；无人值守下需要确认的操作会被直接拒绝"),
    ).toBeTruthy();
    expect(within(listbox).getByText("只读；任何需要确认的操作都会被直接拒绝")).toBeTruthy();
    expect(
      within(listbox).getByText("可写工作区文件；需要确认的命令、联网会被直接拒绝"),
    ).toBeTruthy();
    expect(
      within(listbox).getByText(
        "工作区内读写放行，命令与联网先交安全审查判断；仍需确认的操作会被直接拒绝",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("switch", { name: "启用" }).getAttribute("aria-checked")).toBe("true");
  });

  it("保存把表单交给 saveSchedule；删除要再点一次", async () => {
    const client = api();
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={vi.fn()}
      />,
    );
    const name = await openTask();
    fireEvent.change(name, { target: { value: "早报" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => {
      expect(client.saveSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ id: "daily", name: "早报", enabled: true }),
      );
      expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", false);
      expect(client.listSchedules).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("region", { name: "定时任务" }).getAttribute("aria-busy")).toBe(
        "false",
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "删除任务" }));
    expect(client.deleteSchedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    expect(client.deleteSchedule).toHaveBeenCalledWith({ id: "daily" });
    expect(await screen.findByRole("heading", { name: "定时任务" })).toBeTruthy();
  });

  it("字段错误标在对应输入上", async () => {
    const client = api({
      saveSchedule: vi.fn(async () => {
        throw new RpcError("invalid_field", "名称不能为空", -32602, "ScheduleError", "name");
      }),
    });
    render(<SchedulePage api={client} workspaces={[]} onOpenSession={vi.fn()} />);
    const name = await openTask();
    fireEvent.change(name, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "名称不能为空");
    expect(name.className).toContain("err");
  });

  it.each([
    ["error", "run_failed", "出错", "运行失败"],
    ["error", "provider_error", "出错", "服务商请求失败"],
    ["error", "upstream: socket closed", "出错", "upstream: socket closed"],
    ["aborted", "max_duration", "已中断", ""],
    ["aborted", "stopped", "已中断", ""],
    ["aborted", "process_exited", "已中断", ""],
  ] as const)("%s / %s 在摘要和历史中使用相同文案", async (result, error, status, detail) => {
    const entry = {
      id: "h1",
      taskId: "daily",
      scheduledAt: "2026-10-25T01:00:00.000Z",
      trigger: "manual" as const,
      result,
      error,
    };
    const client = api({
      listSchedules: vi.fn(async () => ({ ...list(), tasks: [task({ lastRun: entry })] })),
      scheduleHistory: vi.fn(async () => [entry]),
    });
    render(<SchedulePage api={client} workspaces={[]} onOpenSession={vi.fn()} />);
    await openTask();
    const summary = screen.getByRole("group", { name: "上次运行" });
    expect(summary.textContent).toContain(detail ? `${status}（${detail}）` : status);
    fireEvent.click(screen.getByRole("tab", { name: "历史" }));
    const table = await screen.findByRole("table", { name: "运行历史" });
    const resultCell = within(table).getAllByRole("cell")[2];
    expect(resultCell?.textContent).toBe(status + detail);
  });

  it("历史可打开会话；立即运行把新会话交给外面；表头与数据列共用同一套 5 列定义", async () => {
    const open = vi.fn();
    const client = api();
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={open}
      />,
    );
    await openTask();
    fireEvent.click(screen.getByRole("tab", { name: "历史" }));
    expect(await screen.findByText("错过，只补最近一次")).toBeTruthy();
    const table = screen.getByRole("table", { name: "运行历史" });
    const rows = within(table).getAllByRole("row");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const headRow = rows[0];
    if (headRow === undefined) throw new Error("缺少表头行");
    expect(within(headRow).getAllByRole("columnheader")).toHaveLength(5);
    expect(within(headRow).queryAllByRole("cell")).toHaveLength(0);
    const headers = within(headRow).getAllByRole("columnheader");
    expect(headers.map((el) => el.textContent)).toEqual([
      "计划时间",
      "触发",
      "结果",
      "用时",
      "会话",
    ]);
    for (const row of rows) {
      expect(row.children).toHaveLength(headers.length);
    }
    fireEvent.click(screen.getByRole("button", { name: "打开会话 →" }));
    expect(open).toHaveBeenCalledWith("s1");
    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "立即运行" }));
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(client.runSchedule).toHaveBeenCalledWith({ id: "daily" });
  });

  it("历史指向已删除会话时留在定时任务页并提示「这次运行的会话已删除」", async () => {
    const open = vi.fn(async () => false);
    const client = api();
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={open}
      />,
    );
    await openTask();
    fireEvent.click(screen.getByRole("tab", { name: "历史" }));
    fireEvent.click(await screen.findByRole("button", { name: "打开会话 →" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "这次运行的会话已删除");
    expect(screen.getByRole("region", { name: "定时任务" })).toBeTruthy();
  });

  it("手机只读：新建、编辑、删除、启停禁用并提示，立即运行仍可用", async () => {
    const client = api();
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        readOnly
        onOpenSession={vi.fn()}
      />,
    );
    await screen.findByRole("group", { name: "启用" });
    expect(screen.queryByRole("heading", { name: "定时任务" })).toBeNull();
    expect(screen.queryByText(/只在 Nocturne 打开时运行/)).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("请在电脑上操作");
    const create = screen.getByRole("button", { name: "新建任务" });
    expect(create).toHaveProperty("disabled", true);
    expect(create.getAttribute("title")).toBe("请在电脑上操作");
    for (const toggle of screen.getAllByRole("switch")) {
      expect(toggle).toHaveProperty("disabled", true);
      expect(toggle.getAttribute("title")).toBe("请在电脑上操作");
    }
    await openTask();
    expect(screen.getByRole("note").textContent).toContain("请在电脑上操作");
    expect(screen.getByRole("switch")).toHaveProperty("disabled", true);
    expect(screen.getByRole("switch").getAttribute("title")).toBe("请在电脑上操作");
    expect(screen.getByRole("button", { name: "保存" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "删除任务" })).toHaveProperty("disabled", true);
    expect(screen.getByLabelText("指令")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "立即运行" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "立即运行" }));
    await vi.waitFor(() => expect(client.runSchedule).toHaveBeenCalledWith({ id: "daily" }));
  });

  it("列表每行有状态点、名称、计划 · 下次 · 工作区、上次结果和开关", async () => {
    const running = task({ id: "ci", name: "CI 巡检", running: true, workspace: null });
    const manual = task({
      id: "clean",
      name: "清理临时文件",
      enabled: false,
      schedule: { type: "manual" },
      workspace: null,
      nextRunAt: undefined,
    });
    render(
      <SchedulePage
        api={api({
          listSchedules: vi.fn(async () => ({
            tasks: [task(), running, paused, manual],
            scheduler: { running: true },
            warnings: [],
          })),
        })}
        workspaces={[
          { path: null, label: "普通对话" },
          { path: "Z:\\nocturne", label: "nocturne" },
        ]}
        onOpenSession={vi.fn()}
      />,
    );
    const on = await screen.findByRole("group", { name: "启用" });
    const off = screen.getByRole("group", { name: "已暂停" });
    expect(on.querySelector(".sched-ghead")?.textContent).toBe("启用");
    expect(off.querySelector(".sched-ghead")?.textContent).toBe("已暂停");
    const row = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
    expect(
      within(on)
        .getAllByRole("button")
        .map((el) => el.querySelector(".sched-name")?.textContent),
    ).toEqual(["每日提交汇总", "CI 巡检"]);
    expect(
      within(off)
        .getAllByRole("button")
        .map((el) => el.querySelector(".sched-name")?.textContent),
    ).toEqual(["依赖更新检查", "清理临时文件"]);

    const daily = row("每日提交汇总");
    expect(daily.querySelector(".dot")?.className).toBe("dot ok");
    expect(daily.querySelector(".sched-sub")?.textContent).toBe(
      `工作日 09:00 · 下次 ${formatScheduleWhen("2026-10-27T01:00:00.000Z")} · nocturne`,
    );
    expect(daily.querySelector(".sched-meta")?.textContent).toBe("完成");

    const ci = row("CI 巡检");
    expect(ci.querySelector(".dot")?.className).toBe("dot run");
    expect(ci.querySelector(".sched-meta")?.textContent).toBe("运行中");
    expect(ci.querySelector(".sched-sub")?.textContent).toMatch(/ · 普通对话$/);

    const deps = row("依赖更新检查");
    expect(deps.querySelector(".dot")?.className).toBe("dot hollow");
    expect(deps.querySelector(".sched-sub")?.textContent).toBe("每周一 10:00 · nocturne");
    expect(deps.querySelector(".sched-meta")?.textContent).toBe("已暂停");

    const clean = row("清理临时文件");
    expect(clean.querySelector(".sched-sub")?.textContent).toBe(
      "只在点「立即运行」时运行 · 普通对话",
    );
    expect(clean.querySelector(".sched-meta")?.textContent).toBe("手动");

    expect(screen.getByRole("switch", { name: "每日提交汇总" }).getAttribute("aria-checked")).toBe(
      "true",
    );
    expect(screen.getByRole("switch", { name: "依赖更新检查" }).getAttribute("aria-checked")).toBe(
      "false",
    );
  });

  it("点行上的开关只启停，不进入详情；空格切换开关，Enter 交给按钮进入详情", async () => {
    const client = api({
      saveSchedule: vi.fn(async (input) =>
        task({ id: input.id ?? "daily", name: input.name, enabled: input.enabled ?? true }),
      ),
    });
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={vi.fn()}
      />,
    );
    const toggle = await screen.findByRole("switch", { name: "每日提交汇总" });
    fireEvent.click(toggle);
    await vi.waitFor(() => {
      expect(client.saveSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ id: "daily", name: "每日提交汇总", enabled: false }),
      );
    });
    expect(screen.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "返回" })).toBeNull();
    expect(screen.queryByDisplayValue("每日提交汇总")).toBeNull();

    const row = screen.getByRole("button", { name: /依赖更新检查/ });
    expect(row.tagName).toBe("BUTTON");
    expect(fireEvent.keyDown(row, { key: " " })).toBe(false);
    await vi.waitFor(() => {
      expect(client.saveSchedule).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: "deps", enabled: true }),
      );
    });
    expect(screen.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    const calls = vi.mocked(client.saveSchedule).mock.calls.length;
    expect(fireEvent.keyDown(row, { key: "Enter" })).toBe(true);
    expect(client.saveSchedule).toHaveBeenCalledTimes(calls);
  });

  it("点行进入详情；返回按钮和 Esc 回到列表并恢复滚动位置；下拉打开时 Esc 只关下拉", async () => {
    const { container } = render(
      <SchedulePage
        api={api()}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={vi.fn()}
      />,
    );
    await screen.findByRole("group", { name: "启用" });
    const scroller = container.querySelector(".sched-scroll");
    if (!(scroller instanceof HTMLElement)) throw new Error("缺少滚动容器");
    Object.defineProperty(scroller, "scrollTop", { value: 240, writable: true });

    await openTask();
    expect(screen.queryByRole("group", { name: "启用" })).toBeNull();
    expect(screen.getByRole("heading", { name: "每日提交汇总" })).toBeTruthy();
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(screen.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "启用" })).toBeTruthy();
    expect(scroller.scrollTop).toBe(240);

    await openTask();
    fireEvent.click(screen.getByRole("combobox", { name: "权限" }));
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "权限" }), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByDisplayValue("每日提交汇总")).toBeTruthy();

    scroller.scrollTop = 0;
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(screen.queryByDisplayValue("每日提交汇总")).toBeNull();
    expect(scroller.scrollTop).toBe(240);
  });

  it("从别处跳到某个任务（target）时直接打开它的详情", async () => {
    render(
      <SchedulePage
        api={api()}
        workspaces={[{ path: null, label: "普通对话" }]}
        target={{ id: "deps" }}
        onOpenSession={vi.fn()}
      />,
    );
    expect(await screen.findByDisplayValue("依赖更新检查")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "依赖更新检查" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "返回" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "启用" })).toBeNull();
  });

  it("新建：没有运行状态和设置/历史切换，保存后进入该任务详情，取消回到列表", async () => {
    const created = task({ id: "weekly-report", name: "周报", prompt: "写周报" });
    let withCreated = false;
    const client = api({
      listSchedules: vi.fn(async () => ({
        ...list(),
        tasks: withCreated ? [...list().tasks, created] : list().tasks,
      })),
      saveSchedule: vi.fn(async () => {
        withCreated = true;
        return created;
      }),
    });
    render(
      <SchedulePage
        api={client}
        workspaces={[{ path: null, label: "普通对话" }]}
        onOpenSession={vi.fn()}
      />,
    );
    await screen.findByRole("group", { name: "启用" });

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    expect(screen.getByRole("heading", { name: "新任务" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "运行状态" })).toBeNull();
    expect(screen.queryByRole("tab", { name: "历史" })).toBeNull();
    expect(screen.queryByRole("button", { name: "删除任务" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("heading", { name: "定时任务" })).toBeTruthy();
    expect(client.saveSchedule).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "周报" } });
    fireEvent.change(screen.getByLabelText("指令"), { target: { value: "写周报" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await vi.waitFor(() => {
      expect(client.saveSchedule).toHaveBeenCalledWith(
        expect.objectContaining({ name: "周报", prompt: "写周报" }),
      );
    });
    expect(vi.mocked(client.saveSchedule).mock.calls[0]?.[0]).not.toHaveProperty("id");
    expect(await screen.findByRole("heading", { name: "周报" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "运行状态" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "设置" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "启用" })).toBeTruthy();
    await vi.waitFor(() => {
      expect(client.listSchedules).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("region", { name: "定时任务" }).getAttribute("aria-busy")).toBe(
        "false",
      );
    });
    expect(screen.getByRole("heading", { name: "周报" })).toBeTruthy();
  });

  it("没有任务时只剩标题和新建按钮，不写说明文字", async () => {
    const client = api({
      listSchedules: vi.fn(async () => ({
        tasks: [],
        scheduler: { running: true },
        warnings: [],
      })),
    });
    render(<SchedulePage api={client} workspaces={[]} onOpenSession={vi.fn()} />);
    const page = screen.getByRole("region", { name: "定时任务" });
    await vi.waitFor(() => {
      expect(page.getAttribute("aria-busy")).toBe("false");
    });
    expect(page.textContent.replace(/\s+/g, "")).toBe("定时任务新建任务");
    expect(screen.queryByText("还没有定时任务。")).toBeNull();
    expect(screen.queryByText("正在读取…")).toBeNull();
  });

  it("列表读取中时留白，不写「正在读取…」", () => {
    const client = api({ listSchedules: vi.fn(() => new Promise<never>(() => undefined)) });
    render(<SchedulePage api={client} workspaces={[]} onOpenSession={vi.fn()} />);
    const page = screen.getByRole("region", { name: "定时任务" });
    expect(page.getAttribute("aria-busy")).toBe("true");
    expect(page.textContent.replace(/\s+/g, "")).toBe("定时任务新建任务");
    expect(screen.queryByText("正在读取…")).toBeNull();
    expect(screen.queryByText("还没有定时任务。")).toBeNull();
  });

  it("历史读取中和为空时都留白", async () => {
    let finish: (rows: []) => void = () => undefined;
    const client = api({
      scheduleHistory: vi.fn(
        () =>
          new Promise<[]>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const { container } = render(
      <SchedulePage api={client} workspaces={[]} onOpenSession={vi.fn()} />,
    );
    await openTask();
    fireEvent.click(screen.getByRole("tab", { name: "历史" }));
    await vi.waitFor(() => {
      expect(client.scheduleHistory).toHaveBeenCalledWith({ id: "daily" });
    });
    const panel = () => container.querySelector(".sched-history");
    expect(screen.queryByText("正在读取历史…")).toBeNull();
    expect(panel()?.textContent).toBe("");
    await act(async () => {
      finish([]);
      await Promise.resolve();
    });
    expect(screen.queryByText("还没有运行记录。")).toBeNull();
    expect(screen.queryByRole("table", { name: "运行历史" })).toBeNull();
    expect(panel()?.textContent).toBe("");
  });

  it("调度器没开时说明原因", async () => {
    render(
      <SchedulePage
        api={api({
          listSchedules: vi.fn(async () => ({
            tasks: [],
            scheduler: { running: false, reason: "disabled" as const },
            warnings: [],
          })),
        })}
        workspaces={[]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(await screen.findByText(/定时任务只在桌面端打开时运行/)).toBeTruthy();
  });
});
