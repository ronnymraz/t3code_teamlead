import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  isProviderAvailable,
  isManagedDriverAllowed,
  type ProviderDriverKind,
  type ManagedPolicySummary,
  ProviderInstanceId,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";
import type { SeparateProviderAccount } from "@t3tools/shared/providerAccount";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";

import {
  useEnvironmentSettings,
  usePersistEnvironmentProviderInstanceMutation,
} from "../../hooks/useSettings";
import { randomUUID } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { managedInstanceLocks, useManagedPolicy } from "../../state/managedPolicy";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { ProviderWizardAuthenticationStep } from "./ProviderWizardAuthenticationStep";
import { SettingsRow } from "./settingsLayout";

export function canAddSeparateAccount(
  policy: ManagedPolicySummary | undefined,
  driver: ProviderDriverKind,
  account: SeparateProviderAccount,
) {
  if (!isManagedDriverAllowed(policy, driver)) return false;
  const locks = managedInstanceLocks(policy, driver);
  if (!locks) return true;
  const keys = Object.keys(account.config(defaultInstanceIdForDriver(driver)));
  return (
    !keys.some((key) => locks.configKeys.has(key)) &&
    !account.conflictingConfigKeys?.some((key) => locks.configKeys.has(key)) &&
    !account.environment?.some(
      ({ name }) => locks.wholeEnvironment || locks.environmentNames.has(name),
    )
  );
}

type AccountSetup =
  | {
      readonly environmentLabel: string;
      readonly renderSetup?: never;
    }
  | {
      readonly environmentLabel?: never;
      readonly renderSetup: (instanceId: ProviderInstanceId, provider: ServerProvider) => ReactNode;
    };

