import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  type NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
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
  LeadTarget,
  LeadWakeCancelResult,
  LeadWakeDeliverResult,
  type SupervisorDeliveryAdmissionOrigin,
  type SupervisorDeliveryRecord,
  type SupervisorDeliveryState,
  type SupervisorWakeKind,
  SupervisorWakePayload,
  buildTaskCompletionSupervisorWake,
  canonicalWakePayloadFingerprint,
  inboundSupervisorWakeRowKey,
  supervisorWakeEventKey,
  validateCanonicalSupervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { type OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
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
import { ServerActivation, forkParked } from "../serverActivation.ts";
import { normalizeThreadPullRequestKey } from "../sourceControl/threadPullRequests.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const RETRY_MAX_BACKOFF = Duration.minutes(5);
const STREAM_RETRY_MAX_BACKOFF = Duration.seconds(5);
const MAX_DELIVERY_ATTEMPTS = 12;
const SUPERVISOR_WAKE_MESSAGE_PREFIX = "message:supervisor-wake:";

export const SupervisorDeliveryRetryBaseDelay = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/RetryBaseDelay",
  { defaultValue: () => Duration.seconds(2) },
);

export const SupervisorDeliveryDrainInterval = Context.Reference<Duration.Duration>(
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
  readonly admission_origin: SupervisorDeliveryAdmissionOrigin;
  readonly inbound_peer_session_id: string | null;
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
  readonly claimed_target_project_id: string | null;
  readonly claimed_target_thread_id: string | null;
  readonly delivery_receipt_id: string | null;
  readonly pending_retarget_json: string | null;
  readonly cancel_requested_at: string | null;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

type TrimmedString = typeof TrimmedNonEmptyString.Type;
type PositiveIntValue = typeof PositiveInt.Type;

const PendingRetarget = Schema.Struct({
  generation: PositiveInt,
  target: LeadTarget,
});
type PendingRetarget = typeof PendingRetarget.Type;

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

export interface ReceiveInboundWakeInput {
  readonly peerSessionId: string;
  readonly wake: SupervisorWakePayload;
  readonly target: LeadTarget;
  readonly generation: PositiveIntValue;
  readonly authorizeTarget?:
    | ((threadId: ThreadId) => Effect.Effect<void, SupervisorDeliveryError>)
    | undefined;
}

export interface CancelInboundWakeInput {
  readonly peerSessionId: string;
  readonly eventKey: TrimmedString;
  readonly expectedGeneration: PositiveIntValue;
  readonly target: LeadTarget;
  readonly authorizeTarget?:
    | ((threadId: ThreadId) => Effect.Effect<void, SupervisorDeliveryError>)
    | undefined;
}

const decodePayloadJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisorWakePayload));
const encodePayloadJson = Schema.encodeEffect(Schema.fromJsonString(SupervisorWakePayload));
const encodePayloadObject = Schema.encodeEffect(SupervisorWakePayload);
const decodePendingRetargetJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PendingRetarget),
);
const encodePendingRetargetJson = Schema.encodeEffect(Schema.fromJsonString(PendingRetarget));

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

const wakeMessageId = (rowKey: string, generation: number): MessageId =>
  MessageId.make(`${SUPERVISOR_WAKE_MESSAGE_PREFIX}${wakeHash(rowKey)}:g${generation}`);

const isSupervisorWakeMessageId = (messageId: MessageId | null | undefined): boolean =>
  messageId != null && messageId.startsWith(SUPERVISOR_WAKE_MESSAGE_PREFIX);

const wakeCancelCommandId = (rowKey: string, generation: number, runId: RunId): CommandId =>
  CommandId.make(`server:supervisor-wake-cancel:${wakeHash(rowKey)}:g${generation}:${runId}`);

const retryLimitForGeneration = (generation: number | null | undefined): number =>
  MAX_DELIVERY_ATTEMPTS * Math.min(Math.max(1, generation ?? 1), 10);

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

const isThreadInactive = (thread: {
  readonly deletedAt: DateTime.Utc | null;
  readonly archivedAt: DateTime.Utc | null;
  readonly handoff?: { readonly state: string } | null | undefined;
}): boolean =>
  thread.deletedAt !== null || thread.archivedAt !== null || thread.handoff?.state === "departed";

const isTerminalLocalDispatchError = (error: Orchestrator.OrchestratorV2Error): boolean =>
  error._tag === "OrchestratorSubagentThreadReadOnlyError" ||
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorThreadAboveModeLimitError" ||
  error._tag === "OrchestratorThreadMovedError" ||
  (error._tag === "OrchestratorDispatchError" &&
    typeof error.cause === "string" &&
    (error.cause.includes("is deleted") || error.cause.includes("is archived")));

const isModeEscalationLocalDispatchError = (error: Orchestrator.OrchestratorV2Error): boolean =>
  error._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
  error._tag === "OrchestratorThreadAboveModeLimitError";

const isPositivelyPreSendPeerError = (error: unknown): boolean => {
  if (!PeerMcpClient.isPeerTransportFailure(error)) return false;
  return (
    error.loss.kind === "unreachable" ||
    error.loss.kind === "sessionNotStarted" ||
    (error.loss.kind === "gateway" && !error.loss.toolRequestSent)
  );
};

const isTerminalRemoteRefusal = (error: OrchestratorMcpFailure | undefined): boolean =>
  error !== undefined &&
  !PeerMcpClient.isPeerTransportFailure(error) &&
  (error.code === "runtime_mode_escalation_denied" ||
    error.code === "interaction_mode_escalation_denied" ||
    error.code === "thread_not_sendable" ||
    error.code === "thread_not_found");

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

const extractFailureError = <E>(cause: {
  readonly reasons: ReadonlyArray<{ readonly _tag: string; readonly error?: unknown }>;
}): E | undefined => {
  const fail = cause.reasons.find((reason) => reason._tag === "Fail");
  return fail !== undefined && fail._tag === "Fail" ? (fail.error as E) : undefined;
};

