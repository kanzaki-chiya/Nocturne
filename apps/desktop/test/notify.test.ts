import type { NotifyAssistant } from "../src/notify";
/**
 * 通知判定（src/notify.ts）：三类事件 × 在看/没在看 × 开关组合，完成阈值边界
 * （等于阈值提醒、少 1 秒不提醒），中断与重放不提醒，子代理请求按父会话，
 * 正文格式（用时、单题/多题、subject 截断）与标题回退链。
 */
import { describe, expect, it } from "vitest";
import {
  replaySessionView,
  type DurableEvent,
  type MessageUserPayload,
  type PermissionSubject,
  type QuestionItem,
  type RuntimeEvent,
} from "@nocturne/core/protocol";

import {
  decideNotification,
  decideEnsembleMemberNotification,
  decideSubagentPermissionNotification,
  ellipsize,
  formatDuration,
  NOTIFY_DEFAULTS,
  notifyPrefsFrom,
  permissionOperation,
  sessionMarkFor,
  sessionTitle,
  thresholdLabel,
  type NotifyInput,
  type NotifyPrefs,
  type EnsemblePermissionNotifyInput,
} from "../src/notify";
import type { SettingItem } from "../src/rpc-types";

const TURN_START = Date.parse("2026-10-12T10:00:00.000Z");

/** 造一条事件：默认是实时、非在看、有标题的会话 */
function input(overrides: Partial<NotifyInput> & { event: RuntimeEvent }): NotifyInput {
  return {
    prefs: NOTIFY_DEFAULTS,
    live: true,
    watching: false,
    session: { title: "桌面端提问卡片改版" },
    turnStartedAt: TURN_START,
    ...overrides,
  };
}

function permission(
  subjects: PermissionSubject[] = [{ kind: "shell", target: "git push origin main" }],
): RuntimeEvent {
  return {
    type: "permission.requested",
    sessionId: "s1",
    seq: 7,
    time: "2026-10-12T10:00:05.000Z",
    payload: {
      requestId: "req-1",
      callId: "call-1",
      subjects,
      reason: "按权限规则需要确认",
      options: ["allow_once", "deny"],
    },
  };
}

function question(questions: QuestionItem[]): RuntimeEvent {
  return {
    type: "question.requested",
    sessionId: "s1",
    runId: "run-1",
    eseq: 1,
    afterSeq: 7,
    time: "2026-10-12T10:00:05.000Z",
    payload: { requestId: "q-1", callId: "call-2", questions },
  };
}

function completed(payload: {
  reason: "done" | "error" | "max_steps" | "aborted" | "truncated" | "refused";
  steps?: number;
  seconds: number;
  error?: { code: string; message: string };
  recovered?: boolean;
}): RuntimeEvent {
  return {
    type: "turn.completed",
    sessionId: "s1",
    seq: 9,
    time: new Date(TURN_START + payload.seconds * 1000).toISOString(),
    payload: {
      reason: payload.reason,
      steps: payload.steps ?? 54,
      usage: { inputTokens: 1, outputTokens: 1 },
      ...(payload.error !== undefined ? { error: payload.error } : {}),
      ...(payload.recovered !== undefined ? { recovered: payload.recovered } : {}),
    },
  };
}

const OFF: NotifyPrefs = {
  ...NOTIFY_DEFAULTS,
  enabled: false,
};

