import { externalAgentRecipe, type ExternalAgentConfig, type Platform } from "@nocturne/core";

export function externalSessionEnv(platform: Platform, config: ExternalAgentConfig) {
  const recipe = config.managedAdapter && externalAgentRecipe(config.managedAdapter.recipe);
  const env: Record<string, string> = {};
  for (const name of recipe?.passEnv ?? []) {
    const value = platform.env(name);
    if (value !== undefined && value !== "") env[name] = value;
  }
  for (const [key, value] of Object.entries(config.env ?? {})) {
    env[key] = value.replaceAll(
      /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g,
      (_match, name: string) => platform.env(name) ?? "",
    );
  }
  return Object.keys(env).length > 0 ? env : undefined;
}
