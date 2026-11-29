import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionView } from "@nocturne/core/protocol";
import type { RpcClient, RpcSession } from "@nocturne/rpc/client";
import { createAttachmentImageSource } from "../src/attachment-images";
import { emptyOutgoing } from "../src/outgoing";
import { PhoneSessions } from "../src/web/sessions";
import { SessionScreen } from "../src/web/SessionScreen";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.innerHTML = "";
});

it("手机会话点发送后立即清空并显示本地消息，拒收后放回草稿", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  let release!: (error?: Error) => void;
  const submit = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        release = (error) => (error ? reject(error) : resolve("done"));
      }),
  );
  const session = new Proxy(
    { id: "s", submit },
    {
      get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        if (key === "then") return undefined;
        return () => Promise.resolve([]);
      },
    },
  ) as unknown as RpcSession;
  const runtime = new Proxy(
    {},
    {
      get: () => () => Promise.resolve([]),
    },
  );
  const client = {
    runtime,
    onEvent: () => () => undefined,
    onNotification: () => () => undefined,
  } as unknown as RpcClient;
  const sessions = new PhoneSessions(vi.fn());
  const entry = {
    session,
    client,
    workspace: "Z:/work",
    view: createSessionView(),
    warnings: [],
    dead: false,
    listeners: new Set<() => void>(),
    turnChanges: new Map(),
    changeDiffs: new Map(),
    pendingInputs: { items: [], paused: false },
    outgoing: emptyOutgoing(),
    busy: false,
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(
      <SessionScreen
        entry={entry}
        connected
        images={createAttachmentImageSource()}
        openUrl={() => undefined}
        onError={() => undefined}
        onChanged={() => undefined}
        sessions={sessions}
        onForked={() => undefined}
        plain
      />,
    );
  });
  const field = document.querySelector("textarea");
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("没有输入框");
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(field, "马上发出");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = document.querySelector('button[aria-label="发送"]');
  if (!(send instanceof HTMLButtonElement)) throw new Error("没有发送按钮");
  await act(async () => {
    send.click();
  });
  expect(field.value).toBe("");
  expect(host.textContent).toContain("马上发出");
  expect(entry.outgoing.items).toHaveLength(1);
  await act(async () => {
    release(new Error("图片损坏"));
    await Promise.resolve();
  });
  expect(entry.outgoing.items).toHaveLength(0);
  expect(field.value).toBe("马上发出");
  expect(host.textContent).toContain("图片损坏");
});

it("手机会话运行中提交 /compact 立即清空输入框，结算错误经错误通道显示", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const onErrorSpy = vi.fn();
  // /compact 的 Promise 挂到压缩实际结算：慢速轮里可能挂几十秒，
  // 输入框不能等它——本用例复现该回归（ADR-0123 §1 输入立即移走）。
  let settleCompact!: (error?: Error) => void;
  const compact = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        settleCompact = (error) => (error ? reject(error) : resolve());
      }),
  );
  const unsubscribe = () => undefined;
  const stateSnapshot = {
    meta: { createdAt: "2026-11-29T00:00:00Z" },
    config: {
      model: { provider: "demo", model: "demo-1" },
      permissionPreset: "read-only",
      reasoningEffort: "low",
    },
  };
  const session = new Proxy(
    {
      id: "s",
      compact,
      onEvent: () => unsubscribe,
      subscribe: () => unsubscribe,
      state: () => Promise.resolve(stateSnapshot),
      reasoningEffortInfo: () => Promise.resolve({ available: [] }),
      shellInfo: () => Promise.resolve({ available: [] }),
      listShells: () => Promise.resolve([]),
    },
    {
      get(target, key) {
        if (key in target) return target[key as keyof typeof target];
        if (key === "then") return undefined;
        return () => Promise.resolve([]);
      },
    },
  ) as unknown as RpcSession;
  const runtime = new Proxy(
    {},
    {
      get: () => () => Promise.resolve([]),
    },
  );
  const client = {
    runtime,
    onEvent: () => () => undefined,
    onNotification: () => () => undefined,
  } as unknown as RpcClient;
  const sessions = new PhoneSessions(vi.fn());
  const entry = {
    session,
    client,
    workspace: "Z:/work",
    view: createSessionView(),
    warnings: [],
    dead: false,
    listeners: new Set<() => void>(),
    turnChanges: new Map(),
    changeDiffs: new Map(),
    pendingInputs: { items: [], paused: false },
    outgoing: emptyOutgoing(),
    busy: false,
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(
      <SessionScreen
        entry={entry}
        connected
        images={createAttachmentImageSource()}
        openUrl={() => undefined}
        onError={(message) => onErrorSpy(message)}
        onChanged={() => undefined}
        sessions={sessions}
        onForked={() => undefined}
        plain
      />,
    );
  });
  const field = document.querySelector("textarea");
  if (!(field instanceof HTMLTextAreaElement)) throw new Error("没有输入框");
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setValue?.call(field, "/compact");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = document.querySelector('button[aria-label="发送"]');
  if (!(send instanceof HTMLButtonElement)) throw new Error("没有发送按钮");
  await act(async () => {
    send.click();
    await Promise.resolve();
  });
  // 压缩还在结算中：输入框已经清空
  expect(compact).toHaveBeenCalledTimes(1);
  expect(field.value).toBe("");
  // 结算失败（去重拒绝）：错误照常显示
  await act(async () => {
    settleCompact(new Error("已有压缩在进行中"));
    await Promise.resolve();
    await Promise.resolve();
  });
  // 给几轮微任务让错误冒泡到 composer 的 catch
  for (let i = 0; i < 4 && document.querySelector(".phone-composer-error") === null; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
  // 压缩结算失败经 SessionScreen 的 onError（外壳 banner）报告
  const errText = onErrorSpy.mock.calls.map((args) => String(args[0])).join(" | ");
  expect(errText === "" ? "(onError 未被调用)" : errText).toContain("已有压缩在进行中");
});