describe("decideNotification · 需要确认", () => {
  it("权限请求：没在看就提醒，正文是「需要确认：操作 subject」", () => {
    const decision = decideNotification(input({ event: permission() }));
    expect(decision).toEqual({
      kind: "attention",
      title: "桌面端提问卡片改版",
      body: "需要确认：执行命令 git push origin main",
    });
  });

  it("订阅补发的 question.requested 快照（eseq === 0）不重复提醒", () => {
    const snapshot: RuntimeEvent = {
      type: "question.requested",
      sessionId: "s1",
      runId: "run-1",
      eseq: 0,
      afterSeq: 7,
      time: "2026-10-12T10:00:05.000Z",
      payload: { requestId: "q-1", callId: "call-2", questions: [{ question: "继续吗？" }] },
    };
    expect(decideNotification(input({ event: snapshot, live: true }))).toBeNull();
    expect(
      decideNotification(input({ event: question([{ question: "继续吗？" }]), live: true })),
    ).toEqual({
      kind: "attention",
      title: "桌面端提问卡片改版",
      body: "需要你回答：继续吗？",
    });
  });

  it.each([
    ["read", "读取文件"],
    ["edit", "修改文件"],
    ["network", "访问网络"],
    ["mcp", "调用 MCP 工具"],
    ["subagent", "启动子代理"],
    ["schedule", "定时任务"],
  ] as const)("subject kind %s 用权限卡片同款操作文字 %s", (kind, label) => {
    const decision = decideNotification(
      input({ event: permission([{ kind, target: "C:/tmp/a.txt" }]) }),
    );
    expect(decision?.body).toBe(`需要确认：${label} C:/tmp/a.txt`);
  });

  it("schedule 通知用 target，不用多行 detail", () => {
    const detail = ["新建定时任务", "名称：巡检", "指令：", "第一行", "第二行"].join("\n");
    const body = decideNotification(
      input({
        event: permission([{ kind: "schedule", target: "create:巡检", detail }]),
      }),
    )?.body;
    expect(body).toBe("需要确认：定时任务 create:巡检");
    expect(body).not.toContain("指令");
  });

  it("没有 subject 时只写操作文字；target 过长截断", () => {
    expect(decideNotification(input({ event: permission([]) }))?.body).toBe("需要确认：操作");
    const long = "x".repeat(200);
    const body = decideNotification(
      input({ event: permission([{ kind: "shell", target: long }]) }),
    )?.body;
    expect(body).toBe(`需要确认：执行命令 ${"x".repeat(99)}…`);
    expect(body?.length).toBe("需要确认：执行命令 ".length + 100);
  });

  it("提问：单题写「需要你回答：题目」，多题写「需要你回答 N 个问题：第一题」", () => {
    const one = question([{ question: "要不要覆盖现有配置？" }]);
    expect(decideNotification(input({ event: one }))?.body).toBe(
      "需要你回答：要不要覆盖现有配置？",
    );
    const three = question([
      { question: "这次改动要覆盖哪些包？" },
      { question: "第二题" },
      { question: "第三题" },
    ]);
    expect(decideNotification(input({ event: three }))?.body).toBe(
      "需要你回答 3 个问题：这次改动要覆盖哪些包？",
    );
  });

  it("在看、总开关关闭、attention 未勾选都不提醒", () => {
    expect(decideNotification(input({ event: permission(), watching: true }))).toBeNull();
    expect(decideNotification(input({ event: permission(), prefs: OFF }))).toBeNull();
    expect(
      decideNotification(
        input({ event: permission(), prefs: { ...NOTIFY_DEFAULTS, attention: false } }),
      ),
    ).toBeNull();
    expect(
      decideNotification(input({ event: question([{ question: "Q" }]), watching: true })),
    ).toBeNull();
  });
});

describe("decideNotification · 出错与完成", () => {
  it("出错：不看用时、不看阈值，正文带用时与错误摘要", () => {
    const event = completed({
      reason: "error",
      seconds: 26 * 60,
      error: { code: "stream_aborted", message: "服务商响应流中途断开，已重试 4 次仍失败" },
    });
    expect(decideNotification(input({ event }))).toEqual({
      kind: "error",
      title: "桌面端提问卡片改版",
      body: "出错停止，用时 26 分钟：服务商响应流中途断开，已重试 4 次仍失败",
    });
    // 用时未知（没记到 turn.started）时省略用时，不猜
    expect(decideNotification(input({ event, turnStartedAt: undefined }))?.body).toBe(
      "出错停止：服务商响应流中途断开，已重试 4 次仍失败",
    );
    // 没有 message 时退回错误码
    const bare = completed({ reason: "error", seconds: 10, error: { code: "boom", message: "" } });
    expect(decideNotification(input({ event: bare }))?.body).toBe("出错停止，用时 10 秒：boom");
  });

  it("完成：用时到阈值才提醒，正文是「已完成，用时 X，N 步」", () => {
    const event = completed({ reason: "done", seconds: 6 * 60, steps: 54 });
    expect(decideNotification(input({ event }))?.body).toBe("已完成，用时 6 分钟，54 步");
  });

  it("阈值边界：等于阈值提醒，少 1 秒不提醒", () => {
    const exactly = completed({ reason: "done", seconds: 60 });
    expect(decideNotification(input({ event: exactly }))?.body).toBe("已完成，用时 1 分钟，54 步");
    const justUnder = completed({ reason: "done", seconds: 59 });
    expect(decideNotification(input({ event: justUnder }))).toBeNull();
    const custom = { ...NOTIFY_DEFAULTS, doneAfterSeconds: 300 };
    expect(
      decideNotification(
        input({ event: completed({ reason: "done", seconds: 299 }), prefs: custom }),
      ),
    ).toBeNull();
    expect(
      decideNotification(
        input({ event: completed({ reason: "done", seconds: 300 }), prefs: custom }),
      ),
    ).not.toBeNull();
  });

  it.each(["max_steps", "truncated", "refused"] as const)(
    "%s 属于非中断结束，按完成处理",
    (reason) => {
      const event = completed({ reason, seconds: 90 });
      expect(decideNotification(input({ event }))?.kind).toBe("done");
    },
  );

  it("用户中断（aborted）永不提醒，即使开着也不看阈值", () => {
    const event = completed({ reason: "aborted", seconds: 3600 });
    expect(decideNotification(input({ event }))).toBeNull();
  });

  it("恢复补写的 turn.completed 不提醒", () => {
    const event = completed({ reason: "error", seconds: 600, recovered: true });
    expect(decideNotification(input({ event }))).toBeNull();
  });

  it("重放事件不提醒（live: false）", () => {
    expect(
      decideNotification(
        input({ event: completed({ reason: "done", seconds: 600 }), live: false }),
      ),
    ).toBeNull();
    expect(decideNotification(input({ event: permission(), live: false }))).toBeNull();
    expect(
      decideNotification(input({ event: question([{ question: "Q" }]), live: false })),
    ).toBeNull();
  });

  it("在看时不提醒；error / done 未勾选各自静默", () => {
    const event = completed({ reason: "done", seconds: 600 });
    expect(decideNotification(input({ event, watching: true }))).toBeNull();
    expect(
      decideNotification(input({ event, prefs: { ...NOTIFY_DEFAULTS, done: false } })),
    ).toBeNull();
    const error = completed({ reason: "error", seconds: 600, error: { code: "x", message: "y" } });
    expect(
      decideNotification(input({ event: error, prefs: { ...NOTIFY_DEFAULTS, error: false } })),
    ).toBeNull();
  });

  it("用时未知时不按阈值猜完成提醒", () => {
    const event = completed({ reason: "done", seconds: 600 });
    expect(decideNotification(input({ event, turnStartedAt: undefined }))).toBeNull();
  });

  it("与通知无关的事件不提醒", () => {
    const started: RuntimeEvent = {
      type: "turn.started",
      sessionId: "s1",
      seq: 6,
      time: "2026-10-12T10:00:00.000Z",
      payload: { turnIndex: 1 },
    };
    expect(decideNotification(input({ event: started }))).toBeNull();
  });
});

