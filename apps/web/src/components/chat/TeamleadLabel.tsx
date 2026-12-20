import { useAtomValue } from "@effect/atom-react";
import type { TeamleadScope } from "@t3tools/contracts";
import { correctionStep } from "@t3tools/shared/teamleadProgress";
import type { teamleadEnvironment } from "~/state/teamlead";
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

export function TeamleadCorrectionStatus({
  leads,
  scope,
}: {
  leads: typeof teamleadEnvironment;
  scope: TeamleadScope;
}) {
  const gt = useGT();
  const status = useAtomValue(leads.teamAtom(scope), (team) => {
    if (team?.status !== "live" || team.session.halted || !team.plan) return;
    for (const { task, state, attempt, spec } of team.tasks) {
      const d = task.diagnosis;
      if (!d || task.acceptedResult || spec?.cancelled) continue;
      if (d.blocker || task.retryHeld) return "blocked";
      if (state?.kind === "user") continue;
      if (
        d.requested &&
        d.attemptId === attempt?.attemptId &&
        task.reviewGate?.status === "running"
      )
        return "diagnose";
      if (state?.kind === "lead" && state.decision === "limit") return "limit";
      const step = correctionStep(task);
      if (step === "reassess" || step === "diagnose") return step;
      if (state?.kind === "retrying") return "retry";
    }
  });
  if (!status) return null;
  const labels = {
    blocked: gt`Automatic retry blocked`,
    diagnose: gt`Independent diagnosis`,
    reassess: gt`Lead reassessment`,
    retry: gt`Retry scheduled`,
    limit: gt`Correction limit reached`,
  };
  return (
    <span
      role="status"
      className="ms-1.5 max-w-40 truncate text-xs text-muted-foreground @max-[32rem]/breadcrumb:sr-only"
    >
      {labels[status]}
    </span>
  );
}
