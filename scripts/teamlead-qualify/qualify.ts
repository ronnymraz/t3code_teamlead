#!/usr/bin/env node
// Qualifies one provider/model for TeamLead in the real app: a scratch dev server, a demo
// repository, one lead session and five checks, reported as PASS/FAIL/SKIP with evidence.
// See docs/operations/07_teamlead-provider-qualification.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { TeamleadScope } from "@t3tools/contracts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

import {
  environmentId,
  makeApp,
  makeDatabase,
  rpcClient,
  startServer,
  type Teardown,
  writeInitialSettings,
} from "./app.ts";
import { launchBrowser } from "./browser.ts";
import { driveTeam, judgeTeam, planMismatches, type TeamContext } from "./checks.ts";
import { createDemoRepository, leadRequest } from "./demo.ts";
import {
  BASE_SERVER_PORT,
  BASE_WEB_PORT,
  CHECK_IDS,
  checkOutDirectory,
  DEFAULT_LEAD,
  defaultPartner,
  describePlan,
  textGenerationFallbacks,
  titlesLine,
  parseChecks,
  type QualifyPlan,
  QualifyUsageError,
  validateModels,
} from "./options.ts";
import { QualifyError, runOk } from "./process.ts";
import {
  type CheckResult,
  type Evidence,
  failed,
  encodePretty,
  type Report,
  reportPassed,
  skipped,
  writeReport,
} from "./report.ts";

