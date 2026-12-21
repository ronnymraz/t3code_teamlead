import { RegistryContext, useAtom, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  attentionTaskId,
  sameLandingTarget,
  selectTeamlead,
  teamleadAwaitsAnswer,
  type TeamleadAttention,
  type TeamleadLeadThread,
  type TeamleadUnimportedSetup,
} from "@t3tools/client-runtime/state/teamlead";
import {
  CommandId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ProjectId,
  type TeamleadTaskSpec,
  type ProviderInstanceId,
  type ModelSelection,
  type OrchestrationV2Subagent,
  type TeamleadPermissions,
  type TeamleadSession,
  type TeamleadIndependence,
  type TeamleadModelChoice,
  teamleadModelAllowed,
  type TeamleadReviewGate,
  teamleadIndependence,
  independenceAllows,
  reviewMinimum,
  sameScope,
  type TeamleadReviewerPolicy,
  OrchestratorMcpTerminalDelegatedTaskStatus,
  type TeamleadAttempt,
  type TeamleadCommand,
  type TeamleadHistoryEntry,
  type TeamleadInputConflict,
  type TeamleadLandingTarget,
  type TeamleadStoredPlan,
  type TeamleadQuestion,
  type TeamleadResultRef,
  type TeamleadScope,
  type ThreadId,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { teamleadCapacity } from "@t3tools/shared/teamleadCapacity";
import {
  coversPlan,
  correctionStep,
  totalTaskCap,
  growthExtension,
  workerLimit,
} from "@t3tools/shared/teamleadProgress";
import { groupBy } from "effect/Array";
import * as Equal from "effect/Equal";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { part, plural, useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CircleCheckIcon } from "lucide-react";
import { createContext, use, useId, useState, type ReactNode } from "react";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import type { teamleadEnvironment } from "~/state/teamlead";
import { useAtomCommand } from "~/state/use-atom-command";
import { ChildApproval, ChildThreadApprovals } from "./ChildThreadApprovals";
import { TeamleadModels } from "./TeamleadModels";
import { TeamleadQuestionForm } from "./TeamleadQuestionForm";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

type Lead = TeamleadLeadThread & {
  subagents?: readonly Pick<OrchestrationV2Subagent, "id" | "modelSelection">[];
};
type Task = ReturnType<typeof selectTeamlead>["tasks"][number];
type Action = TeamleadCommand["action"];
type Child = NonNullable<TeamleadAttempt["child"]>;
const terminal = Schema.is(OrchestratorMcpTerminalDelegatedTaskStatus);
const summaryClass =
  "cursor-pointer rounded py-1.5 font-medium text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const controls = "flex flex-wrap items-center gap-1.5";
export const TeamleadDocked = createContext(false);
const Panel = createContext<{
  chat: boolean;
  projectId: ProjectId | undefined;
  selection: ModelSelection | undefined;
  leads: typeof teamleadEnvironment;
  scope: TeamleadScope;
  lead: Lead | undefined;
  revision: number;
  disabled: boolean;
  openChild: (id: ThreadId) => void;
  setup: TeamleadUnimportedSetup | undefined;
  openSetup: (() => void) | undefined;
  /** Resolves to the receipt's revision, or undefined when the command failed. */
  submit: (input: TeamleadCommand) => Promise<number | undefined>;
} | null>(null);
type Drafts = Readonly<Record<string, string>>;
const ReviewNotes = createContext<{
  drafts: Drafts;
  setDraft: (result: TeamleadResultRef, text: string) => void;
  /** Clears the notes only if they are still the submitted text. */
  clearDraft: (result: TeamleadResultRef, submitted: string) => void;
  /** Whether an acceptance of this result is sent and not yet in the snapshot. */
  accepting: (result: TeamleadResultRef) => boolean;
  /** Marks an acceptance sent, then received at a revision, or failed when undefined. */
  markAccepting: (result: TeamleadResultRef, revision: number | undefined) => void;
} | null>(null);
/** A lead's unsaved notes and sent acceptances by result, kept while another surface is shown. */
const reviewStates = Atom.family((_lead: string) =>
  Atom.make<{ drafts: Drafts; acceptances: Readonly<Record<string, number>> }>({
    drafts: {},
    acceptances: {},
  }).pipe(Atom.keepAlive),
);
const resultKey = (r: TeamleadResultRef) =>
  JSON.stringify([r.planVersion, r.taskId, r.attemptId, r.resultSha]);

function Command({
  action,
  children,
  disabled,
  onSettled,
  onSubmit,
  onSuccess,
  primary,
}: {
  action: Action;
  children: ReactNode;
  disabled?: boolean;
  onSubmit?: () => void;
  onSettled?: (revision: number | undefined) => void;
  onSuccess?: () => void;
  primary?: boolean;
}) {
  const { leads, scope, revision, disabled: locked, submit } = use(Panel)!;
  const gt = useGT();
  const input = { scope, expectedRevision: revision, action, commandId: CommandId.make(useId()) };
  const permitted = useAtomValue(leads.command.permissionAtom(input));
  return (
    <Button
      size="xs-multiline"
      variant={primary ? "default" : "outline"}
      title={!permitted ? gt`Read only` : undefined}
      disabled={locked || disabled || !permitted}
      onClick={async () => {
        onSubmit?.();
        const revision = await submit({ ...input, commandId: CommandId.make(randomUUID()) });
        onSettled?.(revision);
        if (revision !== undefined) onSuccess?.();
      }}
    >
      {children}
    </Button>
  );
}

function ChildLink({ child, label }: { child: Child; label: string }) {
  const { scope, openChild } = use(Panel)!;
  if (child.environmentId !== scope.environmentId)
    return <RemoteChildLink child={child} label={label} />;
  return (
    <Button
      size="xs-multiline"
      variant="secondary"
      title={child.threadId}
      onClick={() => openChild(child.threadId)}
    >
      {label}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}

function RemoteChildLink({ child, label }: { child: Child; label: string }) {
  const { scope } = use(Panel)!;
  const opener = useLinkedThreadOpener(
    scopeThreadRef(scope.environmentId, scope.leadThreadId),
    { ...child, label: child.environmentId },
    null,
  );
  return (
    <Button
      size="xs-multiline"
      variant="secondary"
      title={child.threadId}
      onClick={() => opener?.open("main")}
    >
      {label}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <span className="text-muted-foreground">{label} </span>
      <code dir="ltr" className="select-text">
        {children}
      </code>
    </div>
  );
}

function UnimportedSetup({ setup }: { setup: TeamleadUnimportedSetup }) {
  const gt = useGT();
  const { openSetup } = use(Panel)!;
  const { actionName, fileName } = setup;
  return (
    <div className="space-y-1">
      <p className="text-warning-foreground">
        {gt`The worktree setup action “${{ actionName }}” in ${{ fileName }} is not imported. Workers' worktrees skip setup until it is imported in Settings → Projects → Actions.`}
      </p>
      {openSetup && (
        <Button size="xs-multiline" variant="secondary" onClick={openSetup}>
          {gt`Open project actions`}
          <ArrowUpRightIcon aria-hidden />
        </Button>
      )}
    </div>
  );
}

function ExpandableText({ text }: { text: string }) {
  const gt = useGT();
  if (text.length <= 280)
    return (
      <p dir="auto" className="whitespace-pre-wrap">
        {text}
      </p>
    );
  return (
    <details className="group/summary">
      <summary className={summaryClass}>
        <span dir="auto" className="group-open/summary:hidden">
          {text.slice(0, 240)}…
        </span>
        <span className="hidden group-open/summary:inline">{gt`Details`}</span>
      </summary>
      <p dir="auto" className="whitespace-pre-wrap">
        {text}
      </p>
    </details>
  );
}

// The first input is merged onto the starting commit alone.
const conflictsWithBase = (conflict: TeamleadInputConflict) =>
  conflict.inputs[0]?.taskId === conflict.inputTaskId;

function InputConflict({ conflict }: { conflict: TeamleadInputConflict }) {
  const gt = useGT();
  const { inputTaskId, reason, files } = conflict;
  const count = conflict.fileCount - files.length;
  return (
    <div className="space-y-1">
      <p className="text-warning-foreground">
        {reason === "conflict"
          ? conflictsWithBase(conflict)
            ? gt`Git cannot combine the accepted result of ${{ inputTaskId }} cleanly with the plan's starting commit.`
            : gt`Git cannot combine the accepted result of ${{ inputTaskId }} cleanly with the starting commit and the prerequisites before it.`
          : reason === "incomplete-history"
            ? gt`The repository is a shallow clone, so the history of the accepted result of ${{ inputTaskId }} is incomplete.`
            : gt`The accepted result of ${{ inputTaskId }} shares no history with the plan base.`}
      </p>
      {files.length > 0 && (
        <ul className="list-inside list-disc">
          {files.map((file) => (
            <li key={file}>
              <code dir="ltr" className="select-text">
                {file}
              </code>
            </li>
          ))}
        </ul>
      )}
      {count > 0 && (
        <p className="text-muted-foreground">
          {gt`${plural({ count }, { one: part`${{ count }} more file`, other: part`${{ count }} more files` })}`}
        </p>
      )}
    </div>
  );
}

function modelLabel({ providerInstanceId, model, effort }: TeamleadModelChoice) {
  return [providerInstanceId, model, ...(effort ? [effort.id + "=" + effort.value] : [])].join(
    " · ",
  );
}

function ReviewerPolicy({ policy }: { policy: TeamleadReviewerPolicy }) {
  const gt = useGT();
  return (
    <Field label={gt`Reviewer`}>
      {modelLabel(policy)} · {gt`Sandboxed checks`} ·{" "}
      {policy.autoAccept
        ? gt`Accept automatically after approval if every required check ran`
        : gt`Accept manually`}
    </Field>
  );
}

function ReviewLevel({ level }: { level: TeamleadIndependence | undefined }) {
  const gt = useGT();
  const labels = {
    "cross-provider": gt`Cross-provider review`,
    "same-provider": gt`Same-provider review, different model`,
    "same-model": gt`Same-model review, chosen in the approval`,
  };
  return (
    <span
      className={level === "cross-provider" ? "text-muted-foreground" : "text-warning-foreground"}
    >
      {level ? labels[level] : gt`Independence not recorded`}
    </span>
  );
}

type PlanState = "approved" | "initial" | "pending" | "stale";

function ApproveAndStart({ plan, disabled }: { plan: TeamleadStoredPlan; disabled: boolean }) {
  const gt = useGT();
  const { scope, leads } = use(Panel)!;
  const grant = useAtomValue(leads.teamAtom(scope), (team) => team?.session.permissions);
  const extend = growthExtension(grant, plan);
  return (
    <>
      {extend && grant && (
        <div>
          {extend.totalTaskCap !== totalTaskCap(grant) && (
            <p>
              {gt`Total task cap`} · {totalTaskCap(grant)} → {extend.totalTaskCap}
            </p>
          )}
          {extend.maxParallelism !== grant.maxParallelism && (
            <p>
              {gt`Parallel workers`} · {grant.maxParallelism} → {extend.maxParallelism}
            </p>
          )}
        </div>
      )}
      <Command
        primary
        disabled={disabled}
        action={{
          _tag: "approveAndStart",
          ...(extend && { extend }),
          planVersion: plan.version,
          confirmedBaseSha: plan.baseSha,
          ...(plan.tasks.some((t) => t.reviewer) && { confirmReviewers: true }),
        }}
      >
        {extend ? gt`Extend team limits and start` : gt`Approve and start`}
      </Command>
    </>
  );
}

function ScopeDetails({
  plan,
  current,
}: {
  plan: TeamleadStoredPlan | TeamleadPermissions;
  current?: TeamleadStoredPlan | undefined;
}) {
  const gt = useGT();
  const { limits } = plan;
  const labels = {
    brief: gt`Objective`,
    baseSha: gt`Base commit`,
    maxParallelism: gt`Parallel workers`,
    maxTasks: gt`Max tasks`,
    correctionCycles: gt`Correction cycles per task`,
    requireReview: gt`Review`,
    reviewIndependence: gt`Minimum review independence`,
    autoAccept: gt`Automatic acceptance`,
    workers: gt`Allowed workers`,
    reviewers: gt`Allowed reviewers`,
  };
  const changed =
    current && "brief" in plan && !sameScope(plan, current)
      ? [
          ...(["brief", "baseSha", "maxParallelism"] as const).filter(
            (key) => current[key] !== plan[key],
          ),
          ...(
            [
              "maxTasks",
              "correctionCycles",
              "requireReview",
              "reviewIndependence",
              "autoAccept",
              "workers",
              "reviewers",
            ] as const
          ).filter((key) => !Equal.equals(current.limits?.[key], limits?.[key])),
        ]
      : [];
  const pairs = (choices: readonly TeamleadModelChoice[]) =>
    choices.map(modelLabel).join(", ") || gt`None`;
  return (
    <>
      {changed.length > 0 && (
        <p className="text-warning-foreground">
          <strong>{gt`Changed limits`}</strong> · {changed.map((key) => labels[key]).join(", ")}
        </p>
      )}
      {"brief" in plan && (
        <>
          {limits && <strong>{labels.brief}</strong>}
          <ExpandableText text={plan.brief} />
          <Field label={labels.baseSha}>{plan.baseSha}</Field>
        </>
      )}
      <div className="flex flex-wrap gap-x-4">
        <Field label={labels.maxParallelism}>{plan.maxParallelism}</Field>
        {limits && (
          <>
            {"tasks" in plan && <Field label={labels.maxTasks}>{limits.maxTasks}</Field>}
            <Field label={labels.correctionCycles}>{limits.correctionCycles}</Field>
            <Field label={labels.requireReview}>
              {limits.requireReview
                ? gt({ context: "review requirement" })`Required`
                : gt({ context: "review requirement" })`Optional`}
            </Field>
            <Field label={labels.reviewIndependence}>
              <ReviewLevel level={limits.reviewIndependence} />
            </Field>
            <Field label={labels.autoAccept}>
              {limits.autoAccept ? gt`On, after approval if every required check ran` : gt`Off`}
            </Field>
            <Field label={labels.workers}>{pairs(limits.workers)}</Field>
            <Field label={labels.reviewers}>{pairs(limits.reviewers)}</Field>
          </>
        )}
      </div>
    </>
  );
}

function AssignmentChoices({ plan, spec }: { plan: TeamleadStoredPlan; spec: TeamleadTaskSpec }) {
  const gt = useGT();
  const { limits } = plan;
  const [draft, setDraft] = useState(spec);
  if (!limits) return null;
  const roleSelect = (role: "worker" | "reviewer", label: string) => {
    const choice = draft[role];
    if (!choice) return null;
    const choices = role === "worker" ? limits.workers : limits.reviewers;
    const id = choice.manual
      ? String(choices.findIndex((c) => teamleadModelAllowed([c], choice)))
      : "auto";
    return (
      <label className="flex flex-wrap items-center gap-2">
        {label}
        <Select
          value={id}
          onValueChange={(value) => {
            if (value === null) return;
            const manual = value !== "auto";
            const selected = manual ? choices[Number(value)] : choice;
            if (!selected) return;
            const next = {
              providerInstanceId: selected.providerInstanceId,
              model: selected.model,
              ...(selected.effort && { effort: selected.effort }),
              manual,
            };
            setDraft(
              role === "worker"
                ? {
                    ...draft,
                    worker: {
                      ...next,
                      role: spec.worker.role,
                      environmentId: spec.worker.environmentId,
                    },
                  }
                : { ...draft, reviewer: { ...next, autoAccept: limits.autoAccept } },
            );
          }}
        >
          <SelectTrigger size="compact" aria-label={label}>
            <SelectValue>{choice.manual ? modelLabel(choice) : gt`Automatic`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="auto">{gt`Automatic`}</SelectItem>
            {choices.map((c, i) => (
              <SelectItem key={modelLabel(c)} value={String(i)}>
                {modelLabel(c)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
    );
  };
  return (
    <details>
      <summary className={summaryClass}>{gt`Models and effort`}</summary>
      <div className="space-y-2">
        {roleSelect("worker", gt`Worker`)}
        {roleSelect("reviewer", gt`Reviewer`)}
        <Command
          disabled={Equal.equals(spec, draft)}
          action={{
            _tag: "propose",
            plan: {
              ...plan,
              limits,
              version: plan.version + 1,
              tasks: plan.tasks.map((t) => (t === spec ? draft : t)),
            },
          }}
        >{gt`Update proposal`}</Command>
      </div>
    </details>
  );
}

function AccountChoices({ plan, spec }: { plan: TeamleadStoredPlan; spec: TeamleadTaskSpec }) {
  const gt = useGT();
  const { scope, projectId } = use(Panel)!;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(scope.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(scope.environmentId));
  const { worker } = spec;
  const [picked, setPicked] = useState<readonly ProviderInstanceId[]>(
    worker.accounts?.instances ?? [],
  );
  const driver = providers?.find((p) => p.instanceId === worker.providerInstanceId)?.driver;
  if (!projectId || !driver || !plan.limits) return null;
  const accounts =
    providers?.filter(
      (p) =>
        p.driver === driver &&
        p.enabled &&
        p.installed &&
        p.status === "ready" &&
        p.auth.status === "authenticated" &&
        p.isolatedWorkerAccount &&
        p.usageLimits?.subscriptionOnly &&
        !p.usageLimits.needsUsageAccess &&
        !p.usageLimits.unavailable &&
        (!settings || resolveProjectProviderInstanceEnabled(settings, projectId, p.instanceId)) &&
        p.models.some((m) => m.slug === worker.model),
    ) ?? [];
  if (!accounts.length && !worker.accounts) return null;
  const [first, ...rest] = picked;
  const { accounts: _old, ...fixed } = worker;
  const next = first
    ? {
        ...fixed,
        manual: false,
        accounts: { driver, projectId, instances: [first, ...rest] as const },
      }
    : { ...fixed, manual: true };
  const workers = [...plan.limits.workers];
  for (const providerInstanceId of picked) {
    const choice = {
      providerInstanceId,
      model: worker.model,
      ...(worker.effort && { effort: worker.effort }),
    };
    if (!teamleadModelAllowed(workers, choice)) workers.push(choice);
  }
  return (
    <details>
      <summary className={summaryClass}>{gt`Worker accounts`}</summary>
      <p>{gt`Allow these accounts for new work on this task in this project. Clear all to use the assigned account.`}</p>
      {picked
        .filter((id) => !accounts.some((p) => p.instanceId === id))
        .map((id) => (
          <label key={id} className="flex items-center gap-2 py-1">
            <Checkbox
              checked
              onCheckedChange={() => setPicked(picked.filter((other) => other !== id))}
            />
            {id} · {gt`Unavailable`}
          </label>
        ))}
      {accounts.map((p) => (
        <label key={p.instanceId} className="flex items-center gap-2 py-1">
          <Checkbox
            checked={picked.includes(p.instanceId)}
            onCheckedChange={(value) =>
              setPicked(
                value ? [...picked, p.instanceId] : picked.filter((id) => id !== p.instanceId),
              )
            }
          />
          {p.displayName ?? p.instanceId}
        </label>
      ))}
      <Command
        disabled={workers.length > 16 || Equal.equals(picked, worker.accounts?.instances ?? [])}
        action={{
          _tag: "propose",
          plan: {
            ...plan,
            version: plan.version + 1,
            limits: { ...plan.limits, workers },
            tasks: plan.tasks.map((t) => (t === spec ? { ...t, worker: next } : t)),
          },
        }}
      >{gt`Update proposal`}</Command>
    </details>
  );
}

function Proposal({
  plan,
  state,
  current,
}: {
  plan: TeamleadStoredPlan;
  state: PlanState;
  current: TeamleadStoredPlan | undefined;
}) {
  const { scope, setup, selection, lead, leads, chat } = use(Panel)!;
  const tasks = useAtomValue(leads.teamAtom(scope), (team) => team?.tasks);
  const rows = new Map(tasks?.map((row) => [row.task.taskId, row]));
  const names = new Map(plan.tasks.map((task, i) => [task.taskId, `${i + 1}. ${task.title}`]));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(scope.environmentId));
  const drivers = new Map(providers?.map((p) => [p.instanceId, p.driver]));
  const level = (worker: TeamleadModelChoice, reviewer: TeamleadModelChoice) => {
    const work = drivers.get(worker.providerInstanceId);
    const review = drivers.get(reviewer.providerInstanceId);
    return work && review
      ? teamleadIndependence(
          { driver: work, model: worker.model },
          { driver: review, model: reviewer.model },
        )
      : undefined;
  };
  const gt = useGT();
  const roles = {
    implementation: gt`Implementation`,
    research: gt`Research`,
    review: gt`Review`,
    design: gt`Design`,
    test: gt`Test`,
    general: gt`General`,
  };
  const taskItems = plan.tasks.map((spec) => {
    const { taskId, title, worker, brief, dependsOn, reviewer, cancelled } = spec;
    const row = rows.get(taskId);
    return (
      <li key={taskId} className="space-y-1 py-2">
        <strong>
          {names.get(taskId) ?? title}
          {cancelled ? (
            <> · {gt`Cancelled`}</>
          ) : state === "approved" || Equal.equals(row?.spec, spec) ? (
            <PlanTaskStatus row={row} />
          ) : (
            <> · {state === "initial" ? gt`Not started` : gt`Proposal`}</>
          )}
        </strong>
        {row?.task.accountHold && <p role="status">{row.task.accountHold}</p>}
        {worker.accounts && (
          <Field label={gt`Worker accounts`}>
            {worker.accounts.instances
              .map((id) => providers?.find((p) => p.instanceId === id)?.displayName ?? id)
              .join(", ")}
          </Field>
        )}
        {(state === "initial" || state === "pending") &&
          !cancelled &&
          !row?.task.currentAttempt && (
            <div key={plan.version}>
              <AssignmentChoices plan={plan} spec={spec} />
              <AccountChoices plan={plan} spec={spec} />
            </div>
          )}
        {reviewer && (
          <>
            <ReviewerPolicy policy={reviewer} />
            {plan.limits && <ReviewLevel level={level(worker, reviewer)} />}
          </>
        )}
        {dependsOn.length > 0 && (
          <Field label={gt`Depends on`}>
            {dependsOn.map((id) => names.get(id) ?? id).join(", ")}
          </Field>
        )}
        {brief.length <= 180 && (
          <p className="whitespace-pre-wrap" dir="auto">
            {brief}
          </p>
        )}
        <details className="group/task">
          <summary className={summaryClass}>
            {gt`Details`}
            <span className="font-normal text-muted-foreground group-open/task:hidden">
              {" "}
              · {roles[worker.role]} · {worker.model}
            </span>
          </summary>
          <div className="space-y-1">
            {brief.length > 180 && (
              <p className="whitespace-pre-wrap" dir="auto">
                {brief}
              </p>
            )}
            <p className="text-muted-foreground">
              {roles[worker.role]} · {modelLabel(worker)} · {worker.environmentId}
            </p>
            <code>{taskId}</code>
          </div>
        </details>
      </li>
    );
  });
  return (
    <div className="space-y-2 pb-2">
      <ScopeDetails plan={plan} current={current} />
      <ol className="divide-y divide-border/60">{taskItems}</ol>
      <TeamleadModels
        plan={plan}
        providers={providers}
        selection={selection}
        rows={rows}
        launches={new Map(lead?.subagents?.map((agent) => [agent.id, agent.modelSelection]))}
      />
      {setup && (state === "initial" || state === "pending") && <UnimportedSetup setup={setup} />}
      <div
        className={
          chat && (state === "initial" || state === "pending")
            ? `${controls} sticky bottom-0 border-t border-border/60 bg-background py-1`
            : controls
        }
      >
        {state === "approved" ? (
          <span className="text-success-foreground">{gt`Approved`}</span>
        ) : state === "stale" ? (
          <p className="text-warning-foreground">{gt`This proposal is out of date. Ask the lead to propose again.`}</p>
        ) : (
          <ApproveAndStart plan={plan} disabled={state === "pending" && !current} />
        )}
        {(state === "pending" || state === "stale") && (
          <Command
            action={{ _tag: "declineProposal", planVersion: plan.version }}
          >{gt`Decline`}</Command>
        )}
      </div>
    </div>
  );
}

function useAttemptStatus(attempt: TeamleadAttempt | null) {
  const gt = useGT();
  if (!attempt) return gt`Not started`;
  if (attempt.questions.some((q) => q.status === "pending" && q.blocking)) return gt`Blocked`;
  if (teamleadAwaitsAnswer(attempt)) return gt`Waiting for an answer`;
  if (attempt.hasPendingChildRuns || attempt.workState === "waiting_for_children")
    return gt`Waiting for subagents`;
  return {
    queued: gt`Queued`,
    starting: gt`Starting`,
    running: gt`Running`,
    waiting: gt`Waiting`,
    completed: gt`Finished`,
    failed: gt`Failed`,
    cancelled: gt`Cancelled`,
    interrupted: gt`Interrupted`,
  }[attempt.status];
}

function Attempt({ attempt }: { attempt: TeamleadAttempt }) {
  const gt = useGT();
  const status = useAttemptStatus(attempt);
  return (
    <>
      <details>
        <summary className={summaryClass}>
          {status} · {attempt.model}
        </summary>
        <Field label={status}>
          v{attempt.planVersion} · {attempt.taskId} · {attempt.attemptId}
        </Field>
        <p>
          {attempt.providerInstanceId} · {attempt.model}{" "}
          {attempt.executedModel && attempt.executedModel !== attempt.model ? (
            <>→ {attempt.executedModel}</>
          ) : null}{" "}
          {attempt.child?.environmentId}
        </p>
        {attempt.branchProvenance && <code>{attempt.branchProvenance}</code>}
        {attempt.actualBaseSha && <Field label={gt`Base commit`}>{attempt.actualBaseSha}</Field>}
        {attempt.resultIdentity && (
          <Field label={gt`Branch`}>{attempt.resultIdentity.branch}</Field>
        )}
      </details>
      {attempt.inputs && (
        <Field label={gt`Prerequisites`}>
          {attempt.inputs.results.map((r) => `${r.taskId} · ${r.resultSha}`).join(", ")}
        </Field>
      )}
      {attempt.correction && (
        <p>{gt`Correction of attempt ${{ attemptId: attempt.correction.from.attemptId }}`}</p>
      )}
      {attempt.supersededBy && (
        <p>{gt`Superseded by attempt ${{ attemptId: attempt.supersededBy }}`}</p>
      )}
      {attempt.resultSha && <Field label={gt`Result`}>{attempt.resultSha}</Field>}
      {attempt.setup && (
        <p className="text-warning-foreground">
          {attempt.setup.actionName} · {attempt.setup.next}
        </p>
      )}
      {attempt.child && <ChildLink child={attempt.child} label={gt`Open worker`} />}
    </>
  );
}

function ResultField({ result }: { result: TeamleadResultRef }) {
  const gt = useGT();
  return (
    <Field label={gt`Result`}>
      v{result.planVersion} · {result.taskId} · {result.attemptId} · {result.resultSha}
    </Field>
  );
}

function Target({ target }: { target: TeamleadLandingTarget }) {
  const gt = useGT();
  const { result, operation, repositoryId, destinationRef, destinationTipSha } = target;
  return (
    <div className="space-y-1 rounded-md bg-muted/50 p-2">
      <strong>
        {{ merge: gt`Merge`, push: gt`Push`, "cherry-pick": gt`Cherry-pick` }[operation]}
      </strong>
      <ResultField result={result} />
      <Field label={gt`Repository`}>{repositoryId}</Field>
      <Field label={gt`Destination`}>{destinationRef}</Field>
      {destinationTipSha === null ? (
        <p className="font-medium text-info-foreground">{gt`Create this branch only if it does not exist.`}</p>
      ) : (
        <Field label={gt`Destination tip`}>{destinationTipSha}</Field>
      )}
    </div>
  );
}

function AuthorizeLanding({ target }: { target: TeamleadLandingTarget }) {
  const gt = useGT();
  const once = target.destinationTipSha === null;
  return (
    <>
      <p>
        {once
          ? gt`This allows one attempt, even if it fails. No Git operation runs here.`
          : gt`Authorization does not run the Git operation.`}
      </p>
      <Command key={JSON.stringify(target)} primary action={{ _tag: "authorizeLanding", target }}>
        {once ? gt`Authorize once` : gt`Authorize target`}
      </Command>
    </>
  );
}

function Landing({ row, listed }: { row: Task; listed: boolean }) {
  const gt = useGT();
  const {
    task: { landingCheck: check },
    signoff,
    authorize,
    revoke,
  } = row;
  if (!signoff) return null;
  return (
    <div className="space-y-2 border-t pt-2">
      <strong
        className={
          signoff === "stale" || signoff === "blocked" ? "text-warning-foreground" : undefined
        }
      >
        {
          {
            stale: gt`Target changed`,
            blocked: gt`Blocked`,
            requested: gt`Ready for authorization`,
            authorized: gt`Authorized`,
            landing: gt({ context: "landing status" })`Landing`,
            submitted: gt({ context: "landing status" })`Merge submitted`,
            landed: gt({ context: "landing status" })`Landed`,
          }[signoff]
        }
      </strong>
      {check && (
        <>
          <span className="ml-2 text-muted-foreground">
            <RelativeTime timestamp={check.checkedAt} />
          </span>
          <Target target={check.target} />
          {check.reason && <p>{check.reason}</p>}
        </>
      )}
      {check &&
        !revoke &&
        (signoff === "blocked" || signoff === "stale") &&
        row.accepted &&
        row.result &&
        sameLandingTarget({ ...check.target, result: row.result }, check.target) && (
          <Command
            action={{ _tag: "checkLanding", target: check.target }}
          >{gt`Check target`}</Command>
        )}
      {authorize && !listed && <AuthorizeLanding target={authorize.target} />}
      {revoke && (
        <>
          {(!check || !sameLandingTarget(check.target, revoke.target)) && (
            <Target target={revoke.target} />
          )}
          <Command action={revoke}>{gt`Revoke authorization`}</Command>
        </>
      )}
    </div>
  );
}

function ReviewReason({ gate }: { gate: TeamleadReviewGate }) {
  const gt = useGT();
  const reasons = {
    "result-changed": gt`The implementation changed. Confirm a new review.`,
    "unverified-result": gt`The implementation checkout is missing or not clean.`,
    prerequisites: gt`The result is not built on the current accepted results of its prerequisites.`,
    provider:
      gate.independence === "same-model"
        ? gt`The approved plan does not allow the same model to review its own work.`
        : gate.independence === "same-provider"
          ? gt`The approved plan requires a reviewer from a different provider.`
          : gt`The required reviewer provider or model is unavailable.`,
    "lead-unavailable": gt`The lead thread is unavailable for review.`,
    verification: gt`Git could not verify the review checkouts.`,
    dispatch: gt`The reviewer could not start.`,
    identity: gt`The review run does not match its assignment.`,
    "review-failed": gt`The reviewer stopped before completing the review.`,
    "review-input": gt`The reviewer requested input or started other work.`,
    "review-checkout": gt`The reviewer checkout is dirty or on the wrong commit.`,
    "missing-verdict": gt`The reviewer did not submit a valid verdict for this commit.`,
  };
  const legacy = {
    "The implementation changed. Confirm a new review.": reasons["result-changed"],
    "Reviewer unavailable or dispatch could not be verified.": reasons.dispatch,
    "Cannot verify a clean, settled result and the required opposite provider.": gt`The result or reviewer could not be verified.`,
    "Reviewer unavailable, unsafe checkout or missing verified verdict.": gt`The result or reviewer could not be verified.`,
  };
  const reason = gate.reasonCode
    ? reasons[gate.reasonCode]
    : gate.reason
      ? (legacy[gate.reason as keyof typeof legacy] ?? gate.reason)
      : null;
  return (
    <>
      {reason && <p className="text-warning-foreground">{reason}</p>}
      {gate.stopFailed && (
        <p className="text-warning-foreground">{gt`Could not confirm the reviewer stopped. Its verdict will be ignored.`}</p>
      )}
    </>
  );
}

function reviewActive(gate: TeamleadReviewGate | undefined) {
  const reviewer = gate?.reviewer;
  return (
    reviewer &&
    !gate?.stopFailed &&
    (!terminal(reviewer.status) ||
      reviewer.workState !== "result_available" ||
      reviewer.hasPendingChildRuns ||
      !!reviewer.pendingApproval ||
      reviewer.questions.some((q) => q.status === "pending"))
  );
}

function AssignReviewer({
  attempt,
  result,
  gate,
}: {
  attempt: TeamleadAttempt;
  result: NonNullable<Task["result"]>;
  gate: TeamleadReviewGate | undefined;
}) {
  const gt = useGT();
  const { leads, scope } = use(Panel)!;
  const plan = useAtomValue(leads.teamAtom(scope), (team) => team?.plan);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(scope.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(scope.environmentId));
  const projectId = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(scope.environmentId, scope.leadThreadId),
    ),
    (thread) => thread?.projectId ?? null,
  );
  const [choice, setChoice] = useState<string | null>(null);
  const [automatic, setAutomatic] = useState(false);
  const driver =
    attempt.resultIdentity?.driver ??
    providers?.find((p) => p.instanceId === attempt.providerInstanceId)?.driver;
  if (!driver || !plan || !attempt.model) return null;
  const work = {
    driver,
    model: attempt.model,
    executedModel: attempt.resultIdentity?.model ?? attempt.executedModel,
  };
  const eligible =
    providers?.flatMap((provider) => {
      const providerInstanceId = provider.instanceId;
      if (
        !isProviderAvailable(provider) ||
        !provider.installed ||
        !(settings
          ? resolveProjectProviderInstanceEnabled(settings, projectId, providerInstanceId)
          : provider.enabled) ||
        provider.status === "disabled" ||
        provider.status === "error" ||
        provider.auth.status === "unauthenticated"
      )
        return [];
      const choices: readonly TeamleadModelChoice[] = plan.limits
        ? plan.limits.reviewers.filter((p) => p.providerInstanceId === providerInstanceId)
        : provider.models
            .filter((m) => !m.isCustom)
            .map((m) => ({ providerInstanceId, model: m.slug }));
      return choices.flatMap((candidate, index) => {
        const { model, effort } = candidate;
        const level = teamleadIndependence(work, { driver: provider.driver, model });
        if (
          !independenceAllows(reviewMinimum(plan), level) ||
          teamleadModelAllowed(choices.slice(0, index), candidate)
        )
          return [];
        return [{ key: JSON.stringify([providerInstanceId, model, effort]), candidate, level }];
      });
    }) ?? [];
  const selected =
    eligible.find((p) => p.key === choice) ??
    eligible.find((p) => gate && teamleadModelAllowed([p.candidate], gate.policy)) ??
    eligible[0];
  if (!selected)
    return gate?.reasonCode === "provider" ? null : (
      <p>{gt`The required reviewer provider or model is unavailable.`}</p>
    );
  const policy = { ...selected.candidate, autoAccept: plan.limits?.autoAccept ?? automatic };

  return (
    <details>
      <summary className={summaryClass}>{gt`Assign reviewer`}</summary>
      <div className="space-y-2 pb-1">
        <Select value={selected.key} onValueChange={setChoice}>
          <SelectTrigger size="compact" aria-label={gt`Provider instance`}>
            <SelectValue>{modelLabel(selected.candidate)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {eligible.map((pair) => (
              <SelectItem key={pair.key} value={pair.key}>
                <span>
                  {modelLabel(pair.candidate)}
                  <br />
                  <ReviewLevel level={pair.level} />
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <ReviewLevel level={selected.level} />
        {plan.limits ? (
          <ReviewerPolicy policy={policy} />
        ) : (
          <label className={controls}>
            <Checkbox checked={policy.autoAccept} onCheckedChange={setAutomatic} />
            {gt`Accept automatically after approval if every required check ran`}
          </label>
        )}
        <Command
          action={{
            _tag: "attachReviewer",
            result,
            policy,
          }}
        >{gt`Approve and assign`}</Command>
      </div>
    </details>
  );
}

function Reviewer({ row }: { row: Task }) {
  const gt = useGT();
  const { task, attempt, result, spec, accepted } = row;
  const gate = task.reviewGate;
  if (!attempt || (!gate && (spec?.worker.role !== "implementation" || accepted || !result)))
    return null;
  const { taskId, attemptId, planVersion } = attempt;
  const step = correctionStep(task);
  const canAssign =
    result &&
    row.settled &&
    !accepted &&
    !task.inputsChanged &&
    (!gate ||
      gate.status === "blocked" ||
      gate.status === "revoked" ||
      (gate.status === "settled" && step && step !== "retry" && step !== "reassess")) &&
    !reviewActive(gate);
  return (
    <div className="space-y-1.5">
      {gate && (
        <>
          {gate.status === "waived" ? (
            <p>{gt`Accepted by the user without independent review`}</p>
          ) : (
            <ReviewerPolicy policy={gate.policy} />
          )}
          {gate.reviewer?.child && (
            <ChildLink child={gate.reviewer.child} label={gt`Open reviewer`} />
          )}
          <ReviewReason gate={gate} />
          {gate.status === "revoked" ? (
            <p>{gt`Review revoked`}</p>
          ) : (
            !accepted && (
              <Command
                action={{ _tag: "revokeReviewer", attempt: { taskId, attemptId, planVersion } }}
              >{gt`Revoke review`}</Command>
            )
          )}
        </>
      )}
      {canAssign && gate && gate.status !== "settled" && (
        <Command
          action={{ _tag: "acceptWithoutReview", result }}
        >{gt`Accept without independent review`}</Command>
      )}
      {canAssign && <AssignReviewer attempt={attempt} result={result} gate={gate} />}
    </div>
  );
}

function Acceptance({ row }: { row: Task }) {
  const gt = useGT();
  const { drafts, markAccepting, accepting } = use(ReviewNotes)!;
  const { result, unchecked, summary } = row;
  if (!result || row.acceptance !== "required") return null;
  const checksConfirmed = !unchecked && row.checksNotRun !== undefined;
  const unsaved = !row.task.reviewGate && !!drafts[resultKey(result)]?.trim();
  return (
    <div className="min-w-0 w-full space-y-1">
      <p className="font-medium">{gt`Approved · Needs your acceptance`}</p>
      <p>{unchecked ? gt`Checks not confirmed` : gt`Manual acceptance required`}</p>
      <div>
        <span className="text-muted-foreground">{gt`Changes and risks`}</span>
        {summary ? <ExpandableText text={summary} /> : <p>{gt`No review summary provided.`}</p>}
      </div>
      {row.task.reviewGate && (
        <div className={checksConfirmed ? "text-muted-foreground" : "text-warning-foreground"}>
          {checksConfirmed ? (
            gt`All required checks ran.`
          ) : unchecked?.reason === undefined ? (
            gt`Required checks were not reported.`
          ) : (
            <>
              <span>{gt`Checks not run`}</span>
              <ExpandableText text={unchecked.reason} />
            </>
          )}
        </div>
      )}
      <p>{gt`Accepting unblocks eligible dependent work. It does not push or merge this commit. Landing is separate.`}</p>
      {unsaved && (
        <p className="text-warning-foreground">{gt`Save or clear your review notes first.`}</p>
      )}
      <div className={controls}>
        <Command
          primary
          disabled={unsaved || accepting(result)}
          action={{ _tag: "accept", result }}
          onSubmit={() => markAccepting(result, Infinity)}
          onSettled={(revision) => markAccepting(result, revision)}
        >{gt`Accept result`}</Command>
        <details className="min-w-0 open:basis-full">
          <summary className={summaryClass}>
            <code dir="ltr">{result.resultSha.slice(0, 10)}</code>
          </summary>
          <ResultField result={result} />
        </details>
      </div>
    </div>
  );
}

function Review({ row, listed }: { row: Task; listed: boolean }) {
  const gt = useGT();
  const { drafts, setDraft, clearDraft, accepting } = use(ReviewNotes)!;
  const { result, review, accepted } = row;
  if (!result) return null;
  const summary = drafts[resultKey(result)] ?? "";
  const setSummary = (text: string) => setDraft(result, text);
  const details = { result, ...(summary.trim() && { summary: summary.trim() }) };
  return (
    <>
      {row.acceptance !== "required" && row.summary && <ExpandableText text={row.summary} />}
      {review?.reviewerDelegationId && (
        <Field label={gt`Reviewer`}>{review.reviewerDelegationId}</Field>
      )}
      {!listed && <Acceptance row={row} />}
      {!accepted && !row.task.reviewGate && (
        <>
          <Textarea
            size="sm"
            rows={2}
            aria-label={gt`Review notes`}
            placeholder={gt`Review notes`}
            maxLength={16384}
            disabled={accepting(result)}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
          <div className={controls}>
            <Command
              action={{ _tag: "review", review: { ...details, verdict: "changes-requested" } }}
              onSuccess={() => clearDraft(result, summary)}
            >{gt`Request changes`}</Command>
            {!row.task.inputsChanged && (
              <Command
                action={{ _tag: "review", review: { ...details, verdict: "approved" } }}
                onSuccess={() => clearDraft(result, summary)}
              >{gt`Approve review`}</Command>
            )}
          </div>
        </>
      )}
    </>
  );
}

function Decision() {
  const gt = useGT();
  const [summary, setSummary] = useState("");
  const [rationale, setRationale] = useState("");
  return (
    <details>
      <summary className={summaryClass}>{gt`Record decision`}</summary>
      <div className="space-y-2 pb-2">
        <Input
          size="compact"
          aria-label={gt`Decision`}
          placeholder={gt`Decision`}
          maxLength={16384}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
        />
        <Textarea
          size="sm"
          rows={2}
          aria-label={gt`Reason`}
          placeholder={gt`Reason`}
          maxLength={16384}
          value={rationale}
          onChange={(e) => setRationale(e.target.value)}
        />
        <Command
          disabled={!summary.trim() || !rationale.trim()}
          action={{
            _tag: "decide",
            decision: { summary: summary.trim(), rationale: rationale.trim() },
          }}
          onSuccess={() => {
            setSummary("");
            setRationale("");
          }}
        >{gt`Save`}</Command>
      </div>
    </details>
  );
}
function QuestionControls({
  attempt,
  question,
  action,
}: {
  attempt: TeamleadAttempt;
  question: TeamleadQuestion;
  action: Extract<Action, { _tag: "reserveQuestion" | "releaseQuestion" }> | null;
}) {
  const gt = useGT();
  const { disabled } = use(Panel)!;
  const pending = attempt.questions.filter((q) => q.status === "pending");
  const reserved = question.ownership === "human-reserved";
  return (
    <>
      {pending.length > 1 && (
        <span>#{pending.findIndex((q) => q.requestId === question.requestId) + 1}</span>
      )}
      {question.blocking && <span>{gt`Blocked`}</span>}
      {reserved && <span>{gt`Reserved for you`}</span>}
      {action && (
        <Command action={action}>{reserved ? gt`Release to lead` : gt`Reserve for me`}</Command>
      )}
      <ChildLink child={question.child} label={gt`Answer in thread`} />
      <TeamleadQuestionForm
        key={JSON.stringify([question.child, question.runId, question.requestId])}
        question={question}
        disabled={disabled}
      />
    </>
  );
}

const retryNotes = Atom.family((_attempt: string) => Atom.make("").pipe(Atom.keepAlive));

function Retry({
  attempt,
  rejected,
  disabled,
}: {
  attempt: TeamleadAttempt;
  rejected: boolean;
  disabled: boolean;
}) {
  const gt = useGT();
  const { scope } = use(Panel)!;
  const { taskId, attemptId, planVersion } = attempt;
  const [notes, setNotes] = useAtom(
    retryNotes(
      JSON.stringify([scope.environmentId, scope.leadThreadId, planVersion, taskId, attemptId]),
    ),
  );
  const label = gt`Notes for the next attempt`;
  return (
    <div className="space-y-1.5">
      <Textarea
        size="sm"
        rows={2}
        maxLength={4096}
        value={notes}
        aria-label={label}
        placeholder={label}
        onChange={(event) => setNotes(event.target.value)}
      />
      <Command
        disabled={disabled}
        primary={rejected}
        action={{
          _tag: "retry",
          attempt: { taskId, attemptId, planVersion },
          ...(notes.trim() && { notes: notes.trim() }),
        }}
        onSuccess={() => setNotes((current) => (current === notes ? "" : current))}
      >
        {rejected ? gt`Request correction` : gt`Retry`}
      </Command>
    </div>
  );
}

function useAcceptanceLabels() {
  const gt = useGT();
  return {
    automatic: gt`Automatically accepted`,
    manual: gt`Manually accepted`,
    waived: gt`Accepted without review`,
    unknown: gt`Accepted`,
    stale: gt`Review out of date`,
    pending: gt`Pending`,
    required: gt`Manual acceptance required`,
    landed: gt({ context: "landing status" })`Landed`,
  };
}

function Diagnosis({ task }: { task: Task["task"] }) {
  const gt = useGT();
  const d = task.diagnosis!;
  const analysis = task.reviewGate?.reviewer?.verdict?.analysis ?? task.review?.analysis;
  const plan = d.reassessment;
  const next = plan ? plan.strategy : analysis?.strategy;
  return (
    <div className="space-y-1 wrap-anywhere">
      {d.blocker && <p className="text-warning-foreground">{d.blocker}</p>}
      <details>
        <summary className="cursor-pointer">{gt`Correction history`}</summary>
        <div className="space-y-2 py-1">
          {d.open.map((item) => (
            <p key={item.area + "#" + item.invariant}>
              <strong>
                {item.area} · {item.invariant} × {item.count}
              </strong>
              <br />
              {item.original}
              <br />
              {item.reproductions.join(", ")}
            </p>
          ))}
          {d.recent.map((r) => (
            <p key={r.reviewRevision}>
              <code>{r.sha.slice(0, 8)}</code> · {r.finding}
              <br />
              {r.cause && (
                <>
                  {r.cause} · {r.reproduce} ·{" "}
                </>
              )}
              {r.checks}
              {r.strategy && <> · {r.strategy.change}</>}
            </p>
          ))}
          {analysis && (
            <p>
              {analysis.previous} · {analysis.cause} · {analysis.reproduce} · {analysis.evidence}
            </p>
          )}
          {plan && (
            <Field label={gt`Lead reassessment`}>
              {[plan.architecture, plan.taskSplit, plan.dependencies, plan.modelOrEffort].join(
                " · ",
              )}
            </Field>
          )}
          {next && (
            <Field label={gt`Proposed change`}>
              {next.change} · {next.why} · {next.expected}
            </Field>
          )}
        </div>
      </details>
    </div>
  );
}

function useTaskVerdict(row: Task | undefined) {
  const gt = useGT();
  const attempt = row?.attempt ?? null;
  const status = useAttemptStatus(attempt);
  const labels = useAcceptanceLabels();
  if (!row) return status;
  const { task, review, accepted, state } = row;
  if (task.retryHeld) return gt`Automatic retry blocked`;
  if (state?.kind === "retrying") return gt`Retry scheduled`;
  if (row.rechecking && !accepted) return gt`Rechecking`;
  const step = correctionStep(task);
  if (step === "reassess") return gt`Lead reassessment`;
  if (
    step === "diagnose" ||
    (task.diagnosis?.requested &&
      task.diagnosis.attemptId === attempt?.attemptId &&
      task.reviewGate?.status === "running")
  )
    return gt`Independent diagnosis`;
  if (step === "checks" || step === "blocked") return gt`Automatic retry blocked`;
  if (task.inputConflict) return gt({ context: "task status" })`Prerequisites conflict`;
  if (task.inputsChanged) return gt({ context: "task status" })`Prerequisites changed`;
  if (accepted || row.acceptance === "stale") return labels[row.landed ? "landed" : row.acceptance];
  if (task.reviewGate?.status === "running") return gt`Reviewing`;
  if (task.reviewGate?.status === "blocked") return gt`Review blocked`;
  if (row.unchecked) return gt`Reviewed, checks not confirmed`;
  if (review?.verdict === "changes-requested") return gt`Changes requested`;
  if (state?.kind === "queued") return gt`Waiting for a free slot`;
  if (review || (row.settled && task.reviewGate?.status === "pending"))
    return labels[row.acceptance];
  if (state?.kind === "blocked") return gt`Waiting for prerequisites`;
  return status;
}

function PlanTaskStatus({ row }: { row: Task | undefined }) {
  const verdict = useTaskVerdict(row);
  return (
    <span className="ms-1 rounded bg-muted px-1 font-normal text-muted-foreground">{verdict}</span>
  );
}

function BackupStatus({ backup }: { backup: NonNullable<Task["task"]["backup"]> }) {
  const gt = useGT();
  const labels = {
    pending: gt`Pending`,
    paused: gt`Paused`,
    current: gt`Backed up`,
    error: gt`Backup failed`,
    offline: gt`Offline`,
    blocked: gt`Backup blocked`,
    idle: gt`Waiting for a commit`,
    disabled: gt`Disabled`,
  };
  return (
    <span className="break-all text-muted-foreground">
      {gt`Worker backup`} · {labels[backup.state]} · {gt`Local`}{" "}
      <code>{backup.localSha.slice(0, 8)}</code> · {gt`Origin`}{" "}
      <code>{backup.record.confirmedSha?.slice(0, 8) ?? gt`Not confirmed`}</code>
    </span>
  );
}

function BackupRetry({ row }: { row: Task }) {
  const gt = useGT();
  const { scope, leads } = use(Panel)!;
  const enabled = useAtomValue(
    leads.teamAtom(scope),
    (team) =>
      !team?.session.halted &&
      team?.session.permissions?.backupRepositoryId ===
        row.task.backup?.record.assignment.repositoryId,
  );
  const backup = row.task.backup;
  if (
    !enabled ||
    !backup ||
    row.review ||
    row.attempt?.control === "user" ||
    !["blocked", "error", "offline"].includes(backup.state)
  )
    return null;
  return (
    <Command
      action={{ _tag: "retryBackup", attempt: backup.record.assignment.attempt }}
    >{gt`Retry backup`}</Command>
  );
}
function TeamTask({
  listed,
  row,
  id,
  limit,
  halted,
}: {
  listed: boolean;
  row: Task;
  id: string;
  limit: number | undefined;
  halted: boolean;
}) {
  const gt = useGT();
  const { task, attempt, spec, review, accepted, state, leadHeld } = row;
  const [expanded, setExpanded] = useState(false);
  const verdict = useTaskVerdict(row);
  const step = correctionStep(task);
  const active =
    attempt &&
    (!terminal(attempt.status) ||
      attempt.hasPendingChildRuns ||
      attempt.workState !== "result_available" ||
      attempt.pendingApproval ||
      attempt.questions.some((q) => q.status === "pending"));
  return (
    <details id={id} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className={summaryClass}>
        <span className={spec?.cancelled ? "text-muted-foreground" : undefined}>
          {spec?.title ?? task.taskId}
        </span>{" "}
        <span className={accepted ? "text-success-foreground" : "text-muted-foreground"}>
          {" "}
          · {spec?.cancelled ? gt`Cancelled` : verdict}
          {state?.kind === "lead" && (
            <> · {leadHeld ? gt`Waiting for you` : gt`Waiting for the lead`}</>
          )}
        </span>
        {task.backup && <BackupStatus backup={task.backup} />}
        {task.reviewGate?.status === "settled" && (
          <>
            {" "}
            · <ReviewLevel level={row.independence} />
          </>
        )}
      </summary>
      {expanded && (
        <div className="space-y-2 pb-3">
          {task.backup && (
            <>
              <Field label={gt`Local`}>{task.backup.localSha}</Field>
              <Field label={gt`Origin`}>
                {task.backup.record.confirmedSha ?? gt`Not confirmed`}
              </Field>
              <BackupRetry row={row} />
            </>
          )}
          {spec && (
            <>
              <details>
                <summary className={summaryClass}>{gt`Details`}</summary>
                <p dir="auto" className="whitespace-pre-wrap">
                  {spec.brief}
                </p>
              </details>
              {spec.dependsOn.length > 0 && (
                <Field label={gt`Depends on`}>{spec.dependsOn.join(", ")}</Field>
              )}
            </>
          )}
          {task.inputConflict && (
            <>
              <InputConflict conflict={task.inputConflict} />
              {task.inputConflict.reason === "incomplete-history" ? (
                <>
                  <p>{gt`Fetch the full history of the repository, for example with ${{ command: "git fetch --unshallow" }}, then check again.`}</p>
                  <Command
                    action={{ _tag: "recheckInputs", taskId: task.taskId }}
                  >{gt`Check again`}</Command>
                </>
              ) : task.inputConflict.reason === "conflict" ? (
                <p>
                  {conflictsWithBase(task.inputConflict)
                    ? gt`The task starts when its prerequisites or the starting commit change. Approve a plan with a starting commit that the result of ${{ inputTaskId: task.inputConflict.inputTaskId }} applies to, or ask the lead to add a task with a reviewer that redoes that work from the current starting commit, and to make this task depend on it instead.`
                    : gt`The task starts when its prerequisites change. Ask the lead to add a task with a reviewer that depends on one of the conflicting tasks and merges the result of the other, and to add that task to this task's dependencies.`}
                </p>
              ) : (
                <p>{gt`The task starts when its prerequisites change.`}</p>
              )}
            </>
          )}
          {task.diagnosis && <Diagnosis task={task} />}
          {task.retryHeld && <p className="text-warning-foreground">{task.retryHeld}</p>}
          {task.inputsChanged && (
            <p className="text-warning-foreground">{gt`Its prerequisite results changed after this attempt started. Retry it to start from the current results.`}</p>
          )}
          {limit !== undefined ? (
            <div className="flex flex-wrap gap-x-3 text-muted-foreground">
              {!!task.failureCount && (
                <span>{gt`Failures ${{ count: task.failureCount }} of ${{ limit }}`}</span>
              )}
              {!!task.rejectionCount && (
                <span>{gt`Rejections ${{ count: task.rejectionCount }} of ${{ limit }}`}</span>
              )}
            </div>
          ) : (
            !!task.rejectionCount && (
              <Field label={gt`Changes requested`}>{task.rejectionCount}</Field>
            )
          )}
          {attempt && (
            <>
              <Attempt attempt={attempt} />
              {attempt.questions
                .filter(
                  (q) =>
                    !teamleadAwaitsAnswer(attempt) &&
                    q.status === "pending" &&
                    !q.blocking &&
                    q.ownership === "lead-answerable",
                )
                .map((q) => (
                  <div key={q.requestId} className={controls} data-request-id={q.requestId}>
                    {gt`Question`}
                    <QuestionControls
                      attempt={attempt}
                      question={q}
                      action={{
                        _tag: "reserveQuestion",
                        attempt: {
                          taskId: attempt.taskId,
                          planVersion: attempt.planVersion,
                          attemptId: attempt.attemptId,
                        },
                        question: { child: q.child, runId: q.runId, requestId: q.requestId },
                      }}
                    />
                  </div>
                ))}
              {!spec?.cancelled && (
                <>
                  <Reviewer key={attempt.attemptId + (row.result?.resultSha ?? "")} row={row} />
                  {!active && row.settled && (
                    <Review key={`review-${attempt.attemptId}`} row={row} listed={listed} />
                  )}
                  {!accepted &&
                    state?.kind !== "retrying" &&
                    !row.rechecking &&
                    row.acceptance !== "required" &&
                    task.reviewGate?.status !== "running" &&
                    !reviewActive(task.reviewGate) &&
                    (active ? (
                      <Command
                        action={{
                          _tag: "cancel",
                          attempt: {
                            taskId: attempt.taskId,
                            attemptId: attempt.attemptId,
                            planVersion: attempt.planVersion,
                          },
                        }}
                      >{gt`Cancel attempt`}</Command>
                    ) : (
                      <Retry
                        key={`retry-${attempt.attemptId}`}
                        attempt={attempt}
                        rejected={review?.verdict === "changes-requested"}
                        disabled={
                          halted ||
                          (!!step && step !== "retry") ||
                          attempt.control === "user" ||
                          task.reviewGate?.reviewer?.control === "user"
                        }
                      />
                    ))}
                </>
              )}
            </>
          )}
          <Landing row={row} listed={listed} />
        </div>
      )}
    </details>
  );
}

function TeamleadApproval({
  child,
  request,
  title,
}: {
  child: Child;
  request: NonNullable<TeamleadAttempt["pendingApproval"]>;
  title: string;
}) {
  const { disabled } = use(Panel)!;
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(child));
  const live = useAtomValue(
    environmentThreadDetails.stateAtom(child),
    (state) =>
      state.status === "live" &&
      state.data._tag === "Some" &&
      state.data.value.turnItems.findLast(
        (item) => item.type === "approval_request" && item.requestId === request.requestId,
      )?.runId === request.runId,
  );
  const approval = pending?.approvals.find((item) => item.requestId === request.requestId);
  if (!live || !approval) return null;
  return (
    <div className="w-full">
      <ChildApproval entry={{ thread: child, title, approval }} disabled={disabled} />
    </div>
  );
}

function revealTeamItem(document: Document, target: string) {
  const item = document.getElementById(target);
  if (!item) return;
  item.parentElement?.closest("details")?.setAttribute("open", "");
  if (item.tagName === "DETAILS") item.setAttribute("open", "");
  (item.querySelector<HTMLElement>(":scope > summary") ?? item).focus();
  item.scrollIntoView({ block: "nearest" });
}

function Jump({ target, children }: { target: string; children: ReactNode }) {
  return (
    <Button
      size="xs-multiline"
      variant="outline"
      aria-controls={target}
      onClick={(e) => revealTeamItem(e.currentTarget.ownerDocument, target)}
    >
      {children}
      <ArrowUpRightIcon aria-hidden />
    </Button>
  );
}

function Attention({
  item,
  prefix,
  rows,
  proposal,
}: {
  proposal: boolean;
  item: TeamleadAttention;
  prefix: string;
  rows: ReadonlyMap<string, Task>;
}) {
  const gt = useGT();
  const { chat } = use(Panel)!;
  const panelIndex = use(TeamleadDocked) && !chat;
  const alertId = prefix + "alert-" + encodeURIComponent(item.key);
  const taskId = attentionTaskId(item);
  const row = taskId && rows.get(taskId);
  if (item.kind === "lead")
    return panelIndex ? (
      <li>
        <Jump target={alertId}>{gt`Waiting for you`}</Jump>
      </li>
    ) : (
      <li id={alertId} tabIndex={-1}>
        <p className="font-medium">
          {item.hold === "stopped"
            ? gt`The lead's decisions are held after a Stop. Send the lead a message to release them.`
            : item.hold === "held"
              ? gt`The lead's decisions are held. Send the lead a message or choose Resume thread to release them.`
              : gt`The lead's decisions wait while the lead is in plan mode. Leave plan mode to send them.`}
        </p>
      </li>
    );
  const label = {
    plan: proposal ? gt`Review proposal` : gt`Review plan`,
    permission: gt`Needs approval`,
    control: gt`Waiting for you`,
    question: gt`Question`,
    setup: gt`Setup`,
    "unimported-setup": gt`Setup not imported`,
    limit: gt`Correction limit reached`,
    failure:
      "attempt" in item && item.attempt.status === "interrupted" ? gt`Interrupted` : gt`Failed`,
    review: row?.acceptance === "stale" ? gt`Review out of date` : gt`Review`,
    "review-blocked": gt`Review blocked`,
    "changes-requested": gt`Changes requested`,
    accept: gt`Review`,
    stale: gt`Target changed`,
    blocked: gt`Blocked`,
    requested: gt`Ready for authorization`,
    conflict: gt({ context: "task status" })`Prerequisites conflict`,
    "inputs-changed": gt({ context: "task status" })`Prerequisites changed`,
    stopped:
      "attempt" in item && item.attempt.status === "cancelled"
        ? gt({ context: "task status" })`Stopped`
        : gt`Finished without a commit`,
  }[item.kind];
  const title = row?.spec?.title ?? taskId;
  const memberTitle =
    title && "reviewer" in item && item.reviewer ? `${title} · ${gt`Reviewer`}` : title;
  const targetId = prefix + (taskId ? "task-" + taskId : proposal ? "/proposal" : "");
  if (panelIndex)
    return (
      <li>
        <Jump target={item.kind === "plan" ? targetId : alertId}>
          {label}
          {memberTitle && <> · {memberTitle}</>}
          {"planVersion" in item && <> · v{item.planVersion}</>}
        </Jump>
      </li>
    );
  return (
    <li id={alertId} tabIndex={-1} className={controls}>
      <button
        type="button"
        className="min-w-0 cursor-pointer rounded text-left font-medium text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-controls={targetId}
        data-request-id={item.kind === "question" ? item.question.requestId : undefined}
        onClick={(e) => revealTeamItem(e.currentTarget.ownerDocument, targetId)}
      >
        {memberTitle ? <>{memberTitle} · </> : null}
        {label}
      </button>
      {item.kind === "permission" && item.attempt.child && (
        <>
          <ChildLink child={item.attempt.child} label={gt`Open approval`} />
          <TeamleadApproval
            child={item.attempt.child}
            request={item.approval}
            title={memberTitle ?? item.attempt.taskId}
          />
        </>
      )}
      {item.kind === "question" && (
        <QuestionControls
          attempt={item.attempt}
          question={item.question}
          action={item.ownershipAction}
        />
      )}
      {item.kind === "conflict" && <InputConflict conflict={item.conflict} />}
      {item.kind === "unimported-setup" && <UnimportedSetup setup={item} />}
      {"result" in item && row && <Acceptance row={row} />}
      {item.controlled &&
        [item.controlled.currentAttempt, item.controlled.reviewGate?.reviewer].map(
          (member) =>
            member?.control === "user" && (
              <Command
                key={member.attemptId}
                action={{
                  _tag: "releaseControl",
                  attempt: {
                    taskId: member.taskId,
                    attemptId: member.attemptId,
                    planVersion: member.planVersion,
                  },
                }}
              >
                {gt`Release control`} ·{" "}
                {member === item.controlled?.currentAttempt ? gt`Worker` : gt`Reviewer`}
              </Command>
            ),
        )}
      {item.kind === "requested" && (
        <div className="w-full space-y-1">
          <Target target={item.target} />
          <AuthorizeLanding target={item.target} />
        </div>
      )}
    </li>
  );
}

type Settings = Extract<Action, { _tag: "setPermissions" }>;
function usePermissionLabels() {
  const gt = useGT();
  return {
    team: gt`This team`,
    project: gt`Project default`,
    supervised: gt`Supervised`,
    autonomous: gt`Autonomous`,
    "full-trust": gt`Full trust`,
  };
}

function PermissionSummary({ settings }: { settings: Settings | TeamleadPermissions }) {
  const gt = useGT();
  const labels = usePermissionLabels();
  return (
    <div>
      <strong>
        {labels[settings.level]} · {labels[settings.mode]}
      </strong>
      {settings.mode !== "supervised" && (
        <p>
          {gt`Automatic retries`} ·{" "}
          {settings.retries === "unlimited"
            ? gt`Unlimited`
            : settings.retries === "automatic"
              ? gt`Automatic`
              : settings.retries === 0
                ? gt`Disabled`
                : settings.retries}
        </p>
      )}
      {"limits" in settings && (
        <details>
          <summary className={summaryClass}>
            {gt`Total task cap`} · {totalTaskCap(settings) ?? gt`None`} · {gt`Parallel workers`} ·{" "}
            {Math.min(settings.workerCeiling ?? Infinity, settings.maxParallelism)}
          </summary>
          <ScopeDetails plan={settings} />
        </details>
      )}
      {settings.backupRepositoryId && (
        <p>
          {gt`Backup repository`} · <code>{settings.backupRepositoryId}</code>
        </p>
      )}
      {settings.publication && (
        <code>
          {settings.publication.repositoryId} · {settings.publication.mergeRef}
        </code>
      )}
    </div>
  );
}

// The same editor moves between chat and the maximized panel. Keep edits scoped to the
// displayed plan and grants, so an authority change cannot reuse stale form values.
type PermissionDraft = {
  level?: Settings["level"];
  mode?: Settings["mode"];
  count?: string;
  total?: string;
  ceiling?: string;
  unlimited?: boolean;
  backup?: boolean;
  backupRepository?: string;
  publish?: boolean;
  repository?: string;
  branch?: string;
};
const permissionDrafts = Atom.family((_key: string) => Atom.make<PermissionDraft>({}));

function PermissionEditor({
  draft,
  edit,
  projectId,
  level,
  grant,
  plan,
}: {
  draft: PermissionDraft;
  edit: (change: PermissionDraft) => void;
  projectId: ProjectId;
  level: Settings["level"];
  grant: TeamleadPermissions | undefined;
  plan: TeamleadStoredPlan | undefined;
}) {
  const gt = useGT();
  const labels = usePermissionLabels();
  const mode = draft.mode ?? grant?.mode ?? "supervised";
  const count =
    draft.count ??
    (typeof grant?.retries === "number" && grant.mode !== "supervised"
      ? String(grant.retries)
      : "");
  const total = draft.total ?? (grant ? String(totalTaskCap(grant) ?? "") : "");
  const ceiling = draft.ceiling ?? String(grant?.workerCeiling ?? "");
  const validLimit = (value: string) =>
    !value || (/^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value)));
  const unlimited = draft.unlimited ?? grant?.retries === "unlimited";
  const backup = level === "team" && (draft.backup ?? !!grant?.backupRepositoryId);
  const backupRepositoryId = (draft.backupRepository ?? grant?.backupRepositoryId ?? "").trim();
  const publish = draft.publish ?? !!grant?.publication;
  const repository = draft.repository ?? grant?.publication?.repositoryId ?? "";
  const branch = draft.branch ?? grant?.publication?.mergeRef.slice("refs/heads/".length) ?? "";
  const supervised = mode === "supervised";
  const repositoryId = repository.trim().toLowerCase();
  const mergeRef = "refs/heads/" + branch.trim();
  const action: Settings = {
    _tag: "setPermissions",
    level,
    projectId,
    mode,
    ...(supervised && { change: "supervise" as const }),
    totalTaskCap: total ? Number(total) : null,
    workerCeiling: ceiling ? Number(ceiling) : null,
    retries: supervised ? 0 : unlimited ? "unlimited" : count === "" ? "automatic" : Number(count),
    ...(!supervised && backup && { backupRepositoryId }),
    ...(!supervised && publish && { publication: { repositoryId, mergeRef } }),
  };
  const invalid = supervised
    ? !plan?.limits || grant?.mode === "supervised"
    : !plan?.limits ||
      !validLimit(total) ||
      !validLimit(ceiling) ||
      (grant?.level === level &&
        grant.mode === action.mode &&
        grant.retries === action.retries &&
        totalTaskCap(grant) === action.totalTaskCap &&
        (grant.workerCeiling ?? null) === action.workerCeiling &&
        grant.maxParallelism === plan.maxParallelism &&
        Equal.equals(grant.limits, plan.limits) &&
        grant.backupRepositoryId === action.backupRepositoryId &&
        Equal.equals(grant.publication, action.publication)) ||
      (backup && !/^file:\/[^\r\n]+$/u.test(backupRepositoryId)) ||
      (!unlimited && !!count && (!/^\d{1,3}$/u.test(count) || Number(count) > 100)) ||
      (publish && (!/^[^\s/:]+\/[^\s/]+\/\S+$/u.test(repositoryId) || !branch.trim()));
  return (
    <div className="space-y-2">
      <Select
        value={mode}
        onValueChange={(value) => {
          if (value) edit({ mode: value });
        }}
      >
        <SelectTrigger size="compact" aria-label={gt`TeamLead permissions`}>
          <SelectValue>{labels[mode]}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {(["supervised", "autonomous", "full-trust"] as const).map((key) => (
            <SelectItem key={key} value={key}>
              {labels[key]}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {supervised && <p>{gt`Approve each plan and revision. Existing approved work continues.`}</p>}
      {!supervised && (
        <>
          <p>{gt`Allow automatic starts, plan edits, review recovery and retries within the plan limits.`}</p>
          <p>
            {mode === "full-trust"
              ? gt`Covered replacement plans can start automatically.`
              : gt`Replacement plans require approval.`}
          </p>
          <div className={controls}>
            <label className="min-w-24 flex-1">
              {gt`Total task cap`}
              <Input
                size="compact"
                inputMode="numeric"
                placeholder={gt`None`}
                value={total}
                aria-invalid={!validLimit(total)}
                onChange={(e) => edit({ total: e.target.value })}
              />
            </label>
            <label className="min-w-24 flex-1">
              {gt`Parallel workers`}
              <Input
                size="compact"
                inputMode="numeric"
                placeholder={gt`Auto`}
                value={ceiling}
                aria-invalid={!validLimit(ceiling)}
                onChange={(e) => edit({ ceiling: e.target.value })}
              />
            </label>
          </div>
          {grant && grant.totalTaskCap === undefined && (
            <Button
              size="xs-multiline"
              variant="outline"
              onClick={() => edit({ total: "" })}
            >{gt`Remove legacy task cap`}</Button>
          )}
          <div className={controls}>
            <label className="min-w-0 flex-1 space-y-1">
              {gt`Automatic retries`}
              <Input
                size="compact"
                type="number"
                min={0}
                max={100}
                placeholder={gt`Automatic`}
                disabled={unlimited}
                value={count}
                onChange={(event) => edit({ count: event.target.value })}
              />
            </label>
            <label className={controls}>
              <Checkbox
                checked={unlimited}
                onCheckedChange={(value) => edit({ unlimited: value })}
              />
              {gt`Unlimited`}
            </label>
          </div>
          {level === "team" && (
            <>
              <label className={controls}>
                <Checkbox checked={backup} onCheckedChange={(value) => edit({ backup: value })} />
                {gt`Back up committed work to isolated worker branches before review`}
              </label>
              {backup && (
                <label className="block space-y-1">
                  {gt`Backup repository`}
                  <Input
                    size="compact"
                    placeholder="file:/path/to/origin.git"
                    value={draft.backupRepository ?? grant?.backupRepositoryId ?? ""}
                    onChange={(event) => edit({ backupRepository: event.target.value })}
                  />
                  <span>{gt`Only a verified local bare origin is supported. Backups do not accept results or open pull requests.`}</span>
                </label>
              )}
            </>
          )}
          <label className={controls}>
            <Checkbox checked={publish} onCheckedChange={(value) => edit({ publish: value })} />
            {gt`Push reviewed branches and open pull requests`}
          </label>
          {publish && (
            <>
              <label className="block space-y-1">
                {gt`Repository`}
                <Input
                  size="compact"
                  placeholder="github.com/owner/repo"
                  value={repository}
                  onChange={(event) => edit({ repository: event.target.value })}
                />
              </label>
              <label className="block space-y-1">
                {gt`Target branch`}
                <Input
                  size="compact"
                  placeholder="main"
                  value={branch}
                  onChange={(event) => edit({ branch: event.target.value })}
                />
              </label>
              <p>
                {mode === "full-trust"
                  ? gt`Allow merges into this branch when all checks pass.`
                  : gt`Merges require your approval.`}
              </p>
            </>
          )}
          <p className="text-muted-foreground">{gt`Saving can start covered work immediately. Existing stops stay in effect.`}</p>
        </>
      )}
      <div className={controls}>
        <Command action={action} primary disabled={invalid}>{gt`Save permissions`}</Command>
        {level === "team" && grant?.level === "team" && (
          <Command
            action={{
              _tag: "setPermissions",
              level,
              projectId,
              mode: "supervised",
              retries: 0,
              change: "inherit",
            }}
          >{gt`Use project default`}</Command>
        )}
        {grant?.level === level && (
          <Command
            action={{ _tag: "setPermissions", projectId, level, mode: "supervised", retries: 0 }}
          >{gt`Revoke permissions`}</Command>
        )}
      </div>
    </div>
  );
}

function Permissions({
  id,
  projectId,
  session,
  plan,
}: {
  projectId: ProjectId;
  id: string;
  session: TeamleadSession;
  plan: TeamleadStoredPlan | undefined;
}) {
  const gt = useGT();
  const labels = usePermissionLabels();
  const active = session.permissions;
  const [draft, setDraft] = useAtom(
    permissionDrafts(
      JSON.stringify([
        id,
        session.planVersion,
        active?.commandId,
        session.projectPermissions?.commandId,
      ]),
    ),
  );
  const level = draft.level ?? active?.level ?? "team";
  const grant = level === "project" ? session.projectPermissions : active;
  const covered = active && plan && coversPlan(active, plan);
  const editing = Object.keys(draft).some((key) => key !== "level");
  return (
    <details id={id}>
      <summary className={summaryClass}>
        {gt`TeamLead permissions`} · {labels[active?.mode ?? "supervised"]}
        {active ? <> · {labels[active.level]}</> : <> · {gt`Fallback`}</>}
        {active && active.mode !== "supervised" && (
          <> · {!plan ? gt`Loading…` : covered ? gt`Plan covered` : gt`Changed limits`}</>
        )}
        {editing && <> · {gt`Unsaved changes`}</>}
      </summary>
      <div className="space-y-2 pb-2">
        {active && active.mode !== "supervised" && plan && !covered && (
          <p className="text-warning-foreground">{gt`This plan needs separate approval.`}</p>
        )}
        {plan?.limits && (
          <details>
            <summary className={summaryClass}>{gt`Plan limits`}</summary>
            <ScopeDetails plan={plan} />
          </details>
        )}
        {active && <PermissionSummary settings={active} />}
        <div className={controls}>
          {(["team", "project"] as const).map((key) => (
            <Button
              key={key}
              aria-pressed={key === level}
              variant={level === key ? "secondary" : "outline"}
              size="xs-multiline"
              onClick={() => {
                if (key !== level) setDraft({ level: key });
              }}
            >
              {labels[key]}
            </Button>
          ))}
        </div>
        {level === "project" && (
          <p className="text-muted-foreground">{gt`Applies to this team and new teams in the project. Team settings take priority.`}</p>
        )}
        {session.projectPermissions && !Equal.equals(session.projectPermissions, active) && (
          <PermissionSummary settings={session.projectPermissions} />
        )}
        {!session.projectPermissions && (
          <p>
            {gt`Project default`} · {gt`Supervised`}
          </p>
        )}
        <PermissionEditor
          draft={draft}
          edit={(change) => setDraft((current) => ({ ...current, ...change }))}
          projectId={projectId}
          level={level}
          grant={grant}
          plan={plan}
        />
      </div>
    </details>
  );
}

function deliveryLabel(
  status: NonNullable<Task["task"]["deliveryOutcome"]>["status"],
  gt: ReturnType<typeof useGT>,
) {
  return {
    "confirmation-required": gt`Checks passed on rerun. Confirm publication to push.`,
    "access-held": gt`Delivery blocked by permissions`,
    "push-deferred": gt`Push deferred`,
    "check-held": gt`Project check did not pass`,
    "check-pending": gt`Retrying project check`,
    "already-present": gt`Already on remote`,
    "push-held": gt`Push blocked or failed`,
    pushed: gt`Branch pushed`,
    "pr-held": gt`Pull request blocked or failed`,
    "pr-opened": gt`Pull request opened`,
  }[status];
}

function HistoryChange({ change }: { change: TeamleadHistoryEntry["change"] }) {
  const gt = useGT();
  if (change._tag === "attempt") return <Attempt attempt={change.attempt} />;
  if (change._tag === "backup")
    return (
      <strong>
        {change.taskId} · {gt`Worker backup`} · {change.sha}
      </strong>
    );
  if (change._tag === "delivery")
    return (
      <>
        <strong>
          {change.taskId} · {deliveryLabel(change.outcome.status, gt)}
        </strong>
        <Field label={gt`Result`}>{change.outcome.result.resultSha}</Field>
      </>
    );
  if (change._tag === "verification")
    return (
      <strong>
        {change.taskId} · {change.run.requested.map(({ id }) => id).join(", ")} ·{" "}
        {
          {
            pending: gt`Pending`,
            running: gt`Running`,
            failed: gt`Failed`,
            cancelled: gt`Cancelled`,
            passed: gt`Passed`,
            partial: gt`Checks incomplete`,
          }[change.run.status]
        }
        {change.accepted && <> · {gt`Accepted`}</>}
      </strong>
    );
  if (change._tag === "reviewGate") {
    const { gate } = change;
    return (
      <>
        <strong>
          {change.taskId} ·{" "}
          {
            {
              pending: gt`Pending`,
              running: gt`Reviewing`,
              blocked: gt`Review blocked`,
              revoked: gt`Review revoked`,
              settled: gt`Reviewed`,
              waived: gt`Accepted by the user without independent review`,
            }[gate.status]
          }
        </strong>
        <ReviewerPolicy policy={gate.policy} />
        {gate.status === "settled" && <ReviewLevel level={gate.independence} />}
        {gate.target && (
          <Field label={gt`Result`}>
            {gate.target.branch} · {gate.target.resultSha} · {gate.target.runId}
          </Field>
        )}
        {gate.reviewer && <Attempt attempt={gate.reviewer} />}
        {gate.status === "settled" && gate.reviewer?.verdict && (
          <p>
            {gate.reviewer.verdict.verdict === "approved" ? gt`Approved` : gt`Changes requested`} ·{" "}
            {gate.reviewer.verdict.summary}
          </p>
        )}
        <ReviewReason gate={gate} />
      </>
    );
  }
  if (change._tag === "accountHold")
    return (
      <p>
        {change.taskId} · {change.message}
      </p>
    );
  if (change._tag === "inputConflict")
    return (
      <>
        <strong>
          {change.taskId} · {gt({ context: "task status" })`Prerequisites conflict`}
        </strong>
        <InputConflict conflict={change.conflict} />
      </>
    );
  if (change._tag === "inputsChanged")
    return (
      <strong>
        {change.taskIds.join(", ")} · {gt({ context: "task status" })`Prerequisites changed`}
      </strong>
    );
  if (change._tag === "landingCheck")
    return (
      <>
        <strong>
          {change.check.landing
            ? {
                claimed: gt({ context: "landing status" })`Landing`,
                submitted: gt({ context: "landing status" })`Merge submitted`,
                landed: gt({ context: "landing status" })`Landed`,
              }[change.check.landing.state]
            : {
                ready: gt`Ready for authorization`,
                blocked: gt`Blocked`,
                stale: gt`Target changed`,
              }[change.check.status]}
        </strong>
        <Target target={change.check.target} />
        {change.check.reason}
      </>
    );
  if (change._tag === "retryHeld")
    return (
      <p>
        {gt`Automatic retry blocked`} · {change.attempt.taskId} · {change.attempt.attemptId} ·{" "}
        {change.actor.grant?.commandId} · {change.reason}
      </p>
    );
  if (change._tag === "projectPermissions")
    return (
      <>
        <p>
          {gt`Project default`} · {change.actor.id} · {change.source}
        </p>
        {change.grant ? <PermissionSummary settings={change.grant} /> : gt`Supervised`}
      </>
    );
  const { action, actor } = change;
  const title = {
    retryBackup: gt`Retry backup`,
    answerQuestion: gt`Answer question`,
    setPermissions: gt`TeamLead permissions`,
    propose: gt`Plan`,
    revise: gt`Task list revised`,
    declineProposal: gt`Proposal declined`,
    halt: gt`Halt`,
    resume: gt`Resume`,
    takeControl: gt`Take control`,
    releaseControl: gt`Release control`,
    approveAndStart: gt`Approve and start`,
    attachReviewer: gt`Assign reviewer`,
    revokeReviewer: gt`Revoke review`,
    acceptWithoutReview: gt`Accepted by the user without independent review`,
    review: gt`Review`,
    accept: gt`Accept result`,
    retry: gt`Retry`,
    cancel: gt`Cancel attempt`,
    decide: gt`Decision`,
    checkLanding: gt`Check target`,
    authorizeLanding: gt`Authorize target`,
    revokeLanding: gt`Revoke authorization`,
    recheckInputs: gt`Check again`,
    releaseQuestion: gt`Release to lead`,
    reserveQuestion: gt`Reserve for me`,
  }[action._tag];
  return (
    <>
      <strong>{title}</strong> · {actor.id}
      {actor.citation && (
        <blockquote className="whitespace-pre-wrap border-l pl-2" dir="auto">
          {actor.citation.quote} · {actor.citation.messageId}
        </blockquote>
      )}
      {actor.grant && (
        <p>
          {actor.grant.level === "team" ? gt`This team` : gt`Project default`} ·{" "}
          {actor.grant.projectId} · {actor.grant.commandId}
        </p>
      )}
      {action._tag === "setPermissions" && (
        <>
          <PermissionSummary settings={action} />
          <code>
            {action.projectId} · {change.commandId}
          </code>
        </>
      )}
      {"policy" in action && <ReviewerPolicy policy={action.policy} />}
      {"target" in action && <Target target={action.target} />}
      {"planVersion" in action && <> · v{action.planVersion}</>}
      {action._tag === "revise" && (
        <p className="whitespace-pre-line">
          {action.edits
            .map((edit) => {
              const label = {
                add: gt`Added`,
                update: gt`Updated`,
                cancel: gt`Cancelled`,
                restore: gt`Restored`,
              }[edit._tag];
              const taskId = edit._tag === "add" ? edit.task.taskId : edit.taskId;
              return [label, taskId].join(" · ");
            })
            .join("\n")}
        </p>
      )}
      {action._tag === "retry" && action.notes && (
        <p className="whitespace-pre-wrap" dir="auto">
          {action.notes}
        </p>
      )}
      {"confirmedBaseSha" in action && <code>{action.confirmedBaseSha}</code>}
      {"attempt" in action && (
        <p>
          {action.attempt.taskId} · {action.attempt.attemptId}
        </p>
      )}
      {"question" in action && <code>{action.question.requestId}</code>}
      {"decision" in action && (
        <p>
          {action.decision.taskId} {action.decision.summary} · {action.decision.rationale}
        </p>
      )}
      {"review" in action && (
        <p>
          {action.review.result.taskId} · {action.review.result.resultSha} ·{" "}
          {
            {
              pending: gt`Pending`,
              approved: gt`Approved`,
              "changes-requested": gt`Changes requested`,
            }[action.review.verdict]
          }{" "}
          {action.review.summary}
        </p>
      )}
      {"result" in action && (
        <p>
          {action.result.taskId} · {action.result.resultSha}
        </p>
      )}
    </>
  );
}

function History() {
  const gt = useGT();
  const { leads, scope } = use(Panel)!;
  const [cursor, setCursor] = useState<number>();
  const history = useAtomValue(leads.historyAtom(scope, cursor));
  return (
    <>
      {cursor !== undefined && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => setCursor(undefined)}
        >{gt`Latest`}</Button>
      )}
      {history._tag === "Success" ? (
        <>
          <ol className="divide-y">
            {history.value.entries.map((entry) => (
              <li key={entry.revision} className="space-y-1 py-2">
                <div className="text-muted-foreground">
                  #{entry.revision} · <RelativeTime timestamp={entry.at} />
                </div>
                <HistoryChange change={entry.change} />
              </li>
            ))}
          </ol>
          {history.value.nextBeforeRevision !== null && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => setCursor(history.value.nextBeforeRevision ?? undefined)}
            >{gt`Older`}</Button>
          )}
        </>
      ) : history._tag === "Failure" ? (
        <p role="alert">{gt`Could not load history`}</p>
      ) : (
        gt`Loading…`
      )}
    </>
  );
}

type Team = ReturnType<typeof selectTeamlead>;

function TeamProgress({ team, progress }: { team: Team; progress: string | undefined }) {
  const gt = useGT();
  const { chat } = use(Panel)!;
  const panelIndex = use(TeamleadDocked) && !chat;
  const labels = useAcceptanceLabels();
  const approved = team.session.startApproval?.planVersion === team.session.planVersion;
  const settings = useAtomValue(
    serverEnvironment.settingsValueAtom(team.session.scope.environmentId),
  );
  const hardCeiling = settings?.teamlead.maxWorkers ?? null;
  const capacity = team.plan && teamleadCapacity(team.session, team.plan, { hardCeiling });
  const limit = team.plan && workerLimit(team.session, team.plan, hardCeiling);
  const active = team.tasks.filter(({ spec }) => !spec?.cancelled);
  const accepted = active.filter((row) => row.accepted);
  const count = accepted.length;
  const working = active.filter(
    ({ state, task }) => state?.kind === "working" || task.reviewGate?.status === "running",
  );
  const reviewing = working.filter((row) => row.task.reviewGate?.status === "running");
  const next =
    working[0] ?? active.find(({ state }) => state?.kind === "lead" || state?.kind === "user");
  return (
    <>
      {approved && capacity && limit && !team.complete && (
        <div className={controls}>
          <span>
            {gt`Slots in use`} {capacity.occupied}/{limit}
          </span>
          {capacity.occupied > limit ? (
            <span>{gt`Waiting for active work to finish before applying the lower limit.`}</span>
          ) : capacity.limitedBy === "ceiling" || capacity.limitedBy === "authorization" ? (
            <span>{gt`Waiting for a free slot`}</span>
          ) : (
            active.some((row) => row.state?.kind === "blocked") && (
              <span>{gt`Waiting for prerequisites`}</span>
            )
          )}
        </div>
      )}
      {approved &&
        active.map((row) => {
          const delivery = row.task.deliveryOutcome;
          const verified = row.verification?.status === "verified";
          const checks = row.rechecking
            ? row.verification?.run.requested.map((check) => check.id)
            : verified
              ? row.verification?.run.target.required?.map((check) => check.id)
              : row.verification?.outstanding;
          const pending = row.state?.kind === "retrying";
          if (
            !row.task.backup &&
            !row.rechecking &&
            !row.verification &&
            !pending &&
            !row.task.retryHeld &&
            !delivery
          )
            return null;
          return (
            <div key={row.task.taskId} className="break-words">
              {row.spec?.title ?? row.task.taskId} ·{" "}
              {row.task.backup && (
                <>
                  <BackupStatus backup={row.task.backup} />
                  <BackupRetry row={row} />
                </>
              )}
              {pending
                ? gt`Retry scheduled`
                : (row.task.retryHeld ??
                  (row.rechecking
                    ? gt`Rechecking`
                    : verified
                      ? gt`Checks verified`
                      : row.verification
                        ? gt`Checks not confirmed`
                        : null))}
              {!!checks?.length && <> · {checks.join(", ")}</>}
              {delivery &&
                row.result &&
                delivery.result.attemptId === row.result.attemptId &&
                delivery.result.resultSha === row.result.resultSha && (
                  <> · {deliveryLabel(delivery.status, gt)}</>
                )}
              {verified &&
                !delivery &&
                settings?.teamleadConfirmAfterRerun &&
                row.accepted &&
                team.session.permissions?.publication &&
                row.review?.delivery !== "local" && <> · {gt`Confirm publication`}</>}
            </div>
          );
        })}
      {approved && !team.complete && (
        <div className={controls}>
          <strong role={panelIndex ? undefined : "status"}>
            {progress} · {gt`Accepted`} {count}/{active.length}
          </strong>
          {working.length > reviewing.length && (
            <span>
              {gt`Running`} {working.length - reviewing.length}
            </span>
          )}
          {reviewing.length > 0 && (
            <span>
              {gt`Reviewing`} {reviewing.length}
            </span>
          )}
          {next && (
            <span className="min-w-0 flex-1 basis-24 truncate text-muted-foreground">
              {next.spec?.title ?? next.task.taskId}
            </span>
          )}
          {!panelIndex && (
            <Command
              action={{
                _tag: team.session.halted ? "resume" : "halt",
                planVersion: team.session.planVersion,
              }}
            >
              {team.session.halted ? gt`Resume` : gt`Halt`}
            </Command>
          )}
        </div>
      )}
      {team.complete && (
        <p
          role={panelIndex ? undefined : "status"}
          className="flex items-center gap-1.5 pb-2 font-semibold"
        >
          <CircleCheckIcon aria-hidden className="size-3.5 shrink-0 text-success" />
          {gt`Team complete · ${plural(
            { count },
            {
              one: part`${{ count }} task accepted`,
              other: part`${{ count }} tasks accepted`,
            },
          )}`}
        </p>
      )}
      {chat && accepted.length > 0 && (
        <div className="flex flex-wrap gap-x-3 text-success-foreground">
          {Object.entries(
            groupBy(accepted, (row) => labels[row.landed ? "landed" : row.acceptance]),
          ).map(([label, rows]) => (
            <span key={label} className="min-w-0 truncate">
              {label} · {rows.map(({ task, spec }) => spec?.title ?? task.taskId).join(", ")}
            </span>
          ))}
        </div>
      )}
    </>
  );
}

function Session({ projectId }: { projectId: ProjectId | undefined }) {
  const gt = useGT();
  const { leads, scope, lead, setup, chat } = use(Panel)!;
  const docked = use(TeamleadDocked);
  const panelIndex = docked && !chat;
  const stored = useAtomValue(leads.teamAtom(scope));
  const team =
    stored && (lead || setup)
      ? selectTeamlead(stored.session, stored.plan, lead, stored.owed, setup)
      : stored;
  const rows = new Map(team?.tasks.map((row) => [row.task.taskId, row]));
  const leadWorking = lead?.runs.findLast(
    (run) => run.status === "running" || run.status === "starting" || run.status === "preparing",
  );
  const attention = !team
    ? []
    : !leadWorking
      ? team.needsYou
      : team.needsYou.filter((item) => {
          const taskId = attentionTaskId(item);
          const task = taskId && rows.get(taskId);
          const state = task?.state;
          // Decisions the lead is handling stay visible in task status, without paging the person.
          return (
            !state ||
            state.kind !== "lead" ||
            state.decision === "limit" ||
            item.kind === "permission" ||
            item.kind === "question" ||
            task?.leadHeld
          );
        });
  const progress =
    team?.progress &&
    {
      unapproved: undefined,
      halted: gt({ context: "team status" })`Halted`,
      working: gt({ context: "team status" })`Working`,
      lead: team.hold ? gt`Waiting for you` : gt`Waiting for the lead`,
      user: attention.length ? gt`Waiting for you` : gt`Pending`,
      complete: team.complete ? gt({ context: "team status" })`Complete` : gt`Review out of date`,
      stranded: gt`No task can continue`,
    }[team.progress.status];
  return (
    <>
      {team && <TeamProgress team={team} progress={progress} />}
      {stored?.decisions.map((d) => (
        <div key={JSON.stringify([d.messageId, d.taskId])} className="break-words">
          {rows.get(d.taskId)?.spec?.title ?? d.taskId} ·{" "}
          {
            {
              merge: gt`Merge`,
              push: gt`Push`,
              accept: gt`Accept result`,
              acceptWithoutReview: gt`Accept without independent review`,
              retry: gt`Retry`,
              cancel: gt`Cancel`,
              takeControl: gt`Take control`,
              releaseControl: gt`Release control`,
            }[d.operation]
          }
          {d.pullNumber && <> #{d.pullNumber}</>} {d.destination?.replace(/^refs\/heads\//u, "")} ·{" "}
          <strong>
            {
              {
                pending: gt`Pending`,
                applied: gt`Applied`,
                failed: gt`Failed`,
                stale: gt`Out of date`,
              }[d.status]
            }
          </strong>
          {!chat && d.sha && <code className="block break-all">{d.sha}</code>}
        </div>
      ))}
      <div
        aria-live={panelIndex ? "off" : "polite"}
        aria-atomic="true"
        className={
          !attention.length ? "sr-only" : chat ? "sticky top-0 z-10 bg-background" : undefined
        }
      >
        {attention.length > 0 && (
          <h3
            key={JSON.stringify(attention.map((item) => item.key))}
            className="font-semibold text-warning-foreground"
          >
            {gt`Needs you`} · {attention.length}
          </h3>
        )}
      </div>
      {team && (
        <SessionContent
          team={team}
          attention={attention}
          progress={progress}
          projectId={projectId}
          rows={rows}
        />
      )}
    </>
  );
}

function SessionContent({
  team,
  attention,
  progress,
  projectId,
  rows,
}: {
  team: Team;
  attention: readonly TeamleadAttention[];
  progress: string | undefined;
  projectId: ProjectId | undefined;
  rows: ReadonlyMap<string, Task>;
}) {
  const gt = useGT();
  const { scope, chat } = use(Panel)!;
  const docked = use(TeamleadDocked);
  const panelIndex = docked && !chat;
  const prefix =
    "teamlead-" +
    encodeURIComponent(JSON.stringify([scope.environmentId, scope.leadThreadId])) +
    "-";
  const [history, setHistory] = useState(false);
  const [{ drafts, acceptances }, setReview] = useAtom(
    reviewStates(JSON.stringify([scope.environmentId, scope.leadThreadId])),
  );

  const updateDraft = (result: TeamleadResultRef, text: string, expected?: string) =>
    setReview((current) => {
      const key = resultKey(result);
      if (expected !== undefined && (current.drafts[key] ?? "") !== expected) return current;
      const next = { ...current.drafts };
      if (text) next[key] = text;
      else delete next[key];
      return { ...current, drafts: next };
    });
  const setDraft = (result: TeamleadResultRef, text: string) => updateDraft(result, text);
  const clearDraft = (result: TeamleadResultRef, submitted: string) =>
    updateDraft(result, "", submitted);
  // Sent acceptances lock their notes until the snapshot reaches their receipt.
  const accepting = (result: TeamleadResultRef) =>
    team.session.revision < (acceptances[resultKey(result)] ?? 0);
  const markAccepting = (result: TeamleadResultRef, revision: number | undefined) =>
    setReview((current) => {
      const next = Object.fromEntries(
        Object.entries(current.acceptances).filter(([, at]) => at > team.session.revision),
      );
      if (revision === undefined) delete next[resultKey(result)];
      else next[resultKey(result)] = revision;
      return { ...current, acceptances: next };
    });
  // Acceptance and landing authorization are mutually exclusive and already offered in Needs you.
  const listedDecisions = new Set(
    attention.flatMap((item) =>
      item.kind === "requested"
        ? [item.target.result.taskId]
        : item.kind === "accept" || (item.kind === "review" && item.unchecked)
          ? [item.result.taskId]
          : [],
    ),
  );
  const approved = team.session.startApproval?.planVersion === team.session.planVersion;
  const tasks =
    approved &&
    !(chat && docked) &&
    team.tasks.map((row) => (
      <TeamTask
        key={row.task.taskId}
        id={prefix + "task-" + row.task.taskId}
        listed={listedDecisions.has(row.task.taskId)}
        row={row}
        limit={
          team.session.permissions?.retries === "unlimited" ||
          team.session.permissions?.retries === "automatic"
            ? undefined
            : (team.session.permissions?.retries ?? team.limits?.correctionCycles)
        }
        halted={!!team.session.halted}
      />
    ));
  return (
    <ReviewNotes value={{ drafts, setDraft, clearDraft, accepting, markAccepting }}>
      {attention.length > 0 && (
        <ul className="space-y-2">
          {attention.map((item) => (
            <Attention
              key={item.key}
              item={item}
              proposal={
                item.kind === "plan"
                  ? item.planVersion === team.proposal?.planVersion
                  : item.kind === "unimported-setup" && !!team.proposal && !team.proposal.stale
              }
              rows={rows}
              prefix={prefix}
            />
          ))}
        </ul>
      )}
      <div
        className={
          chat
            ? "flex flex-wrap items-start gap-x-4 [&>details]:min-w-0 [&>details[open]]:basis-full"
            : "divide-y divide-border/60"
        }
      >
        {panelIndex ? (
          <div className={controls}>
            {approved && (
              <Jump target={prefix}>
                {gt`Plan`} · v{team.session.planVersion} · {gt`Models`}
              </Jump>
            )}
            {team.proposal?.stale && (
              <Jump target={prefix + "/proposal"}>
                {gt`Proposal`} · v{team.proposal.planVersion}
              </Jump>
            )}
            {projectId &&
              (team.limits || team.session.permissions || team.session.projectPermissions) && (
                <Jump target={prefix + "/permissions"}>{gt`TeamLead permissions`}</Jump>
              )}
          </div>
        ) : (
          <>
            <Link
              to="/settings/teamlead"
              search={{ machine: scope.environmentId }}
              className="py-1.5 text-info-foreground hover:underline"
            >{gt`TeamLead settings`}</Link>
            {projectId &&
            (team.limits || team.session.permissions || team.session.projectPermissions) ? (
              <Permissions
                id={prefix + "/permissions"}
                projectId={projectId}
                session={team.session}
                plan={team.plan}
              />
            ) : team.plan && !team.session.permissions ? (
              <span className="py-1 text-muted-foreground">{gt`Supervised`}</span>
            ) : null}
            <details id={prefix} key={`${approved}-${team.session.planVersion}`} open={!approved}>
              <summary className={summaryClass}>
                {gt`Plan`} · v{team.session.planVersion}
              </summary>
              <PlanContent
                version={team.session.planVersion}
                state={approved ? "approved" : "initial"}
              />
            </details>
            {team.proposal && (
              <details id={prefix + "/proposal"} key={team.proposal.planVersion} open>
                <summary className={summaryClass}>
                  {gt`Proposal`} · v{team.proposal.planVersion}
                </summary>
                <PlanContent
                  version={team.proposal.planVersion}
                  state={team.proposal.stale ? "stale" : "pending"}
                  current={team.plan}
                />
              </details>
            )}
          </>
        )}
        {tasks &&
          (chat ? (
            <details>
              <summary className={summaryClass}>
                {gt`Team`} · {team.tasks.length}
              </summary>
              {tasks}
            </details>
          ) : (
            <section>
              <h3 className="pt-2 font-semibold">
                {gt`Team`} · {team.tasks.length}
                {progress && (
                  <span className="font-normal text-muted-foreground"> · {progress}</span>
                )}
              </h3>
              {tasks}
            </section>
          ))}
        {!chat && (
          <>
            <Decision />
            <details onToggle={(event) => setHistory(event.currentTarget.open)}>
              <summary className={summaryClass}>{gt`History`}</summary>
              {history && <History />}
            </details>
          </>
        )}
      </div>
    </ReviewNotes>
  );
}

function PlanContent({
  version,
  state,
  current,
}: {
  version: number;
  state: PlanState;
  current?: TeamleadStoredPlan | undefined;
}) {
  const gt = useGT();
  const { leads, scope } = use(Panel)!;
  const plan = useAtomValue(leads.planAtom({ scope, planVersion: version }));
  if (plan._tag === "Failure") return <p role="alert">{gt`Could not load plan`}</p>;
  if (plan._tag === "Initial") return <p>{gt`Loading…`}</p>;
  return <Proposal plan={plan.value} state={state} current={current} />;
}

export function TeamleadPanel({
  chat = false,
  permissionsOnly = false,
  selection,
  projectId,
  leads,
  scope,
  lead,
  openChild,
  setup,
  openSetup,
}: {
  leads: typeof teamleadEnvironment;
  scope: TeamleadScope;
  chat?: boolean;
  permissionsOnly?: boolean;
  selection?: ModelSelection | undefined;
  projectId?: ProjectId | undefined;
  /** The lead's own thread, whose queue and mode can hold the lead's decisions. */
  lead?: Lead | undefined;
  openChild: (id: ThreadId) => void;
  /** A worktree setup action the project file declares and the project's actions lack. */
  setup?: TeamleadUnimportedSetup | undefined;
  openSetup?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = use(RegistryContext);
  const state = useAtomValue(leads.stateAtom(scope));
  const current = useAtomValue(leads.teamAtom(scope));
  const panelIndex = use(TeamleadDocked) && !chat;
  const run = useAtomCommand(leads.command);
  const [error, setError] = useState<string | null>(null);
  const session = state.snapshot?.session;
  const disabled =
    state.status !== "live" || state.pending || (session?.revision ?? 0) !== state.requiredRevision;
  const submit = async (input: TeamleadCommand) => {
    setError(null);
    const result = await run(input);
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(Cause.squash(result.cause), m) ??
          gt`Action failed. Check the current team state.`,
      );
      return undefined;
    }
    return result.value.revision;
  };
  return (
    <Panel
      value={{
        leads,
        projectId,
        chat,
        selection,
        scope,
        lead,
        openChild,
        setup,
        openSetup,
        revision: state.requiredRevision,
        disabled,
        submit,
      }}
    >
      <section
        aria-label={chat ? gt`TeamLead progress` : gt`TeamLead`}
        className={
          chat
            ? "max-h-[38%] min-h-0 min-w-0 shrink-0 space-y-1 overflow-y-auto overscroll-contain scroll-pt-6 border-b border-border/60 bg-background px-3 py-1.5 text-xs leading-relaxed wrap-anywhere sm:px-5"
            : "min-w-0 space-y-2 border-b border-border/60 p-2 text-xs leading-relaxed wrap-anywhere"
        }
      >
        {!panelIndex && disabled && (
          <div role="status" className={controls}>
            {state.pending
              ? gt`Saving…`
              : state.status === "offline"
                ? gt`Offline`
                : state.status === "failed"
                  ? gt`Could not sync team`
                  : gt`Syncing…`}
            {state.status === "failed" && (
              <Button
                size="xs"
                variant="outline"
                onClick={() => leads.refresh(registry, scope)}
              >{gt`Retry`}</Button>
            )}
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        {!panelIndex && !permissionsOnly && (
          <ChildThreadApprovals
            threadRef={scopeThreadRef(scope.environmentId, scope.leadThreadId)}
            exclude={(entry) =>
              !!session?.tasks.some(({ currentAttempt, reviewGate }) =>
                [currentAttempt, reviewGate?.reviewer].some(
                  (member) =>
                    member?.child?.threadId === entry.thread.threadId &&
                    member.child.environmentId === entry.thread.environmentId &&
                    member.pendingApproval?.requestId === entry.approval.requestId,
                ),
              )
            }
          />
        )}
        {permissionsOnly ? (
          current &&
          projectId && (
            <Permissions
              id={"settings-" + scope.leadThreadId}
              projectId={projectId}
              session={current.session}
              plan={current.plan}
            />
          )
        ) : (
          <Session
            projectId={projectId}
            key={JSON.stringify([scope.environmentId, scope.leadThreadId])}
          />
        )}
        {!session && !panelIndex && state.status === "live" && (
          <p className="text-muted-foreground">{gt`Waiting for a plan`}</p>
        )}
      </section>
    </Panel>
  );
}
