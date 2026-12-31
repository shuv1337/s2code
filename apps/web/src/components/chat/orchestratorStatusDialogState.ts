import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerChatOverlay } from "./threadOverlayRetention";

/** Apart from the dialog, so the command palette can open it without loading it. */
export const orchestratorStatusDialogAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat:orchestrator-status-dialog"),
);

registerChatOverlay((shown) => {
  const threadKey = appAtomRegistry.get(orchestratorStatusDialogAtom);
  if (threadKey !== null && !shown(threadKey)) closeOrchestratorStatusDialog();
});

export function openOrchestratorStatusDialog(threadKey: string): void {
  appAtomRegistry.set(orchestratorStatusDialogAtom, threadKey);
}

export function closeOrchestratorStatusDialog(): void {
  appAtomRegistry.set(orchestratorStatusDialogAtom, null);
}
