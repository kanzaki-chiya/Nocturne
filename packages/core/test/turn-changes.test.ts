import { mkdtempSync, realpathSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntime, FakeProvider, createPlatform } from "../src/index.js";
import { createCheckpointRecorder } from "../src/session/checkpoints.js";
import { createTurnChanges } from "../src/session/turn-changes.js";
import { lastFileStates } from "../src/session/rewind.js";
import { internalSession } from "./internal-session.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function setup() {
  const platform = createPlatform();
  const root = await platform.resolveReal(
    realpathSync(mkdtempSync(path.join(tmpdir(), "nct-changes-"))),
  );
  roots.push(root);
  const sessionsDir = path.join(root, "sessions");
  const runtime = await createRuntime({
    cwd: root,
    sessionsDir,
    providers: [new FakeProvider({})],
  });
  const session = await runtime.createSession({ model: "fake/fake-1" });
  const s = internalSession(session);
  const record = createCheckpointRecorder(s, platform, sessionsDir);
  const user = () =>
    s.emit("message.user", { messageId: "u", content: [{ type: "text", text: "change" }] });
  const edit = async (name: string, text: string | Uint8Array | null) => {
    const target = path.join(root, name);
    const subjects = [{ kind: "edit" as const, target }];
    await record("before", name, subjects, session.id);
    if (text === null) unlinkSync(target);
    else writeFileSync(target, text);
    await record("after", name, subjects, session.id);
  };
  return { root, sessionsDir, platform, runtime, session, s, user, edit };
}

it("同轮两次编辑取净值；两轮归属与后续工具改动不误报 external，计数缓存仍重查磁盘", async () => {
  const h = await setup();
  try {
    writeFileSync(path.join(h.root, "a"), "old\n");
    const first = await h.user();
    await h.edit("a", "middle\nextra\n");
    await h.edit("a", "final\n");
    const second = await h.user();
    await h.edit("a", "later\n");
    await h.edit("b", "new\n");
    const changes = await h.session.turnChanges();
    expect(changes).toEqual([
      {
        seq: first.seq,
        files: [
          {
            path: path.join(h.root, "a"),
            status: "modified",
            added: 1,
            removed: 1,
            restorable: true,
            external: false,
          },
        ],
        untrackedCalls: 0,
        untrackedByKind: [],
      },
      {
        seq: second.seq,
        files: [
          {
            path: path.join(h.root, "a"),
            status: "modified",
            added: 1,
            removed: 1,
            restorable: true,
            external: false,
          },
          {
            path: path.join(h.root, "b"),
            status: "added",
            added: 1,
            removed: 0,
            restorable: true,
            external: false,
          },
        ],
        untrackedCalls: 0,
        untrackedByKind: [],
      },
    ]);
    console.log("turnChanges two-round JSON:", JSON.stringify(changes));
    const query = createTurnChanges(h.s, h.platform, h.sessionsDir);
    expect(await query.changes()).toEqual(changes);
    const read = vi.spyOn(h.platform.fs, "readFile");
    await query.changes();
    expect(read.mock.calls.every(([file]) => !file.includes("checkpoints"))).toBe(true);
    writeFileSync(path.join(h.root, "a"), "external");
    expect(
      (await h.session.turnChanges()).every(
        (t) => t.files.find((f) => f.path.endsWith("a"))?.external,
      ),
    ).toBe(true);
    expect(await h.session.turnChangeDiff(first.seq, path.join(h.root, "a"))).toEqual({
      diff: "@@ -1,1 +1,1 @@\n-old\n+final",
    });
  } finally {
    await h.session.close();
  }
});

it.each(["files", "both"] as const)(
  "两轮同文件，%s 回退第二轮后两处不误报；外部再修改均报告",
  async (mode) => {
    const h = await setup();
    try {
      writeFileSync(path.join(h.root, "a"), "before\n");
      const first = await h.user();
      await h.edit("a", "first\n");
      const second = await h.user();
      await h.edit("a", "second\n");
      expect(await h.session.rewind(second.seq, mode)).toEqual([
        { path: path.join(h.root, "a"), result: "restored" },
      ]);
      const change = (await h.session.turnChanges()).find((t) => t.seq === first.seq);
      const target = (await h.session.rewindTargets()).find((t) => t.seq === first.seq);
      expect(change?.files[0]?.external).toBe(false);
      expect(target?.files[0]?.external).toBe(false);
      writeFileSync(path.join(h.root, "a"), "outside\n");
      expect(
        (await h.session.turnChanges()).find((t) => t.seq === first.seq)?.files[0]?.external,
      ).toBe(true);
      expect(
        (await h.session.rewindTargets()).find((t) => t.seq === first.seq)?.files[0]?.external,
      ).toBe(true);
    } finally {
      await h.session.close();
    }
  },
);

