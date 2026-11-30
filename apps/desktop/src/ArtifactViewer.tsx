import { useEffect, useMemo, useState } from "react";
import type { PageLibraryItem, SessionPage } from "@nocturne/core/protocol";

import { ArtifactPane, type ArtifactPaneApi } from "./ArtifactPane";
import type { ArtifactThumbnailApi } from "./artifact-thumbnails";
import type { ArtifactViewHost } from "./host";
import { PagePane } from "./InlinePage";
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

function LegacyViewer({
  item,
  api,
  onClose,
  onOpenConversation,
}: Pick<ArtifactViewerProps, "item" | "api" | "onClose"> & { onOpenConversation: () => void }) {
  const [page, setPage] = useState<SessionPage>();
  const [selectedVersion, setSelectedVersion] = useState<number>();
  const { sessionId, page: pageId } = item;
  const readOnlySession = useMemo(() => {
    const read = api?.readSessionAttachment;
    if (read === undefined) return undefined;
    return { readAttachment: (file: string) => read({ sessionId, file }) };
  }, [api, sessionId]);

  useEffect(() => {
    let cancelled = false;
    void api?.getPage?.({ sessionId, page: pageId }).then(
      (result) => {
        if (!cancelled) setPage(result ?? undefined);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [api, sessionId, pageId]);

  return (
    <PagePane
      page={page}
      selectedVersion={selectedVersion}
      onSelectVersion={setSelectedVersion}
      session={readOnlySession}
      viewer={{
        title: item.title,
        onClose,
        conversationButton: <ConversationButton onClick={onOpenConversation} />,
        closeButton: <CloseButton onClick={onClose} />,
      }}
    />
  );
}

function ConversationButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="plib-viewer-conv" onClick={onClick}>
      <Icon name="chat_1" size={ICON_SM} />
      对话
    </button>
  );
}

function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <IconButton aria-label="关闭" title="关闭" onClick={onClick}>
      <Icon name="close" size={ICON_MD} />
    </IconButton>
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
  const artifact = item.kind === "artifact" ? item.artifact : undefined;
  const [title, setTitle] = useState(item.title);
  const openConversation = () => {
    onOpenConversation(item);
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return (
    <div className="plib-viewer" role="region" aria-label={title}>
      {artifact === undefined ? (
        <LegacyViewer
          item={item}
          api={api}
          onClose={onClose}
          onOpenConversation={openConversation}
        />
      ) : (
        <>
          <header className="plib-viewer-bar">
            <div className="plib-viewer-title" title={title}>
              {title}
            </div>
            <div className="plib-viewer-actions">
              <ConversationButton onClick={openConversation} />
              <CloseButton onClick={onClose} />
            </div>
          </header>
          <div className="plib-viewer-body">
            <ArtifactPane
              tab={{
                id: item.originKey,
                kind: "artifact",
                url: artifact.url,
                title,
                artifactType: artifact.type,
              }}
              visible
              host={artifactHost}
              api={artifactApi}
              openExternal={openExternal ?? (() => Promise.resolve())}
              latestOrigins={latestOrigins}
              originsVersion={originsVersion}
              hideHeader
              onEscape={onClose}
              thumbnail={{ id: artifact.id, updatedAt: item.updatedAt }}
              thumbnailApi={api}
              onMetaChange={(meta) => {
                if (meta.title !== undefined && meta.title.trim() !== "") setTitle(meta.title);
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
