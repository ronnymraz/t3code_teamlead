import { RegistryContext } from "@effect/atom-react";
import { createTeamleadAtoms, type TeamleadReader } from "@t3tools/client-runtime/state/teamlead";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthSettingsWriteScope,
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  TeamleadSnapshot,
  TeamleadStoredPlan,
  ThreadId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Stream from "effect/Stream";
import { TeamleadPanel } from "../chat/TeamleadPanel";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { APP_VERSION } from "../../branding";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { TeamleadSettingsPanel } from "./TeamleadSettings";

const environmentId = EnvironmentId.make("teamlead-test");
const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Laptop",
  httpBaseUrl: window.location.origin,
  wsBaseUrl: "ws://localhost",
});
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: target.label,
    platform: { os: "linux", arch: "x64" },
    serverVersion: APP_VERSION,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  availableEditors: [],
  settings: {},
  observability: {
    logsDirectoryPath: "/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-03-17T19:12:28.000Z",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                currentValue: "low",
                options: [
                  { id: "low", label: "Low" },
                  { id: "high", label: "High" },
                ],
              },
            ],
          }),
        },
        { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null },
      ],
    },
  ],
});

function setup({
  writable = true,
  supported = true,
  providers = config.providers,
  settings = config.settings,
} = {}) {
  using resources = new DisposableStack();
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    resources.defer(appAtomRegistry.mount(atom));
    appAtomRegistry.ensureNode(atom).setInitialValue(value);
  };
  const liveConfig = serverEnvironment.configValueAtom(environmentId);
  resources.defer(appAtomRegistry.mount(liveConfig));
  const publish = () => {
    const serverConfig = {
      ...config,
      settings,
      ...(supported && { teamleadPreferences: true as const }),
    };
    appAtomRegistry.ensureNode(liveConfig).setInitialValue(serverConfig);
    appAtomRegistry.ensureNode(environmentPresentations.presentationsAtom).setInitialValue(
      new Map([
        [
          environmentId,
          {
            entry: { target, enabled: true, profile: Option.none() },
            connection: { phase: "connected", error: null, traceId: null },
            refusedRouteIds: [],
            serverConfig,
          },
        ],
      ]),
    );
  };
  resources.defer(appAtomRegistry.mount(environmentPresentations.presentationsAtom));
  publish();
  seed(environmentPresentations.providersByEnvironmentAtom, new Map([[environmentId, providers]]));
  seed(
    environmentSession.sessionStateAtom(environmentId),
    AsyncResult.success({
      authenticated: true,
      auth: config.auth,
      scopes: writable ? [AuthSettingsWriteScope, AuthOrchestrationOperateScope] : [],
    }),
  );
  const applyPatch = (patch: ServerSettingsPatch) => {
    settings = applyServerSettingsPatch(settings, patch);
    publish();
    return settings;
  };
  resources.use(
    vi
      .spyOn(serverEnvironment.updateSettings, "run")
      .mockImplementation((_, request) => Effect.sync(() => applyPatch(request.input.patch))),
  );
  const cleanup = resources.move();
  return {
    receive(patch: ServerSettingsPatch) {
      return act(() => applyPatch(patch));
    },
    get settings() {
      return settings;
    },
    get preferences() {
      return settings.teamlead;
    },
    [Symbol.dispose]() {
      cleanup.dispose();
    },
  };
}

function Panel() {
  return (
    <RegistryContext value={appAtomRegistry}>
      <SettingsScopeProvider search={{ machine: environmentId }} onChange={() => {}}>
        <TeamleadSettingsPanel />
      </SettingsScopeProvider>
    </RegistryContext>
  );
}

const decodePlan = Schema.decodeSync(TeamleadStoredPlan);
const decodeSnapshot = Schema.decodeSync(TeamleadSnapshot);
const workers = "Concurrent workers per team";
const retries = "Retries per task";