it.each(["skipped", "failed"] as const)("回退结果 %s 保留原基准，两处规则一致", async (result) => {
  const h = await setup();
  try {
    writeFileSync(path.join(h.root, "a"), "before\n");
    const first = await h.user();
    await h.edit("a", "first\n");
    const second = await h.user();
    await h.edit("a", "second\n");
    const before = lastFileStates(h.session.durableEvents(), h.platform);
    await h.s.emit("session.rewound", {
      targetSeq: second.seq,
      mode: "files",
      files: [{ path: path.join(h.root, "a"), result }],
    });
    expect(lastFileStates(h.session.durableEvents(), h.platform)).toEqual(before);
    expect(
      (await h.session.turnChanges()).find((t) => t.seq === first.seq)?.files[0]?.external,
    ).toBe(false);
    expect(
      (await h.session.rewindTargets()).find((t) => t.seq === first.seq)?.files[0]?.external,
    ).toBe(false);
  } finally {
    await h.session.close();
  }
});

it("回退 deleted 后文件不存在时不误报；仅对话回退不改变文件基准", async () => {
  const h = await setup();
  try {
    const first = await h.user();
    await h.edit("a", "new\n");
    const states = lastFileStates(h.session.durableEvents(), h.platform);
    await h.s.emit("session.rewound", { targetSeq: first.seq, mode: "conversation", files: [] });
    expect(lastFileStates(h.session.durableEvents(), h.platform)).toEqual(states);
    const second = await h.user();
    await h.edit("b", "new\n");
    const results = await h.session.rewind(second.seq, "files");
    expect(results).toEqual([{ path: path.join(h.root, "b"), result: "deleted" }]);
    expect(
      (await h.session.turnChanges()).find((t) => t.seq === second.seq)?.files[0]?.external,
    ).toBe(false);
    expect(
      (await h.session.rewindTargets())
        .find((t) => t.seq === second.seq)
        ?.files.every((f) => !f.external),
    ).toBe(true);
    expect(
      lastFileStates(h.session.durableEvents(), h.platform).get(
        h.platform.paths.canonicalize(path.join(h.root, "b")),
      ),
    ).toBeNull();
  } finally {
    await h.session.close();
  }
});

it("新增、删除与改回原文；去 BOM，空轮省略", async () => {
  const h = await setup();
  try {
    writeFileSync(path.join(h.root, "deleted"), "old\n");
    writeFileSync(path.join(h.root, "back"), "old\n");
    const u = await h.user();
    await h.edit("new", "new\n");
    await h.edit("deleted", null);
    await h.edit("back", "changed\n");
    await h.edit("back", "old\n");
    const [turn] = await h.session.turnChanges();
    expect(turn?.files.map((f) => f.status)).toEqual(["added", "deleted"]);
    await expect(h.session.turnChangeDiff(u.seq, path.join(h.root, "back"))).rejects.toMatchObject({
      code: "invalid_command",
    });
    await h.user();
    writeFileSync(path.join(h.root, "bom"), "\uFEFFtext\n");
    await h.edit("bom", "text\n");
    expect(await h.session.turnChanges()).toHaveLength(1);
  } finally {
    await h.session.close();
  }
});

it("仅对话回退不重归属被移除的轮；shell 类统计限原始轮；文件回退带 reverted", async () => {
  const h = await setup();
  try {
    const first = await h.user();
    await h.edit("a", "one\n");
    const second = await h.user();
    await h.edit("b", "two\n");
    await h.s.emit("tool.started", {
      callId: "untracked",
      name: "not-shell",
      mutates: true,
      input: {},
      subjects: [],
      permission: { action: "allow", source: "rule" },
    });
    expect((await h.session.turnChanges())[1]?.untrackedCalls).toBe(1);
    await h.session.rewind(second.seq, "conversation");
    const third = await h.user();
    await h.edit("c", "three\n");
    expect(
      (await h.session.turnChanges()).map((t) => [
        t.seq,
        t.files.map((f) => path.basename(f.path)),
        t.untrackedCalls,
      ]),
    ).toEqual([
      [first.seq, ["a"], 0],
      [third.seq, ["c"], 0],
    ]);
    const files = await h.session.rewind(third.seq, "files");
    expect((await h.session.turnChanges())[1]?.reverted).toEqual({
      seq: h.session.durableEvents().at(-1)?.seq,
      files,
    });
    await expect(
      h.session.turnChangeDiff(second.seq, path.join(h.root, "b")),
    ).rejects.toMatchObject({ code: "invalid_command" });
  } finally {
    await h.session.close();
  }
});

