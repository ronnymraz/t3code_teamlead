import { type ModelSelection, ProviderInstanceId, type ServerSettings } from "@t3tools/contracts";
import { fallbackTextGenerationModelSelection } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

export const CHECK_IDS = ["C1", "C2", "C3", "C4", "C5"] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export const CHECK_TITLES: Record<CheckId, string> = {
  C1: "Worker: asks a structured question, commits the answered value",
  C2: "Reviewer: runs a test in its sandbox, moves no refs, submits a verdict",
  C3: "Reviewed by the partner: brief holds the question record, approval accepts",
  C4: "Interrupt: a stopped worker shows Interrupted and Retry starts a new attempt",
  C5: "Downstream: a dependent task starts from its accepted prerequisites",
};

export interface ModelChoice {
  readonly provider: string;
  readonly model: string;
}

export interface QualifyPlan {
  readonly subject: ModelChoice;
  readonly partner: ModelChoice;
  readonly lead: ModelChoice;
  readonly portOffset: number;
  readonly webPort: number;
  readonly serverPort: number;
  readonly out: string;
  readonly keep: boolean;
  readonly headed: boolean;
  readonly checks: ReadonlyArray<CheckId>;
  readonly timeoutMinutes: number;
}

export class QualifyUsageError extends Schema.TaggedError<QualifyUsageError>()(
  "QualifyUsageError",
  { detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const CODEX_PARTNER: ModelChoice = { provider: "codex", model: "gpt-6-luna" };
const CLAUDE_PARTNER: ModelChoice = { provider: "claudeAgent", model: "claude-haiku-5-5" };
export const DEFAULT_LEAD: ModelChoice = { provider: "claudeAgent", model: "claude-sonnet-5-5" };
// Mirrors BASE_WEB_PORT and BASE_SERVER_PORT in scripts/dev-runner.ts.
export const BASE_WEB_PORT = 6733;
export const BASE_SERVER_PORT = 14773;

/** The cheap partner from the other of the two reference providers. */
export function defaultPartner(subjectProvider: string): ModelChoice {
  return subjectProvider === CLAUDE_PARTNER.provider ? CODEX_PARTNER : CLAUDE_PARTNER;
}

export function parseChecks(value: string) {
  const text = value.trim().toLowerCase();
  if (text === "all") return [...CHECK_IDS];
  if (text === "none") return [];
  const ids = text.split(",").map((id) => id.trim().toUpperCase());
  const unknown = ids.filter((id) => !(CHECK_IDS as ReadonlyArray<string>).includes(id));
  if (unknown.length > 0 || ids.length === 0) return undefined;
  return CHECK_IDS.filter((id) => ids.includes(id));
}

/** The homes of the developer's installed apps. Nothing here may run against them. */
export const liveHomes = (homeDirectory: string, path: Path.Path) => [
  path.join(homeDirectory, ".t3"),
  path.join(homeDirectory, ".teamlead-app"),
  path.join(homeDirectory, ".t3", "teamlead"),
];

const within = (path: Path.Path, parent: string, child: string) => {
  const relative = path.relative(parent, child);
  // `..scratch` is a child named with two dots; only a `..` segment leaves the parent.
  const leaves = relative === ".." || relative.startsWith(`..${path.sep}`);
  return relative === "" || (!leaves && !path.isAbsolute(relative));
};

/**
 * Refuses an output directory that is, holds or sits inside a live home, and one that already has
 * files: the harness owns everything under it and may not mix with another run's state.
 */
export const checkOutDirectory = Effect.fn("qualify.checkOutDirectory")(function* (
  out: string,
  homeDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = path.resolve(out);
  // A symlink could point a harmless-looking path into a live home.
  const real = (target: string) =>
    fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
  const nearestExisting = Effect.fn("qualify.nearestExisting")(function* (target: string) {
    let current = target;
    while (!(yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false)))) {
      const parent = path.dirname(current);
      if (parent === current) return current;
      current = parent;
    }
    return path.join(yield* real(current), path.relative(current, target));
  });
  const candidates = [resolved, yield* nearestExisting(resolved)];
  for (const live of liveHomes(homeDirectory, path)) {
    const liveReal = yield* real(live);
    for (const candidate of candidates) {
      if (
        within(path, live, candidate) ||
        within(path, liveReal, candidate) ||
        within(path, candidate, live) ||
        within(path, candidate, liveReal)
      ) {
        return yield* new QualifyUsageError({
          detail: `Refusing --out ${out}: it overlaps the live home ${live}. Pick a scratch directory.`,
        });
      }
    }
  }
  if (yield* fs.exists(resolved).pipe(Effect.orElseSucceed(() => false))) {
    const entries = yield* fs
      .readDirectory(resolved)
      .pipe(
        Effect.mapError(
          (cause) =>
            new QualifyUsageError({ detail: `Cannot read --out ${out}: ${cause.message}` }),
        ),
      );
    if (entries.length > 0) {
      return yield* new QualifyUsageError({
        detail: `Refusing --out ${out}: it is not empty. Each run needs a new or empty directory.`,
      });
    }
  }
  return resolved;
});

