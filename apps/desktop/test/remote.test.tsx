import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import qrcode from "qrcode-generator";
import {
  createMemoryTransportPair,
  createRpcClient,
  type RemoteStatus,
} from "@nocturne/rpc/client";
import {
  AgentPairingDialog,
  PairingDialog,
  PairingQr,
  RemoteBadge,
  RemotePage,
  qrModules,
} from "../src/RemotePage";
import { pushRemoteNotification } from "../src/notify";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const empty: RemoteStatus = {
  registered: false,
  enabled: false,
  connection: "off",
  devices: [],
  connections: [],
  warnings: [],
};
const online: RemoteStatus = {
  ...empty,
  registered: true,
  enabled: true,
  connection: "online",
  relay: { origin: "https://relay.example", hostId: "host" },
  devices: [{ id: "one", name: "测试手机", createdAt: 1, online: true, push: true }],
  connections: [{ deviceId: "one", name: "测试手机", since: 1 }],
};
function harness(status = empty) {
  const [server, transport] = createMemoryTransportPair();
  const calls: { method: string; params: unknown }[] = [];
  let error: string | undefined;
  server.onLine((line) => {
    const request = JSON.parse(line) as { method: string; params: unknown; id: number };
    calls.push(request);
    server.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: request.id,
        ...(error
          ? { error: { code: -32004, message: error, data: { code: "failed" } } }
          : {
              result:
                request.method === "remote.push"
                  ? { sent: 1 }
                  : request.method === "remote.startPairing"
                    ? { url: "https://relay.example/#pair=test", expiresAt: Date.now() + 300000 }
                    : status,
            }),
      }),
    );
  });
  const client = createRpcClient(transport, { clientName: "test" });
  return {
    client,
    calls,
    fail: (message: string) => {
      error = message;
    },
    notify: (method: string, params: unknown) => {
      server.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    },
  };
}
it("未登记只查询 describe，显示说明和邀请输入，不调用写方法", async () => {
  const h = harness();
  const view = render(<RemotePage client={h.client} />);
  await screen.findByPlaceholderText("粘贴邀请（nocturne-invite:…）");
  expect(screen.getByText("向中继管理员索取一次性邀请")).toBeTruthy();
  expect(screen.queryByText(/部署说明将随中继提供/)).toBeNull();
  expect(screen.getByText("中继只转发密文，看不到你的对话、代码或命令。你需要信任谁")).toBeTruthy();
  view.unmount();
  expect(h.calls.map((c) => c.method)).toEqual(["remote.describe"]);
});
it("登记失败在页内显示中文错误", async () => {
  const h = harness();
  render(<RemotePage client={h.client} />);
  const input = await screen.findByRole("textbox", { name: "中继邀请" });
  // 输入框独占一行；「登记」是该组最后一行的按钮
  const inputRow = screen.getByRole("group", { name: "中继邀请" });
  expect(within(inputRow).queryByRole("button")).toBeNull();
  const register = screen.getByRole("button", { name: "登记" });
  expect(register.closest(".srow")).toBe(inputRow.closest("form")?.lastElementChild);
  fireEvent.change(input, {
    target: { value: "nocturne-invite:example/test" },
  });
  h.fail("邀请无效，请向管理员索取新的邀请");
  // 回车提交
  fireEvent.submit(input);
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "邀请无效，请向管理员索取新的邀请",
  );
});
it("已登记显示中继、开关、设备状态和推送订阅", async () => {
  const h = harness(online);
  render(<RemotePage client={h.client} />);
  expect(await screen.findByText("relay.example")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "允许远程访问" }).getAttribute("aria-checked")).toBe(
    "true",
  );
  expect(screen.getByRole("switch", { name: "局域网直连" }).getAttribute("aria-checked")).toBe(
    "false",
  );
  expect(screen.getByText("测试手机")).toBeTruthy();
  expect(screen.getByText(/已订阅推送/)).toBeTruthy();
});
it("中继分组显示『局域网直连』开关（无说明、无端口与地址）并调用 remote.setLanDirect", async () => {
  const h = harness({ ...online, lanDirect: false });
  const { container } = render(<RemotePage client={h.client} />);
  const lanSwitch = await screen.findByRole("switch", { name: "局域网直连" });
  expect(lanSwitch.getAttribute("aria-checked")).toBe("false");
  const row = screen.getByRole("group", { name: "局域网直连" });
  expect(row.classList.contains("srow")).toBe(true);
  expect(row.querySelector(".desc")).toBeNull();
  expect(row.textContent?.trim()).toBe("局域网直连");
  expect(container.textContent).not.toMatch(/ws:\/\/\d/);
  fireEvent.click(lanSwitch);
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({ method: "remote.setLanDirect", params: { enabled: true } }),
    );
  });
});
it("中继徽标在标签旁，行内只有「退出登记」按钮；设备行只有「更多」，断开与移除在菜单里", async () => {
  const h = harness(online);
  render(<RemotePage client={h.client} />);
  await screen.findByText("测试手机");
  const relayRow = screen.getByRole("group", { name: "relay.example" });
  expect(relayRow.querySelector(".lab .badge")).not.toBeNull();
  expect(
    within(relayRow)
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["退出登记"]);
  const deviceRow = screen.getByRole("group", { name: "测试手机" });
  const more = within(deviceRow).getByRole("button", { name: "更多" });
  expect(within(deviceRow).getAllByRole("button")).toEqual([more]);
  fireEvent.click(more);
  expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["断开", "移除"]);
  expect(screen.getByRole("menuitem", { name: "移除" }).className).toContain("danger");
  fireEvent.click(screen.getByRole("menuitem", { name: "断开" }));
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({ method: "remote.disconnectDevice", params: { id: "one" } }),
    );
  });
  expect(document.activeElement).toBe(more);
});
it.each(["移除", "退出登记"])("%s 先弹确认框，确认前不发写请求", async (label) => {
  const h = harness(online);
  render(<RemotePage client={h.client} />);
  await screen.findByText("测试手机");
  if (label === "移除") {
    fireEvent.click(
      within(screen.getByRole("group", { name: "测试手机" })).getByRole("button", { name: "更多" }),
    );
    fireEvent.click(screen.getByRole("menuitem", { name: "移除" }));
  } else fireEvent.click(screen.getByRole("button", { name: label }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(
    screen.getByRole("dialog", { name: label === "移除" ? "移除设备" : "退出登记" }),
  ).toBeTruthy();
  expect(h.calls.map((c) => c.method)).toEqual(["remote.describe"]);
  fireEvent.click(screen.getByText(`确认${label}`));
  await waitFor(() => {
    expect(
      h.calls.some(
        (c) => c.method === (label === "移除" ? "remote.removeDevice" : "remote.unregister"),
      ),
    ).toBe(true);
  });
});
it("remote.statusChanged 更新界面", async () => {
  const h = harness();
  render(<RemotePage client={h.client} />);
  await screen.findByRole("textbox", { name: "中继邀请" });
  act(() => h.notify("remote.statusChanged", { status: online }));
  expect(await screen.findByText("测试手机")).toBeTruthy();
});
it("配对对话框存在二维码和倒计时，收到 paired 显示成功并自动关闭", async () => {
  vi.useFakeTimers();
  const h = harness(),
    close = vi.fn();
  render(
    <PairingDialog
      client={h.client}
      offer={{ url: "https://relay.example/#pair=test", expiresAt: Date.now() + 120000 }}
      onClose={close}
    />,
  );
  expect(screen.getByRole("img", { name: "手机配对二维码" })).toBeTruthy();
  expect((screen.getByLabelText("配对链接") as HTMLInputElement).value).toBe(
    "https://relay.example/#pair=test",
  );
  expect(screen.queryByText(/已打开过手机页面/)).toBeNull();
  expect(screen.getByText(/2:00/)).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(screen.getByText(/1:59/)).toBeTruthy();
  await act(async () => {
    h.notify("remote.paired", { device: { id: "one", name: "手机" } });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText("已配对：手机")).toBeTruthy();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1600);
  });
  expect(close).toHaveBeenCalledTimes(1);
});
it("配对失败显示可读原因", async () => {
  const h = harness();
  render(
    <PairingDialog
      client={h.client}
      offer={{ url: "https://relay.example/#pair=test", expiresAt: Date.now() + 120000 }}
      onClose={vi.fn()}
    />,
  );
  act(() => h.notify("remote.pairingFailed", { code: "bad_mac" }));
  expect(await screen.findByText("配对密钥不匹配，请重新扫码")).toBeTruthy();
});
it("状态栏无连接不显示；单台、多台文案，面板支持断开", async () => {
  const h = harness();
  const view = render(<RemoteBadge status={empty} client={h.client} onOpen={vi.fn()} />);
  expect(screen.queryByText(/手机在线/)).toBeNull();
  view.rerender(<RemoteBadge status={online} client={h.client} onOpen={vi.fn()} />);
  fireEvent.click(screen.getByText("手机在线"));
  expect(screen.getByRole("dialog", { name: "在线手机" })).toBeTruthy();
  fireEvent.click(screen.getByText("断开"));
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({ method: "remote.disconnectDevice", params: { id: "one" } }),
    );
  });
  view.rerender(
    <RemoteBadge
      status={{
        ...online,
        connections: [...online.connections, { deviceId: "two", name: "另一台手机", since: 2 }],
      }}
      client={h.client}
      onOpen={vi.fn()}
    />,
  );
  expect(screen.getByText("手机在线 2")).toBeTruthy();
});
it("吊销时状态栏警示可打开远程设置", () => {
  const open = vi.fn();
  render(
    <RemoteBadge status={{ ...online, connection: "revoked" }} client={undefined} onOpen={open} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "远程已被吊销" }));
  expect(open).toHaveBeenCalledTimes(1);
});
it("通知只有登记、开启、在线且没有手机连接才推送", async () => {
  const h = harness(),
    log = vi.fn();
  await pushRemoteNotification(h.client, { ...online, connections: [] }, log);
  expect(h.calls.map((c) => c.method)).toEqual(["remote.push"]);
  for (const status of [
    empty,
    online,
    { ...online, enabled: false },
    { ...online, connection: "offline" as const },
  ])
    await pushRemoteNotification(h.client, status, log);
  expect(h.calls).toHaveLength(1);
  h.fail("失败");
  await pushRemoteNotification(h.client, { ...online, connections: [] }, log);
  expect(log).toHaveBeenCalledWith("[remote] 手机推送失败");
});
it("固定 URL 的二维码 SVG path 模块数与 M 纠错矩阵一致并有四模块留白", () => {
  const url = "https://relay.example/#pair=test",
    matrix = qrcode(0, "M");
  matrix.addData(url, "Byte");
  matrix.make();
  let count = 0;
  for (let row = 0; row < matrix.getModuleCount(); row++)
    for (let col = 0; col < matrix.getModuleCount(); col++) if (matrix.isDark(row, col)) count++;
  const qr = qrModules(url);
  expect(qr.count).toBe(count);
  expect(qr.size).toBe(matrix.getModuleCount() + 8);
  const { container } = render(<PairingQr url={url} />);
  expect(container.querySelector("path")?.getAttribute("d")?.match(/M/g)).toHaveLength(count);
});