export class SupervisorDelivery extends Context.Service<
  SupervisorDelivery,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly enqueueWake: (
      input: EnqueueSupervisorWakeInput,
    ) => Effect.Effect<EnqueueSupervisorWakeResult, SupervisorDeliveryError>;
    readonly receiveInboundWake: (
      input: ReceiveInboundWakeInput,
    ) => Effect.Effect<LeadWakeDeliverResult, SupervisorDeliveryError>;
    readonly cancelInboundWake: (
      input: CancelInboundWakeInput,
    ) => Effect.Effect<LeadWakeCancelResult, SupervisorDeliveryError>;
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
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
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
      admissionOrigin: row.admission_origin,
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
      claimedTargetProjectId:
        row.claimed_target_project_id === null
          ? null
          : ProjectId.make(row.claimed_target_project_id),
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
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        attempt_count, next_retry_at, last_error,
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

  const nextPollIso = Effect.fnUntraced(function* () {
    const now = yield* DateTime.now;
    return IsoDateTime.make(DateTime.formatIso(DateTime.addDuration(now, drainInterval)));
  });

  const markAcknowledged = Effect.fnUntraced(function* (
    rowKey: string,
    deliveryReceiptId?: string | null,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    if (deliveryReceiptId !== undefined) {
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET state = 'acknowledged',
          delivery_receipt_id = COALESCE(${deliveryReceiptId}, delivery_receipt_id),
          pending_retarget_json = NULL,
          cancel_requested_at = NULL,
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ${nowIso}
        WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
      `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
      return;
    }
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'acknowledged',
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const markCancelled = Effect.fnUntraced(function* (rowKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled',
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state IN ('pending', 'dispatched', 'superseding', 'cancelling', 'blocked')
    `.pipe(mapPersistenceError("Failed to cancel supervisor delivery."));
  });

  const markBlocked = Effect.fnUntraced(function* (rowKey: string, errorMessage: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'blocked',
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to mark supervisor delivery blocked."));
  });

  const markSuperseding = Effect.fnUntraced(function* (rowKey: string, retarget: PendingRetarget) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const retargetJson = yield* encodePendingRetargetJson(retarget).pipe(
      mapPersistenceError("Failed to encode pending retarget intent."),
    );
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'superseding',
        pending_retarget_json = ${retargetJson},
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('dispatched', 'superseding')
    `.pipe(mapPersistenceError("Failed to persist superseding intent."));
  });

  const markCancelling = Effect.fnUntraced(function* (rowKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelling',
        pending_retarget_json = NULL,
        cancel_requested_at = COALESCE(cancel_requested_at, ${nowIso}),
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to persist cancellation intent."));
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
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to reset supervisor delivery to pending."));
  });

  const resetInboundToPending = Effect.fnUntraced(function* (rowKey: string, errorMessage: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending',
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND admission_origin = 'inbound' AND state = 'dispatched'
    `.pipe(mapPersistenceError("Failed to reset inbound supervisor delivery to pending."));
  });

  const recordRetryBackoff = Effect.fnUntraced(function* (
    rowKey: string,
    attemptCount: number,
    errorMessage: string,
    generation?: number | null,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    if (attemptCount >= retryLimitForGeneration(generation)) {
      yield* markBlocked(rowKey, `Delivery exhausted retries: ${bounded}`);
      return;
    }
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        attempt_count = MAX(attempt_count, ${attemptCount}),
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to schedule supervisor delivery retry."));
  });

  /**
   * Schedules retry backoff while PRESERVING the active remote claim (`dispatched` / `superseding` / `cancelling`).
   * Used whenever a remote outcome is uncertain or cancellation/replacement was retained.
   */
  const recordRemoteClaimBackoff = Effect.fnUntraced(function* (
    rowKey: string,
    attemptCount: number,
    errorMessage: string,
    generation: number | null,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    if (attemptCount >= retryLimitForGeneration(generation)) {
      yield* markBlocked(rowKey, `Delivery exhausted retries: ${bounded}`);
      return;
    }
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET attempt_count = MAX(attempt_count, ${attemptCount}),
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to schedule remote supervisor claim retry."));
  });

  const incrementAttemptPersisted = Effect.fnUntraced(function* (rowKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const rows = yield* sql<{ readonly attempt_count: number }>`
      UPDATE shuv_supervisor_deliveries
      SET attempt_count = attempt_count + 1, updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
      RETURNING attempt_count
    `.pipe(mapPersistenceError("Failed to persist probe attempt count."));
    return rows[0]?.attempt_count ?? 1;
  });

  /**
   * Checks whether a local dispatched claim was observed, promoted to a steer, still queued
   * (and can be cancelled if superseded), or never committed.
   *
   * INVARIANT: Whenever projection reads, cancel dispatch, or observation status are unknown or
   * fail, ALWAYS retain the claimed state so a second wake can never be emitted.
   */
  const reconcileLocalDispatchedRowLocked = Effect.fnUntraced(function* (
    row: DeliveryRow,
    activeBinding: LeadBinding | null,
    options?: {
      readonly forceCancelIfQueued?: boolean | undefined;
      readonly allowResetToPending?: boolean | undefined;
      readonly skipMarkCancelled?: boolean | undefined;
      readonly reportUncommitted?: boolean | undefined;
    },
  ): Effect.fn.Return<
    "acknowledged" | "reset_pending" | "cancelled" | "uncommitted" | "retained",
    never
  > {
    if (row.state !== "dispatched" && row.state !== "superseding" && row.state !== "cancelling") {
      return "retained";
    }
    const allowResetToPending =
      options?.allowResetToPending !== false && row.admission_origin === "local";

    // Incomplete local claim (no target or no receipt recorded) could not have been dispatched.
    if (
      row.claimed_target_environment_id === null ||
      row.claimed_target_thread_id === null ||
      row.delivery_receipt_id === null ||
      row.claimed_generation === null
    ) {
      if (allowResetToPending) {
        const resetExit = yield* Effect.exit(resetToPending(row.event_key));
        return resetExit._tag === "Success" ? "reset_pending" : "retained";
      }
      return options?.reportUncommitted === true ? "uncommitted" : "retained";
    }

    if (row.claimed_target_environment_id !== hereId) {
      return "retained";
    }

    const targetThreadId = ThreadId.make(row.claimed_target_thread_id);
    const receiptMessageId = MessageId.make(row.delivery_receipt_id);
    const isSuperseded =
      row.admission_origin === "inbound"
        ? options?.forceCancelIfQueued === true
        : options?.forceCancelIfQueued === true ||
          row.state === "superseding" ||
          row.state === "cancelling" ||
          activeBinding === null ||
          activeBinding.generation !== row.claimed_generation ||
          activeBinding.target.environmentId !== row.claimed_target_environment_id ||
          activeBinding.target.threadId !== row.claimed_target_thread_id;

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
      if (ownerRun !== undefined && isObservedRunStatus(ownerRun.status)) {
        const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
        return ackExit._tag === "Success" ? "acknowledged" : "retained";
      }
      if (
        ownerRun !== undefined &&
        (ownerRun.status === "failed" || ownerRun.status === "interrupted") &&
        ownerRun.startedAt !== null
      ) {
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
        if (isObservedRunStatus(rereadRun.status)) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (rereadRun.status === "cancelled") {
          if (allowResetToPending) {
            const resetExit = yield* Effect.exit(resetToPending(row.event_key));
            return resetExit._tag === "Success" ? "reset_pending" : "retained";
          }
          if (options?.skipMarkCancelled === true) return "cancelled";
          const cancelMarkExit = yield* Effect.exit(markCancelled(row.event_key));
          return cancelMarkExit._tag === "Success" ? "cancelled" : "retained";
        }
        return "retained";
      }
      if (run.status === "cancelled") {
        if (isSuperseded && allowResetToPending) {
          const resetExit = yield* Effect.exit(resetToPending(row.event_key));
          return resetExit._tag === "Success" ? "reset_pending" : "retained";
        }
        if (options?.skipMarkCancelled === true) return "cancelled";
        const cancelExit = yield* Effect.exit(markCancelled(row.event_key));
        return cancelExit._tag === "Success" ? "cancelled" : "retained";
      }
      if (run.status === "failed" || run.status === "interrupted") {
        if (run.startedAt !== null) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (isSuperseded && allowResetToPending) {
          const resetExit = yield* Effect.exit(resetToPending(row.event_key));
          return resetExit._tag === "Success" ? "reset_pending" : "retained";
        }
        return "retained";
      }
      return "retained";
    }

    if (message !== undefined) {
      return "retained";
    }

    if (
      (!allowResetToPending && options?.reportUncommitted !== true) ||
      Option.isNone(commandReceipts)
    ) {
      return "retained";
    }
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
      if (!allowResetToPending) return "uncommitted";
      const resetExit = yield* Effect.exit(resetToPending(row.event_key));
      return resetExit._tag === "Success" ? "reset_pending" : "retained";
    }
    return "retained";
  });

  /**
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after a lead rotation or rebind commits.
   * Atomically fences local-origin old-generation wakes (marking remote claims `superseding` without
   * performing network I/O under lock) and auto-unblocks `blocked` rows for the rotated lead.
   */
  const fenceRotationInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadRotationEvent,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const inflightRows = yield* sql<DeliveryRow>`
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state IN ('dispatched', 'superseding')
        AND (claimed_generation IS NULL OR claimed_generation != ${event.nextBinding.generation})
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery rotation fence query failed", {
          lead: event.lead,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<DeliveryRow>)),
      ),
    );

    let needsDrain = false;
    for (const row of inflightRows) {
      if (
        row.claimed_target_environment_id !== null &&
        row.claimed_target_environment_id !== hereId
      ) {
        const retargetExit = yield* Effect.exit(
          markSuperseding(row.event_key, {
            generation: event.nextBinding.generation,
            target: event.nextBinding.target,
          }),
        );
        if (retargetExit._tag === "Success") needsDrain = true;
        continue;
      }
      const outcome = yield* reconcileLocalDispatchedRowLocked(row, event.nextBinding);
      if (outcome === "reset_pending") needsDrain = true;
    }

    // Auto-unblock previously blocked local-origin rows for this lead now that it has a fresh active binding.
    const unblocked = yield* sql<{ readonly event_key: string }>`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state = 'blocked'
      RETURNING event_key
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery auto-unblock on rotation failed", {
          lead: event.lead,
          cause,
        }).pipe(Effect.as([] as ReadonlyArray<{ readonly event_key: string }>)),
      ),
    );
    if (unblocked.length > 0) needsDrain = true;

    // Wake up any pending rows that were deferred while the lead had no active binding.
    const woken = yield* sql<{ readonly event_key: string }>`
      UPDATE shuv_supervisor_deliveries
      SET next_retry_at = NULL, updated_at = ${nowIso}
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state = 'pending'
        AND next_retry_at IS NOT NULL
      RETURNING event_key
    `.pipe(
      Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<{ readonly event_key: string }>)),
    );
    if (woken.length > 0) needsDrain = true;

    if (needsDrain) {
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
    const nextAttempt = row.attempt_count + 1;
    const commandId = wakeCommandId(row.event_key, generation, nextAttempt);
    const messageId = wakeMessageId(row.event_key, generation);

    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'dispatched',
        claimed_generation = ${generation},
        claimed_target_environment_id = ${hereId},
        claimed_target_project_id = ${activeBinding.target.projectId},
        claimed_target_thread_id = ${activeBinding.target.threadId},
        delivery_receipt_id = ${messageId},
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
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
      const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
      if (dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)) {
        yield* markAcknowledged(row.event_key);
      }
      return;
    }

    const err = extractFailureError<Orchestrator.OrchestratorV2Error>(dispatchExit.cause);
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
          generation,
        );
      }
    }
  });

  const peerLimitsForEnvironment = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<
    | { readonly ok: true; readonly limits: PeerMcpClient.PeerCallLimits }
    | { readonly ok: false; readonly reason: string }
  > {
    if (Option.isNone(peerLinks)) {
      return { ok: true, limits: { runtimeMode: "full-access", interactionMode: "default" } };
    }
    if (peerLinks.value.disabled !== undefined) {
      return { ok: false, reason: peerLinks.value.disabled };
    }
    const linkOpt = yield* peerLinks.value.get(environmentId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery failed to read peer link", {
          environmentId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(linkOpt)) {
      return { ok: false, reason: `Peer link to ${environmentId} is missing.` };
    }
    const link = linkOpt.value;
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return { ok: false, reason: `Peer link to ${environmentId} has expired.` };
    }
    if (link.access === "read-only") {
      return { ok: false, reason: `Peer link to ${environmentId} is read-only.` };
    }
    return {
      ok: true,
      limits: { runtimeMode: link.access, interactionMode: "default" },
    };
  });

  const sendRemoteDeliverCall = Effect.fnUntraced(function* (input: {
    readonly payload: SupervisorWakePayload;
    readonly target: LeadTarget;
    readonly generation: PositiveIntValue;
    readonly limits: PeerMcpClient.PeerCallLimits;
  }) {
    if (Option.isNone(peerMcpClient)) {
      return yield* failDelivery(
        "target_unavailable",
        "Remote supervisor wake delivery is unavailable.",
      );
    }
    const encodedWake = yield* encodePayloadObject(input.payload).pipe(
      mapPersistenceError("Failed to encode supervisor wake payload for remote peer."),
    );
    return yield* peerMcpClient.value.call({
      environmentId: input.target.environmentId,
      tool: "t3_lead_wake_deliver",
      arguments: {
        wake: encodedWake,
        target: input.target,
        generation: input.generation,
      },
      limits: input.limits,
      success: LeadWakeDeliverResult,
    });
  });

  const sendRemoteCancelCall = Effect.fnUntraced(function* (input: {
    readonly eventKey: TrimmedString;
    readonly expectedGeneration: PositiveIntValue;
    readonly target: LeadTarget;
    readonly limits: PeerMcpClient.PeerCallLimits;
  }) {
    if (Option.isNone(peerMcpClient)) {
      return yield* failDelivery(
        "target_unavailable",
        "Remote supervisor wake cancellation is unavailable.",
      );
    }
    return yield* peerMcpClient.value.call({
      environmentId: input.target.environmentId,
      tool: "t3_lead_wake_cancel",
      arguments: {
        eventKey: input.eventKey,
        expectedGeneration: input.expectedGeneration,
        target: input.target,
      },
      limits: input.limits,
      success: LeadWakeCancelResult,
    });
  });

  const processPendingRow = Effect.fnUntraced(function* (eventKey: string) {
    yield* deliveryLocks.withLock(
      eventKey,
      Effect.gen(function* () {
        const pre = yield* queryRowByKey(eventKey);
        if (pre === null || pre.admission_origin !== "local" || pre.state !== "pending") return;

        const remoteDispatchPlan = yield* leadSupervision.withLock(
          Effect.gen(function* () {
            const row = yield* queryRowByKey(eventKey);
            if (row === null || row.admission_origin !== "local" || row.state !== "pending") {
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

            if (Option.isNone(peerMcpClient)) {
              yield* markBlocked(eventKey, "Remote supervisor wake delivery is unavailable.");
              return null;
            }

            const linkCheck = yield* peerLimitsForEnvironment(activeBinding.target.environmentId);
            if (!linkCheck.ok) {
              yield* recordRetryBackoff(
                eventKey,
                row.attempt_count + 1,
                linkCheck.reason,
                activeBinding.generation,
              );
              return null;
            }

            // Atomically claim the remote dispatch BEFORE releasing leadSupervision lock and doing network I/O.
            const nextAttempt = row.attempt_count + 1;
            const nowIso = IsoDateTime.make(DateTime.formatIso(now));
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET state = 'dispatched',
                claimed_generation = ${activeBinding.generation},
                claimed_target_environment_id = ${activeBinding.target.environmentId},
                claimed_target_project_id = ${activeBinding.target.projectId},
                claimed_target_thread_id = ${activeBinding.target.threadId},
                delivery_receipt_id = NULL,
                pending_retarget_json = NULL,
                cancel_requested_at = NULL,
                attempt_count = ${nextAttempt},
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey} AND state = 'pending'
            `.pipe(mapPersistenceError("Failed to claim remote supervisor delivery."));

            return {
              payload,
              target: activeBinding.target,
              generation: activeBinding.generation,
              attemptCount: nextAttempt,
              limits: linkCheck.limits,
            };
          }),
        );

        if (remoteDispatchPlan === null) return;

        // Perform remote MCP call OUTSIDE LeadSupervision.withLock (while holding per-event delivery lock).
        const sendExit = yield* Effect.exit(sendRemoteDeliverCall(remoteDispatchPlan));
        if (sendExit._tag === "Success") {
          const result = sendExit.value;
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          switch (result.status) {
            case "observed": {
              yield* markAcknowledged(eventKey, result.deliveryReceiptId);
              return;
            }
            case "queued": {
              const pollAt = yield* nextPollIso();
              // Preserve any concurrent rotation ('superseding') or cancellation ('cancelling') that arrived mid-flight.
              yield* sql`
                UPDATE shuv_supervisor_deliveries
                SET delivery_receipt_id = COALESCE(${result.deliveryReceiptId}, delivery_receipt_id),
                  last_error = NULL,
                  next_retry_at = CASE WHEN state = 'dispatched' THEN ${pollAt} ELSE NULL END,
                  updated_at = ${nowIso}
                WHERE event_key = ${eventKey}
                  AND admission_origin = 'local'
                  AND state IN ('dispatched', 'superseding', 'cancelling')
                  AND claimed_generation = ${remoteDispatchPlan.generation}
              `.pipe(mapPersistenceError("Failed to record confirmed remote wake receipt."));
              const latest = yield* queryRowByKey(eventKey);
              if (
                latest !== null &&
                (latest.state === "superseding" || latest.state === "cancelling")
              ) {
                yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
              }
              return;
            }
            case "cancelled": {
              yield* markCancelled(eventKey);
              return;
            }
            case "blocked": {
              yield* markBlocked(
                eventKey,
                result.detail ?? "Remote supervisor target blocked delivery.",
              );
              return;
            }
            case "superseded": {
              yield* recordRemoteClaimBackoff(
                eventKey,
                remoteDispatchPlan.attemptCount,
                result.detail ?? "Remote supervisor wake was superseded by a newer generation.",
                remoteDispatchPlan.generation,
              );
              return;
            }
          }
        }

        const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
          sendExit.cause,
        );
        if (isPositivelyPreSendPeerError(err)) {
          const current = yield* queryRowByKey(eventKey);
          if (current === null) return;
          if (current.state === "cancelling") {
            yield* markCancelled(eventKey);
            return;
          }
          if (current.state === "superseding") {
            yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
            yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
            return;
          }
          if (
            current.state === "dispatched" &&
            current.claimed_generation === remoteDispatchPlan.generation
          ) {
            yield* recordRetryBackoff(
              eventKey,
              remoteDispatchPlan.attemptCount,
              (err as OrchestratorMcpFailure).message,
              remoteDispatchPlan.generation,
            );
          }
          return;
        }

        if (
          err !== undefined &&
          err._tag !== "SupervisorDeliveryError" &&
          isTerminalRemoteRefusal(err)
        ) {
          yield* markBlocked(eventKey, err.message);
          return;
        }

        // Unknown / ambiguous post-send outcome (replyLost, gateway(toolRequestSent), decode error,
        // orchestration_error, defect): NEVER reset to pending; preserve the claimed state and probe.
        yield* recordRemoteClaimBackoff(
          eventKey,
          remoteDispatchPlan.attemptCount,
          err?.message ?? "Remote supervisor wake delivery outcome unknown.",
          remoteDispatchPlan.generation,
        );
      }),
    );
  });

  const reconcileRemoteClaimLocked = Effect.fnUntraced(function* (eventKey: string) {
    const initial = yield* queryRowByKey(eventKey);
    if (
      initial === null ||
      initial.admission_origin !== "local" ||
      (initial.state !== "dispatched" &&
        initial.state !== "superseding" &&
        initial.state !== "cancelling")
    ) {
      return;
    }
    if (
      initial.claimed_target_environment_id === null ||
      initial.claimed_target_environment_id === hereId ||
      initial.claimed_target_thread_id === null ||
      initial.claimed_generation === null
    ) {
      return;
    }

    const now = yield* DateTime.now;
    if (initial.next_retry_at !== null) {
      const retryAt = DateTime.makeUnsafe(initial.next_retry_at);
      if (DateTime.isLessThan(now, retryAt)) return;
    }

    if (Option.isNone(peerMcpClient)) {
      return;
    }

    const recipient: LeadRef = {
      homeEnvironmentId: EnvironmentId.make(initial.recipient_home_environment_id),
      leadId: LeadId.make(initial.recipient_lead_id),
    };
    const activeBindingOpt = yield* leadSupervision.getActiveBinding(recipient).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery binding lookup failed; retaining remote claim", {
          eventKey,
          recipient,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(activeBindingOpt)) return;
    const activeBinding = activeBindingOpt.value;

    let current = initial;
    // Detect rotation if row was still 'dispatched' (e.g. crash between rotation and fence) or refresh retarget.
    if (
      current.state === "dispatched" &&
      activeBinding !== null &&
      (activeBinding.generation !== current.claimed_generation ||
        activeBinding.target.environmentId !== current.claimed_target_environment_id ||
        activeBinding.target.threadId !== current.claimed_target_thread_id)
    ) {
      yield* markSuperseding(eventKey, {
        generation: activeBinding.generation,
        target: activeBinding.target,
      });
      const reloaded = yield* queryRowByKey(eventKey);
      if (reloaded === null) return;
      current = reloaded;
    } else if (
      current.state === "superseding" &&
      activeBinding !== null &&
      current.pending_retarget_json !== null
    ) {
      const decodedRetarget = yield* decodePendingRetargetJson(current.pending_retarget_json).pipe(
        Effect.option,
      );
      if (
        Option.isSome(decodedRetarget) &&
        activeBinding.generation > decodedRetarget.value.generation
      ) {
        yield* markSuperseding(eventKey, {
          generation: activeBinding.generation,
          target: activeBinding.target,
        });
        const reloaded = yield* queryRowByKey(eventKey);
        if (reloaded === null) return;
        current = reloaded;
      }
    }

    const claimedEnvId = EnvironmentId.make(current.claimed_target_environment_id!);
    const claimedProjectId = ProjectId.make(
      current.claimed_target_project_id ?? activeBinding?.target.projectId ?? "unknown",
    );
    const claimedThreadId = ThreadId.make(current.claimed_target_thread_id!);
    const claimedGen = PositiveInt.make(current.claimed_generation!);
    const claimedTarget: LeadTarget = {
      environmentId: claimedEnvId,
      projectId: claimedProjectId,
      threadId: claimedThreadId,
    };

    const linkCheck = yield* peerLimitsForEnvironment(claimedEnvId);
    if (!linkCheck.ok) {
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);
      yield* recordRemoteClaimBackoff(eventKey, nextAttempt, linkCheck.reason, claimedGen);
      return;
    }

    if (current.state === "cancelling") {
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);
      const cancelExit = yield* Effect.exit(
        sendRemoteCancelCall({
          eventKey: TrimmedNonEmptyString.make(eventKey),
          expectedGeneration: claimedGen,
          target: claimedTarget,
          limits: linkCheck.limits,
        }),
      );
      if (cancelExit._tag === "Success") {
        const res = cancelExit.value;
        if (res.status === "cancelled" || res.status === "not_found") {
          yield* markCancelled(eventKey);
          return;
        }
        if (res.status === "observed") {
          yield* markAcknowledged(eventKey);
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          res.detail ?? `Remote cancellation returned ${res.status}.`,
          claimedGen,
        );
        return;
      }
      const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
        cancelExit.cause,
      );
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        err?.message ?? "Remote wake cancellation failed.",
        claimedGen,
      );
      return;
    }

    if (current.state === "superseding") {
      if (current.pending_retarget_json === null) return;
      const retarget = yield* decodePendingRetargetJson(current.pending_retarget_json).pipe(
        mapPersistenceError("Stored pending_retarget_json could not be decoded."),
      );
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);

      // Cross-environment rotation (remote A -> local OR remote A -> remote B):
      // MUST confirm remote cancellation on old host BEFORE resetting to pending for the new target!
      if (retarget.target.environmentId !== claimedEnvId) {
        const cancelExit = yield* Effect.exit(
          sendRemoteCancelCall({
            eventKey: TrimmedNonEmptyString.make(eventKey),
            expectedGeneration: claimedGen,
            target: claimedTarget,
            limits: linkCheck.limits,
          }),
        );
        if (cancelExit._tag === "Success") {
          const res = cancelExit.value;
          if (res.status === "observed") {
            yield* markAcknowledged(eventKey);
            return;
          }
          if (res.status === "cancelled" || res.status === "not_found") {
            yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
            return;
          }
          yield* recordRemoteClaimBackoff(
            eventKey,
            nextAttempt,
            res.detail ?? `Remote cancellation returned ${res.status}; keeping old claim.`,
            claimedGen,
          );
          return;
        }
        const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
          cancelExit.cause,
        );
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          err?.message ?? "Remote cancellation before cross-environment transfer failed.",
          claimedGen,
        );
        return;
      }

      // Same-peer rotation: call t3_lead_wake_deliver with higher generation on the same remote peer.
      // Advance claimed_generation ONLY when the peer authoritatively confirms replacement admission!
      const payload = yield* decodePayloadJson(current.payload_json).pipe(
        mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
      );
      const deliverExit = yield* Effect.exit(
        sendRemoteDeliverCall({
          payload,
          target: retarget.target,
          generation: retarget.generation,
          limits: linkCheck.limits,
        }),
      );
      if (deliverExit._tag === "Success") {
        const res = deliverExit.value;
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        if (res.status === "observed") {
          if (res.claimedGeneration === retarget.generation) {
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET state = 'acknowledged',
                claimed_generation = ${retarget.generation},
                claimed_target_environment_id = ${retarget.target.environmentId},
                claimed_target_project_id = ${retarget.target.projectId},
                claimed_target_thread_id = ${retarget.target.threadId},
                delivery_receipt_id = COALESCE(${res.deliveryReceiptId}, delivery_receipt_id),
                pending_retarget_json = NULL,
                cancel_requested_at = NULL,
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey} AND state = 'superseding'
            `.pipe(mapPersistenceError("Failed to acknowledge superseded remote delivery."));
          } else {
            yield* markAcknowledged(eventKey, res.deliveryReceiptId);
          }
          return;
        }
        if (res.status === "queued") {
          if (res.claimedGeneration === retarget.generation) {
            // Confirmed replacement admission on the remote host!
            const pollAt = yield* nextPollIso();
            yield* sql`
              UPDATE shuv_supervisor_deliveries
              SET state = 'dispatched',
                claimed_generation = ${retarget.generation},
                claimed_target_environment_id = ${retarget.target.environmentId},
                claimed_target_project_id = ${retarget.target.projectId},
                claimed_target_thread_id = ${retarget.target.threadId},
                delivery_receipt_id = ${res.deliveryReceiptId},
                pending_retarget_json = NULL,
                cancel_requested_at = NULL,
                next_retry_at = ${pollAt},
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey} AND state = 'superseding'
            `.pipe(mapPersistenceError("Failed to advance claimed generation after replacement."));
            return;
          }
          // Retained old-target reply: NEVER advance claimed_generation!
          yield* recordRemoteClaimBackoff(
            eventKey,
            nextAttempt,
            res.detail ??
              "Remote peer retained prior generation; not advancing claimed_generation.",
            claimedGen,
          );
          return;
        }
        if (res.status === "cancelled") {
          yield* markCancelled(eventKey);
          return;
        }
        if (res.status === "blocked") {
          yield* markBlocked(eventKey, res.detail ?? "Remote replacement target blocked delivery.");
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          res.detail ?? `Remote superseding returned ${res.status}.`,
          claimedGen,
        );
        return;
      }
      const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
        deliverExit.cause,
      );
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        err?.message ?? "Remote same-peer superseding failed.",
        claimedGen,
      );
      return;
    }

    // State === "dispatched": probe the original (claimedTarget, claimedGen) until reconciled.
    const isUncertain = current.delivery_receipt_id === null;
    const probeAttempt = isUncertain
      ? yield* incrementAttemptPersisted(eventKey)
      : current.attempt_count;
    const payload = yield* decodePayloadJson(current.payload_json).pipe(
      mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
    );
    const probeExit = yield* Effect.exit(
      sendRemoteDeliverCall({
        payload,
        target: claimedTarget,
        generation: claimedGen,
        limits: linkCheck.limits,
      }),
    );
    if (probeExit._tag === "Success") {
      const res = probeExit.value;
      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      if (res.status === "observed") {
        yield* markAcknowledged(eventKey, res.deliveryReceiptId);
        return;
      }
      if (res.status === "queued") {
        const pollAt = yield* nextPollIso();
        yield* sql`
          UPDATE shuv_supervisor_deliveries
          SET delivery_receipt_id = COALESCE(${res.deliveryReceiptId}, delivery_receipt_id),
            last_error = NULL,
            next_retry_at = CASE WHEN state = 'dispatched' THEN ${pollAt} ELSE NULL END,
            updated_at = ${nowIso}
          WHERE event_key = ${eventKey}
            AND admission_origin = 'local'
            AND state IN ('dispatched', 'superseding', 'cancelling')
            AND claimed_generation = ${claimedGen}
        `.pipe(mapPersistenceError("Failed to update probed remote delivery receipt."));
        return;
      }
      if (res.status === "cancelled") {
        yield* markCancelled(eventKey);
        return;
      }
      if (res.status === "blocked") {
        yield* markBlocked(eventKey, res.detail ?? "Remote supervisor target blocked delivery.");
        return;
      }
      const nextAttempt = isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey);
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        res.detail ?? `Remote wake probe returned ${res.status}.`,
        claimedGen,
      );
      return;
    }

    const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
      probeExit.cause,
    );
    const nextAttempt = isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey);
    yield* recordRemoteClaimBackoff(
      eventKey,
      nextAttempt,
      err?.message ?? "Remote wake reconciliation probe failed.",
      claimedGen,
    );
  });

  const reconcileAllDispatched = Effect.fnUntraced(function* () {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const inflightRows = yield* sql<DeliveryRow>`
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local'
        AND state IN ('dispatched', 'superseding', 'cancelling')
        AND (next_retry_at IS NULL OR next_retry_at <= ${nowIso})
      ORDER BY created_at
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan dispatched deliveries."));

    for (const row of inflightRows) {
      yield* deliveryLocks
        .withLock(
          row.event_key,
          Effect.gen(function* () {
            const pre = yield* queryRowByKey(row.event_key);
            if (
              pre === null ||
              pre.admission_origin !== "local" ||
              (pre.state !== "dispatched" &&
                pre.state !== "superseding" &&
                pre.state !== "cancelling")
            ) {
              return;
            }
            if (
              pre.claimed_target_environment_id !== null &&
              pre.claimed_target_environment_id !== hereId
            ) {
              yield* reconcileRemoteClaimLocked(row.event_key);
              return;
            }
            yield* leadSupervision.withLock(
              Effect.gen(function* () {
                const current = yield* queryRowByKey(row.event_key);
                if (
                  current === null ||
                  current.admission_origin !== "local" ||
                  (current.state !== "dispatched" &&
                    current.state !== "superseding" &&
                    current.state !== "cancelling")
                ) {
                  return null;
                }
                if (
                  current.claimed_target_environment_id !== null &&
                  current.claimed_target_environment_id !== hereId
                ) {
                  return null;
                }
                if (current.state === "cancelling") {
                  yield* reconcileLocalDispatchedRowLocked(current, null, {
                    forceCancelIfQueued: true,
                    allowResetToPending: false,
                  });
                  return null;
                }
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
            );
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("supervisor delivery reconcile failed for single wake", {
              eventKey: row.event_key,
              cause,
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
        WHERE admission_origin = 'local'
          AND state = 'pending'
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
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                claimed_generation, claimed_target_environment_id,
                claimed_target_project_id, claimed_target_thread_id,
                delivery_receipt_id, pending_retarget_json, cancel_requested_at,
                attempt_count, next_retry_at, last_error,
                created_at, updated_at
              ) VALUES (
                ${input.eventKey}, 'local', NULL,
                ${input.recipient.homeEnvironmentId}, ${input.recipient.leadId},
                ${input.source.environmentId}, ${input.source.threadId}, ${input.kind},
                ${fingerprint}, ${payloadJson}, 'pending',
                NULL, NULL,
                NULL, NULL,
                NULL, NULL, NULL,
                0, NULL, NULL,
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

  const validateInboundTargetThread = Effect.fnUntraced(function* (target: LeadTarget) {
    const thread = yield* projections
      .findThread(target.threadId)
      .pipe(mapPersistenceError("Failed to read inbound wake target thread."));
    if (
      thread === null ||
      isThreadInactive(thread) ||
      isProviderNativeSubagentThread(thread) ||
      thread.projectId !== target.projectId
    ) {
      return yield* failDelivery(
        "target_unavailable",
        "Inbound supervisor wake target thread is unavailable, inactive, or mismatched with projectId.",
      );
    }
    return thread;
  });

  const dispatchInboundAttempt = Effect.fnUntraced(function* (input: {
    readonly rowKey: TrimmedString;
    readonly peerSessionId: string;
    readonly wake: SupervisorWakePayload;
    readonly fingerprint: TrimmedString;
    readonly payloadJson: string;
    readonly target: LeadTarget;
    readonly generation: PositiveIntValue;
    readonly existingAttemptCount: number;
    readonly insertNew: boolean;
  }): Effect.fn.Return<LeadWakeDeliverResult, SupervisorDeliveryError> {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const nextAttempt = input.existingAttemptCount + 1;
    const commandId = wakeCommandId(input.rowKey, input.generation, nextAttempt);
    const messageId = wakeMessageId(input.rowKey, input.generation);

    if (input.insertNew) {
      yield* sql`
        INSERT INTO shuv_supervisor_deliveries (
          event_key, admission_origin, inbound_peer_session_id,
          recipient_home_environment_id, recipient_lead_id,
          source_environment_id, source_thread_id, event_kind,
          payload_fingerprint, payload_json, state,
          claimed_generation, claimed_target_environment_id,
          claimed_target_project_id, claimed_target_thread_id,
          delivery_receipt_id, pending_retarget_json, cancel_requested_at,
          attempt_count, next_retry_at, last_error,
          created_at, updated_at
        ) VALUES (
          ${input.rowKey}, 'inbound', ${input.peerSessionId},
          ${input.wake.recipient.homeEnvironmentId}, ${input.wake.recipient.leadId},
          ${input.wake.source.environmentId}, ${input.wake.source.threadId}, ${input.wake.kind},
          ${input.fingerprint}, ${input.payloadJson}, 'dispatched',
          ${input.generation}, ${hereId},
          ${input.target.projectId}, ${input.target.threadId},
          ${messageId}, NULL, NULL,
          ${nextAttempt}, NULL, NULL,
          ${nowIso}, ${nowIso}
        )
      `.pipe(mapPersistenceError("Failed to persist inbound supervisor delivery claim."));
    } else {
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET state = 'dispatched',
          claimed_generation = ${input.generation},
          claimed_target_environment_id = ${hereId},
          claimed_target_project_id = ${input.target.projectId},
          claimed_target_thread_id = ${input.target.threadId},
          delivery_receipt_id = ${messageId},
          pending_retarget_json = NULL,
          cancel_requested_at = NULL,
          attempt_count = ${nextAttempt},
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ${nowIso}
        WHERE event_key = ${input.rowKey} AND admission_origin = 'inbound'
      `.pipe(mapPersistenceError("Failed to advance inbound supervisor delivery claim."));
    }

    const dispatchExit = yield* Effect.exit(
      engine.dispatch({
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
      }),
    );

    if (dispatchExit._tag === "Success") {
      const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
      if (dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)) {
        yield* markAcknowledged(input.rowKey);
        return {
          status: "observed",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
        };
      }
      return {
        status: "queued",
        deliveryReceiptId: messageId,
        claimedGeneration: input.generation,
      };
    }

    const err = extractFailureError<Orchestrator.OrchestratorV2Error>(dispatchExit.cause);
    if (err !== undefined && isTerminalLocalDispatchError(err)) {
      yield* markBlocked(input.rowKey, err.message);
      if (isModeEscalationLocalDispatchError(err)) {
        return yield* failDelivery("capability_denied", err.message, err);
      }
      return {
        status: "blocked",
        deliveryReceiptId: messageId,
        claimedGeneration: input.generation,
        detail: truncateError(err.message),
      };
    }

    // NEVER delete the inbound row on transient or rejected-receipt failure!
    // Reconcile against projection & command receipts while preserving monotonic attempt_count.
    const latest = yield* queryRowByKey(input.rowKey);
    if (latest !== null) {
      const reconciled = yield* reconcileLocalDispatchedRowLocked(latest, null, {
        forceCancelIfQueued: false,
        allowResetToPending: false,
        skipMarkCancelled: false,
        reportUncommitted: true,
      });
      if (reconciled === "acknowledged") {
        return {
          status: "observed",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
        };
      }
      if (reconciled === "uncommitted") {
        yield* resetInboundToPending(
          input.rowKey,
          err?.message ?? "Inbound supervisor wake dispatch failed before commit.",
        );
      }
    }

    return yield* failDelivery(
      "persistence_error",
      err?.message ?? "Inbound supervisor wake dispatch failed.",
      err,
    );
  });

  const receiveInboundWake: SupervisorDelivery["Service"]["receiveInboundWake"] = Effect.fn(
    "SupervisorDelivery.receiveInboundWake",
  )(function* (input) {
    if (input.target.environmentId !== hereId) {
      return yield* failDelivery(
        "request_conflict",
        "Inbound supervisor wake target environment does not match this host.",
      );
    }
    if (!validateCanonicalSupervisorWakeEventKey(input.wake)) {
      return yield* failDelivery(
        "request_conflict",
        "Supervisor wake eventKey does not match canonical payload identity.",
      );
    }

    const rowKey = inboundSupervisorWakeRowKey(input.peerSessionId, input.wake.eventKey);
    const fingerprint = canonicalWakePayloadFingerprint(input.wake);
    const payloadJson = yield* encodePayloadJson(input.wake).pipe(
      mapPersistenceError("Failed to encode inbound supervisor wake payload."),
    );

    return yield* deliveryLocks.withLock(
      rowKey,
      Effect.gen(function* () {
        const existing = yield* queryRowByKey(rowKey);

        if (existing === null) {
          yield* validateInboundTargetThread(input.target);
          return yield* dispatchInboundAttempt({
            rowKey,
            peerSessionId: input.peerSessionId,
            wake: input.wake,
            fingerprint,
            payloadJson,
            target: input.target,
            generation: input.generation,
            existingAttemptCount: 0,
            insertNew: true,
          });
        }

        if (
          existing.admission_origin !== "inbound" ||
          existing.inbound_peer_session_id !== input.peerSessionId
        ) {
          return yield* failDelivery(
            "capability_denied",
            "Inbound supervisor wake row belongs to a different peer principal.",
          );
        }
        if (existing.payload_fingerprint !== fingerprint) {
          return yield* failDelivery(
            "request_conflict",
            "Inbound supervisor wake eventKey was already admitted with different payload bytes.",
          );
        }

        const existingReceipt =
          existing.delivery_receipt_id === null
            ? null
            : TrimmedNonEmptyString.make(existing.delivery_receipt_id);
        const existingGen =
          existing.claimed_generation === null
            ? null
            : PositiveInt.make(existing.claimed_generation);

        // Terminal states: NEVER resurrect acknowledged or cancelled rows!
        if (existing.state === "acknowledged") {
          return {
            status: "observed",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }
        if (existing.state === "cancelled") {
          return {
            status: "cancelled",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }
        if (existing.state === "blocked") {
          if (
            existingGen === null ||
            input.generation <= existingGen ||
            existing.claimed_target_thread_id === input.target.threadId
          ) {
            return {
              status: "blocked",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
              ...(existing.last_error === null
                ? {}
                : { detail: TrimmedNonEmptyString.make(existing.last_error) }),
            } satisfies LeadWakeDeliverResult;
          }
          // Fresh higher-generation rotation onto a different active target thread after old target blocked.
          yield* validateInboundTargetThread(input.target);
          return yield* dispatchInboundAttempt({
            rowKey,
            peerSessionId: input.peerSessionId,
            wake: input.wake,
            fingerprint,
            payloadJson,
            target: input.target,
            generation: input.generation,
            existingAttemptCount: existing.attempt_count,
            insertNew: false,
          });
        }
        if (existing.state === "cancelling") {
          if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
            yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
          }
          const cancelOutcome = yield* reconcileLocalDispatchedRowLocked(existing, null, {
            forceCancelIfQueued: true,
            allowResetToPending: false,
            skipMarkCancelled: false,
            reportUncommitted: true,
          });
          if (cancelOutcome === "acknowledged") {
            return {
              status: "observed",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
            } satisfies LeadWakeDeliverResult;
          }
          if (cancelOutcome === "cancelled" || cancelOutcome === "uncommitted") {
            yield* markCancelled(rowKey);
            return {
              status: "cancelled",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
            } satisfies LeadWakeDeliverResult;
          }
          return {
            status: "queued",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }

        // Stale generation check.
        if (existingGen !== null && input.generation < existingGen) {
          return {
            status: "superseded",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }

        // Helper for executing superseding (cancel old target without writing terminal 'cancelled', then commit replacement).
        const runInboundSuperseding = Effect.fnUntraced(function* (
          row: DeliveryRow,
          retarget: PendingRetarget,
        ): Effect.fn.Return<LeadWakeDeliverResult, SupervisorDeliveryError> {
          if (row.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
            yield* input.authorizeTarget(ThreadId.make(row.claimed_target_thread_id));
          }
          const oldReceipt =
            row.delivery_receipt_id === null
              ? null
              : TrimmedNonEmptyString.make(row.delivery_receipt_id);
          const oldGen =
            row.claimed_generation === null ? null : PositiveInt.make(row.claimed_generation);

          const outcome = yield* reconcileLocalDispatchedRowLocked(row, null, {
            forceCancelIfQueued: true,
            allowResetToPending: false,
            skipMarkCancelled: true,
            reportUncommitted: true,
          });
          if (outcome === "acknowledged") {
            return {
              status: "observed",
              deliveryReceiptId: oldReceipt,
              claimedGeneration: oldGen,
            };
          }
          if (outcome === "retained") {
            // Old target could not be cancelled (still queued / promoted / read failed):
            // remain in 'superseding' with old claimed_generation so caller NEVER advances claimed_generation!
            return {
              status: "queued",
              deliveryReceiptId: oldReceipt,
              claimedGeneration: oldGen,
            };
          }
          // Old target is provably cancelled or uncommitted -> validate & commit replacement!
          yield* validateInboundTargetThread(retarget.target);
          return yield* dispatchInboundAttempt({
            rowKey,
            peerSessionId: input.peerSessionId,
            wake: input.wake,
            fingerprint,
            payloadJson,
            target: retarget.target,
            generation: retarget.generation,
            existingAttemptCount: row.attempt_count,
            insertNew: false,
          });
        });

        // Case 1: Resuming interrupted superseding replacement (crash between cancel and replacement!).
        if (existing.state === "superseding") {
          if (existing.pending_retarget_json === null) {
            return yield* failDelivery(
              "persistence_error",
              "Inbound superseding row is missing pending_retarget_json.",
            );
          }
          let retarget = yield* decodePendingRetargetJson(existing.pending_retarget_json).pipe(
            mapPersistenceError("Failed to decode inbound pending_retarget_json."),
          );
          if (input.generation < retarget.generation) {
            return {
              status: "superseded",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: retarget.generation,
            } satisfies LeadWakeDeliverResult;
          }
          if (
            input.generation === retarget.generation &&
            input.target.threadId !== retarget.target.threadId
          ) {
            return yield* failDelivery(
              "request_conflict",
              "Conflicting target thread for same superseding generation.",
            );
          }
          let activeRow = existing;
          if (input.generation > retarget.generation) {
            retarget = { generation: input.generation, target: input.target };
            yield* markSuperseding(rowKey, retarget);
            const reloaded = yield* queryRowByKey(rowKey);
            if (reloaded !== null) activeRow = reloaded;
          }
          return yield* runInboundSuperseding(activeRow, retarget);
        }

        // Case 2: Pending inbound row (previous dispatch failed before commit; attempt_count preserved!).
        if (existing.state === "pending") {
          yield* validateInboundTargetThread(input.target);
          return yield* dispatchInboundAttempt({
            rowKey,
            peerSessionId: input.peerSessionId,
            wake: input.wake,
            fingerprint,
            payloadJson,
            target: input.target,
            generation: input.generation,
            existingAttemptCount: existing.attempt_count,
            insertNew: false,
          });
        }

        // Case 3: Dispatched inbound row with SAME generation (idempotent replay / probe).
        if (existingGen === input.generation) {
          if (
            existing.claimed_target_thread_id !== input.target.threadId ||
            (existing.claimed_target_project_id !== null &&
              existing.claimed_target_project_id !== input.target.projectId)
          ) {
            return yield* failDelivery(
              "request_conflict",
              "Inbound supervisor wake generation was already claimed for a different target.",
            );
          }
          const outcome = yield* reconcileLocalDispatchedRowLocked(existing, null, {
            forceCancelIfQueued: false,
            allowResetToPending: false,
            skipMarkCancelled: false,
            reportUncommitted: true,
          });
          if (outcome === "acknowledged") {
            return {
              status: "observed",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
            } satisfies LeadWakeDeliverResult;
          }
          if (outcome === "cancelled") {
            return {
              status: "cancelled",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
            } satisfies LeadWakeDeliverResult;
          }
          if (outcome === "uncommitted") {
            yield* validateInboundTargetThread(input.target);
            return yield* dispatchInboundAttempt({
              rowKey,
              peerSessionId: input.peerSessionId,
              wake: input.wake,
              fingerprint,
              payloadJson,
              target: input.target,
              generation: input.generation,
              existingAttemptCount: existing.attempt_count,
              insertNew: false,
            });
          }
          return {
            status: "queued",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }

        // Case 4: Dispatched inbound row with HIGHER generation (same-peer rotation superseding).
        // Verify new target and re-authorize old target, then persist 'superseding' BEFORE cancelling old run!
        yield* validateInboundTargetThread(input.target);
        if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
          yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
        }
        const retarget: PendingRetarget = {
          generation: input.generation,
          target: input.target,
        };
        yield* markSuperseding(rowKey, retarget);
        const updatedRow = (yield* queryRowByKey(rowKey)) ?? existing;
        return yield* runInboundSuperseding(updatedRow, retarget);
      }),
    );
  });

  const cancelInboundWake: SupervisorDelivery["Service"]["cancelInboundWake"] = Effect.fn(
    "SupervisorDelivery.cancelInboundWake",
  )(function* (input) {
    if (input.target.environmentId !== hereId) {
      return yield* failDelivery(
        "request_conflict",
        "Inbound supervisor wake cancellation target environment does not match this host.",
      );
    }

    const rowKey = inboundSupervisorWakeRowKey(input.peerSessionId, input.eventKey);
    return yield* deliveryLocks.withLock(
      rowKey,
      Effect.gen(function* () {
        const existing = yield* queryRowByKey(rowKey);
        if (existing === null) {
          return { status: "not_found", claimedGeneration: null } satisfies LeadWakeCancelResult;
        }
        if (
          existing.admission_origin !== "inbound" ||
          existing.inbound_peer_session_id !== input.peerSessionId
        ) {
          return yield* failDelivery(
            "capability_denied",
            "Inbound supervisor wake row belongs to a different peer principal.",
          );
        }

        const existingGen =
          existing.claimed_generation === null
            ? null
            : PositiveInt.make(existing.claimed_generation);
        if (existingGen !== null && existingGen > input.expectedGeneration) {
          return {
            status: "superseded",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }

        if (existing.state === "acknowledged") {
          return {
            status: "observed",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }
        if (existing.state === "cancelled") {
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }
        if (existing.state === "pending" || existing.state === "blocked") {
          yield* markCancelled(rowKey);
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }

        // Re-authorize existing claimed target before attempting cancellation.
        if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
          yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
        }

        // Persist explicit cancellation intent BEFORE cancelling the queued run.
        yield* markCancelling(rowKey);
        const current = (yield* queryRowByKey(rowKey)) ?? existing;
        const outcome = yield* reconcileLocalDispatchedRowLocked(current, null, {
          forceCancelIfQueued: true,
          allowResetToPending: false,
          skipMarkCancelled: false,
          reportUncommitted: true,
        });
        if (outcome === "acknowledged") {
          return {
            status: "observed",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }
        if (outcome === "cancelled" || outcome === "uncommitted") {
          yield* markCancelled(rowKey);
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }
        return {
          status: "retained",
          claimedGeneration: existingGen,
        } satisfies LeadWakeCancelResult;
      }),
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
        const pre = yield* queryRowByKey(eventKey);
        if (
          pre === null ||
          pre.admission_origin !== "local" ||
          (pre.state !== "pending" &&
            pre.state !== "dispatched" &&
            pre.state !== "superseding" &&
            pre.state !== "cancelling")
        ) {
          continue;
        }
        yield* deliveryLocks.withLock(
          eventKey,
          Effect.gen(function* () {
            const needsRemoteCancel = yield* leadSupervision.withLock(
              Effect.gen(function* () {
                const row = yield* queryRowByKey(eventKey);
                if (
                  row === null ||
                  row.admission_origin !== "local" ||
                  (row.state !== "pending" &&
                    row.state !== "dispatched" &&
                    row.state !== "superseding" &&
                    row.state !== "cancelling")
                ) {
                  return false;
                }
                if (row.state === "pending") {
                  yield* markCancelled(eventKey);
                  return false;
                }
                if (
                  row.claimed_target_environment_id !== null &&
                  row.claimed_target_environment_id !== hereId
                ) {
                  yield* markCancelling(eventKey);
                  return true;
                }
                const outcome = yield* reconcileLocalDispatchedRowLocked(row, null, {
                  forceCancelIfQueued: true,
                  allowResetToPending: false,
                  skipMarkCancelled: false,
                  reportUncommitted: true,
                });
                if (outcome === "cancelled" || outcome === "uncommitted") {
                  yield* markCancelled(eventKey);
                } else if (outcome === "retained") {
                  yield* markCancelling(eventKey);
                }
                return false;
              }),
            );
            if (needsRemoteCancel) {
              yield* reconcileRemoteClaimLocked(eventKey);
            }
          }),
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

  const enqueueIgnoringConflict = Effect.fnUntraced(function* (input: EnqueueSupervisorWakeInput) {
    yield* enqueueWake(input).pipe(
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

  const canonicalRootRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<
    { readonly id: RunId; readonly run: OrchestrationV2Run },
    SupervisorDeliveryError
  > {
    let cursor: OrchestrationV2Run = run;
    const seen = new Set<RunId>([run.id]);
    while (true) {
      const prevId: RunId | undefined =
        cursor.restartContinuationOfRunId ??
        cursor.usageLimitContinuationOfRunId ??
        cursor.manualContinuationOfRunId;
      if (prevId === undefined || seen.has(prevId)) return { id: cursor.id, run: cursor };
      seen.add(prevId);
      const loaded: { readonly runs: ReadonlyArray<OrchestrationV2Run> } = yield* projections
        .getThreadRecords(threadId, ["runs"], { runIds: [prevId] })
        .pipe(mapPersistenceError("Failed to read continuation parent run."));
      const next: OrchestrationV2Run | undefined = loaded.runs[0];
      if (next === undefined) return { id: prevId, run: cursor };
      cursor = next;
    }
  });

  const isSupervisorWakeRun = Effect.fnUntraced(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ): Effect.fn.Return<boolean, SupervisorDeliveryError> {
    if (isSupervisorWakeMessageId(run.userMessageId)) return true;
    const root = yield* canonicalRootRun(threadId, run);
    return isSupervisorWakeMessageId(root.run.userMessageId);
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
      .pipe(mapPersistenceError("Failed to read child runs for question wake."));
    const askingRun =
      runs[0] ??
      (runId === undefined
        ? undefined
        : (yield* projections
            .getThreadRecords(child.id, ["runs"], { latestRunLimit: 1 })
            .pipe(mapPersistenceError("Failed to read latest child run for question wake.")))
            .runs[0]);
    // Reciprocal wake-loop guard: do not enqueue a wake for a run whose trigger was itself a supervisor wake.
    if (askingRun !== undefined && (yield* isSupervisorWakeRun(child.id, askingRun))) {
      return;
    }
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
      buildQuestionWake({
        recipient: supervisorLead,
        source: { environmentId: hereId, threadId: child.id },
        request,
        runId: effectiveRunId,
        taskId,
        taskLabel,
      }),
    );
  });

  const isRunOwnedByDelegatedTask = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    rootRunId: RunId,
  ): Effect.fn.Return<boolean, SupervisorDeliveryError> {
    if (run.delegatedTaskId !== undefined) return true;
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
    supervisorLead: LeadRef,
  ) {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "interrupted") {
      return;
    }
    const root = yield* canonicalRootRun(thread.id, run);
    // Reciprocal wake-loop guard: never enqueue a supervisor wake for a run triggered by a supervisor wake.
    if (
      isSupervisorWakeMessageId(run.userMessageId) ||
      isSupervisorWakeMessageId(root.run.userMessageId)
    ) {
      return;
    }
    if (yield* isRunOwnedByDelegatedTask(thread, run, root.id)) return;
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
      subjectId: root.id,
      terminalOccurrence,
    });
    yield* enqueueIgnoringConflict({
      eventKey,
      recipient: supervisorLead,
      source: { environmentId: hereId, threadId: thread.id },
      kind: "completion",
      runId: root.id,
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
  ) {
    if (links.length === 0) return;
    const supervisor = yield* leadSupervision
      .getSupervisorForThread({ environmentId: hereId, threadId })
      .pipe(mapPersistenceError("Failed to resolve supervisor for PR terminal sync."));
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
      yield* enqueueIgnoringConflict({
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
        // 1. Acknowledge any local or inbound supervisor wake targeting this host whose run has been observed.
        if (isObservedRunStatus(event.payload.status)) {
          const matching = yield* sql<{ readonly event_key: string }>`
            SELECT event_key
            FROM shuv_supervisor_deliveries
            WHERE state IN ('dispatched', 'superseding', 'cancelling')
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
              yield* enqueueWorkerRunCompletion(thread, event.payload, supervisor.parentLead);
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
        // Always cancel queued wakes on resolution even if an independent worker was detached after asking.
        if (event.payload.status !== "pending") {
          yield* cancelPendingWakesForRequest(sourceRef, event.payload.id);
          return;
        }
        const supervisor = yield* leadSupervision
          .getSupervisorForThread(sourceRef)
          .pipe(mapPersistenceError("Failed to resolve supervisor for runtime request."));
        if (supervisor === null) return;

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
          supervisorLead: supervisor.parentLead,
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
        yield* enqueueWorkerRunCompletion(child, latestRun, target.parentLead).pipe(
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
            supervisorLead: target.parentLead,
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
      yield* enqueuePullRequestTerminalWakes(child.id, child.pullRequests ?? []).pipe(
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
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        attempt_count, next_retry_at, last_error,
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
    receiveInboundWake,
    cancelInboundWake,
    cancelPendingWakesForRequest,
    drain,
    listDeliveries,
    getDelivery,
    handleEvent,
  });
});

export const layer = Layer.effect(SupervisorDelivery, make);
