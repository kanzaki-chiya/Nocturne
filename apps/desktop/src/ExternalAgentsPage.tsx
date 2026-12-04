/**
 * 外部 Agent 设置页（ADR-0130）：
 * 外部连接列表、编辑器、启停、连接测试、最近测试及宿主实际声明的会话配置项。
 * 受管配方（Claude Code）的唯一必需操作是列表行的开关：发现本机 CLI、
 * 准备受管适配器、真实 ACP 握手成功后自动保存启用状态（ADR-0130 §3）。
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import { EXTERNAL_AGENT_PRESETS, externalAgentSessionRecipe } from "@nocturne/core/protocol";
import type {
  ExternalAgentConfig,
  ExternalAgentOverview,
  ExternalAgentPrepareResult,
  ExternalAgentProbeResult,
  ExternalSessionQuota,
  SkillOverview,
} from "@nocturne/core/protocol";
import { Dropdown } from "./Dropdown";
import { BrandIcon } from "./BrandIcon";
import { externalAgentIcon } from "./brand-icons";
import { MoreMenu } from "./MoreMenu";
import { ConfirmDialog } from "./ProvidersPage";
import { externalAgentSlashConflict } from "./commands";
import { formatTime, probeCache, quotaCache, type ProbeRecord } from "./external-agent-probe";
import { isQuotaLow, quotaDisplayPercent, quotaResetLabel, sortQuotaWindows } from "./quota-format";
import {
  Badge,
  Button,
  Field,
  FormFooter,
  ICON_MD,
  ICON_SM,
  Icon,
  PageHeader,
  SettingsGroup,
  SettingsListRow,
  SettingsRow,
  Switch,
} from "./ui";
import "./pages.css";
import "./mcp.css";
import "./external-agents.css";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
export { EXTERNAL_AGENT_PRESETS };

const resultText = (result: ExternalAgentProbeResult | undefined): ReactNode =>
  !result ? (
    "未测试"
  ) : result.ok ? (
    <>
      连接成功
      {result.agentInfo && (
        <span className="muted-value">
          {result.agentInfo.name} {result.agentInfo.version}
        </span>
      )}
    </>
  ) : (
    (result.error?.message ?? "连接失败")
  );

// 探测只用启动参数（不发 configOptions），保存时据此判断测试结果是否仍然有效
const launchKey = (config: ExternalAgentConfig) =>
  JSON.stringify([config.command, config.args, config.env ?? {}]);

function configOf(agent: ExternalAgentOverview): ExternalAgentConfig {
  return {
    name: agent.name,
    command: agent.command,
    args: agent.args,
    enabled: agent.enabled,
    ...(agent.env ? { env: agent.env } : {}),
    ...(agent.mode ? { mode: agent.mode } : {}),
    ...(agent.description ? { description: agent.description } : {}),
    ...(agent.configOptions ? { configOptions: agent.configOptions } : {}),
    ...(agent.managedAdapter ? { managedAdapter: agent.managedAdapter } : {}),
  };
}

function stringMap(text: string, label: string): Record<string, string> {
  const value: unknown = JSON.parse(text || "{}");
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== "object" ||
    Object.values(value).some((v) => typeof v !== "string")
  )
    throw new Error(`${label}必须是值为字符串的 JSON 对象`);
  return value as Record<string, string>;
}

function readonlyReasonOf(agent: ExternalAgentOverview): string | undefined {
  if (agent.editable) return undefined;
  if (agent.managed?.unconfigured) return undefined;
  const sourcePath =
    agent.path ?? (agent.origin === "app" ? "external-agents.json" : "config.json");
  return `来自 ${sourcePath}，请修改该文件`;
}

/**
 * 原生配方行的副标题：CLI 调用形态（omp acp）；适配器行在调用处用包名+版本。
 * cliCommand 缺失（手写 managedAdapter 标记的退化配置）时不渲染副标题，不回退到任何文字。
 */
function managedDescription(
  managed: NonNullable<ExternalAgentOverview["managed"]>,
): string | undefined {
  return managed.cliCommand;
}

/**
 * 受管详情的订阅额度（ADR-0138 §12）：配方声明了 `session.quota` 且条目已启用时，
 * 进入详情、从停用变为启用后各读一次，不轮询。离开详情或换条目后迟到的结果丢弃；
 * 本次应用运行内的上次结果先显示，读到新结果再替换，失败或无数据保留上次结果；
 * 停用时立即不显示并丢掉上次结果。
 */
