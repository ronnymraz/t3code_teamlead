import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import type { Teardown } from "./app.ts";
import { CHECK_TITLES, type CheckId, type ModelChoice } from "./options.ts";
import type { CommandRecord } from "./process.ts";

export const encodePretty = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

export type CheckStatus = "PASS" | "FAIL" | "SKIP";

export interface Evidence {
  readonly label: string;
  readonly value: string;
}

export interface CheckResult {
  readonly id: CheckId;
  readonly title: string;
  readonly status: CheckStatus;
  readonly reason: string;
  readonly evidence: ReadonlyArray<Evidence>;
  readonly commands: ReadonlyArray<CommandRecord>;
  readonly screenshots: ReadonlyArray<string>;
}

/** Collects one check's evidence; the first failed criterion is the check's reason. */
export class CheckBuilder {
  readonly evidence: Array<Evidence> = [];
  readonly commands: Array<CommandRecord> = [];
  readonly screenshots: Array<string> = [];
  readonly failures: Array<string> = [];

  readonly id: CheckId;

  constructor(id: CheckId) {
    this.id = id;
  }

  note(label: string, value: unknown) {
    this.evidence.push({ label, value: typeof value === "string" ? value : String(value) });
  }

  command(record: CommandRecord) {
    this.commands.push(record);
  }

  screenshot(file: string | undefined) {
    if (file !== undefined) this.screenshots.push(file);
  }

  /** Records a criterion; returns whether it held. */
  expect(ok: boolean, criterion: string) {
    this.evidence.push({ label: ok ? "ok" : "FAILED", value: criterion });
    if (!ok) this.failures.push(criterion);
    return ok;
  }

  fail(reason: string) {
    this.failures.push(reason);
    this.evidence.push({ label: "FAILED", value: reason });
  }

  result(passReason: string): CheckResult {
    return {
      id: this.id,
      title: CHECK_TITLES[this.id],
      status: this.failures.length === 0 ? "PASS" : "FAIL",
      reason: this.failures.length === 0 ? passReason : this.failures.join("; "),
      evidence: this.evidence,
      commands: this.commands,
      screenshots: this.screenshots,
    };
  }
}

export function skipped(id: CheckId, reason: string): CheckResult {
  return {
    id,
    title: CHECK_TITLES[id],
    status: "SKIP",
    reason,
    evidence: [],
    commands: [],
    screenshots: [],
  };
}

export function failed(id: CheckId, reason: string, evidence: ReadonlyArray<Evidence> = []) {
  return { ...skipped(id, reason), status: "FAIL" as const, evidence };
}

export interface Report {
  readonly provider: string;
  readonly model: string;
  readonly partner: ModelChoice;
  readonly lead: ModelChoice;
  readonly titles: string;
  readonly appSha: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly out: string;
  readonly setup: ReadonlyArray<Evidence>;
  readonly setupScreenshots: ReadonlyArray<string>;
  readonly setupError: string | undefined;
  readonly checks: ReadonlyArray<CheckResult>;
  readonly timeline: ReadonlyArray<{ readonly at: string; readonly text: string }>;
  readonly teardown: Teardown | "kept running" | undefined;
}

/**
 * A run fails, whatever its checks said, when a process of its server tree outlived the stop
 * and a 10s wait, or a port stayed in use.
 */
export const teardownClean = (teardown: Report["teardown"]) =>
  teardown === "kept running" ||
  (teardown !== undefined &&
    teardown.survivorsAfterStop.length === 0 &&
    teardown.leftAfterKill.length === 0 &&
    teardown.ports.every((port) => port.free));

export const reportPassed = (report: Report) =>
  report.setupError === undefined &&
  teardownClean(report.teardown) &&
  report.checks.every((check) => check.status !== "FAIL");

const fence = (text: string) => ["```", text.replaceAll("```", "'''"), "```"].join("\n");

export function renderReport(report: Report) {
  const lines = [
    `# TeamLead provider qualification: ${report.provider}/${report.model}`,
    "",
    `- Result: **${reportPassed(report) ? "PASS" : "FAIL"}**`,
    `- Partner: ${report.partner.provider}/${report.partner.model}`,
    `- Lead: ${report.lead.provider}/${report.lead.model}`,
    `- Titles and branch names: ${report.titles}`,
    `- App commit: ${report.appSha}`,
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Output: ${report.out}`,
    "",
    "| Check | Status | Reason |",
    "| --- | --- | --- |",
    ...report.checks.map(
      (check) =>
        `| ${check.id} ${check.title} | ${check.status} | ${check.reason.replaceAll("|", "\\|").replaceAll("\n", " ")} |`,
    ),
    "",
    "## Setup",
    "",
    ...(report.setupError === undefined ? [] : [`Setup failed: ${report.setupError}`, ""]),
    ...report.setup.map((entry) => `- ${entry.label}: ${entry.value}`),
    ...report.setupScreenshots.map((file) => `- screenshot: ${file}`),
    "",
  ];
  for (const check of report.checks) {
    lines.push(`## ${check.id}: ${check.title}`, "", `${check.status}: ${check.reason}`, "");
    for (const entry of check.evidence) lines.push(`- ${entry.label}: ${entry.value}`);
    for (const file of check.screenshots) lines.push(`- screenshot: ${file}`);
    for (const command of check.commands) {
      lines.push(
        "",
        `\`${command.command}\` in \`${command.cwd}\` exited ${command.exitCode}`,
        "",
        fence(command.output || "(no output)"),
      );
    }
    lines.push("");
  }
  lines.push("## Teardown", "", `Clean: ${teardownClean(report.teardown) ? "yes" : "no"}`, "");
  if (report.teardown === undefined) lines.push("Not recorded.");
  else if (report.teardown === "kept running") lines.push("Server kept running (--keep).");
  else {
    const t = report.teardown;
    lines.push(
      `- Server root PID ${t.rootPid}, ${t.treePids.length} descendants: ${t.treePids.join(", ") || "none"}`,
      `- Exited during the 10s wait after the stop signal: ${t.exitedDuringWait.join(", ") || "none"}`,
      `- Still running 10s after the stop signal: ${t.survivorsAfterStop.join(", ") || "none"}`,
      `- Still running after SIGKILL of those: ${t.leftAfterKill.join(", ") || "none"}`,
      ...t.ports.map((p) => `- Port ${p.port}: ${p.free ? "free" : "in use"}`),
      `- Processes still naming the scratch home: ${t.strays.length === 0 ? "none" : t.strays.join("; ")}`,
    );
  }
  lines.push("", "## Timeline", "");
  for (const entry of report.timeline) lines.push(`- ${entry.at} ${entry.text}`);
  return `${lines.join("\n")}\n`;
}

export const writeReport = Effect.fn("qualify.writeReport")(function* (report: Report) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(
    path.join(report.out, "report.json"),
    `${yield* encodePretty(report)}\n`,
  );
  yield* fs.writeFileString(path.join(report.out, "report.md"), renderReport(report));
  return {
    json: path.join(report.out, "report.json"),
    markdown: path.join(report.out, "report.md"),
  };
});