describe("sessionMarkFor · 侧栏留痕", () => {
  it("出错与完成留痕，中断、恢复补写与非 turn.completed 事件不留", () => {
    expect(sessionMarkFor(completed({ reason: "error", seconds: 10 }))).toBe("error");
    expect(sessionMarkFor(completed({ reason: "done", seconds: 10 }))).toBe("done");
    expect(sessionMarkFor(completed({ reason: "max_steps", seconds: 10 }))).toBe("done");
    expect(sessionMarkFor(completed({ reason: "aborted", seconds: 10 }))).toBeNull();
    expect(sessionMarkFor(completed({ reason: "error", seconds: 10, recovered: true }))).toBeNull();
    expect(sessionMarkFor(permission())).toBeNull();
  });
});

describe("会话标题与正文格式", () => {
  it("标题回退链：会话标题 → 首条用户消息第一行 → Nocturne", () => {
    expect(sessionTitle({ title: "生成的标题", firstText: "首条消息" })).toBe("生成的标题");
    expect(sessionTitle({ firstText: "首条消息\n第二行" })).toBe("首条消息");
    expect(sessionTitle({ title: "   ", firstText: "  " })).toBe("Nocturne");
    expect(sessionTitle({})).toBe("Nocturne");
  });

  it("用时格式：秒 / 取整分钟 / 小时加分钟", () => {
    expect(formatDuration(0)).toBe("0 秒");
    expect(formatDuration(45_000)).toBe("45 秒");
    expect(formatDuration(59_999)).toBe("59 秒");
    expect(formatDuration(60_000)).toBe("1 分钟");
    expect(formatDuration(26 * 60_000 + 59_000)).toBe("26 分钟");
    expect(formatDuration(59 * 60_000)).toBe("59 分钟");
    expect(formatDuration(60 * 60_000)).toBe("1 小时");
    expect(formatDuration(65 * 60_000)).toBe("1 小时 5 分钟");
    expect(formatDuration(120 * 60_000)).toBe("2 小时");
  });

  it("截断与操作文字：一次只做一件事", () => {
    expect(ellipsize("短", 10)).toBe("短");
    expect(ellipsize("abcdefghij", 10)).toBe("abcdefghij");
    expect(ellipsize("abcdefghijk", 10)).toBe("abcdefghi…");
    expect(permissionOperation("shell")).toBe("执行命令");
    expect(permissionOperation(undefined)).toBe("操作");
    expect(permissionOperation(undefined, "task")).toBe("task");
  });

  it("阈值档位名：命中档位用档位名，其余写「N 秒」", () => {
    expect(thresholdLabel(60)).toBe("1 分钟");
    expect(thresholdLabel(600)).toBe("10 分钟");
    expect(thresholdLabel(45)).toBe("45 秒");
  });
});

