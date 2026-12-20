import { RegistryContext } from "@effect/atom-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderAuthState,
  type ProviderInstanceMutation,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { Cause } from "effect";
import { AsyncResult, type Atom } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  providerAuthQuery: null as unknown,
  providerAuth: null as ProviderAuthState | null,
  settings: null as unknown as UnifiedSettings,
  canManageProviders: true,
  canWriteSettings: true,
  searchTargetId: null as string | null,
  readEnvironmentIds: [] as string[],
  updateEnvironmentIds: [] as string[],
  mutationEnvironmentIds: [] as string[],
  refresh: vi.fn(),
  startAuth: vi.fn(),
  updateProvider: vi.fn(),
  uninstall: vi.fn(),
  acceptUrlAuth: vi.fn(),
  updateSettings: vi.fn(),
  updateModelPreferences: vi.fn(),
  toggleFavorite: vi.fn(),
  mutateProviderInstance: vi.fn(),
  confirm: vi.fn<() => Promise<boolean>>(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const providers = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
  state.providers = providers;
  const config = Atom.make({
    environment: {
      platform: { os: "linux" },
      capabilities: { projectProviderInstanceOverrides: true },
    },
  });
  const providerAuth = Atom.make(null);
  state.providerAuthQuery = providerAuth;
  const commandLabels = {
    refreshProviders: "refresh",
    startProviderAuth: "start-auth",
    updateProvider: "update",
    uninstallAcpRegistryManagedBinary: "uninstall",
    acceptAcpRegistryUrlAuth: "accept-url-auth",
  } as const;
  const labelled = Object.fromEntries(
    Object.entries(commandLabels).map(([key, label]) => [
      key,
      { ...actual.serverEnvironment[key as keyof typeof commandLabels], label },
    ]),
  );
  return {
    ...actual,
    providersIgnoringCheckedAtAtom: (() => providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      ...labelled,
      configValueAtom: (() => config) as never,
      providerAuthState: (() => providerAuth) as never,
      providersValueAtom: (() => providers) as never,
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { label?: string }) =>
    ({
      refresh: state.refresh,
      "start-auth": state.startAuth,
      update: state.updateProvider,
      uninstall: state.uninstall,
      "accept-url-auth": state.acceptUrlAuth,
    })[command.label ?? ""] ?? vi.fn()) as never,
}));
vi.mock(import("~/localApi"), async (original) => {
  const api = {
    dialogs: { confirm: state.confirm },
    persistence: { getClientSettings: async () => ({}) },
  };
  return {
    ...(await original()),
    readLocalApi: (() => api) as never,
    ensureLocalApi: (() => api) as never,
  };
});
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((query: unknown) => ({
    data: query === state.providerAuthQuery ? state.providerAuth : null,
    error: null,
    isPending: false,
    refresh: vi.fn(),
    startAuth: vi.fn(),
  })) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((environmentId: string) => {
    state.readEnvironmentIds.push(environmentId);
    return state.settings;
  }) as never,
  useUpdateEnvironmentSettings: ((environmentId: string) => {
    state.updateEnvironmentIds.push(environmentId);
    return state.updateSettings;
  }) as never,
  useUpdateEnvironmentModelPreferences: (() => state.updateModelPreferences) as never,
  useToggleEnvironmentModelFavorite: (() => state.toggleFavorite) as never,
  usePersistEnvironmentProviderInstanceMutation: ((environmentId: string) => {
    state.mutationEnvironmentIds.push(environmentId);
    return state.mutateProviderInstance;
  }) as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const scope = (environmentId: string, requested: string) =>
    environmentId === "remote-device" &&
    (requested === "providers:manage"
      ? state.canManageProviders
      : requested === "settings:write"
        ? state.canWriteSettings
        : requested === "orchestration:read");
  return {
    ...(await original()),
    useEnvironmentScope: scope as never,
    readEnvironmentScope: scope as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => []) as never,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
  SettingsRow: (({
    id,
    title,
    description,
    status,
    control,
    children,
  }: {
    id?: string;
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div id={id}>
      <h4>{title}</h4>
      {description}
      {status}
      {control}
      {children}
    </div>
  )) as never,
}));
vi.mock(import("./UsageProviderSettings"), async (original) => ({
  ...(await original()),
  UsageProviderSettings: (() => null) as never,
}));
vi.mock(import("../ProviderUpdatesAction"), async (original) => ({
  ...(await original()),
  ProviderUpdatesAction: (() => null) as never,
}));

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { providerManualRefreshStampAtom } from "../../state/server";
import { EnvironmentProviderSettings } from "./ProviderSettingsPanel";

