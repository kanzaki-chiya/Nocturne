import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  PageLibraryItem,
  PageLibraryListResult,
  PageLibraryProject,
  PageLibraryProjectsResult,
  SessionPage,
} from "@nocturne/core/protocol";
import type { RpcClient } from "@nocturne/rpc/client";

import type { ArtifactPaneApi } from "./ArtifactPane";
import {
  artifactThumbnailCacheKey,
  getCachedArtifactThumbnailUrl,
  loadArtifactThumbnail,
  subscribeArtifactThumbnails,
  type ArtifactThumbnailApi,
} from "./artifact-thumbnails";
import { ArtifactViewer } from "./ArtifactViewer";
import { Dropdown } from "./Dropdown";
import type { ArtifactViewHost } from "./host";
import { PageThumbnailFrame } from "./InlinePage";
import { Button, ICON_MD, ICON_SM, Icon } from "./ui";
import "./pages.css";
import "./page-library.css";

/** Artifacts 库只用到的运行时方法，方便单测注入 */
export interface PageLibraryApi extends ArtifactThumbnailApi {
  listPages(input?: {
    workspaceRoot?: string | undefined;
    projectKey?: string | undefined;
    allProjects?: boolean | undefined;
  }): Promise<PageLibraryListResult>;
  listPageProjects(input?: {
    workspaceRoot?: string | undefined;
  }): Promise<PageLibraryProjectsResult>;
  getPage?: (input: { sessionId: string; page: string }) => Promise<SessionPage | null | undefined>;
  readSessionAttachment?: (input: {
    sessionId: string;
    file: string;
  }) => Promise<{ data: Uint8Array; mimeType: string; bytes: number }>;
}

export interface PageLibraryPageProps {
  api: PageLibraryApi | RpcClient["runtime"] | undefined;
  /** 空字符串表示全部项目，选择由桌面窗口在运行期间保留。 */
  projectKey: string;
  onSelectProject: (key: string) => void;
  /** 外部状态变化时递增，驱动列表静默刷新 */
  version?: number | undefined;
  /** 已置顶的来源键（originKey） */
  pinnedOriginKeys: ReadonlySet<string>;
  onPin: (originKey: string) => void;
  onUnpin: (originKey: string) => void;
  /** 跳转到所在会话并在面板里打开该作品（右键「打开所在对话」与查看器「对话」按钮） */
  onOpenPage: (item: PageLibraryItem) => void;
  /** Open Artifact 主区查看器所需的宿主与接口（ADR-0134） */
  artifactHost?: ArtifactViewHost | undefined;
  artifactApi?: ArtifactPaneApi | undefined;
  openExternal?: ((url: string) => Promise<void>) | undefined;
  latestOrigins?: readonly string[] | undefined;
  originsVersion?: number | undefined;
}

