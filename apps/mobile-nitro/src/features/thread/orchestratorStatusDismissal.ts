import {
  orchestratorStatusDismissalsAtom,
  withOrchestratorStatusDismissed,
  withoutOrchestratorStatusDismissal,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { freshSessionAtom } from "../../state/composerDrafts.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export function orchestratorStatusKey(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

/** Hides the status card for this provider session. An armed `/clear` covers the session it starts. */
export function dismissOrchestratorStatus(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  session: string,
): void {
  const key = orchestratorStatusKey(environmentId, threadId);
  const armed = appAtomRegistry.get(freshSessionAtom(key));
  const dismissals = appAtomRegistry.get(orchestratorStatusDismissalsAtom);
  appAtomRegistry.set(
    orchestratorStatusDismissalsAtom,
    withOrchestratorStatusDismissed(dismissals, key, { session, armed }),
  );
}

/** `/clear` armed a fresh session, so the status card shows for it. */
export function clearOrchestratorStatusDismissal(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): void {
  const key = orchestratorStatusKey(environmentId, threadId);
  const dismissals = appAtomRegistry.get(orchestratorStatusDismissalsAtom);
  const next = withoutOrchestratorStatusDismissal(dismissals, key);
  if (next === dismissals) return;
  appAtomRegistry.set(orchestratorStatusDismissalsAtom, next);
}
