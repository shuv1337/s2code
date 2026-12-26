import { projectOrchestratorOpenError } from "@t3tools/client-runtime/state/project-orchestration";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { OpenThread } from "../home/HostPressurePill";

/**
 * Opens a machine's Orchestrator conversation. The machine answers with the thread, creating it
 * the first time, so the route opens by id before the thread reaches this client's list.
 */
export function useOpenProjectOrchestrator(openThread: OpenThread) {
  const open = useAtomCommand(serverEnvironment.openProjectOrchestrator, { reportFailure: false });
  const m = useMessages();
  return async (environmentId: EnvironmentId): Promise<void> => {
    const result = await open({ environmentId, input: {} });
    if (result._tag === "Success") {
      openThread({ environmentId, threadId: result.value.threadId });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(m(projectOrchestratorOpenError), atomCommandFailureMessage(result, m));
  };
}
