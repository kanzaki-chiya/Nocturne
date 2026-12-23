import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { ArtifactChoices } from "@nocturne/core";
import type { ArtifactDetail } from "@openartifactsai/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { choiceMessage, createChoiceAccess } from "../src/choice-access.js";
import { choicesPage } from "../src/choices-page.js";

const page: ArtifactChoices = {
  kind: "options",
  title: "账单页",
  canSubmit: true,
  ownerHere: true,
  groups: [
    {
      name: "账单列表",
      width: 360,
      height: 266,
      items: [
        { name: "表格", type: "html" },
        { name: "卡片", type: "html" },
      ],
    },
  ],
};
const ref = { sessionId: "owner", artifactId: "id" };
const input = { ...ref, answers: [{ choice: 0, comment: "" }] };
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("逐字节对照作品里实际运行的页面脚本，含恰好 4096 字节", () => {
  const script = choicesPage("账单").split('<script type="module">')[1]?.split("</script>")[0];
  const node = { addEventListener: vi.fn() };
  const desktop = runInNewContext(
    `${script}\n((page, rows) => { data=page;options=page.kind==='options';groups=rows;return message() })`,
    {
      TextEncoder,
      crypto,
      document: { querySelector: () => node, getElementById: () => node },
      ResizeObserver: class {
        observe = vi.fn();
      },
      window: { openArtifacts: { hot: { snapshot: vi.fn(), accept: vi.fn(), ready: vi.fn() } } },
    },
  ) as typeof choiceMessage;
  const max = "a".repeat(4096 - Buffer.byteLength("账单列表：表格。!")) + "!";
  for (const comment of ["", "中文！", "Hi.", "「你好？」", "A\r\nB\n😃", "🌈", max]) {
    for (const kind of ["result", "options"] as const)
      for (const choice of [0, 1]) {
        const data = { ...page, kind };
        const rows = [
          {
            choice,
            comment:
              comment === max && kind === "result" && choice === 1
                ? "a".repeat(4096 - Buffer.byteLength("账单列表：不通过。!")) + "!"
                : comment,
          },
        ];
        expect(Buffer.from(choiceMessage(data, rows))).toEqual(Buffer.from(desktop(data, rows)));
      }
  }
  expect(Buffer.byteLength(choiceMessage(page, [{ choice: 0, comment: max }]))).toBe(4096);
  expect(() => choiceMessage(page, [{ choice: 0, comment: "a" + max }])).toThrow();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "choice-"));
  dirs.push(dir);
  const root = join(dir, "page");
  mkdirSync(root);
  const file = join(root, "submission.json");
  writeFileSync(
    join(root, "choices.json"),
    JSON.stringify({ ...page, version: 1, root, view_url: "http://127.0.0.1/" }),
  );
  const detail = {
    id: "id",
    root,
    title: page.title,
    owner: { harness: "nocturne", session: "owner", workspace: dir },
    view_url: "http://localhost/",
  } as ArtifactDetail;
  const send = vi.fn(async () => true);
  const owner = vi.fn(async () => ({ canSubmit: true, received: false }));
  const publish = vi.fn(async (args: Record<string, unknown>) => {
    const expected = (args.if_match as Record<string, string | null>)["submission.json"];
    if (expected !== null)
      expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(expected);
    writeFileSync(file, (args.files as Record<string, string>)["submission.json"] ?? "");
    return {};
  });
  const lookup = vi.fn(async (): Promise<ArtifactDetail | null> => detail);
  const closed = vi.fn(() => false);
  const access = createChoiceAccess({
    detail: lookup,
    owner,
    send,
    publish,
    closed,
  });
  return { dir, root, file, detail, access, send, owner, publish, lookup, closed };
}
it("只返回页面字段，拒绝所有不合格的序号、组数和评论", async () => {
  const { access, publish } = fixture();
  expect(await access.read(ref)).toEqual(page);
  for (const i of [-1, 0.5, 2]) {
    await expect(access.readItem({ ...ref, group: 0, item: i })).rejects.toThrow();
    await expect(access.readItem({ ...ref, group: i, item: 0 })).rejects.toThrow();
    await expect(
      access.submit({ ...ref, answers: [{ choice: i, comment: "" }] }),
    ).rejects.toThrow();
  }
  for (const answers of [
    [],
    [...input.answers, ...input.answers],
    [{ choice: 0, comment: "中".repeat(2000) }],
  ])
    await expect(access.submit({ ...ref, answers })).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
});
it.each(["choices.json", "submission.json"])(
  "%s 的坏 JSON、越限、错误类型和版本都拒绝",
  async (name) => {
    const { root, access } = fixture();
    for (const value of [
      "{",
      '"' + "a".repeat(1024 * 1024) + '"',
      "[]",
      JSON.stringify({ ...page, version: 9 }),
      '{"version":1,"groups":"abc"}',
    ]) {
      writeFileSync(join(root, name), value);
      await expect(access.read(ref)).rejects.toThrow();
      await expect(access.submit(input)).rejects.toThrow();
    }
  },
);
it.each(["file", "dir"])("拒绝跨出作品目录的 %s 链接", async (kind) => {
  const { dir, root, access } = fixture();
  const outside = join(dir, "g1-1.html");
  writeFileSync(outside, "outside");
  const options = join(root, "options");
  if (kind === "dir") symlinkSync(dir, options, "junction");
  else {
    mkdirSync(options);
    symlinkSync(outside, join(options, "g1-1.html"), "file");
  }
  await expect(access.readItem({ ...ref, group: 0, item: 0 })).rejects.toThrow();
});
it("投递后作品被删除时停止写回，结束请求且不重复投递", async () => {
  const { root, access, send, publish, lookup, closed } = fixture();
  closed.mockImplementation(() => publish.mock.calls.length > 2);
  send.mockImplementationOnce(async () => {
    rmSync(root, { recursive: true });
    lookup.mockResolvedValue(null);
    publish.mockRejectedValue(Error("deleted"));
    return true;
  });
  await expect(access.submit(input)).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledTimes(2);
});
it("投递失败释放占位，写回失败只重试写回，后到者取得原答案", async () => {
  const { access, send, file, publish } = fixture();
  send.mockResolvedValueOnce(false);
  await expect(access.submit(input)).rejects.toThrow();
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ state: "pending", by: null });
  const write = publish.getMockImplementation();
  if (!write) throw Error();
  publish.mockImplementationOnce(write).mockRejectedValueOnce(Error());
  expect((await access.submit(input)).submission).toEqual(input.answers);
  expect(
    (await access.submit({ ...ref, answers: [{ choice: 1, comment: "新" }] })).submission,
  ).toEqual(input.answers);
  expect(send).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledTimes(5);
});
it.each([false, true])("占位者消失，120 秒接手，原消息已收到=%s", async (received) => {
  const { access, send, owner, file } = fixture();
  owner.mockResolvedValue({ canSubmit: true, received });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      state: "pending",
      by: "nocturne:old",
      groups: [{ name: "账单列表", choice: "卡片", comment: "旧" }],
    }),
  );
  let now = 100;
  const observed = Promise.withResolvers<number>();
  vi.spyOn(Date, "now").mockImplementation(() => {
    if (owner.mock.calls.length > 0) observed.resolve(now);
    return now;
  });
  const done = access.submit(input);
  const since = await observed.promise;
  expect(send).not.toHaveBeenCalled();
  now = since + 120000;
  expect((await done).submission).toEqual(
    received ? [{ choice: 1, comment: "旧" }] : input.answers,
  );
  expect(send).toHaveBeenCalledTimes(received ? 0 : 1);
});
