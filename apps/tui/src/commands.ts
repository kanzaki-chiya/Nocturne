/**
 * 斜杠命令分发（tui.md §3）：命令名与 CLI 一致，交互形态按 TUI 适配
 * （/model、/resume 弹列表选择器；/context、/help 弹可滚动面板）。
 * 不共享 CLI 的渲染代码（cli.md §1）；语义参数（模型归一化等）走 core 公开 API。
 */
import {
  logoutProvider,
  skillListLines,
  normalizeModelRef,
  RuntimeCommandError,
  SessionError,
  type RuntimeConfig,
  type RuntimeSession,
  type Runtime,
} from "@nocturne/core";
import { replaySessionView, type SessionView } from "@nocturne/core/protocol";
import { costLines } from "./text-format.js";

import { helpLines as catalogHelpLines, externalAgentListLines } from "./slash-catalog.js";
import { openLoginBrowser, safeLoginError } from "./provider-login.js";

export type OverlayName =
  | "context"
  | "help"
  | "resume"
  | "suite"
  | "search"
  | "preset"
  | "effort"
  | "shell"
  | "theme"
  | "settings"
  | "grants"
  | "subagents"
  | "tasks";

/** /provider 向导启动形态（add / key） */
export type ProviderWizardStart =
  { kind: "add"; presetId?: string | undefined } | { kind: "key" | "login"; providerId: string };

export type SlashResult =
  | { kind: "overlay"; name: OverlayName; query?: string | undefined }
  /** /model 打开全屏模型选择页（tui.md §7） */
  | { kind: "picker"; focus: "left" | "right" }
  /**
   * /provider（无参/add）打开全屏服务商页（tui.md §8）；presetId 直达内嵌向导；
   * modelTarget（/provider model）直达模型列表/编辑页
   */
  | {
      kind: "provider-page";
      presetId?: string | undefined;
      modelTarget?: { providerId: string; modelId?: string | undefined } | undefined;
    }
  | { kind: "message"; text: string }
  | { kind: "exit" }
  | { kind: "new" }
  | { kind: "rewind" | "fork" }
  /** /resume <id>：由 App 调用注入的 switchSession 执行切换 */
  | { kind: "switch"; id: string }
  /** /suite <名称或 id>：按名称或 id 匹配未归档组曲并打开指挥会话 */
  | { kind: "suite-open"; target: string }
  /** /suite overview：在指挥会话里打开全屏总览页 */
  | { kind: "suite-overview" }
  /** /provider add/key：App 侧打开向导弹层 */
  | { kind: "provider-wizard"; start: ProviderWizardStart }
  /** /provider remove <name>：App 侧确认后删除 */
  | { kind: "provider-remove"; providerId: string }
  /** 已静默处理（确认行由 session.config_changed 事件渲染） */
  | { kind: "none" };

/** /provider 修改类子命令需要的配置桥（由 CLI 注入，与 REPL 同一份语义） */
export interface ProviderBridge {
  config: RuntimeConfig;
  reloadConfig: () => Promise<RuntimeConfig>;
  updateProviders: (rc: RuntimeConfig) => void | Promise<void>;
  workspaceRoot?: string | undefined;
}

