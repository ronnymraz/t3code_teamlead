import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  createTeamleadAtoms,
  type TeamleadLeadThread,
  type TeamleadReader,
} from "@t3tools/client-runtime/state/teamlead";
import {
  MessageId,
  NodeId,
  ProjectId,
  TeamleadPermissions,
  ServerProvider,
  TeamleadHistoryPage,
  TeamleadStoredPlan,
  TeamleadScope,
  TeamleadTask,
  type TeamleadCommand,
  type TeamleadSession,
  type TeamleadSnapshot,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import { teamleadWakePrefix } from "@t3tools/shared/teamleadProgress";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { page, userEvent } from "vite-plus/test/browser";
import { serverEnvironment } from "~/state/server";
import { render } from "../../../test/render";
import { TeamleadCorrectionStatus } from "./TeamleadLabel";
import { TeamleadPanel } from "./TeamleadPanel";

const wakeId = `${teamleadWakePrefix}lead:1`;
const decodeProvider = Schema.decodeSync(ServerProvider);
const decodeTask = Schema.decodeSync(TeamleadTask);
const decodeUnknownTask = Schema.decodeUnknownSync(TeamleadTask);
const decodeHistory = Schema.decodeSync(TeamleadHistoryPage);
const scope = Schema.decodeSync(TeamleadScope)({ environmentId: "owner", leadThreadId: "lead" });
const otherLead = Schema.decodeSync(TeamleadScope)({
  environmentId: "owner",
  leadThreadId: "other",
});
const baseSha = "a".repeat(40);
const decodePermissions = Schema.decodeSync(TeamleadPermissions);
const decodePlan = Schema.decodeSync(TeamleadStoredPlan);
const plan = decodePlan({
  version: 3,
  baseSha,
  brief: "Build the app",
  maxParallelism: 2,
  tasks: [
    {
      taskId: "web",
      title: "Build UI",
      brief: "Add keyboard support",
      dependsOn: [],
      worker: {
        environmentId: "owner",
        model: "model",
        providerInstanceId: "codex",
        role: "implementation",
      },
    },
  ],
});
// The owner connection and permissions outlive the panel, as they do in the app.
const readerAtom = Atom.make<TeamleadReader<never> | null>(null).pipe(Atom.keepAlive);
const registration = Atom.make({ readerAtom });
const permission = Atom.make(false).pipe(Atom.keepAlive);
function setup() {
  const calls: TeamleadCommand[] = [];
  let receipt: Promise<void> | undefined;
  /** Holds the next command's receipt until the returned function delivers or fails it. */
  const deferReceipt = () => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    receipt = promise;
    return (failed = false) => (failed ? reject(new Error("Owner unavailable")) : resolve());
  };
  const atoms = createTeamleadAtoms({
    registrationAtom: () => registration,
    command: {
      label: "teamlead",
      permissionAtom: () => permission,
      run: Effect.fn("test.command")(function* (_, { input }) {
        calls.push(input);
        const held = receipt;
        receipt = undefined;
        if (held) yield* Effect.promise(() => held);
        return yield* Effect.succeed({
          scope,
          commandId: input.commandId,
          revision: input.expectedRevision + 1,
        });
      }),
    },
  });

  return { atoms, calls, deferReceipt };
}

it.each(["codex", "claudeAgent", "fixture"])(
  "limits %s workers to accounts chosen for this project before approval",
  async (driver) => {
    const { atoms, calls } = setup();
    const providers = ["codex", "second", "disabled", "paid"].map((instanceId) =>
      decodeProvider({
        instanceId,
        driver,
        enabled: instanceId !== "disabled",
        installed: true,
        status: "ready",
        version: null,
        isolatedWorkerAccount: true,
        auth: { status: "authenticated", email: "private@example.test" },
        checkedAt: "2026-06-17T00:00:00.000Z",
        usageLimits: {
          checkedAt: "2026-06-17T00:00:00.000Z",
          windows: [
            { id: "quota", modelIds: ["model"], label: "Quota", kind: "weekly", usedPercent: 50 },
          ],
          ...(instanceId !== "paid" && { subscriptionOnly: true }),
        },
        models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
      }),
    );
    const registry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(serverEnvironment.providersValueAtom(scope.environmentId), providers),
      ],
    });
    registry.mount(serverEnvironment.providersValueAtom(scope.environmentId));
    registry.set(permission, true);
    const other = {
      providerInstanceId: "second",
      model: "model",
      effort: { id: "depth", value: "high" },
    };
    const bounded = decodePlan({
      ...plan,
      limits: {
        workers: [{ providerInstanceId: "codex", model: "model" }, other],
        reviewers: [],
        requireReview: false,
        maxTasks: 4,
      },
      tasks: plan.tasks.map((t) => ({ ...t, worker: { ...t.worker, why: "Routine label edit" } })),
    });
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: () => Effect.succeed(bounded),
      history: () => Effect.succeed({ scope, entries: [], nextBeforeRevision: null }),
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            owed: [],
            session: { scope, revision: 1, planVersion: 3, tasks: [], startApproval: null },
          }),
          Stream.never,
        ),
    });
    await using screen = await render(
      <RegistryContext value={registry}>
        <TeamleadPanel
          chat
          leads={atoms}
          scope={scope}
          projectId={ProjectId.make("app")}
          openChild={vi.fn()}
        />
      </RegistryContext>,
    );
    await screen.getByRole("button", { name: "Review plan" }).click();
    await expect.element(screen.getByRole("columnheader", { name: "Why" })).toBeVisible();
    await expect.element(screen.getByText("Routine label edit")).toBeVisible();
    const edit = screen.getByText("Models and effort", { exact: true });
    await edit.click();
    const worker = screen.getByRole("combobox", { name: "Worker" });
    await worker.click();
    await page.getByRole("option", { name: /second.*high/ }).click();
    await expect.element(worker).toHaveTextContent("second · model · depth=high");
    await worker.click();
    await page.getByRole("option", { name: "Automatic" }).click();
    await expect.element(worker).toHaveTextContent("Automatic");
    await edit.click();
    await screen.getByText("Worker accounts", { exact: true }).click();
    await expect
      .element(screen.getByRole("checkbox", { name: /disabled|paid/ }))
      .not.toBeInTheDocument();
    await screen.getByRole("checkbox", { name: "codex" }).click();
    await screen.getByRole("checkbox", { name: "second" }).click();
    await screen.getByRole("button", { name: "Update proposal" }).click();
    expect(calls[0]).toMatchObject({
      action: {
        _tag: "propose",
        plan: {
          version: 4,
          tasks: [
            { worker: { accounts: { projectId: "app", driver, instances: ["codex", "second"] } } },
          ],
        },
      },
    });
    expect(JSON.stringify(calls)).not.toContain("private@");
  },
);

