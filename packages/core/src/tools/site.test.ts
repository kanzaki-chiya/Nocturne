import { expect, it } from "vitest";
import { resolveFailure, resolveSubjects } from "./executor.js";

it("查不到标签网址时把来源的错误交回，不进入判定", async () => {
  const error = Object.assign(new Error("标签已关闭"), { code: "tab_closed" });
  await expect(
    resolveSubjects([{ kind: "site", target: "" }], { platform: {} as never }, () =>
      Promise.reject(error),
    ),
  ).rejects.toBe(error);
});

it("不可操作的标签按错误码格式说明原因", () => {
  const error = Object.assign(new Error("用户关掉了这个标签（需要时用 open 重新打开）"), {
    code: "tab_closed",
  });
  expect(resolveFailure(error)).toEqual({
    code: "tab_closed",
    message: "tab_closed: 用户关掉了这个标签（需要时用 open 重新打开）",
  });
  const ungrouped = Object.assign(new Error("用户把标签拖出了 Nocturne 的组"), {
    code: "tab_ungrouped",
  });
  expect(resolveFailure(ungrouped).message).toBe("tab_ungrouped: 用户把标签拖出了 Nocturne 的组");
});

it("会话主体等没有错误码的解析失败保持原有说明", () => {
  expect(resolveFailure(new Error("目标会话不存在或不可读取"))).toEqual({
    code: "resource_unavailable",
    message: "无法解析权限主体：目标会话不存在或不可读取",
  });
});

it("解析 site 主体时保留 browser 标识", async () => {
  const resolved = await resolveSubjects(
    [{ kind: "site", target: "acme.feishu.cn", browser: "edge" }],
    { platform: {} as never },
  );
  expect(resolved[0]).toMatchObject({
    kind: "site",
    target: "acme.feishu.cn",
    browser: "edge",
  });
});
