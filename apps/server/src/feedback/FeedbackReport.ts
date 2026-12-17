import { AgentFeedbackKind, AgentFeedbackTrace } from "@t3tools/contracts";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "T3 tool name, `t3` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `t3_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in T3 Code under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `t3 feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `t3 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "teamlead-app feedback cli";

/** Listed `t3` command paths a report may name. */
const T3_CLI_COMMANDS: ReadonlyArray<string> = [
  "teamlead-app",
  "teamlead-app help",
  "teamlead-app serve",
  "teamlead-app app",
  "teamlead-app pair",
  "teamlead-app auth",
  "teamlead-app auth connect-device",
  "teamlead-app auth connect-device approve",
  "teamlead-app auth connect-device list",
  "teamlead-app auth connect-device revoke",
  "teamlead-app auth pairing",
  "teamlead-app auth pairing create",
  "teamlead-app auth pairing list",
  "teamlead-app auth pairing revoke",
  "teamlead-app auth session",
  "teamlead-app auth session issue",
  "teamlead-app auth session list",
  "teamlead-app auth session revoke",
  "teamlead-app environment",
  "teamlead-app environment name",
  "teamlead-app environment link",
  "teamlead-app environment list",
  "teamlead-app environment unlink",
  "teamlead-app mcp",
  "teamlead-app mcp url",
  "teamlead-app browser",
  "teamlead-app browser open",
  "teamlead-app browser setup",
  "teamlead-app project",
  "teamlead-app project add",
  "teamlead-app project remove",
  "teamlead-app project rename",
  "teamlead-app thread",
  "teamlead-app thread list",
  "teamlead-app thread start",
  "teamlead-app thread send",
  "teamlead-app thread show",
  "teamlead-app thread configure",
  "teamlead-app feedback",
  "teamlead-app feedback list",
  "teamlead-app workflow",
  "teamlead-app workflow start",
  "teamlead-app workflow list",
  "teamlead-app workflow show",
  "teamlead-app workflow resume",
  "teamlead-app workflow cancel",
  "teamlead-app workflow signal",
  "teamlead-app workflow withdraw",
  "teamlead-app workflow questions",
  "teamlead-app workflow hooks",
  "teamlead-app workflow store",
  "teamlead-app workflow store list",
  "teamlead-app workflow store set",
  "teamlead-app workflow store delete",
  "teamlead-app up",
  "teamlead-app status",
  "teamlead-app service",
  "teamlead-app service install",
  "teamlead-app service restart",
  "teamlead-app service uninstall",
  "teamlead-app service status",
  "teamlead-app service protect",
  "teamlead-app update",
  "teamlead-app install",
  "teamlead-app uninstall",
  "teamlead-app theme",
  "teamlead-app theme set",
  "teamlead-app theme clear",
  "teamlead-app theme show",
  "teamlead-app trace",
  "teamlead-app trace summary",
  "teamlead-app doctor",
  "teamlead-app policy",
  "teamlead-app policy show",
  "teamlead-app policy check",
  "teamlead-app policy templates",
  "teamlead-app policy settings",
  "teamlead-app triage",
  "teamlead-app connect",
  "teamlead-app connect link",
  "teamlead-app connect login",
  "teamlead-app connect logout",
  "teamlead-app connect publish",
  "teamlead-app connect request",
  "teamlead-app connect request status",
  "teamlead-app connect request cancel",
  "teamlead-app connect status",
  "teamlead-app connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t3-code-direct` for T3 tools it keeps out of Code Mode.
const T3_PREFIX = /^(?:mcp[-_]{1,2})?t3[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered T3 tool however a provider prefixed it, else undefined. */
export const resolveT3ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT3McpToolId(name) ?? name.replace(T3_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t3-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t3-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a T3 tool, a `t3` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (T3_CLI_COMMANDS.includes(subject)) return subject;
  return resolveT3ToolName(subject, toolNames) ?? "general";
};