it("cancels only edited limits on Escape and leaves composing keys to the IME", async () => {
  using server = setup();
  const dismiss = vi.fn();
  await using screen = await render(
    <div
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) dismiss();
      }}
    >
      <Panel />
    </div>,
  );
  const input = screen.getByRole("textbox", { name: workers });
  await input.click();
  await userEvent.keyboard("{Escape}");
  expect(dismiss).toHaveBeenCalledTimes(1);
  await input.fill("31");
  await userEvent.keyboard("{ArrowLeft}");
  await server.receive({ teamlead: { maxWorkers: 7 } });
  await expect.element(input).toHaveFocus();
  await userEvent.keyboard("2");
  for (const init of [
    { key: "Enter", isComposing: true },
    { key: "Escape", isComposing: true },
    { key: "Escape", keyCode: 229 },
  ]) {
    const event = new KeyboardEvent("keydown", {
      ...init,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      input.element().dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(false);
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("321");
  }
  await userEvent.keyboard("{Escape}");
  await expect.element(input).toHaveValue("7");
  expect(dismiss).toHaveBeenCalledTimes(1);
  await server.receive({ teamlead: { maxWorkers: 9 } });
  await userEvent.tab();
  await expect.element(input).toHaveValue("9");
  expect(serverEnvironment.updateSettings.run).not.toHaveBeenCalled();
});

it("keeps local edits and does not write an untouched limit over a newer save", async () => {
  using server = setup();
  await using screen = await render(<Panel />);
  const limit = screen.getByRole("textbox", { name: workers });
  const retry = screen.getByRole("textbox", { name: retries });
  await server.receive({ teamlead: { maxWorkers: 2, retries: 1 } });
  await expect.element(limit).toHaveValue("2");
  await expect.element(retry).toHaveValue("1");
  await limit.click();
  await server.receive({ teamlead: { maxWorkers: 5 } });
  await expect.element(limit).toHaveFocus();
  await expect.element(limit).toHaveValue("2");
  await userEvent.tab();
  await expect.element(limit).toHaveValue("5");
  expect(server.preferences.maxWorkers).toBe(5);

  await retry.fill("12");
  await userEvent.keyboard("{ArrowLeft}");
  await server.receive({ teamlead: { retries: 0 } });
  await expect.element(retry).toHaveFocus();
  await expect.element(retry).toHaveValue("12");
  await userEvent.keyboard("{Delete}3{Enter}");
  await vi.waitFor(() => expect(server.preferences.retries).toBe(13));

  await retry.fill("4");
  await server.receive({ teamlead: { retries: 2 } });
  await screen.getByRole("button", { name: `Reset ${retries} to Auto` }).click();
  await vi.waitFor(() => expect(server.preferences.retries).toBeNull());
  await expect.element(retry).toHaveValue("");
  expect(serverEnvironment.updateSettings.run).toHaveBeenCalledTimes(2);
});