describe("notifyPrefsFrom", () => {
  const item = (key: SettingItem["key"], effective: string): SettingItem => ({
    key,
    effective,
    source: "settings",
    saved: effective,
    overridden: false,
  });

  it("读生效值；缺条目按 Core 缺省", () => {
    expect(notifyPrefsFrom([])).toEqual(NOTIFY_DEFAULTS);
    const prefs = notifyPrefsFrom([
      item("notifications.enabled", "false"),
      item("notifications.events.attention", "false"),
      item("notifications.events.error", "true"),
      item("notifications.events.done", "false"),
      item("notifications.doneAfterSeconds", "180"),
      item("notifications.sound", "false"),
    ]);
    expect(prefs).toEqual({
      enabled: false,
      attention: false,
      error: true,
      done: false,
      doneAfterSeconds: 180,
      sound: false,
    });
  });

  it("阈值不是合法数字时回到缺省 60", () => {
    const prefs = notifyPrefsFrom([item("notifications.doneAfterSeconds", "abc")]);
    expect(prefs.doneAfterSeconds).toBe(60);
  });
});

/** 成员的权限请求（指挥会话上的临时事件 ensemble.member_updated） */
function memberPending(
  name: string,
  pending: { requestId: string; kind?: PermissionSubject["kind"]; target?: string }[],
  eseq = 1,
): RuntimeEvent {
  return {
    type: "ensemble.member_updated",
    sessionId: "s1",
    runId: "run-1",
    eseq,
    afterSeq: 7,
    time: "2026-10-12T10:00:05.000Z",
    payload: {
      name,
      status: "working",
      pendingPermissions: pending.map((item) => ({
        requestId: item.requestId,
        callId: `call-${item.requestId}`,
        reason: "",
        subjects: [{ kind: item.kind ?? "shell", target: item.target ?? "pnpm test" }],
        options: [],
      })),
    },
  };
}

function ensembleInput(
  overrides: Partial<EnsemblePermissionNotifyInput> & { event: RuntimeEvent },
): EnsemblePermissionNotifyInput {
  return {
    prefs: NOTIFY_DEFAULTS,
    live: true,
    watching: false,
    session: { title: "登录页改造" },
    seenRequestIds: new Set<string>(),
    ...overrides,
  };
}

describe("decideEnsembleMemberNotification · 成员权限", () => {
  it("订阅起始快照只登记不提醒；同一 requestId 的实时刷新也不补报", () => {
    const seenRequestIds = new Set<string>();
    // 订阅时服务端立即推的活动快照（eseq 0 / live false）：绝不提醒
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: memberPending("alpha", [{ requestId: "r1" }], 0),
          live: false,
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect([...seenRequestIds]).toEqual(["r1"]);
    // 回放的事件同样只登记（含之前没登记过的 r2）
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: memberPending("alpha", [{ requestId: "r1" }, { requestId: "r2" }], 1),
          live: false,
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect([...seenRequestIds].sort()).toEqual(["r1", "r2"]);
    // 已经登记的请求随实时状态刷新再次出现：不提醒
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: memberPending("alpha", [{ requestId: "r1" }, { requestId: "r2" }], 2),
          seenRequestIds,
        }),
      ),
    ).toBeNull();
  });

  it("实时出现新请求：标题用指挥会话，正文与 permission.requested 同款", () => {
    const seenRequestIds = new Set<string>();
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: memberPending("alpha", [{ requestId: "r1", kind: "edit", target: "src/app.ts" }]),
          seenRequestIds,
        }),
      ),
    ).toEqual({
      kind: "attention",
      title: "登录页改造",
      body: "需要确认：修改文件 src/app.ts",
      memberName: "alpha",
      requestId: "r1",
    });
    expect([...seenRequestIds]).toEqual(["r1"]);
    // 没有 subject 时与权限卡片同款，只写操作文字
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: {
            type: "ensemble.member_updated",
            sessionId: "s1",
            runId: "run-1",
            eseq: 2,
            afterSeq: 7,
            time: "2026-10-12T10:00:06.000Z",
            payload: {
              name: "alpha",
              status: "working",
              pendingPermissions: [
                { requestId: "r2", callId: "c-2", reason: "ask", subjects: [], options: [] },
              ],
            },
          },
          seenRequestIds,
        }),
      )?.body,
    ).toBe("需要确认：操作");
  });

  it("在看或 attention 关闭时不提醒但记为见过；下一个新请求照常提醒", () => {
    const seenRequestIds = new Set<string>();
    const first = memberPending("beta", [{ requestId: "r1" }]);
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({ event: first, watching: true, seenRequestIds }),
      ),
    ).toBeNull();
    expect([...seenRequestIds]).toEqual(["r1"]);
    // 同一请求的状态刷新不会补提醒
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({ event: memberPending("beta", [{ requestId: "r1" }], 2), seenRequestIds }),
      ),
    ).toBeNull();
    // 第二个新请求到达：正常提醒
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: memberPending("beta", [{ requestId: "r1" }, { requestId: "r2" }], 3),
          seenRequestIds,
        }),
      )?.requestId,
    ).toBe("r2");
    // attention 未勾选：不提醒，但照样记录
    const off = new Set<string>();
    expect(
      decideEnsembleMemberNotification(
        ensembleInput({
          event: first,
          prefs: { ...NOTIFY_DEFAULTS, attention: false },
          seenRequestIds: off,
        }),
      ),
    ).toBeNull();
    expect([...off]).toEqual(["r1"]);
  });

  it("ensemble.ended 清空已见集合；非成员事件不提醒", () => {
    const seenRequestIds = new Set<string>(["r1"]);
    const ended: RuntimeEvent = {
      type: "ensemble.ended",
      sessionId: "s1",
      seq: 8,
      time: "2026-10-12T10:00:07.000Z",
      payload: { reason: "user" },
    };
    expect(
      decideEnsembleMemberNotification(ensembleInput({ event: ended, seenRequestIds })),
    ).toBeNull();
    expect(seenRequestIds.size).toBe(0);
    expect(
      decideEnsembleMemberNotification(ensembleInput({ event: permission(), seenRequestIds })),
    ).toBeNull();
  });
});

