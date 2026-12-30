import type { OrchestratorSlashCommand } from "@t3tools/client-runtime/state/orchestrator-weights";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { registerChatOverlay } from "./threadOverlayRetention";

/** Apart from the dialog, so the command palette can open it without loading it. */
export const orchestratorStatusDialogAtom = Atom.make<{
  readonly threadKey: string;
  /** The command whose section takes focus. */
  readonly command: OrchestratorSlashCommand;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("chat:orchestrator-status-dialog"));

registerChatOverlay((shown) => {
  const entry = appAtomRegistry.get(orchestratorStatusDialogAtom);
  if (entry !== null && !shown(entry.threadKey)) closeOrchestratorStatusDialog();
});

export function openOrchestratorStatusDialog(
  threadKey: string,
  command: OrchestratorSlashCommand,
): void {
  appAtomRegistry.set(orchestratorStatusDialogAtom, { threadKey, command });
}

export function closeOrchestratorStatusDialog(): void {
  appAtomRegistry.set(orchestratorStatusDialogAtom, null);
}
