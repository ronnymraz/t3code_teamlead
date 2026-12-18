import { T, useGT } from "gt-react";
import { UsersIcon } from "lucide-react";

import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Marks a thread started as a Teamlead lead: a badge, or only its icon where room is short. */
export function TeamleadLabel({ compact = false }: { readonly compact?: boolean }) {
  const gt = useGT();
  const description = gt`TeamLead lead: plans the work with you and runs tasks in worker threads.`;
  if (compact) {
    return (
      <SharedTooltipTrigger
        render={
          <span
            role="img"
            aria-label={gt`TeamLead lead`}
            data-testid="teamlead-label"
            className="inline-flex shrink-0 items-center"
          />
        }
        side="top"
        label={description}
      >
        <UsersIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </SharedTooltipTrigger>
    );
  }
  return (
    <SharedTooltipTrigger
      render={<Badge variant="info" size="sm" data-testid="teamlead-label" />}
      label={description}
    >
      <UsersIcon aria-hidden />
      <span className="@max-[16rem]/breadcrumb:sr-only">
        <T>TeamLead</T>
      </span>
    </SharedTooltipTrigger>
  );
}
