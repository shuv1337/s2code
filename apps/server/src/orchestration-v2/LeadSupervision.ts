import {
  EnvironmentId,
  EventId,
  IsoDateTime,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  type LeadBinding,
  LeadId,
  type LeadRef,
  type LeadRole,
  LeadSupervisionError,
  type LeadSupervisionErrorReason,
  type LeadSupervisionSnapshot,
  type LeadTarget,
  SupervisedSubject,
  SupervisionCommand,
  SupervisionCommandResult,
  type SupervisionEdge,
  type SupervisionOwnership,
  type SupervisorDelivery,
  type SupervisorDeliveryState,
  type SupervisorWakeKind,
  leadRefKey,
  sameLeadRef,
  sameScopedThreadRef,
  supervisedSubjectKey,
} from "@t3tools/contracts/leadSupervision";
import {
  isProviderNativeSubagentThread,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import { isRuntimeModeAbove, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_SUPERVISION_DEPTH = 32;
const SNAPSHOT_DELIVERY_LIMIT = 200;

interface LeadBindingRow {
  readonly home_environment_id: string;
  readonly lead_id: string;
  readonly generation: number;
  readonly role: "pm" | "lead";
  readonly target_environment_id: string;
  readonly target_project_id: string;
  readonly target_thread_id: string;
  readonly state: "active" | "retired";
  readonly bound_at: string;
  readonly retired_at: string | null;
}

interface SupervisionEdgeRow {
  readonly child_key: string;
  readonly child_kind: "lead" | "worker";
  readonly child_json: string;
  readonly parent_home_environment_id: string | null;
  readonly parent_lead_id: string | null;
  readonly previous_parent_home_environment_id: string | null;
  readonly previous_parent_lead_id: string | null;
  readonly revision: number;
  readonly ownership: SupervisionOwnership;
  readonly changed_at: string;
}

interface SupervisorDeliveryRow {
  readonly event_id: string;
  readonly recipient_home_environment_id: string;
  readonly recipient_lead_id: string;
  readonly source_environment_id: string;
  readonly source_thread_id: string;
  readonly task_id: string | null;
  readonly run_id: string | null;
  readonly request_id: string | null;
  readonly kind: SupervisorWakeKind;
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

interface ReceiptRow {
  readonly payload_fingerprint: string;
  readonly result_json: string;
}

export interface LeadSupervisionDispatchOptions {
  readonly callerMaxRuntimeMode?: RuntimeMode | undefined;
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

export interface RemoteTargetVerification {
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly isNativeSubagent?: boolean | undefined;
}

export type RemoteTargetVerifier = (
  target: LeadTarget,
) => Effect.Effect<RemoteTargetVerification | null, LeadSupervisionError>;

/** Optional remote target verifier; when unset, PeerMcpClient verifies remote targets or fails closed. */
export const LeadSupervisionRemoteTargetVerifier = Context.Reference<
  RemoteTargetVerifier | undefined
>("t3/orchestration-v2/LeadSupervision/RemoteTargetVerifier", {
  defaultValue: () => undefined,
});

export interface LeadRotationEvent {
  readonly lead: LeadRef;
  readonly previousBinding: LeadBinding;
  readonly nextBinding: LeadBinding;
}

export interface ThreadSupervisorMatch {
  readonly subject: SupervisedSubject;
  readonly edge: SupervisionEdge;
  readonly parentLead: LeadRef;
  readonly parentActiveBinding: LeadBinding | null;
}

interface SequencedSnapshot {
  readonly seq: number;
  readonly snapshot: LeadSupervisionSnapshot;
}

interface VerifiedTargetInfo {
  readonly runtimeMode: RuntimeMode;
}

const RemoteThreadReadSummary = Schema.Struct({
  thread: Schema.Struct({
    threadId: ThreadId,
    projectId: Schema.optional(ProjectId),
    runtimeMode: Schema.optional(RuntimeMode),
    creationSource: Schema.optional(Schema.String),
    relationshipToParent: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});

const decodeCommand = Schema.decodeUnknownEffect(SupervisionCommand);
const decodeSubjectJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisedSubject));
const decodeResultJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SupervisionCommandResult),
);
const encodeResultJson = Schema.encodeEffect(Schema.fromJsonString(SupervisionCommandResult));
const encodeSubjectJson = Schema.encodeEffect(Schema.fromJsonString(SupervisedSubject));

const failSupervision = (reason: LeadSupervisionErrorReason, detail: string) =>
  Effect.fail(
    new LeadSupervisionError({
      reason,
      detail: TrimmedNonEmptyString.make(detail),
    }),
  );

const mapPersistenceError =
  (detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, LeadSupervisionError, R> =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("lead supervision persistence operation failed", { detail, cause }),
      ),
      Effect.mapError(
        () =>
          new LeadSupervisionError({
            reason: "persistence_error",
            detail: TrimmedNonEmptyString.make(detail),
          }),
      ),
    );

const bindingFromRow = (row: LeadBindingRow): LeadBinding => ({
  lead: {
    homeEnvironmentId: EnvironmentId.make(row.home_environment_id),
    leadId: LeadId.make(row.lead_id),
  },
  role: row.role,
  target: {
    environmentId: EnvironmentId.make(row.target_environment_id),
    projectId: ProjectId.make(row.target_project_id),
    threadId: ThreadId.make(row.target_thread_id),
  },
  generation: PositiveInt.make(row.generation),
  state: row.state,
  boundAt: IsoDateTime.make(row.bound_at),
  ...(row.retired_at === null ? {} : { retiredAt: IsoDateTime.make(row.retired_at) }),
});

const deliveryFromRow = (row: SupervisorDeliveryRow): SupervisorDelivery => ({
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

const sameLinkOrigin = (
  left: OrchestrationV2LinkOrigin | null | undefined,
  right: OrchestrationV2LinkOrigin | null | undefined,
): boolean => left != null && right != null && left.sessionId === right.sessionId;

export class LeadSupervision extends Context.Service<
  LeadSupervision,
  {
    readonly snapshot: () => Effect.Effect<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly changes: Stream.Stream<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly rotations: Stream.Stream<LeadRotationEvent>;
    readonly dispatch: (
      command: SupervisionCommand,
      options?: LeadSupervisionDispatchOptions,
    ) => Effect.Effect<SupervisionCommandResult, LeadSupervisionError>;
    readonly getActiveBinding: (
      lead: LeadRef,
    ) => Effect.Effect<LeadBinding | null, LeadSupervisionError>;
    readonly getActiveBindingForThread: (
      ref: ScopedThreadRef,
    ) => Effect.Effect<LeadBinding | null, LeadSupervisionError>;
    readonly getEdgeForSubject: (
      subject: SupervisedSubject,
    ) => Effect.Effect<SupervisionEdge | null, LeadSupervisionError>;
    readonly getSupervisorForThread: (
      ref: ScopedThreadRef,
    ) => Effect.Effect<ThreadSupervisorMatch | null, LeadSupervisionError>;
    readonly isManagedThread: (
      ref: ScopedThreadRef,
    ) => Effect.Effect<boolean, LeadSupervisionError>;
    readonly onThreadRemoved: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<SupervisionEdge>, LeadSupervisionError>;
    readonly notifyUpdated: () => Effect.Effect<void, LeadSupervisionError>;
  }
>()("t3/orchestration-v2/LeadSupervision") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const hereId = yield* environmentIdentity.getEnvironmentId;
  const customRemoteVerifier = yield* LeadSupervisionRemoteTargetVerifier;
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const lock = yield* Semaphore.make(1);
  const sequence = yield* Ref.make(0);
  const updates = yield* PubSub.sliding<SequencedSnapshot>(1);
  const rotationHub = yield* PubSub.unbounded<LeadRotationEvent>();

  const edgeFromRow = Effect.fnUntraced(function* (row: SupervisionEdgeRow) {
    const child = yield* decodeSubjectJson(row.child_json).pipe(
      mapPersistenceError("Stored supervision edge child could not be decoded."),
    );
    const parent =
      row.parent_home_environment_id !== null && row.parent_lead_id !== null
        ? {
            homeEnvironmentId: EnvironmentId.make(row.parent_home_environment_id),
            leadId: LeadId.make(row.parent_lead_id),
          }
        : null;
    const previousParent =
      row.previous_parent_home_environment_id !== null && row.previous_parent_lead_id !== null
        ? {
            homeEnvironmentId: EnvironmentId.make(row.previous_parent_home_environment_id),
            leadId: LeadId.make(row.previous_parent_lead_id),
          }
        : null;
    const edge: SupervisionEdge = {
      child,
      parent,
      previousParent,
      revision: NonNegativeInt.make(row.revision),
      ownership: row.ownership,
      changedAt: IsoDateTime.make(row.changed_at),
    };
    return edge;
  });

  const readSnapshotUnsafe = Effect.fnUntraced(function* () {
    const bindingRows = yield* sql<LeadBindingRow>`
      SELECT
        home_environment_id,
        lead_id,
        generation,
        role,
        target_environment_id,
        target_project_id,
        target_thread_id,
        state,
        bound_at,
        retired_at
      FROM shuv_lead_bindings
      ORDER BY home_environment_id, lead_id, generation DESC
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read lead bindings."));
    const edgeRows = yield* sql<SupervisionEdgeRow>`
      SELECT
        child_key,
        child_kind,
        child_json,
        parent_home_environment_id,
        parent_lead_id,
        previous_parent_home_environment_id,
        previous_parent_lead_id,
        revision,
        ownership,
        changed_at
      FROM shuv_supervision_edges
      ORDER BY child_key
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read supervision edges."));
    const deliveryRows = yield* sql<SupervisorDeliveryRow>`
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
      ORDER BY updated_at DESC, event_id ASC
      LIMIT ${SNAPSHOT_DELIVERY_LIMIT}
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read supervisor deliveries."));
    const edges = yield* Effect.forEach(edgeRows, edgeFromRow);
    return {
      bindings: bindingRows.map(bindingFromRow),
      edges,
      deliveries: deliveryRows.map(deliveryFromRow),
    } satisfies LeadSupervisionSnapshot;
  });

  const publishSnapshot = Effect.fnUntraced(function* () {
    const snap = yield* readSnapshotUnsafe();
    const seq = yield* Ref.updateAndGet(sequence, (current) => current + 1);
    yield* PubSub.publish(updates, { seq, snapshot: snap });
    return snap;
  });

  const readLocalThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionStore
      .findThread(threadId)
      .pipe(mapPersistenceError("Failed to read local thread projection."));
  });

  const verifyRemoteTarget = Effect.fnUntraced(function* (
    target: LeadTarget,
    options?: LeadSupervisionDispatchOptions,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError> {
    let verified: RemoteTargetVerification | null;
    if (customRemoteVerifier !== undefined) {
      verified = yield* customRemoteVerifier(target);
    } else if (Option.isSome(peerMcpClient)) {
      const response = yield* peerMcpClient.value
        .call({
          environmentId: target.environmentId,
          tool: "t3_thread_read",
          arguments: { threadId: target.threadId, limit: 1 },
          limits: {
            runtimeMode: options?.callerMaxRuntimeMode ?? "approval-required",
            interactionMode: "plan",
          },
          success: RemoteThreadReadSummary,
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote supervision target verification failed", {
              environmentId: target.environmentId,
              threadId: target.threadId,
              cause,
            }),
          ),
          Effect.mapError(
            () =>
              new LeadSupervisionError({
                reason: "target_unavailable",
                detail: TrimmedNonEmptyString.make(
                  "Remote supervision target could not be verified on its host environment.",
                ),
              }),
          ),
        );
      if (response.thread.projectId === undefined || response.thread.runtimeMode === undefined) {
        return yield* failSupervision(
          "target_unavailable",
          "Remote target verification omitted projectId or runtimeMode.",
        );
      }
      verified = {
        projectId: response.thread.projectId,
        runtimeMode: response.thread.runtimeMode,
        isNativeSubagent:
          response.thread.relationshipToParent === "subagent" &&
          response.thread.creationSource === "provider",
      };
    } else {
      return yield* failSupervision(
        "target_unavailable",
        "Remote supervision target cannot be bound or adopted without host verification.",
      );
    }

    if (
      verified === null ||
      verified.projectId !== target.projectId ||
      verified.isNativeSubagent === true
    ) {
      return yield* failSupervision(
        "target_unavailable",
        "Remote target thread is unavailable, mismatched with projectId, or is a provider-native subagent.",
      );
    }
    if (
      options?.callerMaxRuntimeMode !== undefined &&
      isRuntimeModeAbove(verified.runtimeMode, options.callerMaxRuntimeMode)
    ) {
      return yield* failSupervision(
        "capability_denied",
        "Caller cannot bind, rotate, retire, or supervise a remote thread running above its permitted runtime mode.",
      );
    }
    return { runtimeMode: verified.runtimeMode };
  });

  const resolveTargetInfo = Effect.fnUntraced(function* (
    target: LeadTarget,
    options?: LeadSupervisionDispatchOptions,
    remoteCache?: ReadonlyMap<string, VerifiedTargetInfo>,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError> {
    if (target.environmentId !== hereId) {
      const cacheKey = `${target.environmentId}:${target.projectId}:${target.threadId}`;
      const cached = remoteCache?.get(cacheKey);
      if (cached !== undefined) {
        if (
          options?.callerMaxRuntimeMode !== undefined &&
          isRuntimeModeAbove(cached.runtimeMode, options.callerMaxRuntimeMode)
        ) {
          return yield* failSupervision(
            "capability_denied",
            "Caller cannot bind, rotate, retire, or supervise a remote thread running above its permitted runtime mode.",
          );
        }
        return cached;
      }
      return yield* verifyRemoteTarget(target, options);
    }
    const thread = yield* readLocalThread(target.threadId);
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.archivedAt !== null ||
      thread.projectId !== target.projectId ||
      isProviderNativeSubagentThread(thread)
    ) {
      return yield* failSupervision(
        "target_unavailable",
        "Target thread is unavailable, archived, deleted, mismatched with projectId, or is a provider-native subagent.",
      );
    }
    if (
      options?.callerLinkOrigin !== undefined &&
      !sameLinkOrigin(thread.linkOrigin, options.callerLinkOrigin)
    ) {
      return yield* failSupervision(
        "capability_denied",
        "A linked caller may only supervise threads created within its own link.",
      );
    }
    if (
      options?.callerMaxRuntimeMode !== undefined &&
      isRuntimeModeAbove(thread.runtimeMode, options.callerMaxRuntimeMode)
    ) {
      return yield* failSupervision(
        "capability_denied",
        "Caller cannot bind, rotate, retire, or supervise a thread running above its permitted runtime mode.",
      );
    }
    return { runtimeMode: thread.runtimeMode };
  });

  const queryActiveBinding = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT
        home_environment_id,
        lead_id,
        generation,
        role,
        target_environment_id,
        target_project_id,
        target_thread_id,
        state,
        bound_at,
        retired_at
      FROM shuv_lead_bindings
      WHERE home_environment_id = ${lead.homeEnvironmentId}
        AND lead_id = ${lead.leadId}
        AND state = 'active'
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active lead binding."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryLatestBinding = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT
        home_environment_id,
        lead_id,
        generation,
        role,
        target_environment_id,
        target_project_id,
        target_thread_id,
        state,
        bound_at,
        retired_at
      FROM shuv_lead_bindings
      WHERE home_environment_id = ${lead.homeEnvironmentId}
        AND lead_id = ${lead.leadId}
      ORDER BY generation DESC
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load latest lead binding."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryActiveBindingByTarget = Effect.fnUntraced(function* (ref: ScopedThreadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT
        home_environment_id,
        lead_id,
        generation,
        role,
        target_environment_id,
        target_project_id,
        target_thread_id,
        state,
        bound_at,
        retired_at
      FROM shuv_lead_bindings
      WHERE target_environment_id = ${ref.environmentId}
        AND target_thread_id = ${ref.threadId}
        AND state = 'active'
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active lead binding for target thread."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryEdgeByChildKey = Effect.fnUntraced(function* (childKey: string) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT
        child_key,
        child_kind,
        child_json,
        parent_home_environment_id,
        parent_lead_id,
        previous_parent_home_environment_id,
        previous_parent_lead_id,
        revision,
        ownership,
        changed_at
      FROM shuv_supervision_edges
      WHERE child_key = ${childKey}
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryActiveWorkerEdgeByTarget = Effect.fnUntraced(function* (ref: ScopedThreadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT
        child_key,
        child_kind,
        child_json,
        parent_home_environment_id,
        parent_lead_id,
        previous_parent_home_environment_id,
        previous_parent_lead_id,
        revision,
        ownership,
        changed_at
      FROM shuv_supervision_edges
      WHERE child_kind = 'worker'
        AND json_extract(child_json, '$.environmentId') = ${ref.environmentId}
        AND json_extract(child_json, '$.threadId') = ${ref.threadId}
        AND parent_lead_id IS NOT NULL
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active worker supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryDirectChildEdges = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT
        child_key,
        child_kind,
        child_json,
        parent_home_environment_id,
        parent_lead_id,
        previous_parent_home_environment_id,
        previous_parent_lead_id,
        revision,
        ownership,
        changed_at
      FROM shuv_supervision_edges
      WHERE parent_home_environment_id = ${lead.homeEnvironmentId}
        AND parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load direct supervised child edges."));
    return yield* Effect.forEach(rows, edgeFromRow);
  });

  const detachDirectChildren = Effect.fnUntraced(function* (lead: LeadRef, nowIso: IsoDateTime) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT
        child_key,
        child_kind,
        child_json,
        parent_home_environment_id,
        parent_lead_id,
        previous_parent_home_environment_id,
        previous_parent_lead_id,
        revision,
        ownership,
        changed_at
      FROM shuv_supervision_edges
      WHERE parent_home_environment_id = ${lead.homeEnvironmentId}
        AND parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load supervised children for detachment."));
    const detached: Array<SupervisionEdge> = [];
    for (const row of rows) {
      const nextRevision = NonNegativeInt.make(row.revision + 1);
      yield* sql`
        UPDATE shuv_supervision_edges
        SET
          parent_home_environment_id = NULL,
          parent_lead_id = NULL,
          previous_parent_home_environment_id = ${lead.homeEnvironmentId},
          previous_parent_lead_id = ${lead.leadId},
          revision = ${nextRevision},
          changed_at = ${nowIso}
        WHERE child_key = ${row.child_key}
      `.pipe(mapPersistenceError("Failed to detach supervised child edge."));
      const edge = yield* edgeFromRow({
        ...row,
        parent_home_environment_id: null,
        parent_lead_id: null,
        previous_parent_home_environment_id: lead.homeEnvironmentId,
        previous_parent_lead_id: lead.leadId,
        revision: nextRevision,
        changed_at: nowIso,
      });
      detached.push(edge);
    }
    return detached;
  });

  /** Pre-verifies any remote targets outside the SQLite transaction while holding the mutation lock. */
  const preverifyRemoteTargets = Effect.fnUntraced(function* (
    command: SupervisionCommand,
    options?: LeadSupervisionDispatchOptions,
  ) {
    const cache = new Map<string, VerifiedTargetInfo>();
    const verifyIfRemote = (target: LeadTarget, verifyOptions?: LeadSupervisionDispatchOptions) =>
      target.environmentId === hereId
        ? Effect.void
        : Effect.gen(function* () {
            const key = `${target.environmentId}:${target.projectId}:${target.threadId}`;
            if (cache.has(key)) return;
            const verified = yield* verifyRemoteTarget(target, verifyOptions);
            cache.set(key, verified);
          });

    switch (command.type) {
      case "lead.bind": {
        yield* verifyIfRemote(command.target, options);
        const active = yield* queryActiveBinding(command.lead);
        if (active !== null) {
          yield* verifyIfRemote(active.target, options);
          const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
          if (ownEdge?.parent != null) {
            const parentActive = yield* queryActiveBinding(ownEdge.parent);
            if (parentActive !== null) {
              yield* verifyIfRemote(parentActive.target);
            }
          }
          const directChildren = yield* queryDirectChildEdges(command.lead);
          for (const edge of directChildren) {
            if (edge.child.kind === "worker") {
              yield* verifyIfRemote({
                environmentId: edge.child.environmentId,
                projectId: edge.child.projectId,
                threadId: edge.child.threadId,
              });
            } else {
              const childActive = yield* queryActiveBinding(edge.child.lead);
              if (childActive !== null) {
                yield* verifyIfRemote(childActive.target);
              }
            }
          }
        }
        break;
      }
      case "supervision.reparent": {
        if (command.parent !== null) {
          const parentActive = yield* queryActiveBinding(command.parent);
          if (parentActive !== null) {
            yield* verifyIfRemote(parentActive.target, options);
          }
          if (command.child.kind === "worker") {
            yield* verifyIfRemote(command.child, options);
          } else {
            const childActive = yield* queryActiveBinding(command.child.lead);
            if (childActive !== null) {
              yield* verifyIfRemote(childActive.target, options);
            }
          }
        }
        break;
      }
      case "lead.retire": {
        const active = yield* queryActiveBinding(command.lead);
        if (
          active !== null &&
          (options?.callerMaxRuntimeMode !== undefined || options?.callerLinkOrigin !== undefined)
        ) {
          yield* verifyIfRemote(active.target, options);
        }
        break;
      }
    }
    return cache;
  });

  const dispatch: LeadSupervision["Service"]["dispatch"] = Effect.fn("LeadSupervision.dispatch")(
    function* (rawCommand, options) {
      const command = yield* decodeCommand(rawCommand).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("invalid lead supervision command payload", { cause }),
        ),
        Effect.mapError(
          () =>
            new LeadSupervisionError({
              reason: "request_conflict",
              detail: TrimmedNonEmptyString.make("Invalid lead supervision command payload."),
            }),
        ),
      );
      const fingerprint = canonicalJsonDigest(command);

      // Check idempotent receipt before remote verification so replays never require network round-trips.
      const preReceiptRows = yield* sql<ReceiptRow>`
        SELECT payload_fingerprint, result_json
        FROM shuv_lead_supervision_receipts
        WHERE command_id = ${command.commandId}
        LIMIT 1
      `.pipe(mapPersistenceError("Failed to read supervision command receipt."));
      const preReceipt = preReceiptRows[0];
      if (preReceipt !== undefined) {
        if (preReceipt.payload_fingerprint !== fingerprint) {
          return yield* failSupervision(
            "request_conflict",
            "Command ID was already used with a different supervision payload.",
          );
        }
        const parsed = yield* decodeResultJson(preReceipt.result_json).pipe(
          mapPersistenceError("Stored supervision command receipt could not be decoded."),
        );
        return { ...parsed, replayed: true } satisfies SupervisionCommandResult;
      }

      const remoteCache = yield* preverifyRemoteTargets(command, options);
      const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
      let rotation: LeadRotationEvent | null = null;

      const result = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const existingReceipts = yield* sql<ReceiptRow>`
              SELECT payload_fingerprint, result_json
              FROM shuv_lead_supervision_receipts
              WHERE command_id = ${command.commandId}
              LIMIT 1
            `.pipe(mapPersistenceError("Failed to read supervision command receipt."));
            const existingReceipt = existingReceipts[0];
            if (existingReceipt !== undefined) {
              if (existingReceipt.payload_fingerprint !== fingerprint) {
                return yield* failSupervision(
                  "request_conflict",
                  "Command ID was already used with a different supervision payload.",
                );
              }
              const parsed = yield* decodeResultJson(existingReceipt.result_json).pipe(
                mapPersistenceError("Stored supervision command receipt could not be decoded."),
              );
              return { ...parsed, replayed: true } satisfies SupervisionCommandResult;
            }

            let committed: SupervisionCommandResult;

            switch (command.type) {
              case "lead.bind": {
                const nextTargetInfo = yield* resolveTargetInfo(
                  command.target,
                  options,
                  remoteCache,
                );
                const active = yield* queryActiveBinding(command.lead);
                const latest = active ?? (yield* queryLatestBinding(command.lead));

                if (active !== null) {
                  if (
                    command.expectedGeneration !== active.generation ||
                    !sameScopedThreadRef(command.expectedThread, {
                      environmentId: active.target.environmentId,
                      threadId: active.target.threadId,
                    })
                  ) {
                    return yield* failSupervision(
                      "stale_binding",
                      "Expected generation or thread does not match the active lead binding.",
                    );
                  }
                  if (command.role !== active.role) {
                    return yield* failSupervision(
                      "invalid_role",
                      "Cannot change a logical lead's role while rotating its binding.",
                    );
                  }
                  // Verify caller permissions against the existing bound thread before rotating off it.
                  yield* resolveTargetInfo(active.target, options, remoteCache);
                } else if (latest !== null) {
                  if (
                    command.expectedGeneration !== latest.generation ||
                    command.expectedThread !== null
                  ) {
                    return yield* failSupervision(
                      "stale_binding",
                      "Expected generation or thread does not match the retired lead binding.",
                    );
                  }
                  if (command.role !== latest.role) {
                    return yield* failSupervision(
                      "invalid_role",
                      "Cannot change a logical lead's role when rebinding.",
                    );
                  }
                } else if (
                  (command.expectedGeneration !== null && command.expectedGeneration !== 0) ||
                  command.expectedThread !== null
                ) {
                  return yield* failSupervision(
                    "stale_binding",
                    "Initial lead binding requires expectedGeneration null (or 0) and expectedThread null.",
                  );
                }

                const existingTargetOwner = yield* queryActiveBindingByTarget({
                  environmentId: command.target.environmentId,
                  threadId: command.target.threadId,
                });
                if (
                  existingTargetOwner !== null &&
                  !sameLeadRef(existingTargetOwner.lead, command.lead)
                ) {
                  return yield* failSupervision(
                    "target_unavailable",
                    "Target thread is already actively bound to another logical lead.",
                  );
                }

                // Prevent binding a lead onto a thread that is already actively adopted as a worker alias.
                const activeWorkerEdge = yield* queryActiveWorkerEdgeByTarget({
                  environmentId: command.target.environmentId,
                  threadId: command.target.threadId,
                });
                if (activeWorkerEdge !== null) {
                  return yield* failSupervision(
                    "invalid_role",
                    "Target thread is currently adopted as a supervised worker; detach the worker edge before binding it as a lead.",
                  );
                }

                // On rotation, ensure parent and direct children still satisfy non-increasing permissions atomically.
                if (active !== null) {
                  const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
                  if (ownEdge?.parent != null) {
                    const parentActive = yield* queryActiveBinding(ownEdge.parent);
                    if (parentActive !== null) {
                      const parentInfo = yield* resolveTargetInfo(
                        parentActive.target,
                        undefined,
                        remoteCache,
                      );
                      if (isRuntimeModeAbove(nextTargetInfo.runtimeMode, parentInfo.runtimeMode)) {
                        return yield* failSupervision(
                          "capability_denied",
                          "Cannot rotate a supervised lead onto a thread running above its parent supervisor's runtime mode.",
                        );
                      }
                    }
                  }
                  const directChildren = yield* queryDirectChildEdges(command.lead);
                  for (const childEdge of directChildren) {
                    const childTarget: LeadTarget | null =
                      childEdge.child.kind === "worker"
                        ? {
                            environmentId: childEdge.child.environmentId,
                            projectId: childEdge.child.projectId,
                            threadId: childEdge.child.threadId,
                          }
                        : ((yield* queryActiveBinding(childEdge.child.lead))?.target ?? null);
                    if (childTarget === null) continue;
                    const childInfo = yield* resolveTargetInfo(childTarget, undefined, remoteCache);
                    if (isRuntimeModeAbove(childInfo.runtimeMode, nextTargetInfo.runtimeMode)) {
                      return yield* failSupervision(
                        "capability_denied",
                        "Cannot rotate a lead onto a narrower-mode thread while it supervises a higher-access child.",
                      );
                    }
                  }
                }

                const nextGeneration = PositiveInt.make((latest?.generation ?? 0) + 1);
                if (active !== null) {
                  yield* sql`
                    UPDATE shuv_lead_bindings
                    SET state = 'retired', retired_at = ${nowIso}
                    WHERE home_environment_id = ${active.lead.homeEnvironmentId}
                      AND lead_id = ${active.lead.leadId}
                      AND generation = ${active.generation}
                  `.pipe(mapPersistenceError("Failed to retire previous lead binding."));
                }

                yield* sql`
                  INSERT INTO shuv_lead_bindings (
                    home_environment_id,
                    lead_id,
                    generation,
                    role,
                    target_environment_id,
                    target_project_id,
                    target_thread_id,
                    state,
                    bound_at,
                    retired_at
                  ) VALUES (
                    ${command.lead.homeEnvironmentId},
                    ${command.lead.leadId},
                    ${nextGeneration},
                    ${command.role},
                    ${command.target.environmentId},
                    ${command.target.projectId},
                    ${command.target.threadId},
                    'active',
                    ${nowIso},
                    NULL
                  )
                `.pipe(mapPersistenceError("Failed to insert active lead binding."));

                const nextBinding: LeadBinding = {
                  lead: command.lead,
                  role: command.role,
                  target: command.target,
                  generation: nextGeneration,
                  state: "active",
                  boundAt: nowIso,
                };
                if (active !== null) {
                  rotation = {
                    lead: command.lead,
                    previousBinding: { ...active, state: "retired", retiredAt: nowIso },
                    nextBinding,
                  };
                }
                committed = {
                  commandId: command.commandId,
                  replayed: false,
                  binding: nextBinding,
                  previousBinding: active,
                };
                break;
              }

              case "supervision.reparent": {
                const childKey = supervisedSubjectKey(command.child);
                let childRole: LeadRole | null = null;
                let childTargetInfo: VerifiedTargetInfo | null = null;

                if (command.child.kind === "lead") {
                  if (command.parent !== null && sameLeadRef(command.child.lead, command.parent)) {
                    return yield* failSupervision(
                      "cycle",
                      "A logical lead cannot supervise itself.",
                    );
                  }
                  const childActive = yield* queryActiveBinding(command.child.lead);
                  if (command.parent !== null && childActive === null) {
                    return yield* failSupervision(
                      "target_unavailable",
                      "Child lead has no active binding.",
                    );
                  }
                  childRole = childActive?.role ?? null;
                  if (command.parent !== null && childActive !== null) {
                    childTargetInfo = yield* resolveTargetInfo(
                      childActive.target,
                      options,
                      remoteCache,
                    );
                  }
                } else if (command.parent !== null) {
                  const boundAsLead = yield* queryActiveBindingByTarget({
                    environmentId: command.child.environmentId,
                    threadId: command.child.threadId,
                  });
                  if (boundAsLead !== null) {
                    return yield* failSupervision(
                      "invalid_role",
                      "Thread is actively bound as a logical lead; reparent it as a lead subject instead of a worker.",
                    );
                  }
                  childTargetInfo = yield* resolveTargetInfo(command.child, options, remoteCache);
                }

                if (command.parent !== null) {
                  const parentActive = yield* queryActiveBinding(command.parent);
                  if (parentActive === null) {
                    return yield* failSupervision(
                      "target_unavailable",
                      "Parent supervisor lead has no active binding.",
                    );
                  }
                  if (childRole === "pm" && parentActive.role === "lead") {
                    return yield* failSupervision(
                      "invalid_role",
                      "A lead cannot supervise a PM root.",
                    );
                  }
                  const parentTargetInfo = yield* resolveTargetInfo(
                    parentActive.target,
                    options,
                    remoteCache,
                  );
                  if (
                    childTargetInfo !== null &&
                    isRuntimeModeAbove(childTargetInfo.runtimeMode, parentTargetInfo.runtimeMode)
                  ) {
                    return yield* failSupervision(
                      "capability_denied",
                      "Supervision adoption cannot grant control over a higher-access thread or raise permissions.",
                    );
                  }

                  // Traverse logical ancestors to reject any direct or indirect cycle while permitting PM -> Lead -> Lead -> Worker.
                  const allLeadEdgeRows = yield* sql<{
                    readonly child_key: string;
                    readonly parent_home_environment_id: string | null;
                    readonly parent_lead_id: string | null;
                  }>`
                    SELECT child_key, parent_home_environment_id, parent_lead_id
                    FROM shuv_supervision_edges
                    WHERE child_kind = 'lead' AND parent_lead_id IS NOT NULL
                  `.pipe(mapPersistenceError("Failed to inspect supervision hierarchy."));
                  const parentByLeadKey = new Map<string, LeadRef>();
                  for (const row of allLeadEdgeRows) {
                    if (row.parent_home_environment_id !== null && row.parent_lead_id !== null) {
                      parentByLeadKey.set(row.child_key, {
                        homeEnvironmentId: EnvironmentId.make(row.parent_home_environment_id),
                        leadId: LeadId.make(row.parent_lead_id),
                      });
                    }
                  }
                  const visited = new Set<string>([childKey]);
                  let cursor: LeadRef | null = command.parent;
                  let depth = 0;
                  while (cursor !== null) {
                    const cursorKey = leadRefKey(cursor);
                    if (visited.has(cursorKey)) {
                      return yield* failSupervision(
                        "cycle",
                        "Reparenting would introduce a supervision cycle.",
                      );
                    }
                    visited.add(cursorKey);
                    depth += 1;
                    if (depth > MAX_SUPERVISION_DEPTH) {
                      return yield* failSupervision(
                        "cycle",
                        "Supervision hierarchy exceeded maximum allowed depth.",
                      );
                    }
                    cursor = parentByLeadKey.get(cursorKey) ?? null;
                  }
                }

                const existingEdge = yield* queryEdgeByChildKey(childKey);
                const currentParent = existingEdge?.parent ?? null;
                const currentRevision = existingEdge?.revision ?? NonNegativeInt.make(0);
                if (
                  !sameLeadRef(currentParent, command.expectedParent) ||
                  currentRevision !== command.expectedRevision
                ) {
                  return yield* failSupervision(
                    "stale_edge",
                    "Supervision edge CAS mismatch on expectedParent or expectedRevision.",
                  );
                }

                const nextRevision = NonNegativeInt.make(currentRevision + 1);
                const ownership: SupervisionOwnership =
                  command.parent === null
                    ? (existingEdge?.ownership ?? "adopted")
                    : (command.ownership ?? existingEdge?.ownership ?? "adopted");
                const childJson = yield* encodeSubjectJson(command.child).pipe(
                  mapPersistenceError("Failed to encode supervision subject."),
                );
                yield* sql`
                  INSERT INTO shuv_supervision_edges (
                    child_key,
                    child_kind,
                    child_json,
                    parent_home_environment_id,
                    parent_lead_id,
                    previous_parent_home_environment_id,
                    previous_parent_lead_id,
                    revision,
                    ownership,
                    changed_at
                  ) VALUES (
                    ${childKey},
                    ${command.child.kind},
                    ${childJson},
                    ${command.parent?.homeEnvironmentId ?? null},
                    ${command.parent?.leadId ?? null},
                    ${currentParent?.homeEnvironmentId ?? null},
                    ${currentParent?.leadId ?? null},
                    ${nextRevision},
                    ${ownership},
                    ${nowIso}
                  )
                  ON CONFLICT (child_key) DO UPDATE SET
                    child_kind = excluded.child_kind,
                    child_json = excluded.child_json,
                    parent_home_environment_id = excluded.parent_home_environment_id,
                    parent_lead_id = excluded.parent_lead_id,
                    previous_parent_home_environment_id = excluded.previous_parent_home_environment_id,
                    previous_parent_lead_id = excluded.previous_parent_lead_id,
                    revision = excluded.revision,
                    ownership = excluded.ownership,
                    changed_at = excluded.changed_at
                `.pipe(mapPersistenceError("Failed to persist supervision edge."));

                const nextEdge: SupervisionEdge = {
                  child: command.child,
                  parent: command.parent,
                  previousParent: currentParent,
                  revision: nextRevision,
                  ownership,
                  changedAt: nowIso,
                };
                committed = {
                  commandId: command.commandId,
                  replayed: false,
                  edge: nextEdge,
                  previousEdge: existingEdge,
                };
                break;
              }

              case "lead.retire": {
                const active = yield* queryActiveBinding(command.lead);
                if (active === null || active.generation !== command.expectedGeneration) {
                  return yield* failSupervision(
                    "stale_binding",
                    "Cannot retire lead: active binding generation does not match expectedGeneration.",
                  );
                }
                if (
                  options?.callerMaxRuntimeMode !== undefined ||
                  options?.callerLinkOrigin !== undefined
                ) {
                  yield* resolveTargetInfo(active.target, options, remoteCache);
                }
                yield* sql`
                  UPDATE shuv_lead_bindings
                  SET state = 'retired', retired_at = ${nowIso}
                  WHERE home_environment_id = ${active.lead.homeEnvironmentId}
                    AND lead_id = ${active.lead.leadId}
                    AND generation = ${active.generation}
                `.pipe(mapPersistenceError("Failed to retire lead binding."));
                // Release direct supervised children intact without deleting any adopted thread or nested subtree.
                const detachedChildren = yield* detachDirectChildren(command.lead, nowIso);
                committed = {
                  commandId: command.commandId,
                  replayed: false,
                  binding: { ...active, state: "retired", retiredAt: nowIso },
                  previousBinding: active,
                  detachedChildren,
                };
                break;
              }
            }

            const resultJson = yield* encodeResultJson(committed).pipe(
              mapPersistenceError("Failed to encode supervision command receipt."),
            );
            yield* sql`
              INSERT INTO shuv_lead_supervision_receipts (
                command_id,
                command_type,
                payload_fingerprint,
                result_json,
                created_at
              ) VALUES (
                ${command.commandId},
                ${command.type},
                ${fingerprint},
                ${resultJson},
                ${nowIso}
              )
            `.pipe(mapPersistenceError("Failed to persist supervision command receipt."));

            return committed;
          }),
        )
        .pipe(
          Effect.catchIf(
            (error) => error._tag !== "LeadSupervisionError",
            (cause) =>
              Effect.logWarning("lead supervision transaction failed", { cause }).pipe(
                Effect.andThen(
                  failSupervision("persistence_error", "Lead supervision transaction failed."),
                ),
              ),
          ),
        );

      if (!result.replayed) {
        yield* publishSnapshot();
        if (rotation !== null) {
          yield* PubSub.publish(rotationHub, rotation);
        }
      }
      return result;
    },
    lock.withPermits(1),
  );

  const onThreadRemoved: LeadSupervision["Service"]["onThreadRemoved"] = Effect.fn(
    "LeadSupervision.onThreadRemoved",
  )(function* (threadId) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const retired = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const activeBinding = yield* queryActiveBindingByTarget({
            environmentId: hereId,
            threadId,
          });
          if (activeBinding === null) {
            return { retired: false, detached: [] as ReadonlyArray<SupervisionEdge> };
          }
          yield* sql`
            UPDATE shuv_lead_bindings
            SET state = 'retired', retired_at = ${nowIso}
            WHERE home_environment_id = ${activeBinding.lead.homeEnvironmentId}
              AND lead_id = ${activeBinding.lead.leadId}
              AND generation = ${activeBinding.generation}
          `.pipe(mapPersistenceError("Failed to retire removed thread lead binding."));
          const detached = yield* detachDirectChildren(activeBinding.lead, nowIso);
          return { retired: true, detached };
        }),
      )
      .pipe(
        Effect.catchIf(
          (error) => error._tag !== "LeadSupervisionError",
          (cause) =>
            Effect.logWarning("lead supervision thread removal cleanup failed", {
              threadId,
              cause,
            }).pipe(
              Effect.andThen(
                failSupervision("persistence_error", "Failed to release supervised children."),
              ),
            ),
        ),
      );
    if (retired.retired) {
      yield* publishSnapshot();
    }
    return retired.detached;
  }, lock.withPermits(1));

  const readSequencedSnapshot = lock.withPermits(1)(
    Effect.gen(function* () {
      const snap = yield* readSnapshotUnsafe();
      const seq = yield* Ref.get(sequence);
      return { seq, snapshot: snap };
    }),
  );

  const snapshot: LeadSupervision["Service"]["snapshot"] = Effect.fn("LeadSupervision.snapshot")(
    function* () {
      return (yield* readSequencedSnapshot).snapshot;
    },
  );

  const changes: LeadSupervision["Service"]["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(updates);
      const initial = yield* readSequencedSnapshot;
      return Stream.concat(
        Stream.make(initial.snapshot),
        Stream.fromSubscription(subscription).pipe(
          Stream.filter((update) => update.seq > initial.seq),
          Stream.map((update) => update.snapshot),
        ),
      );
    }),
  );

  const rotations: LeadSupervision["Service"]["rotations"] = Stream.unwrap(
    Effect.map(PubSub.subscribe(rotationHub), Stream.fromSubscription),
  );

  const getActiveBinding: LeadSupervision["Service"]["getActiveBinding"] = Effect.fn(
    "LeadSupervision.getActiveBinding",
  )(function* (lead) {
    return yield* queryActiveBinding(lead);
  });

  const getActiveBindingForThread: LeadSupervision["Service"]["getActiveBindingForThread"] =
    Effect.fn("LeadSupervision.getActiveBindingForThread")(function* (ref) {
      return yield* queryActiveBindingByTarget(ref);
    });

  const getEdgeForSubject: LeadSupervision["Service"]["getEdgeForSubject"] = Effect.fn(
    "LeadSupervision.getEdgeForSubject",
  )(function* (subject) {
    return yield* queryEdgeByChildKey(supervisedSubjectKey(subject));
  });

  const getSupervisorForThread: LeadSupervision["Service"]["getSupervisorForThread"] = Effect.fn(
    "LeadSupervision.getSupervisorForThread",
  )(function* (ref) {
    const activeLead = yield* queryActiveBindingByTarget(ref);
    if (activeLead !== null) {
      const leadSubject: SupervisedSubject = { kind: "lead", lead: activeLead.lead };
      const leadEdge = yield* queryEdgeByChildKey(supervisedSubjectKey(leadSubject));
      if (leadEdge !== null && leadEdge.parent !== null) {
        const parentActiveBinding = yield* queryActiveBinding(leadEdge.parent);
        return {
          subject: leadSubject,
          edge: leadEdge,
          parentLead: leadEdge.parent,
          parentActiveBinding,
        };
      }
    }

    const workerEdge = yield* queryActiveWorkerEdgeByTarget(ref);
    if (workerEdge === null || workerEdge.parent === null) return null;
    const parentActiveBinding = yield* queryActiveBinding(workerEdge.parent);
    return {
      subject: workerEdge.child,
      edge: workerEdge,
      parentLead: workerEdge.parent,
      parentActiveBinding,
    };
  });

  const isManagedThread: LeadSupervision["Service"]["isManagedThread"] = Effect.fn(
    "LeadSupervision.isManagedThread",
  )(function* (ref) {
    const activeLead = yield* queryActiveBindingByTarget(ref);
    if (activeLead !== null) return true;
    const supervisor = yield* getSupervisorForThread(ref);
    return supervisor !== null;
  });

  const notifyUpdated: LeadSupervision["Service"]["notifyUpdated"] = Effect.fn(
    "LeadSupervision.notifyUpdated",
  )(function* () {
    yield* publishSnapshot();
  }, lock.withPermits(1));

  return LeadSupervision.of({
    snapshot,
    changes,
    rotations,
    dispatch,
    getActiveBinding,
    getActiveBindingForThread,
    getEdgeForSubject,
    getSupervisorForThread,
    isManagedThread,
    onThreadRemoved,
    notifyUpdated,
  });
});

export const layer = Layer.effect(LeadSupervision, make);
