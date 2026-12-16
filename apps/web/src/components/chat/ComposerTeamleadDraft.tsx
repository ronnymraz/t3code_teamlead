import { mSource, msg } from "gt-react";
import { UsersIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Why a lead draft cannot be sent as it stands, or null when it can. */
export function teamleadDraftSendBlock(input: {
  readonly serverSupportsLeads: boolean;
  readonly multipleModels: boolean;
}): "server-outdated" | "multiple-models" | null {
  if (!input.serverSupportsLeads) return "server-outdated";
  if (input.multipleModels) return "multiple-models";
  return null;
}

export function teamleadServerOutdatedCopy(environmentLabel: string, resolve: MessageResolver) {
  return {
    title: resolve(msg("This server cannot start a Teamlead lead")),
    description: resolve(
      msg`Update T3 Code on ${{ host: environmentLabel }} to send this as a lead, or remove the Teamlead role to send an ordinary thread.`,
    ),
  };
}

export function teamleadMultipleModelsCopy(resolve: MessageResolver) {
  return {
    title: resolve(msg("A Teamlead lead uses one model")),
    description: resolve(
      msg("Choose one model, or remove the Teamlead role to send to several models."),
    ),
  };
}

/** The lead draft's role, shown above the composer until the first send and removable there. */
export function teamleadDraftBannerItem(
  input: {
    readonly serverSupportsLeads: boolean;
    readonly isGitRepo: boolean | undefined;
    readonly environmentLabel: string;
    readonly onRemove: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const shared = {
    id: "teamlead-draft",
    icon: <UsersIcon />,
    dismissLabel: resolve(msg("Remove the Teamlead role")),
    onDismiss: input.onRemove,
  };
  if (!input.serverSupportsLeads) {
    return {
      ...shared,
      variant: "warning",
      ...teamleadServerOutdatedCopy(input.environmentLabel, resolve),
    };
  }
  return {
    ...shared,
    variant: input.isGitRepo === false ? "warning" : "info",
    title: resolve(msg("Sends as a Teamlead lead")),
    description:
      input.isGitRepo === false
        ? resolve(
            msg(
              "This folder is not a Git repository, so the lead's workers cannot run in separate worktrees.",
            ),
          )
        : resolve(
            msg(
              "The lead plans the work with you and runs tasks in worker threads. The model, base checkout and permissions below apply to the lead.",
            ),
          ),
  };
}
