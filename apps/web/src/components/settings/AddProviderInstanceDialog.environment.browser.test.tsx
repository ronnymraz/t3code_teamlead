import { RegistryContext } from "@effect/atom-react";
import type { Atom } from "effect/reactivity";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  EnvironmentId,
  ProviderDriverKind,
  type ProviderInstanceMutation,
  type AcpRegistrySearchAgent,
} from "@t3tools/contracts";
import { userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

type InstanceStatus = {
  instanceId: string;
  availability: "available" | "unavailable";
  unavailableReason?: string;
};

const actions = vi.hoisted(() => ({
  os: "linux",
  providers: null as unknown as Atom.Writable<readonly InstanceStatus[]>,
  toast: vi.fn(),
  onOpenChange: vi.fn(),
  canManageProviders: true,
}));
const settingsHooks = vi.hoisted(() => ({
  read: vi.fn(() => ({ providerInstances: {} })),
  mutate: vi.fn(),
  useMutation: vi.fn(),
}));
const preparedAgent = vi.hoisted((): AcpRegistrySearchAgent => ({
  id: "kilo",
  name: "Kilo Code",
  version: "4.2.0",
  description: "Kilo ACP agent",
  authors: ["Kilo"],
  license: "Apache-2.0",
  website: null,
  repository: null,
  icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
  distribution: "binary",
  integrity: "sha256",
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (original) => ({
  ...(await original()),
  squashAtomCommandFailure: () => new Error("The settings update failed."),
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  actions.providers = Atom.make<readonly InstanceStatus[]>([]).pipe(Atom.keepAlive);
  const config = Atom.make(() => ({ environment: { platform: { os: actions.os } } }));
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => config) as never,
      providersValueAtom: (() => actions.providers) as never,
    },
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: settingsHooks.read as never,
  usePersistEnvironmentProviderInstanceMutation: settingsHooks.useMutation as never,
}));
vi.mock(import("../../state/session"), async (original) => {
  const hasScope = (environmentId: EnvironmentId, scope: string) =>
    environmentId === "remote-device" && scope === "providers:manage" && actions.canManageProviders;
  return {
    ...(await original()),
    useEnvironmentScope: hasScope as never,
    readEnvironmentScope: hasScope as never,
  };
});
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: actions.toast } };
});
vi.mock(import("./AcpRegistrySearchStep"), async (original) => ({
  ...(await original()),
  AcpRegistrySearchStep: ((props: {
    onPrepared: (agent: AcpRegistrySearchAgent) => void;
    onManualConfiguration: () => void;
    onLocalConfiguration: () => void;
  }) => (
    <div>
      <button type="button" onClick={() => props.onPrepared(preparedAgent)}>
        Use Kilo Code
      </button>
      <button type="button" onClick={props.onManualConfiguration}>
        Enter registry agent
      </button>
      <button type="button" onClick={props.onLocalConfiguration}>
        Use local command
      </button>
    </div>
  )) as never,
}));
vi.mock(import("./ProviderWizardAuthenticationStep"), async (original) => ({
  ...(await original()),
  ProviderWizardAuthenticationStep: (props: {
    environmentId: string;
    instanceId: string;
    onFinish: () => void;
  }) => (
    <section aria-label="Sign-in step">
      {props.environmentId}/{props.instanceId}
      <button type="button" onClick={props.onFinish}>
        Finish sign-in
      </button>
    </section>
  ),
}));

import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";

const remoteEnvironmentId = EnvironmentId.make("remote-device");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const dialog = () => (
  <RegistryContext.Provider value={appAtomRegistry}>
    <AddProviderInstanceDialog
      open
      environmentId={remoteEnvironmentId}
      environmentLabel="Remote device"
      onOpenChange={actions.onOpenChange}
    />
  </RegistryContext.Provider>
);
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(found, `button ${label}`).toBeDefined();
  return found!;
}
const click = (label: string) => act(async () => button(label).click());
const input = (selector: string) => {
  const found = document.querySelector<HTMLInputElement>(selector);
  expect(found, selector).not.toBeNull();
  return found!;
};
async function type(selector: string, value: string) {
  await userEvent.fill(input(selector), value);
  await act(async () => input(selector).blur());
}
const signInStep = () => document.querySelector('[aria-label="Sign-in step"]');

function setup() {
  actions.os = "linux";
  appAtomRegistry.set(actions.providers, []);
  actions.canManageProviders = true;
  actions.toast.mockReset();
  actions.onOpenChange.mockReset();
  settingsHooks.read.mockReset().mockReturnValue({ providerInstances: {} });
  settingsHooks.mutate.mockReset().mockResolvedValue({ _tag: "Success", value: {} });
  settingsHooks.useMutation.mockReset().mockReturnValue(settingsHooks.mutate);
}

