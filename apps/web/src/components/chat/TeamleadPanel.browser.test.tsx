import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { createTeamleadAtoms, type TeamleadReader } from "@t3tools/client-runtime/state/teamlead";
import {
  ServerProvider,
  TeamleadPlan,
  TeamleadScope,
  TeamleadTask,
  type TeamleadCommand,
  type TeamleadSession,
  type TeamleadUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { page } from "vite-plus/test/browser";
import { serverEnvironment } from "~/state/server";
import { render } from "../../../test/render";
import { TeamleadPanel } from "./TeamleadPanel";

const decodeProvider = Schema.decodeSync(ServerProvider);
const decodeTask = Schema.decodeSync(TeamleadTask);
const scope = Schema.decodeSync(TeamleadScope)({ environmentId: "owner", leadThreadId: "lead" });
const baseSha = "a".repeat(40);
const plan = Schema.decodeSync(TeamleadPlan)({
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
const readerAtom = Atom.make<TeamleadReader<never> | null>(null);
const registration = Atom.make({ readerAtom });
const permission = Atom.make(false);
const calls: TeamleadCommand[] = [];
const atoms = createTeamleadAtoms({
  registrationAtom: () => registration,
  command: {
    label: "teamlead",
    permissionAtom: () => permission,
    run: Effect.fn("test.command")(function* (_, { input }) {
      calls.push(input);
      return yield* Effect.succeed({
        scope,
        commandId: input.commandId,
        revision: input.expectedRevision + 1,
      });
    }),
  },
});

it("gates a versioned start and exact landing target on live owner state", async () => {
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
  const publish = (revision: number, tasks: TeamleadSession["tasks"]) =>
    registry.set(readerAtom, {
      snapshot: () => Effect.never,
      plan: () => Effect.succeed(plan),
      history: () => Effect.succeed({ scope, entries: [], nextBeforeRevision: null }),
      subscribe: () =>
        Stream.concat(
          Stream.succeed<TeamleadUpdate>({
            _tag: "snapshot",
            scope,
            session: {
              scope,
              revision,
              planVersion: 3,
              tasks,
              startApproval: tasks.length ? { planVersion: 3, confirmedBaseSha: baseSha } : null,
            },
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
  const start = button("Approve and start");
  await expect.element(start).toBeDisabled();
  await expect.element(screen.getByText(baseSha)).toBeVisible();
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
  const pending = (ownership: "lead-answerable" | "human-reserved") =>
    decodeTask({
      ...finished,
      currentAttempt: {
        ...attempt,
        status: "running",
        workState: "working",
        questions: [{ ...question, blocking: false, status: "pending", ownership }],
      },
    });
  publish(2, [pending("lead-answerable")]);
  await screen.getByText("Build UI · Running").click();
  await expect.element(button("Answer in thread")).toBeVisible();
  await button("Reserve for me").click();
  expect(calls[1]).toMatchObject({
    expectedRevision: 2,
    action: {
      _tag: "reserveQuestion",
      attempt: { taskId: "web", attemptId: "a1", planVersion: 3 },
      question,
    },
  });
  publish(3, [pending("human-reserved")]);
  await button("Release to lead").click();
  expect(calls[2]).toMatchObject({
    expectedRevision: 3,
    action: { _tag: "releaseQuestion", question },
  });
  publish(4, [finished]);
  await expect.element(screen.getByText("Build UI · Finished")).toBeVisible();
  await expect.element(button("Accept result")).not.toBeInTheDocument();
  await button("Approve review").click();
  expect(calls[3]).toMatchObject({
    expectedRevision: 4,
    action: { _tag: "review", review: { result, verdict: "approved" } },
  });
  publish(5, [{ ...finished, review: task.review }]);
  await button("Accept result").click();
  expect(calls[4]).toMatchObject({ expectedRevision: 5, action: { _tag: "accept", result } });
  publish(6, [task]);
  await button("web · Ready for authorization").click();
  await expect.element(screen.getByText(target.destinationTipSha)).toBeVisible();
  expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
  await button("Open worker").click();
  expect(openChild).toHaveBeenCalledWith("child");
  const authorize = button("Authorize target");
  await authorize.click();
  await expect.element(authorize).toBeDisabled();
  expect(calls[5]).toMatchObject({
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
  expect(calls[6]).toMatchObject({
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
    .element(screen.getByText("Create this branch only if it does not exist."))
    .toBeVisible();
  await button("Authorize once").click();
  expect(calls[7]).toMatchObject({
    scope,
    expectedRevision: 8,
    action: { _tag: "authorizeLanding", target: firstPush },
  });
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
  await expect.element(page.getByRole("option", { name: "codex-2" })).not.toBeInTheDocument();
  await expect.element(page.getByRole("option", { name: "disabled" })).not.toBeInTheDocument();
  await page.getByRole("option", { name: "backup" }).click();
  await button("Approve and assign").click();
  const policy = {
    providerInstanceId: "backup",
    model: "claude-opus-5-5",
    autoAccept: false,
  } as const;
  expect(calls[8]).toMatchObject({
    expectedRevision: 10,
    action: { _tag: "attachReviewer", result, policy },
  });
  publish(11, [decodeTask({ ...finished, reviewGate: { policy, status: "running" } })]);
  await expect.element(button("Approve review")).not.toBeInTheDocument();
  await expect.element(button("Accept result")).not.toBeInTheDocument();
  await button("Revoke review").click();
  expect(calls[9]).toMatchObject({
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
  expect(calls[10]).toMatchObject({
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
  publish(15, [decodeTask({ ...finished, reviewGate: { policy, status: "revoked" } })]);
  await screen.getByText("Assign reviewer").click();
  await expect.element(assign).toBeEnabled();
  registry.set(readerAtom, null);
  await expect.element(assign).toBeDisabled();
  await expect.element(waive).toBeDisabled();
  expect(calls).toHaveLength(11);
  await screen.unmount();
  registry.dispose();
});
