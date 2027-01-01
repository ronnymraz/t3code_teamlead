import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
} from "@t3tools/client-runtime/environment";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  leadMessage,
  readRun,
  readRunIndex,
  selectRun,
  type TeamChange,
  type TeamDecision,
  type TeamRun,
} from "@t3tools/client-runtime/teamlead";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  NetworkIcon,
} from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { teamLeadDraft } from "~/lib/teamLeadDraft";
import { newMessageId } from "~/lib/utils";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShell } from "~/state/entities";
import { useEnvironmentConnectedWithConfig } from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { RelativeTime } from "./RelativeTime";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Select, SelectTrigger, SelectPopup, SelectItem } from "./ui/select";
import { useSidebarMobile } from "./ui/sidebar";

const keyOf = (p: EnvironmentProject) => scopedProjectKey(scopeProjectRef(p.environmentId, p.id));

export function TeamLeadDialog({
  initial,
  projects,
  close,
}: {
  initial: ScopedProjectRef | null | undefined;
  projects: readonly EnvironmentProject[];
  close: () => void;
}) {
  const gt = useGT();
  const [selected, select] = useState(initial ? scopedProjectKey(initial) : null);
  const project = projects.find((p) => keyOf(p) === selected);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2 pe-5">
              <NetworkIcon className="size-5 shrink-0" />
              TeamLead
              {project && (
                <Button size="sm" variant="ghost" onClick={() => select(null)}>
                  <span className="max-w-[min(20rem,30vw)] truncate" dir="auto">
                    {project.title}
                  </span>
                  <ChevronDownIcon />
                </Button>
              )}
            </span>
          </DialogTitle>
        </DialogHeader>
        {project ? (
          <ProjectPanel
            key={JSON.stringify([selected, project.workspaceRoot])}
            project={project}
            close={close}
          />
        ) : (
          <DialogPanel>
            <h3 className="text-sm font-medium">{gt`Choose a project`}</h3>
            {projects
              .filter((p) => !p.isScratch)
              .map((p) => (
                <button
                  key={keyOf(p)}
                  type="button"
                  onClick={() => select(keyOf(p))}
                  className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-lg border p-3 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium" dir="auto">
                      {p.title}
                    </span>
                    <span
                      className="mt-0.5 block truncate font-mono text-xs text-muted-foreground"
                      dir="ltr"
                    >
                      {p.workspaceRoot}
                    </span>
                  </span>
                  <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                </button>
              ))}
          </DialogPanel>
        )}
      </DialogPopup>
    </Dialog>
  );
}

async function readProjectFile(p: EnvironmentProject, id: string) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId: p.environmentId,
      input: {
        cwd: p.workspaceRoot,
        relativePath: `.teamlead/runs/${id}.json`,
        allowMissing: true,
      },
    }),
    {
      label: "Read TeamLead run",
      reportFailure: false,
      refresh: true,
      signal: AbortSignal.timeout(15000),
    },
  );
  if (result._tag === "Failure" || result.value.readOnly) throw Error("read");
  if (result.value.truncated) throw Error("large");
  if (result.value.exists === false) {
    if (id === "index") return "[]";
    throw Error("missing");
  }
  return result.value.contents;
}

// The dialog can close while the lead is still processing a decision. Keep only the file revision.
type Delivery = { revision: string; state: "sending" | TeamDecision | "message" };
const deliveryAtom = Atom.family((_runKey: string) =>
  Atom.make<Delivery | null>(null).pipe(Atom.keepAlive),
);

type Snapshot = { run: TeamRun; contents: string; revision: string };
async function loadRun(p: EnvironmentProject, id: string, previous?: Snapshot) {
  const contents = await readProjectFile(p, id);
  if (previous?.run.id === id && contents === previous.contents) return previous;
  const run = readRun(contents, id);
  if (!run) throw Error("version");
  return { run, contents, revision: fileContentRevision(contents) };
}