it("二进制、大于 1MB、未追踪、缺 after 和缺内容降级，非法 diff 拒绝", async () => {
  const h = await setup();
  try {
    const u = await h.user();
    await h.edit("binary", new Uint8Array([65, 0, 66]));
    await h.edit("large", "x".repeat(1024 * 1024 + 1));
    await h.s.emit("checkpoint.file", {
      callId: "u",
      path: path.join(h.root, "untracked"),
      phase: "before",
      before: { untracked: "不是普通文件" },
    });
    await h.s.emit("checkpoint.file", {
      callId: "c",
      path: path.join(h.root, "crash"),
      phase: "before",
      before: null,
    });
    await h.edit("missing", "saved");
    const after = h.session.durableEvents().findLast((e) => e.type === "checkpoint.file");
    if (
      after?.type !== "checkpoint.file" ||
      after.payload.phase !== "after" ||
      !after.payload.sha256
    )
      throw new Error("no after");
    unlinkSync(path.join(h.sessionsDir, "checkpoints", h.session.id, after.payload.sha256));
    const files = (await h.session.turnChanges())[0]?.files ?? [];
    expect(files.map((f) => f.unavailable)).toEqual([
      "二进制文件",
      "文件较大，不计算差异",
      "不是普通文件",
      "没有改动后的记录",
      "检查点内容缺失",
    ]);
    expect(files.map((f) => f.restorable)).toEqual([true, true, false, true, true]);
    for (const [seq, name] of [
      [999, "binary"],
      [u.seq, "unknown"],
      [u.seq, "binary"],
    ] as const)
      await expect(h.session.turnChangeDiff(seq, path.join(h.root, name))).rejects.toMatchObject({
        code: "invalid_command",
      });
    const id = h.session.id;
    await h.session.close();
    const resumed = await h.runtime.resumeSession(id);
    try {
      expect((await resumed.turnChanges())[0]?.files.at(-1)?.unavailable).toBe(
        "旧会话没有保存改动后的内容",
      );
    } finally {
      await resumed.close();
    }
  } finally {
    await h.session.close();
  }
});

async function complete(h: Awaited<ReturnType<typeof setup>>, name: string, output: unknown) {
  const id = `call-${name}-${h.session.durableEvents().length}`;
  await h.s.emit("tool.completed", {
    callId: id,
    name,
    status: "ok",
    modelContent: "ok",
    output,
  });
}

it("after 字节缺失时退回本轮一次 edit 的 diff，标 approximate", async () => {
  const h = await setup();
  try {
    const u = await h.user();
    await h.edit("a", "new\n");
    const target = path.join(h.root, "a");
    const diff = "@@ -0,0 +1,1 @@\n+new";
    await complete(h, "edit", { path: target, replaced: 1, diff });
    const after = h.session.durableEvents().findLast((e) => e.type === "checkpoint.file");
    if (
      after?.type !== "checkpoint.file" ||
      after.payload.phase !== "after" ||
      !after.payload.sha256
    )
      throw new Error("no after");
    unlinkSync(path.join(h.sessionsDir, "checkpoints", h.session.id, after.payload.sha256));
    const file = (await h.session.turnChanges())[0]?.files[0];
    expect(file).toEqual({
      path: target,
      status: "added",
      added: 1,
      removed: 0,
      approximate: true,
      restorable: true,
      external: false,
    });
    expect(await h.session.turnChangeDiff(u.seq, target)).toEqual({ diff, approximate: true });
  } finally {
    await h.session.close();
  }
});