describe("decideSubagentPermissionNotification（子代理转发权限提醒）", () => {
  const subagentPermissionsEvent = (
    items: { requestId: string; kind?: PermissionSubject["kind"]; target?: string }[],
    eseq = 1,
  ): RuntimeEvent => ({
    type: "subagent.permissions",
    sessionId: "s1",
    runId: "run-1",
    eseq,
    afterSeq: 5,
    time: "2026-10-12T10:00:05.000Z",
    payload: {
      pending: items.map((item, idx) => ({
        requestId: item.requestId,
        callId: `c-${item.requestId}`,
        toolName: "shell",
        childSessionId: "child-1",
        parentCallId: "task-1",
        profile: "explore",
        taskSummary: "检查依赖",
        afterSeq: 5,
        order: idx + 1,
        reason: "ask",
        subjects: [{ kind: item.kind ?? "shell", target: item.target ?? "pnpm test" }],
        options: ["allow_once", "allow_session", "deny"],
      })),
    },
  });

  const subagentInput = (
    overrides: Partial<EnsemblePermissionNotifyInput> & { event: RuntimeEvent },
  ): EnsemblePermissionNotifyInput => ({
    prefs: { ...NOTIFY_DEFAULTS },
    live: true,
    watching: false,
    session: { title: "登录页改造", firstText: "改一下登录页" },
    seenRequestIds: new Set<string>(),
    ...overrides,
  });

  it("eseq=0 订阅补发与 live=false 回放只记 seenRequestIds 不提醒，后续新请求才提醒", () => {
    const seenRequestIds = new Set<string>();
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "r1" }], 0),
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "r2" }], 1),
          live: false,
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect([...seenRequestIds].sort()).toEqual(["r1", "r2"]);
    // 同 requestId 刷新不重复提醒
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "r1" }], 2),
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    // 结算清空后再次出现新 requestId：失焦正常提醒
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([], 3),
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent(
            [{ requestId: "r3", kind: "edit", target: "src/a.ts" }],
            4,
          ),
          seenRequestIds,
        }),
      ),
    ).toEqual({
      kind: "attention",
      title: "登录页改造",
      body: "需要确认：修改文件 src/a.ts",
      childSessionId: "child-1",
      requestId: "r3",
    });
  });

  it("在看或关闭 attention 时不提醒但登记 seenRequestIds", () => {
    const seenRequestIds = new Set<string>();
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "r1" }], 1),
          watching: true,
          seenRequestIds,
        }),
      ),
    ).toBeNull();
    expect([...seenRequestIds]).toEqual(["r1"]);
    const off = new Set<string>();
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "r2" }], 1),
          prefs: { ...NOTIFY_DEFAULTS, attention: false },
          seenRequestIds: off,
        }),
      ),
    ).toBeNull();
    expect([...off]).toEqual(["r2"]);
  });

  it("助理段的子代理请求标题用助理名称", () => {
    expect(
      decideSubagentPermissionNotification(
        subagentInput({
          event: subagentPermissionsEvent([{ requestId: "ra" }], 1),
          seenRequestIds: new Set<string>(),
          assistant: { name: "小夜" },
        }),
      )?.title,
    ).toBe("小夜");
  });
});

