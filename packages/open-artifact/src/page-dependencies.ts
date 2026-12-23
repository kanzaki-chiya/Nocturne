import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { tokenizer, TokenType } from "@csstools/css-tokenizer";
import { initSync, parse as parseModule } from "es-module-lexer";
import { defaultTreeAdapter as html, parse as parseHtml } from "parse5";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_REPORTED_ITEMS = 20;
const EXTERNAL_URL = /^(?:https?:|\/\/)/i;
const FILE_TYPES = new Set([".html", ".htm", ".css", ".js", ".mjs"]);
const MEDIA_TAGS = new Set(["img", "source", "video", "audio", "track"]);
const RESOURCE_RELS = new Set(["stylesheet", "preload", "modulepreload", "icon", "manifest"]);
const IMPORT_MAP_BASE = "https://artifact.invalid/";
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW | constants.O_NONBLOCK);

type AddAddress = (address: string | undefined) => void;
type ImportTable = Map<string, string | null>;

interface ImportMap {
  imports: ImportTable;
  scopes: Map<string, ImportTable>;
}

function fileUrl(file: string): string {
  return IMPORT_MAP_BASE + file.split("/").map(encodeURIComponent).join("/");
}

function resolveUrl(value: string, base: string): string | undefined {
  return URL.canParse(value, base) ? new URL(value, base).href : undefined;
}

function urlSpecifier(value: string): boolean {
  return /^(?:\.{1,2}\/|\/|[a-z][a-z0-9+.-]*:)/i.test(value);
}

function importTable(value: unknown, base: string, add: AddAddress): ImportTable {
  const table: ImportTable = new Map();
  if (!value || typeof value !== "object" || Array.isArray(value)) return table;
  for (const [key, address] of Object.entries(value)) {
    if (typeof address === "string") add(address);
    const specifier = urlSpecifier(key) ? resolveUrl(key, base) : key;
    if (!specifier) continue;
    if (address === null) table.set(specifier, null);
    if (typeof address !== "string" || !urlSpecifier(address)) continue;
    const target = EXTERNAL_URL.test(address) ? address : resolveUrl(address, base);
    if (target) table.set(specifier, target);
  }
  return table;
}

function readImportMap(source: string, base: string, map: ImportMap, add: AddAddress): void {
  let value: { imports?: unknown; scopes?: unknown } | null;
  try {
    value = JSON.parse(source) as typeof value;
  } catch {
    return;
  }
  for (const [key, address] of importTable(value?.imports, base, add)) {
    if (!map.imports.has(key)) map.imports.set(key, address);
  }
  if (!value?.scopes || typeof value.scopes !== "object" || Array.isArray(value.scopes)) return;
  for (const [key, entries] of Object.entries(value.scopes)) {
    const scope = resolveUrl(key, base);
    if (!scope) continue;
    const table = map.scopes.get(scope) ?? new Map<string, string | null>();
    for (const [specifier, address] of importTable(entries, base, add)) {
      if (!table.has(specifier)) table.set(specifier, address);
    }
    map.scopes.set(scope, table);
  }
}

function lookupImport(specifier: string, table: ImportTable): string | null | undefined {
  if (table.has(specifier)) return table.get(specifier);
  let slash = specifier.lastIndexOf("/");
  while (slash >= 0) {
    const target = table.get(specifier.slice(0, slash + 1));
    if (target === null) return null;
    if (target?.endsWith("/")) {
      const protocol = target.startsWith("//") ? "https:" : "";
      const resolved = resolveUrl(specifier.slice(slash + 1), protocol + target);
      return resolved?.startsWith(protocol + target) ? resolved.slice(protocol.length) : null;
    }
    slash = slash > 0 ? specifier.lastIndexOf("/", slash - 1) : -1;
  }
  return undefined;
}

function mappedImport(specifier: string, referrer: string, map: ImportMap): string | undefined {
  const key = urlSpecifier(specifier) ? resolveUrl(specifier, referrer) : specifier;
  if (key === undefined) return undefined;
  const scopes = [...map.scopes]
    .filter(([scope]) => scope === referrer || (scope.endsWith("/") && referrer.startsWith(scope)))
    .sort(([a], [b]) => b.length - a.length);
  for (const [, table] of scopes) {
    const address = lookupImport(key, table);
    if (address !== undefined) return address ?? undefined;
  }
  return lookupImport(key, map.imports) ?? undefined;
}

