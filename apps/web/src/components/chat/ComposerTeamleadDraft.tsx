import { mSource, msg } from "gt-react";
import { UsersIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export function teamleadServerOutdatedCopy(environmentLabel: string, resolve: MessageResolver) {
  return {
    title: resolve(msg("This server cannot start a TeamLead lead")),
    description: resolve(
      msg`Update TeamLead on ${{ host: environmentLabel }} to send this as a lead, or remove the TeamLead role to send an ordinary thread.`,
    ),
  };
}

export function teamleadMultipleModelsCopy(resolve: MessageResolver) {
  return {
    title: resolve(msg("A TeamLead lead uses one model")),
    description: resolve(
      msg("Choose one model, or remove the TeamLead role to send to several models."),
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
    wrapDescription: true,
    icon: <UsersIcon />,
    dismissLabel: resolve(msg("Remove the TeamLead role")),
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
    title: resolve(msg("Sends as a TeamLead lead")),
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
