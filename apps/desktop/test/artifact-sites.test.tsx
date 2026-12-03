// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  OpenArtifactSitesRequest,
  OpenArtifactSitesResult,
  PageLibraryItem,
} from "@nocturne/core/protocol";
import { ArtifactSitesSettings } from "../src/ArtifactSitesSettings";
import { ArtifactPane, type ArtifactPaneApi } from "../src/ArtifactPane";
import { ArtifactViewer } from "../src/ArtifactViewer";
import type { ArtifactViewHost, ArtifactViewMessage } from "../src/host";

const application = "https://app.example.com";
const conflict = "1 artifact is published to app: art_test.";
afterEach(cleanup);

it("等待批准时显示配对代码和警告原文，批准完成后清除代码", async () => {
  const sites = [{ name: "app", origin: application, isDefault: true }];
  const warning = "Plain HTTP is enabled for this site.";
  let approve!: (result: OpenArtifactSitesResult) => void;
  const approval = new Promise<OpenArtifactSitesResult>((resolve) => {
    approve = resolve;
  });
  const poll = vi.fn(() => approval).mockResolvedValueOnce({ sites: [], pending: "app" });
  let connected = false;
  const openArtifactSites = vi.fn(
    async (input: OpenArtifactSitesRequest): Promise<OpenArtifactSitesResult> => {
      if (input.action === "connect")
        return { sites: [], pending: "app", userCode: "XXXX-XXXX", warning };
      if (input.action === "wait") return poll();
      return { sites: connected ? sites : [] };
    },
  );
  const { container } = render(<ArtifactSitesSettings active client={{ openArtifactSites }} />);
  expect(container.textContent).toBe("Open Artifact地址连接");
  expect(container.querySelector("[placeholder], [title], .desc, p")).toBeNull();
  const addressRow = screen.getByRole("group", { name: "地址" });
  const row = within(addressRow);
  const input = row.getByRole("textbox", { name: "地址" });
  // 地址行只有输入框；「连接」是该组最后一行的按钮
  expect(row.queryByRole("button")).toBeNull();
  const connect = screen.getByRole("button", { name: "连接" });
  expect(connect.closest(".srow")).toBe(addressRow.closest("form")?.lastElementChild);
  fireEvent.change(input, { target: { value: application } });
  // 回车提交
  fireEvent.submit(input);
  const cancel = await screen.findByRole("button", { name: "取消" });
  const codeRow = screen.getByRole("group", { name: "代码" });
  const code = within(codeRow).getByText("XXXX-XXXX", { selector: "code" });
  expect(within(codeRow).queryByRole("button")).toBeNull();
  expect(addressRow.nextElementSibling).toBe(codeRow);
  expect(codeRow.nextElementSibling?.contains(cancel)).toBe(true);
  expect(row.getByRole("alert").textContent).toBe(warning);
  expect(openArtifactSites).toHaveBeenCalledWith({ action: "connect", address: application });

  await waitFor(() => expect(poll).toHaveBeenCalledTimes(2));
  expect(screen.getByText("XXXX-XXXX")).toBe(code);
  connected = true;
  await act(async () => approve({ sites }));
  expect(await screen.findByRole("button", { name: "更多" })).toBeTruthy();
  expect(screen.queryByText("XXXX-XXXX")).toBeNull();
  expect(screen.queryByRole("button", { name: "取消" })).toBeNull();
  expect(screen.getByRole("button", { name: "连接" })).toBeTruthy();
});

