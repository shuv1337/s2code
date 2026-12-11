import {
  CommandId,
  isDelegatedAppThread,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type ThreadId,
} from "@t3tools/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { usageLimitInstanceIssue } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type { ProjectionRecords } from "./ProjectionStore.ts";
import { isSafetyRefusalFailure, resolveUpstreamVendor } from "./refusalFailbackDetector.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const REFUSAL_FAILBACK_ID_PREFIX = "refusal-failback:";
const RETRY_SWEEP_DELAY = Duration.seconds(30);
const RATIONALE_PREFIX = "failback after safety refusal from ";
const MAX_RATIONALE_LENGTH = 256;

const MUTATING_TURN_ITEM_TYPES = new Set<OrchestrationV2TurnItem["type"]>([
  "file_change",
  "command_execution",
  "dynamic_tool",
  "subagent",
  "thread_created",
  "fork",
]);

function oneLine(text: string, maxLength: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  if (line.length <= maxLength) return line;
  return `${line.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function formatRefusalFailbackRationale(
  instanceId: ProviderInstanceId,
  model: string,
): string {
  const origin = `${oneLine(instanceId, 80)} · ${oneLine(model, 120)}`;
  return oneLine(`${RATIONALE_PREFIX}${origin}`, MAX_RATIONALE_LENGTH);
}

function driverForInstance(
  instanceId: ProviderInstanceId,
  providers: readonly ServerProvider[],
  settings: ServerSettingsValue,
): ProviderDriverKind | null {
  return (
    providers.find((entry) => entry.instanceId === instanceId)?.driver ??
    settings.providerInstances[instanceId]?.driver ??
    null
  );
}

function hasMutatingRunActivity(
  runId: RunId,
  turnItems: readonly OrchestrationV2TurnItem[],
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === runId &&
      (MUTATING_TURN_ITEM_TYPES.has(item.type) ||
        (item.type === "checkpoint" &&
          (item.files.length > 0 || (item.filesTotal?.count ?? 0) > 0))),
  );
}

function isResendableUserMessage(
  message: OrchestrationV2ConversationMessage | undefined,
): message is OrchestrationV2ConversationMessage {
  return (
    message !== undefined &&
    message.role === "user" &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    (message.text.trim().length > 0 || message.attachments.length > 0)
  );
}

export type RefusalFailbackDecision =
  | {
      readonly kind: "dispatch";
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "message.dispatch" }
      >;
      readonly rationale: string;
    }
  | { readonly kind: "defer" }
  | {
      readonly kind: "skip";
      readonly reason: string;
      readonly recordReceipt: boolean;
    };

/**
 * Decides whether a failed run qualifies for an opt-in, single-attempt refusal failback to a
 * pre-configured target on a different provider instance and upstream vendor.
 */
export function refusalFailbackDecision(input: {
  readonly projection: ProjectionRecords<"runs" | "turnItems" | "runtimeRequests">;
  readonly runId: RunId;
  readonly userMessage: OrchestrationV2ConversationMessage | undefined;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsValue;
  readonly now: number;
}): RefusalFailbackDecision {
  const { enabled, target } = input.settings.refusalFailback;
  if (!enabled) {
    return { kind: "skip", reason: "Refusal failback is disabled.", recordReceipt: false };
  }
  if (target === null) {
    return {
      kind: "skip",
      reason: "No refusal failback target is configured.",
      recordReceipt: false,
    };
  }

  const { thread, runs, turnItems, runtimeRequests } = input.projection;
  const run = latestExecutedRun(runs);
  if (run?.id !== input.runId || run.status !== "failed") {
    return { kind: "skip", reason: "Run is not the latest failed run.", recordReceipt: true };
  }
  if (
    runs.some(
      (candidate) =>
        candidate.status === "preparing" ||
        candidate.status === "starting" ||
        candidate.status === "running" ||
        candidate.status === "waiting" ||
        candidate.status === "queued",
    )
  ) {
    return {
      kind: "skip",
      reason: "Another run is already active or queued on this thread.",
      recordReceipt: true,
    };
  }
  if (run.delegatedTaskId !== undefined || isDelegatedAppThread(thread)) {
    return {
      kind: "skip",
      reason: "Delegated runs and subagent threads do not fail back.",
      recordReceipt: true,
    };
  }
  if (run.failoverChainId !== undefined) {
    return {
      kind: "skip",
      reason: "Run is already part of a failover or failback chain.",
      recordReceipt: true,
    };
  }
  if (thread.providerInstanceId !== run.providerInstanceId) {
    return {
      kind: "skip",
      reason: "Thread has already moved to another provider instance.",
      recordReceipt: true,
    };
  }
  if (thread.archivedAt !== null || thread.deletedAt !== null) {
    return { kind: "skip", reason: "Thread is archived or deleted.", recordReceipt: true };
  }
  if (thread.settledOverride === "settled") {
    return { kind: "skip", reason: "Thread is settled.", recordReceipt: true };
  }
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > input.now) {
    return { kind: "skip", reason: "Thread is snoozed.", recordReceipt: true };
  }
  if (runtimeRequests.some((request) => request.status === "pending")) {
    return {
      kind: "skip",
      reason: "Thread has a pending runtime request.",
      recordReceipt: true,
    };
  }

  const sourceDriver = driverForInstance(run.providerInstanceId, input.providers, input.settings);
  const failure = latestRootProviderFailure(run, turnItems);
  if (!isSafetyRefusalFailure(sourceDriver, failure)) {
    return {
      kind: "skip",
      reason: "Failure was not detected as a provider safety refusal.",
      recordReceipt: true,
    };
  }

  if (hasMutatingRunActivity(run.id, turnItems)) {
    return {
      kind: "skip",
      reason:
        "Refused run had mutating activity; skipping failback to avoid duplicating side effects.",
      recordReceipt: true,
    };
  }

  if (!isResendableUserMessage(input.userMessage)) {
    return {
      kind: "skip",
      reason: "Original user message cannot be re-sent safely.",
      recordReceipt: true,
    };
  }

  if (target.instanceId === run.providerInstanceId) {
    return {
      kind: "skip",
      reason: "Refusal failback skipped: target uses the same provider instance that refused.",
      recordReceipt: true,
    };
  }

  const targetProvider = input.providers.find((entry) => entry.instanceId === target.instanceId);
  const targetConfig = input.settings.providerInstances[target.instanceId];
  // Startup snapshots cannot verify target auth or catalog until its probe finishes.
  if (
    targetConfig !== undefined &&
    targetConfig.enabled !== false &&
    (targetProvider === undefined || targetProvider.auth.status === "unknown")
  ) {
    return { kind: "defer" };
  }

  const targetDriver = driverForInstance(target.instanceId, input.providers, input.settings);
  const sourceVendor = resolveUpstreamVendor(sourceDriver, run.modelSelection.model);
  if (sourceVendor === null) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: could not determine upstream vendor for refusing provider (${run.providerInstanceId} · ${run.modelSelection.model}).`,
      recordReceipt: true,
    };
  }
  const targetVendor = resolveUpstreamVendor(targetDriver, target.model);
  if (targetVendor === null) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: could not determine upstream vendor for failback target (${target.instanceId} · ${target.model}).`,
      recordReceipt: true,
    };
  }
  if (sourceVendor === targetVendor) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: target uses the same upstream vendor (${targetVendor}) as the refusing provider.`,
      recordReceipt: true,
    };
  }

  if (targetProvider === undefined) {
    return {
      kind: "skip",
      reason: "Refusal failback skipped: target provider is not configured.",
      recordReceipt: true,
    };
  }
  // Do not copy provider process diagnostics into a durable routing reason.
  const issue = usageLimitInstanceIssue({
    selection: target,
    providers: [{ ...targetProvider, message: undefined, unavailableReason: undefined }],
    settings: input.settings,
    projectId: thread.projectId,
    now: input.now,
  });
  if (issue !== null) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: target provider ${issue}.`,
      recordReceipt: true,
    };
  }
  if (targetProvider.status !== "ready") {
    return {
      kind: "skip",
      reason: "Refusal failback skipped: target provider is not ready.",
      recordReceipt: true,
    };
  }
  if (
    !targetProvider.models.some(
      (model) => model.slug === target.model || model.aliases?.includes(target.model),
    )
  ) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: target provider does not offer model ${target.model}.`,
      recordReceipt: true,
    };
  }

  const id = `${REFUSAL_FAILBACK_ID_PREFIX}${run.id}`;
  const rationale = formatRefusalFailbackRationale(
    run.providerInstanceId,
    run.modelSelection.model,
  );
  return {
    kind: "dispatch",
    rationale,
    command: {
      type: "message.dispatch",
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId: thread.id,
      failoverChainId: run.id,
      modelSelection: target,
      modelSelectionExplicit: true,
      modelRouting: {
        alias: null,
        rationale,
        at: DateTime.makeUnsafe(input.now),
      },
      text: input.userMessage.text,
      ...(input.userMessage.context === undefined ? {} : { context: input.userMessage.context }),
      attachments: input.userMessage.attachments,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "server",
    },
  };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const registry = yield* ProviderRegistry.ProviderRegistry;

    const failBack = Effect.fn("RefusalFailbackWorker.failBack")(function* (
      threadId: ThreadId,
      runId: RunId,
    ) {
      const serverSettings = yield* settings.getSettings;
      if (
        !serverSettings.refusalFailback.enabled ||
        serverSettings.refusalFailback.target === null
      ) {
        return;
      }
      const commandId = CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${runId}`);
      if (Option.isSome(yield* receipts.getByCommandId(commandId))) return;

      const projection = yield* orchestrator.getThreadRecords(
        threadId,
        ["runs", "turnItems", "runtimeRequests"],
        { turnItemRunIds: [runId] },
      );
      const run = latestExecutedRun(projection.runs);
      const userMessage =
        run?.id === runId
          ? (yield* orchestrator.getMessagesById(threadId, [run.userMessageId])).get(
              run.userMessageId,
            )
          : undefined;
      const providers = yield* registry.getProviders;
      const decision = refusalFailbackDecision({
        projection,
        runId,
        userMessage,
        providers,
        settings: serverSettings,
        now: yield* Clock.currentTimeMillis,
      });

      if (decision.kind === "defer") return;
      if (decision.kind === "skip") {
        if (decision.recordReceipt) {
          yield* Effect.logInfo("orchestration-v2.refusal-failback.skipped", {
            threadId,
            runId,
            reason: decision.reason,
          });
          yield* eventSink.commitRejectedCommand({
            commandId,
            threadId,
            commandType: "message.dispatch",
            rejectedAt: yield* DateTime.now,
            error: decision.reason,
          });
        }
        return;
      }

      yield* Effect.logInfo("orchestration-v2.refusal-failback", {
        threadId,
        runId,
        from: projection.thread.providerInstanceId,
        to: decision.command.modelSelection?.instanceId,
        rationale: decision.rationale,
      });
      yield* threads.dispatch(decision.command);
    });

    const logFailure = (threadId: ThreadId) => (cause: unknown) =>
      Effect.logWarning("orchestration-v2.refusal-failback.failed", { threadId, cause });

    // Receipts preserve both dispatched and skipped decisions across sweeps and restarts.
    const sweep = Effect.fn("RefusalFailbackWorker.sweep")(function* () {
      const serverSettings = yield* settings.getSettings;
      if (
        !serverSettings.refusalFailback.enabled ||
        serverSettings.refusalFailback.target === null
      ) {
        return;
      }
      const { threads: shells } = yield* orchestrator.getShellSnapshot();
      for (const shell of shells) {
        if (
          shell.status !== "failed" ||
          shell.lastErrorClass !== "provider_error" ||
          shell.latestRunId === null
        ) {
          continue;
        }
        yield* failBack(shell.id, shell.latestRunId).pipe(Effect.catchCause(logFailure(shell.id)));
      }
    });

    const scope = yield* Scope.Scope;
    const sweepSafely = sweep().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("orchestration-v2.refusal-failback.sweep-failed", { cause }),
      ),
    );
    const retryLater = sweepSafely.pipe(Effect.delay(RETRY_SWEEP_DELAY), Effect.forkIn(scope));

    // Run finalization commits `run.updated`, so the failure item is already persisted.
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "failed"
          ? failBack(event.payload.threadId, event.payload.id).pipe(
              Effect.catchCause((cause) =>
                logFailure(event.payload.threadId)(cause).pipe(Effect.andThen(retryLater)),
              ),
            )
          : Effect.void,
      ),
    );
    yield* forkParked(Stream.runForEach(registry.streamChanges, () => sweepSafely));
    yield* forkParked(sweepSafely);
  }),
).pipe(Layer.provide(CommandReceiptStore.layer));
