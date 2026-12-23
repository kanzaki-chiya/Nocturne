import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  ArtifactAnswer,
  ArtifactChoices,
  ArtifactChoicesInput,
} from "@nocturne/core/protocol";
import { RpcError, type RpcClient } from "@nocturne/rpc/client";
import { ChoiceOpener, resolveSandboxFrameSrc } from "../InlinePage";
import { useCustomOverlay, useFullscreenDialogTrap } from "../ImageViewer";
import { Icon } from "../ui";
import { IconBack } from "./icons";
import type { PhoneSessions } from "./sessions";

type Group = ArtifactChoices["groups"][number];
type Source = { html: string } | { src: string };
type Load = (g: number, i: number) => Promise<Source>;
const enc = new TextEncoder();
const size = (s: string) => enc.encode(s).length;
const verdicts = ["通过", "不通过"];
const optionsOf = (page: ArtifactChoices, group: Group) =>
  page.kind === "options" ? group.items.map((item) => item.name) : verdicts;

export function fitComment(
  page: ArtifactChoices,
  rows: ArtifactAnswer[],
  at: number,
  value: string,
  cursor: number,
) {
  const comment = (s: string) => {
    const text = s.replace(/\r\n?|[\n\u2028\u2029]/g, " ").trim();
    return text && !/[。！？!?.…]["'”’」』）)\]】]*$/.test(text) ? text + "。" : text;
  };
  const fixed = page.groups
    .map((group, g) => {
      const row = rows[g];
      const choices = optionsOf(page, group);
      const title =
        choices[row?.choice ?? -1] ?? choices.reduce((a, b) => (size(a) >= size(b) ? a : b));
      return (
        group.name +
        "：" +
        title +
        "。" +
        (g !== at && row && (page.kind === "options" || row.choice === 1)
          ? comment(row.comment)
          : "")
      );
    })
    .join("\n");
  const limit = 4096 - size(fixed);
  if (size(comment(value)) <= limit) return value;
  const tail = value.slice(cursor),
    head = value.slice(0, cursor);
  let keep = 0;
  for (const { index, segment } of new Intl.Segmenter().segment(head)) {
    const end = index + segment.length;
    if (size(comment(head.slice(0, end) + tail)) > limit) break;
    keep = end;
  }
  return head.slice(0, keep) + tail;
}

export function ChoiceProvider({
  sessions,
  hostId,
  sessionId,
  children,
}: {
  sessions: PhoneSessions;
  hostId: string | undefined;
  sessionId: string | undefined;
  children: ReactNode;
}) {
  const { open } = useCustomOverlay();
  const [unsupported, setUnsupported] = useState<RpcClient>();
  const enabled = hostId && sessionId && sessions.client && sessions.client !== unsupported;
  return (
    <ChoiceOpener.Provider
      value={
        enabled
          ? (artifact, opener) => {
              const input = { sessionId, artifactId: artifact.id };
              const key = JSON.stringify([hostId, artifact.id]);
              open(
                (close) => (
                  <ChoicePage
                    input={input}
                    storageKey={"nocturne-choices:" + key}
                    opener={opener}
                    sessions={sessions}
                    client={sessions.client}
                    close={close}
                    unsupported={setUnsupported}
                  />
                ),
                opener,
              );
            }
          : undefined
      }
    >
      {children}
    </ChoiceOpener.Provider>
  );
}

function readDraft(key: string, page: ArtifactChoices) {
  let saved: unknown;
  try {
    saved = JSON.parse(localStorage.getItem(key) ?? "null") as unknown;
  } catch {
    /* 浏览器可能拒绝存储 */
  }
  return page.groups.map((group, i) => {
    const row: unknown = Array.isArray(saved) ? saved[i] : undefined;
    if (
      row &&
      typeof row === "object" &&
      "choice" in row &&
      typeof row.choice === "number" &&
      Number.isInteger(row.choice) &&
      row.choice >= -1 &&
      row.choice < optionsOf(page, group).length &&
      "comment" in row &&
      typeof row.comment === "string"
    )
      return { choice: row.choice, comment: row.comment };
    return { choice: -1, comment: "" };
  });
}

export function zoomScale(width: number, height: number, group: Group, pixels?: number) {
  const fit = width / group.width;
  const scale = fit < 0.6 ? Math.max(0.6, Math.min(1, height / group.height)) : Math.min(2, fit);
  return pixels === undefined ? scale : Math.min(scale, pixels / group.width);
}

function Preview({
  group,
  g,
  i,
  load,
  open,
  failed,
}: {
  group: Group;
  g: number;
  i: number;
  load: Load;
  open?: (() => void) | undefined;
  failed: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState<Source>();
  const [pixels, setPixels] = useState<number>();
  const [scale, setScale] = useState(0);
  const sent = useRef(false);
  const zoom = !open;
  const label = `${group.name}：${group.items[i]?.name ?? ""}`;
  useEffect(() => {
    if (source || !ref.current) return;
    let live = true;
    const read = () => {
      void load(g, i).then(
        (result) => {
          if (live) setSource(result);
        },
        () => {
          if (live) failed();
        },
      );
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          read();
        }
      },
      { rootMargin: "320px" },
    );
    if (zoom) read();
    else observer.observe(ref.current);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [source, load, g, i, failed, zoom]);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setScale(zoom ? zoomScale(width, height, group, pixels) : Math.min(1, width / group.width));
    });
    observer.observe(box);
    return () => {
      observer.disconnect();
    };
  }, [group, pixels, zoom]);
  const { width, height } = group;
  return (
    <div
      ref={ref}
      className={zoom ? "choice-zoom" : "choice-preview"}
      style={zoom ? undefined : { maxWidth: width, aspectRatio: `${width}/${height}` }}
    >
      <div
        inert={!zoom}
        className="choice-crop"
        style={{ width: width * scale, height: height * scale }}
      >
        {source &&
          ("html" in source ? (
            <iframe
              title={label}
              sandbox="allow-scripts"
              width={width}
              height={height}
              style={{ transform: `scale(${scale})` }}
              src={resolveSandboxFrameSrc()}
              onLoad={(e) => {
                if (sent.current) return;
                sent.current = true;
                e.currentTarget.contentWindow?.postMessage(
                  { type: "nocturne:inline-html:render", choice: true, html: source.html },
                  "*",
                );
              }}
            />
          ) : (
            <img
              src={source.src}
              draggable={false}
              alt=""
              onLoad={(e) => {
                setPixels(e.currentTarget.naturalWidth);
              }}
              onError={failed}
            />
          ))}
      </div>
      {open && <button type="button" aria-label={label} onClick={open} />}
    </div>
  );
}