it("外部 Agent 配对弹窗显示名称、指纹、进程信息与权限说明，支持选择范围/权限上限并批准或拒绝（ADR-0074 §3）", async () => {
  const h = harness();
  const done = vi.fn();
  render(
    <AgentPairingDialog
      client={h.client}
      request={{
        requestId: "req-1",
        agentId: "agent-claude",
        clientName: "Claude Code",
        name: "Claude Code",
        fingerprint: "a1b2:c3d4:e5f6:0011",
        processInfo: { pid: 9527, command: "nctrn mcp --name claude" },
        requestedAt: Date.now(),
        expiresAt: Date.now() + 120_000,
      }}
      onDone={done}
    />,
  );
  expect(screen.getByRole("dialog", { name: "外部 Agent 接入请求" })).toBeTruthy();
  expect(screen.getByText("Claude Code")).toBeTruthy();
  expect(screen.getByText("a1b2:c3d4:e5f6:0011")).toBeTruthy();
  expect(screen.getByText(/PID 9527/)).toBeTruthy();
  expect(
    screen.queryByText("可运行的 agent 能往任何会话发消息，按该会话自己的权限预设执行"),
  ).toBeNull();

  fireEvent.click(screen.getByRole("combobox", { name: "新建会话权限上限" }));
  fireEvent.click(screen.getByRole("option", { name: /自动编辑 \(auto-edit\)/ }));
  fireEvent.click(screen.getByText("批准"));

  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({
        method: "agent.respondPairing",
        params: {
          requestId: "req-1",
          approved: true,
          scope: "run",
          maxPermissionPreset: "auto-edit",
        },
      }),
    );
  });
  expect(done).toHaveBeenCalledTimes(1);
});

