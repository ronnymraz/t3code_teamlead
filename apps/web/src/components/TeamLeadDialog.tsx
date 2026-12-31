import { useAtomValue } from "@effect/atom-react";
import {
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { serverEnvironment, EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useProviderWorkspaceSnapshotRefresh } from "./chat/useProviderWorkspaceSnapshotRefresh";
import { TeamLeadReviewPreferences } from "./TeamLeadReviewPreferences";
import { ProjectWriteFileError, type SaveTeamLeadReview } from "@t3tools/contracts/project";
import { teamLeadDraft } from "~/lib/teamLeadDraft";
import { useEnvironmentConnectedWithConfig } from "~/state/environments";
import { ProviderStatus, TeamLeadSupervision, UncappedSeats } from "./TeamLeadSupervision";
import { Checkbox } from "./ui/checkbox";
import { useSidebarMobile } from "./ui/sidebar";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { Plural, T, useGT, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  FolderIcon,
  LayoutListIcon,
  ListCollapseIcon,
  NetworkIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareIcon,
  UsersIcon,
} from "lucide-react";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedProjectKey,
} from "@t3tools/client-runtime/environment";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  boardNotes,
  controlMessage,
  acceptTeamVersion,
  lastTeamConfirmation,
  readTeamDashboard,
  verifyTeamAction,
  pendingTeamRequest,
  teamControl,
  teamFeedbackKey,
  teamSessionKey,
  type TeamRequest,
  teamMarkerMatches,
  sameTeam,
  seatCount,
  type TeamDashboard,
  type TeamSession,
  type TeamVersion,
  type TeamSnapshot,
} from "@t3tools/client-runtime/teamlead";
import { textDirection } from "@t3tools/shared/textDirection";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useQuietThreadShell } from "~/state/entities";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useClientSettings } from "~/hooks/useSettings";
import { formatDateTimeTimestamp } from "~/timestampFormat";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { buildThreadRouteParams } from "~/threadRoutes";
import { newMessageId } from "~/lib/utils";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "./ui/dialog";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const isWriteError = Schema.is(ProjectWriteFileError);
const memoryRoot = ".teamlead/memory/";
const keyOf = (p: EnvironmentProject) => scopedProjectKey(scopeProjectRef(p.environmentId, p.id));
const queryOptions = { label: "Read TeamLead project", reportFailure: false, refresh: true };
async function readProjectFile(p: EnvironmentProject, relativePath: string) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId: p.environmentId,
      input: { cwd: p.workspaceRoot, relativePath, allowMissing: true },
    }),
    queryOptions,
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}
async function readFile(p: EnvironmentProject, relativePath: string) {
  const file = await readProjectFile(p, relativePath);
  if (file.readOnly || file.truncated) throw Error(relativePath);
  return file.exists === false ? null : file.contents;
}
async function runAction(
  setBusy: (value: boolean) => void,
  report: (message: string) => void,
  action: () => Promise<void>,
) {
  setBusy(true);
  try {
    await action();
  } catch (error) {
    report(String(error));
  } finally {
    setBusy(false);
  }
}

