import { connectedEnvironmentIdsAtom, environmentPresentations } from "./presentation";
import { createProjectOrchestratorEnvironmentIdsAtom } from "@t3tools/client-runtime/state/project-orchestration";
import { serverEnvironment } from "./server";

export const projectOrchestratorEnvironmentIdsAtom = createProjectOrchestratorEnvironmentIdsAtom({
  connectedEnvironmentIdsAtom,
  // Without providers, so a provider status push leaves the thread list alone.
  configsAtom: environmentPresentations.serverConfigsAtom,
  openPermissionAtom: serverEnvironment.openProjectOrchestrator.permissionAtom,
});