describe("decideNotification · 助理段（ADR-0147、ADR-0056 修订）", () => {
  const assistant = { name: "小夜" } as const;
  const notified: RuntimeEvent = {
    type: "assistant.notified",
    sessionId: "s1",
    seq: 12,
    time: "2026-10-12T10:00:30.000Z",
    payload: { title: "周报提醒", body: "今天下午把周报发给老板。" },
  };

  it("实时的 assistant.notified：标题和正文取事件里的", () => {
    expect(decideNotification(input({ event: notified, assistant }))).toEqual({
      kind: "assistant",
      title: "周报提醒",
      body: "今天下午把周报发给老板。",
    });
  });

  it("assistant.notified 只受总开关控制", () => {
    const allOff = { ...NOTIFY_DEFAULTS, attention: false, error: false, done: false };
    expect(decideNotification(input({ event: notified, assistant, prefs: allOff }))?.kind).toBe(
      "assistant",
    );
    expect(decideNotification(input({ event: notified, assistant, prefs: OFF }))).toBeNull();
  });

  it("assistant.notified 在看或回放时不提醒", () => {
    expect(decideNotification(input({ event: notified, assistant, watching: true }))).toBeNull();
    expect(decideNotification(input({ event: notified, assistant, live: false }))).toBeNull();
  });

  it("普通会话的 assistant.notified 不提醒", () => {
    expect(decideNotification(input({ event: notified }))).toBeNull();
  });

  it("权限请求与提问沿用原正文，标题用助理名称", () => {
    expect(decideNotification(input({ event: permission(), assistant }))).toEqual({
      kind: "attention",
      title: "小夜",
      body: "需要确认：执行命令 git push origin main",
    });
    expect(
      decideNotification(input({ event: question([{ question: "发吗？" }]), assistant }))?.title,
    ).toBe("小夜");
  });

  it("出错停止照常提醒，定时触发的轮次也提醒", () => {
    const event = completed({ reason: "error", seconds: 3, error: { code: "x", message: "boom" } });
    expect(
      decideNotification(input({ event, assistant: { ...assistant, turnOrigin: "schedule" } })),
    ).toEqual({ kind: "error", title: "小夜", body: "出错了：boom" });
  });

  it("用户发起的轮次完成沿用阈值规则；schedule 来源的轮次完成不提醒", () => {
    const event = completed({ reason: "done", seconds: 90 });
    expect(
      decideNotification(input({ event, assistant: { ...assistant, turnOrigin: "user" } })),
    ).toBeNull();
    expect(
      decideNotification(input({ event: completed({ reason: "done", seconds: 10 }), assistant })),
    ).toBeNull();
    expect(
      decideNotification(input({ event, assistant: { ...assistant, turnOrigin: "schedule" } })),
    ).toBeNull();
  });

  it("最后一条助理消息只有工具调用时，取前面有字的回复", () => {
    const withToolOnlyTail = {
      ...assistant,
      view: () => ({
        entries: [
          { kind: "assistant", turnId: "a", text: "**先说明**步骤", toolCalls: [] },
          { kind: "assistant", turnId: "a", text: "  ", toolCalls: [{ callId: "call-1" }] },
        ],
        assistantRecords: [],
      }),
    } as unknown as NotifyAssistant;
    expect(
      decideNotification(
        input({
          event: { ...completed({ reason: "done", seconds: 90 }), turnId: "a" },
          assistant: withToolOnlyTail,
        }),
      ),
    ).toEqual({ kind: "done", title: "小夜", body: "先说明步骤" });
  });

  it("本轮调用过 notify_user 时，有回复也不发完成通知", () => {
    const notifiedTurn = {
      ...assistant,
      view: () => ({
        entries: [
          {
            kind: "tool",
            turnId: "a",
            name: "notify_user",
            status: "ok",
            input: { title: "提醒", body: "该喝水了" },
          },
          { kind: "assistant", turnId: "a", text: "已经提醒你了", toolCalls: [] },
        ],
        assistantRecords: [],
      }),
    } as unknown as NotifyAssistant;
    expect(
      decideNotification(
        input({
          event: { ...completed({ reason: "done", seconds: 90 }), turnId: "a" },
          assistant: notifiedTurn,
        }),
      ),
    ).toBeNull();
  });
});
it.each([
  "短轮次",
  "定时",
  "重复提醒",
  "正在看目标",
  "正在看助理",
  "确认已处理",
  "提醒工具",
  "关闭完成",
  "关闭出错",
  "关闭确认",
  "多条",
  "正文为空",
  "等待确认",
  "目标失败",
  "通知工具未成功",
] as const)("助理回报 %s", (mode) => {
  const attention = mode === "确认已处理" || mode === "关闭确认" || mode === "等待确认";
  const error = mode === "关闭出错" || mode === "目标失败";
  const report = {
    kind: "user",
    turnId: "a",
    content: [{ type: "text", text: '<session-report title="分页">结果</session-report>' }],
    sessionReport: {
      kind: attention ? "permission" : "final",
      targetSessionId: "s1",
      status: attention ? "waiting_for_permission" : error ? "error" : "idle",
    },
  };
  const assistant = {
    name: "助理",
    turnOrigin: mode === "定时" ? "schedule" : "user",
    view: () => ({
      entries: [
        report,
        ...(mode === "多条"
          ? [{ ...report, sessionReport: { ...report.sessionReport, targetSessionId: "s2" } }]
          : []),
        ...(mode === "通知工具未成功"
          ? [{ kind: "tool", name: "notify_user", turnId: "a", status: "error" }]
          : []),
        {
          kind: "assistant",
          turnId: "a",
          text: mode === "正文为空" ? "" : "**修复** [分页](nocturne://session/s1)",
        },
      ],
      assistantRecords: mode === "提醒工具" ? [{ type: "assistant.notified", turnId: "a" }] : [],
    }),
    target: (id: string) => ({
      watching: mode === "正在看目标" || (mode === "多条" && id === "s1"),
      pending: mode !== "确认已处理",
    }),
  } as unknown as NotifyAssistant;
  const prefs = {
    ...NOTIFY_DEFAULTS,
    done: mode !== "关闭完成",
    attention: mode !== "关闭确认",
    error: mode !== "关闭出错",
  };
  const event = {
    ...completed({ reason: "done", seconds: mode === "短轮次" ? 1 : 90 }),
    sessionId: "a",
    turnId: "a",
  } as RuntimeEvent;
  const seen = new Map<string, Set<string>>();
  if (mode === "重复提醒") seen.set("s1", new Set(["done"]));
  const result = decideNotification(
    input({ event, assistant, prefs, watching: mode === "正在看助理", seen }),
  );
  if (["短轮次", "定时", "多条", "正文为空", "等待确认", "目标失败"].includes(mode))
    expect(result).toMatchObject({
      kind: attention ? "attention" : error ? "error" : "done",
      title: "助理",
      body: mode === "正文为空" ? "分页 已完成" : "修复 分页",
    });
  else expect(result).toBeFalsy();
});

