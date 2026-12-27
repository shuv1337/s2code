import {
  parseOrchestratorSlashCommand,
  type OrchestratorSlashCommand,
} from "@t3tools/client-runtime/state/orchestrator-weights";

/**
 * Where the text in the thread composer is going.
 * `answer` is only a submit of answer text. A question card beside the composer is not one:
 * that answer lives in its own draft.
 */
export type OrchestratorComposerTarget = "message" | "answer" | "approval-feedback" | "queued-edit";

/**
 * The composer's send target. A queued edit is the text being saved. Approval feedback is the
 * text only when the composer is collecting it. An open question does not change this composer:
 * its answer is submitted from the question card.
 */
export function orchestratorComposerSendTarget(input: {
  readonly queuedEdit: boolean;
  readonly approvalFeedback: boolean;
  readonly questionCardOpen: boolean;
}): OrchestratorComposerTarget {
  if (input.queuedEdit) return "queued-edit";
  if (input.approvalFeedback && !input.questionCardOpen) return "approval-feedback";
  return "message";
}

/**
 * Exact `/weights`, `/confidence`, and `/orchestrator` stay on the device for a normal send.
 * An answer, approval feedback, or queued edit is the user's text and is left as typed.
 */
export function orchestratorCommandForSend(
  text: string,
  target: OrchestratorComposerTarget,
): OrchestratorSlashCommand | null {
  if (target !== "message") return null;
  return parseOrchestratorSlashCommand(text);
}

/** A comparison may be added only to the thread's own composer, after its saved text has loaded. */
export function comparisonDraftAllowed(
  target: OrchestratorComposerTarget,
  draftsReady: boolean,
): boolean {
  return draftsReady && target === "message";
}
