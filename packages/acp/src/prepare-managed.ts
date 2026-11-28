/**
 * 受管配方的一次性启用准备（ADR-0130 §3）：发现本机 Claude Code CLI，
 * 确保受管适配器安装就绪，返回可保存的启动配置（command/args/env）。
 *
 * 命令形态：node <安装目录>/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js
 * 其中 node 取保存时刻的后台 Node 绝对路径（桌面随包 node.exe；CLI 为运行它的 Node）。
 * 适配器只经 CLAUDE_CODE_EXECUTABLE 使用用户自己的 CLI，闭包不含原生运行时。
 */
import type { ExternalAgentPreparer, ExternalAgentRecipe, Platform } from "@nocturne/core";

import {
  adapterEntryPath,
  ensureAdapterInstalled,
  type ManagedInstallOptions,
} from "./managed-install.js";

export interface PrepareManagedOptions extends ManagedInstallOptions {
  /** 后台 Node 可执行文件注入点（测试用）；缺省 process.execPath */
  nodeExecutable?: string | undefined;
  /** 环境变量读取注入点（测试用；PATH/APPDATA/LOCALAPPDATA/CLAUDE_CONFIG_DIR） */
  env?: ((name: string) => string | undefined) | undefined;
}

export interface DiscoveredCli {
  /** 交给适配器的可执行文件（优先原生 claude.exe，其次可执行 shim） */
  executable: string;
  /** `claude --version` 的第一行输出（诊断用；不可得时为空串） */
  version: string;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/**
 * 按 PATH 与常见安装位置发现 Claude Code CLI。返回 undefined 表示本机未安装。
 * 候选验证用 `<candidate> --version`（只读、快速、不进模型）。
 */
export async function discoverClaudeCli(
  platform: Platform,
  recipe: ExternalAgentRecipe,
  options?: {
    extraDirs?: readonly string[] | undefined;
    env?: ((name: string) => string | undefined) | undefined;
  },
): Promise<DiscoveredCli | undefined> {
  const windows = process.platform === "win32";
  const env = options?.env ?? ((name: string) => platform.env(name));
  const candidates: string[] = [];
  const seen = new Set<string>();
  const push = (path: string): void => {
    const key = windows ? path.toLowerCase() : path;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(path);
    }
  };

