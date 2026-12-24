import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ServerCommand,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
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
import {
  isSafetyRefusalFailure,
  refusalFailbackDispatchIssue,
  resolveUpstreamVendor,
} from "./refusalFailbackDetector.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

export const REFUSAL_FAILBACK_ID_PREFIX = "refusal-failback:";
const RETRY_SWEEP_DELAY = Duration.seconds(30);
const RATIONALE_PREFIX = "failback after safety refusal from ";
const MAX_RATIONALE_LENGTH = 256;

// Allowlist of strictly passive turn items so approvals and any unknown/new item types fail closed.
const ALWAYS_PASSIVE_TURN_ITEM_TYPES = new Set<string>([
  "user_message",
  "assistant_message",
  "reasoning",
  "error",
  "system_notice",
  "notification",
  "handoff",
  "compaction",
  "proposed_plan",
  "todo_list",
]);

// OpenCode maps tools by substring so mutating tools (e.g. ast_grep_replace, lsp_rename) can land
// as file_search/web_search; trust search items as passive only for Claude and Codex.
const TRUSTED_SEARCH_DRIVERS = new Set<string>(["claudeAgent", "codex"]);

const ACCEPTED_APPROVAL_DECISIONS = new Set<string>(["accept", "acceptForSession", "acceptAlways"]);

const TERMINAL_DISPATCH_REJECTION_TAGS = new Set<string>([
  "OrchestratorDispatchError",
  "OrchestratorCommandRejectedError",
  "OrchestratorThreadAboveModeLimitError",
  "OrchestratorRuntimeModeAboveCeilingError",
  "OrchestratorSteerBlockedByQuestionError",
  "ThreadManagementProviderInstanceDisabledError",
  "ThreadManagementProviderInstanceUnavailableError",
  "ThreadManagementThreadNotFoundError",
  "ThreadManagementThreadArchivedError",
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

function isPassiveTurnItem(
  item: OrchestrationV2TurnItem,
  sourceDriver: ProviderDriverKind | null,
): boolean {
  if (ALWAYS_PASSIVE_TURN_ITEM_TYPES.has(item.type)) return true;
  if (item.type === "file_search" || item.type === "web_search") {
    return sourceDriver !== null && TRUSTED_SEARCH_DRIVERS.has(sourceDriver);
  }
  if (item.type === "checkpoint") {
    return item.files.length === 0 && (item.filesTotal?.count ?? 0) === 0;
  }
  return false;
}

function hasSteeredUserMessage(
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  turnItems: readonly OrchestrationV2TurnItem[],
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === run.id && item.type === "user_message" && item.messageId !== run.userMessageId,
  );
}

function hasMutatingRunActivity(
  run: Pick<OrchestrationV2Run, "id" | "rootNodeId">,
  sourceDriver: ProviderDriverKind | null,
  nodes: readonly OrchestrationV2ExecutionNode[],
  turnItems: readonly OrchestrationV2TurnItem[],
  runtimeRequests: readonly OrchestrationV2RuntimeRequest[],
): boolean {
  if (turnItems.some((item) => item.runId === run.id && !isPassiveTurnItem(item, sourceDriver))) {
    return true;
  }
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  return runtimeRequests.some((request) => {
    if (
      request.status !== "resolved" ||
      request.decision === undefined ||
      !ACCEPTED_APPROVAL_DECISIONS.has(request.decision)
    ) {
      return false;
    }
    if (run.rootNodeId !== null && request.nodeId === run.rootNodeId) return true;
    const node = nodeById.get(request.nodeId);
    // Fail closed if an accepted approval's node record is absent from the projection.
    return node === undefined || node.runId === run.id;
  });
}

function isGenuineUserMessage(
  message: OrchestrationV2ConversationMessage | undefined,
  run: Pick<OrchestrationV2Run, "outputSchema">,
): message is OrchestrationV2ConversationMessage {
  return (
    message !== undefined &&
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.context?.guest === undefined &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined &&
    message.idleCompaction === undefined &&
    message.workflowScript !== true &&
    run.outputSchema === undefined &&
    (message.text.trim().length > 0 || message.attachments.length > 0)
  );
}

function isPendingStartupProbe(
  config: ServerSettingsValue["providerInstances"][ProviderInstanceId] | undefined,
  provider: ServerProvider | undefined,
): boolean {
  return (
    config !== undefined &&
    config.enabled !== false &&
    (provider === undefined || (provider.auth.status === "unknown" && provider.status !== "error"))
  );
}

function isTerminalDispatchRejection(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false;
  return typeof error._tag === "string" && TERMINAL_DISPATCH_REJECTION_TAGS.has(error._tag);
}

function rejectionReasonFromError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return oneLine(error.message, MAX_RATIONALE_LENGTH);
  }
  return oneLine(String(error), MAX_RATIONALE_LENGTH);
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
 * pre-configured target on a different provider instance and verified upstream vendor.
 */
