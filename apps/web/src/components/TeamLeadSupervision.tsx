import type { ServerProvider } from "@t3tools/contracts/server";
import {
  teamTaskOutcome,
  reviewAssignments,
  teamEvaluation,
  teamModelMatches,
  correctionLimit,
  isTeamAttemptActive,
  isTeamBoardBounded,
  nativeRuns,
  proposalDecisionMessage,
  seatCount,
  teamProviderStatus,
  teamFeedbackKey,
  verifyTeamProposal,
  type TeamBoard,
  type TeamSupervisionSummary,
} from "@t3tools/client-runtime/teamlead";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import { Plural, T, useGT, Var } from "gt-react";
import {
  ActivityIcon,
  ArrowUpRightIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  CircleHelpIcon,
  CircleXIcon,
  ClipboardListIcon,
  GlobeIcon,
  HistoryIcon,
  CircleDashedIcon,
  ListTodoIcon,
  MessageSquareWarningIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { Fragment, useState, type ReactNode } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Textarea } from "./ui/textarea";

type Task = TeamBoard["tasks"][number];
type Attempt = Task["attempts"][number];
type Evidence = Task["checks"][number];
type Assignment = NonNullable<Task["assignment"]>;
type Snapshot = NonNullable<Task["delivery"]>["snapshot"];
type Checkout = NonNullable<Snapshot["worker"]>;
type Proposal = NonNullable<TeamBoard["proposal"]>;
type OpenThread = (id: ThreadId, environmentId?: EnvironmentId) => void;
type Send = (action: string, submitted?: string) => Promise<void>;
type Catalog = { environment: string; providers: readonly ServerProvider[] };
type Feedback = { changes: string | null; setChanges: (text: string | null) => void };

const RETRYABLE = ["blocked", "cancelled", "failed", "stale"];
const ATTENTION = ["blocked", "failed", "stale", "unknown", "waiting"];

const isStale = (t: Task) => t.stale === true || t.state === "stale";
function taskSummary(task: Task, byId: ReadonlyMap<string, Task>, tasks: readonly Task[]) {
  const attempt = task.attempts.at(-1);
  const stale = isStale(task);
  const blockingDeps = task.deps.flatMap((id) => {
    const dep = byId.get(id);
    const depAccepted = Boolean(dep && !isStale(dep) && dep.state === "accepted");
    return depAccepted
      ? []
      : [
          {
            id,
            title: dep?.title ?? id,
            state: dep ? (isStale(dep) ? "stale" : dep.state) : "unknown",
          },
        ];
  });
  const matchesResult = (item: Evidence) =>
    !stale && attempt?.commit === task.commit && item.commit === task.commit;
  const afterResult = (item: Evidence) =>
    item.attempt === attempt?.key &&
    (attempt.resultRev == null || (item.rev != null && item.rev > attempt.resultRev));
  // A later check replaces an earlier verdict. An objection follows the commit across attempts.
  const checks = task.checks.filter((item) => matchesResult(item) && afterResult(item));
  const check = checks.at(-1);
  const resolved = new Set(task.resolved);
  const reviews = task.reviews.filter(
    (item) => matchesResult(item) && (item.reject ? !resolved.has(item.key) : afterResult(item)),
  );
  const objections = reviews.filter((item) => item.reject);
  const reviewed = reviews.some((item) => item.reject === false && item.proof.trim());
  const current = new Set(reviews);
  for (const item of checks) {
    if (item.pass || item === check) current.add(item);
  }
  const decision =
    Boolean(task.question || task.hold) || check?.pass === false || objections.length > 0;
  const attention = decision || stale || ATTENTION.includes(task.state);
  const active = isTeamAttemptActive(attempt?.state ?? "");
  const accepted = !stale && !decision && task.state === "accepted";
  const group = attention
    ? "attention"
    : active
      ? "active"
      : task.state === "planned"
        ? "planned"
        : "outcomes";
  return {
    task,
    blockingDeps,
    check,
    objections,
    reviewed,
    evaluation: teamEvaluation(task, tasks),
    current,
    resolved,
    active,
    accepted,
    decision,
    group,
  };
}

type TaskSummary = ReturnType<typeof taskSummary>;

function stateVariant(state: string) {
  if (state === "accepted") return "success";
  if (state === "blocked" || state === "failed") return "error";
  if (ATTENTION.includes(state)) return "warning";
  return isTeamAttemptActive(state) ? "info" : "secondary";
}

// Boards store options either as T3's id/value list or as a record.
function optionEntries(
  options: Attempt["target"]["options"],
): ReadonlyArray<readonly [string, unknown]> {
  return Array.isArray(options)
    ? options.map((o) => [o.id, o.value] as const)
    : Object.entries(options ?? {});
}

function settingsText(model: string, options: Attempt["target"]["options"]) {
  return [model, ...optionEntries(options).map(([id, value]) => `${id}: ${value}`)].join(" · ");
}

export function UncappedSeats({ occupied }: { occupied: number }) {
  return (
    <T>
      Seats in use: <Var>{occupied}</Var> (no cap)
    </T>
  );
}

export function TeamLeadSupervision({
  board,
  summary,
  catalog,
  feedback,
  compact,
  disabled,
  openThread,
  send,
}: {
  board: TeamBoard;
  summary?: TeamSupervisionSummary | null | undefined;
  catalog: Catalog;
  feedback: Feedback;
  compact: boolean;
  disabled: boolean;
  openThread: OpenThread;
  send: Send;
}) {
  const closed = board.phase === "closed";
  const locked = disabled || board.phase !== "open";
  const budget = summary && !summary.budgetUnavailable ? summary.budget : undefined;
  const byId = new Map(board.tasks.map((task) => [task.id, task]));
  const rows = board.tasks.map((task) => {
    const row = taskSummary(task, byId, board.tasks);
    const outcome = teamTaskOutcome(task);
    return { ...row, outcome, group: closed ? outcome.group : row.group };
  });
  const groups = closed
    ? [
        {
          id: "delivered",
          title: <T>Delivered</T>,
          Icon: CheckCheckIcon,
          tone: "text-success-foreground",
        },
        {
          id: "deferred",
          title: <T>Deferred</T>,
          Icon: HistoryIcon,
          tone: "text-muted-foreground",
        },
        {
          id: "unverified",
          title: <T>Delivery unverified</T>,
          Icon: CircleDashedIcon,
          tone: "text-muted-foreground",
        },
        {
          id: "reviews",
          title: <T>Review history</T>,
          Icon: HistoryIcon,
          tone: "text-muted-foreground",
        },
      ]
    : [
        {
          id: "attention",
          title: <T>Needs attention</T>,
          Icon: CircleAlertIcon,
          tone: "text-warning-foreground",
        },
        {
          id: "active",
          title: <T>Active work</T>,
          Icon: ActivityIcon,
          tone: "text-info-foreground",
        },
        { id: "planned", title: <T>Planned</T>, Icon: ListTodoIcon, tone: "text-muted-foreground" },
        {
          id: "outcomes",
          title: <T>Outcomes</T>,
          Icon: CheckCheckIcon,
          tone: "text-muted-foreground",
        },
      ];
  const proposal = board.proposal && (
    <ProposalReview
      key={teamFeedbackKey(board)}
      board={board}
      proposal={board.proposal}
      summary={summary}
      catalog={catalog}
      feedback={feedback}
      compact={compact}
      locked={locked}
      send={send}
    />
  );
  return (
    <div className={cn("empty:hidden", compact ? "space-y-3" : "space-y-5")}>
      <CorrectionPolicy board={board} />
      {closed ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border bg-muted/35 p-3 text-xs text-muted-foreground">
          <h4 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <HistoryIcon aria-hidden className="size-4" />
            <T>Session history</T>
          </h4>
          <T>This session is closed.</T>
          {rows.length > 0 && (
            <div className="flex w-full flex-wrap gap-x-4 gap-y-1 pt-1">
              {groups.map(({ id, title }) => (
                <span key={id} className="flex items-baseline gap-1.5">
                  {title}
                  <span className="font-medium text-foreground tabular-nums">
                    {rows.filter((row) => row.group === id).length}
                  </span>
                </span>
              ))}
            </div>
          )}
        </div>
      ) : (
        <>
          {(rows.length > 0 || Boolean(board.proposal) || board.phase !== "open") && (
            <BoardOverview board={board} rows={rows} summary={summary} />
          )}
          {rows.length > 0 && <Progress rows={rows} />}
          <SupervisionStatus board={board} summary={summary} />
          {board.proposal?.status === "pending" && proposal}
        </>
      )}
      {groups.map(({ id, title, Icon, tone }) => {
        const items = rows.filter((row) => row.group === id);
        if (id === "attention") items.sort((a, b) => Number(b.decision) - Number(a.decision));
        if (!items.length) return null;
        const content = (
          <div className="space-y-2">
            {id !== "reviews" && (
              <h4 className="flex items-center gap-2 text-sm font-semibold">
                <Icon aria-hidden className={cn("size-4", tone)} />
                {title}
                {id !== "active" && (
                  <span className="text-xs font-medium text-muted-foreground tabular-nums">
                    {items.length}
                  </span>
                )}
              </h4>
            )}
            <div
              className={cn(
                "divide-y rounded-xl border bg-background/35",
                id === "attention" && "divide-warning/20 border-warning/35 bg-warning/4",
              )}
            >
              {items.map((row) => (
                <TaskCard
                  key={row.task.id}
                  row={row}
                  allowance={correctionLimit(board, row.task.allowance)}
                  phase={board.phase}
                  proposalStatus={board.proposal?.status}
                  budget={budget}
                  catalog={catalog}
                  tasks={board.tasks}
                  compact={compact}
                  locked={locked}
                  openThread={openThread}
                  send={send}
                />
              ))}
            </div>
          </div>
        );
        if (id !== "reviews") return <section key={id}>{content}</section>;
        return (
          <details key={id} className="group/reviews space-y-2 border-t pt-3">
            <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-semibold">
              <ChevronRightIcon className="size-4 text-muted-foreground group-open/reviews:rotate-90" />
              {title}
              <span className="text-xs font-medium text-muted-foreground tabular-nums">
                {items.length}
              </span>
            </summary>
            {content}
          </details>
        );
      })}
      {board.proposal && (closed || board.proposal.status !== "pending") && (
        <details className="group/history">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronRightIcon className="size-4 text-muted-foreground group-open/history:rotate-90" />
            <T>Team proposal</T>
            {board.proposal.status === "approved" ? (
              <Badge variant="success">
                <T>Approved</T>
              </Badge>
            ) : board.proposal.status === "pending" ? (
              <Badge variant="secondary">
                <T>No decision</T>
              </Badge>
            ) : (
              <Badge variant="secondary">
                <T>Rejected</T>
              </Badge>
            )}
          </summary>
          <div className="pt-2">{proposal}</div>
        </details>
      )}
    </div>
  );
}