export async function runSlash(
  line: string,
  session: RuntimeSession,
  provider?: ProviderBridge,
  costContext?: { runtime: Runtime; view?: SessionView | undefined },
): Promise<SlashResult> {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  const arg = rest.join(" ").trim();
  switch (cmd) {
    case "/rename": {
      const title = line.trim().slice(cmd.length).trim();
      if (!costContext) return { kind: "message", text: "! 当前环境不支持 /rename" };
      try {
        await costContext.runtime.renameSession(session.id, title);
        return { kind: "message", text: title ? `会话已改名为「${title}」` : "会话标题已清空" };
      } catch (error) {
        return {
          kind: "message",
          text:
            error instanceof SessionError && error.code === "session_locked"
              ? "! 这个会话正在别处打开，关掉后再改名"
              : `! ${errText(error)}`,
        };
      }
    }
    case "/cost": {
      if (arg) return { kind: "message", text: "用法：/cost" };
      if (!costContext) return { kind: "message", text: "! 当前环境不支持 /cost" };
      const view = costContext.view ?? replaySessionView(session.durableEvents());
      const ref = view.config.model;
      const price = costContext.runtime
        .listModels()
        .find((m) => m.ref.provider === ref?.provider && m.ref.model === ref.model);
      return {
        kind: "message",
        text: costLines(view, price, await costContext.runtime.usageStats({ days: 30 })).join("\n"),
      };
    }
    case "/help":
      return { kind: "overlay", name: "help" };
    case "/grants":
      return arg === ""
        ? { kind: "overlay", name: "grants" }
        : { kind: "message", text: "用法：/grants" };
    case "/settings":
      return arg === ""
        ? { kind: "overlay", name: "settings" }
        : { kind: "message", text: "用法：/settings" };
    case "/theme":
      return arg === ""
        ? { kind: "overlay", name: "theme" }
        : { kind: "message", text: "用法：/theme" };
    case "/exit":
    case "/quit":
      return { kind: "exit" };
    case "/new":
    case "/clear":
      return { kind: "new" };
    case "/rewind":
    case "/fork":
      return arg === ""
        ? { kind: cmd === "/rewind" ? "rewind" : "fork" }
        : { kind: "message", text: `用法：${cmd}` };
    case "/provider": {
      // 无参：打开全屏服务商页（tui.md §8）；add 同页内嵌向导
      if (arg === "") return { kind: "provider-page" };
      if (provider === undefined) {
        return { kind: "message", text: "! 当前环境不支持 /provider 管理" };
      }
      const [sub, ...subRest] = arg.split(/\s+/);
      const name = subRest.join(" ").trim();
      switch (sub) {
        case "login":
          if (!name) return { kind: "message", text: "用法：/provider login <名称>" };
          return { kind: "provider-wizard", start: { kind: "login", providerId: name } };
        case "logout":
          if (!name) return { kind: "message", text: "用法：/provider logout <名称>" };
          try {
            await logoutProvider(provider.config, name);
            await provider.updateProviders(await provider.reloadConfig());
            return { kind: "message", text: `已退出登录 ${name}` };
          } catch (error) {
            return { kind: "message", text: `! ${safeLoginError(error).message}` };
          }
        case "add":
          return {
            kind: "provider-page",
            presetId: name !== "" ? name : undefined,
          };
        case "key":
          if (name === "") return { kind: "message", text: "用法：/provider key <名称>" };
          return { kind: "provider-wizard", start: { kind: "key", providerId: name } };
        case "model": {
          // /provider model <服务商> [<模型>]：直达模型列表/编辑页（ADR-0024 第 5 节）；
          // /provider model <服务商> <模型> on|off：启停单个模型（ADR-0054 §5）
          const pid = subRest[0];
          const mid = subRest[1];
          const mode = subRest[2];
          if (pid === undefined) {
            return { kind: "message", text: "用法：/provider model <服务商> [<模型>] [on|off]" };
          }
          if (mode !== undefined) {
            if (mid === undefined || (mode !== "on" && mode !== "off")) {
              return { kind: "message", text: "用法：/provider model <服务商> <模型> on|off" };
            }
            const rt = costContext?.runtime;
            if (rt === undefined) {
              return { kind: "message", text: "! 当前环境不支持 /provider 启停" };
            }
            try {
              await rt.setModelsEnabled({ provider: pid, models: [mid], enabled: mode === "on" });
              await provider.updateProviders(await provider.reloadConfig());
              return {
                kind: "message",
                text: `${mode === "on" ? "已启用" : "已停用"} ${pid}/${mid}`,
              };
            } catch (e) {
              return { kind: "message", text: `! ${errText(e)}` };
            }
          }
          return {
            kind: "provider-page",
            modelTarget: {
              providerId: pid,
              ...(mid !== undefined ? { modelId: mid } : {}),
            },
          };
        }
        case "refresh": {
          if (name === "") return { kind: "message", text: "用法：/provider refresh <名称>" };
          try {
            const warning = await provider.config.refreshUpstreamLimits(name);
            await provider.updateProviders(await provider.reloadConfig());
            return {
              kind: "message",
              text: `已刷新 ${name} 的上游模型列表${warning !== undefined ? `；${warning}` : ""}`,
            };
          } catch (e) {
            return { kind: "message", text: `! ${errText(e)}` };
          }
        }
        case "remove":
          if (name === "") return { kind: "message", text: "用法：/provider remove <名称>" };
          return { kind: "provider-remove", providerId: name };
        case "enable":
        case "disable": {
          // ADR-0054 §5：启用/停用整个服务商（TUI 命令；页内交互见 ProviderPage）
          if (name === "") {
            return { kind: "message", text: `用法：/provider ${sub} <名称>` };
          }
          const rt = costContext?.runtime;
          if (rt === undefined) {
            return { kind: "message", text: "! 当前环境不支持 /provider 启停" };
          }
          try {
            await rt.setProviderEnabled({ provider: name, enabled: sub === "enable" });
            await provider.updateProviders(await provider.reloadConfig());
            return {
              kind: "message",
              text: `${sub === "enable" ? "已启用" : "已停用"} ${name}`,
            };
          } catch (e) {
            return { kind: "message", text: `! ${errText(e)}` };
          }
        }
        default:
          return {
            kind: "message",
            text: `未知子命令 ${sub}；可用：add | login <名称> | logout <名称> | key <名称> | model <名称> [<模型>] [on|off] | refresh <名称> | remove <名称> | enable <名称> | disable <名称>`,
          };
      }
    }
    case "/model": {
      if (arg === "") return { kind: "picker", focus: "right" };
      const norm = normalizeModelRef(arg, session.state().config.model.provider);
      if (!norm.ok) return { kind: "message", text: `! ${norm.problem}` };
      try {
        await session.setModel(norm.ref);
        return { kind: "none" };
      } catch (e) {
        return { kind: "message", text: `! ${modelErrorText(e)}` };
      }
    }
    case "/effort": {
      const info = session.reasoningEffortInfo();
      if (arg === "") {
        if (info.available.length === 0) {
          return { kind: "message", text: `当前思考档位：${info.current}（该模型未声明可用档位）` };
        }
        return { kind: "overlay", name: "effort" };
      }
      try {
        await session.setReasoningEffort(arg);
        return { kind: "none" };
      } catch (e) {
        return { kind: "message", text: `! ${errText(e)}` };
      }
    }
    case "/preset": {
      if (arg === "") {
        return { kind: "overlay", name: "preset" };
      }
      try {
        await session.setPermissionPreset(arg);
        return { kind: "none" };
      } catch (e) {
        return { kind: "message", text: `! ${errText(e)}` };
      }
    }
    case "/shell": {
      // ADR-0022 第 4 节：无参打开选择页（未安装灰显、当前高亮）；
      // 带种类名直接切换——生效从下一次 shell 调用起
      if (arg === "") return { kind: "overlay", name: "shell" };
      const before = session.shellInfo();
      try {
        await session.setShell(arg);
      } catch (e) {
        return { kind: "message", text: `! ${errText(e)}` };
      }
      const after = session.shellInfo();
      if (after.overriddenBy !== undefined) {
        return {
          kind: "message",
          text: `已写入 settings.json（当前由 ${
            after.overriddenBy === "env" ? "NOCTURNE_SHELL" : "config.json"
          } 指定，移除后才会生效）`,
        };
      }
      if (after.effective === undefined) {
        return { kind: "message", text: `! ${after.error ?? "所选 shell 不可用"}` };
      }
      // 确认行由 session.config_changed 事件渲染；未发生实际切换时兜底
      if (
        before.effective?.kind === after.effective.kind &&
        before.effective.path === after.effective.path
      ) {
        return { kind: "message", text: `shell 已是 ${after.effective.kind}` };
      }
      return { kind: "none" };
    }
    case "/context":
      return { kind: "overlay", name: "context" };
    case "/mcp": {
      if (rest.length) {
        const [verb, id] = rest;
        if (!costContext || !id || rest.length !== 2 || (verb !== "login" && verb !== "logout"))
          return { kind: "message", text: "用法：/mcp login <名称> 或 /mcp logout <名称>" };
        try {
          const target = { id, workspaceRoot: provider?.workspaceRoot };
          if (verb === "logout") {
            await costContext.runtime.logoutMcpServer(target);
            return { kind: "message", text: "已退出登录" };
          }
          const login = await costContext.runtime.startMcpLogin(target);
          void openLoginBrowser(login.authorizeUrl);
          return { kind: "message", text: login.authorizeUrl };
        } catch (e) {
          return { kind: "message", text: errText(e) };
        }
      }
      const servers = session.mcpServers();
      if (servers.length === 0) {
        return { kind: "message", text: "本会话没有配置 MCP 服务器" };
      }
      const lines = servers.map((s) => {
        const tools = s.state === "ready" || s.state === "standby" ? `，${s.toolCount} 个工具` : "";
        const err = s.error !== undefined ? `，${s.error}` : "";
        const restarts = s.restarts > 0 ? `，重连 ${s.restarts} 次` : "";
        return s.state === "auth_required"
          ? `  ${s.name}  需要登录`
          : `  ${s.name}  ${s.state}${tools}${restarts}${err}`;
      });
      return { kind: "message", text: ["MCP 服务器：", ...lines].join("\n") };
    }
    case "/skills":
      return { kind: "message", text: skillListLines(session.describeSkills().skills).join("\n") };
    case "/tasks":
      return { kind: "overlay", name: "tasks" };
    case "/subagents":
      return { kind: "overlay", name: "subagents" };
    case "/agents":
      return {
        kind: "message",
        text: externalAgentListLines(
          await session.describeExternalAgents(),
          session.describeSkills().skills,
        ).join("\n"),
      };
    case "/compact": {
      // ADR-0123 修订：Turn 进行中进入待发列表排队，Promise 挂到压缩实际结算。
      // 排队中被撤回（压缩从未开始）不是错误：撤回本身就是用户的取消动作。
      const compactionState = { started: false };
      const off = session.subscribe((event) => {
        if (event.type === "runtime.status" && event.payload.status === "compacting") {
          compactionState.started = true;
        }
      });
      try {
        await session.compact();
        return { kind: "none" };
      } catch (e) {
        if (!compactionState.started && isCompactionInterrupted(e)) return { kind: "none" };
        return { kind: "message", text: `! ${errText(e)}` };
      } finally {
        off();
      }
    }
    case "/resume":
      // 无参：列表选择器；带 id：直接切换（App 侧执行注入的 switchSession）
      return arg === "" ? { kind: "overlay", name: "resume" } : { kind: "switch", id: arg };
    case "/suite": {
      const target = line.trim().slice(cmd.length).trim();
      if (target === "") return { kind: "overlay", name: "suite" };
      if (target === "overview") return { kind: "suite-overview" };
      return { kind: "suite-open", target };
    }
    case "/search": {
      const query = line.trim().slice(cmd.length).trim();
      return query === ""
        ? { kind: "overlay", name: "search" }
        : { kind: "overlay", name: "search", query };
    }
    default:
      return { kind: "message", text: `未知命令 ${cmd}；/help 列出可用命令` };
  }
}

