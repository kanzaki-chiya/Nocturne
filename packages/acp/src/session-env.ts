import type { ExternalAgentConfig, Platform } from "@nocturne/core";

export function externalSessionEnv(platform: Platform, config: ExternalAgentConfig) {
  if (config.env === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(config.env).map(([key, value]) => [
      key,
      value.replaceAll(
        /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
        (_match, name: string) => platform.env(name) ?? "",
      ),
    ]),
  );
}
