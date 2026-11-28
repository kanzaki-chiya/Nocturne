/**
 * FileSystem.rm 的 maxRetries/retryDelay 透传测试（mock node:fs/promises）：
 * 业务层依赖这两个参数覆盖 Windows 上 EBUSY/EPERM/ENOTEMPTY 竞态（probe 清理）。
 */
import { describe, expect, it, vi } from "vitest";
import type * as FsPromises from "node:fs/promises";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof FsPromises>();
  return {
    ...original,
    default: {
      ...original,
      rm: vi.fn(async () => undefined),
    },
  };
});

import fs from "node:fs/promises";
import { createNodeFileSystem } from "./fs.js";

describe("FileSystem.rm options 透传", () => {
  it("maxRetries 与 retryDelay 原样传给 node:fs rm", async () => {
    const nfs = createNodeFileSystem();
    await nfs.rm("C:\\fake\\dir", {
      recursive: true,
      force: true,
      maxRetries: 15,
      retryDelay: 100,
    });
    expect(fs.rm).toHaveBeenCalledWith("C:\\fake\\dir", {
      recursive: true,
      force: true,
      maxRetries: 15,
      retryDelay: 100,
    });
  });

  it("不传重试参数时 options 原样透传（行为不变）", async () => {
    const nfs = createNodeFileSystem();
    await nfs.rm("C:\\fake\\other", { recursive: true, force: true });
    expect(fs.rm).toHaveBeenCalledWith("C:\\fake\\other", { recursive: true, force: true });
  });
});
