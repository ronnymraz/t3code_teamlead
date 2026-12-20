import { teamleadWakePrefix } from "@t3tools/shared/teamleadProgress";
import type { ChatMessage } from "../../types";

export const isTeamleadWake = (message: Pick<ChatMessage, "id" | "createdBy" | "creationSource">) =>
  message.createdBy === "agent" &&
  message.creationSource === "server" &&
  message.id.startsWith(teamleadWakePrefix);
