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
import { ArrowUpRightIcon } from "lucide-react";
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
const needsAttention = (t: Task) =>
  Boolean(t.question || t.hold) || isStale(t) || ATTENTION.includes(t.state);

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
  return (
    <div className="space-y-3">
      {board.proposal && (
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
      )}
      {board.tasks.length > 0 && <Progress tasks={board.tasks} />}
      {board.tasks.map((t) => (
        <TaskCard
          key={t.id}
          task={t}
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
  );
}

function Progress({ tasks }: { tasks: readonly Task[] }) {
  const accepted = tasks.filter((t) => t.state === "accepted" && !isStale(t)).length;
  const active = tasks.filter((t) => isTeamAttemptActive(t.attempts.at(-1)?.state ?? "")).length;
  const attention = tasks.filter(needsAttention).length;
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>
          <T>
            Accepted: <Var>{accepted}</Var> of <Var>{tasks.length}</Var>
          </T>
        </span>
        <span>
          <T>
            Active: <Var>{active}</Var>
          </T>
        </span>
        {attention > 0 && (
          <span className="font-medium text-warning-foreground">
            <T>
              Needs attention: <Var>{attention}</Var>
            </T>
          </span>
        )}
      </div>
      <div aria-hidden className="h-1 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-success"
          style={{ width: `${(accepted / tasks.length) * 100}%` }}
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
      className={cn("space-y-3 rounded-lg border p-3", pending && "border-warning/40")}
    >
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="font-medium">
          <T>Team proposal</T>
        </h4>
        <code className="min-w-0 flex-1 text-xs text-muted-foreground wrap-anywhere">{p.key}</code>
        <Badge variant={pending ? "warning" : p.status === "approved" ? "success" : "secondary"}>
          {pending ? <T>Pending</T> : p.status === "approved" ? <T>Approved</T> : <T>Rejected</T>}
        </Badge>
      </div>
      {p.reason && <Prose text={p.reason} />}
      <details open={pending}>
        <summary className="cursor-pointer text-xs">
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
        <ul className="divide-y">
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
    <li className="space-y-2 py-3 last:pb-0">
      <TaskHeading title={a.title} id={a.id} role={a.role}>
        {started && <Badge variant={stateVariant(started)}>{started}</Badge>}
      </TaskHeading>
      <Fields>
        <Field label={<T>Requested</T>}>
          {a.target.providerInstanceId} / {settingsText(a.target.model, a.target.options)}
        </Field>
        <ProviderStatus catalog={catalog} host={a.host} target={a.target} />
        {a.deps.length > 0 && <Field label={<T>Depends on</T>}>{a.deps.join(", ")}</Field>}
        {!compact && <Purpose assignment={a} />}
      </Fields>
      <details>
        <summary className="cursor-pointer text-xs">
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
  const status =
    host === catalog.environment
      ? teamProviderStatus(catalog.providers, target, driver)
      : "unavailable";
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
  task: t,
  halted,
  catalog,
  tasks,
  compact,
  locked,
  openThread,
  send,
}: {
  task: Task;
  halted: boolean;
  catalog: Catalog;
  tasks: readonly Task[];
  compact: boolean;
  locked: boolean;
  openThread: OpenThread;
  send: Send;
}) {
  const a = t.attempts.at(-1);
  const stale = isStale(t);
  const isCurrent = (e: Evidence) =>
    !stale &&
    a?.commit === t.commit &&
    e.commit === t.commit &&
    ((e.attempt === a?.key && (a.resultRev == null || (e.rev != null && e.rev > a.resultRev))) ||
      (e.reject === true && !t.resolved?.includes(e.key)));
  const evidence = [...t.checks, ...t.reviews];
  const failedCheck = t.checks.findLast(isCurrent);
  // A later passing check replaces a failed one. A rejection stands until its reviewer withdraws it.
  const blockers = [
    ...(failedCheck?.pass === false ? [failedCheck] : []),
    ...t.reviews.filter((r) => isCurrent(r) && r.reject && !t.resolved?.includes(r.key)),
  ];
  const snapshot = currentDelivery(t);
  const target = a?.target ?? t.assignment?.target;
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
      className={cn("space-y-2 rounded-lg border p-3", needsAttention(t) && "border-warning/40")}
    >
      <TaskHeading title={t.title} id={t.id} role={t.assignment?.role}>
        {stale && t.state !== "stale" && (
          <Badge variant="warning">
            <T>Stale</T>
          </Badge>
        )}
        <Badge variant={stateVariant(t.state)}>{t.state}</Badge>
      </TaskHeading>
      {t.question && (
        <div className="font-medium text-warning-foreground">
          <Prose text={t.question} />
        </div>
      )}
      {t.hold && (
        <p className="text-destructive-foreground">
          <T>Gemini assessment required</T>
        </p>
      )}
      <Fields>
        {target && (
          <Field label={<T>Requested</T>}>
            {target.providerInstanceId} / {settingsText(target.model, target.options)}
          </Field>
        )}
        {target && (
          <ProviderStatus
            catalog={catalog}
            target={target}
            host={a?.host ?? a?.remoteChild?.environmentId ?? t.assignment?.host}
            driver={a?.driverKind}
          />
        )}
        {a && <ActualSettings attempt={a} onlyDifferent={compact} />}
        {!compact && facts}
      </Fields>
      {a && <RunStatus attempt={a} halted={halted} compact={compact} />}
      {!compact && blockers.length > 0 && (
        <EvidenceList task={t} items={blockers} isCurrent={isCurrent} />
      )}
      {!compact && snapshot && <DeliveryStatus snapshot={snapshot} />}
      {a && (
        <div className="flex flex-wrap items-center gap-2">
          <WorkerThread attempt={a} openThread={openThread} />
          {RETRYABLE.includes(t.state) && (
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
              <T>Retry</T>
            </Button>
          )}
        </div>
      )}
      {(a || t.assignment) && (
        <details>
          <summary className="cursor-pointer text-xs">
            <T>Details</T>
          </summary>
          <div className="space-y-3 pt-2">
            <Fields>
              {compact && facts}
              {t.assignment && (
                <>
                  <Purpose assignment={t.assignment} />
                  <Placement assignment={t.assignment} />
                </>
              )}
            </Fields>
            {evidence.length > 0 && (
              <Section title={<T>Evidence</T>}>
                <EvidenceList task={t} items={evidence} isCurrent={isCurrent} />
              </Section>
            )}
            {snapshot && (
              <Section title={<T>Delivery</T>}>
                {compact && <DeliveryStatus snapshot={snapshot} />}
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
                      openThread={openThread}
                    />
                  ))}
                </ol>
              </Section>
            )}
          </div>
        </details>
      )}
    </article>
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
  openThread,
}: {
  attempt: Attempt;
  latest: boolean;
  openThread: OpenThread;
}) {
  return (
    <li className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <code className="min-w-0 wrap-anywhere">{a.key}</code>
        <Badge variant={latest ? stateVariant(a.state) : "outline"}>{a.state}</Badge>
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
      {!latest && <RunStatus attempt={a} halted={false} />}
      {!latest && <WorkerThread attempt={a} openThread={openThread} />}
    </li>
  );
}