function BoardOverview({
  board,
  rows,
  summary,
}: {
  board: TeamBoard;
  rows: readonly TaskSummary[];
  summary: TeamSupervisionSummary | null | undefined;
}) {
  const accepted = rows.filter((row) => row.accepted).length;
  const active = rows.filter((row) => row.active).length;
  const waitingOnDeps = rows.filter(
    (row) => !row.accepted && !row.active && row.blockingDeps.length > 0,
  ).length;
  const readyPlanned = rows.filter(
    (row) =>
      row.task.state === "planned" &&
      !row.active &&
      !row.task.hold &&
      row.blockingDeps.length === 0,
  ).length;
  const outstanding = rows.filter(
    ({ evaluation, task }) =>
      evaluation &&
      evaluation.status !== "complete" &&
      (evaluation.evaluator || task.evaluation !== undefined),
  ).length;
  const questionCount = rows.filter((row) => !row.accepted && Boolean(row.task.question)).length;
  const silentWaitCount = rows.filter(
    (row) => !row.accepted && row.task.state === "waiting" && !row.task.question,
  ).length;
  const unknownCount = rows.filter((row) => {
    if (row.accepted) return false;
    if (row.task.state === "unknown") return true;
    const latest = row.task.attempts.at(-1);
    return Boolean(
      row.active && latest && nativeRuns(latest).some((run) => run.pending && !run.taskId),
    );
  }).length;
  const issueCount = rows.filter(
    (row) =>
      !row.accepted &&
      (isStale(row.task) ||
        row.check?.pass === false ||
        row.objections.length > 0 ||
        row.task.state === "blocked" ||
        row.task.state === "failed"),
  ).length;
  const budget = summary && !summary.budgetUnavailable ? summary.budget : undefined;
  const limitsStopped = Boolean(budget && (budget.expired || budget.launchesRemaining === 0));
  const proposalStatus = board.proposal?.status;
  const planApproved = proposalStatus === "approved";
  const hasUnstartedPlanned = rows.some((row) => row.task.state === "planned" && !row.active);
  const pendingProposal = board.phase === "open" && proposalStatus === "pending";
  const rejectedProposal = board.phase === "open" && proposalStatus === "rejected";
  const unproposedPlan =
    !planApproved &&
    proposalStatus !== "pending" &&
    proposalStatus !== "rejected" &&
    hasUnstartedPlanned;

  return (
    <div className="space-y-1 rounded-xl border bg-background/35 p-3 text-xs leading-relaxed">
      <p className="font-medium text-foreground">
        {board.phase === "halt" ? (
          active > 0 ? (
            <T>Team is stopping. Active worker runs are being cancelled or finishing up.</T>
          ) : (
            <T>Team is stopped. No worker runs are active.</T>
          )
        ) : board.phase === "pause" ? (
          active > 0 ? (
            <T>New task starts are paused while already-running work finishes.</T>
          ) : (
            <T>New task starts are paused. No tasks are running right now.</T>
          )
        ) : pendingProposal ? (
          <T>Waiting on your review of the proposed plan below before its tasks can start.</T>
        ) : rejectedProposal && active === 0 ? (
          <T>
            The proposed plan was declined. Next: the lead needs to revise the plan for your
            approval before starting tasks.
          </T>
        ) : board.phase === "open" && unproposedPlan && active === 0 ? (
          <T>
            No approved plan is on this board yet. Next: the lead needs to submit the plan for your
            approval before work can start.
          </T>
        ) : rows.length === 0 ? (
          <T>No tasks are on the board yet.</T>
        ) : accepted === rows.length && !outstanding ? (
          <T>All tasks on this board are accepted locally.</T>
        ) : active > 0 ? (
          <T>
            <Plural
              n={active}
              one={
                <>
                  <Var>{active}</Var> task is currently in progress.
                </>
              }
            >
              <Var>{active}</Var> tasks are currently in progress.
            </Plural>
          </T>
        ) : (
          <T>No tasks are running right now.</T>
        )}
      </p>
      {questionCount > 0 && (
        <p className="text-warning-foreground">
          <T>
            <Plural
              n={questionCount}
              one={
                <>
                  <Var>{questionCount}</Var> task is waiting on an open question shown below.
                </>
              }
            >
              <Var>{questionCount}</Var> tasks are waiting on open questions shown below.
            </Plural>
          </T>
        </p>
      )}
      {silentWaitCount > 0 && (
        <p className="text-muted-foreground">
          <T>
            <Plural
              n={silentWaitCount}
              one={
                <>
                  <Var>{silentWaitCount}</Var> task is waiting on an open worker sub-run or reply.
                </>
              }
            >
              <Var>{silentWaitCount}</Var> tasks are waiting on open worker sub-runs or replies.
            </Plural>
          </T>
        </p>
      )}
      {unknownCount > 0 && (
        <p className="text-warning-foreground">
          <T>
            <Plural
              n={unknownCount}
              one={
                <>
                  <Var>{unknownCount}</Var> task has unconfirmed worker status; the lead checks T3
                  before taking further action.
                </>
              }
            >
              <Var>{unknownCount}</Var> tasks have unconfirmed worker status; the lead checks T3
              before taking further action.
            </Plural>
          </T>
        </p>
      )}
      {outstanding > 0 && (
        <p className="text-warning-foreground">
          <T>Outstanding evaluations</T> · {outstanding}
        </p>
      )}
      {waitingOnDeps > 0 && (
        <p className="text-muted-foreground">
          <T>
            <Plural
              n={waitingOnDeps}
              one={
                <>
                  <Var>{waitingOnDeps}</Var> task is waiting for earlier tasks to be accepted first.
                </>
              }
            >
              <Var>{waitingOnDeps}</Var> tasks are waiting for earlier tasks to be accepted first.
            </Plural>
          </T>
        </p>
      )}
      {issueCount > 0 && (
        <p className="text-muted-foreground">
          <T>
            The lead reviews failed checks, review feedback, outdated results, and blockers to retry
            or propose plan updates.
          </T>
        </p>
      )}
      {(board.phase === "open" || board.phase === "pause") &&
        proposalStatus === "rejected" &&
        !(rejectedProposal && active === 0) && (
          <p className="text-warning-foreground">
            <T>
              The proposed plan was declined. Next: the lead needs to revise the plan for your
              approval before starting tasks.
            </T>
          </p>
        )}
      {(board.phase === "open" || board.phase === "pause") &&
        unproposedPlan &&
        !(board.phase === "open" && active === 0) && (
          <p className="text-warning-foreground">
            <T>
              No approved plan is on this board yet. Next: the lead needs to submit the plan for
              your approval before work can start.
            </T>
          </p>
        )}
      {board.phase === "open" && !pendingProposal && budget?.expired && (
        <p className="text-warning-foreground">
          <T>No new launches can start because the approved session deadline has passed.</T>
        </p>
      )}
      {board.phase === "open" &&
        !pendingProposal &&
        !budget?.expired &&
        budget?.launchesRemaining === 0 && (
          <p className="text-warning-foreground">
            <T>No new launches can start because all approved launches have been used.</T>
          </p>
        )}
      {board.phase === "open" && planApproved && !limitsStopped && readyPlanned > 0 && (
        <p className="text-muted-foreground">
          <T>
            Next:{" "}
            <Plural
              n={readyPlanned}
              one={
                <>
                  <Var>{readyPlanned}</Var> ready task is queued
                </>
              }
            >
              <Var>{readyPlanned}</Var> ready tasks are queued
            </Plural>{" "}
            for the lead to start within session limits.
          </T>
        </p>
      )}
    </div>
  );
}