it("同一文件本轮两次 edit：diff 按顺序拼接、行数相加", async () => {
  const h = await setup();
  try {
    const u = await h.user();
    await h.s.emit("checkpoint.file", {
      callId: "missing-after",
      path: path.join(h.root, "a"),
      phase: "before",
      before: null,
    });
    const target = path.join(h.root, "a");
    const first = "@@ -0,0 +1,1 @@\n+one";
    const second = "@@ -1,1 +1,2 @@\n one\n+two";
    await complete(h, "edit", { path: target, diff: first });
    await complete(h, "edit", { path: target, diff: second });
    const file = (await h.session.turnChanges())[0]?.files[0];
    expect(file).toMatchObject({
      path: target,
      added: 2,
      removed: 0,
      approximate: true,
      restorable: true,
    });
    expect(file?.unavailable).toBeUndefined();
    expect(await h.session.turnChangeDiff(u.seq, target)).toEqual({
      diff: `${first}\n${second}`,
      approximate: true,
    });
  } finally {
    await h.session.close();
  }
});

it("output.files[] 形状按路径分别归属", async () => {
  const h = await setup();
  try {
    const u = await h.user();
    const a = path.join(h.root, "a");
    const b = path.join(h.root, "b");
    for (const target of [a, b]) {
      await h.s.emit("checkpoint.file", {
        callId: target,
        path: target,
        phase: "before",
        before: null,
      });
    }
    await complete(h, "apply_patch", {
      files: [
        { path: a, op: "add", diff: "@@ -0,0 +1,1 @@\n+aaa" },
        { path: b, op: "update", diff: "@@ -1,1 +1,1 @@\n-old\n+bbb" },
        { path: path.join(h.root, "other"), op: "add", diff: "@@ -0,0 +1,1 @@\n+nope" },
      ],
    });
    const files = (await h.session.turnChanges())[0]?.files ?? [];
    expect(files.map((f) => [path.basename(f.path), f.added, f.removed, f.approximate])).toEqual([
      ["a", 1, 0, true],
      ["b", 1, 1, true],
    ]);
    expect(await h.session.turnChangeDiff(u.seq, b)).toEqual({
      diff: "@@ -1,1 +1,1 @@\n-old\n+bbb",
      approximate: true,
    });
  } finally {
    await h.session.close();
  }
});

it("退回也没有 diff 时仍是 unavailable", async () => {
  const h = await setup();
  try {
    await h.user();
    await h.s.emit("checkpoint.file", {
      callId: "no-diff",
      path: path.join(h.root, "a"),
      phase: "before",
      before: null,
    });
    await complete(h, "edit", { path: path.join(h.root, "a"), replaced: 0 });
    const file = (await h.session.turnChanges())[0]?.files[0];
    expect(file?.unavailable).toBe("没有改动后的记录");
    expect(file?.approximate).toBeUndefined();
    expect(file?.restorable).toBe(true);
  } finally {
    await h.session.close();
  }
});

it("after 字节存在时不走退回，结果与精确计算相同", async () => {
  const h = await setup();
  try {
    writeFileSync(path.join(h.root, "a"), "old\n");
    const u = await h.user();
    await h.edit("a", "new\n");
    const target = path.join(h.root, "a");
    await complete(h, "edit", {
      path: target,
      diff: "@@ -1,1 +1,3 @@\n-old\n+counted\n+twice",
    });
    const file = (await h.session.turnChanges())[0]?.files[0];
    expect(file).toEqual({
      path: target,
      status: "modified",
      added: 1,
      removed: 1,
      restorable: true,
      external: false,
    });
    expect(await h.session.turnChangeDiff(u.seq, target)).toEqual({
      diff: "@@ -1,1 +1,1 @@\n-old\n+new",
    });
  } finally {
    await h.session.close();
  }
});

