import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type { Grant, GrantWorkspace, ProjectTrustDescription } from "@nocturne/core/protocol";
import { ConfirmDialog } from "./ProvidersPage";
import {
  Badge,
  Button,
  EmptyState,
  ICON_SM,
  Icon,
  PageHeader,
  SettingsGroup,
  SettingsListRow,
  SettingsRow,
} from "./ui";
import "./pages.css";
import "./grants.css";

export const grantKind = (kind: Grant["kind"], match?: Grant["match"]): string =>
  match === "pattern" && kind === "shell"
    ? "命令规则"
    : {
        read: "读取",
        edit: "修改",
        shell: "命令",
        network: "网络",
        mcp: "MCP",
        subagent: "子代理",
        schedule: "定时任务",
        session: "会话",
        app: "电脑操控",
        page: "页面",
      }[kind];
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const basename = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
const samePath = (a: string, b: string | undefined) =>
  a.replaceAll("\\", "/").toLowerCase() === b?.replaceAll("\\", "/").toLowerCase();
const workspaceTitle = (workspace: string, plainWorkspace: string | undefined) =>
  samePath(workspace, plainWorkspace) ? "普通对话" : basename(workspace);

function GrantTrustStatus({ item }: { item: GrantWorkspace }) {
  const tone = !item.hasProjectConfig ? "" : item.trusted ? "ok" : "warn";
  const label = !item.hasProjectConfig ? "没有项目配置" : item.trusted ? "已信任" : "未信任";
  return (
    <span className={tone ? `grant-status ${tone}` : "grant-status"}>
      <span className={`grant-status-dot${tone ? "" : " hollow"}`} />
      {label}
    </span>
  );
}

export function GrantTarget({ target }: { target: string }) {
  return target.length > 100 ? (
    <details className="grant-target">
      <summary>
        <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
        {target.slice(0, 96)}…
      </summary>
      <code>{target}</code>
    </details>
  ) : (
    <code className="grant-target">{target}</code>
  );
}

