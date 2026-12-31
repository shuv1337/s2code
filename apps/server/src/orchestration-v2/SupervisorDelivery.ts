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
  type LeadWakeCancelReason,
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
  sameLeadRef,
  supervisorWakeEventKey,
  validateCanonicalSupervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  isInteractionModeAbove,
  isRuntimeModeAbove,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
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
import { DispatchMinTargetModes, DispatchModeLimit } from "./DispatchModeLimit.ts";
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

export const LeadSupervisionRemoteCallTimeout = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/SupervisorDelivery/RemoteCallTimeout",
  { defaultValue: () => Duration.seconds(15) },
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
    modeRefusal: Schema.optionalKey(Schema.Literals(["runtime", "interaction"])),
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
  readonly claimed_peer_link_id: string | null;
  readonly delivery_receipt_id: string | null;
  readonly pending_retarget_json: string | null;
  readonly cancel_requested_at: string | null;
  readonly cancel_requested_generation: number | null;
  readonly cancellation_kind: LeadWakeCancelReason | null;
  readonly uncertain_replacement_generation: number | null;
  readonly required_runtime_mode: RuntimeMode | null;
  readonly required_interaction_mode: ProviderInteractionMode | null;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InboundFenceRow {
  readonly row_key: string;
  readonly inbound_peer_session_id: string;
  readonly event_key: string;
  readonly fenced_generation: number;
  readonly reason: LeadWakeCancelReason;
}

type TrimmedString = typeof TrimmedNonEmptyString.Type;
type PositiveIntValue = typeof PositiveInt.Type;

