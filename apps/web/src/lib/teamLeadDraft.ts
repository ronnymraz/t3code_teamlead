import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { evaluatorPreference, teamLeadPrompt } from "@t3tools/client-runtime/teamlead";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { readLocalStorageValue } from "~/hooks/useLocalStorage";

export const evaluatorKey = (ref: ScopedProjectRef) =>
  "teamlead:evaluator:" + scopedProjectKey(ref);

export function teamLeadDraft(ref: ScopedProjectRef) {
  const model = readLocalStorageValue(
    "teamlead:model:" + scopedProjectKey(ref),
    "",
    Schema.String,
  ).trim();
  return {
    envMode: "local" as const,
    group: { id: "teamlead-v2", name: "TeamLead" },
    prompt: teamLeadPrompt(
      model,
      readLocalStorageValue(evaluatorKey(ref), "automatic", evaluatorPreference),
    ),
  };
}

export function shortcutDraft(ref: ScopedProjectRef) {
  return readLocalStorageValue("teamlead:shortcut:" + scopedProjectKey(ref), false, Schema.Boolean)
    ? teamLeadDraft(ref)
    : undefined;
}
