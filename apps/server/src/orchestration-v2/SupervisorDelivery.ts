import {
  CommandId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  LeadId,
  type LeadRef,
  LeadSupervisionError,
  SupervisorDelivery,
  type SupervisorDeliveryState,
  type SupervisorWake,
  type SupervisorWakeKind,
  deriveSupervisorWakeEventId,
} from "@t3tools/contracts/leadSupervision";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Notification,
} from "@t3tools/contracts/orchestrationV2";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const DEFAULT_RETRY_DELAYS_MS: ReadonlyArray<number> = [
  2_000, 5_000, 15_000, 30_000, 60_000, 120_000,
];
const DEFAULT_DRAIN_INTERVAL = Duration.seconds(5);
const WAKE_MESSAGE_PREFIX = "message:supervisor-wake:";
const WAKE_MESSAGE_RE = /^message:supervisor-wake:(.+):g(\d+)$/;

/** Bounded retry backoff sequence for durable supervisor wakes; tests can override deterministically. */
export const SupervisorWakeRetryDelaysMs = Context.Reference<ReadonlyArray<number>>(
  "t3/orchestration-v2/SupervisorDelivery/RetryDelaysMs",
  {
    defaultValue: () => DEFAULT_RETRY_DELAYS_MS,
  },
);

/** Periodic drain cadence for pending supervisor retries; tests can override with TestClock. */
export const SupervisorDeliveryDrainInterval = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/DrainInterval",
  {
    defaultValue: () => DEFAULT_DRAIN_INTERVAL,
  },
);

export interface RemoteSupervisorWakeRequest {
  readonly wake: SupervisorWake;
  readonly text: string;
  readonly summary: string;
}

export type RemoteSupervisorWakeSender = (
  request: RemoteSupervisorWakeRequest,
) => Effect.Effect<{ readonly receiptRef: string }, LeadSupervisionError>;

/** Optional remote wake transport injected for deterministic fault testing; defaults to PeerMcpClient in production. */
export const SupervisorRemoteWakeTransport = Context.Reference<
  RemoteSupervisorWakeSender | undefined
>("t3/orchestration-v2/SupervisorDelivery/RemoteWakeTransport", {
  defaultValue: () => undefined,
});

const WakePayload = Schema.Struct({
  text: Schema.String,
  summary: TrimmedNonEmptyString,
});
type WakePayload = typeof WakePayload.Type;
const decodeWakePayload = Schema.decodeUnknownEffect(Schema.fromJsonString(WakePayload));
const encodeWakePayload = Schema.encodeEffect(Schema.fromJsonString(WakePayload));

interface DeliveryRow {
  readonly event_id: string;
  readonly recipient_home_environment_id: string;
  readonly recipient_lead_id: string;
  readonly source_environment_id: string;
  readonly source_thread_id: string;
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly request_id: string | null;
  readonly kind: SupervisorWakeKind;
  readonly payload_fingerprint: string;
  readonly payload_json: string;
  readonly claimed_generation: number | null;
  readonly target_environment_id: string | null;
  readonly target_thread_id: string | null;
  readonly state: SupervisorDeliveryState;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly receipt_ref: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const deliveryFromRow = (row: DeliveryRow): SupervisorDelivery => ({
  eventId: EventId.make(row.event_id),
  recipient: {
    homeEnvironmentId: EnvironmentId.make(row.recipient_home_environment_id),
    leadId: LeadId.make(row.recipient_lead_id),
  },
  source: {
    environmentId: EnvironmentId.make(row.source_environment_id),
    threadId: ThreadId.make(row.source_thread_id),
  },
  ...(row.task_id === null ? {} : { taskId: NodeId.make(row.task_id) }),
  ...(row.run_id === null ? {} : { runId: RunId.make(row.run_id) }),
  ...(row.request_id === null ? {} : { requestId: RuntimeRequestId.make(row.request_id) }),
  kind: row.kind,
  claimedGeneration:
    row.claimed_generation === null ? null : PositiveInt.make(row.claimed_generation),
  targetEnvironmentId:
    row.target_environment_id === null ? null : EnvironmentId.make(row.target_environment_id),
  targetThreadId: row.target_thread_id === null ? null : ThreadId.make(row.target_thread_id),
  state: row.state,
  attemptCount: NonNegativeInt.make(row.attempt_count),
  nextRetryAt: row.next_retry_at === null ? null : IsoDateTime.make(row.next_retry_at),
  lastError: row.last_error,
  receiptRef: row.receipt_ref,
  createdAt: IsoDateTime.make(row.created_at),
  updatedAt: IsoDateTime.make(row.updated_at),
});

type PositiveIntValue = typeof PositiveInt.Type;
type TrimmedNonEmptyValue = typeof TrimmedNonEmptyString.Type;

export const supervisorWakeMessageId = (
  eventId: EventId,
  generation: PositiveIntValue,
): MessageId => MessageId.make(`${WAKE_MESSAGE_PREFIX}${eventId}:g${generation}`);

const parseSupervisorWakeMessageId = (
  messageId: MessageId,
): { readonly eventId: EventId; readonly generation: PositiveIntValue } | null => {
  const match = WAKE_MESSAGE_RE.exec(messageId);
  if (match === null) return null;
  const generation = Number(match[2]);
  if (!Number.isInteger(generation) || generation < 1) return null;
  return {
    eventId: EventId.make(match[1]!),
    generation: PositiveInt.make(generation),
  };
};

export interface RecordSupervisorWakeInput {
  readonly eventId?: EventId | undefined;
  readonly recipient: LeadRef;
  readonly source: ScopedThreadRef;
  readonly taskId?: NodeId | undefined;
  readonly runId?: RunId | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly kind: SupervisorWakeKind;
  readonly occurrence?: string | undefined;
  readonly text: string;
  readonly summary: TrimmedNonEmptyValue;
}

const mapSqlError =
  (detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, LeadSupervisionError, R> =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("supervisor delivery persistence operation failed", { detail, cause }),
      ),
      Effect.mapError(
        () =>
          new LeadSupervisionError({
            reason: "persistence_error",
            detail: TrimmedNonEmptyString.make(detail),
          }),
      ),
    );

