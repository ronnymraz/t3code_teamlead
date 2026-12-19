import type { ProviderInstanceConfig, ProviderInstanceId } from "@t3tools/contracts";

export const providerAccountHome = (id: ProviderInstanceId) => `~/.t3-provider-accounts/${id}`;

export function providerAccountConfig(
  driver: "codex" | "claudeAgent",
  id: ProviderInstanceId,
  source?: ProviderInstanceConfig,
) {
  // Only reuse the executable. A shared Codex home can conflict on restart when
  // both CLIs have created their own runtime files, and launch flags can carry credentials.
  const config = source?.driver === driver ? source.config : undefined;
  const binaryPath =
    config && typeof config === "object" && "binaryPath" in config ? config.binaryPath : undefined;
  const account = {
    ...(typeof binaryPath === "string" && binaryPath.trim()
      ? { binaryPath: binaryPath.trim() }
      : {}),
    homePath: providerAccountHome(id),
  };
  if (driver === "claudeAgent") return account;
  return {
    ...account,
    setupMode: "existing" as const,
    launchArgs: `-c 'cli_auth_credentials_store="file"'`,
  };
}
