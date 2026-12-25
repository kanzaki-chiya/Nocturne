import type { SubjectKind } from "../protocol/index.js";

/**
 * 按身份授权的主体（permissions.md 5.6 与网站授权）：软件与网站。
 * 只由用户允许，规则存用户层，没有「允许一次」。
 */
export function isIdentityKind(kind: SubjectKind): kind is "app" | "site" {
  return kind === "app" || kind === "site";
}