describe("未追踪调用按类别统计（ADR-0041 修订 2026-10-24）", () => {
  type Started = Parameters<ReturnType<typeof internalSession>["emit"]>;
  const started = (
    callId: string,
    subjects: { kind: "shell" | "mcp" | "subagent" | "edit"; target: string }[],
    extra: { mutates?: boolean; fileEffects?: "none" } = {},
  ): [Started[0], Started[1]] => [
    "tool.started",
    {
      callId,
      name: `tool-${callId}`,
      input: {},
      subjects,
      permission: { action: "allow", source: "rule" },
      mutates: true,
      ...extra,
    } as Started[1],
  ];

  it("只用浏览器与 task 的轮：声明不改文件的浏览器调用不计入，task 记为子代理", async () => {
    const h = await setup();
    try {
      const turn = await h.user();
      const browser = { kind: "mcp" as const, target: "desktop_browser/open" };
      await h.s.emit(...started("b1", [browser], { fileEffects: "none" }));
      await h.s.emit(...started("b2", [browser], { fileEffects: "none" }));
      await h.s.emit(...started("t1", [{ kind: "subagent", target: "quick" }]));
      const [changes] = await h.session.turnChanges();
      expect(changes).toMatchObject({
        seq: turn.seq,
        files: [],
        untrackedCalls: 1,
        untrackedByKind: [{ kind: "subagent", count: 1 }],
      });
    } finally {
      await h.session.close();
    }
  });

  it("只有声明不改文件的调用时整轮不出现", async () => {
    const h = await setup();
    try {
      await h.user();
      await h.s.emit(
        ...started("b1", [{ kind: "mcp", target: "desktop_browser/click" }], {
          fileEffects: "none",
        }),
      );
      expect(await h.session.turnChanges()).toEqual([]);
    } finally {
      await h.session.close();
    }
  });

  it("命令与 MCP 混合：按类别计数、顺序固定；只读与 edit 调用不计入", async () => {
    const h = await setup();
    try {
      await h.user();
      await h.s.emit(...started("m1", [{ kind: "mcp", target: "demo/search" }]));
      await h.s.emit(...started("s1", [{ kind: "shell", target: "echo 1 > a" }]));
      await h.s.emit(...started("s2", [{ kind: "shell", target: "dir" }]));
      await h.s.emit(...started("r1", [{ kind: "mcp", target: "demo/list" }], { mutates: false }));
      await h.s.emit(...started("e1", [{ kind: "edit", target: path.join(h.root, "a") }]));
      await h.s.emit(...started("o1", []));
      const [changes] = await h.session.turnChanges();
      expect(changes?.untrackedCalls).toBe(4);
      expect(changes?.untrackedByKind).toEqual([
        { kind: "shell", count: 2 },
        { kind: "mcp", count: 1 },
        { kind: "other", count: 1 },
      ]);
    } finally {
      await h.session.close();
    }
  });

  it("撤销路径：rewindTargets 统计目标之后所有轮的未追踪调用，类别与计数一致", async () => {
    const h = await setup();
    try {
      const first = await h.user();
      await h.edit("a", "one\n");
      await h.s.emit(...started("s1", [{ kind: "shell", target: "dir" }]));
      await h.s.emit(
        ...started("b1", [{ kind: "mcp", target: "desktop_browser/open" }], {
          fileEffects: "none",
        }),
      );
      const second = await h.user();
      await h.s.emit(...started("m1", [{ kind: "mcp", target: "demo/search" }]));
      await h.s.emit(...started("t1", [{ kind: "subagent", target: "general" }]));
      const targets = await h.session.rewindTargets();
      const byKind = (seq: number) => targets.find((t) => t.seq === seq);
      expect(byKind(first.seq)).toMatchObject({
        untrackedCalls: 3,
        untrackedByKind: [
          { kind: "shell", count: 1 },
          { kind: "mcp", count: 1 },
          { kind: "subagent", count: 1 },
        ],
      });
      expect(byKind(second.seq)).toMatchObject({
        untrackedCalls: 2,
        untrackedByKind: [
          { kind: "mcp", count: 1 },
          { kind: "subagent", count: 1 },
        ],
      });
    } finally {
      await h.session.close();
    }
  });

  it("改动汇总与回退目标排除已隐藏的调用，保留可见失败", async () => {
    const h = await setup();
    try {
      const turn = await h.user();
      await h.s.emit(...started("hidden", [{ kind: "subagent", target: "general" }]));
      await h.s.emit(...started("timeout", [{ kind: "shell", target: "report" }]));
      await h.s.emit("tool.completed", {
        callId: "timeout",
        name: "tool-timeout",
        status: "error",
        modelContent: "timed out",
        error: { code: "timeout", message: "timed out" },
      });
      await h.user();
      await h.s.emit("tool.completed", {
        callId: "hidden",
        name: "tool-hidden",
        status: "error",
        modelContent: "invalid arguments",
        error: { code: "invalid_input", message: "invalid arguments" },
      });
      const visible = {
        seq: turn.seq,
        untrackedCalls: 1,
        untrackedByKind: [{ kind: "shell", count: 1 }],
      };
      expect(await h.session.turnChanges()).toMatchObject([visible]);
      const targets = await h.session.rewindTargets();
      expect(targets.find((item) => item.seq === turn.seq)).toMatchObject(visible);
    } finally {
      await h.session.close();
    }
  });
});
