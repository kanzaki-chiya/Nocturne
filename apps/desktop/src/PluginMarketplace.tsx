import { useEffect, useRef, useState } from "react";
import type { RpcClient } from "@nocturne/rpc/client";
import type {
  MarketplaceOverview,
  MarketplacePluginOverview,
  PluginOverview,
} from "@nocturne/core/protocol";
import { Menu, MenuItem, MenuSeparator } from "./Menu";
import { Scrim } from "./ProvidersPage";
import {
  Button,
  Field,
  Icon,
  ICON_MD,
  ICON_SM,
  IconButton,
  SettingsGroup,
  SettingsListRow,
} from "./ui";

export function PluginMarketList({
  client,
  plugins,
  onSelect,
  onInstall,
  onChange,
  icon,
  revision,
}: {
  client: RpcClient | undefined;
  plugins: PluginOverview[];
  onSelect: (item: MarketplacePluginOverview) => void;
  onInstall: (item: MarketplacePluginOverview) => Promise<void>;
  onChange: () => Promise<void>;
  icon: (value: string | undefined) => React.ReactNode;
  revision: number;
}) {
  const [markets, setMarkets] = useState<MarketplaceOverview[]>([]);
  const [name, setName] = useState("");
  const [items, setItems] = useState<MarketplacePluginOverview[]>([]);
  const [source, setSource] = useState("");
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<"add" | "remove">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [epoch, refresh] = useState(0);
  const anchor = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let ignore = false;
    if (client)
      void client.runtime.listMarketplaces().then(
        (ms) => {
          if (!ignore) {
            setMarkets(ms);
            setName((n) => (ms.some((m) => m.name === n) ? n : (ms[0]?.name ?? "")));
          }
        },
        (e: unknown) => {
          if (!ignore) setError(String(e));
        },
      );
    return () => {
      ignore = true;
    };
  }, [client, epoch, revision]);
  useEffect(() => {
    let ignore = false;
    setItems([]);
    if (client && name)
      void client.runtime.listMarketplacePlugins({ name }).then(
        (rows) => {
          if (!ignore) {
            setItems(rows);
            void onChange();
          }
        },
        (e: unknown) => {
          if (!ignore) setError(String(e));
        },
      );
    return () => {
      ignore = true;
    };
  }, [client, name, epoch, revision, onChange]);
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
      refresh((x) => x + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const visible = items.filter((i) =>
    [i.name, i.displayName, i.description].some((s) =>
      s?.toLowerCase().includes(query.toLowerCase()),
    ),
  );
  const groups = [...new Set(visible.map((i) => i.category ?? "插件"))];
  return (
    <>
      <div className="plugin-market-bar">
        <Button
          ref={anchor}
          onClick={() => {
            setMenu(!menu);
          }}
          aria-haspopup="menu"
          aria-expanded={menu}
        >
          {name || "选择市场"} <Icon name="down_small" size={ICON_SM} />
        </Button>
        <label className="toolbar-search">
          <Icon name="search" size={ICON_SM} />
          <input
            type="search"
            aria-label="搜索插件"
            placeholder="搜索插件"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
          />
        </label>
        <IconButton
          title="刷新"
          aria-label="刷新"
          disabled={!name || busy}
          onClick={() =>
            void run(async () => {
              await client?.runtime.refreshMarketplace({ name });
            })
          }
        >
          <Icon name="refresh_2" size={ICON_MD} />
        </IconButton>
      </div>
      {menu && (
        <Menu
          label="选择市场"
          anchor={anchor.current}
          onClose={() => {
            setMenu(false);
          }}
        >
          {markets.map((m) => (
            <MenuItem
              key={m.name}
              label={m.name}
              checked={m.name === name}
              onSelect={() => {
                setName(m.name);
                setMenu(false);
              }}
            />
          ))}
          {markets.length > 0 && <MenuSeparator />}
          <MenuItem
            label="添加市场…"
            onSelect={() => {
              setSource("");
              setDialog("add");
              setMenu(false);
            }}
          />
          {name && (
            <MenuItem
              label="移除当前市场…"
              onSelect={() => {
                setDialog("remove");
                setMenu(false);
              }}
            />
          )}
        </Menu>
      )}
      {error && !dialog && (
        <div className="errt" role="alert">
          {error}
        </div>
      )}
      <div className="sbody">
        {groups.map((g) => (
          <SettingsGroup
            key={g}
            title={g}
            count={visible.filter((i) => (i.category ?? "插件") === g).length}
          >
            {visible
              .filter((i) => (i.category ?? "插件") === g)
              .map((i) => (
                <SettingsListRow
                  key={i.name}
                  leading={icon(i.icon)}
                  name={i.displayName ?? i.name}
                  description={i.description}
                  onOpen={() => {
                    onSelect(i);
                  }}
                  status={i.updateAvailable ? "可更新" : i.installed ? "✓ 已安装" : undefined}
                  toggle={
                    !i.installed && (
                      <Button
                        size="sm"
                        disabled={!i.installable || busy}
                        title={i.reason}
                        onClick={() => void run(() => onInstall(i))}
                      >
                        安装
                      </Button>
                    )
                  }
                />
              ))}
          </SettingsGroup>
        ))}
      </div>
      {dialog && (
        <Scrim
          onClose={() => {
            if (!busy) setDialog(undefined);
          }}
        >
          <form
            className="dlg"
            role="dialog"
            aria-label={dialog === "add" ? "添加市场" : "移除当前市场"}
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                if (!client) return;
                if (dialog === "add") {
                  const m = await client.runtime.addMarketplace({ source });
                  setName(m.name);
                } else {
                  await client.runtime.removeMarketplace({ name });
                  await onChange();
                }
                setDialog(undefined);
              });
            }}
          >
            <div className="dh3">
              <b>{dialog === "add" ? "添加市场" : "移除当前市场"}</b>
            </div>
            <div className="db">
              {dialog === "add" ? (
                <Field label="地址" htmlFor="plugin-market-source">
                  <input
                    id="plugin-market-source"
                    className="input lg mono"
                    autoFocus
                    required
                    value={source}
                    onChange={(e) => {
                      setSource(e.target.value);
                    }}
                  />
                </Field>
              ) : (
                plugins
                  .filter((p) => p.source === "marketplace" && p.marketplace === name)
                  .map((p) => <div key={p.id}>{p.displayName ?? p.name}</div>)
              )}
              {error && (
                <div className="errt" role="alert">
                  {error}
                </div>
              )}
            </div>
            <div className="df">
              <span className="sp" />
              <Button
                type="button"
                disabled={busy}
                onClick={() => {
                  setDialog(undefined);
                }}
              >
                取消
              </Button>
              <Button
                type="submit"
                variant={dialog === "add" ? "primary" : "danger-solid"}
                disabled={busy || (dialog === "add" && !source.trim())}
              >
                {dialog === "add" ? "添加" : "移除"}
              </Button>
            </div>
          </form>
        </Scrim>
      )}
    </>
  );
}