describe("AddProviderInstanceDialog environment routing", () => {
  it.each([
    ["codex", "Codex", "windows"],
    ["cursor", "Grok Build", "linux"],
    ["claudeAgent", "Claude", "darwin"],
  ])("creates a private %s login for %s on %s", async (driver, label, os) => {
    setup();
    actions.os = os;
    const product = driver === "claudeAgent" ? "Claude Code" : label;
    settingsHooks.read.mockReturnValue({
      providerInstances: {
        [driver]: {
          driver,
          enabled: true,
          config: {
            binaryPath: "/custom/cli",
            homePath: "/custom/home",
            launchArgs: "--profile work",
          },
          displayName: `${product} - Work`,
        },
      },
    });
    settingsHooks.mutate.mockImplementation((mutation: ProviderInstanceMutation) => {
      if (mutation.operation !== "create") throw new Error("Expected a new instance");
      return Promise.resolve({
        _tag: "Success",
        value: {
          providerInstances: {
            [mutation.instanceId]: mutation.instance,
          },
        },
      });
    });
    await using screen = await render(dialog());
    if (driver !== "codex") await userEvent.click(screen.getByRole("radio", { name: label }));
    await click(`Sign in to ${label}`);
    await type('[aria-label="Account name"]', "work");
    expect(button("Continue").disabled).toBe(true);
    await type('[aria-label="Account name"]', "Home");
    await click("Continue");
    expect(settingsHooks.mutate).toHaveBeenCalledOnce();
    const mutation = settingsHooks.mutate.mock.calls[0]![0] as ProviderInstanceMutation;
    expect(mutation.instanceId).toMatch(new RegExp(`^${driver}_[a-f0-9-]{36}$`));
    expect(mutation).toMatchObject({
      operation: "create",
      instance: {
        driver,
        displayName: `${product} - Home`,
        ...(driver === "cursor"
          ? {
              environment: [
                { name: "CURSOR_API_KEY", value: "", sensitive: true },
                { name: "CURSOR_AUTH_TOKEN", value: "", sensitive: true },
              ],
            }
          : {
              config: {
                binaryPath: "/custom/cli",
                homePath: `~/.t3-provider-accounts/${mutation.instanceId}`,
                ...(driver === "codex"
                  ? { setupMode: "existing", launchArgs: `-c 'cli_auth_credentials_store="file"'` }
                  : {}),
              },
            }),
      },
    });
    if (driver === "cursor") expect(mutation).toHaveProperty("instance.config", {});
    expect(mutation).not.toHaveProperty("instance.config.shadowHomePath");
    expect(signInStep()).toBeNull();
    await act(async () =>
      appAtomRegistry.set(actions.providers, [
        { instanceId: mutation.instanceId, availability: "available" },
      ]),
    );
    expect(signInStep()?.textContent).toContain(`remote-device/${mutation.instanceId}`);
  });

  it("asks for a fresh name when a managed ChatGPT account already uses Personal", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: {
        codex_personal: {
          driver: "codex",
          enabled: true,
          displayName: "ChatGPT - Personal",
          config: { setupMode: "managed" },
        },
      },
    });
    await using _screen = await render(dialog());
    await click("Connect a ChatGPT account instead");
    const name = '[aria-label="Account name"]';
    expect(document.querySelector('#add-provider-account [role="alert"]')).toBeNull();
    expect(input(name).value).toBe("");
    await type(name, " personal ");
    expect(button("Continue").disabled).toBe(true);
    await type(name, "Work");
    expect(button("Continue").disabled).toBe(false);
  });

  it("offers to remove a saved account when the driver fails before sign-in", async () => {
    setup();
    settingsHooks.mutate.mockImplementationOnce((mutation: ProviderInstanceMutation) => {
      if (mutation.operation !== "create") throw new Error("Expected a new instance");
      return Promise.resolve({
        _tag: "Success",
        value: { providerInstances: { [mutation.instanceId]: mutation.instance } },
      });
    });
    await using _screen = await render(dialog());
    await click("Sign in to Codex");
    await type('[aria-label="Account name"]', "Home");
    await click("Continue");
    const { instanceId } = settingsHooks.mutate.mock.calls[0]![0];
    await act(async () =>
      appAtomRegistry.set(actions.providers, [
        {
          instanceId,
          availability: "unavailable",
          unavailableReason: "Cannot create private home",
        },
      ]),
    );
    expect(signInStep()).toBeNull();
    expect(document.body.textContent).toContain("Cannot create private home");
    await click("Remove");
    expect(settingsHooks.mutate).toHaveBeenNthCalledWith(2, { operation: "remove", instanceId });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each(["Codex", "Grok Build"])(
    "rolls back %s if the server dropped isolation settings",
    async (label) => {
      setup();
      settingsHooks.mutate.mockImplementationOnce((mutation: ProviderInstanceMutation) => {
        if (mutation.operation !== "create") throw new Error("Expected a new instance");
        return Promise.resolve({
          _tag: "Success",
          value: {
            providerInstances: {
              [mutation.instanceId]: { ...mutation.instance, config: {}, environment: [] },
            },
          },
        });
      });
      await using screen = await render(dialog());
      if (label !== "Codex") await userEvent.click(screen.getByRole("radio", { name: label }));
      await click(`Sign in to ${label}`);
      await type('[aria-label="Account name"]', "Home");
      await click("Continue");
      expect(signInStep()).toBeNull();
      expect(document.body.textContent).toContain(
        "This environment does not support this setting.",
      );
      expect(settingsHooks.mutate).toHaveBeenNthCalledWith(2, {
        operation: "remove",
        instanceId: settingsHooks.mutate.mock.calls[0]![0].instanceId,
      });
    },
  );

  it("chooses an unused identity for another account without replacing configured instances", async () => {
    setup();
    settingsHooks.read.mockReturnValue({
      providerInstances: { codex_2: { driver: "codex", enabled: false } },
    });
    await using _screen = await render(dialog());
    await click("Configure manually");
    await click("Next");
    await click("Add instance");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "codex_3",
      instance: {
        driver: "codex",
        enabled: true,
        displayName: "Codex",
        config: { setupMode: "existing" },
      },
    });
  });

  it("awaits an atomic create before closing and retains prepared ACP metadata", async () => {
    setup();
    const mutation = deferred<{ readonly _tag: "Success"; readonly value: unknown }>();
    settingsHooks.mutate.mockReturnValueOnce(mutation.promise);
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use Kilo Code");

    expect(document.body.textContent).toContain("v4.2.0 · binary");
    await click("Continue to sign-in");
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_kilo_code",
      instance: {
        driver: ProviderDriverKind.make("acpRegistry"),
        enabled: true,
        displayName: "Kilo Code",
        config: {
          agentId: "kilo",
          distribution: "auto",
          registryIconUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/kilo.svg",
        },
      },
    });
    expect(signInStep()).toBeNull();

    await act(async () => mutation.resolve({ _tag: "Success", value: {} }));
    expect(actions.onOpenChange).not.toHaveBeenCalled();
    expect(signInStep()?.textContent).toContain("remote-device/acpRegistry_kilo_code");
    expect(settingsHooks.mutate).toHaveBeenCalledTimes(1);
    await click("Finish sign-in");
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("creates a local command in the selected environment without a sign-in step", async () => {
    setup();
    await using _screen = await render(dialog());
    await click("Show more");
    await click("Use local command");
    await click("Next");
    expect(document.body.textContent).toContain("Executable is required.");
    expect(settingsHooks.mutate).not.toHaveBeenCalled();

    await type("#add-provider-acpRegistry-manual-commandPath", "dsh");
    const commandArgs = ["--profile", "acp", " literal $(value) ; ", ""];
    for (const [index, argument] of commandArgs.entries()) {
      await click("Add argument");
      if (argument) await type(`input[aria-label="Argument ${index + 1}"]`, argument);
    }
    await click("Add variable");
    await type('input[aria-label="Environment variable name 1"]', "DSH_PROFILE");
    await act(async () =>
      document
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Mark environment variable DSH_PROFILE as sensitive"]',
        )!
        .click(),
    );
    await type('input[aria-label="Environment variable value 1"]', "work");
    await click("Next");
    await type("#add-provider-label", "Deepseek Harness");
    await click("Add instance");

    expect(settingsHooks.useMutation).toHaveBeenCalledWith(remoteEnvironmentId);
    expect(settingsHooks.mutate).toHaveBeenCalledWith({
      operation: "create",
      instanceId: "acpRegistry_deepseek_harness",
      instance: {
        driver: "acpRegistry",
        enabled: true,
        displayName: "Deepseek Harness",
        config: { source: "local", commandPath: "dsh", commandArgs },
        environment: [
          expect.objectContaining({ name: "DSH_PROFILE", value: "work", sensitive: false }),
        ],
      },
    });
    expect(actions.onOpenChange).toHaveBeenCalledWith(false);
    expect(signInStep()).toBeNull();
  });
});
