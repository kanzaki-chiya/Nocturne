import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type {
  MarketplacePluginOverview,
  PluginAgentOverview,
  PluginHookOverview,
  PluginHost,
  PluginMcpServerOverview,
  PluginMcpSkipReason,
  PluginOverview,
  PluginUnsupportedHook,
  PluginUnsupportedReason,
  PluginsDescription,
  SkillOverview,
} from "@nocturne/core/protocol";
import { useDataUriBlobUrl } from "./data-uri";
import { Menu, MenuItem } from "./Menu";
import { MoreMenu } from "./MoreMenu";
import { PluginConfigDialog, PluginMarketList } from "./PluginMarketplace";
import type { McpLiveStatus } from "./McpPage";
import { useMcpLogin } from "./McpLogin";
import { isMacOS } from "./platform";
import { Scrim } from "./ProvidersPage";
import {
  Badge,
  Button,
  EmptyState,
  ICON_MD,
  ICON_SM,
  Icon,
  PageHeader,
  SegmentedControl,
  SettingsGroup,
  SettingsListRow,
  SettingsRow,
  Switch,
} from "./ui";
import "./pages.css";
import "./mcp.css";
import "./plugins.css";

const HOST_LABEL: Record<PluginHost, string> = {
  nocturne: "Nocturne",
  codex: "Codex",
  claude: "Claude Code",
};

const isBuiltinPlugin = (plugin: PluginOverview): boolean =>
  plugin.host === "nocturne" && plugin.marketplace === "builtin";

const isLocalNocturnePlugin = (plugin: PluginOverview): boolean =>
  plugin.host === "nocturne" && plugin.marketplace === "local";

const PLUGIN_CREATOR_ID = "nocturne:plugin-creator@builtin";
const PLUGIN_CREATOR_SKILL = "plugin-creator";

const isCallablePluginSkill = (skill: SkillOverview, plugin: PluginOverview): boolean =>
  skill.source === "plugin" &&
  (skill.plugin === undefined || skill.plugin === `${plugin.name}@${plugin.marketplace}`) &&
  skill.enabled &&
  skill.shadowedBy === undefined &&
  (skill.invocation === "both" || skill.invocation === "user") &&
  !skill.commandConflict;

const PLUGIN_GROUPS: readonly {
  key: string;
  title: string;
  match: (plugin: PluginOverview) => boolean;
}[] = [
  { key: "builtin", title: "内置", match: isBuiltinPlugin },
  {
    key: "nocturne",
    title: "Nocturne",
    match: (p) =>
      p.host === "nocturne" && p.marketplace !== "builtin" && p.source !== "marketplace",
  },
  { key: "codex", title: "Codex", match: (p) => p.host === "codex" },
  { key: "claude", title: "Claude Code", match: (p) => p.host === "claude" },
];

const UNSUPPORTED_REASON_LABEL: Record<PluginUnsupportedReason, string> = {
  point: "不支持的点位",
  type: "不支持的类型",
  async: "异步",
  user_config: "需要用户配置",
};

const MCP_SKIP_REASON_LABEL: Record<PluginMcpSkipReason, string> = {
  http: "不支持 HTTP",
  stored: "不支持凭据库",
  conflict: "与配置同名",
  invalid: "配置无效",
};

const pluginLabel = (plugin: PluginOverview): string => plugin.displayName ?? plugin.name;

export function PluginIcon({
  icon,
  size = "md",
}: {
  icon?: string | undefined;
  size?: "sm" | "md" | "lg";
}) {
  const imgSrc = useDataUriBlobUrl(icon);

  return (
    <span
      className={`plugin-icon plugin-icon-${size}${icon ? "" : " fallback"}`}
      aria-hidden="true"
    >
      {icon ? (
        imgSrc !== undefined ? (
          <img className="plugin-icon-img" src={imgSrc} alt="" />
        ) : null
      ) : (
        <Icon name="box_3" size={size === "sm" ? ICON_SM : size === "lg" ? 24 : ICON_MD} />
      )}
    </span>
  );
}