it("saves and revokes a project grant in chat at the displayed revision with live owner permission", async () => {
  const { atoms, calls } = setup();
  const registry = AtomRegistry.make();
  const bounded = decodePlan({
    ...plan,
    limits: {
      workers: [{ providerInstanceId: "codex", model: "model" }],
      reviewers: [],
      maxTasks: 4,
      requireReview: false,
    },
  });
  const projectId = ProjectId.make("project");
  const publish = (revision: number, permissions?: TeamleadPermissions) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: () => Effect.succeed(bounded),
      history: () => Effect.succeed({ scope, entries: [], nextBeforeRevision: null }),
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            owed: [],
            session: {
              scope,
              revision,
              planVersion: 3,
              tasks: [],
              startApproval: null,
              ...(permissions && {
                permissions,
                ...(permissions.level === "project" && { projectPermissions: permissions }),
              }),
            },
          }),
          Stream.never,
        ),
    });
  publish(1);
  const container = document.createElement("div");
  container.style.width = "260px";
  await using screen = await render(
    <RegistryContext value={registry}>
      <TeamleadPanel chat leads={atoms} scope={scope} projectId={projectId} openChild={vi.fn()} />
    </RegistryContext>,
    { container },
  );
  await screen.getByText(/TeamLead permissions · Supervised/).click();
  await screen.getByRole("button", { name: "Project default" }).click();
  await screen.getByRole("combobox", { name: "TeamLead permissions" }).click();
  await page.getByRole("option", { name: "Autonomous" }).click();
  await screen.getByRole("checkbox", { name: "Unlimited" }).click();
  const save = screen.getByRole("button", { name: "Save permissions" });
  await expect.element(save).toBeDisabled();
  registry.set(permission, true);
  await expect.element(save).toBeEnabled();
  await save.click();
  const settings = {
    projectId,
    level: "project",
    mode: "autonomous",
    retries: "unlimited",
  } as const;
  expect(calls[0]).toMatchObject({
    scope,
    expectedRevision: 1,
    action: { _tag: "setPermissions", ...settings },
  });
  publish(
    2,
    decodePermissions({
      ...settings,
      limits: bounded.limits!,
      maxParallelism: 2,
      grantedBy: "owner",
      commandId: "grant",
      leadThreadId: scope.leadThreadId,
    }),
  );
  await expect
    .element(screen.getByText(/TeamLead permissions · Autonomous · Project default/))
    .toBeVisible();
  await screen.getByRole("button", { name: "Revoke permissions" }).click();
  expect(calls[1]).toMatchObject({
    scope,
    expectedRevision: 2,
    action: { _tag: "setPermissions", projectId, level: "project", mode: "supervised", retries: 0 },
  });
  publish(
    3,
    decodePermissions({
      ...settings,
      level: "team",
      limits: { ...bounded.limits!, maxTasks: 1 },
      totalTaskCap: null,
      maxParallelism: 2,
      grantedBy: "owner",
      commandId: "team",
      leadThreadId: scope.leadThreadId,
    }),
  );
  await expect
    .element(screen.getByText(/TeamLead permissions · Autonomous · This team/))
    .toBeVisible();
  await screen.getByRole("combobox", { name: "TeamLead permissions" }).click();
  await page.getByRole("option", { name: "Full trust" }).click();
  const cap = screen.getByRole("textbox", { name: "Total task cap" });
  await expect.element(cap).toHaveValue("");
  await cap.fill("22");
  await screen.getByRole("checkbox", { name: /Back up committed work/ }).click();
  await screen.getByRole("textbox", { name: /Backup repository/ }).fill("file:/tmp/fixture.git");
  await save.click();
  expect(calls[2]).toMatchObject({
    expectedRevision: 3,
    action: {
      level: "team",
      mode: "full-trust",
      totalTaskCap: 22,
      backupRepositoryId: "file:/tmp/fixture.git",
    },
  });
});

