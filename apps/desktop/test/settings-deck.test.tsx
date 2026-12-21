import { useEffect, useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RpcClient } from "@nocturne/rpc/client";
import { SettingsDeck } from "../src/SettingsDeck";
import type { SettingsSection } from "../src/Sidebar";

afterEach(cleanup);

it("仅首次进入导入页才挂载来源列表，切回时保留同一页", () => {
  const client = {} as RpcClient;
  const deck = (page: SettingsSection) => (
    <SettingsDeck page={page} client={client} version={0}>
      {(name) => <span>{name}</span>}
    </SettingsDeck>
  );
  const view = render(deck("archive"));
  expect(screen.queryByText("import")).toBeNull();
  view.rerender(deck("import"));
  const list = screen.getByText("import");
  view.rerender(deck("archive"));
  view.rerender(deck("import"));
  expect(screen.getByText("import")).toBe(list);
});

it("进入设置区预加载每页；返回页面立即保留数据，并在后台刷新；配置变更失效所有页", () => {
  const loaded = vi.fn();
  function Probe({ name, version }: { name: string; version: number }) {
    const [value, setValue] = useState("旧数据");
    useEffect(() => {
      loaded(name, version);
    }, [name, version]);
    return (
      <button onClick={() => setValue("保存的新数据")}>
        {name}:{value}
      </button>
    );
  }
  const client = {} as RpcClient;
  const deck = (page: SettingsSection | null, version = 0, connection = client) => (
    <SettingsDeck page={page} client={connection} version={version}>
      {(name, revision) => <Probe name={name} version={revision} />}
    </SettingsDeck>
  );
  const view = render(deck(null));
  expect(loaded).not.toHaveBeenCalled();
  view.rerender(deck("general"));
  expect(loaded).toHaveBeenCalledTimes(21);
  expect(loaded.mock.calls.map((call) => call[0])).toContain("git");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("worktrees");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("memory");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("plugins");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("hooks");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("archive");
  expect(loaded.mock.calls.map((call) => call[0])).toContain("artifactSites");
  fireEvent.click(screen.getByRole("button", { name: "general:旧数据" }));
  view.rerender(deck("providers"));
  view.rerender(deck(null));
  view.rerender(deck("general"));
  expect(screen.getByRole("button", { name: "general:保存的新数据" })).toBeTruthy();
  const before = loaded.mock.calls.length;
  view.rerender(deck("general", 1));
  expect(loaded.mock.calls.length - before).toBe(21);
  view.rerender(deck("general", 1, {} as RpcClient));
  expect(screen.getByRole("button", { name: "general:旧数据" })).toBeTruthy();
  expect(within(view.container).queryByText("general:保存的新数据")).toBeNull();
});
