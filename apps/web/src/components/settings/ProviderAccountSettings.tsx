import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import {
  remainingPercent,
  sortUsageWindows,
  usesChatGptSharing,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useUpdateEnvironmentSettings, usePrimarySettings } from "../../hooks/useSettings";
import { resolveAppModelSelectionForInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatDayAwareTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SettingsRow } from "./settingsLayout";

function sameAccount(provider: ServerProvider, other: ServerProvider) {
  if (
    provider.instanceId === other.instanceId ||
    provider.driver !== other.driver ||
    provider.auth.status !== "authenticated" ||
    other.auth.status !== "authenticated"
  )
    return false;
  const auth = provider.auth;
  if (auth.workspaceId && other.auth.workspaceId && auth.workspaceId !== other.auth.workspaceId)
    return false;
  const email = auth.email?.trim().toLowerCase();
  const fingerprint = provider.usageLimits?.credentialFingerprint;
  return Boolean(
    (email && email === other.auth.email?.trim().toLowerCase()) ||
    (fingerprint && fingerprint === other.usageLimits?.credentialFingerprint),
  );
}

export function ProviderAccountSettings({
  environmentId,
  instanceId,
  settings,
  providers,
  selection,
  readOnly,
  onAdd,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly settings: UnifiedSettings;
  readonly providers: readonly ServerProvider[];
  readonly selection: ModelSelection | null;
  readonly readOnly: boolean;
  readonly onAdd: (() => void) | undefined;
}) {
  const gt = useGT();
  const update = useUpdateEnvironmentSettings(environmentId);
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope) && !readOnly;
  const provider = providers.find((candidate) => candidate.instanceId === instanceId);
  const entry = provider && deriveProviderInstanceEntries([provider])[0];
  const selected = selection?.instanceId === instanceId;
  const duplicate = provider && providers.some((other) => sameAccount(provider, other));
  const sameDriver =
    selection &&
    providers.some(
      (other) => other.instanceId === selection.instanceId && other.driver === provider?.driver,
    );
  const model =
    entry &&
    isProviderInstancePickerReady(entry) &&
    provider?.auth.status === "authenticated" &&
    resolveProjectProviderInstanceEnabled(settings, null, instanceId)
      ? resolveAppModelSelectionForInstance(
          instanceId,
          settings,
          providers,
          sameDriver ? selection?.model : null,
        )
      : null;
  const automatic = settings.defaultModelSelection === null;
  const changeDefault = (next: ModelSelection | null) => {
    if (writable && readEnvironmentScope(environmentId, AuthSettingsWriteScope))
      update({ defaultModelSelection: next });
  };
  return (
    <>
      <SettingsRow
        title={gt`New threads`}
        description={gt`Projects can override the default. Existing threads keep their account. Start a new thread if the model picker doesn't offer this account.`}
        status={
          duplicate ? gt`This sign-in may already be listed. Its limits may be shared.` : undefined
        }
        control={
          <div className="flex max-w-60 flex-wrap items-center justify-end gap-2">
            {selected ? (
              <span className="max-w-full truncate text-xs">
                {automatic ? gt`Automatic` : gt`Default`} · {selection.model}
              </span>
            ) : null}
            {selected && !automatic && writable ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() => changeDefault(null)}
              >{gt`Automatic`}</Button>
            ) : model && writable ? (
              <Button
                size="sm"
                variant="outline"
                onClick={() =>
                  changeDefault(
                    sameDriver && selection?.model === model
                      ? { ...selection, instanceId }
                      : { instanceId, model },
                  )
                }
              >{gt`Set as default`}</Button>
            ) : null}
            {onAdd ? (
              <Button size="sm" variant="outline" onClick={onAdd}>{gt`Add account`}</Button>
            ) : null}
          </div>
        }
      />
      <AccountUsage
        denied={settings.providerInstances[instanceId]?.usageAccess === "denied"}
        environmentId={environmentId}
        instanceId={instanceId}
        readOnly={readOnly}
      />
    </>
  );
}

function AccountUsage({
  denied,
  environmentId,
  instanceId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly denied: boolean;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  // The panel deliberately ignores checkedAt-only updates. Limits need the actual probe time.
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId), (providers) =>
    providers?.find((candidate) => candidate.instanceId === instanceId),
  );
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const now = Date.parse(useNowMinute() + ":00Z");
  const canRefresh = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refresh = useAtomCommand(serverEnvironment.refreshProviders, { reportFailure: false });
  const [pending, setPending] = useState(false);
  const [failedCheck, setFailedCheck] = useState<string | null>(null);
  const refreshLimits = async () => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationReadScope)) return;
    setPending(true);
    const result = await refresh({
      environmentId,
      input: { instanceId, limitsOnly: true, fresh: true },
    });
    setPending(false);
    setFailedCheck(result._tag === "Failure" ? (provider?.usageLimits?.checkedAt ?? null) : null);
  };
  const limits = provider?.usageLimits;
  const signedIn = provider?.enabled && provider.auth.status === "authenticated";
  const unsupported = usesChatGptSharing(provider) || limits?.unavailable?.reason === "unsupported";
  const needsAccess = denied || limits?.needsUsageAccess;
  const notice = !provider?.enabled
    ? gt`Unavailable`
    : provider.auth.status === "unauthenticated"
      ? gt`Sign in to use it here.`
      : !signedIn
        ? gt`Unavailable`
        : unsupported
          ? gt`Usage limits are unavailable for this provider`
          : needsAccess
            ? gt`Allow usage access to show this agent's limits.`
            : !limits || failedCheck === limits.checkedAt
              ? gt`Could not read limits.`
              : limitsNotice(limits, m);
  const visible = signedIn && !unsupported && limits && !needsAccess ? limits : null;
  const stale = visible && (notice || now - Date.parse(visible.checkedAt) >= 15 * 60_000);
  return (
    <SettingsRow
      title={gt`Usage limits`}
      description={
        visible
          ? gt`Checked ${{ time: formatDayAwareTimestamp(visible.checkedAt, format, now, undefined, m) }}`
          : undefined
      }
      control={
        signedIn && !unsupported && !needsAccess && canRefresh && !readOnly ? (
          <Button
            size="icon-xs"
            variant="ghost-muted"
            aria-label={gt`Check again`}
            disabled={pending}
            onClick={() => void refreshLimits()}
          >
            <RefreshIcon refreshing={pending} />
          </Button>
        ) : undefined
      }
      status={
        <div className="grid gap-1.5 text-xs tabular-nums">
          {notice ? <span>{notice}</span> : null}
          {visible && provider
            ? sortUsageWindows(provider.driver, visible.windows).map((window) => {
                const expired = window.resetsAt && Date.parse(window.resetsAt) <= now;
                return (
                  <div key={window.id} className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium text-foreground">{window.label}</span>
                    <span>
                      {expired
                        ? gt`Unavailable`
                        : gt`${{ remaining: remainingPercent(window) }}% left`}
                    </span>
                    {window.resetsAt && !expired ? (
                      <span>{gt`Resets ${{ resetsAt: formatUpcomingTimestamp(window.resetsAt, format, now, undefined, m) }}`}</span>
                    ) : !window.resetsAt ? (
                      <span>{gt`Reset time unavailable`}</span>
                    ) : (
                      <span>{gt`Reset passed`}</span>
                    )}
                  </div>
                );
              })
            : null}
          {stale && visible.windows.length > 0 ? <span>{gt`May be stale`}</span> : null}
        </div>
      }
    />
  );
}
