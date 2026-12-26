/**
 * 助理面板「连接」子页（ADR-0147 第二期）：扫码配对、手机上的数字、失败重试、
 * 已连接后的「简报和提醒」开关与「断开连接」确认。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  AssistantChatPairFailure,
  AssistantChatPlatform,
  AssistantChatStatus,
} from "@nocturne/core/protocol";
import { RpcError, type RpcClient, type RpcRuntime } from "@nocturne/rpc/client";

import { assistantFailure } from "./assistant-settings";
import { BrandIcon } from "./BrandIcon";
import { chatPlatformIcon } from "./brand-icons";
import { ConfirmDialog } from "./ProvidersPage";
import { qrModules } from "./qr";
import { Button, Icon, IconButton, SettingsGroup, SettingsRow, Switch } from "./ui";

/** rpc.md 列出的九种配对失败原因的界面短语 */
export const CHAT_PAIR_FAILURE_TEXT: Record<AssistantChatPairFailure, string> = {
  no_credential_backend: "系统凭据库不可用",
  offline: "网络连接失败",
  rejected: "平台拒绝了请求",
  no_user: "未获取到扫码账号",
  code_blocked: "数字输错次数过多",
  expired: "二维码已过期",
  already_bound: "账号已绑定且无法恢复",
  unavailable: "助理未在当前后台运行",
  superseded: "连接已取消",
};

/** 「连接」列表行的状态文字：只显示三种，其余留空 */
export function chatStatusDisplay(
  status: AssistantChatStatus,
): { text: string; bad?: true } | undefined {
  switch (status) {
    case "connected":
      return { text: "已连接" };
    case "expired":
      return { text: "需要重新扫码", bad: true };
    case "failed":
      return { text: "发送失败", bad: true };
    default:
      return undefined;
  }
}

export function isChatPaired(status: AssistantChatStatus): boolean {
  return status === "connected" || status === "failed" || status === "connecting";
}

function pairStartError(error: unknown): string {
  if (error instanceof RpcError && error.code === "assistant_unavailable") {
    return CHAT_PAIR_FAILURE_TEXT.unavailable;
  }
  return assistantFailure(error).message;
}

function nextPairingId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `pair-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function ChatQr({ value, label }: { value: string; label: string }) {
  const qr = useMemo(() => qrModules(value), [value]);
  return (
    <svg
      className="assistant-chat-qr"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${qr.size} ${qr.size}`}
      shapeRendering="crispEdges"
    >
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={qr.path} fill="#111" />
    </svg>
  );
}

type PairingViewState =
  | { phase: "starting" }
  | { phase: "qr"; qr: string }
  | { phase: "code"; wrong: boolean; submitting: boolean }
  | { phase: "failed"; reason: string };

const MAX_CODE_LENGTH = 12;

export interface AssistantChatSubpageProps {
  api: RpcRuntime;
  client: RpcClient | undefined;
  platform: AssistantChatPlatform;
  /** 面板处于关闭动画或不可见时为 false，立即取消进行中的配对 */
  active: boolean;
  onBack: () => void;
  onRefreshChats: () => void;
}

