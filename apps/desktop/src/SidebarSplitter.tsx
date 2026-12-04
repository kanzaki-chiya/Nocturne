import { useLayoutEffect, useRef, useState } from "react";
import type { PrefsStore } from "./prefs";
import { clampSidebarWidth, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH } from "./side-panel";

function sidebarLayout(splitter: HTMLDivElement | null) {
  const body = splitter?.parentElement;
  return body?.closest<HTMLElement>(".window-frame") ?? body;
}

export function SidebarSplitter({ prefs }: { prefs: PrefsStore }) {
  const splitter = useRef<HTMLDivElement>(null);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    next: number;
  } | null>(null);
  const frame = useRef<number | undefined>(undefined);
  const [bodyWidth, setBodyWidth] = useState<number>();
  const [savedWidth, setSavedWidth] = useState(() => prefs.get().sidebarWidth);
  const [previewWidth, setPreviewWidth] = useState<number>();
  const width = clampSidebarWidth(previewWidth ?? savedWidth, bodyWidth);
  const isDragging = previewWidth !== undefined;

  useLayoutEffect(() => {
    const body = splitter.current?.parentElement;
    if (!body) return;
    const measure = () => {
      setBodyWidth(body.getBoundingClientRect().width || undefined);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => {
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const layout = sidebarLayout(splitter.current);
    if (!layout) return;
    layout.style.setProperty("--w-sidebar", `${width}px`);
    return () => {
      layout.style.removeProperty("--w-sidebar");
    };
  }, [width]);

  useLayoutEffect(() => {
    if (!isDragging) return;
    const layout = sidebarLayout(splitter.current);
    layout?.setAttribute("data-sidebar-resizing", "");
    return () => layout?.removeAttribute("data-sidebar-resizing");
  }, [isDragging]);

  function cancelFrame() {
    if (frame.current === undefined) return;
    cancelAnimationFrame(frame.current);
    frame.current = undefined;
  }
  useLayoutEffect(() => cancelFrame, []);

  function commit(next: number) {
    setSavedWidth(next);
    prefs.update({ sidebarWidth: next });
  }

  function endDrag(pointerId: number) {
    if (drag.current?.pointerId !== pointerId) return null;
    const start = drag.current;
    drag.current = null;
    cancelFrame();
    setPreviewWidth(undefined);
    return start;
  }

  return (
    <div
      ref={splitter}
      className="column-splitter sidebar-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整左侧栏宽度"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={clampSidebarWidth(SIDEBAR_MAX_WIDTH, bodyWidth)}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag.current !== null) return;
        event.preventDefault();
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startWidth: width,
          next: width,
        };
        setPreviewWidth(width);
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointerId !== event.pointerId) return;
        start.next = start.startWidth + event.clientX - start.startX;
        if (frame.current !== undefined) return;
        frame.current = requestAnimationFrame(() => {
          frame.current = undefined;
          setPreviewWidth(start.next);
        });
      }}
      onPointerUp={(event) => {
        const start = endDrag(event.pointerId);
        if (start === null) return;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
        const next = clampSidebarWidth(start.startWidth + event.clientX - start.startX, bodyWidth);
        if (next !== clampSidebarWidth(savedWidth, bodyWidth)) commit(next);
      }}
      onPointerCancel={(event) => endDrag(event.pointerId)}
      onLostPointerCapture={(event) => endDrag(event.pointerId)}
      onClick={(event) => {
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        if (drag.current !== null) return;
        const step = event.shiftKey ? 64 : 16;
        const next = clampSidebarWidth(
          width + (event.key === "ArrowRight" ? step : -step),
          bodyWidth,
        );
        if (next !== width) commit(next);
      }}
    />
  );
}
