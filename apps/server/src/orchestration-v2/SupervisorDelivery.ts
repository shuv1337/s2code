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
  type LeadTarget,
  type SupervisorDeliveryRecord,
  type SupervisorDeliveryState,
  type SupervisorWakeDeliverInput,
  SupervisorWakeDeliverResult,
  type SupervisorWakeKind,
  SupervisorWakePayload,
  canonicalWakePayloadFingerprint,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2LinkedSender,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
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
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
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
  readonly delivery_receipt_id: string | null;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

type TrimmedString = typeof TrimmedNonEmptyString.Type;
type PositiveInteger = typeof PositiveInt.Type;

export interface EnqueueSupervisorWakeInput {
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

const wakeHash = (eventKey: string): string => canonicalJsonDigest(eventKey).slice(0, 32);

const wakeCommandId = (eventKey: string, generation: number): CommandId =>
  CommandId.make(`server:supervisor-wake:${wakeHash(eventKey)}:g${generation}`);

const wakeMessageId = (eventKey: string, generation: number): MessageId =>
  MessageId.make(`message:supervisor-wake:${wakeHash(eventKey)}:g${generation}`);

const wakeCancelCommandId = (eventKey: string, generation: number, runId: RunId): CommandId =>
  CommandId.make(`server:supervisor-wake-cancel:${wakeHash(eventKey)}:g${generation}:${runId}`);

const isObservedRunStatus = (status: OrchestrationV2Run["status"]): boolean =>
  status === "preparing" ||
  status === "starting" ||
  status === "running" ||
  status === "waiting" ||
  status === "completed";

const isTerminalTaskStatus = (
  status: OrchestrationV2Subagent["status"],
): status is "completed" | "failed" | "cancelled" | "interrupted" =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted";

const isTerminalRemoteDenial = (error: OrchestratorMcpFailure): boolean =>
  error.code === "capability_denied" ||
  error.code === "runtime_mode_escalation_denied" ||
  error.code === "interaction_mode_escalation_denied" ||
  error.code === "invalid_request" ||
  error.code === "thread_not_found" ||
  error.code === "thread_not_sendable";

/**
 * When a transport drops AFTER the HTTP request was sent (`replyLost` or gateway 5xx with
 * `toolRequestSent`), admission on the peer is unknown; resetting to `pending` could emit a
 * duplicate wake on rotation.
 */
const isAmbiguousRemoteTransport = (error: OrchestratorMcpFailure): boolean =>
  PeerMcpClient.isPeerTransportFailure(error) &&
  (error.loss.kind === "replyLost" ||
    (error.loss.kind === "gateway" && error.loss.toolRequestSent));

const isTerminalLocalDispatchError = (error: Orchestrator.OrchestratorV2Error): boolean =>
  error._tag === "OrchestratorSubagentThreadReadOnlyError" ||
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorThreadMovedError" ||
  (error._tag === "OrchestratorDispatchError" &&
    typeof error.cause === "string" &&
    (error.cause.includes("is deleted") || error.cause.includes("is archived")));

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
    readonly acceptInboundWake: (
      input: SupervisorWakeDeliverInput,
      options?: { readonly linkedSender?: OrchestrationV2LinkedSender | undefined },
    ) => Effect.Effect<SupervisorWakeDeliverResult, SupervisorDeliveryError>;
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
    readonly handleEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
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
  const peerMcp = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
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

  const queryRowByKey = Effect.fnUntraced(function* (eventKey: string) {
    const rows = yield* sql<DeliveryRow>`
      SELECT event_key, recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE event_key = ${eventKey}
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

  const markAcknowledged = Effect.fnUntraced(function* (eventKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'acknowledged', next_retry_at = NULL, last_error = NULL, updated_at = ${nowIso}
      WHERE event_key = ${eventKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const markCancelled = Effect.fnUntraced(function* (eventKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled', next_retry_at = NULL, updated_at = ${nowIso}
      WHERE event_key = ${eventKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to cancel supervisor delivery."));
  });

  const markBlocked = Effect.fnUntraced(function* (eventKey: string, errorMessage: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'blocked', next_retry_at = NULL, last_error = ${bounded}, updated_at = ${nowIso}
      WHERE event_key = ${eventKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to mark supervisor delivery blocked."));
  });

  const resetToPending = Effect.fnUntraced(function* (
    eventKey: string,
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
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${eventKey} AND state = 'dispatched'
    `.pipe(mapPersistenceError("Failed to reset supervisor delivery to pending."));
  });

