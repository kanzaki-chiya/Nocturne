import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function mergeReleasePlatforms(latest, addition) {
  if (!latest.version || latest.version !== addition.version) throw new Error("更新清单版本不一致");
  const platforms = addition.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    throw new Error("平台条目不完整");
  }
  const entries = Object.entries(platforms);
  if (entries.length === 0) throw new Error("平台条目不完整");
  const validated = entries.map(([platform, entry]) => {
    if (!platform || !entry || !entry.signature || !entry.url) {
      throw new Error(`平台条目不完整：${platform}`);
    }
    return [platform, { signature: entry.signature, url: entry.url }];
  });
  return { ...latest, platforms: { ...latest.platforms, ...Object.fromEntries(validated) } };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [latest, addition] = process.argv.slice(2);
  const parse = (file) => JSON.parse(readFileSync(file, "utf8"));
  const merged = mergeReleasePlatforms(parse(latest), parse(addition));
  writeFileSync(latest, `${JSON.stringify(merged, null, 2)}\n`);
}