it.each([
  ["done", "**修复** [分页](https://example.org)", "修复 分页"],
  ["done", "", null],
  ["truncated", "", "出错了：回复被截断"],
  ["refused", "", "出错了：模型拒绝回答"],
  ["max_steps", "", "出错了：步数用完"],
  ["max_steps", "做完第一步", "做完第一步"],
  ["error", "前文", "出错了：这一轮没有完成"],
] as const)("助理 %s 取最后一段有字的正文 %s", (reason, text, body) => {
  const assistant = {
    name: "小夜",
    turnOrigin: "user",
    view: () => ({
      entries: [
        { kind: "assistant", text, turnId: "a" },
        { kind: "assistant", text: "", turnId: "a" },
      ],
    }),
  } as unknown as NotifyAssistant;
  const event = { ...completed({ reason, seconds: 90 }), turnId: "a" } as RuntimeEvent;
  expect(decideNotification(input({ event, assistant }))).toEqual(
    body ? { kind: reason === "error" ? "error" : "done", title: "小夜", body } : null,
  );
});

describe("助理问完就结束的一轮", () => {
  const turn = (turnOrigin: "user" | "schedule", output: unknown = { asked: true }) =>
    ({
      name: "助理",
      turnOrigin,
      view: () => ({
        entries: [
          {
            kind: "tool",
            turnId: "a",
            name: "ask_user",
            status: "ok",
            input: {
              questions: [{ question: "先做哪个？", options: [{ label: "甲" }, { label: "乙" }] }],
            },
            result: { output },
          },
        ],
        assistantRecords: [],
      }),
    }) as unknown as NotifyAssistant;
  const event = (seconds: number) =>
    ({ ...completed({ reason: "done", seconds }), turnId: "a" }) as RuntimeEvent;

  it.each(["user", "schedule"] as const)("%s 轮次：正文是题目，不看用时", (origin) => {
    expect(decideNotification(input({ event: event(1), assistant: turn(origin) }))).toEqual({
      kind: "attention",
      title: "助理",
      body: "先做哪个？",
    });
  });

  it("用时很长也只按需要确认提醒，关掉就不提醒；在看时不提醒", () => {
    const assistant = turn("user");
    expect(decideNotification(input({ event: event(600), assistant }))?.kind).toBe("attention");
    const prefs = { ...NOTIFY_DEFAULTS, attention: false };
    expect(decideNotification(input({ event: event(600), assistant, prefs }))).toBeNull();
    expect(decideNotification(input({ event: event(600), assistant, watching: true }))).toBeNull();
  });

  it("以前回答过的提问不算", () => {
    const assistant = turn("user", { answers: [{ question: "先做哪个？", selected: ["甲"] }] });
    expect(decideNotification(input({ event: event(600), assistant }))).toBeNull();
  });
});