function WorkerThread({
  attempt: { childThreadId, remoteChild },
  openThread,
}: {
  attempt: Attempt;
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
        <T>Open worker</T>
        <ArrowUpRightIcon />
      </Button>
      <span className="min-w-0">
        <T>
          Remote worker <Var>{<code>{remoteChild.threadId}</code>}</Var> on{" "}
          <Var>{<code>{remoteChild.environmentId}</code>}</Var>
        </T>
      </span>
    </div>
  );
}

function EvidenceList({
  task: t,
  items,
  isCurrent,
}: {
  task: Task;
  items: readonly Evidence[];
  isCurrent: (e: Evidence) => boolean;
}) {
  return (
    <ul className="space-y-2 text-xs">
      {items.map((e) => {
        const current = isCurrent(e);
        const withdrawn = e.reject === true && t.resolved?.includes(e.key) === true;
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
              {!current && (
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
            {e.findings?.length ? (
              <ul className="list-disc ps-4">
                {e.findings.map((item) => (
                  <li key={JSON.stringify(item)}>
                    <Prose text={typeof item === "string" ? item : JSON.stringify(item)} />
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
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

function TaskHeading({
  title,
  id,
  role,
  children,
}: {
  title: string;
  id: string;
  role: string | undefined;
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
          {role && " · " + role}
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
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs empty:hidden">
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
