import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  sessionCacheUsageSoFar,
  type ExternalSessionQuota,
  type SessionView,
} from "@nocturne/core/protocol";
import type { ContextSummary, RpcSession } from "@nocturne/rpc/client";
import { ContextPanel, number, percent } from "./context-panel";
import type { ConversationPresentation } from "./conversation-presentation";
import { formatLocalClock } from "./local-time";
import { useSessionRefresh } from "./use-session-refresh";
import { ContextRing } from "./web/icons";
import { IconButton } from "./ui";
import "./context-usage.css";

export type StatusPanel = "context";

export interface ContextUsageProps {
  session: RpcSession | undefined;
  presentation?: ConversationPresentation | undefined;
  view: SessionView;
  externalModelName?: string | undefined;
  replaying?: boolean;
  panel?: StatusPanel | null;
  onPanelChange?: (panel: StatusPanel | null) => void;
  home?: string | null;
}

function quotaGroups(quota: ExternalSessionQuota, modelName: string | undefined) {
  const { groups } = quota;
  if (!modelName) return groups;
  const name = modelName.toLowerCase();
  const index = groups.findIndex((group) =>
    group.models?.some((model) => model.toLowerCase() === name),
  );
  if (index <= 0) return groups;
  const ordered = [...groups];
  ordered.unshift(...ordered.splice(index, 1));
  return ordered;
}

function quotaWindowOrder(label: string): number {
  if (label === "5 小时") return 0;
  if (label === "每周") return 1;
  return 2;
}

function quotaResetLabel(resetsAt: string | undefined, now: Date): string | undefined {
  if (resetsAt === undefined) return undefined;
  const reset = new Date(resetsAt);
  if (!(reset.getTime() > now.getTime())) return undefined;
  const clock = `${formatLocalClock(reset)} 重置`;
  const day = `${reset.getMonth() + 1}月${reset.getDate()}日`;
  if (reset.getFullYear() !== now.getFullYear()) return `${reset.getFullYear()}年${day} ${clock}`;
  if (reset.getMonth() === now.getMonth() && reset.getDate() === now.getDate()) return clock;
  return `${day} ${clock}`;
}