const wakeNotificationFor = (
  delivery: SupervisorDelivery,
  summary: TrimmedNonEmptyValue,
): OrchestrationV2Notification => {
  const outcome: OrchestrationV2Notification["outcome"] =
    delivery.kind === "completion"
      ? "completed"
      : delivery.kind === "blocked"
        ? "failed"
        : "updated";
  if (delivery.taskId !== undefined) {
    return {
      source: {
        kind: "delegated_task",
        taskIds: [delivery.taskId],
        childThreadId: delivery.source.threadId,
      },
      ...(delivery.runId === undefined ? {} : { sourceRunId: delivery.runId }),
      outcome,
      summary,
    };
  }
  if (delivery.kind === "pr-terminal") {
    return {
      source: { kind: "monitor" },
      ...(delivery.runId === undefined ? {} : { sourceRunId: delivery.runId }),
      outcome,
      summary,
    };
  }
  return {
    source: { kind: "system" },
    ...(delivery.runId === undefined ? {} : { sourceRunId: delivery.runId }),
    outcome,
    summary,
  };
};

export class SupervisorDeliveryService extends Context.Service<
  SupervisorDeliveryService,
  {
    readonly recordWake: (
      input: RecordSupervisorWakeInput,
    ) => Effect.Effect<
      { readonly delivery: SupervisorDelivery; readonly deduplicated: boolean },
      LeadSupervisionError
    >;
    readonly deliverWake: (
      eventId: EventId,
      options?: { readonly expectedGeneration?: PositiveIntValue | undefined },
    ) => Effect.Effect<SupervisorDelivery, LeadSupervisionError>;
    readonly receivePeerWake: (
      request: RemoteSupervisorWakeRequest,
    ) => Effect.Effect<SupervisorDelivery, LeadSupervisionError>;
    readonly acknowledgeWake: (input: {
      readonly eventId: EventId;
      readonly generation: PositiveIntValue;
      readonly receiptRef: string;
    }) => Effect.Effect<boolean, LeadSupervisionError>;
    readonly reconcileRotation: (
      rotation: LeadSupervision.LeadRotationEvent,
    ) => Effect.Effect<ReadonlyArray<SupervisorDelivery>, LeadSupervisionError>;
    readonly drainDueDeliveries: (
      now?: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<SupervisorDelivery>, LeadSupervisionError>;
    readonly catchUpSupervisedThreads: () => Effect.Effect<void, LeadSupervisionError>;
    readonly getDelivery: (
      eventId: EventId,
    ) => Effect.Effect<SupervisorDelivery | null, LeadSupervisionError>;
    readonly handleEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/SupervisorDelivery/SupervisorDeliveryService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const supervision = yield* LeadSupervision.LeadSupervision;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const hereId = yield* environmentIdentity.getEnvironmentId;
  const retryDelaysMs = yield* SupervisorWakeRetryDelaysMs;
  const drainInterval = yield* SupervisorDeliveryDrainInterval;
  const explicitRemoteTransport = yield* SupervisorRemoteWakeTransport;
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const deliveryLocks = yield* KeyedLock.make<EventId>();

  const loadDeliveryRow = Effect.fnUntraced(function* (eventId: EventId) {
    const rows = yield* sql<DeliveryRow>`
      SELECT
        event_id,
        recipient_home_environment_id,
        recipient_lead_id,
        source_environment_id,
        source_thread_id,
        task_id,
        run_id,
        request_id,
        kind,
        payload_fingerprint,
        payload_json,
        claimed_generation,
        target_environment_id,
        target_thread_id,
        state,
        attempt_count,
        next_retry_at,
        last_error,
        receipt_ref,
        created_at,
        updated_at
      FROM shuv_supervisor_deliveries
      WHERE event_id = ${eventId}
      LIMIT 1
    `.pipe(mapSqlError("Failed to read supervisor delivery row."));
    return rows[0] ?? null;
  });

  /**
   * Reconciles a dispatched delivery whose claimed generation is superseded before resetting it.
   * Ensures we never reset and re-dispatch a wake that already started or failed to cancel cleanly.
   */
  const reconcileSupersededDispatched = Effect.fnUntraced(function* (
    row: DeliveryRow,
    nowIso: IsoDateTime,
  ): Effect.fn.Return<"reset" | "acknowledged" | "blocked" | "still_live", LeadSupervisionError> {
    const eventId = EventId.make(row.event_id);
    if (row.claimed_generation === null) {
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET
          state = 'pending',
          claimed_generation = NULL,
          target_environment_id = NULL,
          target_thread_id = NULL,
          next_retry_at = ${nowIso},
          updated_at = ${nowIso}
        WHERE event_id = ${eventId} AND state = 'dispatched'
      `.pipe(mapSqlError("Failed to reset unclaimed dispatched delivery."));
      return "reset";
    }
    const previousGen = PositiveInt.make(row.claimed_generation);
    if (row.target_environment_id === hereId && row.target_thread_id !== null) {
      const targetThreadId = ThreadId.make(row.target_thread_id);
      const messageId = supervisorWakeMessageId(eventId, previousGen);
      const prevRecords = yield* projections
        .getThreadRecords(targetThreadId, ["runs"])
        .pipe(Effect.orElseSucceed(() => null));
      const wakeRun = prevRecords?.runs.find((run) => run.userMessageId === messageId);
      if (
        wakeRun !== undefined &&
        ["starting", "running", "waiting", "completed"].includes(wakeRun.status)
      ) {
        yield* sql`
          UPDATE shuv_supervisor_deliveries
          SET
            state = 'acknowledged',
            receipt_ref = ${wakeRun.id},
            next_retry_at = NULL,
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE event_id = ${eventId}
            AND state = 'dispatched'
            AND claimed_generation = ${previousGen}
        `.pipe(mapSqlError("Failed to reconcile observed supervisor delivery."));
        return "acknowledged";
      }
      if (wakeRun !== undefined && wakeRun.status === "queued") {
        const cancelledOk = yield* engine
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(
              `server:supervisor-wake-rotate-cancel:${eventId}:g${previousGen}`,
            ),
            threadId: targetThreadId,
            runId: wakeRun.id,
          })
          .pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("cancelling superseded supervisor wake run failed", {
                eventId,
                threadId: targetThreadId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
        if (!cancelledOk) {
          // Re-check projection: the run may have started racing with cancel or remained queued.
          const afterRecords = yield* projections
            .getThreadRecords(targetThreadId, ["runs"])
            .pipe(Effect.orElseSucceed(() => null));
          const latestRun = afterRecords?.runs.find((run) => run.id === wakeRun.id);
          if (
            latestRun !== undefined &&
            ["starting", "running", "waiting", "completed"].includes(latestRun.status)
          ) {
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET
                state = 'acknowledged',
                receipt_ref = ${latestRun.id},
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_id = ${eventId}
                AND state = 'dispatched'
                AND claimed_generation = ${previousGen}
            `.pipe(mapSqlError("Failed to acknowledge started run after cancel race."));
            return "acknowledged";
          }
          if (latestRun !== undefined && latestRun.status !== "cancelled") {
            return "still_live";
          }
        }
      }
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET
          state = 'pending',
          claimed_generation = NULL,
          target_environment_id = NULL,
          target_thread_id = NULL,
          receipt_ref = NULL,
          next_retry_at = ${nowIso},
          updated_at = ${nowIso}
        WHERE event_id = ${eventId}
          AND state = 'dispatched'
          AND claimed_generation = ${previousGen}
      `.pipe(mapSqlError("Failed to reset unconsumed supervisor delivery."));
      return "reset";
    }

    // Remote superseded generation: if a receipt was already confirmed on the old host, surface
    // ambiguous delivery instead of replaying blindly and risking two wakes.
    if (row.receipt_ref !== null) {
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET
          state = 'blocked',
          next_retry_at = NULL,
          last_error = 'Ambiguous prior remote delivery on superseded generation; cannot confirm withdrawal.',
          updated_at = ${nowIso}
        WHERE event_id = ${eventId}
          AND state = 'dispatched'
          AND claimed_generation = ${previousGen}
      `.pipe(mapSqlError("Failed to park ambiguous remote superseded delivery."));
      return "blocked";
    }

    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET
        state = 'pending',
        claimed_generation = NULL,
        target_environment_id = NULL,
        target_thread_id = NULL,
        next_retry_at = ${nowIso},
        updated_at = ${nowIso}
      WHERE event_id = ${eventId}
        AND state = 'dispatched'
        AND claimed_generation = ${previousGen}
    `.pipe(mapSqlError("Failed to reset unconfirmed remote delivery."));
    return "reset";
  });

  /**
   * Recovers any incomplete `dispatched` claims left behind by a crash between pre-dispatch claim
   * persistence and receipt recording (`receipt_ref IS NULL`).
   */
  const reconcileIncompleteDispatched = Effect.fnUntraced(function* (nowIso: IsoDateTime) {
    const incompleteRows = yield* sql<DeliveryRow>`
      SELECT
        event_id,
        recipient_home_environment_id,
        recipient_lead_id,
        source_environment_id,
        source_thread_id,
        task_id,
        run_id,
        request_id,
        kind,
        payload_fingerprint,
        payload_json,
        claimed_generation,
        target_environment_id,
        target_thread_id,
        state,
        attempt_count,
        next_retry_at,
        last_error,
        receipt_ref,
        created_at,
        updated_at
      FROM shuv_supervisor_deliveries
      WHERE state = 'dispatched'
        AND receipt_ref IS NULL
      ORDER BY created_at ASC, event_id ASC
      LIMIT 64
    `.pipe(mapSqlError("Failed to query incomplete dispatched supervisor deliveries."));

    let changed = false;
    for (const row of incompleteRows) {
      const eventId = EventId.make(row.event_id);
      const didChange = yield* deliveryLocks.withLock(
        eventId,
        Effect.gen(function* () {
          const fresh = yield* loadDeliveryRow(eventId);
          if (fresh === null || fresh.state !== "dispatched" || fresh.receipt_ref !== null) {
            return false;
          }
          if (
            fresh.target_environment_id === hereId &&
            fresh.target_thread_id !== null &&
            fresh.claimed_generation !== null
          ) {
            const targetThreadId = ThreadId.make(fresh.target_thread_id);
            const claimedGen = PositiveInt.make(fresh.claimed_generation);
            const messageId = supervisorWakeMessageId(eventId, claimedGen);
            const records = yield* projections
              .getThreadRecords(targetThreadId, ["runs"])
              .pipe(Effect.orElseSucceed(() => null));
            const wakeRun = records?.runs.find((run) => run.userMessageId === messageId);
            if (wakeRun !== undefined) {
              if (["starting", "running", "waiting", "completed"].includes(wakeRun.status)) {
                yield* sql`
                  UPDATE shuv_supervisor_deliveries
                  SET
                    state = 'acknowledged',
                    receipt_ref = ${wakeRun.id},
                    next_retry_at = NULL,
                    last_error = NULL,
                    updated_at = ${nowIso}
                  WHERE event_id = ${eventId}
                    AND state = 'dispatched'
                    AND receipt_ref IS NULL
                `.pipe(mapSqlError("Failed to acknowledge crashed-but-started wake."));
                return true;
              }
              if (wakeRun.status === "queued") {
                yield* sql`
                  UPDATE shuv_supervisor_deliveries
                  SET
                    receipt_ref = ${wakeRun.id},
                    updated_at = ${nowIso}
                  WHERE event_id = ${eventId}
                    AND state = 'dispatched'
                    AND receipt_ref IS NULL
                `.pipe(mapSqlError("Failed to backfill receipt for queued wake."));
                return true;
              }
            }
          }
          // No run/receipt survived the crash -> reset to pending so drain retries it.
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET
              state = 'pending',
              claimed_generation = NULL,
              target_environment_id = NULL,
              target_thread_id = NULL,
              next_retry_at = ${nowIso},
              updated_at = ${nowIso}
            WHERE event_id = ${eventId}
              AND state = 'dispatched'
              AND receipt_ref IS NULL
          `.pipe(mapSqlError("Failed to reset incomplete dispatched wake for retry."));
          return true;
        }),
      );
      if (didChange) changed = true;
    }
    if (changed) {
      yield* supervision.notifyUpdated();
    }
  });

  const recordWake: SupervisorDeliveryService["Service"]["recordWake"] = Effect.fn(
    "SupervisorDelivery.recordWake",
  )(function* (input) {
    const eventId =
      input.eventId ??
      deriveSupervisorWakeEventId({
        recipient: input.recipient,
        source: input.source,
        taskId: input.taskId,
        runId: input.runId,
        requestId: input.requestId,
        kind: input.kind,
        occurrence: input.occurrence,
      });
    const payload: WakePayload = { text: input.text, summary: input.summary };
    // Destination thread and binding generation are deliberately excluded from deduplication identity.
    const fingerprint = canonicalJsonDigest({
      recipient: input.recipient,
      source: input.source,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      requestId: input.requestId ?? null,
      kind: input.kind,
      payload,
    });
    const payloadJson = yield* encodeWakePayload(payload).pipe(
      mapSqlError("Failed to encode supervisor wake payload."),
    );
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));

    const outcome = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existing = yield* loadDeliveryRow(eventId);
          if (existing !== null) {
            if (existing.payload_fingerprint !== fingerprint) {
              return yield* new LeadSupervisionError({
                reason: "request_conflict",
                detail: TrimmedNonEmptyString.make(
                  "Supervisor wake eventId was already recorded with a different payload.",
                ),
              });
            }
            return { delivery: deliveryFromRow(existing), deduplicated: true };
          }
          yield* sql`
            INSERT INTO shuv_supervisor_deliveries (
              event_id,
              recipient_home_environment_id,
              recipient_lead_id,
              source_environment_id,
              source_thread_id,
              task_id,
              run_id,
              request_id,
              kind,
              payload_fingerprint,
              payload_json,
              claimed_generation,
              target_environment_id,
              target_thread_id,
              state,
              attempt_count,
              next_retry_at,
              last_error,
              receipt_ref,
              created_at,
              updated_at
            ) VALUES (
              ${eventId},
              ${input.recipient.homeEnvironmentId},
              ${input.recipient.leadId},
              ${input.source.environmentId},
              ${input.source.threadId},
              ${input.taskId ?? null},
              ${input.runId ?? null},
              ${input.requestId ?? null},
              ${input.kind},
              ${fingerprint},
              ${payloadJson},
              NULL,
              NULL,
              NULL,
              'pending',
              0,
              ${nowIso},
              NULL,
              NULL,
              ${nowIso},
              ${nowIso}
            )
          `.pipe(mapSqlError("Failed to insert supervisor delivery record."));
          const inserted = yield* loadDeliveryRow(eventId);
          if (inserted === null) {
            return yield* new LeadSupervisionError({
              reason: "persistence_error",
              detail: TrimmedNonEmptyString.make("Inserted supervisor delivery was not readable."),
            });
          }
          return { delivery: deliveryFromRow(inserted), deduplicated: false };
        }),
      )
      .pipe(
        Effect.catchIf(
          (error) => error._tag !== "LeadSupervisionError",
          () =>
            Effect.fail(
              new LeadSupervisionError({
                reason: "persistence_error",
                detail: TrimmedNonEmptyString.make("Supervisor wake transaction failed."),
              }),
            ),
        ),
      );

    if (!outcome.deduplicated) {
      yield* supervision.notifyUpdated();
    }
    return outcome;
  });

  const recordFailedAttempt = Effect.fnUntraced(function* (
    row: DeliveryRow,
    errorMessage: string,
    now: DateTime.Utc,
  ) {
    const nextAttempt = row.attempt_count + 1;
    const maxAttempts = Math.max(1, retryDelaysMs.length);
    const exhausted = nextAttempt >= maxAttempts;
    const delayMs = retryDelaysMs[Math.min(nextAttempt - 1, retryDelaysMs.length - 1)] ?? 2_000;
    const nextState: SupervisorDeliveryState = exhausted ? "blocked" : "pending";
    const nextRetryAt = exhausted
      ? null
      : IsoDateTime.make(DateTime.formatIso(DateTime.addDuration(now, Duration.millis(delayMs))));
    const nowIso = IsoDateTime.make(DateTime.formatIso(now));
    const boundedError = errorMessage.slice(0, 512);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET
        state = ${nextState},
        claimed_generation = NULL,
        target_environment_id = NULL,
        target_thread_id = NULL,
        receipt_ref = NULL,
        attempt_count = ${nextAttempt},
        next_retry_at = ${nextRetryAt},
        last_error = ${boundedError},
        updated_at = ${nowIso}
      WHERE event_id = ${row.event_id}
        AND state != 'acknowledged'
    `.pipe(mapSqlError("Failed to record retryable supervisor delivery failure."));
    yield* supervision.notifyUpdated();
    const updated = yield* loadDeliveryRow(EventId.make(row.event_id));
    return updated === null ? deliveryFromRow(row) : deliveryFromRow(updated);
  });

  const sendRemoteWake = Effect.fnUntraced(function* (
    targetEnvironmentId: EnvironmentId,
    request: RemoteSupervisorWakeRequest,
  ): Effect.fn.Return<{ readonly receiptRef: string }, LeadSupervisionError> {
    if (explicitRemoteTransport !== undefined) {
      return yield* explicitRemoteTransport(request);
    }
    if (Option.isNone(peerMcpClient)) {
      return yield* new LeadSupervisionError({
        reason: "target_unavailable",
        detail: TrimmedNonEmptyString.make(
          "Remote supervisor wake transport is unavailable for target environment.",
        ),
      });
    }
    const sourceThread =
      request.wake.source.environmentId === hereId
        ? yield* projections
            .findThread(request.wake.source.threadId)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
    const remoteDelivery = yield* peerMcpClient.value
      .call({
        environmentId: targetEnvironmentId,
        tool: "t3_lead_wake_deliver",
        arguments: {
          wake: request.wake,
          text: request.text,
          summary: request.summary,
        },
        limits: {
          runtimeMode: sourceThread?.runtimeMode ?? "approval-required",
          interactionMode: sourceThread?.interactionMode ?? "default",
        },
        success: SupervisorDelivery,
      })
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("remote supervisor wake delivery via PeerMcpClient failed", {
            environmentId: targetEnvironmentId,
            eventId: request.wake.eventId,
            cause,
          }),
        ),
        Effect.mapError(
          (error) =>
            new LeadSupervisionError({
              reason:
                error.code === "capability_denied" ? "capability_denied" : "target_unavailable",
              detail: TrimmedNonEmptyString.make(
                error.message.trim() || "Remote supervisor wake delivery failed.",
              ),
            }),
        ),
      );
    return {
      receiptRef:
        remoteDelivery.receiptRef ??
        `peer:${targetEnvironmentId}:${request.wake.eventId}:g${request.wake.expectedGeneration}`,
    };
  });

  const deliverWakeLocked = Effect.fnUntraced(function* (
    eventId: EventId,
    options?: { readonly expectedGeneration?: PositiveIntValue | undefined },
  ) {
    const row = yield* loadDeliveryRow(eventId);
    if (row === null) {
      return yield* new LeadSupervisionError({
        reason: "target_unavailable",
        detail: TrimmedNonEmptyString.make("Supervisor delivery record was not found."),
      });
    }
    const existing = deliveryFromRow(row);
    if (
      existing.state === "acknowledged" ||
      existing.state === "cancelled" ||
      existing.state === "blocked"
    ) {
      return existing;
    }

    const now = yield* DateTime.now;
    const nowIso = IsoDateTime.make(DateTime.formatIso(now));
    const activeBinding = yield* supervision.getActiveBinding(existing.recipient);
    if (activeBinding === null) {
      return yield* recordFailedAttempt(row, "Supervisor lead has no active thread binding.", now);
    }

    if (
      options?.expectedGeneration !== undefined &&
      options.expectedGeneration !== activeBinding.generation
    ) {
      return yield* new LeadSupervisionError({
        reason: "stale_binding",
        detail: TrimmedNonEmptyString.make(
          "Supervisor wake fenced: expectedGeneration does not match active binding generation.",
        ),
      });
    }

    if (existing.state === "dispatched") {
      if (
        existing.claimedGeneration === activeBinding.generation &&
        existing.targetEnvironmentId === activeBinding.target.environmentId &&
        existing.targetThreadId === activeBinding.target.threadId
      ) {
        return existing;
      }
      // Reconcile the superseded generation before re-dispatching to avoid duplicate wakes.
      const supersededOutcome = yield* reconcileSupersededDispatched(row, nowIso);
      if (supersededOutcome !== "reset") {
        yield* supervision.notifyUpdated();
        const latest = yield* loadDeliveryRow(eventId);
        return latest === null ? existing : deliveryFromRow(latest);
      }
    }

    const payload = yield* decodeWakePayload(row.payload_json).pipe(
      mapSqlError("Failed to decode supervisor wake payload."),
    );

    // Persist dispatched claim BEFORE emitting the wake so crashes leave durable evidence.
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET
        state = 'dispatched',
        claimed_generation = ${activeBinding.generation},
        target_environment_id = ${activeBinding.target.environmentId},
        target_thread_id = ${activeBinding.target.threadId},
        receipt_ref = NULL,
        updated_at = ${nowIso}
      WHERE event_id = ${eventId}
        AND state IN ('pending', 'dispatched')
    `.pipe(mapSqlError("Failed to claim supervisor delivery before dispatch."));

    if (activeBinding.target.environmentId === hereId) {
      const commandId = CommandId.make(
        `server:supervisor-wake:${eventId}:g${activeBinding.generation}`,
      );
      const messageId = supervisorWakeMessageId(eventId, activeBinding.generation);
      const dispatchOutcome = yield* engine
        .dispatch({
          type: "message.dispatch",
          commandId,
          threadId: activeBinding.target.threadId,
          messageId,
          text: payload.text,
          notification: wakeNotificationFor(existing, payload.summary),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as({ ok: true as const, receiptRef: commandId as string }),
          Effect.catch((error) =>
            Effect.succeed({ ok: false as const, errorMessage: error.message }),
          ),
        );

      if (!dispatchOutcome.ok) {
        return yield* recordFailedAttempt(row, dispatchOutcome.errorMessage, now);
      }

      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET
          receipt_ref = ${dispatchOutcome.receiptRef},
          last_error = NULL,
          next_retry_at = NULL,
          updated_at = ${nowIso}
        WHERE event_id = ${eventId}
          AND state = 'dispatched'
          AND claimed_generation = ${activeBinding.generation}
      `.pipe(mapSqlError("Failed to store supervisor wake dispatch receipt."));
      yield* supervision.notifyUpdated();
      const updated = yield* loadDeliveryRow(eventId);
      return updated === null ? existing : deliveryFromRow(updated);
    }

    const wake: SupervisorWake = {
      eventId,
      recipient: existing.recipient,
      source: existing.source,
      ...(existing.taskId === undefined ? {} : { taskId: existing.taskId }),
      ...(existing.runId === undefined ? {} : { runId: existing.runId }),
      ...(existing.requestId === undefined ? {} : { requestId: existing.requestId }),
      kind: existing.kind,
      expectedGeneration: activeBinding.generation,
    };
    const remoteOutcome = yield* sendRemoteWake(activeBinding.target.environmentId, {
      wake,
      text: payload.text,
      summary: payload.summary,
    }).pipe(
      Effect.map(({ receiptRef }) => ({ ok: true as const, receiptRef })),
      Effect.catch((error) => Effect.succeed({ ok: false as const, errorMessage: error.message })),
    );

    if (!remoteOutcome.ok) {
      return yield* recordFailedAttempt(row, remoteOutcome.errorMessage, now);
    }

    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET
        receipt_ref = ${remoteOutcome.receiptRef},
        last_error = NULL,
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_id = ${eventId}
        AND state = 'dispatched'
        AND claimed_generation = ${activeBinding.generation}
    `.pipe(mapSqlError("Failed to store remote supervisor wake receipt."));
    yield* supervision.notifyUpdated();
    const updated = yield* loadDeliveryRow(eventId);
    return updated === null ? existing : deliveryFromRow(updated);
  });

  const deliverWake: SupervisorDeliveryService["Service"]["deliverWake"] = Effect.fn(
    "SupervisorDelivery.deliverWake",
  )(function* (eventId, options) {
    return yield* deliveryLocks.withLock(eventId, deliverWakeLocked(eventId, options));
  });

  const receivePeerWake: SupervisorDeliveryService["Service"]["receivePeerWake"] = Effect.fn(
    "SupervisorDelivery.receivePeerWake",
  )(function* (request) {
    const activeBinding = yield* supervision.getActiveBinding(request.wake.recipient);
    if (activeBinding === null || activeBinding.generation !== request.wake.expectedGeneration) {
      return yield* new LeadSupervisionError({
        reason: "stale_binding",
        detail: TrimmedNonEmptyString.make(
          "Peer wake rejected: active binding generation does not match expectedGeneration.",
        ),
      });
    }
    if (activeBinding.target.environmentId !== hereId) {
      return yield* new LeadSupervisionError({
        reason: "target_unavailable",
        detail: TrimmedNonEmptyString.make(
          "Peer wake target thread does not live on this environment.",
        ),
      });
    }
    const summary = TrimmedNonEmptyString.make(request.summary.trim() || "Supervisor wake");
    yield* recordWake({
      eventId: request.wake.eventId,
      recipient: request.wake.recipient,
      source: request.wake.source,
      taskId: request.wake.taskId,
      runId: request.wake.runId,
      requestId: request.wake.requestId,
      kind: request.wake.kind,
      text: request.text,
      summary,
    });
    return yield* deliverWake(request.wake.eventId, {
      expectedGeneration: request.wake.expectedGeneration,
    });
  });

  const acknowledgeWake: SupervisorDeliveryService["Service"]["acknowledgeWake"] = Effect.fn(
    "SupervisorDelivery.acknowledgeWake",
  )(function* ({ eventId, generation, receiptRef }) {
    return yield* deliveryLocks.withLock(
      eventId,
      Effect.gen(function* () {
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const updated = yield* sql<{ readonly event_id: string }>`
          UPDATE shuv_supervisor_deliveries
          SET
            state = 'acknowledged',
            receipt_ref = ${receiptRef},
            next_retry_at = NULL,
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE event_id = ${eventId}
            AND state = 'dispatched'
            AND claimed_generation = ${generation}
          RETURNING event_id
        `.pipe(mapSqlError("Failed to acknowledge supervisor delivery."));
        if (updated.length > 0) {
          yield* supervision.notifyUpdated();
          return true;
        }
        return false;
      }),
    );
  });

  const reconcileRotation: SupervisorDeliveryService["Service"]["reconcileRotation"] = Effect.fn(
    "SupervisorDelivery.reconcileRotation",
  )(function* (rotation) {
    const { lead, previousBinding, nextBinding } = rotation;
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const rows = yield* sql<DeliveryRow>`
      SELECT
        event_id,
        recipient_home_environment_id,
        recipient_lead_id,
        source_environment_id,
        source_thread_id,
        task_id,
        run_id,
        request_id,
        kind,
        payload_fingerprint,
        payload_json,
        claimed_generation,
        target_environment_id,
        target_thread_id,
        state,
        attempt_count,
        next_retry_at,
        last_error,
        receipt_ref,
        created_at,
        updated_at
      FROM shuv_supervisor_deliveries
      WHERE recipient_home_environment_id = ${lead.homeEnvironmentId}
        AND recipient_lead_id = ${lead.leadId}
        AND state IN ('pending', 'dispatched')
      ORDER BY created_at ASC, event_id ASC
    `.pipe(mapSqlError("Failed to query deliveries for lead rotation reconciliation."));

    const toDeliver: Array<EventId> = [];
    for (const row of rows) {
      const eventId = EventId.make(row.event_id);
      const shouldRedeliver = yield* deliveryLocks.withLock(
        eventId,
        Effect.gen(function* () {
          const fresh = yield* loadDeliveryRow(eventId);
          if (fresh === null || fresh.state === "acknowledged" || fresh.state === "cancelled") {
            return false;
          }
          if (
            fresh.state === "dispatched" &&
            fresh.claimed_generation === previousBinding.generation
          ) {
            const reconciled = yield* reconcileSupersededDispatched(fresh, nowIso);
            return reconciled === "reset";
          }
          if (fresh.state === "pending") {
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET next_retry_at = ${nowIso}, updated_at = ${nowIso}
              WHERE event_id = ${eventId} AND state = 'pending'
            `.pipe(mapSqlError("Failed to expedite pending supervisor delivery on rotation."));
            return true;
          }
          return false;
        }),
      );
      if (shouldRedeliver) {
        toDeliver.push(eventId);
      }
    }

    yield* supervision.notifyUpdated();
    return yield* Effect.forEach(
      toDeliver,
      (eventId) => deliverWake(eventId, { expectedGeneration: nextBinding.generation }),
      { concurrency: 4 },
    );
  });

  const drainDueDeliveries: SupervisorDeliveryService["Service"]["drainDueDeliveries"] = Effect.fn(
    "SupervisorDelivery.drainDueDeliveries",
  )(function* (nowOverride) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(nowOverride ?? (yield* DateTime.now)));
    // First recover any incomplete pre-dispatch claims left behind by a crash before receipt storage.
    yield* reconcileIncompleteDispatched(nowIso);

    const rows = yield* sql<{ readonly event_id: string }>`
      SELECT event_id
      FROM shuv_supervisor_deliveries
      WHERE state = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= ${nowIso})
      ORDER BY next_retry_at ASC, created_at ASC
      LIMIT 64
    `.pipe(mapSqlError("Failed to query due supervisor deliveries."));
    const results: Array<SupervisorDelivery> = [];
    yield* Effect.forEach(
      rows,
      ({ event_id }) =>
        deliverWake(EventId.make(event_id)).pipe(
          Effect.tap((delivery) =>
            Effect.sync(() => {
              results.push(delivery);
            }),
          ),
          // Isolate a failing delivery so unrelated valid deliveries still drain.
          Effect.catchCause((cause) =>
            Effect.logWarning("draining supervisor delivery failed", {
              eventId: event_id,
              cause,
            }),
          ),
        ),
      { concurrency: 4 },
    );
    return results;
  });

  const getDelivery: SupervisorDeliveryService["Service"]["getDelivery"] = Effect.fn(
    "SupervisorDelivery.getDelivery",
  )(function* (eventId) {
    const row = yield* loadDeliveryRow(eventId);
    return row === null ? null : deliveryFromRow(row);
  });

  const routeWakeToSupervisor = Effect.fnUntraced(function* (input: {
    readonly sourceThreadId: ThreadId;
    readonly taskId?: NodeId | undefined;
    readonly runId?: RunId | undefined;
    readonly requestId?: RuntimeRequestId | undefined;
    readonly kind: SupervisorWakeKind;
    readonly occurrence?: string | undefined;
    readonly text: string;
    readonly summary: TrimmedNonEmptyValue;
  }) {
    const match = yield* supervision.getSupervisorForThread({
      environmentId: hereId,
      threadId: input.sourceThreadId,
    });
    if (match === null) return;
    const { delivery, deduplicated } = yield* recordWake({
      recipient: match.parentLead,
      source: { environmentId: hereId, threadId: input.sourceThreadId },
      taskId: input.taskId,
      runId: input.runId,
      requestId: input.requestId,
      kind: input.kind,
      occurrence: input.occurrence,
      text: input.text,
      summary: input.summary,
    });
    if (!deduplicated || delivery.state === "pending") {
      yield* deliverWake(delivery.eventId);
    }
  });

  const catchUpSupervisedThreads: SupervisorDeliveryService["Service"]["catchUpSupervisedThreads"] =
    Effect.fn("SupervisorDelivery.catchUpSupervisedThreads")(function* () {
      const snap = yield* supervision.snapshot();
      const activeBindingByLead = new Map<string, (typeof snap.bindings)[number]>();
      for (const binding of snap.bindings) {
        if (binding.state === "active") {
          activeBindingByLead.set(
            `${binding.lead.homeEnvironmentId}:${binding.lead.leadId}`,
            binding,
          );
        }
      }
      const localSupervisedThreadIds = new Set<ThreadId>();
      for (const edge of snap.edges) {
        if (edge.parent === null) continue;
        if (edge.child.kind === "worker") {
          if (edge.child.environmentId === hereId) {
            localSupervisedThreadIds.add(edge.child.threadId);
          }
        } else {
          const binding = activeBindingByLead.get(
            `${edge.child.lead.homeEnvironmentId}:${edge.child.lead.leadId}`,
          );
          if (binding !== undefined && binding.target.environmentId === hereId) {
            localSupervisedThreadIds.add(binding.target.threadId);
          }
        }
      }
      yield* Effect.forEach(
        Array.from(localSupervisedThreadIds),
        (threadId) =>
          Effect.gen(function* () {
            const records = yield* projections
              .getThreadRecords(threadId, ["runtimeRequests", "subagents"], {
                runtimeRequestStatuses: ["pending"],
                subagentStatuses: ["completed", "failed", "cancelled", "interrupted"],
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (
              records === null ||
              records.thread.deletedAt !== null ||
              records.thread.archivedAt !== null
            ) {
              return;
            }
            for (const request of records.runtimeRequests) {
              if (request.kind !== "user_input" || request.status !== "pending") continue;
              yield* routeWakeToSupervisor({
                sourceThreadId: threadId,
                requestId: request.id,
                kind: "question",
                text: `Supervised thread ${threadId} asked a question (requestId ${request.id}). Inspect it with t3_pending_request and respond if authorized.`,
                summary: TrimmedNonEmptyString.make("Supervised thread has a pending question"),
              });
            }
            for (const task of records.subagents) {
              if (task.childThreadId === null) continue;
              const kind: SupervisorWakeKind =
                task.status === "completed" ? "completion" : "blocked";
              yield* routeWakeToSupervisor({
                sourceThreadId: task.childThreadId,
                taskId: task.id,
                runId: task.runId ?? undefined,
                kind,
                occurrence: task.status,
                text: `Supervised work in thread ${task.childThreadId} (task ${task.id}) reached terminal state: ${task.status}.`,
                summary: TrimmedNonEmptyString.make(`Supervised task ${task.status}`),
              });
            }
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("catching up supervised thread missed events failed", {
                threadId,
                cause,
              }),
            ),
          ),
        { concurrency: 4 },
      );
    });

  // Runs per lifecycle event; short-circuits immediately for non-supervised threads.
  const handleEvent: SupervisorDeliveryService["Service"]["handleEvent"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "thread.deleted" || event.type === "thread.archived") {
        yield* supervision.onThreadRemoved(event.threadId);
        return;
      }
      if (event.type === "run.updated") {
        if (
          event.payload.userMessageId !== null &&
          ["starting", "running", "completed"].includes(event.payload.status)
        ) {
          const parsed = parseSupervisorWakeMessageId(event.payload.userMessageId);
          if (parsed !== null) {
            yield* acknowledgeWake({
              eventId: parsed.eventId,
              generation: parsed.generation,
              receiptRef: event.payload.id,
            });
          }
        }
        return;
      }
      if (
        event.type === "runtime-request.updated" &&
        event.payload.kind === "user_input" &&
        event.payload.status === "pending"
      ) {
        yield* routeWakeToSupervisor({
          sourceThreadId: event.threadId,
          runId: event.runId,
          requestId: event.payload.id,
          kind: "question",
          text: `Supervised thread ${event.threadId} asked a question (requestId ${event.payload.id}). Inspect it with t3_pending_request and respond if authorized.`,
          summary: TrimmedNonEmptyString.make("Supervised thread has a pending question"),
        });
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (
          task.childThreadId === null ||
          !["completed", "failed", "cancelled", "interrupted"].includes(task.status)
        ) {
          return;
        }
        const kind: SupervisorWakeKind = task.status === "completed" ? "completion" : "blocked";
        yield* routeWakeToSupervisor({
          sourceThreadId: task.childThreadId,
          taskId: task.id,
          runId: task.runId ?? undefined,
          kind,
          occurrence: task.status,
          text: `Supervised work in thread ${task.childThreadId} (task ${task.id}) reached terminal state: ${task.status}.`,
          summary: TrimmedNonEmptyString.make(`Supervised task ${task.status}`),
        });
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("handling supervisor delivery lifecycle event failed", {
            eventType: event.type,
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const start: SupervisorDeliveryService["Service"]["start"] = Effect.fn(
    "SupervisorDelivery.start",
  )(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("lifecycle"), (event) =>
        handleEvent(event),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery lifecycle stream failed", { cause }),
        ),
      ),
    );
    yield* forkParked(
      Stream.runForEach(supervision.rotations, (rotation) =>
        reconcileRotation(rotation).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("reconciling supervisor deliveries on lead rotation failed", {
              leadId: rotation.lead.leadId,
              cause,
            }),
          ),
        ),
      ),
    );
    // Startup catch-up and bounded periodic retry drain for pending/incomplete supervisor wakes.
    yield* forkParked(
      catchUpSupervisedThreads().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("initial supervised thread catch-up failed", { cause }),
        ),
        Effect.andThen(
          drainDueDeliveries().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("periodic supervisor delivery drain failed", { cause }),
            ),
            Effect.repeat(Schedule.spaced(drainInterval)),
          ),
        ),
      ),
    );
  });

  return SupervisorDeliveryService.of({
    recordWake,
    deliverWake,
    receivePeerWake,
    acknowledgeWake,
    reconcileRotation,
    drainDueDeliveries,
    catchUpSupervisedThreads,
    getDelivery,
    handleEvent,
    start,
  });
});

export const layer = Layer.effect(SupervisorDeliveryService, make);