class QualifyFailedError extends Schema.TaggedError<QualifyFailedError>()("QualifyFailedError", {
  report: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Qualification failed. See ${this.report}`;
  }
}

const PortOffset = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3000 }));
const Minutes = Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 240 }));

const flags = {
  provider: Flag.String("provider").pipe(
    Flag.withDescription(
      "Provider instance id under test, such as codex, claudeAgent or opencode.",
    ),
  ),
  model: Flag.String("model").pipe(
    Flag.withDescription("Model id under test. Use the provider's cheapest model."),
  ),
  partnerProvider: Flag.String("partner-provider").pipe(
    Flag.withDescription(
      "Provider of the partner that works and reviews beside the provider under test. Defaults to claudeAgent, or codex when testing claudeAgent.",
    ),
    Flag.optional,
  ),
  partnerModel: Flag.String("partner-model").pipe(
    Flag.withDescription("Partner model. Defaults to claude-haiku-5-5 or gpt-6-luna."),
    Flag.optional,
  ),
  leadProvider: Flag.String("lead-provider").pipe(
    Flag.withDescription(`Provider of the lead. Defaults to ${DEFAULT_LEAD.provider}.`),
    Flag.withDefault(DEFAULT_LEAD.provider),
  ),
  leadModel: Flag.String("lead-model").pipe(
    Flag.withDescription(`Model of the lead. Defaults to ${DEFAULT_LEAD.model}.`),
    Flag.withDefault(DEFAULT_LEAD.model),
  ),
  portOffset: Flag.Int("port-offset").pipe(
    Flag.withSchema(PortOffset),
    Flag.withDescription(
      `Dev port offset: web ${BASE_WEB_PORT}+n, server ${BASE_SERVER_PORT}+n. Pick one no other dev server uses.`,
    ),
    Flag.withDefault(600),
  ),
  out: Flag.String("out").pipe(
    Flag.withDescription(
      "New or empty directory for the scratch home, demo repository, screenshots and report. Defaults to a new temporary directory.",
    ),
    Flag.optional,
  ),
  checks: Flag.String("checks").pipe(
    Flag.withDescription(
      `Checks to run: all, none (setup and teardown only, no model is called) or a list such as C1,C4. Checks: ${CHECK_IDS.join(", ")}.`,
    ),
    Flag.withDefault("all"),
  ),
  timeout: Flag.Int("timeout").pipe(
    Flag.withSchema(Minutes),
    Flag.withDescription("Minutes the team may take after the plan is approved."),
    Flag.withDefault(60),
  ),
  keep: Flag.Boolean("keep").pipe(
    Flag.withDescription(
      "Leave the server, home and browser state up after the report, until Ctrl-C.",
    ),
    Flag.withDefault(false),
  ),
  headed: Flag.Boolean("headed").pipe(
    Flag.withDescription("Show the browser window."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print the plan and the models it would call, then exit."),
    Flag.withDefault(false),
  ),
};

interface Flags {
  readonly provider: string;
  readonly model: string;
  readonly partnerProvider: Option.Option<string>;
  readonly partnerModel: Option.Option<string>;
  readonly leadProvider: string;
  readonly leadModel: string;
  readonly portOffset: number;
  readonly out: Option.Option<string>;
  readonly checks: string;
  readonly timeout: number;
  readonly keep: boolean;
  readonly headed: boolean;
  readonly dryRun: boolean;
}

const Checkout = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("../..", import.meta.url))),
);

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const resolvePlan = Effect.fn("qualify.resolvePlan")(function* (input: Flags) {
  const checks = parseChecks(input.checks);
  if (checks === undefined) {
    return yield* new QualifyUsageError({
      detail: `Unknown --checks ${input.checks}. Use all, none or a list of ${CHECK_IDS.join(", ")}.`,
    });
  }
  const fallback = defaultPartner(input.provider);
  const subject = { provider: input.provider, model: input.model };
  const partner = {
    provider: Option.getOrElse(input.partnerProvider, () => fallback.provider),
    model: Option.getOrElse(input.partnerModel, () =>
      Option.isSome(input.partnerProvider) ? "" : fallback.model,
    ),
  };
  if (partner.model === "") {
    return yield* new QualifyUsageError({ detail: "--partner-provider needs --partner-model." });
  }
  const invalid = validateModels({ subject, partner });
  if (invalid) return yield* new QualifyUsageError({ detail: invalid });
  return {
    subject,
    partner,
    lead: { provider: input.leadProvider, model: input.leadModel },
    portOffset: input.portOffset,
    webPort: BASE_WEB_PORT + input.portOffset,
    serverPort: BASE_SERVER_PORT + input.portOffset,
    out: Option.getOrElse(input.out, () => "(a new temporary directory)"),
    keep: input.keep,
    headed: input.headed,
    checks,
    timeoutMinutes: input.timeout,
  } satisfies QualifyPlan;
});

/** Everything between the first scratch file and the report: one scope, torn down on any exit. */
const session = Effect.fn("qualify.session")(function* (
  plan: QualifyPlan,
  record: {
    readonly checkout: string;
    readonly setup: Array<Evidence>;
    readonly shots: Array<string>;
    readonly timeline: Array<{ readonly at: string; readonly text: string }>;
    readonly teardown: Ref.Ref<Teardown | undefined>;
    readonly writeKeptReport: (
      checks: ReadonlyArray<CheckResult>,
    ) => Effect.Effect<void, never, FileSystem.FileSystem | Path.Path>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const note = (label: string, value: string) => record.setup.push({ label, value });
  const home = path.join(plan.out, "home");
  const shotsDir = path.join(plan.out, "shots");
  yield* fs.makeDirectory(shotsDir, { recursive: true });

  const demo = yield* createDemoRepository(plan.out);
  note("demo repository", `${demo.repo} at ${demo.head}, origin ${demo.origin}`);
  yield* writeInitialSettings(home, plan.lead);
  const server = yield* startServer({
    checkout: record.checkout,
    home,
    portOffset: plan.portOffset,
    logFile: path.join(plan.out, "server.log"),
    teardown: record.teardown,
  });
  note(
    "server",
    `PID ${server.pid}, web ${server.webOrigin}, API ${server.serverOrigin}, home ${home}`,
  );
  note("server log", server.logFile);
  const app = makeApp(record.checkout, server);
  const added = yield* app.addProject(demo.repo);
  note("project add", added.stdout.trim());
  const environment = yield* environmentId(server.webOrigin);
  note("environment", environment);

  const ui = yield* launchBrowser({ headed: plan.headed, shots: shotsDir });
  yield* ui.pair(yield* app.pairingUrl);
  note("paired browser", `opened ${ui.url()}`);
  const modelLabel = yield* ui.openTeamleadDraft(server.webOrigin);
  note("TeamLead draft model", modelLabel);
  record.shots.push(yield* ui.shot("teamlead-draft"));

  // Every outcome below, including --checks none and a refused plan, honors --keep.
  const runTeam = Effect.fn("qualify.runTeam")(function* () {
    const rpc = yield* rpcClient(app, server);
    const printed = new Set([plan.lead.provider, plan.subject.provider, plan.partner.provider]);
    // Titles and branch names fall back to any enabled provider when the lead's model is
    // unusable, so every provider the plan does not print is disabled before the first message.
    const unprinted = (yield* rpc.config).providers.filter(
      (provider) => provider.enabled && !printed.has(provider.instanceId),
    );
    for (const provider of unprinted) {
      const current = (yield* rpc.config).settings.providerInstances[provider.instanceId];
      yield* rpc.disableProvider(provider.instanceId, current ?? { driver: provider.driver });
    }
    const config = yield* rpc.config;
    const writer = config.settings.sourceControlWriterModelSelection;
    const titles = config.settings.textGenerationModelSelection;
    const offPlan = (selection: { readonly instanceId: string; readonly model: string } | null) =>
      !!selection &&
      (selection.instanceId !== plan.lead.provider || selection.model !== plan.lead.model);
    const stillEnabled = config.providers.filter(
      (provider) => provider.enabled && !printed.has(provider.instanceId),
    );
    if (offPlan(titles) || offPlan(writer) || stillEnabled.length > 0) {
      return yield* new QualifyError({
        message: `Titles and branch names could reach a provider outside the plan (titles ${titles.instanceId}/${titles.model}, branch names ${writer ? `${writer.instanceId}/${writer.model}` : "same as titles"}, still enabled outside the plan: ${stillEnabled.map((provider) => provider.instanceId).join(", ") || "none"}). No lead message was sent.`,
      });
    }
    note(
      "titles and branch names",
      `${titlesLine(plan, textGenerationFallbacks(plan, config.settings.providerInstances))}; disabled for the run: ${unprinted.map((provider) => provider.instanceId).join(", ") || "none"}`,
    );
    // The composer falls back to another model when the printed one is unknown, so check
    // its selection before anything is sent rather than only the thread afterwards.
    const leadProvider = config.providers.find(
      (provider) => provider.instanceId === plan.lead.provider,
    );
    const leadOption = leadProvider?.models.find((model) => model.slug === plan.lead.model);
    if (!leadProvider || !leadOption) {
      return yield* new QualifyError({
        message: `The server offers no lead model ${plan.lead.provider}/${plan.lead.model} (${leadProvider ? `${plan.lead.provider} offers ${leadProvider.models.map((model) => model.slug).join(", ") || "none"}` : `no provider ${plan.lead.provider}`}). No lead message was sent.`,
      });
    }
    if (modelLabel !== leadOption.name && !modelLabel.startsWith(`${leadOption.name}, `)) {
      return yield* new QualifyError({
        message: `The TeamLead composer shows ${modelLabel}, not ${leadOption.name} (${plan.lead.provider}/${plan.lead.model}). No lead message was sent.`,
      });
    }
    note("lead model selected", `${leadOption.name} (${plan.lead.provider}/${plan.lead.model})`);
    if (plan.checks.length === 0) {
      return CHECK_IDS.map((id) =>
        skipped(id, "not selected (--checks none): no lead message sent"),
      );
    }

    const leadUrl = yield* ui.sendLeadRequest(leadRequest(plan.subject, plan.partner));
    note("lead thread", leadUrl);
    record.timeline.push({ at: yield* now, text: "lead request sent" });
    const leadThreadId = new URL(leadUrl).pathname.split("/").at(-1) ?? "";
    const leadModel = yield* app.threadModel(leadThreadId);
    note("lead model", `${leadModel.instanceId}/${leadModel.model}`);
    if (leadModel.instanceId !== plan.lead.provider || leadModel.model !== plan.lead.model) {
      return yield* new QualifyError({
        message: `The lead runs ${leadModel.instanceId}/${leadModel.model}, not ${plan.lead.provider}/${plan.lead.model}.`,
      });
    }
    const scope: TeamleadScope = {
      environmentId: EnvironmentId.make(environment),
      leadThreadId: ThreadId.make(leadThreadId),
    };
    yield* ui.waitForApproveButton(leadUrl, 15 * 60_000);
    record.shots.push(yield* ui.shot("proposal"));
    const proposal = (yield* rpc.snapshot(scope)).session;
    const version = proposal?.proposedPlanVersion ?? proposal?.planVersion;
    if (version === undefined) {
      return yield* new QualifyError({
        message: "The panel offers a plan but the session has none.",
      });
    }
    const proposed = yield* rpc.plan(scope, version);
    const planFile = path.join(plan.out, "plan.json");
    yield* fs.writeFileString(planFile, `${yield* encodePretty(proposed)}\n`);
    note("proposed plan", `v${version}, ${planFile}`);
    const problems = planMismatches(proposed, plan.subject, plan.partner);
    if (problems.length > 0) {
      const reason = `the lead's plan does not match the harness request, so it was not approved: ${problems.join("; ")}`;
      return plan.checks.map((id) => failed(id, reason, [{ label: "plan", value: planFile }]));
    }
    yield* ui.approve();
    record.timeline.push({ at: yield* now, text: `plan v${version} approved` });
    record.shots.push(yield* ui.shot("approved"));
    // The button applies whatever is proposed when it is clicked, which may be a later revision.
    const started = (yield* rpc.snapshot(scope)).session;
    if (started?.planVersion !== version) {
      const reason = `the plan in force after approval is v${started?.planVersion ?? "none"}, not the checked v${version}`;
      return plan.checks.map((id) => failed(id, reason, [{ label: "plan", value: planFile }]));
    }

    const ctx: TeamContext = {
      plan,
      ui,
      app,
      rpc,
      db: makeDatabase(home, path),
      scope,
      leadUrl,
      webOrigin: server.webOrigin,
      repo: demo.repo,
      verifyDir: path.join(plan.out, "verify"),
      titles: new Map(proposed.tasks.map((task) => [task.taskId, task.title])),
      timeline: record.timeline,
    };
    const driven = yield* driveTeam(ctx);
    yield* ui.openLead(leadUrl).pipe(Effect.ignore);
    record.shots.push(yield* ui.shot("final-panel").pipe(Effect.orElseSucceed(() => "")));
    return yield* judgeTeam(ctx, driven);
  });
  const results: ReadonlyArray<CheckResult> = yield* runTeam();
  if (plan.keep) {
    yield* record.writeKeptReport(results);
    const pairing = yield* app.pairingUrl;
    yield* Console.log(
      `\nKept running for inspection. Open ${pairing} in a browser.\nPress Ctrl-C to stop the server.`,
    );
    return yield* Effect.never;
  }
  return results;
});