it("gates a versioned start and exact landing target on live owner state", async () => {
  const { atoms, calls, deferReceipt } = setup();
  const providers = ["codex", "codex-2", "opus", "backup", "disabled"].map((instanceId) =>
    decodeProvider({
      instanceId,
      driver: instanceId.startsWith("codex") ? "codex" : "claudeAgent",
      enabled: instanceId !== "disabled",
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-06-17T00:00:00.000Z",
      models: [{ slug: "claude-opus-5-5", name: "Opus", isCustom: false, capabilities: null }],
    }),
  );
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(serverEnvironment.providersValueAtom(scope.environmentId), providers),
    ],
  });
  registry.mount(serverEnvironment.providersValueAtom(scope.environmentId));
  const publish = (
    revision: number,
    tasks: TeamleadSession["tasks"],
    owed: ReadonlyArray<TeamleadTask["taskId"]> = [],
  ) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: () => Effect.succeed(plan),
      history: () => Effect.succeed({ scope, entries: [], nextBeforeRevision: null }),
      subscribe: (lead) =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope: lead,
            session: {
              scope: lead,
              revision,
              planVersion: 3,
              tasks,
              startApproval: tasks.length ? { planVersion: 3, confirmedBaseSha: baseSha } : null,
            },
            owed,
          }),
          Stream.never,
        ),
    });
  publish(1, []);
  const container = document.createElement("div");
  container.style.width = "260px";
  const openChild = vi.fn();
  await using screen = await render(
    <RegistryContext value={registry}>
      <TeamleadPanel leads={atoms} scope={scope} openChild={openChild} />
    </RegistryContext>,
    { container },
  );
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const row = (text: string) => screen.getByRole("listitem").filter({ hasText: text });
  await button("Review plan").click();
  const start = button("Approve and start");
  await expect.element(start).toBeDisabled();
  await expect.element(screen.getByText(baseSha)).toBeVisible();
  await expect.element(screen.getByText("Plan · v3")).toBeVisible();
  await expect.element(screen.getByText("Add keyboard support")).toBeVisible();
  registry.set(permission, true);
  await expect.element(start).toBeEnabled();
  await start.click();
  await expect.element(start).toBeDisabled();

  expect(calls[0]).toMatchObject({
    scope,
    expectedRevision: 1,
    action: { _tag: "approveAndStart", planVersion: 3, confirmedBaseSha: baseSha },
  });
  const result = { planVersion: 3, taskId: "web", attemptId: "a1", resultSha: "b".repeat(40) };
  const target = {
    result,
    operation: "merge" as const,
    repositoryId: "repo",
    destinationRef: "refs/heads/main",
    destinationTipSha: "c".repeat(40),
  };
  const task = decodeTask({
    taskId: "web",
    currentAttempt: {
      ...result,
      delegationId: "worker",
      child: { environmentId: "owner", threadId: "child" },
      childRunId: "run",
      providerInstanceId: "codex",
      model: "model",
      status: "completed",
      workState: "result_available",
      hasPendingChildRuns: false,
      pendingApproval: null,
      questions: [],
    },
    review: { result, verdict: "approved" },
    acceptedResult: result,
    landingAuthorization: null,
    landingCheck: { target, status: "ready", checkedAt: "2026-10-01T00:00:00.000Z" },
  });
  const finished = { ...task, acceptedResult: null, review: null, landingCheck: null };
  const question = { child: task.currentAttempt!.child!, runId: "run", requestId: "question" };
  const { resultSha: _resultSha, ...attempt } = task.currentAttempt!;
  const pending = (ownership: "lead-answerable" | "human-reserved", running = true) =>
    decodeTask({
      ...finished,
      currentAttempt: {
        ...attempt,
        ...(running && { status: "running", workState: "working" }),
        questions: [{ ...question, blocking: false, status: "pending", ownership }],
      },
    });
  publish(2, [pending("lead-answerable")]);
  await screen.getByText("Build UI · Running").click();
  await expect.element(button("Answer in thread")).toBeVisible();
  await expect.element(button("Take control")).not.toBeInTheDocument();
  await button("Reserve for me").click();
  expect(calls[1]).toMatchObject({
    expectedRevision: 2,
    action: {
      _tag: "reserveQuestion",
      attempt: { taskId: "web", attemptId: "a1", planVersion: 3 },
      question,
    },
  });
  // A question still open after the worker's turn ended is not shown as finished.
  publish(3, [pending("human-reserved", false)]);
  await expect.element(screen.getByText("Build UI · Waiting for an answer")).toBeVisible();
  await button("Release to lead").click();
  expect(calls[2]).toMatchObject({
    expectedRevision: 3,
    action: { _tag: "releaseQuestion", question },
  });
  publish(4, [finished], [finished.taskId]);
  // Without a review gate the lead is asked to review the result.
  await expect
    .element(screen.getByText("Build UI · Finished · Waiting for the lead"))
    .toBeVisible();
  // A held wake leaves the review to a person until they message or resume the lead.
  const panel = (lead?: TeamleadLeadThread, chat = false) => (
    <RegistryContext value={registry}>
      <TeamleadPanel leads={atoms} scope={scope} chat={chat} lead={lead} openChild={openChild} />
    </RegistryContext>
  );
  /** Leaves the panel and returns to it, as switching right-panel surfaces does. */
  const remount = async () => {
    await screen.rerender(<RegistryContext value={registry} />);
    await expect.element(screen.getByText("Needs you", { exact: false })).not.toBeInTheDocument();
    await screen.rerender(panel());
  };
  const heldLead: TeamleadLeadThread = {
    interactionMode: "default",
    runs: [
      {
        status: "queued",
        queueHeld: true,
        userMessageId: MessageId.make(wakeId),
        requestedAt: DateTime.makeUnsafe(0),
        startedAt: null,
      },
    ],
    messages: [],
    turnItems: [],
  };
  const held =
    "The lead's decisions are held. Send the lead a message or choose Resume thread to release them.";
  await screen.rerender(panel(heldLead));
  await expect.element(screen.getByText(held)).toBeVisible();
  await expect.element(screen.getByText("Build UI · Finished · Waiting for you")).toBeVisible();
  await screen.rerender(panel());
  await expect.element(button("Accept result")).not.toBeInTheDocument();
  const notes = screen.getByRole("textbox", { name: "Review notes" });
  await notes.fill("Checked keyboard focus.");
  const receive = deferReceipt();
  await button("Approve review").click();
  expect(calls[3]).toMatchObject({
    expectedRevision: 4,
    action: {
      _tag: "review",
      review: { result, verdict: "approved", summary: "Checked keyboard focus." },
    },
  });
  // Notes edited while the review is saving are not the submitted notes, so they are kept.
  const saving = screen.getByText("Saving…");
  await expect.element(saving).toBeVisible();
  await notes.fill("Also check the tab order.");
  const finishedTask = screen.getByText("Build UI · Finished", { exact: false });
  await finishedTask.click();
  await expect.element(notes).not.toBeInTheDocument();
  await finishedTask.click();
  await remount();
  await expect.element(notes).not.toBeInTheDocument();
  await finishedTask.click();
  await expect.element(notes).toHaveValue("Also check the tab order.");
  receive();
  await expect.element(saving).not.toBeInTheDocument();
  publish(5, [{ ...finished, review: task.review }]);
  const acceptRow = row("Build UI · Review");
  const openReview = acceptRow.getByRole("button", { name: "Build UI · Review" });
  await acceptRow.getByText(result.resultSha.slice(0, 10), { exact: true }).click();
  await expect.element(acceptRow.getByText(result.resultSha, { exact: false })).toBeVisible();
  const accept = acceptRow.getByRole("button", { name: "Accept result", exact: true });
  expect(button("Accept result").all()).toHaveLength(1);
  // The panel is unlocked, so only the kept notes hold acceptance.
  await expect.element(button("Approve review")).toBeEnabled();
  await expect.element(accept).toBeDisabled();
  await expect.element(notes).toHaveValue("Also check the tab order.");
  // Unsaved notes and their hold outlive a switch to another panel surface.
  await remount();
  await expect.element(accept).toBeDisabled();
  await openReview.click();
  await expect.element(notes).toHaveValue("Also check the tab order.");
  await expect.element(accept).toBeDisabled();
  // Another lead's panel keeps its own notes.
  await screen.rerender(
    <RegistryContext value={registry}>
      <TeamleadPanel leads={atoms} scope={otherLead} openChild={openChild} />
    </RegistryContext>,
  );
  await openReview.click();
  await expect.element(notes).toHaveValue("");
  await expect.element(accept).toBeEnabled();
  await remount();
  await openReview.click();
  await expect.element(notes).toHaveValue("Also check the tab order.");
  await notes.fill("");
  await expect.element(accept).toBeEnabled();
  // Unsaved notes hold acceptance even when the task is collapsed.
  for (const draft of ["Recheck the focus order.", "Long notes. ".repeat(1001) + "End"]) {
    await notes.fill(draft);
    await expect.element(accept).toBeDisabled();
    (accept.element() as HTMLButtonElement).click();
    await openReview.click();
    await expect.element(notes).toHaveValue(draft);
    await screen.getByText("Build UI · Manual acceptance required").click();
    await expect.element(notes).not.toBeInTheDocument();
    await expect.element(accept).toBeDisabled();
    await screen.getByText("Build UI · Manual acceptance required").click();
    await expect.element(notes).toHaveValue(draft);
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  }
  expect(calls).toHaveLength(4);
  await notes.fill("  ");
  await expect.element(accept).toBeEnabled();
  // Notes are locked from acceptance until its outcome, so nothing typed meanwhile is lost.
  const typeLate = async () => {
    await expect.element(notes).toBeDisabled();
    (document.activeElement as HTMLElement | null)?.blur();
    (notes.element() as HTMLTextAreaElement).focus();
    await userEvent.keyboard("Late note");
    await expect.element(notes).toHaveValue("  ");
  };
  const refuse = deferReceipt();
  await accept.click();
  expect(calls[4]).toMatchObject({ expectedRevision: 5, action: { _tag: "accept", result } });
  await typeLate();
  refuse(true);
  await expect.element(screen.getByRole("alert")).toBeVisible();
  await expect.element(notes).toBeEnabled();
  await expect.element(button("Approve review")).toBeEnabled();
  // A sent acceptance keeps its notes locked across a surface switch until its outcome.
  const reopen = async () => {
    await remount();
    await openReview.click();
  };
  const refuseAfterSwitch = deferReceipt();
  await accept.click();
  expect(calls[5]).toMatchObject({ expectedRevision: 5, action: { _tag: "accept", result } });
  await reopen();
  await typeLate();
  await expect.element(accept).toBeDisabled();
  refuseAfterSwitch(true);
  await expect.element(notes).toBeEnabled();
  await expect.element(accept).toBeEnabled();
  await screen.rerender(panel(undefined, true));
  await openReview.click();
  const receiveAccept = deferReceipt();
  await accept.click();
  expect(calls[6]).toMatchObject({ expectedRevision: 5, action: { _tag: "accept", result } });
  await typeLate();
  await reopen();
  await typeLate();
  receiveAccept();
  await expect.element(screen.getByText("Syncing…")).toBeVisible();
  await typeLate();
  await reopen();
  await typeLate();
  await screen.rerender(panel(undefined, true));
  publish(6, [task]);
  // Expanding the task keeps one authorization beside the exact target in Needs you.
  const authorizeRow = row("Build UI · Ready for authorization");
  await expect.element(authorizeRow.getByText(target.destinationTipSha)).toBeVisible();
  await expect
    .element(authorizeRow.getByText("Authorization does not run the Git operation."))
    .toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await button("Build UI · Ready for authorization").click();
  await expect.element(button("Authorize target")).toBeEnabled();
  await button("Open worker").click();
  expect(openChild).toHaveBeenCalledWith("child");
  const authorize = button("Authorize target");
  await authorizeRow.getByRole("button", { name: "Authorize target", exact: true }).click();
  await expect.element(authorize).toBeDisabled();
  expect(calls[7]).toMatchObject({
    scope,
    expectedRevision: 6,
    action: { _tag: "authorizeLanding", target },
  });
  publish(7, [
    {
      ...task,
      landingAuthorization: task.landingCheck!.target,
      landingCheck: { ...task.landingCheck!, status: "stale" },
    },
  ]);
  await expect.element(authorize).not.toBeInTheDocument();
  const revoke = button("Revoke authorization");
  await expect.element(revoke).toBeEnabled();
  await revoke.click();
  expect(calls[8]).toMatchObject({
    scope,
    expectedRevision: 7,
    action: { _tag: "revokeLanding", target },
  });
  const firstPush = {
    ...task.landingCheck!.target,
    operation: "push" as const,
    destinationTipSha: null,
  };
  publish(8, [{ ...task, landingCheck: { ...task.landingCheck!, target: firstPush } }]);
  await expect
    .element(screen.getByText("Create this branch only if it does not exist.").first())
    .toBeVisible();
  await row("Build UI · Ready for authorization")
    .getByRole("button", { name: "Authorize once", exact: true })
    .click();
  expect(calls[9]).toMatchObject({
    scope,
    expectedRevision: 8,
    action: { _tag: "authorizeLanding", target: firstPush },
  });
  await screen.rerender(panel());
  await screen.getByText("Build UI · Accepted").click();
  publish(9, [
    {
      ...task,
      landingCheck: { ...task.landingCheck!, target: firstPush },
      landingAuthorization: firstPush,
    },
  ]);
  await expect.element(revoke).toBeEnabled();
  publish(10, [finished]);
  await screen.getByText("Assign reviewer").click();
  await screen.getByRole("combobox", { name: "Provider instance" }).click();
  await expect.element(page.getByRole("option", { name: /^codex-2 / })).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: /^disabled / })).not.toBeInTheDocument();
  await page
    .getByRole("option", { name: /^backup · claude-opus-5-5.*Cross-provider review/ })
    .click();
  await button("Approve and assign").click();
  const policy = {
    providerInstanceId: "backup",
    model: "claude-opus-5-5",
    autoAccept: false,
  } as const;
  expect(calls[10]).toMatchObject({
    expectedRevision: 10,
    action: { _tag: "attachReviewer", result, policy },
  });
  publish(11, [decodeTask({ ...finished, reviewGate: { policy, status: "running" } })]);
  await expect.element(button("Approve review")).not.toBeInTheDocument();
  await expect.element(button("Accept result")).not.toBeInTheDocument();
  await button("Revoke review").click();
  expect(calls[11]).toMatchObject({
    expectedRevision: 11,
    action: { _tag: "revokeReviewer", attempt: { attemptId: "a1" } },
  });
  publish(12, [decodeTask({ ...finished, reviewGate: { policy, status: "revoked" } })]);
  await expect.element(button("Build UI · Review blocked")).toBeVisible();
  await screen.getByText("Assign reviewer").click();
  const assign = button("Approve and assign");
  await expect.element(assign).toBeEnabled();
  const waive = button("Accept without independent review");
  await expect.element(waive).toBeEnabled();
  publish(13, [
    decodeTask({
      ...finished,
      reviewGate: { policy, status: "blocked", reasonCode: "missing-verdict" },
    }),
  ]);
  await expect
    .element(screen.getByText("The reviewer did not submit a valid verdict for this commit."))
    .toBeVisible();
  await waive.click();
  expect(calls[12]).toMatchObject({
    expectedRevision: 13,
    action: { _tag: "acceptWithoutReview", result },
  });
  publish(14, [
    decodeTask({ ...finished, acceptedResult: result, reviewGate: { policy, status: "waived" } }),
  ]);
  await expect
    .element(screen.getByText("Accepted by the user without independent review"))
    .toBeVisible();
  await expect.element(button("Revoke review")).not.toBeInTheDocument();
  await expect.element(waive).not.toBeInTheDocument();
  await expect.element(button("Halt")).not.toBeInTheDocument();
  // A held wake holds nothing the lead already received.
  publish(15, [finished]);
  await screen.rerender(panel(heldLead));
  await expect
    .element(screen.getByText("Build UI · Finished · Waiting for the lead"))
    .toBeVisible();
  await expect.element(screen.getByText(held)).not.toBeInTheDocument();
  const leadTurn = (status: "running" | "failed"): TeamleadLeadThread => ({
    ...heldLead,
    runs: [{ ...heldLead.runs[0]!, status, queueHeld: false, startedAt: DateTime.makeUnsafe(1) }],
  });
  await screen.rerender(panel(leadTurn("running"), true));
  await expect.element(button("Build UI · Review")).not.toBeInTheDocument();
  await screen.rerender(panel(leadTurn("failed"), true));
  await button("Build UI · Review").click();
  // Notes left unchanged until their review is saved are cleared.
  await notes.fill("Recheck after the waiver.");
  const receiveChanges = deferReceipt();
  await button("Request changes").click();
  expect(calls[13]).toMatchObject({
    expectedRevision: 15,
    action: {
      _tag: "review",
      review: { result, verdict: "changes-requested", summary: "Recheck after the waiver." },
    },
  });
  receiveChanges();
  await expect.element(screen.getByText("Saving…")).not.toBeInTheDocument();
  await expect.element(notes).toHaveValue("");
  publish(16, [decodeTask({ ...finished, reviewGate: { policy, status: "revoked" } })]);
  await screen.getByText("Assign reviewer").click();
  await expect.element(assign).toBeEnabled();
  registry.set(readerAtom, null);
  await expect.element(assign).toBeDisabled();
  await expect.element(waive).toBeDisabled();
  expect(calls).toHaveLength(14);
  await screen.unmount();
  registry.dispose();
});