const PendingRetarget = Schema.Struct({
  generation: PositiveInt,
  target: LeadTarget,
  requiredRuntimeMode: Schema.optionalKey(RuntimeMode),
  requiredInteractionMode: Schema.optionalKey(ProviderInteractionMode),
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
  readonly expectedEdgeRevision?: number | undefined;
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
  readonly requiredRuntimeMode?: RuntimeMode | undefined;
  readonly requiredInteractionMode?: ProviderInteractionMode | undefined;
  readonly authorizeTarget?:
    | ((threadId: ThreadId) => Effect.Effect<void, SupervisorDeliveryError>)
    | undefined;
  readonly authorizeCancelTarget?: ReceiveInboundWakeInput["authorizeTarget"];
}

export interface CancelInboundWakeInput {
  readonly peerSessionId: string;
  readonly eventKey: TrimmedString;
  readonly expectedGeneration: PositiveIntValue;
  readonly target: LeadTarget;
  readonly reason?: LeadWakeCancelReason | undefined;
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

const failDelivery = (
  reason: SupervisorDeliveryErrorReason,
  detail: string,
  cause?: unknown,
  modeRefusal?: "runtime" | "interaction",
) =>
  Effect.fail(
    new SupervisorDeliveryError({
      reason,
      detail: TrimmedNonEmptyString.make(detail),
      ...(cause === undefined ? {} : { cause }),
      ...(modeRefusal === undefined ? {} : { modeRefusal }),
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
  const remoteCallTimeout = yield* LeadSupervisionRemoteCallTimeout;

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
      ...(row.claimed_peer_link_id === null
        ? {}
        : { claimedPeerLinkId: TrimmedNonEmptyString.make(row.claimed_peer_link_id) }),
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
        claimed_target_project_id, claimed_target_thread_id, claimed_peer_link_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        cancel_requested_generation, cancellation_kind, uncertain_replacement_generation,
        required_runtime_mode, required_interaction_mode,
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
          cancel_requested_generation = NULL,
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
        cancel_requested_generation = NULL,
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const queryInboundFence = Effect.fnUntraced(function* (rowKey: string) {
    const rows = yield* sql<InboundFenceRow>`
      SELECT row_key, inbound_peer_session_id, event_key, fenced_generation, reason
      FROM shuv_supervisor_inbound_fences
      WHERE row_key = ${rowKey}
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to query inbound supervisor cancellation fence."));
    return rows[0] ?? null;
  });

  const upsertInboundFence = Effect.fnUntraced(function* (input: {
    readonly rowKey: string;
    readonly peerSessionId: string;
    readonly eventKey: string;
    readonly generation: number;
    readonly reason: LeadWakeCancelReason;
  }) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      INSERT INTO shuv_supervisor_inbound_fences (
        row_key, inbound_peer_session_id, event_key, fenced_generation, reason,
        created_at, updated_at
      ) VALUES (
        ${input.rowKey}, ${input.peerSessionId}, ${input.eventKey}, ${input.generation}, ${input.reason},
        ${nowIso}, ${nowIso}
      )
      ON CONFLICT (row_key) DO UPDATE SET
        fenced_generation = MAX(shuv_supervisor_inbound_fences.fenced_generation, excluded.fenced_generation),
        reason = CASE
          WHEN shuv_supervisor_inbound_fences.reason = 'final' OR excluded.reason = 'final' THEN 'final'
          ELSE 'transfer'
        END,
        updated_at = excluded.updated_at
    `.pipe(mapPersistenceError("Failed to persist inbound supervisor cancellation fence."));
  });

  const markCancelled = Effect.fnUntraced(function* (
    rowKey: string,
    reason: LeadWakeCancelReason = "final",
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled',
        cancellation_kind = CASE
          WHEN cancellation_kind = 'final' OR ${reason} = 'final' THEN 'final'
          ELSE 'transfer'
        END,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        uncertain_replacement_generation = NULL,
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state IN ('pending', 'dispatched', 'superseding', 'cancelling', 'blocked', 'cancelled')
    `.pipe(mapPersistenceError("Failed to cancel supervisor delivery."));
  });

  const markBlocked = Effect.fnUntraced(function* (
    rowKey: string,
    errorMessage: string,
    generation?: number | null,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    const blockedGen = generation ?? null;
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'blocked',
        claimed_generation = COALESCE(${blockedGen}, claimed_generation),
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        uncertain_replacement_generation = NULL,
        next_retry_at = NULL,
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state IN ('pending', 'dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to mark supervisor delivery blocked."));
  });

  /**
   * Fails closed on an unresolved remote claim (e.g., peer re-paired with a new authenticated session
   * while a claim was outstanding). Never auto-unblocked by rotation and never probed under a new session.
   */
  const markUnresolved = Effect.fnUntraced(function* (rowKey: string, errorMessage: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'unresolved',
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        next_retry_at = NULL,
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to mark supervisor delivery unresolved."));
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
        cancel_requested_generation = NULL,
        next_retry_at = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state IN ('pending', 'dispatched', 'superseding', 'blocked', 'cancelled')
    `.pipe(mapPersistenceError("Failed to persist superseding intent."));
  });

  const markCancelling = Effect.fnUntraced(function* (
    rowKey: string,
    reason: LeadWakeCancelReason = "final",
    requestedGeneration?: number | null,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const requestedGen = requestedGeneration ?? null;
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelling',
        cancellation_kind = CASE WHEN cancellation_kind = 'final' OR ${reason} = 'final' THEN 'final' ELSE 'transfer' END,
        pending_retarget_json = NULL,
        cancel_requested_at = COALESCE(cancel_requested_at, ${nowIso}),
        cancel_requested_generation = CASE
          WHEN ${requestedGen} IS NULL THEN cancel_requested_generation
          WHEN cancel_requested_generation IS NULL THEN ${requestedGen}
          ELSE MAX(cancel_requested_generation, ${requestedGen})
        END,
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
        claimed_peer_link_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        cancellation_kind = NULL,
        uncertain_replacement_generation = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('dispatched', 'superseding')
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
        cancel_requested_generation = NULL,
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
      yield* markBlocked(rowKey, `Delivery exhausted retries: ${bounded}`, generation);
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
        claimed_peer_link_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        cancellation_kind = NULL,
        uncertain_replacement_generation = NULL,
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
   * Schedules capped exponential backoff while PRESERVING the active remote claim
   * (`dispatched` / `superseding` / `cancelling`). NEVER calls `markBlocked` on an
   * uncertain/unreconciled remote claim so rotation can never duplicate delivery.
   */
  const recordRemoteClaimBackoff = Effect.fnUntraced(function* (
    rowKey: string,
    attemptCount: number,
    errorMessage: string,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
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

  const recordUncertainReplacementGeneration = Effect.fnUntraced(function* (
    rowKey: string,
    generation: number,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET uncertain_replacement_generation = MAX(COALESCE(uncertain_replacement_generation, 0), ${generation}),
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND admission_origin = 'local'
        AND state IN ('dispatched', 'superseding', 'cancelling')
    `.pipe(mapPersistenceError("Failed to record uncertain replacement generation."));
  });

  /**
   * Conditionally applies a definitive remote refusal under `leadSupervision.withLock` keyed on
   * `(state, claimed_generation)` so an old-gen refusal never clobbers a concurrent rotation.
   */
  const handleRemoteTerminalRefusal = Effect.fnUntraced(function* (
    eventKey: string,
    expectedGen: number,
    errorMessage: string,
  ) {
    const shouldDrain = yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const current = yield* queryRowByKey(eventKey);
        if (current === null || current.claimed_generation !== expectedGen) return false;
        if (current.state === "superseding") {
          yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
          return true;
        }
        if (current.state === "cancelling") {
          yield* markCancelled(eventKey, "final");
          return false;
        }
        if (current.state === "dispatched") {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const bounded = truncateError(errorMessage);
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'blocked',
              pending_retarget_json = NULL,
              cancel_requested_at = NULL,
              cancel_requested_generation = NULL,
              uncertain_replacement_generation = NULL,
              next_retry_at = NULL,
              last_error = ${bounded},
              updated_at = ${nowIso}
            WHERE event_key = ${eventKey}
              AND admission_origin = 'local'
              AND state = 'dispatched'
              AND claimed_generation = ${expectedGen}
          `.pipe(mapPersistenceError("Failed to conditionally block refused remote delivery."));
        }
        return false;
      }),
    );
    if (shouldDrain) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  /**
   * Applies a remote `cancelled` response atomically under `leadSupervision.withLock`,
   * conditioned on `(state, claimed_generation)` so an old-generation cancel never clobbers
   * a concurrent rotation (`superseding`).
   */
  const handleRemoteCancelledResponse = Effect.fnUntraced(function* (
    eventKey: string,
    expectedGen: number,
  ) {
    const shouldDrain = yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const current = yield* queryRowByKey(eventKey);
        if (current === null || current.claimed_generation !== expectedGen) return false;
        if (current.state === "superseding") {
          yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
          return true;
        }
        if (current.state === "dispatched" || current.state === "cancelling") {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'cancelled',
              cancellation_kind = 'final',
              pending_retarget_json = NULL,
              cancel_requested_at = NULL,
              cancel_requested_generation = NULL,
              uncertain_replacement_generation = NULL,
              next_retry_at = NULL,
              updated_at = ${nowIso}
            WHERE event_key = ${eventKey}
              AND admission_origin = 'local'
              AND state IN ('dispatched', 'cancelling')
              AND claimed_generation = ${expectedGen}
          `.pipe(mapPersistenceError("Failed to conditionally cancel remote delivery."));
        }
        return false;
      }),
    );
    if (shouldDrain) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  /**
   * Applies a confirmed remote transfer-cancellation response atomically under `leadSupervision.withLock`,
   * conditioned on `(state, claimed_generation)` so an in-flight transfer cancel can NEVER clear a
   * concurrent final cancellation (`cancelling` / `cancellation_kind = 'final'`).
   */
  const handleRemoteTransferCancelledResponse = Effect.fnUntraced(function* (
    eventKey: string,
    expectedGen: number,
    options?: {
      readonly expectedStates?: ReadonlyArray<"dispatched" | "superseding"> | undefined;
      readonly lastError?: string | null | undefined;
    },
  ) {
    const allowedStates = options?.expectedStates ?? ["superseding"];
    const shouldDrain = yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const current = yield* queryRowByKey(eventKey);
        if (current === null || current.claimed_generation !== expectedGen) return false;
        if (current.state === "cancelling") {
          yield* markCancelled(eventKey, "final");
          return false;
        }
        if (
          (current.state === "superseding" && allowedStates.includes("superseding")) ||
          (current.state === "dispatched" && allowedStates.includes("dispatched"))
        ) {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const lastError = options?.lastError == null ? null : truncateError(options.lastError);
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'pending',
              claimed_generation = NULL,
              claimed_target_environment_id = NULL,
              claimed_target_project_id = NULL,
              claimed_target_thread_id = NULL,
              claimed_peer_link_id = NULL,
              delivery_receipt_id = NULL,
              pending_retarget_json = NULL,
              cancel_requested_at = NULL,
              cancel_requested_generation = NULL,
              cancellation_kind = NULL,
              uncertain_replacement_generation = NULL,
              next_retry_at = NULL,
              last_error = ${lastError},
              updated_at = ${nowIso}
            WHERE event_key = ${eventKey}
              AND admission_origin = 'local'
              AND state = ${current.state}
              AND claimed_generation = ${expectedGen}
          `.pipe(mapPersistenceError("Failed to conditionally reset transfer-cancelled delivery."));
          return current.state === "superseding";
        }
        return false;
      }),
    );
    if (shouldDrain) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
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
    | "acknowledged"
    | "reset_pending"
    | "cancelled"
    | "uncommitted"
    | "unobserved_failed"
    | "retained",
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
        ).pipe(Effect.provideService(DispatchModeLimit, undefined));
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
        if (
          (rereadRun.status === "failed" || rereadRun.status === "interrupted") &&
          rereadRun.startedAt !== null
        ) {
          const ackExit = yield* Effect.exit(markAcknowledged(row.event_key));
          return ackExit._tag === "Success" ? "acknowledged" : "retained";
        }
        if (
          rereadRun.status === "cancelled" ||
          ((rereadRun.status === "failed" || rereadRun.status === "interrupted") &&
            rereadRun.startedAt === null)
        ) {
          if (allowResetToPending) {
            const resetExit = yield* Effect.exit(resetToPending(row.event_key));
            return resetExit._tag === "Success" ? "reset_pending" : "retained";
          }
          if (options?.skipMarkCancelled === true) {
            return rereadRun.status === "cancelled" ? "cancelled" : "unobserved_failed";
          }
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
        // Run terminally failed/interrupted before starting (startedAt === null, e.g. failQueuedRunStart):
        // return an explicit confirmed-unobserved outcome so cancellation, fencing, and replacement finish cleanly.
        if (row.admission_origin === "inbound" || isSuperseded) {
          if (row.state === "cancelling" && options?.skipMarkCancelled !== true) {
            const cancelMarkExit = yield* Effect.exit(markCancelled(row.event_key));
            return cancelMarkExit._tag === "Success" ? "cancelled" : "retained";
          }
          return "unobserved_failed";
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
        claimed_target_project_id, claimed_target_thread_id, claimed_peer_link_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        cancel_requested_generation, cancellation_kind, uncertain_replacement_generation,
        required_runtime_mode, required_interaction_mode,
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

    // Auto-unblock previously blocked (definitively uncommitted) local-origin rows for this lead.
    // Unresolved/uncertain remote claims stay in dispatched/superseding/cancelling/unresolved and are NEVER auto-unblocked.
    const unblocked = yield* sql<{ readonly event_key: string }>`
      UPDATE shuv_supervisor_deliveries
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        claimed_peer_link_id = NULL,
        delivery_receipt_id = NULL,
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        cancellation_kind = NULL,
        uncertain_replacement_generation = NULL,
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

  /**
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after a lead retirement commits.
   * Cancels local-target queued wakes synchronously and signals drain to withdraw remote-target claims.
   */
  const fenceRetirementInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadRetirementEvent,
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const inflightRows = yield* sql<DeliveryRow>`
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id, claimed_peer_link_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        cancel_requested_generation, cancellation_kind, uncertain_replacement_generation,
        required_runtime_mode, required_interaction_mode,
        attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
        AND recipient_lead_id = ${event.lead.leadId}
        AND state IN ('dispatched', 'superseding')
    `.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery retirement fence query failed", {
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
        yield* sql`
          UPDATE shuv_supervisor_deliveries
          SET next_retry_at = NULL, updated_at = ${nowIso}
          WHERE event_key = ${row.event_key}
            AND admission_origin = 'local'
            AND state IN ('dispatched', 'superseding')
        `.pipe(Effect.ignoreCause({ log: true }));
        needsDrain = true;
        continue;
      }
      const outcome = yield* reconcileLocalDispatchedRowLocked(row, null);
      if (outcome === "reset_pending") needsDrain = true;
    }

    if (needsDrain) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  /**
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after mode-violation detaches
   * atomically marked affected local/remote wakes `cancelling`. Reconciles local-target rows
   * synchronously and triggers drain for remote-target rows.
   */
  const fenceModeDetachInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadModeDetachEvent,
  ) {
    let needsDrain = false;
    for (const eventKey of event.cancellingEventKeys) {
      const row = yield* queryRowByKey(eventKey).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("supervisor delivery mode-detach row lookup failed", {
            eventKey,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (row === null || row.admission_origin !== "local" || row.state !== "cancelling") continue;
      if (
        row.claimed_target_environment_id !== null &&
        row.claimed_target_environment_id !== hereId
      ) {
        needsDrain = true;
        continue;
      }
      yield* reconcileLocalDispatchedRowLocked(row, null, {
        forceCancelIfQueued: true,
        allowResetToPending: false,
        skipMarkCancelled: false,
        reportUncommitted: true,
      });
    }
    if (needsDrain) {
      yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
    }
  });

  const dispatchLocalUnderLock = Effect.fnUntraced(function* (
    row: DeliveryRow,
    payload: SupervisorWakePayload,
    activeBinding: LeadBinding,
    req?: { runtimeMode: RuntimeMode; interactionMode: ProviderInteractionMode } | null,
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
        cancel_requested_generation = NULL,
        required_runtime_mode = ${req?.runtimeMode ?? null},
        required_interaction_mode = ${req?.interactionMode ?? null},
        attempt_count = ${nextAttempt},
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${row.event_key} AND state = 'pending'
    `.pipe(mapPersistenceError("Failed to claim local supervisor delivery."));

    // Dispatch with creationSource "mcp" and explicitQueue so questionHeld semantics hold the wake
    // behind any pending message-backed question without steering through or dismissing it.
    const refused = yield* Ref.make<"runtime" | "interaction" | undefined>(undefined);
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
    ).pipe(Effect.provideService(DispatchMinTargetModes, req ? { ...req, refused } : undefined));

    if (dispatchExit._tag === "Success") {
      const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
      if (dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)) {
        yield* markAcknowledged(row.event_key);
      }
      return;
    }
    if (yield* Ref.get(refused)) return yield* markCancelled(row.event_key, "final");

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

  const resolvePeerLinkIdentity = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    link: PeerLink,
  ) {
    const rows = yield* sql<{ readonly secret_name: string }>`
      SELECT secret_name
      FROM peer_environment_links
      WHERE environment_id = ${environmentId}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchCause(() => Effect.succeed(null)),
    );
    return rows === null
      ? null
      : (rows[0]?.secret_name ?? `link:${environmentId}:${DateTime.formatIso(link.linkedAt)}`);
  });

  const peerLimitsForEnvironment = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
  ): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly limits: PeerMcpClient.PeerCallLimits;
        readonly peerLinkId: string | null;
      }
    | { readonly ok: false; readonly reason: string; readonly peerLinkId?: string | null }
  > {
    if (Option.isNone(peerLinks)) {
      return {
        ok: true,
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        peerLinkId: null,
      };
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
    const peerLinkId = yield* resolvePeerLinkIdentity(environmentId, link);
    if (peerLinkId === null)
      return { ok: false, reason: `Could not read peer link identity for ${environmentId}.` };
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return { ok: false, reason: `Peer link to ${environmentId} has expired.`, peerLinkId };
    }
    if (link.access === "read-only") {
      return { ok: false, reason: `Peer link to ${environmentId} is read-only.`, peerLinkId };
    }
    return {
      ok: true,
      limits: { runtimeMode: link.access, interactionMode: "default" },
      peerLinkId,
    };
  });

  const sendRemoteDeliverCall = Effect.fnUntraced(function* (input: {
    readonly payload: SupervisorWakePayload;
    readonly target: LeadTarget;
    readonly generation: PositiveIntValue;
    readonly limits: PeerMcpClient.PeerCallLimits;
    readonly expectedLinkIdentity?: string | undefined;
    readonly requiredRuntimeMode?: RuntimeMode | undefined;
    readonly requiredInteractionMode?: ProviderInteractionMode | undefined;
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
    return yield* peerMcpClient.value
      .call({
        environmentId: input.target.environmentId,
        tool: "t3_lead_wake_deliver",
        arguments: {
          wake: encodedWake,
          target: input.target,
          generation: input.generation,
          ...(input.requiredRuntimeMode === undefined
            ? {}
            : { requiredRuntimeMode: input.requiredRuntimeMode }),
          ...(input.requiredInteractionMode === undefined
            ? {}
            : { requiredInteractionMode: input.requiredInteractionMode }),
        },
        limits: input.limits,
        expectedLinkIdentity: input.expectedLinkIdentity,
        success: LeadWakeDeliverResult,
      })
      .pipe(
        Effect.timeoutOption(remoteCallTimeout),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Remote supervisor wake delivery to ${input.target.environmentId} timed out; outcome is unknown.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
  });

  const sendRemoteCancelCall = Effect.fnUntraced(function* (input: {
    readonly eventKey: TrimmedString;
    readonly expectedGeneration: PositiveIntValue;
    readonly target: LeadTarget;
    readonly reason: LeadWakeCancelReason;
    readonly limits: PeerMcpClient.PeerCallLimits;
    readonly expectedLinkIdentity?: string | undefined;
  }) {
    if (Option.isNone(peerMcpClient)) {
      return yield* failDelivery(
        "target_unavailable",
        "Remote supervisor wake cancellation is unavailable.",
      );
    }
    return yield* peerMcpClient.value
      .call({
        environmentId: input.target.environmentId,
        tool: "t3_lead_wake_cancel",
        arguments: {
          eventKey: input.eventKey,
          expectedGeneration: input.expectedGeneration,
          target: input.target,
          reason: input.reason,
        },
        limits: input.limits,
        expectedLinkIdentity: input.expectedLinkIdentity,
        success: LeadWakeCancelResult,
      })
      .pipe(
        Effect.timeoutOption(remoteCallTimeout),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `Remote supervisor wake cancellation on ${input.target.environmentId} timed out; outcome is unknown.`,
                }),
              ),
            onSome: Effect.succeed,
          }),
        ),
      );
  });

  const deferPendingRow = Effect.fnUntraced(function* (
    eventKey: string,
    attemptCount: number,
    errorMessage: string,
  ) {
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${eventKey}
        AND admission_origin = 'local'
        AND state = 'pending'
    `.pipe(mapPersistenceError("Failed to defer pending supervisor delivery."));
  });

  const readLocalSourceModes = Effect.fnUntraced(function* (
    source: ScopedThreadRef,
  ): Effect.fn.Return<
    Option.Option<{
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
    } | null>
  > {
    if (source.environmentId !== hereId) return Option.some(null);
    return yield* projections.findThread(source.threadId).pipe(
      Effect.map((thread) =>
        thread === null
          ? null
          : { runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode },
      ),
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("supervisor delivery source thread mode lookup failed", {
          sourceThreadId: source.threadId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
  });

  const processPendingRow = Effect.fnUntraced(function* (eventKey: string) {
    yield* deliveryLocks.withLock(
      eventKey,
      Effect.gen(function* () {
        let remoteDispatchPlan: {
          readonly payload: SupervisorWakePayload;
          readonly target: LeadTarget;
          readonly generation: PositiveIntValue;
          readonly attemptCount: number;
          readonly limits: PeerMcpClient.PeerCallLimits;
          readonly expectedLinkIdentity?: string | undefined;
          readonly requiredRuntimeMode?: RuntimeMode | undefined;
          readonly requiredInteractionMode?: ProviderInteractionMode | undefined;
        } | null = null;

        for (let pass = 0; pass < 2; pass += 1) {
          const pre = yield* queryRowByKey(eventKey);
          if (pre === null || pre.admission_origin !== "local" || pre.state !== "pending") return;

          const preNow = yield* DateTime.now;
          if (pre.next_retry_at !== null) {
            const retryAt = DateTime.makeUnsafe(pre.next_retry_at);
            if (DateTime.isLessThan(preNow, retryAt)) return;
          }

          const prePayload = yield* decodePayloadJson(pre.payload_json).pipe(
            mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
          );
          const preRecipient: LeadRef = {
            homeEnvironmentId: EnvironmentId.make(pre.recipient_home_environment_id),
            leadId: LeadId.make(pre.recipient_lead_id),
          };

          // Revalidate pending edges AND authoritative remote supervisor modes OUTSIDE LeadSupervision.withLock.
          // NEVER convert getSupervisorForThread lookup errors to null or bypass the gate.
          let verifiedRemoteGeneration: number | null = null;
          if (prePayload.source.environmentId === hereId) {
            const supBeforeOpt = yield* leadSupervision
              .getSupervisorForThread(prePayload.source)
              .pipe(
                Effect.asSome,
                Effect.catchCause((cause) =>
                  Effect.logWarning(
                    "supervisor delivery edge lookup failed; preserving wake with retry backoff",
                    { eventKey, source: prePayload.source, cause },
                  ).pipe(Effect.as(Option.none())),
                ),
              );
            if (Option.isNone(supBeforeOpt)) {
              yield* deferPendingRow(
                eventKey,
                pre.attempt_count + 1,
                "Failed to verify supervision edge before dispatch; retrying.",
              );
              return;
            }
            const supBefore = supBeforeOpt.value;
            const needsRemoteModeVerification =
              supBefore !== null &&
              sameLeadRef(supBefore.parentLead, preRecipient) &&
              (supBefore.edge.revalidationPending === true ||
                (supBefore.parentActiveBinding !== null &&
                  supBefore.parentActiveBinding.target.environmentId !== hereId));
            if (needsRemoteModeVerification) {
              const revalExit = yield* Effect.exit(
                leadSupervision.revalidateThreadModes(prePayload.source.threadId, {
                  markPendingBeforeInspect: supBefore.edge.revalidationPending === true,
                }),
              );
              if (revalExit._tag === "Failure") {
                yield* deferPendingRow(
                  eventKey,
                  pre.attempt_count + 1,
                  "Failed to revalidate supervision edge modes before dispatch; retrying.",
                );
                return;
              }
              const supAfterOpt = yield* leadSupervision
                .getSupervisorForThread(prePayload.source)
                .pipe(
                  Effect.asSome,
                  Effect.catchCause((cause) =>
                    Effect.logWarning(
                      "supervisor delivery post-revalidation edge lookup failed; preserving wake with retry backoff",
                      { eventKey, source: prePayload.source, cause },
                    ).pipe(Effect.as(Option.none())),
                  ),
                );
              if (Option.isNone(supAfterOpt)) {
                yield* deferPendingRow(
                  eventKey,
                  pre.attempt_count + 1,
                  "Failed to verify supervision edge after revalidation; retrying.",
                );
                return;
              }
              const supAfter = supAfterOpt.value;
              if (supAfter === null || !sameLeadRef(supAfter.parentLead, preRecipient)) {
                const postRow = yield* queryRowByKey(eventKey);
                if (postRow === null || postRow.state !== "pending") return;
                if (revalExit.value.length > 0 || supBefore.edge.revalidationPending === true) {
                  yield* markCancelled(eventKey, "final");
                  return;
                }
              } else if (supAfter.edge.revalidationPending === true) {
                yield* deferPendingRow(
                  eventKey,
                  pre.attempt_count + 1,
                  "Supervision edge mode revalidation is pending; suspending delivery until remote supervisor is verified.",
                );
                return;
              } else if (
                supAfter.parentActiveBinding !== null &&
                supAfter.parentActiveBinding.target.environmentId !== hereId
              ) {
                verifiedRemoteGeneration = supAfter.parentActiveBinding.generation;
              }
            }
          }

          const claimStep = yield* leadSupervision.withLock(
            Effect.gen(function* () {
              const row = yield* queryRowByKey(eventKey);
              if (row === null || row.admission_origin !== "local" || row.state !== "pending") {
                return { _tag: "done" as const, plan: null };
              }

              const now = yield* DateTime.now;
              if (row.next_retry_at !== null) {
                const retryAt = DateTime.makeUnsafe(row.next_retry_at);
                if (DateTime.isLessThan(now, retryAt)) {
                  return { _tag: "done" as const, plan: null };
                }
              }

              const payload = yield* decodePayloadJson(row.payload_json).pipe(
                mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
              );

              // Re-verify inside lock that edge did not concurrently enter revalidation-pending state,
              // and never convert lookup errors to null / bypass the gate.
              const recipient: LeadRef = {
                homeEnvironmentId: EnvironmentId.make(row.recipient_home_environment_id),
                leadId: LeadId.make(row.recipient_lead_id),
              };
              let supLocked: LeadSupervision.ThreadSupervisorMatch | null = null;
              if (payload.source.environmentId === hereId) {
                const supLockedOpt = yield* leadSupervision
                  .getSupervisorForThread(payload.source)
                  .pipe(
                    Effect.asSome,
                    Effect.catchCause((cause) =>
                      Effect.logWarning(
                        "supervisor delivery locked edge lookup failed; preserving wake with retry backoff",
                        { eventKey, source: payload.source, cause },
                      ).pipe(Effect.as(Option.none())),
                    ),
                  );
                if (Option.isNone(supLockedOpt)) {
                  yield* deferPendingRow(
                    eventKey,
                    row.attempt_count + 1,
                    "Failed to verify supervision edge inside lock; retrying.",
                  );
                  return { _tag: "done" as const, plan: null };
                }
                supLocked = supLockedOpt.value;
                if (
                  supLocked !== null &&
                  sameLeadRef(supLocked.parentLead, recipient) &&
                  supLocked.edge.revalidationPending === true
                ) {
                  yield* deferPendingRow(
                    eventKey,
                    row.attempt_count + 1,
                    "Supervision edge mode revalidation is pending; suspending delivery until remote supervisor is verified.",
                  );
                  return { _tag: "done" as const, plan: null };
                }
              }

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
                  return { _tag: "done" as const, plan: null };
                }
                if (reqCheck.value === undefined || reqCheck.value.status !== "pending") {
                  yield* markCancelled(eventKey, "final");
                  return { _tag: "done" as const, plan: null };
                }
              }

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
                return { _tag: "done" as const, plan: null };
              }

              if (activeBinding.target.environmentId === hereId) {
                if (payload.source.environmentId === hereId) {
                  const sourceModesOpt = yield* readLocalSourceModes(payload.source);
                  const targetModesOpt = yield* readLocalSourceModes({
                    environmentId: hereId,
                    threadId: activeBinding.target.threadId,
                  });
                  if (Option.isNone(sourceModesOpt) || Option.isNone(targetModesOpt)) {
                    yield* deferPendingRow(
                      eventKey,
                      row.attempt_count + 1,
                      "Failed to verify source and target thread modes before local dispatch.",
                    );
                    return { _tag: "done" as const, plan: null };
                  }
                  if (
                    sourceModesOpt.value !== null &&
                    targetModesOpt.value !== null &&
                    (isRuntimeModeAbove(
                      sourceModesOpt.value.runtimeMode,
                      targetModesOpt.value.runtimeMode,
                    ) ||
                      isInteractionModeAbove(
                        sourceModesOpt.value.interactionMode,
                        targetModesOpt.value.interactionMode,
                      ))
                  ) {
                    yield* markCancelled(eventKey, "final");
                    return { _tag: "done" as const, plan: null };
                  }
                  yield* dispatchLocalUnderLock(row, payload, activeBinding, sourceModesOpt.value);
                  return { _tag: "done" as const, plan: null };
                }
                yield* dispatchLocalUnderLock(row, payload, activeBinding);
                return { _tag: "done" as const, plan: null };
              }

              // Generation-verify remote supervisor mode inspection before claiming.
              if (
                payload.source.environmentId === hereId &&
                supLocked !== null &&
                sameLeadRef(supLocked.parentLead, recipient) &&
                verifiedRemoteGeneration !== activeBinding.generation
              ) {
                return { _tag: "reverify" as const };
              }

              if (Option.isNone(peerMcpClient)) {
                yield* markBlocked(
                  eventKey,
                  "Remote supervisor wake delivery is unavailable.",
                  activeBinding.generation,
                );
                return { _tag: "done" as const, plan: null };
              }

              const sourceModesOpt = yield* readLocalSourceModes(payload.source);
              if (Option.isNone(sourceModesOpt)) {
                yield* deferPendingRow(
                  eventKey,
                  row.attempt_count + 1,
                  "Failed to read local source thread modes before remote claim.",
                );
                return { _tag: "done" as const, plan: null };
              }

              const linkCheck = yield* peerLimitsForEnvironment(activeBinding.target.environmentId);
              if (!linkCheck.ok) {
                yield* recordRetryBackoff(
                  eventKey,
                  row.attempt_count + 1,
                  linkCheck.reason,
                  activeBinding.generation,
                );
                return { _tag: "done" as const, plan: null };
              }

              // Atomically claim the remote dispatch (including peer link identity) BEFORE releasing lock.
              const nextAttempt = row.attempt_count + 1;
              const nowIso = IsoDateTime.make(DateTime.formatIso(now));
              yield* sql`
                UPDATE shuv_supervisor_deliveries
                SET state = 'dispatched',
                  claimed_generation = ${activeBinding.generation},
                  claimed_target_environment_id = ${activeBinding.target.environmentId},
                  claimed_target_project_id = ${activeBinding.target.projectId},
                  claimed_target_thread_id = ${activeBinding.target.threadId},
                  claimed_peer_link_id = ${linkCheck.peerLinkId},
                  delivery_receipt_id = NULL,
                  pending_retarget_json = NULL,
                  cancel_requested_at = NULL,
                  cancel_requested_generation = NULL,
                  cancellation_kind = NULL,
                  uncertain_replacement_generation = NULL,
                  attempt_count = ${nextAttempt},
                  next_retry_at = NULL,
                  last_error = NULL,
                  updated_at = ${nowIso}
                WHERE event_key = ${eventKey} AND state = 'pending'
              `.pipe(mapPersistenceError("Failed to claim remote supervisor delivery."));

              return {
                _tag: "done" as const,
                plan: {
                  payload,
                  target: activeBinding.target,
                  generation: activeBinding.generation,
                  attemptCount: nextAttempt,
                  limits: linkCheck.limits,
                  expectedLinkIdentity: linkCheck.peerLinkId ?? undefined,
                  ...(sourceModesOpt.value === null
                    ? {}
                    : {
                        requiredRuntimeMode: sourceModesOpt.value.runtimeMode,
                        requiredInteractionMode: sourceModesOpt.value.interactionMode,
                      }),
                },
              };
            }),
          );

          if (claimStep._tag === "reverify") {
            if (pass === 1) {
              yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
              return;
            }
            continue;
          }
          remoteDispatchPlan = claimStep.plan;
          break;
        }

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
              yield* handleRemoteCancelledResponse(eventKey, remoteDispatchPlan.generation);
              return;
            }
            case "blocked": {
              if (result.claimedGeneration === remoteDispatchPlan.generation) {
                yield* handleRemoteTerminalRefusal(
                  eventKey,
                  remoteDispatchPlan.generation,
                  result.detail ?? "Remote supervisor target blocked delivery.",
                );
              } else {
                yield* recordRemoteClaimBackoff(
                  eventKey,
                  remoteDispatchPlan.attemptCount,
                  result.detail ??
                    "Remote supervisor target reported blocked on mismatched generation.",
                );
              }
              return;
            }
            case "superseded": {
              yield* recordRemoteClaimBackoff(
                eventKey,
                remoteDispatchPlan.attemptCount,
                result.detail ?? "Remote supervisor wake was superseded by a newer generation.",
              );
              return;
            }
          }
        }

        const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
          sendExit.cause,
        );
        if (isPositivelyPreSendPeerError(err)) {
          const shouldDrain = yield* leadSupervision.withLock(
            Effect.gen(function* () {
              const current = yield* queryRowByKey(eventKey);
              if (
                current === null ||
                current.claimed_generation !== remoteDispatchPlan.generation
              ) {
                return false;
              }
              if (current.state === "cancelling") {
                yield* markCancelled(eventKey, "final");
                return false;
              }
              if (current.state === "superseding") {
                yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
                return true;
              }
              if (current.state === "dispatched") {
                yield* recordRetryBackoff(
                  eventKey,
                  remoteDispatchPlan.attemptCount,
                  (err as OrchestratorMcpFailure).message,
                  remoteDispatchPlan.generation,
                );
              }
              return false;
            }),
          );
          if (shouldDrain) {
            yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
          }
          return;
        }

        if (
          err !== undefined &&
          err._tag !== "SupervisorDeliveryError" &&
          isTerminalRemoteRefusal(err)
        ) {
          yield* handleRemoteTerminalRefusal(eventKey, remoteDispatchPlan.generation, err.message);
          return;
        }

        // Unknown / ambiguous post-send outcome (replyLost, gateway(toolRequestSent), decode error,
        // orchestration_error, defect): NEVER reset to pending or markBlocked; preserve claim and probe.
        yield* recordRemoteClaimBackoff(
          eventKey,
          remoteDispatchPlan.attemptCount,
          err?.message ?? "Remote supervisor wake delivery outcome unknown.",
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
    // Fail closed if the peer was re-paired (new authenticated session identity) while a claim was outstanding!
    if (
      current.claimed_peer_link_id !== null &&
      linkCheck.peerLinkId != null &&
      linkCheck.peerLinkId !== current.claimed_peer_link_id
    ) {
      yield* markUnresolved(
        eventKey,
        "Peer link was re-paired while a remote supervisor delivery claim was outstanding; refusing to probe or cancel under a different peer session.",
      );
      return;
    }
    if (!linkCheck.ok) {
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);
      yield* recordRemoteClaimBackoff(eventKey, nextAttempt, linkCheck.reason);
      return;
    }

    const payload = yield* decodePayloadJson(current.payload_json).pipe(
      mapPersistenceError("Stored supervisor delivery payload could not be decoded."),
    );

    // Recheck authoritative local question/blocked-request status before probing a dispatched remote claim.
    if (
      (current.state === "dispatched" || current.state === "superseding") &&
      (current.event_kind === "question" || current.event_kind === "blocked") &&
      payload.source.environmentId === hereId &&
      payload.requestId !== undefined
    ) {
      const reqCheck = yield* projections
        .getRuntimeRequest(payload.source.threadId, payload.requestId)
        .pipe(
          Effect.asSome,
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "supervisor delivery remote probe request check failed; retaining claim",
              { eventKey, requestId: payload.requestId, cause },
            ).pipe(Effect.as(Option.none())),
          ),
        );
      if (Option.isNone(reqCheck)) {
        const nextAttempt = yield* incrementAttemptPersisted(eventKey);
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          "Could not verify local source request status before remote probe.",
        );
        return;
      }
      if (reqCheck.value === undefined || reqCheck.value.status !== "pending") {
        yield* markCancelling(eventKey, "final");
        const reloaded = yield* queryRowByKey(eventKey);
        if (reloaded === null) return;
        current = reloaded;
      }
    }

    const expectedLinkIdentity = current.claimed_peer_link_id ?? undefined;
    const passRevalidationGate = Effect.fnUntraced(function* (attempt: number) {
      if (payload.source.environmentId !== hereId) return true;
      const read = leadSupervision.getSupervisorForThread(payload.source).pipe(Effect.option);
      let res = yield* read;
      if (Option.isNone(res)) {
        yield* recordRemoteClaimBackoff(eventKey, attempt, "Failed to verify supervision edge.");
        return false;
      }
      if (
        res.value !== null &&
        sameLeadRef(res.value.parentLead, recipient) &&
        (res.value.edge.revalidationPending === true ||
          (res.value.parentActiveBinding !== null &&
            res.value.parentActiveBinding.target.environmentId !== hereId))
      ) {
        const revalExit = yield* Effect.exit(
          leadSupervision.revalidateThreadModes(payload.source.threadId, {
            markPendingBeforeInspect: res.value.edge.revalidationPending === true,
          }),
        );
        if (revalExit._tag === "Failure") {
          yield* recordRemoteClaimBackoff(
            eventKey,
            attempt,
            "Failed to revalidate supervision edge modes.",
          );
          return false;
        }
        res = yield* read;
        if (Option.isNone(res)) {
          yield* recordRemoteClaimBackoff(eventKey, attempt, "Failed to verify supervision edge.");
          return false;
        }
      }
      const latestRow = yield* queryRowByKey(eventKey);
      if (
        latestRow === null ||
        latestRow.state === "cancelling" ||
        latestRow.state === "cancelled"
      ) {
        if (latestRow?.state === "cancelling") {
          yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
        }
        return false;
      }
      const after = res.value;
      if (
        after !== null &&
        sameLeadRef(after.parentLead, recipient) &&
        after.edge.revalidationPending === true
      ) {
        yield* recordRemoteClaimBackoff(eventKey, attempt, "Mode revalidation pending.");
        return false;
      }
      // Preserve already-admitted remote wakes across ordinary worker detachment/reparenting;
      // mode-violation detachment already atomically marked affected rows 'cancelling' above.
      return true;
    });

    /**
     * Sends `t3_lead_wake_cancel` using the highest possibly-admitted generation
     * (`max(claimedGen, uncertain_replacement_generation)`), and if the peer reports a higher
     * superseded generation from a lost replacement reply, follows up once against that generation.
     */
    const cancelRemoteClaimWithEscalation = Effect.fnUntraced(function* (
      reason: LeadWakeCancelReason,
      maxAllowedEscalationGen: number,
    ) {
      let expectedGen = PositiveInt.make(
        Math.max(claimedGen, current.uncertain_replacement_generation ?? 0),
      );
      for (let hop = 0; hop < 2; hop += 1) {
        const cancelExit = yield* Effect.exit(
          sendRemoteCancelCall({
            eventKey: TrimmedNonEmptyString.make(eventKey),
            expectedGeneration: expectedGen,
            target: claimedTarget,
            reason,
            limits: linkCheck.limits,
            expectedLinkIdentity,
          }),
        );
        if (cancelExit._tag === "Failure") {
          return { _tag: "failure" as const, cause: cancelExit.cause };
        }
        const res = cancelExit.value;
        if (
          res.status === "superseded" &&
          res.claimedGeneration !== null &&
          res.claimedGeneration > expectedGen &&
          res.claimedGeneration <= maxAllowedEscalationGen &&
          hop === 0
        ) {
          yield* recordUncertainReplacementGeneration(eventKey, res.claimedGeneration);
          expectedGen = res.claimedGeneration;
          continue;
        }
        return { _tag: "success" as const, res };
      }
      return {
        _tag: "success" as const,
        res: { status: "retained" as const, claimedGeneration: expectedGen },
      };
    });

    const isConfirmedRemoteAbsent = (res: LeadWakeCancelResult): boolean =>
      res.status === "cancelled" || (res.status === "not_found" && res.fenced === true);

    if (current.state === "cancelling") {
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);
      const outcome = yield* cancelRemoteClaimWithEscalation("final", Number.POSITIVE_INFINITY);
      if (outcome._tag === "success") {
        const res = outcome.res;
        if (isConfirmedRemoteAbsent(res)) {
          yield* handleRemoteCancelledResponse(eventKey, claimedGen);
          return;
        }
        if (res.status === "observed") {
          yield* markAcknowledged(eventKey);
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          res.detail ??
            (res.status === "not_found"
              ? "Remote cancellation returned unfenced not_found; retaining cancellation claim."
              : `Remote cancellation returned ${res.status}.`),
        );
        return;
      }
      const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
        outcome.cause,
      );
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        err?.message ?? "Remote wake cancellation failed.",
      );
      return;
    }

    // Lead has been retired (`activeBinding === null`): withdraw/cancel the old remote claim
    // via transfer-scoped `t3_lead_wake_cancel` (NEVER call `t3_lead_wake_deliver` on a retired target)
    // and defer any unobserved wake in `pending` until an active binding exists.
    if (activeBinding === null) {
      const nextAttempt = yield* incrementAttemptPersisted(eventKey);
      const outcome = yield* cancelRemoteClaimWithEscalation("transfer", Number.POSITIVE_INFINITY);
      if (outcome._tag === "success") {
        const res = outcome.res;
        if (res.status === "observed") {
          yield* markAcknowledged(eventKey);
          return;
        }
        if (isConfirmedRemoteAbsent(res)) {
          yield* handleRemoteTransferCancelledResponse(eventKey, claimedGen, {
            expectedStates: ["dispatched", "superseding"],
            lastError: "Supervisor lead retired; wake deferred until rebound.",
          });
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          res.detail ??
            (res.status === "not_found"
              ? "Remote cancellation for retired lead returned unfenced not_found; retaining claim."
              : `Remote cancellation for retired lead returned ${res.status}.`),
        );
        return;
      }
      const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
        outcome.cause,
      );
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        err?.message ?? "Remote wake withdrawal after lead retirement failed.",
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
      // MUST confirm fenced transfer cancellation on old host BEFORE resetting to pending for the new target!
      if (retarget.target.environmentId !== claimedEnvId) {
        const outcome = yield* cancelRemoteClaimWithEscalation("transfer", retarget.generation - 1);
        if (outcome._tag === "success") {
          const res = outcome.res;
          if (res.status === "observed") {
            yield* markAcknowledged(eventKey);
            return;
          }
          if (isConfirmedRemoteAbsent(res)) {
            yield* handleRemoteTransferCancelledResponse(eventKey, claimedGen, {
              expectedStates: ["superseding"],
            });
            return;
          }
          yield* recordRemoteClaimBackoff(
            eventKey,
            nextAttempt,
            res.detail ??
              (res.status === "not_found"
                ? "Remote transfer cancellation returned unfenced not_found; keeping old claim."
                : `Remote cancellation returned ${res.status}; keeping old claim.`),
          );
          return;
        }
        const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
          outcome.cause,
        );
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          err?.message ?? "Remote cancellation before cross-environment transfer failed.",
        );
        return;
      }

      // Same-peer rotation: persist uncertain_replacement_generation BEFORE calling t3_lead_wake_deliver
      // so a lost replacement reply followed by cross-env rotation still cancels up to retarget.generation!
      if (!(yield* passRevalidationGate(nextAttempt))) return;
      const stillMatchesSupersede = yield* leadSupervision.withLock(
        Effect.gen(function* () {
          const rechecked = yield* queryRowByKey(eventKey);
          const recheckedBinding = yield* leadSupervision
            .getActiveBinding(recipient)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (recheckedBinding === undefined) return "retry_later" as const;
          if (
            rechecked === null ||
            rechecked.admission_origin !== "local" ||
            rechecked.state !== "superseding" ||
            rechecked.claimed_generation !== claimedGen ||
            recheckedBinding === null ||
            recheckedBinding.generation !== retarget.generation ||
            recheckedBinding.target.environmentId !== retarget.target.environmentId ||
            recheckedBinding.target.threadId !== retarget.target.threadId
          ) {
            return rechecked !== null &&
              (rechecked.state === "dispatched" ||
                rechecked.state === "superseding" ||
                rechecked.state === "cancelling")
              ? ("drain_again" as const)
              : ("stop" as const);
          }
          return "ok" as const;
        }),
      );
      if (stillMatchesSupersede !== "ok") {
        if (stillMatchesSupersede === "drain_again") {
          yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
        }
        return;
      }
      const supersedeModesOpt = yield* readLocalSourceModes(payload.source);
      if (Option.isNone(supersedeModesOpt)) {
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          "Failed to read local source thread modes before remote superseding.",
        );
        return;
      }
      yield* recordUncertainReplacementGeneration(eventKey, retarget.generation);
      const deliverExit = yield* Effect.exit(
        sendRemoteDeliverCall({
          payload,
          target: retarget.target,
          generation: retarget.generation,
          limits: linkCheck.limits,
          expectedLinkIdentity,
          ...(supersedeModesOpt.value === null
            ? {}
            : {
                requiredRuntimeMode: supersedeModesOpt.value.runtimeMode,
                requiredInteractionMode: supersedeModesOpt.value.interactionMode,
              }),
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
                claimed_peer_link_id = ${linkCheck.peerLinkId},
                delivery_receipt_id = COALESCE(${res.deliveryReceiptId}, delivery_receipt_id),
                pending_retarget_json = NULL,
                cancel_requested_at = NULL,
                cancel_requested_generation = NULL,
                uncertain_replacement_generation = NULL,
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey}
                AND admission_origin = 'local'
                AND state IN ('superseding', 'cancelling')
                AND claimed_generation = ${claimedGen}
            `.pipe(mapPersistenceError("Failed to acknowledge superseded remote delivery."));
          } else {
            yield* markAcknowledged(eventKey, res.deliveryReceiptId);
          }
          return;
        }
        if (res.status === "queued") {
          if (res.claimedGeneration === retarget.generation) {
            // Confirmed replacement admission on the remote host! Atomically advance under lock
            // while preserving any concurrent rotation/cancellation that arrived mid-flight.
            const pollAt = yield* nextPollIso();
            const shouldDrain = yield* leadSupervision.withLock(
              Effect.gen(function* () {
                const latest = yield* queryRowByKey(eventKey);
                if (latest === null || latest.claimed_generation !== claimedGen) return false;
                if (latest.state === "cancelling") {
                  yield* sql`
                    UPDATE shuv_supervisor_deliveries
                    SET claimed_generation = ${retarget.generation},
                      claimed_target_environment_id = ${retarget.target.environmentId},
                      claimed_target_project_id = ${retarget.target.projectId},
                      claimed_target_thread_id = ${retarget.target.threadId},
                      claimed_peer_link_id = ${linkCheck.peerLinkId},
                      delivery_receipt_id = ${res.deliveryReceiptId},
                      uncertain_replacement_generation = NULL,
                      next_retry_at = NULL,
                      updated_at = ${nowIso}
                    WHERE event_key = ${eventKey} AND state = 'cancelling' AND claimed_generation = ${claimedGen}
                  `.pipe(
                    mapPersistenceError("Failed to advance cancelling target after replacement."),
                  );
                  return true;
                }
                if (latest.state === "superseding" && latest.pending_retarget_json !== null) {
                  const latestRetarget = yield* decodePendingRetargetJson(
                    latest.pending_retarget_json,
                  ).pipe(Effect.option);
                  if (
                    Option.isSome(latestRetarget) &&
                    latestRetarget.value.generation > retarget.generation
                  ) {
                    // A newer rotation arrived mid-flight: advance claimed_generation to confirmed replacement, keep 'superseding'!
                    yield* sql`
                      UPDATE shuv_supervisor_deliveries
                      SET claimed_generation = ${retarget.generation},
                        claimed_target_environment_id = ${retarget.target.environmentId},
                        claimed_target_project_id = ${retarget.target.projectId},
                        claimed_target_thread_id = ${retarget.target.threadId},
                        claimed_peer_link_id = ${linkCheck.peerLinkId},
                        delivery_receipt_id = ${res.deliveryReceiptId},
                        uncertain_replacement_generation = NULL,
                        next_retry_at = NULL,
                        updated_at = ${nowIso}
                      WHERE event_key = ${eventKey} AND state = 'superseding' AND claimed_generation = ${claimedGen}
                    `.pipe(
                      mapPersistenceError("Failed to advance superseding claim to replacement."),
                    );
                    return true;
                  }
                  yield* sql`
                    UPDATE shuv_supervisor_deliveries
                    SET state = 'dispatched',
                      claimed_generation = ${retarget.generation},
                      claimed_target_environment_id = ${retarget.target.environmentId},
                      claimed_target_project_id = ${retarget.target.projectId},
                      claimed_target_thread_id = ${retarget.target.threadId},
                      claimed_peer_link_id = ${linkCheck.peerLinkId},
                      delivery_receipt_id = ${res.deliveryReceiptId},
                      pending_retarget_json = NULL,
                      cancel_requested_at = NULL,
                      cancel_requested_generation = NULL,
                      uncertain_replacement_generation = NULL,
                      next_retry_at = ${pollAt},
                      last_error = NULL,
                      updated_at = ${nowIso}
                    WHERE event_key = ${eventKey} AND state = 'superseding' AND claimed_generation = ${claimedGen}
                  `.pipe(
                    mapPersistenceError("Failed to advance claimed generation after replacement."),
                  );
                }
                return false;
              }),
            );
            if (shouldDrain) {
              yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
            }
            return;
          }
          // Retained old-target reply: NEVER advance claimed_generation!
          yield* recordRemoteClaimBackoff(
            eventKey,
            nextAttempt,
            res.detail ??
              "Remote peer retained prior generation; not advancing claimed_generation.",
          );
          return;
        }
        if (res.status === "cancelled") {
          yield* handleRemoteCancelledResponse(eventKey, claimedGen);
          return;
        }
        if (res.status === "blocked") {
          if (res.claimedGeneration === retarget.generation) {
            // Replacement target blocked AFTER old target was provably dead: conditionally block if no newer rotation arrived.
            const shouldDrain = yield* leadSupervision.withLock(
              Effect.gen(function* () {
                const latest = yield* queryRowByKey(eventKey);
                if (latest === null || latest.claimed_generation !== claimedGen) return false;
                if (latest.state === "cancelling") {
                  yield* markCancelled(eventKey, "final");
                  return false;
                }
                if (latest.state === "superseding" && latest.pending_retarget_json !== null) {
                  const latestRetarget = yield* decodePendingRetargetJson(
                    latest.pending_retarget_json,
                  ).pipe(Effect.option);
                  if (
                    Option.isSome(latestRetarget) &&
                    latestRetarget.value.generation > retarget.generation
                  ) {
                    yield* resetToPending(eventKey, { nextRetryAt: null, lastError: null });
                    return true;
                  }
                  const bounded = truncateError(
                    res.detail ?? "Remote replacement target blocked delivery.",
                  );
                  yield* sql`
                    UPDATE shuv_supervisor_deliveries
                    SET state = 'blocked',
                      claimed_generation = ${retarget.generation},
                      claimed_target_environment_id = ${retarget.target.environmentId},
                      claimed_target_project_id = ${retarget.target.projectId},
                      claimed_target_thread_id = ${retarget.target.threadId},
                      pending_retarget_json = NULL,
                      cancel_requested_at = NULL,
                      cancel_requested_generation = NULL,
                      uncertain_replacement_generation = NULL,
                      next_retry_at = NULL,
                      last_error = ${bounded},
                      updated_at = ${nowIso}
                    WHERE event_key = ${eventKey} AND state = 'superseding' AND claimed_generation = ${claimedGen}
                  `.pipe(mapPersistenceError("Failed to block refused replacement target."));
                }
                return false;
              }),
            );
            if (shouldDrain) {
              yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
            }
            return;
          }
          yield* recordRemoteClaimBackoff(
            eventKey,
            nextAttempt,
            res.detail ?? "Remote target reported blocked on prior generation.",
          );
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          nextAttempt,
          res.detail ?? `Remote superseding returned ${res.status}.`,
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
      );
      return;
    }

    // State === "dispatched": probe the original (claimedTarget, claimedGen) until reconciled.
    const isUncertain = current.delivery_receipt_id === null;
    const probeAttempt = isUncertain
      ? yield* incrementAttemptPersisted(eventKey)
      : current.attempt_count;
    if (!(yield* passRevalidationGate(probeAttempt))) return;
    // Recheck claimed binding and delivery row under lock after async revalidation before probing.
    const stillMatchesDispatched = yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const rechecked = yield* queryRowByKey(eventKey);
        const recheckedBinding = yield* leadSupervision
          .getActiveBinding(recipient)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (recheckedBinding === undefined) return "retry_later" as const;
        if (
          rechecked === null ||
          rechecked.admission_origin !== "local" ||
          rechecked.state !== "dispatched" ||
          rechecked.claimed_generation !== claimedGen ||
          rechecked.claimed_target_environment_id !== claimedTarget.environmentId ||
          rechecked.claimed_target_thread_id !== claimedTarget.threadId ||
          recheckedBinding === null ||
          recheckedBinding.generation !== claimedGen ||
          recheckedBinding.target.environmentId !== claimedTarget.environmentId ||
          recheckedBinding.target.threadId !== claimedTarget.threadId
        ) {
          return rechecked !== null &&
            (rechecked.state === "dispatched" ||
              rechecked.state === "superseding" ||
              rechecked.state === "cancelling")
            ? ("drain_again" as const)
            : ("stop" as const);
        }
        return "ok" as const;
      }),
    );
    if (stillMatchesDispatched !== "ok") {
      if (stillMatchesDispatched === "drain_again") {
        yield* Queue.offer(drainSignal, undefined).pipe(Effect.asVoid);
      }
      return;
    }
    const probeModesOpt = yield* readLocalSourceModes(payload.source);
    if (Option.isNone(probeModesOpt)) {
      yield* recordRemoteClaimBackoff(
        eventKey,
        isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey),
        "Failed to read local source thread modes before remote probe.",
      );
      return;
    }
    const probeExit = yield* Effect.exit(
      sendRemoteDeliverCall({
        payload,
        target: claimedTarget,
        generation: claimedGen,
        limits: linkCheck.limits,
        expectedLinkIdentity,
        ...(probeModesOpt.value === null
          ? {}
          : {
              requiredRuntimeMode: probeModesOpt.value.runtimeMode,
              requiredInteractionMode: probeModesOpt.value.interactionMode,
            }),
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
        yield* handleRemoteCancelledResponse(eventKey, claimedGen);
        return;
      }
      if (res.status === "blocked") {
        if (res.claimedGeneration === claimedGen) {
          yield* handleRemoteTerminalRefusal(
            eventKey,
            claimedGen,
            res.detail ?? "Remote supervisor target blocked delivery.",
          );
          return;
        }
        yield* recordRemoteClaimBackoff(
          eventKey,
          isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey),
          res.detail ?? "Remote supervisor target reported blocked on mismatched generation.",
        );
        return;
      }
      const nextAttempt = isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey);
      yield* recordRemoteClaimBackoff(
        eventKey,
        nextAttempt,
        res.detail ?? `Remote wake probe returned ${res.status}.`,
      );
      return;
    }

    const err = extractFailureError<OrchestratorMcpFailure | SupervisorDeliveryError>(
      probeExit.cause,
    );
    if (err?.message.includes("Peer link identity changed")) {
      yield* markUnresolved(eventKey, err.message);
      return;
    }
    const nextAttempt = isUncertain ? probeAttempt : yield* incrementAttemptPersisted(eventKey);
    yield* recordRemoteClaimBackoff(
      eventKey,
      nextAttempt,
      err?.message ?? "Remote wake reconciliation probe failed.",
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
        claimed_target_project_id, claimed_target_thread_id, claimed_peer_link_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        cancel_requested_generation, cancellation_kind, uncertain_replacement_generation,
        required_runtime_mode, required_interaction_mode,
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

  const reconcileBlockedRows = Effect.fnUntraced(function* () {
    yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        yield* sql`
          UPDATE shuv_supervisor_deliveries
          SET state = 'pending',
            claimed_generation = NULL,
            claimed_target_environment_id = NULL,
            claimed_target_project_id = NULL,
            claimed_target_thread_id = NULL,
            claimed_peer_link_id = NULL,
            delivery_receipt_id = NULL,
            pending_retarget_json = NULL,
            cancel_requested_at = NULL,
            cancel_requested_generation = NULL,
            cancellation_kind = NULL,
            uncertain_replacement_generation = NULL,
            next_retry_at = NULL,
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE admission_origin = 'local'
            AND state = 'blocked'
            AND EXISTS (
              SELECT 1
              FROM shuv_lead_bindings b
              WHERE b.home_environment_id = shuv_supervisor_deliveries.recipient_home_environment_id
                AND b.lead_id = shuv_supervisor_deliveries.recipient_lead_id
                AND b.state = 'active'
                AND (
                  (shuv_supervisor_deliveries.claimed_generation IS NOT NULL AND b.generation > shuv_supervisor_deliveries.claimed_generation)
                  OR (shuv_supervisor_deliveries.claimed_generation IS NULL AND b.bound_at > shuv_supervisor_deliveries.updated_at)
                )
            )
        `.pipe(
          mapPersistenceError(
            "Failed to reconcile blocked supervisor deliveries against newer active bindings.",
          ),
        );
      }),
    );
  });

  const drain: SupervisorDelivery["Service"]["drain"] = Effect.fn("SupervisorDelivery.drain")(
    function* () {
      yield* reconcileBlockedRows();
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
            if (existing === null && input.expectedEdgeRevision !== undefined) {
              const currentSup = yield* leadSupervision
                .getSupervisorForThread(input.source)
                .pipe(mapPersistenceError("Failed to verify supervision edge during admission."));
              if (
                currentSup === null ||
                !sameLeadRef(currentSup.parentLead, input.recipient) ||
                currentSup.edge.revision !== input.expectedEdgeRevision
              ) {
                return yield* failDelivery(
                  "request_conflict",
                  "Supervision edge changed or detached before wake admission committed.",
                );
              }
            }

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

  const validateInboundTargetThread = Effect.fnUntraced(function* (
    target: LeadTarget,
    requiredModes?: {
      readonly runtimeMode?: RuntimeMode | undefined;
      readonly interactionMode?: ProviderInteractionMode | undefined;
    },
  ) {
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
    if (
      requiredModes?.runtimeMode !== undefined &&
      isRuntimeModeAbove(requiredModes.runtimeMode, thread.runtimeMode)
    ) {
      return yield* failDelivery(
        "capability_denied",
        "Inbound supervisor wake target thread runs below the supervised source thread's runtime mode.",
        undefined,
        "runtime",
      );
    }
    if (
      requiredModes?.interactionMode !== undefined &&
      isInteractionModeAbove(requiredModes.interactionMode, thread.interactionMode)
    ) {
      return yield* failDelivery(
        "capability_denied",
        "Inbound supervisor wake target thread runs below the supervised source thread's interaction mode.",
        undefined,
        "interaction",
      );
    }
    return thread;
  });

  const commitInboundClaim = Effect.fnUntraced(function* (input: {
    readonly rowKey: TrimmedString;
    readonly state: "acknowledged" | "dispatched" | "blocked" | "cancelled";
    readonly target: LeadTarget;
    readonly generation: PositiveIntValue;
    readonly messageId: MessageId;
    readonly requiredRuntimeMode?: RuntimeMode | undefined;
    readonly requiredInteractionMode?: ProviderInteractionMode | undefined;
    readonly lastError?: string | null | undefined;
    readonly cancellationKind?: LeadWakeCancelReason | null | undefined;
  }) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const boundedError = input.lastError == null ? null : truncateError(input.lastError);
    const reqRuntime = input.requiredRuntimeMode ?? null;
    const reqInteraction = input.requiredInteractionMode ?? null;
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = ${input.state},
        claimed_generation = ${input.generation},
        claimed_target_environment_id = ${hereId},
        claimed_target_project_id = ${input.target.projectId},
        claimed_target_thread_id = ${input.target.threadId},
        delivery_receipt_id = ${input.messageId},
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        cancellation_kind = ${input.state === "cancelled" ? (input.cancellationKind ?? "final") : null},
        required_runtime_mode = COALESCE(${reqRuntime}, required_runtime_mode),
        required_interaction_mode = COALESCE(${reqInteraction}, required_interaction_mode),
        next_retry_at = NULL,
        last_error = ${boundedError},
        updated_at = ${nowIso}
      WHERE event_key = ${input.rowKey} AND admission_origin = 'inbound'
    `.pipe(mapPersistenceError("Failed to commit confirmed inbound supervisor delivery claim."));
  });

  const reconcileInboundTargetAdmission = Effect.fnUntraced(function* (input: {
    readonly targetThreadId: ThreadId;
    readonly messageId: MessageId;
    readonly commandId?: CommandId | undefined;
    readonly requireReceiptWhenMissing?: boolean | undefined;
  }): Effect.fn.Return<
    | "observed"
    | "admitted_queued"
    | "admitted_cancelled"
    | "admitted_unobserved_failed"
    | "uncommitted"
    | "unknown",
    never
  > {
    const threadOpt = yield* projections.findThread(input.targetThreadId).pipe(
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("inbound admission thread lookup failed; treating outcome as unknown", {
          targetThreadId: input.targetThreadId,
          messageId: input.messageId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(threadOpt)) return "unknown";

    if (threadOpt.value !== null) {
      const recordsOpt = yield* projections
        .getThreadRecords(input.targetThreadId, ["messages", "runs"], {
          messageIds: [input.messageId],
        })
        .pipe(
          Effect.asSome,
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "inbound admission records lookup failed; treating outcome as unknown",
              { targetThreadId: input.targetThreadId, messageId: input.messageId, cause },
            ).pipe(Effect.as(Option.none())),
          ),
        );
      if (Option.isNone(recordsOpt)) return "unknown";

      const message = recordsOpt.value.messages.find((c) => c.id === input.messageId);
      const matchingRuns = recordsOpt.value.runs.filter((c) => c.userMessageId === input.messageId);

      if (message?.runId != null) {
        const ownerRun =
          recordsOpt.value.runs.find((c) => c.id === message.runId) ??
          (yield* projections
            .getThreadRecords(input.targetThreadId, ["runs"], { runIds: [message.runId] })
            .pipe(
              Effect.map((rec) => rec.runs[0]),
              Effect.asSome,
              Effect.catchCause(() => Effect.succeedNone),
              Effect.map((opt) => (Option.isSome(opt) ? opt.value : ("read_failed" as const))),
            ));
        if (ownerRun === "read_failed") return "unknown";
        if (ownerRun !== undefined) {
          if (
            isObservedRunStatus(ownerRun.status) ||
            ((ownerRun.status === "failed" || ownerRun.status === "interrupted") &&
              ownerRun.startedAt !== null)
          ) {
            return "observed";
          }
        }
      }

      if (matchingRuns.some((c) => isObservedRunStatus(c.status))) {
        return "observed";
      }

      const run =
        (message?.runId != null
          ? recordsOpt.value.runs.find((c) => c.id === message.runId)
          : undefined) ?? matchingRuns.at(-1);
      if (run !== undefined) {
        if (run.status === "queued") return "admitted_queued";
        if (run.status === "cancelled") return "admitted_cancelled";
        if (run.status === "failed" || run.status === "interrupted") {
          return run.startedAt !== null ? "observed" : "admitted_unobserved_failed";
        }
        return "admitted_queued";
      }
      if (message !== undefined) return "admitted_queued";
    }

    if (input.commandId !== undefined) {
      if (Option.isNone(commandReceipts)) {
        return input.requireReceiptWhenMissing === true ? "unknown" : "uncommitted";
      }
      const receiptOpt = yield* commandReceipts.value.getByCommandId(input.commandId).pipe(
        Effect.asSome,
        Effect.catchCause((cause) =>
          Effect.logWarning(
            "inbound admission receipt lookup failed; treating outcome as unknown",
            {
              commandId: input.commandId,
              cause,
            },
          ).pipe(Effect.as(Option.none())),
        ),
      );
      if (Option.isNone(receiptOpt)) return "unknown";
      return isReceiptUncommitted(receiptOpt.value) ? "uncommitted" : "admitted_queued";
    }
    return "uncommitted";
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
    readonly preservePriorClaim?: boolean | undefined;
    readonly requiredRuntimeMode?: RuntimeMode | undefined;
    readonly requiredInteractionMode?: ProviderInteractionMode | undefined;
  }): Effect.fn.Return<LeadWakeDeliverResult, SupervisorDeliveryError> {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const nextAttempt = input.existingAttemptCount + 1;
    const commandId = wakeCommandId(input.rowKey, input.generation, nextAttempt);
    const messageId = wakeMessageId(input.rowKey, input.generation);
    const reqRuntime = input.requiredRuntimeMode ?? null;
    const reqInteraction = input.requiredInteractionMode ?? null;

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
          cancel_requested_generation,
          required_runtime_mode, required_interaction_mode,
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
          NULL,
          ${reqRuntime}, ${reqInteraction},
          ${nextAttempt}, NULL, NULL,
          ${nowIso}, ${nowIso}
        )
      `.pipe(mapPersistenceError("Failed to persist inbound supervisor delivery claim."));
    } else if (input.preservePriorClaim === true) {
      // Brake Rule 5: retain previous claimed_generation / target / pending_retarget_json until
      // engine.dispatch succeeds or authoritative receipt reconciliation confirms admission,
      // while persisting monotonic attempt_count BEFORE side effects so commandId is never reused.
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET attempt_count = MAX(attempt_count, ${nextAttempt}),
          required_runtime_mode = COALESCE(${reqRuntime}, required_runtime_mode),
          required_interaction_mode = COALESCE(${reqInteraction}, required_interaction_mode),
          updated_at = ${nowIso}
        WHERE event_key = ${input.rowKey} AND admission_origin = 'inbound'
      `.pipe(mapPersistenceError("Failed to persist inbound replacement attempt count."));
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
          cancel_requested_generation = NULL,
          cancellation_kind = NULL,
          required_runtime_mode = COALESCE(${reqRuntime}, required_runtime_mode),
          required_interaction_mode = COALESCE(${reqInteraction}, required_interaction_mode),
          attempt_count = ${nextAttempt},
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ${nowIso}
        WHERE event_key = ${input.rowKey} AND admission_origin = 'inbound'
      `.pipe(mapPersistenceError("Failed to advance inbound supervisor delivery claim."));
    }

    const minModeRefused = yield* Ref.make<"runtime" | "interaction" | undefined>(undefined);
    const dispatchEffect = engine.dispatch({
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
    });
    const dispatchExit = yield* Effect.exit(
      input.requiredRuntimeMode === undefined && input.requiredInteractionMode === undefined
        ? dispatchEffect
        : dispatchEffect.pipe(
            Effect.provideService(DispatchMinTargetModes, {
              runtimeMode: input.requiredRuntimeMode,
              interactionMode: input.requiredInteractionMode,
              refused: minModeRefused,
            }),
          ),
    );

    if (dispatchExit._tag === "Success") {
      const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
      const isObserved = dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status);
      if (input.preservePriorClaim === true) {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: isObserved ? "acknowledged" : "dispatched",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
        });
      } else if (isObserved) {
        yield* markAcknowledged(input.rowKey);
      }
      return {
        status: isObserved ? "observed" : "queued",
        deliveryReceiptId: messageId,
        claimedGeneration: input.generation,
      };
    }

    const err = extractFailureError<Orchestrator.OrchestratorV2Error>(dispatchExit.cause);
    const minModeShortfall = yield* Ref.get(minModeRefused);
    if (minModeShortfall !== undefined) {
      const detail =
        err?.message ??
        "Inbound supervisor wake target thread downgraded below required mode under dispatch lock.";
      if (input.preservePriorClaim === true) {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "blocked",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
          lastError: detail,
        });
      } else {
        yield* markBlocked(input.rowKey, detail);
      }
      return yield* failDelivery("capability_denied", detail, err, minModeShortfall);
    }
    if (err !== undefined && isTerminalLocalDispatchError(err)) {
      if (input.preservePriorClaim === true) {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "blocked",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
          lastError: err.message,
        });
      } else {
        yield* markBlocked(input.rowKey, err.message);
      }
      if (isModeEscalationLocalDispatchError(err)) {
        const modeRefusal =
          err._tag === "OrchestratorThreadAboveModeLimitError" && err.mode === "interaction"
            ? ("interaction" as const)
            : ("runtime" as const);
        return yield* failDelivery("capability_denied", err.message, err, modeRefusal);
      }
      return {
        status: "blocked",
        deliveryReceiptId: messageId,
        claimedGeneration: input.generation,
        detail: truncateError(err.message),
      };
    }

    if (input.preservePriorClaim === true) {
      // Reconcile replacement target admission before deciding whether to advance claimed_generation!
      const admission = yield* reconcileInboundTargetAdmission({
        targetThreadId: input.target.threadId,
        messageId,
        commandId,
        requireReceiptWhenMissing: true,
      });
      if (admission === "observed") {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "acknowledged",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
        });
        return {
          status: "observed",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
        };
      }
      if (admission === "admitted_queued") {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "dispatched",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
        });
        return {
          status: "queued",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
        };
      }
      if (admission === "admitted_cancelled") {
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "cancelled",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
        });
        return {
          status: "cancelled",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
        };
      }
      if (admission === "admitted_unobserved_failed") {
        const failDetail = "Inbound supervisor wake queued run failed before starting.";
        yield* commitInboundClaim({
          rowKey: input.rowKey,
          state: "blocked",
          target: input.target,
          generation: input.generation,
          messageId,
          requiredRuntimeMode: input.requiredRuntimeMode,
          requiredInteractionMode: input.requiredInteractionMode,
          lastError: failDetail,
        });
        return {
          status: "blocked",
          deliveryReceiptId: messageId,
          claimedGeneration: input.generation,
          detail: truncateError(failDetail),
        };
      }
      // Uncommitted or unknown: retain prior claim and durable replacement intent intact!
      const failIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const boundedErr = truncateError(
        err?.message ?? "Inbound supervisor wake replacement dispatch failed.",
      );
      yield* sql`
        UPDATE shuv_supervisor_deliveries
        SET last_error = ${boundedErr}, updated_at = ${failIso}
        WHERE event_key = ${input.rowKey} AND admission_origin = 'inbound'
      `.pipe(mapPersistenceError("Failed to record inbound replacement dispatch error."));
      return yield* failDelivery(
        "persistence_error",
        err?.message ?? "Inbound supervisor wake replacement dispatch failed.",
        err,
      );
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
      if (reconciled === "uncommitted" || reconciled === "unobserved_failed") {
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
    if (input.authorizeCancelTarget)
      input = { ...input, authorizeTarget: input.authorizeCancelTarget };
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
    const requiredModes =
      input.requiredRuntimeMode === undefined && input.requiredInteractionMode === undefined
        ? undefined
        : {
            runtimeMode: input.requiredRuntimeMode,
            interactionMode: input.requiredInteractionMode,
          };

    return yield* deliveryLocks.withLock(
      rowKey,
      Effect.gen(function* () {
        const existing = yield* queryRowByKey(rowKey);
        const fence = yield* queryInboundFence(rowKey);

        // Enforce durable generation-scoped cancellation fence BEFORE dispatching any delayed/stale wake!
        if (fence !== null) {
          const fencedGen = PositiveInt.make(fence.fenced_generation);
          const existingReceipt =
            existing === null || existing.delivery_receipt_id === null
              ? null
              : TrimmedNonEmptyString.make(existing.delivery_receipt_id);
          if (fence.reason === "final") {
            return {
              status: "cancelled",
              deliveryReceiptId: existingReceipt,
              claimedGeneration:
                existing?.claimed_generation == null
                  ? fencedGen
                  : PositiveInt.make(existing.claimed_generation),
            } satisfies LeadWakeDeliverResult;
          }
          if (input.generation <= fence.fenced_generation) {
            return {
              status: "cancelled",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: fencedGen,
            } satisfies LeadWakeDeliverResult;
          }
        }

        if (existing === null) {
          yield* validateInboundTargetThread(input.target, requiredModes);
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
            requiredRuntimeMode: input.requiredRuntimeMode,
            requiredInteractionMode: input.requiredInteractionMode,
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

        const maxRt = (a?: RuntimeMode | null, b?: RuntimeMode | null) =>
          !a ? (b ?? undefined) : b && isRuntimeModeAbove(b, a) ? b : a;
        const resolveEffectiveRequiredModes = (retarget?: PendingRetarget) => {
          const runtimeMode = maxRt(
            retarget?.requiredRuntimeMode,
            maxRt(input.requiredRuntimeMode, existing.required_runtime_mode),
          );
          const interactionMode =
            retarget?.requiredInteractionMode === "default" ||
            input.requiredInteractionMode === "default" ||
            existing.required_interaction_mode === "default"
              ? ("default" as const)
              : (retarget?.requiredInteractionMode ??
                input.requiredInteractionMode ??
                existing.required_interaction_mode ??
                undefined);
          return runtimeMode === undefined && interactionMode === undefined
            ? undefined
            : { runtimeMode, interactionMode };
        };

        const makeRetarget = (
          generation: PositiveIntValue,
          target: LeadTarget,
          prior?: PendingRetarget,
        ): PendingRetarget => {
          const modes = resolveEffectiveRequiredModes(prior);
          return {
            generation,
            target,
            ...(modes?.runtimeMode === undefined ? {} : { requiredRuntimeMode: modes.runtimeMode }),
            ...(modes?.interactionMode === undefined
              ? {}
              : { requiredInteractionMode: modes.interactionMode }),
          };
        };

        const tryCommitExistingReplacement = Effect.fnUntraced(function* (
          target: LeadTarget,
          generation: PositiveIntValue,
          attemptCount: number,
          modes?: {
            readonly runtimeMode?: RuntimeMode | undefined;
            readonly interactionMode?: ProviderInteractionMode | undefined;
          },
        ): Effect.fn.Return<
          LeadWakeDeliverResult | "not_admitted" | "unknown",
          SupervisorDeliveryError
        > {
          const messageId = wakeMessageId(rowKey, generation);
          const admission = yield* reconcileInboundTargetAdmission({
            targetThreadId: target.threadId,
            messageId,
            commandId:
              attemptCount > 0 ? wakeCommandId(rowKey, generation, attemptCount) : undefined,
          });
          if (admission === "unknown") return "unknown";
          if (admission === "observed") {
            yield* commitInboundClaim({
              rowKey,
              state: "acknowledged",
              target,
              generation,
              messageId,
              requiredRuntimeMode: modes?.runtimeMode,
              requiredInteractionMode: modes?.interactionMode,
            });
            return {
              status: "observed",
              deliveryReceiptId: messageId,
              claimedGeneration: generation,
            };
          }
          if (admission === "admitted_queued") {
            yield* commitInboundClaim({
              rowKey,
              state: "dispatched",
              target,
              generation,
              messageId,
              requiredRuntimeMode: modes?.runtimeMode,
              requiredInteractionMode: modes?.interactionMode,
            });
            return {
              status: "queued",
              deliveryReceiptId: messageId,
              claimedGeneration: generation,
            };
          }
          if (admission === "admitted_cancelled") {
            yield* commitInboundClaim({
              rowKey,
              state: "cancelled",
              target,
              generation,
              messageId,
              requiredRuntimeMode: modes?.runtimeMode,
              requiredInteractionMode: modes?.interactionMode,
            });
            return {
              status: "cancelled",
              deliveryReceiptId: messageId,
              claimedGeneration: generation,
            };
          }
          if (admission === "admitted_unobserved_failed") {
            const failDetail = "Inbound supervisor wake queued run failed before starting.";
            yield* commitInboundClaim({
              rowKey,
              state: "blocked",
              target,
              generation,
              messageId,
              requiredRuntimeMode: modes?.runtimeMode,
              requiredInteractionMode: modes?.interactionMode,
              lastError: failDetail,
            });
            return {
              status: "blocked",
              deliveryReceiptId: messageId,
              claimedGeneration: generation,
              detail: truncateError(failDetail),
            };
          }
          return "not_admitted";
        });

        // Unified superseding execution path: reconcile any crashed replacement admission first,
        // cancel the prior target if still active, then validate & dispatch replacement while retaining prior claim until confirmed.
        const runInboundSuperseding = Effect.fnUntraced(function* (
          row: DeliveryRow,
          retarget: PendingRetarget,
          options?: { readonly priorAlreadyDead?: boolean | undefined },
        ): Effect.fn.Return<LeadWakeDeliverResult, SupervisorDeliveryError> {
          const oldReceipt =
            row.delivery_receipt_id === null
              ? null
              : TrimmedNonEmptyString.make(row.delivery_receipt_id);
          const oldGen =
            row.claimed_generation === null ? null : PositiveInt.make(row.claimed_generation);
          const retargetModes = resolveEffectiveRequiredModes(retarget);

          const preCommitted = yield* tryCommitExistingReplacement(
            retarget.target,
            retarget.generation,
            row.attempt_count,
            retargetModes,
          );
          if (preCommitted === "unknown") {
            return {
              status: "queued",
              deliveryReceiptId: oldReceipt,
              claimedGeneration: oldGen,
            };
          }
          if (preCommitted !== "not_admitted") return preCommitted;

          if (options?.priorAlreadyDead !== true) {
            if (row.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
              yield* input.authorizeTarget(ThreadId.make(row.claimed_target_thread_id));
            }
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
          }

          // Old target is provably dead -> validate replacement target; if refused, commit blocked at retarget.generation.
          const validateExit = yield* Effect.exit(
            validateInboundTargetThread(retarget.target, retargetModes),
          );
          if (validateExit._tag === "Failure") {
            const valErr = extractFailureError<SupervisorDeliveryError>(validateExit.cause);
            if (
              valErr !== undefined &&
              (valErr.reason === "target_unavailable" || valErr.reason === "capability_denied")
            ) {
              const blockedMessageId = wakeMessageId(rowKey, retarget.generation);
              yield* commitInboundClaim({
                rowKey,
                state: "blocked",
                target: retarget.target,
                generation: retarget.generation,
                messageId: blockedMessageId,
                requiredRuntimeMode: retargetModes?.runtimeMode,
                requiredInteractionMode: retargetModes?.interactionMode,
                lastError: valErr.detail,
              });
              return {
                status: "blocked",
                deliveryReceiptId: blockedMessageId,
                claimedGeneration: retarget.generation,
                detail: valErr.detail,
              };
            }
            return yield* Effect.failCause(validateExit.cause);
          }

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
            preservePriorClaim: true,
            requiredRuntimeMode: retargetModes?.runtimeMode,
            requiredInteractionMode: retargetModes?.interactionMode,
          });
        });

        // Terminal states: NEVER resurrect acknowledged or final-cancelled rows!
        if (existing.state === "acknowledged") {
          return {
            status: "observed",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }
        if (existing.state === "cancelled") {
          // A `transfer` cancellation only fenced `<= existingGen` (e.g. A -> B -> A before observation).
          // Persist superseding intent BEFORE dispatching the higher-generation returning wake!
          if (
            existing.cancellation_kind === "transfer" &&
            (existingGen === null || input.generation > existingGen)
          ) {
            yield* validateInboundTargetThread(input.target, resolveEffectiveRequiredModes());
            const retarget = makeRetarget(input.generation, input.target);
            yield* markSuperseding(rowKey, retarget);
            const updatedRow = (yield* queryRowByKey(rowKey)) ?? existing;
            return yield* runInboundSuperseding(updatedRow, retarget, { priorAlreadyDead: true });
          }
          return {
            status: "cancelled",
            deliveryReceiptId: existingReceipt,
            claimedGeneration: existingGen,
          } satisfies LeadWakeDeliverResult;
        }
        if (existing.state === "blocked") {
          if (existingGen === null || input.generation <= existingGen) {
            return {
              status: "blocked",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
              ...(existing.last_error === null
                ? {}
                : { detail: TrimmedNonEmptyString.make(existing.last_error) }),
            } satisfies LeadWakeDeliverResult;
          }
          // Strictly higher generation (even rebound to the SAME thread) revalidates and dispatches via superseding!
          // If still refused, commit blocked at input.generation so the sender does not infinite-backoff.
          const effModes = resolveEffectiveRequiredModes();
          const validateExit = yield* Effect.exit(
            validateInboundTargetThread(input.target, effModes),
          );
          if (validateExit._tag === "Failure") {
            const valErr = extractFailureError<SupervisorDeliveryError>(validateExit.cause);
            if (
              valErr !== undefined &&
              (valErr.reason === "target_unavailable" || valErr.reason === "capability_denied")
            ) {
              const blockedMessageId = wakeMessageId(rowKey, input.generation);
              yield* commitInboundClaim({
                rowKey,
                state: "blocked",
                target: input.target,
                generation: input.generation,
                messageId: blockedMessageId,
                requiredRuntimeMode: effModes?.runtimeMode,
                requiredInteractionMode: effModes?.interactionMode,
                lastError: valErr.detail,
              });
              return {
                status: "blocked",
                deliveryReceiptId: blockedMessageId,
                claimedGeneration: input.generation,
                detail: valErr.detail,
              } satisfies LeadWakeDeliverResult;
            }
            return yield* Effect.failCause(validateExit.cause);
          }
          const retarget = makeRetarget(input.generation, input.target);
          yield* markSuperseding(rowKey, retarget);
          const updatedRow = (yield* queryRowByKey(rowKey)) ?? existing;
          return yield* runInboundSuperseding(updatedRow, retarget, { priorAlreadyDead: true });
        }
        if (existing.state === "cancelling") {
          if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
            yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
          }
          const cancelOutcome = yield* reconcileLocalDispatchedRowLocked(existing, null, {
            forceCancelIfQueued: true,
            allowResetToPending: false,
            skipMarkCancelled: true,
            reportUncommitted: true,
          });
          if (cancelOutcome === "acknowledged") {
            return {
              status: "observed",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
            } satisfies LeadWakeDeliverResult;
          }
          if (
            cancelOutcome === "cancelled" ||
            cancelOutcome === "uncommitted" ||
            cancelOutcome === "unobserved_failed"
          ) {
            const reason: LeadWakeCancelReason = existing.cancellation_kind ?? "final";
            const effectiveCancelGen = Math.max(
              existing.claimed_generation ?? 0,
              existing.cancel_requested_generation ?? 0,
            );
            const fenceGen =
              effectiveCancelGen > 0 ? PositiveInt.make(effectiveCancelGen) : input.generation;
            yield* upsertInboundFence({
              rowKey,
              peerSessionId: input.peerSessionId,
              eventKey: input.wake.eventKey,
              generation: fenceGen,
              reason,
            });
            yield* markCancelled(rowKey, reason);
            if (
              reason === "transfer" &&
              effectiveCancelGen > 0 &&
              input.generation > effectiveCancelGen
            ) {
              yield* validateInboundTargetThread(input.target, resolveEffectiveRequiredModes());
              const retarget = makeRetarget(input.generation, input.target);
              yield* markSuperseding(rowKey, retarget);
              const updatedRow = (yield* queryRowByKey(rowKey)) ?? existing;
              return yield* runInboundSuperseding(updatedRow, retarget, { priorAlreadyDead: true });
            }
            return {
              status: "cancelled",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: fenceGen,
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
            (input.target.threadId !== retarget.target.threadId ||
              input.target.projectId !== retarget.target.projectId)
          ) {
            return yield* failDelivery(
              "request_conflict",
              "Conflicting target thread or project for same superseding generation.",
            );
          }
          let activeRow = existing;
          let priorAlreadyDead = false;
          if (input.generation > retarget.generation) {
            // Check if the prior retarget already committed before overwriting pending_retarget_json,
            // and handle each committed status explicitly so we never fall through with a non-superseding row.
            const prevCommitted = yield* tryCommitExistingReplacement(
              retarget.target,
              retarget.generation,
              existing.attempt_count,
              resolveEffectiveRequiredModes(retarget),
            );
            if (prevCommitted === "unknown") {
              return {
                status: "queued",
                deliveryReceiptId: existingReceipt,
                claimedGeneration: existingGen,
              } satisfies LeadWakeDeliverResult;
            }
            const nextModes = resolveEffectiveRequiredModes(retarget);
            if (prevCommitted !== "not_admitted") {
              switch (prevCommitted.status) {
                case "observed":
                case "superseded":
                  return prevCommitted;
                case "queued": {
                  yield* validateInboundTargetThread(input.target, nextModes);
                  if (input.authorizeTarget !== undefined) {
                    yield* input.authorizeTarget(retarget.target.threadId);
                  }
                  retarget = makeRetarget(input.generation, input.target, retarget);
                  yield* markSuperseding(rowKey, retarget);
                  const reloaded = yield* queryRowByKey(rowKey);
                  if (reloaded !== null) activeRow = reloaded;
                  break;
                }
                case "cancelled":
                case "blocked": {
                  yield* validateInboundTargetThread(input.target, nextModes);
                  retarget = makeRetarget(input.generation, input.target, retarget);
                  yield* markSuperseding(rowKey, retarget);
                  const reloaded = yield* queryRowByKey(rowKey);
                  if (reloaded !== null) activeRow = reloaded;
                  priorAlreadyDead = true;
                  break;
                }
              }
            } else {
              yield* validateInboundTargetThread(input.target, nextModes);
              retarget = makeRetarget(input.generation, input.target, retarget);
              yield* markSuperseding(rowKey, retarget);
              const reloaded = yield* queryRowByKey(rowKey);
              if (reloaded !== null) activeRow = reloaded;
            }
          } else {
            const n = makeRetarget(retarget.generation, retarget.target, retarget);
            if (
              n.requiredRuntimeMode !== retarget.requiredRuntimeMode ||
              n.requiredInteractionMode !== retarget.requiredInteractionMode
            )
              yield* markSuperseding(rowKey, (retarget = n));
          }
          return yield* runInboundSuperseding(activeRow, retarget, { priorAlreadyDead });
        }

        // Case 2: Pending inbound row (previous dispatch failed before commit; attempt_count preserved!).
        // Same-generation retries MUST match identical (target_thread_id, target_project_id).
        if (existing.state === "pending") {
          if (
            existingGen === input.generation &&
            ((existing.claimed_target_thread_id !== null &&
              existing.claimed_target_thread_id !== input.target.threadId) ||
              (existing.claimed_target_project_id !== null &&
                existing.claimed_target_project_id !== input.target.projectId))
          ) {
            return yield* failDelivery(
              "request_conflict",
              "Inbound supervisor wake generation was already claimed for a different target thread or project.",
            );
          }
          const isHigherGenReplacement = existingGen !== null && input.generation > existingGen;
          if (isHigherGenReplacement) {
            yield* validateInboundTargetThread(input.target, resolveEffectiveRequiredModes());
            const retarget = makeRetarget(input.generation, input.target);
            yield* markSuperseding(rowKey, retarget);
            const updatedRow = (yield* queryRowByKey(rowKey)) ?? existing;
            return yield* runInboundSuperseding(updatedRow, retarget, { priorAlreadyDead: true });
          }
          const effModes = resolveEffectiveRequiredModes();
          yield* validateInboundTargetThread(input.target, effModes);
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
            preservePriorClaim: false,
            requiredRuntimeMode: effModes?.runtimeMode,
            requiredInteractionMode: effModes?.interactionMode,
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
          if (outcome === "unobserved_failed") {
            const failDetail = "Inbound supervisor wake queued run failed before starting.";
            yield* markBlocked(rowKey, failDetail);
            return {
              status: "blocked",
              deliveryReceiptId: existingReceipt,
              claimedGeneration: existingGen,
              detail: truncateError(failDetail),
            } satisfies LeadWakeDeliverResult;
          }
          const effModes = resolveEffectiveRequiredModes();
          if (effModes)
            yield* sql`UPDATE shuv_supervisor_deliveries SET required_runtime_mode = ${effModes.runtimeMode ?? null}, required_interaction_mode = ${effModes.interactionMode ?? null} WHERE event_key = ${rowKey} AND (required_runtime_mode IS NOT ${effModes.runtimeMode ?? null} OR required_interaction_mode IS NOT ${effModes.interactionMode ?? null})`.pipe(
              mapPersistenceError("Failed to persist strengthened inbound required modes."),
            );
          if (outcome === "uncommitted") {
            yield* validateInboundTargetThread(input.target, effModes);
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
              requiredRuntimeMode: effModes?.runtimeMode,
              requiredInteractionMode: effModes?.interactionMode,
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
        yield* validateInboundTargetThread(input.target, resolveEffectiveRequiredModes());
        if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
          yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
        }
        const retarget = makeRetarget(input.generation, input.target);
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

    const cancelReason: LeadWakeCancelReason = input.reason ?? "final";
    const rowKey = inboundSupervisorWakeRowKey(input.peerSessionId, input.eventKey);
    return yield* deliveryLocks.withLock(
      rowKey,
      Effect.gen(function* () {
        let existing = yield* queryRowByKey(rowKey);
        if (existing === null) {
          // Persist durable generation-scoped tombstone/fence BEFORE confirming absence
          // so any delayed in-flight t3_lead_wake_deliver at <= expectedGeneration is rejected.
          yield* upsertInboundFence({
            rowKey,
            peerSessionId: input.peerSessionId,
            eventKey: input.eventKey,
            generation: input.expectedGeneration,
            reason: cancelReason,
          });
          return {
            status: "not_found",
            claimedGeneration: input.expectedGeneration,
            fenced: true,
          } satisfies LeadWakeCancelResult;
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

        // If superseding crashed after dispatching retarget but before committing claimed_generation,
        // reconcile retarget admission BEFORE deciding whether expectedGeneration covers it.
        if (existing.state === "superseding" && existing.pending_retarget_json !== null) {
          const retarget = yield* decodePendingRetargetJson(existing.pending_retarget_json).pipe(
            mapPersistenceError("Failed to decode inbound pending_retarget_json on cancel."),
          );
          const retargetMessageId = wakeMessageId(rowKey, retarget.generation);
          const admission = yield* reconcileInboundTargetAdmission({
            targetThreadId: retarget.target.threadId,
            messageId: retargetMessageId,
            commandId:
              existing.attempt_count > 0
                ? wakeCommandId(rowKey, retarget.generation, existing.attempt_count)
                : undefined,
          });
          if (admission === "unknown") {
            return {
              status: "retained",
              claimedGeneration:
                existing.claimed_generation === null
                  ? null
                  : PositiveInt.make(existing.claimed_generation),
            } satisfies LeadWakeCancelResult;
          }
          if (admission === "observed") {
            yield* commitInboundClaim({
              rowKey,
              state: "acknowledged",
              target: retarget.target,
              generation: retarget.generation,
              messageId: retargetMessageId,
              requiredRuntimeMode: retarget.requiredRuntimeMode,
              requiredInteractionMode: retarget.requiredInteractionMode,
            });
            return {
              status: "observed",
              claimedGeneration: retarget.generation,
            } satisfies LeadWakeCancelResult;
          }
          if (admission === "admitted_queued") {
            yield* commitInboundClaim({
              rowKey,
              state: "dispatched",
              target: retarget.target,
              generation: retarget.generation,
              messageId: retargetMessageId,
              requiredRuntimeMode: retarget.requiredRuntimeMode,
              requiredInteractionMode: retarget.requiredInteractionMode,
            });
            const reloaded = yield* queryRowByKey(rowKey);
            if (reloaded !== null) existing = reloaded;
          } else if (admission === "admitted_cancelled") {
            yield* commitInboundClaim({
              rowKey,
              state: "cancelled",
              target: retarget.target,
              generation: retarget.generation,
              messageId: retargetMessageId,
              requiredRuntimeMode: retarget.requiredRuntimeMode,
              requiredInteractionMode: retarget.requiredInteractionMode,
            });
            const reloaded = yield* queryRowByKey(rowKey);
            if (reloaded !== null) existing = reloaded;
          } else if (admission === "admitted_unobserved_failed") {
            yield* commitInboundClaim({
              rowKey,
              state: "blocked",
              target: retarget.target,
              generation: retarget.generation,
              messageId: retargetMessageId,
              requiredRuntimeMode: retarget.requiredRuntimeMode,
              requiredInteractionMode: retarget.requiredInteractionMode,
              lastError: "Inbound supervisor wake queued run failed before starting.",
            });
            const reloaded = yield* queryRowByKey(rowKey);
            if (reloaded !== null) existing = reloaded;
          }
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
        const fencedGeneration = Math.max(
          existingGen ?? 0,
          existing.cancel_requested_generation ?? 0,
          input.expectedGeneration,
        );
        if (existing.state === "cancelled") {
          yield* upsertInboundFence({
            rowKey,
            peerSessionId: input.peerSessionId,
            eventKey: input.eventKey,
            generation: fencedGeneration,
            reason: cancelReason,
          });
          if (cancelReason === "final" && existing.cancellation_kind !== "final") {
            yield* markCancelled(rowKey, "final");
          }
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
            fenced: true,
          } satisfies LeadWakeCancelResult;
        }
        if (existing.state === "pending" || existing.state === "blocked") {
          yield* upsertInboundFence({
            rowKey,
            peerSessionId: input.peerSessionId,
            eventKey: input.eventKey,
            generation: fencedGeneration,
            reason: cancelReason,
          });
          yield* markCancelled(rowKey, cancelReason);
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
            fenced: true,
          } satisfies LeadWakeCancelResult;
        }

        // Re-authorize existing claimed target before attempting cancellation.
        if (existing.claimed_target_thread_id !== null && input.authorizeTarget !== undefined) {
          yield* input.authorizeTarget(ThreadId.make(existing.claimed_target_thread_id));
        }

        // Persist explicit cancellation intent AND requested generation fence BEFORE cancelling the queued run.
        yield* markCancelling(rowKey, cancelReason, fencedGeneration);
        const current = (yield* queryRowByKey(rowKey)) ?? existing;
        const outcome = yield* reconcileLocalDispatchedRowLocked(current, null, {
          forceCancelIfQueued: true,
          allowResetToPending: false,
          skipMarkCancelled: true,
          reportUncommitted: true,
        });
        if (outcome === "acknowledged") {
          return {
            status: "observed",
            claimedGeneration: existingGen,
          } satisfies LeadWakeCancelResult;
        }
        if (
          outcome === "cancelled" ||
          outcome === "uncommitted" ||
          outcome === "unobserved_failed"
        ) {
          const effectiveReason: LeadWakeCancelReason =
            current.cancellation_kind === "final" || cancelReason === "final"
              ? "final"
              : "transfer";
          const effectiveFencedGeneration = Math.max(
            existingGen ?? 0,
            current.cancel_requested_generation ?? 0,
            fencedGeneration,
          );
          yield* upsertInboundFence({
            rowKey,
            peerSessionId: input.peerSessionId,
            eventKey: input.eventKey,
            generation: effectiveFencedGeneration,
            reason: effectiveReason,
          });
          yield* markCancelled(rowKey, effectiveReason);
          return {
            status: "cancelled",
            claimedGeneration: existingGen,
            fenced: true,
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
                if (
                  outcome === "cancelled" ||
                  outcome === "uncommitted" ||
                  outcome === "unobserved_failed"
                ) {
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

  const enqueueIgnoringConflict = (input: EnqueueSupervisorWakeInput, rev?: number) =>
    enqueueWake(rev === undefined ? input : { ...input, expectedEdgeRevision: rev }).pipe(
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
    readonly expectedEdgeRevision?: number | undefined;
  }) {
    const { child, request, runId, supervisorLead, expectedEdgeRevision } = input;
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
    yield* enqueueIgnoringConflict({
      ...buildQuestionWake({
        recipient: supervisorLead,
        source: { environmentId: hereId, threadId: child.id },
        request,
        runId: effectiveRunId,
        taskId,
        taskLabel,
      }),
      ...(expectedEdgeRevision === undefined ? {} : { expectedEdgeRevision }),
    });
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
    expectedEdgeRevision?: number,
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
      ...(expectedEdgeRevision === undefined ? {} : { expectedEdgeRevision }),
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
        expectedEdgeRevision: supervisor.edge.revision,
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
              yield* enqueueWorkerRunCompletion(
                thread,
                event.payload,
                supervisor.parentLead,
                supervisor.edge.revision,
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
          .pipe(mapPersistenceError("Failed to resolve supervisor for terminal task."));
        if (supervisor === null) return;

        // Cancel ONLY question wakes belonging to THIS settled task's runs/nodes.
        yield* cancelTaskOwnedQuestionWakes(task, sourceRef);

        if (task.cancelledRunId !== undefined && task.status === "interrupted") return;

        yield* enqueueIgnoringConflict({
          ...buildTaskCompletionWake({
            recipient: supervisor.parentLead,
            source: sourceRef,
            task,
          }),
          expectedEdgeRevision: supervisor.edge.revision,
        });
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
          expectedEdgeRevision: supervisor.edge.revision,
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
      const rev = target.revision;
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
            target.revision,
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
          target.revision,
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
        yield* enqueueWorkerRunCompletion(child, latestRun, target.parentLead, rev).pipe(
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
            expectedEdgeRevision: target.revision,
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
      yield* leadSupervision.registerRetirementHook(fenceRetirementInLock);
      yield* leadSupervision.registerModeDetachHook(fenceModeDetachInLock);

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
        claimed_target_project_id, claimed_target_thread_id, claimed_peer_link_id,
        delivery_receipt_id, pending_retarget_json, cancel_requested_at,
        cancel_requested_generation, cancellation_kind, uncertain_replacement_generation,
        required_runtime_mode, required_interaction_mode,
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