function scanModule(source: string, referrer: string, maps: ImportMap[], add: AddAddress): void {
  initSync();
  let imports;
  try {
    [imports] = parseModule(source);
  } catch {
    return;
  }
  for (const { n } of imports) {
    if (n === undefined) continue;
    add(n);
    for (const map of maps) {
      const mapped = mappedImport(n, referrer, map);
      if (mapped && !mapped.startsWith(IMPORT_MAP_BASE)) add(mapped);
    }
  }
}

function scanCss(css: string, add: AddAddress): void {
  const stream = tokenizer({ css });
  let expectingString = false;
  while (!stream.endOfFile()) {
    const token = stream.nextToken();
    if (token[0] === TokenType.Comment || token[0] === TokenType.Whitespace) continue;
    if (token[0] === TokenType.URL) add(token[4].value);
    if (token[0] === TokenType.String && expectingString) add(token[4].value);
    expectingString =
      (token[0] === TokenType.AtKeyword && token[4].value.toLowerCase() === "import") ||
      (token[0] === TokenType.Function && token[4].value.toLowerCase() === "url");
  }
}

function scanSrcset(input: string, add: AddAddress): void {
  // A URL can contain commas (notably data URLs). The URL ends at whitespace or a trailing comma.
  const candidates = /[^\t\n\f\r ,][^\t\n\f\r ]*/g;
  for (let candidate = candidates.exec(input); candidate; candidate = candidates.exec(input)) {
    const url = candidate[0];
    add(url.replace(/,+$/, ""));
    if (!url.endsWith(",")) {
      const comma = input.indexOf(",", candidates.lastIndex);
      candidates.lastIndex = comma === -1 ? input.length : comma + 1;
    }
  }
}

function scanHtml(source: string, base: string, add: AddAddress): ImportMap {
  const pending = [...html.getChildNodes(parseHtml(source))].reverse();
  const map: ImportMap = { imports: new Map(), scopes: new Map() };
  const modules: string[] = [];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (!html.isElementNode(node)) continue;
    const tag = html.getTagName(node);
    const attrs = new Map(html.getAttrList(node).map(({ name, value }) => [name, value]));
    const style = attrs.get("style");
    if (style) scanCss(style, add);
    if (MEDIA_TAGS.has(tag)) {
      add(attrs.get("src"));
      add(attrs.get("poster"));
      scanSrcset(attrs.get("srcset") ?? "", add);
    }
    if (
      tag === "link" &&
      attrs
        .get("rel")
        ?.toLowerCase()
        .split(/\s+/)
        .some((rel) => RESOURCE_RELS.has(rel))
    ) {
      add(attrs.get("href"));
    }
    const children = html.getChildNodes(node);
    if (tag === "script" || tag === "style") {
      const text = children
        .filter((child) => html.isTextNode(child))
        .map((child) => html.getTextNodeContent(child))
        .join("");
      if (tag === "style") scanCss(text, add);
      else {
        add(attrs.get("src"));
        const type = attrs.get("type")?.trim().toLowerCase();
        if (!attrs.has("src") && type === "importmap") readImportMap(text, base, map, add);
        if (!attrs.has("src") && type === "module") modules.push(text);
      }
    } else {
      for (const child of children.toReversed()) pending.push(child);
    }
  }
  for (const module of modules) scanModule(module, base, [map], add);
  return map;
}

/** 读普通文件；是链接、超过 limit 或读取中途变化时返回 undefined。path 必须是真实路径 */
export async function readSource(path: string, limit: number): Promise<Buffer | undefined> {
  const file = await open(path, READ_FLAGS);
  try {
    const stat = await file.stat();
    const current = await lstat(path);
    if (
      !current.isFile() ||
      !stat.isFile() ||
      stat.dev !== current.dev ||
      stat.ino !== current.ino ||
      stat.size > limit ||
      (await realpath(path)) !== path
    ) {
      return undefined;
    }
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) return undefined;
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await file.close();
  }
}

export function reportValue(value: string, limit: number): string {
  const quoted = JSON.stringify(value);
  return quoted.length > limit ? `${quoted.slice(0, limit - 2)}…"` : quoted;
}