export function GrantsPage({
  client,
  plainWorkspace,
  remote = false,
  version = 0,
}: {
  client: RpcClient | undefined;
  plainWorkspace?: string | undefined;
  remote?: boolean;
  version?: number;
}) {
  const [workspaces, setWorkspaces] = useState<GrantWorkspace[]>([]);
  const [selected, setSelected] = useState<string>();
  const [grants, setGrants] = useState<Grant[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [description, setDescription] = useState<ProjectTrustDescription>();
  const [notice, setNotice] = useState("");
  const generation = useRef(0);
  const refreshWorkspaces = useCallback(async () => {
    if (!client) return;
    try {
      const list = await client.runtime.listGrantWorkspaces();
      if (plainWorkspace && !list.some((item) => samePath(item.workspace, plainWorkspace)))
        list.unshift({
          workspace: plainWorkspace,
          grantCount: 0,
          trusted: false,
          hasProjectConfig: false,
        });
      list.sort(
        (a, b) =>
          Number(samePath(b.workspace, plainWorkspace)) -
            Number(samePath(a.workspace, plainWorkspace)) || a.workspace.localeCompare(b.workspace),
      );
      setWorkspaces(list);
      setSelected((value) => {
        if (remote) {
          return list.some((item) => item.workspace === value) ? value : list[0]?.workspace;
        }
        return value !== undefined && list.some((item) => item.workspace === value)
          ? value
          : undefined;
      });
    } catch (reason) {
      setError(message(reason));
    }
  }, [client, plainWorkspace, remote]);
  const refresh = useCallback(async () => {
    if (!client || !selected) return;
    const version = ++generation.current;
    try {
      const list = await client.runtime.listGrants({ workspace: selected });
      if (version === generation.current)
        setGrants(list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    } catch (reason) {
      if (version === generation.current) setError(message(reason));
    }
  }, [client, selected]);
  useEffect(() => {
    void refreshWorkspaces();
    void refresh();
  }, [refreshWorkspaces, refresh, version]);
  useEffect(() => {
    setGrants([]);
    setConfirmAll(false);
    setDescription(undefined);
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh]);
  useEffect(
    () =>
      client?.onNotification("grants.changed", () => {
        void refreshWorkspaces();
        void refresh();
      }),
    [client, refresh, refreshWorkspaces],
  );
  const current = workspaces.find((item) => item.workspace === selected);
  const mutate = async (action: () => Promise<void>, text: string) => {
    setBusy(true);
    setError("");
    try {
      await action();
      setNotice(text);
      setConfirmAll(false);
      await Promise.all([refreshWorkspaces(), refresh()]);
      return true;
    } catch (reason) {
      setError(message(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page3 grants-page" aria-busy={busy}>
      {remote ? (
        <>
          <header className="phone-grants-head">
            <div className="grow">
              <h3>授权</h3>
            </div>
          </header>
          {error && (
            <div className="errt" role="alert">
              {error}
            </div>
          )}
          <div className="cols3">
            <nav className="phone-grants-list grants-workspaces" aria-label="工作区">
              <h5>工作区</h5>
              {workspaces.map((item) => (
                <button
                  key={item.workspace}
                  className={`grant-workspace ${selected === item.workspace ? "on" : ""}`}
                  onClick={() => {
                    setSelected(item.workspace);
                  }}
                >
                  <b>
                    {samePath(item.workspace, plainWorkspace)
                      ? "普通对话"
                      : basename(item.workspace)}
                  </b>
                  <small>
                    {item.grantCount} 项授权 ·{" "}
                    {!item.hasProjectConfig ? "没有项目配置" : item.trusted ? "已信任" : "未信任"}
                  </small>
                </button>
              ))}
            </nav>
            <label className="grants-workspace-select">
              工作区
              <select
                value={selected ?? ""}
                onChange={(event) => {
                  setSelected(event.target.value);
                }}
              >
                {workspaces.map((item) => (
                  <option value={item.workspace} key={item.workspace}>
                    {samePath(item.workspace, plainWorkspace)
                      ? "普通对话"
                      : basename(item.workspace)}{" "}
                    · {item.grantCount} 项授权
                  </option>
                ))}
              </select>
            </label>
            <div className="pane">
              {current ? (
                <>
                  <div className="t1">
                    <h3>
                      {samePath(current.workspace, plainWorkspace)
                        ? "普通对话"
                        : basename(current.workspace)}
                    </h3>
                    <span className="sub grant-path">{current.workspace}</span>
                  </div>
                  <section className="grant-trust" aria-label="项目信任">
                    <div>
                      <b>项目信任</b>
                      <p>
                        <span className={`grant-dot ${current.trusted ? "trusted" : ""}`} />
                        {!current.hasProjectConfig
                          ? "没有项目配置"
                          : current.trusted
                            ? "已信任"
                            : "未信任"}
                      </p>
                    </div>
                    <div title="请在电脑上操作">
                      <Button
                        disabled
                        onClick={() => {
                          if (!client) return;
                          if (current.trusted)
                            void mutate(
                              () =>
                                client.runtime.setWorkspaceTrusted({
                                  workspace: current.workspace,
                                  trusted: false,
                                }),
                              "已取消信任",
                            );
                          else {
                            setError("");
                            void client.runtime
                              .describeProject({ workspace: current.workspace })
                              .then(setDescription)
                              .catch((reason: unknown) => {
                                setError(message(reason));
                              });
                          }
                        }}
                      >
                        {current.trusted ? "取消信任" : "信任此项目"}
                      </Button>
                      <small>请在电脑上操作</small>
                    </div>
                  </section>
                  <section className="grant-project" aria-label="项目授权">
                    <div className="grant-section-head">
                      <h4>
                        项目授权 <span>{grants.length}</span>
                      </h4>
                      {grants.length > 0 && (
                        <Button
                          variant={confirmAll ? "danger-solid" : "danger"}
                          disabled={busy || !client}
                          onClick={() => {
                            if (!confirmAll) {
                              setConfirmAll(true);
                              return;
                            }
                            if (client)
                              void mutate(
                                () =>
                                  client.runtime.revokeAllGrants({ workspace: current.workspace }),
                                "已撤销全部项目授权",
                              );
                          }}
                        >
                          {confirmAll ? "确认全部撤销" : "全部撤销"}
                        </Button>
                      )}
                    </div>
                    {grants.length === 0 ? (
                      <EmptyState inline>还没有项目授权</EmptyState>
                    ) : (
                      <div className="grant-table" role="table" aria-label="项目授权列表">
                        <div className="grant-table-head" role="row">
                          <span>类别</span>
                          <span>目标</span>
                          <span>授予时间</span>
                          <span />
                        </div>
                        {grants.map((grant) => (
                          <div
                            className="grant-row"
                            role="row"
                            key={`${grant.kind}:${grant.match ?? ""}:${grant.target}`}
                          >
                            <Badge className="grant-kind">
                              {grantKind(grant.kind, grant.match)}
                            </Badge>
                            <GrantTarget
                              target={
                                grant.kind === "page" ? (grant.title ?? grant.target) : grant.target
                              }
                            />
                            <time dateTime={grant.createdAt}>
                              {new Date(grant.createdAt).toLocaleString("zh-CN", { hour12: false })}
                            </time>
                            <Button
                              variant="ghost-danger"
                              size="sm"
                              className="grant-revoke"
                              disabled={busy || !client}
                              onClick={() => {
                                if (client)
                                  void mutate(
                                    () =>
                                      client.runtime.revokeGrant({
                                        workspace: current.workspace,
                                        kind: grant.kind,
                                        target: grant.target,
                                        ...(grant.match !== undefined
                                          ? { match: grant.match }
                                          : {}),
                                      }),
                                    "已撤销",
                                  );
                              }}
                            >
                              撤销
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </>
              ) : (
                <p className="grant-empty">还没有工作区授权记录。</p>
              )}
            </div>
          </div>
        </>
      ) : (
        <div className="spage">
          <div className="readable">
            {current ? (
              <>
                <PageHeader
                  title={workspaceTitle(current.workspace, plainWorkspace)}
                  crumb={{
                    parent: "授权",
                    onBack: () => {
                      setSelected(undefined);
                    },
                  }}
                  extra={<span className="grant-detail-path">{current.workspace}</span>}
                />
                {error && (
                  <div className="desc err" role="alert">
                    {error}
                  </div>
                )}
                <div className="sbody">
                  <SettingsGroup title="项目信任" plain>
                    <SettingsRow label={<GrantTrustStatus item={current} />}>
                      {current.hasProjectConfig && (
                        <Button
                          disabled={busy || !client}
                          onClick={() => {
                            if (!client) return;
                            if (current.trusted)
                              void mutate(
                                () =>
                                  client.runtime.setWorkspaceTrusted({
                                    workspace: current.workspace,
                                    trusted: false,
                                  }),
                                "已取消信任",
                              );
                            else {
                              setError("");
                              void client.runtime
                                .describeProject({ workspace: current.workspace })
                                .then(setDescription)
                                .catch((reason: unknown) => {
                                  setError(message(reason));
                                });
                            }
                          }}
                        >
                          {current.trusted ? "取消信任" : "信任此项目"}
                        </Button>
                      )}
                    </SettingsRow>
                  </SettingsGroup>
                  <SettingsGroup
                    title="项目授权"
                    count={grants.length}
                    plain
                    action={
                      grants.length > 0 ? (
                        <Button
                          size="sm"
                          variant={confirmAll ? "danger-solid" : "ghost-danger"}
                          disabled={busy || !client}
                          onClick={() => {
                            if (!confirmAll) {
                              setConfirmAll(true);
                              return;
                            }
                            if (client)
                              void mutate(
                                () =>
                                  client.runtime.revokeAllGrants({
                                    workspace: current.workspace,
                                  }),
                                "已撤销全部项目授权",
                              );
                          }}
                        >
                          {confirmAll ? "确认全部撤销" : "全部撤销"}
                        </Button>
                      ) : undefined
                    }
                  >
                    {grants.length > 0 ? (
                      grants.map((g) => (
                        <div className="grant-item" key={`${g.kind}:${g.match ?? ""}:${g.target}`}>
                          <Badge>{grantKind(g.kind, g.match)}</Badge>
                          <code className="grant-item-target" title={g.target}>
                            {g.kind === "page" ? (g.title ?? g.target) : g.target}
                          </code>
                          <time className="grant-item-time" dateTime={g.createdAt}>
                            {new Date(g.createdAt).toLocaleString("zh-CN", { hour12: false })}
                          </time>
                          <Button
                            variant="ghost-danger"
                            size="sm"
                            disabled={busy || !client}
                            onClick={() => {
                              if (client)
                                void mutate(
                                  () =>
                                    client.runtime.revokeGrant({
                                      workspace: current.workspace,
                                      kind: g.kind,
                                      target: g.target,
                                      ...(g.match !== undefined ? { match: g.match } : {}),
                                    }),
                                  "已撤销",
                                );
                            }}
                          >
                            撤销
                          </Button>
                        </div>
                      ))
                    ) : (
                      <SettingsRow label={<span className="val dim">—</span>} />
                    )}
                  </SettingsGroup>
                </div>
              </>
            ) : (
              <>
                <PageHeader title="授权" />
                {error && (
                  <div className="desc err" role="alert">
                    {error}
                  </div>
                )}
                <div className="sbody">
                  <SettingsGroup title="工作区" count={workspaces.length} plain>
                    {workspaces.length > 0 ? (
                      workspaces.map((item) => (
                        <SettingsListRow
                          key={item.workspace}
                          name={workspaceTitle(item.workspace, plainWorkspace)}
                          description={item.workspace}
                          descriptionMono
                          status={
                            <span className="grant-row-status">
                              <GrantTrustStatus item={item} />
                              {item.grantCount > 0 && (
                                <span className="grant-count">{item.grantCount} 项</span>
                              )}
                            </span>
                          }
                          onOpen={() => {
                            setSelected(item.workspace);
                          }}
                        />
                      ))
                    ) : (
                      <SettingsRow label={<span className="val dim">—</span>} />
                    )}
                  </SettingsGroup>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {notice && (
        <div className="toast3" role="status">
          {notice}
        </div>
      )}
      {description && current && client && (
        <ConfirmDialog
          title="信任此项目？"
          body={current.workspace}
          confirmLabel="信任此项目"
          note="这些配置来自仓库，信任后会在打开会话时执行。请只信任你了解的项目。新开或重新打开会话生效。"
          extra={
            <div className="grant-description">
              <h4>MCP 服务器 · {description.mcpServers.length}</h4>
              {description.mcpServers.map((server) => (
                <div key={server.name}>
                  <b>{server.name}</b>
                  <code>{server.command}</code>
                </div>
              ))}
              <h4>
                Hook · {description.hooks.reduce((total, entry) => total + entry.count, 0)} 条
              </h4>
              {description.hooks.map((entry) => (
                <p key={entry.event}>
                  {entry.event} · {entry.count} 条
                </p>
              ))}
              <h4>放宽的权限规则 · {description.relaxedRuleCount} 条</h4>
            </div>
          }
          onClose={() => {
            setDescription(undefined);
          }}
          onConfirm={async () => {
            const saved = await mutate(
              () =>
                client.runtime.setWorkspaceTrusted({ workspace: current.workspace, trusted: true }),
              "已信任",
            );
            if (saved) setDescription(undefined);
          }}
        />
      )}
    </div>
  );
}