it("站点行只有「更多」：默认站点显示「默认」徽标，菜单含「默认」「断开」", async () => {
  const sites = [
    { name: "app", origin: application, isDefault: true },
    { name: "two", origin: "https://two.example.com", isDefault: false },
  ];
  const openArtifactSites = vi.fn(async (input: OpenArtifactSitesRequest) => {
    if (input.action === "default")
      return { sites: sites.map((s) => ({ ...s, isDefault: s.name === input.name })) };
    return { sites };
  });
  render(<ArtifactSitesSettings active client={{ openArtifactSites }} />);
  const first = within(await screen.findByRole("group", { name: application }));
  expect(first.getByText("默认")).toBeTruthy();
  expect(first.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["更多"]);
  const second = within(screen.getByRole("group", { name: "https://two.example.com" }));
  expect(second.queryByText("默认")).toBeNull();
  fireEvent.click(first.getByRole("button", { name: "更多" }));
  expect((screen.getByRole("menuitem", { name: "默认" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  const more = second.getByRole("button", { name: "更多" });
  fireEvent.click(more);
  fireEvent.click(screen.getByRole("menuitem", { name: "默认" }));
  await waitFor(() =>
    expect(openArtifactSites).toHaveBeenCalledWith({ action: "default", name: "two" }),
  );
});

it("拒绝断开时保留上游错误", async () => {
  const sites = [{ name: "app", origin: application, isDefault: true }];
  const openArtifactSites = vi.fn(async (input: OpenArtifactSitesRequest) => {
    if (input.action === "disconnect") throw new Error(conflict);
    return { sites };
  });
  const clearSiteCookies = vi.fn(async () => undefined);
  render(
    <ArtifactSitesSettings
      active
      client={{ openArtifactSites }}
      clearSiteCookies={clearSiteCookies}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "更多" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "断开" }));
  expect((await screen.findByRole("alert")).textContent).toBe(conflict);
  expect(screen.getByText(application)).toBeTruthy();
  expect(clearSiteCookies).not.toHaveBeenCalled();
});

it.each([false, true])("断开成功后按来源清除登录（清除失败：%s）", async (fails) => {
  const site = { name: "app", origin: application, isDefault: true };
  const clearError = "无法清除作品视图的站点登录状态";
  let sites = [site];
  const openArtifactSites = vi.fn(async (input: OpenArtifactSitesRequest) => {
    if (input.action === "disconnect") sites = [];
    return { sites };
  });
  const clearSiteCookies = vi.fn(async () => {
    expect(sites).toEqual([]);
    if (fails) return Promise.reject({ code: "artifact_view_failed", message: clearError });
  });
  render(
    <ArtifactSitesSettings
      active
      client={{ openArtifactSites }}
      clearSiteCookies={clearSiteCookies}
    />,
  );
  fireEvent.click(await screen.findByRole("button", { name: "更多" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "断开" }));
  await waitFor(() => expect(screen.queryByText(application)).toBeNull());
  expect(clearSiteCookies).toHaveBeenCalledExactlyOnceWith(application);
  if (fails) expect((await screen.findByRole("alert")).textContent).toBe(clearError);
  else expect(screen.queryByRole("alert")).toBeNull();
});

it("取消配对时不清除站点登录", async () => {
  const openArtifactSites = vi.fn(async (input: OpenArtifactSitesRequest) => {
    if (input.action === "connect") return { sites: [], pending: "app" };
    if (input.action === "wait") return new Promise<OpenArtifactSitesResult>(() => undefined);
    return { sites: [] };
  });
  const clearSiteCookies = vi.fn(async () => undefined);
  render(
    <ArtifactSitesSettings
      active
      client={{ openArtifactSites }}
      clearSiteCookies={clearSiteCookies}
    />,
  );
  const address = screen.getByRole("textbox", { name: "地址" });
  fireEvent.change(address, { target: { value: application } });
  fireEvent.submit(address);
  fireEvent.click(await screen.findByRole("button", { name: "取消" }));
  await screen.findByRole("button", { name: "连接" });
  expect(clearSiteCookies).not.toHaveBeenCalled();
});

it("登录页加载完成时保留原缩略图，返回作品后恢复捕获", async () => {
  let send: ((message: ArtifactViewMessage) => void) | undefined;
  const host: ArtifactViewHost = {
    create: async (_url, _origins, _bounds, onMessage) => {
      send = onMessage;
      return 1;
    },
    navigate: async () => undefined,
    setOrigins: async () => undefined,
    layout: async () => undefined,
    capture: vi.fn(async () => new Uint8Array()),
    destroy: async () => undefined,
  };
  const url = "open-artifact://artifact/art_thumbnail";
  const viewUrl = `${application}/a/art_thumbnail`;
  const api: ArtifactPaneApi = {
    openView: async () => ({
      id: "art_thumbnail",
      url,
      viewUrl,
      embedUrl: viewUrl,
      allowedOrigins: [application],
    }),
    closeView: async () => undefined,
    setTheme: async () => undefined,
    resolveLocalUrl: async () => ({ url, viewUrl }),
  };
  const saveArtifactThumbnail = vi.fn(async () => undefined);
  const onMetaChange = vi.fn();
  render(
    <ArtifactPane
      visible
      host={host}
      api={api}
      tab={{ kind: "artifact", id: "tab-1", title: "Test", artifactType: "page", url }}
      openExternal={vi.fn(async () => undefined)}
      thumbnail={{ id: "art_thumbnail", updatedAt: "2026-12-03" }}
      thumbnailApi={{ saveArtifactThumbnail }}
      onMetaChange={onMetaChange}
    />,
  );
  await waitFor(() => expect(send).toBeDefined());
  vi.useFakeTimers();
  try {
    await act(async () => send?.({ kind: "loading", loading: false, thumbnailAllowed: false }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(host.capture).not.toHaveBeenCalled();
    expect(saveArtifactThumbnail).not.toHaveBeenCalled();
    expect(onMetaChange).not.toHaveBeenCalled();

    await act(async () => {
      send?.({ kind: "title", title: "Updated work" });
      send?.({ kind: "loading", loading: false, thumbnailAllowed: true });
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(onMetaChange).toHaveBeenCalledExactlyOnceWith({ title: "Updated work" });
    expect(host.capture).toHaveBeenCalledExactlyOnceWith(1, "thumbnail");
  } finally {
    vi.useRealTimers();
  }
});

it.each(["会话", "Artifacts"])("%s 的作品视图把分享外链交给系统浏览器", async (surface) => {
  const url = "open-artifact://artifact/art_test";
  let send: ((message: ArtifactViewMessage) => void) | undefined;
  const host: ArtifactViewHost = {
    create: vi.fn(async (_url, _origins, _bounds, onMessage) => {
      send = onMessage;
      return 1;
    }),
    navigate: vi.fn(async () => undefined),
    setOrigins: vi.fn(async () => undefined),
    layout: vi.fn(async () => undefined),
    capture: vi.fn(async () => new Uint8Array()),
    destroy: vi.fn(async () => undefined),
  };
  const api: ArtifactPaneApi = {
    openView: async () => ({
      id: "art_test",
      url,
      embedUrl: "http://127.0.0.1:45678/a/art_test",
      viewUrl: `${application}/a/art_test`,
      allowedOrigins: ["http://127.0.0.1:45678", application],
    }),
    closeView: async () => undefined,
    setTheme: async () => undefined,
    resolveLocalUrl: async () => ({ url, viewUrl: `${application}/a/art_test` }),
  };
  const openExternal = vi.fn(async () => undefined);
  const tab = { kind: "artifact" as const, id: "tab-1", title: "Test", artifactType: "page", url };
  const item: PageLibraryItem = {
    kind: "artifact",
    sessionId: "test",
    sessionTitle: "Test",
    page: "art_test",
    title: "Test",
    ref: url,
    origin: { sessionId: "test", page: "art_test" },
    originKey: "artifact:art_test",
    version: 1,
    projectKey: "/test",
    updatedAt: "2026-12-01T00:00:00Z",
    file: "",
    hasUnresolvedComments: false,
    artifact: { id: "art_test", type: "page", url },
  };
  render(
    surface === "会话" ? (
      <ArtifactPane visible host={host} api={api} tab={tab} openExternal={openExternal} />
    ) : (
      <ArtifactViewer
        item={item}
        api={undefined}
        artifactHost={host}
        artifactApi={api}
        openExternal={openExternal}
        onClose={() => undefined}
        onOpenConversation={() => undefined}
      />
    ),
  );
  await waitFor(() => expect(send).toBeDefined());
  const shareLink = `${application}/s/example`;
  send?.({ kind: "newWindow", url: shareLink });
  expect(openExternal).toHaveBeenCalledWith(shareLink);
  expect(host.navigate).not.toHaveBeenCalled();
});
