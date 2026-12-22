import { useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type { McpLoginTarget } from "@nocturne/core/protocol";
import { Button } from "./ui";

export function useMcpLogin(
  client: RpcClient | undefined,
  openUrl: ((url: string) => Promise<void>) | undefined,
  refresh: () => Promise<void>,
  error: (s: string) => void,
) {
  const sessions = useRef(new Map<string, string>());
  const [, update] = useState(0);
  const key = (target: McpLoginTarget) =>
    JSON.stringify([target.pluginId, target.id, target.workspaceRoot, target.builtin]);
  useEffect(
    () =>
      client?.onNotification("mcp.loginCompleted", (event) => {
        for (const [k, id] of sessions.current)
          if (id === event.loginId) {
            sessions.current.delete(k);
            update((n) => n + 1);
            void refresh().then(() => {
              if (event.error && event.error.code !== "cancelled") error(event.error.message);
            });
          }
      }),
    [client, refresh, error],
  );
  useEffect(() => {
    const active = sessions.current;
    return () => {
      for (const loginId of active.values())
        if (loginId) void client?.call("mcp.cancelLogin", { loginId }).catch(() => undefined);
      active.clear();
    };
  }, [client]);
  async function login(target: McpLoginTarget) {
    if (!client || !openUrl) return;
    const k = key(target),
      pending = sessions.current.get(k);
    try {
      if (pending !== undefined) {
        if (pending) await client.call("mcp.cancelLogin", { loginId: pending });
        return;
      }
      sessions.current.set(k, "");
      update((n) => n + 1);
      const { loginId, authorizeUrl } = await client.call("mcp.startLogin", target);
      if (!sessions.current.has(k)) {
        await client.call("mcp.cancelLogin", { loginId });
        return;
      }
      sessions.current.set(k, loginId);
      update((n) => n + 1);
      try {
        await openUrl(authorizeUrl);
      } catch {
        await client.call("mcp.cancelLogin", { loginId });
        throw new Error("未能打开浏览器");
      }
    } catch (e) {
      sessions.current.delete(k);
      update((n) => n + 1);
      error(e instanceof Error ? e.message : "登录失败");
    }
  }
  return {
    login,
    button: (target: McpLoginTarget, before?: () => void) =>
      openUrl && (
        <Button
          title={sessions.current.has(key(target)) ? "取消登录" : "登录"}
          disabled={sessions.current.get(key(target)) === ""}
          onClick={() => {
            if (before && !sessions.current.has(key(target))) before();
            else void login(target);
          }}
        >
          {sessions.current.has(key(target)) ? "取消登录" : "登录"}
        </Button>
      ),
    logout: (target: McpLoginTarget) => ({
      label: "退出登录",
      onSelect: () => {
        void client
          ?.call("mcp.logout", target)
          .then(refresh)
          .catch(() => {
            error("退出登录失败");
          });
      },
    }),
  };
}
