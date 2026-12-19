import { isReasoningControl } from "@t3tools/client-runtime/model-traits";
import { formatSelectedEffort } from "@t3tools/client-runtime/state/thread-execution";
import type {
  ModelSelection,
  ServerProvider,
  TeamleadModelChoice,
  TeamleadStoredPlan,
} from "@t3tools/contracts";
import { getProviderOptionCurrentValue, withLegacyUltracodeEffort } from "@t3tools/shared/model";
import { useGT } from "gt-react";

function ModelRow({
  role,
  choice,
  selection,
  providers,
  lead = false,
}: {
  role: string;
  choice: TeamleadModelChoice | undefined;
  selection: ModelSelection | undefined;
  providers: readonly ServerProvider[] | null;
  lead?: boolean;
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
  const effort = configured ? (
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
            <div className="text-muted-foreground">{choice.providerInstanceId}</div>
          </>
        ) : (
          gt`Unavailable`
        )}
      </td>
      <td className="py-1">{effort}</td>
    </tr>
  );
}

export function TeamleadModels({
  plan,
  selection,
  providers,
}: {
  plan: TeamleadStoredPlan;
  selection: ModelSelection | undefined;
  providers: readonly ServerProvider[] | null;
}) {
  const gt = useGT();
  return (
    <table className="w-full table-fixed text-start wrap-anywhere [&_th]:text-start">
      <caption className="pb-1 text-start font-semibold">{gt`Models`}</caption>
      <thead className="text-muted-foreground">
        <tr>
          <th className="w-[28%]">{gt`Role`}</th>
          <th>{gt`Model`}</th>
          <th>{gt`Effort`}</th>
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
      {plan.tasks.map(({ taskId, title, worker, reviewer, cancelled }, i) => (
        <tbody key={taskId}>
          <tr>
            <th scope="rowgroup" colSpan={3} className="bg-muted/40 px-1 py-1 font-medium">
              {i + 1}. {title}
              {cancelled && <> · {gt`Cancelled`}</>}
            </th>
          </tr>
          <ModelRow role={gt`Worker`} choice={worker} selection={selection} providers={providers} />
          {reviewer && (
            <ModelRow
              role={gt`Reviewer`}
              choice={reviewer}
              selection={selection}
              providers={providers}
            />
          )}
        </tbody>
      ))}
    </table>
  );
}
