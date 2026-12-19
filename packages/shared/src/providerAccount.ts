import type {
  ExecutionEnvironmentPlatformOs,
  ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts";

export const providerAccountHome = (id: ProviderInstanceId) => `~/.t3-provider-accounts/${id}`;

// Sharing Codex history requires symlinks, which can require elevation on Windows.
export const canShareCodexHome = (os: ExecutionEnvironmentPlatformOs | undefined) =>
  os === "linux" || os === "darwin";

export function providerAccountConfig(
  driver: "codex" | "claudeAgent",
  id: ProviderInstanceId,
  os: ExecutionEnvironmentPlatformOs | undefined,
  source?: ProviderInstanceConfig,
) {
  const home = providerAccountHome(id);
  // Allowlist installation paths. Launch flags and other environment variables can carry credentials.
  const instance = source?.driver === driver ? source : undefined;
  const config = instance?.config;
  const read = (key: string) => {
    const value = config && typeof config === "object" ? Reflect.get(config, key) : undefined;
    return typeof value === "string" ? value.trim() : "";
  };
  const binaryPath = read("binaryPath");
  const installation = binaryPath ? { binaryPath } : {};
  if (driver === "claudeAgent") return { ...installation, homePath: home };

  const homePath =
    read("homePath") ||
    instance?.environment?.find(
      (item) => item.name === "CODEX_HOME" && !item.sensitive && !item.valueRedacted,
    )?.value;
  const paths = canShareCodexHome(os)
    ? {
        ...(typeof homePath === "string" && homePath.trim() ? { homePath: homePath.trim() } : {}),
        shadowHomePath: home,
      }
    : { homePath: home };
  return {
    ...installation,
    ...paths,
    setupMode: "existing" as const,
    launchArgs: `-c 'cli_auth_credentials_store="file"'`,
  };
}
