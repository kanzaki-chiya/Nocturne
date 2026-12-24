import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adminAddress } from "../src/admin.js";

export function makeAdminDir(prefix: string): Promise<string> {
  const base = join(tmpdir(), prefix);
  // mkdtemp 追加 6 个字符。按 macOS 的 104 字节上限为路径末尾的 NUL 留一字节。
  if (process.platform !== "win32" && Buffer.byteLength(adminAddress(`${base}XXXXXX`)) >= 104)
    return mkdtemp(join("/tmp", prefix));
  return mkdtemp(base);
}