export function AssistantChatSubpage({
  api,
  client,
  platform,
  active,
  onBack,
  onRefreshChats,
}: AssistantChatSubpageProps) {
  const paired = isChatPaired(platform.status);
  const [pairing, setPairing] = useState<PairingViewState>({ phase: "starting" });
  const [code, setCode] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [briefingSaving, setBriefingSaving] = useState(false);
  const [briefingError, setBriefingError] = useState<string>();
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string>();
  const disconnectingRef = useRef(false);
  const activePairingId = useRef<string | undefined>(undefined);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const codeLabelId = useId();

  const cancelPairing = useCallback(
    (id: string | undefined) => {
      if (id === undefined) return;
      if (activePairingId.current === id) activePairingId.current = undefined;
      void api.cancelAssistantChatPairing({ pairingId: id }).catch(() => undefined);
    },
    [api],
  );

  // 未连接或需要重新扫码时进入即开始配对；断开过程中不发起配对；离开、关面板、卸载、窗口关闭时取消
  useEffect(() => {
    if (paired || !active || disconnecting || disconnectingRef.current) {
      cancelPairing(activePairingId.current);
      return;
    }
    const pairingId = nextPairingId();
    let cancelled = false;
    activePairingId.current = pairingId;
    setPairing({ phase: "starting" });
    setCode("");

    const cancelThis = () => {
      if (cancelled) return;
      cancelled = true;
      cancelPairing(pairingId);
    };

    const offPairing = client?.onNotification("assistant.chatPairing", (event) => {
      if (cancelled || event.pairingId !== activePairingId.current) return;
      switch (event.state) {
        case "waiting":
          setPairing({ phase: "qr", qr: event.qr });
          break;
        case "scanned":
          // 已扫码等待手机确认，保留当前二维码位置，不加多余文案
          break;
        case "code":
          setCode("");
          setPairing({ phase: "code", wrong: false, submitting: false });
          requestAnimationFrame(() => {
            codeInputRef.current?.focus();
          });
          break;
        case "code_wrong":
          setCode("");
          setPairing({ phase: "code", wrong: true, submitting: false });
          requestAnimationFrame(() => {
            codeInputRef.current?.focus();
          });
          break;
        case "connected":
          activePairingId.current = undefined;
          onRefreshChats();
          break;
        case "failed":
          activePairingId.current = undefined;
          setPairing({
            phase: "failed",
            reason: CHAT_PAIR_FAILURE_TEXT[event.reason],
          });
          break;
      }
    });

    window.addEventListener("beforeunload", cancelThis);
    window.addEventListener("pagehide", cancelThis);

    void api.startAssistantChatPairing({ platform: platform.platform, pairingId }).then(
      () => {
        if (cancelled) {
          void api.cancelAssistantChatPairing({ pairingId }).catch(() => undefined);
        }
      },
      (error: unknown) => {
        if (cancelled || activePairingId.current !== pairingId) return;
        activePairingId.current = undefined;
        setPairing({ phase: "failed", reason: pairStartError(error) });
      },
    );

    return () => {
      offPairing?.();
      window.removeEventListener("beforeunload", cancelThis);
      window.removeEventListener("pagehide", cancelThis);
      cancelThis();
    };
  }, [
    api,
    client,
    platform.platform,
    paired,
    active,
    disconnecting,
    attempt,
    cancelPairing,
    onRefreshChats,
  ]);

  const submitDigits = (digits: string) => {
    const id = activePairingId.current;
    if (id === undefined) return;
    setPairing({ phase: "code", wrong: false, submitting: true });
    void api.submitAssistantChatPairingCode({ pairingId: id, code: digits }).then(
      (accepted) => {
        if (activePairingId.current !== id) return;
        if (!accepted) {
          setCode("");
          setPairing({ phase: "code", wrong: true, submitting: false });
          requestAnimationFrame(() => {
            codeInputRef.current?.focus();
          });
        }
      },
      () => {
        if (activePairingId.current !== id) return;
        setCode("");
        setPairing({ phase: "code", wrong: true, submitting: false });
        requestAnimationFrame(() => {
          codeInputRef.current?.focus();
        });
      },
    );
  };

  const toggleBriefing = async (enabled: boolean) => {
    setBriefingSaving(true);
    setBriefingError(undefined);
    try {
      await api.setAssistantChatBriefing({ platform: platform.platform, enabled });
      onRefreshChats();
    } catch (error) {
      setBriefingError(assistantFailure(error).message);
    } finally {
      setBriefingSaving(false);
    }
  };

  const icon = chatPlatformIcon(platform.platform);

  return (
    <div className="assistant-chat-sub">
      <IconButton className="assistant-back" aria-label="返回" onClick={onBack}>
        <Icon name="arrow_left" />
      </IconButton>
      <div className="assistant-chat-top">
        {icon !== undefined && <BrandIcon icon={icon} className="assistant-chat-brand" />}
        <h2 className="assistant-title">{platform.name}</h2>
      </div>
      {paired || disconnecting ? (
        <div className="assistant-panel-body assistant-chat-body">
          {platform.proactive && (
            <SettingsGroup>
              <SettingsRow label="简报和提醒" error={briefingError}>
                <Switch
                  aria-label="简报和提醒"
                  checked={platform.briefing}
                  disabled={briefingSaving}
                  onChange={(enabled) => void toggleBriefing(enabled)}
                />
              </SettingsRow>
            </SettingsGroup>
          )}
          <SettingsGroup>
            <button
              type="button"
              className="assistant-row assistant-chat-disconnect"
              disabled={disconnecting}
              onClick={() => {
                setDisconnectError(undefined);
                setConfirmDisconnect(true);
              }}
            >
              <span className="assistant-row-name">断开连接</span>
            </button>
            {disconnectError !== undefined && (
              <div className="assistant-error" role="alert">
                {disconnectError}
              </div>
            )}
          </SettingsGroup>
        </div>
      ) : (
        <div className="assistant-chat-stage">
          {pairing.phase === "qr" && <ChatQr value={pairing.qr} label={platform.name} />}
          {pairing.phase === "code" && (
            <form
              className="assistant-chat-pin"
              onSubmit={(e) => {
                e.preventDefault();
                if (code.length > 0 && !pairing.submitting) submitDigits(code);
              }}
            >
              <label id={codeLabelId} htmlFor={`${codeLabelId}-input`}>
                手机上的数字
              </label>
              <input
                ref={codeInputRef}
                id={`${codeLabelId}-input`}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={MAX_CODE_LENGTH}
                autoFocus
                disabled={pairing.submitting}
                aria-labelledby={codeLabelId}
                aria-invalid={pairing.wrong || undefined}
                className={`input assistant-chat-pin-input${pairing.wrong ? " err" : ""}`}
                value={code}
                onKeyDown={(e) => {
                  if (e.key !== "Enter") return;
                  e.preventDefault();
                  if (code.length > 0 && !pairing.submitting) submitDigits(code);
                }}
                onChange={(e) => {
                  const digits = e.target.value.replace(/\D/g, "").slice(0, MAX_CODE_LENGTH);
                  setCode(digits);
                  if (pairing.wrong && digits.length > 0) {
                    setPairing({ phase: "code", wrong: false, submitting: false });
                  }
                }}
              />
              <Button type="submit" disabled={code.length === 0 || pairing.submitting}>
                确定
              </Button>
            </form>
          )}
          {pairing.phase === "failed" && (
            <div className="assistant-chat-failed">
              <p className="assistant-chat-reason" role="alert">
                {pairing.reason}
              </p>
              <Button
                onClick={() => {
                  setAttempt((n) => n + 1);
                }}
              >
                重试
              </Button>
            </div>
          )}
        </div>
      )}
      {confirmDisconnect && (
        <ConfirmDialog
          title={`断开${platform.name}？`}
          confirmLabel="断开连接"
          danger
          onClose={() => {
            setConfirmDisconnect(false);
          }}
          onConfirm={async () => {
            disconnectingRef.current = true;
            setDisconnecting(true);
            try {
              await api.disconnectAssistantChat(platform.platform);
              setConfirmDisconnect(false);
              onRefreshChats();
              onBack();
            } catch (error) {
              disconnectingRef.current = false;
              setDisconnecting(false);
              setConfirmDisconnect(false);
              setDisconnectError(assistantFailure(error).message);
            }
          }}
        />
      )}
    </div>
  );
}
