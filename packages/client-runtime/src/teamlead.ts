import { parseUrl } from "@t3tools/shared/url";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Predicate from "effect/Predicate";

const text = (value: unknown) => (typeof value === "string" ? value : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const rows = (value: unknown) => list(value).filter(Predicate.isObject);
const strings = (value: unknown) => list(value).map(text).filter(Boolean);

function thread(value: unknown) {
  const id = text(value).trim();
  return id && !id.startsWith("cursor:") ? ThreadId.make(id) : null;
}

function pullRequest(value: unknown) {
  const url = parseUrl(text(value));
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : null;
}

function agent(value: unknown) {
  if (!Predicate.isObject(value)) return "";
  const effort = Predicate.isObject(value.options)
    ? Object.entries(value.options).find(([key]) => /effort|thought/i.test(key))?.[1]
    : "";
  return [text(value.model), text(effort)].filter(Boolean).join(" ");
}

export function readRunIndex(contents: string) {
  const data: unknown = JSON.parse(contents);
  if (!Array.isArray(data)) throw new SyntaxError();
  const runs = rows(data)
    .map(({ id, goal, phase }) => ({
      id: text(id),
      goal: text(goal) || text(id),
      phase: text(phase),
    }))
    .filter(({ id }) => /^[\w-]+$/.test(id) && id !== "index");
  if (data.length && !runs.length) throw new SyntaxError();
  return runs.sort((a, b) => Number(a.phase === "done") - Number(b.phase === "done"));
}

export function selectRun(runs: ReturnType<typeof readRunIndex>, selected?: string) {
  return runs.find((run) => run.id === selected) ?? runs[0];
}

function group(label: string, state: string) {
  if (label === "Waiting for you") return "owner";
  if (state === "landed" || state === "dropped") return "done";
  if (state === "planned") return "planned";
  return "working";
}

export function readRun(contents: string, id: string) {
  const run: unknown = JSON.parse(contents);
  if (!Predicate.isObject(run) || run.version == null) throw new SyntaxError();
  if (run.version !== 3) return null;
  if (!Array.isArray(run.changes) || (run.id !== undefined && run.id !== id))
    throw new SyntaxError();
  const open = new Map<string, string>();
  for (const landing of rows(run.landings)) {
    if (landing.state !== "open") continue;
    const pr = pullRequest(landing.pr);
    if (pr) for (const member of rows(landing.members)) open.set(text(member.id), pr);
  }
  const items = rows(run.changes);
  const titles = new Map(items.map((c) => [text(c.id), text(c.title)]));
  const changes = items.map((c) => {
    const state = text(c.state);
    const label = text(c.label) || state;
    const judge = Predicate.isObject(c.judge) ? c.judge : {};
    return {
      id: text(c.id),
      title: text(c.title) || text(c.id),
      instructions: text(c.do),
      accept: strings(c.accept),
      after: strings(c.after).map((key) => titles.get(key) || key),
      state,
      label,
      next: text(c.next),
      group: group(label, state),
      pr: pullRequest(c.pr ?? open.get(text(c.id))),
      worker: thread(c.thread),
      leadBuilds: Predicate.isObject(c.builder) && c.builder.provider === "lead",
      builder: agent(c.builder),
      reviewers: rows(c.reviewers).map((r) => ({
        slot: text(r.slot),
        model: agent(r.agent),
        thread: thread(r.thread),
        verdict: text(r.verdict),
        summary: text(r.summary),
      })),
      judge: agent(judge.agent),
      judgeThread: thread(judge.thread),
      findings: rows(c.findings).map((f) => ({
        id: text(f.id),
        title: text(f.title),
        where: text(f.where),
        status: text(f.status),
        decision: text(f.decision),
        reason: text(f.reason),
      })),
    };
  });
  const groups = (["owner", "working", "planned", "done"] as const)
    .map((key) => ({
      key,
      changes: changes
        .filter((c) => c.group === key)
        .sort(
          (a, b) => Number(b.label === "Needs the lead") - Number(a.label === "Needs the lead"),
        ),
    }))
    .filter((g) => g.changes.length);
  return {
    id,
    goal: text(run.goal) || id,
    phase: text(run.phase),
    label: text(run.label) || text(run.phase),
    lead: thread(run.lead),
    updatedAt: text(run.updatedAt),
    stopped: text(run.stopped),
    groups,
    total: changes.length,
    landed: changes.filter((c) => c.state === "landed").length,
  };
}

export type TeamRun = NonNullable<ReturnType<typeof readRun>>;
export type TeamChange = TeamRun["groups"][number]["changes"][number];

export function leadMessage(goal: string, phase: string) {
  switch (phase) {
    case "draft":
      return `I approve the plan for ${goal}.`;
    case "active":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- This is a prompt for the lead.
      return `Stop the TeamLead run ${goal}. Start and land nothing more until I continue it.`;
    case "stopped":
      // oxlint-disable-next-line t3code/no-untranslated-copy -- This is a prompt for the lead.
      return `Continue the TeamLead run ${goal}.`;
    default:
      return null;
  }
}
