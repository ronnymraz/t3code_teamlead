import type { ServerProvider } from "@t3tools/contracts/server";
import {
  currentDelivery,
  isTeamAttemptActive,
  nativeRuns,
  teamProviderStatus,
  type TeamBoard,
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
  ListTodoIcon,
  MessageSquareWarningIcon,
  RotateCcwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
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
function taskSummary(task: Task) {
  const attempt = task.attempts.at(-1);
  const stale = isStale(task);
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
  const reviewed = reviews.some((item) => !item.reject);
  const current = new Set(reviews);
  for (const item of checks) {
    if (item.pass || item === check) current.add(item);
  }
  const decision =
    Boolean(task.question || task.hold) || check?.pass === false || objections.length > 0;
  const attention = decision || stale || ATTENTION.includes(task.state);
  const active = isTeamAttemptActive(attempt?.state ?? "");
  const accepted = !stale && task.state === "accepted";
  const group = attention
    ? "attention"
    : active
      ? "active"
      : task.state === "planned"
        ? "planned"
        : "outcomes";
  return {
    task,
    check,
    objections,
    reviewed,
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

export function TeamLeadSupervision({
  board,
  catalog,
  feedback,
  compact,
  disabled,
  openThread,
  send,
}: {
  board: TeamBoard;
  catalog: Catalog;
  feedback: Feedback;
  compact: boolean;
  disabled: boolean;
  openThread: OpenThread;
  send: Send;
}) {
  const locked = disabled || board.phase !== "open";
  const rows = board.tasks.map(taskSummary);
  const groups = [
    {
      id: "attention",
      title: <T>Needs attention</T>,
      Icon: CircleAlertIcon,
      tone: "text-warning-foreground",
    },
    { id: "active", title: <T>Active work</T>, Icon: ActivityIcon, tone: "text-info-foreground" },
    { id: "planned", title: <T>Planned</T>, Icon: ListTodoIcon, tone: "text-muted-foreground" },
    { id: "outcomes", title: <T>Outcomes</T>, Icon: CheckCheckIcon, tone: "text-muted-foreground" },
  ];
  const proposal = board.proposal && (
    <ProposalReview
      key={board.proposal.key}
      proposal={board.proposal}
      catalog={catalog}
      feedback={feedback}
      tasks={board.tasks}
      compact={compact}
      locked={locked}
      send={send}
    />
  );
  return (
    <div className={cn("empty:hidden", compact ? "space-y-3" : "space-y-5")}>
      {rows.length > 0 && <Progress rows={rows} />}
      {board.proposal?.status === "pending" && proposal}
      {groups.map(({ id, title, Icon, tone }) => {
        const items = rows.filter((row) => row.group === id);
        if (id === "attention") items.sort((a, b) => Number(b.decision) - Number(a.decision));
        if (!items.length) return null;
        return (
          <section key={id} className="space-y-2">
            <h4 className="flex items-center gap-2 text-sm font-semibold">
              <Icon aria-hidden className={cn("size-4", tone)} />
              {title}
              {id !== "active" && (
                <span className="text-xs font-medium text-muted-foreground tabular-nums">
                  {items.length}
                </span>
              )}
            </h4>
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
                  halted={board.phase === "halt"}
                  catalog={catalog}
                  tasks={board.tasks}
                  compact={compact}
                  locked={locked}
                  openThread={openThread}
                  send={send}
                />
              ))}
            </div>
          </section>
        );
      })}
      {board.proposal && board.proposal.status !== "pending" && (
        <details className="group/history">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
            <ChevronRightIcon className="size-4 text-muted-foreground group-open/history:rotate-90" />
            <T>Team proposal</T>
            {board.proposal.status === "approved" ? (
              <Badge variant="success">
                <T>Approved</T>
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

function Progress({ rows }: { rows: readonly TaskSummary[] }) {
  const gt = useGT();
  const accepted = rows.filter((row) => row.accepted).length;
  const active = rows.filter((row) => row.active).length;
  const attention = rows.filter((row) => row.group === "attention").length;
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

function ProposalReview({
  proposal: p,
  catalog,
  feedback: { changes, setChanges },
  tasks,
  compact,
  locked,
  send,
}: {
  proposal: Proposal;
  catalog: Catalog;
  feedback: Feedback;
  tasks: readonly Task[];
  compact: boolean;
  locked: boolean;
  send: Send;
}) {
  const gt = useGT();
  const pending = p.status === "pending";
  const proposed = new Set(p.tasks.map((a) => a.id));
  // Approval replaces the unstarted queue, so tasks missing from the proposal are dropped.
  const removed = pending
    ? tasks.filter((t) => t.state === "planned" && !t.attempts.length && !proposed.has(t.id))
    : [];
  function decide(decision: string, submitted?: string) {
    const digest = p.digest
      ? " Include proposalDigest " + JSON.stringify(p.digest) + " unchanged in the decision event."
      : "";
    void send(
      `Owner decision for proposal ${JSON.stringify(p.key)} only: ${decision} If that exact proposal is no longer pending, report it and do nothing.${digest}`,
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
      {pending && changes === null && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={locked}
            onClick={() =>
              decide(
                "approve it exactly as recorded and start its ready assignments within current grants.",
              )
            }
          >
            <CheckIcon />
            <T>Approve and start</T>
          </Button>
          <Button size="sm" variant="outline" disabled={locked} onClick={() => setChanges("")}>
            <T>Request changes</T>
          </Button>
          <Button
            size="sm"
            variant="destructive-outline"
            disabled={locked}
            onClick={() => decide("reject it and start nothing from it.")}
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
              onClick={() =>
                decide(
                  `this is not an approval. Start nothing from it. Record a revised proposal with a new key and wait for my decision. Requested changes: ${JSON.stringify(changes.trim())}.`,
                  changes,
                )
              }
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
  catalog,
  started,
  compact,
}: {
  assignment: Assignment;
  catalog: Catalog;
  started: string | undefined;
  compact: boolean;
}) {
  return (
    <li className="space-y-2 py-3 text-sm last:pb-0">
      <TaskHeading title={a.title} id={a.id} role={a.role}>
        {started && (
          <Badge variant={stateVariant(started)}>
            <TaskState state={started} />
          </Badge>
        )}
      </TaskHeading>
      <div className={cn("grid gap-x-6 gap-y-1.5", !compact && "md:grid-cols-2")}>
        <Fields>
          <Field label={<T>Requested</T>}>
            {a.target.providerInstanceId} / {settingsText(a.target.model, a.target.options)}
          </Field>
          <ProviderStatus catalog={catalog} host={a.host} target={a.target} />
          {a.deps.length > 0 && <Field label={<T>Depends on</T>}>{a.deps.join(", ")}</Field>}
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
  compact,
}: {
  attempt: Attempt;
  halted: boolean;
  compact?: boolean;
}) {
  const runs = nativeRuns(attempt).filter((run) => !compact || run.pending);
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
          ) : pending ? (
            <span className={cn((halted || cancellation) && "text-warning-foreground")}>
              {!taskId && attempt.state === "reserved" ? (
                <T>Reserved</T>
              ) : !taskId ? (
                <T>Task ID unknown · Recovery needed</T>
              ) : cancellation === "failed" ? (
                <T>Cancellation failed</T>
              ) : cancellation === "requested" ? (
                <T>Cancellation requested</T>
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
          {!compact && runId && <code className="min-w-0 text-muted-foreground">{runId}</code>}
        </li>
      ))}
    </ul>
  );
}

function TaskCard({
  row,
  halted,
  catalog,
  tasks,
  compact,
  locked,
  openThread,
  send,
}: {
  row: TaskSummary;
  halted: boolean;
  catalog: Catalog;
  tasks: readonly Task[];
  compact: boolean;
  locked: boolean;
  openThread: OpenThread;
  send: Send;
}) {
  const { task: t, check, objections, reviewed, current, resolved, accepted } = row;
  const a = t.attempts.at(-1);
  const stale = isStale(t);
  const evidence = [...t.checks, ...t.reviews];
  const snapshot = currentDelivery(t);
  const target = a?.target ?? t.assignment?.target;
  const status =
    target &&
    providerStatus(
      catalog,
      a?.host ?? a?.remoteChild?.environmentId ?? t.assignment?.host,
      target,
      a?.driverKind,
    );
  const retryable = !row.active && RETRYABLE.includes(t.state);
  const needsProvider = retryable || t.state === "planned" || t.state === "reserved";
  const facts = (
    <>
      {t.deps.length > 0 && (
        <Field label={<T>Depends on</T>}>
          {t.deps.map((id) => `${id} (${tasks.find((d) => d.id === id)?.state ?? "?"})`).join(", ")}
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
            {stale && (
              <Badge variant="warning">
                <T>Stale</T>
              </Badge>
            )}
            {(!stale || row.active) && (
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
              <span>
                <T>Requested</T> {target.providerInstanceId} / {target.model}
              </span>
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
      {t.question && (
        <div className="flex items-start gap-2 font-medium text-warning-foreground">
          <CircleHelpIcon className="mt-0.5 size-4 shrink-0" />
          <Prose text={t.question} />
        </div>
      )}
      {t.hold && (
        <p className="font-medium text-destructive-foreground">
          <T>Gemini assessment required</T>
        </p>
      )}
      {check?.pass === false && <Blocker item={check} />}
      {objections.map((item) => (
        <Blocker key={item.key} item={item} />
      ))}
      {a && (
        <>
          <Fields>
            <ActualSettings attempt={a} onlyDifferent />
          </Fields>
          {isTeamAttemptActive(a.state) && <RunStatus attempt={a} halted={halted} compact />}
          {!compact && !stale && a.result && (
            <p
              dir={textDirection(a.result)}
              className="line-clamp-2 text-sm leading-relaxed wrap-anywhere"
            >
              {a.result}
            </p>
          )}
        </>
      )}
      {(check?.pass || reviewed || snapshot || accepted) && (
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
            <DeliveryStatus snapshot={snapshot} />
          ) : (
            accepted && (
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
            {t.assignment && (
              <>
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
      return <T>Reserved</T>;
    case "stopping":
      return <T>Stopping</T>;
    case "waiting":
      return <T>Waiting</T>;
    case "unknown":
      return <T>Unknown</T>;
    case "blocked":
      return <T>Blocked</T>;
    case "cancelled":
      return <T>Cancelled</T>;
    case "completed":
      return <T>Completed</T>;
    case "failed":
      return <T>Failed</T>;
    case "stale":
      return <T>Stale</T>;
    default:
      return state;
  }
}

function Blocker({ item }: { item: Evidence }) {
  return (
    <div className="space-y-1 border-s-2 border-destructive/40 ps-3 text-sm">
      <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-destructive-foreground wrap-anywhere">
        {item.reject ? (
          <>
            <MessageSquareWarningIcon className="size-3.5" />
            <T>Review objection</T>
          </>
        ) : (
          <>
            <CircleXIcon className="size-3.5" />
            <T>Check failed</T>
          </>
        )}
        {item.reviewer && (
          <span className="font-normal text-muted-foreground">{item.reviewer}</span>
        )}
      </div>
      <Prose text={item.proof} />
      <Findings item={item} />
    </div>
  );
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
    (a.executedModel !== undefined && a.executedModel !== a.target.model) ||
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
  halted,
  openThread,
}: {
  attempt: Attempt;
  latest: boolean;
  halted: boolean;
  openThread: OpenThread;
}) {
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <code className="min-w-0 wrap-anywhere">{a.key}</code>
        <Badge variant={latest ? stateVariant(a.state) : "outline"}>
          <TaskState state={a.state} />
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
        <Field label={<T>Reason</T>}>
          <Prose text={a.why} />
        </Field>
        {a.result && (
          <Field label={<T>Result</T>}>
            <Prose text={a.result} />
          </Field>
        )}
      </Fields>
      <RunStatus attempt={a} halted={latest && halted} />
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

function DeliveryStatus({ snapshot: { integration, destination } }: { snapshot: Snapshot }) {
  const integrated = integration.containsWorker || null;
  // The destination is only evidence for this task once the integration commit contains its work.
  const published = integrated === true ? destination?.containsIntegration || null : null;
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
  return role === "review" ? (
    <T context="noun, code review assignment role">Review</T>
  ) : (
    <T>Implementation</T>
  );
}

function TaskHeading({
  title,
  id,
  role,
  children,
}: {
  title: string;
  id: string;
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
          <code>{id}</code>
          {" · "}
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
