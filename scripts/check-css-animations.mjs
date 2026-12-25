import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultSrcDir = resolve(scriptDir, "..", "apps", "desktop", "src");

/** 循环播放动画（infinite）关键帧只允许改这些可由合成器处理的属性。 */
export const ALLOWED_INFINITE_KEYFRAME_PROPERTIES = new Set([
  "transform",
  "translate",
  "scale",
  "rotate",
  "opacity",
  "filter",
]);

const ANIMATION_KEYWORDS = new Set([
  "none",
  "infinite",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
  "auto",
]);

function walkCssFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkCssFiles(full));
    } else if (entry.name.endsWith(".css")) {
      out.push(full);
    }
  }
  return out.sort();
}

/** 剥离注释并保留换行符，确保行号精确。 */
function stripCssCommentsPreservingLines(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** 按顶层逗号分割（忽略括号与引号内的逗号）。 */
function splitTopLevelCommas(value) {
  const parts = [];
  let start = 0;
  let depth = 0;
  let quote = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === "\\" && i + 1 < value.length) {
        i++;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/** 按空白切分顶层 token（括号调用如 var(...) / cubic-bezier(...) 保留为一个整体）。 */
function splitTopLevelTokens(value) {
  const tokens = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /\s/.test(value[i])) i++;
    if (i >= value.length) break;
    const start = i;
    let depth = 0;
    let quote = "";
    while (i < value.length) {
      const ch = value[i];
      if (quote) {
        if (ch === "\\" && i + 1 < value.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === "(") {
        depth++;
        i++;
        continue;
      }
      if (ch === ")") {
        if (depth > 0) depth--;
        i++;
        continue;
      }
      if (depth === 0 && /\s/.test(ch)) break;
      i++;
    }
    tokens.push(value.slice(start, i));
  }
  return tokens;
}

function unquoteName(token) {
  const stripped = token.replace(/!important$/i, "").trim();
  if (
    (stripped.startsWith('"') && stripped.endsWith('"')) ||
    (stripped.startsWith("'") && stripped.endsWith("'"))
  ) {
    return stripped.slice(1, -1);
  }
  return stripped;
}

function isTimeOrNumberOrFunc(token) {
  if (token.includes("(")) return true;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:m?s)?$/i.test(token)) return true;
  return false;
}

/** 从 animation 简写值里提取带 infinite 的关键帧名列表。 */
function extractInfiniteFromShorthand(value) {
  const names = [];
  for (const rawItem of splitTopLevelCommas(value)) {
    const cleaned = rawItem.replace(/!important/gi, "").trim();
    if (!cleaned) continue;
    const tokens = splitTopLevelTokens(cleaned);
    const hasInfinite = tokens.some((t) => t.toLowerCase() === "infinite");
    if (!hasInfinite) continue;
    for (const token of tokens) {
      const name = unquoteName(token);
      if (!name) continue;
      if (ANIMATION_KEYWORDS.has(name.toLowerCase())) continue;
      if (isTimeOrNumberOrFunc(name)) continue;
      names.push(name);
    }
  }
  return names;
}