  // 1) PATH 中的 shim/可执行文件（按 PATHEXT 顺序）
  const pathValue = env("PATH") ?? "";
  const extensions = windows
    ? (env("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((e) => e.trim())
        .filter(Boolean)
    : [""];
  for (const dir of pathValue.split(windows ? ";" : ":")) {
    const clean = dir.replace(/^"|"$/g, "").trim();
    if (clean === "") continue;
    for (const ext of extensions) {
      const candidate = platform.paths.join(clean, `${recipe.cliBinaryName}${windows ? ext : ""}`);
      if (await platform.fs.exists(candidate)) push(candidate);
    }
  }

  // 2) 注入的额外目录（测试夹具）
  for (const dir of options?.extraDirs ?? []) {
    for (const ext of extensions) {
      const candidate = platform.paths.join(dir, `${recipe.cliBinaryName}${windows ? ext : ""}`);
      if (await platform.fs.exists(candidate)) push(candidate);
    }
  }

  // 3) 常见安装位置：npm 全局包内的原生二进制、官方安装器位置
  const home = platform.homeDir();
  if (windows) {
    const roaming = env("APPDATA");
    if (roaming !== undefined) {
      push(
        platform.paths.join(
          roaming,
          "npm",
          "node_modules",
          "@anthropic-ai",
          "claude-code",
          "bin",
          "claude.exe",
        ),
      );
    }
    const localAppData = env("LOCALAPPDATA");
    if (localAppData !== undefined) {
      push(platform.paths.join(localAppData, "Programs", "claude", "claude.exe"));
    }
    push(platform.paths.join(home, ".local", "bin", "claude.exe"));
  } else {
    push(platform.paths.join(home, ".local", "bin", "claude"));
    push("/usr/local/bin/claude");
  }

  for (const candidate of candidates) {
    const executable = await resolveExecutable(platform, candidate);
    if (executable === undefined) continue;
    const version = await probeVersion(platform, executable);
    if (version !== undefined) return { executable, version };
  }
  return undefined;
}

/**
 * 把 PATH 候选解析成真正可执行的目标：
 * - npm 全局 shim（claude.cmd）旁的 node_modules 里有原生 claude.exe 时优先用它
 *   （.cmd 不经 shell 无法 spawn，而原生二进制不依赖 shim 布局）；
 * - 原生可执行文件（.exe / 无扩展名）直接用；
 * - 其余 shim 原样返回，由 spawnPipe 经 cmd 解释。
 */
async function resolveExecutable(
  platform: Platform,
  candidate: string,
): Promise<string | undefined> {
  const windows = process.platform === "win32";
  const lower = windows ? candidate.toLowerCase() : candidate;
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    // npm 全局布局：<shim 目录>/node_modules/@anthropic-ai/claude-code/bin/claude.exe
    const shimDir = platform.paths.dirname(candidate);
    const native = platform.paths.join(
      shimDir,
      "node_modules",
      "@anthropic-ai",
      "claude-code",
      "bin",
      "claude.exe",
    );
    if (await platform.fs.exists(native)) return native;
    return candidate;
  }
  return candidate;
}

/** 用 `--version` 验证候选确实能运行；返回首行版本输出，失败为 undefined。 */
async function probeVersion(platform: Platform, executable: string): Promise<string | undefined> {
  let proc: ReturnType<Platform["process"]["spawnPipe"]> | undefined;
  try {
    proc = platform.process.spawnPipe(executable, ["--version"], { envMode: "minimal" });
    const stdoutRaw = proc.stdoutRaw;
    // stdout 收集与退出等待并行：输出在进程退出后仍需 drain 完才能读全
    const output = (async () => {
      const chunks: string[] = [];
      for await (const chunk of stdoutRaw) chunks.push(new TextDecoder().decode(chunk));
      return chunks.join("");
    })();
    // --version 应当秒回；挂起的候选按不可用处理（5 秒上限）
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        reject(new Error("timeout"));
      }, 5_000);
    });
    try {
      const exit = await Promise.race([proc.wait(), timeout]);
      const text = await Promise.race([output, timeout]);
      if (exit.code !== 0) return undefined;
      const line = text.split(/\r?\n/)[0]?.trim() ?? "";
      return line.length > 0 ? line : "unknown";
    } catch {
      return undefined;
    } finally {
      await proc.kill().catch(() => undefined);
      proc.detachOutput();
    }
  } catch {
    return undefined;
  }
}

/**
 * ExternalAgentPreparer 实现：发现 CLI → 安装适配器 → 组装启动配置。
 * 下载/校验/布局错误带 code（cli_not_found / adapter_install_failed /
 * adapter_download_failed / adapter_integrity_failed），Core 据此分阶段汇报。
 */
export function createManagedPreparer(
  platform: Platform,
  options?: PrepareManagedOptions,
): ExternalAgentPreparer {
  return {
    async prepare(recipe, input) {
      const readEnv = options?.env ?? ((name: string) => platform.env(name));
      const cli = await discoverClaudeCli(platform, recipe, { env: readEnv });
      if (cli === undefined) {
        fail(
          "cli_not_found",
          `未在本机发现 ${recipe.displayName} 命令行工具，请先安装：${recipe.installUrl}`,
        );
      }
      const installed = await ensureAdapterInstalled(
        platform,
        { nocturneHome: input.nocturneHome, recipe },
        options,
      );
      const node = options?.nodeExecutable ?? process.execPath;
      const entry = adapterEntryPath(platform, installed.dir, recipe);
      const env: Record<string, string> = { [recipe.cliExecutableEnv]: cli.executable };
      // 用户自己重定向过 Claude 配置目录时透传，保持与终端里的 claude 一致；
      // 未设置时不发明默认值（CLI 自身默认 ~/.claude）。
      for (const name of recipe.passEnv) {
        const value = readEnv(name);
        if (value !== undefined && value.length > 0) env[name] = value;
      }
      return {
        command: node,
        args: [entry],
        env,
        adapterVersion: recipe.adapterVersion,
        usedNetwork: installed.usedNetwork,
      };
    },
  };
}
