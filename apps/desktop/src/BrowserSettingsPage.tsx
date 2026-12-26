/**
 * 设置 › 浏览器（ADR-0078）：Agent 浏览器开关、模型回复里链接的打开方式、两份浏览数据。
 * 只有桌面端有这一页。
 */
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { parseSiteInput, type PermissionAction } from "@nocturne/core/protocol";
import type { RpcSites, SitesDescription } from "@nocturne/rpc/client";

import chromeIcon from "./browser-icons/chrome.png";
import edgeIcon from "./browser-icons/edge.png";
import { Dropdown } from "./Dropdown";
import type { AgentBrowserHost, UserBrowserHost, UserBrowserKind, UserBrowserStatus } from "./host";
import { EntityBadge, PERMISSION_ACTIONS, PermissionRuleRow } from "./permission-list";
import { isMacOS } from "./platform";
import type { LinkOpener, PrefsStore } from "./prefs";
import { ConfirmDialog } from "./ProvidersPage";
import { cachedSiteIcon, siteIconResolver } from "./site-icon";
import { Button } from "./ui/Button";
import { PageHeader } from "./ui/PageHeader";
import { SettingsGroup } from "./ui/SettingsGroup";
import { SettingsOpenRow } from "./ui/SettingsOpenRow";
import { SettingsRow } from "./ui/SettingsRow";
import { Switch } from "./ui/Switch";