it("设置 › 远程页独立展示外部 Agent 分组与安全说明，支持修改范围、修改权限上限与吊销（ADR-0074 §3）", async () => {
  const withAgents: RemoteStatus = {
    ...online,
    agents: [
      {
        kind: "agent",
        id: "ag-1",
        name: "Claude Code",
        fingerprint: "1122:3344:5566:7788",
        scope: "run",
        maxPermissionPreset: "default",
        createdAt: 1000,
        lastSeenAt: 2000,
        online: true,
      },
    ],
  };
  const h = harness(withAgents);
  render(<RemotePage client={h.client} />);

  expect(await screen.findByText("外部 Agent")).toBeTruthy();
  expect(screen.getByText("Claude Code")).toBeTruthy();
  expect(
    screen.getByText("本机配对用于可见性与误触发隔离，防不住本机同一用户下的恶意程序。"),
  ).toBeTruthy();

  // 修改权限上限
  fireEvent.click(screen.getByRole("combobox", { name: "Claude Code 权限上限" }));
  fireEvent.click(screen.getByRole("option", { name: /上限：自动编辑/ }));
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({
        method: "agent.setScope",
        params: {
          id: "ag-1",
          scope: "run",
          maxPermissionPreset: "auto-edit",
        },
      }),
    );
  });

  // 修改范围为只读
  fireEvent.click(screen.getByRole("combobox", { name: "Claude Code 范围" }));
  fireEvent.click(screen.getByRole("option", { name: /^只读/ }));
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({
        method: "agent.setScope",
        params: {
          id: "ag-1",
          scope: "read-only",
          maxPermissionPreset: "default",
        },
      }),
    );
  });

  // 吊销：在 Agent 行的「更多」菜单里；权限上限是单独一行
  const agentRow = screen.getByRole("group", { name: "Claude Code" });
  expect(within(agentRow).queryByRole("combobox", { name: "Claude Code 权限上限" })).toBeNull();
  expect(agentRow.nextElementSibling?.getAttribute("aria-labelledby")).toBeTruthy();
  fireEvent.click(within(agentRow).getByRole("button", { name: "更多" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "吊销" }));
  await waitFor(() => {
    expect(h.calls).toContainEqual(
      expect.objectContaining({
        method: "agent.revoke",
        params: { id: "ag-1" },
      }),
    );
  });
});

it("设置 › 远程页在外部 agent 管道未启动时显示状态与原因，不显示正常等待连接说明", async () => {
  const pipeFailedStatus: RemoteStatus = {
    ...empty,
    agentPipe: {
      state: "address_in_use",
      reason: "address_in_use",
      message: "本机 agent 管道未启动：另一个 Nocturne 后台已占用该管道，外部 agent 会连到那一个",
    },
  };
  const h = harness(pipeFailedStatus);
  render(<RemotePage client={h.client} />);

  await screen.findByText(
    "本机 agent 管道未启动：另一个 Nocturne 后台已占用该管道，外部 agent 会连到那一个",
  );
  expect(screen.queryByRole("heading", { name: /外部 Agent/ })).toBeNull();
  expect(
    screen.getByText(
      "本机 agent 管道未启动：另一个 Nocturne 后台已占用该管道，外部 agent 会连到那一个",
    ),
  ).toBeTruthy();
  expect(screen.queryByText("还没有已批准的外部 Agent")).toBeNull();
  expect(screen.queryByText(/外部工具通过 nctrn mcp 首次连接时将弹窗请求确认/)).toBeNull();
});
