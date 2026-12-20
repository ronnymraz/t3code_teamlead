import { createFileRoute } from "@tanstack/react-router";
import { TeamleadSettingsPanel } from "../components/settings/TeamleadSettings";

export const Route = createFileRoute("/_chat/settings/teamlead")({
  component: TeamleadSettingsPanel,
});
