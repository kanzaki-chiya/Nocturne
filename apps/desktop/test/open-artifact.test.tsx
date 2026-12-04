// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageLibraryItem } from "@nocturne/core/protocol";

import { ArtifactPane } from "../src/ArtifactPane";
import type { ArtifactViewHost, ArtifactViewMessage } from "../src/host";
import { ArtifactEntryRow } from "../src/InlinePage";
import { PageLibraryPage, type PageLibraryApi } from "../src/PageLibraryPage";
import { parseStoredTabs, storedTabs, type PanelTab } from "../src/side-panel";

afterEach(() => {
  cleanup();
});

describe("Open Artifact UI & persistence (ADR-0125)", () => {
  it("桌面端作品卡可点击打开右侧编辑器；移动端只显示作品信息与桌面打开提示且不暴露回环地址", () => {
    const onOpen = vi.fn();
    const artifact = {
      url: "open-artifact://artifact/design-42",
      id: "design-42",
      title: "双方案设计稿",
      type: "design",
      summary: "2 个画板",
    };

    const { unmount } = render(
      <ArtifactEntryRow artifact={artifact} active={false} onOpenInPanel={onOpen} />,
    );
    const btn = screen.getByRole("button", { name: /双方案设计稿/ });
    expect(btn.textContent).toContain("Design");
    fireEvent.click(btn);
    expect(onOpen).toHaveBeenCalledTimes(1);
    unmount();

    // 移动端（remote=true）：不可点击、提示桌面打开、无 127.0.0.1
    const { container } = render(
      <ArtifactEntryRow artifact={artifact} remote onOpenInPanel={onOpen} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.textContent).toContain("双方案设计稿");
    expect(container.textContent).toContain("Design");
    expect(container.textContent).toContain("请在桌面端打开");
    expect(container.innerHTML).not.toContain("127.0.0.1");
    expect(container.innerHTML).not.toContain("localhost");
  });

  it("页面库同库展示旧 HTML 页面与新 Open Artifact 作品并支持按类型检索与打开", async () => {
    const items: PageLibraryItem[] = [
      {
        kind: "artifact",
        origin: { sessionId: "s-1", page: "artifact-design-42" },
        originKey: "artifact:design-42",
        page: "artifact-design-42",
        ref: "open-artifact://artifact/design-42",
        title: "交互设计稿",
        version: 1,
        sessionId: "s-1",
        sessionTitle: "产品改版",
        projectKey: "/repo",
        updatedAt: "2026-11-26T10:00:00.000Z",
        file: "",
        hasUnresolvedComments: false,
        artifact: {
          url: "open-artifact://artifact/design-42",
          id: "design-42",
          type: "design",
          summary: "2 个画板",
        },
      },
      {
        kind: "page",
        origin: { sessionId: "s-legacy", page: "page-1" },
        originKey: "s-legacy/page-1",
        page: "page-1",
        ref: "s-legacy/page-1",
        title: "旧版报表页",
        version: 3,
        sessionId: "s-legacy",
        sessionTitle: "历史报表",
        projectKey: "/repo",
        updatedAt: "2026-11-25T10:00:00.000Z",
        file: "att-1.html",
        hasUnresolvedComments: false,
      },
    ];

    const api: PageLibraryApi = {
      listPageProjects: async () => ({
        currentProjectKey: "/repo",
        currentProjectName: "repo",
        currentProjectIsDefault: false,
        projects: [
          {
            key: "/repo",
            name: "repo",
            isDefault: false,
            pageCount: 2,
            updatedAt: "2026-11-26T10:00:00.000Z",
          },
        ],
      }),
      listPages: async () => ({
        projectKey: "/repo",
        items,
      }),
    };
    const opened: PageLibraryItem[] = [];

    render(
      <PageLibraryPage
        api={api}
        projectKey=""
        onSelectProject={() => undefined}
        pinnedOriginKeys={new Set()}
        onPin={() => undefined}
        onUnpin={() => undefined}
        onOpenPage={(item) => opened.push(item)}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("交互设计稿")).toBeTruthy();
      expect(screen.getByText("旧版报表页")).toBeTruthy();
    });

    // 点卡片在主区打开查看器，再点「对话」跳回所在会话
    fireEvent.click(screen.getByText("交互设计稿"));
    expect(screen.getByRole("region", { name: "交互设计稿" })).toBeTruthy();
    expect(opened).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "对话" }));
    expect(opened[0]?.kind).toBe("artifact");
    expect(opened[0]?.ref).toBe("open-artifact://artifact/design-42");

    // Esc 返回网格，按类型过滤只显示 design 作品
    fireEvent.keyDown(window, { key: "Escape" });
    const search = screen.getByRole("searchbox", { name: "搜索" });
    fireEvent.change(search, { target: { value: "design" } });
    expect(screen.getByText("交互设计稿")).toBeTruthy();
    expect(screen.queryByText("旧版报表页")).toBeNull();
  });

  it("右侧面板标签持久化只保存稳定 open-artifact:// 标识，过滤非法地址并按 URL 去重", () => {
    const tabs: PanelTab[] = [
      {
        id: "t1",
        kind: "artifact",
        url: "open-artifact://artifact/p1",
        title: "产品首页",
        artifactType: "page",
      },
    ];
    const saved = storedTabs(tabs);
    expect(saved).toEqual([
      {
        id: "t1",
        kind: "artifact",
        url: "open-artifact://artifact/p1",
        title: "产品首页",
        artifactType: "page",
      },
    ]);

    const parsed = parseStoredTabs([
      ...saved,
      {
        id: "t2",
        kind: "artifact",
        url: "open-artifact://artifact/p1",
        title: "重复",
        artifactType: "page",
      },
      {
        id: "t3",
        kind: "artifact",
        url: "http://127.0.0.1:41234/a/p1",
        title: "非法回环",
        artifactType: "page",
      },
    ]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual(saved[0]);
  });

  it("放映时跳过浮层截图，切换标签仍可隐藏作品视图", async () => {
    const rect = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(10, 10, 400, 300));
    try {
      let receive: (message: ArtifactViewMessage) => void = () => undefined;
      const host = {
        create: vi.fn<ArtifactViewHost["create"]>(async (_url, _origins, _bounds, onMessage) => {
          receive = onMessage;
          return 7;
        }),
        navigate: vi.fn(async () => undefined),
        setOrigins: vi.fn(async () => undefined),
        layout: vi.fn(async () => undefined),
        capture: vi.fn(() => new Promise<Uint8Array>(() => undefined)),
        destroy: vi.fn(async () => undefined),
      } satisfies ArtifactViewHost;
      const url = "open-artifact://artifact/slides";
      const viewUrl = "http://127.0.0.1:41000/a/slides";
      const api = {
        openView: async () => ({
          url,
          id: "slides",
          viewUrl,
          embedUrl: viewUrl,
          allowedOrigins: [],
        }),
        closeView: async () => undefined,
        setTheme: async () => undefined,
        resolveLocalUrl: async () => ({ url: "", viewUrl: "" }),
      };
      const onNewTab = vi.fn();
      const pane = (visible: boolean, overlay: boolean) => (
        <>
          <ArtifactPane
            tab={{
              id: "slides",
              kind: "artifact",
              url,
              title: "幻灯片",
              artifactType: "slides",
            }}
            visible={visible}
            host={host}
            api={api}
            openExternal={async () => undefined}
            onNewTab={onNewTab}
          />
          {overlay && <div role="menu" />}
        </>
      );
      const { rerender, unmount } = render(pane(true, false));
      await waitFor(() => expect(host.layout).toHaveBeenCalledWith(7, expect.anything()));
      host.layout.mockClear();

      act(() => receive({ kind: "fullscreen", on: true }));
      rerender(pane(true, true));
      await act(async () => undefined);
      expect(host.capture).not.toHaveBeenCalled();
      expect(host.layout).not.toHaveBeenCalledWith(7, null);

      act(() => receive({ kind: "fullscreen", on: false }));
      expect(host.capture).toHaveBeenCalledWith(7);
      act(() => receive({ kind: "fullscreen", on: true }));
      act(() => receive({ kind: "newTab" }));
      expect(onNewTab).toHaveBeenCalledOnce();
      rerender(pane(false, false));
      expect(host.layout).toHaveBeenLastCalledWith(7, null);
      unmount();
      expect(host.destroy).toHaveBeenCalledWith(7);
    } finally {
      rect.mockRestore();
    }
  });
});