it("shows live settings changes and a draining team in chat without another approval", async () => {
  using server = setup();
  const scope = { environmentId, leadThreadId: ThreadId.make("settings-lead") };
  const baseSha = "a".repeat(40);
  const worker = {
    environmentId,
    providerInstanceId: "codex",
    model: "test",
    role: "implementation" as const,
  };
  const plan = decodePlan({
    version: 1,
    baseSha,
    brief: "Test the slots",
    maxParallelism: 8,
    tasks: ["build", "docs"].map((taskId) => ({
      taskId,
      title: taskId,
      brief: taskId,
      dependsOn: [],
      worker,
    })),
  });
  const snapshot = decodeSnapshot({
    _tag: "snapshot",
    scope,
    session: {
      scope,
      revision: 3,
      planVersion: 1,
      startApproval: { planVersion: 1, confirmedBaseSha: baseSha },
      tasks: plan.tasks.map(({ taskId }) => ({
        taskId,
        review: null,
        acceptedResult: null,
        landingCheck: null,
        landingAuthorization: null,
        currentAttempt: {
          planVersion: 1,
          taskId,
          attemptId: taskId,
          delegationId: taskId,
          child: { environmentId, threadId: taskId },
          childRunId: taskId,
          providerInstanceId: "codex",
          model: "test",
          status: "running",
          workState: "working",
          hasPendingChildRuns: false,
          pendingApproval: null,
          questions: [],
        },
      })),
    },
  });
  const readerAtom = Atom.make<TeamleadReader<never> | null>({
    snapshot: () => Effect.succeed(snapshot),
    plan: () => Effect.succeed(plan),
    history: () => Effect.never,
    subscribe: () => Stream.concat(Stream.succeed(snapshot), Stream.never),
  });
  const registration = Atom.make({ readerAtom });
  const leads = createTeamleadAtoms({
    registrationAtom: () => registration,
    command: {
      label: "teamlead",
      permissionAtom: () => Atom.make(false),
      run: () => Effect.die("Unexpected approval"),
    },
  });
  await using screen = await render(
    <RegistryContext value={appAtomRegistry}>
      <Panel />
      <TeamleadPanel chat leads={leads} scope={scope} openChild={vi.fn()} />
    </RegistryContext>,
  );
  await expect.element(screen.getByText("Slots in use 2/8")).toBeVisible();
  const input = screen.getByRole("textbox", { name: workers });
  await input.fill("1");
  await userEvent.keyboard("{Enter}");
  await expect.element(screen.getByText("Slots in use 2/1")).toBeVisible();
  const draining = screen.getByText(/Waiting for active work to finish/);
  await expect.element(draining).toBeVisible();
  await server.receive({ teamlead: { maxWorkers: 4 } });
  await expect.element(screen.getByText("Slots in use 2/4")).toBeVisible();
  await expect.element(draining).not.toBeInTheDocument();
  await screen.getByRole("button", { name: `Reset ${workers} to Auto` }).click();
  await expect.element(screen.getByText("Slots in use 2/8")).toBeVisible();
});

it("saves valid limits on Enter and blur, reloads them, and clears to Auto", async () => {
  using server = setup();
  await using screen = await render(<Panel />);
  const limit = screen.getByRole("textbox", { name: workers });
  const retry = screen.getByRole("textbox", { name: retries });
  await expect.element(limit).toHaveAttribute("placeholder", "Auto");
  await expect.element(limit).toHaveValue("");
  await limit.fill("0");
  await userEvent.keyboard("{Enter}");
  await expect.element(limit).toHaveAccessibleDescription(/positive whole number/);
  await retry.fill("101");
  await limit.click();
  await expect.element(retry).toHaveAccessibleDescription(/0 to 100/);
  expect(server.preferences).toEqual(DEFAULT_SERVER_SETTINGS.teamlead);

  await limit.fill("4");
  await userEvent.keyboard("{Enter}");
  await retry.fill("0");
  await userEvent.tab();
  await vi.waitFor(() =>
    expect(server.preferences).toMatchObject({
      maxWorkers: 4,
      retries: 0,
    }),
  );
  await screen.rerender(<Panel key="reload" />);
  await expect.element(limit).toHaveValue("4");
  await expect.element(retry).toHaveValue("0");
  await retry.fill("5");
  await userEvent.keyboard("{Escape}");
  await expect.element(retry).toHaveValue("0");
  await limit.clear();
  await server.receive({ teamlead: { maxWorkers: 6 } });
  await expect.element(limit).toHaveValue("");
  await userEvent.keyboard("{Enter}");
  await screen.getByRole("button", { name: `Reset ${retries} to Auto` }).click();
  await vi.waitFor(() => expect(server.preferences).toEqual(DEFAULT_SERVER_SETTINGS.teamlead));
  await screen.rerender(<Panel key="cleared" />);
  await expect.element(limit).toHaveValue("");
  await expect.element(retry).toHaveValue("");
});

