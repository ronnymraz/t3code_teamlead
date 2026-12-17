import { createTeamleadEnvironmentAtoms } from "@t3tools/client-runtime/state/teamlead";
import { connectionAtomRuntime } from "../connection/runtime";

export const teamleadEnvironment = createTeamleadEnvironmentAtoms(connectionAtomRuntime);
