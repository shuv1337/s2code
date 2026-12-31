import { isOrchestratorCommand } from "@t3tools/client-runtime/state/orchestrator-status";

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
 * Only local status commands can run when sending is blocked. Resolve against the live editor
 * text again at submit time since a keyboard edit can arrive before the next render.
 */
export function resolveComposerSubmission(input: {
  readonly text: string;
  readonly orchestratorThread: boolean;
  readonly target: OrchestratorComposerTarget;
  readonly sendBlocked: boolean;
}) {
  if (input.orchestratorThread && input.target === "message" && isOrchestratorCommand(input.text)) {
    return { kind: "status" } as const;
  }
  return input.sendBlocked ? ({ kind: "blocked" } as const) : ({ kind: "send" } as const);
}