  const recordRetryBackoff = Effect.fnUntraced(function* (
    eventKey: string,
    attemptCount: number,
    errorMessage: string,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    if (attemptCount >= MAX_DELIVERY_ATTEMPTS) {
      yield* markBlocked(eventKey, `Delivery exhausted retries: ${bounded}`);
      return;
    }
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${eventKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to schedule supervisor delivery retry."));
  });

  /**
   * Checks whether a local dispatched claim was observed, is still queued (and can be cancelled
   * if superseded), or was never dispatched.
   *
   * INVARIANT: Whenever projection reads, cancel dispatch, or observation status are unknown or
   * fail, ALWAYS retain `dispatched` so a second wake can never be emitted.
   */
  const reconcileDispatchedRowLocked = Effect.fnUntraced(function* (
    row: DeliveryRow,
    activeBinding: LeadBinding | null,
    forceCancelIfQueued = false,
  ): Effect.fn.Return<"acknowledged" | "reset_pending" | "cancelled" | "retained", never> {
    if (row.state !== "dispatched") return "retained";

    // Incomplete claim (no target or no receipt recorded) could not have been dispatched.
    if (
      row.claimed_target_environment_id === null ||
      row.claimed_target_thread_id === null ||
      row.delivery_receipt_id === null ||
      row.claimed_generation === null
    ) {
      const resetExit = yield* Effect.exit(resetToPending(row.event_key));
      return resetExit._tag === "Success" ? "reset_pending" : "retained";
    }

    // Remote claim observation/cancellation cannot be confirmed locally; retain dispatched.
    if (row.claimed_target_environment_id !== hereId) {
      return "retained";
    }

    const targetThreadId = ThreadId.make(row.claimed_target_thread_id);
    const receiptMessageId = MessageId.make(row.delivery_receipt_id);
    const isSuperseded =
      forceCancelIfQueued ||
      activeBinding === null ||
      activeBinding.generation !== row.claimed_generation ||
      activeBinding.target.environmentId !== row.claimed_target_environment_id ||
      activeBinding.target.threadId !== row.claimed_target_thread_id;

    // Step 1: Read target projection. Any read failure retains `dispatched`.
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
    const run =
      recordsOpt.value.runs.find((candidate) => candidate.userMessageId === receiptMessageId) ??
      (message?.runId != null
        ? recordsOpt.value.runs.find((candidate) => candidate.id === message.runId)
        : undefined);

    if (run !== undefined) {
      if (isObservedRunStatus(run.status)) {
        const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
        return ackExit._tag === "Success" ? "acknowledged" : "retained";
      }
      if (run.status === "queued") {
        if (!isSuperseded) return "retained";
        // Cancel the unconsumed queued run on the superseded target, then re-read to confirm.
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
        // Re-read projection to verify cancellation before ever resetting to pending.
        const rereadOpt = yield* projections
          .getThreadRecords(targetThreadId, ["runs"], { runIds: [run.id] })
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
        const rereadRun = rereadOpt.value.runs.find((candidate) => candidate.id === run.id);
        if (rereadRun === undefined) return "retained";
        if (isObservedRunStatus(rereadRun.status)) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (rereadRun.status === "cancelled") {
          const resetExit = yield* Effect.exit(resetToPending(row.event_key));
          return resetExit._tag === "Success" ? "reset_pending" : "retained";
        }
        return "retained";
      }
      if (run.status === "cancelled") {
        if (isSuperseded) {
          const resetExit = yield* Effect.exit(resetToPending(row.event_key));
          return resetExit._tag === "Success" ? "reset_pending" : "retained";
        }
        const cancelExit = yield* Effect.exit(markCancelled(row.event_key));
        return cancelExit._tag === "Success" ? "cancelled" : "retained";
      }
      if (run.status === "failed" || run.status === "interrupted") {
        if (run.startedAt !== null) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (isSuperseded) {
          const resetExit = yield* Effect.exit(resetToPending(row.event_key));
          return resetExit._tag === "Success" ? "reset_pending" : "retained";
        }
        return "retained";
      }
      return "retained";
    }

    // Message exists without an observable run: observation is unknown -> retain dispatched.
    if (message !== undefined) {
      return "retained";
    }

    // Neither message nor run found on target thread: only reset to pending if we have positive
    // proof that the dispatch command receipt never committed (e.g. crash between claim and dispatch).
    if (Option.isNone(commandReceipts)) return "retained";
    const dispatchCmdId = wakeCommandId(row.event_key, row.claimed_generation);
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
    if (Option.isNone(receiptCheck.value)) {
      const resetExit = yield* Effect.exit(resetToPending(row.event_key));
      return resetExit._tag === "Success" ? "reset_pending" : "retained";
    }
    return "retained";
  });

  /**
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after a lead rotation commits.
   * Atomically fences old-generation unconsumed queued wakes before any delivery claim can race.
   */
  const fenceRotationInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadRotationEvent,
  ) {
    const dispatchedRows = yield* sql<DeliveryRow>`
      SELECT event_key, recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state = 'dispatched'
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
      const outcome = yield* reconcileDispatchedRowLocked(row, event.nextBinding);
      if (outcome === "reset_pending") reQueued = true;
    }
    if (reQueued) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  const dispatchLocalUnderLock = Effect.fnUntraced(function* (
    row: DeliveryRow,
    payload: SupervisorWakePayload,
    activeBinding: LeadBinding,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const generation = activeBinding.generation;
    const commandId = wakeCommandId(row.event_key, generation);
    const messageId = wakeMessageId(row.event_key, generation);
    const nextAttempt = row.attempt_count + 1;

    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'dispatched',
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
      engine.dispatch({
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
        ...(payload.source.environmentId === hereId
          ? { senderThreadId: payload.source.threadId }
          : {}),
      }),
    );

    if (dispatchExit._tag === "Success") {
      const dispatchedRun = dispatchExit.value.storedEvents
        .filter((stored) => stored.event.type === "run.updated")
        .map((stored) => stored.event.payload as OrchestrationV2Run)
        .findLast((run) => run.userMessageId === messageId);
      if (dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)) {
        yield* markAcknowledged(row.event_key);
      }
      return;
    }

    const cause = dispatchExit.cause;
    const failureOpt = cause.reasons.find((reason) => reason._tag === "Fail");
    const err =
      failureOpt !== undefined && failureOpt._tag === "Fail"
        ? (failureOpt.error as Orchestrator.OrchestratorV2Error)
        : undefined;
    if (err !== undefined && isTerminalLocalDispatchError(err)) {
      yield* markBlocked(row.event_key, err.message);
      return;
    }
    // Check whether dispatch actually committed before reverting to pending.
    const latestRow = yield* queryRowByKey(row.event_key);
    if (latestRow !== null) {
      const reconciled = yield* reconcileDispatchedRowLocked(latestRow, activeBinding);
      if (reconciled === "reset_pending") {
        yield* recordRetryBackoff(
          row.event_key,
          nextAttempt,
          err?.message ?? "Local supervisor wake dispatch failed.",
        );
      }
    }
  });

  const dispatchRemoteWake = Effect.fnUntraced(function* (
    eventKey: string,
    payload: SupervisorWakePayload,
    payloadFingerprint: string,
    target: LeadTarget,
    generation: PositiveInteger,
    attemptCount: number,
  ) {
    if (Option.isNone(peerMcp)) {
      yield* markBlocked(eventKey, "Peer MCP client is unavailable for cross-host wake delivery.");
      return;
    }

    // Do NOT artificially narrow T3-Mode-Limit to sourceThread.runtimeMode: a narrow worker
    // must be able to deliver wakes up to its broader supervisor within the peer link's ceiling.
    const linkOpt = Option.isSome(peerLinks)
      ? yield* peerLinks.value
          .get(target.environmentId)
          .pipe(Effect.orElseSucceed(() => Option.none()))
      : Option.none();
    const limits = {
      runtimeMode:
        Option.isSome(linkOpt) && linkOpt.value.access !== "read-only"
          ? linkOpt.value.access
          : ("full-access" as const),
      interactionMode: "default" as const,
    };

    const sourceThread =
      payload.source.environmentId === hereId
        ? yield* projections
            .findThread(payload.source.threadId)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const sender: OrchestrationV2LinkedSender = {
      environmentId: payload.source.environmentId,
      threadId: payload.source.threadId,
      title: sourceThread?.title ?? payload.source.threadId,
    };

    const callExit = yield* Effect.exit(
      peerMcp.value.call({
        environmentId: target.environmentId,
        tool: "t3_lead_wake_deliver",
        arguments: {
          eventKey,
          payloadFingerprint,
          expectedGeneration: generation,
          target,
          wake: payload,
        },
        limits,
        sender,
        success: SupervisorWakeDeliverResult,
      }),
    );

    if (callExit._tag === "Success") {
      const delivered = callExit.value;
      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      yield* leadSupervision.withLock(
        sql`
          UPDATE shuv_supervisor_deliveries
          SET state = ${delivered.status},
            delivery_receipt_id = ${delivered.deliveryReceiptId},
            next_retry_at = NULL,
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE event_key = ${eventKey} AND state = 'dispatched' AND claimed_generation = ${generation}
        `.pipe(mapPersistenceError("Failed to record remote supervisor wake delivery.")),
      );
      return;
    }

    const failureReason = callExit.cause.reasons.find((reason) => reason._tag === "Fail");
    const mcpError =
      failureReason !== undefined && failureReason._tag === "Fail"
        ? (failureReason.error as OrchestratorMcpFailure)
        : undefined;

    if (mcpError !== undefined && isTerminalRemoteDenial(mcpError)) {
      yield* leadSupervision.withLock(markBlocked(eventKey, mcpError.message));
      return;
    }

    if (mcpError !== undefined && isAmbiguousRemoteTransport(mcpError)) {
      // Request left the wire before reply dropped; retain `dispatched` so rotation never duplicates.
      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const bounded = truncateError(mcpError.message);
      yield* leadSupervision.withLock(
        sql`
          UPDATE shuv_supervisor_deliveries
          SET last_error = ${bounded}, updated_at = ${nowIso}
          WHERE event_key = ${eventKey} AND state = 'dispatched' AND claimed_generation = ${generation}
        `.pipe(mapPersistenceError("Failed to record ambiguous remote delivery error.")),
      );
      return;
    }

    // Confirmed pre-send / retryable failure: return to pending with bounded backoff.
    yield* leadSupervision.withLock(
      recordRetryBackoff(
        eventKey,
        attemptCount,
        mcpError?.message ?? "Remote supervisor wake delivery failed.",
      ),
    );
  });

  const processPendingRow = Effect.fnUntraced(function* (eventKey: string) {
    yield* deliveryLocks.withLock(
      eventKey,
      Effect.gen(function* () {
        const remoteClaim = yield* leadSupervision.withLock(
          Effect.gen(function* () {
            const row = yield* queryRowByKey(eventKey);
            if (row === null || row.state !== "pending") return null;

            const now = yield* DateTime.now;
            if (row.next_retry_at !== null) {
              const retryAt = DateTime.makeUnsafe(row.next_retry_at);
              if (DateTime.isLessThan(now, retryAt)) return null;
            }

            const payload = yield* decodePayloadJson(row.payload_json).pipe(
              mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
            );
            const recipient: LeadRef = {
              homeEnvironmentId: EnvironmentId.make(row.recipient_home_environment_id),
              leadId: LeadId.make(row.recipient_lead_id),
            };
            const activeBinding = yield* leadSupervision
              .getActiveBinding(recipient)
              .pipe(mapPersistenceError("Failed to resolve active supervisor binding."));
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

            // Claim remote dispatch atomically under unified lock, then perform network I/O outside lock.
            const nowIso = IsoDateTime.make(DateTime.formatIso(now));
            const nextAttempt = row.attempt_count + 1;
            const provisionalReceipt = `remote:supervisor-wake:${wakeHash(eventKey)}:g${activeBinding.generation}`;
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET state = 'dispatched',
                claimed_generation = ${activeBinding.generation},
                claimed_target_environment_id = ${activeBinding.target.environmentId},
                claimed_target_thread_id = ${activeBinding.target.threadId},
                delivery_receipt_id = ${provisionalReceipt},
                attempt_count = ${nextAttempt},
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey} AND state = 'pending'
            `.pipe(mapPersistenceError("Failed to claim remote supervisor delivery."));

            return {
              payload,
              payloadFingerprint: row.payload_fingerprint,
              target: activeBinding.target,
              generation: activeBinding.generation,
              attemptCount: nextAttempt,
            };
          }),
        );

        if (remoteClaim !== null) {
          yield* dispatchRemoteWake(
            eventKey,
            remoteClaim.payload,
            remoteClaim.payloadFingerprint,
            remoteClaim.target,
            remoteClaim.generation,
            remoteClaim.attemptCount,
          );
        }
      }),
    );
  });

  const reconcileAllDispatched = Effect.fnUntraced(function* () {
    const dispatchedRows = yield* sql<DeliveryRow>`
      SELECT event_key, recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE state = 'dispatched'
      ORDER BY created_at
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan dispatched deliveries."));

    for (const row of dispatchedRows) {
      yield* deliveryLocks.withLock(
        row.event_key,
        leadSupervision.withLock(
          Effect.gen(function* () {
            const current = yield* queryRowByKey(row.event_key);
            if (current === null || current.state !== "dispatched") return;
            const recipient: LeadRef = {
              homeEnvironmentId: EnvironmentId.make(current.recipient_home_environment_id),
              leadId: LeadId.make(current.recipient_lead_id),
            };
            const activeBinding = yield* leadSupervision
              .getActiveBinding(recipient)
              .pipe(Effect.orElseSucceed(() => null));
            // For inbound peer-owned deliveries (recipient home != here), preserve local claim unless observed.
            const isLocalHome = recipient.homeEnvironmentId === hereId;
            if (!isLocalHome && current.claimed_target_environment_id === hereId) {
              // Check observation only without superseding against missing remote lead registry.
              const syntheticBinding: LeadBinding | null =
                current.claimed_generation !== null && current.claimed_target_thread_id !== null
                  ? {
                      lead: recipient,
                      role: "lead",
                      target: {
                        environmentId: hereId,
                        projectId: "project:inbound" as LeadTarget["projectId"],
                        threadId: ThreadId.make(current.claimed_target_thread_id),
                      },
                      generation: PositiveInt.make(current.claimed_generation),
                      state: "active",
                      boundAt: IsoDateTime.make(current.created_at),
                    }
                  : null;
              yield* reconcileDispatchedRowLocked(current, syntheticBinding);
              return;
            }
            yield* reconcileDispatchedRowLocked(current, activeBinding);
          }),
        ),
      );
    }
  });

  const drain: SupervisorDelivery["Service"]["drain"] = Effect.fn("SupervisorDelivery.drain")(
    function* () {
      // Reconcile BOTH dispatched (incomplete/superseded/observed) AND pending retryable rows.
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

            yield* sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
                delivery_receipt_id, attempt_count, next_retry_at, last_error,
                created_at, updated_at
              ) VALUES (
                ${input.eventKey}, ${input.recipient.homeEnvironmentId}, ${input.recipient.leadId},
                ${input.source.environmentId}, ${input.source.threadId}, ${input.kind},
                ${fingerprint}, ${payloadJson}, 'pending',
                NULL, NULL, NULL,
                NULL, 0, NULL, NULL,
                ${nowIso}, ${nowIso}
              )
            `.pipe(mapPersistenceError("Failed to persist supervisor delivery wake."));

            const inserted = yield* queryRowByKey(input.eventKey);
            if (inserted === null) {
              return yield* failDelivery(
                "persistence_error",
                "Inserted supervisor delivery row could not be reloaded.",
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

  const acceptInboundWake: SupervisorDelivery["Service"]["acceptInboundWake"] = Effect.fn(
    "SupervisorDelivery.acceptInboundWake",
  )(function* (input, options) {
    if (input.target.environmentId !== hereId) {
      return yield* failDelivery(
        "target_unavailable",
        "Inbound supervisor wake target does not belong to this environment.",
      );
    }
    if (input.eventKey !== input.wake.eventKey) {
      return yield* failDelivery("request_conflict", "Inbound wake eventKey does not match wake.");
    }
    const computedFingerprint = canonicalWakePayloadFingerprint(input.wake);
    if (computedFingerprint !== input.payloadFingerprint) {
      return yield* failDelivery(
        "request_conflict",
        "Inbound wake payloadFingerprint does not match canonical wake payload.",
      );
    }

    return yield* deliveryLocks.withLock(
      input.eventKey,
      leadSupervision.withLock(
        Effect.gen(function* () {
          let existing = yield* queryRowByKey(input.eventKey);
          if (existing !== null) {
            if (existing.payload_fingerprint !== input.payloadFingerprint) {
              return yield* failDelivery(
                "request_conflict",
                "Supervisor wake eventKey was already admitted with different payload bytes.",
              );
            }
            if (existing.state === "acknowledged") {
              return {
                eventKey: input.eventKey,
                replayed: true,
                status: "acknowledged",
                deliveryReceiptId: TrimmedNonEmptyString.make(
                  existing.delivery_receipt_id ??
                    wakeMessageId(
                      input.eventKey,
                      existing.claimed_generation ?? input.expectedGeneration,
                    ),
                ),
                targetThreadId:
                  existing.claimed_target_thread_id === null
                    ? input.target.threadId
                    : ThreadId.make(existing.claimed_target_thread_id),
              } satisfies SupervisorWakeDeliverResult;
            }
            if (existing.state === "dispatched") {
              const sameClaim =
                existing.claimed_generation === input.expectedGeneration &&
                existing.claimed_target_thread_id === input.target.threadId;
              const reconciled = yield* reconcileDispatchedRowLocked(
                existing,
                {
                  lead: input.wake.recipient,
                  role: "lead",
                  target: input.target,
                  generation: input.expectedGeneration,
                  state: "active",
                  boundAt: input.wake.createdAt,
                },
                !sameClaim,
              );
              if (reconciled === "acknowledged") {
                return {
                  eventKey: input.eventKey,
                  replayed: true,
                  status: "acknowledged",
                  deliveryReceiptId: TrimmedNonEmptyString.make(
                    existing.delivery_receipt_id ??
                      wakeMessageId(input.eventKey, input.expectedGeneration),
                  ),
                  targetThreadId:
                    existing.claimed_target_thread_id === null
                      ? input.target.threadId
                      : ThreadId.make(existing.claimed_target_thread_id),
                } satisfies SupervisorWakeDeliverResult;
              }
              if (reconciled !== "reset_pending") {
                // Still dispatched (either same generation/target or superseded with unknown status):
                // return the original receipt without enqueueing a second wake turn.
                return {
                  eventKey: input.eventKey,
                  replayed: true,
                  status: "dispatched",
                  deliveryReceiptId: TrimmedNonEmptyString.make(
                    existing.delivery_receipt_id ??
                      wakeMessageId(input.eventKey, input.expectedGeneration),
                  ),
                  targetThreadId:
                    existing.claimed_target_thread_id === null
                      ? input.target.threadId
                      : ThreadId.make(existing.claimed_target_thread_id),
                } satisfies SupervisorWakeDeliverResult;
              }
              existing = yield* queryRowByKey(input.eventKey);
            }
          }

          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const payloadJson = yield* encodePayloadJson(input.wake).pipe(
            mapPersistenceError("Failed to encode inbound supervisor wake payload."),
          );
          const commandId = wakeCommandId(input.eventKey, input.expectedGeneration);
          const messageId = wakeMessageId(input.eventKey, input.expectedGeneration);

          yield* sql`
            INSERT INTO shuv_supervisor_deliveries (
              event_key, recipient_home_environment_id, recipient_lead_id,
              source_environment_id, source_thread_id, event_kind,
              payload_fingerprint, payload_json, state,
              claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
              delivery_receipt_id, attempt_count, next_retry_at, last_error,
              created_at, updated_at
            ) VALUES (
              ${input.eventKey}, ${input.wake.recipient.homeEnvironmentId}, ${input.wake.recipient.leadId},
              ${input.wake.source.environmentId}, ${input.wake.source.threadId}, ${input.wake.kind},
              ${input.payloadFingerprint}, ${payloadJson}, 'dispatched',
              ${input.expectedGeneration}, ${hereId}, ${input.target.threadId},
              ${messageId}, 1, NULL, NULL,
              ${nowIso}, ${nowIso}
            )
            ON CONFLICT (event_key) DO UPDATE SET
              state = 'dispatched',
              claimed_generation = excluded.claimed_generation,
              claimed_target_environment_id = excluded.claimed_target_environment_id,
              claimed_target_thread_id = excluded.claimed_target_thread_id,
              delivery_receipt_id = excluded.delivery_receipt_id,
              attempt_count = shuv_supervisor_deliveries.attempt_count + 1,
              next_retry_at = NULL,
              last_error = NULL,
              updated_at = excluded.updated_at
          `.pipe(mapPersistenceError("Failed to persist inbound supervisor wake admission."));

          const dispatched = yield* engine
            .dispatch({
              type: "message.dispatch",
              commandId,
              threadId: input.target.threadId,
              messageId,
              text: input.wake.text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              explicitQueue: true,
              createdBy: "agent",
              creationSource: "mcp",
              ...(options?.linkedSender === undefined
                ? {}
                : { linkedSender: options.linkedSender }),
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  const row = yield* queryRowByKey(input.eventKey).pipe(
                    Effect.orElseSucceed(() => null),
                  );
                  if (row !== null) {
                    yield* reconcileDispatchedRowLocked(row, {
                      lead: input.wake.recipient,
                      role: "lead",
                      target: input.target,
                      generation: input.expectedGeneration,
                      state: "active",
                      boundAt: input.wake.createdAt,
                    });
                  }
                  return yield* failDelivery(
                    "target_unavailable",
                    "Failed to dispatch inbound supervisor wake to local target thread.",
                    cause,
                  );
                }),
              ),
            );

          const dispatchedRun = dispatched.storedEvents
            .filter((stored) => stored.event.type === "run.updated")
            .map((stored) => stored.event.payload as OrchestrationV2Run)
            .findLast((run) => run.userMessageId === messageId);
          const status =
            dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)
              ? ("acknowledged" as const)
              : ("dispatched" as const);
          if (status === "acknowledged") {
            yield* markAcknowledged(input.eventKey);
          }

          return {
            eventKey: input.eventKey,
            replayed: false,
            status,
            deliveryReceiptId: TrimmedNonEmptyString.make(messageId),
            targetThreadId: input.target.threadId,
            ...(dispatchedRun === undefined
              ? {}
              : {
                  targetRunId: dispatchedRun.id,
                  ...(dispatchedRun.questionHeld === true ? { questionHeld: true } : {}),
                }),
          } satisfies SupervisorWakeDeliverResult;
        }),
      ),
    );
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
              if (row === null || (row.state !== "pending" && row.state !== "dispatched")) return;
              if (row.state === "pending") {
                yield* markCancelled(eventKey);
                return;
              }
              // Dispatched locally: cancel if still queued, otherwise leave observed/retained.
              const outcome = yield* reconcileDispatchedRowLocked(row, null, true);
              if (outcome === "reset_pending") {
                yield* markCancelled(eventKey);
              }
            }),
          ),
        );
      }
    });

  const buildTaskCompletionWake = (input: {
    readonly recipient: LeadRef;
    readonly source: ScopedThreadRef;
    readonly task: OrchestrationV2Subagent;
  }): EnqueueSupervisorWakeInput => {
    const label = reportLabel(input.task.title?.trim() || input.task.prompt);
    const summary = TrimmedNonEmptyString.make(
      `Supervised task${label === undefined ? "" : ` "${label}"`} ${input.task.status}`,
    );
    const resultBody = input.task.result?.trim();
    const text = TrimmedNonEmptyString.make(
      `Supervised task ${input.task.id} on thread ${input.source.threadId} finished with status ${input.task.status}.${resultBody ? `\n\n${resultBody}` : ""}`,
    );
    return {
      eventKey: supervisorWakeEventKey({
        sourceEnvironmentId: input.source.environmentId,
        sourceThreadId: input.source.threadId,
        eventKind: "completion",
        subjectId: input.task.id,
        terminalOccurrence: "settled",
      }),
      recipient: input.recipient,
      source: input.source,
      kind: "completion",
      taskId: input.task.id,
      ...(input.task.runId === null ? {} : { runId: input.task.runId }),
      terminalOccurrence: TrimmedNonEmptyString.make("settled"),
      summary,
      text,
    };
  };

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
    const text = TrimmedNonEmptyString.make(
      `${situation} Read it with t3_pending_request action read, threadId ${input.source.threadId}, and requestId ${input.request.id}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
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
      .pipe(Effect.orElseSucceed(() => ({ nodes: [] })));
    return nodes[0]?.runId ?? undefined;
  });

  const enqueueQuestionForSupervisedChild = Effect.fnUntraced(function* (input: {
    readonly child: OrchestrationV2AppThread;
    readonly request: OrchestrationV2RuntimeRequest;
    readonly runId: RunId | undefined;
    readonly supervisorLead: LeadRef;
  }) {
    const { child, request, runId, supervisorLead } = input;
    const { runs } = yield* projections
      .getThreadRecords(
        child.id,
        ["runs"],
        runId === undefined ? { latestRunLimit: 1 } : { runIds: [runId] },
      )
      .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
    const askingRun =
      runs[0] ??
      (runId === undefined
        ? undefined
        : (yield* projections
            .getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })
            .pipe(Effect.orElseSucceed(() => ({ runs: [] })))).runs[0]);
    const effectiveRunId = runId ?? askingRun?.id;
    const taskId =
      askingRun?.delegatedTaskId ??
      (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined);
    let taskLabel: string | undefined;
    if (taskId !== undefined && child.lineage.parentThreadId !== null) {
      const parentRec = yield* projections
        .getThreadRecords(child.lineage.parentThreadId, ["subagents"], { subagentIds: [taskId] })
        .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
      const task = parentRec.subagents[0];
      if (task !== undefined) {
        taskLabel = reportLabel(task.title?.trim() || task.prompt);
      }
    }
    yield* enqueueWake(
      buildQuestionWake({
        recipient: supervisorLead,
        source: { environmentId: hereId, threadId: child.id },
        request,
        runId: effectiveRunId,
        taskId,
        taskLabel,
      }),
    ).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery failed to enqueue question wake", {
          childThreadId: child.id,
          requestId: request.id,
          cause,
        }),
      ),
    );
  });

  const canonicalRootRunId = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<RunId, never> {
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
        .pipe(Effect.orElseSucceed(() => ({ runs: [] as ReadonlyArray<OrchestrationV2Run> })));
      const next: OrchestrationV2Run | undefined = loaded.runs[0];
      if (next === undefined) return prevId;
      cursor = next;
    }
    return run.id;
  });

  const handlePullRequestSync = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const prs = thread.pullRequests ?? [];
    if (prs.length === 0) return;
    const supervisor = yield* leadSupervision
      .getSupervisorForThread({ environmentId: hereId, threadId: thread.id })
      .pipe(Effect.orElseSucceed(() => null));
    if (supervisor === null) return;

    for (const pr of prs) {
      const state = pr.snapshot?.state;
      if (state !== "merged" && state !== "closed") continue;
      const terminalStamp =
        pr.snapshot?.mergedAt ?? pr.snapshot?.closedAt ?? pr.snapshot?.updatedAt ?? state;
      const prKey = `${pr.repository}#${pr.number}`;
      const eventKey = supervisorWakeEventKey({
        sourceEnvironmentId: hereId,
        sourceThreadId: thread.id,
        eventKind: "pr-terminal",
        subjectId: prKey,
        terminalOccurrence: `${state}:${terminalStamp}`,
      });
      yield* enqueueWake({
        eventKey,
        recipient: supervisor.parentLead,
        source: { environmentId: hereId, threadId: thread.id },
        kind: "pr-terminal",
        terminalOccurrence: TrimmedNonEmptyString.make(`${state}:${terminalStamp}`),
        summary: TrimmedNonEmptyString.make(`PR ${prKey} ${state}`),
        text: TrimmedNonEmptyString.make(
          `Supervised thread ${thread.id} pull request ${prKey} (${pr.url}) reached terminal state: ${state}.`,
        ),
      }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery failed to enqueue pr-terminal wake", {
            threadId: thread.id,
            prKey,
            cause,
          }),
        ),
      );
    }
  });

  const handleEvent: SupervisorDelivery["Service"]["handleEvent"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        // 1. Acknowledge any locally dispatched supervisor wake whose run has been observed.
        if (isObservedRunStatus(event.payload.status)) {
          const matching = yield* sql<{ readonly event_key: string }>`
            SELECT event_key
            FROM shuv_supervisor_deliveries
            WHERE state = 'dispatched'
              AND claimed_target_environment_id = ${hereId}
              AND claimed_target_thread_id = ${event.threadId}
              AND delivery_receipt_id = ${event.payload.userMessageId}
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly event_key: string }>),
          );
          for (const { event_key } of matching) {
            yield* markAcknowledged(event_key).pipe(Effect.ignoreCause({ log: true }));
          }
        }

        // 2. Adopted independent supervised worker (no parent delegated task): emit completion wake.
        if (
          event.payload.status === "completed" ||
          event.payload.status === "failed" ||
          event.payload.status === "interrupted"
        ) {
          const thread = yield* projections
            .findThread(event.threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (thread !== null && thread.lineage.parentThreadId === null) {
            const supervisor = yield* leadSupervision
              .getSupervisorForThread({ environmentId: hereId, threadId: thread.id })
              .pipe(Effect.orElseSucceed(() => null));
            if (supervisor !== null) {
              const rootRunId = yield* canonicalRootRunId(thread.id, event.payload);
              const eventKey = supervisorWakeEventKey({
                sourceEnvironmentId: hereId,
                sourceThreadId: thread.id,
                eventKind: "completion",
                subjectId: rootRunId,
                terminalOccurrence: "terminal",
              });
              yield* enqueueWake({
                eventKey,
                recipient: supervisor.parentLead,
                source: { environmentId: hereId, threadId: thread.id },
                kind: "completion",
                runId: rootRunId,
                terminalOccurrence: TrimmedNonEmptyString.make("terminal"),
                summary: TrimmedNonEmptyString.make(
                  `Supervised thread "${thread.title}" ${event.payload.status}`,
                ),
                text: TrimmedNonEmptyString.make(
                  `Supervised thread ${thread.id} finished run ${rootRunId} with status ${event.payload.status}.`,
                ),
              }).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("supervisor delivery failed to enqueue worker run wake", {
                    threadId: thread.id,
                    runId: rootRunId,
                    cause,
                  }),
                ),
              );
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
          .pipe(Effect.orElseSucceed(() => null));
        if (supervisor === null) return;

        // Cancel any pending question wakes for this settled child task.
        if (task.childThreadId !== null) {
          const { runtimeRequests } = yield* projections
            .getThreadRecords(task.childThreadId, ["runtimeRequests"])
            .pipe(Effect.orElseSucceed(() => ({ runtimeRequests: [] })));
          for (const req of runtimeRequests) {
            if (req.kind === "user_input") {
              yield* cancelPendingWakesForRequest(sourceRef, req.id).pipe(
                Effect.ignoreCause({ log: true }),
              );
            }
          }
        }

        // Skip wake if parent explicitly cancelled the task.
        if (task.cancelledRunId !== undefined && task.status === "interrupted") return;

        yield* enqueueWake(
          buildTaskCompletionWake({
            recipient: supervisor.parentLead,
            source: sourceRef,
            task,
          }),
        ).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery failed to enqueue task completion wake", {
              taskId: task.id,
              source: sourceRef,
              cause,
            }),
          ),
        );
        return;
      }

      if (event.type === "runtime-request.updated" && event.payload.kind === "user_input") {
        const sourceRef: ScopedThreadRef = { environmentId: hereId, threadId: event.threadId };
        const supervisor = yield* leadSupervision
          .getSupervisorForThread(sourceRef)
          .pipe(Effect.orElseSucceed(() => null));
        if (supervisor === null) return;

        if (event.payload.status !== "pending") {
          yield* cancelPendingWakesForRequest(sourceRef, event.payload.id).pipe(
            Effect.ignoreCause({ log: true }),
          );
          return;
        }
        const child = yield* projections
          .findThread(event.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (child === null || child.deletedAt !== null || child.archivedAt !== null) return;
        const request = yield* projections
          .getRuntimeRequest(event.threadId, event.payload.id)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (request === undefined || request.status !== "pending") return;

        const runId = yield* resolveRequestRunId(child.id, request, event.runId);
        yield* enqueueQuestionForSupervisedChild({
          child,
          request,
          runId,
          supervisorLead: supervisor.parentLead,
        });
        return;
      }

      if (event.type === "thread.pull-request-synced") {
        yield* handlePullRequestSync(event.payload);
      }
    },
  );

  /**
   * Startup catch-up scans active supervised local targets for:
   * - already-terminal tasks resolved by supervised child identity
   * - pending questions with `request.runId` parity matching live event handling
   * - terminal linked PR states
   */
  const reconcileStartup = Effect.fnUntraced(function* () {
    const targets = yield* leadSupervision
      .listActiveSupervisedLocalTargets()
      .pipe(
        Effect.orElseSucceed(
          () => [] as ReadonlyArray<LeadSupervision.ActiveSupervisedLocalTarget>,
        ),
      );

    for (const target of targets) {
      const child = yield* projections
        .findThread(target.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (child === null || child.deletedAt !== null || child.archivedAt !== null) continue;

      // 1. Terminal delegated tasks resolved by supervised child identity.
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
            (task.cancelledRunId !== undefined && task.status === "interrupted")
          ) {
            continue;
          }
          yield* enqueueWake(
            buildTaskCompletionWake({
              recipient: target.parentLead,
              source: { environmentId: hereId, threadId: child.id },
              task,
            }),
          ).pipe(
            Effect.asVoid,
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

      // 2. Pending user_input questions with request.runId parity matching live handling.
      const { runtimeRequests } = yield* projections
        .getThreadRecords(child.id, ["runtimeRequests"], {
          runtimeRequestStatuses: ["pending"],
        })
        .pipe(Effect.orElseSucceed(() => ({ runtimeRequests: [] })));
      for (const request of runtimeRequests) {
        if (request.kind !== "user_input" || request.status !== "pending") continue;
        const requestRunId = yield* resolveRequestRunId(child.id, request);
        yield* enqueueQuestionForSupervisedChild({
          child,
          request,
          runId: requestRunId,
          supervisorLead: target.parentLead,
        });
      }

      // 3. Linked PR terminal states.
      yield* handlePullRequestSync(child);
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

      // Capture sequence BEFORE startup reconciliation so events committed mid-scan are replayed.
      const capturedSequence = yield* engine.getLatestEventSequence().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery failed to capture startup event sequence", {
            cause,
          }).pipe(Effect.as(0)),
        ),
      );
      const checkpoint = yield* Ref.make(capturedSequence);

      yield* reconcileStartup();

      // 1. Resilient event stream consumer with checkpoint replay on transient failure.
      yield* forkParked(
        Effect.gen(function* () {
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

      // 2. Wake-on-signal + periodic drain (reconciles pending AND dispatched incomplete/superseded).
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
      SELECT event_key, recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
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
    acceptInboundWake,
    cancelPendingWakesForRequest,
    drain,
    listDeliveries,
    getDelivery,
    handleEvent,
  });
});

export const layer = Layer.effect(SupervisorDelivery, make);
