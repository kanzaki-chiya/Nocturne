/**
 * 受管配方的一次性启用准备（ADR-0130 §3；ADR-0132 起覆盖两类配方）：
 * 发现本机 CLI，适配器型配方再确保受管适配器安装就绪，返回可保存的启动配置
 * （command/args/env）。原生配方不经适配器、无网络动作，直接以 CLI 本身做 agent。
 *
 * 行为差异全部来自配方表数据：cliBinaryName / cliNativePaths / cliExtraDirs /
 * cliExecutableEnv / prependCliDirToPath / passEnv / args——本文件不按配方名写分支。
 */
import type {
  ExternalAgentAdapterRecipe,
  ExternalAgentPreparer,
  ExternalAgentRecipe,
  Platform,
} from "@nocturne/core";

import {
  adapterEntryPath,
  ensureAdapterInstalled,
  type ManagedInstallOptions,
} from "./managed-install.js";

export interface PrepareManagedOptions extends ManagedInstallOptions {
  /** 后台 Node 可执行文件注入点（测试用）；缺省 process.execPath */
  nodeExecutable?: string | undefined;
  /** 环境变量读取注入点（测试用；PATH/APPDATA/LOCALAPPDATA/登录目录变量等） */
  env?: ((name: string) => string | undefined) | undefined;
}

export interface DiscoveredCli {
  /** 可执行文件（命中 npm shim 且旁有原生二进制时优先解析到原生） */
  executable: string;
  /** `<cli> --version` 的第一行输出（诊断用；不可得时为空串） */
  version: string;
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** 展开目录模板中的 ${VAR} 与开头 ~；未设置的环境变量展开为空串。 */
function expandDirTemplate(
  template: string,
  readEnv: (name: string) => string | undefined,
  home: string,
): string {
  const tilde =
    template === "~" ? home : template.startsWith("~/") ? home + template.slice(1) : template;
  return tilde.replaceAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    // Windows 环境变量名不区分大小写：注入的 readEnv 可能是精确查找，逐个尝试常见大小写
    const value = readEnv(name) ?? readEnv(name.toUpperCase()) ?? readEnv(name.toLowerCase());
    return value ?? "";
  });
}

/**
 * 按 PATH 与配方声明的安装位置发现 CLI。返回 undefined 表示本机未安装。
 * 候选验证用 `<candidate> --version`（只读、快速、不进模型）。
 *
 * 候选顺序：PATH（PATHEXT 序）→ 测试注入 extraDirs → 配方 cliExtraDirs →
 * 通用 ~/.local/bin 与 /usr/local/bin。同一路径按平台大小写规则去重。
 */
