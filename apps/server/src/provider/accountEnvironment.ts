import type { ProviderInstanceId } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { providerAccountHome } from "@t3tools/shared/providerAccount";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const accountOverrideNames = {
  claudeAgent: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_MANTLE",
  ],
  codex: [
    "ACCESS_TOKEN",
    "CODEX_API_KEY",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "TEAMLEAD_APP_CODEX_LAUNCH_ARGS",
  ],
};

// Add account reserves only the instance's own directory. A preset pointing at another
// instance's directory is manually configured and can intentionally use host auth.
export const isProviderAccountHome = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  homePath: string,
) {
  if (!homePath.trim()) return false;
  const home = yield* HostProcess.HomeDirectory;
  const path = yield* Path.Path;
  return (
    path.resolve(expandHomePath(homePath.trim(), home)) ===
    path.resolve(expandHomePath(providerAccountHome(instanceId), home))
  );
});

export const withoutAccountOverrides = Effect.fnUntraced(function* (
  driver: keyof typeof accountOverrideNames,
  environment: NodeJS.ProcessEnv,
) {
  const env = { ...environment };
  const names = accountOverrideNames[driver];
  // A probe with extendEnv restores deleted keys from the server. Undefined removes them at spawn.
  for (const name of names) env[name] = undefined;
  if ((yield* HostProcess.Platform) === "win32") {
    for (const name of Object.keys(env)) {
      if (names.includes(name.toUpperCase())) env[name] = undefined;
    }
  }
  return env;
});