function ProjectPanel({ project: p, close }: { project: EnvironmentProject; close: () => void }) {
  const gt = useGT();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const launch = useNewThreadHandler();
  const connected = useEnvironmentConnectedWithConfig(p.environmentId);
  const canRead = useEnvironmentScope(p.environmentId, AuthFilesystemReadScope);
  const operate = useEnvironmentScope(p.environmentId, AuthOrchestrationOperateScope);
  const turn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const [index, setIndex] = useState<{ contents: string; runs: ReturnType<typeof readRunIndex> }>();
  const [selection, select] = useState<string>();
  const [snapshot, show] = useState<Snapshot>();
  const [failure, fail] = useState("");
  const [notice, report] = useState("");
  const registry = useContext(RegistryContext);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const run = snapshot?.run;
  const delivery = deliveryAtom(JSON.stringify([p.environmentId, p.id, p.workspaceRoot, run?.id]));
  const receipt = useAtomValue(delivery);
  const state = receipt?.revision === snapshot?.revision ? receipt?.state : undefined;
  const feedback = notice || (state && state !== "sending" && gt`Sent to the lead.`);
  const lead = useQuietThreadShell(run?.lead ? scopeThreadRef(p.environmentId, run.lead) : null);
  const unavailable =
    !lead ||
    !!lead.archivedAt ||
    lead.projectId !== p.id ||
    lead.id !== run?.lead ||
    lead.environmentId !== p.environmentId;
  const problem = !connected
    ? gt`Disconnected`
    : !canRead
      ? gt`Project read access required`
      : failure;
  const disabled = !!problem || unavailable || busy || !operate || state === "sending";
  function landingText({ land, target }: TeamRun["places"][number]) {
    switch (land) {
      case "pr":
        return gt`Opens a pull request into ${{ target }} and merges it once everything passes.`;
      case "ask":
        return gt`Opens a pull request into ${{ target }} and waits for your OK to merge.`;
      case "push":
        return gt`Pushes to ${{ target }} once everything passes.`;
      case "local":
        return gt`Merges into the local branch ${{ target }}. Nothing is pushed.`;
      default:
        return [land, target].filter(Boolean).join(" · ");
    }
  }
  const headings = {
    owner: gt`Needs you`,
    working: gt`In progress`,
    planned: gt`Not started`,
    done: gt`Done`,
  };
  function readFailure(error: unknown) {
    if (error instanceof SyntaxError) return gt`The TeamLead file is damaged.`;
    switch (error instanceof Error && error.message) {
      case "version":
        return gt`Update the dashboard to read this run.`;
      case "large":
        return gt`The TeamLead file is too large to show.`;
      case "missing":
        return gt`The run file is missing.`;
      default:
        return gt`Could not read the TeamLead file.`;
    }
  }

  const refresh = useStableCallback(async (current: () => boolean, selectedId?: string) => {
    try {
      const contents = await readProjectFile(p, "index");
      if (!current()) return;
      const runs = index?.contents === contents ? index.runs : readRunIndex(contents);
      if (!runs.length && snapshot) {
        fail(gt`The run file is missing.`);
        return snapshot.run.phase;
      }
      if (index?.contents !== contents) setIndex({ contents, runs });
      const selected = selectRun(runs, selectedId ?? run?.id);
      const next = selected ? await loadRun(p, selected.id, snapshot) : undefined;
      if (!current()) return;
      if (next !== snapshot) {
        show(next);
        if (next?.run.id !== run?.id || next?.run.lead !== run?.lead) setDraft("");
        report("");
      }
      fail("");
      return next?.run.phase;
    } catch (error) {
      if (current()) fail(readFailure(error));
      return run?.phase;
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The CLI writes run files independently of the app.
  useEffect(() => {
    if (!connected || !canRead || busy) return;
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    async function poll() {
      clearTimeout(timer);
      const token = ++generation;
      if (document.hidden) return;
      const current = () => generation === token;
      const phase = await refresh(current, selection);
      if (current())
        timer = setTimeout(() => void poll(), phase && phase !== "done" ? 4000 : 12000);
    }
    void poll();
    document.addEventListener("visibilitychange", poll);
    return () => {
      generation++;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [connected, canRead, busy, selection, refresh]);

  const access = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Invalidate a pending verification on close or access loss.
  useLayoutEffect(() => {
    if (!connected || !canRead || !operate || unavailable || !run?.lead) return;
    return () => {
      access.current++;
    };
  }, [connected, canRead, operate, unavailable, run?.lead]);
  const currentLead = useStableCallback(() => lead);
  async function send(action: TeamDecision | "message") {
    if (!snapshot || !run || disabled) return;
    const token = access.current;
    setBusy(true);
    report("");
    const next = await loadRun(p, run.id, snapshot).catch((error) => {
      fail(readFailure(error));
      return null;
    });
    const target = currentLead();
    if (
      !next ||
      token !== access.current ||
      !target ||
      !readEnvironmentScope(p.environmentId, AuthFilesystemReadScope)
    ) {
      setBusy(false);
      return;
    }
    if (next !== snapshot) show(next);
    if (
      next.run.lead !== run.lead ||
      next.run.goal !== run.goal ||
      (action !== "message" && next.run.phase !== run.phase) ||
      (action === "approve" && (!next.run.needsApproval || next.run.updatedAt !== run.updatedAt))
    ) {
      report(gt`The plan changed. Review it again.`);
      setBusy(false);
      return;
    }
    const text = action === "message" ? draft : leadMessage(run.goal, action);
    if (text) {
      const prior = registry.get(delivery);
      const previous = prior?.revision === next.revision ? prior : null;
      if (
        previous?.state === "sending" ||
        (action !== "message" && (previous?.state === action || previous?.state === "stop"))
      ) {
        setBusy(false);
        return;
      }
      const pending = { revision: next.revision, state: "sending" } as const;
      registry.set(delivery, pending);
      const result = await turn({
        environmentId: p.environmentId,
        input: {
          threadId: target.id,
          message: { messageId: newMessageId(), role: "user", text, attachments: [] },
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          dispatchMode: target.runtime?.status === "running" ? "steer" : "queue",
        },
      }).catch(() => null);
      const success = result?._tag === "Success";
      if (registry.get(delivery) === pending) {
        const sent = action === "message" ? (previous?.state ?? "message") : action;
        registry.set(delivery, success ? { revision: next.revision, state: sent } : previous);
      }
      if (!success) report(gt`Could not send the message.`);
      else if (action === "message") setDraft("");
    }
    setBusy(false);
  }

  function leave() {
    if (isMobile) setOpenMobile(false);
    close();
  }
  function open(id: ThreadId) {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(p.environmentId, id)),
    });
    leave();
  }
  async function start() {
    setBusy(true);
    const draft = await launch(scopeProjectRef(p.environmentId, p.id), teamLeadDraft).catch(
      () => null,
    );
    if (draft) leave();
    else report(gt`Could not open draft`);
    setBusy(false);
  }

  return (
    <>
      <DialogPanel scrollFade={false}>
        <div className="space-y-3 text-sm wrap-anywhere">
          {index && index.runs.length > 1 && (
            <Select
              value={selectRun(index.runs, selection ?? run?.id)?.id}
              disabled={busy}
              onValueChange={(id) => {
                if (!id || id === run?.id) return;
                select(id);
                show(undefined);
                fail("");
                report("");
                setDraft("");
              }}
            >
              <SelectTrigger className="-ms-3" variant="ghost">{gt`Switch run`}</SelectTrigger>
              <SelectPopup>
                {index.runs.map((r) => (
                  <SelectItem key={r.id} value={r.id}>
                    <span className="block max-w-[min(32rem,75vw)] wrap-anywhere">
                      <bdi>{r.goal}</bdi> · {r.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
          {problem ? (
            <p role="alert" className="text-warning-foreground">
              {problem} {run && gt`This view is out of date.`}
            </p>
          ) : (
            !run &&
            (index?.runs.length === 0 ? (
              <div className="space-y-3">
                <p>{gt`No TeamLead runs in this project yet.`}</p>
                <Button disabled={busy} onClick={start}>{gt`New TeamLead`}</Button>
              </div>
            ) : (
              <p role="status">{gt`Loading…`}</p>
            ))
          )}
          {run && (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 basis-72">
                  <h3 className="text-base font-semibold" dir={textDirection(run.goal)}>
                    {run.goal}
                  </h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {run.label} · {gt`${{ landed: run.landed }} of ${{ total: run.total }} landed`}
                    {run.updatedAt && (
                      <>
                        {" "}
                        · <RelativeTime timestamp={run.updatedAt} />
                      </>
                    )}
                  </p>
                  {run.stopped && <p dir="auto">{run.stopped}</p>}
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={unavailable}
                    onClick={() => run.lead && open(run.lead)}
                  >
                    {gt`Open lead`}
                    <ArrowUpRightIcon />
                  </Button>
                  {run.phase === "active" && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={disabled || state === "stop"}
                      onClick={() => void send("stop")}
                    >
                      {gt`Stop`}
                    </Button>
                  )}
                  {run.needsApproval && (
                    <Button
                      size="sm"
                      disabled={disabled || state === "approve" || state === "stop"}
                      onClick={() => void send("approve")}
                    >
                      {gt`Approve plan`}
                    </Button>
                  )}
                  {run.phase === "stopped" && (
                    <Button
                      size="sm"
                      disabled={disabled || state === "continue"}
                      onClick={() => void send("continue")}
                    >
                      {gt`Continue`}
                    </Button>
                  )}
                </div>
              </div>
              {run.needsApproval && run.places.length > 0 && (
                <div className="space-y-1">
                  {run.places.map((place) => (
                    <p key={place.path}>
                      {run.places.length > 1 && (
                        <>
                          <strong>
                            <bdi>{place.folder}</bdi>
                          </strong>{" "}
                          ·{" "}
                        </>
                      )}
                      {landingText(place)}
                    </p>
                  ))}
                </div>
              )}
              {unavailable ? (
                <p role="alert">{gt`The lead’s chat is archived or unavailable.`}</p>
              ) : (
                !operate && (
                  <p role="alert">{gt`This connection cannot change threads or projects.`}</p>
                )
              )}
            </>
          )}
          {!run && notice && <p role="status">{notice}</p>}
          {run?.groups.map((group) => (
            <section key={group.key}>
              {run.phase !== "draft" && (
                <h4 className="mb-1 text-xs font-semibold text-muted-foreground">
                  {headings[group.key]}
                </h4>
              )}
              {group.changes.map((c) => (
                <ChangeRow key={c.id} change={c} plan={run.phase === "draft"} open={open} />
              ))}
            </section>
          ))}
        </div>
      </DialogPanel>
      {run && (
        <DialogFooter>
          <div className="w-full space-y-2">
            {feedback && (
              <p className="text-sm" role="status">
                {feedback}
              </p>
            )}
            <form
              className="flex w-full items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (draft.trim()) void send("message");
              }}
            >
              <Input
                aria-label={gt`Message to the lead`}
                placeholder={gt`Message to the lead`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                readOnly={busy}
                disabled={unavailable || !operate}
              />
              <Button type="submit" disabled={disabled || !draft.trim()}>{gt`Send`}</Button>
            </form>
          </div>
        </DialogFooter>
      )}
    </>
  );
}

function ChangeRow({
  change: c,
  plan,
  open,
}: {
  change: TeamChange;
  plan: boolean;
  open: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const statuses = new Map([
    ["open", gt`Open`],
    ["fixed", gt`Fixed`],
    ["deferred", gt`Left for later`],
    ["dismissed", gt`Not a defect`],
    ["waived", gt`Accepted by you`],
  ]);
  const link = (id: ThreadId | null, label: string) =>
    id && (
      <Button size="xs" variant="link" onClick={() => open(id)}>
        {label}
        <ArrowUpRightIcon />
      </Button>
    );
  return (
    <details open={plan} className="group/row border-t py-2">
      <summary className="flex cursor-pointer list-none items-start gap-2">
        <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground group-open/row:rotate-90" />
        <span className="grid min-w-0 flex-1 grid-cols-1 items-baseline gap-x-3 sm:grid-cols-[minmax(0,1fr)_fit-content(40%)]">
          <span className="font-medium" dir={textDirection(c.title)}>
            {c.title}
          </span>
          <span
            className={`text-xs font-medium sm:text-end ${c.group === "owner" ? "text-warning-foreground" : c.state === "landed" ? "text-success-foreground" : "text-muted-foreground"}`}
          >
            {c.label}
          </span>
          <span className="text-xs text-muted-foreground sm:not-empty:py-1" dir="auto">
            {c.next}
          </span>
          <span className="flex flex-wrap items-center gap-2 text-xs sm:justify-end max-sm:has-[button]:-ms-2 sm:has-[button:last-child]:-me-2">
            {link(c.worker, gt`Worker`)}
            {c.pr && (
              <a
                className="inline-flex items-center gap-1 text-info-foreground hover:underline"
                href={c.pr}
                target="_blank"
                rel="noreferrer"
              >
                {gt`Pull request`}
                <ArrowUpRightIcon className="size-3" />
              </a>
            )}
          </span>
        </span>
      </summary>
      <div className="mt-2 ms-6 space-y-2 text-xs">
        {c.accept.length > 0 && (
          <div>
            <strong>{gt`Done when`}</strong>
            <ul className="ms-4 list-disc">
              {c.accept.map((item) => (
                <li key={item} dir="auto">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        )}
        {c.after.length > 0 && (
          <p>
            <strong>{gt`After`}</strong> {c.after.join(", ")}
          </p>
        )}
        <div className="space-y-1 text-muted-foreground">
          {(c.builder || c.leadBuilds) && (
            <p>
              {gt`Builder`} · {c.leadBuilds ? gt`Lead` : c.builder}
            </p>
          )}
          {c.reviewers.map((r) => (
            <p key={r.slot}>
              {link(r.thread, gt`Reviewer`) || gt`Reviewer`} ·{" "}
              {[r.model, r.verdict, r.summary].filter(Boolean).join(" · ")}
            </p>
          ))}
          {(c.judge || c.judgeThread) && (
            <p>
              {link(c.judgeThread, gt`Judge`) || gt`Judge`} · {c.judge}
            </p>
          )}
        </div>
        {c.findings.length > 0 && (
          <div>
            <strong>{gt`Findings`}</strong>
            <ul className="ms-4 list-disc">
              {c.findings.map((f) => (
                <li key={f.id}>
                  {[f.title, f.where, statuses.get(f.status) ?? f.status, f.decision, f.reason]
                    .filter(Boolean)
                    .join(" · ")}
                </li>
              ))}
            </ul>
          </div>
        )}
        {c.instructions && (
          <details>
            <summary className="cursor-pointer font-medium">{gt`Worker instructions`}</summary>
            <p className="mt-1 whitespace-pre-wrap" dir={textDirection(c.instructions)}>
              {c.instructions}
            </p>
          </details>
        )}
      </div>
    </details>
  );
}