export async function discoverRecipeCli(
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

  // 3) 配方声明的官方安装目录 + 通用位置（${VAR}/~ 在发现时展开；
  //    模板展开的目录用 exists 检验，未安装的变量展开为空不会命中）
  const home = platform.homeDir();
  const extraDirs = (recipe.cliExtraDirs ?? []).map((template) =>
    expandDirTemplate(template, env, home),
  );
  const genericDirs = windows
    ? [platform.paths.join(home, ".local", "bin")]
    : [platform.paths.join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  for (const dir of [...extraDirs, ...genericDirs]) {
    const clean = dir.trim();
    if (clean === "") continue;
    for (const ext of extensions) {
      const candidate = platform.paths.join(clean, `${recipe.cliBinaryName}${windows ? ext : ""}`);
      if (await platform.fs.exists(candidate)) push(candidate);
    }
  }

  for (const candidate of candidates) {
    const executable = await resolveExecutable(platform, recipe, candidate);
    if (executable === undefined) continue;
    const version = await probeVersion(platform, executable);
    if (version !== undefined) return { executable, version };
  }
  return undefined;
}

/**
 * 把候选解析成真正可执行的目标：npm 全局 shim（claude.cmd / opencode.cmd）旁的
 * node_modules 里有配方声明的原生二进制时优先用它（不依赖 .cmd shim 布局与
 * COMSPEC 解释）；否则原样返回，由 spawnPipe 自行解释。
 * cliNativePaths 是 npm 前缀（shim 目录）内的相对路径；POSIX 布局同时尝试
 * lib/node_modules 变体（brew/npm 全局前缀的常见形状）。
 */
async function resolveExecutable(
  platform: Platform,
  recipe: ExternalAgentRecipe,
  candidate: string,
): Promise<string | undefined> {
  const windows = process.platform === "win32";
  const nativePaths = recipe.cliNativePaths ?? [];
  if (nativePaths.length === 0) return candidate;
  const shimDir = platform.paths.dirname(candidate);
  for (const relative of nativePaths) {
    const parts = relative.split("/");
    // POSIX npm 全局布局：shim 在 <prefix>/bin，包在 <prefix>/lib/node_modules——
    // 因此变体从 shim 目录的父级（prefix）拼 lib/，不是 shim 目录本身。
    const variants = [
      platform.paths.join(shimDir, ...parts) + (windows ? ".exe" : ""),
      ...(!windows ? [platform.paths.join(platform.paths.dirname(shimDir), "lib", ...parts)] : []),
    ];
    for (const native of variants) {
      if (await platform.fs.exists(native)) return native;
    }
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

/** PATH 的平台分隔符（prepared env 冻结给保存，与运行平台一致） */
const pathDelimiter = process.platform === "win32" ? ";" : ":";

/**
 * 适配器型配方：组装适配器进程的 env。CLI 定位用变量或 PATH 前置（二选一，
 * 由配方数据决定）；passEnv 里用户已设置的变量原样透传（登录目录重定向等）。
 */
function adapterEnv(
  platform: Platform,
  recipe: ExternalAgentAdapterRecipe,
  cli: DiscoveredCli,
  readEnv: (name: string) => string | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  if (recipe.cliExecutableEnv !== undefined) {
    env[recipe.cliExecutableEnv] = cli.executable;
  }
  if (recipe.prependCliDirToPath === true) {
    const dir = platform.paths.dirname(cli.executable);
    const hostPath = readEnv("PATH") ?? "";
    env.PATH = hostPath === "" ? dir : `${dir}${pathDelimiter}${hostPath}`;
  }
  // 用户自己重定向过登录/配置目录时透传，保持与终端里的 CLI 一致；
  // 未设置时不发明默认值（CLI 自身有默认位置）。
  for (const name of recipe.passEnv) {
    const value = readEnv(name);
    if (value !== undefined && value.length > 0) env[name] = value;
  }
  return env;
}

/**
 * ExternalAgentPreparer 实现：发现 CLI →（适配器型）安装适配器 → 组装启动配置。
 * 下载/校验/布局错误带 code（cli_not_found / adapter_install_failed /
 * adapter_download_failed / adapter_integrity_failed），Core 据此分阶段汇报。
 * 原生配方没有任何网络动作：usedNetwork 恒 false，adapterVersion 缺省。
 */
export function createManagedPreparer(
  platform: Platform,
  options?: PrepareManagedOptions,
): ExternalAgentPreparer {
  return {
    async prepare(recipe, input) {
      const readEnv = options?.env ?? ((name: string) => platform.env(name));
      const cli = await discoverRecipeCli(platform, recipe, { env: readEnv });
      if (cli === undefined) {
        fail(
          "cli_not_found",
          `未在本机发现 ${recipe.displayName} 命令行工具，请先安装：${recipe.installUrl}`,
        );
      }
      if (recipe.kind === "native") {
        // 原生配方：CLI 自带 ACP 子命令，直接用发现的 CLI 做 agent 进程
        return {
          command: cli.executable,
          args: [...recipe.args],
          usedNetwork: false,
        };
      }
      const installed = await ensureAdapterInstalled(
        platform,
        { nocturneHome: input.nocturneHome, recipe },
        options,
      );
      const node = options?.nodeExecutable ?? process.execPath;
      const entry = adapterEntryPath(platform, installed.dir, recipe);
      return {
        command: node,
        args: [entry],
        env: adapterEnv(platform, recipe, cli, readEnv),
        adapterVersion: recipe.adapterVersion,
        usedNetwork: installed.usedNetwork,
      };
    },
  };
}