export function AddProviderAccountDialog({
  driver,
  account,
  sourceId,
  environmentLabel,
  environmentId,
  onClose,
  renderSetup,
  onAccountCreated,
}: AccountSetup & {
  readonly driver: ProviderDriverKind;
  readonly account: SeparateProviderAccount;
  readonly environmentId: EnvironmentId;
  readonly sourceId?: ProviderInstanceId;
  readonly onClose: () => void;
  // Told when the account is created; the dialog then runs its own sign-in.
  readonly onAccountCreated?:
    | ((instanceId: ProviderInstanceId, displayName: string) => void)
    | undefined;
}) {
  const gt = useGT();
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId));
  const mutate = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const policy = useManagedPolicy(environmentId);
  const source = settings.providerInstances[sourceId ?? defaultInstanceIdForDriver(driver)];
  const managed = renderSetup !== undefined;
  const allowed = canManageProviders && canAddSeparateAccount(policy, driver, account);
  const product = account.product;
  const [error, setError] = useState<string | null>(null);
  const accountLabel = (name: string) => `${product} - ${name.trim()}`;
  const isTaken = (label: string) =>
    Object.values(settings.providerInstances).some(
      (instance) =>
        instance.driver === driver &&
        instance.displayName?.trim().toLowerCase() === label.toLowerCase(),
    );
  const [name, setName] = useState(() => {
    if (!managed) return "";
    const suggested = gt({ context: "default name for a ChatGPT account" })`Personal`;
    return isTaken(accountLabel(suggested)) ? "" : suggested;
  });
  const displayName = accountLabel(name);
  const duplicate = !!name.trim() && isTaken(displayName);
  const [instanceId, setInstanceId] = useState<ProviderInstanceId | null>(null);
  const [pending, setPending] = useState(false);
  const provider = providers?.find((candidate) => candidate.instanceId === instanceId);
  const unavailable = provider && !isProviderAvailable(provider);
  const removeFailedAccount = async () => {
    if (!instanceId || pending || !readEnvironmentScope(environmentId, AuthProvidersManageScope))
      return;
    setPending(true);
    const result = await mutate({ operation: "remove", instanceId });
    if (result._tag === "Failure") setError(gt`Could not delete provider instance`);
    else onClose();
    setPending(false);
  };
  // Closes itself once the new account connects; the owner unmounts it after
  // the close animation.
  const connected = managed && usesChatGptSharing(provider);

  const createAccount = async () => {
    if (
      pending ||
      duplicate ||
      !allowed ||
      !name.trim() ||
      !readEnvironmentScope(environmentId, AuthProvidersManageScope)
    )
      return;
    setPending(true);
    setError(null);
    // Never reuse a removed login's files, even if the user reuses its name.
    const id = ProviderInstanceId.make(`${driver.slice(0, 27)}_${randomUUID()}`);
    const config = account.config(id, source?.driver === driver ? source : undefined);
    const result = await mutate({
      operation: "create",
      instanceId: id,
      instance: {
        driver,
        displayName,
        enabled: true,
        config,
        ...(account.environment ? { environment: account.environment } : {}),
      },
    });
    const saved = result._tag === "Success" ? result.value.providerInstances?.[id] : undefined;
    // Never open sign-in if an older server or a policy dropped isolation settings.
    const stored = saved?.config ?? {};
    if (
      saved?.driver === driver &&
      typeof stored === "object" &&
      !account.conflictingConfigKeys?.some((key) => Reflect.get(stored, key)) &&
      (account.environment ?? []).every(({ name }) => {
        const variable = saved.environment?.findLast((entry) => entry.name === name);
        return variable?.value === "" && !variable.valueRedacted;
      }) &&
      Object.entries(config).every(([key, value]) => Reflect.get(stored, key) === value)
    ) {
      onAccountCreated?.(id, displayName);
      setInstanceId(id);
    } else if (result._tag === "Failure") {
      setError(gt`Could not add provider instance`);
    } else {
      const rollback = await mutate({ operation: "remove", instanceId: id });
      setError(
        rollback._tag === "Failure"
          ? gt`Could not delete provider instance`
          : gt`This environment does not support this setting. Update T3 Code on it.`,
      );
    }
    setPending(false);
  };

  return (
    <Dialog
      open={!connected}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onOpenChangeComplete={(open) => {
        if (!open && connected) onClose();
      }}
    >
      <WizardPopup size="wide">
        <WizardHeader
          title={
            instanceId
              ? displayName
              : managed
                ? gt`Add ChatGPT account`
                : gt`Add ${{ product }} account`
          }
          description={
            !managed
              ? gt`This account has its own sign-in and session history on ${{ environment: environmentLabel }}. Start a new thread to use it.`
              : gt`Each account has its own Codex instance and sign-in. Choose the other account on the sign-in page.`
          }
        />
        {instanceId && !managed && allowed && provider && !unavailable ? (
          <ProviderWizardAuthenticationStep
            environmentId={environmentId}
            environmentLabel={environmentLabel}
            instanceId={instanceId}
            onFinish={onClose}
          />
        ) : (
          <>
            <WizardPanel>
              {instanceId ? (
                !allowed ? (
                  <SettingsRow title={gt`Limited permissions`} />
                ) : unavailable ? (
                  <SettingsRow
                    title={gt`Could not add provider instance`}
                    description={error ?? provider.unavailableReason}
                  />
                ) : !managed ? (
                  <SettingsRow title={gt`Account`} description={gt`Preparing sign-in.`} />
                ) : provider?.setup && renderSetup ? (
                  renderSetup(instanceId, provider)
                ) : (
                  <SettingsRow
                    title={gt`Codex runtime`}
                    description={gt`Preparing managed setup.`}
                  />
                )
              ) : (
                <form
                  id="add-provider-account"
                  className="grid gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void createAccount();
                  }}
                >
                  <SettingsRow
                    title={gt`Account name`}
                    description={gt`Shown in the provider list and model picker.`}
                    control={
                      <Input
                        aria-label={gt`Account name`}
                        dir="auto"
                        value={name}
                        disabled={pending}
                        onChange={(event) => {
                          setError(null);
                          setName(event.target.value);
                        }}
                        placeholder={gt`e.g. Personal or Work`}
                      />
                    }
                  />
                  {error || duplicate || !allowed ? (
                    <p role="alert" className="text-xs text-destructive">
                      {error ??
                        (duplicate
                          ? gt`Choose a different account name.`
                          : (managedInstanceLocks(policy, driver)?.reason ??
                            gt`Limited permissions`))}
                    </p>
                  ) : null}
                </form>
              )}
            </WizardPanel>
            <WizardFooter>
              {instanceId && unavailable && allowed ? (
                <Button
                  variant="outline"
                  disabled={pending}
                  onClick={() => void removeFailedAccount()}
                >
                  <T>Remove</T>
                </Button>
              ) : null}
              {instanceId ? (
                <Button variant="outline" onClick={onClose}>
                  <T>Finish later</T>
                </Button>
              ) : (
                <>
                  <Button variant="outline" disabled={pending} onClick={onClose}>
                    <T>Cancel</T>
                  </Button>
                  <Button
                    type="submit"
                    form="add-provider-account"
                    disabled={pending || !name.trim() || duplicate || !allowed}
                  >
                    {pending ? gt`Adding account…` : gt`Continue`}
                  </Button>
                </>
              )}
            </WizardFooter>
          </>
        )}
      </WizardPopup>
    </Dialog>
  );
}
