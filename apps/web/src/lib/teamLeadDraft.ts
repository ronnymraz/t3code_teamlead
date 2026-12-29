import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { readLocalStorageValue } from "~/hooks/useLocalStorage";

export function teamLeadDraft(ref: ScopedProjectRef) {
  const model = readLocalStorageValue(
    "teamlead:model:" + scopedProjectKey(ref),
    "",
    Schema.String,
  ).trim();
  return {
    envMode: "local" as const,
    group: { id: "teamlead-v2", name: "TeamLead" },
    prompt: "$teamlead-v2 " + (model ? "Preferred worker model and effort: " + model + ". " : ""),
  };
}

export function shortcutDraft(ref: ScopedProjectRef) {
  return readLocalStorageValue("teamlead:shortcut:" + scopedProjectKey(ref), false, Schema.Boolean)
    ? teamLeadDraft(ref)
    : undefined;
}
