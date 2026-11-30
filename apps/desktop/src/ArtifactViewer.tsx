/**
 * Artifacts 库主区查看器（ADR-0134）：
 *
 * - 在 Artifacts 页面内部直接覆盖主区打开单个作品，不切换当前会话、不触发 selectSession；
 * - 旧 HTML 页面通过只读接口 `runtime.getPage` + `session.observeAttachment` 加载全部版本与 HTML，
 *   沿用隔离沙箱 iframe（`sandbox="allow-scripts"`），支持多版本切换与下载；
 * - Open Artifact 复用 `ArtifactPane`（隔离原生子 webview、短期票据、精确来源白名单、
 *   浮层遮挡截图占位与加载完成后的缩略图缓存）；
 * - 顶栏仅含标题、（旧页面多版本时的）版本切换、「对话」按钮、（旧页面的）下载按钮与关闭按钮。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  buildStandaloneInlineHtml,
  type PageLibraryItem,
  type SessionPage,
  type SessionPageVersion,
} from "@nocturne/core/protocol";

import { ArtifactPane, type ArtifactPaneApi } from "./ArtifactPane";
import { storeArtifactThumbnail, type ArtifactThumbnailApi } from "./artifact-thumbnails";
import type { ArtifactViewHost } from "./host";
import { triggerBytesDownload, useSaveFile } from "./ImageViewer";
import { resolveSandboxFrameSrc, useSandboxedHtmlFrame } from "./InlinePage";
import type { ArtifactTab } from "./side-panel";
import { ICON_MD, ICON_SM, Icon, IconButton } from "./ui";

export interface ArtifactViewerApi extends ArtifactThumbnailApi {
  getPage?: (input: { sessionId: string; page: string }) => Promise<SessionPage | null | undefined>;
  readSessionAttachment?: (input: {
    sessionId: string;
    file: string;
  }) => Promise<{ data: Uint8Array; mimeType: string; bytes: number }>;
}

export interface ArtifactViewerProps {
  item: PageLibraryItem;
  api: ArtifactViewerApi | undefined;
  artifactHost?: ArtifactViewHost | undefined;
  artifactApi?: ArtifactPaneApi | undefined;
  openExternal?: ((url: string) => Promise<void>) | undefined;
  latestOrigins?: readonly string[] | undefined;
  originsVersion?: number | undefined;
  onClose: () => void;
  onOpenConversation: (item: PageLibraryItem) => void;
}

interface LoadedVersionHtml {
  file: string;
  html: string;
}

function LegacyViewerBody({
  item,
  api,
  onClose,
  onVersionsReady,
  activeVersionIndex,
  onLoadedHtml,
}: {
  item: PageLibraryItem;
  api: ArtifactViewerApi | undefined;
  onClose: () => void;
  onVersionsReady: (versions: readonly SessionPageVersion[]) => void;
  activeVersionIndex: number;
  onLoadedHtml: (loaded: LoadedVersionHtml | undefined) => void;
}) {
  const [versions, setVersions] = useState<readonly SessionPageVersion[]>([]);
  const [loaded, setLoaded] = useState<LoadedVersionHtml | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | undefined>(undefined);
  const cacheRef = useRef<Map<string, string>>(new Map());
  const instanceId = useId();
  const sandboxSrc = useMemo(() => resolveSandboxFrameSrc(), []);

  // 读取页面全部版本元信息（不打开会话）
  useEffect(() => {
    let cancelled = false;
    const fallbackVersion: SessionPageVersion = {
      version: item.version,
      file: {
        type: "file",
        file: item.file,
        mimeType: "text/html",
        bytes: 0,
        sha256: `${item.version}:${item.updatedAt}`,
        label: item.title,
        source: "answer",
      },
      title: item.title,
      seq: 0,
    };

    const loadMeta = async () => {
      const getter = api?.getPage;
      if (getter === undefined) {
        if (!cancelled) {
          setVersions([fallbackVersion]);
          onVersionsReady([fallbackVersion]);
        }
        return;
      }
      try {
        const page = await getter({ sessionId: item.sessionId, page: item.page });
        if (cancelled) return;
        const list =
          page !== null && page !== undefined && page.versions.length > 0
            ? page.versions
            : [fallbackVersion];
        setVersions(list);
        onVersionsReady(list);
      } catch {
        if (cancelled) return;
        setVersions([fallbackVersion]);
        onVersionsReady([fallbackVersion]);
      }
    };
    void loadMeta();
    return () => {
      cancelled = true;
    };
  }, [
    api,
    item.file,
    item.page,
    item.sessionId,
    item.title,
    item.updatedAt,
    item.version,
    onVersionsReady,
  ]);

  const currentVersion =
    versions.length > 0
      ? versions[Math.max(0, Math.min(activeVersionIndex, versions.length - 1))]
      : undefined;

  useEffect(() => {
    if (currentVersion === undefined) return;
    const filename = currentVersion.file.file;
    const cacheKey = `${item.sessionId}:${filename}:${currentVersion.file.sha256}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached !== undefined) {
      const hit = { file: filename, html: cached };
      setLoaded(hit);
      setLoadError(undefined);
      onLoadedHtml(hit);
      return;
    }
    const reader = api?.readSessionAttachment;
    if (reader === undefined || filename === "") {
      setLoaded(undefined);
      onLoadedHtml(undefined);
      return;
    }
    let cancelled = false;
    setLoadError(undefined);
    void reader({ sessionId: item.sessionId, file: filename })
      .then((res) => {
        if (cancelled) return;
        const html = new TextDecoder().decode(res.data);
        cacheRef.current.set(cacheKey, html);
        const hit = { file: filename, html };
        setLoaded(hit);
        onLoadedHtml(hit);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoaded(undefined);
        onLoadedHtml(undefined);
        setLoadError(err instanceof Error ? err.message : "页面加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [api, currentVersion, item.sessionId, onLoadedHtml]);

  const { iframeRef, handleLoad } = useSandboxedHtmlFrame({
    html: loaded?.html,
    instanceId,
    fullscreen: true,
    onEscape: onClose,
  });

  if (loadError !== undefined) {
    return (
      <div className="plib-viewer-body plib-viewer-empty">
        <span className="plib-viewer-error">{loadError}</span>
      </div>
    );
  }

  return (
    <div className="plib-viewer-body">
      {loaded !== undefined && (
        <iframe
          ref={iframeRef}
          className="plib-viewer-frame"
          sandbox="allow-scripts"
          src={sandboxSrc}
          title={item.title}
          onLoad={handleLoad}
        />
      )}
    </div>
  );
}

export function ArtifactViewer({
  item,
  api,
  artifactHost,
  artifactApi,
  openExternal,
  latestOrigins,
  originsVersion,
  onClose,
  onOpenConversation,
}: ArtifactViewerProps) {
  const isArtifact = item.kind === "artifact" && item.artifact !== undefined;
  const saveFile = useSaveFile();
  const [title, setTitle] = useState(item.title);
  const [versions, setVersions] = useState<readonly SessionPageVersion[]>([]);
  const [versionIndex, setVersionIndex] = useState(0);
  const [loadedHtml, setLoadedHtml] = useState<LoadedVersionHtml | undefined>(undefined);
  const [downloadError, setDownloadError] = useState<string | undefined>(undefined);

  useEffect(() => {
    setTitle(item.title);
    setVersions([]);
    setVersionIndex(0);
    setLoadedHtml(undefined);
    setDownloadError(undefined);
  }, [item.originKey, item.title]);

  const handleVersionsReady = useCallback((list: readonly SessionPageVersion[]) => {
    setVersions(list);
    setVersionIndex(Math.max(0, list.length - 1));
  }, []);

  // Esc 返回 Artifacts 网格
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  const handleDownload = () => {
    if (loadedHtml === undefined) return;
    setDownloadError(undefined);
    triggerBytesDownload({
      filename: loadedHtml.file || `${item.page}.html`,
      mimeType: "text/html;charset=utf-8",
      bytes: new TextEncoder().encode(buildStandaloneInlineHtml(loadedHtml.html)),
      saveFile,
      onError: setDownloadError,
    });
  };

  const artifactTab: ArtifactTab | undefined = useMemo(() => {
    if (!isArtifact || item.artifact === undefined) return undefined;
    return {
      id: `library-artifact:${item.artifact.id}`,
      kind: "artifact",
      url: item.artifact.url,
      title: item.title,
      artifactType: item.artifact.type,
    };
  }, [isArtifact, item.artifact, item.title]);

  const handleCaptureThumbnail = useCallback(
    (png: Uint8Array) => {
      const artifactId = item.artifact?.id;
      if (artifactId === undefined) return;
      storeArtifactThumbnail(api, artifactId, item.updatedAt, png);
    },
    [api, item.artifact?.id, item.updatedAt],
  );

  const hasVersionNav = !isArtifact && versions.length > 1;
  const activeVersion = versions[versionIndex];

  return (
    <div className="plib-viewer" role="region" aria-label={title}>
      <header className="plib-viewer-bar">
        <div className="plib-viewer-title" title={title}>
          {title}
        </div>
        <div className="plib-viewer-actions">
          {hasVersionNav && activeVersion !== undefined && (
            <div className="plib-viewer-versions" aria-label="版本切换">
              <IconButton
                aria-label="上一版本"
                title="上一版本"
                disabled={versionIndex <= 0}
                onClick={() => {
                  setVersionIndex((idx) => Math.max(0, idx - 1));
                }}
              >
                <Icon name="right_small" size={ICON_SM} className="page-ver-prev-icon" />
              </IconButton>
              <span className="plib-viewer-ver-label">
                v{activeVersion.version} / {versions.length}
              </span>
              <IconButton
                aria-label="下一版本"
                title="下一版本"
                disabled={versionIndex >= versions.length - 1}
                onClick={() => {
                  setVersionIndex((idx) => Math.min(versions.length - 1, idx + 1));
                }}
              >
                <Icon name="right_small" size={ICON_SM} />
              </IconButton>
            </div>
          )}
          <button
            type="button"
            className="plib-viewer-conv"
            onClick={() => {
              onOpenConversation(item);
            }}
          >
            <Icon name="chat_1" size={ICON_SM} />
            <span>对话</span>
          </button>
          {!isArtifact && (
            <IconButton
              aria-label="下载"
              title={downloadError ?? "下载"}
              disabled={loadedHtml === undefined}
              onClick={handleDownload}
            >
              <Icon name="download_2" size={ICON_MD} />
            </IconButton>
          )}
          <IconButton aria-label="关闭" title="关闭" onClick={onClose}>
            <Icon name="close" size={ICON_MD} />
          </IconButton>
        </div>
      </header>
      {isArtifact && artifactTab !== undefined ? (
        <div className="plib-viewer-body">
          <ArtifactPane
            tab={artifactTab}
            visible={true}
            host={artifactHost}
            api={artifactApi}
            openExternal={openExternal ?? (() => Promise.resolve())}
            latestOrigins={latestOrigins}
            originsVersion={originsVersion}
            hideHeader={true}
            onMetaChange={(meta) => {
              if (meta.title !== undefined && meta.title.trim() !== "") {
                setTitle(meta.title);
              }
            }}
            onCaptureThumbnail={handleCaptureThumbnail}
          />
        </div>
      ) : (
        <LegacyViewerBody
          item={item}
          api={api}
          onClose={onClose}
          onVersionsReady={handleVersionsReady}
          activeVersionIndex={versionIndex}
          onLoadedHtml={setLoadedHtml}
        />
      )}
    </div>
  );
}