it("keeps the current plan available while reviewing revisions and team controls in chat", async () => {
  const { atoms, calls } = setup();
  const provider = decodeProvider({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: ["model", "other", "unknown"].map((slug) => ({
      slug,
      name: slug,
      isCustom: false,
      capabilities:
        slug === "unknown"
          ? null
          : {
              optionDescriptors: [
                {
                  type: "select",
                  id: "depth",
                  label: "Depth",
                  role: "reasoning",
                  options: [
                    { id: "high", label: "High" },
                    { id: "low", label: "Low", isDefault: true },
                  ],
                },
              ],
            },
    })),
  });
  const providers = serverEnvironment.providersValueAtom(scope.environmentId);
  const registry = AtomRegistry.make({ initialValues: [Atom.initialValue(providers, [provider])] });
  registry.mount(providers);
  const first = plan.tasks[0]!;
  const revision = decodePlan({
    ...plan,
    brief: "Update keyboard support. " + "Keep focus in the dialog. ".repeat(14),
    version: 4,
    tasks: [
      { ...first, reviewer: { providerInstanceId: "codex", model: "other", autoAccept: false } },
      {
        ...first,
        taskId: "test",
        title: "Verify focus",
        brief: "Test keyboard navigation. ".repeat(25),
        dependsOn: ["web"],
        worker: { ...first.worker, model: "unknown" },
      },
    ],
  });
  const worker = {
    planVersion: 4,
    taskId: "web",
    attemptId: "worker",
    delegationId: "worker",
    child: { environmentId: "owner", threadId: "child" },
    childRunId: "run",
    providerInstanceId: "codex",
    model: "model",
    status: "running",
    workState: "working",
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
  } as const;
  const started = decodeTask({
    taskId: "web",
    currentAttempt: worker,
    review: null,
    acceptedResult: null,
    landingCheck: null,
    landingAuthorization: null,
  });
  const publish = (version: number, step: number, halted = false) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: ({ planVersion }) => Effect.succeed(planVersion === 4 ? revision : plan),
      history: () => Effect.never,
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            session: {
              scope,
              revision: step,
              planVersion: version,
              halted,
              ...(version === 3 && { proposedPlanVersion: 4 }),
              tasks: version === 4 ? [started] : [],
              startApproval: { planVersion: version, confirmedBaseSha: baseSha },
            },
          }),
          Stream.never,
        ),
    });
  publish(3, 6);
  registry.set(permission, true);
  const container = document.createElement("div");
  container.style.width = "270px";
  const panel = (effort: string) => (
    <RegistryContext value={registry}>
      <TeamleadPanel
        chat
        leads={atoms}
        scope={scope}
        lead={{
          interactionMode: "default",
          runs: [],
          messages: [],
          turnItems: [],
          subagents: [
            {
              id: NodeId.make("worker"),
              modelSelection: {
                instanceId: provider.instanceId,
                model: "model",
                options: [{ id: "depth", value: "high" }],
              },
            },
          ],
        }}
        selection={{
          instanceId: provider.instanceId,
          model: "model",
          options: [{ id: "depth", value: effort }],
        }}
        openChild={vi.fn()}
      />
    </RegistryContext>
  );
  await using screen = await render(panel("high"), { container });
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const preview = screen.getByText(/^Update keyboard support.+…$/);
  await preview.click();
  await expect.element(screen.getByText(revision.brief.trim(), { exact: true })).toBeVisible();
  await expect.element(preview).not.toBeVisible();
  await expect.element(screen.getByText("Plan · v3")).toBeVisible();
  const models = screen.getByRole("table", { name: "Models" });
  for (const text of ["High · Configured", "High · Inherited", "Low · Default", "Unavailable"])
    await expect.element(models.getByText(text)).toBeVisible();
  await expect.element(screen.getByText("Depends on")).toBeVisible();
  await expect.element(screen.getByText(/Test keyboard navigation/)).not.toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await button("Approve and start").click();
  expect(calls[0]).toMatchObject({
    expectedRevision: 6,
    action: { _tag: "approveAndStart", planVersion: 4, confirmReviewers: true },
  });
  publish(4, 7);
  await expect.element(button("Review proposal")).not.toBeInTheDocument();
  await screen.getByText("Plan · v4").click();
  await expect.element(preview).toBeVisible();
  await screen.rerender(panel("low"));
  await expect.element(models.getByText("Low · Configured")).toBeVisible();
  await expect.element(models.getByText("High · Inherited")).toBeVisible();
  await button("Halt").click();
  expect(calls[1]).toMatchObject({ expectedRevision: 7, action: { _tag: "halt", planVersion: 4 } });
  publish(4, 8, true);
  await button("Resume").click();
  expect(calls[2]).toMatchObject({
    expectedRevision: 8,
    action: { _tag: "resume", planVersion: 4 },
  });
});

