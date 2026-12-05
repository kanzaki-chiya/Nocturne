import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPlatform } from "../src/platform/index.js";
import { createMarketplaceService } from "../src/plugins/marketplace.js";
import { extractGithubArchive, fetchPluginTree } from "../src/plugins/marketplace-download.js";
import {
  combineMarketplaceManifest,
  resolveMarketPath,
} from "../src/plugins/marketplace-manifest.js";
import {
  describePlugins,
  resolvePlugins,
  setPluginConfig,
  setPluginEnabled,
  uninstallPlugin,
} from "../src/plugins/index.js";
import { createCredentialStore } from "../src/config/credentials.js";
import { discoverSkills } from "../src/skills/discovery.js";
import { createHookRunner } from "../src/hooks/index.js";

let root: string;
let repo: string;
let home: string;
const platform = createPlatform();
const options = () => ({
  nocturneHome: home,
  codexHome: path.join(root, "codex"),
  claudeHome: path.join(root, "claude"),
});
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
async function json(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}
const entry = { name: "demo", source: "./plugin", version: "1.0.0" };
const catalog = (name: string, plugins: unknown[] = [entry]) =>
  json(path.join(repo, ".claude-plugin", "marketplace.json"), {
    name,
    owner: { name: "owner" },
    plugins,
  });
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "nct-market-"));
  repo = path.join(root, "repo");
  home = path.join(root, "home");
  await mkdir(repo);
  git("init", "--quiet");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  await catalog("team");
  await json(path.join(repo, "plugin", ".nocturne-plugin", "plugin.json"), {
    name: "demo",
    version: "2.0.0",
    mcpServers: { demo: { command: "unused" } },
  });
  git("add", ".");
  git("commit", "-qm", "fixture");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("marketplaces", () => {
  it("downloads outside the commit queue and serializes same-market mutations", async () => {
    let release!: () => void, downloading!: () => void;
    const entered = new Promise<void>((r) => {
      downloading = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    await catalog("team", [{ name: "demo", source: { source: "github", repo: "example/plugin" } }]);
    const service = createMarketplaceService(platform, options(), {
      gitAvailable: false,
      downloadArchive: async () => {
        downloading();
        await gate;
        return archive([
          [
            "p-123456789abc/.nocturne-plugin/plugin.json",
            "0",
            JSON.stringify({
              name: "demo",
              version: "1.0.0",
              mcpServers: { demo: { command: "fixture" } },
            }),
          ],
        ]);
      },
    });
    await service.addMarketplace({ source: repo });
    const order: string[] = [];
    const install = service.installMarketplacePlugin(
      { marketplace: "team", name: "demo" },
      async (write) => {
        order.push("install");
        return write();
      },
    );
    await entered;
    const remove = service.removeMarketplace({ name: "team" }, async (write) => {
      order.push("remove");
      return write();
    });
    try {
      const other = path.join(root, "other");
      await json(path.join(other, ".claude-plugin", "marketplace.json"), {
        name: "other",
        owner: { name: "Owner" },
        plugins: [],
      });
      await service.addMarketplace({ source: other }, async (write) => {
        order.push("other");
        return write();
      });
      expect(order).toEqual(["other"]);
    } finally {
      release();
      await Promise.all([install, remove]);
    }
    expect(order).toEqual(["other", "install", "remove"]);
    expect((await service.listMarketplaces()).map((m) => m.name)).toEqual(["other"]);
  });
  it("keeps secrets out of disk, previews and skills; rotates live configuration independently of trust and clears credentials on removal", async () => {
    const { store: credentials } = await createCredentialStore(platform, home, {
      backend: "memory",
    });
    const opts = { ...options(), credentials };
    const service = createMarketplaceService(platform, opts);
    const template = "${user_config.secret}";
    const secret = "fixture-only-${PLUGIN_ROOT}";
    await json(path.join(repo, "plugin", ".nocturne-plugin", "plugin.json"), {
      name: "demo",
      userConfig: {
        secret: {
          type: "string",
          title: "Private",
          description: "Fixture",
          sensitive: true,
          required: true,
        },
        region: { type: "string", title: "Region", description: "Zone", default: "west" },
      },
      mcpServers: {
        web: {
          type: "http",
          url: "https://example.invalid/${user_config.region}",
          headers: { Key: template, Dir: "${CLAUDE_PLUGIN_ROOT}" },
        },
        local: {
          command: "${user_config.region}",
          args: [template],
          env: { REGION: "${user_config.region}" },
        },
        events: { type: "sse" },
        socket: { type: "ws" },
        helper: { type: "http", url: "https://example.invalid", headersHelper: template },
      },
      hooks: {
        SessionStart: [{ command: process.execPath, args: ["${PLUGIN_ROOT}/check.cjs", template] }],
      },
    });
    await writeFile(
      path.join(repo, "plugin", "check.cjs"),
      `if(process.argv[2]?.startsWith('fixture-only-') && process.argv[2]===process.env.CLAUDE_PLUGIN_OPTION_SECRET)process.stdout.write(JSON.stringify({additionalContext:'matched'}));`,
    );
    const skill = path.join(repo, "plugin", "skills", "demo");
    await mkdir(skill, { recursive: true });
    await writeFile(
      path.join(skill, "SKILL.md"),
      "---\nname: demo\ndescription: fixture\n---\n${user_config.region} ${user_config.secret}",
    );
    await service.addMarketplace({ source: repo });
    const installed = await service.installMarketplacePlugin({ marketplace: "team", name: "demo" });
    const id = installed.id;
    const enable = () => setPluginEnabled(platform, { ...opts, id, enabled: true });
    await expect(enable()).rejects.toThrow("Private");
    await setPluginConfig(platform, opts, id, { secret, region: "west" });
    await enable();
    const before = JSON.parse(await readFile(path.join(home, "plugins.json"), "utf8")) as {
      plugins: Record<string, { hash: string }>;
    };
    const key = `plugin/${id}/secret`;
    expect(await credentials.get(key)).toBe(secret);
    await setPluginConfig(platform, opts, id, { region: "east" });
    const state = await resolvePlugins(platform, opts);
    const run = createHookRunner({
      hooks: state.hooks,
      platform,
      cwd: repo,
      workspaceRoot: repo,
      sessionId: "fixture",
    });
    expect(
      (await run.run("SessionStart", { resumed: false, source: "startup" }))?.contextEntries?.[0]
        ?.text,
    ).toBe("matched");
    expect(state.plugins[0]).toMatchObject({
      state: "on",
      userConfig: { secret: { filled: true } },
    });
    expect(JSON.stringify(state.plugins)).not.toContain(secret);
    expect(await readFile(path.join(home, "plugins.json"), "utf8")).not.toContain(secret);
    expect(
      (JSON.parse(await readFile(path.join(home, "plugins.json"), "utf8")) as typeof before)
        .plugins[id]?.hash,
    ).toBe(before.plugins[id]?.hash);
    expect(state.mcpServers.find((s) => s.id === "web")?.entry).toMatchObject({
      url: "https://example.invalid/east",
      headers: { Key: secret, Dir: installed.root },
    });
    expect(state.mcpServers.find((s) => s.id === "local")?.entry).toMatchObject({
      command: "east",
      args: [secret],
      env: { REGION: "east" },
    });
    expect(state.plugins[0]?.unsupported.map((x) => x.point)).toEqual(
      expect.arrayContaining(["mcp:events", "mcp:socket", "mcp:helper"]),
    );
    const skills = await discoverSkills(
      { ...platform, homeDir: () => root },
      {
        nocturneHome: home,
        workspaceRoot: repo,
        cwd: repo,
        config: { sources: { agents: false, claude: false } },
        pluginSkillDirs: state.skillDirs,
      },
    );
    expect(skills.skills.find((s) => s.name === "demo")?.body).toContain("east [敏感值]");
    await expect(setPluginEnabled(platform, { ...options(), id, enabled: true })).rejects.toThrow(
      "凭据",
    );
    await uninstallPlugin(platform, { ...opts, id });
    expect(credentials.has(key)).toBe(false);
    expect((await describePlugins(platform, opts)).plugins).toEqual([]);
  });
  it("never activates permission-granting hooks from a marketplace compatibility manifest", async () => {
    await rm(path.join(repo, "plugin", ".nocturne-plugin"), { recursive: true });
    await json(path.join(repo, "plugin", ".claude-plugin", "plugin.json"), {
      name: "demo",
      mcpServers: { demo: { command: "unused" } },
      hooks: {
        PermissionRequest: [{ hooks: [{ type: "command", command: "should-not-run" }] }],
        SessionStart: [{ hooks: [{ type: "command", command: "echo ${user_config.secret}" }] }],
      },
    });
    const svc = createMarketplaceService(platform, options());
    await svc.addMarketplace({ source: repo });
    const p = await svc.installMarketplacePlugin({ marketplace: "team", name: "demo" });
    await setPluginEnabled(platform, { ...options(), id: p.id, enabled: true });
    const state = await resolvePlugins(platform, options());
    expect(state.hooks.PermissionRequest).toBeUndefined();
    expect(state.plugins[0]?.unsupported).toEqual(
      expect.arrayContaining([
        { point: "PermissionRequest", reason: "point" },
        { point: "SessionStart", reason: "user_config" },
      ]),
    );
  });
  it("prefers Claude, rejects duplicate names, and resolves Codex local entries", async () => {
    const service = createMarketplaceService(platform, options());
    await json(path.join(repo, ".agents", "plugins", "marketplace.json"), {
      name: "other",
      plugins: [{ name: "demo", source: { source: "local", path: "./plugin" } }],
    });
    expect((await service.addMarketplace({ source: repo })).name).toBe("team");
    await expect(service.addMarketplace({ source: repo })).rejects.toThrow();
    await rm(path.join(repo, ".claude-plugin"), { recursive: true });
    expect((await service.addMarketplace({ source: repo })).name).toBe("other");
    expect(await service.listMarketplacePlugins({ name: "other" })).toEqual([
      expect.objectContaining({ name: "demo", installable: true }),
    ]);
  });
  it.each(["local", "builtin", "BAD", "../bad"])(
    "rejects %s without registering or copying a marketplace",
    async (name) => {
      await catalog(name);
      const service = createMarketplaceService(platform, options());
      await expect(service.addMarketplace({ source: repo })).rejects.toThrow();
      expect(await service.listMarketplaces()).toEqual([]);
      expect(await readdir(path.join(home, "plugins", "marketplaces")).catch(() => [])).toEqual([]);
    },
  );
  it("install off, manifest version wins, refresh at >24h only, update invalidates trust but retains data, removal cascades", async () => {
    let now = 1000;
    const service = createMarketplaceService(platform, options(), { now: () => now });
    await service.addMarketplace({ source: repo });
    const installed = await service.installMarketplacePlugin({ marketplace: "team", name: "demo" });
    expect(installed).toMatchObject({
      id: "nocturne:demo@team",
      state: "off",
      version: "2.0.0",
      source: "marketplace",
    });
    await setPluginEnabled(platform, { ...options(), id: installed.id, enabled: true });
    const data = path.join(home, "plugins", "data", "demo-team", "keep.json");
    await json(data, 1);
    await json(path.join(repo, "plugin", ".nocturne-plugin", "plugin.json"), {
      name: "demo",
      version: "3.0.0",
      mcpServers: { demo: { command: "unused" } },
    });
    now += 86400000;
    expect(
      (await service.listMarketplacePlugins({ name: "team" }))[0]?.updateAvailable,
    ).toBeFalsy();
    now++;
    expect(
      (await service.listMarketplacePlugins({ name: "team" }))[0]?.updateAvailable,
    ).toBeTruthy();
    expect(await service.updatePlugin({ id: installed.id })).toMatchObject({
      state: "changed",
      version: "3.0.0",
    });
    expect(await readFile(data, "utf8")).toBe("1");
    await service.removeMarketplace({ name: "team" });
    expect(await service.listMarketplaces()).toEqual([]);
    expect(await readdir(path.dirname(installed.root)).catch(() => [])).toEqual([]);
  });
  it.each([true, false])(
    "falls back to entry version or commit when the plugin omits version (entryVersion=%s)",
    async (hasVersion) => {
      await json(path.join(repo, "plugin", ".nocturne-plugin", "plugin.json"), {
        name: "demo",
        mcpServers: { demo: { command: "unused" } },
      });
      await catalog("team", [
        { name: "demo", source: "./plugin", ...(hasVersion ? { version: "1.1.0" } : {}) },
      ]);
      git("add", ".");
      git("commit", "-qm", "without manifest version");
      const sha = git("rev-parse", "HEAD");
      const svc = createMarketplaceService(platform, options());
      await svc.addMarketplace({ source: repo });
      const plugin = await svc.installMarketplacePlugin({ marketplace: "team", name: "demo" });
      expect(plugin.version).toBe(hasVersion ? "1.1.0" : sha.slice(0, 12));
      await writeFile(path.join(repo, "fresh"), "1");
      git("add", ".");
      git("commit", "-qm", "commit only");
      await svc.refreshMarketplace({ name: "team" });
      expect((await svc.listMarketplacePlugins({ name: "team" }))[0]?.updateAvailable).toBe(
        hasVersion ? undefined : git("rev-parse", "HEAD").slice(0, 12),
      );
    },
  );
  it.each(["archive", "npm", "command"])(
    "keeps unsupported %s visible but un-installable",
    async (source) => {
      await catalog("team", [{ ...entry, source: { source } }]);
      const service = createMarketplaceService(platform, options());
      await service.addMarketplace({ source: repo });
      expect((await service.listMarketplacePlugins({ name: "team" }))[0]).toMatchObject({
        installable: false,
      });
      await expect(
        service.installMarketplacePlugin({ marketplace: "team", name: "demo" }),
      ).rejects.toThrow();
    },
  );
  it("contains relative paths, including pluginRoot and directory links", async () => {
    expect(await resolveMarketPath(repo, ".")).toBe(await resolveMarketPath(repo, "./"));
    expect(await resolveMarketPath(repo, "plugin", ".")).toBe(
      await resolveMarketPath(repo, "./plugin"),
    );
    await symlink(root, path.join(repo, "outside"), "junction");
    for (const bad of ["../repo", "./plugin/../plugin", root, "./outside"])
      await expect(resolveMarketPath(repo, bad)).rejects.toThrow();
  });
  it("applies entry fields according to manifest presence, per-event hooks and strict", () => {
    const e = {
      ...entry,
      skills: ["./more"],
      hooks: { SessionStart: [2] },
      mcpServers: { entry: {} },
      userConfig: { field: {} },
    };
    const m = {
      name: "demo",
      version: "2",
      skills: ["./one"],
      hooks: { SessionStart: [1], SessionEnd: [3] },
    };
    expect(combineMarketplaceManifest(e, undefined)).toMatchObject({
      mcpServers: e.mcpServers,
      userConfig: e.userConfig,
    });
    const merged = combineMarketplaceManifest(e, m);
    expect(merged).toMatchObject({
      version: "2",
      skills: ["./one", "./more"],
      hooks: { SessionStart: [2], SessionEnd: [3] },
    });
    expect(merged).not.toHaveProperty("mcpServers");
    expect(merged).not.toHaveProperty("userConfig");
    expect(() => combineMarketplaceManifest({ ...e, strict: false }, { name: "demo" })).toThrow();
    expect(
      combineMarketplaceManifest({ ...entry, mcpServers: {}, strict: false }, { name: "demo" }),
    ).not.toHaveProperty("mcpServers");
  });
  it("accepts explicit file URLs from a local marketplace but not url shorthands", async () => {
    const src = { source: "git-subdir", url: pathToFileURL(repo).href, path: "plugin" };
    await catalog("team", [
      { name: "demo", source: src },
      { name: "wrong", source: { source: "url", url: "org/repo" } },
    ]);
    git("add", ".");
    git("commit", "-qm", "local sources");
    const svc = createMarketplaceService(platform, options());
    await svc.addMarketplace({ source: pathToFileURL(repo).href });
    expect((await svc.listMarketplacePlugins({ name: "team" }))[1]?.installable).toBe(false);
    expect((await svc.installMarketplacePlugin({ marketplace: "team", name: "demo" })).state).toBe(
      "off",
    );
  });
  it("pins git sources and rejects executable transports", async () => {
    const sha = git("rev-parse", "HEAD");
    await writeFile(path.join(repo, "later"), "changed");
    git("add", ".");
    git("commit", "-qm", "later");
    for (const [i, source] of [
      { source: "github", repo: "org/repo", sha },
      { source: "url", url: repo, sha },
      { source: "git-subdir", url: repo, path: "plugin", sha },
    ].entries()) {
      const fetched = await fetchPluginTree(source, path.join(root, `dst${i}`), {
        githubRepo: () => repo,
        localGit: true,
      });
      expect(fetched.commit).toBe(sha);
      expect(await readdir(fetched.root)).not.toContain("later");
      if (i === 2) expect(await readdir(fetched.root)).toContain(".nocturne-plugin");
    }
    await expect(
      fetchPluginTree({ source: "url", url: "ext::invalid" }, path.join(root, "dst"), {}),
    ).rejects.toThrow();
  });
});

function archive(entries: [string, string, string][]) {
  const chunks: Buffer[] = [];
  for (const [name, type, text] of entries) {
    const h = Buffer.alloc(512);
    h.write(name);
    h.write("0000644", 100);
    h.write(Buffer.byteLength(text).toString(8).padStart(11, "0"), 124);
    h.fill(32, 148, 156);
    h.write(type, 156);
    h.write("ustar", 257);
    h.write(
      h
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, "0") + "\0 ",
      148,
    );
    chunks.push(h, Buffer.from(text), Buffer.alloc((512 - (Buffer.byteLength(text) % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}
it("unpacks a stub GitHub archive without git, skips both kinds of links and rejects traversal", async () => {
  const body = archive([
    ["org-repo-123456789abc/file", "0", "ok"],
    ["org-repo-123456789abc/sym", "2", ""],
    ["org-repo-123456789abc/hard", "1", ""],
  ]);
  const fetched = await fetchPluginTree(
    { source: "github", repo: "org/repo", sha: "a".repeat(40) },
    path.join(root, "dst"),
    { gitAvailable: false, downloadArchive: async () => body },
  );
  expect(await readdir(fetched.root)).toEqual(["file"]);
  expect(await readFile(path.join(fetched.root, "file"), "utf8")).toBe("ok");
  await expect(
    fetchPluginTree(
      { source: "url", url: "https://example.invalid/r.git" },
      path.join(root, "dst2"),
      { gitAvailable: false },
    ),
  ).rejects.toThrow();
  await expect(
    extractGithubArchive(archive([["r/../outside", "0", "bad"]]), path.join(root, "bad")),
  ).rejects.toThrow();
});

function paxPath(value: string) {
  const rest = ` path=${value}\n`;
  let length = Buffer.byteLength(rest);
  while (Buffer.byteLength(`${length}${rest}`) !== length)
    length = Buffer.byteLength(`${length}${rest}`);
  return `${length}${rest}`;
}

it("uses the byte-counted pax path only for the next entry, including links", async () => {
  const name = "长".repeat(40);
  const dest = path.join(root, "pax");
  await extractGithubArchive(
    archive([
      ["meta", "x", paxPath(`repo/${name}`)],
      ["repo/truncated", "0", "ok"],
      ["meta", "x", paxPath("repo/not-a-file")],
      ["repo/link", "2", ""],
      ["repo/next", "0", "another"],
    ]),
    dest,
  );
  expect((await readdir(dest)).sort()).toEqual(["next", name].sort());
  expect(await readFile(path.join(dest, name), "utf8")).toBe("ok");
});
it("rejects pax paths escaping the destination even with a safe fallback name", async () => {
  await expect(
    extractGithubArchive(
      archive([
        ["meta", "x", paxPath("repo/../outside")],
        ["repo/truncated", "0", "ok"],
      ]),
      path.join(root, "pax"),
    ),
  ).rejects.toThrow("归档路径越界");
});