it("keeps role and review choices independent on a narrow settings page", async () => {
  using server = setup();
  const container = document.createElement("div");
  container.style.width = "320px";
  await using screen = await render(<Panel />, { container });
  const model = screen.getByRole("button", { name: "Worker model" });
  const effort = screen.getByRole("combobox", { name: "Effort for Worker model" });
  const review = screen.getByRole("combobox", { name: "Review independence" });
  await expect.element(model).toHaveTextContent("Auto");
  await expect.element(review).toHaveTextContent("Auto");
  await model.click();
  await page.getByRole("option", { name: /GPT-5.4/ }).click();
  await expect.element(effort).toHaveTextContent("Auto");
  await effort.click();
  await page.getByRole("option", { name: "High" }).click();
  await review.click();
  await page.getByRole("option", { name: "Different provider" }).click();
  await expect.element(effort).toHaveTextContent("High");
  await expect.element(review).toHaveTextContent("Different provider");
  const panel = screen.container.querySelector<HTMLElement>("[data-settings-page-scroll]")!;
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  await vi.waitFor(() =>
    expect(server.preferences).toMatchObject({
      worker: { instanceId: "codex", model: "gpt-5.4", effort: "high" },
      lead: null,
      reviewer: null,
      reviewIndependence: "cross-provider",
    }),
  );
  await model.click();
  await page.getByRole("option", { name: /GPT-5.5/ }).click();
  await expect.element(effort).not.toBeInTheDocument();
  await vi.waitFor(() =>
    expect(server.preferences.worker).toEqual({
      instanceId: "codex",
      model: "gpt-5.5",
    }),
  );
  await screen.getByRole("button", { name: "Reset Worker model to Auto" }).click();
  await expect.element(model).toHaveTextContent("Auto");
  await expect.element(review).toHaveTextContent("Different provider");
  await review.click();
  await page.getByRole("option", { name: "Auto", exact: true }).click();
  await vi.waitFor(() => expect(server.preferences).toEqual(DEFAULT_SERVER_SETTINGS.teamlead));
});

it("persists and clears stricter merge and rerun confirmations independently", async () => {
  using server = setup();
  await using screen = await render(<Panel />);
  for (const [key, name] of [
    ["teamleadStrictMerge", "Require exact merge wording"],
    ["teamleadConfirmAfterRerun", "Confirm publication after a rerun"],
  ] as const) {
    const toggle = screen.getByRole("switch", { name });
    await expect.element(toggle).not.toBeChecked();
    await toggle.click();
    await vi.waitFor(() => expect(server.settings[key]).toBe(true));
    await screen.getByRole("button", { name: "Reset " + name + " to Auto" }).click();
    await vi.waitFor(() => expect(server.settings[key]).toBe(false));
  }
});

it("explains an older server without offering edits", async () => {
  using _server = setup({ supported: false });
  await using screen = await render(<Panel />);
  await expect
    .element(screen.getByText("Update this server to save TeamLead preferences."))
    .toBeVisible();
  await expect.element(screen.getByRole("textbox")).not.toBeInTheDocument();
});

it("locks settings and resets on a read-only connection", async () => {
  using _server = setup({
    writable: false,
    settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { teamlead: { maxWorkers: 3 } }),
  });
  await using screen = await render(<Panel />);
  for (const name of [workers, retries, "Worker model", "Review independence"]) {
    const row = screen.getByRole("group", { name });
    await expect.element(row).toHaveAttribute("aria-disabled", "true");
    await expect.element(row).toHaveAccessibleDescription(/lacks permission/);
    expect(row.element().querySelector("[inert]")).not.toBeNull();
  }
  await expect.element(screen.getByRole("button", { name: /Reset/ })).not.toBeInTheDocument();
});

it("disables model selection when the environment has no providers", async () => {
  using _server = setup({ providers: [] });
  await using screen = await render(<Panel />);
  for (const name of ["Lead model", "Worker model", "Reviewer model"]) {
    await expect.element(screen.getByRole("button", { name })).toBeDisabled();
  }
  await expect.element(screen.getByRole("textbox", { name: workers })).toBeEnabled();
});
