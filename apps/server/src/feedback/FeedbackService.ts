import * as NodeOS from "node:os";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { forkCliCommand } from "../cli/invocation.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as Threads from "../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../project/ProjectService.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import * as Settings from "../serverSettings.ts";
import { providerDimensions } from "../telemetry/ProviderDimensions.ts";
import {
  FEEDBACK_AWAITING_APPROVAL_NOTE,
  type FeedbackAwaitingApproval,
  type FeedbackInput,
  type FeedbackLimitError,
  type FeedbackNotRequestedError,
  type FeedbackOffError,
  type FeedbackReport,
  type FeedbackSource,
  FeedbackStorageError,
  resolveFeedbackSubject,
} from "./FeedbackReport.ts";
import * as Store from "./FeedbackStore.ts";
import {
  buildFeedbackTrace,
  FEEDBACK_TRACE_ITEM_TYPES,
  feedbackTraceWindow,
} from "./FeedbackTrace.ts";
import { scrubFeedback } from "@t3tools/shared/telemetryScrub";

/** A requested report needs a turn in the user's thread to hold its card. */
export class FeedbackApprovalError extends Schema.TaggedError<FeedbackApprovalError>()(
  "FeedbackApprovalError",
  {},
) {
  override get message() {
    return "A report the user asks for is shown to them for approval in their thread, and this call has no active thread turn, so nothing was sent.";
  }
}

export interface FeedbackCaller {
  readonly source: FeedbackSource;
  readonly threadId?: ThreadId;
}

export class FeedbackService extends Context.Service<
  FeedbackService,
  {
    /**
     * Sends an unprompted report at once. A requested one is shown to the user in a card and
     * returns at once; it is stored and sent only if they choose Send.
     */
    readonly submit: (
      input: FeedbackInput,
      caller: FeedbackCaller,
    ) => Effect.Effect<
      FeedbackReport | FeedbackAwaitingApproval,
      | FeedbackOffError
      | FeedbackNotRequestedError
      | FeedbackApprovalError
      | FeedbackLimitError
      | FeedbackStorageError
    >;
  }
>()("t3/feedback/FeedbackService") {}

const storageError = (cause: unknown) => new FeedbackStorageError({ cause });

