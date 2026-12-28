import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import * as Schema from "effect/Schema";
import { getLocalStorageItem } from "~/hooks/useLocalStorage";

export function teamLeadDraft(model: string) {
  return {
    envMode: "local" as const,
    group: { id: "teamlead-v2", name: "TeamLead" },
    prompt:
      "$teamlead-v2 " +
      (model.trim() ? "Preferred worker model and effort: " + model.trim() + ". " : ""),
  };
}
export function shortcutDraft(ref: ScopedProjectRef) {
  const key = scopedProjectKey(ref);
  if (!getLocalStorageItem("teamlead:shortcut:" + key, Schema.Boolean)) return undefined;
  return teamLeadDraft(getLocalStorageItem("teamlead:model:" + key, Schema.String) ?? "");
}