function Progress({ rows }: { rows: readonly TaskSummary[] }) {
  const gt = useGT();
  const accepted = rows.filter((row) => row.accepted).length;
  const active = rows.filter((row) => row.active).length;
  const attention = rows.filter((row) => row.group === "attention").length;
  const waitingOnDeps = rows.filter(
    (row) => !row.accepted && !row.active && row.blockingDeps.length > 0,
  ).length;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs font-medium tabular-nums">
        <span className="me-auto flex items-center gap-1.5">
          <CircleCheckIcon className="size-4 text-success-foreground" />
          <T>
            Accepted locally: <Var>{accepted}</Var> of <Var>{rows.length}</Var>
          </T>
        </span>
        <span className="flex items-center gap-1.5 text-info-foreground">
          <ActivityIcon className="size-3.5" />
          <T>
            Active: <Var>{active}</Var>
          </T>
        </span>
        {waitingOnDeps > 0 && (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <ListTodoIcon className="size-3.5" />
            <T>
              Waiting on earlier tasks: <Var>{waitingOnDeps}</Var>
            </T>
          </span>
        )}
        {attention > 0 && (
          <span className="flex items-center gap-1.5 text-warning-foreground">
            <TriangleAlertIcon className="size-3.5" />
            <T>
              Needs attention: <Var>{attention}</Var>
            </T>
          </span>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={gt`Local acceptance`}
        aria-valuenow={accepted}
        aria-valuemin={0}
        aria-valuemax={rows.length}
        className="h-1.5 overflow-hidden rounded-full bg-foreground/10"
      >
        <div
          className="h-full rounded-full bg-success"
          style={{ width: `${(accepted / rows.length) * 100}%` }}
        />
      </div>
    </div>
  );
}

function SupervisionStatus({
  board,
  summary,
}: {
  board: TeamBoard;
  summary: TeamSupervisionSummary | null | undefined;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const budget = summary && !summary.budgetUnavailable ? summary.budget : undefined;
  const bounded =
    Boolean(budget) || Boolean(summary?.budgetUnavailable) || isTeamBoardBounded(board);
  const showCapacity = Boolean(bounded || board.tasks.length > 0 || board.proposal || summary);
  const recovery = summary?.recovery;
  const waitingAttempts = recovery?.waitingAttempts ?? 0;
  const recoveryTotal = recovery
    ? recovery.active +
      recovery.overdue +
      recovery.stalled +
      recovery.waiting +
      recovery.unknown +
      recovery.missed
    : 0;
  const hasRecovery = recoveryTotal > 0 || waitingAttempts > 0;
  const recoveryWarn = recovery
    ? recovery.overdue + recovery.stalled + recovery.unknown + recovery.missed > 0
    : false;
  if (!showCapacity && !hasRecovery) return null;
  const minutesLeft =
    budget?.remainingMs != null && budget.remainingMs > 0
      ? Math.max(1, Math.ceil(budget.remainingMs / 60_000))
      : 0;
  return (
    <div className="space-y-2 text-xs">
      {budget && summary ? (
        <div
          className={cn(
            "space-y-1.5 rounded-xl border p-3",
            budget.expired || budget.launchesRemaining === 0
              ? "border-warning/35 bg-warning/5"
              : "bg-background/35",
          )}
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="font-semibold">
              <T>Approved session limits</T>
            </span>
            {budget.maxLaunches !== null && (
              <span
                className={cn(
                  "tabular-nums",
                  budget.launchesRemaining === 0 && "font-medium text-warning-foreground",
                )}
              >
                <T>
                  Launches: <Var>{budget.launchesUsed}</Var> used,{" "}
                  <Var>{budget.launchesReserved}</Var> reserved,{" "}
                  <Var>{budget.launchesRemaining}</Var> remaining of <Var>{budget.maxLaunches}</Var>
                </T>
              </span>
            )}
            {budget.deadline !== null && (
              <span className="flex flex-wrap items-center gap-1.5 tabular-nums">
                <span>
                  <T>
                    Deadline: <Var>{formatDateTimeTimestamp(budget.deadline, timestampFormat)}</Var>
                  </T>
                </span>
                <code dir="ltr" className="text-muted-foreground">
                  {budget.deadline}
                </code>
                {budget.expired ? (
                  <Badge variant="error">
                    <T>Deadline reached</T>
                  </Badge>
                ) : (
                  <Badge variant="info">
                    <T>
                      <Plural
                        n={minutesLeft}
                        one={
                          <>
                            <Var>{minutesLeft}</Var> min left at snapshot
                          </>
                        }
                      >
                        <Var>{minutesLeft}</Var> min left at snapshot
                      </Plural>
                    </T>
                  </Badge>
                )}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
            <span>
              {budget.seatCap === "unlimited" ? (
                budget.seatsFree === null ? (
                  <UncappedSeats occupied={budget.seatsOccupied} />
                ) : (
                  <T>
                    Seats in use: <Var>{budget.seatsOccupied}</Var> (no cap, 0 free)
                  </T>
                )
              ) : (
                <T>
                  Team seats: <Var>{budget.seatsOccupied}</Var> of <Var>{budget.seatCap}</Var> (
                  <Var>{budget.seatsFree}</Var> free)
                </T>
              )}
            </span>
            <span>
              <T>Cost: Unknown</T>
            </span>
            <span>
              <T>Provider quota: Unknown</T>
            </span>
            <time dateTime={summary.capturedAt}>
              <T>
                Snapshot: <Var>{formatDateTimeTimestamp(summary.capturedAt, timestampFormat)}</Var>
              </T>
            </time>
          </div>
        </div>
      ) : bounded ? (
        <div
          role="status"
          className="space-y-1 rounded-xl border border-warning/35 bg-warning/5 p-3"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <span className="flex items-center gap-1.5 font-semibold text-warning-foreground">
              <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
              <T>Session limits: Unknown</T>
            </span>
            <span className="text-muted-foreground tabular-nums">
              {board.cap === "unlimited" ? (
                <UncappedSeats occupied={seatCount(board)} />
              ) : (
                <T>
                  Team seats: <Var>{seatCount(board)}</Var> of <Var>{board.cap}</Var>
                </T>
              )}
            </span>
            <span className="text-muted-foreground">
              <T>Cost: Unknown</T>
            </span>
            <span className="text-muted-foreground">
              <T>Provider quota: Unknown</T>
            </span>
          </div>
          <p className="text-muted-foreground">
            <T>
              Remaining launches and deadline status could not be verified from the current
              snapshot.
            </T>
          </p>
        </div>
      ) : (
        showCapacity && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
            <span>
              <T>Cost: Unknown</T>
            </span>
            <span>
              <T>Provider quota: Unknown</T>
            </span>
          </div>
        )
      )}
      {recovery && summary && hasRecovery && (
        <div
          className={cn(
            "space-y-1.5 rounded-xl border p-3",
            recoveryWarn ? "border-warning/35 bg-warning/5" : "bg-background/35",
          )}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">
              <T>
                Recovery snapshot (
                <Var>{formatDateTimeTimestamp(summary.capturedAt, timestampFormat)}</Var>)
              </T>
            </span>
            <Badge variant="outline">
              <T context="adjective, non-authoritative recovery snapshot">Advisory</T>
            </Badge>
            {recovery.stalled > 0 && (
              <Badge variant="warning">
                <T>
                  Stalled: <Var>{recovery.stalled}</Var>
                </T>
              </Badge>
            )}
            {recovery.overdue > 0 && (
              <Badge variant="warning">
                <T>
                  Overdue: <Var>{recovery.overdue}</Var>
                </T>
              </Badge>
            )}
            {recovery.missed > 0 && (
              <Badge variant="warning">
                <T>
                  Missed signals: <Var>{recovery.missed}</Var>
                </T>
              </Badge>
            )}
            {recovery.unknown > 0 && (
              <Badge variant="warning">
                <T>
                  Unknown: <Var>{recovery.unknown}</Var>
                </T>
              </Badge>
            )}
            {recovery.waiting > 0 && (
              <Badge variant="secondary">
                <T>
                  Waiting: <Var>{recovery.waiting}</Var>
                </T>
              </Badge>
            )}
            {waitingAttempts > 0 && (
              <Badge variant="secondary">
                <T>
                  Unattributed waits: <Var>{waitingAttempts}</Var>
                </T>
              </Badge>
            )}
            {recovery.active > 0 && (
              <Badge variant="info">
                <T>
                  Active: <Var>{recovery.active}</Var>
                </T>
              </Badge>
            )}
          </div>
          <p className="text-muted-foreground">
            {waitingAttempts > 0 ? (
              <T>
                Snapshot counts from capture time, not live worker status. Unattributed waits were
                recorded on a task attempt without naming which open run asked; the lead checks open
                runs in T3.
              </T>
            ) : (
              <T>
                Snapshot counts from capture time, not live worker status. The lead checks open runs
                in T3 before acting.
              </T>
            )}
          </p>
        </div>
      )}
    </div>
  );
}

function ProposalReview({
  board,
  proposal: p,
  summary,
  catalog,
  feedback: { changes, setChanges },
  compact,
  locked,
  send,
}: {
  board: TeamBoard;
  proposal: Proposal;
  summary: TeamSupervisionSummary | null | undefined;
  catalog: Catalog;
  feedback: Feedback;
  compact: boolean;
  locked: boolean;
  send: Send;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [confirmed, setConfirmed] = useState(false);
  const closed = board.phase === "closed";
  const pending = !closed && p.status === "pending";
  const verification = verifyTeamProposal(board, summary);
  const bound =
    verification?.kind === "bounded" || verification?.kind === "settings" ? verification : null;
  const settings = bound?.configured?.settings;
  const tasks = board.tasks;
  const titleById = new Map([
    ...tasks.map((t) => [t.id, t.title] as const),
    ...p.tasks.map((a) => [a.id, a.title] as const),
  ]);
  const proposed = new Set(p.tasks.map((a) => a.id));
  // Approval replaces the unstarted queue, so tasks missing from the proposal are dropped.
  const removed = pending
    ? tasks.filter((t) => t.state === "planned" && !t.attempts.length && !proposed.has(t.id))
    : [];
  const canDecide =
    !locked && (verification?.kind === "unbounded" || (bound !== null && confirmed));
  function decide(op: "approve" | "reject") {
    if (!canDecide) return;
    const message = proposalDecisionMessage(board, op, summary);
    if (!message) return;
    void send(message);
  }
  function requestChanges(submitted: string) {
    const digest = p.digest
      ? " Include proposalDigest " + JSON.stringify(p.digest) + " unchanged in the decision event."
      : "";
    void send(
      `Owner decision for proposal ${JSON.stringify(p.key)} only: this is not an approval. Start nothing from it. Record a revised proposal with a new key and wait for my decision. Requested changes: ${JSON.stringify(submitted.trim())}. If that exact proposal is no longer pending, report it and do nothing.${digest}`,
      submitted,
    );
  }
  return (
    <section
      aria-label={gt`Team proposal`}
      className={cn(
        "space-y-3 rounded-xl border p-3 sm:p-4",
        pending && "border-warning/40 bg-warning/5",
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <ClipboardListIcon className="size-4 text-warning-foreground" />
        <h4 className="font-semibold">
          <T>Team proposal</T>
        </h4>
        {pending && (
          <Badge variant="warning">
            <T>Pending</T>
          </Badge>
        )}
        <code className="ms-auto min-w-0 text-xs text-muted-foreground wrap-anywhere">{p.key}</code>
      </div>
      {p.reason && <Prose text={p.reason} />}
      <details open={pending} className="group/assignments rounded-lg border bg-background/50 p-3">
        <summary className="flex cursor-pointer list-none items-center gap-1 text-sm font-medium">
          <ChevronRightIcon className="size-4 text-muted-foreground group-open/assignments:rotate-90" />
          <T>
            <Plural
              n={p.tasks.length}
              one={
                <>
                  <Var>{p.tasks.length}</Var> assignment
                </>
              }
            >
              <Var>{p.tasks.length}</Var> assignments
            </Plural>
          </T>
        </summary>
        <ul className="max-h-[32dvh] divide-y overflow-y-auto pe-1">
          {p.tasks.map((a) => (
            <ProposedAssignment
              key={a.id}
              assignment={a}
              assignments={p.tasks}
              closed={closed}
              titleById={titleById}
              catalog={catalog}
              started={tasks.find((t) => t.id === a.id && t.attempts.length > 0)?.state}
              compact={compact}
            />
          ))}
        </ul>
      </details>
      {removed.length > 0 && (
        <p className="text-xs text-warning-foreground wrap-anywhere">
          <T>
            Approval removes these planned tasks:{" "}
            <Var>{removed.map((t) => t.title).join(", ")}</Var>
          </T>
        </p>
      )}
      {!closed && verification?.kind === "unverifiable" && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs text-destructive-foreground"
        >
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
          <p>
            {p.limits !== undefined && p.settings === undefined ? (
              <T>
                Proposed session limits could not be verified. Approve and reject are disabled until
                the board is reconciled.
              </T>
            ) : (
              <T>
                Proposal verification failed. Approve and reject are disabled until the board is
                reconciled.
              </T>
            )}
          </p>
        </div>
      )}
      {bound && (
        <div className="space-y-2.5 rounded-lg border border-info/35 bg-info/5 p-3 text-xs">
          {settings && (
            <>
              <div className="font-semibold">
                <T>Proposed session settings</T>
              </div>
              <Fields>
                <Field label={<T>Unattended operation</T>}>
                  <strong>{settings.unattended ? <T>On</T> : <T>Off</T>}</strong>
                </Field>
                <Field label={<T>Delivery mode</T>}>
                  {settings.deliveryMode ?? <T>Not set</T>}
                </Field>
                <Field label={<T>Scheduling mode</T>}>{settings.policy.mode}</Field>
                <Field label={<T>Concurrency including lead</T>}>
                  {settings.policy.concurrency}
                </Field>
                <Field label={<T>Max launches</T>}>
                  {settings.policy.maxLaunches ?? <T>Not set</T>}
                </Field>
                <Field label={<T>Max assignments</T>}>
                  {settings.policy.maxAssignments ?? <T>Not set</T>}
                </Field>
                <Field label={<T>Deadline (UTC)</T>}>
                  {settings.policy.deadline ?? <T>Not set</T>}
                </Field>
                <Field label={<T>Advisory drain target (UTC)</T>}>
                  {settings.policy.drainBy ?? <T>Not set</T>}
                </Field>
                <Field label={<T>Excluded providers</T>}>
                  <code dir="ltr">{JSON.stringify(settings.exclude.providers ?? [])}</code>
                </Field>
                <Field label={<T>Excluded models</T>}>
                  <code dir="ltr">{JSON.stringify(settings.exclude.models ?? [])}</code>
                </Field>
                <Field label={<T>Protocol upgrade</T>}>
                  {settings.upgrade ? <T>On</T> : <T>Off</T>}
                </Field>
                <Field label={<T>Settings digest</T>}>
                  <code dir="ltr">{bound.configured?.settingsDigest}</code>
                </Field>
              </Fields>
            </>
          )}
          {bound.kind === "bounded" && (
            <>
              <div className="font-semibold">
                <T>Proposed session limits</T>
              </div>
              <Fields>
                {bound.limits.maxLaunches !== undefined && (
                  <Field label={<T>Max launches</T>}>
                    <span className="font-semibold tabular-nums">{bound.limits.maxLaunches}</span>
                  </Field>
                )}
                {bound.limits.deadline !== undefined && (
                  <Field label={<T>Deadline (UTC)</T>}>
                    <span className="font-semibold">
                      {formatDateTimeTimestamp(bound.limits.deadline, timestampFormat)}
                    </span>{" "}
                    <code dir="ltr" className="text-muted-foreground">
                      {bound.limits.deadline}
                    </code>
                  </Field>
                )}
                <Field label={<T>Limits digest</T>}>
                  <code dir="ltr">{bound.limitsDigest}</code>
                </Field>
              </Fields>
            </>
          )}
          <Fields>
            <Field label={<T>Team seat cap</T>}>
              <span className="tabular-nums">
                {board.cap === "unlimited" ? <T>No cap</T> : board.cap}
              </span>
            </Field>
            <Field label={<T>Cost and provider quota</T>}>
              <T>Unknown</T>
            </Field>
            <Field label={<T>Session</T>}>
              <code dir="ltr">{bound.session}</code>
            </Field>
          </Fields>
          {pending && (
            <label className="flex cursor-pointer items-center gap-2 border-t border-info/20 pt-2 font-medium">
              <Checkbox
                checked={confirmed}
                disabled={locked}
                onCheckedChange={(value) => setConfirmed(Boolean(value))}
              />
              <span>
                {settings ? (
                  <T>I reviewed the proposed settings and any session limits</T>
                ) : (
                  <T>Confirm exact proposed limits before deciding</T>
                )}
              </span>
            </label>
          )}
        </div>
      )}
      {pending && changes === null && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={!canDecide} onClick={() => decide("approve")}>
            <CheckIcon />
            <T>Approve and start</T>
          </Button>
          <Button size="sm" variant="outline" disabled={locked} onClick={() => setChanges("")}>
            <T>Request changes</T>
          </Button>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={!canDecide}
            onClick={() => decide("reject")}
          >
            <T>Reject</T>
          </Button>
        </div>
      )}
      {pending && changes !== null && (
        <div className="space-y-2">
          <Textarea
            autoFocus
            size="sm"
            rows={3}
            aria-label={gt`Request changes`}
            placeholder={gt`Add, remove or reassign tasks, or change models and scope`}
            value={changes}
            onChange={(e) => setChanges(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={locked || !changes.trim()}
              onClick={() => requestChanges(changes)}
            >
              <T>Send</T>
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setChanges(null)}>
              <T>Cancel</T>
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

function ProposedAssignment({
  assignment: a,
  assignments,
  closed,
  titleById,
  catalog,
  started,
  compact,
}: {
  assignment: Assignment;
  assignments: readonly Assignment[];
  closed: boolean;
  titleById: ReadonlyMap<string, string>;
  catalog: Catalog;
  started: string | undefined;
  compact: boolean;
}) {
  return (
    <li className="space-y-2 py-3 text-sm last:pb-0">
      <TaskHeading title={a.title} role={a.role}>
        {started && !closed && (
          <Badge variant={stateVariant(started)}>
            <TaskState state={started} />
          </Badge>
        )}
      </TaskHeading>
      <div className={cn("grid gap-x-6 gap-y-1.5", !compact && "md:grid-cols-2")}>
        <Fields>
          <Field label={<T>Model</T>}>{settingsText(a.target.model, a.target.options)}</Field>
          <ReviewWorkflow assignment={a} assignments={assignments} />
          {a.deliveryGroup && (
            <Field label={<T>Group</T>}>
              <bdi>{a.deliveryGroup}</bdi>
            </Field>
          )}
          {!closed && <ProviderStatus catalog={catalog} host={a.host} target={a.target} />}
          {a.deps.length > 0 && (
            <Field label={closed ? <T>Depends on</T> : <T>Waiting on</T>}>
              {a.deps.map((id) => titleById.get(id) ?? id).join(", ")}
            </Field>
          )}
        </Fields>
        {!compact && (
          <Fields>
            <Purpose assignment={a} />
          </Fields>
        )}
      </div>
      <details className="group/assignment">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
          <ChevronRightIcon className="size-3.5 group-open/assignment:rotate-90" />
          <T>Details</T>
        </summary>
        <div className="pt-2">
          <Fields>
            <Field label={<T>Task ID</T>}>
              <code>{a.id}</code>
            </Field>
            <Field label={<T>Requested</T>}>
              {a.target.providerInstanceId} / {settingsText(a.target.model, a.target.options)}
            </Field>
            {a.deps.length > 0 && (
              <Field label={<T>Dependency IDs</T>}>
                <code>{a.deps.join(", ")}</code>
              </Field>
            )}
            {compact && <Purpose assignment={a} />}
            <Placement assignment={a} />
          </Fields>
        </div>
      </details>
    </li>
  );
}

function providerStatus(
  catalog: Catalog,
  host: string | undefined,
  target: Attempt["target"],
  driver?: string,
) {
  return host === catalog.environment
    ? teamProviderStatus(catalog.providers, target, driver)
    : "unavailable";
}

export function ProviderStatus({
  catalog,
  host,
  target,
  driver,
}: {
  catalog: Catalog;
  host: string | undefined;
  target: Attempt["target"];
  driver?: string | undefined;
}) {
  return <ProviderField status={providerStatus(catalog, host, target, driver)} />;
}

function ProviderField({ status }: { status: ReturnType<typeof providerStatus> }) {
  return (
    <Field label={<T>Catalog</T>}>
      {status === "grokBuild" ? (
        <T>Grok Build via Cursor · Exact match</T>
      ) : status === "grokUnknownAuth" ? (
        <T>Grok Build via Cursor · Sign-in unknown</T>
      ) : status === "listed" ? (
        <T>Exact match</T>
      ) : status === "unknownAuth" ? (
        <T>Exact match · Sign-in unknown</T>
      ) : status === "disabled" ? (
        <T>Provider disabled or missing</T>
      ) : status === "signedOut" ? (
        <T>Sign-in required</T>
      ) : status === "unverified" ? (
        <T>Model or options unverified</T>
      ) : (
        <T>Unavailable</T>
      )}
    </Field>
  );
}

function RunStatus({
  attempt,
  halted,
  closed,
}: {
  attempt: Attempt;
  halted: boolean;
  closed: boolean;
}) {
  const runs = nativeRuns(attempt);
  if (!runs.some((run) => run.taskId || run.pending || run.outcome || run.cancellation))
    return null;
  return (
    <ul className="space-y-1 text-xs wrap-anywhere">
      {runs.map(({ index, taskId, runId, outcome, cancellation, pending }) => (
        <li key={index} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className="text-muted-foreground">
            {index === 0 ? (
              <T>Original run</T>
            ) : (
              <T>
                Follow-up <Var>{index}</Var>
              </T>
            )}
          </span>
          {outcome ? (
            <span>
              {outcome.status === "completed" ? (
                <T>Completed</T>
              ) : outcome.status === "cancelled" ? (
                <T>Cancelled</T>
              ) : outcome.status === "interrupted" ? (
                <T>Interrupted</T>
              ) : (
                <T>Failed</T>
              )}
            </span>
          ) : pending && !closed ? (
            <span className={cn((halted || cancellation) && "text-warning-foreground")}>
              {!taskId && attempt.state === "reserved" ? (
                <T>Reserved</T>
              ) : !taskId ? (
                <T>Task ID unknown · Recovery needed</T>
              ) : cancellation === "failed" ? (
                <T>Cancellation failed</T>
              ) : cancellation === "requested" ? (
                <T>Cancellation requested · Outcome pending</T>
              ) : cancellation === "acknowledged" || cancellation === "cancel_requested" ? (
                <T>Cancellation acknowledged · Outcome pending</T>
              ) : halted ? (
                <T>Cancellation needed</T>
              ) : attempt.state === "unknown" ? (
                <T>Recovery needed</T>
              ) : (
                <T>Outcome pending</T>
              )}
            </span>
          ) : (
            <T>Outcome unavailable</T>
          )}
          {outcome?.source === "recovery" && <T>Verified during recovery</T>}
          {taskId && <code className="min-w-0 text-muted-foreground">{taskId}</code>}
          {runId && runId !== taskId && (
            <code className="min-w-0 text-muted-foreground">{runId}</code>
          )}
        </li>
      ))}
    </ul>
  );
}

function TaskNextStep({
  row,
  phase,
  proposalStatus,
  budget,
}: {
  row: TaskSummary;
  phase: TeamBoard["phase"];
  proposalStatus: Proposal["status"] | undefined;
  budget: TeamSupervisionSummary["budget"] | undefined;
}) {
  const { task: t, active, accepted, check, objections } = row;
  const a = t.attempts.at(-1);
  const stale = isStale(t);
  const halted = phase === "halt";
  const pendingRuns = a ? nativeRuns(a).filter((run) => run.pending) : [];

  return (
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
      {stale && (
        <p className="text-warning-foreground">
          {active ? (
            <T>
              Earlier work changed while this task was running. Its output will need a fresh check
              when done.
            </T>
          ) : (
            <T>
              Earlier work changed after this result was saved. The lead rechecks or retries it
              before relying on it.
            </T>
          )}
        </p>
      )}
      {active && a ? (
        pendingRuns.some((run) => run.cancellation === "failed") ? (
          <p className="text-warning-foreground">
            <T>
              Stop request failed for an open worker run. The lead will verify the worker in T3.
            </T>
          </p>
        ) : halted ||
          a.state === "stopping" ||
          pendingRuns.some((run) => Boolean(run.cancellation)) ? (
          <p className="text-warning-foreground">
            <T>Stopping worker run and waiting for confirmation that it ended.</T>
          </p>
        ) : a.state === "reserved" && !a.taskId ? (
          <p>
            <T>Launch slot reserved; waiting for the lead to start the worker.</T>
          </p>
        ) : a.state === "unknown" ||
          t.state === "unknown" ||
          pendingRuns.some((run) => !run.taskId) ? (
          <p className="text-warning-foreground">
            <T>Worker status is unconfirmed. The lead checks T3 before retrying or continuing.</T>
          </p>
        ) : a.state === "waiting" || t.state === "waiting" ? (
          <p>
            {t.question ? (
              <T>Waiting for the open question above to be answered before work continues.</T>
            ) : (
              <T>Waiting on an open worker sub-run or reply before continuing.</T>
            )}
          </p>
        ) : pendingRuns.length > 1 ? (
          <p>
            <T>
              Worker is running (<Var>{pendingRuns.length}</Var> open runs). Next: verification
              checks when it finishes.
            </T>
          </p>
        ) : (
          <p>
            <T>Worker is running. Next: verification checks when it finishes.</T>
          </p>
        )
      ) : !accepted ? (
        t.state === "planned" ? (
          t.hold ? null : (
            <p>
              {phase === "halt" ? (
                <T>Not started because the team is stopped.</T>
              ) : proposalStatus === "rejected" ? (
                <T>
                  Plan was declined. Waiting for the lead to revise the plan for your approval
                  before starting.
                </T>
              ) : proposalStatus === "pending" ? (
                <T>Waiting for your review of the proposed plan before starting.</T>
              ) : proposalStatus !== "approved" ? (
                <T>
                  No approved plan yet. The lead needs to submit the plan for your approval before
                  work can start.
                </T>
              ) : budget?.expired ? (
                <T>Cannot start because the approved session deadline has passed.</T>
              ) : budget?.launchesRemaining === 0 ? (
                <T>Cannot start because all approved launches have been used.</T>
              ) : row.blockingDeps.length > 0 ? (
                <T>Queued to start after those earlier tasks are accepted locally.</T>
              ) : phase === "pause" ? (
                <T>Ready, but waiting because new task starts are paused.</T>
              ) : (
                <T>Ready for the lead to start next within session limits.</T>
              )}
            </p>
          )
        ) : t.state === "completed" && !stale && check?.pass !== false && !objections.length ? (
          <p>
            <T>Worker finished. Waiting for the lead to verify and accept the result locally.</T>
          </p>
        ) : t.state === "blocked" ? (
          <p>
            <T>
              Recorded as blocked. No owner action is assumed; the lead can retry with a new
              approach or propose a plan update (see Details).
            </T>
          </p>
        ) : t.state === "failed" ? (
          <p>
            <T>
              Latest run failed. The lead can retry within session limits or adjust the plan (see
              Details).
            </T>
          </p>
        ) : t.state === "cancelled" ? (
          <p>
            <T>Run was cancelled. The lead can retry if this work is still needed.</T>
          </p>
        ) : null
      ) : null}
    </div>
  );
}

function TaskCard({
  row,
  allowance,
  phase,
  proposalStatus,
  budget,
  catalog,
  tasks,
  compact,
  locked,
  openThread,
  send,
}: {
  row: TaskSummary & { outcome: ReturnType<typeof teamTaskOutcome> };
  allowance: TeamBoard["limit"];
  phase: TeamBoard["phase"];
  proposalStatus: Proposal["status"] | undefined;
  budget: TeamSupervisionSummary["budget"] | undefined;
  catalog: Catalog;
  tasks: readonly Task[];
  compact: boolean;
  locked: boolean;
  openThread: OpenThread;
  send: Send;
}) {
  const { task: t, check, objections, reviewed, current, resolved, accepted } = row;
  const halted = phase === "halt";
  const a = t.attempts.at(-1);
  const stale = isStale(t);
  const evidence = [...t.checks, ...t.reviews];
  const closed = phase === "closed";
  const { snapshot, increment, retirement } = row.outcome;
  const target = a?.target ?? t.assignment?.target;
  const status =
    !closed &&
    target &&
    providerStatus(
      catalog,
      a?.host ?? a?.remoteChild?.environmentId ?? t.assignment?.host,
      target,
      a?.driverKind,
    );
  const retryable = !closed && !row.active && RETRYABLE.includes(t.state);
  const needsProvider = retryable || t.state === "planned" || t.state === "reserved";
  const findingCount = objections.reduce((sum, item) => sum + (item.findings?.length ?? 0), 0);
  const facts = (
    <>
      {t.deps.length > 0 && (
        <Field label={<T>Depends on</T>}>
          {t.deps
            .map((id) => {
              const dep = tasks.find((d) => d.id === id);
              return dep ? `${dep.title} (${id}: ${dep.state})` : `${id} (?)`;
            })
            .join(", ")}
        </Field>
      )}
      {a?.branch && (
        <Field label={<T>Branch</T>}>
          <code>{a.branch}</code>
        </Field>
      )}
      {t.commit && (
        <Field label={<T>Commit</T>}>
          <code>{t.commit.slice(0, 12)}</code>
        </Field>
      )}
    </>
  );
  return (
    <article
      aria-label={t.title}
      className={cn("min-w-0 px-3 sm:px-4", compact ? "space-y-1.5 py-2" : "space-y-2.5 py-3.5")}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-[1_1_10rem]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h5
              className="min-w-0 text-sm leading-snug font-semibold wrap-anywhere"
              dir={textDirection(t.title)}
            >
              {t.title}
            </h5>
            {closed ? (
              <Badge variant="secondary">
                {stale ? (
                  <T>Outdated</T>
                ) : t.state === "planned" ? (
                  <T>Not started</T>
                ) : isTeamAttemptActive(t.state) ? (
                  <T>Outcome unavailable</T>
                ) : (
                  <TaskState state={t.state} />
                )}
              </Badge>
            ) : (
              stale && (
                <Badge variant="warning">
                  <T>Outdated</T>
                </Badge>
              )
            )}
            {!closed && (!stale || row.active) && (
              <Badge variant={stateVariant(t.state)}>
                <TaskState state={t.state} />
              </Badge>
            )}
          </div>
          {target && (
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
              {t.assignment && (
                <span className="font-medium">
                  <TaskRole role={t.assignment.role} />
                </span>
              )}
              <span>{target.model}</span>
              {needsProvider && (status === "disabled" || status === "signedOut") && (
                <span className="flex items-center gap-1 font-medium text-warning-foreground">
                  <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
                  {status === "disabled" ? (
                    <T>Provider disabled or missing</T>
                  ) : (
                    <T>Sign-in required</T>
                  )}
                </span>
              )}
            </div>
          )}
        </div>
        {a && (a.childThreadId || a.remoteChild || retryable) && (
          <div className="flex flex-wrap items-center gap-2">
            <WorkerThread attempt={a} openThread={openThread} />
            {retryable && (
              <Button
                size="sm"
                variant="outline"
                disabled={locked || t.hold}
                onClick={() =>
                  void send(
                    `Retry only task ${JSON.stringify(t.id)} after attempt ${JSON.stringify(a.key)}, within the approved proposal and current grants, using a changed strategy. If that is no longer its latest attempt, report it and do nothing. If the retry needs a different assignment, propose it and wait for my decision.`,
                  )
                }
              >
                <RotateCcwIcon />
                <T>Retry</T>
              </Button>
            )}
          </div>
        )}
      </div>
      <Evaluation review={t} evaluation={row.evaluation} />
      {t.allowance !== undefined && (
        <div className="text-xs">
          <T>Task allowance</T> · <Limit value={allowance} />
        </div>
      )}
      {!closed && (
        <>
          {t.question && (
            <div className="flex items-start gap-2 rounded-lg border border-warning/35 bg-warning/8 p-2.5 text-sm">
              <CircleHelpIcon
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-warning-foreground"
              />
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-semibold text-warning-foreground">
                  <T>Open question</T>
                </div>
                <Prose text={t.question} />
              </div>
            </div>
          )}
          {!accepted && !row.active && row.blockingDeps.length > 0 && (
            <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-warning-foreground wrap-anywhere">
              <span className="font-medium">
                <T>Waiting on earlier tasks:</T>
              </span>
              {row.blockingDeps.map((dep, index) => (
                <span key={dep.id}>
                  <bdi dir={textDirection(dep.title)} className="font-medium">
                    {dep.title}
                  </bdi>{" "}
                  (<TaskState state={dep.state} />){index < row.blockingDeps.length - 1 ? "," : ""}
                </span>
              ))}
            </p>
          )}
          {t.hold && (
            <p className="text-xs font-medium text-destructive-foreground">
              <T>This task is on hold until the required assessment is resolved.</T>
            </p>
          )}
          {check?.pass === false && (
            <p className="flex items-start gap-1.5 text-xs font-medium text-destructive-foreground wrap-anywhere">
              <CircleXIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                <T>
                  Verification check failed. Needs fixes and a passing check before acceptance
                  (technical output in Details).
                </T>
              </span>
            </p>
          )}
          {objections.length > 0 && (
            <p className="flex items-start gap-1.5 text-xs font-medium text-destructive-foreground wrap-anywhere">
              <MessageSquareWarningIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span>
                {findingCount > 0 ? (
                  <T>
                    Review requested changes (
                    <Plural
                      n={findingCount}
                      one={
                        <>
                          <Var>{findingCount}</Var> finding
                        </>
                      }
                    >
                      <Var>{findingCount}</Var> findings
                    </Plural>{" "}
                    in Details). Needs updates and re-review before acceptance.
                  </T>
                ) : (
                  <T>
                    Review requested changes (
                    <Plural
                      n={objections.length}
                      one={
                        <>
                          <Var>{objections.length}</Var> open objection
                        </>
                      }
                    >
                      <Var>{objections.length}</Var> open objections
                    </Plural>{" "}
                    in Details). Needs updates and re-review before acceptance.
                  </T>
                )}
              </span>
            </p>
          )}
          {!t.hold && (
            <TaskNextStep row={row} phase={phase} proposalStatus={proposalStatus} budget={budget} />
          )}
        </>
      )}
      <RecordedOutcome outcome={row.outcome} closed={closed} />
      {a && (
        <Fields>
          <ActualSettings attempt={a} onlyDifferent />
        </Fields>
      )}
      {(check?.pass || reviewed || snapshot || (!closed && accepted)) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          {check?.pass && (
            <span className="flex items-center gap-1 text-success-foreground">
              <CircleCheckIcon className="size-3.5" />
              <T>Check passed</T>
            </span>
          )}
          {reviewed && !objections.length && (
            <Badge variant="secondary">
              <T>Reviewed</T>
            </Badge>
          )}
          {snapshot ? (
            <DeliveryStatus outcome={row.outcome} />
          ) : (
            accepted &&
            t.assignment?.role !== "review" &&
            t.assignment?.role !== "evaluation" && (
              <span className="text-muted-foreground">
                <T>Delivery unverified</T>
              </span>
            )
          )}
        </div>
      )}
      <details className="group/task">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground">
          <ChevronRightIcon className="size-3.5 group-open/task:rotate-90" />
          <T>Details</T>
        </summary>
        <div className="mt-2 space-y-3 rounded-lg bg-muted/45 p-3">
          <Fields>
            <Field label={<T>Task ID</T>}>
              <code>{t.id}</code>
            </Field>
            {target && (
              <>
                <Field label={<T>Requested</T>}>
                  {target.providerInstanceId} / {settingsText(target.model, target.options)}
                </Field>
                {status && <ProviderField status={status} />}
              </>
            )}
            {a && <ActualSettings attempt={a} />}
            {a?.remoteChild && (
              <Field label={<T>Worker</T>}>
                <RemoteIdentity worker={a.remoteChild} />
              </Field>
            )}
            {facts}
            {closed && t.question && (
              <Field label={<T>Question</T>}>
                <Prose text={t.question} />
              </Field>
            )}
            {increment?.group && (
              <Field label={<T>Group</T>}>
                <bdi>{increment.group}</bdi>
              </Field>
            )}
            {increment?.prUrl && (
              <Field label={<T>Pull request</T>}>
                <code dir="ltr">{increment.prUrl}</code>
              </Field>
            )}
            {increment?.integrationCommit && (
              <Field label={<T>Integration</T>}>
                <code>{increment.integrationCommit}</code>
              </Field>
            )}
            {increment?.reason && (
              <Field label={<T>Delivery</T>}>
                <Prose text={increment.reason} />
              </Field>
            )}
            {retirement?.reason && (
              <Field label={<T>Cleanup</T>}>
                <Prose text={retirement.reason} />
              </Field>
            )}
            {t.assignment && (
              <>
                <ReviewWorkflow
                  assignment={t.assignment}
                  assignments={tasks.flatMap((item) => item.assignment ?? [])}
                />
                <Purpose assignment={t.assignment} />
                <Placement assignment={t.assignment} />
              </>
            )}
          </Fields>
          {evidence.length > 0 && (
            <Section title={<T>Evidence</T>}>
              <EvidenceList items={evidence} active={current} resolved={resolved} />
            </Section>
          )}
          {snapshot && (
            <Section title={<T>Delivery</T>}>
              <DeliveryDetails snapshot={snapshot} />
            </Section>
          )}
          {t.attempts.length > 0 && (
            <Section title={<T>Attempts</T>}>
              <ol className="space-y-3">
                {t.attempts.toReversed().map((item) => (
                  <AttemptItem
                    key={item.key}
                    attempt={item}
                    latest={item === a}
                    closed={closed}
                    halted={halted}
                    openThread={openThread}
                  />
                ))}
              </ol>
            </Section>
          )}
        </div>
      </details>
    </article>
  );
}

function TaskState({ state }: { state: string }) {
  switch (state) {
    case "accepted":
      return <T>Accepted locally</T>;
    case "planned":
      return <T>Planned</T>;
    case "running":
      return <T>Running</T>;
    case "reserved":
      return <T>Starting</T>;
    case "stopping":
      return <T>Stopping</T>;
    case "waiting":
      return <T>Waiting</T>;
    case "unknown":
      return <T>Status unknown</T>;
    case "blocked":
      return <T>Blocked</T>;
    case "cancelled":
      return <T>Cancelled</T>;
    case "completed":
      return <T>Completed</T>;
    case "failed":
      return <T>Failed</T>;
    case "stale":
      return <T>Outdated</T>;
    default:
      return state;
  }
}

function ActualSettings({
  attempt: a,
  onlyDifferent = false,
}: {
  attempt: Attempt;
  onlyDifferent?: boolean;
}) {
  const requested = new Map(optionEntries(a.target.options));
  // T3 can report defaults that were never requested. Those are not a mismatch.
  const different =
    (a.executedModel !== undefined && !teamModelMatches(a)) ||
    optionEntries(a.actualOptions).some(
      ([id, value]) => requested.has(id) && requested.get(id) !== value,
    );
  if (onlyDifferent && !different) return null;
  const options = optionEntries(a.actualOptions).map(([id, value]) => `${id}: ${value}`);
  return (
    <Field label={<T>Actual</T>}>
      <span className={cn(different && "font-medium text-warning-foreground")}>
        {a.executedModel ?? <T>Model not reported</T>}
        {" · "}
        {options.length ? options.join(" · ") : <T>Options not reported</T>}
      </span>
    </Field>
  );
}

function AttemptItem({
  attempt: a,
  latest,
  closed,
  halted,
  openThread,
}: {
  attempt: Attempt;
  latest: boolean;
  closed: boolean;
  halted: boolean;
  openThread: OpenThread;
}) {
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <code className="min-w-0 wrap-anywhere">{a.key}</code>
        <Badge variant={latest ? stateVariant(a.state) : "outline"}>
          {closed && isTeamAttemptActive(a.state) ? (
            <T>Outcome unavailable</T>
          ) : (
            <TaskState state={a.state} />
          )}
        </Badge>
      </div>
      <Fields>
        {/* The card already shows the latest attempt's settings, branch and thread. */}
        {!latest && (
          <>
            <Field label={<T>Requested</T>}>
              {a.target.providerInstanceId} / {settingsText(a.target.model, a.target.options)}
            </Field>
            <ActualSettings attempt={a} />
            {a.commit && (
              <Field label={<T>Commit</T>}>
                <code>{a.commit.slice(0, 12)}</code>
              </Field>
            )}
            {a.branch && (
              <Field label={<T>Branch</T>}>
                <code>{a.branch}</code>
              </Field>
            )}
          </>
        )}
        {a.why !== undefined && (
          <Field label={<T>Reason</T>}>
            <Prose text={a.why} />
          </Field>
        )}
        {a.result && (
          <Field label={<T>Result</T>}>
            <Prose text={a.result} />
          </Field>
        )}
      </Fields>
      <RunStatus attempt={a} halted={latest && halted} closed={closed} />
      {!latest && <WorkerThread showIdentity attempt={a} openThread={openThread} />}
    </li>
  );
}

function RemoteIdentity({ worker }: { worker: NonNullable<Attempt["remoteChild"]> }) {
  return (
    <T>
      Remote worker <Var>{<code>{worker.threadId}</code>}</Var> on{" "}
      <Var>{<code>{worker.environmentId}</code>}</Var>
    </T>
  );
}

function WorkerThread({
  attempt: { childThreadId, remoteChild },
  showIdentity = false,
  openThread,
}: {
  attempt: Attempt;
  showIdentity?: boolean;
  openThread: OpenThread;
}) {
  if (childThreadId)
    return (
      <Button size="sm" variant="outline" onClick={() => openThread(childThreadId)}>
        <T>Open worker</T>
        <ArrowUpRightIcon />
      </Button>
    );
  if (!remoteChild) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground wrap-anywhere">
      <Button
        size="sm"
        variant="outline"
        onClick={() => openThread(remoteChild.threadId, remoteChild.environmentId)}
      >
        <GlobeIcon />
        <T>Open worker</T>
        <ArrowUpRightIcon />
      </Button>
      {showIdentity && (
        <span className="min-w-0">
          <RemoteIdentity worker={remoteChild} />
        </span>
      )}
    </div>
  );
}

function EvidenceList({
  items,
  active,
  resolved,
}: {
  items: readonly Evidence[];
  active: ReadonlySet<Evidence>;
  resolved: ReadonlySet<string>;
}) {
  return (
    <ul className="space-y-2 text-xs">
      {items.map((e) => {
        const current = active.has(e);
        const withdrawn = e.reject === true && resolved.has(e.key);
        const negative = e.reject || e.pass === false;
        return (
          <li key={e.key} className="space-y-1">
            <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <Badge
                variant={
                  !current || withdrawn
                    ? "outline"
                    : negative
                      ? "error"
                      : e.pass
                        ? "success"
                        : "secondary"
                }
              >
                {withdrawn ? (
                  <T>Rejection withdrawn</T>
                ) : e.reject ? (
                  <T>Rejected</T>
                ) : e.pass === undefined ? (
                  <T>Reviewed</T>
                ) : e.pass ? (
                  <T>Passed</T>
                ) : (
                  <T>Failed</T>
                )}
              </Badge>
              {!current && !withdrawn && (
                <Badge variant="warning">
                  <T>Stale</T>
                </Badge>
              )}
              <code>{e.commit.slice(0, 12)}</code>
              {e.reviewer && (
                <span className="min-w-0 wrap-anywhere">
                  <T>
                    Reviewer: <Var>{<code>{e.reviewer}</code>}</Var>
                  </T>
                </span>
              )}
            </div>
            <Prose text={e.proof} />
            <Findings item={e} />
          </li>
        );
      })}
    </ul>
  );
}

function Findings({ item }: { item: Evidence }) {
  if (!item.findings?.length) return null;
  return (
    <ul className="list-disc ps-4">
      {item.findings.map((finding) => (
        <li key={JSON.stringify(finding)}>
          <Prose text={typeof finding === "string" ? finding : JSON.stringify(finding)} />
        </li>
      ))}
    </ul>
  );
}

type Outcome = ReturnType<typeof teamTaskOutcome>;

function RecordedOutcome({
  outcome: { increment, retirement },
  closed,
}: {
  outcome: Outcome;
  closed: boolean;
}) {
  if (!increment && !retirement) return null;
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {increment && (
        <span className="flex items-center gap-1.5">
          <T>Delivery</T>
          <Badge variant="outline">
            {increment.status === "merged" ? (
              <T>Merged</T>
            ) : increment.status === "published" ? (
              <T>Published</T>
            ) : increment.status === "integrated" ? (
              <T>Integrated locally</T>
            ) : increment.status === "pr-open" ? (
              <T>PR opened</T>
            ) : increment.status === "intent" ? (
              <T>PR unconfirmed</T>
            ) : increment.status === "blocked" ? (
              <T>Blocked</T>
            ) : !closed && increment.status === "ready" ? (
              <T>Ready</T>
            ) : !closed && increment.status === "recheck" ? (
              <T>Recheck required</T>
            ) : (
              <T>Unknown</T>
            )}
          </Badge>
        </span>
      )}
      {retirement && (
        <span className="flex items-center gap-1.5">
          <T>Cleanup</T>
          <Badge variant="outline">
            {retirement.status === "removed" ? (
              <T>Worktree removed</T>
            ) : retirement.status === "retained" ? (
              <T>Worktree retained</T>
            ) : retirement.status === "authorized" ? (
              <T>Approved</T>
            ) : retirement.status === "ready" && !closed ? (
              <T>Ready</T>
            ) : closed ? (
              <T>Unconfirmed</T>
            ) : (
              <T>Pending</T>
            )}
          </Badge>
        </span>
      )}
    </div>
  );
}

function DeliveryStatus({ outcome: { integrated, published } }: { outcome: Outcome }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <T>Integration</T>
        <Confirmation value={integrated} />
      </span>
      <span className="flex items-center gap-1.5">
        <T>Publication</T>
        <Confirmation value={published} />
      </span>
      <span className="flex items-center gap-1.5">
        <T>Installation</T>
        {/* A Git snapshot never covers installed builds. */}
        <Confirmation value={null} />
      </span>
    </div>
  );
}

function Confirmation({ value }: { value: boolean | null }) {
  if (value !== true)
    return (
      <Badge variant="outline">
        <T>Unknown</T>
      </Badge>
    );
  return (
    <Badge variant="success">
      <T>Confirmed</T>
    </Badge>
  );
}

function DeliveryDetails({ snapshot: s }: { snapshot: Snapshot }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  return (
    <Fields>
      <Field label={<T>Captured</T>}>
        {formatDateTimeTimestamp(s.capturedAt, timestampFormat)}
      </Field>
      {s.worker && (
        <Field label={<T>Worker</T>}>
          <CheckoutState checkout={s.worker} />
        </Field>
      )}
      <Field label={<T>Integration</T>}>
        <CheckoutState checkout={s.integration} />
      </Field>
      {s.destination && (
        <Field label={<T>Destination</T>}>
          <code>
            {s.destination.repo} {s.destination.branch}
          </code>
        </Field>
      )}
    </Fields>
  );
}

function CheckoutState({ checkout: c }: { checkout: Checkout }) {
  return (
    <>
      <code className="block">{c.repo}</code>
      <code className="block">
        {c.branch ?? "HEAD"} {c.commit.slice(0, 12)}
        {c.head !== c.commit && ` (HEAD ${c.head.slice(0, 12)})`}
      </code>
      <span className="text-muted-foreground">
        {c.clean === null ? (
          <T>Working tree state unknown</T>
        ) : c.clean ? (
          <T>No uncommitted changes</T>
        ) : (
          <T>Uncommitted changes</T>
        )}
        {" · "}
        {c.filesChanged === null ? (
          <T>File count unknown</T>
        ) : (
          <T>
            <Plural
              n={c.filesChanged}
              one={
                <>
                  <Var>{c.filesChanged}</Var> file in commit
                </>
              }
            >
              <Var>{c.filesChanged}</Var> files in commit
            </Plural>
          </T>
        )}
      </span>
    </>
  );
}

function Limit({ value }: { value: TeamBoard["limit"] }) {
  return value === "unlimited" ? <T>Adaptive</T> : <span className="tabular-nums">{value}</span>;
}

function CorrectionPolicy({ board }: { board: TeamBoard }) {
  return (
    <div className="space-y-1 text-xs leading-relaxed text-muted-foreground">
      <div className="flex flex-wrap gap-x-3 font-medium">
        <span>
          <T>Correction limit</T> · <Limit value={correctionLimit(board)} />
        </span>
        {board.teamLimit !== null && (
          <span>
            <T>Project</T> <Limit value={board.limit} /> · <T>Team override</T>{" "}
            <Limit value={board.teamLimit} />
          </span>
        )}
      </div>
      {(correctionLimit(board) === "unlimited" ||
        board.tasks.some((t) => correctionLimit(board, t.allowance) === "unlimited")) && (
        <p>
          <T>
            Adaptive corrections have no fixed count. Weigh impact, recovery, benefit and the next
            approach. Recheck each change independently within approved scope. Stop when resolved or
            no credible improvement remains. Holds and owner limits apply.
          </T>
        </p>
      )}
    </div>
  );
}

function ReviewTarget({
  assignment,
  attempt,
}: {
  assignment: Assignment;
  attempt?: Attempt | undefined;
}) {
  const target = attempt?.target ?? assignment.target;
  return (
    <bdi>
      {target.providerInstanceId} / {attempt?.executedModel ?? target.model} ·{" "}
      {attempt?.host ?? assignment.host}
    </bdi>
  );
}

function ReviewWorkflow({
  assignment,
  assignments,
}: {
  assignment: Assignment;
  assignments: readonly Assignment[];
}) {
  if (assignment.role !== "implementation") return null;
  const reviews = reviewAssignments(assignment, assignments);
  return (
    <>
      <Field label={<T context="noun, code review assignment role">Review</T>}>
        {assignment.reviewWorkflow === "pull-request" ? (
          <T>Pull requests</T>
        ) : assignment.reviewWorkflow === "project" ? (
          <T>Project</T>
        ) : (
          "TeamLead"
        )}
      </Field>
      {!reviews.length && (
        <Field label={<T>Reviewer</T>}>
          {assignment.reviewWorkflow === "pull-request" ? (
            <T>PR reviewers</T>
          ) : assignment.reviewWorkflow === "project" ? (
            <T>Follow project rules</T>
          ) : (
            <span className="text-warning-foreground">
              <T>No reviewer assigned</T>
            </span>
          )}
        </Field>
      )}
      {reviews.map(({ review, evaluators }) => (
        <Fragment key={review.id}>
          <Field label={<T>Reviewer</T>}>
            <ReviewTarget assignment={review} />
          </Field>
          <Field label={<T>Independent evaluator</T>}>
            {evaluators.length === 1 && evaluators[0] ? (
              <ReviewTarget assignment={evaluators[0]} />
            ) : (
              <span className="text-warning-foreground">
                <T>Evaluation unavailable</T>
              </span>
            )}
          </Field>
        </Fragment>
      ))}
    </>
  );
}

function Evaluation({
  review,
  evaluation,
}: {
  review: Task;
  evaluation: TaskSummary["evaluation"];
}) {
  const gt = useGT();
  if (!evaluation || !review.assignment) return null;
  const { status, decisions, evaluator } = evaluation;
  const labels = {
    "fix-now": gt`Fix now`,
    investigate: gt`Investigate`,
    defer: gt`Defer`,
    dismiss: gt`Dismiss`,
  };
  return (
    <div className="space-y-2 rounded-lg bg-muted/45 p-3 text-xs wrap-anywhere">
      <div className={cn("font-medium", status !== "complete" && "text-warning-foreground")}>
        {status === "complete" ? (
          <T>Evaluation complete</T>
        ) : status === "pending" ? (
          <T>Evaluation pending</T>
        ) : (
          <T>Evaluation unavailable</T>
        )}
      </div>
      <Fields>
        <Field label={<T>Reviewer</T>}>
          <ReviewTarget assignment={review.assignment} attempt={review.attempts.at(-1)} />
        </Field>
        {evaluator?.assignment && (
          <Field label={<T>Independent evaluator</T>}>
            <ReviewTarget assignment={evaluator.assignment} attempt={evaluator.attempts.at(-1)} />
          </Field>
        )}
        {review.commit && (
          <Field label={<T>Commit</T>}>
            <code>{review.commit.slice(0, 12)}</code>
          </Field>
        )}
      </Fields>
      {decisions.length > 0 && (
        <ul className="space-y-1 border-t pt-2">
          {decisions.map((item) => (
            <li key={item.id}>
              <code>{item.id}</code> · <strong>{labels[item.decision]}</strong> ·{" "}
              <bdi>{item.reason}</bdi>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Purpose({ assignment: a }: { assignment: Assignment }) {
  return (
    <>
      <Field label={<T>Scope</T>}>
        <Prose text={a.scope} />
      </Field>
      <Field label={<T>Reason</T>}>
        <Prose text={a.why} />
      </Field>
    </>
  );
}

function Placement({ assignment: a }: { assignment: Assignment }) {
  return (
    <>
      {a.writePaths && (
        <Field label={<T>Write paths</T>}>
          <code dir="ltr" className="block whitespace-pre-wrap">
            {a.writePaths.join("\n") || <T>None</T>}
          </code>
        </Field>
      )}
      <Field label={<T>Checks</T>}>
        <Prose text={a.checks} />
      </Field>
      <Field label={<T>Host</T>}>
        <code>{a.host}</code>
      </Field>
      <Field label={<T>Repository</T>}>
        <code>{a.repository}</code>
      </Field>
      <Field label={<T>Branch</T>}>
        <code>{a.branch}</code>
      </Field>
      <Field label={<T>Base</T>}>
        <code>{a.base}</code>
      </Field>
    </>
  );
}

function TaskRole({ role }: { role: Assignment["role"] }) {
  if (role === "evaluation") return <T>Evaluation</T>;
  return role === "review" ? (
    <T context="noun, code review assignment role">Review</T>
  ) : (
    <T>Implementation</T>
  );
}

function TaskHeading({
  title,
  role,
  children,
}: {
  title: string;
  role: Assignment["role"];
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-[1_1_9rem] wrap-anywhere">
        <strong className="block font-medium" dir={textDirection(title)}>
          {title}
        </strong>
        <span className="text-xs text-muted-foreground">
          <TaskRole role={role} />
        </span>
      </div>
      <div className="flex flex-wrap gap-1">{children}</div>
    </div>
  );
}

function Section({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2 border-t pt-3">
      <h5 className="text-xs font-medium">{title}</h5>
      {children}
    </section>
  );
}

function Fields({ children }: { children: ReactNode }) {
  return (
    <dl className="grid min-w-0 grid-cols-[fit-content(38%)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs leading-relaxed wrap-anywhere empty:hidden">
      {children}
    </dl>
  );
}

function Field({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="wrap-anywhere">{children}</dd>
    </>
  );
}

function Prose({ text }: { text: string | readonly string[] }) {
  const value = typeof text === "string" ? text : text.join("\n");
  return (
    <p className="whitespace-pre-line wrap-anywhere" dir={textDirection(value)}>
      {value}
    </p>
  );
}