describe("助理轮次处理的回报都无需提醒时", () => {
  const base = { sessionId: "a", turnId: "t", time: new Date(TURN_START).toISOString() };
  const report = { dispatchId: "d", targetSessionId: "s1", kind: "final", status: "idle" } as const;
  function message(seq: number, fields: Partial<MessageUserPayload>): DurableEvent {
    return {
      ...base,
      type: "message.user",
      seq,
      payload: { messageId: String(seq), content: [], origin: "user", ...fields },
    };
  }

  function decide(
    events: DurableEvent[],
    {
      watchingTarget = false,
      ...overrides
    }: Pick<NotifyInput, "seen"> & { prefs?: NotifyPrefs; watchingTarget?: boolean } = {},
  ) {
    const view = replaySessionView([
      ...events,
      {
        ...base,
        seq: 4,
        type: "message.assistant",
        payload: {
          messageId: "a1",
          content: [{ type: "text", text: "已整理 **周报**" }],
          toolCalls: [],
          model: { provider: "fake", model: "fake-1" },
          finishReason: "stop",
        },
      },
    ]);
    return decideNotification(
      input({
        event: {
          ...completed({ reason: "done", seconds: 90 }),
          turnId: base.turnId,
          sessionId: base.sessionId,
        },
        assistant: {
          name: "小夜",
          turnOrigin: view.turnOrigins?.[base.turnId],
          view: () => view,
          target: () => ({ watching: watchingTarget, pending: false }),
        },
        ...overrides,
      }),
    );
  }

  const user = message(1, { content: [{ type: "text", text: "整理周报" }] });
  const inserted = message(2, { steer: true, sessionReport: report });
  const seen = new Map([["s1", new Set(["done"])]]);
  const done = { kind: "done", title: "小夜", body: "已整理 周报" };

  it("目标已提醒，用户长轮次仍发完成通知", () => {
    expect(decide([user, inserted], { seen })).toEqual(done);
  });
  it("正在看目标，用户长轮次仍发完成通知", () => {
    expect(decide([user, inserted], { watchingTarget: true })).toEqual(done);
  });
  it("关闭出错提醒不影响用户轮次的完成通知", () => {
    const failed = message(2, { steer: true, sessionReport: { ...report, status: "error" } });
    expect(decide([user, failed], { prefs: { ...NOTIFY_DEFAULTS, error: false } })).toEqual(done);
  });
  it("确认已处理，用户长轮次仍发完成通知", () => {
    const resolved = message(2, {
      steer: true,
      sessionReport: { ...report, kind: "permission", status: "waiting_for_permission" },
    });
    expect(decide([user, resolved])).toEqual(done);
  });
  it("用户轮次不到自定义阈值或关闭完成提醒时静默", () => {
    for (const prefs of [
      { ...NOTIFY_DEFAULTS, doneAfterSeconds: 91 },
      { ...NOTIFY_DEFAULTS, done: false },
    ]) {
      expect(decide([user, inserted], { seen, prefs })).toBeNull();
    }
  });
  it("回报发起的轮次即使继承 user 也静默", () => {
    expect(decide([message(1, { sessionReport: report })], { seen })).toBeNull();
  });
  it("定时轮次中途插入用户派发的回报仍静默", () => {
    const scheduled = message(1, {
      origin: "schedule",
      schedule: { taskId: "check", scheduledAt: base.time, trigger: "schedule", kind: "check" },
    });
    expect(decide([scheduled, inserted], { seen })).toBeNull();
  });
  it("后台命令或子代理结果发起的轮次不补发完成通知", () => {
    const shell = message(1, { backgroundShell: { callId: "c", taskId: "b", status: "exited" } });
    const child = message(1, { subagent: { callId: "c", childSessionId: "b", status: "ok" } });
    for (const first of [shell, child]) expect(decide([first, inserted], { seen })).toBeNull();
  });
  it("用户长轮次已调用 notify_user 时不再提醒", () => {
    const notified: DurableEvent = {
      ...base,
      type: "assistant.notified",
      seq: 3,
      payload: { title: "进度", body: "周报已整理" },
    };
    expect(decide([user, inserted, notified], { seen })).toBeNull();
  });
});
