/**
 * 子代理设置页（ADR-0058/0105/0108；ADR-0130 §2 拆分后）：
 * 内置及用户档位、项目定义、插件提供的子代理与对应添加、模型覆盖和只读来源。
 * 外部 agent 的连接管理在独立的「外部 Agent」页。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type {
  ExternalAgentOverview,
  PluginAgentOverview,
  PluginOverview,
  ProjectSubagentOverview,
  SubagentProfileConfig,
} from "@nocturne/core/protocol";
import { Dropdown } from "./Dropdown";
import { PluginIcon } from "./PluginsPage";
import { profilesFromSettings, SubagentProfileEditor } from "./SubagentProfileEditor";
import type { ModelInfo, SettingItem, SettingsPatch } from "./rpc-types";
import {
  Badge,
  Button,
  PageHeader,
  SettingsGroup,
  SettingsListRow,
  SettingsRow,
  Switch,
} from "./ui";
import "./subagent-profiles.css";
import "./pages.css";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function profilePatch(name: string, value: SubagentProfileConfig | null): SettingsPatch {
  const patch: SettingsPatch = {};
  patch[`subagents.profiles.${name}`] = value;
  return patch;
}

function pluginModelPatch(id: string, value: string | null): SettingsPatch {
  const patch: SettingsPatch = {};
  patch[`subagents.pluginModels.${id}`] = value;
  return patch;
}

function modelIdOf(modelRef: string, models: readonly ModelInfo[]): string {
  const found = models.find((m) => `${m.ref.provider}/${m.ref.model}` === modelRef);
  if (found !== undefined) return found.ref.model;
  const slash = modelRef.indexOf("/");
  return slash >= 0 ? modelRef.slice(slash + 1) : modelRef;
}

function pluginGroupRank(plugin: PluginOverview): number {
  if (plugin.host === "nocturne" && plugin.marketplace === "builtin") return 0;
  if (plugin.host === "nocturne") return 1;
  if (plugin.host === "codex") return 2;
  return 3;
}

type ProfileView =
  | { kind: "list" }
  | { kind: "profile"; name: string }
  | { kind: "newProfile" }
  | { kind: "projectAgent"; id: string }
  | { kind: "pluginAgent"; id: string };

export function SubagentProfilesPage({
  client,
  workspaceRoot,
  version,
}: {
  client: RpcClient | undefined;
  workspaceRoot: string | undefined;
  version: number;
}) {
  const [projectAgents, setProjectAgents] = useState<ProjectSubagentOverview[]>([]);
  const [projectWarnings, setProjectWarnings] = useState<string[]>([]);
  const [plugins, setPlugins] = useState<PluginOverview[]>([]);
  const [items, setItems] = useState<SettingItem[]>([]);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [agents, setAgents] = useState<ExternalAgentOverview[]>([]);
  const [view, setView] = useState<ProfileView>({ kind: "list" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const generation = useRef(0);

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
    const current = ++generation.current;
    const accept = () => current === generation.current;
    try {
      await Promise.all([
        client.runtime.describeSettings({ workspaceRoot }).then((data) => {
          if (accept()) setItems(data);
        }),
        client.runtime.listModels({ workspaceRoot }).then((data) => {
          if (accept()) setModels(data);
        }),
        client.runtime
          .describePlugins()
          .catch(() => undefined)
          .then((data) => {
            if (accept() && data !== undefined) setPlugins(data.plugins);
          }),
        client.runtime
          .describeProjectSubagents({ workspaceRoot })
          .catch(() => undefined)
          .then((data) => {
            if (!accept() || data === undefined) return;
            setProjectAgents(data.agents);
            setProjectWarnings(data.warnings);
          }),
        // 编辑器的外部 agent 预览用连接清单；未配置完成的受管默认行（无启动命令）不可选，
        // 该页不管理连接本身
        client.runtime
          .describeExternalAgents({ workspaceRoot })
          .catch(() => undefined)
          .then((data) => {
            if (!accept() || data === undefined) return;
            setAgents(data.agents.filter((agent) => agent.command !== ""));
          }),
      ]);
    } catch (e) {
      if (accept()) setError(message(e));
    }
  }, [client, workspaceRoot]);

  useEffect(() => {
    void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh, version]);

  const profiles = profilesFromSettings(items);
  const defaultModel = items.find((item) => item.key === "modelRoles.task")?.effective;

  const currentProfileConfig: SubagentProfileConfig | undefined =
    view.kind === "newProfile"
      ? { description: "", enabled: true }
      : view.kind === "profile"
        ? view.name === "default"
          ? {
              description: "",
              enabled: true,
              ...(defaultModel ? { model: defaultModel } : {}),
            }
          : profiles.find((profile) => profile.name === view.name)?.config
        : undefined;

  const changed = async (text: string) => {
    setToast(text);
    await refresh();
  };

  const saveProfile = async (patch: SettingsPatch) => {
    if (!client) return;
    await client.runtime.updateSettings(patch, { workspaceRoot });
    const profileEntry = Object.entries(patch).find(([key]) =>
      key.startsWith("subagents.profiles."),
    );
    const profileKey = profileEntry?.[0];
    const savedName =
      profileKey !== undefined ? profileKey.slice("subagents.profiles.".length) : "default";
    const isDelete = profileEntry?.[1] === null;
    await refresh();
    if (isDelete) {
      setView({ kind: "list" });
      setToast(`已删除 ${savedName}`);
    } else {
      if (view.kind === "newProfile" && profileKey !== undefined) {
        setView({ kind: "profile", name: savedName });
      }
      setToast(`已保存 ${savedName}`);
    }
  };

  const toggleProfileRow = async (
    entry: { name: string; config: SubagentProfileConfig },
    enabled: boolean,
  ) => {
    if (!client) return;
    setBusy(true);
    setError("");
    try {
      await client.runtime.updateSettings(profilePatch(entry.name, { ...entry.config, enabled }), {
        workspaceRoot,
      });
      await refresh();
      setToast(enabled ? "已启用" : "已停用");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const activeProjectAgents = projectAgents.filter((agent) => agent.shadowedBy === undefined);
  const activeProjectIds = new Set(activeProjectAgents.map((agent) => agent.id));

  // 与插件页分组顺序一致（内置 → Nocturne → Codex → Claude Code），
  // 已启用且带子代理的插件按名去重（保留发现顺序的第一个，与 Core 同口径）；
  // 与项目子代理 id 冲突的插件条目跳过（ADR-0108）
  const pluginAgentGroups = (() => {
    const seenNames = new Set<string>();
    const active: { plugin: PluginOverview; agents: PluginAgentOverview[] }[] = [];
    for (const plugin of plugins) {
      if (plugin.state !== "on" || (plugin.agents?.length ?? 0) === 0) continue;
      if (seenNames.has(plugin.name)) continue;
      seenNames.add(plugin.name);
      const visible = (plugin.agents ?? []).filter((agent) => !activeProjectIds.has(agent.id));
      if (visible.length === 0) continue;
      active.push({ plugin, agents: visible });
    }
    return active.sort((a, b) => pluginGroupRank(a.plugin) - pluginGroupRank(b.plugin));
  })();

  const basePluginModelOptions = [
    { value: "", label: "跟随默认" },
    ...models
      .filter((m) => !m.unavailable)
      .map((m) => ({
        value: `${m.ref.provider}/${m.ref.model}`,
        label: m.displayName ?? m.ref.model,
        description: m.ref.provider,
      })),
  ];
  const pluginModelOptionsFor = (selected: string) =>
    selected !== "" && !basePluginModelOptions.some((opt) => opt.value === selected)
      ? [
          ...basePluginModelOptions,
          { value: selected, label: modelIdOf(selected, models), disabled: "不可用" },
        ]
      : basePluginModelOptions;

  const savePluginAgentModel = async (agentId: string, nextModel: string) => {
    if (!client) return;
    setBusy(true);
    setError("");
    try {
      await client.runtime.updateSettings(
        pluginModelPatch(agentId, nextModel === "" ? null : nextModel),
        { workspaceRoot },
      );
      await refresh();
      setToast("已保存");
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const currentProjectAgent =
    view.kind === "projectAgent"
      ? activeProjectAgents.find((agent) => agent.id === view.id)
      : undefined;

  const currentPluginAgent =
    view.kind === "pluginAgent"
      ? pluginAgentGroups
          .flatMap((group) => group.agents.map((agent) => ({ plugin: group.plugin, agent })))
          .find((entry) => entry.agent.id === view.id)
      : undefined;

  const previewProjectAgents = activeProjectAgents.map((agent) => ({
    id: agent.id,
    description: agent.description,
    effort: agent.effort,
  }));

  const previewPluginAgents = pluginAgentGroups.flatMap((group) =>
    group.agents.map((agent) => ({
      id: agent.id,
      description: agent.description,
      effort: agent.effort,
      model: items.find((item) => item.key === `subagents.pluginModels.${agent.id}`)?.effective,
    })),
  );

  const openList = () => {
    setError("");
    setView({ kind: "list" });
  };

  const renderBody = () => {
    if (view.kind === "projectAgent" && currentProjectAgent) {
      return (
        <>
          <PageHeader
            crumb={{ parent: "子代理", onBack: openList }}
            title={<span className="mono">{currentProjectAgent.name}</span>}
          />
          {error && (
            <p className="errt" role="alert">
              {error}
            </p>
          )}
          <div className="sbody">
            <SettingsGroup plain>
              <SettingsRow label="名称">
                <span className="val mono">{currentProjectAgent.id}</span>
              </SettingsRow>
              <SettingsRow label="描述">
                <p className="plugin-agent-detail-desc">{currentProjectAgent.description}</p>
              </SettingsRow>
              <SettingsRow label="来源">
                <span className="val mono project-agent-path">{currentProjectAgent.path}</span>
              </SettingsRow>
              <SettingsRow label="工具">
                {currentProjectAgent.tools !== undefined ? (
                  currentProjectAgent.tools.length > 0 ? (
                    <div className="plugin-agent-tools">
                      {currentProjectAgent.tools.map((tool) => (
                        <span key={tool}>{tool}</span>
                      ))}
                    </div>
                  ) : (
                    <span className="val">无</span>
                  )
                ) : (
                  <span className="val">全部</span>
                )}
              </SettingsRow>
              <SettingsRow label="思考档位">
                <span className="val mono">{currentProjectAgent.effort ?? "跟随会话"}</span>
              </SettingsRow>
            </SettingsGroup>
          </div>
        </>
      );
    }

    if (view.kind === "pluginAgent" && currentPluginAgent) {
      const { plugin, agent } = currentPluginAgent;
      const modelItem = items.find((item) => item.key === `subagents.pluginModels.${agent.id}`);
      const selectedModel = modelItem?.effective ?? "";
      const ro = modelItem !== undefined && modelItem.source !== "settings";
      return (
        <>
          <PageHeader
            crumb={{ parent: "子代理", onBack: openList }}
            title={<span className="mono">{agent.name}</span>}
          />
          {error && (
            <p className="errt" role="alert">
              {error}
            </p>
          )}
          <div className="sbody">
            <SettingsGroup plain>
              <SettingsRow label="名称">
                <span className="val mono">{agent.id}</span>
              </SettingsRow>
              <SettingsRow label="描述">
                <p className="plugin-agent-detail-desc">{agent.description}</p>
              </SettingsRow>
              <SettingsRow label="来源插件">
                <span className="val">{plugin.displayName ?? plugin.name}</span>
              </SettingsRow>
              <SettingsRow label="工具清单">
                {agent.tools !== undefined && agent.tools.length > 0 ? (
                  <div className="plugin-agent-tools">
                    {agent.tools.map((tool) => (
                      <span key={tool}>{tool}</span>
                    ))}
                  </div>
                ) : (
                  <span className="val">全部</span>
                )}
              </SettingsRow>
              <SettingsRow label="模型">
                <Dropdown
                  label="模型"
                  value={selectedModel}
                  searchable
                  disabled={!client || busy || ro ? "不可编辑" : undefined}
                  options={pluginModelOptionsFor(selectedModel)}
                  onChange={(next) => {
                    if (next === selectedModel) return;
                    void savePluginAgentModel(agent.id, next);
                  }}
                />
              </SettingsRow>
            </SettingsGroup>
          </div>
        </>
      );
    }

    if (view.kind === "newProfile" || (view.kind === "profile" && currentProfileConfig)) {
      const profileName = view.kind === "newProfile" ? "" : view.name;
      return (
        <SubagentProfileEditor
          key={view.kind === "newProfile" ? "new-profile" : `profile-${profileName}`}
          name={profileName}
          initial={currentProfileConfig ?? { description: "", enabled: true }}
          creating={view.kind === "newProfile"}
          items={items}
          models={models}
          agents={agents}
          projectAgents={previewProjectAgents}
          pluginAgents={previewPluginAgents}
          onSave={saveProfile}
          onCancel={openList}
          onDelete={async () => {
            if (view.kind !== "profile" || view.name === "default") return;
            await saveProfile(profilePatch(view.name, null));
          }}
        />
      );
    }

    // 列表页
    const defaultEntry = {
      name: "default",
      config: {
        description: "通用",
        enabled: true,
        ...(defaultModel ? { model: defaultModel } : {}),
      } satisfies SubagentProfileConfig,
      readonly: true,
    };

    return (
      <>
        <PageHeader
          title="子代理"
          actions={
            <Button
              variant="primary"
              size="sm"
              disabled={!client || busy}
              onClick={() => {
                setError("");
                setView({ kind: "newProfile" });
              }}
            >
              添加档位
            </Button>
          }
        />
        {error && (
          <div className="desc err" role="alert">
            {error}
          </div>
        )}
        {projectWarnings.map((warning, i) => (
          <div className="desc err" role="status" key={`${i}-${warning}`}>
            {warning}
          </div>
        ))}
        <div className="sbody">
          <SettingsGroup title="内置档位" count={profiles.length + 1} plain>
            <SettingsListRow
              key={defaultEntry.name}
              name={defaultEntry.name}
              mono
              badge={
                defaultEntry.config.model !== undefined ? (
                  <Badge>{modelIdOf(defaultEntry.config.model, models)}</Badge>
                ) : undefined
              }
              description={defaultEntry.config.description}
              status="默认"
              onOpen={() => {
                setError("");
                setView({ kind: "profile", name: "default" });
              }}
            />
            {profiles.map((entry) => {
              const ro = entry.item.source !== "settings";
              return (
                <SettingsListRow
                  key={entry.name}
                  name={entry.name}
                  mono
                  badge={
                    entry.config.model !== undefined ? (
                      <Badge>{modelIdOf(entry.config.model, models)}</Badge>
                    ) : undefined
                  }
                  description={entry.config.description}
                  disabled={!entry.config.enabled}
                  toggle={
                    <Switch
                      aria-label={`启用 ${entry.name}`}
                      checked={entry.config.enabled}
                      disabled={!client || busy || ro}
                      onChange={(next) => {
                        void toggleProfileRow(entry, next);
                      }}
                    />
                  }
                  onOpen={() => {
                    setError("");
                    setView({ kind: "profile", name: entry.name });
                  }}
                />
              );
            })}
          </SettingsGroup>
          {activeProjectAgents.length > 0 && (
            <SettingsGroup title="项目" count={activeProjectAgents.length} plain>
              {activeProjectAgents.map((agent) => (
                <SettingsListRow
                  key={agent.id}
                  className="plugin-agent-row"
                  name={agent.name}
                  mono
                  description={agent.description}
                  onOpen={() => {
                    setError("");
                    setView({ kind: "projectAgent", id: agent.id });
                  }}
                />
              ))}
            </SettingsGroup>
          )}
          {pluginAgentGroups.map(({ plugin, agents: pluginAgents }) => (
            <SettingsGroup
              key={plugin.id}
              title={plugin.displayName ?? plugin.name}
              count={pluginAgents.length}
              plain
            >
              {pluginAgents.map((agent) => {
                const modelItem = items.find(
                  (item) => item.key === `subagents.pluginModels.${agent.id}`,
                );
                const selectedModel = modelItem?.effective ?? "";
                const ro = modelItem !== undefined && modelItem.source !== "settings";
                return (
                  <SettingsListRow
                    key={agent.id}
                    className="plugin-agent-row"
                    leading={<PluginIcon icon={plugin.icon} size="md" />}
                    name={agent.name}
                    mono
                    badge={
                      agent.tools !== undefined ? (
                        <Badge>{`${agent.tools.length} 个工具`}</Badge>
                      ) : undefined
                    }
                    description={agent.description}
                    toggle={
                      <span
                        className="plugin-agent-model"
                        onClick={(event) => {
                          event.stopPropagation();
                        }}
                      >
                        <Dropdown
                          label={`${agent.name} 模型`}
                          value={selectedModel}
                          searchable
                          disabled={!client || busy || ro ? "不可编辑" : undefined}
                          options={pluginModelOptionsFor(selectedModel)}
                          onChange={(next) => {
                            if (next === selectedModel) return;
                            void savePluginAgentModel(agent.id, next);
                          }}
                        />
                      </span>
                    }
                    onOpen={() => {
                      setError("");
                      setView({ kind: "pluginAgent", id: agent.id });
                    }}
                  />
                );
              })}
            </SettingsGroup>
          ))}
        </div>
      </>
    );
  };

  return (
    <div className="page3 subagent-profiles-page">
      <div className="spage">
        <div className="readable">{renderBody()}</div>
      </div>
      {toast && (
        <div className="toast3" role="status">
          ✓ {toast}
        </div>
      )}
    </div>
  );
}
