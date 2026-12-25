/**
 * 权限策略（permissions.md 第 5、6 节）。
 *
 * - `createRulePolicy`：Phase 3 完整实现——内置预设 + 分层规则（后写优先）
 *   + 不可信项目规则收紧 + Grant + autoApproveAsk（--yes）+ 命中解释。
 * - `createDefaultPolicy` / `createWorkspaceReadPolicy`：旧签名的兼容封装，
 *   语义分别等于 default 预设与"工作区内只读"固定策略。
 */
import type {
  AnnotatedRule,
  Grant,
  PermissionAction,
  PermissionPresetName,
  PermissionRule,
  PermissionSubject,
  RuleHit,
  RuleOrigin,
} from "../protocol/index.js";
import { matchGrant, matchPatternGrant } from "./grants.js";
import {
  escapesWorktree,
  findSiblingWorktree,
  SIBLING_WORKTREE_EDIT_DENY,
  SIBLING_WORKTREE_READ_NOTICE,
  WORKTREE_DENY,
} from "./worktree.js";
import {
  isCompositeShell,
  isOpaquePowerShellCommand,
  isPathKind,
  isShellSubjectEligibleForPatternGrant,
  findRiskySegment,
  matchPattern,
  normalizePathText,
  shellDialect,
  shellSegments,
} from "./pattern.js";
import { authorizationDataPatterns, presetRules, type PresetContext } from "./presets.js";
import { classifySmartShell } from "./smart-shell.js";
import { normalizeSite } from "../protocol/index.js";
import { isIdentityKind } from "./identity.js";
import { computeWhere } from "./where.js";
import type { EvaluateOptions, PermissionPolicy, SubjectEvaluation } from "./types.js";

export interface RulePolicyOptions {
  worktree?: { root: string; cwd: string } | undefined;
  /** 已解析为真实路径的工作区根目录 */
  workspaceRoot: string;
  /** 额外真实根随设置更新，主根仍用于解析相对路径和项目授权。 */
  additionalRoots?: () => readonly string[];
  resolveShellPath?: (target: string) => string;
  /** 路径比较是否大小写敏感（来自 platform 的文件系统信息） */
  caseSensitive: boolean;
  /** 内置预设名；缺省 "default" */
  preset?: PermissionPresetName | undefined;
  /** 预设构造上下文（落盘目录、授权数据路径）；缺省时不生成对应规则 */
  presetContext?: Omit<PresetContext, "workspaceRoot" | "caseSensitive"> | undefined;
  /** 完整替换预设规则（旧固定策略封装用）；与 preset 互斥 */
  baseRules?: PermissionRule[] | undefined;
  /** 可信规则序列（user < project < cli，已按层序排好） */
  rules?: readonly AnnotatedRule[] | undefined;
  /** 未信任项目配置中仅收紧方向的规则（与可信结果取更严格者，permissions.md 5.2） */
  untrustedRules?: readonly AnnotatedRule[] | undefined;
  /**
   * 内置硬拒绝路径集（provider-setup.md 第 4 节：凭据索引 credentials.json
   * 及其原子写临时文件）。lexical 匹配词法 target、resolved 匹配真实路径；
   * 任何规则、Grant、--yes、guarded 都不能放开。
   */
  protectedPaths?:
    | { lexical?: readonly string[] | undefined; resolved?: readonly string[] | undefined }
    | undefined;
  /** 生效 external-file 的绝对词法路径与真实路径，由 Runtime 解析后注入。 */
  externalCredentialPaths?:
    | { lexical?: readonly string[] | undefined; resolved?: readonly string[] | undefined }
    | undefined;
  /** Grant 集合：每次判定时实时读取（传数组、store 或 getter，不传快照） */
  grants?:
    | {
        session?:
          readonly Grant[] | { list(): readonly Grant[] } | (() => readonly Grant[]) | undefined;
        project?:
          readonly Grant[] | { list(): readonly Grant[] } | (() => readonly Grant[]) | undefined;
      }
    | undefined;
  /**
   * 命令行允许（permissions.md 5.3）：最终判定为 ask 的调用提升为 allow。
   * 不覆盖 deny，不绕过校验与工具边界。
   */
  autoApproveAsk?: boolean | undefined;
}

interface SubjectVerdict {
  action: PermissionAction;
  hit: RuleHit;
  /** 补充说明（组合命令降级、命令行提升等） */
  note?: string | undefined;
  userOnly?: boolean | undefined;
  errorCode?: string | undefined;
}

/** 助理在这一轮里允许过同一主体（ADR-0147） */
const TURN_GRANT: SubjectVerdict = {
  action: "allow",
  hit: { origin: "grant", description: "本轮已允许" },
};

const STRICTNESS: Record<PermissionAction, number> = { deny: 2, ask: 1, allow: 0 };

/**
 * 凭据后端命令模式（provider-setup.md 第 4 节第 3 条）：shell 命令调用系统凭据后端时
 * 至少 ask——即便宽规则/Grant 已 allow。
 * - macOS：security …-generic-password（-i 交互模式同命令族）
 * - Linux：secret-tool（store/lookup/clear 都经它）
 * - Windows：ProtectedData（DPAPI 的 .NET 入口类名）
 */