function QuotaGroups({
  quota,
  modelName,
}: {
  quota: ExternalSessionQuota;
  modelName: string | undefined;
}) {
  const now = new Date();
  return quotaGroups(quota, modelName).map((group, groupIndex) => (
    <section
      key={groupIndex}
      className="context-usage-footer context-quota-group"
      aria-label={group.name}
    >
      <div className="context-quota-name">{group.name}</div>
      {group.windows
        .toSorted((a, b) => quotaWindowOrder(a.label) - quotaWindowOrder(b.label))
        .map(({ label, remainingPercent, resetsAt }, windowIndex) => {
          const resetLabel = quotaResetLabel(resetsAt, now);
          const displayedPercent = Math.round(remainingPercent);
          return (
            <div
              className={displayedPercent < 10 ? "context-quota-low" : undefined}
              key={windowIndex}
            >
              <div className="context-quota-line">
                <span className="context-quota-window">{label}</span>
                <div className="context-quota-details">
                  {resetLabel && (
                    <time className="context-quota-reset" dateTime={resetsAt}>
                      {resetLabel}
                    </time>
                  )}
                  <span className="context-quota-remaining">剩余 {displayedPercent}%</span>
                </div>
              </div>
              <div
                className="context-quota-track"
                role="progressbar"
                aria-label={`${group.name} ${label}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={remainingPercent}
              >
                <div className="context-quota-fill" style={{ width: `${remainingPercent}%` }} />
              </div>
            </div>
          );
        })}
    </section>
  ));
}

export function ContextUsage({
  session,
  presentation,
  view,
  externalModelName,
  replaying = false,
  panel,
  onPanelChange,
  home,
}: ContextUsageProps) {
  const [localPanel, setLocalPanel] = useState<StatusPanel | null>(null);
  const open = (panel === undefined ? localPanel : panel) === "context";
  const [contextSnapshot, setContext] = useState<{
    session: RpcSession;
    value: ContextSummary;
  } | null>(null);
  const context =
    contextSnapshot !== null && contextSnapshot.session === session
      ? contextSnapshot.value
      : (presentation?.context ?? null);
  const [quota, setQuota] = useState<ExternalSessionQuota | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const id = useId();

  const updatePosition = useCallback(() => {
    const trig = trigger.current;
    if (!trig) return;
    const trigRect = trig.getBoundingClientRect();
    if (trigRect.width === 0 && trigRect.height === 0) {
      setPopoverStyle(undefined);
      return;
    }
    const VIEWPORT_GAP = 8;
    const POPOVER_GAP = 8;
    const right = Math.max(VIEWPORT_GAP, window.innerWidth - trigRect.right);
    const bottom = Math.max(VIEWPORT_GAP, window.innerHeight - trigRect.top + POPOVER_GAP);
    const maxWidth = Math.max(160, Math.floor(window.innerWidth - right - VIEWPORT_GAP));
    const maxHeight = Math.max(
      120,
      Math.min(560, Math.floor(trigRect.top - POPOVER_GAP - VIEWPORT_GAP)),
    );
    setPopoverStyle({
      position: "fixed",
      left: "auto",
      top: "auto",
      right: `${Math.round(right)}px`,
      bottom: `${Math.round(bottom)}px`,
      maxWidth: `${maxWidth}px`,
      maxHeight: `${maxHeight}px`,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopoverStyle(undefined);
      return;
    }
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updatePosition);
      const trig = trigger.current;
      if (trig) observer.observe(trig);
    }
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [open, updatePosition]);
  const change = useCallback(
    (next: StatusPanel | null) => {
      if (panel === undefined) setLocalPanel(next);
      onPanelChange?.(next);
    },
    [panel, onPanelChange],
  );
  const close = useCallback(() => {
    change(null);
    trigger.current?.focus();
  }, [change]);
  const external = view.meta?.agent !== undefined;
  const externalUsage = view.externalContextUsage;
  const refreshQuota = useSessionRefresh(
    session,
    session !== undefined && open && !replaying && external,
    async (isCurrent) => {
      if (session === undefined) return;
      const result = await session.readExternalQuota().catch(() => null);
      if (isCurrent()) setQuota(result);
    },
  );
  const lastTurnIndex = view.lastTurn?.turnIndex;
  useEffect(() => {
    void refreshQuota();
  }, [open, replaying, external, lastTurnIndex, refreshQuota]);
  const refresh = useSessionRefresh(
    session,
    session !== undefined && !replaying && !external,
    async (isCurrent) => {
      if (session === undefined) return;
      setLoading(true);
      setError(null);
      try {
        const summary = await session.describeContext();
        if (isCurrent()) {
          if (presentation !== undefined) presentation.context = summary;
          setContext({ session, value: summary });
        }
      } catch (failure) {
        if (isCurrent()) setError(failure instanceof Error ? failure.message : String(failure));
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
  );
  useEffect(() => {
    void refresh();
  }, [refresh, replaying, view.entries.length, view.status]);
  useEffect(() => {
    setQuota(null);
    setLocalPanel(null);
  }, [session]);
  useEffect(() => {
    if (!open) return;
    dialog.current?.focus();
    void refresh();
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) close();
    };
    document.addEventListener("pointerdown", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, refresh, close]);
  const used =
    externalUsage !== undefined
      ? percent(externalUsage.used, externalUsage.size)
      : context
        ? percent(context.report.estimatedTokens, context.report.budgetTokens)
        : null;
  const usage = sessionCacheUsageSoFar(view);
  const cache =
    usage.cacheReadTokens === undefined || usage.inputTokens <= 0
      ? null
      : Math.round((usage.cacheReadTokens / usage.inputTokens) * 100);
  return (
    <div className="context-usage" ref={root}>
      <IconButton
        ref={trigger}
        className={open ? "on" : undefined}
        aria-label={`上下文用量 ${used ?? 0}%`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (open) close();
          else change("context");
        }}
      >
        <ContextRing percent={used} />
      </IconButton>
      {open && (
        <div
          id={id}
          ref={dialog}
          role="dialog"
          aria-label="上下文用量"
          tabIndex={-1}
          aria-busy={!external && loading}
          className="context-usage-popover"
          style={popoverStyle}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        >
          {error && (
            <span role="alert" className="status-error" aria-label={error}>
              ⚠
            </span>
          )}
          {!external && context && <ContextPanel context={context} home={home} />}
          {externalUsage !== undefined && (
            <div className="context-usage-footer">
              <span>上下文用量</span>
              <span>
                {number.format(externalUsage.used)} / {number.format(externalUsage.size)}
              </span>
            </div>
          )}
          {external && quota && <QuotaGroups quota={quota} modelName={externalModelName} />}
          <div className="context-usage-footer">
            <span>累计 {number.format(usage.inputTokens + usage.outputTokens)} tokens</span>
            <span>缓存 {cache === null ? "—" : `${cache}%`}</span>
          </div>
        </div>
      )}
    </div>
  );
}