const qualify = Effect.fn("qualify")(function* (input: Flags) {
  const fs = yield* FileSystem.FileSystem;
  const resolved = yield* resolvePlan(input);
  if (input.dryRun) {
    yield* Console.log(describePlan(resolved));
    yield* Console.log("\nDry run: nothing was started.");
    return;
  }
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const out = Option.isSome(input.out)
    ? yield* checkOutDirectory(input.out.value, homeDirectory)
    : yield* fs.makeTempDirectory({ prefix: "teamlead-qualify-" });
  if (Option.isNone(input.out)) yield* checkOutDirectory(out, homeDirectory);
  yield* fs.makeDirectory(out, { recursive: true });
  const plan = { ...resolved, out };
  yield* Console.log(describePlan(plan));
  const checkout = yield* Checkout;
  const appSha = (yield* runOk("git", ["rev-parse", "HEAD"], { cwd: checkout })).stdout.trim();
  const startedAt = yield* now;
  const setup: Array<Evidence> = [{ label: "app checkout", value: `${checkout} at ${appSha}` }];
  const shots: Array<string> = [];
  const timeline: Array<{ readonly at: string; readonly text: string }> = [];
  const teardown = yield* Ref.make<Teardown | undefined>(undefined);
  const makeReport = (
    checks: ReadonlyArray<CheckResult>,
    setupError: string | undefined,
    torn: Report["teardown"],
  ) =>
    Effect.map(now, (finishedAt): Report => ({
      provider: plan.subject.provider,
      model: plan.subject.model,
      partner: plan.partner,
      lead: plan.lead,
      titles: titlesLine(plan, textGenerationFallbacks(plan)),
      appSha,
      startedAt,
      finishedAt,
      out,
      setup,
      setupScreenshots: shots,
      setupError,
      checks,
      timeline,
      teardown: torn,
    }));
  const outcome = yield* Effect.scoped(
    session(plan, {
      checkout,
      setup,
      shots,
      timeline,
      teardown,
      writeKeptReport: (checks) =>
        makeReport(checks, undefined, "kept running").pipe(
          Effect.flatMap(writeReport),
          Effect.flatMap((files) => Console.log(`Report: ${files.markdown}`)),
          Effect.ignore,
        ),
    }),
  ).pipe(Effect.result);
  const setupError = outcome._tag === "Failure" ? outcome.failure.message : undefined;
  const checks =
    outcome._tag === "Success"
      ? outcome.success
      : plan.checks.map((id) => failed(id, `setup failed: ${setupError}`));
  const report = yield* makeReport(checks, setupError, yield* Ref.get(teardown));
  const files = yield* writeReport(report);
  for (const check of report.checks) {
    yield* Console.log(`${check.id} ${check.status}: ${check.reason}`);
  }
  if (setupError !== undefined) yield* Console.log(`Setup failed: ${setupError}`);
  yield* Console.log(`Report: ${files.markdown}`);
  if (!reportPassed(report)) return yield* new QualifyFailedError({ report: files.markdown });
});

export const qualifyCommand = Command.make("teamlead-qualify", flags).pipe(
  Command.withDescription(
    "Qualify one provider/model for TeamLead in the real app and write a pass/fail report. Calls real models unless --dry-run or --checks none.",
  ),
  Command.withHandler((input) =>
    qualify(input).pipe(
      Effect.tapError((error) =>
        error._tag === "QualifyUsageError" || error._tag === "QualifyFailedError"
          ? Console.error(error.message)
          : Effect.void,
      ),
    ),
  ),
);

if (import.meta.main) {
  Command.run(qualifyCommand, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer)),
    NodeRuntime.runMain,
  );
}
