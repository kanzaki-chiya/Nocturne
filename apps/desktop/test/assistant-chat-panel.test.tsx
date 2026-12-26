// @vitest-environment jsdom
/**
 * r1225e：助理面板「连接」一组、配对与已连接子页、气泡来源图标、手机端不显示连接。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionView,
  type AssistantChatPairFailure,
  type AssistantChatPairing,
  type AssistantChatPlatform,
  type AssistantOverview,
  type SessionView,
} from "@nocturne/core/protocol";
import type { RpcClient, RpcRuntime, RpcSession } from "@nocturne/rpc/client";

import { createAttachmentImageSource } from "../src/attachment-images";
import { AssistantPanel } from "../src/AssistantPanel";
import { Conversation } from "../src/Conversation";
import { PhoneAssistantSettings } from "../src/web/PhoneAssistantSettings";
import { PhoneSessions } from "../src/web/sessions";

afterEach(cleanup);

const overview: AssistantOverview = {
  id: "a",
  name: "助理",
  model: "test/one",
  permissionPreset: "default",
  reasoningEffort: "high",
  instructions: "",
  workspaces: [],
  current: { assistantId: "a", part: 1, sessionId: "s1", createdAt: "2026-12-25T08:00:00Z" },
  awaitingApproval: false,
  dispatched: [],
  started: true,
  memoryCount: 0,
  tasks: [],
};

function makeChatClient(initial: AssistantChatPlatform[]) {
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const listAssistantChats = vi.fn(async () => initial);
  const startAssistantChatPairing = vi.fn(
    async (_input: { platform: string; pairingId: string }) => undefined,
  );
  const submitAssistantChatPairingCode = vi.fn(
    async (_input: { pairingId: string; code: string }) => true,
  );
  const cancelAssistantChatPairing = vi.fn(async (_input: { pairingId: string }) => undefined);
  const disconnectAssistantChat = vi.fn(async (_platform: string): Promise<void> => undefined);
  const setAssistantChatBriefing = vi.fn(
    async (_input: { platform: string; enabled: boolean }) => undefined,
  );

  const runtime = {
    listModels: async () => [{ ref: { provider: "test", model: "one" }, capabilities: {} }],
    updateAssistant: vi.fn(),
    saveSchedule: vi.fn(),
    describeMemory: async () => ({ assistant: { dir: "/tmp/memory", entries: [] } }),
    listAssistantChats,
    startAssistantChatPairing,
    submitAssistantChatPairingCode,
    cancelAssistantChatPairing,
    disconnectAssistantChat,
    setAssistantChatBriefing,
  } as unknown as RpcRuntime;

  const client = {
    runtime,
    onNotification(method: string, fn: (params: unknown) => void) {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(fn);
      return () => {
        set.delete(fn);
      };
    },
  } as unknown as RpcClient;

  const emit = (method: string, params: unknown) => {
    for (const fn of listeners.get(method) ?? []) fn(params);
  };

  return {
    client,
    runtime,
    emit,
    listAssistantChats,
    startAssistantChatPairing,
    submitAssistantChatPairingCode,
    cancelAssistantChatPairing,
    disconnectAssistantChat,
    setAssistantChatBriefing,
  };
}

async function openSettings(platforms: AssistantChatPlatform[]) {
  const mock = makeChatClient(platforms);
  const rendered = render(
    <AssistantPanel
      api={mock.runtime}
      client={mock.client}
      overview={overview}
      workspace={null}
      busy={false}
      drafts={{ text: {}, errors: {} }}
      image={undefined}
      mood="idle"
      now={Date.now()}
      activity={{ sessions: [], pending: [] }}
      onOpenSession={vi.fn()}
      onOpenTask={vi.fn()}
      pick={async () => null}
      openUrl={vi.fn()}
      onClose={vi.fn()}
      reload={vi.fn(async () => undefined)}
    />,
  );
  fireEvent.click(screen.getByText("设置"));
  await screen.findByRole("textbox", { name: "附加指令" });
  return { ...mock, ...rendered };
}

describe("助理面板「连接」一组", () => {
  it("排在每日简报/定期检查之后、始终允许之前，动态渲染并实时更新状态", async () => {
    const { container, emit } = await openSettings([
      { platform: "weixin", name: "微信", status: "connected", proactive: false, briefing: false },
      { platform: "qq", name: "QQ", status: "disconnected", proactive: true, briefing: false },
    ]);

    await screen.findByText("连接");
    const text = container.textContent ?? "";
    expect(text.indexOf("定期检查")).toBeGreaterThan(-1);
    expect(text.indexOf("连接")).toBeGreaterThan(text.indexOf("定期检查"));
    expect(text.indexOf("始终允许")).toBeGreaterThan(text.indexOf("连接"));

    const wechatBtn = screen.getByRole("button", { name: /微信/ });
    const qqBtn = screen.getByRole("button", { name: /QQ/ });
    expect(wechatBtn.textContent).toContain("已连接");
    expect(qqBtn.textContent).not.toMatch(/已连接|需要重新扫码|发送失败|未连接|连接中/);

    // 状态推送立即更新，不需重开面板
    act(() => {
      emit("assistant.chatsChanged", {
        platforms: [
          {
            platform: "weixin",
            name: "微信",
            status: "expired",
            proactive: false,
            briefing: false,
          },
          { platform: "qq", name: "QQ", status: "failed", proactive: true, briefing: false },
        ],
      });
    });
    expect(screen.getByRole("button", { name: /微信/ }).textContent).toContain("需要重新扫码");
    expect(screen.getByRole("button", { name: /QQ/ }).textContent).toContain("发送失败");

    // connecting 也留空
    act(() => {
      emit("assistant.chatsChanged", {
        platforms: [
          {
            platform: "weixin",
            name: "微信",
            status: "connecting",
            proactive: false,
            briefing: false,
          },
        ],
      });
    });
    expect(screen.getByRole("button", { name: /微信/ }).textContent).not.toMatch(
      /已连接|需要重新扫码|发送失败|连接中/,
    );
  });

  it("未连接进入子页即开始配对：二维码替换、配对数字不限 4 位并支持回车与确定提交、数字不对标错清空、失败重试", async () => {
    const { emit, startAssistantChatPairing, submitAssistantChatPairingCode, container } =
      await openSettings([
        {
          platform: "weixin",
          name: "微信",
          status: "disconnected",
          proactive: false,
          briefing: false,
        },
      ]);

    fireEvent.click(await screen.findByRole("button", { name: /微信/ }));
    await waitFor(() => expect(startAssistantChatPairing).toHaveBeenCalledTimes(1));
    const firstId = startAssistantChatPairing.mock.calls[0]?.[0].pairingId;
    expect(firstId).toBeTruthy();
    if (!firstId) throw new Error("missing firstId");

    // 收到二维码并替换
    act(() => {
      emit("assistant.chatPairing", {
        pairingId: firstId,
        state: "waiting",
        qr: "https://example.invalid/qr-1",
      } satisfies { pairingId: string } & AssistantChatPairing);
    });
    const qr1 = container.querySelector("svg.assistant-chat-qr path")?.getAttribute("d");
    expect(qr1).toBeTruthy();
    expect(container.textContent).not.toContain("扫一扫");

    act(() => {
      emit("assistant.chatPairing", {
        pairingId: firstId,
        state: "waiting",
        qr: "https://example.invalid/qr-2-different",
      });
    });
    const qr2 = container.querySelector("svg.assistant-chat-qr path")?.getAttribute("d");
    expect(qr2).toBeTruthy();
    expect(qr2).not.toBe(qr1);

    // 手机上的数字：空输入不可点、回车不提交；输入 4 位不自动提交；6 位回车提交；按钮提交；提交中不可点
    act(() => {
      emit("assistant.chatPairing", { pairingId: firstId, state: "code" });
    });
    expect(screen.getByText("手机上的数字")).toBeTruthy();
    const codeInput = screen.getByRole("textbox", { name: "手机上的数字" }) as HTMLInputElement;
    expect(codeInput.placeholder).toBe("");
    expect(codeInput.maxLength).toBe(12);
    const confirmBtn = screen.getByRole("button", { name: "确定" }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // 空输入按回车不提交
    fireEvent.submit(codeInput.form ?? codeInput);
    fireEvent.keyDown(codeInput, { key: "Enter" });
    expect(submitAssistantChatPairingCode).not.toHaveBeenCalled();

    // 输入 4 位数字时不自动提交
    fireEvent.change(codeInput, { target: { value: "4821" } });
    expect(codeInput.value).toBe("4821");
    expect(confirmBtn.disabled).toBe(false);
    expect(submitAssistantChatPairingCode).not.toHaveBeenCalled();

    // 输入 6 位数字按回车完整提交，提交中按钮不可点
    let resolveSubmit!: (ok: boolean) => void;
    submitAssistantChatPairingCode.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    fireEvent.change(codeInput, { target: { value: "123456" } });
    expect(codeInput.value).toBe("123456");
    fireEvent.submit(codeInput.form ?? codeInput);
    expect(submitAssistantChatPairingCode).toHaveBeenCalledTimes(1);
    expect(submitAssistantChatPairingCode).toHaveBeenLastCalledWith({
      pairingId: firstId,
      code: "123456",
    });
    expect(confirmBtn.disabled).toBe(true);
    await act(async () => {
      resolveSubmit(true);
    });

    // 数字不对：标错并清空，随后点「确定」按钮提交一次
    act(() => {
      emit("assistant.chatPairing", { pairingId: firstId, state: "code_wrong" });
    });
    expect(codeInput.value).toBe("");
    expect(codeInput.getAttribute("aria-invalid")).toBe("true");
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(codeInput, { target: { value: "908172" } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(submitAssistantChatPairingCode).toHaveBeenCalledTimes(2));
    expect(submitAssistantChatPairingCode).toHaveBeenLastCalledWith({
      pairingId: firstId,
      code: "908172",
    });

    // 失败与全部九种原因 + 重试
    const reasons: AssistantChatPairFailure[] = [
      "no_credential_backend",
      "offline",
      "rejected",
      "no_user",
      "code_blocked",
      "expired",
      "already_bound",
      "unavailable",
      "superseded",
    ];
    for (const reason of reasons) {
      act(() => {
        emit("assistant.chatPairing", { pairingId: firstId, state: "failed", reason });
      });
      expect(screen.getByRole("alert").textContent?.trim().length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    }

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(startAssistantChatPairing).toHaveBeenCalledTimes(2));
    const secondId = startAssistantChatPairing.mock.calls[1]?.[0].pairingId;
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);

    // 旧 pairingId 的通知不影响新一次
    act(() => {
      emit("assistant.chatPairing", { pairingId: firstId, state: "failed", reason: "offline" });
    });
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("已连接子页：proactive=true 显示简报和提醒与断开确认；proactive=false 不显示开关", async () => {
    const { setAssistantChatBriefing, disconnectAssistantChat } = await openSettings([
      { platform: "weixin", name: "微信", status: "connected", proactive: false, briefing: false },
      { platform: "qq", name: "QQ", status: "connected", proactive: true, briefing: false },
    ]);

    // 微信：proactive=false，不显示简报和提醒
    fireEvent.click(await screen.findByRole("button", { name: /微信/ }));
    expect(await screen.findByRole("button", { name: "断开连接" })).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "简报和提醒" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "返回" }));

    // QQ：proactive=true，显示简报和提醒，切换调用 setAssistantChatBriefing
    fireEvent.click(await screen.findByRole("button", { name: /QQ/ }));
    const sw = await screen.findByRole("switch", { name: "简报和提醒" });
    fireEvent.click(sw);
    await waitFor(() =>
      expect(setAssistantChatBriefing).toHaveBeenCalledWith({ platform: "qq", enabled: true }),
    );

    // 断开连接前弹出确认框
    fireEvent.click(screen.getByRole("button", { name: "断开连接" }));
    const dialog = screen.getByRole("dialog");
    expect(disconnectAssistantChat).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "断开连接" }));
    await waitFor(() => expect(disconnectAssistantChat).toHaveBeenCalledWith("qq"));
  });

  it("断开连接时 chatsChanged 先于 RPC 返回到达：不误开新配对，成功后返回列表；失败停在原页报错", async () => {
    const { emit, disconnectAssistantChat, startAssistantChatPairing } = await openSettings([
      { platform: "weixin", name: "微信", status: "connected", proactive: false, briefing: false },
      { platform: "qq", name: "QQ", status: "connected", proactive: true, briefing: true },
    ]);

    let resolveDisconnect!: () => void;
    disconnectAssistantChat.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDisconnect = resolve;
        }),
    );

    fireEvent.click(await screen.findByRole("button", { name: /微信/ }));
    fireEvent.click(await screen.findByRole("button", { name: "断开连接" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "断开连接" }));
    await waitFor(() => expect(disconnectAssistantChat).toHaveBeenCalledWith("weixin"));

    // 服务端在 disconnect RPC 返回之前就推送了 disconnected
    act(() => {
      emit("assistant.chatsChanged", {
        platforms: [
          {
            platform: "weixin",
            name: "微信",
            status: "disconnected",
            proactive: false,
            briefing: false,
          },
          { platform: "qq", name: "QQ", status: "connected", proactive: true, briefing: true },
        ],
      });
    });
    expect(startAssistantChatPairing).not.toHaveBeenCalled();

    // RPC 返回后回到设置列表，仍未发起任何配对
    await act(async () => {
      resolveDisconnect();
    });
    await screen.findByText("连接");
    expect(startAssistantChatPairing).not.toHaveBeenCalled();

    // 断开失败时停留在子页并显示错误
    disconnectAssistantChat.mockRejectedValueOnce(new Error("断开失败测试"));
    fireEvent.click(screen.getByRole("button", { name: /QQ/ }));
    fireEvent.click(await screen.findByRole("button", { name: "断开连接" }));
    const dialog2 = screen.getByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("button", { name: "断开连接" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("断开失败测试");
    expect(screen.getByRole("button", { name: "断开连接" })).toBeTruthy();
    expect(startAssistantChatPairing).not.toHaveBeenCalled();
  });

  it("离开子页、反复进出、卸载与窗口关闭时取消配对", async () => {
    const { startAssistantChatPairing, cancelAssistantChatPairing, unmount } = await openSettings([
      { platform: "qq", name: "QQ", status: "expired", proactive: true, briefing: false },
    ]);

    // 进入并离开
    fireEvent.click(await screen.findByRole("button", { name: /QQ/ }));
    await waitFor(() => expect(startAssistantChatPairing).toHaveBeenCalledTimes(1));
    const id1 = startAssistantChatPairing.mock.calls[0]?.[0].pairingId;
    expect(id1).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    await waitFor(() =>
      expect(cancelAssistantChatPairing).toHaveBeenCalledWith({ pairingId: id1 }),
    );

    // 再次进入，触发 beforeunload
    fireEvent.click(await screen.findByRole("button", { name: /QQ/ }));
    await waitFor(() => expect(startAssistantChatPairing).toHaveBeenCalledTimes(2));
    const id2 = startAssistantChatPairing.mock.calls[1]?.[0].pairingId;
    expect(id2).toBeTruthy();
    fireEvent(window, new Event("beforeunload"));
    await waitFor(() =>
      expect(cancelAssistantChatPairing).toHaveBeenCalledWith({ pairingId: id2 }),
    );

    // 再进入并卸载面板
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    fireEvent.click(await screen.findByRole("button", { name: /QQ/ }));
    await waitFor(() => expect(startAssistantChatPairing).toHaveBeenCalledTimes(3));
    const id3 = startAssistantChatPairing.mock.calls[2]?.[0].pairingId;
    expect(id3).toBeTruthy();
    unmount();
    await waitFor(() =>
      expect(cancelAssistantChatPairing).toHaveBeenCalledWith({ pairingId: id3 }),
    );
  });
});

describe("消息气泡的聊天平台单色图标（桌面与手机共用）", () => {
  it.each([false, true])(
    "phone=%s：显示微信/QQ 单色图标，认不出和旧日志不显示且不报错",
    (phone) => {
      const view: SessionView = {
        ...createSessionView(),
        entries: [
          {
            kind: "user",
            key: "u:1",
            seq: 1,
            turnId: "t1",
            content: [{ type: "text", text: "第一句\n第二句" }],
            channel: { platform: "weixin", connection: "c1", input: "b1" },
          },
          {
            kind: "user",
            key: "u:2",
            seq: 2,
            turnId: "t2",
            content: [{ type: "text", text: "QQ 消息" }],
            channel: { platform: "qq", connection: "c2", input: "b2" },
          },
          {
            kind: "user",
            key: "u:3",
            seq: 3,
            turnId: "t3",
            content: [{ type: "text", text: "未知平台" }],
            channel: { platform: "unknown-chat", connection: "c3" },
          },
          {
            kind: "user",
            key: "u:4",
            seq: 4,
            turnId: "t4",
            content: [{ type: "text", text: "旧日志消息" }],
          },
        ],
      };
      const session = { id: "s1", onEvent: () => () => undefined } as unknown as RpcSession;
      const { container } = render(
        <Conversation
          view={view}
          session={session}
          cwd=""
          busy={false}
          openUrl={vi.fn()}
          images={createAttachmentImageSource()}
          subscribeEvents={() => () => undefined}
          assistantChat={{
            phone,
            sessionRow: () => undefined,
            onOpenSession: () => undefined,
          }}
        />,
      );

      const wxIcons = screen.getAllByRole("img", { name: "微信" });
      expect(wxIcons).toHaveLength(1);
      expect(wxIcons[0]?.getAttribute("title")).toBeNull();
      expect(wxIcons[0]?.querySelector("title")).toBeNull();

      const qqIcons = screen.getAllByRole("img", { name: "QQ" });
      expect(qqIcons).toHaveLength(1);
      expect(qqIcons[0]?.getAttribute("title")).toBeNull();

      // 未知平台与旧日志均无图标
      const articles = container.querySelectorAll("article.u");
      expect(articles).toHaveLength(4);
      expect(articles[2]?.querySelector('[role="img"]')).toBeNull();
      expect(articles[3]?.querySelector('[role="img"]')).toBeNull();
    },
  );
});

describe("手机端助理设置不显示「连接」一组", () => {
  it("PhoneAssistantSettings 不渲染连接分组", () => {
    const sessions = new PhoneSessions(() => undefined);
    sessions.assistant = overview;
    const { container } = render(
      <PhoneAssistantSettings
        sessions={sessions}
        connected={false}
        plainWorkspace={undefined}
        view="main"
        drafts={{ text: {}, errors: {} }}
        commitRef={{ current: null }}
        openUrl={vi.fn()}
        onBack={vi.fn()}
        onNavigate={vi.fn()}
      />,
    );
    expect(container.textContent).not.toContain("连接");
  });
});
