import { describe, expect, it } from "vitest";

import {
  createPrefsStore,
  migrateLegacyProjectOrder,
  outsideOpenable,
  PREFS_KEY,
} from "../src/prefs";

function memoryStorage(initial?: Record<string, string>): Storage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial ?? {}));
  return {
    data,
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k) => data.get(k) ?? null,
    key: (i) => [...data.keys()][i] ?? null,
    removeItem: (k) => {
      data.delete(k);
    },
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe("prefs store", () => {
  it("读写往返", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({ pinned: ["s1"], projects: ["Z:\\a"] });
    const store2 = createPrefsStore(storage);
    expect(store2.get()).toEqual({
      pinned: ["s1"],
      projects: ["Z:\\a"],
      hidden: [],
      projectSort: "manual",
      plainWorkspaces: [],
      fileOpenerMigrated: true,
    });
    expect(store2.persistent).toBe(true);
  });

  it("单独保存左侧栏宽度，读取时逐字段忽略非法值", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({ sidebarWidth: 312, panelWidth: 560, pinned: ["s1"] });
    expect(createPrefsStore(storage).get()).toMatchObject({
      sidebarWidth: 312,
      panelWidth: 560,
      pinned: ["s1"],
    });
    for (const sidebarWidth of ["312", -10, NaN, 401]) {
      storage.setItem(PREFS_KEY, JSON.stringify({ sidebarWidth, panelWidth: 560, pinned: ["s1"] }));
      const parsed = createPrefsStore(storage).get();
      expect(parsed.sidebarWidth).toBeUndefined();
      expect(parsed).toMatchObject({ panelWidth: 560, pinned: ["s1"] });
    }
  });

  it("设置 › 浏览器：打开方式与下载只存非缺省值，非法值按未设置处理", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({
      webLinkOpener: "panel",
      localLinkOpener: "panel",
      downloadAsk: false,
      downloadDir: "D:\\dl",
    });
    const back = createPrefsStore(storage).get();
    expect(back.webLinkOpener).toBe("panel");
    expect(back.localLinkOpener).toBe("panel");
    expect(back.downloadAsk).toBe(false);
    expect(back.downloadDir).toBe("D:\\dl");
    store.update({
      webLinkOpener: undefined,
      localLinkOpener: undefined,
      downloadAsk: undefined,
      downloadDir: undefined,
    });
    expect(storage.data.get(PREFS_KEY)).not.toMatch(/LinkOpener|download/);
    const bad = memoryStorage({
      [PREFS_KEY]: JSON.stringify({
        webLinkOpener: "system",
        localLinkOpener: 1,
        downloadAsk: true,
        downloadDir: "",
      }),
    });
    const parsed = createPrefsStore(bad).get();
    expect(parsed.webLinkOpener).toBeUndefined();
    expect(parsed.localLinkOpener).toBeUndefined();
    expect(parsed.downloadAsk).toBeUndefined();
    expect(parsed.downloadDir).toBeUndefined();
  });

  it("损坏 JSON 回退默认", () => {
    const store = createPrefsStore(memoryStorage({ [PREFS_KEY]: "{oops" }));
    expect(store.get()).toEqual({
      pinned: [],
      projects: [],
      hidden: [],
      projectSort: "manual",
      plainWorkspaces: [],
      fileOpenerMigrated: true,
    });
  });

  it("字段类型不对逐字段回退", () => {
    const store = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          pinned: "nope",
          projects: ["Z:\\ok"],
          hidden: [1],
        }),
      }),
    );
    expect(store.get()).toEqual({
      pinned: [],
      projects: ["Z:\\ok"],
      hidden: [],
      projectSort: "manual",
      plainWorkspaces: [],
      fileOpenerMigrated: true,
    });
  });

  it("projectSort 读写往返；非法值回退默认", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({ projectSort: "name" });
    expect(createPrefsStore(storage).get().projectSort).toBe("name");
    const bad = createPrefsStore(
      memoryStorage({ [PREFS_KEY]: JSON.stringify({ projectSort: "size" }) }),
    );
    expect(bad.get().projectSort).toBe("manual");
  });

  it("projectOrder 读写往返；缺字段为 undefined，类型不对回退空数组", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    expect(store.get().projectOrder).toBeUndefined();
    store.update({ projectSort: "activity", projectOrder: ["z:\\b", "z:\\a"] });
    const again = createPrefsStore(storage).get();
    expect(again.projectOrder).toEqual(["z:\\b", "z:\\a"]);
    expect(again.projectSort).toBe("activity");
    for (const bad of ["nope", [1, "x"], null]) {
      const store2 = createPrefsStore(
        memoryStorage({ [PREFS_KEY]: JSON.stringify({ projectOrder: bad }) }),
      );
      expect(store2.get().projectOrder).toEqual([]);
    }
  });

  it("collapsedProjects 保留旧键，非字符串数组整项回退为空", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    expect(store.get().collapsedProjects).toBeUndefined();
    store.update({ collapsedProjects: ["z:\\a", "z:\\old"] });
    const restored = createPrefsStore(storage);
    expect(restored.get().collapsedProjects).toEqual(["z:\\a", "z:\\old"]);
    restored.get().collapsedProjects?.pop();
    expect(restored.get().collapsedProjects).toEqual(["z:\\a", "z:\\old"]);
    for (const bad of ["nope", ["z:\\a", 1], null]) {
      const invalid = memoryStorage({ [PREFS_KEY]: JSON.stringify({ collapsedProjects: bad }) });
      expect(createPrefsStore(invalid).get().collapsedProjects).toEqual([]);
    }
  });

  it("旧数据（无 projectOrder）迁移：activity 改 manual、name 保留，顺序取升级前最近活动顺序", () => {
    const legacy = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ pinned: [], projects: [], projectSort: "activity" }),
      }),
    ).get();
    expect(legacy.projectSort).toBe("activity");
    expect(migrateLegacyProjectOrder(legacy, ["z:\\b", "z:\\a"])).toEqual({
      projectSort: "manual",
      projectOrder: ["z:\\b", "z:\\a"],
    });
    expect(migrateLegacyProjectOrder({ projectSort: "name" }, ["z:\\a"])).toEqual({
      projectSort: "name",
      projectOrder: ["z:\\a"],
    });
  });

  it("已有 projectOrder 时不迁移，用户选的「最近活动」保留", () => {
    const store = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ projectSort: "activity", projectOrder: ["z:\\a"] }),
      }),
    );
    const prefs = store.get();
    expect(prefs.projectSort).toBe("activity");
    expect(migrateLegacyProjectOrder(prefs, ["z:\\x"])).toBeNull();
    // 空数组也算已有字段
    expect(migrateLegacyProjectOrder({ projectSort: "activity", projectOrder: [] }, [])).toBeNull();
  });

  it("lastEffort 读写往返；非字符串字段按未设置处理", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    expect(store.get().lastEffort).toBeUndefined();
    store.update({ lastEffort: "high" });
    expect(createPrefsStore(storage).get().lastEffort).toBe("high");
    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ lastEffort: 3, pinned: ["s1"] }),
      }),
    );
    expect(bad.get().lastEffort).toBeUndefined();
    expect(bad.get().pinned).toEqual(["s1"]);
  });

  it("旧数据含 lastProject 字段时正常读取（该字段已废弃）", () => {
    const store = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          pinned: ["s1"],
          projects: ["Z:\\a"],
          hidden: [],
          lastProject: "Z:\\a",
        }),
      }),
    );
    expect(store.get()).toEqual({
      pinned: ["s1"],
      projects: ["Z:\\a"],
      hidden: [],
      projectSort: "manual",
      plainWorkspaces: [],
      fileOpenerMigrated: true,
    });
  });

  it("theme / plainWorkspace / plainWorkspaces 读写往返；非法值按未设置处理", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({ theme: "dark", plainWorkspace: "D:\\chat", plainWorkspaces: ["C:\\old"] });
    const reread = createPrefsStore(storage).get();
    expect(reread.theme).toBe("dark");
    expect(reread.plainWorkspace).toBe("D:\\chat");
    expect(reread.plainWorkspaces).toEqual(["C:\\old"]);
    // 改回跟随系统：键被删掉
    store.update({ theme: undefined });
    expect(createPrefsStore(storage).get().theme).toBeUndefined();
    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ theme: "sepia", plainWorkspace: "  ", plainWorkspaces: "x" }),
      }),
    );
    expect(bad.get().theme).toBeUndefined();
    expect(bad.get().plainWorkspace).toBeUndefined();
    expect(bad.get().plainWorkspaces).toEqual([]);
  });

  it("getItem 抛错时用默认值", () => {
    const storage = memoryStorage();
    storage.getItem = () => {
      throw new Error("denied");
    };
    const store = createPrefsStore(storage);
    expect(store.get().pinned).toEqual([]);
  });

  it("setItem 抛错时内存值仍生效、persistent 为 false", () => {
    const storage = memoryStorage();
    storage.setItem = () => {
      throw new Error("denied");
    };
    const store = createPrefsStore(storage);
    store.update({ pinned: ["s1"] });
    expect(store.get().pinned).toEqual(["s1"]);
    expect(store.persistent).toBe(false);
  });

  it("storage 为 undefined 时可用", () => {
    const store = createPrefsStore(undefined);
    store.update({ pinned: ["s1"] });
    expect(store.get().pinned).toEqual(["s1"]);
    expect(store.persistent).toBe(false);
  });

  it("更新相关字段：读写往返、损坏回退、逐字段互不影响", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({
      autoUpdate: false,
      lastUpdateCheck: 1_700_000_000_000,
      pendingUpdate: { version: "0.6.0", notes: "修好了一些事" },
    });
    const reread = createPrefsStore(storage).get();
    expect(reread.autoUpdate).toBe(false);
    expect(reread.lastUpdateCheck).toBe(1_700_000_000_000);
    expect(reread.pendingUpdate).toEqual({ version: "0.6.0", notes: "修好了一些事" });

    // 损坏字段回退默认；notes 非字符串归一为 null
    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          autoUpdate: "yes",
          lastUpdateCheck: "昨天",
          pendingUpdate: { version: "0.6.0", notes: 42 },
        }),
      }),
    ).get();
    expect(bad.autoUpdate).toBeUndefined();
    expect(bad.lastUpdateCheck).toBeUndefined();
    expect(bad.pendingUpdate).toEqual({ version: "0.6.0", notes: null });

    // pendingUpdate.changelog 往返并过滤不合格条目
    store.update({
      pendingUpdate: {
        version: "0.6.0",
        notes: "n",
        changelog: [
          { version: "0.6.0", notes: "新版" },
          { version: "0.5.5", notes: null },
        ],
      },
    });
    expect(createPrefsStore(storage).get().pendingUpdate?.changelog).toEqual([
      { version: "0.6.0", notes: "新版" },
      { version: "0.5.5", notes: null },
    ]);
    const mixed = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          pendingUpdate: {
            version: "0.6.0",
            notes: "n",
            changelog: [{ version: "0.6.0", notes: "ok" }, { version: 1, notes: "bad" }, "bad"],
          },
        }),
      }),
    ).get();
    expect(mixed.pendingUpdate?.changelog).toEqual([{ version: "0.6.0", notes: "ok" }]);
  });

  it("右侧面板：开关、宽度、概览、标签读写往返；损坏的标签逐项丢弃", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({
      panelOpen: true,
      panelWidth: 600,
      overviewOpen: true,
      panelTabs: [
        { id: "c", kind: "changes" },
        {
          id: "f",
          kind: "file",
          workspace: "Z:\\p",
          absolutePath: "Z:\\p\\a.ts",
          line: 3,
        },
      ],
      panelActiveTab: "f",
    });
    const reread = createPrefsStore(storage).get();
    expect(reread.panelOpen).toBe(true);
    expect(reread.panelWidth).toBe(600);
    expect(reread.overviewOpen).toBe(true);
    expect(reread.panelTabs?.map((tab) => tab.id)).toEqual(["c", "f"]);
    expect(reread.panelActiveTab).toBe("f");

    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          panelOpen: "yes",
          panelWidth: "wide",
          panelTabs: [
            { id: "x", kind: "file" },
            { id: "c1", kind: "changes" },
            { id: "c2", kind: "changes" },
            { id: "n", kind: "new" },
          ],
        }),
      }),
    ).get();
    expect(bad.panelOpen).toBeUndefined();
    expect(bad.panelWidth).toBeUndefined();
    // 文件缺字段丢弃；变更只留一个；新标签页不存
    expect(bad.panelTabs).toEqual([{ id: "c1", kind: "changes" }]);
  });

  it("按会话的面板读写往返；迁移完成后不再读旧全局字段；损坏的会话整条丢弃", () => {
    const storage = memoryStorage();
    createPrefsStore(storage).update({
      panelSessions: {
        a: {
          open: true,
          tabs: [{ id: "c", kind: "changes" }],
          activeTab: "c",
          treeWidth: 333,
          wrap: false,
        },
        b: { tabs: [] },
      },
      panelSessionsMigrated: true,
      panelTabs: [{ id: "old", kind: "changes" }],
    });
    const reread = createPrefsStore(storage).get();
    expect(reread.panelSessions?.a).toEqual({
      open: true,
      tabs: [{ id: "c", kind: "changes" }],
      activeTab: "c",
      treeWidth: 333,
      wrap: false,
    });
    expect(reread.panelSessions?.b).toEqual({ tabs: [] });
    expect(reread.panelSessionsMigrated).toBe(true);
    expect(reread.panelTabs).toBeUndefined();

    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          panelSessions: { a: "x", b: { tabs: "no", treeWidth: 9999 }, "": { tabs: [] } },
        }),
      }),
    ).get();
    expect(bad.panelSessions).toEqual({ b: { tabs: [], treeWidth: 420 } });
  });

  it("默认打开方式：缺省为面板；旧选择一次性迁移到面板，之后改回 VS Code 保留", () => {
    // 升级前存的是 VS Code：没有迁移标记，回到缺省（面板）并写回标记
    const storage = memoryStorage({ [PREFS_KEY]: JSON.stringify({ fileOpener: "vscode" }) });
    const first = createPrefsStore(storage);
    expect(first.get().fileOpener).toBeUndefined();
    expect(first.get().fileOpenerMigrated).toBe(true);
    const saved = JSON.parse(storage.data.get(PREFS_KEY) ?? "{}") as Record<string, unknown>;
    expect(saved.fileOpenerMigrated).toBe(true);
    expect(saved).not.toHaveProperty("fileOpener");
    // 迁移后用户再改回 VS Code：重启（多次）后保留
    first.update({ fileOpener: "vscode" });
    expect(createPrefsStore(storage).get().fileOpener).toBe("vscode");
    expect(createPrefsStore(storage).get().fileOpener).toBe("vscode");
    // system / cursor 同样迁移
    for (const old of ["system", "cursor"]) {
      const legacy = createPrefsStore(
        memoryStorage({ [PREFS_KEY]: JSON.stringify({ fileOpener: old }) }),
      );
      expect(legacy.get().fileOpener).toBeUndefined();
    }
    // 迁移后的非法值按缺省处理
    const bad = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ fileOpener: "notepad", fileOpenerMigrated: true }),
      }),
    );
    expect(bad.get().fileOpener).toBeUndefined();
  });
});