const environmentId = EnvironmentId.make("remote-device");
const codexId = ProviderInstanceId.make("codex");
const customId = ProviderInstanceId.make("codex_work");

function provider(): ServerProvider {
  return {
    instanceId: codexId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-07-24T12:00:00.000Z",
    models: [{ slug: "chosen", name: "Chosen", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "1.0.0",
      latestVersion: "1.1.0",
      updateCommand: "pnpm add -g @openai/codex@latest",
      canUpdate: true,
      checkedAt: "2026-07-24T12:00:00.000Z",
      message: "Update available.",
    },
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  act(async () => appAtomRegistry.set(state.providers, providers));

function panel(options?: {
  readonly readOnly?: boolean;
  readonly projectIds?: readonly ProjectId[];
  readonly targetInstanceId?: ProviderInstanceId;
}) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <div className="@container/providers">
        <EnvironmentProviderSettings
          environmentId={environmentId}
          environmentLabel="Remote device"
          projectIds={options?.projectIds ?? []}
          {...(options?.readOnly === undefined ? {} : { readOnly: options.readOnly })}
          {...(options?.targetInstanceId === undefined
            ? {}
            : { targetInstanceId: options.targetInstanceId })}
        />
      </div>
    </RegistryContext.Provider>
  );
}

// The section header and the end of the provider list both offer Add provider.

async function setup() {
  await page.viewport(1280, 900);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.canManageProviders = true;
  state.canWriteSettings = true;
  state.searchTargetId = null;
  state.providerAuth = null;
  state.readEnvironmentIds = [];
  state.updateEnvironmentIds = [];
  state.mutationEnvironmentIds = [];
  state.updateSettings.mockReset();
  state.updateModelPreferences.mockReset();
  state.toggleFavorite.mockReset();
  state.mutateProviderInstance.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.confirm.mockReset().mockResolvedValue(false);
  state.startAuth.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.refresh.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.updateProvider.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.uninstall.mockReset().mockResolvedValue(AsyncResult.success({}));
  state.acceptUrlAuth.mockReset().mockResolvedValue(AsyncResult.success({ accepted: true }));
  await setProviders([]);
}

describe("EnvironmentProviderSettings routing", () => {
  it.each(["codex", "claudeAgent", "cursor"])(
    "keeps %s usage and new-thread defaults scoped to the selected account",
    async (kind) => {
      await setup();
      const driver = ProviderDriverKind.make(kind);
      const first = ProviderInstanceId.make(kind);
      const second = ProviderInstanceId.make(`${kind}_work`);
      const account = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
        ...provider(),
        driver,
        instanceId,
        displayName: instanceId === first ? "Personal" : "Work",
        auth: { status: "authenticated", email: `${instanceId}@example.test` },
        usageLimits: {
          checkedAt: "2026-01-01T12:03:00.000Z",
          windows: [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent,
              resetsAt: "2099-01-03T12:00:00.000Z",
            },
          ],
        },
      });
      state.settings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        defaultModelSelection: { instanceId: first, model: "chosen" },
        providerInstances: {
          [first]: { driver, enabled: true, displayName: "Personal", usageAccess: "denied" },
          [second]: { driver, enabled: true, displayName: "Work" },
        },
      };
      state.providerAuth = {
        instanceId: second,
        phase: "idle",
        flowId: null,
        authorizationUrl: null,
        expiresAt: null,
        message: null,
      };
      await setProviders([
        account(first, 12),
        { ...account(second, 67), setup: { canAuthenticate: true, canInstall: false } },
      ]);
      await using screen = await render(panel({ targetInstanceId: first }));
      await expect.element(screen.getByText("88% left")).toBeVisible();
      await expect.element(screen.getByText("Default", { exact: true })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Select Work" }));
      await expect.element(screen.getByText("33% left")).toBeVisible();
      expect(document.body.textContent).not.toContain("88% left");
      expect(document.body.textContent).toContain("Resets ");
      expect(document.body.textContent).toContain("May be stale");
      expect(state.updateSettings).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Check again" }));
      expect(state.refresh).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId: second, limitsOnly: true, fresh: true },
      });
      await userEvent.click(screen.getByRole("button", { name: "Set as default" }));
      expect(state.updateSettings).toHaveBeenCalledWith({
        defaultModelSelection: { instanceId: second, model: "chosen" },
      });
      expect(state.mutateProviderInstance).not.toHaveBeenCalled();
      expect(document.body.textContent).not.toContain("@example.test");
      state.settings = { ...state.settings, defaultModelSelection: null };
      await screen.rerender(panel({ targetInstanceId: first }));
      expect(screen.getByText("Default", { exact: true }).elements()).toHaveLength(0);
      const reconnect = screen.getByRole("button", { name: "Reconnect account" });
      await userEvent.click(reconnect);
      expect(state.startAuth).not.toHaveBeenCalled();
      state.confirm.mockResolvedValue(true);
      await userEvent.click(reconnect);
      await vi.waitFor(() =>
        expect(state.startAuth).toHaveBeenCalledWith({
          environmentId,
          input: { instanceId: second, callbackMode: "client" },
        }),
      );
      await setProviders([
        account(first, 12),
        { ...account(second, 67), auth: account(first, 12).auth },
      ]);
      await expect.element(screen.getByText(/This sign-in may already/)).toBeVisible();
      await setProviders([
        account(first, 12),
        {
          ...account(second, 67),
          usageLimits: { ...account(second, 67).usageLimits!, needsUsageAccess: true },
        },
      ]);
      await expect.element(screen.getByText(/Allow usage access/)).toBeVisible();
      expect(document.body.textContent).not.toContain("33% left");
      await setProviders([
        account(first, 12),
        {
          ...account(second, 67),
          usageLimits: {
            ...account(second, 67).usageLimits!,
            unavailable: { reason: "unsupported" },
          },
        },
      ]);
      await expect
        .element(screen.getByText("Usage limits are unavailable for this provider"))
        .toBeVisible();
      expect(document.body.textContent).not.toContain("33% left");
      await setProviders([account(first, 12), { ...provider(), driver, instanceId: second }]);
      await expect.element(screen.getByText("Not checked", { exact: true })).toBeVisible();
      state.refresh.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Offline"))));
      await userEvent.click(screen.getByRole("button", { name: "Check again" }));
      await expect.element(screen.getByText("Could not read limits.")).toBeVisible();
      await setProviders([
        account(first, 12),
        { ...account(second, 67), auth: { status: "unauthenticated" } },
      ]);
      await expect.element(screen.getByText("Sign in to use it here.")).toBeVisible();
      expect(document.body.textContent).not.toContain("33% left");
    },
  );

  it("discards a pending usage check when a different login replaces the account", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    const pending = Promise.withResolvers<AsyncResult.AsyncResult<undefined, Error>>();
    state.refresh.mockReturnValueOnce(pending.promise);
    await using screen = await render(panel({ targetInstanceId: codexId }));
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await setProviders([
      {
        ...initial,
        auth: { status: "authenticated", email: "replacement@example.test" },
      },
    ]);
    await act(async () => pending.resolve(AsyncResult.failure(Cause.fail(new Error("Offline")))));
    expect(document.body.textContent).not.toContain("Could not read limits.");
    await expect.element(screen.getByText("Not checked", { exact: true })).toBeVisible();
    await setProviders([
      {
        ...initial,
        usageLimits: {
          checkedAt: initial.checkedAt,
          windows: [],
          unavailable: { reason: "unsupported", message: "This endpoint has no usage reports." },
        },
      },
    ]);
    await expect.element(screen.getByText("This endpoint has no usage reports.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Check again" }).elements()).toHaveLength(0);
  });

  it("keeps model limits and changes on the selected Antigravity instance and hides unsupported actions", async () => {
    await setup();
    const driver = ProviderDriverKind.make("antigravity");
    const personal = ProviderInstanceId.make("antigravity_personal");
    const work = ProviderInstanceId.make("antigravity_work");
    const other = ProviderInstanceId.make("pi_other");
    const pi = ProviderDriverKind.make("pi");
    const account = (instanceId: ProviderInstanceId, usedPercent: number): ServerProvider => ({
      ...provider(),
      driver,
      instanceId,
      setup: { canAuthenticate: true, canInstall: false },
      auth: { status: "authenticated", canLogout: false },
      usageLimits: {
        checkedAt: "2026-01-01T12:03:00.000Z",
        windows: [
          {
            id: "gemini-session",
            kind: "session",
            label: "Gemini session",
            modelIds: ["gemini-test"],
            usedPercent,
            resetsAt: "2099-01-02T12:00:00.000Z",
          },
          {
            id: "3p-weekly",
            kind: "weekly",
            label: "Claude/GPT weekly",
            modelIds: ["claude-test", "gpt-test"],
            usedPercent: usedPercent + 5,
          },
          {
            id: "expired",
            kind: "other",
            label: "Earlier",
            usedPercent: 0,
            resetsAt: "2025-01-01T00:00:00.000Z",
          },
        ],
      },
    });
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [personal]: { driver, enabled: true, displayName: "Personal" },
        [work]: { driver, enabled: true, displayName: "Work" },
        [other]: { driver: pi, enabled: true, displayName: "Other" },
      },
    };
    state.providerAuth = {
      instanceId: work,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
    };
    await setProviders([
      account(personal, 10),
      account(work, 70),
      { ...provider(), driver: pi, instanceId: other },
    ]);
    await using screen = await render(panel({ targetInstanceId: personal }));
    await expect.element(screen.getByText("90% left")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Select Work" }));
    await expect.element(screen.getByText("30% left")).toBeVisible();
    expect(document.body.textContent).not.toContain("90% left");
    expect(document.body.textContent).not.toContain("100% left");
    await expect.element(screen.getByText("25% left")).toBeVisible();
    await expect.element(screen.getByText("gemini-test")).toBeVisible();
    await expect.element(screen.getByText("claude-test, gpt-test")).toBeVisible();
    await expect.element(screen.getByText("Reset passed")).toBeVisible();
    await expect.element(screen.getByText("Reset time unavailable")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(state.refresh).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId: work, limitsOnly: true, fresh: true },
    });
    await userEvent.click(screen.getByRole("button", { name: "Set as default" }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      defaultModelSelection: { instanceId: work, model: "chosen" },
    });
    expect(screen.getByRole("button", { name: "Sign out" }).elements()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Change account" }));
    await vi.waitFor(() =>
      expect(state.startAuth).toHaveBeenCalledWith({
        environmentId,
        input: { instanceId: work, callbackMode: "client" },
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Select Other" }));
    for (const name of [
      "Add account",
      "Change account",
      "Reconnect account",
      "Sign out",
      "Check again",
      "Sign in",
    ]) {
      expect(screen.getByRole("button", { name, exact: true }).elements()).toHaveLength(0);
    }
    expect(document.body.textContent).not.toContain("% left");
  });

  it("reuses only the selected CLI when the source Codex home is redacted", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
          config: {
            binaryPath: "/opt/work/codex",
            shadowHomePath: "/work/login",
            launchArgs: "--profile work",
          },
          environment: [
            { name: "CODEX_HOME", value: "", sensitive: true, valueRedacted: true },
            { name: "WORK_PROFILE", value: "work", sensitive: false },
          ],
        },
      },
    };
    state.mutateProviderInstance.mockImplementationOnce(
      async (mutation: ProviderInstanceMutation) => {
        if (mutation.operation !== "create") throw new Error("Expected a new account");
        return AsyncResult.success({
          providerInstances: { [mutation.instanceId]: mutation.instance },
        });
      },
    );
    await setProviders([provider(), { ...provider(), instanceId: customId, displayName: "Work" }]);
    await using screen = await render(panel({ targetInstanceId: customId }));
    await userEvent.click(screen.getByRole("button", { name: "Add account" }));
    await userEvent.fill(page.getByRole("textbox", { name: "Account name" }), "Second");
    await userEvent.click(page.getByRole("button", { name: "Continue", exact: true }));
    expect(state.mutateProviderInstance).toHaveBeenCalledOnce();
    const creation = state.mutateProviderInstance.mock.calls[0]![0] as ProviderInstanceMutation;
    if (creation.operation !== "create") throw new Error("Expected a new account");
    expect(creation.instance.config).toEqual({
      binaryPath: "/opt/work/codex",
      homePath: `~/.t3-provider-accounts/${creation.instanceId}`,
      setupMode: "existing",
      launchArgs: `-c 'cli_auth_credentials_store="file"'`,
    });
    expect(creation.instance.environment).toBeUndefined();
  });

  it("does not offer account management or default changes on a read-only device", async () => {
    await setup();
    state.canManageProviders = false;
    state.canWriteSettings = false;
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultModelSelection: { instanceId: customId, model: "chosen" },
    };
    await setProviders([{ ...provider(), setup: { canInstall: true, canAuthenticate: true } }]);
    await using screen = await render(panel());
    await expect.element(screen.getByText("Limited permissions")).toBeVisible();
    for (const name of ["Add account", "Set as default", "Reconnect account", "Sign out"]) {
      expect(screen.getByRole("button", { name }).elements()).toHaveLength(0);
    }
  });

  it("lets settings writers change project enablement and defaults without managing accounts", async () => {
    await setup();
    state.canManageProviders = false;
    const projectId = ProjectId.make("project");
    await setProviders([{ ...provider(), setup: { canInstall: true, canAuthenticate: true } }]);
    await using screen = await render(panel({ projectIds: [projectId] }));
    expect(screen.getByText("Limited permissions").elements()).toHaveLength(0);
    for (const name of ["Add account", "Reconnect account", "Sign out"]) {
      expect(screen.getByRole("button", { name }).elements()).toHaveLength(0);
    }
    await userEvent.click(screen.getByRole("switch", { name: "Enable Codex", exact: true }));
    expect(state.updateSettings).toHaveBeenCalledWith({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { codex: { enabled: false } } },
      },
    });
    await userEvent.click(screen.getByRole("button", { name: "Set as default" }));
    const defaultModelSelection = { instanceId: codexId, model: "chosen" };
    expect(state.updateSettings).toHaveBeenCalledWith({ defaultModelSelection });
    state.settings = { ...state.settings, defaultModelSelection };
    await screen.rerender(panel());
    await expect
      .element(screen.getByRole("switch", { name: "Enable Codex", exact: true }))
      .toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Automatic" }));
    expect(state.updateSettings).toHaveBeenCalledWith({ defaultModelSelection: null });
    expect(state.mutateProviderInstance).not.toHaveBeenCalled();
  });

  it("does not substitute another account when the requested instance was removed", async () => {
    await setup();
    await setProviders([provider()]);
    await using _screen = await render(panel({ targetInstanceId: customId }));
    await expect
      .element(page.getByText("This provider instance is no longer available on this device."))
      .toBeVisible();
    expect(state.updateSettings).not.toHaveBeenCalled();
  });

  it("updates one provider instance without sending a stale whole map", async () => {
    await setup();
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [customId]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          displayName: "Work",
        },
      },
    };
    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("switch", { name: "Enable Work" }).first());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: customId,
        instance: { driver: ProviderDriverKind.make("codex"), enabled: false, displayName: "Work" },
      },
      {},
    );
  });

  it("routes explicit ACP browser authentication consent to the selected environment", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("acpRegistry_antigravity");
    const action = {
      elicitationId: "google-login-1",
      url: "https://accounts.google.com/login",
      message: "Continue with Google",
    };
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          config: { agentId: "antigravity" },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        auth: { status: "unauthenticated", action },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: instanceId }));
    const link = page.getByRole("link", { name: "Continue authentication" });
    link.element().addEventListener("click", (event) => event.preventDefault());
    await userEvent.click(link);

    expect(state.acceptUrlAuth).toHaveBeenCalledWith({
      environmentId,
      input: { instanceId, elicitationId: action.elicitationId },
    });
  });

  it("lists an ACP instance once when its id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await setProviders([
      {
        ...provider(),
        instanceId,
        driver: ProviderDriverKind.make("acpRegistry"),
        displayName: "Antigravity",
      },
    ]);
    await using _screen = await render(panel());
    await expect
      .element(page.getByRole("switch", { name: "Enable Antigravity" }).first())
      .toBeVisible();

    expect(page.getByRole("switch", { name: "Enable Antigravity" }).elements()).toHaveLength(1);
  });

  it("lets a signed-out managed Codex account switch to the existing CLI", async () => {
    await setup();
    const codex = ProviderDriverKind.make("codex");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [codexId]: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "managed" },
        },
      },
    };
    state.providerAuth = {
      instanceId: codexId,
      phase: "idle",
      flowId: null,
      authorizationUrl: null,
      expiresAt: null,
      message: null,
      methods: [{ id: "chatgpt-profile:work", name: "Work", description: null, type: "agent" }],
    };
    await setProviders([
      {
        ...provider(),
        auth: { status: "unauthenticated" },
        setup: { canAuthenticate: true, canInstall: true },
      },
    ]);
    await using _screen = await render(panel({ targetInstanceId: codexId }));
    await expect.element(page.getByRole("button", { name: "Reconnect account" })).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use existing CLI" }).element());

    expect(state.mutateProviderInstance).toHaveBeenCalledWith(
      {
        operation: "upsert",
        instanceId: codexId,
        instance: {
          driver: codex,
          enabled: true,
          config: { enabled: true, setupMode: "existing" },
        },
      },
      {},
    );
  });
});

