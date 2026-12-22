import { useEffect, useMemo, useState } from "react";
import type { ImportableSession, ImportSource } from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";
import { formatRelative, projectKey, projectName } from "./session-tree";
import { Button, EmptyState, ICON_MD, Icon, PageHeader, SegmentedControl } from "./ui";
import "./archive.css";

interface Props {
  runtime: Pick<RpcClient["runtime"], "listImportableSessions" | "importSession">;
  active?: boolean;
  onOpen: (id: string) => void;
  onImported?: (cwd: string) => Promise<void>;
}

function grouped(rows: ImportableSession[], query: string) {
  const groups = new Map<string, { name: string; key: string; rows: ImportableSession[] }>();
  const needle = query.trim().toLowerCase();
  for (const row of [...rows].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (!row.title.toLowerCase().includes(needle)) continue;
    const key = projectKey(row.cwd);
    let group = groups.get(key);
    if (!group) {
      group = { key, name: projectName(row.cwd), rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  return [...groups.values()];
}

type Action = { pending: true } | { error: string } | { sessionId: string };
export function ImportPage({ runtime, onOpen, onImported, active = true }: Props) {
  const [source, setSource] = useState<ImportSource>("claude-code");
  const [query, setQuery] = useState("");
  const [lists, setLists] = useState<Partial<Record<ImportSource, ImportableSession[]>>>({});
  const rows = lists[source];
  const [failure, setFailure] = useState<{ source: ImportSource; message: string }>();
  const [retry, setRetry] = useState(0);
  const error = failure?.source === source ? failure.message : undefined;
  const [actions, setActions] = useState<Record<string, Action>>({});
  useEffect(() => {
    if (!active) return;
    let current = true;
    setFailure(undefined);
    void runtime.listImportableSessions(source).then(
      (list) => {
        if (!current) return;
        setLists((old) => ({ ...old, [source]: list }));
        setActions((old) =>
          Object.fromEntries(
            Object.entries(old).filter(
              ([key, a]) => !key.startsWith(source + ":") || !("sessionId" in a),
            ),
          ),
        );
      },
      (reason: unknown) => {
        if (current)
          setFailure({
            source,
            message: reason instanceof Error ? reason.message : String(reason),
          });
      },
    );
    return () => {
      current = false;
    };
  }, [source, runtime, active, retry]);
  const groups = useMemo(() => grouped(rows ?? [], query), [rows, query]);
  async function run(row: ImportableSession, key: string) {
    const update = (action: Action) => {
      setActions((old) => ({ ...old, [key]: action }));
    };
    update({ pending: true });
    try {
      const { sessionId } = await runtime.importSession(source, row.id);
      await onImported?.(row.cwd);
      update({ sessionId });
    } catch (error) {
      update({ error: error instanceof Error ? error.message : String(error) });
    }
  }
  const now = Date.now();
  return (
    <section className="page3" aria-label="导入会话">
      <div className="spage">
        <div className="readable">
          <PageHeader title="导入会话" />
          <div className="sbody">
            <div className="import-controls">
              <SegmentedControl<ImportSource>
                value={source}
                options={[
                  { value: "claude-code", label: "Claude Code" },
                  { value: "codex", label: "Codex" },
                ]}
                onChange={(next) => {
                  if (next !== source) {
                    setSource(next);
                    setQuery("");
                  }
                }}
              />
              {rows && rows.length > 0 && (
                <div className="archive-search">
                  <Icon name="search" size={ICON_MD} />
                  <input
                    type="text"
                    aria-label="搜索"
                    value={query}
                    spellCheck={false}
                    onChange={(event) => {
                      setQuery(event.target.value);
                    }}
                  />
                </div>
              )}
            </div>
            {error !== undefined ? (
              <div className="import-error" role="alert">
                {error}{" "}
                <Button
                  size="sm"
                  onClick={() => {
                    setRetry((n) => n + 1);
                  }}
                >
                  重试
                </Button>
              </div>
            ) : (
              !rows && (
                <EmptyState>
                  <span className="sp-glyph sp-spinner" role="img" aria-label="正在加载" />
                </EmptyState>
              )
            )}
            {rows &&
              (rows.length > 0 || error === undefined) &&
              (rows.length === 0 ? (
                <EmptyState>没有可导入的会话</EmptyState>
              ) : groups.length === 0 ? (
                <EmptyState>没有匹配的会话</EmptyState>
              ) : (
                groups.map((group) => (
                  <section className="group" key={group.key}>
                    <div className="ghead">
                      <Icon name="folder" size={ICON_MD} />
                      <h2>{group.name}</h2>
                    </div>
                    <div className="card">
                      {group.rows.map((row) => {
                        const key = source + ":" + row.id,
                          action = actions[key];
                        const sessionId =
                          action && "sessionId" in action ? action.sessionId : row.sessionId;
                        const pending = !!action && "pending" in action;
                        return (
                          <div className="archive-row import-row" key={key}>
                            <span className="archive-open" title={row.title}>
                              {row.title}
                            </span>
                            <span className="archive-when">
                              {formatRelative(row.updatedAt, now)}
                            </span>
                            <Button
                              size="sm"
                              disabled={pending}
                              onClick={() => {
                                if (sessionId) onOpen(sessionId);
                                else void run(row, key);
                              }}
                            >
                              {pending ? "导入中" : sessionId ? "打开" : "导入"}
                            </Button>
                            {action && "error" in action && (
                              <div className="import-error" role="alert">
                                {action.error}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))
              ))}
          </div>
        </div>
      </div>
    </section>
  );
}
