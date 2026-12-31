import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  type NodeId,
  NonNegativeInt,
  PositiveInt,
  type RunId,
  type RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type LeadBinding,
  LeadId,
  type LeadRef,
  type SupervisorDeliveryRecord,
  type SupervisorDeliveryState,
  type SupervisorWakeKind,
  SupervisorWakePayload,
  buildTaskCompletionSupervisorWake,
  canonicalWakePayloadFingerprint,
  supervisorWakeEventKey,
  sameLeadRef,
  supervisedSubjectKey,
} from "@t3tools/contracts/leadSupervision";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import {
  type RuntimeMode,
  type ProviderInteractionMode,
  isRuntimeModeAbove,
  isInteractionModeAbove,
} from "@t3tools/contracts/providerPolicy";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerActivation, forkParked } from "../serverActivation.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { DispatchMinTargetModes } from "./DispatchModeLimit.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const RETRY_MAX_BACKOFF = Duration.minutes(5);
const STREAM_RETRY_MAX_BACKOFF = Duration.seconds(5);
const MAX_DELIVERY_ATTEMPTS = 12;

const SupervisorDeliveryRetryBaseDelay = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/RetryBaseDelay",
  { defaultValue: () => Duration.seconds(2) },
);

const SupervisorDeliveryDrainInterval = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/DrainInterval",
  { defaultValue: () => Duration.seconds(5) },
);

const SupervisorDeliveryStreamRetryDelay = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/StreamRetryDelay",
  { defaultValue: () => Duration.millis(200) },
);

export const SupervisorDeliveryErrorReason = Schema.Literals([
  "request_conflict",
  "capability_denied",
  "target_unavailable",
  "persistence_error",
]);
export type SupervisorDeliveryErrorReason = typeof SupervisorDeliveryErrorReason.Type;

export class SupervisorDeliveryError extends Schema.TaggedError<SupervisorDeliveryError>()(
  "SupervisorDeliveryError",
  {
    reason: SupervisorDeliveryErrorReason,
    detail: TrimmedNonEmptyString,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface DeliveryRow {
  readonly event_key: string;
  readonly recipient_home_environment_id: string;
  readonly recipient_lead_id: string;
  readonly source_environment_id: string;
  readonly source_thread_id: string;
  readonly event_kind: SupervisorWakeKind;
  readonly payload_fingerprint: string;
  readonly payload_json: string;
  readonly state: SupervisorDeliveryState;
  readonly claimed_generation: number | null;
  readonly claimed_target_environment_id: string | null;
  readonly claimed_target_thread_id: string | null;
  readonly required_runtime_mode: RuntimeMode | null;
  readonly required_interaction_mode: ProviderInteractionMode | null;
  readonly delivery_receipt_id: string | null;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

type TrimmedString = typeof TrimmedNonEmptyString.Type;

export interface EnqueueSupervisorWakeInput {
  readonly expectedEdge?: { readonly childKey: string; readonly revision: number };
  readonly eventKey: TrimmedString;
  readonly recipient: LeadRef;
  readonly source: ScopedThreadRef;
  readonly kind: SupervisorWakeKind;
  readonly taskId?: NodeId | undefined;
  readonly runId?: RunId | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly terminalOccurrence?: TrimmedString | undefined;
  readonly summary: TrimmedString;
  readonly text: TrimmedString;
  readonly createdAt?: IsoDateTime | undefined;
}

export interface EnqueueSupervisorWakeResult {
  readonly record: SupervisorDeliveryRecord;
  readonly replayed: boolean;
}

const decodePayloadJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorWakePayload));
const encodePayloadJson = Schema.encodeEffect(Schema.fromJsonString(SupervisorWakePayload));

const failDelivery = (reason: SupervisorDeliveryErrorReason, detail: string, cause?: unknown) =>
  Effect.fail(
    new SupervisorDeliveryError({
      reason,
      detail: TrimmedNonEmptyString.make(detail),
      ...(cause === undefined ? {} : { cause }),
    }),
  );

const mapPersistenceError =
  (detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, SupervisorDeliveryError, R> =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("supervisor delivery persistence operation failed", { detail, cause }),
      ),
      Effect.mapError(
        (cause) =>
          new SupervisorDeliveryError({
            reason: "persistence_error",
            detail: TrimmedNonEmptyString.make(detail),
            cause,
          }),
      ),
    );

const wakeHash = (rowKey: string): string => canonicalJsonDigest(rowKey).slice(0, 32);

const wakeCommandId = (rowKey: string, generation: number, attemptCount = 1): CommandId =>
  CommandId.make(
    `server:supervisor-wake:${wakeHash(rowKey)}:g${generation}:a${Math.max(1, attemptCount)}`,
  );

const isReceiptUncommitted = (r: Option.Option<CommandReceiptStore.CommandReceiptV2>): boolean =>
  Option.isNone(r) || r.value.status === "rejected";

const wakeMessageId = (rowKey: string, generation: number, attempt: number): MessageId =>
  MessageId.make(`message:supervisor-wake:${wakeHash(rowKey)}:g${generation}:a${attempt}`);

const wakeCancelCommandId = (rowKey: string, generation: number, runId: RunId): CommandId =>
  CommandId.make(`server:supervisor-wake-cancel:${wakeHash(rowKey)}:g${generation}:${runId}`);

const isObservedRunStatus = (status: OrchestrationV2Run["status"]): boolean =>
  status === "running" || status === "waiting" || status === "completed";

const isTerminalTaskStatus = (
  status: OrchestrationV2Subagent["status"],
): status is "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

const isTerminalLocalDispatchError = (error: Orchestrator.OrchestratorV2Error): boolean =>
  error._tag === "OrchestratorSubagentThreadReadOnlyError" ||
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorThreadAboveModeLimitError" ||
  error._tag === "OrchestratorThreadMovedError" ||
  (error._tag === "OrchestratorDispatchError" &&
    typeof error.cause === "string" &&
    (error.cause.includes("is deleted") || error.cause.includes("is archived")));

const extractDispatchedRun = (
  storedEvents: ReadonlyArray<{ readonly event: OrchestrationV2DomainEvent }>,
  messageId: MessageId,
): OrchestrationV2Run | undefined =>
  storedEvents
    .filter(
      (
        stored,
      ): stored is {
        readonly event: Extract<
          OrchestrationV2DomainEvent,
          { type: "run.created" | "run.updated" }
        >;
      } => stored.event.type === "run.created" || stored.event.type === "run.updated",
    )
    .map((stored) => stored.event.payload)
    .findLast((run) => run.userMessageId === messageId);

const truncateError = (message: string): TrimmedString => {
  const trimmed = message.trim();
  const bounded = Array.from(trimmed.length > 0 ? trimmed : "Delivery failed.")
    .slice(0, 500)
    .join("");
  return TrimmedNonEmptyString.make(bounded);
};

export class SupervisorDelivery extends Context.Service<
  SupervisorDelivery,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly enqueueWake: (
      input: EnqueueSupervisorWakeInput,
    ) => Effect.Effect<EnqueueSupervisorWakeResult, SupervisorDeliveryError>;
    readonly cancelPendingWakesForRequest: (
      source: ScopedThreadRef,
      requestId: RuntimeRequestId,
    ) => Effect.Effect<void, SupervisorDeliveryError>;
    readonly drain: () => Effect.Effect<void, SupervisorDeliveryError>;
    readonly listDeliveries: () => Effect.Effect<
      ReadonlyArray<SupervisorDeliveryRecord>,
      SupervisorDeliveryError
    >;
    readonly getDelivery: (
      eventKey: TrimmedString,
    ) => Effect.Effect<SupervisorDeliveryRecord | null, SupervisorDeliveryError>;
    readonly handleEvent: (
      event: OrchestrationV2DomainEvent,
    ) => Effect.Effect<void, SupervisorDeliveryError>;
  }
