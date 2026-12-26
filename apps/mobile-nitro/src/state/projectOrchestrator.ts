import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { m } from "../i18n/messages.ts";
import { alert } from "../ui/uikit.ts";
import { environmentPresentations } from "./environments.ts";
import {
  createProjectOrchestratorEnvironmentIdsAtom,
  projectOrchestratorOpenError,
} from "@t3tools/client-runtime/state/project-orchestration";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { connectedEnvironmentIdsAtom } from "./threadList.ts";

export const projectOrchestratorEnvironmentIdsAtom = createProjectOrchestratorEnvironmentIdsAtom({
  connectedEnvironmentIdsAtom,
  // Without providers, so a provider status push leaves the thread list alone.
  configsAtom: environmentPresentations.serverConfigsAtom,
  openPermissionAtom: serverEnvironment.openProjectOrchestrator.permissionAtom,
});

/**
 * Opens a machine's Orchestrator conversation. The machine answers with the thread, creating it
 * the first time, so the route opens by id before the thread reaches this client's list.
 */
export async function openProjectOrchestrator(
  environmentId: EnvironmentId,
  openThread: (threadId: ThreadId) => void,
): Promise<void> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.openProjectOrchestrator,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (result._tag === "Success") {
    openThread(result.value.threadId);
    return;
  }
  if (isAtomCommandInterrupted(result)) return;
  alert(m(projectOrchestratorOpenError), atomCommandFailureMessage(result, m));
}
