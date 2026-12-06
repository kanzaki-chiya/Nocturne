import { createHash } from "node:crypto";

export const pluginOAuthPrefix = (pluginId: string) =>
  `mcp-oauth/plugin/${encodeURIComponent(pluginId)}/`;

export function mcpOAuthKey(
  origin: string,
  name: string,
  workspace: string,
  pluginId?: string,
): string {
  const prefix =
    origin === "plugin" && pluginId
      ? pluginOAuthPrefix(pluginId)
      : origin === "project"
        ? `mcp-oauth/project/${createHash("sha256").update(workspace).digest("hex")}/`
        : `mcp-oauth/${origin}/`;
  return `${prefix}${encodeURIComponent(name)}/account`;
}