>()("t3/orchestration-v2/SupervisorDelivery") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const leadSupervision = yield* LeadSupervision.LeadSupervision;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const hereId = yield* environmentIdentity.getEnvironmentId;
  const commandReceipts = yield* Effect.serviceOption(CommandReceiptStore.CommandReceiptStoreV2);
  const retryBaseDelay = yield* SupervisorDeliveryRetryBaseDelay;
  const drainInterval = yield* SupervisorDeliveryDrainInterval;
  const streamRetryBase = yield* SupervisorDeliveryStreamRetryDelay;

  const deliveryLocks = yield* KeyedLock.make<string>();
  const drainSignal = yield* Queue.sliding<void>(1);

  const recordFromRow = Effect.fnUntraced(function* (row: DeliveryRow) {
    const payload = yield* decodePayloadJson(row.payload_json).pipe(
      mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
    );
    return {
      eventKey: TrimmedNonEmptyString.make(row.event_key),
      recipient: {
        homeEnvironmentId: EnvironmentId.make(row.recipient_home_environment_id),
        leadId: LeadId.make(row.recipient_lead_id),
      },
      source: {
        environmentId: EnvironmentId.make(row.source_environment_id),
        threadId: ThreadId.make(row.source_thread_id),
      },
      eventKind: row.event_kind,
      payloadFingerprint: TrimmedNonEmptyString.make(row.payload_fingerprint),
      payload,
      state: row.state,
      claimedGeneration:
        row.claimed_generation === null ? null : PositiveInt.make(row.claimed_generation),
      claimedTargetEnvironmentId:
        row.claimed_target_environment_id === null
          ? null
          : EnvironmentId.make(row.claimed_target_environment_id),
      claimedTargetThreadId:
        row.claimed_target_thread_id === null ? null : ThreadId.make(row.claimed_target_thread_id),
      deliveryReceiptId:
        row.delivery_receipt_id === null
          ? null
          : TrimmedNonEmptyString.make(row.delivery_receipt_id),
      attemptCount: NonNegativeInt.make(row.attempt_count),
      nextRetryAt: row.next_retry_at === null ? null : IsoDateTime.make(row.next_retry_at),
      lastError: row.last_error === null ? null : TrimmedNonEmptyString.make(row.last_error),
      createdAt: IsoDateTime.make(row.created_at),
      updatedAt: IsoDateTime.make(row.updated_at),
    } satisfies SupervisorDeliveryRecord;
  });

  const queryRowByKey = Effect.fnUntraced(function* (rowKey: string) {
    const rows = yield* sql<DeliveryRow>`
      SELECT event_key,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_thread_id, required_runtime_mode, required_interaction_mode,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE event_key = ${rowKey}
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to query supervisor delivery row."));
    return rows[0] ?? null;
  });

  const nextBackoffIso = Effect.fnUntraced(function* (attemptCount: number) {
    const now = yield* DateTime.now;
    const exponent = Math.min(Math.max(0, attemptCount - 1), 8);
    const delay = Duration.min(
      Duration.times(retryBaseDelay, Math.pow(2, exponent)),
      RETRY_MAX_BACKOFF,
    );
    return IsoDateTime.make(DateTime.formatIso(DateTime.addDuration(now, delay)));
  });

  const markAcknowledged = Effect.fnUntraced(function* (rowKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'acknowledged', cancellation_kind = NULL, next_retry_at = NULL, last_error = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched', 'cancelling', 'superseding')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const markCancelled = Effect.fnUntraced(function* (
    rowKey: string,
    kind: "transfer" | "final" = "final",
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled', cancellation_kind = ${kind}, next_retry_at = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched', 'cancelling', 'superseding')
    `.pipe(mapPersistenceError("Failed to cancel supervisor delivery."));
  });

  const markBlocked = Effect.fnUntraced(function* (rowKey: string, errorMessage: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'blocked', next_retry_at = NULL, last_error = ${bounded}, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to mark supervisor delivery blocked."));
  });

  const resetToPending = Effect.fnUntraced(function* (
    rowKey: string,
    options?: {
      readonly nextRetryAt?: IsoDateTime | null | undefined;
      readonly lastError?: string | null | undefined;
    },
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const nextRetryAt = options?.nextRetryAt ?? null;
    const lastError = options?.lastError == null ? null : truncateError(options.lastError);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending', cancellation_kind = NULL,
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('dispatched', 'superseding')
    `.pipe(mapPersistenceError("Failed to reset supervisor delivery to pending."));
  });

  const recordRetryBackoff = Effect.fnUntraced(function* (
    rowKey: string,
    attemptCount: number,
    errorMessage: string,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    if (attemptCount >= MAX_DELIVERY_ATTEMPTS) {
      yield* markBlocked(rowKey, `Delivery exhausted retries: ${bounded}`);
      return;
    }
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending', cancellation_kind = NULL,
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        attempt_count = ${attemptCount},
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to schedule supervisor delivery retry."));
  });

  /**
   * Checks whether a local dispatched claim was observed, promoted to a steer, still queued
   * (and can be cancelled if superseded), or never committed.
   *
   * INVARIANT: Whenever projection reads, cancel dispatch, or observation status are unknown or
   * fail, ALWAYS retain `dispatched` so a second wake can never be emitted.
   */
  const reconcileLocalDispatchedRowLocked = Effect.fnUntraced(function* (
    row: DeliveryRow,
    activeBinding: LeadBinding | null,
  ): Effect.fn.Return<
    | "acknowledged"
    | "retry_scheduled"
    | "reset_pending"
    | "cancelled"
    | "unobserved_failed"
    | "retained",
    never
  > {
    const final = row.state === "cancelling";
    const isSuperseded =
      final ||
      row.state === "superseding" ||
      activeBinding === null ||
      activeBinding.generation !== row.claimed_generation ||
      activeBinding.target.environmentId !== row.claimed_target_environment_id ||
      activeBinding.target.threadId !== row.claimed_target_thread_id;

    const finishUnobserved = Effect.fnUntraced(function* (retry: boolean) {
      if (retry && !final) {
        const reset = yield* Effect.exit(resetToPending(row.event_key));
        return reset._tag === "Success" ? ("reset_pending" as const) : ("retained" as const);
      }
      const cancelled = yield* Effect.exit(markCancelled(row.event_key, "final"));
      return cancelled._tag === "Success" ? ("cancelled" as const) : ("retained" as const);
    });

    // Incomplete local claim (no target or no receipt recorded) could not have been dispatched.
    if (
      row.claimed_target_environment_id === null ||
      row.claimed_target_thread_id === null ||
      row.delivery_receipt_id === null ||
      row.claimed_generation === null
    ) {
      return yield* finishUnobserved(true);
    }

    if (row.claimed_target_environment_id !== hereId) {
      return "retained";
    }

    const targetThreadId = ThreadId.make(row.claimed_target_thread_id);
    const receiptMessageId = MessageId.make(row.delivery_receipt_id);
    const finishFailedStart = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
      if (run.status !== "failed") return yield* finishUnobserved(isSuperseded);
      if (!isSuperseded) {
        const items = yield* projections
          .getThreadRecords(targetThreadId, ["turnItems"], {
            turnItemTypes: ["error"],
            turnItemRunIds: [run.id],
          })
          .pipe(Effect.result);
        if (items._tag === "Failure") return "retained" as const;
        if (latestRootProviderFailure(run, items.success.turnItems)?.class !== "validation_error") {
          const retry = yield* Effect.exit(
            recordRetryBackoff(
              row.event_key,
              row.attempt_count,
              "Supervisor wake failed before provider start.",
            ),
          );
          return retry._tag === "Success" ? ("retry_scheduled" as const) : ("retained" as const);
        }
      }
      const result = yield* finishUnobserved(isSuperseded);
      return result === "cancelled" ? ("unobserved_failed" as const) : result;
    });

    const threadOpt = yield* projections.findThread(targetThreadId).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "supervisor delivery projection read failed; retaining dispatched claim",
          {
            eventKey: row.event_key,
            targetThreadId,
            cause,
          },
        ).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(threadOpt)) return "retained";

    const recordsOpt =
      threadOpt.value === null
        ? Option.some({
            messages: [] as ReadonlyArray<{ readonly id: MessageId; readonly runId: RunId | null }>,
            runs: [] as ReadonlyArray<OrchestrationV2Run>,
          })
        : yield* projections
            .getThreadRecords(targetThreadId, ["messages", "runs"], {
              messageIds: [receiptMessageId],
            })
            .pipe(
              Effect.asSome,
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "supervisor delivery records read failed; retaining dispatched claim",
                  { eventKey: row.event_key, targetThreadId, cause },
                ).pipe(Effect.as(Option.none())),
              ),
            );
    if (Option.isNone(recordsOpt)) return "retained";

    const message = recordsOpt.value.messages.find(
      (candidate) => candidate.id === receiptMessageId,
    );
    const matchingRuns = recordsOpt.value.runs.filter(
      (candidate) => candidate.userMessageId === receiptMessageId,
    );

    // Check message.runId ownership FIRST so a queued wake promoted to a steer onto an active run
    // is recognized as observed rather than mistakenly treated as cancelled/undelivered.
    if (message?.runId != null) {
      const ownerRun =
        recordsOpt.value.runs.find((candidate) => candidate.id === message.runId) ??
        (yield* projections
          .getThreadRecords(targetThreadId, ["runs"], { runIds: [message.runId] })
          .pipe(
            Effect.map((rec) => rec.runs[0]),
            Effect.asSome,
            Effect.catchCause(() => Effect.succeedNone),
            Effect.map((opt) => (Option.isSome(opt) ? opt.value : ("read_failed" as const))),
          ));
      if (ownerRun === "read_failed") return "retained";
      if (ownerRun && ownerRun.userMessageId !== receiptMessageId) {
        const items = yield* projections
          .getThreadRecords(targetThreadId, ["turnItems"], {
            turnItemId: derive.userTurnItem({ messageId: receiptMessageId }),
          })
          .pipe(Effect.result);
        if (items._tag === "Failure") return "retained";
        const item = items.success.turnItems[0];
        if (item?.status === "pending") return "retained";
        if (item?.status === "cancelled") return yield* finishUnobserved(isSuperseded);
      }
      if (ownerRun !== undefined && isObservedRunStatus(ownerRun.status)) {
        const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
        return ackExit._tag === "Success" ? "acknowledged" : "retained";
      }
      if (
        ownerRun !== undefined &&
        (ownerRun.status === "failed" ||
          ownerRun.status === "interrupted" ||
          ownerRun.status === "cancelled") &&
        ownerRun.startedAt !== null
      ) {
        // Steering restarts retain the previous prompt's run-level start time.
        if (ownerRun.userMessageId === receiptMessageId && ownerRun.activeAttemptId !== null) {
          const records = yield* projections
            .getThreadRecords(targetThreadId, ["attempts"], {
              attemptIds: [ownerRun.activeAttemptId],
            })
            .pipe(Effect.result);
          if (records._tag === "Failure") return "retained";
          const attempt = records.success.attempts[0];
          if (!attempt) return "retained";
          if (attempt.reason === "steering_restart" && attempt.startedAt === null) {
            return yield* finishFailedStart(ownerRun);
          }
        }
        const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
        return ackExit._tag === "Success" ? "acknowledged" : "retained";
      }
      if (ownerRun === undefined) {
        // Message points at a run that could not be observed; retain dispatched.
        return "retained";
      }
    }

    if (matchingRuns.some((candidate) => isObservedRunStatus(candidate.status))) {
      const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
      return ackExit._tag === "Success" ? "acknowledged" : "retained";
    }

    const run =
      (message?.runId != null
        ? recordsOpt.value.runs.find((candidate) => candidate.id === message.runId)
        : undefined) ?? matchingRuns.at(-1);

    if (run !== undefined) {
      if (run.status === "queued") {
        if (!isSuperseded) return "retained";
        const cancelExit = yield* Effect.exit(
          engine.dispatch({
            type: "queued-run.cancel",
            commandId: wakeCancelCommandId(row.event_key, row.claimed_generation, run.id),
            threadId: targetThreadId,
            runId: run.id,
          }),
        );
        if (cancelExit._tag === "Failure") {
          yield* Effect.logWarning(
            "supervisor delivery failed to cancel superseded queued run; retaining dispatched claim",
            { eventKey: row.event_key, targetThreadId, runId: run.id, cause: cancelExit.cause },
          );
          return "retained";
        }
        // Re-read BOTH run and message to confirm cancellation and ensure it was not promoted to a steer.
        const rereadOpt = yield* projections
          .getThreadRecords(targetThreadId, ["runs", "messages"], {
            runIds: [run.id],
            messageIds: [receiptMessageId],
          })
          .pipe(
            Effect.asSome,
            Effect.catchCause((cause) =>
              Effect.logWarning(
                "supervisor delivery cancel verification reread failed; retaining dispatched claim",
                { eventKey: row.event_key, targetThreadId, runId: run.id, cause },
              ).pipe(Effect.as(Option.none())),
            ),
          );
        if (Option.isNone(rereadOpt)) return "retained";
        const rereadMsg = rereadOpt.value.messages.find((c) => c.id === receiptMessageId);
        if (rereadMsg?.runId != null && rereadMsg.runId !== run.id) {
          // Message was promoted onto a different run while cancelling; do not reset to pending.
          return "retained";
        }
        const rereadRun = rereadOpt.value.runs.find((candidate) => candidate.id === run.id);
        if (rereadRun === undefined) return "retained";
        if (rereadRun.status === "cancelled" && rereadRun.startedAt !== null) return "retained";
        if (isObservedRunStatus(rereadRun.status)) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (rereadRun.status === "cancelled") return yield* finishUnobserved(true);
        if (
          (rereadRun.status === "failed" || rereadRun.status === "interrupted") &&
          rereadRun.startedAt === null
        ) {
          return yield* finishFailedStart(rereadRun);
        }
        return "retained";
      }
      if (run.status === "failed" || run.status === "interrupted" || run.status === "cancelled") {
        if (run.startedAt === null) return yield* finishFailedStart(run);
        const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
        return ackExit._tag === "Success" ? "acknowledged" : "retained";
      }
      return "retained";
    }

    if (message !== undefined || Option.isNone(commandReceipts)) return "retained";
    const dispatchCmdId = wakeCommandId(row.event_key, row.claimed_generation, row.attempt_count);
    const receiptCheck = yield* commandReceipts.value.getByCommandId(dispatchCmdId).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery receipt lookup failed; retaining dispatched claim", {
          eventKey: row.event_key,
          commandId: dispatchCmdId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(receiptCheck)) return "retained";
    if (isReceiptUncommitted(receiptCheck.value)) {
      return yield* finishUnobserved(true);
    }
    return "retained";
  });

  /**
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after a lead rotation commits.
   * Atomically fences local-origin old-generation unconsumed queued wakes before any claim can race.
   */
  const fenceRotationInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadRotationEvent,
  ) {
    const dispatchedRows = yield* sql<DeliveryRow>`
      SELECT event_key,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_thread_id, required_runtime_mode, required_interaction_mode,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state IN ('dispatched', 'cancelling', 'superseding')
        AND (claimed_generation IS NULL OR claimed_generation != ${event.nextBinding.generation})
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery rotation fence query failed", {
          lead: event.lead,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<DeliveryRow>)),
      ),
    );

    let reQueued = false;
    for (const row of dispatchedRows) {
      const outcome = yield* reconcileLocalDispatchedRowLocked(row, event.nextBinding);
      if (outcome === "reset_pending") reQueued = true;
    }
    if (reQueued) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  const cancelInLock = Effect.fnUntraced(function* (eventKey: string) {
    const current = yield* queryRowByKey(eventKey);
    if (current?.state === "cancelling") {
      yield* reconcileLocalDispatchedRowLocked(current, null);
    }
  });

  const dispatchLocalUnderLock = Effect.fnUntraced(function* (
    row: DeliveryRow,
    payload: SupervisorWakePayload,
    activeBinding: LeadBinding,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const generation = activeBinding.generation;
    const nextAttempt = row.attempt_count + 1;
    const commandId = wakeCommandId(row.event_key, generation, nextAttempt);
    const messageId = wakeMessageId(row.event_key, generation, nextAttempt);

    if (payload.source.environmentId !== hereId) {
      yield* markBlocked(row.event_key, "Remote supervisor wake sources are unavailable.");
      return;
    }
    // The retained projection includes soft-deleted workers whose physical wake was disposed.
    const source = yield* projections.findThread(payload.source.threadId).pipe(Effect.result);
    if (source._tag === "Failure" || source.success === null) {
      yield* recordRetryBackoff(
        row.event_key,
        nextAttempt,
        "Could not verify source execution modes.",
      );
      return;
    }
    // Legacy rows without a verifiable floor must not inherit a later, narrower policy.
    const requiredRuntime = row.required_runtime_mode ?? "full-access";
    const requiredInteraction = row.required_interaction_mode ?? "default";
    const runtimeMode = isRuntimeModeAbove(requiredRuntime, source.success.runtimeMode)
      ? requiredRuntime
      : source.success.runtimeMode;
    const interactionMode = isInteractionModeAbove(
      requiredInteraction,
      source.success.interactionMode,
    )
      ? requiredInteraction
      : source.success.interactionMode;
    const refused = yield* Ref.make(false);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'dispatched',
        required_runtime_mode = ${runtimeMode}, required_interaction_mode = ${interactionMode},
        claimed_generation = ${generation},
        claimed_target_environment_id = ${hereId},
        claimed_target_thread_id = ${activeBinding.target.threadId},
        delivery_receipt_id = ${messageId},
        attempt_count = ${nextAttempt},
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${row.event_key} AND state = 'pending'
    `.pipe(mapPersistenceError("Failed to claim local supervisor delivery."));

    // Dispatch with creationSource "mcp" and explicitQueue so questionHeld semantics hold the wake
    // behind any pending message-backed question without steering through or dismissing it.
    const dispatchExit = yield* Effect.exit(
      engine
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: activeBinding.target.threadId,
          messageId,
          text: payload.text,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          explicitQueue: true,
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: payload.source.threadId,
        })
        .pipe(
          Effect.provideService(DispatchMinTargetModes, {
            minRuntimeMode: runtimeMode,
            minInteractionMode: interactionMode,
            refused,
          }),
        ),
    );

    if (yield* Ref.get(refused)) {
      yield* markCancelled(row.event_key, "final");
      return;
    }

    if (dispatchExit._tag === "Success") {
      const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
      if (dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)) {
        yield* markAcknowledged(row.event_key);
      }
      return;
    }

    const failureOpt = dispatchExit.cause.reasons.find((reason) => reason._tag === "Fail");
    const err =
      failureOpt !== undefined && failureOpt._tag === "Fail"
        ? (failureOpt.error as Orchestrator.OrchestratorV2Error)
        : undefined;
    if (err !== undefined && isTerminalLocalDispatchError(err)) {
      yield* markBlocked(row.event_key, err.message);
      return;
    }
    const latestRow = yield* queryRowByKey(row.event_key);
    if (latestRow !== null) {
      const reconciled = yield* reconcileLocalDispatchedRowLocked(latestRow, activeBinding);
      if (reconciled === "reset_pending") {
        yield* recordRetryBackoff(
          row.event_key,
          nextAttempt,
          err?.message ?? "Local supervisor wake dispatch failed.",
        );
      }
    }
  });

  const processPendingRow = Effect.fnUntraced(function* (eventKey: string) {
    yield* deliveryLocks.withLock(
      eventKey,
      Effect.gen(function* () {
        const pre = yield* queryRowByKey(eventKey);
        if (pre === null || pre.state !== "pending") return;
        yield* leadSupervision.withLock(
          Effect.gen(function* () {
            const row = yield* queryRowByKey(eventKey);
            if (row === null || row.state !== "pending") {
              return null;
            }

            const now = yield* DateTime.now;
            if (row.next_retry_at !== null) {
              const retryAt = DateTime.makeUnsafe(row.next_retry_at);
              if (DateTime.isLessThan(now, retryAt)) return null;
            }

            const payload = yield* decodePayloadJson(row.payload_json).pipe(
              mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
            );

            // Reconcile pending local question/blocked wakes against authoritative request status
            // before waking the lead, cancelling already-resolved requests while retaining on error.
            if (
              (row.event_kind === "question" || row.event_kind === "blocked") &&
              payload.source.environmentId === hereId &&
              payload.requestId !== undefined
            ) {
              const reqCheck = yield* projections
                .getRuntimeRequest(payload.source.threadId, payload.requestId)
                .pipe(
                  Effect.asSome,
                  Effect.catchCause((cause) =>
                    Effect.logWarning(
                      "supervisor delivery pre-dispatch request check failed; deferring wake",
                      { eventKey, requestId: payload.requestId, cause },
                    ).pipe(Effect.as(Option.none())),
                  ),
                );
              if (Option.isNone(reqCheck)) {
                yield* recordRetryBackoff(
                  eventKey,
                  row.attempt_count + 1,
                  "Could not verify source request status before dispatch.",
                );
                return null;
              }
              if (reqCheck.value === undefined || reqCheck.value.status !== "pending") {
                yield* markCancelled(eventKey);
                return null;
              }
            }

            const recipient: LeadRef = {
              homeEnvironmentId: EnvironmentId.make(row.recipient_home_environment_id),
              leadId: LeadId.make(row.recipient_lead_id),
            };
            const supervisor = yield* leadSupervision
              .getSupervisorForThread(payload.source)
              .pipe(Effect.result);
            if (supervisor._tag === "Failure") {
              yield* recordRetryBackoff(
                eventKey,
                row.attempt_count + 1,
                "Could not verify supervision edge.",
              );
              return null;
            }
            // An ordinary detach preserves the original logical recipient of admitted work.
            const binding = yield* (
              supervisor.success !== null && sameLeadRef(supervisor.success.parentLead, recipient)
                ? Effect.succeed(supervisor.success.parentActiveBinding)
                : leadSupervision.getActiveBinding(recipient)
            ).pipe(Effect.result);
            if (binding._tag === "Failure") {
              yield* recordRetryBackoff(
                eventKey,
                row.attempt_count + 1,
                "Could not verify supervisor binding.",
              );
              return null;
            }
            const activeBinding = binding.success;
            if (activeBinding === null) {
              const nextAttempt = row.attempt_count + 1;
              const nextRetryAt = yield* nextBackoffIso(nextAttempt);
              const nowIso = IsoDateTime.make(DateTime.formatIso(now));
              yield* sql`
                UPDATE shuv_supervisor_deliveries
                SET attempt_count = ${nextAttempt},
                  next_retry_at = ${nextRetryAt},
                  last_error = 'Supervisor lead has no active binding.',
                  updated_at = ${nowIso}
                WHERE event_key = ${eventKey} AND state = 'pending'
              `.pipe(mapPersistenceError("Failed to defer wake for retired lead."));
              return null;
            }

            if (activeBinding.target.environmentId === hereId) {
              yield* dispatchLocalUnderLock(row, payload, activeBinding);
              return null;
            }

            yield* markBlocked(eventKey, "Remote supervisor wake delivery is unavailable.");
            return null;
          }),
        );
      }),
    );
  });

  const reconcileAllDispatched = Effect.fnUntraced(function* () {
    const dispatchedRows = yield* sql<DeliveryRow>`
      SELECT event_key,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_thread_id, required_runtime_mode, required_interaction_mode,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE state IN ('dispatched', 'cancelling', 'superseding')
      ORDER BY created_at
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan dispatched deliveries."));

    for (const row of dispatchedRows) {
      yield* deliveryLocks.withLock(
        row.event_key,
        leadSupervision.withLock(
          Effect.gen(function* () {
            const current = yield* queryRowByKey(row.event_key);
            if (current?.state === "cancelling" || current?.state === "superseding") {
              yield* reconcileLocalDispatchedRowLocked(current, null);
              return null;
            }
            if (current?.state !== "dispatched") return null;

            // Local-origin local-target claim: distinguish lookup errors from missing bindings!
            const recipient: LeadRef = {
              homeEnvironmentId: EnvironmentId.make(current.recipient_home_environment_id),
              leadId: LeadId.make(current.recipient_lead_id),
            };
            const activeBindingOpt = yield* leadSupervision.getActiveBinding(recipient).pipe(
              Effect.asSome,
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "supervisor delivery binding lookup failed; retaining dispatched claim",
                  { eventKey: current.event_key, recipient, cause },
                ).pipe(Effect.as(Option.none())),
              ),
            );
            if (Option.isNone(activeBindingOpt)) return null;
            yield* reconcileLocalDispatchedRowLocked(current, activeBindingOpt.value);
            return null;
          }),
        ),
      );
    }
  });

  const drain: SupervisorDelivery["Service"]["drain"] = Effect.fn("SupervisorDelivery.drain")(
    function* () {
      yield* reconcileAllDispatched();

      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const pendingRows = yield* sql<{ readonly event_key: string }>`
        SELECT event_key
        FROM shuv_supervisor_deliveries
        WHERE state = 'pending'
          AND (next_retry_at IS NULL OR next_retry_at <= ${nowIso})
        ORDER BY created_at
      `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan pending deliveries."));

      for (const { event_key } of pendingRows) {
        yield* processPendingRow(event_key).pipe(
          Effect.catchCause((cause) =>
            // Isolate per-row failures so one broken row never blocks unrelated neighbor deliveries.
            Effect.logWarning("supervisor delivery drain failed for single wake", {
              eventKey: event_key,
              cause,
            }),
          ),
        );
      }
    },
  );

  const enqueueWake: SupervisorDelivery["Service"]["enqueueWake"] = Effect.fn(
    "SupervisorDelivery.enqueueWake",
  )(function* (input) {
    const nowIso = input.createdAt ?? IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const payload: SupervisorWakePayload = {
      eventKey: input.eventKey,
      recipient: input.recipient,
      source: input.source,
      kind: input.kind,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
      ...(input.terminalOccurrence === undefined
        ? {}
        : { terminalOccurrence: input.terminalOccurrence }),
      summary: input.summary,
      text: input.text,
      createdAt: nowIso,
    };
    const fingerprint = canonicalWakePayloadFingerprint(payload);
    const payloadJson = yield* encodePayloadJson(payload).pipe(
      mapPersistenceError("Failed to encode supervisor wake payload."),
    );

    const committed = yield* leadSupervision.withLock(
      sql
        .withTransaction(
          Effect.gen(function* () {
            const existing = yield* queryRowByKey(input.eventKey);
            if (existing !== null) {
              if (existing.payload_fingerprint !== fingerprint) {
                return yield* failDelivery(
                  "request_conflict",
                  "Supervisor wake eventKey was already admitted with different payload bytes.",
                );
              }
              return {
                record: yield* recordFromRow(existing),
                replayed: true,
              } satisfies EnqueueSupervisorWakeResult;
            }

            if (input.expectedEdge !== undefined) {
              const supervisor = yield* leadSupervision
                .getSupervisorForThread(input.source)
                .pipe(mapPersistenceError("Failed to verify supervisor wake revision."));
              if (
                supervisor === null ||
                supervisedSubjectKey(supervisor.subject) !== input.expectedEdge.childKey ||
                supervisor.edge.revision !== input.expectedEdge.revision ||
                !sameLeadRef(supervisor.parentLead, input.recipient)
              ) {
                return yield* failDelivery(
                  "request_conflict",
                  "Supervision edge changed before wake admission.",
                );
              }
            }

            yield* sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                claimed_generation, claimed_target_environment_id,
                claimed_target_thread_id,
                delivery_receipt_id, attempt_count, next_retry_at, last_error,
                created_at, updated_at, required_runtime_mode, required_interaction_mode,
                admitted_child_key, admitted_edge_revision
              ) SELECT
                ${input.eventKey},
                ${input.recipient.homeEnvironmentId}, ${input.recipient.leadId},
                ${input.source.environmentId}, ${input.source.threadId}, ${input.kind},
                ${fingerprint}, ${payloadJson}, 'pending',
                NULL, NULL,
                NULL,
                NULL, 0, NULL, NULL,
                ${nowIso}, ${nowIso}, runtime_mode, interaction_mode,
                ${input.expectedEdge?.childKey ?? null}, ${input.expectedEdge?.revision ?? null}
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${input.source.threadId} AND ${input.source.environmentId} = ${hereId}
            `.pipe(mapPersistenceError("Failed to persist supervisor delivery wake."));

            const inserted = yield* queryRowByKey(input.eventKey);
            if (inserted === null) {
              return yield* failDelivery(
                "persistence_error",
                "Could not admit supervisor delivery with local source modes.",
              );
            }
            return {
              record: yield* recordFromRow(inserted),
              replayed: false,
            } satisfies EnqueueSupervisorWakeResult;
          }),
        )
        .pipe(
          Effect.catchIf(
            (error) => error._tag !== "SupervisorDeliveryError",
            (cause) =>
              failDelivery(
                "persistence_error",
                "Supervisor wake admission transaction failed.",
                cause,
              ),
          ),
        ),
    );

    if (!committed.replayed) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
    return committed;
  });

  const cancelPendingWakesForRequest: SupervisorDelivery["Service"]["cancelPendingWakesForRequest"] =
    Effect.fn("SupervisorDelivery.cancelPendingWakesForRequest")(function* (source, requestId) {
      const eventKeys = [
        supervisorWakeEventKey({
          sourceEnvironmentId: source.environmentId,
          sourceThreadId: source.threadId,
          eventKind: "question",
          subjectId: requestId,
          terminalOccurrence: "pending",
        }),
        supervisorWakeEventKey({
          sourceEnvironmentId: source.environmentId,
          sourceThreadId: source.threadId,
          eventKind: "blocked",
          subjectId: requestId,
          terminalOccurrence: "pending",
        }),
      ];
      for (const eventKey of eventKeys) {
        yield* deliveryLocks.withLock(
          eventKey,
          leadSupervision.withLock(
            Effect.gen(function* () {
              const row = yield* queryRowByKey(eventKey);
              if (row === null) return;
              if (row.state === "pending") {
                yield* markCancelled(eventKey);
                return;
              }
              if (["dispatched", "superseding", "acknowledged"].includes(row.state)) {
                yield* sql`
                  UPDATE shuv_supervisor_deliveries
                  SET state = 'cancelling', cancellation_kind = 'final'
                  WHERE event_key = ${eventKey} AND state IN ('dispatched', 'superseding', 'acknowledged')
                `.pipe(mapPersistenceError("Failed to withdraw supervisor question."));
              }
              yield* cancelInLock(eventKey);
            }),
          ),
        );
      }
    });

  const buildTaskCompletionWake = (input: {
    readonly recipient: LeadRef;
    readonly source: ScopedThreadRef;
    readonly task: OrchestrationV2Subagent;
  }): EnqueueSupervisorWakeInput =>
    buildTaskCompletionSupervisorWake({
      recipient: input.recipient,
      source: input.source,
      taskId: input.task.id,
      runId: input.task.runId,
      status: input.task.status as "completed" | "failed" | "cancelled" | "interrupted",
      label: reportLabel(input.task.title?.trim() || input.task.prompt),
      result: input.task.result,
    });

  const buildQuestionWake = (input: {
    readonly recipient: LeadRef;
    readonly source: ScopedThreadRef;
    readonly request: OrchestrationV2RuntimeRequest;
    readonly runId: RunId | undefined;
    readonly taskId: NodeId | undefined;
    readonly taskLabel?: string | undefined;
  }): EnqueueSupervisorWakeInput => {
    const kind: SupervisorWakeKind =
      input.request.responseCapability.type === "not_resumable" ? "blocked" : "question";
    const subjectDesc =
      input.taskId === undefined
        ? `Supervised thread ${input.source.threadId}`
        : `Supervised task ${input.taskId}`;
    const situation =
      input.request.responseCapability.type === "message"
        ? `${subjectDesc} asked a question and is still working.`
        : input.request.responseCapability.type === "not_resumable"
          ? `${subjectDesc} is blocked on a non-resumable request (${input.request.responseCapability.reason}).`
          : `${subjectDesc} is blocked on a question and cannot continue until it is answered.`;
    const summary = TrimmedNonEmptyString.make(
      `${subjectDesc}${input.taskLabel === undefined ? "" : ` "${input.taskLabel}"`} ${kind === "blocked" ? "is blocked" : "has a question"}`,
    );
    // Always include source.environmentId so cross-host leads pass environmentId to t3_pending_request.
    const text = TrimmedNonEmptyString.make(
      `${situation} Read it with t3_pending_request action read, environmentId ${input.source.environmentId}, threadId ${input.source.threadId}, and requestId ${input.request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
    );
    return {
      eventKey: supervisorWakeEventKey({
        sourceEnvironmentId: input.source.environmentId,
        sourceThreadId: input.source.threadId,
        eventKind: kind,
        subjectId: input.request.id,
        terminalOccurrence: "pending",
      }),
      recipient: input.recipient,
      source: input.source,
      kind,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      requestId: input.request.id,
      terminalOccurrence: TrimmedNonEmptyString.make("pending"),
      summary,
      text,
    };
  };

  const resolveRequestRunId = Effect.fnUntraced(function* (
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
    eventRunId?: RunId,
  ) {
    if (eventRunId !== undefined) return eventRunId;
    const { nodes } = yield* projections
      .getThreadRecords(threadId, ["nodes"], { nodeIds: [request.nodeId] })
      .pipe(mapPersistenceError("Failed to resolve node for runtime request."));
    return nodes[0]?.runId ?? undefined;
  });

  type SupervisorSnapshot =
    | LeadSupervision.ThreadSupervisorMatch
    | LeadSupervision.ActiveSupervisedLocalTarget;

  const enqueueIgnoringConflict = Effect.fnUntraced(function* (
    supervisor: SupervisorSnapshot,
    input: EnqueueSupervisorWakeInput,
  ) {
    yield* enqueueWake({
      ...input,
      expectedEdge: {
        childKey: supervisedSubjectKey(supervisor.subject),
        revision: "edge" in supervisor ? supervisor.edge.revision : supervisor.revision,
      },
    }).pipe(
      Effect.asVoid,
      Effect.catchIf(
        (error) => error.reason === "request_conflict",
        (error) =>
          Effect.logWarning("supervisor delivery skipped conflicting wake admission", {
            eventKey: input.eventKey,
            detail: error.detail,
          }),
      ),
    );
  });

  const enqueueQuestionForSupervisedChild = Effect.fnUntraced(function* (input: {
    readonly child: OrchestrationV2AppThread;
    readonly request: OrchestrationV2RuntimeRequest;
    readonly runId: RunId | undefined;
    readonly supervisor: SupervisorSnapshot;
  }) {
    const { child, request, runId, supervisor } = input;
    const { runs } = yield* projections
      .getThreadRecords(
        child.id,
        ["runs"],
        runId === undefined ? { latestRunLimit: 1 } : { runIds: [runId] },
      )
      .pipe(mapPersistenceError("Failed to read child runs for question wake."));
    const askingRun =
      runs[0] ??
      (runId === undefined
        ? undefined
        : (yield* projections
            .getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })
            .pipe(mapPersistenceError("Failed to read latest child run for question wake.")))
            .runs[0]);
    const effectiveRunId = runId ?? askingRun?.id;
    const taskId =
      askingRun?.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    let taskLabel: string | undefined;
    if (taskId !== undefined && child.lineage.parentThreadId !== null) {
      const parentRec = yield* projections
        .getThreadRecords(child.lineage.parentThreadId, ["subagents"], { subagentIds: [taskId] })
        .pipe(mapPersistenceError("Failed to read parent task for question wake."));
      const task = parentRec.subagents[0];
      if (task !== undefined) {
        taskLabel = reportLabel(task.title?.trim() || task.prompt);
      }
    }
    yield* enqueueIgnoringConflict(
      supervisor,
      buildQuestionWake({
        recipient: supervisor.parentLead,
        source: { environmentId: hereId, threadId: child.id },
        request,
        runId: effectiveRunId,
        taskId,
        taskLabel,
      }),
    );
  });

  const canonicalRootRunId = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<RunId, SupervisorDeliveryError> {
    let cursor: OrchestrationV2Run | undefined = run;
    const seen = new Set<RunId>([run.id]);
    while (cursor !== undefined) {
      const prevId: RunId | undefined =
        cursor.restartContinuationOfRunId ??
        cursor.usageLimitContinuationOfRunId ??
        cursor.manualContinuationOfRunId;
      if (prevId === undefined || seen.has(prevId)) return cursor.id;
      seen.add(prevId);
      const loaded: { readonly runs: ReadonlyArray<OrchestrationV2Run> } = yield* projections
        .getThreadRecords(threadId, ["runs"], { runIds: [prevId] })
        .pipe(mapPersistenceError("Failed to read continuation parent run."));
      const next: OrchestrationV2Run | undefined = loaded.runs[0];
      if (next === undefined) return prevId;
      cursor = next;
    }
    return run.id;
  });

  const isRunOwnedByDelegatedTask = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<boolean, SupervisorDeliveryError> {
    if (run.delegatedTaskId !== undefined) return true;
    const rootRunId = yield* canonicalRootRunId(thread.id, run);
    const remoteOwned = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit FROM orchestration_v2_projection_subagents
      WHERE json_extract(payload_json, '$.origin') = 'app_owned'
        AND json_extract(payload_json, '$.remoteChild.environmentId') = ${hereId} AND json_extract(payload_json, '$.remoteChild.threadId') = ${thread.id}
        AND (json_extract(payload_json, '$.remoteChild.runId') IN (${run.id}, ${rootRunId}) OR json_extract(payload_json, '$.remoteChild.resultRunId') IN (${run.id}, ${rootRunId})
          OR json_extract(payload_json, '$.remoteResultRunId') IN (${run.id}, ${rootRunId}) OR (json_extract(payload_json, '$.remoteChild.runId') IS NULL AND json_extract(payload_json, '$.remoteChild.resultRunId') IS NULL))
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      mapPersistenceError("Failed to check remoteChild ownership."),
    );
    if (remoteOwned.length > 0) return true;
    if (thread.lineage.parentThreadId === null || thread.forkedFrom?.type !== "node") return false;
    const parentRec = yield* projections
      .getThreadRecords(thread.lineage.parentThreadId, ["subagents"], {
        subagentIds: [thread.forkedFrom.nodeId],
      })
      .pipe(mapPersistenceError("Failed to check delegated task ownership for forked thread."));
    return parentRec.subagents.some(
      (task) => task.origin === "app_owned" && task.childThreadId === thread.id,
    );
  });

  const enqueueWorkerRunCompletion = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    supervisor: SupervisorSnapshot,
  ) {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "interrupted") {
      return;
    }
    if (yield* isRunOwnedByDelegatedTask(thread, run)) return;
    const rootRunId = yield* canonicalRootRunId(thread.id, run);
    // Include terminal status + run id on continuation runs so a successful continuation after an
    // earlier failure/interruption emits its own wake instead of conflicting with the failure wake.
    const isContinuation =
      run.restartContinuationOfRunId !== undefined ||
      run.usageLimitContinuationOfRunId !== undefined ||
      run.manualContinuationOfRunId !== undefined;
    const terminalOccurrence = isContinuation ? `${run.status}:${run.id}` : "terminal";
    const eventKey = supervisorWakeEventKey({
      sourceEnvironmentId: hereId,
      sourceThreadId: thread.id,
      eventKind: "completion",
      subjectId: rootRunId,
      terminalOccurrence,
    });
    yield* enqueueIgnoringConflict(supervisor, {
      eventKey,
      recipient: supervisor.parentLead,
      source: { environmentId: hereId, threadId: thread.id },
      kind: "completion",
      runId: rootRunId,
      terminalOccurrence: TrimmedNonEmptyString.make(terminalOccurrence),
      summary: TrimmedNonEmptyString.make(`Supervised thread "${thread.title}" ${run.status}`),
      text: TrimmedNonEmptyString.make(
        `Supervised thread ${thread.id} finished run ${run.id} with status ${run.status}.`,
      ),
    });
  });

  const enqueuePullRequestTerminalWakes = Effect.fnUntraced(function* (
    threadId: ThreadId,
    links: ReadonlyArray<ThreadPullRequestLink>,
    target?: LeadSupervision.ActiveSupervisedLocalTarget,
  ) {
    if (links.length === 0) return;
    const supervisor =
      target ??
      (yield* leadSupervision
        .getSupervisorForThread({ environmentId: hereId, threadId })
        .pipe(mapPersistenceError("Failed to resolve supervisor for PR terminal sync.")));
    if (supervisor === null) return;

    for (const pr of links) {
      const state = pr.snapshot?.state;
      if (state !== "merged" && state !== "closed") continue;
      // Stable identity uses forge host + repo + PR number + terminal state (never mutable updatedAt).
      const normalized = normalizeThreadPullRequestKey(pr);
      const prSubjectId = `${normalized.host}/${normalized.repository}#${normalized.number}`;
      const eventKey = supervisorWakeEventKey({
        sourceEnvironmentId: hereId,
        sourceThreadId: threadId,
        eventKind: "pr-terminal",
        subjectId: prSubjectId,
        terminalOccurrence: state,
      });
      yield* enqueueIgnoringConflict(supervisor, {
        eventKey,
        recipient: supervisor.parentLead,
        source: { environmentId: hereId, threadId },
        kind: "pr-terminal",
        terminalOccurrence: TrimmedNonEmptyString.make(state),
        summary: TrimmedNonEmptyString.make(`PR ${prSubjectId} ${state}`),
        text: TrimmedNonEmptyString.make(
          `Supervised thread ${threadId} pull request ${prSubjectId} (${pr.url}) reached terminal state: ${state}.`,
        ),
      });
    }
  });

  const cancelTaskOwnedQuestionWakes = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    sourceRef: ScopedThreadRef,
  ) {
    if (task.childThreadId === null) return;
    const { runtimeRequests } = yield* projections
      .getThreadRecords(task.childThreadId, ["runtimeRequests"])
      .pipe(mapPersistenceError("Failed to read child runtime requests on task settlement."));
    const questions = runtimeRequests.filter((request) => request.kind === "user_input");
    if (questions.length === 0) return;

    const { nodes } = yield* projections
      .getThreadRecords(task.childThreadId, ["nodes"], {
        nodeIds: questions.map((request) => request.nodeId),
      })
      .pipe(mapPersistenceError("Failed to read child nodes on task settlement."));
    const child = yield* projections
      .getThreadRecords(task.childThreadId, ["runs"], {
        runIds: nodes.flatMap((node) => node.runId ?? []),
      })
      .pipe(mapPersistenceError("Failed to read child runs on task settlement."));
    const taskRunIds = new Set(
      child.runs
        .filter(
          (run) =>
            run.delegatedTaskId === task.id ||
            (run.delegatedTaskId === undefined &&
              child.thread.forkedFrom?.type === "node" &&
              child.thread.forkedFrom.nodeId === task.id),
        )
        .map((run) => run.id),
    );
    const taskNodeIds = new Set(
      nodes
        .filter((node) => node.runId !== null && taskRunIds.has(node.runId))
        .map((node) => node.id),
    );
    for (const req of questions) {
      if (!taskNodeIds.has(req.nodeId)) continue;
      yield* cancelPendingWakesForRequest(sourceRef, req.id);
    }
  });

  const handleEvent: SupervisorDelivery["Service"]["handleEvent"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.created" || event.type === "run.updated") {
        // 1. Acknowledge any locally dispatched supervisor wake whose run has been observed.
        if (isObservedRunStatus(event.payload.status)) {
          const matching = yield* sql<{ readonly event_key: string }>`
            SELECT event_key
            FROM shuv_supervisor_deliveries
            WHERE state IN ('dispatched', 'cancelling', 'superseding')
              AND claimed_target_environment_id = ${hereId}
              AND claimed_target_thread_id = ${event.threadId}
              AND delivery_receipt_id = ${event.payload.userMessageId}
          `.pipe(
            NodeSqliteClient.readOnly,
            mapPersistenceError("Failed to match dispatched wake for observed run."),
          );
          for (const { event_key } of matching) {
            yield* markAcknowledged(event_key);
          }
        }

        // 2. Independent or adopted-fork supervised worker terminal run (not owned by a delegated task).
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted"
        ) {
          const thread = yield* projections
            .findThread(event.threadId)
            .pipe(mapPersistenceError("Failed to read thread for terminal run wake."));
          if (thread !== null) {
            const supervisor = yield* leadSupervision
              .getSupervisorForThread({ environmentId: hereId, threadId: thread.id })
              .pipe(mapPersistenceError("Failed to resolve supervisor for terminal run."));
            if (supervisor !== null) {
              yield* enqueueWorkerRunCompletion(thread, event.payload, supervisor);
            }
          }
        }
        return;
      }

      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (task.origin !== "app_owned" || !isTerminalTaskStatus(task.status)) return;
        const sourceRef: ScopedThreadRef | null =
          task.remoteChild !== undefined
            ? {
                environmentId: task.remoteChild.environmentId,
                threadId: task.remoteChild.threadId,
              }
            : task.childThreadId !== null
              ? { environmentId: hereId, threadId: task.childThreadId }
              : null;
        if (sourceRef === null) return;

        const supervisor = yield* leadSupervision
          .getSupervisorForThread(sourceRef)
          .pipe(mapPersistenceError("Failed to resolve supervisor for terminal task."));
        if (supervisor === null) return;

        // Cancel ONLY question wakes belonging to THIS settled task's runs/nodes.
        yield* cancelTaskOwnedQuestionWakes(task, sourceRef);

        if (task.cancelledRunId !== undefined && task.status === "interrupted") return;

        yield* enqueueIgnoringConflict(
          supervisor,
          buildTaskCompletionWake({
            recipient: supervisor.parentLead,
            source: sourceRef,
            task,
          }),
        );
        return;
      }

      if (event.type === "runtime-request.updated" && event.payload.kind === "user_input") {
        const sourceRef: ScopedThreadRef = { environmentId: hereId, threadId: event.threadId };
        const supervisor = yield* leadSupervision
          .getSupervisorForThread(sourceRef)
          .pipe(mapPersistenceError("Failed to resolve supervisor for runtime request."));
        if (supervisor === null) return;

        if (event.payload.status !== "pending") {
          yield* cancelPendingWakesForRequest(sourceRef, event.payload.id);
          return;
        }
        const child = yield* projections
          .findThread(event.threadId)
          .pipe(mapPersistenceError("Failed to read child thread for runtime request."));
        if (child === null || child.deletedAt !== null || child.archivedAt !== null) return;
        const request = yield* projections
          .getRuntimeRequest(event.threadId, event.payload.id)
          .pipe(mapPersistenceError("Failed to read runtime request."));
        if (request === undefined || request.status !== "pending") return;

        const runId = yield* resolveRequestRunId(child.id, request, event.runId);
        yield* enqueueQuestionForSupervisedChild({
          child,
          request,
          runId,
          supervisor,
        });
        return;
      }

      if (event.type === "thread.pull-request-synced") {
        yield* enqueuePullRequestTerminalWakes(event.threadId, event.payload.pullRequests ?? []);
        return;
      }

      if (event.type === "thread.pull-request-link-updated") {
        yield* enqueuePullRequestTerminalWakes(event.threadId, [event.payload]);
      }
    },
  );

  // Startup catch-up scans active supervised targets for terminal tasks/runs, pending questions, and terminal PRs.
  const reconcileStartup = Effect.fnUntraced(function* () {
    const targets = yield* leadSupervision
      .listActiveSupervisedLocalTargets()
      .pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<LeadSupervision.ActiveSupervisedLocalTarget>,
        ),
      );

    for (const target of targets) {
      const adoptedAt = DateTime.makeUnsafe(target.changedAt);
      const child = yield* projections
        .findThread(target.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (child === null || child.deletedAt !== null || child.archivedAt !== null) continue;

      // 1a. Terminal local delegated tasks on child's physical parent (post-adoption, undelivered only).
      if (child.lineage.parentThreadId !== null) {
        const parentRec = yield* projections
          .getThreadRecords(child.lineage.parentThreadId, ["subagents"], {
            subagentChildThreadIds: [child.id],
          })
          .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
        for (const task of parentRec.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.childThreadId !== child.id ||
            !isTerminalTaskStatus(task.status) ||
            task.completionDelivery?.state === "delivered" ||
            task.completedAt === null ||
            DateTime.isLessThan(task.completedAt, adoptedAt) ||
            (task.cancelledRunId !== undefined && task.status === "interrupted")
          ) {
            continue;
          }
          yield* enqueueIgnoringConflict(
            target,
            buildTaskCompletionWake({
              recipient: target.parentLead,
              source: { environmentId: hereId, threadId: child.id },
              task,
            }),
          ).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("supervisor delivery startup task catch-up failed", {
                taskId: task.id,
                childThreadId: child.id,
                cause,
              }),
            ),
          );
        }
      }

      // 1b. Terminal remoteChild-style delegated tasks pointing at this supervised child thread.
      const remoteTaskParents = yield* sql<{
        readonly thread_id: string;
        readonly subagent_id: string;
      }>`
        SELECT thread_id, subagent_id
        FROM orchestration_v2_projection_subagents
        WHERE json_extract(payload_json, '$.remoteChild.environmentId') = ${hereId}
          AND json_extract(payload_json, '$.remoteChild.threadId') = ${child.id}
          AND status IN ('completed', 'failed', 'cancelled', 'interrupted')
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<{ readonly thread_id: string; readonly subagent_id: string }>,
        ),
      );
      for (const match of remoteTaskParents) {
        const parentRec = yield* projections
          .getThreadRecords(ThreadId.make(match.thread_id), ["subagents"], {
            subagentIds: [match.subagent_id as NodeId],
          })
          .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
        const task = parentRec.subagents[0];
        if (
          task === undefined ||
          task.origin !== "app_owned" ||
          !isTerminalTaskStatus(task.status) ||
          task.completionDelivery?.state === "delivered" ||
          task.completedAt === null ||
          DateTime.isLessThan(task.completedAt, adoptedAt) ||
          (task.cancelledRunId !== undefined && task.status === "interrupted")
        ) {
          continue;
        }
        yield* enqueueIgnoringConflict(
          target,
          buildTaskCompletionWake({
            recipient: target.parentLead,
            source: { environmentId: hereId, threadId: child.id },
            task,
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery startup remoteChild task catch-up failed", {
              taskId: task.id,
              childThreadId: child.id,
              cause,
            }),
          ),
        );
      }

      // 1c. Independent / adopted-fork supervised worker terminal run catch-up.
      const latestRuns = yield* projections
        .getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      const latestRun = latestRuns.runs[0];
      if (
        latestRun !== undefined &&
        latestRun.completedAt !== null &&
        !DateTime.isLessThan(latestRun.completedAt, adoptedAt)
      ) {
        yield* enqueueWorkerRunCompletion(child, latestRun, target).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery startup worker run catch-up failed", {
              childThreadId: child.id,
              runId: latestRun.id,
              cause,
            }),
          ),
        );
      }

      // 2. Pending user_input questions with request.runId parity matching live handling.
      const { runtimeRequests } = yield* projections
        .getThreadRecords(child.id, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(Effect.orElseSucceed(() => ({ runtimeRequests: [] })));
      for (const request of runtimeRequests) {
        if (request.kind !== "user_input" || request.status !== "pending") continue;
        yield* Effect.gen(function* () {
          const requestRunId = yield* resolveRequestRunId(child.id, request);
          yield* enqueueQuestionForSupervisedChild({
            child,
            request,
            runId: requestRunId,
            supervisor: target,
          });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery startup question catch-up failed", {
              childThreadId: child.id,
              requestId: request.id,
              cause,
            }),
          ),
        );
      }

      // 3. Linked PR terminal states.
      yield* enqueuePullRequestTerminalWakes(child.id, child.pullRequests ?? [], target).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery startup PR catch-up failed", {
            childThreadId: child.id,
            cause,
          }),
        ),
      );
    }

    yield* drain().pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery startup drain failed", { cause }),
      ),
    );
  });

  const start: SupervisorDelivery["Service"]["start"] = Effect.fn("SupervisorDelivery.start")(
    function* () {
      yield* leadSupervision.registerRotationHook(fenceRotationInLock);
      yield* leadSupervision.registerModeDetachHook((keys) =>
        Effect.forEach(keys, cancelInLock, { discard: true }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Supervisor wake cancellation deferred", { cause }),
          ),
        ),
      );

      // Capture sequence BEFORE startup reconciliation so events committed mid-scan are replayed.
      const capturedSequence = yield* engine.getLatestEventSequence().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery failed to capture startup event sequence", {
            cause,
          }).pipe(Effect.as(0)),
        ),
      );
      const checkpoint = yield* Ref.make(capturedSequence);
      const activation = yield* ServerActivation;
      if (activation === undefined) yield* reconcileStartup();

      // 1. Resilient event stream consumer: defer startup drain until server activation when parked.
      yield* forkParked(
        Effect.gen(function* () {
          if (activation !== undefined) yield* reconcileStartup();
          let attempt = 0;
          while (true) {
            const afterSequence = yield* Ref.get(checkpoint);
            const streamExit = yield* Effect.exit(
              Stream.runForEach(
                engine.streamReactorStoredEvents("lifecycle", afterSequence),
                (stored) =>
                  Effect.gen(function* () {
                    yield* handleEvent(stored.event);
                    yield* Ref.update(checkpoint, (cur) => Math.max(cur, stored.sequence));
                    attempt = 0;
                  }),
              ),
            );
            if (streamExit._tag === "Success") return;
            attempt += 1;
            const backoff = Duration.min(
              Duration.times(streamRetryBase, Math.pow(2, Math.min(attempt - 1, 6))),
              STREAM_RETRY_MAX_BACKOFF,
            );
            yield* Effect.logWarning(
              "supervisor delivery lifecycle stream failed; retrying from checkpoint",
              { afterSequence, attempt, cause: streamExit.cause },
            );
            yield* Effect.sleep(backoff);
            yield* reconcileStartup();
          }
        }),
      );

      // 2. Wake-on-signal + periodic drain (reconciles pending AND dispatched incomplete/superseded/remote).
      yield* forkParked(
        Effect.forever(
          Queue.take(drainSignal).pipe(
            Effect.timeoutOption(drainInterval),
            Effect.andThen(
              drain().pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("supervisor delivery drain pass failed", { cause }),
                ),
              ),
            ),
          ),
        ),
      );

      // 3. Trigger immediate drain after any lead rotation.
      yield* forkParked(
        Stream.runForEach(leadSupervision.rotations, () =>
          Queue.offer(drainSignal, undefined).pipe(Effect.asVoid),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery rotation listener failed", { cause }),
          ),
        ),
      );
    },
  );

  const listDeliveries: SupervisorDelivery["Service"]["listDeliveries"] = Effect.fn(
    "SupervisorDelivery.listDeliveries",
  )(function* () {
    const rows = yield* sql<DeliveryRow>`
      SELECT event_key,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_thread_id, required_runtime_mode, required_interaction_mode,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      ORDER BY created_at, event_key
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to list supervisor deliveries."));
    return yield* Effect.forEach(rows, recordFromRow);
  });

  const getDelivery: SupervisorDelivery["Service"]["getDelivery"] = Effect.fn(
    "SupervisorDelivery.getDelivery",
  )(function* (eventKey) {
    const row = yield* queryRowByKey(eventKey);
    return row === null ? null : yield* recordFromRow(row);
  });

  return SupervisorDelivery.of({
    start,
    enqueueWake,
    cancelPendingWakesForRequest,
    drain,
    listDeliveries,
    getDelivery,
    handleEvent,
  });
});

export const layer = Layer.effect(SupervisorDelivery, make);