function useExternalAgentQuota(
  client: RpcClient | undefined,
  agent: ExternalAgentOverview | undefined,
): ExternalSessionQuota | undefined {
  const name = agent?.name;
  const recipe = agent?.managed?.recipe;
  const supported =
    recipe !== undefined && externalAgentSessionRecipe(recipe)?.session.quota !== undefined;
  const active = supported && agent?.enabled === true && agent.managed?.unconfigured !== true;
  const [, setReceived] = useState(0);
  useEffect(() => {
    if (name === undefined || !supported) return;
    if (!active) {
      quotaCache.delete(name);
      return;
    }
    if (!client) return;
    let current = true;
    client.runtime.readExternalAgentQuota({ name }).then(
      (result) => {
        if (!current || result === null) return;
        quotaCache.set(name, result);
        setReceived((count) => count + 1);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [client, name, supported, active]);
  return active && name !== undefined ? quotaCache.get(name) : undefined;
}

/** 一个额度组一张卡片：每个窗口一行，右侧依次是重置时间、定宽进度条与剩余百分比 */
function QuotaGroup({ group, now }: { group: ExternalSessionQuota["groups"][number]; now: Date }) {
  return (
    <SettingsGroup title={group.name}>
      {sortQuotaWindows(group.windows).map(({ label, remainingPercent, resetsAt }, index) => {
        const resetLabel = quotaResetLabel(resetsAt, now);
        const displayedPercent = quotaDisplayPercent(remainingPercent);
        return (
          <SettingsRow
            key={index}
            label={label}
            className={isQuotaLow(displayedPercent) ? "quota-row quota-low" : "quota-row"}
          >
            {resetLabel !== undefined && (
              <time className="val quota-reset" dateTime={resetsAt}>
                {resetLabel}
              </time>
            )}
            <span className="quota-meter">
              <span
                className="quota-track"
                role="progressbar"
                aria-label={`${group.name} ${label}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={remainingPercent}
              >
                <span className="quota-fill" style={{ width: `${remainingPercent}%` }} />
              </span>
              <span className="val quota-remaining">剩余 {displayedPercent}%</span>
            </span>
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );
}

type AgentView =
  | { kind: "list" }
  | { kind: "agent"; name: string }
  | { kind: "agentForm"; config: ExternalAgentConfig; replace: boolean };

/** 一次失败的启用准备（按 agent 名记住，供原处重试与针对性引导） */
interface PrepareFailure {
  stage: NonNullable<ExternalAgentPrepareResult["stage"]>;
  code: string;
  message: string;
}

export function ExternalAgentsPage({
  client,
  workspaceRoot,
  version,
  openUrl,
}: {
  client: RpcClient | undefined;
  workspaceRoot: string | undefined;
  version: number;
  openUrl?: ((url: string) => void) | undefined;
}) {
  const [agents, setAgents] = useState<ExternalAgentOverview[]>([]);
  const [skills, setSkills] = useState<SkillOverview[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [view, setView] = useState<AgentView>({ kind: "list" });
  const [results, setResultsState] = useState<Record<string, ProbeRecord>>(() =>
    Object.fromEntries(probeCache),
  );
  const setResults = useCallback(
    (update: (old: Record<string, ProbeRecord>) => Record<string, ProbeRecord>) => {
      setResultsState((old) => {
        const next = update(old);
        probeCache.clear();
        for (const [key, value] of Object.entries(next)) probeCache.set(key, value);
        return next;
      });
    },
    [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [toast, setToast] = useState("");
  const [deleting, setDeleting] = useState(false);
  const generation = useRef(0);
  // 每个受管 agent 的准备状态：进行中（禁用开关）或最近一次失败（引导重试）
  const [preparing, setPreparing] = useState<Record<string, boolean>>({});
  const [failures, setFailures] = useState<Record<string, PrepareFailure>>({});
  // 迟到结果丢弃：prepare 尝试序号 + 组件挂载标记
  const prepareAttempts = useRef<Record<string, number>>({});
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
        client.runtime.describeExternalAgents({ workspaceRoot }).then((data) => {
          if (!accept()) return;
          setAgents(data.agents);
          setWarnings(data.warnings);
        }),
        client.runtime.describeSkills({ workspaceRoot }).then((data) => {
          if (accept()) setSkills(data.skills);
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

  const currentAgent =
    view.kind === "agent" ? agents.find((agent) => agent.name === view.name) : undefined;
  const recentAgentProbe = currentAgent ? results[currentAgent.name] : undefined;
  const quota = useExternalAgentQuota(
    client,
    currentAgent?.managed !== undefined ? currentAgent : undefined,
  );

  const changed = async (text: string) => {
    // RPC 在响应之前发 providersChanged；单后台下 App 只刷新本会话的数据版本。
    setToast(text);
    await refresh();
  };

  const mutate = async (action: () => Promise<unknown>, text: string) => {
    setBusy(true);
    setError("");
    try {
      await action();
      await changed(text);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const probeAgent = async (agentName: string) => {
    if (!client) return;
    setBusy(true);
    setError("");
    try {
      const result = await client.runtime.probeExternalAgent({ name: agentName });
      setResults((old) => ({
        ...old,
        [agentName]: { result, at: formatTime() },
      }));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  /**
   * 受管 agent 的开关（ADR-0130 §3）：启用永远走一次性启用流程
   * （发现 CLI → 准备适配器 → 握手 → 保存），失败不写入配置；
   * 停用沿用普通启停。迟到结果只更新界面，配置真实状态以重读为准。
   */
  const toggleManaged = async (agent: ExternalAgentOverview, enabled: boolean) => {
    if (!client || preparing[agent.name]) return;
    if (!enabled) {
      if (agent.managed?.unconfigured) return;
      await mutate(
        () =>
          client.runtime.setExternalAgentEnabled({
            name: agent.name,
            enabled: false,
          }),
        "已停用",
      );
      return;
    }
    setPreparing((old) => ({ ...old, [agent.name]: true }));
    setFailures((old) => {
      const { [agent.name]: _removed, ...rest } = old;
      return rest;
    });
    setError("");
    // 尝试序号：慢请求迟到时（用户已再次点击或离开页面）整体丢弃，不覆盖新状态
    const attempt = (prepareAttempts.current[agent.name] ?? 0) + 1;
    prepareAttempts.current[agent.name] = attempt;
    const stale = () => !mountedRef.current || prepareAttempts.current[agent.name] !== attempt;
    const endPreparing = () => {
      setPreparing((old) => {
        const { [agent.name]: _removed, ...rest } = old;
        return rest;
      });
    };
    try {
      const result = await client.runtime.prepareExternalAgent({ name: agent.name });
      if (stale()) return;
      endPreparing(); // 先结束准备态再刷新，避免「正在准备」与结果/引导同框
      if (result.ok) {
        // 成功同时是一次真实握手：写入最近测试，详情页直接可读
        if (result.probe !== undefined) {
          const probeResult = result.probe;
          setResults((old) => ({
            ...old,
            [agent.name]: { result: probeResult, at: formatTime() },
          }));
        }
        await changed("已启用");
      } else {
        setFailures((old) => ({
          ...old,
          [agent.name]: {
            stage: result.stage ?? "install",
            code: result.error?.code ?? "external_agent_failed",
            message: result.error?.message ?? "准备失败",
          },
        }));
        await refresh();
      }
    } catch (e) {
      if (stale()) return;
      endPreparing();
      setFailures((old) => ({
        ...old,
        [agent.name]: { stage: "install", code: "external_agent_failed", message: message(e) },
      }));
    }
  };

  // 受管默认行在最前（Core 已保证），自定义可编辑条目其次，只读最后
  const orderedAgents = [
    ...agents.filter((agent) => agent.managed !== undefined),
    ...agents.filter((agent) => agent.managed === undefined && agent.editable),
    ...agents.filter((agent) => agent.managed === undefined && !agent.editable),
  ];

  const openList = () => {
    setError("");
    setDeleting(false);
    setView({ kind: "list" });
  };

  /** 重试入口：受管条目重新走一次性启用（发现→安装→握手→保存） */
  const retryAction = (agent: ExternalAgentOverview): ReactNode => (
    <button
      type="button"
      className="linklike"
      disabled={!client || busy || preparing[agent.name] === true}
      onClick={() => {
        void toggleManaged(agent, true);
      }}
    >
      重试
    </button>
  );

  /** 准备失败的针对性引导（ADR-0130 §3）：只在确实缺少 CLI 或要求认证时呈现入口 */
  const failureGuidance = (agent: ExternalAgentOverview, failure: PrepareFailure): ReactNode => {
    if (failure.code === "cli_not_found" && agent.managed !== undefined) {
      return (
        <div className="desc err" role="alert">
          未在本机发现 {agent.managed.displayName} 命令行工具。请先安装，然后回到这里重试。
          {openUrl !== undefined && (
            <>
              {" "}
              <button
                type="button"
                className="linklike"
                onClick={() => {
                  openUrl(agent.managed?.installUrl ?? "");
                }}
              >
                官方安装指南
              </button>
            </>
          )}{" "}
          {retryAction(agent)}
        </div>
      );
    }
    if (failure.code === "external_agent_auth_required") {
      // 认证引导（ADR-0132 §认证引导）：消息由探测层组装——对方 authMethods 的
      // 原文描述（opencode: Run `opencode auth login` in the terminal）或通用的
      // 登录提示。界面不编造任何登录命令，原样展示并给重试入口。
      return (
        <div className="desc err" role="alert">
          {failure.message} {retryAction(agent)}
        </div>
      );
    }
    return (
      <div className="desc err" role="alert">
        {failure.message}（{stageText(failure.stage)}） {retryAction(agent)}
      </div>
    );
  };

  const renderBody = () => {
    if (view.kind === "agentForm" && client) {
      const { config, replace } = view;
      return (
        <ExternalAgentForm
          key={`${replace}-${config.name}`}
          client={client}
          initial={config}
          replace={replace}
          recent={results[config.name]}
          onBackToList={openList}
          onProbed={(agentName, probed) => {
            setResults((old) => ({
              ...old,
              [agentName]: probed,
            }));
          }}
          onCancel={() => {
            setError("");
            setView(replace ? { kind: "agent", name: config.name } : { kind: "list" });
          }}
          onSaved={async (savedName, tested) => {
            await changed(`已保存 ${savedName}`);
            setView({ kind: "agent", name: savedName });
            setResults((old) => {
              const { [savedName]: _removed, ...rest } = old;
              return tested ? { ...rest, [savedName]: tested } : rest;
            });
          }}
        />
      );
    }

    if (view.kind === "agent" && currentAgent) {
      if (currentAgent.managed !== undefined) {
        return renderManagedDetail(currentAgent);
      }
      return renderCustomDetail(currentAgent);
    }

    // 列表页
    return (
      <>
        <PageHeader
          title="外部 Agent"
          actions={
            <Button
              size="sm"
              disabled={!client || busy}
              onClick={() => {
                setError("");
                setView({
                  kind: "agentForm",
                  config: { name: "", command: "", args: [], enabled: false },
                  replace: false,
                });
              }}
            >
              添加 Agent
            </Button>
          }
        />
        {error && (
          <div className="desc err" role="alert">
            {error}
          </div>
        )}
        {warnings.map((warning, i) => (
          <div className="desc err" role="status" key={`${i}-${warning}`}>
            {warning}
          </div>
        ))}
        <div className="sbody">
          {orderedAgents.length > 0 && (
            <SettingsGroup>
              {orderedAgents.map((agent) => {
                const failure = failures[agent.name];
                const row = renderListRow(agent);
                return (
                  <div key={agent.name} className="ext-agent-item">
                    {row}
                    {failure !== undefined && failureGuidance(agent, failure)}
                  </div>
                );
              })}
            </SettingsGroup>
          )}
        </div>
      </>
    );
  };

  const renderListRow = (agent: ExternalAgentOverview): ReactNode => {
    const readonlyReason = readonlyReasonOf(agent);
    const conflict = externalAgentSlashConflict(agent.name, skills);
    const probe = results[agent.name]?.result;
    const managed = agent.managed;
    const busy_ = busy || preparing[agent.name] === true;

    if (managed !== undefined) {
      const cmdText =
        managed.unconfigured || agent.command === ""
          ? undefined
          : [agent.command, ...agent.args].join(" ");
      const isPreparing = preparing[agent.name] === true;
      const statusNode = conflict ? (
        <span className="st err" title={conflict}>
          <span className="dot" aria-hidden="true" />
          名称冲突
        </span>
      ) : probe !== undefined && !isPreparing ? (
        <span className={probe.ok ? "st ok" : "st err"}>
          <span className="dot" aria-hidden="true" />
          {/* 受管行的适配器名与版本固定于副标题，状态只留成功/失败结论，不重复包名 */}
          {probe.ok ? "连接成功" : (probe.error?.message ?? "连接失败")}
        </span>
      ) : undefined;
      const brand = externalAgentIcon(managed.recipe);
      return (
        <SettingsListRow
          name={managed.displayName}
          leading={
            brand !== undefined ? (
              <BrandIcon icon={brand} size="md" className="glyph" />
            ) : (
              <Icon name="ai" size={ICON_MD} className="glyph" />
            )
          }
          // 适配器型：包名与固定版本；原生配方（ADR-0132）：CLI 调用形态。
          // 准备中只用开关自身的禁用进行态表示，不替换副标题、不显示上一次的连接结果（fix1）
          description={
            managed.adapterPackage !== undefined
              ? `${managed.adapterPackage} ${managed.adapterVersion ?? ""}`.trim()
              : managedDescription(managed)
          }
          descriptionMono
          disabled={!agent.enabled}
          status={statusNode}
          toggle={
            <Switch
              aria-label={`启用 ${managed.displayName}`}
              // 准备中乐观呈现「开」（fix2）：首次启用下载耗时约两分钟，
              // 用户点了开关必须立刻看到状态变化；失败时随 refresh 自然弹回关闭
              checked={agent.enabled || isPreparing}
              busy={isPreparing}
              disabled={!client || busy_}
              onChange={(next) => {
                void toggleManaged(agent, next);
              }}
            />
          }
          onOpen={() => {
            setError("");
            setView({ kind: "agent", name: agent.name });
          }}
          {...(cmdText !== undefined ? { title: cmdText } : {})}
        />
      );
    }

    const cmdText = [agent.command, ...agent.args].join(" ");
    const statusNode = conflict ? (
      <span className="st err" title={conflict}>
        <span className="dot" aria-hidden="true" />
        名称冲突
      </span>
    ) : probe ? (
      <span className={probe.ok ? "st ok" : "st err"}>
        <span className="dot" aria-hidden="true" />
        {resultText(probe)}
      </span>
    ) : undefined;
    return (
      <SettingsListRow
        name={agent.name}
        mono
        badge={!agent.editable ? <Badge title={readonlyReason}>只读</Badge> : undefined}
        description={cmdText}
        descriptionMono
        disabled={!agent.enabled}
        status={statusNode}
        toggle={
          <Switch
            aria-label={`启用 ${agent.name}`}
            checked={agent.enabled}
            disabled={!client || !agent.editable || busy}
            title={readonlyReason}
            onChange={(next) => {
              if (client)
                void mutate(
                  () =>
                    client.runtime.setExternalAgentEnabled({
                      name: agent.name,
                      enabled: next,
                    }),
                  next ? "已启用" : "已停用",
                );
            }}
          />
        }
        onOpen={() => {
          setError("");
          setView({ kind: "agent", name: agent.name });
        }}
      />
    );
  };

  /**
   * 受管 agent 详情（mockup 02）：面包屑、启用开关、连接组
   * （ACP 适配器/适配器版本/连接测试）与模型组（握手声明的 model 选项）。
   */
  const renderManagedDetail = (agent: ExternalAgentOverview): ReactNode => {
    const managed = agent.managed;
    if (managed === undefined) return null;
    const probe = recentAgentProbe?.result;
    const modelOption = probe?.ok
      ? probe.configOptions.find((option) => option.id === "model")
      : undefined;
    const failure = failures[agent.name];
    const unconfigured = managed.unconfigured || agent.command === "";
    const now = new Date();
    return (
      <>
        <PageHeader
          crumb={{ parent: "外部 Agent", onBack: openList }}
          title={
            <>
              <Icon name="ai" size={ICON_SM} className="glyph title-glyph" />
              <span>{managed.displayName}</span>
            </>
          }
        />
        {error && (
          <div className="desc err" role="alert">
            {error}
          </div>
        )}
        {failure !== undefined && failureGuidance(agent, failure)}
        <div className="sbody">
          <SettingsGroup>
            <SettingsRow label={`启用 ${managed.displayName}`}>
              <Switch
                aria-label={`启用 ${managed.displayName}`}
                checked={agent.enabled || preparing[agent.name] === true}
                busy={preparing[agent.name] === true}
                disabled={!client || busy || preparing[agent.name] === true}
                onChange={(next) => {
                  void toggleManaged(agent, next);
                }}
              />
            </SettingsRow>
          </SettingsGroup>
          <SettingsGroup title="连接">
            {managed.adapterPackage !== undefined ? (
              <>
                <SettingsRow label="ACP 适配器">
                  <span className="val mono ellip">{managed.adapterPackage}</span>
                </SettingsRow>
                <SettingsRow label="适配器版本">
                  <span className="val mono">{managed.adapterVersion}</span>
                </SettingsRow>
              </>
            ) : (
              /* 原生配方（ADR-0132）：不经适配器，CLI 自带 ACP 子命令；
                 连接组结构不变，两行适配器信息换成启动形态一行 */
              <SettingsRow label="启动方式">
                <span className="val mono ellip">{managed.cliCommand ?? "—"}</span>
              </SettingsRow>
            )}
            <SettingsRow
              label="连接测试"
              {...(probe !== undefined && !probe.ok
                ? { error: probe.error?.message ?? "连接失败" }
                : {})}
            >
              <span className="inline-ctl">
                {probe !== undefined && (
                  <span className={probe.ok ? "st ok" : "st err"}>
                    <span className="dot" aria-hidden="true" />
                    {probe.ok ? "连接成功" : "连接失败"}
                  </span>
                )}
                <Button
                  size="sm"
                  disabled={!client || busy || unconfigured || preparing[agent.name] === true}
                  title={unconfigured ? "尚未完成首次启用" : undefined}
                  onClick={() => void probeAgent(agent.name)}
                >
                  {busy ? "处理中…" : "测试连接"}
                </Button>
              </span>
            </SettingsRow>
          </SettingsGroup>
          {quota?.groups.map((group, index) => (
            <QuotaGroup key={index} group={group} now={now} />
          ))}
          {modelOption !== undefined && modelOption.options.length > 0 && (
            <SettingsGroup title="模型" count={modelOption.options.length}>
              {modelOption.options.map((option) => (
                <SettingsRow key={option.value} label={option.name}>
                  <span className="val mono">{option.value}</span>
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}
        </div>
      </>
    );
  };

  /** 自定义/手写条目的详情：沿用现有完整编辑器与诊断形状 */
  const renderCustomDetail = (agent: ExternalAgentOverview): ReactNode => {
    const readonlyReason = readonlyReasonOf(agent);
    const commandText = [agent.command, ...agent.args].join(" ");
    const envKeys = Object.keys(agent.env ?? {});
    const cfgCount = Object.keys(agent.configOptions ?? {}).length;
    const conflict = externalAgentSlashConflict(agent.name, skills);
    return (
      <>
        <PageHeader
          crumb={{ parent: "外部 Agent", onBack: openList }}
          title={<span className="mono">{agent.name}</span>}
          extra={!agent.editable ? <Badge title={readonlyReason}>只读</Badge> : undefined}
          actions={
            <>
              <Switch
                aria-label="启用 agent"
                checked={agent.enabled}
                disabled={!client || !agent.editable || busy}
                title={readonlyReason}
                onChange={(next) => {
                  if (client)
                    void mutate(
                      () =>
                        client.runtime.setExternalAgentEnabled({
                          name: agent.name,
                          enabled: next,
                        }),
                      next ? "已启用" : "已停用",
                    );
                }}
              />
              <MoreMenu
                busy={busy ? "处理中…" : undefined}
                items={[
                  {
                    label: busy ? "处理中…" : "测试连接",
                    disabled: !client || busy,
                    onSelect: () => void probeAgent(agent.name),
                  },
                  agent.editable && {
                    label: "编辑",
                    disabled: busy,
                    onSelect: () => {
                      setError("");
                      setView({
                        kind: "agentForm",
                        config: configOf(agent),
                        replace: true,
                      });
                    },
                  },
                  agent.editable && {
                    label: "删除",
                    danger: true,
                    disabled: busy,
                    onSelect: () => {
                      setDeleting(true);
                    },
                  },
                ]}
              />
            </>
          }
        />
        {error && (
          <div className="desc err" role="alert">
            {error}
          </div>
        )}
        {agent.description && <p className="desc">{agent.description}</p>}
        {conflict && (
          <p className="errt" role="status">
            {conflict}
          </p>
        )}
        <div className="sbody">
          <SettingsGroup title="连接">
            <SettingsRow label="命令">
              <span className="val mono ellip" title={commandText}>
                {commandText}
              </span>
            </SettingsRow>
            <SettingsRow label="模式">
              <span className="val">
                {agent.mode !== undefined && agent.mode !== "" ? agent.mode : "默认"}
              </span>
            </SettingsRow>
            <SettingsRow label="环境变量">
              {envKeys.length > 0 ? (
                <span className="val mono ellip">{envKeys.join(", ")}</span>
              ) : (
                <span className="val dim">—</span>
              )}
            </SettingsRow>
            <SettingsRow label="会话配置项">
              {cfgCount > 0 ? (
                <span className="val mono">{cfgCount} 项</span>
              ) : (
                <span className="val dim">—</span>
              )}
            </SettingsRow>
          </SettingsGroup>
          <ProbeDetails result={recentAgentProbe?.result} at={recentAgentProbe?.at} />
        </div>
      </>
    );
  };

  return (
    <div className="page3 external-agents-page">
      <div className="spage">
        <div className="readable">{renderBody()}</div>
      </div>
      {toast && (
        <div className="toast3" role="status">
          ✓ {toast}
        </div>
      )}
      {deleting && currentAgent && (
        <ConfirmDialog
          title={`删除 ${currentAgent.name}？`}
          confirmLabel="删除"
          danger
          onClose={() => {
            if (!busy) setDeleting(false);
          }}
          onConfirm={async () => {
            if (!client) return;
            await mutate(async () => {
              await client.runtime.deleteExternalAgent({ name: currentAgent.name });
              setDeleting(false);
              setView({ kind: "list" });
            }, `已删除 ${currentAgent.name}`);
          }}
        />
      )}
    </div>
  );
}

function stageText(stage: PrepareFailure["stage"]): string {
  switch (stage) {
    case "discover":
      return "未发现命令行工具";
    case "install":
      return "适配器准备失败";
    case "handshake":
      return "连接验证失败";
    case "save":
      return "配置保存失败";
  }
}

function ProbeDetails({
  result,
  at,
}: {
  result: ExternalAgentProbeResult | undefined;
  at?: string | undefined;
}) {
  const statusCls = result === undefined ? "st" : result.ok ? "st ok" : "st err";
  const dotCls = result === undefined ? "dot hollow" : "dot";
  return (
    <SettingsGroup title="最近测试">
      <SettingsRow label="结果">
        <span className={statusCls}>
          <span className={dotCls} aria-hidden="true" />
          {resultText(result)}
        </span>
      </SettingsRow>
      {result !== undefined && (
        <SettingsRow label="时间">
          <span className="val mono">
            {at !== undefined ? `${at} · ${result.durationMs} ms` : `${result.durationMs} ms`}
          </span>
        </SettingsRow>
      )}
      {result?.ok && result.authMethods && result.authMethods.length > 0 && (
        <SettingsRow label="登录方式">
          <span className="val">{result.authMethods.map((m) => m.name).join("、")}</span>
        </SettingsRow>
      )}
      {result?.ok && (
        <SettingsRow label="可配置选项">
          <span className="val mono">{result.configOptions.length} 项</span>
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}

function ExternalAgentForm({
  client,
  initial,
  replace,
  recent,
  onBackToList,
  onProbed,
  onCancel,
  onSaved,
}: {
  client: RpcClient;
  initial: ExternalAgentConfig;
  replace: boolean;
  recent: ProbeRecord | undefined;
  onBackToList: () => void;
  onProbed: (name: string, record: ProbeRecord) => void;
  onCancel: () => void;
  onSaved: (name: string, tested: ProbeRecord | undefined) => Promise<void>;
}) {
  const [name, setName] = useState(initial.name);
  const [command, setCommand] = useState(initial.command);
  const [args, setArgs] = useState(initial.args.join("\n"));
  const [mode, setMode] = useState(initial.mode ?? "");
  const [description, setDescription] = useState(initial.description ?? "");
  const [enabled, setEnabled] = useState(initial.enabled);
  const [env, setEnv] = useState(JSON.stringify(initial.env ?? {}, null, 2));
  const [options, setOptions] = useState(JSON.stringify(initial.configOptions ?? {}, null, 2));
  const [probeRecord, setProbeRecord] = useState<ProbeRecord | undefined>(recent);
  const [testedDraft, setTestedDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const nameId = useId();
  const descId = useId();
  const cmdId = useId();
  const argsId = useId();
  const modeId = useId();
  const envId = useId();
  const optionsId = useId();

  const draft = (): ExternalAgentConfig => ({
    name: name.trim(),
    command: command.trim(),
    args: args.split(/\r?\n/).filter((arg) => arg !== ""),
    enabled,
    ...(mode.trim() ? { mode: mode.trim() } : {}),
    ...(description.trim() ? { description: description.trim() } : {}),
    env: stringMap(env, "环境变量"),
    configOptions: stringMap(options, "会话配置项"),
  });

  let selectedOptions: Record<string, string> = {};
  try {
    selectedOptions = stringMap(options, "会话配置项");
  } catch {
    /* 保存和测试时显示具体错误，保留用户正在编辑的 JSON。 */
  }

  const preset = (value: string) => {
    const config = EXTERNAL_AGENT_PRESETS.find((item) => item.name === value);
    if (!config) return;
    setName(config.name);
    setCommand(config.command);
    setArgs(config.args.join("\n"));
    setMode("");
    setDescription(config.description ?? "");
    setEnabled(false);
    setEnv("{}");
    setOptions("{}");
    setProbeRecord(undefined);
  };

  const run = async (save: boolean) => {
    setBusy(true);
    setError("");
    try {
      const config = draft();
      if (save) {
        const { name: agentName, ...body } = config;
        await client.runtime.saveExternalAgent({
          mode: replace ? "replace" : "create",
          name: agentName,
          config: body,
        });
        await onSaved(agentName, testedDraft === launchKey(config) ? probeRecord : undefined);
      } else {
        const probed = await client.runtime.probeExternalAgent({ config });
        const record: ProbeRecord = { result: probed, at: formatTime() };
        setProbeRecord(record);
        setTestedDraft(launchKey(config));
        if (config.name !== "") onProbed(config.name, record);
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const result = probeRecord?.result;

  return (
    <>
      <PageHeader
        crumb={{ parent: "外部 Agent", onBack: onBackToList }}
        title={replace ? <span className="mono">{initial.name}</span> : "添加外部 Agent"}
      />
      <form
        className="form settings-subpage-form"
        onSubmit={(event) => {
          event.preventDefault();
          void run(true);
        }}
      >
        <SettingsGroup>
          {!replace && (
            <Field label="从预设填入">
              <Dropdown
                label="外部 agent 预设"
                value={undefined}
                options={EXTERNAL_AGENT_PRESETS.map((config) => ({
                  value: config.name,
                  label: config.name,
                  description: `${config.command} ${config.args.join(" ")}`,
                }))}
                onChange={preset}
                disabled={busy ? "正在处理" : undefined}
              />
            </Field>
          )}
          <fieldset disabled={busy}>
            <Field label="名称" htmlFor={nameId}>
              <input
                id={nameId}
                aria-label="名称"
                className="input mono"
                value={name}
                disabled={replace}
                onChange={(event) => {
                  setName(event.target.value);
                }}
                required
              />
            </Field>
            <Field label="描述" htmlFor={descId}>
              <input
                id={descId}
                aria-label="描述"
                className="input"
                value={description}
                onChange={(event) => {
                  setDescription(event.target.value);
                }}
              />
            </Field>
            <Field label="命令" htmlFor={cmdId}>
              <input
                id={cmdId}
                aria-label="命令"
                className="input mono"
                value={command}
                onChange={(event) => {
                  setCommand(event.target.value);
                  setProbeRecord(undefined);
                }}
                required
              />
            </Field>
            <Field label="参数" htmlFor={argsId}>
              <textarea
                id={argsId}
                aria-label="参数"
                className="textarea mono"
                rows={3}
                value={args}
                onChange={(event) => {
                  setArgs(event.target.value);
                  setProbeRecord(undefined);
                }}
              />
            </Field>
            <Field label="模式 id" htmlFor={modeId}>
              <input
                id={modeId}
                aria-label="模式 id"
                className="input mono"
                value={mode}
                onChange={(event) => {
                  setMode(event.target.value);
                  setProbeRecord(undefined);
                }}
              />
            </Field>
            <Field label="环境变量" htmlFor={envId}>
              <textarea
                id={envId}
                aria-label="环境变量"
                className="textarea mono"
                rows={3}
                value={env}
                onChange={(event) => {
                  setEnv(event.target.value);
                  setProbeRecord(undefined);
                }}
              />
            </Field>
            <SettingsRow label="启用">
              <Switch aria-label="启用" checked={enabled} onChange={setEnabled} />
            </SettingsRow>
          </fieldset>
        </SettingsGroup>
        <SettingsGroup title="会话配置项">
          {result?.ok &&
            result.configOptions.map((option) => (
              <Field
                key={option.id}
                label={
                  <>
                    {option.name}
                    {option.id.toLowerCase() !== option.name.toLowerCase() && (
                      <>
                        {" "}
                        <code>{option.id}</code>
                      </>
                    )}
                  </>
                }
                aside={option.description}
              >
                <div className="external-option-ctl">
                  <Dropdown
                    searchable
                    label={option.name}
                    value={selectedOptions[option.id] ?? option.currentValue}
                    placeholder={selectedOptions[option.id] ?? option.currentValue}
                    options={option.options.map((item) => {
                      // 同名选项靠对方给的 description 区分；没有时显示值本身（只展示，不解析）
                      const detail =
                        item.description ?? (item.value !== item.name ? item.value : undefined);
                      return {
                        value: item.value,
                        label: item.name,
                        ...(detail !== undefined ? { description: detail } : {}),
                        ...(item.group !== undefined ? { tag: item.group } : {}),
                      };
                    })}
                    disabled={busy ? "正在处理" : undefined}
                    onChange={(value) => {
                      try {
                        setOptions(
                          JSON.stringify(
                            { ...stringMap(options, "会话配置项"), [option.id]: value },
                            null,
                            2,
                          ),
                        );
                      } catch (e) {
                        setError(message(e));
                      }
                    }}
                  />
                  {selectedOptions[option.id] !== undefined && (
                    <Button
                      size="sm"
                      className="external-option-reset"
                      disabled={busy}
                      onClick={() => {
                        const { [option.id]: _removed, ...rest } = selectedOptions;
                        setOptions(JSON.stringify(rest, null, 2));
                      }}
                    >
                      恢复默认
                    </Button>
                  )}
                </div>
              </Field>
            ))}
          <Field label="JSON" htmlFor={optionsId}>
            <textarea
              id={optionsId}
              aria-label="JSON"
              className="textarea mono"
              rows={3}
              disabled={busy}
              value={options}
              onChange={(event) => {
                setOptions(event.target.value);
              }}
            />
          </Field>
        </SettingsGroup>
        {probeRecord !== undefined && (
          <ProbeDetails result={probeRecord.result} at={probeRecord.at} />
        )}
        {error && (
          <div className="errt" role="alert">
            {error}
          </div>
        )}
        <FormFooter>
          <Button disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => void run(false)}>
            {busy ? "处理中…" : "测试连接"}
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            保存
          </Button>
        </FormFooter>
      </form>
    </>
  );
}