/** `mcpToolNames` is read per report: the MCP server registers tools after this service starts. */
const make = Effect.fn("FeedbackService.make")(function* (
  mcpToolNames: () => ReadonlyArray<string>,
) {
  const threads = yield* Threads.ThreadManagementService;
  const projects = yield* Projects.ProjectService;
  const providers = yield* Providers.ProviderRegistry;
  const settings = yield* Settings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const store = yield* Store.FeedbackStore;
  const failures = yield* ToolFailures.ToolFailures;

  const submit = Effect.fn("FeedbackService.submit")(function* (
    input: FeedbackInput,
    caller: FeedbackCaller,
  ) {
    const { agentFeedback } = yield* settings.getSettings.pipe(Effect.mapError(storageError));
    // Early, so a refused report shows no card; storing applies the rule again under the lock.
    yield* Store.allowedBy(agentFeedback.mode, input.userRequested, caller.source);
    const subject = resolveFeedbackSubject(input.subject, mcpToolNames());
    if (input.userRequested && caller.threadId === undefined) {
      return yield* new FeedbackApprovalError({});
    }

    const thread =
      caller.threadId === undefined
        ? undefined
        : ((yield* threads.getThreadShell(caller.threadId).pipe(Effect.mapError(storageError))) ??
          undefined);
    const project =
      thread === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* projects.getById(thread.projectId).pipe(Effect.mapError(storageError)),
          );
    const repository = project?.repositoryIdentity ?? undefined;
    const sensitive = [
      caller.threadId ?? "",
      thread?.projectId ?? "",
      NodeOS.homedir(),
      NodeOS.userInfo().username,
      NodeOS.hostname(),
      thread?.worktreePath ?? "",
      thread?.branch ?? "",
      project?.workspaceRoot ?? "",
      project?.title ?? "",
      repository?.locator.remoteUrl ?? "",
      repository?.origin?.remoteUrl ?? "",
      repository?.webUrl ?? "",
      repository?.canonicalKey ?? "",
      repository?.owner !== undefined && repository.name !== undefined
        ? `${repository.owner}/${repository.name}`
        : "",
    ];
    const fields = {
      kind: input.kind,
      subject,
      expected: scrubFeedback(input.expected, sensitive),
      actual: scrubFeedback(input.actual, sensitive),
      workaround: scrubFeedback(input.workaround, sensitive),
    };
    const id = yield* random.uuidV7();
    const runId = thread?.activeRunId ?? null;
    const providerList = yield* providers.getProviders;
    if (!input.userRequested) {
      return yield* store.store({
        id,
        preview: { ...fields, trace: null },
        source: caller.source,
        threadId: caller.threadId ?? null,
        runId,
        errorCode:
          caller.threadId === undefined
            ? undefined
            : failures.latest(caller.threadId, subject, yield* Clock.currentTimeMillis),
        dimensions:
          caller.source === "mcp" && thread !== undefined
            ? providerDimensions(providerList, thread.modelSelection)
            : {},
      });
    }

    const threadId = caller.threadId!;
    if (
      thread === undefined ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      (runId === null && caller.source !== "cli")
    )
      return yield* new FeedbackApprovalError({});
    const isEligibleFallbackRun = (candidate: {
      readonly startedAt: unknown;
      readonly status: unknown;
    }) => candidate.startedAt !== null && candidate.status !== "rolled_back";
    const runs = yield* Effect.gen(function* () {
      // Records cannot filter on started or rolled_back, so widen past unstarted (queued)
      // runs—and rolled-back runs when picking a CLI fallback turn—until enough eligible
      // runs are loaded or the whole thread has been read.
      const window = feedbackTraceWindow(input.turns);
      let limit = window;
      let runs = (yield* threads.getThreadRecords(threadId, ["runs"], { latestRunLimit: limit }))
        .runs;
      while (runs.length === limit) {
        const excluded = runs.filter(
          (candidate) =>
            candidate.startedAt === null || (runId === null && candidate.status === "rolled_back"),
        ).length;
        if (runs.length - excluded >= window) break;
        limit = window + excluded;
        runs = (yield* threads.getThreadRecords(threadId, ["runs"], { latestRunLimit: limit }))
          .runs;
      }
      return runs;
    }).pipe(Effect.mapError(storageError));
    // A manual review can arrive after the agent has finished. A queued prompt
    // has no conversation to review and must never receive the card.
    const run =
      runId === null
        ? runs.findLast(isEligibleFallbackRun)
        : (yield* threads
            .getThreadRecords(threadId, ["runs"], { runIds: [runId] })
            .pipe(Effect.mapError(storageError))).runs.find((candidate) => candidate.id === runId);
    if (run === undefined || run.rootNodeId === null) return yield* new FeedbackApprovalError({});
    // Both traces are built now, so the card shows exactly what each choice sends.
    const traces = yield* Effect.gen(function* () {
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: runs.map((candidate) => candidate.id),
        turnItemTypes: FEEDBACK_TRACE_ITEM_TYPES,
      });
      const build = (withText: boolean) =>
        buildFeedbackTrace({
          runs,
          items: turnItems,
          turns: input.turns,
          withText,
          sensitive,
          t3Tools: mcpToolNames(),
          driverOf: (candidate) =>
            providerList.find((provider) => provider.instanceId === candidate.providerInstanceId)
              ?.driver,
          submittingRunId: run.id,
        });
      return { outline: build(false), conversation: build(true) };
    }).pipe(Effect.mapError(storageError));
    yield* store.showCard({
      reportId: id,
      source: caller.source,
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId,
      preview: { ...fields, trace: traces.outline },
      conversationTrace: traces.conversation.textTurns > 0 ? traces.conversation : null,
    });
    const note =
      caller.source === "cli"
        ? `Review this report in the selected thread. Nothing was sent. After you choose Send, check \`${forkCliCommand("feedback list --json")}\` for report ${id} and its delivery status.`
        : FEEDBACK_AWAITING_APPROVAL_NOTE;
    return { status: "awaiting_approval", note } as const;
  });

  return FeedbackService.of({ submit });
});

export const layer = (mcpToolNames: () => ReadonlyArray<string>) =>
  Layer.effect(FeedbackService, make(mcpToolNames));