export function PluginConfigDialog({
  plugin,
  enable,
  onClose,
  onSave,
}: {
  plugin: PluginOverview;
  enable: boolean;
  onClose: () => void;
  onSave: (values: Record<string, unknown>) => Promise<void>;
}) {
  const [patch, setPatch] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const title = `${enable ? "启用" : "配置"} ${plugin.displayName ?? plugin.name}`;
  const fields = plugin.userConfig ?? {};
  return (
    <Scrim
      onClose={() => {
        if (!busy) onClose();
      }}
    >
      <form
        className="dlg"
        role="dialog"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          const values = Object.fromEntries(
            Object.entries(patch).map(([k, v]) => {
              const f = fields[k];
              return [
                k,
                v === ""
                  ? null
                  : f?.type === "number"
                    ? Number(v)
                    : f?.type === "boolean"
                      ? v === "true"
                      : f?.multiple
                        ? v.split("\n")
                        : v,
              ];
            }),
          );
          void onSave(values)
            .catch((e: unknown) => {
              setError(e instanceof Error ? e.message : String(e));
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      >
        <div className="dh3">
          <b>{title}</b>
        </div>
        <div className="db">
          {Object.entries(fields).map(([k, f]) => {
            const value =
              patch[k] ?? (Array.isArray(f.value) ? f.value.join("\n") : String(f.value ?? ""));
            const props = {
              id: `plugin-option-${k}`,
              title: f.description,
              className: "input lg",
              required: !!f.required && !(f.sensitive && f.filled),
              value,
              onChange: (
                e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>,
              ) => {
                setPatch({ ...patch, [k]: e.target.value });
              },
            };
            return (
              <Field
                key={k}
                htmlFor={props.id}
                label={<span title={f.description}>{f.title}</span>}
              >
                {f.sensitive ? (
                  <input
                    {...props}
                    type="password"
                    className="input lg mono key-input"
                    autoComplete="off"
                    placeholder={f.filled ? "••••••••" : ""}
                  />
                ) : f.options || f.type === "boolean" ? (
                  <select {...props}>
                    <option value="" />
                    {(f.options ?? ["true", "false"]).map((v) => (
                      <option key={v}>{v}</option>
                    ))}
                  </select>
                ) : f.multiple ? (
                  <textarea {...props} />
                ) : (
                  <input
                    {...props}
                    type={f.type === "number" ? "number" : "text"}
                    min={f.min}
                    max={f.max}
                  />
                )}
              </Field>
            );
          })}
          {error && (
            <div className="errt" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="df">
          <span className="sp" />
          <Button type="button" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={busy}>
            {enable ? "启用" : "保存"}
          </Button>
        </div>
      </form>
    </Scrim>
  );
}