describe("工作区外文件的左键", () => {
  it("系统默认程序只开菜单；面板与检测到的编辑器直接打开；没检测到的编辑器也只开菜单", () => {
    const none = { vscode: false, cursor: false };
    const both = { vscode: true, cursor: true };
    expect(outsideOpenable("system", both)).toBe(false);
    expect(outsideOpenable("panel", none)).toBe(true);
    expect(outsideOpenable("vscode", both)).toBe(true);
    expect(outsideOpenable("vscode", none)).toBe(false);
    expect(outsideOpenable("cursor", { vscode: true, cursor: false })).toBe(false);
  });
});

describe("外观：字体与字号", () => {
  it("存取往返；恢复默认（写 undefined）后不再存这个字段", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({ uiFont: "Segoe UI", codeFont: "Fira Code", fontSize: 18 });
    const again = createPrefsStore(storage).get();
    expect([again.uiFont, again.codeFont, again.fontSize]).toEqual(["Segoe UI", "Fira Code", 18]);
    store.update({ fontSize: undefined, uiFont: undefined });
    const raw = JSON.parse(storage.data.get(PREFS_KEY) ?? "{}") as Record<string, unknown>;
    expect("fontSize" in raw).toBe(false);
    expect("uiFont" in raw).toBe(false);
    expect(raw.codeFont).toBe("Fira Code");
  });

  it("字号只认 12–20 的整数，字体名只认非空字符串", () => {
    for (const [fontSize, kept] of [
      [12, 12],
      [20, 20],
      [11, undefined],
      [21, undefined],
      [15.5, undefined],
      ["16", undefined],
    ] as const) {
      const store = createPrefsStore(
        memoryStorage({ [PREFS_KEY]: JSON.stringify({ fontSize, uiFont: "  ", codeFont: 3 }) }),
      );
      expect(store.get().fontSize).toBe(kept);
      expect(store.get().uiFont).toBeUndefined();
      expect(store.get().codeFont).toBeUndefined();
    }
  });

  it("缓存自定义主题 id 与三色并兼容旧 prefs 字符串预设", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    const custom = {
      id: "c-fog",
      name: "雾蓝",
      bg: "#f6f8fa",
      text: "#16202a",
      accent: "#2f6db5",
    };
    store.update({ themePreset: "c-fog", customTheme: custom });
    expect(createPrefsStore(storage).get()).toMatchObject({
      themePreset: "c-fog",
      customTheme: custom,
    });

    // 切回内置预设后清掉 customTheme
    store.update({ themePreset: "paper", customTheme: undefined });
    const reread = createPrefsStore(storage).get();
    expect(reread.themePreset).toBe("paper");
    expect(reread.customTheme).toBeUndefined();

    // 旧 prefs 只有 string id 时照常读取；失配或损坏的 customTheme 回退工作台
    const legacy = createPrefsStore(
      memoryStorage({ [PREFS_KEY]: JSON.stringify({ themePreset: "celadon" }) }),
    ).get();
    expect(legacy.themePreset).toBe("celadon");
    expect(legacy.customTheme).toBeUndefined();

    const mismatched = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({ themePreset: "c-other", customTheme: custom }),
      }),
    ).get();
    expect(mismatched.themePreset).toBe("workbench");
    expect(mismatched.customTheme).toBeUndefined();
  });

  it("reduceMotion 只认布尔 true；其他值丢弃，关时移除字段", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    expect(store.get().reduceMotion).toBeUndefined();
    store.update({ reduceMotion: true });
    expect(createPrefsStore(storage).get().reduceMotion).toBe(true);
    store.update({ reduceMotion: undefined });
    const raw = JSON.parse(storage.data.get(PREFS_KEY) ?? "{}") as Record<string, unknown>;
    expect("reduceMotion" in raw).toBe(false);
    expect(createPrefsStore(storage).get().reduceMotion).toBeUndefined();

    for (const invalid of [false, "true", 1, null, {}]) {
      const parsed = createPrefsStore(
        memoryStorage({ [PREFS_KEY]: JSON.stringify({ reduceMotion: invalid }) }),
      ).get();
      expect(parsed.reduceMotion).toBeUndefined();
    }
  });

  it("todosCollapsed 与 todosCollapsedSessions 读写往返，损坏项逐条丢弃", () => {
    const storage = memoryStorage();
    const store = createPrefsStore(storage);
    store.update({
      todosCollapsed: true,
      todosCollapsedSessions: { a: true, b: false },
    });
    const reread = createPrefsStore(storage);
    expect(reread.get().todosCollapsed).toBe(true);
    expect(reread.get().todosCollapsedSessions).toEqual({ a: true, b: false });
    // 修改返回值不影响内部状态
    const copy = reread.get().todosCollapsedSessions;
    if (copy !== undefined) copy.a = false;
    expect(reread.get().todosCollapsedSessions?.a).toBe(true);

    // 损坏项逐条过滤，空键与非布尔丢弃，整体类型不对回退 undefined
    const mixed = createPrefsStore(
      memoryStorage({
        [PREFS_KEY]: JSON.stringify({
          todosCollapsed: "yes",
          todosCollapsedSessions: { a: true, b: "no", "": true, c: false, d: 1 },
        }),
      }),
    ).get();
    expect(mixed.todosCollapsed).toBeUndefined();
    expect(mixed.todosCollapsedSessions).toEqual({ a: true, c: false });

    for (const bad of ["nope", [true], null, 42, {}]) {
      const parsed = createPrefsStore(
        memoryStorage({ [PREFS_KEY]: JSON.stringify({ todosCollapsedSessions: bad }) }),
      ).get();
      expect(parsed.todosCollapsedSessions).toBeUndefined();
    }
  });
});
