import { expect, it } from "vitest";
import { resolveSubjects } from "./executor.js";

it("查不到标签网址时把来源的错误交回，不进入判定", async () => {
  const error = Object.assign(new Error("标签已关闭"), { code: "tab_closed" });
  await expect(
    resolveSubjects([{ kind: "site", target: "" }], { platform: {} as never }, () =>
      Promise.reject(error),
    ),
  ).rejects.toBe(error);
});