export function TeamLeadDialog({
  initial,
  projects,
  close,
}: {
  initial: ScopedProjectRef | null | undefined;
  projects: readonly EnvironmentProject[];
  close: () => void;
}) {
  const [dirty, setDirty] = useState(false);
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const [selected, select] = useState(initial ? scopedProjectKey(initial) : null);
  const project = projects.find((p) => keyOf(p) === selected);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !dirty) close();
      }}
    >
      <DialogPopup showCloseButton={!dirty} className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>
            <span className="flex flex-wrap items-center gap-2 pe-5">
              <span className="rounded-lg bg-info/10 p-1.5 text-info-foreground">
                <NetworkIcon className="size-5" />
              </span>
              TeamLead
              {project && (
                <Button size="sm" variant="ghost" disabled={dirty} onClick={() => select(null)}>
                  <span className="max-w-[min(20rem,28vw)] truncate" dir="auto">
                    {project.title}
                  </span>
                  <ChevronDownIcon />
                </Button>
              )}
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {project ? (
            <ProjectPanel
              key={JSON.stringify([keyOf(project), project.workspaceRoot])}
              project={project}
              close={close}
              dirty={dirty}
              setDirty={setDirty}
              drafts={drafts}
              changeDraft={(key, text, expected) =>
                setDrafts((previous) => {
                  if (expected !== undefined && previous.get(key) !== expected) return previous;
                  const next = new Map(previous);
                  if (text === null) next.delete(key);
                  else next.set(key, text);
                  return next;
                })
              }
            />
          ) : (
            <div className="grid gap-2">
              <h3 className="text-sm font-medium">
                <T>Choose a project</T>
              </h3>
              {projects
                .filter((p) => !p.isScratch)
                .map((p) => (
                  <button
                    key={keyOf(p)}
                    type="button"
                    onClick={() => select(keyOf(p))}
                    className="flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border p-3 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
            </div>
          )}
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
function useLeadProvider(p: EnvironmentProject, driver: string, scan: boolean) {
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(p.environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const matches = providers.filter((item) => item.enabled && item.driver === driver);
  const current = matches.find((item) =>
    resolveProviderSkillsForCwd(item, p.workspaceRoot).some(
      (skill) => skill.name === "teamlead-v2" && isProviderSkillUserInvocable(skill),
    ),
  );
  const probe = useProviderWorkspaceSnapshotRefresh({
    environmentId: p.environmentId,
    gitCwd: scan ? p.workspaceRoot : null,
    instanceId: (current ?? matches[0])?.instanceId,
  });
  return { ...probe, available: current !== undefined };
}

function SessionPhase({ phase }: { phase: NonNullable<TeamSession["phase"]> }) {
  switch (phase) {
    case "open":
      return <T>Active</T>;
    case "pause":
      return <T>Scheduling paused</T>;
    case "halt":
      return <T>Scheduling halted</T>;
    case "closed":
      return <T>Closed</T>;
  }
}

function ConfirmedDirective({ op }: { op: "approve" | "reject" | "pause" | "halt" | "resume" }) {
  switch (op) {
    case "approve":
      return <T>Proposal approved</T>;
    case "reject":
      return <T>Proposal rejected</T>;
    case "pause":
      return <T>Scheduling paused</T>;
    case "halt":
      return <T>Scheduling halted</T>;
    case "resume":
      return <T>Team resumed</T>;
  }
}

function SessionRow({
  session,
  project,
  current,
  busy,
  choose,
}: {
  session: TeamSession;
  project: EnvironmentProject;
  current: boolean;
  busy: boolean;
  choose: (session: TeamSession) => void;
}) {
  const lead = useQuietThreadShell(scopeThreadRef(project.environmentId, session.lead));
  const title = lead?.projectId === project.id ? lead.title : null;
  return (
    <button
      type="button"
      disabled={busy}
      aria-pressed={current}
      onClick={() => choose(session)}
      className="flex min-w-0 cursor-pointer flex-wrap items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default aria-pressed:bg-primary/10"
    >
      <span
        dir={title ? textDirection(title) : "ltr"}
        className="min-w-0 flex-[1_1_8rem] truncate text-sm font-medium"
      >
        {title || session.lead}
      </span>
      {session.phase && (
        <span className="shrink-0 text-xs text-muted-foreground">
          <SessionPhase phase={session.phase} />
        </span>
      )}
      {title && (
        <code dir="ltr" className="text-xs text-muted-foreground">
          {session.lead.slice(-8)}
        </code>
      )}
      <CheckIcon
        aria-hidden
        className={current ? "size-4 shrink-0" : "invisible size-4 shrink-0"}
      />
    </button>
  );
}

function ProjectPanel({
  project: p,
  close,
  dirty,
  setDirty,
  drafts,
  changeDraft,
}: {
  project: EnvironmentProject;
  close: () => void;
  dirty: boolean;
  drafts: ReadonlyMap<string, string>;
  changeDraft: (key: string, text: string | null, expected?: string) => void;
  setDirty: (v: boolean) => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const launch = useNewThreadHandler();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [compact, setCompact] = useLocalStorage(
    "teamlead:compact:" + keyOf(p),
    false,
    Schema.Boolean,
  );
  const [model, setModel] = useLocalStorage("teamlead:model:" + keyOf(p), "", Schema.String);
  const [shortcut, setShortcut] = useLocalStorage(
    "teamlead:shortcut:" + keyOf(p),
    false,
    Schema.Boolean,
  );
  const [view, setView] = useState<TeamDashboard | null>(null);
  const [settingsOpen, setSettingsOpen] = useState<boolean | null>(null);
  const sessionPicker = useRef<HTMLDetailsElement>(null);
  const [error, setError] = useState("");
  const [memory, setMemory] = useState(false);
  const [loading, setLoading] = useState(true);
  const [stale, setStale] = useState<"changed" | "unavailable" | null>(null);
  const [localSkill, setInstalled] = useState<boolean | null>(null);
  const [requests, setRequests] = useState(new Map<string, TeamRequest>());
  const connected = useEnvironmentConnectedWithConfig(p.environmentId);
  const live = useAtomValue(
    serverEnvironment.configProjection({ environmentId: p.environmentId, input: {} }),
    (result) => result._tag === "Success" && result.value.source === "live",
  );
  const host = useAtomValue(
    serverEnvironment.configValueAtom(p.environmentId),
    (config) => config?.environment,
  );
  const canSaveReviews = useAtomValue(
    projectEnvironment.saveTeamLeadReview.permissionAtom(p.environmentId),
  );
  const requestReviews = useStableCallback(
    async (change?: Pick<SaveTeamLeadReview, "scope" | "revision" | "value">) => {
      const input = { projectId: p.id, expectedRoot: p.workspaceRoot };
      const options = { label: "TeamLead review settings", reportFailure: false };
      const result = change
        ? await runAtomCommand(
            appAtomRegistry,
            projectEnvironment.saveTeamLeadReview,
            { environmentId: p.environmentId, input: { ...input, ...change } },
            options,
          )
        : await runAtomCommand(
            appAtomRegistry,
            projectEnvironment.readTeamLeadReview,
            { environmentId: p.environmentId, input },
            options,
          );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      return result.value;
    },
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(p.environmentId));
  const [busy, setBusy] = useState(false);
  const canRead = useEnvironmentScope(p.environmentId, AuthFilesystemReadScope);
  const ready = localSkill !== null;
  if ((!connected || !canRead) && ((!loading && stale !== "changed") || ready)) {
    setLoading(stale !== "changed");
    setInstalled(null);
  }
  const scan = canRead && connected && ready && !localSkill;
  const codex = useLeadProvider(p, "codex", scan);
  const claude = useLeadProvider(p, "claudeAgent", scan);
  const gemini = useLeadProvider(p, "antigravity", scan);
  const cursor = useLeadProvider(p, "cursor", scan);
  const installed =
    localSkill || codex.available || claude.available || gemini.available || cursor.available;
  const scanning =
    !installed && (codex.scanning || claude.scanning || gemini.scanning || cursor.scanning);
  const operate = useEnvironmentScope(p.environmentId, AuthOrchestrationOperateScope);
  const turn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const snapshot = view?.snapshot;
  const board = snapshot?.board;
  const request = board ? pendingTeamRequest(board, requests.get(teamSessionKey(board))) : null;
  const pending = request !== null;
  const control = board ? teamControl(board) : null;
  const confirmation = board ? lastTeamConfirmation(board) : null;
  const feedbackKey = board
    ? JSON.stringify([p.id, p.workspaceRoot, snapshot.session.id, teamFeedbackKey(board)])
    : "";
  const fresh = connected && !loading && !stale;
  const catalog = {
    environment: p.environmentId,
    providers: fresh && live && providers ? providers : EMPTY_SERVER_PROVIDERS,
  };
  const lead = useQuietThreadShell(board ? scopeThreadRef(p.environmentId, board.lead) : null);
  const bound =
    lead &&
    lead.environmentId === p.environmentId &&
    lead.id === board?.lead &&
    lead.projectId === p.id;
  const allowed =
    board?.phase !== "closed" &&
    fresh &&
    canRead &&
    !memory &&
    operate &&
    installed &&
    bound &&
    !lead?.archivedAt;
  const disabled = busy || !allowed;
  const currentLead = useStableCallback((shown: TeamSnapshot) =>
    allowed && snapshot === shown ? lead : null,
  );
  const generation = useRef(0);
  const probes = useRef(0);
  const seen = useRef(new Map<string, TeamVersion>());
  const access = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Revoke in-flight sends on access loss without interrupting read-only polling.
  useLayoutEffect(() => {
    if (!connected || !canRead || !operate) return;
    return () => {
      access.current++;
    };
  }, [connected, canRead, operate]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Probe project-local skills independently of incomplete board writes.
  useEffect(() => {
    if (!canRead || !connected || ready) return;
    let ignore = false;
    void readFile(p, ".agents/skills/teamlead-v2/SKILL.md")
      .then((skill) => skill ?? readFile(p, ".claude/skills/teamlead-v2/SKILL.md"))
      .catch(() => null)
      .then((skill) => {
        if (!ignore) setInstalled(Boolean(skill));
      });
    return () => {
      ignore = true;
    };
  }, [p, canRead, connected, ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Board files are committed independently of T3 shell events.
  useEffect(() => {
    if (!canRead || !connected || memory || busy || stale === "changed") return;
    let disposed = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = (path: string) => readProjectFile(p, path);
    const schedule = (delay: number) => {
      if (!disposed && !document.hidden) timer = setTimeout(() => void refresh(), delay);
    };
    async function refresh(force = false) {
      if (disposed || inFlight || document.hidden) return;
      inFlight = true;
      const token = generation.current;
      const current = () => !disposed && token === generation.current;
      // Periodically verify the board even if a backup restored an unchanged marker.
      const cached = !force && !stale && ++probes.current < 10 ? snapshot : null;
      if (!cached) probes.current = 0;
      if (
        cached &&
        probes.current % 3 !== 0 &&
        (await teamMarkerMatches(read, cached).catch(() => false))
      ) {
        inFlight = false;
        if (current()) schedule(cached.board.phase === "closed" ? 12000 : 4000);
        return;
      }
      if (!current()) return;
      const selection =
        view && (view.selected || view.sessions.length || view.unavailable)
          ? view.selected
          : undefined;
      const next = await readTeamDashboard(read, p, selection, cached).catch(() => null);
      if (!current()) return;
      inFlight = false;
      setLoading(false);
      if (
        !next ||
        (next.unavailable && snapshot) ||
        (next.snapshot && !acceptTeamVersion(seen.current, next.snapshot))
      ) {
        if (next && view && JSON.stringify(view.sessions) !== JSON.stringify(next.sessions))
          setView({ ...view, sessions: next.sessions, invalid: next.invalid });
        setStale("unavailable");
        schedule(4000);
        return;
      }
      setStale(null);
      if (next.snapshot && requests.size > 0) {
        const currentBoard = next.snapshot.board;
        const key = teamSessionKey(currentBoard);
        setRequests((previous) => {
          if (!previous.has(key) || pendingTeamRequest(currentBoard, previous.get(key)))
            return previous;
          const remaining = new Map(previous);
          remaining.delete(key);
          return remaining;
        });
      }
      if (view?.snapshot && next.snapshot && !sameTeam(view.snapshot.board, next.snapshot.board)) {
        setView({ ...next, selected: null, snapshot: null, summary: null });
        return;
      }
      if (
        view?.snapshot !== next.snapshot ||
        JSON.stringify(view?.summary) !== JSON.stringify(next.summary) ||
        view?.invalid !== next.invalid ||
        view.unavailable !== next.unavailable ||
        JSON.stringify(view.sessions) !== JSON.stringify(next.sessions)
      )
        setView(next);
      schedule(
        next.unavailable || (next.snapshot && next.snapshot.board.phase !== "closed")
          ? 4000
          : 12000,
      );
    }
    function visibility() {
      clearTimeout(timer);
      if (!document.hidden) void refresh(true);
    }
    document.addEventListener("visibilitychange", visibility);
    if (loading) void refresh(true);
    else
      schedule(
        pending || stale || view?.unavailable
          ? 1500
          : snapshot && snapshot.board.phase !== "closed"
            ? 4000
            : 12000,
      );
    return () => {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [p, view, snapshot, canRead, connected, loading, memory, busy, pending, requests, stale]);

  function selectSession(session: TeamSession | null) {
    generation.current++;
    setView(
      (previous) =>
        previous && {
          ...previous,
          selected: session,
          summary: null,
          snapshot: session && session.id === previous.selected?.id ? previous.snapshot : null,
          unavailable: false,
        },
    );
    setLoading(true);
    setStale(null);
    setError("");
  }
  function reload() {
    // Only an explicit refresh can accept a restored version of this session.
    if (view?.selected) seen.current.delete(view.selected.id);
    if (scan) {
      codex.refresh();
      claude.refresh();
      gemini.refresh();
      cursor.refresh();
    }
    setInstalled(null);
    selectSession(view?.selected ?? null);
  }
  async function start(team: boolean) {
    await runAction(setBusy, setError, async () => {
      const ref = scopeProjectRef(p.environmentId, p.id);
      const draft = await launch(ref, team ? teamLeadDraft(ref) : undefined);
      if (!draft) throw Error(gt`Could not open draft`);
      if (isMobile) setOpenMobile(false);
      close();
    });
  }
  function openThread(id: ThreadId, environmentId?: EnvironmentId) {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId ?? p.environmentId, id)),
    });
    if (isMobile) setOpenMobile(false);
    close();
  }
  async function send(action: string, kind: TeamRequest["kind"] = "update", submitted?: string) {
    const restrict = kind === "pause" || kind === "halt";
    if (!snapshot || !lead || disabled || (!restrict && pending)) return;
    const permission = access.current;
    const token = ++generation.current;
    setError("");
    await runAction(setBusy, setError, async () => {
      const latest = await verifyTeamAction(
        (path) => readProjectFile(p, path),
        p,
        snapshot,
        restrict,
      ).catch(() => null);
      const target = currentLead(snapshot);
      if (token !== generation.current || permission !== access.current || !target) return;
      if (!latest) {
        setStale("changed");
        return;
      }
      const result = await turn({
        environmentId: p.environmentId,
        input: {
          threadId: target.id,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: controlMessage(latest, action, restrict),
            attachments: [],
          },
          runtimeMode: target.runtimeMode,
          interactionMode: target.interactionMode,
          dispatchMode: restrict && target.runtime?.status === "running" ? "steer" : "queue",
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      if (submitted !== undefined) changeDraft(feedbackKey, null, submitted);
      setRequests((previous) =>
        new Map(previous).set(teamSessionKey(latest), { kind, revision: latest.revision }),
      );
      if (latest.revision !== snapshot.board.revision) selectSession(snapshot.session);
      setError("");
    });
  }
  const active = board && board.phase !== "closed";
  const showSettings = settingsOpen ?? (view !== null && !loading && !board);
  const notes = board ? boardNotes(board) : [];
  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-1 border-b pb-2">
        <Button
          size="sm"
          disabled={dirty}
          aria-pressed={!memory}
          variant={!memory ? "secondary" : "ghost"}
          onClick={() => {
            if (memory) selectSession(view?.selected ?? null);
            setMemory(false);
          }}
        >
          <LayoutListIcon className="max-sm:hidden" />
          <T>Board</T>
        </Button>
        <Button
          size="sm"
          disabled={busy}
          aria-pressed={memory}
          variant={memory ? "secondary" : "ghost"}
          onClick={() => setMemory(true)}
        >
          <BookOpenIcon className="max-sm:hidden" />
          <T>Memory</T>
        </Button>
        {!memory && (
          <div className="ms-auto flex items-center gap-1">
            <Button
              size="sm"
              variant={compact ? "secondary" : "ghost"}
              aria-pressed={compact}
              onClick={() => setCompact(!compact)}
            >
              <ListCollapseIcon className="max-sm:hidden" />
              <T>Compact</T>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Refresh`}
              disabled={busy || !connected || (loading && stale !== "changed")}
              onClick={reload}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        )}
      </div>
      {!canRead && (
        <p role="alert">
          <T>Project read access required</T>
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive-foreground wrap-anywhere">
          {error}
        </p>
      )}
      {!connected && (
        <p role="alert" className="text-warning-foreground">
          <T>Disconnected. Board details may be out of date.</T>
        </p>
      )}
      {(!ready || scanning || (loading && !memory)) && connected && canRead && !error && (
        <p role="status">
          <T>Loading…</T>
        </p>
      )}
      {connected && ready && !installed && !scanning && (
        <p role="alert" className="rounded-lg border p-3">
          <T>Install TeamLead globally or in this project</T>
          <code className="mt-1 block break-all text-xs">node install.mjs --global</code>
        </p>
      )}
      {!memory && !p.isScratch && (
        <TeamLeadReviewPreferences
          project={scopeProjectRef(p.environmentId, p.id)}
          root={p.workspaceRoot}
          host={host?.label ?? p.environmentId}
          canSave={canSaveReviews}
          request={
            connected &&
            live &&
            canRead &&
            host?.environmentId === p.environmentId &&
            host.capabilities.teamLeadReview
              ? requestReviews
              : null
          }
        />
      )}
      {canRead && memory && <Memory project={p} setDirty={setDirty} />}
      {canRead && !memory && (
        <>
          {view && view.sessions.length > 0 && (
            <details ref={sessionPicker} open={!view.selected}>
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-1 text-xs text-muted-foreground hover:text-foreground">
                <ChevronsUpDownIcon className="size-4 shrink-0" />
                <span className="shrink-0 font-medium">
                  <T>TeamLead sessions</T>
                </span>
                <Badge variant="secondary">{view.sessions.length}</Badge>
                {view.selected && (
                  <span
                    className="min-w-0 truncate text-foreground"
                    dir={bound ? textDirection(lead.title) : "ltr"}
                  >
                    {(bound && lead.title) || view.selected.lead}
                  </span>
                )}
              </summary>
              <div className="mt-1 grid max-h-52 grid-cols-1 gap-1 overflow-y-auto rounded-lg border p-1">
                {view.sessions.map((session, index) => (
                  <Fragment key={session.id}>
                    {session.phase === "closed" && view.sessions[index - 1]?.phase !== "closed" && (
                      <h4 className="px-2 pt-1.5 text-xs font-medium text-muted-foreground">
                        <T>Session history</T>
                      </h4>
                    )}
                    <SessionRow
                      project={p}
                      session={
                        session.id === snapshot?.session.id
                          ? { ...session, phase: snapshot.board.phase }
                          : session
                      }
                      current={session.id === view.selected?.id}
                      choose={(selected) => {
                        const picker = sessionPicker.current;
                        if (picker) {
                          picker.open = false;
                          picker.querySelector("summary")?.focus();
                        }
                        selectSession(selected);
                      }}
                      busy={busy}
                    />
                  </Fragment>
                ))}
              </div>
              {!view.selected && !loading && (
                <p className="mt-2 text-xs text-muted-foreground">
                  <T>Choose a session to view its board.</T>
                </p>
              )}
            </details>
          )}
          {view?.invalid && (
            <p role="alert" className="text-warning-foreground">
              <T>Some sessions could not be verified.</T>
            </p>
          )}
          {(stale || view?.unavailable) && !loading && (
            <p role="alert" className="text-warning-foreground">
              {stale === "changed" ? (
                gt`Board changed. Refresh before continuing.`
              ) : (
                <T>Session unavailable. Refresh or choose another session.</T>
              )}
            </p>
          )}
          {board && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-[1_1_22rem] space-y-2">
                  <h3
                    dir={textDirection(board.goal)}
                    className="text-lg leading-snug font-semibold tracking-tight wrap-anywhere sm:text-xl"
                  >
                    {board.goal}
                  </h3>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground">
                    <Badge
                      variant={
                        board.phase === "open"
                          ? "info"
                          : board.phase === "halt"
                            ? "error"
                            : board.phase === "pause"
                              ? "warning"
                              : "secondary"
                      }
                    >
                      <SessionPhase phase={board.phase} />
                    </Badge>
                    <span className="flex items-center gap-1.5 tabular-nums">
                      <UsersIcon className="size-3.5" />
                      {board.cap === "unlimited" ? (
                        <UncappedSeats occupied={seatCount(board)} />
                      ) : (
                        <T>
                          <Var>{seatCount(board)}</Var> of <Var>{board.cap}</Var> seats
                        </T>
                      )}
                    </span>
                    {confirmation && (
                      <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 tabular-nums">
                        <span>
                          <T>
                            Last confirmed: r<Var>{confirmation.revision}</Var> (
                            <Var>{formatDateTimeTimestamp(confirmation.at, timestampFormat)}</Var>)
                          </T>
                        </span>
                        {confirmation.directive && (
                          <span>
                            {"· "}
                            <ConfirmedDirective op={confirmation.directive.op} /> (r
                            {confirmation.directive.revision})
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={busy || loading || Boolean(stale) || Boolean(lead && !bound)}
                    onClick={() => openThread(board.lead)}
                  >
                    <T>Open lead</T>
                    <ArrowUpRightIcon />
                  </Button>
                  {active && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={
                          disabled ||
                          (board.phase === "open"
                            ? request === "halt"
                            : pending || !control?.canResume)
                        }
                        onClick={() =>
                          void send(
                            board.phase === "open" ? "pause scheduling." : "Resume this team.",
                            board.phase === "open" ? "pause" : "resume",
                          )
                        }
                      >
                        {board.phase === "open" ? (
                          <>
                            <PauseIcon />
                            <T>Pause</T>
                          </>
                        ) : (
                          <>
                            <PlayIcon />
                            <T>Resume</T>
                          </>
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive-outline"
                        disabled={disabled || board.phase === "halt"}
                        onClick={() =>
                          void send(
                            "halt this team, request cancellation of active assignments and summarize remaining work.",
                            "halt",
                          )
                        }
                      >
                        <SquareIcon />
                        <T>Stop</T>
                      </Button>
                    </>
                  )}
                </div>
              </div>
              {request && (
                <p role="status" className="text-xs text-warning-foreground">
                  {request === "halt" ? (
                    <T>
                      Stop requested. Waiting for the lead to halt scheduling; active runs are not
                      stopped yet.
                    </T>
                  ) : request === "pause" ? (
                    <T>Pause requested. Waiting for the lead to confirm on the board.</T>
                  ) : request === "resume" ? (
                    <T>Resume requested. Waiting for the lead to confirm on the board.</T>
                  ) : (
                    <T>Request sent. Waiting for a board update.</T>
                  )}
                </p>
              )}
              {control && (control.pending > 0 || board.phase === "halt") && (
                <p role="status" className="text-xs text-muted-foreground wrap-anywhere">
                  {control.pending === 0 ? (
                    <T>Stopped. No worker runs are still open.</T>
                  ) : board.phase === "halt" ? (
                    <T>
                      Stopping: waiting for{" "}
                      <Plural
                        n={control.pending}
                        one={
                          <>
                            <Var>{control.pending}</Var> worker run
                          </>
                        }
                      >
                        <Var>{control.pending}</Var> worker runs
                      </Plural>{" "}
                      to finish or cancel before the team can resume.
                    </T>
                  ) : board.phase === "pause" ? (
                    <T>
                      New task starts are paused.{" "}
                      <Plural
                        n={control.pending}
                        one={
                          <>
                            <Var>{control.pending}</Var> already-started worker run is
                          </>
                        }
                      >
                        <Var>{control.pending}</Var> already-started worker runs are
                      </Plural>{" "}
                      still finishing.
                    </T>
                  ) : (
                    <T>
                      <Plural
                        n={control.pending}
                        one={
                          <>
                            <Var>{control.pending}</Var> worker run in flight.
                          </>
                        }
                      >
                        <Var>{control.pending}</Var> worker runs in flight.
                      </Plural>{" "}
                      The lead updates this board as runs report back.
                    </T>
                  )}
                </p>
              )}
              <TeamLeadSupervision
                key={feedbackKey}
                catalog={catalog}
                summary={fresh ? (view?.summary ?? null) : null}
                feedback={{
                  changes: drafts.get(feedbackKey) ?? null,
                  setChanges: (text) => changeDraft(feedbackKey, text),
                }}
                board={board}
                compact={compact}
                disabled={disabled || pending}
                openThread={openThread}
                send={(action, submitted) => send(action, "update", submitted)}
              />
              <details className="group/session border-t pt-3">
                <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
                  <ChevronRightIcon className="size-4 text-muted-foreground group-open/session:rotate-90" />
                  <T>Session details</T>
                </summary>
                <div className="mt-2 space-y-2 rounded-lg bg-muted/45 p-3 text-xs leading-relaxed text-muted-foreground wrap-anywhere">
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    <span>r{board.revision}</span>
                    <time dateTime={board.history[0].at}>
                      {formatDateTimeTimestamp(board.history[0].at, timestampFormat)}
                    </time>
                  </div>
                  {bound && (
                    <dl className="flex flex-wrap gap-x-2">
                      <dt className="text-foreground">
                        <T>Lead</T>
                      </dt>
                      <dd>
                        {lead.modelSelection.instanceId} / {lead.modelSelection.model}
                      </dd>
                      {active && (
                        <ProviderStatus
                          catalog={catalog}
                          host={board.environment}
                          target={{
                            providerInstanceId: lead.modelSelection.instanceId,
                            model: lead.modelSelection.model,
                            options: lead.modelSelection.options,
                          }}
                        />
                      )}
                    </dl>
                  )}
                  {active && (
                    <p>
                      <T>Catalog matches do not confirm delegation or automatic recovery.</T>
                    </p>
                  )}
                </div>
              </details>
              {fresh && view?.summary ? (
                <details className="group/incidents space-y-1.5 text-xs text-muted-foreground">
                  <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 hover:text-foreground">
                    <ChevronRightIcon className="size-4 group-open/incidents:rotate-90" />
                    <span
                      className={
                        active && view.summary.incidents.unresolved
                          ? "font-medium text-warning-foreground"
                          : undefined
                      }
                    >
                      <T>
                        Session incidents: <Var>{view.summary.incidents.total}</Var> · Unresolved:{" "}
                        <Var>{view.summary.incidents.unresolved}</Var>
                      </T>
                    </span>
                    <time dateTime={view.summary.capturedAt}>
                      <T>
                        Snapshot:{" "}
                        <Var>
                          {formatDateTimeTimestamp(view.summary.capturedAt, timestampFormat)}
                        </Var>
                      </T>
                    </time>
                  </summary>
                  <p>
                    <T>
                      Missed regressions: <Var>{view.summary.incidents.missed}</Var>
                    </T>
                  </p>
                  <p>
                    <T>
                      Incident tests: <Var>{view.summary.tests.passed}</Var> passed,{" "}
                      <Var>{view.summary.tests.failed}</Var> failed
                    </T>
                  </p>
                </details>
              ) : (
                <p className="text-xs text-muted-foreground">
                  <T>Incident and test summary unavailable</T>
                </p>
              )}
              {notes.length > 0 && (
                <details className="group/notes">
                  <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
                    <ChevronRightIcon className="size-4 text-muted-foreground group-open/notes:rotate-90" />
                    <T>Decisions</T>
                    <span className="text-xs text-muted-foreground">{notes.length}</span>
                  </summary>
                  <ol className="mt-2 space-y-2 border-s ps-4">
                    {notes.map((note) => (
                      <li
                        key={note.key}
                        dir={textDirection(note.reason)}
                        className="text-sm wrap-anywhere"
                      >
                        {note.reason}
                      </li>
                    ))}
                  </ol>
                </details>
              )}
            </div>
          )}
          <div className="space-y-3 border-t pt-4">
            <details open={showSettings} className="group/settings">
              <summary
                className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium"
                onClick={(event) => {
                  event.preventDefault();
                  setSettingsOpen(!showSettings);
                }}
              >
                <ChevronRightIcon className="size-4 text-muted-foreground group-open/settings:rotate-90" />
                <T>New thread settings</T>
              </summary>
              <div className="space-y-3 pt-3">
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">
                    <T>Worker model and effort</T>
                  </span>
                  <Input
                    placeholder={gt`Automatic`}
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                  />
                </label>
                <label className="flex items-center gap-2 text-xs">
                  <Checkbox
                    checked={shortcut}
                    disabled={!shortcut && !installed}
                    onCheckedChange={(value) => setShortcut(value)}
                  />
                  <T>Use TeamLead for the new thread shortcut in this project</T>
                </label>
              </div>
            </details>
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={!connected || !installed || !ready || !operate || busy}
                onClick={() => void start(true)}
              >
                <NetworkIcon />
                <T>New TeamLead</T>
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => void start(false)}>
                <PlusIcon />
                <T>New thread</T>
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

async function memoryFiles(project: EnvironmentProject) {
  const dir = async (directoryPath: string) => {
    const q = await executeAtomQuery(
      appAtomRegistry,
      projectEnvironment.listEntries({
        environmentId: project.environmentId,
        input: { cwd: project.workspaceRoot, directoryPath },
      }),
      queryOptions,
    );
    if (q._tag === "Failure") throw squashAtomCommandFailure(q);
    if (q.value.truncated) throw Error(directoryPath);
    return q.value.entries;
  };
  const root = await dir("");
  if (!root.some((e) => e.path === ".teamlead" && e.kind === "directory")) return [];
  const folders = await dir(".teamlead");
  if (!folders.some((e) => e.path === ".teamlead/memory" && e.kind === "directory")) return [];
  const base = await dir(".teamlead/memory");
  const groups = base.filter(
    (e) =>
      e.kind === "directory" &&
      ["topics", "sessions", "archive"].includes(e.path.split("/").at(-1) ?? ""),
  );
  const subs = await Promise.all(groups.map((g) => dir(g.path)));
  return [...base, ...subs.flat()]
    .filter(
      (e) =>
        e.kind === "file" &&
        /^\.teamlead\/memory\/(?:MEMORY|REFERENCE|(?:topics|sessions|archive)\/[\w. -]+)\.md$/.test(
          e.path,
        ),
    )
    .map((e) => e.path);
}
function Memory({
  project: p,
  setDirty,
}: {
  project: EnvironmentProject;
  setDirty: (v: boolean) => void;
}) {
  const gt = useGT();
  const [conflict, setConflict] = useState<string | null>(null);
  const [files, setFiles] = useState<string[]>([]);
  const [query, search] = useState("");
  const [error, report] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, select] = useState<{ path: string; original: string; draft: string } | null>(
    null,
  );
  const canWrite = useEnvironmentScope(p.environmentId, AuthFilesystemWriteScope);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Discover memory files on this host while the folder is open.
  useEffect(() => {
    let live = true;
    void memoryFiles(p)
      .then((list) => {
        if (live) setFiles(list);
      })
      .catch((e: unknown) => {
        if (live) report(String(e));
      });
    return () => {
      live = false;
    };
  }, [p]);
  async function load(path: string) {
    await runAction(setBusy, report, async () => {
      const original = await readFile(p, path);
      if (original === null) throw Error(path);
      select({ path, original, draft: original });
      setDirty(false);
      setConflict(null);
      report("");
    });
  }
  async function save() {
    if (!selected || !canWrite) return;
    const { path, original, draft } = selected;
    await runAction(setBusy, report, async () => {
      if (
        path === memoryRoot + "MEMORY.md" &&
        Number(await readFile(p, memoryRoot + ".layout")) >= 2 &&
        (new TextEncoder().encode(draft).length > 6144 ||
          draft
            .split("\n")
            .some((l) => /^[-*] /.test(l) && new TextEncoder().encode(l).length > 200))
      )
        throw Error(gt`Index exceeds the memory budget`);
      const backupPath =
        ".teamlead/v2/backups/" + fileContentRevision(original).split(":")[1] + ".md";
      if ((await readFile(p, backupPath)) === null) {
        const saved = await runAtomCommand(
          appAtomRegistry,
          projectEnvironment.writeFile,
          {
            environmentId: p.environmentId,
            input: { cwd: p.workspaceRoot, relativePath: backupPath, contents: original },
          },
          { label: "Back up TeamLead memory", reportFailure: false },
        );
        if (saved._tag === "Failure") throw squashAtomCommandFailure(saved);
      }
      const result = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        {
          environmentId: p.environmentId,
          input: {
            cwd: p.workspaceRoot,
            relativePath: path,
            contents: draft,
            ifRevisions: [fileContentRevision(original)],
          },
        },
        { label: "Save TeamLead memory", reportFailure: false },
      );
      if (result._tag === "Failure") {
        const error = squashAtomCommandFailure(result);
        if (isWriteError(error) && error.failure === "changed_on_disk") {
          setConflict(await readFile(p, path));
          report(gt`File changed. Compare your draft with the latest version before saving.`);
          return;
        }
        throw error;
      }
      setConflict(null);
      setDirty(false);
      select({ ...selected, original: draft });
      report("");
    });
  }
  const dirty = selected && selected.original !== selected.draft;
  const editable = canWrite && selected && !/\/(archive|sessions)\//.test(selected.path);
  return (
    <div className="space-y-3">
      <Input
        placeholder={gt`Search memory files`}
        aria-label={gt`Search memory files`}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <div className="flex max-h-40 flex-wrap gap-1 overflow-auto">
        {files
          .filter((f) => f.toLowerCase().includes(query.toLowerCase()))
          .map((f) => (
            <Button
              key={f}
              size="sm"
              disabled={busy || Boolean(dirty)}
              variant={selected?.path === f ? "secondary" : "ghost"}
              onClick={() => void load(f)}
            >
              <span className="max-w-52 truncate">{f.slice(memoryRoot.length)}</span>
            </Button>
          ))}
      </div>
      {!files.length && !error && (
        <p className="text-muted-foreground">
          <T>No memory files</T>
        </p>
      )}
      {selected && (
        <>
          <code className="block text-xs break-all">{selected.path}</code>
          <Textarea
            rows={8}
            aria-label={selected.path}
            readOnly={!editable || busy}
            value={selected.draft}
            onChange={(e) => {
              setDirty(e.target.value !== selected.original);
              select({ ...selected, draft: e.target.value });
            }}
          />
          {conflict !== null && (
            <div className="space-y-2">
              <pre className="max-h-40 overflow-auto rounded-md bg-muted p-2 text-xs whitespace-pre-wrap">
                {conflict}
              </pre>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  select({ ...selected, original: conflict });
                  setDirty(selected.draft !== conflict);
                  setConflict(null);
                  report("");
                }}
              >
                <T>Keep draft and review</T>
              </Button>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {editable && (
              <Button
                size="sm"
                disabled={busy || !dirty || conflict !== null || !selected.draft.trim()}
                onClick={() => void save()}
              >
                <T>Save</T>
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void load(selected.path)}
            >
              {dirty ? <T>Discard and reload</T> : <T>Reload</T>}
            </Button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive-foreground wrap-anywhere">
          {error}
        </p>
      )}
    </div>
  );
}
