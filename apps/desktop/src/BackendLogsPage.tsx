/**
 * 设置区「后台日志」页：查看常驻后台与外壳自身的 stderr 内存缓冲
 * （ADR-0051 后只有一个 nctrn 后台，另有「外壳」「按键诊断」）。
 * 只在打开页面、切换条目或点「刷新」时经 backend_stderr/shell_log/key_diag_log 拉取，
 * 不轮询；缓冲只在内存里保留（最近 500 行、每行不超过 64 KiB），不写盘。
 * 已退出后台的缓冲随进程回收，日志页使用前端保留的 closed.stderr 快照。
 */
import { useEffect, useRef, useState } from "react";

import { Dropdown } from "./Dropdown";
import { MoreMenu } from "./MoreMenu";
import { EmptyState, PageHeader } from "./ui";

/** 「外壳」日志项的伪 backendId（不存在这样的后台，调用方按此值改走 shell_log） */
export const SHELL_LOG_ID = -1;
export const KEY_DIAG_ID = -2;
export const EXIT_LOG_ID = -3;

/** 日志页的一个可选后台 */
export interface BackendLogTarget {
  /** backend_stderr 命令的参数；SHELL_LOG_ID 表示外壳自身日志（走 shell_log 命令） */
  backendId: number;
  /** 项目名或「对话（常驻）」「外壳」 */
  label: string;
  /** 工作区路径（选项里的说明行） */
  detail?: string | undefined;
}

/** Tauri 命令拒绝的是 CommandError { code, message } 对象，不一定是 Error 实例 */
function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { message?: unknown }).message === "string"
  ) {
    return (e as { message: string }).message;
  }
  return String(e);
}

export function BackendLogsPage({
  backends,
  fetchStderr,
  version = 0,
}: {
  backends: BackendLogTarget[];
  fetchStderr: (backendId: number) => Promise<string[]>;
  version?: number;
}) {
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);

  // 后台退出或新增后列表会变：选中项不在了就回落到第一个
  const current = backends.find((b) => String(b.backendId) === picked) ?? backends[0];

  const generation = useRef(0);
  const previousTarget = useRef<number>(undefined);
  const load = async (target: BackendLogTarget) => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const result = await fetchStderr(target.backendId);
      if (current !== generation.current) return;
      setLines(result);
      setError(null);
    } catch (e) {
      if (current === generation.current) setError(errText(e));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  };

  // 只在打开页面或切换后台时拉取；进程侧缓存在内存里，不持久化
  const currentId = current?.backendId;
  useEffect(() => {
    if (previousTarget.current !== currentId) setLines(null);
    previousTarget.current = currentId;
    setError(null);
    const target = backends.find((b) => b.backendId === currentId);
    if (target !== undefined) void load(target);
    return () => {
      generation.current++;
    };
    // backends 数组身份每次渲染都变，只在目标或页面刷新代际变化时读取。
  }, [currentId, version]);

  useEffect(
    () => () => {
      window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const copyAll = () => {
    if (lines === null || lines.length === 0) return;
    navigator.clipboard
      .writeText(lines.join("\n"))
      .then(() => {
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          setCopied(false);
        }, 2000);
      })
      .catch(() => undefined); // 剪贴板不可用时日志仍完整显示，可手动复制
  };

  return (
    <section className="page3 logs-page" data-testid="logs-page" aria-label="后台日志">
      <div className="spage">
        <div className="readable">
          <PageHeader
            title="后台日志"
            actions={
              <>
                <Dropdown
                  appearance="flat"
                  label="后台"
                  value={current === undefined ? undefined : String(current.backendId)}
                  options={backends.map((b) => ({
                    value: String(b.backendId),
                    label: b.label,
                    ...(b.detail !== undefined && b.detail !== "" ? { description: b.detail } : {}),
                  }))}
                  onChange={setPicked}
                  placeholder="没有运行中的后台"
                  {...(backends.length === 0 ? { disabled: "当前没有运行中的后台" } : {})}
                />
                <MoreMenu
                  busy={loading ? "读取中…" : undefined}
                  done={copied ? "已复制" : undefined}
                  items={[
                    {
                      label: loading ? "读取中…" : "刷新",
                      disabled: current === undefined || loading,
                      onSelect: () => {
                        if (current !== undefined) void load(current);
                      },
                    },
                    {
                      label: copied ? "已复制" : "复制全部",
                      disabled: lines === null || lines.length === 0,
                      onSelect: copyAll,
                    },
                  ]}
                />
              </>
            }
          />
          <div className="logpage sbody">
            {backends.length === 0 && <EmptyState>当前没有运行中的后台</EmptyState>}
            {error !== null && <div className="logerr">{error}</div>}
            {current !== undefined && lines !== null && lines.length === 0 && error === null && (
              <EmptyState>
                {current.backendId === KEY_DIAG_ID
                  ? "暂无记录"
                  : current.backendId === SHELL_LOG_ID
                    ? "外壳暂无诊断输出。"
                    : "该后台暂无 stderr 输出"}
              </EmptyState>
            )}
            {lines !== null && lines.length > 0 && (
              <pre className="logview">{lines.join("\n")}</pre>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