export function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** compaction_interrupted（压缩被中断/排队中被撤回）的错误码判断 */
export function isCompactionInterrupted(e: unknown): boolean {
  if (e instanceof RuntimeCommandError && e.code === "compaction_interrupted") return true;
  if (e instanceof Error && e.name === "AbortError") return true;
  return false;
}

/**
 * 模型不可用的提示（ADR-0054 §3/§5）：Core 以 invalid_model 拒绝时在 detail 里
 * 带上停用来源与模型引用；客户端据此补一句换模型 / 重新启用的去处，
 * 不自行判断谁被停用。
 */
export function modelErrorText(e: unknown): string {
  const base = errText(e);
  if (
    e instanceof RuntimeCommandError &&
    e.code === "invalid_model" &&
    e.detail?.disabled !== undefined
  ) {
    const ref = e.detail.model;
    if (e.detail.disabled === "model" && e.detail.providerDisabled === true) {
      return (
        `${base}；用 /model 换模型，或用 /provider model ${ref?.provider ?? "<名称>"} ` +
        `${ref?.model ?? "<模型>"} on 与 /provider enable ${ref?.provider ?? "<名称>"} 重新启用`
      );
    }
    const command =
      e.detail.disabled === "model"
        ? `/provider model ${ref?.provider ?? "<名称>"} ${ref?.model ?? "<模型>"} on`
        : `/provider enable ${ref?.provider ?? "<名称>"}`;
    return `${base}；用 /model 换模型，或用 ${command} 重新启用`;
  }
  return base;
}

