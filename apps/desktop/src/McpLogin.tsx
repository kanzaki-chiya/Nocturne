import { useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type { McpLoginTarget } from "@nocturne/core/protocol";
import { Button } from "./ui";
import { Scrim } from "./ProvidersPage";
import type { PluginMcpServerOverview } from "@nocturne/core/protocol";

export function useMcpLogin(
  client: RpcClient | undefined,
  openUrl: ((url: string) => Promise<void>) | undefined,
  refresh: () => Promise<void>,
  error: (s: string) => void,
) {
  const [consent, setConsent] = useState<{ target: McpLoginTarget; kind: "mail" | "calendar" }>();
  const sessions = useRef(new Map<string, string>());
  const [, update] = useState(0);
  const key = (target: McpLoginTarget) =>
    JSON.stringify([target.pluginId, target.id, target.workspaceRoot]);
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
    dialog: consent && (
      <Scrim
        onClose={() => {
          setConsent(undefined);
        }}
      >
        <div
          className="dlg narrow"
          role="dialog"
          aria-label={consent.kind === "mail" ? "Gmail" : "Google 日历"}
        >
          <div className="dh3">
            <div>
              {consent.kind === "mail" ? "邮件内容" : "日程内容"}
              会发给你选用的模型服务商，用来回答你的问题。Nocturne 的开发者看不到。
            </div>
          </div>
          <div className="db">
            <div>
              <button
                className="linklike"
                type="button"
                onClick={() => void openUrl?.("https://nocturne.koxia.cn/privacy/")}
              >
                隐私政策
              </button>
            </div>
          </div>
          <div className="df">
            <span className="sp" />
            <Button
              autoFocus
              onClick={() => {
                setConsent(undefined);
              }}
            >
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setConsent(undefined);
                void login(consent.target);
              }}
            >
              继续
            </Button>
          </div>
        </div>
      </Scrim>
    ),
    button: (target: McpLoginTarget, kind?: PluginMcpServerOverview["consent"]) =>
      openUrl && (
        <Button
          title={sessions.current.has(key(target)) ? "取消登录" : "登录"}
          disabled={sessions.current.get(key(target)) === ""}
          onClick={() => {
            if (kind && !sessions.current.has(key(target))) setConsent({ target, kind });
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
