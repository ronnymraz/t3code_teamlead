import type { ProviderInstanceConfig, ProviderInstanceId } from "@t3tools/contracts";

export interface SeparateProviderAccount {
  readonly product: string;
  /** Only non-secret, scalar fields that must survive a settings round trip. */
  readonly config: (
    id: ProviderInstanceId,
    source?: ProviderInstanceConfig,
  ) => Readonly<Record<string, string>>;
  readonly conflictingConfigKeys?: readonly string[];
  /** Empty overrides prevent ambient credentials from taking precedence over sign-in. */
  readonly environment?: readonly {
    readonly name: string;
    readonly value: "";
    readonly sensitive: true;
  }[];
}

export const providerAccountHome = (id: ProviderInstanceId) => `~/.t3-provider-accounts/${id}`;

function privateHome(id: ProviderInstanceId, source?: ProviderInstanceConfig) {
  // Only reuse the executable. Launch flags and environment variables can carry credentials.
  const config = source?.config;
  const binaryPath =
    config && typeof config === "object" && "binaryPath" in config ? config.binaryPath : undefined;
  return {
    ...(typeof binaryPath === "string" && binaryPath.trim()
      ? { binaryPath: binaryPath.trim() }
      : {}),
    homePath: providerAccountHome(id),
  };
}

export const claudeAccount = {
  product: "Claude Code",
  config: privateHome,
} satisfies SeparateProviderAccount;

export const codexAccount = {
  product: "Codex",
  conflictingConfigKeys: ["shadowHomePath"],
  config: (id, source?: ProviderInstanceConfig) => ({
    ...privateHome(id, source),
    setupMode: "existing",
    launchArgs: `-c 'cli_auth_credentials_store="file"'`,
  }),
} satisfies SeparateProviderAccount;