export function helpLines(): string[] {
  return catalogHelpLines();
}

/** /resume 切换后打印的提示行：恢复修复摘要 + 聚合警告（与 CLI sessionOpenNotes 同文案） */
export function sessionNotes(session: RuntimeSession): string[] {
  const notes: string[] = [];
  const r = session.recovery;
  if (r !== undefined) {
    const parts: string[] = [];
    if (r.truncatedTail !== undefined) parts.push(`损坏尾部已截断（另存 ${r.truncatedTail}）`);
    if (r.interruptedCalls > 0) parts.push(`${r.interruptedCalls} 个未完成调用已标记为中断`);
    if (r.recoveredTurns > 0) parts.push(`${r.recoveredTurns} 个未完成的轮次已标记为进程退出`);
    if (parts.length > 0) notes.push(`会话恢复时已修复：${parts.join("；")}`);
  }
  notes.push(...session.warnings);
  return notes;
}

/** /context 面板内容（与 CLI /context 同口径的分区报告） */
export function contextLines(session: RuntimeSession): string[] {
  const { report, overBudget } = session.describeContext();
  // ADR-0046 §5：history 段在下一级缩进列出对话历史细分（为 0 的项省略）
  const lines = report.sections.flatMap((s) => {
    const label = s.name === "subdirInstructions" ? "子目录说明".padEnd(7) : s.name.padEnd(12);
    const row = `  ${label} ${String(s.chars).padStart(7)} chars  ~${s.estimatedTokens} tok  ${s.source}${s.truncated === true ? "  [已截断]" : ""}`;
    const breakdown = s.breakdown;
    if (breakdown === undefined) return [row];
    const sub = (["user", "assistant", "tool", "summary"] as const)
      .map((key) => ({ key, ...breakdown[key] }))
      .filter((v) => v.chars > 0 || v.estimatedTokens > 0)
      .map(
        (v) =>
          `    ${v.key.padEnd(10)} ${String(v.chars).padStart(7)} chars  ~${v.estimatedTokens} tok`,
      );
    return [row, ...sub];
  });
  // ADR-0023：图片附件按固定 1600 tok/张计入总量，单列一行
  if (report.images !== undefined) {
    lines.push(
      `  ${"images".padEnd(12)} ${String(report.images.count).padStart(7)} 张  ~${report.images.estimatedTokens} tok`,
    );
  }
  if (report.unattributedTokens !== undefined && report.unattributedTokens > 0) {
    lines.push(
      `  ${"other".padEnd(12)} ${String(0).padStart(7)} chars  ~${report.unattributedTokens} tok`,
    );
  }
  return [
    "上下文组成：",
    ...lines,
    `  ${"─".repeat(40)}`,
    `  合计 ~${report.estimatedTokens} / ${report.budgetTokens} tok${overBudget ? "  [超预算]" : ""}`,
  ];
}
