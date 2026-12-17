import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  sameLandingTarget,
  type TeamleadAttention,
  type selectTeamlead,
} from "@t3tools/client-runtime/state/teamlead";
import {
  CommandId,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ProviderInstanceId,
  type TeamleadReviewGate,
  teamleadReviewerFor,
  type TeamleadReviewerPolicy,
  OrchestratorMcpTerminalDelegatedTaskStatus,
  type TeamleadAttempt,
  type TeamleadCommand,
  type TeamleadHistoryEntry,
  type TeamleadLandingTarget,
  type TeamleadPlan,
  type TeamleadQuestion,
  type TeamleadScope,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";
import { createContext, use, useId, useState, type ReactNode } from "react";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import type { teamleadEnvironment } from "~/state/teamlead";
import { useAtomCommand } from "~/state/use-atom-command";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

type Task = ReturnType<typeof selectTeamlead>["tasks"][number];
type Action = TeamleadCommand["action"];
type Child = NonNullable<TeamleadAttempt["child"]>;
const terminal = Schema.is(OrchestratorMcpTerminalDelegatedTaskStatus);
const summaryClass =
  "cursor-pointer rounded py-1.5 font-medium text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const controls = "flex flex-wrap items-center gap-1.5";
const Panel = createContext<{
  leads: typeof teamleadEnvironment;
  scope: TeamleadScope;
  revision: number;
  disabled: boolean;
  openChild: (id: ThreadId) => void;
  submit: (input: TeamleadCommand) => Promise<boolean>;
} | null>(null);

function Command({
  action,
  children,
  disabled,
  onSuccess,
  primary,
}: {
  action: Action;
  children: ReactNode;
  disabled?: boolean;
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
        if (await submit({ ...input, commandId: CommandId.make(randomUUID()) })) onSuccess?.();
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

function ReviewerPolicy({ policy }: { policy: TeamleadReviewerPolicy }) {
  const gt = useGT();
  return (
    <Field label={gt`Reviewer`}>
      {policy.providerInstanceId} · {policy.model} · {gt`Read only`} ·{" "}
      {policy.autoAccept ? gt`Accept automatically after approval` : gt`Accept manually`}
    </Field>
  );
}

function Proposal({ plan, approved }: { plan: TeamleadPlan; approved: boolean }) {
  const gt = useGT();
  const roles = {
    implementation: gt`Implementation`,
    research: gt`Research`,
    review: gt`Review`,
    design: gt`Design`,
    test: gt`Test`,
    general: gt`General`,
  };
  return (
    <div className="space-y-2 pb-2">
      <p dir="auto" className="whitespace-pre-wrap">
        {plan.brief}
      </p>
      <Field label={gt`Base commit`}>{plan.baseSha}</Field>
      <Field label={gt`Parallel workers`}>{plan.maxParallelism}</Field>
      <ol className="divide-y divide-border/60">
        {plan.tasks.map(({ taskId, title, worker, brief, dependsOn, reviewer }) => (
          <li key={taskId} className="space-y-1 py-2">
            <strong>
              {taskId} · {title}
            </strong>
            <p className="text-muted-foreground">
              {roles[worker.role]} · {worker.providerInstanceId} · {worker.model} ·{" "}
              {worker.environmentId}
            </p>
            {reviewer && <ReviewerPolicy policy={reviewer} />}
            <Field label={gt`Depends on`}>{dependsOn.join(", ") || gt`None`}</Field>
            <p className="whitespace-pre-wrap" dir="auto">
              {brief}
            </p>
          </li>
        ))}
      </ol>
      {approved ? (
        <span className="text-success-foreground">{gt`Approved`}</span>
      ) : (
        <Command
          primary
          action={{
            _tag: "approveAndStart",
            planVersion: plan.version,
            confirmedBaseSha: plan.baseSha,
            ...(plan.tasks.some((t) => t.reviewer) && { confirmReviewers: true }),
          }}
        >{gt`Approve and start`}</Command>
      )}
    </div>
  );
}

function useAttemptStatus(attempt: TeamleadAttempt | null) {
  const gt = useGT();
  if (!attempt) return gt`Not started`;
  if (attempt.questions.some((q) => q.status === "pending" && q.blocking)) return gt`Blocked`;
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
      {attempt.resultIdentity && <Field label={gt`Branch`}>{attempt.resultIdentity.branch}</Field>}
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

function Target({ target }: { target: TeamleadLandingTarget }) {
  const gt = useGT();
  const { result, operation, repositoryId, destinationRef, destinationTipSha } = target;
  return (
    <div className="space-y-1 rounded-md bg-muted/50 p-2">
      <strong>
        {{ merge: gt`Merge`, push: gt`Push`, "cherry-pick": gt`Cherry-pick` }[operation]}
      </strong>
      <Field label={gt`Result`}>
        v{result.planVersion} · {result.taskId} · {result.attemptId} · {result.resultSha}
      </Field>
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

function Landing({ row }: { row: Task }) {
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
      {authorize && (
        <>
          <p>
            {authorize.target.destinationTipSha === null
              ? gt`This allows one attempt, even if it fails. No Git operation runs here.`
              : gt`Authorization does not run the Git operation.`}
          </p>
          <Command key={JSON.stringify(authorize.target)} primary action={authorize}>
            {authorize.target.destinationTipSha === null
              ? gt`Authorize once`
              : gt`Authorize target`}
          </Command>
        </>
      )}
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
    provider: gt`The required reviewer provider or model is unavailable.`,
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

function Reviewer({ row }: { row: Task }) {
  const gt = useGT();
  const { task, attempt, result, spec, accepted } = row;
  const gate = task.reviewGate;
  const { scope } = use(Panel)!;
  const providers = useAtomValue(serverEnvironment.providersValueAtom(scope.environmentId));
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(scope.environmentId));
  const projectId = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(
      scopeThreadRef(scope.environmentId, scope.leadThreadId),
    ),
    (thread) => thread?.projectId ?? null,
  );
  const implementation = providers?.find(
    (provider) => provider.instanceId === attempt?.providerInstanceId,
  );
  const required = teamleadReviewerFor(
    attempt?.resultIdentity?.driver ?? implementation?.driver ?? "",
  );
  const eligible =
    providers?.filter(
      (provider) =>
        required &&
        provider.driver === required.driver &&
        provider.instanceId !== attempt?.providerInstanceId &&
        isProviderAvailable(provider) &&
        (settings
          ? resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId)
          : provider.enabled) &&
        provider.installed &&
        provider.status !== "disabled" &&
        provider.status !== "error" &&
        provider.auth.status !== "unauthenticated" &&
        provider.models.some((model) => model.slug === required.model && !model.isCustom),
    ) ?? [];
  const [choice, setChoice] = useState<ProviderInstanceId | null>(null);
  const instance =
    eligible.find((p) => p.instanceId === (choice ?? gate?.policy.providerInstanceId))
      ?.instanceId ?? eligible[0]?.instanceId;
  const [autoAccept, setAutoAccept] = useState(false);
  if (!attempt || (!gate && (spec?.worker.role !== "implementation" || accepted || !result)))
    return null;
  const { taskId, attemptId, planVersion } = attempt;
  const canAssign =
    result &&
    row.settled &&
    !accepted &&
    (!gate || gate.status === "blocked" || gate.status === "revoked") &&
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
      {!!task.rejectionCount && <Field label={gt`Changes requested`}>{task.rejectionCount}</Field>}
      {canAssign && gate && (
        <Command
          action={{ _tag: "acceptWithoutReview", result }}
        >{gt`Accept without independent review`}</Command>
      )}
      {canAssign && required && !instance && gate?.reasonCode !== "provider" && (
        <p>{gt`The required reviewer provider or model is unavailable.`}</p>
      )}
      {canAssign && required && instance && (
        <details>
          <summary className={summaryClass}>{gt`Assign reviewer`}</summary>
          <div className="space-y-2 pb-1">
            <Field label={gt`Read only`}>{required.model}</Field>
            <Select value={instance} onValueChange={setChoice}>
              <SelectTrigger size="compact" aria-label={gt`Provider instance`}>
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {eligible.map((provider) => (
                  <SelectItem key={provider.instanceId} value={provider.instanceId}>
                    {provider.instanceId}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <label className={controls}>
              <Checkbox checked={autoAccept} onCheckedChange={setAutoAccept} />
              {gt`Accept automatically after approval`}
            </label>
            <Command
              action={{
                _tag: "attachReviewer",
                result,
                policy: { providerInstanceId: instance, model: required.model, autoAccept },
              }}
            >{gt`Approve and assign`}</Command>
          </div>
        </details>
      )}
    </div>
  );
}

function Review({ row }: { row: Task }) {
  const gt = useGT();
  const [summary, setSummary] = useState("");
  const { result, review, accepted } = row;
  if (!result) return null;
  const details = { result, ...(summary.trim() && { summary: summary.trim() }) };
  return (
    <>
      {review?.summary && <p className="whitespace-pre-wrap">{review.summary}</p>}
      {review?.reviewerDelegationId && (
        <Field label={gt`Reviewer`}>{review.reviewerDelegationId}</Field>
      )}
      {!accepted && row.task.reviewGate && review?.verdict === "approved" && (
        <Command primary action={{ _tag: "accept", result }}>{gt`Accept result`}</Command>
      )}
      {!accepted && !row.task.reviewGate && (
        <>
          <Textarea
            size="sm"
            rows={2}
            aria-label={gt`Review notes`}
            placeholder={gt`Review notes`}
            maxLength={16384}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
          />
          <div className={controls}>
            <Command
              action={{ _tag: "review", review: { ...details, verdict: "changes-requested" } }}
              onSuccess={() => setSummary("")}
            >{gt`Request changes`}</Command>
            <Command
              action={{ _tag: "review", review: { ...details, verdict: "approved" } }}
              onSuccess={() => setSummary("")}
            >{gt`Approve review`}</Command>
            {review?.verdict === "approved" && (
              <Command
                primary
                disabled={!!summary.trim()}
                action={{ _tag: "accept", result }}
              >{gt`Accept result`}</Command>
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
  action: Extract<Action, { _tag: "reserveQuestion" | "releaseQuestion" }>;
}) {
  const gt = useGT();
  const pending = attempt.questions.filter((q) => q.status === "pending");
  const reserved = question.ownership === "human-reserved";
  return (
    <>
      {pending.length > 1 && (
        <span>#{pending.findIndex((q) => q.requestId === question.requestId) + 1}</span>
      )}
      {question.blocking && <span>{gt`Blocked`}</span>}
      {reserved && <span>{gt`Reserved for you`}</span>}
      <Command action={action}>{reserved ? gt`Release to lead` : gt`Reserve for me`}</Command>
      <ChildLink child={question.child} label={gt`Answer in thread`} />
    </>
  );
}

function TeamTask({ row, id }: { row: Task; id: string }) {
  const gt = useGT();
  const { task, attempt, spec, review, accepted } = row;
  const [expanded, setExpanded] = useState(false);
  const status = useAttemptStatus(attempt);
  const active =
    attempt &&
    (!terminal(attempt.status) ||
      attempt.hasPendingChildRuns ||
      attempt.workState !== "result_available" ||
      attempt.pendingApproval ||
      attempt.questions.some((q) => q.status === "pending"));
  const verdict = accepted
    ? task.reviewGate?.status === "waived"
      ? gt`Accepted without review`
      : gt`Accepted`
    : task.reviewGate?.status === "running"
      ? gt`Reviewing`
      : task.reviewGate?.status === "blocked"
        ? gt`Review blocked`
        : review?.verdict === "approved"
          ? gt`Reviewed`
          : review?.verdict === "changes-requested"
            ? gt`Changes requested`
            : status;
  return (
    <details id={id} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className={summaryClass}>
        {spec?.title ?? task.taskId}{" "}
        <span className={accepted ? "text-success-foreground" : "text-muted-foreground"}>
          {" "}
          · {verdict}
        </span>
      </summary>
      {expanded && (
        <div className="space-y-2 pb-3">
          {spec && (
            <>
              <p dir="auto" className="whitespace-pre-wrap">
                {spec.brief}
              </p>
              {spec.dependsOn.length > 0 && (
                <Field label={gt`Depends on`}>{spec.dependsOn.join(", ")}</Field>
              )}
            </>
          )}
          {attempt && (
            <>
              <Attempt attempt={attempt} />
              {attempt.questions
                .filter(
                  (q) => q.status === "pending" && !q.blocking && q.ownership === "lead-answerable",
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
              <Reviewer key={attempt.attemptId + (row.result?.resultSha ?? "")} row={row} />
              {!accepted &&
                task.reviewGate?.status !== "running" &&
                !reviewActive(task.reviewGate) && (
                  <Command
                    action={{
                      _tag: active ? "cancel" : "retry",
                      attempt: {
                        taskId: attempt.taskId,
                        attemptId: attempt.attemptId,
                        planVersion: attempt.planVersion,
                      },
                    }}
                  >
                    {active ? gt`Cancel attempt` : gt`Retry`}
                  </Command>
                )}
              {!active && row.settled && <Review key={attempt.attemptId} row={row} />}
            </>
          )}
          <Landing row={row} />
        </div>
      )}
    </details>
  );
}

function Attention({
  item,
  prefix,
  title,
}: {
  item: TeamleadAttention;
  prefix: string;
  title: string | undefined;
}) {
  const gt = useGT();
  const taskId =
    "attempt" in item
      ? item.attempt.taskId
      : "result" in item
        ? item.result.taskId
        : "target" in item
          ? item.target.result.taskId
          : null;
  const label = {
    plan: gt`Review plan`,
    permission: gt`Needs approval`,
    question: gt`Question`,
    setup: gt`Setup`,
    failure:
      "attempt" in item && item.attempt.status === "interrupted" ? gt`Interrupted` : gt`Failed`,
    review: gt`Review`,
    "review-blocked": gt`Review blocked`,
    "changes-requested": gt`Changes requested`,
    accept: gt`Accept result`,
    stale: gt`Target changed`,
    blocked: gt`Blocked`,
    requested: gt`Ready for authorization`,
  }[item.kind];
  const targetId = prefix + (taskId ?? "");
  return (
    <li className={controls}>
      <button
        type="button"
        className="min-w-0 cursor-pointer rounded text-left font-medium text-info-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        aria-controls={targetId}
        data-request-id={item.kind === "question" ? item.question.requestId : undefined}
        onClick={(e) => {
          const details = e.currentTarget.ownerDocument.getElementById(targetId);
          if (details?.tagName === "DETAILS") {
            details.setAttribute("open", "");
            details.querySelector("summary")?.focus();
            details.scrollIntoView({ block: "nearest" });
          }
        }}
      >
        {taskId ? <>{title ?? taskId} · </> : null}
        {label}
      </button>
      {item.kind === "permission" && item.attempt.child && (
        <ChildLink child={item.attempt.child} label={gt`Open approval`} />
      )}
      {item.kind === "question" && (
        <QuestionControls
          attempt={item.attempt}
          question={item.question}
          action={item.ownershipAction}
        />
      )}
    </li>
  );
}

function HistoryChange({ change }: { change: TeamleadHistoryEntry["change"] }) {
  const gt = useGT();
  if (change._tag === "attempt") return <Attempt attempt={change.attempt} />;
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
  if (change._tag === "landingCheck")
    return (
      <>
        <strong>
          {
            { ready: gt`Ready for authorization`, blocked: gt`Blocked`, stale: gt`Target changed` }[
              change.check.status
            ]
          }
        </strong>
        <Target target={change.check.target} />
        {change.check.reason}
      </>
    );
  const { action, actor } = change;
  const title = {
    propose: gt`Plan`,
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
    releaseQuestion: gt`Release to lead`,
    reserveQuestion: gt`Reserve for me`,
  }[action._tag];
  return (
    <>
      <strong>{title}</strong> · {actor.id}
      {"policy" in action && <ReviewerPolicy policy={action.policy} />}
      {"target" in action && <Target target={action.target} />}
      {"planVersion" in action && <> · v{action.planVersion}</>}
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

function Session() {
  const gt = useGT();
  const { leads, scope } = use(Panel)!;
  const team = useAtomValue(leads.teamAtom(scope));
  const attention = useAtomValue(leads.needsYouAtom(scope));
  const [history, setHistory] = useState(false);
  const prefix = useId();
  if (!team) return null;
  const titles = new Map(team.tasks.map(({ task, spec }) => [task.taskId, spec?.title]));
  const approved = team.session.startApproval?.planVersion === team.session.planVersion;
  return (
    <>
      <div className="space-y-2 pb-2">
        <h3 className="font-semibold" aria-live="polite">
          {gt`Needs you`} · {attention.length}
        </h3>
        {attention.length > 0 && (
          <ul className="space-y-2">
            {attention.map((item) => (
              <Attention
                key={item.key}
                item={item}
                prefix={prefix}
                title={"attempt" in item ? titles.get(item.attempt.taskId) : undefined}
              />
            ))}
          </ul>
        )}
      </div>
      <div className="divide-y divide-border/60">
        <details id={prefix} key={approved ? "approved" : "proposal"} open={!approved}>
          <summary className={summaryClass}>
            {gt`Plan`} · v{team.session.planVersion}
          </summary>
          <PlanContent version={team.session.planVersion} approved={approved} />
        </details>
        {approved && (
          <section>
            <h3 className="pt-2 font-semibold">
              {gt`Team`} · {team.tasks.length}
            </h3>
            {team.tasks.map((row) => (
              <TeamTask key={row.task.taskId} id={prefix + row.task.taskId} row={row} />
            ))}
          </section>
        )}
        <Decision />
        <details onToggle={(event) => setHistory(event.currentTarget.open)}>
          <summary className={summaryClass}>{gt`History`}</summary>
          {history && <History />}
        </details>
      </div>
    </>
  );
}

function PlanContent({ version, approved }: { version: number; approved: boolean }) {
  const gt = useGT();
  const { leads, scope } = use(Panel)!;
  const plan = useAtomValue(leads.planAtom({ scope, planVersion: version }));
  if (plan._tag === "Failure") return <p role="alert">{gt`Could not load plan`}</p>;
  if (plan._tag === "Initial") return <p>{gt`Loading…`}</p>;
  return <Proposal plan={plan.value} approved={approved} />;
}

export function TeamleadPanel({
  leads,
  scope,
  openChild,
}: {
  leads: typeof teamleadEnvironment;
  scope: TeamleadScope;
  openChild: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = use(RegistryContext);
  const state = useAtomValue(leads.stateAtom(scope));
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
      return false;
    }
    return true;
  };
  return (
    <Panel value={{ leads, scope, openChild, revision: state.requiredRevision, disabled, submit }}>
      <section
        aria-label={gt`TeamLead`}
        className="min-w-0 space-y-2 border-b border-border/60 p-2 text-xs leading-relaxed wrap-anywhere"
      >
        {disabled && (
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
        {session ? (
          <Session key={session.planVersion} />
        ) : (
          state.status === "live" && (
            <p className="text-muted-foreground">{gt`Waiting for a plan`}</p>
          )
        )}
      </section>
    </Panel>
  );
}