function ChoicePage({
  input,
  storageKey,
  client,
  sessions,
  opener,
  close,
  unsupported,
}: {
  input: ArtifactChoicesInput;
  storageKey: string;
  client: RpcClient | undefined;
  sessions: PhoneSessions;
  opener: HTMLElement;
  close: () => void;
  unsupported: (client: RpcClient) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<ArtifactChoices>();
  const [draft, setDraft] = useState<ArtifactAnswer[]>([]);
  const [zoom, setZoom] = useState<{ g: number; i: number }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState<RpcClient>();
  const [composing, setComposing] = useState(false);
  const sent = page?.submission !== undefined;
  const cache = useRef(new Map<string, Promise<Source>>());
  const back = () => {
    if (zoom) history.back();
    else close();
  };
  useFullscreenDialogTrap({ rootRef, opener, onClose: back });
  useEffect(() => {
    const pop = () => {
      setZoom(undefined);
    };
    window.addEventListener("popstate", pop);
    return () => {
      window.removeEventListener("popstate", pop);
    };
  }, []);
  const update = useCallback(
    (next: ArtifactChoices) => {
      if (next.submission) {
        try {
          localStorage.removeItem(storageKey);
        } catch {
          /* 存储不可用 */
        }
        setFailed(false);
        setBusy(false);
      }
      setPage((prev) => (prev?.submission ? prev : next));
      setDraft((prev) => (prev.length === next.groups.length ? prev : readDraft(storageKey, next)));
    },
    [storageKey],
  );
  const unreadable = useCallback(() => {
    if (!client || sessions.client !== client) return;
    if (zoom) history.go(-2);
    else close();
  }, [client, sessions, close, zoom]);
  useEffect(() => {
    if (!client || sent) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const next = await client.runtime.readArtifactChoices(input);
        if (!live) return;
        update(next);
        setReady(client);
        if (!next.submission) timer = setTimeout(() => void refresh(), 2000);
      } catch (error) {
        if (!live || sessions.client !== client) return;
        if (error instanceof RpcError) {
          if (
            error.code === "method_not_found" ||
            error.code === "remote_not_allowed" ||
            error.rpcCode === -32601
          )
            unsupported(client);
          unreadable();
        } else timer = setTimeout(() => void refresh(), 2000);
      }
    };
    void refresh();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, sent, update, input, sessions, unsupported, unreadable]);
  const load = useMemo<Load>(
    () => (group, item) => {
      const key = `${group}/${item}`;
      const known = cache.current.get(key);
      if (known) return known;
      if (!client) return Promise.reject(new Error());
      const request = client.runtime
        .readArtifactChoiceItem({ ...input, group, item })
        .then<Source>((result) => {
          if (result.mimeType === "text/html")
            return { html: new TextDecoder().decode(result.data) };
          return {
            src: URL.createObjectURL(
              new Blob([new Uint8Array(result.data)], { type: result.mimeType }),
            ),
          };
        });
      cache.current.set(key, request);
      void request.catch(() => cache.current.delete(key));
      return request;
    },
    [client, input],
  );
  useEffect(() => {
    const items = cache.current;
    return () => {
      for (const item of items.values())
        void item.then(
          (value) => {
            if ("src" in value) URL.revokeObjectURL(value.src);
          },
          () => undefined,
        );
      items.clear();
    };
  }, []);
  useEffect(() => {
    const reveal = () => {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement && rootRef.current?.contains(active))
        active.scrollIntoView({ block: "nearest" });
    };
    window.visualViewport?.addEventListener("resize", reveal);
    return () => window.visualViewport?.removeEventListener("resize", reveal);
  }, []);
  const rows = page?.submission ?? draft;
  const change = (g: number, patch: Partial<ArtifactAnswer>) => {
    const next = rows.map((row, index) => (index === g ? { ...row, ...patch } : row));
    const current = next[g];
    if (
      page &&
      current &&
      patch.choice !== undefined &&
      (page.kind === "options" || patch.choice === 1)
    ) {
      current.comment = fitComment(page, next, g, current.comment, current.comment.length);
    }
    setDraft(next);
    setFailed(false);
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* 存储不可用 */
    }
  };
  const submit = async () => {
    if (!page || !client || busy || sent || ready !== client) return;
    setBusy(true);
    setFailed(false);
    try {
      if (page.ownerHere) await sessions.ensureLive(input.sessionId);
      const result = await client.runtime.submitArtifactChoices({ ...input, answers: rows });
      if (sessions.client === client) update(result);
    } catch {
      if (sessions.client === client) setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const note = (g: number, el: HTMLTextAreaElement, ime: boolean) => {
    if (!page) return;
    const value = ime ? el.value : fitComment(page, rows, g, el.value, el.selectionStart);
    if (value !== el.value) {
      const cursor = el.selectionStart + value.length - el.value.length;
      el.value = value;
      el.setSelectionRange(cursor, cursor);
    }
    change(g, { comment: value });
  };
  const group = zoom && page?.groups[zoom.g];
  const options = page?.kind === "options";
  const show = page?.canSubmit;
  const caption = (group: Group, g: number, i: number, large = false) => {
    const item = group.items[i];
    return (
      <label className="choice-label">
        {options && show && (
          <span className="choice-radio">
            <input
              type="radio"
              aria-label={`${group.name}：${item?.name ?? ""}`}
              name={large ? "zoom" : `group${g}`}
              checked={rows[g]?.choice === i}
              disabled={sent || busy}
              onChange={() => {
                change(g, { choice: i });
              }}
            />
            <Icon name="check" size={12} />
          </span>
        )}
        <span>{item?.name}</span>
        {item?.recommended && <span className="choice-rec">推荐</span>}
      </label>
    );
  };
  return (
    <div
      className="phone choice-page"
      ref={rootRef}
      role="dialog"
      aria-modal="true"
      aria-label={page?.title}
      tabIndex={-1}
    >
      <header className="phone-header">
        <button className="phone-icon-button" aria-label="返回" onClick={back}>
          <IconBack />
        </button>
        <h1>{group?.name ?? page?.title}</h1>
      </header>
      <div className="choice-list" hidden={!!zoom}>
        {page?.groups.map((row, g) => (
          <section key={g}>
            <h2>{row.name}</h2>
            {row.items.map((item, i) => {
              const picked = options && show && rows[g]?.choice === i;
              return (
                <div
                  key={i}
                  className={`choice-item${picked ? " picked" : sent && options ? " dim" : ""}`}
                >
                  {!options && <div className="choice-side">{item.name}</div>}
                  <Preview
                    group={row}
                    g={g}
                    i={i}
                    load={load}
                    failed={unreadable}
                    open={() => {
                      history.pushState(history.state, "", location.pathname);
                      setZoom({ g, i });
                    }}
                  />
                  {options && caption(row, g, i)}
                </div>
              );
            })}
            {!options && show && (
              <div className="choice-seg">
                {verdicts.map((text, i) => (
                  <label key={text}>
                    <input
                      type="radio"
                      name={`verdict${g}`}
                      disabled={sent || busy}
                      checked={rows[g]?.choice === i}
                      aria-label={row.name + "：" + text}
                      onChange={() => {
                        change(g, { choice: i });
                      }}
                    />
                    {text}
                  </label>
                ))}
              </div>
            )}
            {show && (options || rows[g]?.choice === 1) && (
              <textarea
                rows={1}
                aria-label={row.name + "：评论"}
                placeholder="评论"
                value={rows[g]?.comment ?? ""}
                disabled={busy || sent}
                onCompositionStart={() => {
                  setComposing(true);
                }}
                onCompositionEnd={(e) => {
                  setComposing(false);
                  note(g, e.currentTarget, false);
                }}
                onChange={(e) => {
                  note(g, e.currentTarget, composing);
                }}
                onFocus={(e) => {
                  e.currentTarget.scrollIntoView({ block: "nearest" });
                }}
              />
            )}
          </section>
        ))}
      </div>
      {zoom && group ? (
        <>
          <Preview
            key={`${zoom.g}/${zoom.i}`}
            group={group}
            g={zoom.g}
            i={zoom.i}
            load={load}
            failed={unreadable}
          />
          <footer className="choice-switch">
            {caption(group, zoom.g, zoom.i, true)}
            {([-1, 1] as const).map((delta) => (
              <button
                className="phone-icon-button"
                key={delta}
                aria-label={delta < 0 ? "上一个" : "下一个"}
                onClick={() => {
                  setZoom({
                    g: zoom.g,
                    i: (zoom.i + delta + group.items.length) % group.items.length,
                  });
                }}
              >
                <Icon name={delta < 0 ? "left" : "right"} size={20} />
              </button>
            ))}
          </footer>
        </>
      ) : (
        show && (
          <footer className="choice-actions">
            {failed && !sent && <div role="alert">提交失败</div>}
            <button
              className="btn btn-primary"
              disabled={
                sent ||
                busy ||
                composing ||
                !client ||
                ready !== client ||
                rows.some((row) => row.choice < 0)
              }
              onClick={() => void submit()}
            >
              {sent ? "已提交" : "提交"}
            </button>
          </footer>
        )
      )}
    </div>
  );
}