interface CardContextMenu {
  x: number;
  y: number;
  item: PageLibraryItem;
  pinned: boolean;
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 今天显示 HH:mm，否则显示 MM-DD（ADR-0114 第 4 节、ADR-0134） */
export function formatPageUpdatedAt(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function ThumbnailSkeleton() {
  return (
    <div className="plib-skeleton" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
    </div>
  );
}

const legacyHtmlCache = new Map<string, string>();
const legacyHtmlInFlight = new Map<string, Promise<string | undefined>>();

function legacyHtmlCacheKey(item: PageLibraryItem): string {
  return `${item.sessionId}:${item.file}:${item.version}:${item.updatedAt}`;
}

function loadLegacyPageHtml(
  api: PageLibraryApi | RpcClient["runtime"] | undefined,
  item: PageLibraryItem,
): Promise<string | undefined> {
  const key = legacyHtmlCacheKey(item);
  const cached = legacyHtmlCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = legacyHtmlInFlight.get(key);
  if (pending !== undefined) return pending;
  if (api?.readSessionAttachment === undefined || item.file === "") {
    return Promise.resolve(undefined);
  }

  const task = api
    .readSessionAttachment({ sessionId: item.sessionId, file: item.file })
    .then((res) => {
      const html = new TextDecoder().decode(res.data);
      legacyHtmlCache.set(key, html);
      return html;
    })
    .catch(() => undefined)
    .finally(() => {
      legacyHtmlInFlight.delete(key);
    });
  legacyHtmlInFlight.set(key, task);
  return task;
}

function CardThumbnail({
  item,
  api,
}: {
  item: PageLibraryItem;
  api: PageLibraryApi | RpcClient["runtime"] | undefined;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === "undefined");
  const isArtifact = item.kind === "artifact" && item.artifact !== undefined;
  const artifactId = item.artifact?.id;
  const [legacyHtml, setLegacyHtml] = useState<string | undefined>(() =>
    isArtifact ? undefined : legacyHtmlCache.get(legacyHtmlCacheKey(item)),
  );
  const [thumbUrl, setThumbUrl] = useState<string | undefined>(() =>
    isArtifact && artifactId !== undefined
      ? getCachedArtifactThumbnailUrl(artifactId, item.updatedAt)
      : undefined,
  );

  // 懒加载：滚入视口时挂载缩略图，滚出视口时卸载 iframe
  useEffect(() => {
    const node = hostRef.current;
    if (node === null || typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      setInView(entries.some((entry) => entry.isIntersecting));
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);

  // 旧页面：进入视口后再读取附件 HTML
  useEffect(() => {
    if (isArtifact || !inView) return;
    const key = legacyHtmlCacheKey(item);
    const cached = legacyHtmlCache.get(key);
    if (cached !== undefined) {
      setLegacyHtml(cached);
      return;
    }
    let cancelled = false;
    void loadLegacyPageHtml(api, item).then((html) => {
      if (!cancelled && html !== undefined) {
        setLegacyHtml(html);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, inView, isArtifact, item]);

  // Open Artifact：读取按 artifactId + updatedAt 键控的本地缓存截图，并订阅新截图事件
  useEffect(() => {
    if (!isArtifact || artifactId === undefined) return;
    const cacheKey = artifactThumbnailCacheKey(artifactId, item.updatedAt);
    const cached = getCachedArtifactThumbnailUrl(artifactId, item.updatedAt);
    setThumbUrl(cached);

    const unsubscribe = subscribeArtifactThumbnails((key, url) => {
      if (key === cacheKey) {
        setThumbUrl(url);
      }
    });

    let cancelled = false;
    if (inView && cached === undefined) {
      void loadArtifactThumbnail(api, artifactId, item.updatedAt).then((url) => {
        if (!cancelled && url !== undefined) {
          setThumbUrl(url);
        }
      });
    }
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api, artifactId, inView, isArtifact, item.updatedAt]);

  const showLegacyFrame = !isArtifact && inView && legacyHtml !== undefined;
  const showArtifactImg = isArtifact && thumbUrl !== undefined;
  return (
    <div className="plib-thumb" ref={hostRef}>
      <div className="plib-paper">
        {showLegacyFrame ? (
          <PageThumbnailFrame html={legacyHtml} />
        ) : showArtifactImg ? (
          <img className="plib-thumb-img" src={thumbUrl} alt="" draggable={false} />
        ) : (
          <ThumbnailSkeleton />
        )}
      </div>
    </div>
  );
}

const REFRESH_QUIET_MS = 80;

export function PageLibraryPage({
  api,
  projectKey,
  onSelectProject,
  version = 0,
  pinnedOriginKeys,
  onPin,
  onUnpin,
  onOpenPage,
  artifactHost,
  artifactApi,
  openExternal,
  latestOrigins,
  originsVersion,
}: PageLibraryPageProps) {
  const [projects, setProjects] = useState<PageLibraryProject[]>([]);
  const [list, setList] = useState<PageLibraryListResult>();
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<CardContextMenu | null>(null);
  const [viewerItem, setViewerItem] = useState<PageLibraryItem | null>(null);
  const [recentExpanded, setRecentExpanded] = useState(false);
  const [recentColumns, setRecentColumns] = useState(1);
  const recentGridId = useId();
  const recentGridRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const viewerTriggerRef = useRef<HTMLButtonElement | null>(null);
  const savedScrollTopRef = useRef(0);
  const reading = useRef<Promise<void> | null>(null);
  const previous = useRef({ api, projectKey, version, changedAt: -Infinity });

  const openViewer = (item: PageLibraryItem, trigger: HTMLButtonElement) => {
    savedScrollTopRef.current = scrollRef.current?.scrollTop ?? 0;
    viewerTriggerRef.current = trigger;
    setMenu(null);
    setViewerItem(item);
  };

  const closeViewer = useCallback(() => {
    setViewerItem(null);
  }, []);

  useLayoutEffect(() => {
    if (viewerItem === null && scrollRef.current !== null) {
      scrollRef.current.scrollTop = savedScrollTopRef.current;
      viewerTriggerRef.current?.focus({ preventScroll: true });
      viewerTriggerRef.current = null;
    }
  }, [viewerItem]);

  useEffect(() => {
    // 首条通知立即读，连续通知只在停下来后补读。初次打开和切换项目不计入这批通知。
    const last = previous.current;
    const changed = api === last.api && projectKey === last.projectKey && version !== last.version;
    const changedAt = changed ? performance.now() : -Infinity;
    previous.current = { api, projectKey, version, changedAt };
    if (api === undefined) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const projRes = await api.listPageProjects();
        controller.signal.throwIfAborted();
        setProjects(projRes.projects);
        const listRes = await api.listPages(
          projectKey === "" ? { allProjects: true } : { projectKey },
        );
        controller.signal.throwIfAborted();
        setList({ projectKey, items: listRes.items });
      } catch {
        // 保持上一次成功的数据或空态，不额外展示说明文字（ADR-0114 第 4 节）
      }
    };
    // RPC 发出后无法取消。即便换了项目也等它结束，等待期间只有最新一轮能继续。
    const refresh = async () => {
      if (reading.current) await reading.current;
      if (controller.signal.aborted) return;
      reading.current = load();
      await reading.current;
      reading.current = null;
    };
    let timer: number | undefined;
    if (changed && changedAt - last.changedAt < REFRESH_QUIET_MS) {
      timer = window.setTimeout(() => void refresh(), REFRESH_QUIET_MS);
    } else {
      void refresh();
    }
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, projectKey, version]);

  useEffect(() => {
    if (menu === null) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(null);
      }
    };
    const onDismiss = () => {
      setMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onDismiss);
    };
  }, [menu]);

  const projectOptions = useMemo(
    () => [
      { value: "", label: "全部" },
      ...projects.map((proj) => ({ value: proj.key, label: proj.name })),
    ],
    [projects],
  );

  const { pinnedItems, recentItems } = useMemo(() => {
    const items = list?.projectKey === projectKey ? list.items : [];
    const q = query.trim().toLowerCase();
    const filtered =
      q === ""
        ? items
        : items.filter(
            (item) =>
              item.title.toLowerCase().includes(q) ||
              item.sessionTitle.toLowerCase().includes(q) ||
              (item.artifact?.type.toLowerCase().includes(q) ?? false),
          );
    const byRecent = [...filtered].sort((a, b) => {
      const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      return Number.isNaN(diff) ? 0 : diff;
    });
    const pinned: PageLibraryItem[] = [];
    const recent: PageLibraryItem[] = [];
    for (const item of byRecent) {
      if (pinnedOriginKeys.has(item.originKey)) pinned.push(item);
      else recent.push(item);
    }
    return { pinnedItems: pinned, recentItems: recent };
  }, [list, projectKey, query, pinnedOriginKeys]);

  const hasRecentItems = recentItems.length > 0;
  useLayoutEffect(() => {
    const grid = recentGridRef.current;
    if (!hasRecentItems || viewerItem !== null || grid === null) return;
    const measure = () => {
      // auto-fill 的计算值为每条实际网格列的像素宽度，包括空列。
      const columns = getComputedStyle(grid)
        .gridTemplateColumns.split(/\s+/)
        .filter((track) => track.endsWith("px")).length;
      if (columns > 0) setRecentColumns(columns);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    return () => {
      observer.disconnect();
    };
  }, [hasRecentItems, viewerItem]);

  const recentLimit = recentColumns * 3;
  const canToggleRecent = query === "" && recentItems.length > recentLimit;
  const visibleRecentItems =
    canToggleRecent && !recentExpanded ? recentItems.slice(0, recentLimit) : recentItems;

  const handleSelectProject = (key: string) => {
    setRecentExpanded(false);
    setMenu(null);
    onSelectProject(key);
  };

  const openContextMenu = (event: React.MouseEvent<HTMLButtonElement>, item: PageLibraryItem) => {
    event.preventDefault();
    const menuWidth = 220;
    const menuHeight = 76;
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - menuWidth - 8));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - menuHeight - 8));
    setMenu({
      x,
      y,
      item,
      pinned: pinnedOriginKeys.has(item.originKey),
    });
  };

  const renderCard = (item: PageLibraryItem, pinned: boolean) => (
    <button
      key={item.originKey}
      type="button"
      className="plib-card"
      onClick={(event) => {
        openViewer(item, event.currentTarget);
      }}
      onContextMenu={(event) => {
        openContextMenu(event, item);
      }}
    >
      <CardThumbnail key={legacyHtmlCacheKey(item)} item={item} api={api} />
      <div className="plib-meta">
        <span className="plib-card-title">
          {pinned && <Icon name="pin" size={ICON_SM} className="plib-pin-icon" />}
          <span className="plib-card-title-text">{item.title}</span>
        </span>
        <span className="plib-card-date">{formatPageUpdatedAt(item.updatedAt)}</span>
      </div>
    </button>
  );

  const hasCards = pinnedItems.length > 0 || recentItems.length > 0;

  return (
    <div className="page3 plib-page">
      {viewerItem !== null && (
        <ArtifactViewer
          item={viewerItem}
          api={api}
          artifactHost={artifactHost}
          artifactApi={artifactApi}
          openExternal={openExternal}
          latestOrigins={latestOrigins}
          originsVersion={originsVersion}
          onClose={closeViewer}
          onOpenConversation={onOpenPage}
        />
      )}
      <div className="spage flush" hidden={viewerItem !== null}>
        <div className="plib-scroll" ref={scrollRef}>
          <div className="plib-col">
            <header className="plib-head">
              <h1>Artifacts</h1>
              <div className="plib-controls">
                <label className="toolbar-search">
                  <Icon name="search" size={ICON_SM} />
                  <input
                    type="search"
                    aria-label="搜索"
                    placeholder="搜索"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                    }}
                  />
                </label>
                <div className="plib-proj">
                  <Dropdown
                    label="项目"
                    value={projectKey}
                    options={projectOptions}
                    placeholder=""
                    emptyText={null}
                    onChange={handleSelectProject}
                  />
                </div>
              </div>
            </header>
            {hasCards && (
              <div className="plib-body">
                {pinnedItems.length > 0 && (
                  <section className="plib-section" aria-label="置顶">
                    <div className="plib-group">置顶</div>
                    <div className="plib-grid">
                      {pinnedItems.map((item) => renderCard(item, true))}
                    </div>
                  </section>
                )}
                {hasRecentItems && (
                  <section className="plib-section" aria-label="最近">
                    <div className="plib-group">最近</div>
                    <div className="plib-grid" id={recentGridId} ref={recentGridRef}>
                      {visibleRecentItems.map((item) => renderCard(item, false))}
                    </div>
                    {canToggleRecent && (
                      <Button
                        variant="ghost"
                        className="plib-more"
                        aria-controls={recentGridId}
                        aria-expanded={recentExpanded}
                        onClick={() => {
                          setRecentExpanded((expanded) => !expanded);
                        }}
                      >
                        {recentExpanded ? "收起" : "展开"}
                      </Button>
                    )}
                  </section>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      {menu !== null && (
        <div
          className="ctxmenu plib-ctxmenu"
          role="menu"
          ref={menuRef}
          style={{ left: menu.x, top: menu.y }}
        >
          <button
            type="button"
            role="menuitem"
            autoFocus
            onClick={() => {
              if (menu.pinned) onUnpin(menu.item.originKey);
              else onPin(menu.item.originKey);
              setMenu(null);
            }}
          >
            <Icon name="pin" size={ICON_MD} />
            {menu.pinned ? "取消置顶" : "置顶"}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const target = menu.item;
              setMenu(null);
              onOpenPage(target);
            }}
          >
            <Icon name="chat_1" size={ICON_MD} />
            打开所在对话
          </button>
        </div>
      )}
    </div>
  );
}