it("tracks the current acceptance in narrow chat with the panel closed across refresh and replay", async () => {
  const { atoms, calls } = setup();
  const registry = AtomRegistry.make();
  const updates = Promise.withResolvers<(update: TeamleadUpdate) => void>();
  const refreshed = Promise.withResolvers<TeamleadSnapshot>();
  registry.set(readerAtom, {
    snapshot: () => Effect.promise(() => refreshed.promise),
    plan: () => Effect.succeed(plan),
    history: () => Effect.never,
    subscribe: () =>
      Stream.callback<TeamleadUpdate>((queue) =>
        Effect.sync(() => updates.resolve((update) => Queue.offerUnsafe(queue, update))),
      ),
  });
  registry.set(permission, true);
  const container = document.createElement("div");
  container.style.width = "260px";
  await using screen = await render(
    <RegistryContext value={registry}>
      <TeamleadPanel chat leads={atoms} scope={scope} openChild={vi.fn()} />
    </RegistryContext>,
    { container },
  );
  const region = () => container.querySelector('[aria-live="polite"]');
  const initial = region();
  expect(initial).not.toBeNull();
  const result = { planVersion: 3, taskId: "web", attemptId: "worker", resultSha: "b".repeat(40) };
  const identity = { runId: "run", branch: "feature", driver: "codex", model: "model" };
  const attempt = {
    ...result,
    resultIdentity: identity,
    delegationId: "worker",
    child: { environmentId: "owner", threadId: "worker" },
    childRunId: "run",
    providerInstanceId: "codex",
    model: "model",
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
  } as const;
  const summary = "Added keyboard navigation. Risk: focus may escape the menu.";
  const gate = {
    status: "settled",
    policy: { providerInstanceId: "other", model: "review", autoAccept: true },
    target: { ...result, ...identity },
    reviewer: {
      ...attempt,
      providerInstanceId: "other",
      model: "review",
      attemptId: "review",
      delegationId: "reviewer",
      child: { environmentId: "owner", threadId: "review" },
      verdict: { verdict: "approved", resultSha: result.resultSha, summary, checksNotRun: null },
    },
  } as const;
  const reviewed = {
    taskId: "web",
    currentAttempt: attempt,
    review: { result, verdict: "approved", reviewerDelegationId: "reviewer", summary },
    acceptedResult: null,
    landingAuthorization: null,
    landingCheck: null,
    reviewGate: gate,
  } as const;
  const snapshot = (revision: number, task: unknown): TeamleadSnapshot => ({
    _tag: "snapshot",
    scope,
    session: {
      scope,
      revision,
      planVersion: 3,
      startApproval: { planVersion: 3, confirmedBaseSha: baseSha },
      tasks: [decodeUnknownTask(task)],
    },
  });
  const publish = await updates.promise;
  const accept = screen.getByRole("button", { name: "Accept result", exact: true });
  const missing = "Safari tests could not run.";
  const hold = {
    ...reviewed,
    currentAttempt: { ...attempt, control: "user" },
    reviewGate: {
      ...gate,
      reviewer: { ...gate.reviewer, verdict: { ...gate.reviewer.verdict, checksNotRun: missing } },
    },
  };
  publish({
    ...snapshot(1, hold),
    decisions: [
      {
        messageId: MessageId.make("first"),
        taskId: plan.tasks[0]!.taskId,
        operation: "merge",
        status: "applied",
        pullNumber: 19,
        destination: "refs/heads/main",
      },
      {
        messageId: MessageId.make("second"),
        taskId: plan.tasks[0]!.taskId,
        operation: "merge",
        status: "pending",
        pullNumber: 21,
        destination: "refs/heads/main",
      },
    ],
  });
  await expect
    .element(screen.getByText("Build UI · Merge #19 main · Applied", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByText("Build UI · Merge #21 main · Pending", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(missing).first()).toBeVisible();
  await expect.element(accept).toBeEnabled();
  expect(region()).toBe(initial);
  expect(region()?.textContent).toContain("Needs you · 1");
  expect(container.innerText).toContain(summary);
  expect(container.innerText).toContain("Approved · Needs your acceptance");
  expect(container.innerText).toContain("Approved");
  expect(container.innerText).toContain("Landing is separate.");
  expect(container.innerText).not.toContain("Automatically accepted");
  await expect.element(screen.getByRole("button", { name: /Release control/ })).toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await accept.click();
  expect(calls).toMatchObject([{ expectedRevision: 1, action: { _tag: "accept", result } }]);
  await expect.element(accept).toBeDisabled();
  refreshed.resolve(
    snapshot(2, {
      ...hold,
      currentAttempt: attempt,
      acceptedResult: result,
      acceptance: { result, source: "manual" },
    }),
  );
  await expect.element(accept).not.toBeInTheDocument();
  expect(container.innerText).toContain("Manually accepted");
  expect(region()).toBe(initial);
  expect(region()?.textContent).toBe("");
  const check = { id: "git:diff", kind: "check" };
  const rerun = (passed: boolean, delivery?: string) => ({
    ...reviewed,
    acceptedResult: result,
    acceptance: { result, source: "manual" },
    review: { ...reviewed.review, revision: 1, requiredChecks: [check.id], delivery: "branch" },
    reviewGate: {
      ...gate,
      reviewer: {
        ...gate.reviewer,
        verdict: {
          ...gate.reviewer.verdict,
          checksNotRun: [{ id: check.id, reason: "Worker disconnected" }],
        },
      },
    },
    verification: {
      status: passed ? "verified" : "incomplete",
      outstanding: passed ? [] : [check.id],
      run: {
        sequence: 1,
        status: passed ? "passed" : "running",
        requested: [check],
        covered: passed ? [{ id: check.id }] : [],
        target: {
          scope,
          repositoryId: "host/org/repo",
          inputsDigest: "same",
          dependencyDigest: null,
          required: [check],
          result,
          workerRunId: "run",
          reviewerDelegationId: "reviewer",
          reviewerRunId: "run",
          reviewRevision: 1,
        },
      },
    },
    ...(delivery && { deliveryOutcome: { result, grantCommandId: "grant", status: delivery } }),
  });
  publish(snapshot(3, rerun(false)));
  await expect.element(screen.getByText(/Rechecking · git:diff/)).toBeVisible();
  expect(accept.all()).toHaveLength(0);
  publish(snapshot(4, rerun(true, "confirmation-required")));
  await expect
    .element(screen.getByText(/Checks passed on rerun. Confirm publication to push/).first())
    .toBeVisible();
  publish(snapshot(5, rerun(true, "pushed")));
  await expect
    .element(screen.getByText(/Checks verified · git:diff · Branch pushed/))
    .toBeVisible();
  expect(container.innerText).toContain("Manually accepted");
  expect(container.innerText).not.toContain("Needs you");
  expect(container.innerText).not.toContain("Confirm publication");
  expect(accept.all()).toHaveLength(0);
  publish(snapshot(6, { ...reviewed, reviewGate: { ...gate, status: "running" }, review: null }));
  await expect.element(screen.getByText(/Reviewing/).first()).toBeVisible();
  publish(
    snapshot(7, {
      ...reviewed,
      acceptedResult: result,
      acceptance: { result, source: "automatic" },
    }),
  );
  await expect.element(screen.getByText(/Team complete/)).toBeVisible();
  expect(container.innerText).toContain("Automatically accepted");
  expect(container.innerText).not.toContain("Needs you");
  expect(accept.all()).toHaveLength(0);
  await screen.getByText("Team · 1").click();
  await screen.getByText(/Build UI\s+· Automatically accepted/).click();
  expect(accept.all()).toHaveLength(0);
  const revisions: number[] = [];
  const unsubscribe = registry.subscribe(atoms.stateAtom(scope), (state) => {
    if (state.snapshot?.session) revisions.push(state.snapshot.session.revision);
  });
  publish(snapshot(1, hold));
  publish(
    snapshot(8, {
      ...reviewed,
      currentAttempt: { ...attempt, attemptId: "replacement" },
      review: { ...reviewed.review, result: { ...result, attemptId: "replacement" } },
    }),
  );
  await expect
    .element(screen.getByRole("button", { name: "Build UI · Review out of date" }))
    .toBeVisible();
  unsubscribe();
  expect(revisions).toContain(8);
  expect(revisions).not.toContain(1);
  expect(accept.all()).toHaveLength(0);
  expect(container.innerText).not.toContain(summary);
  expect(container.innerText).not.toContain("Automatically accepted");
  expect(region()).toBe(initial);
  const replacement = { ...result, attemptId: "replacement" };
  publish(
    snapshot(9, {
      ...reviewed,
      currentAttempt: { ...attempt, ...replacement },
      review: { ...reviewed.review, result: replacement },
      reviewGate: {
        ...gate,
        target: { ...gate.target, ...replacement },
        policy: { ...gate.policy, autoAccept: false },
      },
    }),
  );
  await expect.element(accept).toBeEnabled();
  expect(container.innerText).toContain("All required checks ran.");
  expect(accept.all()).toHaveLength(1);
  await accept.click();
  expect(calls[1]).toMatchObject({
    expectedRevision: 9,
    action: { _tag: "accept", result: replacement },
  });
});

it("compares limits, declines or approves a pending proposal and keeps verdicts visible when a proposal is stale", async () => {
  const { atoms, calls } = setup();
  const provider = decodeProvider({
    instanceId: "codex",
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-06-17T00:00:00.000Z",
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
  });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(serverEnvironment.providersValueAtom(scope.environmentId), [provider]),
    ],
  });
  registry.mount(serverEnvironment.providersValueAtom(scope.environmentId));
  const pair = { providerInstanceId: "codex", model: "model" };
  const effort = { id: "reasoningEffort", value: "high" };
  const policy = { ...pair, autoAccept: true };
  const proposal = (version: number) =>
    decodePlan({
      ...plan,
      version,
      brief: "New objective",
      limits: {
        workers: [pair],
        reviewers: [pair, { ...pair, effort }],
        maxTasks: 4,
        correctionCycles: 1,
        requireReview: true,
        reviewIndependence: "same-model",
        autoAccept: true,
      },
      tasks: [{ ...plan.tasks[0]!, reviewer: policy }],
    });
  const result = { planVersion: 2, taskId: "web", attemptId: "worker", resultSha: "b".repeat(40) };
  const attempt = {
    ...result,
    delegationId: "worker",
    child: null,
    childRunId: null,
    providerInstanceId: "codex",
    model: "model",
    status: "completed",
    workState: "result_available",
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
  } as const;
  const publish = (
    revision: number,
    planVersion: number,
    proposedPlanVersion: number,
    recorded = true,
    changes: Partial<Record<keyof TeamleadTask, unknown>> = {},
  ) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: ({ planVersion: version }) => Effect.succeed(version === 3 ? plan : proposal(version)),
      history: () => Effect.succeed({ scope, entries: [], nextBeforeRevision: null }),
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            session: {
              scope,
              revision,
              planVersion,
              proposedPlanVersion,
              startApproval: { planVersion, confirmedBaseSha: baseSha },
              tasks: [
                decodeUnknownTask({
                  taskId: "web",
                  currentAttempt: attempt,
                  review: { result, verdict: "approved", summary: "Checked the work." },
                  reviewGate: {
                    policy: { ...policy, model: "another" },
                    status: "settled",
                    ...(recorded && { independence: "same-provider" }),
                  },
                  acceptedResult: result,
                  landingCheck: null,
                  landingAuthorization: null,
                  ...changes,
                }),
              ],
            },
          }),
          Stream.never,
        ),
    });
  publish(10, 3, 4);
  const container = document.createElement("div");
  container.style.width = "260px";
  const openSetup = vi.fn();
  await using screen = await render(
    <RegistryContext value={registry}>
      <TeamleadPanel
        leads={atoms}
        scope={scope}
        openChild={vi.fn()}
        setup={{ actionName: "Setup Worktree", fileName: "teamlead.json" }}
        openSetup={openSetup}
      />
    </RegistryContext>,
    { container },
  );
  registry.set(permission, true);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const row = (text: string) => screen.getByRole("listitem").filter({ hasText: text });
  // During a revision the setup warning leads to the proposal that would start without setup.
  await button("Setup not imported").click();
  await expect.element(screen.getByText("Proposal · v4")).toHaveFocus();
  await row("Setup not imported")
    .getByRole("button", { name: "Open project actions", exact: true })
    .click();
  expect(openSetup).toHaveBeenCalledOnce();
  await button("Review proposal").click();
  await expect.element(screen.getByText("Proposal · v4")).toBeVisible();
  for (const label of [
    "Changed limits",
    "Minimum review independence",
    "Allowed workers",
    "Allowed reviewers",
    "Max tasks",
    "Correction cycles per task",
    "Automatic acceptance",
  ])
    await expect.element(screen.getByText(label, { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Same-model review, chosen in the approval").first())
    .toBeVisible();
  await expect
    .element(screen.getByText("On, after approval if every required check ran"))
    .toBeVisible();
  await screen.getByText("Same-provider review, different model").click();
  await expect.element(screen.getByText("Checked the work.")).toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await button("Decline").click();
  expect(calls[0]).toMatchObject({
    expectedRevision: 10,
    action: { _tag: "declineProposal", planVersion: 4 },
  });
  publish(11, 3, 5);
  await expect.element(screen.getByText("Proposal · v5")).toBeVisible();
  await button("Review proposal").click();
  await expect.element(screen.getByText(baseSha).last()).toBeVisible();
  await button("Approve and start").click();
  expect(calls[1]).toMatchObject({
    expectedRevision: 11,
    action: {
      _tag: "approveAndStart",
      planVersion: 5,
      confirmedBaseSha: baseSha,
      confirmReviewers: true,
    },
  });
  publish(12, 5, 4, false);
  await expect
    .element(screen.getByText("This proposal is out of date. Ask the lead to propose again."))
    .toBeVisible();
  await expect.element(button("Approve and start")).not.toBeInTheDocument();
  await expect.element(button("Review proposal")).not.toBeInTheDocument();
  await expect.element(button("Decline")).toBeEnabled();
  await expect.element(screen.getByText("Independence not recorded")).toBeVisible();
  await expect.element(screen.getByText("Checked the work.")).toBeVisible();
  // A held approval is accepted from its Review row, with the unrun checks beside it.
  const unrun = "vp run check:changed exited 1.";
  publish(13, 5, 4, true, {
    review: { result, verdict: "approved", reviewerDelegationId: "reviewer" },
    reviewGate: {
      policy: { ...policy, model: "another" },
      status: "settled",
      independence: "same-provider",
      reviewer: {
        ...attempt,
        attemptId: "review",
        delegationId: "reviewer",
        verdict: {
          resultSha: result.resultSha,
          verdict: "approved",
          summary: "Good.",
          checksNotRun: unrun,
        },
      },
    },
    acceptedResult: null,
  });
  const held = row("Build UI · Review");
  await expect.element(held.getByText(unrun)).toBeVisible();
  await held.getByText(result.resultSha.slice(0, 10), { exact: true }).click();
  await expect.element(held.getByText(result.resultSha, { exact: false })).toBeVisible();
  await held.getByRole("button", { name: "Accept result", exact: true }).click();
  expect(calls[2]).toMatchObject({ expectedRevision: 13, action: { _tag: "accept", result } });
  // The collapsed task reads Landed only once TeamLead recorded landing this result.
  const landing = (state: "claimed" | "landed") => ({
    landingCheck: {
      target: {
        result,
        operation: "merge",
        repositoryId: "repo",
        destinationRef: "refs/heads/main",
        destinationTipSha: "c".repeat(40),
      },
      status: "stale",
      checkedAt: "2026-10-01T00:00:00.000Z",
      landing: { sha: "d".repeat(40), state },
    },
  });
  publish(14, 5, 4, true, landing("claimed"));
  await expect.element(screen.getByText(/^Build UI\s+· Accepted ·/)).toBeVisible();
  publish(15, 5, 4, true, landing("landed"));
  await expect.element(screen.getByText(/^Build UI\s+· Landed ·/)).toBeVisible();
  publish(16, 5, 4, true, {
    review: null,
    acceptedResult: null,
    reviewGate: { policy, status: "revoked" },
  });
  await screen.getByText("Assign reviewer").click();
  await screen.getByRole("combobox", { name: "Provider instance" }).click();
  await page.getByRole("option", { name: /reasoningEffort.*high/ }).click();
  await button("Approve and assign").click();
  expect(calls[3]).toMatchObject({
    action: { _tag: "attachReviewer", policy: { ...policy, effort } },
  });
  await screen.unmount();
  registry.dispose();
});

it("opens a correction limit from Needs you, sends retry notes and keeps the superseded worker accessible", async () => {
  const { atoms, calls } = setup();
  const registry = AtomRegistry.make();
  const pair = { providerInstanceId: "codex", model: "model" };
  const policy = { ...pair, autoAccept: false };
  const approved = decodePlan({
    ...plan,
    limits: {
      workers: [pair],
      reviewers: [pair],
      maxTasks: 4,
      correctionCycles: 1,
      requireReview: true,
      reviewIndependence: "same-model",
      autoAccept: false,
    },
    tasks: [{ ...plan.tasks[0]!, reviewer: policy }],
  });
  const from = { planVersion: 3, taskId: "web", attemptId: "original" };
  const result = { ...from, attemptId: "correction", resultSha: "b".repeat(40) };
  const worker = {
    ...pair,
    childRunId: "run",
    status: "completed" as const,
    workState: "result_available" as const,
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
  };
  const task = decodeTask({
    taskId: "web",
    failureCount: 1,
    rejectionCount: 2,
    currentAttempt: {
      ...worker,
      ...result,
      delegationId: "second",
      child: null,
      correction: { from, resultSha: baseSha, by: "lead" },
    },
    review: {
      result,
      revision: 13,
      reviewerDelegationId: "reviewer",
      verdict: "changes-requested",
      summary: "Missing coverage.",
    },
    diagnosis: {
      reviewRevision: 13,
      attemptId: result.attemptId,
      occurrences: 2,
      open: [
        {
          area: "keyboard",
          invariant: "focus",
          count: 2,
          original: "Focus lost",
          lastFailure: 13,
          reproductions: ["tab"],
          tried: [],
        },
      ],
      recent: [],
    },
    reviewGate: {
      policy,
      status: "settled",
      independence: "same-model",
      reviewer: {
        ...worker,
        ...result,
        attemptId: "review",
        delegationId: "reviewer",
        child: null,
        verdict: {
          resultSha: result.resultSha,
          verdict: "changes-requested",
          summary: "Missing coverage.",
          checksNotRun: null,
          analysis: {
            cause: "Focus reset",
            reproduce: "Press Tab",
            previous: "Tab skipped",
            evidence: "Tab test failed",
            strategy: {
              id: "tab",
              change: "Restore focus",
              why: "Keep keyboard access",
              expected: "Tab advances",
            },
          },
        },
      },
    },
    acceptedResult: null,
    landingCheck: null,
    landingAuthorization: null,
  });
  const predecessor = decodeTask({
    ...task,
    currentAttempt: {
      ...worker,
      ...from,
      delegationId: "first",
      child: { environmentId: "owner", threadId: "prior" },
      resultSha: baseSha,
      supersededBy: "correction",
    },
  });
  registry.set(readerAtom, {
    snapshot: () => Effect.never,
    plan: () => Effect.succeed(approved),
    history: () =>
      Effect.succeed({
        scope,
        entries: [
          {
            revision: 11,
            at: "2026-06-17T00:00:00.000Z",
            change: { _tag: "attempt", attempt: predecessor.currentAttempt! },
          },
        ],
        nextBeforeRevision: null,
      }),
    subscribe: () =>
      Stream.concat(
        Stream.succeed<TeamleadUpdate>({
          _tag: "snapshot",
          scope,
          session: {
            scope,
            revision: 13,
            planVersion: 3,
            startApproval: { planVersion: 3, confirmedBaseSha: baseSha },
            tasks: [task],
          },
        }),
        Stream.never,
      ),
  });
  const container = document.createElement("div");
  container.style.width = "260px";
  const openChild = vi.fn();
  const surface = (chat: boolean) => (
    <RegistryContext value={registry}>
      <TeamleadCorrectionStatus leads={atoms} scope={scope} />
      <TeamleadPanel chat={chat} leads={atoms} scope={scope} openChild={openChild} />
    </RegistryContext>
  );
  await using screen = await render(surface(true), { container });
  registry.set(permission, true);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await expect
    .element(screen.getByRole("status").filter({ hasText: "Correction limit reached" }))
    .toBeVisible();
  await button("Build UI · Correction limit reached").click();
  await screen.getByText("Correction history").click();
  await expect.element(screen.getByText("keyboard · focus × 2")).toBeVisible();
  await expect.element(screen.getByText(/Restore focus/)).toBeVisible();
  await expect.element(button("Build UI · Changes requested")).not.toBeInTheDocument();
  for (const label of ["Correction of attempt original", "Failures 1 of 1", "Rejections 2 of 1"])
    await expect.element(screen.getByText(label)).toBeVisible();
  await screen
    .getByRole("textbox", { name: "Notes for the next attempt" })
    .fill("  Add keyboard coverage.  ");
  await screen.rerender(surface(false));
  await button("Build UI · Correction limit reached").click();
  await expect
    .element(screen.getByRole("textbox", { name: "Notes for the next attempt" }))
    .toHaveValue("  Add keyboard coverage.  ");
  await screen.getByText("History", { exact: true }).click();
  await expect.element(screen.getByText("Superseded by attempt correction")).toBeVisible();
  await button("Open worker").click();
  expect(openChild).toHaveBeenCalledWith("prior");
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await screen.rerender(surface(true));
  await button("Build UI · Correction limit reached").click();
  await button("Request correction").click();
  expect(calls).toMatchObject([
    {
      expectedRevision: 13,
      action: {
        _tag: "retry",
        attempt: { ...from, attemptId: "correction" },
        notes: "Add keyboard coverage.",
      },
    },
  ]);
  registry.set(readerAtom, {
    snapshot: () => Effect.never,
    plan: () => Effect.succeed(approved),
    history: () => Effect.never,
    subscribe: () =>
      Stream.concat(
        Stream.succeed<TeamleadUpdate>({
          _tag: "snapshot",
          scope,
          session: {
            scope,
            revision: 14,
            planVersion: 3,
            startApproval: { planVersion: 3, confirmedBaseSha: baseSha },
            permissions: decodePermissions({
              projectId: "project",
              level: "team",
              mode: "full-trust",
              retries: "unlimited",
              totalTaskCap: null,
              limits: approved.limits!,
              maxParallelism: 2,
              grantedBy: "owner",
              commandId: "unlimited",
              leadThreadId: scope.leadThreadId,
            }),
            tasks: [task],
          },
        }),
        Stream.never,
      ),
  });
  await expect
    .element(screen.getByRole("status").filter({ hasText: "Retry scheduled" }))
    .toBeVisible();
  await expect.element(button("Request correction")).not.toBeInTheDocument();
  await expect.element(button("Build UI · Correction limit reached")).not.toBeInTheDocument();
  await screen.rerender(surface(false));
  await expect.element(screen.getByText("Retry scheduled").first()).toBeVisible();
  await screen.unmount();
  registry.dispose();
});

it("shows a held dependent's conflicting files in Needs you and offers a retry when prerequisites changed", async () => {
  const { atoms, calls } = setup();
  const registry = AtomRegistry.make();
  const worker = plan.tasks[0]!.worker;
  const spec = (taskId: string, title: string, dependsOn: string[]) => ({
    taskId,
    title,
    brief: title,
    dependsOn,
    worker,
  });
  const stacked = decodePlan({
    ...plan,
    tasks: [
      spec("left", "Left", []),
      spec("right", "Right", []),
      spec("web", "Build UI", ["left", "right"]),
      spec("docs", "Write docs", ["left"]),
      spec("site", "Build site", ["left"]),
      spec("api", "Build API", ["left"]),
    ],
  });
  const ref = (taskId: string, sha: string) => ({
    planVersion: 3,
    taskId,
    attemptId: taskId + "-1",
    resultSha: sha.repeat(40),
  });
  const completed = (result: ReturnType<typeof ref>) => ({
    ...result,
    delegationId: result.attemptId,
    child: null,
    childRunId: "run",
    providerInstanceId: "codex",
    model: "model",
    status: "completed" as const,
    workState: "result_available" as const,
    hasPendingChildRuns: false,
    pendingApproval: null,
    questions: [],
  });
  const accepted = (result: ReturnType<typeof ref>) =>
    decodeTask({
      taskId: result.taskId,
      currentAttempt: completed(result),
      review: { result, verdict: "approved" },
      acceptedResult: result,
      landingCheck: null,
      landingAuthorization: null,
    });
  const left = ref("left", "b");
  const right = ref("right", "c");
  const conflict = {
    inputs: [left, right],
    planBaseSha: baseSha,
    inputTaskId: "right",
    reason: "conflict" as const,
    files: [
      "apps/web/src/components/chat/a-very-long-component-file-name-that-wraps.tsx",
      "README.md",
    ],
    fileCount: 25,
  };
  const docs = ref("docs", "d");
  const tasks = [
    accepted(left),
    accepted(right),
    decodeTask({
      taskId: "web",
      currentAttempt: null,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      inputConflict: conflict,
    }),
    decodeTask({
      taskId: "docs",
      currentAttempt: {
        ...completed(docs),
        baseSha: left.resultSha,
        inputs: { results: [ref("left", "e")], planBaseSha: baseSha, digest: "f".repeat(64) },
      },
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      inputsChanged: true,
    }),
    decodeTask({
      taskId: "site",
      currentAttempt: null,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      inputConflict: {
        inputs: [left],
        planBaseSha: baseSha,
        inputTaskId: "left",
        reason: "incomplete-history",
        files: [],
        fileCount: 0,
      },
    }),
    // A single prerequisite that conflicts with the plan's starting commit.
    decodeTask({
      taskId: "api",
      currentAttempt: null,
      review: null,
      acceptedResult: null,
      landingCheck: null,
      landingAuthorization: null,
      inputConflict: {
        inputs: [left],
        planBaseSha: baseSha,
        inputTaskId: "left",
        reason: "conflict",
        files: ["shared.txt"],
        fileCount: 1,
      },
    }),
  ];
  const publish = (revision: number) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: () => Effect.succeed(stacked),
      history: () =>
        Effect.succeed(
          decodeHistory({
            scope,
            entries: [
              {
                revision: 8,
                at: "2026-06-17T00:00:00.000Z",
                change: { _tag: "inputConflict", taskId: "web", conflict },
              },
              {
                revision: 7,
                at: "2026-06-17T00:00:00.000Z",
                change: { _tag: "inputsChanged", taskIds: ["docs", "site"] },
              },
            ],
            nextBeforeRevision: null,
          }),
        ),
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            session: {
              scope,
              revision,
              planVersion: 3,
              startApproval: { planVersion: 3, confirmedBaseSha: baseSha },
              tasks,
            },
          }),
          Stream.never,
        ),
    });
  publish(9);

  const container = document.createElement("div");
  container.style.width = "260px";
  await using screen = await render(
    <RegistryContext value={registry}>
      <TeamleadPanel leads={atoms} scope={scope} openChild={() => {}} />
    </RegistryContext>,
    { container },
  );
  registry.set(permission, true);
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  const needsYou = screen
    .getByRole("listitem")
    .filter({ hasText: "Build UI · Prerequisites conflict" });
  await expect.element(needsYou).toBeVisible();
  await expect
    .element(
      needsYou.getByText(
        "Git cannot combine the accepted result of right cleanly with the starting commit and the prerequisites before it.",
      ),
    )
    .toBeVisible();
  await expect.element(needsYou.getByText("README.md")).toBeVisible();
  await expect.element(needsYou.getByText("23 more files")).toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "Team · 6 · Waiting for the lead" }))
    .toBeVisible();
  await button("Build UI · Prerequisites conflict").click();
  await expect
    .element(screen.getByText(/depends on one of the conflicting tasks and merges the result/))
    .toBeVisible();
  await expect.element(button("Check again")).not.toBeInTheDocument();
  const base = screen
    .getByRole("listitem")
    .filter({ hasText: "Build API · Prerequisites conflict" });
  await expect
    .element(
      base.getByText(
        "Git cannot combine the accepted result of left cleanly with the plan's starting commit.",
      ),
    )
    .toBeVisible();
  await button("Build API · Prerequisites conflict").click();
  await expect
    .element(
      screen.getByText(
        /^The task starts when its prerequisites or the starting commit change\. Approve a plan with a starting commit that the result of left applies to/,
      ),
    )
    .toBeVisible();
  await button("Write docs · Prerequisites changed").click();
  await expect
    .element(screen.getByText(/^Its prerequisite results changed after this attempt started\./))
    .toBeVisible();
  await expect.element(screen.getByText(`left · ${"e".repeat(40)}`)).toBeVisible();
  await expect.element(button("Accept result")).not.toBeInTheDocument();
  await expect.element(button("Approve review")).not.toBeInTheDocument();
  await expect.element(button("Request changes")).toBeVisible();
  await screen.getByText("History", { exact: true }).click();
  await expect.element(screen.getByText("web · Prerequisites conflict")).toBeVisible();
  await expect.element(screen.getByText("docs, site · Prerequisites changed")).toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await button("Retry").click();
  publish(10);
  const shallow = screen
    .getByRole("listitem")
    .filter({ hasText: "Build site · Prerequisites conflict" });
  await expect
    .element(
      shallow.getByText(
        "The repository is a shallow clone, so the history of the accepted result of left is incomplete.",
      ),
    )
    .toBeVisible();
  await button("Build site · Prerequisites conflict").click();
  await expect
    .element(screen.getByText(/with git fetch --unshallow, then check again\./))
    .toBeVisible();
  await button("Check again").click();
  expect(calls).toMatchObject([
    {
      expectedRevision: 9,
      action: { _tag: "retry", attempt: { planVersion: 3, taskId: "docs", attemptId: "docs-1" } },
    },
    { expectedRevision: 10, action: { _tag: "recheckInputs", taskId: "site" } },
  ]);
  await screen.unmount();
  registry.dispose();
});
