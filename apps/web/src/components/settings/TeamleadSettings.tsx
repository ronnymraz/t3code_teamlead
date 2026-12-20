import { isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "~/state/threads";
import { teamleadEnvironment } from "~/state/teamlead";
import { useProjects } from "~/state/entities";
import { useEnvironmentScope } from "~/state/session";
import { TeamleadPanel } from "../chat/TeamleadPanel";
import { Switch } from "../ui/switch";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  TeamleadIndependence,
  type TeamleadPreferences,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, ChevronDownIcon, InfoIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";
import { useEnvironmentProviders } from "../../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

function PreferenceRow({
  field,
  title,
  id,
  description,
  control,
}: {
  field: keyof TeamleadPreferences;
  title: string;
  id?: string;
  description?: string;
  control: ReactNode;
}) {
  const gt = useGT();
  const value = useScopedSettings((settings) => settings.teamlead[field]);
  const update = useUpdateScopedSettings();
  return (
    <SettingsRow
      id={id}
      title={title}
      description={description}
      serverScoped
      managedPaths={[`teamlead.${field}`]}
      resetAction={
        value !== null && (
          <span className="contents" data-teamlead-reset={field}>
            <SettingResetButton
              ariaLabel={gt`Reset ${{ title }} to Auto`}
              tooltip={gt`Reset to Auto`}
              onClick={() => update({ teamlead: { [field]: null } })}
            />
          </span>
        )
      }
      control={control}
    />
  );
}

function LimitInput({
  field,
  title,
  value,
}: {
  field: "maxWorkers" | "retries";
  title: string;
  value: number | null;
}) {
  const gt = useGT();
  const update = useUpdateScopedSettings();
  const errorId = useId();
  const saved = value?.toString() ?? "";
  const [edit, setEdit] = useState<{
    initial: string;
    text: string;
    focused: boolean;
  } | null>(null);
  if (edit && !edit.focused && edit.initial !== saved) setEdit(null);
  const draft = edit?.text ?? saved;
  const number = Number(draft);
  const invalid =
    draft !== "" &&
    (!/^\d+$/.test(draft) ||
      !Number.isSafeInteger(number) ||
      (field === "maxWorkers" ? number < 1 : number > 100));
  return (
    <div className="min-w-0 max-w-48 space-y-1">
      <div className="w-40 max-w-full">
        <Input
          size="sm"
          inputMode="numeric"
          aria-label={title}
          placeholder={gt`Auto`}
          value={draft}
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          onFocus={() => setEdit({ initial: saved, text: draft, focused: true })}
          onChange={(event) =>
            setEdit({ initial: edit?.initial ?? saved, text: event.target.value, focused: true })
          }
          onBlur={(event) => {
            // Pressing Reset blurs the input before the button receives its click.
            const resetting = event.currentTarget
              .closest('[data-slot="settings-row"]')
              ?.querySelector(`[data-teamlead-reset="${field}"]:active`);
            if (invalid && !resetting && edit?.initial === saved) {
              setEdit({ ...edit, focused: false });
              return;
            }
            setEdit(null);
            if (resetting || invalid || draft === edit?.initial) return;
            const next = draft === "" ? null : number;
            if (next !== value) update({ teamlead: { [field]: next } });
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (event.key === "Escape" && draft !== saved) {
              event.preventDefault();
              event.stopPropagation();
              setEdit({ initial: saved, text: saved, focused: true });
            }
            if (event.key === "Enter") {
              event.preventDefault();
              if (!invalid) event.currentTarget.blur();
            }
          }}
        />
      </div>
      {invalid && (
        <p role="alert" id={errorId} className="text-xs text-destructive">
          {field === "maxWorkers"
            ? gt`Enter a positive whole number or leave blank.`
            : gt`Enter a whole number from 0 to 100 or leave blank.`}
        </p>
      )}
    </div>
  );
}

function AutoSelect({
  title,
  value,
  options,
  onChange,
}: {
  title: string;
  value: string | undefined | null;
  options: readonly { id: string; label: string }[];
  onChange: (value: string | null) => void;
}) {
  const gt = useGT();
  return (
    <Select value={value ?? ""} onValueChange={(next) => onChange(next || null)}>
      <SelectTrigger aria-label={title} size="sm">
        <SelectValue>
          {options.find((option) => option.id === value)?.label ?? value ?? gt`Auto`}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        <SelectItem value="">{gt`Auto`}</SelectItem>
        {options.map(({ id, label }) => (
          <SelectItem key={id} value={id}>
            {label}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function RoleModelsSection() {
  const navigate = useNavigate();
  const searchable = useSearchableSetting();
  const gt = useGT();
  const { target, search } = useSettingsScope();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const catalogs = useEnvironmentProviders();
  const providers = (target && catalogs.get(target.environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const unavailable = useScopedModelDisabledReason(settings, entries);
  const initial = resolveProjectDefaultProviderModelSelection(providers, settings, null);
  const roles = [
    ["lead", gt`Lead model`],
    ["worker", gt`Worker model`],
    ["reviewer", gt`Reviewer model`],
  ] as const;
  return (
    <SettingsSection
      {...searchable("teamlead-models")}
      description={
        !initial
          ? gt`No providers available`
          : gt`Auto means no model preference. Select a model to see its supported effort levels.`
      }
      headerAction={
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void navigate({ to: "/settings/providers", search })}
        >
          {gt`Providers`}
          <ArrowUpRightIcon aria-hidden />
        </Button>
      }
    >
      {roles.map(([role, title]) => {
        const saved = settings.teamlead[role];
        const active = saved ?? initial;
        const options = getCustomModelOptionsByInstance(
          settings,
          providers,
          saved?.instanceId,
          saved?.model,
        );
        const entry = entries.find((item) => item.instanceId === saved?.instanceId);
        const effort = entry?.models
          .find((item) => item.slug === saved?.model)
          ?.capabilities?.optionDescriptors?.find(isReasoningSelect);
        const levels =
          effort?.options.filter((item) => !effort.promptInjectedValues?.includes(item.id)) ?? [];
        const missing = saved && unavailable(saved.instanceId, saved.model);
        return (
          <PreferenceRow
            key={role}
            field={role}
            title={title}
            control={
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 @min-[32rem]/settings-row:max-w-80 @min-[32rem]/settings-row:justify-end">
                {active ? (
                  <ProviderModelPicker
                    environmentId={target?.environmentId ?? null}
                    activeInstanceId={active.instanceId}
                    model={active.model}
                    lockedProvider={null}
                    instanceEntries={entries}
                    modelOptionsByInstance={options}
                    triggerClassName={`${SETTINGS_PICKER_TRIGGER_CLASSNAME} w-40 max-w-full`}
                    triggerSuffix={
                      <ChevronDownIcon className="size-3.5 shrink-0 text-icon-muted" aria-hidden />
                    }
                    triggerAriaLabel={title}
                    disabled={!initial}
                    {...(!saved
                      ? { triggerLabel: gt`Auto` }
                      : missing
                        ? { triggerLabel: gt`${{ model: saved.model }} (Unavailable)` }
                        : {})}
                    getModelDisabledReason={unavailable}
                    onInstanceModelChange={(instanceId, model) => {
                      if (model === saved?.model && instanceId === saved.instanceId) return;
                      update({ teamlead: { [role]: { instanceId, model } } });
                    }}
                  />
                ) : (
                  <Button
                    disabled
                    size="sm"
                    variant="outline"
                    aria-label={title}
                  >{gt`Auto`}</Button>
                )}
                {saved && !missing && (levels.length > 0 || saved.effort) && (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">{gt({
                      context: "model option name",
                    })`Effort`}</span>
                    <AutoSelect
                      title={gt`Effort for ${{ title }}`}
                      value={saved.effort}
                      options={levels}
                      onChange={(value) =>
                        update({
                          teamlead: {
                            [role]: {
                              instanceId: saved.instanceId,
                              model: saved.model,
                              ...(value && { effort: value }),
                            },
                          },
                        })
                      }
                    />
                  </div>
                )}
              </div>
            }
          />
        );
      })}
    </SettingsSection>
  );
}

function SupervisionSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const threads = useAtomValue(environmentThreadShells.environmentThreadsAtom(environmentId));
  const projects = useProjects();
  const teams = threads.filter((t) => t.teamleadRole === "lead" && !t.archivedAt && !t.linkOrigin);
  const [selected, setSelected] = useState<string | null>(null);
  const team = teams.find((t) => t.id === selected) ?? (teams.length === 1 ? teams[0] : undefined);
  const name = (t: (typeof teams)[number]) =>
    (projects.find((p) => p.environmentId === environmentId && p.id === t.projectId)?.title ??
      t.projectId) +
    " · " +
    t.title;
  return (
    <SettingsSection title={gt`Supervision`}>
      <p className="text-sm text-muted-foreground">{gt`Choose a team to review its plan and set permissions for this team or its project. Preferences alone grant no authority.`}</p>
      {teams.length > 0 && (
        <Select value={team?.id ?? null} onValueChange={setSelected}>
          <SelectTrigger aria-label={gt`Team`} size="sm">
            <SelectValue>{team ? name(team) : gt`Choose a team`}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {teams.map((t) => (
              <SelectItem key={t.id} value={t.id}>
                {name(t)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      )}
      {team && (
        <TeamleadPanel
          key={team.id}
          permissionsOnly
          leads={teamleadEnvironment}
          scope={{ environmentId, leadThreadId: team.id }}
          projectId={team.projectId}
          openChild={() => {}}
        />
      )}
    </SettingsSection>
  );
}

function ConfirmationSettings({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const permitted = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  return (
    <SettingsSection title={gt`Confirmations`}>
      {(
        [
          [
            "teamleadStrictMerge",
            gt`Require exact merge wording`,
            gt`By default, a clear request can confirm a checked merge target.`,
          ],
          [
            "teamleadConfirmAfterRerun",
            gt`Confirm publication after a rerun`,
            gt`By default, verified results continue within your existing publication permissions.`,
          ],
        ] as const
      ).map(([key, title, description]) => (
        <SettingsRow
          key={key}
          title={title}
          description={description}
          serverScoped
          managedPaths={[key]}
          resetAction={
            settings[key] &&
            permitted && (
              <SettingResetButton
                ariaLabel={gt`Reset ${{ title }} to Auto`}
                tooltip={gt`Reset to Auto`}
                onClick={() => update({ [key]: false })}
              />
            )
          }
          control={
            <Switch
              aria-label={title}
              disabled={!permitted}
              checked={settings[key]}
              onCheckedChange={(value) => update({ [key]: value })}
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

export function TeamleadSettingsPanel() {
  const gt = useGT();
  const searchable = useSearchableSetting();
  const { scope, environment, search, target } = useSettingsScope();
  const prefs = useScopedSettings((settings) => settings.teamlead);
  const update = useUpdateScopedSettings();
  const navigate = useNavigate();
  if (scope.kind !== "environment") {
    return (
      <SettingsScopeNotice target="environment">{gt`Choose an environment to set preferences for all its teams.`}</SettingsScopeNotice>
    );
  }
  if (!environment?.serverConfig?.teamleadPreferences) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">{gt`Update this server to save TeamLead preferences.`}</p>
      </SettingsPageContainer>
    );
  }
  const workers = searchable("teamlead-workers");
  const retries = searchable("teamlead-retries");
  const review = searchable("teamlead-review");
  const independence = {
    "cross-provider": gt`Different provider`,
    "same-provider": gt`Different model`,
    "same-model": gt`Same model allowed`,
  };
  return (
    <SettingsPageContainer>
      <Alert variant="info" role="note">
        <InfoIcon aria-hidden />
        <AlertDescription>{gt`These preferences apply to all teams in this environment. Saving grants no permissions.`}</AlertDescription>
      </Alert>
      {target && (
        <SupervisionSettings key={target.environmentId} environmentId={target.environmentId} />
      )}
      <SettingsSection title={gt`Parallelism`}>
        <PreferenceRow
          {...workers}
          field="maxWorkers"
          description={gt`Auto leaves the limit to the plan. Enter a hard maximum for workers and reviewers running together. Clear to restore Auto.`}
          control={<LimitInput field="maxWorkers" title={workers.title} value={prefs.maxWorkers} />}
        />
      </SettingsSection>
      <RoleModelsSection />
      <SettingsSection title={gt`Retries and reviews`}>
        <PreferenceRow
          {...retries}
          field="retries"
          description={gt`Enter 0 if you prefer to retry manually. Automatic retries still require permission.`}
          control={<LimitInput field="retries" title={retries.title} value={prefs.retries} />}
        />
        <PreferenceRow
          {...review}
          field="reviewIndependence"
          description={gt`Minimum separation between worker and reviewer. Confirm the review rules in the plan.`}
          control={
            <AutoSelect
              title={review.title}
              value={prefs.reviewIndependence}
              options={TeamleadIndependence.literals.map((id) => ({ id, label: independence[id] }))}
              onChange={(value) =>
                update({
                  teamlead: {
                    reviewIndependence:
                      TeamleadIndependence.literals.find((id) => id === value) ?? null,
                  },
                })
              }
            />
          }
        />
      </SettingsSection>
      {target && <ConfirmationSettings environmentId={target.environmentId} />}
      <SettingsSection {...searchable("teamlead-worktrees")}>
        <SettingsRow
          title={gt`Project actions`}
          description={gt`Select a project to review and import setup scripts for new worker worktrees. Automatic setup requires Full access.`}
          control={
            <Button
              size="sm-multiline"
              variant="outline"
              onClick={() =>
                void navigate({ to: "/settings/projects", search, hash: "project-actions" })
              }
            >
              {gt`Open project actions`}
              <ArrowUpRightIcon aria-hidden />
            </Button>
          }
        />
        <SettingsRow
          title={gt`Worktrees`}
          control={
            <Button
              size="sm-multiline"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/worktrees", search })}
            >
              {gt`Worktree settings`}
              <ArrowUpRightIcon aria-hidden />
            </Button>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
