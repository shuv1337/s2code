import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import { forkCliCommand } from "../../../cli/invocation.ts";
import {
  automaticFeedbackNote,
  FEEDBACK_CLI_CLIENT_LABEL,
} from "../../../feedback/FeedbackReport.ts";
import * as Feedback from "../../../feedback/FeedbackService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { FeedbackToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(FeedbackToolkit, {
  t3_feedback: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const feedback = yield* Feedback.FeedbackService;
        return yield* feedback
          .submit(input, {
            source: scope.client?.label === FEEDBACK_CLI_CLIENT_LABEL ? "cli" : "mcp",
            ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
          })
          .pipe(
            Effect.map((outcome) =>
              "status" in outcome
                ? outcome
                : {
                    ...outcome,
                    ...(outcome.source === "mcp"
                      ? { note: automaticFeedbackNote(outcome.sent) }
                      : {}),
                    trace:
                      outcome.trace === null
                        ? null
                        : {
                            turns: outcome.trace.turns,
                            textTurns: outcome.trace.textTurns,
                            truncated: outcome.trace.truncated,
                          },
                  },
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code:
                    error._tag === "FeedbackStorageError"
                      ? "orchestration_error"
                      : "invalid_request",
                  message: error.message,
                }),
            ),
          );
      }),
    { linkedCallers: { refused: "submit feedback" } },
  ),
  t3_feedback_review: McpToolAccess.writesOwnerWork("request a feedback review", (input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!McpInvocationContext.canRequestFeedbackReview(scope)) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "Only a full-access client outside a thread can select a feedback review thread.",
        });
      }
      const { threadId, ...fields } = input;
      const feedback = yield* Feedback.FeedbackService;
      const review = yield* feedback
        .submit({ ...fields, userRequested: true, turns: 1 }, { source: "cli", threadId })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code:
                  error._tag === "FeedbackStorageError" ? "orchestration_error" : "invalid_request",
                message:
                  error._tag === "FeedbackLimitError" && error.scope === "cards"
                    ? "This turn has reached its feedback review limit. Start a new turn or choose another thread."
                    : error._tag === "FeedbackApprovalError"
                      ? `Choose an unarchived thread with at least one started turn. Use \`${forkCliCommand("thread list")}\` to find its ID.`
                      : error.message,
              }),
          ),
        );
      if ("status" in review) return review;
      return yield* new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: "The server did not return a feedback review card.",
      });
    }),
  ),
});
