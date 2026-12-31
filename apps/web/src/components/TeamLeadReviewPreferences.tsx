import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import { evaluatorPreference } from "@t3tools/client-runtime/teamlead";
import type { ScopedProjectRef } from "@t3tools/contracts/environment";
import {
  TeamLeadReviewError,
  type TeamLeadReviewSettings,
  TeamLeadWorkflow,
  type SaveTeamLeadReview,
} from "@t3tools/contracts/project";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { readLocalStorageValue, useLocalStorage } from "~/hooks/useLocalStorage";
import { evaluatorKey } from "~/lib/teamLeadDraft";
import { Button } from "./ui/button";
import { Radio, RadioGroup } from "./ui/radio-group";

type Change = Pick<SaveTeamLeadReview, "revision" | "scope" | "value">;
type Preferences = {
  project: ScopedProjectRef;
  root: string;
  host: string;
  canSave: boolean;
  request: ((change?: Change) => Promise<TeamLeadReviewSettings>) | null;
};

export function TeamLeadReviewPreferences(props: Preferences) {
  const [open, setOpen] = useState(false);
  return (
    <details className="group/review" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
        <ChevronRightIcon className="size-4 text-muted-foreground group-open/review:rotate-90" />
        <T>Review settings</T>
      </summary>
      {open && (
        <div
          key={JSON.stringify([scopedProjectKey(props.project), props.root])}
          className="mt-2 space-y-4 rounded-lg border p-3 text-sm wrap-anywhere"
        >
          <div className="text-xs text-muted-foreground">
            <bdi>{props.host}</bdi> · <code>{props.root}</code>
          </div>
          <p>
            <T>Defaults for new proposals only. Repository rules still apply.</T>
          </p>
          {props.request ? (
            <WorkflowEditor request={props.request} canSave={props.canSave} />
          ) : (
            <p role="status">
              <T>Review settings unavailable on this host.</T>
            </p>
          )}
          <EvaluatorEditor project={props.project} />
        </div>
      )}
    </details>
  );
}

