import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useLayoutEffect } from "react";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProjects, useQuietThreadProjection, useQuietThreadShell } from "~/state/entities";
import { teamleadEnvironment } from "~/state/teamlead";
import { buildThreadRouteParams } from "~/threadRoutes";
import { TeamleadPanel } from "./TeamleadPanel";
import { useTeamleadUnimportedSetup } from "./useTeamleadUnimportedSetup";

export function TeamleadWorkspace({
  threadRef,
  chat = false,
}: {
  threadRef: ScopedThreadRef;
  chat?: boolean;
}) {
  const { environmentId, threadId } = threadRef;
  const navigate = useNavigate();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore the persisted panel offer when the server lead appears after a reload
  useLayoutEffect(() => {
    if (chat) useRightPanelStore.getState().openLaunchedTeam(threadRef);
  }, [chat, threadRef]);
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const shell = useQuietThreadShell(threadRef);
  const thread = projection?.thread ?? shell?.source;
  const project = useProjects().find(
    (p) => p.environmentId === environmentId && p.id === thread?.projectId,
  );
  const setup = useTeamleadUnimportedSetup(environmentId, project);
  return (
    <TeamleadPanel
      chat={chat}
      leads={teamleadEnvironment}
      projectId={thread?.projectId}
      scope={{ environmentId, leadThreadId: threadId }}
      lead={
        projection && {
          interactionMode: projection.thread.interactionMode,
          runs: projection.runs,
          messages: projection.messages,
          turnItems: projection.turnItems,
        }
      }
      selection={thread?.modelSelection}
      openChild={(id) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(scopeThreadRef(environmentId, id)),
        })
      }
      setup={setup}
      openSetup={
        setup
          ? () =>
              void navigate({
                to: "/settings/projects",
                search: setup.scope,
                hash: "project-actions",
              })
          : undefined
      }
    />
  );
}