export function validateModels(plan: {
  readonly subject: ModelChoice;
  readonly partner: ModelChoice;
}) {
  if (plan.subject.provider === plan.partner.provider) {
    return `The partner must use another provider than ${plan.subject.provider}: reviews here are cross-provider.`;
  }
  return undefined;
}

/**
 * The models the server's title and branch-name fallback can pick among the printed providers
 * when the lead's model is unusable or out of usage, found with the server's own selection.
 */
export function textGenerationFallbacks(
  plan: QualifyPlan,
  providerInstances: ServerSettings["providerInstances"] = {},
) {
  const printed = new Set([plan.lead.provider, plan.subject.provider, plan.partner.provider]);
  const found: Array<ModelSelection> = [];
  for (;;) {
    const next = fallbackTextGenerationModelSelection(
      providerInstances,
      (instanceId, _driver, model) =>
        printed.has(instanceId) &&
        !(instanceId === plan.lead.provider && model === plan.lead.model) &&
        !found.some(
          (selection) => selection.instanceId === instanceId && selection.model === model,
        ),
      {
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make(plan.lead.provider),
          model: plan.lead.model,
        },
      },
    );
    if (!next) return found;
    found.push(next);
  }
}

/** The plan line for titles and branch names, including the models their fallback can bill. */
export function titlesLine(plan: QualifyPlan, fallbacks: ReadonlyArray<ModelSelection>) {
  const lead = `${plan.lead.provider}/${plan.lead.model}`;
  return fallbacks.length === 0
    ? lead
    : `${lead}; if its usage runs out or it is unusable: ${fallbacks.map((selection) => `${selection.instanceId}/${selection.model}`).join(", ")}`;
}

export function describePlan(plan: QualifyPlan) {
  const label = (choice: ModelChoice) => `${choice.provider}/${choice.model}`;
  const lines = [
    `Provider under test: ${label(plan.subject)}`,
    `Partner:             ${label(plan.partner)}`,
    `Lead:                ${label(plan.lead)}`,
    `Titles and branch names: ${titlesLine(plan, textGenerationFallbacks(plan))} (providers the plan does not print are disabled for the run)`,
    `Ports:               web ${plan.webPort}, server ${plan.serverPort} (offset ${plan.portOffset}; the dev runner may move to the next free pair)`,
    `Output:              ${plan.out}`,
    `Checks:              ${plan.checks.length === 0 ? "none (setup and teardown only)" : plan.checks.join(", ")}`,
    `Timeout:             ${plan.timeoutMinutes} minutes for the team`,
    `Keep server after:   ${plan.keep ? "yes, until Ctrl-C" : "no"}`,
  ];
  if (plan.checks.length === 0) {
    lines.push("", "Models called: none. No lead message is sent.");
  } else {
    lines.push(
      "",
      "Models called (real, billed to the signed-in accounts):",
      `  ${label(plan.lead)}: lead, plans and coordinates the team; writes thread titles and branch names`,
      `  ${label(plan.subject)}: workers for tasks history, readme and slow; reviewer of label`,
      `  ${label(plan.partner)}: worker for task label; reviewer of history, readme and slow`,
      ...textGenerationFallbacks(plan).map(
        (selection) =>
          `  ${selection.instanceId}/${selection.model}: thread titles and branch names when the lead's model is unusable or out of usage`,
      ),
    );
  }
  return lines.join("\n");
}
