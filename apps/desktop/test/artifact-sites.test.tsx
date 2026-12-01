// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

it("连接设置只显示现有控件文案，拒绝断开时保留上游错误", async () => {
  const sites = [{ name: "app", origin: application, isDefault: true }];
  let connected = false;
  const openArtifactSites = vi.fn(
    async (input: OpenArtifactSitesRequest): Promise<OpenArtifactSitesResult> => {
      if (input.action === "disconnect") throw new Error(conflict);
      if (input.action === "connect") return { sites: [], pending: "app" };
      if (input.action === "wait") connected = true;
      return { sites: connected ? sites : [] };
    },
  );
  const { container } = render(<ArtifactSitesSettings active client={{ openArtifactSites }} />);
  expect(container.textContent).toBe("Open Artifact地址连接");
  expect(container.querySelector("[placeholder], [title], .desc, p")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "地址" }), {
    target: { value: application },
  });
  fireEvent.click(screen.getByRole("button", { name: "连接" }));
  expect(openArtifactSites).toHaveBeenCalledWith({ action: "connect", address: application });
  fireEvent.click(await screen.findByRole("button", { name: "断开" }));
  expect((await screen.findByRole("alert")).textContent).toBe(conflict);
  expect(screen.getByText(application)).toBeTruthy();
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