/** 解析单个 CSS 文件，提取 @keyframes 声明以及使用 infinite 的动画名称。 */
function parseCssFile(text, relFile) {
  const keyframes = [];
  const infiniteUses = [];
  const len = text.length;

  function parseBlock(startIndex, mode, context) {
    let i = startIndex;
    let stmtStart = i;
    const blockAnimNames = [];
    const blockIterCounts = [];

    const flushDeclaration = (declText, declOffset) => {
      const trimmed = declText.trim();
      if (!trimmed) return;
      const colon = trimmed.indexOf(":");
      if (colon <= 0) return;
      const prop = trimmed.slice(0, colon).trim().toLowerCase();
      const val = trimmed.slice(colon + 1).trim();
      if (!prop || !val) return;
      const line = lineNumberAt(text, declOffset + declText.search(/\S/));

      if (mode === "keyframe-stop") {
        context.declarations.push({ property: prop, line });
        return;
      }

      if (prop === "animation" || prop === "-webkit-animation") {
        for (const name of extractInfiniteFromShorthand(val)) {
          infiniteUses.push({ name, file: relFile, line });
        }
      } else if (prop === "animation-name" || prop === "-webkit-animation-name") {
        for (const part of splitTopLevelCommas(val)) {
          const name = unquoteName(part);
          if (name && name.toLowerCase() !== "none") {
            blockAnimNames.push({ name, line });
          }
        }
      } else if (
        prop === "animation-iteration-count" ||
        prop === "-webkit-animation-iteration-count"
      ) {
        for (const part of splitTopLevelCommas(val)) {
          const count = part
            .replace(/!important/gi, "")
            .trim()
            .toLowerCase();
          if (count) blockIterCounts.push(count);
        }
      }
    };

    let quote = "";
    while (i < len) {
      const ch = text[i];
      if (quote) {
        if (ch === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (ch === ";") {
        flushDeclaration(text.slice(stmtStart, i), stmtStart);
        i++;
        stmtStart = i;
        continue;
      }
      if (ch === "{") {
        const prelude = text.slice(stmtStart, i).trim();
        const preludeOffset = stmtStart + Math.max(0, text.slice(stmtStart, i).search(/\S/));
        const kfMatch = /^@(?:-[a-z]+-)?keyframes\s+(.+)$/i.exec(prelude);
        if (kfMatch) {
          const name = unquoteName(kfMatch[1].trim());
          const kfEntry = {
            name,
            file: relFile,
            line: lineNumberAt(text, preludeOffset),
            declarations: [],
          };
          i = parseBlock(i + 1, "keyframes", kfEntry);
          keyframes.push(kfEntry);
        } else if (mode === "keyframes") {
          i = parseBlock(i + 1, "keyframe-stop", context);
        } else {
          i = parseBlock(i + 1, "rule", null);
        }
        stmtStart = i;
        continue;
      }
      if (ch === "}") {
        flushDeclaration(text.slice(stmtStart, i), stmtStart);
        i++;
        break;
      }
      i++;
    }

    if (blockAnimNames.length > 0 && blockIterCounts.length > 0) {
      for (let idx = 0; idx < blockAnimNames.length; idx++) {
        const count = blockIterCounts[idx % blockIterCounts.length];
        if (count === "infinite") {
          infiniteUses.push({
            name: blockAnimNames[idx].name,
            file: relFile,
            line: blockAnimNames[idx].line,
          });
        }
      }
    }

    return i;
  }

  parseBlock(0, "root", null);
  return { keyframes, infiniteUses };
}

/**
 * 检查 srcDir 下所有 .css 文件中循环播放（infinite）的动画关键帧，
 * 仅允许修改 transform / translate / scale / rotate / opacity / filter。
 */
export function checkCssAnimations({ srcDir = defaultSrcDir } = {}) {
  const files = walkCssFiles(srcDir);
  const keyframesByName = new Map();
  const infiniteUsesByName = new Map();

  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    const cleaned = stripCssCommentsPreservingLines(raw);
    const relFile = relative(srcDir, file).replace(/\\/g, "/");
    const { keyframes, infiniteUses } = parseCssFile(cleaned, relFile);

    for (const kf of keyframes) {
      const list = keyframesByName.get(kf.name) ?? [];
      list.push(kf);
      keyframesByName.set(kf.name, list);
    }
    for (const use of infiniteUses) {
      const list = infiniteUsesByName.get(use.name) ?? [];
      list.push(use);
      infiniteUsesByName.set(use.name, list);
    }
  }

  const violations = [];
  for (const [name, uses] of [...infiniteUsesByName.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const defs = keyframesByName.get(name) ?? [];
    for (const def of defs) {
      for (const decl of def.declarations) {
        if (!ALLOWED_INFINITE_KEYFRAME_PROPERTIES.has(decl.property)) {
          violations.push({
            file: def.file,
            line: decl.line,
            keyframe: name,
            property: decl.property,
            usedAt: uses.map((u) => `${u.file}:${u.line}`),
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    infiniteNames: [...infiniteUsesByName.keys()].sort(),
    violations,
  };
}

const isMain =
  process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isMain) {
  const res = checkCssAnimations();
  if (!res.ok) {
    for (const v of res.violations) {
      console.error(
        `apps/desktop/src/${v.file}:${v.line}: infinite animation @keyframes ${v.keyframe} mutates non-composited property "${v.property}" (used at ${v.usedAt.join(", ")})`,
      );
    }
    process.exit(1);
  }
}