describe("EnvironmentProviderSettings instance removal", () => {
  it("offers delete for an ACP instance whose id is a built-in driver's default id", async () => {
    await setup();
    const instanceId = ProviderInstanceId.make("antigravity");
    state.settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      providerInstances: {
        [instanceId]: {
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          displayName: "Antigravity",
          config: { source: "local", commandPath: "/path/to/acp-agent", commandArgs: ["acp"] },
        },
      },
    };
    await using _screen = await render(panel({ targetInstanceId: instanceId }));

    await expect
      .element(page.getByRole("button", { name: `Delete instance ${instanceId}` }))
      .toBeVisible();
  });

  it.each([customId, codexId])(
    "removes an account only after confirmation and respects the latest default (%s)",
    async (latestDefault) => {
      await setup();
      state.settings = {
        ...DEFAULT_UNIFIED_SETTINGS,
        defaultModelSelection: { instanceId: customId, model: "chosen" },
        providerInstances: {
          [customId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
        },
      };
      await using screen = await render(panel({ targetInstanceId: customId }));
      const remove = page.getByRole("button", { name: `Delete instance ${customId}` });
      await userEvent.click(remove);
      expect(state.mutateProviderInstance).not.toHaveBeenCalled();
      expect(state.confirm).toHaveBeenCalledOnce();

      const confirm = Promise.withResolvers<boolean>();
      state.confirm.mockReturnValueOnce(confirm.promise);
      await userEvent.click(remove);
      await vi.waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(2));
      state.settings = {
        ...state.settings,
        defaultModelSelection: { instanceId: latestDefault, model: "chosen" },
      };
      await screen.rerender(panel({ targetInstanceId: customId }));
      await act(async () => confirm.resolve(true));
      await vi.waitFor(() => expect(state.mutateProviderInstance).toHaveBeenCalledOnce());
      const mutation = { operation: "remove", instanceId: customId };
      expect(state.mutateProviderInstance.mock.calls[0]).toEqual(
        latestDefault === customId ? [mutation, { defaultModelSelection: null }] : [mutation],
      );
    },
  );

  it("lets a provider manager without settings access turn on automatic CLI updates", async () => {
    await setup();
    state.canWriteSettings = false;
    await setProviders([provider()]);
    await using _screen = await render(panel());
    expect(page.getByRole("button", { name: "Set as default" }).elements()).toHaveLength(0);
    await userEvent.click(page.getByRole("switch", { name: "Automatically update provider CLIs" }));

    expect(state.updateSettings).toHaveBeenCalledWith({ autoUpdateProviders: true });
  });

  it("records the latest server checkedAt on refresh completion after a concurrent provider push", async () => {
    await setup();
    const initial = provider();
    await setProviders([initial]);
    let resolveRefresh!: (value: AsyncResult.AsyncResult<undefined>) => void;
    state.refresh.mockImplementationOnce(
      () =>
        new Promise<AsyncResult.AsyncResult<undefined>>((resolve) => {
          resolveRefresh = resolve;
        }),
    );

    await using _screen = await render(panel());
    await userEvent.click(page.getByRole("button", { name: /Refresh provider status/ }));
    expect(state.refresh).toHaveBeenCalledTimes(1);

    // A concurrent provider push advances checkedAt before the refresh RPC resolves.
    const concurrentCheckedAt = "2026-07-24T12:01:00.000Z";
    await setProviders([{ ...initial, checkedAt: concurrentCheckedAt }]);

    await act(async () => {
      resolveRefresh(AsyncResult.success(undefined));
    });

    await expect
      .poll(
        () => appAtomRegistry.get(providerManualRefreshStampAtom(environmentId))?.serverCheckedAt,
      )
      .toBe(concurrentCheckedAt);
  });
});