const LINK_OPENERS = [
  { value: "system", label: "系统浏览器" },
  { value: "panel", label: "Nocturne 面板" },
] as const;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 占用大小：B / KB / MB 取整，GB 留一位小数 */
export function formatSize(bytes: number): string {
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${Math.round(bytes / KB)} KB`;
  if (bytes < GB) return `${Math.round(bytes / MB)} MB`;
  return `${(bytes / GB).toFixed(1)} GB`;
}

/** 两份浏览数据的大小与清除；没有内置浏览器的宿主不给 */
export interface BrowsingDataHost {
  sizes: () => Promise<{ user: number; agent: number }>;
  /** 返回清除后的实际字节数 */
  clear: (which: "user" | "agent") => Promise<number>;
}

export function BrowserSettingsPage({
  prefs,
  agentBrowser,
  userBrowser,
  sites,
  browsingData,
  relaunch,
  version,
}: {
  prefs: PrefsStore;
  /** 没有内置浏览器时不显示「浏览数据」 */
  browsingData?: BrowsingDataHost | undefined;
  /** 没有外壳时不显示「Agent 浏览器」 */
  agentBrowser?: AgentBrowserHost | undefined;
  /** 没有外壳或非 Windows 时不显示「我的浏览器」 */
  userBrowser?: UserBrowserHost | undefined;
  /** 本机网站规则 RPC */
  sites?: RpcSites | undefined;
  /** 「重启应用」 */
  relaunch: () => Promise<void>;
  /** 进入页面时递增：重新读外壳状态 */
  version: number;
}) {
  const mac = isMacOS();
  return (
    <section className="page3" aria-label="浏览器">
      <div className="spage">
        <div className="readable">
          <PageHeader title="浏览器" />
          <div className="sbody">
            {!mac && agentBrowser !== undefined && (
              <SettingsGroup title="Agent 浏览器">
                <AgentBrowserRow
                  host={agentBrowser}
                  prefs={prefs}
                  relaunch={relaunch}
                  version={version}
                />
              </SettingsGroup>
            )}
            {!mac && userBrowser !== undefined && (
              <MyBrowserSection host={userBrowser} sites={sites} version={version} />
            )}
            <SettingsGroup title="打开方式">
              <LinkOpenerRow label="网页链接" field="webLinkOpener" prefs={prefs} />
              <LinkOpenerRow label="本地网址" field="localLinkOpener" prefs={prefs} />
            </SettingsGroup>
            {browsingData !== undefined && (
              <SettingsGroup title="浏览数据">
                <BrowsingDataRows host={browsingData} version={version} mac={mac} />
              </SettingsGroup>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/**
 * 「模型操作网页」：存 prefs.agentBrowserEnabled（字段名沿用），外壳另存开关标记。
 * 正在运行的后台和开关不一致时（外壳判断，见 desktop-browser.md 第 1 节）下面出现「重启应用」。
 */
function AgentBrowserRow({
  host,
  prefs,
  relaunch,
  version,
}: {
  host: AgentBrowserHost;
  prefs: PrefsStore;
  relaunch: () => Promise<void>;
  version: number;
}) {
  const [enabled, setEnabled] = useState(() => prefs.get().agentBrowserEnabled === true);
  const [restartRequired, setRestartRequired] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (host.status === undefined) return;
    let live = true;
    host.status().then(
      (status) => {
        if (!live) return;
        setEnabled(status.enabled);
        setRestartRequired(status.restartRequired);
        if ((prefs.get().agentBrowserEnabled === true) !== status.enabled) {
          prefs.update({ agentBrowserEnabled: status.enabled });
        }
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [host, prefs, version]);

  const apply = async (next: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const result = await host.setEnabled(next);
      prefs.update({ agentBrowserEnabled: result.enabled });
      setEnabled(result.enabled);
      setRestartRequired(result.restartRequired);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const onToggle = (next: boolean) => {
    if (next && prefs.get().agentBrowserRiskAccepted !== true) {
      setConfirming(true);
      return;
    }
    void apply(next);
  };
  const restart = async () => {
    setError(null);
    try {
      await relaunch();
    } catch (e) {
      setError(errText(e));
    }
  };
  return (
    <>
      <SettingsRow label="模型操作网页" error={error ?? undefined}>
        <Switch aria-label="模型操作网页" checked={enabled} disabled={busy} onChange={onToggle} />
      </SettingsRow>
      {restartRequired && (
        <SettingsOpenRow
          label="重启应用"
          onClick={() => {
            void restart();
          }}
        />
      )}
      {confirming && (
        <ConfirmDialog
          title="启用模型操作网页"
          body="网页内容不可信，可能诱导它操作其他页面。"
          confirmLabel="仍然启用"
          onClose={() => {
            setConfirming(false);
          }}
          onConfirm={async () => {
            prefs.update({ agentBrowserRiskAccepted: true });
            setConfirming(false);
            await apply(true);
          }}
        />
      )}
    </>
  );
}

const BROWSER_META: Record<UserBrowserKind, { label: string; icon: string }> = {
  chrome: { label: "Chrome", icon: chromeIcon },
  edge: { label: "Edge", icon: edgeIcon },
};

/**
 * 「我的浏览器」（ADR-0155 第 7、8 节）：Chrome / Edge 安装扩展与开关，以及网站权限列表。
 * 外壳返回空列表时整组隐藏；至少一个浏览器已连接并打开时显示第二张网站卡片。
 */
function MyBrowserSection({
  host,
  sites,
  version,
}: {
  host: UserBrowserHost;
  sites?: RpcSites | undefined;
  version: number;
}) {
  const [statuses, setStatuses] = useState<UserBrowserStatus[]>([]);
  const [description, setDescription] = useState<SitesDescription | null>(null);
  const [confirming, setConfirming] = useState<UserBrowserKind | null>(null);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<{ key: string; message: string } | null>(null);
  const [siteIcons, setSiteIcons] = useState<ReadonlyMap<string, string>>(() => new Map());
  const inputRef = useRef<HTMLInputElement>(null);

  const resolveIcon = useMemo(() => siteIconResolver(host.siteIcon), [host]);

  useEffect(() => {
    let live = true;
    const refresh = () => {
      void host
        .status()
        .then((next) => {
          if (live) setStatuses(next);
        })
        .catch(() => undefined);
    };
    refresh();
    const stop = host.onChanged(refresh);
    return () => {
      live = false;
      stop();
    };
  }, [host, version]);

  const anyEnabled = statuses.some((item) => item.connected && item.enabled);
  const anyOnline = statuses.some((item) => item.online);

  useEffect(() => {
    if (!sites || !anyEnabled) return;
    let live = true;
    const stop = sites.onChanged((next) => {
      if (live) setDescription(next);
    });
    void sites
      .describe()
      .then((next) => {
        if (live) setDescription(next);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      stop();
    };
  }, [sites, anyEnabled, version]);

  useEffect(() => {
    if (adding) inputRef.current?.focus();
  }, [adding]);

  const rules = description?.rules ?? [];
  const otherAction = rules.find((rule) => rule.pattern === "*")?.action ?? "ask";
  const specific = rules.filter((rule) => rule.pattern !== "*");
  const listed = new Set(specific.map((rule) => rule.pattern.toLowerCase()));
  const specificKey = specific.map((rule) => rule.pattern).join("\n");

  useEffect(() => {
    if (!anyEnabled || specificKey === "") return;
    const targets = specificKey.split("\n");
    const cached = new Map<string, string>();
    for (const site of targets) {
      const hit = cachedSiteIcon(site);
      if (typeof hit === "string") cached.set(site, hit);
    }
    if (cached.size > 0) {
      setSiteIcons((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [site, icon] of cached) {
          if (next.get(site) !== icon) {
            next.set(site, icon);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (!anyOnline) return;
    let live = true;
    for (const site of targets) {
      if (cachedSiteIcon(site) !== undefined) continue;
      void resolveIcon(site).then((icon) => {
        if (!live || icon === undefined) return;
        setSiteIcons((prev) => {
          if (prev.get(site) === icon) return prev;
          const next = new Map(prev);
          next.set(site, icon);
          return next;
        });
      });
    }
    return () => {
      live = false;
    };
  }, [anyEnabled, anyOnline, specificKey, resolveIcon]);

  if (statuses.length === 0) return null;

  const errorFor = (key: string) => (rowError?.key === key ? rowError.message : undefined);

  const runSite = async (
    errorKey: string,
    work: () => Promise<SitesDescription>,
  ): Promise<boolean> => {
    setBusy(true);
    setRowError(null);
    try {
      setDescription(await work());
      return true;
    } catch (e) {
      setRowError({ key: errorKey, message: errText(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (browser: UserBrowserKind, next: boolean) => {
    setBusy(true);
    setRowError(null);
    try {
      await host.setEnabled(browser, next);
      setStatuses(await host.status());
    } catch (e) {
      setRowError({ key: `browser:${browser}`, message: errText(e) });
      // 失败后恢复外壳实际状态
      void host
        .status()
        .then(setStatuses)
        .catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  const closeAdd = () => {
    setAdding(false);
    setDraft("");
    setInvalid(false);
    setRowError((prev) => (prev?.key === "site:add" ? null : prev));
  };

  const submitAdd = async () => {
    const parsed = parseSiteInput(draft);
    if (parsed === undefined) {
      setInvalid(true);
      inputRef.current?.focus();
      return;
    }
    if (listed.has(parsed.toLowerCase())) {
      closeAdd();
      return;
    }
    if (!sites) return;
    const ok = await runSite("site:add", () =>
      sites.setPermission({ site: parsed, action: "ask" }),
    );
    if (ok) closeAdd();
  };

  return (
    <SettingsGroup title="我的浏览器" plain>
      <div className="user-browser-stack">
        <div className="card">
          {statuses.map((item) => {
            const meta = BROWSER_META[item.browser];
            return (
              <SettingsRow
                key={item.browser}
                label={<EntityBadge iconSrc={meta.icon} name={meta.label} seed={item.browser} />}
                error={errorFor(`browser:${item.browser}`)}
              >
                {item.connected ? (
                  <Switch
                    aria-label={meta.label}
                    checked={item.enabled}
                    disabled={busy}
                    onChange={(next) => {
                      void toggle(item.browser, next);
                    }}
                  />
                ) : (
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      setRowError(null);
                      setConfirming(item.browser);
                    }}
                  >
                    安装扩展
                  </Button>
                )}
              </SettingsRow>
            );
          })}
        </div>
        {anyEnabled && (
          <div className="card">
            <SettingsRow label="其他网站" error={errorFor("site:*")}>
              <Dropdown
                label="其他网站"
                value={otherAction}
                options={PERMISSION_ACTIONS}
                disabled={busy || !sites ? "" : undefined}
                onChange={(value) => {
                  if (sites)
                    void runSite("site:*", () =>
                      sites.setPermission({
                        site: "*",
                        action: value === "ask" ? null : (value as PermissionAction),
                      }),
                    );
                }}
              />
            </SettingsRow>
            {specific.map((rule) => (
              <PermissionRuleRow
                key={rule.pattern}
                iconSrc={siteIcons.get(rule.pattern)}
                name={rule.pattern}
                seed={rule.pattern}
                fallback="W"
                action={rule.action}
                disabled={busy || !sites ? "" : undefined}
                removeDisabled={busy || !sites}
                error={errorFor(`site:${rule.pattern}`)}
                onChangeAction={(value) => {
                  if (sites)
                    void runSite(`site:${rule.pattern}`, () =>
                      sites.setPermission({ site: rule.pattern, action: value }),
                    );
                }}
                onRemove={() => {
                  if (sites)
                    void runSite(`site:${rule.pattern}`, () =>
                      sites.setPermission({ site: rule.pattern, action: null }),
                    );
                }}
              />
            ))}
            {adding ? (
              <SettingsRow
                error={errorFor("site:add")}
                label={
                  <input
                    ref={inputRef}
                    className={invalid ? "input err" : "input"}
                    aria-label="添加网站"
                    aria-invalid={invalid || undefined}
                    value={draft}
                    disabled={busy}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      if (invalid) setInvalid(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        closeAdd();
                      } else if (event.key === "Enter") {
                        event.preventDefault();
                        void submitAdd();
                      }
                    }}
                  />
                }
              >
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    void submitAdd();
                  }}
                >
                  添加
                </Button>
              </SettingsRow>
            ) : (
              <div className="computer-add-wrap">
                <button
                  type="button"
                  className="computer-add"
                  disabled={busy || !sites}
                  onClick={() => {
                    setRowError(null);
                    setAdding(true);
                    setDraft("");
                    setInvalid(false);
                  }}
                >
                  + 添加网站
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      {confirming !== null && (
        <ConfirmDialog
          title={`启用 ${BROWSER_META[confirming].label}`}
          body="模型能在允许的网站里，用你登录的账号替你点击和输入。"
          confirmLabel="仍然启用"
          onClose={() => {
            setConfirming(null);
          }}
          onConfirm={async () => {
            const target = confirming;
            setConfirming(null);
            setBusy(true);
            setRowError(null);
            try {
              const result = await host.consent(target);
              if (result.storeUrl) {
                await host.openStore(target, result.storeUrl);
              }
            } catch (e) {
              setRowError({ key: `browser:${target}`, message: errText(e) });
            } finally {
              void host
                .status()
                .then(setStatuses)
                .catch(() => undefined);
              setBusy(false);
            }
          }}
        />
      )}
    </SettingsGroup>
  );
}

/** 缺省系统浏览器：选回系统浏览器时清掉字段，不写入缺省值 */
function LinkOpenerRow({
  label,
  field,
  prefs,
}: {
  label: string;
  field: "webLinkOpener" | "localLinkOpener";
  prefs: PrefsStore;
}) {
  const [value, setValue] = useState<LinkOpener>(() => prefs.get()[field] ?? "system");
  return (
    <SettingsRow label={label}>
      <Dropdown
        label={label}
        value={value}
        options={LINK_OPENERS}
        onChange={(next) => {
          const opener: LinkOpener = next === "panel" ? "panel" : "system";
          prefs.update({ [field]: opener === "panel" ? "panel" : undefined });
          setValue(opener);
        }}
      />
    </SettingsRow>
  );
}

const DATA_ROWS = [
  {
    which: "user",
    label: "我的浏览",
    confirm: "面板里登录过的网站都要重新登录。",
    dialog: "清除我的浏览数据",
  },
  {
    which: "agent",
    label: "Agent 浏览",
    confirm: "Agent 登录过的网站都要重新登录。",
    dialog: "清除 Agent 浏览数据",
  },
] as const;

/** 「我的浏览」「Agent 浏览」：进入页面时刷新大小；点击行弹出清除确认框 */
function BrowsingDataRows({
  host,
  version,
  mac,
}: {
  host: BrowsingDataHost;
  version: number;
  mac: boolean;
}) {
  const [sizes, setSizes] = useState<{ user: number; agent: number } | null>(null);
  const [confirming, setConfirming] = useState<"user" | "agent" | null>(null);
  const [clearing, setClearing] = useState<"user" | "agent" | null>(null);
  const [errors, setErrors] = useState<{ user?: string; agent?: string }>({});

  useEffect(() => {
    if (mac) return;
    let live = true;
    host.sizes().then(
      (next) => {
        if (live) setSizes(next);
      },
      (e: unknown) => {
        if (live) setErrors({ user: errText(e), agent: errText(e) });
      },
    );
    return () => {
      live = false;
    };
  }, [host, version, mac]);

  const clear = async (which: "user" | "agent") => {
    setConfirming(null);
    setClearing(which);
    setErrors((prev) => ({ ...prev, [which]: undefined }));
    try {
      const size = await host.clear(which);
      if (!mac) {
        setSizes((prev) => (prev === null ? prev : { ...prev, [which]: size }));
      }
    } catch (e) {
      setErrors((prev) => ({ ...prev, [which]: errText(e) }));
    } finally {
      setClearing(null);
    }
  };

  const rows = mac ? DATA_ROWS.filter((row) => row.which === "user") : DATA_ROWS;
  return (
    <>
      {rows.map((row) => (
        <Fragment key={row.which}>
          <SettingsOpenRow
            label={row.label}
            value={!mac && sizes !== null ? formatSize(sizes[row.which]) : undefined}
            error={errors[row.which]}
            disabled={clearing !== null}
            ariaHasPopup="dialog"
            onClick={() => {
              setConfirming(row.which);
            }}
          />
          {confirming === row.which && (
            <ConfirmDialog
              title={row.dialog}
              body={row.confirm}
              confirmLabel="清除"
              danger
              onClose={() => {
                setConfirming(null);
              }}
              onConfirm={() => clear(row.which)}
            />
          )}
        </Fragment>
      ))}
    </>
  );
}
