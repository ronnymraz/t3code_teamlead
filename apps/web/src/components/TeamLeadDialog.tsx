import { useAtomValue } from "@effect/atom-react";
import {
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import { serverEnvironment, EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useProviderWorkspaceSnapshotRefresh } from "./chat/useProviderWorkspaceSnapshotRefresh";
import { ProjectWriteFileError } from "@t3tools/contracts/project";
import { teamLeadDraft } from "~/lib/teamLeadDraft";
import { Checkbox } from "./ui/checkbox";
import { useEffect, useState } from "react";
import { useRouter } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import {
  BookOpenIcon,
  ChevronDownIcon,
  NetworkIcon,
  RefreshCwIcon,
  ArrowUpRightIcon,
} from "lucide-react";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
} from "@t3tools/contracts/auth";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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
  displayOptions,
  sameTeam,
  decodeBoard,
  seatCount,
  type TeamBoard,
} from "@t3tools/client-runtime/teamlead";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { useQuietThreadShell } from "~/state/entities";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { buildThreadRouteParams } from "~/threadRoutes";
import { newMessageId } from "~/lib/utils";
import { Dialog, DialogPopup, DialogHeader, DialogTitle, DialogPanel } from "./ui/dialog";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

const isWriteError = Schema.is(ProjectWriteFileError);
const boardPath = ".teamlead/v2/board.json";
const memoryRoot = ".teamlead/memory/";
const keyOf = (p: EnvironmentProject) => scopedProjectKey(scopeProjectRef(p.environmentId, p.id));
const queryOptions = { label: "Read TeamLead project", reportFailure: false, refresh: true };
async function readFile(p: EnvironmentProject, relativePath: string) {
  const result = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId: p.environmentId,
      input: { cwd: p.workspaceRoot, relativePath, allowMissing: true },
    }),
    queryOptions,
  );
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  if (result.value.truncated || result.value.readOnly) throw Error(relativePath);
  return result.value.exists === false ? null : result.value.contents;
}
async function readBoard(p: EnvironmentProject) {
  const text = await readFile(p, boardPath);
  if (text === null) return null;
  const data = decodeBoard(text);
  if (
    data.environment !== p.environmentId ||
    (data.project !== p.id && data.project !== p.workspaceRoot)
  )
    throw Error("TeamLead: " + data.project + " / " + data.environment);
  return data;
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
  const [selected, select] = useState(initial ? scopedProjectKey(initial) : null);
  const project = projects.find((p) => keyOf(p) === selected);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !dirty) close();
      }}
    >
      <DialogPopup showCloseButton={!dirty} className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <NetworkIcon className="size-4" />
              TeamLead
              {project && (
                <Button size="sm" variant="ghost" disabled={dirty} onClick={() => select(null)}>
                  <span className="max-w-44 truncate">{project.title}</span>
                  <ChevronDownIcon />
                </Button>
              )}
            </span>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {project ? (
            <ProjectPanel
              key={keyOf(project)}
              project={project}
              close={close}
              dirty={dirty}
              setDirty={setDirty}
            />
          ) : (
            <div className="grid gap-2">
              <h3 className="text-sm font-medium">
                <T>Choose a project</T>
              </h3>
              {projects
                .filter((p) => !p.isScratch)
                .map((p) => (
                  <div key={keyOf(p)}>
                    <Button size="sm" variant="outline" onClick={() => select(keyOf(p))}>
                      {p.title}
                    </Button>
                    <p className="mt-1 truncate font-mono text-xs text-muted-foreground" dir="ltr">
                      {p.workspaceRoot}
                    </p>
                  </div>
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

function ProjectPanel({
  project: p,
  close,
  dirty,
  setDirty,
}: {
  project: EnvironmentProject;
  close: () => void;
  dirty: boolean;
  setDirty: (v: boolean) => void;
}) {
  const gt = useGT();
  const router = useRouter();
  const launch = useNewThreadHandler();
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
  const [board, setBoard] = useState<TeamBoard | null>(null);
  const [error, setError] = useState("");
  const [memory, setMemory] = useState(false);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const ready = state === "ready";
  const [localSkill, setInstalled] = useState(false);

  const [pending, setPending] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const canRead = useEnvironmentScope(p.environmentId, AuthFilesystemReadScope);
  const scan = canRead && ready && !localSkill;
  const codex = useLeadProvider(p, "codex", scan);
  const claude = useLeadProvider(p, "claudeAgent", scan);
  const gemini = useLeadProvider(p, "antigravity", scan);
  const installed = localSkill || codex.available || claude.available || gemini.available;
  const scanning = !installed && (codex.scanning || claude.scanning || gemini.scanning);
  const operate = useEnvironmentScope(p.environmentId, AuthOrchestrationOperateScope);
  const turn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });
  const lead = useQuietThreadShell(board ? scopeThreadRef(p.environmentId, board.lead) : null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the external board and skill when this project opens or access returns.
  useEffect(() => {
    if (!canRead || state !== "loading") return;
    let ignore = false;
    void Promise.all([
      readBoard(p),
      readFile(p, ".agents/skills/teamlead-v2/SKILL.md").then(
        (skill) => skill ?? readFile(p, ".claude/skills/teamlead-v2/SKILL.md"),
      ),
    ])
      .then(([data, skill]) => {
        if (ignore) return;
        setBoard(data);
        setInstalled(Boolean(skill));
        setState("ready");
        setError("");
        setPending((old) => (old === data?.revision ? old : null));
      })
      .catch((e: unknown) => {
        if (!ignore) {
          setState("error");
          setError(String(e));
        }
      });
    return () => {
      ignore = true;
    };
  }, [p, canRead, state]);
  function reload() {
    if (scan) {
      codex.refresh();
      claude.refresh();
      gemini.refresh();
    }
    setState("loading");
    setPending(null);
    setError("");
  }
  async function start(team: boolean) {
    setBusy(true);
    try {
      const draft = await launch(
        scopeProjectRef(p.environmentId, p.id),
        team ? teamLeadDraft(model) : undefined,
      );
      if (!draft) throw Error(gt`Could not open draft`);
      close();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function openThread(id: ThreadId) {
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(p.environmentId, id)),
    });
    close();
  }
  async function send(action: string, restrict = false) {
    if (!board || !lead || lead.projectId !== p.id || !operate || busy) return;
    setBusy(true);
    try {
      const latest = await readBoard(p);
      if (
        !latest ||
        latest.phase === "closed" ||
        !sameTeam(latest, board) ||
        latest.lead !== lead.id ||
        (!restrict && latest.revision !== board.revision)
      )
        throw Error(gt`Board changed. Refresh before continuing.`);
      const result = await turn({
        environmentId: p.environmentId,
        input: {
          threadId: lead.id,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: controlMessage(latest, action, restrict),
            attachments: [],
          },
          runtimeMode: lead.runtimeMode,
          interactionMode: lead.interactionMode,
          dispatchMode: restrict && lead.runtime?.status === "running" ? "steer" : "queue",
        },
      });
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
      setPending(latest.revision);
      setError("");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const disabled = !ready || busy || !operate || !installed || lead?.projectId !== p.id;
  const active = board && board.phase !== "closed";
  return (
    <div className="space-y-4 text-sm">
      <div className="flex flex-wrap items-center gap-1">
        <Button
          size="sm"
          disabled={dirty}
          variant={!memory ? "secondary" : "ghost"}
          onClick={() => setMemory(false)}
        >
          <T>Board</T>
        </Button>
        <Button size="sm" variant={memory ? "secondary" : "ghost"} onClick={() => setMemory(true)}>
          <BookOpenIcon />
          <T>Memory</T>
        </Button>
        <div className="flex-1" />
        {!memory && (
          <Button
            size="sm"
            variant={compact ? "secondary" : "ghost"}
            aria-pressed={compact}
            onClick={() => setCompact(!compact)}
          >
            <T>Compact</T>
          </Button>
        )}
        {!memory && (
          <Button size="icon-sm" variant="ghost" aria-label={gt`Refresh`} onClick={reload}>
            <RefreshCwIcon />
          </Button>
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
      {(!ready || scanning) && canRead && !error && (
        <p role="status">
          <T>Loading…</T>
        </p>
      )}
      {ready && !installed && !scanning && (
        <p role="alert" className="rounded-lg border p-3">
          <T>Install TeamLead globally or in this project</T>
          <code className="mt-1 block break-all text-xs">node install.mjs --global</code>
        </p>
      )}
      {canRead && memory && <Memory project={p} setDirty={setDirty} />}
      {!memory && (
        <>
          {board && (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                <strong className="text-foreground">{board.phase}</strong>
                <span>
                  <T>
                    <Var>{seatCount(board)}</Var> of <Var>{board.cap}</Var> seats
                  </T>
                </span>
                <span>
                  <T>Correction limit</T> {board.teamLimit ?? board.limit} · <T>Project</T>{" "}
                  {board.limit}
                </span>
                <span>r{board.revision}</span>
              </div>
              <h3 className="text-base font-semibold wrap-anywhere">{board.goal}</h3>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => openThread(board.lead)}>
                  <T>Open lead</T>
                  <ArrowUpRightIcon />
                </Button>
                {active && (
                  <>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={disabled || pending !== null}
                      onClick={() =>
                        void send(
                          board.phase === "open" ? "pause scheduling." : "Resume this team.",
                          board.phase === "open",
                        )
                      }
                    >
                      {board.phase === "open" ? <T>Pause</T> : <T>Resume</T>}
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive-outline"
                      disabled={disabled || board.phase === "halt"}
                      onClick={() =>
                        void send(
                          "halt this team, request cancellation of active assignments and summarize remaining work.",
                          true,
                        )
                      }
                    >
                      <T>Stop</T>
                    </Button>
                  </>
                )}
              </div>
              {pending !== null && (
                <p role="status">
                  <T>Request sent. Refresh to check the outcome.</T>
                </p>
              )}
              {board.tasks.map((t) => {
                const a = t.attempts.at(-1);
                return (
                  <article key={t.id} className="space-y-1 rounded-lg border p-3 wrap-anywhere">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <strong className="min-w-0 flex-1 font-medium">{t.title}</strong>
                      <span className="rounded bg-muted px-2 py-0.5 text-xs">{t.state}</span>
                    </div>
                    {t.question && (
                      <p className="font-medium text-warning-foreground">{t.question}</p>
                    )}
                    {t.hold && (
                      <p className="text-destructive-foreground">
                        <T>Gemini assessment required</T>
                      </p>
                    )}
                    {a && (
                      <div className="text-xs text-muted-foreground">
                        {a.target.model} · {displayOptions(a.target.options)}{" "}
                        {a.executedModel &&
                          a.executedModel !== a.target.model &&
                          " → " + a.executedModel}
                      </div>
                    )}
                    {!compact && (
                      <div className="text-xs text-muted-foreground">
                        {t.deps.length > 0 && (
                          <p>
                            <T>Depends on</T> {t.deps.join(", ")}
                          </p>
                        )}
                        <code>
                          {a?.branch} {t.commit?.slice(0, 12)}
                        </code>
                      </div>
                    )}
                    {a && (
                      <details>
                        <summary className="cursor-pointer text-xs">
                          <T>Evidence</T>
                        </summary>
                        <div className="space-y-1 pt-2 text-xs">
                          <p>{a.why}</p>
                          <p>{a.result}</p>
                          <code>{t.commit}</code>
                          {[...t.checks, ...t.reviews].map((e) => (
                            <p key={e.key}>
                              {e.commit !== t.commit ||
                              e.attempt !== a.key ||
                              t.state === "stale" ? (
                                <T>Stale</T>
                              ) : e.reject || e.pass === false ? (
                                "✕"
                              ) : e.pass ? (
                                "✓"
                              ) : (
                                "○"
                              )}{" "}
                              {e.proof}
                            </p>
                          ))}
                          {a.childThreadId && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                if (a.childThreadId) openThread(a.childThreadId);
                              }}
                            >
                              <T>Inspect</T>
                            </Button>
                          )}
                          {["blocked", "cancelled", "failed", "stale"].includes(t.state) && (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={disabled || pending !== null || board.phase !== "open"}
                              onClick={() =>
                                void send(
                                  "Retry only task " +
                                    t.id +
                                    " within current grants using a changed strategy. " +
                                    (model.trim() ? "Requested model and effort: " + model : ""),
                                )
                              }
                            >
                              <T>Retry</T>
                            </Button>
                          )}
                        </div>
                      </details>
                    )}
                  </article>
                );
              })}
              <details>
                <summary className="cursor-pointer">
                  <T>Decisions</T>
                </summary>
                {boardNotes(board).map((note) => (
                  <p key={note.key} className="mt-2 text-xs wrap-anywhere">
                    {note.reason}
                  </p>
                ))}
              </details>
            </div>
          )}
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
          <div className="flex flex-wrap gap-2">
            {!active && (
              <Button
                disabled={!installed || !ready || !operate || busy}
                onClick={() => void start(true)}
              >
                <NetworkIcon />
                <T>New TeamLead</T>
              </Button>
            )}
            <Button variant="outline" disabled={busy} onClick={() => void start(false)}>
              <T>New thread</T>
            </Button>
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
    setBusy(true);
    try {
      const original = await readFile(p, path);
      if (original === null) throw Error(path);
      select({ path, original, draft: original });
      setDirty(false);
      setConflict(null);
      report("");
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!selected || !canWrite) return;
    const { path, original, draft } = selected;
    setBusy(true);
    try {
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
    } catch (e) {
      report(String(e));
    } finally {
      setBusy(false);
    }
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