export function refusalFailbackDecision(input: {
  readonly projection: ProjectionRecords<"runs" | "nodes" | "turnItems" | "runtimeRequests">;
  readonly runId: RunId;
  readonly userMessage: OrchestrationV2ConversationMessage | undefined;
  readonly providers: readonly ServerProvider[];
  readonly settings: ServerSettingsValue;
  readonly now: number;
}): RefusalFailbackDecision {
  const { enabled, target, enabledAt } = input.settings.refusalFailback;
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
  const enabledAtMs = enabledAt === null ? NaN : Date.parse(enabledAt);
  if (!Number.isFinite(enabledAtMs)) {
    return {
      kind: "skip",
      reason: "Refusal failback activation timestamp is missing.",
      recordReceipt: false,
    };
  }

  const { thread, runs, nodes, turnItems, runtimeRequests } = input.projection;
  const run = latestExecutedRun(runs);
  if (run?.id !== input.runId || run.status !== "failed") {
    return { kind: "skip", reason: "Run is not the latest failed run.", recordReceipt: true };
  }

  const dispatchIssue = refusalFailbackDispatchIssue(
    input.projection,
    input.runId,
    DateTime.makeUnsafe(input.now),
    { settings: input.settings, modelSelection: target },
  );
  if (dispatchIssue !== null) {
    return { kind: "skip", reason: dispatchIssue, recordReceipt: true };
  }

  const sourceProvider = input.providers.find(
    (entry) => entry.instanceId === run.providerInstanceId,
  );
  const sourceDriver = driverForInstance(run.providerInstanceId, input.providers, input.settings);
  const failure = latestRootProviderFailure(run, turnItems);
  if (!isSafetyRefusalFailure(sourceDriver, failure)) {
    return {
      kind: "skip",
      reason: "Failure was not detected as a provider safety refusal.",
      recordReceipt: true,
    };
  }

  if (hasSteeredUserMessage(run, turnItems)) {
    return {
      kind: "skip",
      reason: "Refused run received follow-up steer messages; skipping failback.",
      recordReceipt: true,
    };
  }

  if (hasMutatingRunActivity(run, sourceDriver, nodes, turnItems, runtimeRequests)) {
    return {
      kind: "skip",
      reason:
        "Refused run had mutating or unverified activity; skipping failback to avoid duplicating side effects.",
      recordReceipt: true,
    };
  }

  if (!isGenuineUserMessage(input.userMessage, run)) {
    return {
      kind: "skip",
      reason: "Only genuinely user-authored messages can fail back.",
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

  const sourceConfig = input.settings.providerInstances[run.providerInstanceId];
  const targetProvider = input.providers.find((entry) => entry.instanceId === target.instanceId);
  const targetConfig = input.settings.providerInstances[target.instanceId];
  // Startup snapshots cannot verify auth or non-custom catalogs until probes finish.
  if (
    isPendingStartupProbe(sourceConfig, sourceProvider) ||
    isPendingStartupProbe(targetConfig, targetProvider)
  ) {
    return { kind: "defer" };
  }

  const targetDriver = driverForInstance(target.instanceId, input.providers, input.settings);
  const sourceVendor = resolveUpstreamVendor(
    sourceDriver,
    run.modelSelection.model,
    sourceProvider,
    sourceConfig,
  );
  if (sourceVendor === null) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: could not determine verified upstream vendor for refusing provider (${run.providerInstanceId} · ${run.modelSelection.model}).`,
      recordReceipt: true,
    };
  }
  const targetVendor = resolveUpstreamVendor(
    targetDriver,
    target.model,
    targetProvider,
    targetConfig,
  );
  if (targetVendor === null) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: could not determine verified upstream vendor for failback target (${target.instanceId} · ${target.model}).`,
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
  if (!targetProvider.models.some((model) => model.slug === target.model)) {
    return {
      kind: "skip",
      reason: `Refusal failback skipped: target provider does not offer canonical model ${target.model}.`,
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
      refusalFailbackOfRunId: run.id,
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

export interface RefusalFailbackWorkerHooks {
  readonly onRunDeferred?: (runId: RunId) => Effect.Effect<void>;
  readonly onSweepComplete?: (source: "startup" | "registry" | "retry") => Effect.Effect<void>;
}

export function makeLayer(hooks?: RefusalFailbackWorkerHooks) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const registry = yield* ProviderRegistry.ProviderRegistry;

      const recordSkipReceipt = Effect.fn("RefusalFailbackWorker.recordSkipReceipt")(function* (
        threadId: ThreadId,
        commandId: CommandId,
        reason: string,
      ) {
        if (Option.isSome(yield* receipts.getByCommandId(commandId))) return;
        yield* eventSink.commitRejectedCommand({
          commandId,
          threadId,
          commandType: "message.dispatch",
          rejectedAt: yield* DateTime.now,
          error: reason,
        });
      });

      const failBack = Effect.fn("RefusalFailbackWorker.failBack")(function* (
        threadId: ThreadId,
        runId: RunId,
      ) {
        const serverSettings = yield* settings.getSettings;
        if (
          !serverSettings.refusalFailback.enabled ||
          serverSettings.refusalFailback.target === null ||
          serverSettings.refusalFailback.enabledAt === null
        ) {
          return;
        }
        const commandId = CommandId.make(`${REFUSAL_FAILBACK_ID_PREFIX}${runId}`);
        if (Option.isSome(yield* receipts.getByCommandId(commandId))) return;

        const projection = yield* orchestrator.getThreadRecords(
          threadId,
          ["runs", "nodes", "turnItems", "runtimeRequests"],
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

        if (decision.kind === "defer") {
          if (hooks?.onRunDeferred !== undefined) {
            yield* hooks.onRunDeferred(runId);
          }
          return;
        }
        if (decision.kind === "skip") {
          if (decision.recordReceipt) {
            yield* Effect.logInfo("orchestration-v2.refusal-failback.skipped", {
              threadId,
              runId,
              reason: decision.reason,
            });
            yield* recordSkipReceipt(threadId, commandId, decision.reason);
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
        yield* threads.dispatch(decision.command).pipe(
          Effect.catchIf(isTerminalDispatchRejection, (error) => {
            const reason = rejectionReasonFromError(error);
            return Effect.logInfo("orchestration-v2.refusal-failback.skipped", {
              threadId,
              runId,
              reason,
            }).pipe(Effect.andThen(recordSkipReceipt(threadId, commandId, reason)));
          }),
        );
      });

      const logFailure = (threadId: ThreadId) => (cause: unknown) =>
        Effect.logWarning("orchestration-v2.refusal-failback.failed", { threadId, cause });

      // Receipts preserve both dispatched and skipped decisions across sweeps and restarts.
      const sweep = Effect.fn("RefusalFailbackWorker.sweep")(function* () {
        const serverSettings = yield* settings.getSettings;
        if (
          !serverSettings.refusalFailback.enabled ||
          serverSettings.refusalFailback.target === null ||
          serverSettings.refusalFailback.enabledAt === null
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
          yield* failBack(shell.id, shell.latestRunId).pipe(
            Effect.catchCause(logFailure(shell.id)),
          );
        }
      });

      const scope = yield* Scope.Scope;
      const sweepSafely = (source: "startup" | "registry" | "retry") =>
        sweep().pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.refusal-failback.sweep-failed", { cause }),
          ),
          Effect.andThen(
            hooks?.onSweepComplete !== undefined ? hooks.onSweepComplete(source) : Effect.void,
          ),
        );
      const retryLater = sweepSafely("retry").pipe(
        Effect.delay(RETRY_SWEEP_DELAY),
        Effect.forkIn(scope),
      );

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
      yield* forkParked(Stream.runForEach(registry.streamChanges, () => sweepSafely("registry")));
      yield* forkParked(sweepSafely("startup"));
    }),
  ).pipe(Layer.provide(CommandReceiptStore.layer));
}

export const layer = makeLayer();
