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
  type LeadTarget,
  type SupervisorDeliveryAdmissionOrigin,
  type SupervisorDeliveryRecord,
  type SupervisorDeliveryState,
  type SupervisorWakeDeliverInput,
  SupervisorWakeDeliverResult,
  type SupervisorWakeKind,
  SupervisorWakePayload,
  buildTaskCompletionSupervisorWake,
  canonicalWakePayloadFingerprint,
  inboundSupervisorWakeRowKey,
  isCanonicalSupervisorWakeEventKey,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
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

export interface AcceptInboundWakeOptions {
  /** Cryptographically authenticated OAuth peer link session ID from EnvironmentAuth. */
  readonly peerSessionId: string;
  readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  /** Re-authorizes a previously claimed local target thread before cancelling it for a higher generation. */
  readonly authorizeExistingTarget?: (
    targetThreadId: ThreadId,
  ) => Effect.Effect<void, SupervisorDeliveryError>;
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

const wakeMessageId = (rowKey: string, generation: number): MessageId =>
  MessageId.make(`message:supervisor-wake:${wakeHash(rowKey)}:g${generation}`);

const wakeCancelCommandId = (rowKey: string, generation: number, runId: RunId): CommandId =>
  CommandId.make(`server:supervisor-wake-cancel:${wakeHash(rowKey)}:g${generation}:${runId}`);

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
    readonly acceptInboundWake: (
      input: SupervisorWakeDeliverInput,
      options: AcceptInboundWakeOptions,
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
      admissionOrigin: row.admission_origin,
      inboundPeerSessionId:
        row.inbound_peer_session_id === null
          ? null
          : TrimmedNonEmptyString.make(row.inbound_peer_session_id),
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
      SET state = 'acknowledged', next_retry_at = NULL, last_error = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const markCancelled = Effect.fnUntraced(function* (rowKey: string) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled', next_retry_at = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched')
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
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state = 'dispatched' AND admission_origin = 'local'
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
      SET state = 'pending',
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_project_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending', 'dispatched') AND admission_origin = 'local'
    `.pipe(mapPersistenceError("Failed to schedule supervisor delivery retry."));
  });

  const scheduleDispatchedRemoteRetry = Effect.fnUntraced(function* (
    rowKey: string,
    generation: number,
    attemptCount: number,
    errorMessage: string,
    updateClaim?: { readonly target: LeadTarget; readonly generation: PositiveInteger },
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const bounded = truncateError(errorMessage);
    if (attemptCount >= MAX_DELIVERY_ATTEMPTS) {
      yield* markBlocked(rowKey, `Remote delivery exhausted observation retries: ${bounded}`);
      return;
    }
    const nextRetryAt = yield* nextBackoffIso(attemptCount);
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET attempt_count = ${attemptCount},
        claimed_generation = ${updateClaim?.generation ?? generation},
        claimed_target_environment_id = COALESCE(${updateClaim?.target.environmentId ?? null}, claimed_target_environment_id),
        claimed_target_project_id = COALESCE(${updateClaim?.target.projectId ?? null}, claimed_target_project_id),
        claimed_target_thread_id = COALESCE(${updateClaim?.target.threadId ?? null}, claimed_target_thread_id),
        next_retry_at = ${nextRetryAt},
        last_error = ${bounded},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey}
        AND state = 'dispatched'
        AND claimed_generation = ${generation}
    `.pipe(mapPersistenceError("Failed to schedule uncertain remote delivery probe."));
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
    if (row.state !== "dispatched") return "retained";
    const allowResetToPending =
      options?.allowResetToPending !== false && row.admission_origin === "local";

    // Incomplete local claim (no target or no receipt recorded) could not have been dispatched.
    if (
      row.claimed_target_environment_id === null ||
      row.claimed_target_thread_id === null ||
      row.delivery_receipt_id === null ||
      row.claimed_generation === null
    ) {
      if (!allowResetToPending) return "retained";
      const resetExit = yield* Effect.exit(resetToPending(row.event_key));
      return resetExit._tag === "Success" ? "reset_pending" : "retained";
    }

    if (row.claimed_target_environment_id !== hereId) {
      return "retained";
    }

    const targetThreadId = ThreadId.make(row.claimed_target_thread_id);
    const receiptMessageId = MessageId.make(row.delivery_receipt_id);
    const isSuperseded =
      options?.forceCancelIfQueued === true ||
      (row.admission_origin === "local" &&
        (activeBinding === null ||
          activeBinding.generation !== row.claimed_generation ||
          activeBinding.target.environmentId !== row.claimed_target_environment_id ||
          activeBinding.target.threadId !== row.claimed_target_thread_id));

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
   * Invoked INSIDE `LeadSupervision`'s unified lock immediately after a lead rotation commits.
   * Atomically fences local-origin old-generation unconsumed queued wakes before any claim can race.
   */
  const fenceRotationInLock = Effect.fnUntraced(function* (
    event: LeadSupervision.LeadRotationEvent,
  ) {
    const dispatchedRows = yield* sql<DeliveryRow>`
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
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
      const outcome = yield* reconcileLocalDispatchedRowLocked(row, event.nextBinding);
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
        attempt_count = ${nextAttempt},
        next_retry_at = NULL,
        last_error = NULL,
        updated_at = ${nowIso}
      WHERE event_key = ${row.event_key} AND state = 'pending' AND admission_origin = 'local'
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

  /**
   * Sends (or idempotently re-probes) an outbound remote wake to the EXACT claimed
   * `(target, generation)` via `t3_lead_wake_deliver`.
   */
  const dispatchRemoteWake = Effect.fnUntraced(function* (
    eventKey: string,
    payload: SupervisorWakePayload,
    payloadFingerprint: string,
    target: LeadTarget,
    generation: PositiveInteger,
    attemptCount: number,
    options?: {
      readonly retainDispatchedOnPreSendFailure?: boolean | undefined;
      readonly previousGeneration?: number | undefined;
    },
  ) {
    const previousGeneration = options?.previousGeneration ?? generation;
    if (Option.isNone(peerMcp)) {
      yield* leadSupervision.withLock(
        markBlocked(eventKey, "Peer MCP client is unavailable for cross-host wake delivery."),
      );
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
      if (delivered.status === "dispatched" && attemptCount >= MAX_DELIVERY_ATTEMPTS) {
        yield* leadSupervision.withLock(
          markBlocked(eventKey, "Remote delivery exhausted observation probes."),
        );
        return;
      }
      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      const nextRetryAt =
        delivered.status === "dispatched" ? yield* nextBackoffIso(attemptCount) : null;
      yield* leadSupervision.withLock(
        sql`
          UPDATE shuv_supervisor_deliveries
          SET state = ${delivered.status},
            claimed_generation = ${generation},
            claimed_target_environment_id = ${target.environmentId},
            claimed_target_project_id = ${target.projectId},
            claimed_target_thread_id = ${delivered.targetThreadId},
            delivery_receipt_id = ${delivered.deliveryReceiptId},
            attempt_count = ${attemptCount},
            next_retry_at = ${nextRetryAt},
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE event_key = ${eventKey}
            AND state = 'dispatched'
            AND claimed_generation = ${previousGeneration}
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

    const ambiguousTransport = mcpError !== undefined && isAmbiguousRemoteTransport(mcpError);
    if (options?.retainDispatchedOnPreSendFailure === true || ambiguousTransport) {
      yield* leadSupervision.withLock(
        scheduleDispatchedRemoteRetry(
          eventKey,
          previousGeneration,
          attemptCount,
          mcpError?.message ?? "Remote supervisor wake delivery status unknown.",
          ambiguousTransport && previousGeneration !== generation
            ? { target, generation }
            : undefined,
        ),
      );
      return;
    }

    // Confirmed pre-send / retryable failure on initial send: return to pending with bounded backoff.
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
            if (row === null || row.state !== "pending" || row.admission_origin !== "local") {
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
                WHERE event_key = ${eventKey} AND state = 'pending' AND admission_origin = 'local'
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
                claimed_target_project_id = ${activeBinding.target.projectId},
                claimed_target_thread_id = ${activeBinding.target.threadId},
                delivery_receipt_id = ${provisionalReceipt},
                attempt_count = ${nextAttempt},
                next_retry_at = NULL,
                last_error = NULL,
                updated_at = ${nowIso}
              WHERE event_key = ${eventKey} AND state = 'pending' AND admission_origin = 'local'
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
      SELECT event_key, admission_origin, inbound_peer_session_id,
        recipient_home_environment_id, recipient_lead_id,
        source_environment_id, source_thread_id, event_kind,
        payload_fingerprint, payload_json, state,
        claimed_generation, claimed_target_environment_id,
        claimed_target_project_id, claimed_target_thread_id,
        delivery_receipt_id, attempt_count, next_retry_at, last_error,
        created_at, updated_at
      FROM shuv_supervisor_deliveries
      WHERE state = 'dispatched'
      ORDER BY created_at
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan dispatched deliveries."));

    for (const row of dispatchedRows) {
      yield* deliveryLocks.withLock(
        row.event_key,
        Effect.gen(function* () {
          const remoteProbe = yield* leadSupervision.withLock(
            Effect.gen(function* () {
              const current = yield* queryRowByKey(row.event_key);
              if (current === null || current.state !== "dispatched") return null;

              // Inbound-admitted rows NEVER rebind or redirect through local lead bindings; only observe.
              if (current.admission_origin === "inbound") {
                yield* reconcileLocalDispatchedRowLocked(current, null, {
                  allowResetToPending: false,
                });
                return null;
              }

              // Outbound remote dispatched claim: transfer immediately on same-peer rotation, or
              // idempotently probe the original claimed target once retry backoff elapses.
              if (
                current.claimed_target_environment_id !== null &&
                current.claimed_target_environment_id !== hereId
              ) {
                if (
                  current.claimed_generation === null ||
                  current.claimed_target_project_id === null ||
                  current.claimed_target_thread_id === null
                ) {
                  return null;
                }
                const recipient: LeadRef = {
                  homeEnvironmentId: EnvironmentId.make(current.recipient_home_environment_id),
                  leadId: LeadId.make(current.recipient_lead_id),
                };
                const active = yield* leadSupervision
                  .getActiveBinding(recipient)
                  .pipe(Effect.orElseSucceed(() => null));
                const rotated =
                  active !== null &&
                  active.generation > current.claimed_generation &&
                  active.target.environmentId === current.claimed_target_environment_id;
                if (!rotated && current.next_retry_at !== null) {
                  const now = yield* DateTime.now;
                  if (DateTime.isLessThan(now, DateTime.makeUnsafe(current.next_retry_at))) {
                    return null;
                  }
                }
                if (Option.isNone(peerMcp)) return null;
                const payload = yield* decodePayloadJson(current.payload_json).pipe(
                  Effect.asSome,
                  Effect.catchCause(() => Effect.succeedNone),
                );
                if (Option.isNone(payload)) return null;
                return {
                  eventKey: current.event_key,
                  payload: payload.value,
                  payloadFingerprint: current.payload_fingerprint,
                  target: {
                    environmentId: EnvironmentId.make(current.claimed_target_environment_id),
                    projectId: ProjectId.make(current.claimed_target_project_id),
                    threadId: ThreadId.make(current.claimed_target_thread_id),
                  } satisfies LeadTarget,
                  generation: PositiveInt.make(current.claimed_generation),
                  ...(rotated ? { target: active.target, generation: active.generation } : {}),
                  previousGeneration: current.claimed_generation,
                  attemptCount: current.attempt_count + 1,
                };
              }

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
          );

          if (remoteProbe !== null) {
            yield* dispatchRemoteWake(
              remoteProbe.eventKey,
              remoteProbe.payload,
              remoteProbe.payloadFingerprint,
              remoteProbe.target,
              remoteProbe.generation,
              remoteProbe.attemptCount,
              {
                retainDispatchedOnPreSendFailure: true,
                previousGeneration: remoteProbe.previousGeneration,
              },
            );
          }
        }),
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
          AND admission_origin = 'local'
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
                delivery_receipt_id, attempt_count, next_retry_at, last_error,
                created_at, updated_at
              ) VALUES (
                ${input.eventKey}, 'local', NULL,
                ${input.recipient.homeEnvironmentId}, ${input.recipient.leadId},
                ${input.source.environmentId}, ${input.source.threadId}, ${input.kind},
                ${fingerprint}, ${payloadJson}, 'pending',
                NULL, NULL,
                NULL, NULL,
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
    if (input.eventKey !== input.wake.eventKey || !isCanonicalSupervisorWakeEventKey(input.wake)) {
      return yield* failDelivery(
        "request_conflict",
        "Inbound wake eventKey does not canonically match wake metadata.",
      );
    }
    const computedFingerprint = canonicalWakePayloadFingerprint(input.wake);
    if (computedFingerprint !== input.payloadFingerprint) {
      return yield* failDelivery(
        "request_conflict",
        "Inbound wake payloadFingerprint does not match canonical wake payload.",
      );
    }
    if (options.peerSessionId.trim().length === 0) {
      return yield* failDelivery(
        "capability_denied",
        "Authenticated peer session identity is required for inbound wake admission.",
      );
    }

    // Namespace inbound rows by authenticated OAuth peer session so foreign peers can never
    // collide with locally generated rows or another peer's inbound rows.
    const rowKey = inboundSupervisorWakeRowKey(options.peerSessionId, input.eventKey);

    return yield* deliveryLocks.withLock(
      rowKey,
      leadSupervision.withLock(
        Effect.gen(function* () {
          // If the wake claims a lead homed on THIS environment, validate active binding consistency.
          if (input.wake.recipient.homeEnvironmentId === hereId) {
            const localBinding = yield* leadSupervision
              .getActiveBinding(input.wake.recipient)
              .pipe(mapPersistenceError("Failed to verify local lead binding for inbound wake."));
            if (
              localBinding === null ||
              localBinding.generation !== input.expectedGeneration ||
              localBinding.target.environmentId !== hereId ||
              localBinding.target.projectId !== input.target.projectId ||
              localBinding.target.threadId !== input.target.threadId
            ) {
              return yield* failDelivery(
                "capability_denied",
                "Inbound wake targeting a locally homed lead does not match its active binding.",
              );
            }
          }

          let existing = yield* queryRowByKey(rowKey);
          if (existing !== null) {
            if (
              existing.admission_origin !== "inbound" ||
              existing.inbound_peer_session_id !== options.peerSessionId
            ) {
              return yield* failDelivery(
                "capability_denied",
                "Inbound wake ownership does not match the authenticated peer session.",
              );
            }
            if (existing.payload_fingerprint !== input.payloadFingerprint) {
              return yield* failDelivery(
                "request_conflict",
                "Supervisor wake eventKey was already admitted with different payload bytes.",
              );
            }
            const existingGen = existing.claimed_generation ?? 0;
            const sameTarget = existing.claimed_target_thread_id === input.target.threadId;
            if (input.expectedGeneration < existingGen) {
              return yield* failDelivery(
                "request_conflict",
                "Stale expectedGeneration cannot downgrade an existing inbound wake claim.",
              );
            }
            if (input.expectedGeneration === existingGen && !sameTarget) {
              return yield* failDelivery(
                "request_conflict",
                "Cannot retarget an inbound wake within the same generation.",
              );
            }
            // Preserve all terminal states as immutable replays without resurrecting or re-dispatching.
            if (
              existing.state === "acknowledged" ||
              existing.state === "cancelled" ||
              existing.state === "blocked"
            ) {
              return {
                eventKey: input.eventKey,
                replayed: true,
                status: existing.state,
                deliveryReceiptId: TrimmedNonEmptyString.make(
                  existing.delivery_receipt_id ??
                    wakeMessageId(rowKey, existing.claimed_generation ?? input.expectedGeneration),
                ),
                targetThreadId:
                  existing.claimed_target_thread_id === null
                    ? input.target.threadId
                    : ThreadId.make(existing.claimed_target_thread_id),
              } satisfies SupervisorWakeDeliverResult;
            }
            dispatchedCheck: if (existing.state === "dispatched") {
              if (input.expectedGeneration === existingGen && sameTarget) {
                const observed = yield* reconcileLocalDispatchedRowLocked(existing, null, {
                  allowResetToPending: false,
                  reportUncommitted: true,
                });
                if (observed === "uncommitted") break dispatchedCheck;
                const status =
                  observed === "acknowledged"
                    ? ("acknowledged" as const)
                    : observed === "cancelled"
                      ? ("cancelled" as const)
                      : ("dispatched" as const);
                return {
                  eventKey: input.eventKey,
                  replayed: true,
                  status,
                  deliveryReceiptId: TrimmedNonEmptyString.make(
                    existing.delivery_receipt_id ?? wakeMessageId(rowKey, input.expectedGeneration),
                  ),
                  targetThreadId: input.target.threadId,
                } satisfies SupervisorWakeDeliverResult;
              }
              // Strictly higher generation (input.expectedGeneration > existingGen): authorize the
              // existing target before cancelling its queued run.
              if (
                existing.claimed_target_thread_id !== null &&
                options.authorizeExistingTarget !== undefined
              ) {
                yield* options.authorizeExistingTarget(
                  ThreadId.make(existing.claimed_target_thread_id),
                );
              }
              const reconciled = yield* reconcileLocalDispatchedRowLocked(existing, null, {
                forceCancelIfQueued: true,
                allowResetToPending: false,
                skipMarkCancelled: true,
                reportUncommitted: true,
              });
              if (reconciled === "acknowledged") {
                return {
                  eventKey: input.eventKey,
                  replayed: true,
                  status: "acknowledged",
                  deliveryReceiptId: TrimmedNonEmptyString.make(
                    existing.delivery_receipt_id ?? wakeMessageId(rowKey, existingGen),
                  ),
                  targetThreadId:
                    existing.claimed_target_thread_id === null
                      ? input.target.threadId
                      : ThreadId.make(existing.claimed_target_thread_id),
                } satisfies SupervisorWakeDeliverResult;
              }
              if (reconciled !== "cancelled" && reconciled !== "uncommitted") {
                // Existing claim could not be confirmed cancelled; retain original receipt without duplicating.
                return {
                  eventKey: input.eventKey,
                  replayed: true,
                  status: "dispatched",
                  deliveryReceiptId: TrimmedNonEmptyString.make(
                    existing.delivery_receipt_id ?? wakeMessageId(rowKey, existingGen),
                  ),
                  targetThreadId:
                    existing.claimed_target_thread_id === null
                      ? input.target.threadId
                      : ThreadId.make(existing.claimed_target_thread_id),
                } satisfies SupervisorWakeDeliverResult;
              }
              existing = yield* queryRowByKey(rowKey);
            }
          }

          // Re-read and re-validate local destination thread under lock before admitting & dispatching.
          const targetThread = yield* projections
            .findThread(input.target.threadId)
            .pipe(mapPersistenceError("Failed to read local target thread under lock."));
          if (targetThread === null || targetThread.deletedAt !== null) {
            return yield* failDelivery(
              "target_unavailable",
              `Target thread "${input.target.threadId}" was not found.`,
            );
          }
          if (
            targetThread.archivedAt !== null ||
            targetThread.handoff?.state === "departed" ||
            isProviderNativeSubagentThread(targetThread)
          ) {
            return yield* failDelivery(
              "target_unavailable",
              `Target thread "${input.target.threadId}" is not sendable.`,
            );
          }
          if (targetThread.projectId !== input.target.projectId) {
            return yield* failDelivery(
              "request_conflict",
              "Target projectId no longer matches the local destination thread.",
            );
          }

          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const payloadJson = yield* encodePayloadJson(input.wake).pipe(
            mapPersistenceError("Failed to encode inbound supervisor wake payload."),
          );
          const nextAttempt = existing === null ? 1 : existing.attempt_count + 1;
          const commandId = wakeCommandId(rowKey, input.expectedGeneration, nextAttempt);
          const messageId = wakeMessageId(rowKey, input.expectedGeneration);

          yield* sql`
            INSERT INTO shuv_supervisor_deliveries (
              event_key, admission_origin, inbound_peer_session_id,
              recipient_home_environment_id, recipient_lead_id,
              source_environment_id, source_thread_id, event_kind,
              payload_fingerprint, payload_json, state,
              claimed_generation, claimed_target_environment_id,
              claimed_target_project_id, claimed_target_thread_id,
              delivery_receipt_id, attempt_count, next_retry_at, last_error,
              created_at, updated_at
            ) VALUES (
              ${rowKey}, 'inbound', ${options.peerSessionId},
              ${input.wake.recipient.homeEnvironmentId}, ${input.wake.recipient.leadId},
              ${input.wake.source.environmentId}, ${input.wake.source.threadId}, ${input.wake.kind},
              ${input.payloadFingerprint}, ${payloadJson}, 'dispatched',
              ${input.expectedGeneration}, ${hereId},
              ${input.target.projectId}, ${input.target.threadId},
              ${messageId}, ${nextAttempt}, NULL, NULL,
              ${nowIso}, ${nowIso}
            )
            ON CONFLICT (event_key) DO UPDATE SET
              state = 'dispatched',
              claimed_generation = excluded.claimed_generation,
              claimed_target_environment_id = excluded.claimed_target_environment_id,
              claimed_target_project_id = excluded.claimed_target_project_id,
              claimed_target_thread_id = excluded.claimed_target_thread_id,
              delivery_receipt_id = excluded.delivery_receipt_id,
              attempt_count = ${nextAttempt},
              next_retry_at = NULL,
              last_error = NULL,
              updated_at = excluded.updated_at
          `.pipe(mapPersistenceError("Failed to persist inbound supervisor wake admission."));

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
              ...(options.linkedSender === undefined ? {} : { linkedSender: options.linkedSender }),
            }),
          );

          if (dispatchExit._tag === "Failure") {
            const failureOpt = dispatchExit.cause.reasons.find((reason) => reason._tag === "Fail");
            const err =
              failureOpt !== undefined && failureOpt._tag === "Fail"
                ? (failureOpt.error as Orchestrator.OrchestratorV2Error)
                : undefined;

            // Remove the provisional inbound row only if we can prove the dispatch command never committed.
            const receiptMissing = Option.isSome(commandReceipts)
              ? yield* commandReceipts.value.getByCommandId(commandId).pipe(
                  Effect.map(isReceiptUncommitted),
                  Effect.orElseSucceed(() => false),
                )
              : false;
            const isTerminalErr =
              err?._tag === "OrchestratorThreadAboveModeLimitError" ||
              (err !== undefined && isTerminalLocalDispatchError(err));
            if (receiptMissing && !isTerminalErr) {
              yield* sql`
                DELETE FROM shuv_supervisor_deliveries
                WHERE event_key = ${rowKey} AND admission_origin = 'inbound' AND state = 'dispatched'
              `.pipe(Effect.ignoreCause({ log: true }));
            }

            if (err?._tag === "OrchestratorThreadAboveModeLimitError") {
              yield* markBlocked(rowKey, err.message).pipe(Effect.ignoreCause({ log: true }));
              return yield* failDelivery("capability_denied", err.message, err);
            }
            if (err !== undefined && isTerminalLocalDispatchError(err)) {
              yield* markBlocked(rowKey, err.message).pipe(Effect.ignoreCause({ log: true }));
              return yield* failDelivery("target_unavailable", err.message, err);
            }
            // Transient local failure (e.g. worktree preparing, SQLite busy): map to retryable persistence_error.
            return yield* failDelivery(
              "persistence_error",
              err?.message ?? "Transient error dispatching inbound supervisor wake.",
              dispatchExit.cause,
            );
          }

          const dispatchedRun = extractDispatchedRun(dispatchExit.value.storedEvents, messageId);
          const status =
            dispatchedRun !== undefined && isObservedRunStatus(dispatchedRun.status)
              ? ("acknowledged" as const)
              : ("dispatched" as const);
          if (status === "acknowledged") {
            yield* markAcknowledged(rowKey);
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
              if (
                row === null ||
                row.admission_origin !== "local" ||
                (row.state !== "pending" && row.state !== "dispatched")
              ) {
                return;
              }
              if (row.state === "pending") {
                yield* markCancelled(eventKey);
                return;
              }
              const outcome = yield* reconcileLocalDispatchedRowLocked(row, null, {
                forceCancelIfQueued: true,
              });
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
    supervisorLead: LeadRef,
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
    yield* enqueueIgnoringConflict({
      eventKey,
      recipient: supervisorLead,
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
      const child = yield* projections
        .findThread(target.threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (child === null || child.deletedAt !== null || child.archivedAt !== null) continue;

      // 1a. Terminal local delegated tasks on child's physical parent.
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
      if (latestRun !== undefined) {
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
