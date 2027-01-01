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
  supervisedSubjectKey,
  sameLeadRef,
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

import {
  isInteractionModeAbove,
  isRuntimeModeAbove,
  ProviderInteractionMode,
  RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  backgroundWorkHoldsCompletion,
  turnItemUpdateCanEndBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import { subagentHoldsCompletion } from "@t3tools/provider-core/server/subagentProjection";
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
  readonly admitted_child_key: string | null;
  readonly admitted_edge_revision: number | null;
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
  readonly max_runtime_mode: RuntimeMode | null;
  readonly max_interaction_mode: ProviderInteractionMode | null;
  readonly attempt_count: number;
  readonly next_retry_at: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

type TrimmedString = typeof TrimmedNonEmptyString.Type;
type PositiveIntValue = typeof PositiveInt.Type;

const PendingRetarget = Schema.Struct({
  maxRuntimeMode: RuntimeMode,
  maxInteractionMode: ProviderInteractionMode,
  generation: PositiveInt,
  target: LeadTarget,
  receipt: Schema.optionalKey(MessageId),
  attempt: Schema.optionalKey(PositiveInt),
  requiredRuntimeMode: Schema.optionalKey(RuntimeMode),
  requiredInteractionMode: Schema.optionalKey(ProviderInteractionMode),
});
type PendingRetarget = typeof PendingRetarget.Type;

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

export interface ReceiveInboundWakeInput {
  readonly maxRuntimeMode: RuntimeMode;
  readonly maxInteractionMode: ProviderInteractionMode;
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

const strictestModes = (
  row: DeliveryRow | null,
  ...sources: ReadonlyArray<Pick<
    ReceiveInboundWakeInput,
    "requiredRuntimeMode" | "requiredInteractionMode"
  > | null>
) => {
  let requiredRuntimeMode: RuntimeMode = row?.required_runtime_mode ?? "approval-required";
  let requiredInteractionMode: ProviderInteractionMode = row?.required_interaction_mode ?? "plan";
  for (const source of sources) {
    if (
      source?.requiredRuntimeMode &&
      isRuntimeModeAbove(source.requiredRuntimeMode, requiredRuntimeMode)
    )
      requiredRuntimeMode = source.requiredRuntimeMode;
    if (
      source?.requiredInteractionMode &&
      isInteractionModeAbove(source.requiredInteractionMode, requiredInteractionMode)
    )
      requiredInteractionMode = source.requiredInteractionMode;
  }
  return { requiredRuntimeMode, requiredInteractionMode };
};

const wakeHash = (rowKey: string): string => canonicalJsonDigest(rowKey).slice(0, 32);

const wakeCommandId = (rowKey: string, generation: number, attemptCount = 1): CommandId =>
  CommandId.make(
    `server:supervisor-wake:${wakeHash(rowKey)}:g${generation}:a${Math.max(1, attemptCount)}`,
  );

const isReceiptUncommitted = (r: Option.Option<CommandReceiptStore.CommandReceiptV2>): boolean =>
  Option.isNone(r) || r.value.status === "rejected";

const wakeMessageId = (rowKey: string, generation: number, attempt: number): MessageId =>
  MessageId.make(`message:supervisor-wake:${wakeHash(rowKey)}:g${generation}:a${attempt}`);

const wakeCancelCommandId = (
  rowKey: string,
  generation: number,
  runId: RunId,
  attempt: number,
): CommandId =>
  CommandId.make(
    `server:supervisor-wake-cancel:${wakeHash(rowKey)}:g${generation}:${runId}:a${attempt}`,
  );

const isObservedRunStatus = (status: OrchestrationV2Run["status"]): boolean =>
  status === "running" || status === "waiting" || status === "completed";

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
  const remoteCallTimeout = yield* LeadSupervisionRemoteCallTimeout;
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
      SELECT * FROM shuv_supervisor_deliveries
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
      SET state = 'acknowledged', pending_retarget_json = NULL, cancellation_kind = NULL, next_retry_at = NULL, last_error = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending','blocked', 'dispatched', 'cancelling', 'superseding')
    `.pipe(mapPersistenceError("Failed to acknowledge supervisor delivery."));
  });

  const markCancelled = Effect.fnUntraced(function* (
    rowKey: string,
    kind: "transfer" | "final" = "final",
  ) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled', pending_retarget_json = NULL, cancellation_kind = ${kind}, next_retry_at = NULL, updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND state IN ('pending','blocked', 'dispatched', 'cancelling', 'superseding')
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
      SET state = 'pending', cancellation_kind = NULL, claimed_peer_link_id = NULL, claimed_target_project_id = NULL,
        cancel_requested_at = NULL, cancel_requested_generation = NULL, uncertain_replacement_generation = NULL, pending_retarget_json = NULL,
        claimed_generation = NULL,
        claimed_target_environment_id = NULL,
        claimed_target_thread_id = NULL,
        delivery_receipt_id = NULL,
        next_retry_at = ${nextRetryAt},
        last_error = ${lastError},
        updated_at = ${nowIso}
      WHERE event_key = ${rowKey} AND (state IN ('dispatched', 'superseding') OR (state = 'cancelling' AND cancellation_kind = 'transfer'))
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
      SET state = 'pending', cancellation_kind = NULL, claimed_peer_link_id = NULL, claimed_target_project_id = NULL,
        cancel_requested_at = NULL, cancel_requested_generation = NULL, uncertain_replacement_generation = NULL, pending_retarget_json = NULL,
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
    // A remote claim may have committed even when the reply containing its receipt was lost.
    if (row.claimed_target_environment_id !== null && row.claimed_target_environment_id !== hereId)
      return "retained";
    const inbound = row.admission_origin === "inbound";
    const final = row.state === "cancelling";
    const isSuperseded =
      final ||
      row.state === "superseding" ||
      activeBinding === null ||
      activeBinding.generation !== row.claimed_generation ||
      activeBinding.target.environmentId !== row.claimed_target_environment_id ||
      activeBinding.target.threadId !== row.claimed_target_thread_id;

    const finishUnobserved = Effect.fnUntraced(function* (retry: boolean) {
      if (inbound) return "unobserved_failed" as const;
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
          if (inbound)
            return row.attempt_count < MAX_DELIVERY_ATTEMPTS
              ? "retry_scheduled"
              : "unobserved_failed";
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
        const attempt = yield* sql<{ attempt_count: number }>`
          UPDATE shuv_supervisor_deliveries SET attempt_count = attempt_count + 1
          WHERE event_key = ${row.event_key} RETURNING attempt_count
        `.pipe(Effect.result);
        if (attempt._tag === "Failure" || !attempt.success[0]) return "retained";
        const cancelExit = yield* Effect.exit(
          engine
            .dispatch({
              type: "queued-run.cancel",
              commandId: wakeCancelCommandId(
                row.event_key,
                row.claimed_generation,
                run.id,
                attempt.success[0].attempt_count,
              ),
              threadId: targetThreadId,
              runId: run.id,
            })
            .pipe(Effect.provideService(DispatchModeLimit, undefined)),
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
      SELECT * FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local' AND claimed_target_environment_id = ${hereId} AND recipient_home_environment_id = ${event.lead.homeEnvironmentId}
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
      if (current.claimed_target_environment_id !== hereId) {
        yield* Queue.offer(drainSignal, undefined);
        return;
      }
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

  const readIntent = (row: DeliveryRow) =>
    row.pending_retarget_json === null
      ? Effect.succeed(null)
      : decodePendingRetargetJson(row.pending_retarget_json).pipe(
          mapPersistenceError("Invalid supervisor replacement intent."),
        );

  const commitInbound = Effect.fnUntraced(function* (key: string, intent: PendingRetarget) {
    yield* sql`
      UPDATE shuv_supervisor_deliveries SET state = 'dispatched', claimed_generation = ${intent.generation},
        claimed_target_environment_id = ${hereId}, claimed_target_project_id = ${intent.target.projectId},
        max_runtime_mode = ${intent.maxRuntimeMode}, max_interaction_mode = ${intent.maxInteractionMode}, next_retry_at = NULL,
        claimed_target_thread_id = ${intent.target.threadId}, delivery_receipt_id = ${intent.receipt ?? null},
        pending_retarget_json = NULL, cancellation_kind = NULL, cancel_requested_at = NULL, cancel_requested_generation = NULL,
        updated_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE event_key = ${key} AND state = 'superseding'
    `.pipe(mapPersistenceError("Failed to commit inbound supervisor admission."));
  });

  // The engine's command receipt commits with its events. Recover that decision before
  // replacing an intent, including when a different generation arrives after restart.
  const recoverInbound = Effect.fnUntraced(function* (key: string) {
    const row = yield* queryRowByKey(key);
    if (!row || row.state !== "superseding") return row;
    const intent = yield* readIntent(row);
    if (!intent?.attempt || !intent.receipt) return row;
    if (Option.isNone(commandReceipts))
      return yield* failDelivery("persistence_error", "Cannot verify pending admission.");
    const receipt = yield* commandReceipts.value
      .getByCommandId(wakeCommandId(key, intent.generation, intent.attempt))
      .pipe(mapPersistenceError("Failed to recover inbound admission."));
    if (isReceiptUncommitted(receipt)) return row;
    yield* commitInbound(key, intent);
    return yield* queryRowByKey(key);
  });

  const inboundFence = Effect.fnUntraced(function* (session: string, eventKey: string) {
    const [fence] = yield* sql<{ reason: LeadWakeCancelReason; fenced_generation: number }>`
      SELECT reason, fenced_generation FROM shuv_supervisor_inbound_fences
      WHERE inbound_peer_session_id = ${session} AND event_key = ${eventKey}
    `.pipe(mapPersistenceError("Failed to read inbound cancellation fence."));
    return fence;
  });

  const withdrawInbound = Effect.fnUntraced(function* (row: DeliveryRow) {
    if (row.state === "acknowledged") return "observed" as const;
    const result = yield* reconcileLocalDispatchedRowLocked(row, null);
    return result === "acknowledged"
      ? ("observed" as const)
      : result === "unobserved_failed"
        ? ("cancelled" as const)
        : ("retained" as const);
  });

  const cancelInboundWake: SupervisorDelivery["Service"]["cancelInboundWake"] = Effect.fn(
    "SupervisorDelivery.cancelInboundWake",
  )(function* (input) {
    const { peerSessionId, eventKey, expectedGeneration } = input;
    if (input.target.environmentId !== hereId)
      return yield* failDelivery("target_unavailable", "Invalid inbound environment.");
    const key = inboundSupervisorWakeRowKey(peerSessionId, eventKey);
    return yield* deliveryLocks.withLock(
      key,
      Effect.gen(function* (): Effect.fn.Return<LeadWakeCancelResult, SupervisorDeliveryError> {
        const row = yield* recoverInbound(key);
        const intent = row && (yield* readIntent(row));
        const claimedGeneration = row?.claimed_generation
          ? PositiveInt.make(row.claimed_generation)
          : null;
        const known = Math.max(
          claimedGeneration ?? 0,
          intent?.generation ?? 0,
          row?.cancel_requested_generation ?? 0,
        );
        if (known > expectedGeneration)
          return { status: "superseded", claimedGeneration: PositiveInt.make(known) };
        const kind = row?.cancellation_kind === "final" ? "final" : (input.reason ?? "final");
        const now = DateTime.formatIso(yield* DateTime.now);
        if (row?.claimed_target_thread_id && input.authorizeTarget)
          yield* input.authorizeTarget(ThreadId.make(row.claimed_target_thread_id));
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
          INSERT INTO shuv_supervisor_inbound_fences (inbound_peer_session_id,event_key,fenced_generation,reason,updated_at)
          VALUES (${peerSessionId},${eventKey},${expectedGeneration},${kind},${now})
          ON CONFLICT(inbound_peer_session_id,event_key) DO UPDATE SET
            fenced_generation = MAX(fenced_generation,excluded.fenced_generation),
            reason = CASE WHEN reason = 'final' THEN reason ELSE excluded.reason END, updated_at = excluded.updated_at
        `;
              yield* sql`
          UPDATE shuv_supervisor_deliveries SET state = 'cancelling', cancellation_kind = ${kind},
            cancel_requested_generation = ${expectedGeneration}, cancel_requested_at = ${now}, updated_at = ${now},
            pending_retarget_json = NULL WHERE event_key = ${key} AND state != 'acknowledged'
        `;
            }),
          )
          .pipe(mapPersistenceError("Failed to fence inbound supervisor cancellation."));
        if (!row) return { status: "not_found", claimedGeneration, fenced: true };
        const status = yield* withdrawInbound(row);
        if (status === "cancelled") yield* markCancelled(key, kind);
        return { status, claimedGeneration, fenced: true };
      }),
    );
  });

  const receiveInboundWake: SupervisorDelivery["Service"]["receiveInboundWake"] = Effect.fn(
    "SupervisorDelivery.receiveInboundWake",
  )(function* (input) {
    const { peerSessionId, wake, target, generation } = input;
    if (target.environmentId !== hereId)
      return yield* failDelivery("target_unavailable", "Invalid inbound environment.");
    if (!validateCanonicalSupervisorWakeEventKey(wake))
      return yield* failDelivery("request_conflict", "Invalid supervisor wake key.");
    const key = inboundSupervisorWakeRowKey(peerSessionId, wake.eventKey);
    const fingerprint = canonicalWakePayloadFingerprint(wake);
    return yield* deliveryLocks.withLock(
      key,
      Effect.gen(function* (): Effect.fn.Return<LeadWakeDeliverResult, SupervisorDeliveryError> {
        const fence = yield* inboundFence(peerSessionId, wake.eventKey);
        if (fence && (fence.reason === "final" || generation <= fence.fenced_generation))
          return { status: "cancelled", claimedGeneration: null, deliveryReceiptId: null };
        const row = yield* recoverInbound(key);
        const pending = row && (yield* readIntent(row));
        const claimedGeneration = row?.claimed_generation
          ? PositiveInt.make(row.claimed_generation)
          : null;
        const prior = {
          claimedGeneration,
          deliveryReceiptId: row?.delivery_receipt_id
            ? TrimmedNonEmptyString.make(row.delivery_receipt_id)
            : null,
        };
        if (row && row.payload_fingerprint !== fingerprint)
          return yield* failDelivery("request_conflict", "Conflicting inbound supervisor wake.");
        if (row?.state === "acknowledged") return { ...prior, status: "observed" };
        if (
          row?.cancellation_kind === "final" ||
          (row?.cancel_requested_generation ?? 0) >= generation
        )
          return { ...prior, status: "cancelled" };
        const highest = pending?.generation ?? claimedGeneration ?? 0;
        if (generation < highest) return { ...prior, status: "superseded" };
        if (
          row &&
          generation === highest &&
          (target.threadId !== (pending?.target.threadId ?? row.claimed_target_thread_id) ||
            target.projectId !== (pending?.target.projectId ?? row.claimed_target_project_id))
        )
          return yield* failDelivery(
            "request_conflict",
            "Inbound generation already identifies another target.",
          );

        const modes = strictestModes(row, pending, input);
        const now = DateTime.formatIso(yield* DateTime.now);
        let { maxRuntimeMode, maxInteractionMode } = input;
        if (row && generation === highest) {
          const runtime = pending?.maxRuntimeMode ?? row.max_runtime_mode;
          const interaction = pending?.maxInteractionMode ?? row.max_interaction_mode;
          if (!runtime || !interaction)
            return yield* failDelivery("capability_denied", "Missing inbound wake limits.");
          if (isRuntimeModeAbove(maxRuntimeMode, runtime)) maxRuntimeMode = runtime;
          if (isInteractionModeAbove(maxInteractionMode, interaction))
            maxInteractionMode = interaction;
        }
        const waiting =
          row?.state === "pending" &&
          generation === highest &&
          row.next_retry_at &&
          row.next_retry_at > now;
        if (row && (waiting || (generation === claimedGeneration && row.state === "dispatched"))) {
          if (input.authorizeTarget) yield* input.authorizeTarget(target.threadId);
          yield* sql`
            UPDATE shuv_supervisor_deliveries SET required_runtime_mode = ${modes.requiredRuntimeMode},
              required_interaction_mode = ${modes.requiredInteractionMode},
              max_runtime_mode = ${maxRuntimeMode}, max_interaction_mode = ${maxInteractionMode}
            WHERE event_key = ${key}
          `.pipe(mapPersistenceError("Failed to strengthen inbound modes."));
          if (waiting) return { ...prior, status: "queued", deliveryReceiptId: null };
          const outcome = yield* reconcileLocalDispatchedRowLocked(row, {
            lead: wake.recipient,
            role: "lead",
            target,
            generation,
            state: "active",
            boundAt: wake.createdAt,
          });
          if (outcome === "acknowledged") return { ...prior, status: "observed" };
          if (outcome === "retry_scheduled") {
            // Keep the generation and target pinned while waiting for the next peer probe.
            const next = yield* nextBackoffIso(row.attempt_count);
            yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'pending', next_retry_at = ${next},
              delivery_receipt_id = NULL, updated_at = ${now} WHERE event_key = ${key}
            `.pipe(mapPersistenceError("Failed to schedule inbound retry."));
            return { ...prior, status: "queued", deliveryReceiptId: null };
          }
          if (outcome === "unobserved_failed") {
            yield* markBlocked(key, "Inbound wake stopped before provider startup.");
            return { ...prior, status: "blocked" };
          }
          return { ...prior, status: "queued" };
        }
        if (row?.state === "blocked" && generation === highest)
          return { ...prior, status: "blocked" };

        if (input.authorizeTarget) yield* input.authorizeTarget(target.threadId);
        const authorizeCancel = input.authorizeCancelTarget ?? input.authorizeTarget;
        if (row?.claimed_target_thread_id && authorizeCancel)
          yield* authorizeCancel(ThreadId.make(row.claimed_target_thread_id));
        const valid = yield* validateInboundTargetThread(target, {
          runtimeMode: modes.requiredRuntimeMode,
          interactionMode: modes.requiredInteractionMode,
        }).pipe(Effect.result);
        if (valid._tag === "Failure" && (!row || valid.failure.reason === "persistence_error"))
          return yield* valid.failure;
        const intent = { target, generation, ...modes, maxRuntimeMode, maxInteractionMode };
        const encoded = yield* encodePendingRetargetJson(intent).pipe(
          mapPersistenceError("Invalid supervisor replacement."),
        );
        if (!row) {
          const payload = yield* encodePayloadJson(wake).pipe(
            mapPersistenceError("Invalid supervisor wake payload."),
          );
          yield* sql`
          INSERT INTO shuv_supervisor_deliveries (event_key,admission_origin,inbound_peer_session_id,
            recipient_home_environment_id, recipient_lead_id, source_environment_id,source_thread_id,
            event_kind,payload_fingerprint,payload_json,state,created_at,updated_at,pending_retarget_json,
            required_runtime_mode,required_interaction_mode,max_runtime_mode,max_interaction_mode)
          VALUES (${key},'inbound',${peerSessionId},${wake.recipient.homeEnvironmentId},${wake.recipient.leadId},
            ${wake.source.environmentId},${wake.source.threadId},${wake.kind},${fingerprint},${payload},'superseding',
            ${now},${now},${encoded},${modes.requiredRuntimeMode},${modes.requiredInteractionMode},${maxRuntimeMode},${maxInteractionMode})
        `.pipe(mapPersistenceError("Failed to admit inbound supervisor wake."));
        } else {
          // Even a mode-incompatible replacement must fence the old receipt before reporting refusal.
          yield* sql`
          UPDATE shuv_supervisor_deliveries SET state = 'superseding', pending_retarget_json = ${encoded},
            required_runtime_mode = ${modes.requiredRuntimeMode}, required_interaction_mode = ${modes.requiredInteractionMode},
            updated_at = ${now} WHERE event_key = ${key}
        `.pipe(mapPersistenceError("Failed to persist supervisor replacement intent."));
          const status = yield* withdrawInbound(row);
          if (status === "observed") return { ...prior, status };
          if (status === "retained")
            return yield* failDelivery(
              "persistence_error",
              "Prior wake withdrawal is unconfirmed.",
            );
          if (valid._tag === "Failure") {
            yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'blocked' WHERE event_key = ${key}`.pipe(
              mapPersistenceError("Failed to record refused replacement."),
            );
            return { ...prior, status: "blocked" };
          }
        }
        const [count] = yield* sql<{
          attempt_count: number;
        }>`SELECT attempt_count FROM shuv_supervisor_deliveries WHERE event_key = ${key}`.pipe(
          mapPersistenceError("Failed to read inbound attempt count."),
        );
        const attempt = PositiveInt.make((count?.attempt_count ?? 0) + 1);
        const receipt = wakeMessageId(key, generation, attempt);
        const dispatch = { ...intent, receipt, attempt };
        const json = yield* encodePendingRetargetJson(dispatch).pipe(
          mapPersistenceError("Invalid inbound attempt."),
        );
        yield* sql`UPDATE shuv_supervisor_deliveries SET pending_retarget_json = ${json}, attempt_count = ${attempt}
        WHERE event_key = ${key} AND state = 'superseding'`.pipe(
          mapPersistenceError("Failed to persist inbound attempt."),
        );
        const result = yield* engine
          .dispatch({
            type: "message.dispatch",
            commandId: wakeCommandId(key, generation, attempt),
            threadId: target.threadId,
            messageId: receipt,
            text: wake.text,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            explicitQueue: true,
            createdBy: "agent",
            creationSource: "mcp",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              ...(yield* DispatchModeLimit),
              runtimeMode: maxRuntimeMode,
              interactionMode: maxInteractionMode,
            }),
            Effect.provideService(DispatchMinTargetModes, {
              minRuntimeMode: modes.requiredRuntimeMode,
              minInteractionMode: modes.requiredInteractionMode,
              expectedProjectId: target.projectId,
            }),
            Effect.result,
          );
        if (result._tag === "Failure") {
          const recovered = yield* recoverInbound(key);
          if (recovered?.state !== "dispatched") {
            if (claimedGeneration === null && !row?.pending_retarget_json)
              yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'pending' WHERE event_key = ${key}`.pipe(
                mapPersistenceError("Failed to defer inbound retry."),
              );
            return yield* failDelivery(
              "persistence_error",
              "Inbound wake not committed.",
              result.failure,
            );
          }
        } else yield* commitInbound(key, dispatch);
        return { status: "queued", deliveryReceiptId: receipt, claimedGeneration: generation };
      }),
    );
  });

  const recordRemoteClaimBackoff = Effect.fnUntraced(function* (row: DeliveryRow, reason: string) {
    const next = yield* nextBackoffIso(row.attempt_count + 1);
    yield* sql`UPDATE shuv_supervisor_deliveries
      SET next_retry_at = ${next}, attempt_count = attempt_count + 1, last_error = ${truncateError(reason)},
        updated_at = ${DateTime.formatIso(yield* DateTime.now)}
      WHERE event_key = ${row.event_key} AND state = ${row.state}
    `.pipe(mapPersistenceError("Failed to defer remote wake."));
  });

  const peerFor = Effect.fnUntraced(function* (
    row: DeliveryRow,
    environmentId: EnvironmentId,
    firstSend = false,
  ) {
    const link =
      Option.isSome(peerLinks) && peerLinks.value.disabled === undefined
        ? yield* peerLinks.value.get(environmentId).pipe(Effect.orElseSucceed(() => Option.none()))
        : Option.none();
    if (
      Option.isSome(link) &&
      row.claimed_peer_link_id !== null &&
      row.claimed_peer_link_id !== PeerLinks.identityOf(link.value)
    ) {
      const unconfirmed =
        row.delivery_receipt_id === null && row.uncertain_replacement_generation === null;
      if (firstSend && unconfirmed) {
        yield* resetToPending(row.event_key);
        return null;
      }
      yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'unresolved', next_retry_at = NULL,
        last_error = 'Peer was paired again. Previous delivery outcome is unknown.', updated_at = ${DateTime.formatIso(yield* DateTime.now)}
        WHERE event_key = ${row.event_key}`.pipe(
        mapPersistenceError("Failed to isolate stale peer claim."),
      );
      return null;
    }
    if (
      Option.isNone(link) ||
      Option.isNone(peerMcpClient) ||
      link.value.access === "read-only" ||
      DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)
    ) {
      yield* recordRemoteClaimBackoff(row, "Peer link unavailable.");
      return null;
    }
    return {
      environmentId,
      expectedLinkIdentity: PeerLinks.identityOf(link.value),
      limits: { runtimeMode: link.value.access, interactionMode: "default" as const },
    };
  });

  const pendingVerification = Effect.fnUntraced(function* (row: DeliveryRow) {
    const [pending] = yield* sql`
      SELECT 1 FROM shuv_supervision_edges
      WHERE child_key = ${row.admitted_child_key} AND revision = ${row.admitted_edge_revision}
        AND parent_home_environment_id = ${row.recipient_home_environment_id}
        AND parent_lead_id = ${row.recipient_lead_id} AND revalidation_pending_at IS NOT NULL
    `.pipe(mapPersistenceError("Failed to check pending supervisor verification."));
    return pending !== undefined;
  });

  const refreshVerification = Effect.fnUntraced(function* (row: DeliveryRow) {
    if (row.admitted_child_key && (yield* pendingVerification(row))) {
      yield* leadSupervision
        .revalidateThreadModes(ThreadId.make(row.source_thread_id))
        .pipe(Effect.catch(() => Effect.void));
    }
  });

  const prepareRemote = Effect.fnUntraced(function* (
    key: string,
    canRefresh: boolean,
    firstSend: boolean,
  ) {
    const row = yield* queryRowByKey(key);
    if (
      !row ||
      row.admission_origin !== "local" ||
      !["dispatched", "superseding", "cancelling"].includes(row.state) ||
      !row.claimed_generation ||
      !row.claimed_target_environment_id ||
      row.claimed_target_environment_id === hereId ||
      !row.claimed_target_project_id ||
      !row.claimed_target_thread_id ||
      !row.claimed_peer_link_id
    )
      return null;
    const now = DateTime.formatIso(yield* DateTime.now);
    if (row.next_retry_at && row.next_retry_at > now) return null;
    const target = {
      environmentId: EnvironmentId.make(row.claimed_target_environment_id),
      projectId: ProjectId.make(row.claimed_target_project_id),
      threadId: ThreadId.make(row.claimed_target_thread_id),
    };
    const peer = yield* peerFor(row, target.environmentId, firstSend);
    if (!peer) return null;
    const payload = yield* decodePayloadJson(row.payload_json).pipe(
      mapPersistenceError("Invalid outbound supervisor wake."),
    );
    const binding = yield* leadSupervision.getActiveBinding(payload.recipient).pipe(Effect.result);
    if (binding._tag === "Failure") {
      yield* recordRemoteClaimBackoff(row, "Could not verify remote binding.");
      return null;
    }
    const active = binding.success;
    let final = row.cancellation_kind === "final";
    if (
      !final &&
      payload.requestId &&
      (payload.kind === "question" || payload.kind === "blocked")
    ) {
      const request = yield* projections
        .getRuntimeRequest(payload.source.threadId, payload.requestId)
        .pipe(Effect.result);
      if (request._tag === "Failure") {
        yield* recordRemoteClaimBackoff(row, "Request status unknown.");
        return null;
      }
      final = request.success?.status !== "pending";
    }

    if (
      final ||
      !active ||
      active.target.environmentId !== target.environmentId ||
      row.cancel_requested_generation !== null ||
      (row.state === "superseding" &&
        (row.uncertain_replacement_generation === null ||
          (!canRefresh && row.uncertain_replacement_generation < active.generation)) &&
        (yield* pendingVerification(row))) ||
      row.state === "cancelling"
    ) {
      const reason: LeadWakeCancelReason = final ? "final" : "transfer";
      const expectedGeneration = PositiveInt.make(
        Math.max(
          row.claimed_generation,
          row.uncertain_replacement_generation ?? 0,
          row.cancel_requested_generation ?? 0,
        ),
      );
      yield* sql`UPDATE shuv_supervisor_deliveries SET cancellation_kind = ${reason},
        state = ${final ? "cancelling" : "superseding"}, cancel_requested_at = ${now},
        cancel_requested_generation = ${expectedGeneration},updated_at = ${now} WHERE event_key = ${key}
      `.pipe(mapPersistenceError("Failed to persist remote cancellation intent."));
      return {
        type: "cancel" as const,
        peer,
        payload,
        reason,
        expectedGeneration,
        target,
        generation: active?.generation,
      };
    }
    if (yield* pendingVerification(row)) {
      if (canRefresh) return { type: "verify" as const, row };
      yield* recordRemoteClaimBackoff(row, "Remote supervision revalidation pending.");
      return null;
    }
    const source = yield* projections.findThread(payload.source.threadId).pipe(Effect.result);
    if (source._tag === "Failure" || !source.success) {
      yield* recordRemoteClaimBackoff(row, "Cannot verify wake source.");
      return null;
    }
    const modes = strictestModes(
      row,
      {
        requiredRuntimeMode: row.required_runtime_mode ?? "full-access",
        requiredInteractionMode: row.required_interaction_mode ?? "default",
      },
      {
        requiredRuntimeMode: source.success.runtimeMode,
        requiredInteractionMode: source.success.interactionMode,
      },
    );
    const { generation } = active;
    // A lost same-host replacement reply still needs withdrawal through the new generation.
    yield* sql`UPDATE shuv_supervisor_deliveries
      SET required_runtime_mode = ${modes.requiredRuntimeMode},required_interaction_mode = ${modes.requiredInteractionMode},
        uncertain_replacement_generation = CASE WHEN claimed_generation < ${generation} THEN ${generation} ELSE uncertain_replacement_generation END,
        updated_at = ${now} WHERE event_key = ${key}
    `.pipe(mapPersistenceError("Failed to persist remote supervisor attempt."));
    return { type: "deliver" as const, peer, payload, generation, target: active.target, modes };
  });

  const runRemote = Effect.fnUntraced(function* (key: string, firstSend = false) {
    if (Option.isNone(peerMcpClient)) return;
    const initial = yield* leadSupervision.withLock(prepareRemote(key, true, firstSend));
    // Plan withdrawals before inspecting an edge. Only a delivery needs fresh target modes.
    if (initial?.type === "verify") yield* refreshVerification(initial.row);
    const plan =
      initial?.type === "verify"
        ? yield* leadSupervision.withLock(prepareRemote(key, false, firstSend))
        : initial;
    if (!plan || plan.type === "verify") return;
    const { peer, target, payload } = plan;
    if (plan.type === "cancel") {
      const response = yield* peerMcpClient.value
        .call({
          ...peer,
          tool: "t3_lead_wake_cancel",
          success: LeadWakeCancelResult,
          arguments: {
            eventKey: payload.eventKey,
            target,
            reason: plan.reason,
            expectedGeneration: plan.expectedGeneration,
          },
        })
        .pipe(Effect.timeout(remoteCallTimeout), Effect.interruptible, Effect.result);
      yield* leadSupervision.withLock(
        Effect.gen(function* () {
          const row = yield* queryRowByKey(key);
          if (
            !row ||
            row.cancellation_kind !== plan.reason ||
            row.cancel_requested_generation !== plan.expectedGeneration ||
            row.state !== (plan.reason === "final" ? "cancelling" : "superseding")
          )
            return;
          if (plan.reason === "transfer") {
            const current = yield* leadSupervision
              .getActiveBinding(payload.recipient)
              .pipe(mapPersistenceError("Failed to verify transfer generation."));
            if (current?.generation !== plan.generation) return;
          }
          const reply = response._tag === "Success" ? response.success : null;
          if (reply?.status === "observed") return yield* markAcknowledged(key);
          if (
            reply?.status === "superseded" &&
            reply.claimedGeneration &&
            reply.claimedGeneration > plan.expectedGeneration
          ) {
            yield* sql`UPDATE shuv_supervisor_deliveries SET uncertain_replacement_generation = ${reply.claimedGeneration}
            WHERE event_key = ${key}`.pipe(
              mapPersistenceError("Failed to advance cancellation fence."),
            );
          }
          if (!reply?.fenced || (reply.status !== "cancelled" && reply.status !== "not_found")) {
            return yield* recordRemoteClaimBackoff(row, "Remote withdrawal unconfirmed.");
          }
          if (plan.reason === "final") return yield* markCancelled(key);
          if (plan.generation !== undefined && plan.generation <= plan.expectedGeneration) {
            yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'blocked', next_retry_at = NULL,
              last_error = 'Refused wake withdrawn.' WHERE event_key = ${key}`.pipe(
              mapPersistenceError("Failed to record withdrawal."),
            );
            return;
          }
          yield* resetToPending(key);
        }),
      );
      return;
    }

    const wake = yield* encodePayloadObject(payload).pipe(
      mapPersistenceError("Invalid outbound supervisor payload."),
    );
    const response = yield* peerMcpClient.value
      .call({
        ...peer,
        tool: "t3_lead_wake_deliver",
        success: LeadWakeDeliverResult,
        arguments: { wake, target, generation: plan.generation, ...plan.modes },
      })
      .pipe(Effect.timeout(remoteCallTimeout), Effect.interruptible, Effect.result);
    let revalidate = false;
    yield* leadSupervision.withLock(
      Effect.gen(function* () {
        const row = yield* queryRowByKey(key);
        if (!row || (row.state !== "dispatched" && row.state !== "superseding")) return;
        const initialClaim = firstSend && row.claimed_generation === plan.generation;
        const err = response._tag === "Failure" ? response.failure : undefined;
        if (
          initialClaim &&
          (PeerMcpClient.isPeerLinkChanged(err) ||
            (PeerMcpClient.isPeerTransportFailure(err) &&
              (err.loss.kind === "sessionNotStarted" ||
                err.loss.kind === "unreachable" ||
                (err.loss.kind === "gateway" && !err.loss.toolRequestSent))))
        ) {
          return yield* resetToPending(key, {
            nextRetryAt:
              row.state === "superseding" ? null : yield* nextBackoffIso(row.attempt_count),
            lastError: "Wake did not reach the peer.",
          });
        }
        const active = yield* leadSupervision
          .getActiveBinding(payload.recipient)
          .pipe(mapPersistenceError("Failed to verify remote generation."));
        if (active?.generation !== plan.generation) return;
        if (response._tag === "Failure") {
          // Don't back off a stronger probe requested while this call was in flight.
          if (
            row.required_runtime_mode !== plan.modes.requiredRuntimeMode ||
            row.required_interaction_mode !== plan.modes.requiredInteractionMode
          )
            return;
          const refused =
            response.failure._tag !== "TimeoutError" &&
            [
              "runtime_mode_escalation_denied",
              "interaction_mode_escalation_denied",
              "thread_not_sendable",
              "thread_not_found",
              "capability_denied",
            ].includes(response.failure.code);
          if (refused && (row.state === "superseding" || !initialClaim)) {
            // writesThreads can refuse before the receiver sees a replacement. Withdraw the
            // previous generation explicitly, and never assume the earlier send did not commit.
            yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling', cancellation_kind = 'transfer',
            next_retry_at = NULL WHERE event_key = ${key}`.pipe(
              mapPersistenceError("Failed to schedule refused wake withdrawal."),
            );
            yield* Queue.offer(drainSignal, undefined);
            return;
          }
          if (initialClaim && refused) {
            revalidate = true;
            return yield* markBlocked(key, "Remote target refused supervisor wake.");
          }
          return yield* recordRemoteClaimBackoff(row, "Remote wake outcome unknown.");
        }
        const reply = response.success;
        if (reply.status === "observed") return yield* markAcknowledged(key);
        if (reply.status === "blocked" || reply.status === "cancelled") {
          revalidate = initialClaim && reply.status === "blocked";
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'blocked', next_retry_at = NULL,
          last_error = 'Receiver refused supervisor wake.' WHERE event_key = ${key}`.pipe(
            mapPersistenceError("Failed to record remote refusal."),
          );
          return;
        }
        if (
          reply.status !== "queued" ||
          reply.claimedGeneration !== plan.generation ||
          !reply.deliveryReceiptId
        ) {
          return yield* recordRemoteClaimBackoff(row, "Remote admission unconfirmed.");
        }
        yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'dispatched', cancellation_kind = NULL,
        claimed_generation = ${plan.generation}, claimed_target_project_id = ${target.projectId},
        claimed_target_thread_id = ${target.threadId}, delivery_receipt_id = ${reply.deliveryReceiptId},
        pending_retarget_json = NULL, uncertain_replacement_generation = NULL, cancel_requested_at = NULL,
        cancel_requested_generation = NULL, next_retry_at = NULL, last_error = NULL,
        updated_at = ${DateTime.formatIso(yield* DateTime.now)} WHERE event_key = ${key}
      `.pipe(mapPersistenceError("Failed to confirm remote supervisor claim."));
      }),
    );
    if (revalidate && payload.source.environmentId === hereId)
      yield* leadSupervision
        .revalidateThreadModes(payload.source.threadId)
        .pipe(Effect.catch(() => Effect.void));
  });

  const processPendingRow = Effect.fnUntraced(function* (eventKey: string) {
    yield* deliveryLocks.withLock(
      eventKey,
      Effect.gen(function* () {
        const pre = yield* queryRowByKey(eventKey);
        if (pre === null || pre.state !== "pending") return;
        const verified = yield* refreshVerification(pre).pipe(Effect.result);
        if (verified._tag === "Failure") {
          yield* leadSupervision.withLock(
            recordRemoteClaimBackoff(pre, "Could not verify supervision edge."),
          );
          return;
        }
        const claimed = yield* leadSupervision.withLock(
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

            if (yield* pendingVerification(row)) {
              yield* recordRemoteClaimBackoff(row, "Supervisor verification pending.");
              return null;
            }
            const peer = yield* peerFor(row, activeBinding.target.environmentId);
            if (!peer) return null;
            yield* sql`UPDATE shuv_supervisor_deliveries
              SET state = 'dispatched', claimed_generation = ${activeBinding.generation},
                claimed_peer_link_id = ${peer.expectedLinkIdentity},
                claimed_target_environment_id = ${peer.environmentId},
                claimed_target_project_id = ${activeBinding.target.projectId},
                claimed_target_thread_id = ${activeBinding.target.threadId},
                next_retry_at = NULL, attempt_count = attempt_count + 1,
                updated_at = ${DateTime.formatIso(now)}
              WHERE event_key = ${eventKey} AND state = 'pending'
            `.pipe(mapPersistenceError("Failed to claim remote supervisor wake."));
            return true;
          }),
        );
        if (claimed) yield* runRemote(eventKey, true);
      }),
    );
  });

  const reconcileAllDispatched = Effect.fnUntraced(function* () {
    const keys = yield* sql<{ event_key: string }>`
      SELECT event_key FROM shuv_supervisor_deliveries
      WHERE admission_origin = 'local' AND state IN ('dispatched', 'cancelling', 'superseding')
      ORDER BY created_at
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan dispatched deliveries."));

    for (const { event_key: key } of keys) {
      yield* deliveryLocks.withLock(
        key,
        Effect.gen(function* () {
          const remote = yield* leadSupervision.withLock(
            Effect.gen(function* () {
              const current = yield* queryRowByKey(key);
              if (!current || current.admission_origin !== "local") return false;
              if (
                current.claimed_target_environment_id !== null &&
                current.claimed_target_environment_id !== hereId
              )
                return true;
              if (current.state === "cancelling" || current.state === "superseding") {
                yield* reconcileLocalDispatchedRowLocked(current, null);
                return false;
              }
              if (current.state !== "dispatched") return false;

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
              if (Option.isNone(activeBindingOpt)) return false;
              yield* reconcileLocalDispatchedRowLocked(current, activeBindingOpt.value);
              return false;
            }),
          );
          if (remote)
            yield* runRemote(key).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Remote supervisor reconciliation deferred", { cause }),
              ),
            );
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
        WHERE admission_origin = 'local' AND state = 'pending'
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
        const remote = yield* leadSupervision.withLock(
          Effect.gen(function* () {
            const row = yield* queryRowByKey(eventKey);
            if (row === null) return;
            if (row.state === "pending" || row.state === "blocked") {
              yield* markCancelled(eventKey);
              return;
            }
            if (["dispatched", "superseding", "acknowledged", "cancelling"].includes(row.state)) {
              yield* sql`
                  UPDATE shuv_supervisor_deliveries
                  SET state = 'cancelling', cancellation_kind = 'final', next_retry_at = NULL,
                    cancel_requested_at = ${DateTime.formatIso(yield* DateTime.now)},
                    cancel_requested_generation = COALESCE(uncertain_replacement_generation,claimed_generation)
                  WHERE event_key = ${eventKey} AND state IN ('dispatched', 'superseding', 'acknowledged','cancelling')
                `.pipe(mapPersistenceError("Failed to withdraw supervisor question."));
            }
            if (row.claimed_target_environment_id !== hereId) return true;
            yield* cancelInLock(eventKey);
          }),
        );
        if (remote) yield* deliveryLocks.withLock(eventKey, runRemote(eventKey));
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

  // A terminal run can precede its last background event. Startup rechecks the latest
  // projection; live retries keep the original edge revision for admission.
  type HeldCompletion = { run: OrchestrationV2Run; supervisor: SupervisorSnapshot };
  const heldCompletions = new Map<ThreadId, Map<RunId, HeldCompletion>>();
  const clearHeldCompletion = (threadId: ThreadId, runId: RunId) => {
    const held = heldCompletions.get(threadId);
    if (held?.delete(runId) && held.size === 0) heldCompletions.delete(threadId);
  };
  const enqueueWorkerRunCompletion = Effect.fnUntraced(function* (
    thread: OrchestrationV2AppThread,
    run: OrchestrationV2Run,
    supervisor: SupervisorSnapshot,
  ) {
    if (run.status !== "completed" && run.status !== "failed" && run.status !== "interrupted") {
      return;
    }
    if (run.status === "completed" && supervisor.subject.kind === "lead") return;
    const { id: rootRunId, run: root } = yield* canonicalRootRun(thread.id, run);
    if (
      ((run.status === "completed" || supervisor.subject.kind !== "lead") &&
        (run.userMessageId.startsWith("message:supervisor-wake:") ||
          root.userMessageId.startsWith("message:supervisor-wake:"))) ||
      (yield* isRunOwnedByDelegatedTask(thread, run, rootRunId))
    )
      return;

    if (run.status === "completed") {
      const { subagents } = yield* projections
        .getThreadRecords(thread.id, ["subagents"], {
          omitSettledSubagents: true,
        })
        .pipe(mapPersistenceError("Failed to check live subagents."));
      const shell = yield* projections
        .getThreadShell(thread.id)
        .pipe(mapPersistenceError("Failed to check pending background work."));
      if (
        subagents.some((task) => task.origin === "app_owned" && subagentHoldsCompletion(task)) ||
        shell?.activeRunId != null ||
        backgroundWorkHoldsCompletion(shell?.pendingBackgroundTasks ?? [])
      ) {
        const held = heldCompletions.get(thread.id) ?? new Map<RunId, HeldCompletion>();
        held.set(run.id, { run, supervisor });
        heldCompletions.set(thread.id, held);
        return;
      }
    }
    clearHeldCompletion(thread.id, run.id);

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
    if (supervisor === null || supervisor.subject.kind === "lead") return;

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
      if (event.type === "run.updated" && event.payload.status === "rolled_back")
        clearHeldCompletion(event.threadId, event.payload.id);
      if (event.type === "thread.deleted" || event.type === "thread.archived")
        heldCompletions.delete(event.threadId);
      const held = heldCompletions.get(event.threadId);
      if (
        held &&
        ((event.type === "subagent.updated" && isTerminalTaskStatus(event.payload.status)) ||
          (event.type === "run.updated" && event.payload.completedAt !== null) ||
          event.type === "provider-thread.updated" ||
          event.type === "thread.pull-request-synced" ||
          event.type === "thread.pull-request-link-updated" ||
          (event.type === "turn-item.updated" && turnItemUpdateCanEndBackgroundWork(event.payload)))
      ) {
        const thread = yield* projections
          .findThread(event.threadId)
          .pipe(mapPersistenceError("Failed to read thread for held completion."));
        if (thread) {
          for (const { run, supervisor } of held.values()) {
            yield* enqueueWorkerRunCompletion(thread, run, supervisor);
          }
        }
      }
      if (event.type === "run.created" || event.type === "run.updated") {
        // 1. Acknowledge any locally dispatched supervisor wake whose run has been observed.
        if (isObservedRunStatus(event.payload.status)) {
          const matching = yield* sql<{ readonly event_key: string }>`
            SELECT event_key
            FROM shuv_supervisor_deliveries
            WHERE admission_origin = 'local' AND state IN ('dispatched', 'cancelling', 'superseding')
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
        if (
          supervisor.subject.kind === "lead" &&
          task.status !== "failed" &&
          task.status !== "interrupted"
        )
          return;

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
            (target.subject.kind === "lead" &&
              task.status !== "failed" &&
              task.status !== "interrupted") ||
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
          (target.subject.kind === "lead" &&
            task.status !== "failed" &&
            task.status !== "interrupted") ||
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
      yield* leadSupervision.registerRetirementHook(() =>
        Queue.offer(drainSignal, undefined).pipe(Effect.asVoid),
      );
      yield* leadSupervision.registerRotationHook(fenceRotationInLock);
      yield* leadSupervision.registerModeDetachHook(({ cancellingEventKeys: keys, drainRemote }) =>
        Effect.forEach(keys, cancelInLock, { discard: true }).pipe(
          Effect.tap(() => (drainRemote ? Queue.offer(drainSignal, undefined) : Effect.void)),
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
                engine.streamReactorStoredEvents("withTurnItems", afterSequence),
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
      SELECT * FROM shuv_supervisor_deliveries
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
    receiveInboundWake,
    cancelInboundWake,
    enqueueWake,
    cancelPendingWakesForRequest,
    drain,
    listDeliveries,
    getDelivery,
    handleEvent,
  });
});

export const layer = Layer.effect(SupervisorDelivery, make);