export function PluginsPage({
  openUrl,
  client,
  workspaceRoot,
  version,
  openDirectory,
  pickFolder,
  onTrySkill,
  openPlugin,
  loadLive,
  liveRevision,
}: {
  client: RpcClient | undefined;
  openUrl?: ((url: string) => Promise<void>) | undefined;
  workspaceRoot?: string | undefined;
  version: number;
  openDirectory: (path: string) => Promise<void>;
  pickFolder?: (() => Promise<string | null>) | undefined;
  onTrySkill?: ((skillName: string) => void) | undefined;
  openPlugin?: { id: string; seq: number } | undefined;
  loadLive?: (() => Promise<readonly McpLiveStatus[]>) | undefined;
  liveRevision?: string | undefined;
}) {
  const [data, setData] = useState<PluginsDescription>();
  const [tab, setTab] = useState<"installed" | "market">("installed");
  const [preview, setPreview] = useState<MarketplacePluginOverview>();
  const [configure, setConfigure] = useState<{ plugin: PluginOverview; enable: boolean }>();
  const [live, setLive] = useState<readonly McpLiveStatus[]>([]);
  useEffect(() => {
    let ignore = false;
    if (loadLive)
      void loadLive().then(
        (result) => {
          if (!ignore) setLive(result);
        },
        () => {
          if (!ignore) setLive([]);
        },
      );
    return () => {
      ignore = true;
    };
  }, [loadLive, liveRevision, version]);
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  const [selected, setSelected] = useState<string>();
  const [confirming, setConfirming] = useState<PluginOverview>();
  const [uninstalling, setUninstalling] = useState<PluginOverview>();
  const [tryMenuOpen, setTryMenuOpen] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [busy, setBusy] = useState(false);
  const tryBtnRef = useRef<HTMLButtonElement>(null);
  const refreshGeneration = useRef(0);
  const handledJumpSeq = useRef(0);

  useEffect(() => {
    if (openPlugin !== undefined && openPlugin.seq !== handledJumpSeq.current) {
      handledJumpSeq.current = openPlugin.seq;
      setError("");
      setTryMenuOpen(false);
      setSelected(openPlugin.id);
      setPreview(undefined);
    }
  }, [openPlugin]);

  useEffect(() => {
    setTryMenuOpen(false);
  }, [selected]);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => {
      setToast("");
    }, 2400);
    return () => {
      clearTimeout(timer);
    };
  }, [toast]);

  const refresh = useCallback(async () => {
    if (!client) return;
    const generation = ++refreshGeneration.current;
    try {
      const [result, skillsResult] = await Promise.all([
        client.runtime.describePlugins(),
        client.runtime
          .describeSkills(workspaceRoot !== undefined ? { workspaceRoot } : {})
          .catch(() => undefined),
      ]);
      if (generation !== refreshGeneration.current) return;
      setData(result);
      setSkills(skillsResult?.skills ?? []);
      setSelected((old) =>
        old !== undefined && result.plugins.some((p) => p.id === old) ? old : undefined,
      );
      setError("");
    } catch (e) {
      if (generation === refreshGeneration.current) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  }, [client, workspaceRoot]);
  const refreshLogin = useCallback(async () => {
    await refresh();
    if (loadLive) setLive(await loadLive());
  }, [refresh, loadLive]);
  const login = useMcpLogin(client, openUrl, refreshLogin, setError);

  useEffect(() => {
    void refresh();
    const off = client?.onProvidersChanged(() => {
      void refresh();
    });
    return () => {
      refreshGeneration.current++;
      off?.();
    };
  }, [client, refresh, version]);

  const plugin = selected !== undefined ? data?.plugins.find((p) => p.id === selected) : undefined;
  const tryableSkills =
    plugin !== undefined &&
    onTrySkill !== undefined &&
    plugin.state === "on" &&
    plugin.skills.length > 0
      ? plugin.skills.filter((name) =>
          skills.some((s) => s.name === name && isCallablePluginSkill(s, plugin)),
        )
      : [];

  const attempt = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const disablePlugin = async (target: PluginOverview) => {
    if (!client || busy) return;
    setBusy(true);
    setError("");
    await attempt(async () => {
      await client.runtime.setPluginEnabled({ id: target.id, enabled: false });
      setToast(`已停用 ${pluginLabel(target)}`);
      await refresh();
    });
    setBusy(false);
  };

  const enablePlugin = async (target: PluginOverview) => {
    if (!client || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.runtime.setPluginEnabled({ id: target.id, enabled: true });
      setConfirming(undefined);
      setToast(`已启用 ${pluginLabel(target)}`);
      await refresh();
    } catch (e) {
      setConfirming(undefined);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const installLocal = async () => {
    if (!client || !pickFolder || busy) return;
    setError("");
    let dir: string | null;
    try {
      dir = await pickFolder();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return;
    }
    if (!dir) return;
    setBusy(true);
    try {
      const installed = await client.runtime.installLocalPlugin({ path: dir });
      setData((prev) =>
        prev === undefined
          ? prev
          : prev.plugins.some((p) => p.id === installed.id)
            ? {
                ...prev,
                plugins: prev.plugins.map((p) => (p.id === installed.id ? installed : p)),
              }
            : { ...prev, plugins: [...prev.plugins, installed] },
      );
      setSelected(installed.id);
      setToast(`已安装 ${pluginLabel(installed)}`);
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const uninstallLocal = async (target: PluginOverview) => {
    if (!client || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.runtime.uninstallPlugin({ id: target.id });
      setUninstalling(undefined);
      setSelected(undefined);
      setToast(`已卸载 ${pluginLabel(target)}`);
      await refresh();
    } catch (e) {
      setUninstalling(undefined);
      setError(e instanceof Error ? e.message : String(e));
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const openConfirm = (target: PluginOverview) => {
    if (!client || busy) return;
    setError("");
    setConfirming(target);
  };

  const handleToggle = (target: PluginOverview) => {
    if (target.state === "on") {
      void disablePlugin(target);
      return;
    }
    if (isBuiltinPlugin(target)) {
      if (Object.values(target.userConfig ?? {}).some((f) => f.required && !f.filled)) {
        setConfigure({ plugin: target, enable: true });
        return;
      }
      void enablePlugin(target);
      return;
    }
    openConfirm(target);
  };

  const creatorPlugin = data?.plugins.find((p) => p.id === PLUGIN_CREATOR_ID);
  const canCreatePlugin =
    creatorPlugin?.state === "on" &&
    creatorPlugin.skills.includes(PLUGIN_CREATOR_SKILL) &&
    skills.some((s) => s.name === PLUGIN_CREATOR_SKILL && isCallablePluginSkill(s, creatorPlugin));

  const empty = data?.plugins.length === 0;
  const pageWarnings = data?.warnings ?? [];
  const groups = [
    ...PLUGIN_GROUPS,
    ...[
      ...new Set(data?.plugins.filter((p) => p.source === "marketplace").map((p) => p.marketplace)),
    ].map((name) => ({
      key: "market:" + name,
      title: name,
      match: (p: PluginOverview) => p.source === "marketplace" && p.marketplace === name,
    })),
  ];
  const installMarket = async (item: MarketplacePluginOverview) => {
    if (!client) return;
    const p = await client.runtime.installMarketplacePlugin({
      marketplace: item.marketplace,
      name: item.name,
    });
    await refresh();
    setPreview(undefined);
    setSelected(p.id);
  };

  return (
    <div className="page3 plugins-page">
      <div className="spage">
        <div className="readable">
          {plugin ? (
            <>
              <PageHeader
                title={pluginLabel(plugin)}
                crumb={{
                  parent: "插件",
                  onBack: () => {
                    setError("");
                    setSelected(undefined);
                  },
                }}
                actions={
                  <>
                    <Switch
                      checked={plugin.state === "on"}
                      aria-label={`启用 ${pluginLabel(plugin)}`}
                      disabled={busy || !client}
                      onChange={() => {
                        handleToggle(plugin);
                      }}
                    />
                    <MoreMenu
                      items={[
                        !!plugin.updateAvailable && {
                          label: `更新到 ${plugin.updateAvailable}`,
                          disabled: busy,
                          onSelect: () =>
                            void attempt(async () => {
                              if (!client) return;
                              await client.runtime.updatePlugin({ id: plugin.id });
                              await refresh();
                            }),
                        },
                        !!Object.keys(plugin.userConfig ?? {}).length && {
                          label: "配置",
                          onSelect: () => {
                            setConfigure({ plugin, enable: false });
                          },
                        },
                        plugin.state === "changed" && {
                          label: "重新确认",
                          disabled: busy || !client,
                          onSelect: () => {
                            openConfirm(plugin);
                          },
                        },
                        {
                          label: isMacOS() ? "在访达中显示" : "在资源管理器中打开",
                          title: isMacOS() ? "在访达中显示" : "在资源管理器中打开",
                          onSelect: () => void attempt(() => openDirectory(plugin.root)),
                        },
                        (isLocalNocturnePlugin(plugin) || plugin.source === "marketplace") && {
                          label: "卸载",
                          danger: true,
                          disabled: busy || !client,
                          onSelect: () => {
                            setError("");
                            setUninstalling(plugin);
                          },
                        },
                      ]}
                    />
                  </>
                }
              />
              {error && (
                <div className="errt" role="alert">
                  {error}
                </div>
              )}
              <div className="sbody">
                <div className="plugin-detail-hero">
                  <PluginIcon icon={plugin.icon} size="lg" />
                  {plugin.description !== undefined && plugin.description !== "" && (
                    <p className="plugin-detail-desc">{plugin.description}</p>
                  )}
                  {tryableSkills.length > 0 && (
                    <div className="plugin-try-wrap">
                      <Button
                        ref={tryBtnRef}
                        size="sm"
                        variant="primary"
                        disabled={busy || !client}
                        aria-haspopup={tryableSkills.length > 1 ? "menu" : undefined}
                        aria-expanded={tryableSkills.length > 1 ? tryMenuOpen : undefined}
                        onClick={() => {
                          if (tryableSkills.length === 1) {
                            const first = tryableSkills[0];
                            if (first !== undefined) onTrySkill?.(first);
                          } else {
                            setTryMenuOpen((open) => !open);
                          }
                        }}
                      >
                        立即试用
                      </Button>
                      {tryMenuOpen && tryableSkills.length > 1 && (
                        <Menu
                          anchor={tryBtnRef.current}
                          align="right"
                          label="选择技能"
                          onClose={() => {
                            setTryMenuOpen(false);
                          }}
                        >
                          {tryableSkills.map((skillName) => (
                            <MenuItem
                              key={skillName}
                              label={skillName}
                              onSelect={() => {
                                setTryMenuOpen(false);
                                onTrySkill?.(skillName);
                              }}
                            />
                          ))}
                        </Menu>
                      )}
                    </div>
                  )}
                </div>
                <SettingsGroup title="概况">
                  <SettingsRow label="位置">
                    <code>{plugin.root}</code>
                  </SettingsRow>
                  <SettingsRow label="版本">
                    {plugin.version ? (
                      <span className="val mono">{plugin.version}</span>
                    ) : (
                      <span className="val dim">—</span>
                    )}
                  </SettingsRow>
                  <SettingsRow label="来源">
                    <>
                      {HOST_LABEL[plugin.host]}
                      {plugin.marketplace ? (
                        <>
                          <span className="val dim"> · </span>
                          <span className="mono">{plugin.marketplace}</span>
                        </>
                      ) : null}
                    </>
                  </SettingsRow>
                </SettingsGroup>
                {(plugin.surfaces?.length ?? 0) > 0 && (
                  <SettingsGroup title="面板" plain count={plugin.surfaces?.length ?? 0}>
                    <div className="chips">
                      {(plugin.surfaces ?? []).map((surface) => (
                        <span key={surface.id}>{surface.title}</span>
                      ))}
                    </div>
                  </SettingsGroup>
                )}
                {plugin.hooks.length > 0 && (
                  <SettingsGroup title="Hook" plain count={plugin.hooks.length}>
                    <PluginHookList hooks={plugin.hooks} />
                  </SettingsGroup>
                )}
                {plugin.skills.length > 0 && (
                  <SettingsGroup title="技能" plain count={plugin.skills.length}>
                    <div className="chips">
                      {plugin.skills.map((name) => (
                        <span key={name}>{name}</span>
                      ))}
                    </div>
                  </SettingsGroup>
                )}
                {(plugin.agents?.length ?? 0) > 0 && (
                  <SettingsGroup title="子代理" plain count={plugin.agents?.length ?? 0}>
                    <PluginAgentList agents={plugin.agents ?? []} />
                  </SettingsGroup>
                )}
                {plugin.mcpServers.length > 0 && (
                  <SettingsGroup title="MCP 服务器" plain count={plugin.mcpServers.length}>
                    <PluginMcpServerList
                      servers={plugin.mcpServers}
                      actions={(s) => {
                        if (plugin.state !== "on") return null;
                        const target = { id: s.id, pluginId: plugin.id, workspaceRoot };
                        return s.loggedIn && openUrl ? (
                          <MoreMenu
                            label={`${s.id} 更多`}
                            size="sm"
                            items={[login.logout(target)]}
                          />
                        ) : (
                          (s.needsLogin === true ||
                            live.some((l) => l.name === s.id && l.state === "auth_required")) &&
                            login.button(target, s.consent)
                        );
                      }}
                      live={plugin.state === "on" ? live : undefined}
                    />
                  </SettingsGroup>
                )}
                {plugin.source !== "marketplace" && plugin.unsupported.length > 0 && (
                  <SettingsGroup title="不运行" count={plugin.unsupported.length}>
                    {plugin.unsupported.map((item, i) => (
                      <SettingsRow
                        key={`${item.point}-${item.reason}-${i}`}
                        label={<code>{item.point}</code>}
                      >
                        <span className="plugin-warn">{UNSUPPORTED_REASON_LABEL[item.reason]}</span>
                      </SettingsRow>
                    ))}
                  </SettingsGroup>
                )}
                <PluginWarnings warnings={plugin.warnings} />
              </div>
            </>
          ) : preview ? (
            <>
              <PageHeader
                title={preview.displayName ?? preview.name}
                crumb={{
                  parent: "插件",
                  onBack: () => {
                    setPreview(undefined);
                  },
                }}
                actions={
                  <Button
                    variant="primary"
                    disabled={!preview.installable || busy}
                    title={preview.reason}
                    onClick={() => void attempt(() => installMarket(preview))}
                  >
                    安装
                  </Button>
                }
              />
              <div className="sbody">
                <div className="plugin-detail-hero">
                  <PluginIcon icon={preview.icon} size="lg" />
                  <p className="plugin-detail-desc">{preview.description}</p>
                </div>
                <SettingsGroup title="概况">
                  <SettingsRow label="来源">
                    {preview.marketplace}
                    {preview.sourcePath && ` · ${preview.sourcePath}`}
                  </SettingsRow>
                  <SettingsRow label="版本">{preview.version ?? "—"}</SettingsRow>
                </SettingsGroup>
                {preview.mcpServers?.some((s) => !s.skipped) && (
                  <SettingsGroup
                    title="MCP 服务器"
                    count={preview.mcpServers.filter((s) => !s.skipped).length}
                    plain
                  >
                    <PluginMcpServerList servers={preview.mcpServers.filter((s) => !s.skipped)} />
                  </SettingsGroup>
                )}
                {error && (
                  <div role="alert" className="errt">
                    {error}
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <PageHeader
                title="插件"
                extra={
                  <SegmentedControl
                    role="tablist"
                    aria-label="插件"
                    size="sm"
                    options={[
                      { value: "installed", label: "已安装" },
                      { value: "market", label: "市场" },
                    ]}
                    value={tab}
                    onChange={setTab}
                  />
                }
                actions={
                  tab === "installed" && (pickFolder !== undefined || onTrySkill !== undefined) ? (
                    <>
                      {onTrySkill !== undefined ? (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={busy || !client || !canCreatePlugin}
                            onClick={() => {
                              onTrySkill(PLUGIN_CREATOR_SKILL);
                            }}
                          >
                            创建插件
                          </Button>
                          <MoreMenu
                            items={[
                              pickFolder !== undefined && {
                                label: "安装插件…",
                                disabled: busy || !client,
                                onSelect: () => {
                                  void installLocal();
                                },
                              },
                            ]}
                          />
                        </>
                      ) : (
                        <Button
                          size="sm"
                          disabled={busy || !client}
                          onClick={() => {
                            void installLocal();
                          }}
                        >
                          安装插件…
                        </Button>
                      )}
                    </>
                  ) : undefined
                }
              />
              {error && (
                <div className="errt" role="alert">
                  {error}
                </div>
              )}
              {tab === "market" ? (
                <PluginMarketList
                  onChange={refresh}
                  client={client}
                  plugins={data?.plugins ?? []}
                  revision={version}
                  icon={(value) => <PluginIcon icon={value} />}
                  onInstall={installMarket}
                  onSelect={(item) => {
                    setError("");
                    if (item.installed) setSelected(`nocturne:${item.name}@${item.marketplace}`);
                    else setPreview(item);
                  }}
                />
              ) : empty ? (
                <div>
                  <EmptyState>没有插件</EmptyState>
                  <PluginWarnings warnings={pageWarnings} />
                </div>
              ) : (
                <div className="sbody">
                  {groups.map((group) => {
                    const groupPlugins = data?.plugins.filter(group.match) ?? [];
                    if (groupPlugins.length === 0) return null;
                    return (
                      <SettingsGroup
                        key={group.key}
                        title={group.title}
                        count={groupPlugins.length}
                      >
                        {groupPlugins.map((p) => {
                          const label = pluginLabel(p);
                          const service =
                            p.state === "on"
                              ? p.mcpServers.find((s) => s.consent && !s.skipped)
                              : undefined;
                          const target = service && {
                            id: service.id,
                            pluginId: p.id,
                            workspaceRoot,
                          };
                          return (
                            <SettingsListRow
                              key={p.id}
                              leading={<PluginIcon icon={p.icon} />}
                              name={label}
                              badge={
                                p.version ? (
                                  <Badge className="plugin-version">{p.version}</Badge>
                                ) : undefined
                              }
                              description={p.description}
                              status={
                                service?.needsLogin ? (
                                  <span className="st warn">
                                    <span className="dot" aria-hidden="true" />
                                    需要登录
                                  </span>
                                ) : p.updateAvailable ? (
                                  "可更新"
                                ) : p.state === "changed" ? (
                                  <span className="st warn">
                                    <span className="dot" aria-hidden="true" />
                                    已更改
                                  </span>
                                ) : undefined
                              }
                              toggle={
                                <>
                                  {service?.needsLogin &&
                                    target &&
                                    login.button(target, service.consent)}
                                  {service?.loggedIn && target && openUrl && (
                                    <MoreMenu
                                      label={label + " 更多"}
                                      size="sm"
                                      items={[login.logout(target)]}
                                    />
                                  )}
                                  <Switch
                                    checked={p.state === "on"}
                                    aria-label={`启用 ${label}`}
                                    disabled={busy || !client}
                                    onChange={() => {
                                      handleToggle(p);
                                    }}
                                  />
                                </>
                              }
                              disabled={p.state === "off"}
                              onOpen={() => {
                                setError("");
                                setSelected(p.id);
                              }}
                            />
                          );
                        })}
                      </SettingsGroup>
                    );
                  })}
                  <PluginWarnings warnings={pageWarnings} />
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {login.dialog}
      {toast && (
        <div className="toast3" role="status">
          ✓ {toast}
        </div>
      )}
      {configure && (
        <PluginConfigDialog
          plugin={configure.plugin}
          enable={configure.enable}
          onClose={() => {
            setConfigure(undefined);
          }}
          onSave={async (values) => {
            if (!client) return;
            await client.runtime.setPluginConfig({ id: configure.plugin.id, values });
            if (configure.enable)
              await client.runtime.setPluginEnabled({ id: configure.plugin.id, enabled: true });
            setConfigure(undefined);
            await refresh();
          }}
        />
      )}
      {confirming !== undefined && (
        <PluginEnableDialog
          plugin={confirming}
          busy={busy}
          onCancel={() => {
            if (!busy) setConfirming(undefined);
          }}
          onConfirm={() => {
            if (Object.values(confirming.userConfig ?? {}).some((f) => f.required && !f.filled)) {
              setConfigure({ plugin: confirming, enable: true });
              setConfirming(undefined);
              return;
            }
            void enablePlugin(confirming);
          }}
        />
      )}
      {uninstalling !== undefined && (
        <PluginUninstallDialog
          plugin={uninstalling}
          busy={busy}
          onCancel={() => {
            if (!busy) setUninstalling(undefined);
          }}
          onConfirm={() => {
            void uninstallLocal(uninstalling);
          }}
        />
      )}
    </div>
  );
}

function PluginHookList({ hooks }: { hooks: readonly PluginHookOverview[] }) {
  return (
    <div className="plugin-hooks">
      {hooks.map((hook, i) => (
        <div
          key={`${hook.point}-${hook.matcher ?? ""}-${hook.command}-${i}`}
          className="plugin-hook-item"
        >
          <div className="plugin-hook-head">
            <span className="plugin-hook-point">{hook.point}</span>
            {hook.matcher !== undefined && hook.matcher !== "" && (
              <Badge className="plugin-hook-matcher">{hook.matcher}</Badge>
            )}
          </div>
          <code className="plugin-hook-cmd">{hook.command}</code>
        </div>
      ))}
    </div>
  );
}

function PluginAgentList({ agents }: { agents: readonly PluginAgentOverview[] }) {
  return (
    <div className="plugin-hooks">
      {agents.map((agent) => (
        <div key={agent.id} className="plugin-hook-item">
          <div className="plugin-hook-head">
            <span className="plugin-hook-point">{agent.name}</span>
          </div>
          <span className="plugin-agent-desc">{agent.description}</span>
        </div>
      ))}
    </div>
  );
}

function PluginMcpServerList({
  servers,
  live,
  actions,
}: {
  actions?: (server: PluginMcpServerOverview) => React.ReactNode;
  servers: readonly PluginMcpServerOverview[];
  live?: readonly McpLiveStatus[] | undefined;
}) {
  return (
    <div className="plugin-hooks">
      {servers.map((server) => (
        <div key={server.id} className="plugin-hook-item">
          <div className="plugin-hook-head">
            <div className="plugin-mcp-identity">
              <span className="plugin-hook-point">{server.id}</span>
              {server.command && <code className="plugin-hook-cmd">{server.command}</code>}
            </div>
            {!server.skipped &&
              (server.needsLogin === true ||
                live?.some((s) => s.name === server.id && s.state === "auth_required")) && (
                <span className="mcp-status">
                  <span className="dot warn" />
                  需要登录
                </span>
              )}
            {!server.skipped && actions?.(server)}
            {!server.skipped &&
              live?.some(
                (s) => s.name === server.id && (s.state === "failed" || s.state === "crashed"),
              ) && <span className="plugin-warn">不可用</span>}
            {server.skipped === true && (
              <span className="plugin-warn">
                {server.skipReason !== undefined
                  ? MCP_SKIP_REASON_LABEL[server.skipReason]
                  : "已跳过"}
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function PluginUnsupportedList({ unsupported }: { unsupported: readonly PluginUnsupportedHook[] }) {
  return (
    <div className="plugin-dlg-unsupported">
      {unsupported.map((item, i) => (
        <div key={`${item.point}-${item.reason}-${i}`} className="plugin-dlg-unsupported-row">
          <code>{item.point}</code>
          <span className="plugin-warn">{UNSUPPORTED_REASON_LABEL[item.reason]}</span>
        </div>
      ))}
    </div>
  );
}

function PluginEnableDialog({
  plugin,
  busy,
  onCancel,
  onConfirm,
}: {
  plugin: PluginOverview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = `启用 ${pluginLabel(plugin)}`;
  return (
    <Scrim onClose={onCancel}>
      <div className="dlg" role="dialog" aria-label={title}>
        <div className="dh3">
          <b>{title}</b>
        </div>
        <div className="db">
          {plugin.hooks.length > 0 && (
            <div className="plugin-dlg-section">
              <div className="plugin-dlg-title">Hook</div>
              <PluginHookList hooks={plugin.hooks} />
            </div>
          )}
          {plugin.skills.length > 0 && (
            <div className="plugin-dlg-section">
              <div className="plugin-dlg-title">技能</div>
              <div className="chips">
                {plugin.skills.map((name) => (
                  <span key={name}>{name}</span>
                ))}
              </div>
            </div>
          )}
          {(plugin.agents?.length ?? 0) > 0 && (
            <div className="plugin-dlg-section">
              <div className="plugin-dlg-title">子代理</div>
              <PluginAgentList agents={plugin.agents ?? []} />
            </div>
          )}
          {plugin.mcpServers.length > 0 && (
            <div className="plugin-dlg-section">
              <div className="plugin-dlg-title">MCP 服务器</div>
              <PluginMcpServerList servers={plugin.mcpServers} />
            </div>
          )}
          {plugin.unsupported.length > 0 && (
            <div className="plugin-dlg-section">
              <div className="plugin-dlg-title">不运行</div>
              <PluginUnsupportedList unsupported={plugin.unsupported} />
            </div>
          )}
        </div>
        <div className="df">
          <span className="sp" />
          <Button disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" disabled={busy} onClick={onConfirm}>
            启用
          </Button>
        </div>
      </div>
    </Scrim>
  );
}

function PluginUninstallDialog({
  plugin,
  busy,
  onCancel,
  onConfirm,
}: {
  plugin: PluginOverview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const title = `卸载 ${pluginLabel(plugin)}？`;
  return (
    <Scrim onClose={onCancel}>
      <div className="dlg narrow" role="dialog" aria-label={title}>
        <div className="dh3">
          <b>{title}</b>
        </div>
        <div className="df">
          <span className="sp" />
          <Button disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button variant="danger-solid" disabled={busy} onClick={onConfirm}>
            卸载
          </Button>
        </div>
      </div>
    </Scrim>
  );
}

function PluginWarnings({ warnings }: { warnings: readonly string[] }) {
  return warnings.length ? (
    <details className="plugin-warnings">
      <summary>
        <Icon name="right_small" size={ICON_SM} className="fold-arrow" />
        {warnings.length} 条警告，查看
      </summary>
      {warnings.map((w, i) => (
        <div key={`${i}-${w}`}>{w}</div>
      ))}
    </details>
  ) : null;
}
