import type { ArtifactChoices } from "@nocturne/core/protocol";
import { RpcError } from "@nocturne/rpc/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ImageViewerProvider } from "../src/ImageViewer";
import { ArtifactEntryRow } from "../src/InlinePage";
import { ChoiceProvider, fitComment, zoomScale } from "../src/web/ChoicePage";
import type { PhoneSessions } from "../src/web/sessions";

const group = {
  name: "列表",
  width: 360,
  height: 266,
  items: [
    { name: "表格", type: "html" as const },
    { name: "按天分组", type: "html" as const },
  ],
};

it("同宽、宽屏、长页和低分辨率图片各自保留缩放边界", () => {
  expect(zoomScale(390, 710, group)).toBeCloseTo(390 / 360);
  expect(zoomScale(390, 710, { ...group, width: 110 })).toBe(2);
  expect(zoomScale(390, 710, { ...group, width: 1280, height: 760 })).toBeCloseTo(710 / 760);
  expect(zoomScale(390, 710, { ...group, width: 1280, height: 2200 })).toBe(0.6);
  expect(zoomScale(390, 710, group, 180)).toBe(0.5);
});

it("两组共用 4096 字节，不拆开 emoji，未选组预留最长方案名", () => {
  const page: ArtifactChoices = {
    kind: "options",
    title: "账单",
    ownerHere: true,
    canSubmit: true,
    groups: [group, { ...group, name: "汇总" }],
  };
  const rows = [
    { choice: 0, comment: "已选" },
    { choice: -1, comment: "" },
  ];
  const family = "👩‍👧";
  const prefix = "x".repeat(
    4096 - new TextEncoder().encode("列表：表格。已选。\n汇总：按天分组。" + family + "。").length,
  );
  const text = prefix + family + family;
  expect(fitComment(page, rows, 1, text, text.length)).toBe(prefix + family);
});

it("旧卡片直接提示在桌面打开，旧电脑没有方法时带标记的卡片也退回提示", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const read = vi.fn().mockRejectedValue(new RpcError("method_not_found", "", -32601));
  const sessions = {
    client: { runtime: { readArtifactChoices: read } },
  } as unknown as PhoneSessions;
  const artifact = { title: "列表", id: "a", type: "page", url: "open-artifact://artifact/a" };
  try {
    await act(() =>
      root.render(
        <ImageViewerProvider>
          <ChoiceProvider sessions={sessions} hostId="pc" sessionId="sid">
            <ArtifactEntryRow remote artifact={artifact} />
            <ArtifactEntryRow remote artifact={{ ...artifact, mobileChoices: true }} />
          </ChoiceProvider>
        </ImageViewerProvider>,
      ),
    );
    expect(document.body.textContent?.match(/请在桌面端打开/g)).toHaveLength(1);
    await act(async () => document.querySelector<HTMLButtonElement>(".choice-entry")?.click());
    expect(read).toHaveBeenCalledWith({ sessionId: "sid", artifactId: "a" });
    expect(document.body.textContent?.match(/请在桌面端打开/g)).toHaveLength(2);
  } finally {
    await act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