/** 单个 HTML 引用的外部资源和旁边的文件（ADR-0151：方案只带走它自己这一个文件） */
export function htmlReferences(source: string): { external: string[]; local: string[] } {
  const external = new Set<string>();
  const local = new Set<string>();
  scanHtml(source, IMPORT_MAP_BASE, (raw) => {
    const address = raw?.trim();
    if (!address) return;
    if (EXTERNAL_URL.test(address)) external.add(address);
    // 裸模块名、片段和 data: 一类自带内容的地址不是文件
    else if (!/^(?:#|[a-z][a-z0-9+.-]*:|@|[\w-]+$)/i.test(address)) local.add(address);
  });
  return { external: [...external], local: [...local] };
}

export async function pageDependencyNotice(root: string, signal: AbortSignal): Promise<string> {
  const aborted = () => signal.aborted;
  if (!isAbsolute(root) || aborted()) return "";
  try {
    if (!(await lstat(root)).isDirectory()) return "";
    root = await realpath(root);
  } catch {
    return "";
  }

  const found: string[] = [];
  const skipped: string[] = [];
  let totalFound = 0;
  let totalSkipped = 0;
  let remaining = MAX_TOTAL_BYTES;
  const maps: ImportMap[] = [];
  const scripts: { file: string; source: string }[] = [];

  function skip(file: string, reason: string): void {
    totalSkipped++;
    if (skipped.length < MAX_REPORTED_ITEMS)
      skipped.push(`- ${reportValue(file, 180)} (${reason})`);
  }

  function collect(file: string, scan: (add: AddAddress) => void): void {
    const addresses = new Set<string>();
    scan((raw) => {
      const address = raw?.trim();
      if (!address || !EXTERNAL_URL.test(address) || addresses.has(address)) return;
      addresses.add(address);
      totalFound++;
      if (found.length < MAX_REPORTED_ITEMS) {
        found.push(`- ${reportValue(file, 180)}: ${reportValue(address, 320)}`);
      }
    });
  }

  async function walk(dir: string, relative: string): Promise<void> {
    if (aborted()) return;
    let entries;
    try {
      if ((await realpath(dir)) !== dir) return;
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      if (relative) skip(relative, "could not read directory");
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, "en"));
    for (const entry of entries) {
      if (aborted()) return;
      if (/^[._]|token|oauth|credential|auth/i.test(entry.name)) continue;
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !/^(?:db|history)$/i.test(entry.name)) await walk(path, file);
      const ext = extname(entry.name).toLowerCase();
      if (!entry.isFile() || !FILE_TYPES.has(ext)) continue;
      let source: string;
      try {
        if ((await realpath(path)) !== path) continue;
        const stat = await lstat(path);
        if (!stat.isFile()) continue;
        const overLimit =
          stat.size > MAX_FILE_BYTES ? "per-file" : stat.size > remaining ? "total" : undefined;
        if (overLimit) {
          skip(file, `over the ${overLimit} byte limit`);
          continue;
        }
        remaining -= stat.size;
        const bytes = await readSource(path, stat.size);
        if (!bytes) {
          skip(file, "file changed during scan");
          continue;
        }
        source = bytes.toString("utf8");
      } catch {
        skip(file, "could not read file");
        continue;
      }
      if (ext === ".js" || ext === ".mjs") {
        scripts.push({ file, source });
      } else {
        collect(file, (add) => {
          if (ext === ".css") scanCss(source, add);
          else {
            const map = scanHtml(source, fileUrl(file), add);
            if (map.imports.size || map.scopes.size) maps.push(map);
          }
        });
      }
    }
  }

  await walk(root, "");
  for (const { file, source } of scripts) {
    if (aborted()) return "";
    collect(file, (add) => {
      scanModule(source, fileUrl(file), maps, add);
    });
  }
  if (aborted() || (totalFound === 0 && totalSkipped === 0)) return "";

  const lines = [];
  if (totalFound > 0) {
    lines.push(
      "External dependencies in this Page artifact may be blocked by the site's default same-origin policy.",
      "Download these dependencies beside index.html, update the references to use relative paths, and retain the original license notices in third-party files.",
      ...found,
    );
    if (totalFound > found.length)
      lines.push(`Showing ${found.length} of ${totalFound} external dependencies.`);
  }
  if (totalSkipped > 0) {
    lines.push("Page dependency check skipped the following paths:", ...skipped);
    if (totalSkipped > skipped.length)
      lines.push(`Showing ${skipped.length} of ${totalSkipped} skipped paths.`);
  }
  return `\n\n${lines.join("\n")}`;
}
