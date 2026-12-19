import { useAtomValue } from "@effect/atom-react";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { TeamleadUnimportedSetup } from "@t3tools/client-runtime/state/teamlead";
import type { EnvironmentId } from "@t3tools/contracts";
import { resolveProjectScripts, unimportedSetupScript } from "@t3tools/shared/projectScripts";
import { useT3ProjectFileState } from "~/hooks/useT3ProjectFileScripts";
import { useClientSettings } from "~/hooks/useSettings";
import { buildPhysicalToLogicalProjectKeyMap } from "~/sidebarProjectGrouping";
import { useProjects } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { serverEnvironment } from "~/state/server";

type Project = ReturnType<typeof useProjects>[number];

/**
 * The worktree setup action the lead's project file declares and the project's actions lack, with
 * the settings scope of the lead's checkout to import it into. Workers' new worktrees skip setup
 * until then.
 */
export function useTeamleadUnimportedSetup(
  environmentId: EnvironmentId,
  project: Project | undefined,
):
  | (TeamleadUnimportedSetup & {
      readonly scope: { project: string; machine: EnvironmentId; checkout: string };
    })
  | undefined {
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const file = useT3ProjectFileState(environmentId, project?.workspaceRoot ?? null);
  const projects = useProjects();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const grouping = useClientSettings(selectProjectGroupingSettings);
  if (!project || !settings || file.status !== "valid") return undefined;
  const action = unimportedSetupScript(resolveProjectScripts(settings, project), file.scripts);
  if (!action) return undefined;
  const checkout = derivePhysicalProjectKey(project);
  const projectKey =
    buildPhysicalToLogicalProjectKeyMap({ projects, settings: grouping, primaryEnvironmentId }).get(
      checkout,
    ) ?? deriveLogicalProjectKeyFromSettings(project, grouping);
  return {
    actionName: action.name,
    fileName: file.fileName,
    scope: { project: projectKey, machine: project.environmentId, checkout },
  };
}
