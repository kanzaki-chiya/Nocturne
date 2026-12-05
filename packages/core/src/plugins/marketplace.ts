import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { writeJsonAtomic } from "../config/files.js";
import type { Platform } from "../platform/index.js";
import type {
  MarketplaceOverview,
  MarketplacePluginOverview,
  PluginOverview,
} from "../protocol/index.js";
import {
  buildDiscoveredPlugin,
  hasUsablePluginCapabilities,
  isPlainObject,
  nonEmptyString,
  readLocalPluginManifest,
} from "./discovery.js";
import { computePluginFingerprint } from "./fingerprint.js";
import { describePlugins, uninstallPlugin } from "./index.js";
import { copyPluginTree, installLocalPluginFiles } from "./install.js";
import {
  checkGitSource,
  currentCommit,
  fetchPluginTree,
  githubSlug,
  hasGit,
  type MarketDownloadOptions,
} from "./marketplace-download.js";
import {
  combineMarketplaceManifest,
  readMarketManifest,
  resolveMarketPath,
  safeMarketName,
  type Manifest,
  type MarketEntry,
} from "./marketplace-manifest.js";
import { createPluginStore } from "./store.js";
import type { MarketplaceCommit, PluginDiscoveryOptions } from "./types.js";

type Catalog = Awaited<ReturnType<typeof readMarketManifest>>;
export function createMarketplaceService(
  platform: Platform,
  options: PluginDiscoveryOptions,
  download: MarketDownloadOptions = {},
  onDeactivate?: () => Promise<number>,
) {
  const parent = path.join(options.nocturneHome, "plugins");
  const dir = path.join(parent, "marketplaces");
  const index = path.join(parent, "marketplaces.json");
  const clock = download.now ?? Date.now;
  // file:// 只从用户直接指定的本地目录/仓库使用；远端市场条目不能读取本机仓库。
  const transport = (catalogSource: string, entry: Manifest) => ({
    ...download,
    localGit:
      download.localGit === true ||
      ((path.isAbsolute(catalogSource) || catalogSource.startsWith("file://")) &&
        typeof entry.url === "string" &&
        entry.url.startsWith("file://")),
  });
  const pending = new Map<string, Promise<unknown>>();
  async function queue<T>(key: string, fn: () => Promise<T>) {
    const run = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
    pending.set(key, run);
    try {
      return await run;
    } finally {
      if (pending.get(key) === run) pending.delete(key);
    }
  }
  // Direct Core callers also share a commit queue; RPC supplies its configuration queue.
  const commitWith =
    (host?: MarketplaceCommit): MarketplaceCommit =>
    (write) =>
      queue("commit", () => (host ? host(write) : write()));
  async function listMarketplaces(): Promise<MarketplaceOverview[]> {
    if (!(await platform.fs.exists(index))) return [];
    const raw: unknown = JSON.parse(await readFile(index, "utf8"));
    if (
      !isPlainObject(raw) ||
      raw.version !== 1 ||
      !Array.isArray(raw.marketplaces) ||
      !raw.marketplaces.every(
        (m) =>
          isPlainObject(m) &&
          safeMarketName(m.name) &&
          typeof m.source === "string" &&
          typeof m.commit === "string" &&
          typeof m.refreshedAt === "number",
      )
    )
      throw new Error("市场索引无效");
    return raw.marketplaces as MarketplaceOverview[];
  }
  const save = (marketplaces: MarketplaceOverview[]) =>
    writeJsonAtomic(
      platform.fs,
      platform.paths,
      index,
      { version: 1, marketplaces },
      { dirMode: 0o700 },
    );
  async function get(name: string) {
    const m = (await listMarketplaces()).find((v) => v.name === name);
    if (!m) throw new Error("未找到市场");
    return m;
  }
  async function sync(
    source: string,
    expected: string | undefined,
    commitWrite: MarketplaceCommit,
  ) {
    await mkdir(parent, { recursive: true });
    const staging = await mkdtemp(path.join(parent, ".market-"));
    const tree = path.join(staging, "tree");
    const backup = path.join(staging, "backup");
    try {
      let commit: string;
      if (path.isAbsolute(source) && (await stat(source)).isDirectory()) {
        const real = await platform.resolveReal(source);
        if (platform.paths.isWithin(real, await platform.resolveReal(staging)))
          throw new Error("市场副本不能位于来源目录内");
        await copyPluginTree(platform, real, tree);
        commit = await currentCommit(real).catch(async () =>
          (await computePluginFingerprint(platform.fs, platform.paths, tree)).slice(7),
        );
      } else {
        const slug = githubSlug(source);
        const fetched = await fetchPluginTree(
          slug ? { source: "github", repo: slug } : { source: "url", url: source },
          path.join(staging, "fetch"),
          transport(source, { url: source }),
        );
        commit = fetched.commit;
        await copyPluginTree(platform, fetched.root, tree);
      }
      const cat = await readMarketManifest(tree);
      if (expected !== undefined && expected !== cat.name)
        throw new Error("市场名称已存在或已更改");
      const revisions: Record<string, { commit: string; version?: string | undefined }> = {};
      if (expected) {
        const installed = (await createPluginStore(platform, options.nocturneHome).readState())
          .entries;
        for (const item of cat.entries) {
          if (!installed.get(`nocturne:${item.name}@${cat.name}`)?.installation) continue;
          const src = sourceOf(item, cat);
          if (!src.git) continue;
          const fetched = await fetchPluginTree(
            src.git,
            path.join(staging, "check-" + randomUUID()),
            transport(source, src.git),
          );
          const clean = path.join(staging, "manifest-" + randomUUID());
          await copyPluginTree(platform, fetched.root, clean);
          const lookup = await readLocalPluginManifest(platform, clean, item.name);
          revisions[item.name] = {
            commit: fetched.commit,
            version: nonEmptyString(lookup?.manifest?.version) ?? nonEmptyString(item.version),
          };
        }
      }
      const record = { name: cat.name, source, commit, refreshedAt: clock(), revisions };
      return await commitWrite(async () => {
        const all = await listMarketplaces();
        if (!expected && all.some((m) => m.name === cat.name))
          throw new Error("市场名称已存在或已更改");
        const dest = path.join(dir, cat.name);
        await mkdir(dir, { recursive: true });
        if (expected) await rename(dest, backup);
        try {
          await rename(tree, dest);
          try {
            await save([...all.filter((m) => m.name !== cat.name), record]);
          } catch (e) {
            await rename(dest, tree);
            throw e;
          }
        } catch (e) {
          if (expected) await rename(backup, dest);
          throw e;
        }
        return record;
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
  async function refresh(name: string, commitWrite: MarketplaceCommit) {
    return sync((await get(name)).source, name, commitWrite);
  }
  function sourceOf(entry: MarketEntry, cat: Catalog) {
    if (cat.format === "claude" && typeof entry.source === "string")
      return { relative: entry.source };
    if (isPlainObject(entry.source)) {
      if (
        cat.format === "codex" &&
        entry.source.source === "local" &&
        typeof entry.source.path === "string" &&
        entry.source.path.startsWith("./")
      )
        return { relative: entry.source.path };
      if (cat.format === "claude") return { git: entry.source };
    }
    throw new Error("不支持此插件来源");
  }
  async function resolveManifest(
    root: string,
    entry: MarketEntry,
    cat: Catalog,
    lookup: Awaited<ReturnType<typeof readLocalPluginManifest>>,
  ) {
    if (lookup && !lookup.manifest) throw new Error("插件清单无效");
    let manifest = lookup?.manifest;
    if (cat.format === "claude" && (!lookup || lookup.manifestKind === "claude")) {
      if (
        isPlainObject(entry.hooks) &&
        manifest?.hooks !== undefined &&
        !isPlainObject(manifest.hooks)
      ) {
        const hooks: Manifest = {};
        for (const item of Array.isArray(manifest.hooks) ? manifest.hooks : [manifest.hooks]) {
          const map: unknown =
            typeof item === "string"
              ? (
                  JSON.parse(
                    await readFile(await resolveMarketPath(root, item), "utf8"),
                  ) as Manifest
                ).hooks
              : item;
          if (!isPlainObject(map)) throw new Error("hooks 清单无效");
          Object.assign(hooks, map);
        }
        manifest = { ...manifest, hooks };
      }
      return combineMarketplaceManifest(entry, manifest);
    }
    return manifest && manifest.version === undefined && nonEmptyString(entry.version)
      ? { ...manifest, version: entry.version }
      : manifest;
  }
  async function localInfo(
    m: MarketplaceOverview,
    cat: Catalog,
    entry: MarketEntry,
    gitAvailable: boolean,
  ) {
    const src = sourceOf(entry, cat);
    if (src.git) {
      checkGitSource(src.git, gitAvailable, transport(m.source, src.git));
      return { commit: nonEmptyString(src.git.sha), version: nonEmptyString(entry.version) };
    }
    const root = await resolveMarketPath(path.join(dir, m.name), src.relative, cat.pluginRoot);
    const lookup = await readLocalPluginManifest(platform, root, entry.name);
    const manifest = await resolveManifest(root, entry, cat, lookup);
    const preview = manifest
      ? await buildDiscoveredPlugin(platform, {
          host: "nocturne",
          name: entry.name,
          manifestKind: lookup?.manifestKind ?? "claude",
          marketplace: m.name,
          version: nonEmptyString(manifest.version) ?? "local",
          rawRoot: root,
          nocturneHome: options.nocturneHome,
          nodePath: options.nodePath ?? process.execPath,
          manifest,
          manifestWarnings: lookup?.warnings ?? [],
        })
      : undefined;
    return {
      root,
      commit: m.commit,
      preview: preview?.overview,
      installable: !!preview && hasUsablePluginCapabilities(preview),
      sourcePath: src.relative,
      version: nonEmptyString(lookup?.manifest?.version) ?? nonEmptyString(entry.version),
    };
  }
  async function rows(m: MarketplaceOverview): Promise<MarketplacePluginOverview[]> {
    const cat = await readMarketManifest(path.join(dir, m.name));
    const available = download.gitAvailable ?? (await hasGit());
    const stored = (await createPluginStore(platform, options.nocturneHome).readState()).entries;
    return Promise.all(
      cat.entries.map(async (entry) => {
        const meta = stored.get(`nocturne:${entry.name}@${m.name}`)?.installation;
        const base = {
          marketplace: m.name,
          name: entry.name,
          displayName: nonEmptyString(entry.displayName),
          description: nonEmptyString(entry.description),
          category: nonEmptyString(entry.category),
          installed: !!meta,
        };
        try {
          const info = await localInfo(m, cat, entry, available);
          let version = info.version;
          let commit = info.commit;
          const revision = m.revisions?.[entry.name];
          if (meta && !info.root) {
            version = revision?.version ?? (revision ? info.version : meta.version);
            commit = revision?.commit ?? meta.commit;
          }
          const diff =
            meta &&
            (version !== undefined
              ? version !== meta.version
              : commit !== undefined && commit !== meta.commit);
          return {
            ...base,
            version,
            ...(info.preview
              ? {
                  mcpServers: info.preview.mcpServers,
                  displayName: info.preview.displayName ?? base.displayName,
                  description: info.preview.description ?? base.description,
                  icon: info.preview.icon,
                }
              : {}),
            sourcePath: info.sourcePath,
            installable: info.installable !== false,
            ...(info.installable === false ? { reason: "不含可用的插件组件" } : {}),
            ...(diff ? { updateAvailable: version ?? commit?.slice(0, 12) } : {}),
          };
        } catch (e) {
          return {
            ...base,
            installable: false,
            reason: e instanceof Error ? e.message : "来源不可用",
          };
        }
      }),
    );
  }
  async function install(
    marketplace: string,
    name: string,
    update: boolean,
    commitWrite: MarketplaceCommit,
  ): Promise<PluginOverview> {
    const m = await get(marketplace);
    const cat = await readMarketManifest(path.join(dir, m.name));
    const entry = cat.entries.find((p) => p.name === name);
    if (!entry) throw new Error("未找到插件");
    const store = createPluginStore(platform, options.nocturneHome);
    const id = `nocturne:${name}@${m.name}`;
    const old = (await store.readState()).entries.get(id);
    if (!!old?.installation !== update) throw new Error(update ? "插件未安装" : "插件已安装");
    const tmp = await mkdtemp(path.join(tmpdir(), "nocturne-market-"));
    try {
      const src = sourceOf(entry, cat);
      const fetched = src.git
        ? await fetchPluginTree(src.git, path.join(tmp, "git"), transport(m.source, src.git))
        : {
            root: await resolveMarketPath(path.join(dir, m.name), src.relative, cat.pluginRoot),
            commit: m.commit,
          };
      const staged = path.join(tmp, "plugin");
      await copyPluginTree(platform, fetched.root, staged);
      const lookup = await readLocalPluginManifest(platform, staged, name);
      const manifest = await resolveManifest(staged, entry, cat, lookup);
      if (manifest && manifest !== lookup?.manifest) {
        const file = path.join(
          staged,
          `.${lookup?.manifestKind ?? "claude"}-plugin`,
          "plugin.json",
        );
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, JSON.stringify(manifest));
      }
      const installed = await installLocalPluginFiles(
        platform,
        {
          ...options,
          path: staged,
          commit: (write) =>
            commitWrite(async () => {
              if (!!(await store.readState()).entries.get(id)?.installation !== update)
                throw new Error(update ? "插件未安装" : "插件已安装");
              return write();
            }),
          market: {
            name: m.name,
            pluginName: name,
            commit: fetched.commit,
            record: async () =>
              store.restoreEntry(id, {
                ...((await store.readState()).entries.get(id) ?? { enabled: false }),
                installation: {
                  commit: fetched.commit,
                  catalogCommit: m.commit,
                  version: nonEmptyString(manifest?.version),
                },
              }),
          },
        },
        () => describePlugins(platform, options),
      );
      return installed;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
  return {
    listMarketplaces,
    withPluginMutation<T>(id: string, host: MarketplaceCommit | undefined, fn: () => Promise<T>) {
      const market = /^nocturne:[^@]+@([^@]+)$/.exec(id)?.[1];
      return market && market !== "local" && market !== "builtin"
        ? queue(`market:${market}`, () => commitWith(host)(fn))
        : host
          ? host(fn)
          : fn();
    },
    async installedUpdates() {
      const updates = new Map<string, string>();
      for (const m of await listMarketplaces()) {
        for (const item of await rows(m))
          if (item.updateAvailable)
            updates.set(`nocturne:${item.name}@${m.name}`, item.updateAvailable);
      }
      return updates;
    },
    addMarketplace: ({ source }: { source: string }, host?: MarketplaceCommit) =>
      queue(`source:${source.trim()}`, () => sync(source.trim(), undefined, commitWith(host))),
    refreshMarketplace: ({ name }: { name: string }, host?: MarketplaceCommit) =>
      queue(`market:${name}`, () => refresh(name, commitWith(host))),
    listMarketplacePlugins: ({ name }: { name: string }, host?: MarketplaceCommit) =>
      queue(`market:${name}`, async () => {
        let m = await get(name);
        if (clock() - m.refreshedAt > 86400000) m = await refresh(name, commitWith(host));
        return rows(m);
      }),
    installMarketplacePlugin: (
      { marketplace, name }: { marketplace: string; name: string },
      host?: MarketplaceCommit,
    ) => queue(`market:${marketplace}`, () => install(marketplace, name, false, commitWith(host))),
    updatePlugin: async ({ id }: { id: string }, host?: MarketplaceCommit) => {
      const match = /^nocturne:([^@]+)@([^@]+)$/.exec(id);
      if (!match?.[1] || !match[2]) throw new Error("无效插件标识");
      const [, name, marketplace] = match;
      return queue(`market:${marketplace}`, () =>
        install(marketplace, name, true, commitWith(host)),
      );
    },
    removeMarketplace: ({ name }: { name: string }, host?: MarketplaceCommit) =>
      queue(`market:${name}`, () =>
        commitWith(host)(async () => {
          const m = await get(name);
          const store = createPluginStore(platform, options.nocturneHome);
          for (const [id, entry] of (await store.readState()).entries) {
            if (entry.installation && id.endsWith("@" + m.name))
              await uninstallPlugin(platform, {
                ...options,
                id,
                ...(onDeactivate ? { onDeactivate } : {}),
              });
          }
          const dst = path.join(dir, m.name);
          const trash = path.join(parent, ".removed-" + randomUUID());
          await rename(dst, trash);
          try {
            await save((await listMarketplaces()).filter((v) => v.name !== name));
          } catch (e) {
            await rename(trash, dst);
            throw e;
          }
          await rm(trash, { recursive: true, force: true });
        }),
      ),
  };
}