const isWorkflow = Schema.is(TeamLeadWorkflow);
const isReviewError = Schema.is(TeamLeadReviewError);
function WorkflowEditor({
  request,
  canSave,
}: {
  request: NonNullable<Preferences["request"]>;
  canSave: boolean;
}) {
  const gt = useGT();
  const [settings, setSettings] = useState<TeamLeadReviewSettings | null>(null);
  const [change, setChange] = useState<Change | null>(null);
  const [status, setStatus] = useState<
    "loading" | "ready" | "saving" | "saved" | "stale" | "error"
  >("loading");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Git settings can change outside the dashboard.
  useEffect(() => {
    if (status !== "loading") return;
    let current = true;
    void request().then(
      (value) => {
        if (current) {
          setSettings(value);
          setStatus("ready");
        }
      },
      () => {
        if (current) setStatus("error");
      },
    );
    return () => {
      current = false;
    };
  }, [status, request]);
  const labels = {
    project: gt`Follow project rules`,
    "pull-request": gt`Pull requests`,
    teamlead: gt`TeamLead (cross-provider review)`,
  };
  async function save() {
    if (!canSave || !change || status !== "ready") return;
    setStatus("saving");
    try {
      setSettings(await request(change));
      setChange(null);
      setStatus("saved");
    } catch (error) {
      setStatus(isReviewError(error) && error.reason === "stale" ? "stale" : "error");
    }
  }
  const failed = status === "error" || status === "stale";
  const locked = !canSave || settings?.readOnly || status === "saving" || failed;
  return (
    <div className="space-y-3">
      {status === "loading" && (
        <p role="status">
          <T>Loading…</T>
        </p>
      )}
      {failed && (
        <p role="alert" className="text-warning-foreground">
          {status === "stale" ? (
            <T>Settings changed. Reload before saving.</T>
          ) : (
            <T>Could not verify settings. Reload and try again.</T>
          )}
        </p>
      )}
      {settings && !failed && (
        <>
          <div role="status" className="flex flex-wrap items-baseline gap-2">
            <span className="font-medium">
              <T>Effective workflow</T>
            </span>
            <span>{labels[settings.effective]}</span>
            <code className="text-xs text-muted-foreground">{settings.source}</code>
          </div>
          {(!canSave || settings.readOnly) && (
            <p>
              <T>Read-only</T>
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            {(["local", "global"] as const).map((scope) => {
              const title =
                scope === "local" ? gt`Project` : gt`Personal (all projects on this host)`;
              const selected = change?.scope === scope ? change.value : settings[scope];
              return (
                <div key={scope} className="space-y-2">
                  <p className="font-medium">{title}</p>
                  <RadioGroup
                    aria-label={title}
                    disabled={locked || Boolean(change && change.scope !== scope)}
                    value={selected ?? "inherit"}
                    onValueChange={(value) => {
                      if (value !== "inherit" && !isWorkflow(value)) return;
                      const next = value === "inherit" ? null : value;
                      setChange(
                        next === settings[scope]
                          ? null
                          : { scope, value: next, revision: settings.revision },
                      );
                      setStatus("ready");
                    }}
                  >
                    {(["inherit", "project", "pull-request", "teamlead"] as const).map((value) => (
                      <label key={value} className="flex items-center gap-2 text-xs">
                        <Radio value={value} />
                        {value === "inherit"
                          ? scope === "local"
                            ? gt`Inherit`
                            : gt`Reset to default`
                          : labels[value]}
                      </label>
                    ))}
                  </RadioGroup>
                </div>
              );
            })}
          </div>
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {change && !failed && (
          <>
            <Button size="sm" disabled={locked} onClick={() => void save()}>
              {change.scope === "local" ? (
                <T>Save for project</T>
              ) : (
                <T>Save for all projects on this host</T>
              )}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={status === "saving"}
              onClick={() => setChange(null)}
            >
              <T>Cancel</T>
            </Button>
          </>
        )}
        {(failed || (settings && !change)) && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSettings(null);
              setChange(null);
              setStatus("loading");
            }}
          >
            <T>Reload</T>
          </Button>
        )}
        {status === "saved" && (
          <span role="status">
            <T>Saved</T>
          </span>
        )}
      </div>
    </div>
  );
}

function EvaluatorEditor({ project }: { project: ScopedProjectRef }) {
  const gt = useGT();
  const key = evaluatorKey(project);
  const [saved, setSaved] = useLocalStorage(key, "automatic", evaluatorPreference);
  const [pending, setPending] = useState<{ before: typeof saved; value: typeof saved } | null>(
    null,
  );
  const [failed, setFailed] = useState(false);
  const title = gt`Independent evaluator`;
  return (
    <div className="space-y-3 border-t pt-3">
      <p className="font-medium">{title}</p>
      <p className="text-xs text-muted-foreground">
        <T>Suggestion for new TeamLead threads in this project on this device.</T>
      </p>
      <RadioGroup
        aria-label={title}
        value={pending?.value ?? saved}
        onValueChange={(value) => {
          if (value === "automatic" || value === "gemini") {
            setFailed(false);
            setPending(value === saved ? null : { before: saved, value });
          }
        }}
      >
        <label className="flex items-center gap-2 text-xs">
          <Radio value="automatic" />
          <T>Automatic (third provider)</T>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Radio value="gemini" />
          <T>Prefer Gemini via Antigravity</T>
        </label>
      </RadioGroup>
      {pending && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            onClick={() => {
              if (readLocalStorageValue(key, "automatic", evaluatorPreference) === pending.before) {
                setSaved(pending.value);
                if (
                  readLocalStorageValue(key, "automatic", evaluatorPreference) === pending.value
                ) {
                  setPending(null);
                  return;
                }
              }
              setFailed(true);
            }}
          >
            <T>Save</T>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setPending(null);
              setFailed(false);
            }}
          >
            <T>Cancel</T>
          </Button>
          {failed && (
            <p role="alert">
              <T>Could not verify settings. Reload and try again.</T>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
