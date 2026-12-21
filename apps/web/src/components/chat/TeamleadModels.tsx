import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import { formatSelectedEffort } from "@t3tools/client-runtime/state/thread-execution";
import type {
  ModelSelection,
  NodeId,
  ServerProvider,
  TeamleadAttempt,
  TeamleadModelChoice,
  TeamleadStoredPlan,
  TeamleadTask,
  TeamleadTaskId,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import { useGT } from "gt-react";

function ModelRow({
  role,
  choice,
  selection,
  providers,
  lead = false,
  why,
}: {
  role: string;
  choice: TeamleadModelChoice | undefined;
  selection: ModelSelection | undefined;
  providers: readonly ServerProvider[] | null;
  lead?: boolean;
  why?: string | undefined;
}) {
  const gt = useGT();
  const provider = providers?.find((p) => p.instanceId === choice?.providerInstanceId);
  const catalog = (slug: string) =>
    provider?.models.find((m) => m.slug === slug) ??
    provider?.models.find((m) =>
      m.aliases?.some((alias) => alias.toLowerCase() === slug.toLowerCase()),
    );
  const model = choice && catalog(choice.model);
  const descriptors = model?.capabilities?.optionDescriptors;
  const control = descriptors?.find(isReasoningControl);
  // A planned worker or reviewer inherits options only within the same instance and model.
  const matches =
    selection &&
    selection.instanceId === choice?.providerInstanceId &&
    (selection.model === choice.model || (model && catalog(selection.model)?.slug === model.slug));
  const configured =
    matches && selection
      ? formatSelectedEffort(
          {
            ...selection,
            options: withLegacyUltracodeEffort(descriptors, selection.options ?? []).filter(
              (o) => lead || !descriptors || descriptors.some((d) => d.id === o.id),
            ),
          },
          descriptors,
        )
      : null;
  const fallback =
    control?.type === "select"
      ? control.options.find((o) => o.id === getProviderOptionCurrentValue(control))?.label
      : undefined;
  const effort = choice?.effort ? (
    <>
      {control?.type === "select" && control.id === choice.effort.id
        ? (control.options.find((item) => item.id === choice.effort?.value)?.label ??
          choice.effort.value)
        : choice.effort.value}{" "}
      · {gt`Requested`}
    </>
  ) : configured ? (
    <>
      {configured} · {lead ? gt`Configured` : gt`Inherited`}
    </>
  ) : fallback && selection ? (
    <>
      {fallback} · {gt`Default`}
    </>
  ) : (
    gt`Unavailable`
  );
  return (
    <tr className="border-t border-border/50 align-top">
      <th scope="row" className="py-1 pe-2 font-medium">
        {role}
      </th>
      <td className="py-1 pe-2">
        {choice ? (
          <>
            {choice.model}
            <div className="text-muted-foreground">
              {provider?.displayName ?? choice.providerInstanceId}
            </div>
          </>
        ) : (
          gt`Unavailable`
        )}
      </td>
      <td className="py-1">{effort}</td>
      <td className="py-1 ps-1">{why}</td>
    </tr>
  );
}

export function TeamleadModels({
  plan,
  rows,
  launches,
  selection,
  providers,
}: {
  plan: TeamleadStoredPlan;
  rows: ReadonlyMap<TeamleadTaskId, { task: TeamleadTask }>;
  launches: ReadonlyMap<NodeId, ModelSelection | undefined>;
  selection: ModelSelection | undefined;
  providers: readonly ServerProvider[] | null;
}) {
  const gt = useGT();
  // A proposed reassignment has no launch yet. A missing launch record cannot be
  // reconstructed from the lead's current options.
  const memberSelection = (
    choice: TeamleadModelChoice & { manual?: boolean },
    attempt: TeamleadAttempt | null | undefined,
  ) => {
    if (
      !attempt ||
      attempt.providerInstanceId !== choice.providerInstanceId ||
      (attempt.model !== null && attempt.model !== choice.model)
    )
      return choice.manual === undefined
        ? selection
        : { instanceId: choice.providerInstanceId, model: choice.model };
    return launches.get(attempt.delegationId);
  };
  return (
    <table className="w-full table-fixed text-start wrap-anywhere [&_th]:text-start">
      <caption className="pb-1 text-start font-semibold">{gt`Models`}</caption>
      <thead className="text-muted-foreground">
        <tr>
          <th scope="col" className="w-[28%]">{gt`Task`}</th>
          <th scope="col">{gt`Model`}</th>
          <th scope="col">{gt`Effort`}</th>
          <th scope="col">{gt`Why`}</th>
        </tr>
      </thead>
      <tbody>
        <ModelRow
          lead
          role={gt`Lead`}
          choice={selection && { providerInstanceId: selection.instanceId, model: selection.model }}
          selection={selection}
          providers={providers}
        />
      </tbody>
      {plan.tasks.map(({ taskId, title, worker, reviewer, cancelled }, i) => {
        const attempt = rows.get(taskId)?.task.currentAttempt;
        const actual =
          attempt &&
          attempt.model === worker.model &&
          worker.accounts?.instances.includes(attempt.providerInstanceId)
            ? { ...worker, providerInstanceId: attempt.providerInstanceId }
            : worker;
        return (
          <tbody key={taskId}>
            <tr>
              <th scope="rowgroup" colSpan={4} className="bg-muted/40 px-1 py-1 font-medium">
                {i + 1}. {title}
                {cancelled && <> · {gt`Cancelled`}</>}
              </th>
            </tr>
            <ModelRow
              role={gt`Worker`}
              choice={actual}
              why={[
                worker.why,
                worker.accounts &&
                  (actual !== worker ? gt`Subscription capacity` : gt`Choose at launch`),
              ]
                .filter(Boolean)
                .join(" · ")}
              selection={memberSelection(actual, attempt)}
              providers={providers}
            />
            {reviewer && (
              <ModelRow
                role={gt`Reviewer`}
                choice={reviewer}
                why={reviewer.why}
                selection={memberSelection(reviewer, rows.get(taskId)?.task.reviewGate?.reviewer)}
                providers={providers}
              />
            )}
          </tbody>
        );
      })}
    </table>
  );
}