const CREDENTIAL_BACKEND_PATTERNS = [
  /\bsecurity\b[^\n]*-generic-password\b/i,
  /\bsecret-tool\b/i,
  /\bProtectedData\b/i,
];

function isCredentialBackendCommand(command: string): boolean {
  return CREDENTIAL_BACKEND_PATTERNS.some((re) => re.test(command));
}

const CREDENTIAL_FRAGMENT_DELIMITER = /[\s"'`,()[\]{};|&<>=]/;
const VARIABLE_REF_PATTERN = /\$(?:[A-Za-z_0-9{(?])|%[A-Za-z_][^%\s]*%/;
const SHORT_83_SEGMENT_PATTERN = /^[^~]+~\d+(?:\.[^.]*)?$/;
const DIRECTORY_CHANGE_PATTERN =
  /(?:^|[\s;&|({`"'=])(?:cd|chdir|pushd|Set-Location|sl|Push-Location)(?=$|[\s;&|)}`"']|\.\.)/i;

function escapeRegExpText(s: string): string {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isAbsoluteFragment(fragment: string): boolean {
  return (
    fragment.startsWith("/") || fragment.startsWith("\\\\") || /^[a-zA-Z]:[\\/]/.test(fragment)
  );
}

/** Windows 下将 `/c/…`、`/mnt/c/…`、`/cygdrive/c/…` 转为 `c:/…` 以便与规则 2 比对。 */
function normalizePosixDrivePrefix(fragment: string): string {
  return fragment.replace(/^\/(?:(?:mnt|cygdrive)\/)?([a-zA-Z])\//i, "$1:/");
}

/**
 * 从命令文本中定位每一处凭据文件名并向两侧扩展到分隔符，得到路径片段。
 * 保留嵌入在路径内的 `${…}` / `$(…)` 插值不被内部括号打断。
 */
function extractCredentialFragments(
  command: string,
  fileNames: readonly string[],
  caseSensitive: boolean,
): string[] {
  const haystack = caseSensitive ? command : command.toLowerCase();
  const fragments: string[] = [];
  for (const name of fileNames) {
    let pos = 0;
    while (pos < haystack.length) {
      const idx = haystack.indexOf(name, pos);
      if (idx === -1) break;
      pos = idx + name.length;
      const prev = idx > 0 ? (command[idx - 1] ?? "") : "";
      const next = idx + name.length < command.length ? (command[idx + name.length] ?? "") : "";
      const validPrev =
        idx === 0 ||
        CREDENTIAL_FRAGMENT_DELIMITER.test(prev) ||
        prev === "/" ||
        prev === "\\" ||
        prev === ":";
      const validNext = idx + name.length === command.length || !/[A-Za-z0-9_]/.test(next);
      if (!validPrev || !validNext) continue;

      let left = idx;
      while (left > 0) {
        const ch = command[left - 1] ?? "";
        if (ch === "}" || ch === ")") {
          const open = ch === "}" ? "{" : "(";
          let depth = 1;
          let j = left - 2;
          while (j >= 0 && depth > 0) {
            if (command[j] === ch) depth++;
            else if (command[j] === open) depth--;
            j--;
          }
          if (depth === 0 && j >= 0 && command[j] === "$") {
            left = j;
            continue;
          }
        }
        if (CREDENTIAL_FRAGMENT_DELIMITER.test(ch)) break;
        left--;
      }

      let right = idx + name.length;
      while (right < command.length && !CREDENTIAL_FRAGMENT_DELIMITER.test(command[right] ?? "")) {
        right++;
      }

      fragments.push(command.slice(left, right));
    }
  }
  return fragments;
}

/** 判定单个凭据路径片段是否命中真实凭据路径，或位置无法静态确定（规则 2、3）。 */
function isSensitiveCredentialFragment(
  fragment: string,
  command: string,
  shellCwd: string | undefined,
  realCredentialPaths: ReadonlySet<string>,
  dirNamePatterns: readonly RegExp[],
  caseSensitive: boolean,
): boolean {
  if (VARIABLE_REF_PATTERN.test(fragment) || fragment.startsWith("~")) return true;

  if (isAbsoluteFragment(fragment)) {
    const candidate = caseSensitive ? fragment : normalizePosixDrivePrefix(fragment);
    if (realCredentialPaths.has(normalizePathText(candidate, caseSensitive))) return true;
    return fragment.split(/[\\/]/).some((seg) => SHORT_83_SEGMENT_PATTERN.test(seg));
  }

  // 相对路径、驱动器相对路径或裸文件名：任一不确定条件命中即至少 ask
  if (shellCwd === undefined || /^[a-zA-Z]:(?![\\/])/.test(fragment)) return true;
  if (
    VARIABLE_REF_PATTERN.test(command) ||
    DIRECTORY_CHANGE_PATTERN.test(command) ||
    dirNamePatterns.some((re) => re.test(command))
  ) {
    return true;
  }
  return realCredentialPaths.has(normalizePathText(`${shellCwd}/${fragment}`, caseSensitive));
}

function describeHit(origin: RuleOrigin, index: number | undefined, presetName: string): string {
  switch (origin) {
    case "preset":
      return `预设 ${presetName} 第 ${index ?? "?"} 条`;
    case "user":
      return `用户配置第 ${index ?? "?"} 条`;
    case "project":
      return `项目配置第 ${index ?? "?"} 条`;
    case "project-untrusted":
      return `项目配置第 ${index ?? "?"} 条（不可信，仅收紧）`;
    case "cli":
      return `命令行规则第 ${index ?? "?"} 条`;
    case "grant":
      return "Grant";
    case "default":
      return "默认询问（无规则匹配）";
  }
}

function withLabel(description: string, rule: PermissionRule | undefined): string {
  return rule?.label !== undefined ? `${description}（${rule.label}）` : description;
}

function subjectDesc(s: PermissionSubject): string {
  // 命令、URL、MCP 工具名没有路径可解析，原样展示 target
  if (!isPathKind(s.kind)) return `${s.kind} ${s.target}`;
  return s.resolved === undefined
    ? `${s.kind} ${s.target}（无法解析路径）`
    : `${s.kind} ${s.resolved}（${s.where ?? "unknown"}）`;
}

export function createRulePolicy(options: RulePolicyOptions): PermissionPolicy {
  const { workspaceRoot, caseSensitive, autoApproveAsk = false } = options;
  const extraRoots = options.worktree ? undefined : options.additionalRoots;
  const roots = () => (extraRoots ? [workspaceRoot, ...extraRoots()] : workspaceRoot);
  const presetName = options.preset ?? "default";
  const presetRulesList =
    options.baseRules ??
    presetRules(presetName, {
      workspaceRoot,
      caseSensitive,
      sessionsDir: options.presetContext?.sessionsDir,
      sessionId: options.presetContext?.sessionId,
      nocturneHome: options.presetContext?.nocturneHome,
      skillRoots: options.presetContext?.skillRoots,
      skillFiles: options.presetContext?.skillFiles,
      projectPageFiles: options.presetContext?.projectPageFiles,
    });
  const preset = presetRulesList.map((rule, i) => ({
    rule,
    origin: "preset" as const,
    index: i + 1,
  }));

  // 可信规则序列：预设 < 用户 < 可信项目 < 命令行；同层内后写优先
  const trusted: { rule: PermissionRule; origin: RuleOrigin; index: number | undefined }[] = [
    ...preset,
    ...numberByOrigin(options.rules ?? []),
  ];
  const untrusted = numberByOrigin(options.untrustedRules ?? []);
  const nonProjectRules = trusted.filter(({ origin }) => origin !== "project");
  const pageProjectRules = [...trusted, ...untrusted].filter(
    ({ origin, rule }) =>
      (origin === "project" || origin === "project-untrusted") && rule.action !== "allow",
  );
  const grantsOpt = options.grants;
  function resolveGrants(
    source: readonly Grant[] | { list(): readonly Grant[] } | (() => readonly Grant[]) | undefined,
  ): readonly Grant[] {
    if (source === undefined) return [];
    if (typeof source === "function") return source();
    if (typeof source === "object" && "list" in source) return source.list();
    return source;
  }

  // 内置硬拒绝路径集（词法 + 真实路径两组，规范化后比对）
  const protectedLexical = new Set(
    (options.protectedPaths?.lexical ?? []).map((p) => normalizePathText(p, caseSensitive)),
  );
  const protectedResolved = new Set(
    (options.protectedPaths?.resolved ?? []).map((p) => normalizePathText(p, caseSensitive)),
  );
  const externalPaths = new Set(
    [
      ...(options.externalCredentialPaths?.lexical ?? []),
      ...(options.externalCredentialPaths?.resolved ?? []),
    ].map((p) => normalizePathText(p, caseSensitive)),
  );
  const isExternalCredential = (s: PermissionSubject): boolean =>
    isPathKind(s.kind) &&
    [s.target, s.resolved].some(
      (p) => p !== undefined && externalPaths.has(normalizePathText(p, caseSensitive)),
    );
  // 按路径判断可能读取凭据的命令（permissions.md 第 6 节第 5 条）：命中后端命令、真实凭据路径或位置无法静态确定的片段时至少 ask。
  const realCredentialPaths = new Set<string>([
    ...protectedLexical,
    ...protectedResolved,
    ...externalPaths,
  ]);
  const credentialDirNames = new Set<string>();
  for (const p of realCredentialPaths) {
    const parent = p.split("/").at(-2);
    if (parent !== undefined && parent !== "" && !/^[a-zA-Z]:$/.test(parent)) {
      credentialDirNames.add(parent);
    }
  }
  const dirNamePatterns = [...credentialDirNames].map(
    (dir) =>
      new RegExp(
        `(?:^|[\\s"'\`,()[\\]{};|&<>=\\\\/:\\r\\n])${escapeRegExpText(dir)}(?:$|[\\s"'\`,()[\\]{};|&<>=\\\\/:\\r\\n])`,
        caseSensitive ? "" : "i",
      ),
  );
  const credentialFileNames = [
    ...new Set([
      "credentials.json",
      ...[...protectedLexical, ...externalPaths]
        .map((p) => p.split("/").at(-1) ?? "")
        .filter((n) => n !== ""),
    ]),
  ];
  const assistantFiles = new Set<string>();
  if (options.presetContext?.nocturneHome)
    assistantFiles.add(
      normalizePathText(options.presetContext.nocturneHome + "/assistants.json", caseSensitive),
    );
  const isAssistantCommand = (s: PermissionSubject) =>
    assistantFiles.size > 0 &&
    extractCredentialFragments(s.target, ["assistants.json"], caseSensitive).some((fragment) =>
      isSensitiveCredentialFragment(
        fragment,
        s.target,
        s.shellCwd,
        assistantFiles,
        dirNamePatterns,
        caseSensitive,
      ),
    );
  const isCredentialCommand = (s: PermissionSubject): boolean => {
    if (isCredentialBackendCommand(s.target)) return true;
    return extractCredentialFragments(s.target, credentialFileNames, caseSensitive).some(
      (fragment) =>
        isSensitiveCredentialFragment(
          fragment,
          s.target,
          s.shellCwd,
          realCredentialPaths,
          dirNamePatterns,
          caseSensitive,
        ),
    );
  };
  const isProtected = (s: PermissionSubject): boolean => {
    if (!isPathKind(s.kind)) return false;
    const lex = normalizePathText(s.target, caseSensitive);
    if ([...protectedLexical].some((p) => lex === p || lex.startsWith(`${p}.tmp-`))) return true;
    if (s.resolved !== undefined) {
      const real = normalizePathText(s.resolved, caseSensitive);
      if ([...protectedResolved].some((p) => real === p || real.startsWith(`${p}.tmp-`))) {
        return true;
      }
    }
    return false;
  };

  function numberByOrigin(rules: readonly AnnotatedRule[]) {
    const counters = new Map<RuleOrigin, number>();
    return rules.map(({ rule, origin }) => {
      const index = (counters.get(origin) ?? 0) + 1;
      counters.set(origin, index);
      return { rule, origin, index };
    });
  }

  function lastMatch(
    list: readonly { rule: PermissionRule; origin: RuleOrigin; index: number | undefined }[],
    s: PermissionSubject,
  ): RuleHit | undefined {
    if (!extraRoots || !isPathKind(s.kind)) return matchRoot(workspaceRoot);
    const dirs = [workspaceRoot, ...extraRoots()];
    let hit: RuleHit | undefined;
    for (const root of dirs) {
      const candidate = matchRoot(root);
      if (!candidate) continue;
      if (candidate.rule?.action === "deny") return candidate;
      // 预设的兜底命中不能盖过另一根上的显式规则。
      if (
        !hit ||
        (hit.origin === "preset" && candidate.origin !== "preset") ||
        ((hit.origin === "preset") === (candidate.origin === "preset") &&
          candidate.rule?.action === "ask")
      )
        hit = candidate;
    }
    return hit;

    function matchRoot(root: string): RuleHit | undefined {
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i];
        if (entry === undefined) continue;
        const { rule, origin, index } = entry;
        if (rule.kind !== undefined && rule.kind !== "*" && rule.kind !== s.kind) continue;
        if (rule.where !== undefined && rule.where !== s.where) continue;
        // 主根内的普通文件不因上层目录也加入范围而命中祖先的 .nocturne。
        // 主根自身的嵌套保护、绝对路径和用户规则仍逐一匹配。
        if (
          root !== workspaceRoot &&
          origin === "preset" &&
          rule.pattern === "**/.nocturne/**" &&
          computeWhere(workspaceRoot, [root], caseSensitive) === "workspace" &&
          computeWhere(s.target, workspaceRoot, caseSensitive) === "workspace" &&
          s.resolved &&
          computeWhere(s.resolved, workspaceRoot, caseSensitive) === "workspace"
        )
          continue;
        const matches =
          origin === "preset" && "exactResolvedPath" in rule && rule.exactResolvedPath === true
            ? s.resolved !== undefined &&
              normalizePathText(s.resolved, caseSensitive) === rule.pattern
            : matchPattern(rule.pattern, s, root, caseSensitive, root !== workspaceRoot);
        if (!matches) continue;
        return {
          origin,
          index,
          rule,
          description: withLabel(describeHit(origin, index, presetName), rule),
        };
      }
      return undefined;
    }
  }

  function decideSubject(
    s: PermissionSubject,
    evalOptions: EvaluateOptions | undefined,
  ): SubjectVerdict {
    const appCaller =
      evalOptions?.caller !== undefined && evalOptions.caller !== "model"
        ? evalOptions.caller
        : undefined;
    if (appCaller?.kind === "app") {
      if (s.kind !== "mcp") {
        return {
          action: "deny",
          errorCode: "app_tool_not_allowed",
          hit: { origin: "default", description: "页面调用仅允许同服务器只读 MCP 工具" },
        };
      }
      const slash = s.target.indexOf("/");
      const targetServer = slash > 0 ? s.target.slice(0, slash) : "";
      if (appCaller.serverId === "" || targetServer !== appCaller.serverId) {
        return {
          action: "deny",
          errorCode: "app_tool_not_allowed",
          hit: {
            origin: "default",
            description: `页面调用禁止跨服务器调用工具（来源：${appCaller.serverId || "未知"}，目标：${targetServer || s.target}）`,
          },
        };
      }
      if (s.readOnly !== true) {
        return {
          action: "deny",
          errorCode: "app_tool_not_allowed",
          hit: {
            origin: "default",
            description: "页面调用仅允许只读工具（readOnlyHint: true）",
          },
        };
      }
      const trustedHit = lastMatch(trusted, s);
      let action: PermissionAction = trustedHit?.rule?.action ?? "ask";
      let hit: RuleHit =
        trustedHit ??
        ({
          origin: "default",
          description: describeHit("default", undefined, presetName),
        } satisfies RuleHit);
      const untrustedHit = lastMatch(untrusted, s);
      const untrustedAction = untrustedHit?.rule?.action;
      if (
        untrustedHit !== undefined &&
        untrustedAction !== undefined &&
        STRICTNESS[untrustedAction] > STRICTNESS[action]
      ) {
        action = untrustedAction;
        hit = untrustedHit;
      }
      if (action === "deny") {
        return { action: "deny", hit };
      }
      return {
        action: "allow",
        hit,
        ...(action === "ask" ? { note: "页面只读调用放行（服务器声明 readOnlyHint）" } : {}),
      };
    }

    const skipApprovals = evalOptions?.skipApprovals;
    // ADR-0136 §5：代答边界先于规则、Grant 与 --yes，不能由既有授权绕过。
    if (s.kind === "session") {
      const action = s.target.slice(0, s.target.indexOf(":"));
      const denial =
        (action === "answer" || action === "approve") && s.ownDispatch !== true
          ? "只能代答由本会话发起的目标会话（转发确认按父会话归属）"
          : s.replyClass === "persistent"
            ? "会话代答不能写入持久授权"
            : s.replyClass === "allow" && presetName !== "bypass"
              ? "只有 bypass 会话可以代为批准权限"
              : s.elevated === true && presetName === "read-only"
                ? "read-only 会话不能操作更高权限的会话"
                : undefined;
      if (denial !== undefined) {
        return {
          action: "deny",
          errorCode: "permission_denied",
          hit: { origin: "default", description: denial },
        };
      }
    }
    if (s.kind === "site" && (!s.target || s.target === "*")) {
      return { action: "deny", hit: { origin: "default", description: "没有网站主机名" } };
    }
    if (isIdentityKind(s.kind)) {
      const userHit = lastMatch(
        trusted.filter((entry) => entry.origin === "user" && entry.rule.kind === s.kind),
        s,
      );
      let action: PermissionAction = userHit?.rule?.action ?? "ask";
      let hit: RuleHit = userHit ?? {
        origin: "default",
        description: describeHit("default", undefined, presetName),
      };
      for (const entry of [...trusted, ...untrusted]) {
        if (
          entry.origin === "user" ||
          entry.origin === "preset" ||
          entry.rule.action === "allow" ||
          lastMatch([entry], s) === undefined
        )
          continue;
        if (STRICTNESS[entry.rule.action] > STRICTNESS[action]) {
          action = entry.rule.action;
          hit = {
            origin: entry.origin,
            rule: entry.rule,
            description: describeHit(entry.origin, undefined, presetName),
          };
        }
      }
      if (s.appUnresolved === true && action !== "deny") action = "ask";
      const grantable = action === "ask" && s.appUnresolved !== true && skipApprovals !== true;
      if (grantable && matchGrant(evalOptions?.turnGrants ?? [], s, caseSensitive))
        return TURN_GRANT;
      const grant = grantable
        ? matchGrant(resolveGrants(grantsOpt?.session), s, caseSensitive)
        : undefined;
      if (grant !== undefined) {
        return {
          action: "allow",
          hit: {
            origin: "grant",
            grant: { scope: "session", createdAt: grant.createdAt },
            description: `Grant（本会话）：${s.kind} ${grant.target}`,
          },
        };
      }
      return { action, hit, userOnly: action === "ask" };
    }
    if (
      options.worktree &&
      escapesWorktree(s, options.worktree.root, options.worktree.cwd, caseSensitive)
    )
      return {
        action: "deny",
        hit: { origin: "default", description: WORKTREE_DENY(options.worktree.root) },
      };
    // 内置硬拒绝（provider-setup.md 第 4 节）：凭据索引等文件在任何
    // 规则/Grant/--yes/guarded/Hook 下都不可读写——词法与真实路径都查
    const externalCredential = isExternalCredential(s);
    if (isProtected(s) || externalCredential) {
      return {
        action: "deny",
        hit: {
          origin: "default",
          description: `${externalCredential ? "外部服务商凭据文件" : "Nocturne 凭据文件"}（内置硬拒绝：任何规则与授权都不能放开）`,
        },
      };
    }
    const sibling = findSiblingWorktree(s, evalOptions?.session?.worktrees, caseSensitive);
    if (sibling !== undefined && s.kind === "edit") {
      return {
        action: "deny",
        errorCode: "other_worktree",
        hit: {
          origin: "default",
          description: SIBLING_WORKTREE_EDIT_DENY(sibling.other, sibling.current),
        },
      };
    }

    const pageCall = s.kind === "page";
    const trustedHit = lastMatch(pageCall ? nonProjectRules : trusted, s);
    let action: PermissionAction = trustedHit?.rule?.action ?? "ask";
    let hit: RuleHit =
      trustedHit ??
      ({
        origin: "default",
        description: describeHit("default", undefined, presetName),
      } satisfies RuleHit);
    let note: string | undefined;

    if (
      s.kind === "mcp" &&
      s.builtinAccess === "read" &&
      (hit.origin === "preset" || hit.origin === "default")
    )
      action = "allow";

    // bypass 仍保护 Runtime 的授权数据；显式 deny 不受影响。
    const protectedEdit =
      presetName === "bypass" && s.kind === "edit" ? lastMatch(preset, s) : undefined;
    if (action === "allow" && protectedEdit?.rule?.action === "ask") {
      action = "ask";
      hit = protectedEdit;
    }

    // smart 预设（ADR-0057）：预设级的 ask 才走白名单 / 直接交人 / 送审三路；
    // 用户、项目、CLI 的显式规则命中时（hit.origin 不是 preset）原样生效
    let smartAllowed = false;
    let smartDirect = false;
    if (presetName === "smart" && action === "ask" && hit.origin === "preset") {
      if (s.kind === "shell") {
        const route = classifySmartShell(s.target, shellDialect(s.shell), {
          workspaceRoot: roots(),
          resolvePath: options.resolveShellPath,
          caseSensitive,
          cwd: extraRoots ? (s.shellCwd ?? evalOptions?.session?.cwd) : evalOptions?.session?.cwd,
          approvedEdits: evalOptions?.session?.approvedEdits,
        });
        if (route.kind === "allow") {
          action = "allow";
          hit = { origin: "preset", description: route.description };
          smartAllowed = true;
        } else if (route.kind === "user") {
          hit = { origin: "preset", description: `预设 smart 直接交人：${route.reason}` };
          smartDirect = true;
        } else {
          note = route.note;
          // 污染原因同样作为命中规则交给审查器
          if (route.note !== undefined) {
            hit = { origin: "preset", description: `预设 smart ${route.note}` };
          }
          const risky = findRiskySegment(
            s.target,
            shellDialect(s.shell),
            s.shellRisk,
            s.shellRiskByDialect,
          );
          if (risky !== undefined) {
            hit = { origin: "preset", description: "预设 smart 高风险命令" };
            note = [note, `高风险命令「${risky}」按 ${s.shell ?? "sh"} 语法判定`]
              .filter(Boolean)
              .join("；");
          }
        }
      } else if (s.kind === "mcp" && s.readOnly === true) {
        action = "allow";
        hit = {
          origin: "preset",
          description: "预设 smart 只读 MCP 工具（服务器声明 readOnlyHint）",
        };
      }
    }

    // 页面规则在所有项目层只收紧（ADR-0111）。
    const untrustedHit = lastMatch(pageCall ? pageProjectRules : untrusted, s);
    const untrustedAction = untrustedHit?.rule?.action;
    if (
      untrustedHit !== undefined &&
      untrustedAction !== undefined &&
      STRICTNESS[untrustedAction] > STRICTNESS[action]
    ) {
      action = untrustedAction;
      hit = untrustedHit;
    }

    // 组合命令（permissions.md 5.3）：窄模式的 allow 降级为 ask（deny 不受影响，grant 精确匹配不受影响）。
    // 全放行规则（pattern 为 "*"，如 guarded）降级没有意义，改为逐段求值：
    // 任一段命中 ask/deny（高风险命令、用户 deny 等）就取最严格者。
    // ADR-0022：分段方言由主体携带的 shell 种类决定（PowerShell 另切脚本块）
    const dialect = shellDialect(s.kind === "shell" ? s.shell : undefined);
    if (
      s.kind === "shell" &&
      action === "allow" &&
      !smartAllowed &&
      isCompositeShell(s.target, dialect)
    ) {
      if (hit.rule?.pattern === "*") {
        for (const segment of shellSegments(s.target, dialect)) {
          const seg = { ...s, target: segment };
          const segTrusted = lastMatch(trusted, seg);
          let segAction: PermissionAction = segTrusted?.rule?.action ?? "ask";
          let segHit = segTrusted;
          const segUntrusted = lastMatch(untrusted, seg);
          const segUntrustedAction = segUntrusted?.rule?.action;
          if (
            segUntrustedAction !== undefined &&
            STRICTNESS[segUntrustedAction] > STRICTNESS[segAction]
          ) {
            segAction = segUntrustedAction;
            segHit = segUntrusted;
          }
          if (STRICTNESS[segAction] > STRICTNESS[action]) {
            action = segAction;
            if (segHit !== undefined) hit = segHit;
            note = `组合命令中的「${segment}」需逐段放行`;
          }
        }
      } else {
        action = "ask";
        note = "命令包含控制符/重定向，模式匹配的 allow 降级为需确认";
      }
    }

    // 高风险元数据（ADR-0022 第 6 节）：表由生效 ShellDescriptor 经主体
    // 透传，通配符表达不了的 PowerShell/cmd 语义（参数前缀缩写、标志共存、
    // 大小写不敏感）在此按元数据匹配；只把预设级宽规则的 allow 降级为 ask，
    // 用户/项目/CLI 显式规则照旧覆盖
    if (
      s.kind === "shell" &&
      action === "allow" &&
      hit.origin === "preset" &&
      presetName !== "bypass"
    ) {
      // 含嵌套 shell 调用（pwsh -c "…"、cmd /c "…"）的命令体，按内层方言再查
      const risky = findRiskySegment(s.target, dialect, s.shellRisk, s.shellRiskByDialect);
      if (risky !== undefined) {
        action = "ask";
        hit = { origin: "preset", description: `预设 ${presetName} 高风险命令` };
        note = [note, `高风险命令「${risky}」按 ${s.shell ?? "sh"} 语法判定`]
          .filter(Boolean)
          .join("；");
      }
    }

    // 凭据相关命令至少 ask（provider-setup.md 第 4 节）：shell allow 命中
    // 凭据路径/后端命令时降级；Grant/--yes 仍可在 ask 层批准
    if (s.kind === "shell" && action === "allow" && isCredentialCommand(s)) {
      action = "ask";
      note = [note, "可能读取 Nocturne 凭据"].filter(Boolean).join("；");
    }

    // 不透明 PowerShell -EncodedCommand 至少 ask（ADR-0022 第 6 节）：
    // 编码负载无法做内容审查，含嵌套调用同样降级
    if (
      s.kind === "shell" &&
      action === "allow" &&
      presetName !== "bypass" &&
      isOpaquePowerShellCommand(s.target)
    ) {
      action = "ask";
      note = [note, "包含 PowerShell -EncodedCommand（内容不透明）"].filter(Boolean).join("；");
    }

    if (s.kind === "memory" && action !== "deny")
      return {
        action: "ask",
        userOnly: true,
        hit: { origin: "default", description: "定时任务修改记忆" },
      };
    if (
      s.kind === "mcp" &&
      s.builtinAccess &&
      action !== "deny" &&
      (s.builtinAccess === "write" || action === "ask")
    ) {
      return {
        action: "ask",
        userOnly: true,
        hit: s.builtinAccess === "write" ? { origin: "default", description: "允许一次" } : hit,
      };
    }
    // 提权只能由用户当次确认。旧 Grant、显式 allow、--yes 和 Hook 不能代批；
    // 显式 deny 仍优先。bypass 不会自然产生 elevated，伪造的事实也保守确认。
    const elevatedSession = s.kind === "session" && s.elevated === true;
    if (elevatedSession && action !== "deny") {
      return {
        action: "ask",
        userOnly: true,
        hit: { origin: "default", description: "操作更高权限会话，只由用户确认" },
      };
    }

    const assistantFile = s.kind === "shell" && isAssistantCommand(s);
    if (assistantFile && action === "allow") action = "ask";
    const presetHit = lastMatch(preset, s);
    const userOnly =
      assistantFile ||
      smartDirect ||
      (s.kind === "shell" && isCredentialCommand(s)) ||
      presetHit?.rule?.userOnly === true ||
      untrustedHit?.rule?.action === "ask" ||
      (hit.rule?.action === "ask" && hit.origin !== "preset" && hit.origin !== "default");

    if (action === "ask" && skipApprovals !== true) {
      const permissions = evalOptions?.assistantPermissions;
      if (
        s.kind === "session" &&
        presetName !== "read-only" &&
        ((permissions?.start && s.target.startsWith("start:")) ||
          (permissions?.send && s.target.startsWith("send:")))
      )
        return { action: "allow", hit: { origin: "grant", description: "始终允许" } };
      if (matchGrant(evalOptions?.turnGrants ?? [], s, caseSensitive)) return TURN_GRANT;
      const sessionGrants = resolveGrants(grantsOpt?.session);
      const projectGrants = s.kind === "session" ? [] : resolveGrants(grantsOpt?.project);
      const sessionHit =
        grantsOpt?.session !== undefined ? matchGrant(sessionGrants, s, caseSensitive) : undefined;
      const projectHit =
        sessionHit === undefined ? matchGrant(projectGrants, s, caseSensitive) : undefined;
      const grant = sessionHit ?? projectHit;
      if (grant !== undefined) {
        return {
          action: "allow",
          hit: {
            origin: "grant",
            grant: {
              scope: sessionHit !== undefined ? "session" : "project",
              createdAt: grant.createdAt,
            },
            description: `Grant（${sessionHit !== undefined ? "本会话" : "本项目"}）：${s.kind} ${grant.target}`,
          },
        };
      }
      if (
        !userOnly &&
        isShellSubjectEligibleForPatternGrant(s) &&
        grantsOpt?.project !== undefined
      ) {
        const patternHit = matchPatternGrant(projectGrants, s);
        if (patternHit !== undefined) {
          return {
            action: "allow",
            hit: {
              origin: "grant",
              grant: {
                scope: "project",
                createdAt: patternHit.createdAt,
                match: "pattern",
                pattern: patternHit.target,
              },
              description: `Grant（本项目）：shell ${patternHit.target}`,
            },
          };
        }
      }
      if (autoApproveAsk && !pageCall) {
        return {
          action: "allow",
          hit,
          note: [note, "命令行参数自动批准"].filter(Boolean).join("；"),
        };
      }
    }
    return { action, hit, note, userOnly };
  }

  const authData =
    options.presetContext?.nocturneHome === undefined
      ? []
      : authorizationDataPatterns(options.presetContext.nocturneHome, caseSensitive);
  return {
    sensitiveForModel(subjects) {
      return subjects.some(
        (subject) =>
          isProtected(subject) ||
          isExternalCredential(subject) ||
          (subject.kind === "shell" &&
            (isCredentialCommand(subject) || isAssistantCommand(subject))) ||
          (isPathKind(subject.kind) &&
            authData.some((pattern) =>
              matchPattern(pattern, subject, workspaceRoot, caseSensitive),
            )),
      );
    },
    evaluate(subjects, options?: EvaluateOptions): SubjectEvaluation {
      const evaluated = subjects.map((s) => ({
        ...s,
        target: s.kind === "site" ? (normalizeSite(s.target) ?? "") : s.target,
        where:
          s.resolved !== undefined ? computeWhere(s.resolved, roots(), caseSensitive) : s.where,
      }));

      // 多主体合并：任一 deny → deny；否则任一 ask → ask；否则 allow（5.3）
      const verdicts = evaluated.map((s) => decideSubject(s, options));
      let action: PermissionAction = "allow";
      let decisive: SubjectVerdict | undefined;
      for (const v of verdicts) {
        if (v.action === "deny") {
          action = "deny";
          decisive = v;
        } else if (v.action === "ask" && action === "allow") {
          action = "ask";
          decisive ??= v;
        }
      }
      decisive ??= verdicts.at(-1);

      // 空主体集：模型调用声明不触碰任何资源时直接放行；页面调用必须带同服务器 MCP 主体
      if (verdicts.length === 0) {
        if (options?.caller !== undefined && options.caller !== "model") {
          return {
            subjects: evaluated,
            decision: {
              action: "deny",
              source: "rule",
              reason: "拒绝——页面调用缺少同服务器只读 MCP 主体",
              errorCode: "app_tool_not_allowed",
            },
          };
        }
        return {
          subjects: evaluated,
          decision: { action: "allow", source: "rule", reason: "允许——工具声明不触碰任何资源" },
        };
      }

      const descriptions = evaluated.map(subjectDesc).join("；");
      const hitDesc = decisive?.hit.description ?? describeHit("default", undefined, presetName);
      const errorCode = decisive?.errorCode;
      const mixedDenial =
        errorCode === "other_worktree" &&
        verdicts.some((v) => v.action === "deny" && v.errorCode !== "other_worktree");
      const note = decisive?.note;
      const reason =
        action === "allow"
          ? `允许（命中：${hitDesc}）${note !== undefined ? `；${note}` : ""}`
          : action === "ask"
            ? `需确认——${descriptions}（命中：${hitDesc}）${note !== undefined ? `；${note}` : ""}`
            : `拒绝——${descriptions}（命中：${hitDesc}）${note !== undefined ? `；${note}` : ""}`;

      const resultNotices = [
        ...new Set(
          evaluated.flatMap((subject) => {
            if (subject.kind !== "read" || subject.switchesWorktree === true) return [];
            const sibling = findSiblingWorktree(
              subject,
              options?.session?.worktrees,
              caseSensitive,
            );
            return sibling === undefined
              ? []
              : [SIBLING_WORKTREE_READ_NOTICE(sibling.other, sibling.current)];
          }),
        ),
      ];
      return {
        subjects: evaluated,
        ...(resultNotices.length > 0 ? { resultNotice: resultNotices.join("\n") } : {}),
        userOnly: verdicts.some((v) => v.action === "ask" && v.userOnly),
        reviewSubjects: evaluated.flatMap((s, i) =>
          verdicts[i]?.action === "ask"
            ? [
                {
                  kind: s.kind,
                  target: s.resolved ?? s.target,
                  where: s.where,
                  rule: verdicts[i].hit,
                },
              ]
            : [],
        ),
        decision: {
          action,
          // Grant / autoApproveAsk 产生的 allow 仍属规则层的最终判定；用户应答的
          // source="user" 由 gate 在 ask 流程中给出
          source: decisive?.hit.origin === "grant" && action === "allow" ? "grant" : "rule",
          reason,
          matchedRule: decisive?.hit,
          ...(errorCode !== undefined && !mixedDenial ? { errorCode } : {}),
        },
      };
    },
  };
}

// ── 兼容封装（旧签名） ─────────────────────────────────────

export interface WorkspaceReadPolicyOptions {
  workspaceRoot: string;
  caseSensitive: boolean;
}

/** Phase 1 固定策略：工作区内读取 allow，其余 deny（permissions.md 第 6 节前的过渡策略） */
export function createWorkspaceReadPolicy(options: WorkspaceReadPolicyOptions): PermissionPolicy {
  return createRulePolicy({
    workspaceRoot: options.workspaceRoot,
    caseSensitive: options.caseSensitive,
    baseRules: [
      { kind: "*", pattern: "**", action: "deny", label: "仅允许工作区内读取" },
      { kind: "read", pattern: "**", where: "workspace", action: "allow" },
    ],
  });
}

export interface DefaultPolicyOptions extends WorkspaceReadPolicyOptions {
  /**
   * 命令行允许（permissions.md 第 7 节）：最终判定为 ask 的调用提升为 allow。
   * 只作用于 ask；不覆盖任何 deny，也不绕过输入校验、主体解析与工具边界。
   */
  autoApproveAsk?: boolean | undefined;
}

/** Phase 2 的 default 预设：工作区内读取 allow，其余 ask（permissions.md 第 6 节） */
export function createDefaultPolicy(options: DefaultPolicyOptions): PermissionPolicy {
  return createRulePolicy({
    workspaceRoot: options.workspaceRoot,
    caseSensitive: options.caseSensitive,
    preset: "default",
    autoApproveAsk: options.autoApproveAsk,
  });
}
