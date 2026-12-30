import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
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
  type RemoteManagedThreadMarker,
  SupervisedSubject,
  SupervisionCommand,
  SupervisionCommandResult,
  type SupervisionEdge,
  type SupervisionOwnership,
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
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_SUPERVISION_DEPTH = 32;
const REMOTE_PEER_CALL_TIMEOUT = Duration.seconds(10);
const MAX_REMOTE_REVALIDATE_ATTEMPTS = 2;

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
  readonly child_environment_id: string | null;
  readonly child_thread_id: string | null;
  readonly child_json: string;
  readonly parent_home_environment_id: string | null;
  readonly parent_lead_id: string | null;
  readonly previous_parent_home_environment_id: string | null;
  readonly previous_parent_lead_id: string | null;
  readonly revision: number;
  readonly ownership: SupervisionOwnership;
  readonly changed_at: string;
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
  readonly canonicalThreadId?: ThreadId | undefined;
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly isNativeSubagent?: boolean | undefined;
  readonly archived?: boolean | undefined;
  readonly movedTo?: boolean | undefined;
}

export type RemoteTargetVerifier = (
  target: LeadTarget,
) => Effect.Effect<RemoteTargetVerification | null, LeadSupervisionError>;

export interface RemoteMarkerSyncRequest {
  readonly targetEnvironmentId: EnvironmentId;
  readonly marker: RemoteManagedThreadMarker;
  readonly callerMaxRuntimeMode?: RuntimeMode | undefined;
}

export type RemoteMarkerSync = (
  request: RemoteMarkerSyncRequest,
) => Effect.Effect<boolean, LeadSupervisionError>;

export interface SyncRemoteManagedMarkerOptions {
  readonly linkSessionId: string;
  readonly callerMaxRuntimeMode?: RuntimeMode | undefined;
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Optional remote target verifier; when unset, PeerMcpClient verifies remote targets or fails closed. */
export const LeadSupervisionRemoteTargetVerifier = Context.Reference<
  RemoteTargetVerifier | undefined
>("t3/orchestration-v2/LeadSupervision/RemoteTargetVerifier", {
  defaultValue: () => undefined,
});

/** Optional remote marker sync hook; when unset, PeerMcpClient syncs markers on peer hosts or fails closed. */
export const LeadSupervisionRemoteMarkerSync = Context.Reference<RemoteMarkerSync | undefined>(
  "t3/orchestration-v2/LeadSupervision/RemoteMarkerSync",
  {
    defaultValue: () => undefined,
  },
);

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

interface MissingRemoteTargetError {
  readonly _tag: "MissingRemoteTarget";
  readonly target: LeadTarget;
}

const RemoteThreadReadSummary = Schema.Struct({
  thread: Schema.Struct({
    threadId: ThreadId,
    projectId: Schema.optional(ProjectId),
    runtimeMode: Schema.optional(RuntimeMode),
    creationSource: Schema.optional(Schema.String),
    relationshipToParent: Schema.optional(Schema.NullOr(Schema.String)),
    archived: Schema.optional(Schema.Boolean),
    movedTo: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          environmentId: EnvironmentId,
          label: Schema.String,
          threadId: ThreadId,
        }),
      ),
    ),
  }),
});

const RemoteMarkerSyncResponse = Schema.Struct({
  remoteMarked: Schema.optionalKey(Schema.Boolean),
});

const decodeCommand = Schema.decodeUnknownEffect(SupervisionCommand);
const decodeSubjectJson = Schema.decodeUnknownEffect(Schema.fromJsonString(SupervisedSubject));
const decodeResultJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SupervisionCommandResult),
);
const encodeResultJson = Schema.encodeEffect(Schema.fromJsonString(SupervisionCommandResult));
const encodeSubjectJson = Schema.encodeEffect(Schema.fromJsonString(SupervisedSubject));

const remoteTargetCacheKey = (target: LeadTarget): string =>
  JSON.stringify([target.environmentId, target.projectId, target.threadId]);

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

const sameLinkOrigin = (
  left: OrchestrationV2LinkOrigin | null | undefined,
  right: OrchestrationV2LinkOrigin | null | undefined,
): boolean => left != null && right != null && left.sessionId === right.sessionId;

const hasCallerRestrictions = (options?: LeadSupervisionDispatchOptions): boolean =>
  options?.callerMaxRuntimeMode !== undefined || options?.callerLinkOrigin !== undefined;

const isThreadInactive = (thread: {
  readonly deletedAt: DateTime.Utc | null;
  readonly archivedAt: DateTime.Utc | null;
  readonly handoff?: { readonly state: string } | null | undefined;
}): boolean =>
  thread.deletedAt !== null || thread.archivedAt !== null || thread.handoff?.state === "departed";

export class LeadSupervision extends Context.Service<
  LeadSupervision,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly snapshot: () => Effect.Effect<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly changes: Stream.Stream<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly rotations: Stream.Stream<LeadRotationEvent>;
    readonly dispatch: (
      command: SupervisionCommand,
      options?: LeadSupervisionDispatchOptions,
    ) => Effect.Effect<SupervisionCommandResult, LeadSupervisionError>;
    readonly syncRemoteManagedMarker: (
      marker: RemoteManagedThreadMarker,
      options: SyncRemoteManagedMarkerOptions,
    ) => Effect.Effect<boolean, LeadSupervisionError>;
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
  }
>()("t3/orchestration-v2/LeadSupervision") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const hereId = yield* environmentIdentity.getEnvironmentId;
  const customRemoteVerifier = yield* LeadSupervisionRemoteTargetVerifier;
  const customRemoteMarkerSync = yield* LeadSupervisionRemoteMarkerSync;
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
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
    return {
      child,
      parent,
      previousParent,
      revision: NonNegativeInt.make(row.revision),
      ownership: row.ownership,
      changedAt: IsoDateTime.make(row.changed_at),
    } satisfies SupervisionEdge;
  });

  const readSnapshotUnsafe = Effect.fnUntraced(function* () {
    const bindingRows = yield* sql<LeadBindingRow>`
      SELECT home_environment_id, lead_id, generation, role, target_environment_id,
        target_project_id, target_thread_id, state, bound_at, retired_at
      FROM shuv_lead_bindings
      ORDER BY home_environment_id, lead_id, generation DESC
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read lead bindings."));
    const edgeRows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at
      FROM shuv_supervision_edges
      ORDER BY child_key
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read supervision edges."));
    return {
      bindings: bindingRows.map(bindingFromRow),
      edges: yield* Effect.forEach(edgeRows, edgeFromRow),
    } satisfies LeadSupervisionSnapshot;
  });

  const publishSnapshotReliably = Effect.fnUntraced(function* () {
    yield* Effect.gen(function* () {
      const snap = yield* readSnapshotUnsafe();
      const seq = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* PubSub.publish(updates, { seq, snapshot: snap });
    }).pipe(
      Effect.retry(Schedule.recurs(2)),
      Effect.catchCause((cause) =>
        Effect.logWarning("lead supervision snapshot publication failed after commit", { cause }),
      ),
    );
  });

  const readLocalThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionStore
      .findThread(threadId)
      .pipe(mapPersistenceError("Failed to read local thread projection."));
  });

  const withRemoteTimeout = <A>(
    effect: Effect.Effect<A, LeadSupervisionError>,
    detail: string,
  ): Effect.Effect<A, LeadSupervisionError> =>
    effect.pipe(
      Effect.timeoutOption(REMOTE_PEER_CALL_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => failSupervision("target_unavailable", detail),
          onSome: Effect.succeed,
        }),
      ),
    );

  const verifyRemoteTarget = Effect.fnUntraced(function* (
    target: LeadTarget,
    options?: LeadSupervisionDispatchOptions,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError> {
    if (options?.callerLinkOrigin !== undefined) {
      return yield* failSupervision(
        "capability_denied",
        "A linked caller may only supervise threads created within its own link.",
      );
    }
    let verified: RemoteTargetVerification | null;
    if (customRemoteVerifier !== undefined) {
      verified = yield* withRemoteTimeout(
        customRemoteVerifier(target),
        "Remote supervision target verification timed out.",
      );
    } else if (Option.isSome(peerMcpClient)) {
      const response = yield* withRemoteTimeout(
        peerMcpClient.value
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
          ),
        "Remote supervision target verification timed out.",
      );
      if (response.thread.threadId !== target.threadId) {
        return yield* failSupervision(
          "target_unavailable",
          "Remote target threadId did not match the canonical threadId reported by its host.",
        );
      }
      if (
        response.thread.projectId === undefined ||
        response.thread.runtimeMode === undefined ||
        response.thread.creationSource === undefined ||
        response.thread.relationshipToParent === undefined
      ) {
        return yield* failSupervision(
          "target_unavailable",
          "Remote target verification omitted required projectId, runtimeMode, or provenance fields.",
        );
      }
      verified = {
        canonicalThreadId: response.thread.threadId,
        projectId: response.thread.projectId,
        runtimeMode: response.thread.runtimeMode,
        archived: response.thread.archived === true,
        movedTo: response.thread.movedTo != null,
        isNativeSubagent:
          response.thread.relationshipToParent === "subagent" &&
          response.thread.creationSource === "provider",
      };
    } else {
      return yield* failSupervision(
        "target_unavailable",
        "Remote supervision target cannot be adopted without host verification.",
      );
    }

    if (
      verified === null ||
      (verified.canonicalThreadId !== undefined &&
        verified.canonicalThreadId !== target.threadId) ||
      verified.projectId !== target.projectId ||
      verified.archived === true ||
      verified.movedTo === true ||
      verified.isNativeSubagent === true
    ) {
      return yield* failSupervision(
        "target_unavailable",
        "Remote target thread is unavailable, archived, moved, mismatched, or is a provider-native subagent.",
      );
    }
    if (
      options?.callerMaxRuntimeMode !== undefined &&
      isRuntimeModeAbove(verified.runtimeMode, options.callerMaxRuntimeMode)
    ) {
      return yield* failSupervision(
        "capability_denied",
        "Caller cannot supervise, detach, or retire a remote thread running above its permitted runtime mode.",
      );
    }
    return { runtimeMode: verified.runtimeMode };
  });

  const pushRemoteManagedMarker = Effect.fnUntraced(function* (
    target: LeadTarget,
    supervisor: LeadRef,
    managed: boolean,
    options?: LeadSupervisionDispatchOptions,
  ): Effect.fn.Return<boolean, LeadSupervisionError> {
    if (target.environmentId === hereId) return managed;
    const marker: RemoteManagedThreadMarker = {
      threadId: target.threadId,
      projectId: target.projectId,
      supervisorEnvironmentId: supervisor.homeEnvironmentId,
      supervisorLeadId: supervisor.leadId,
      managed,
    };
    if (customRemoteMarkerSync !== undefined) {
      return yield* withRemoteTimeout(
        customRemoteMarkerSync({
          targetEnvironmentId: target.environmentId,
          marker,
          callerMaxRuntimeMode: options?.callerMaxRuntimeMode,
        }),
        "Remote supervision marker sync timed out.",
      );
    }
    if (Option.isNone(peerMcpClient)) {
      return yield* failSupervision(
        "target_unavailable",
        "Remote supervision marker cannot be synced without a peer connection.",
      );
    }
    const response = yield* withRemoteTimeout(
      peerMcpClient.value
        .call({
          environmentId: target.environmentId,
          tool: "t3_lead_supervision",
          arguments: { remoteMarker: marker },
          limits: {
            runtimeMode: options?.callerMaxRuntimeMode ?? "full-access",
            interactionMode: "default",
          },
          success: RemoteMarkerSyncResponse,
        })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("remote supervision marker sync failed", {
              environmentId: target.environmentId,
              threadId: target.threadId,
              managed,
              cause,
            }),
          ),
          Effect.mapError((cause) =>
            cause.code === "capability_denied"
              ? new LeadSupervisionError({
                  reason: "capability_denied",
                  detail: TrimmedNonEmptyString.make(cause.message),
                })
              : new LeadSupervisionError({
                  reason: "target_unavailable",
                  detail: TrimmedNonEmptyString.make(
                    "Remote host rejected or could not persist supervision marker.",
                  ),
                }),
          ),
        ),
      "Remote supervision marker sync timed out.",
    );
    return response.remoteMarked === managed;
  });

  const bestEffortClearRemoteMarker = Effect.fnUntraced(function* (
    target: LeadTarget,
    supervisor: LeadRef,
    options?: LeadSupervisionDispatchOptions,
  ) {
    if (target.environmentId === hereId) return;
    yield* pushRemoteManagedMarker(target, supervisor, false, options).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("best-effort remote supervision marker clear failed", {
          environmentId: target.environmentId,
          threadId: target.threadId,
          supervisor,
          cause,
        }),
      ),
    );
  });

  const resolveLocalTargetAccess = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    flags?: { readonly allowInactiveLocal?: boolean | undefined },
  ): Effect.fn.Return<VerifiedTargetInfo | null, LeadSupervisionError> {
    const thread = yield* readLocalThread(target.threadId);
    const allowInactiveLocal = flags?.allowInactiveLocal === true;
    if (thread === null) {
      if (!allowInactiveLocal || hasCallerRestrictions(options)) {
        return yield* failSupervision(
          "target_unavailable",
          "Target thread is unavailable, archived, deleted, moved, mismatched with projectId, or is a provider-native subagent.",
        );
      }
      return null;
    }
    if (
      thread.projectId !== target.projectId ||
      (!allowInactiveLocal && (isThreadInactive(thread) || isProviderNativeSubagentThread(thread)))
    ) {
      return yield* failSupervision(
        "target_unavailable",
        "Target thread is unavailable, archived, deleted, moved, mismatched with projectId, or is a provider-native subagent.",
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

  /** Resolves target access inside the transaction without ever performing network I/O under lock. */
  const resolveTargetAccessInTx = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    remoteCache: ReadonlyMap<string, VerifiedTargetInfo>,
    flags?: { readonly allowInactiveLocal?: boolean | undefined },
  ): Effect.fn.Return<VerifiedTargetInfo | null, LeadSupervisionError | MissingRemoteTargetError> {
    if (target.environmentId !== hereId) {
      if (options?.callerLinkOrigin !== undefined) {
        return yield* failSupervision(
          "capability_denied",
          "A linked caller may only supervise threads created within its own link.",
        );
      }
      const cached = remoteCache.get(remoteTargetCacheKey(target));
      if (cached === undefined) {
        return yield* Effect.fail({ _tag: "MissingRemoteTarget", target } as const);
      }
      if (
        options?.callerMaxRuntimeMode !== undefined &&
        isRuntimeModeAbove(cached.runtimeMode, options.callerMaxRuntimeMode)
      ) {
        return yield* failSupervision(
          "capability_denied",
          "Caller cannot supervise, detach, or retire a remote thread running above its permitted runtime mode.",
        );
      }
      return cached;
    }
    return yield* resolveLocalTargetAccess(target, options, flags);
  });

  const resolveTargetInfoInTx = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    remoteCache: ReadonlyMap<string, VerifiedTargetInfo>,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError | MissingRemoteTargetError> {
    const info = yield* resolveTargetAccessInTx(target, options, remoteCache);
    if (info === null) {
      return yield* failSupervision("target_unavailable", "Target thread is unavailable.");
    }
    return info;
  });

  const queryActiveBinding = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT home_environment_id, lead_id, generation, role, target_environment_id,
        target_project_id, target_thread_id, state, bound_at, retired_at
      FROM shuv_lead_bindings
      WHERE home_environment_id = ${lead.homeEnvironmentId}
        AND lead_id = ${lead.leadId} AND state = 'active'
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active lead binding."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryLatestBinding = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT home_environment_id, lead_id, generation, role, target_environment_id,
        target_project_id, target_thread_id, state, bound_at, retired_at
      FROM shuv_lead_bindings
      WHERE home_environment_id = ${lead.homeEnvironmentId} AND lead_id = ${lead.leadId}
      ORDER BY generation DESC LIMIT 1
    `.pipe(mapPersistenceError("Failed to load latest lead binding."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryActiveBindingByTarget = Effect.fnUntraced(function* (ref: ScopedThreadRef) {
    const rows = yield* sql<LeadBindingRow>`
      SELECT home_environment_id, lead_id, generation, role, target_environment_id,
        target_project_id, target_thread_id, state, bound_at, retired_at
      FROM shuv_lead_bindings
      WHERE target_environment_id = ${ref.environmentId}
        AND target_thread_id = ${ref.threadId} AND state = 'active'
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active lead binding by target thread."));
    return rows[0] === undefined ? null : bindingFromRow(rows[0]);
  });

  const queryEdgeByChildKey = Effect.fnUntraced(function* (childKey: string) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at
      FROM shuv_supervision_edges
      WHERE child_key = ${childKey} LIMIT 1
    `.pipe(mapPersistenceError("Failed to load supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryActiveWorkerEdgeByTarget = Effect.fnUntraced(function* (ref: ScopedThreadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at
      FROM shuv_supervision_edges
      WHERE child_kind = 'worker'
        AND child_environment_id = ${ref.environmentId}
        AND child_thread_id = ${ref.threadId}
        AND parent_lead_id IS NOT NULL
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active worker supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryDirectChildEdges = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at
      FROM shuv_supervision_edges
      WHERE parent_home_environment_id = ${lead.homeEnvironmentId}
        AND parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load direct supervised child edges."));
    return yield* Effect.forEach(rows, edgeFromRow);
  });

  const detachEdgeRow = Effect.fnUntraced(function* (
    row: SupervisionEdgeRow,
    previousParent: LeadRef,
    nowIso: IsoDateTime,
  ) {
    const nextRevision = NonNegativeInt.make(row.revision + 1);
    yield* sql`
      UPDATE shuv_supervision_edges
      SET parent_home_environment_id = NULL, parent_lead_id = NULL,
        previous_parent_home_environment_id = ${previousParent.homeEnvironmentId},
        previous_parent_lead_id = ${previousParent.leadId},
        revision = ${nextRevision}, changed_at = ${nowIso}
      WHERE child_key = ${row.child_key}
    `.pipe(mapPersistenceError("Failed to detach supervised child edge."));
    return yield* edgeFromRow({
      ...row,
      parent_home_environment_id: null,
      parent_lead_id: null,
      previous_parent_home_environment_id: previousParent.homeEnvironmentId,
      previous_parent_lead_id: previousParent.leadId,
      revision: nextRevision,
      changed_at: nowIso,
    });
  });

  const detachDirectChildren = Effect.fnUntraced(function* (lead: LeadRef, nowIso: IsoDateTime) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at
      FROM shuv_supervision_edges
      WHERE parent_home_environment_id = ${lead.homeEnvironmentId}
        AND parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load supervised children for detachment."));
    return yield* Effect.forEach(rows, (row) => detachEdgeRow(row, lead, nowIso));
  });

  const verifyIntoCache = Effect.fnUntraced(function* (
    cache: Map<string, VerifiedTargetInfo>,
    target: LeadTarget,
    options?: LeadSupervisionDispatchOptions,
  ) {
    if (target.environmentId === hereId) return;
    const key = remoteTargetCacheKey(target);
    const cached = cache.get(key);
    if (cached !== undefined) {
      if (options?.callerLinkOrigin !== undefined) {
        return yield* failSupervision(
          "capability_denied",
          "A linked caller may only supervise threads created within its own link.",
        );
      }
      if (
        options?.callerMaxRuntimeMode !== undefined &&
        isRuntimeModeAbove(cached.runtimeMode, options.callerMaxRuntimeMode)
      ) {
        return yield* failSupervision(
          "capability_denied",
          "Caller cannot supervise, detach, or retire a remote thread running above its permitted runtime mode.",
        );
      }
      return;
    }
    cache.set(key, yield* verifyRemoteTarget(target, options));
  });

  /** Pre-verifies remote targets OUTSIDE the service semaphore and SQLite transaction. */
  const preverifyRemoteTargets = Effect.fnUntraced(function* (
    command: SupervisionCommand,
    options: LeadSupervisionDispatchOptions | undefined,
    cache: Map<string, VerifiedTargetInfo>,
  ) {
    switch (command.type) {
      case "lead.bind": {
        if (command.lead.homeEnvironmentId !== hereId || command.target.environmentId !== hereId) {
          return yield* failSupervision(
            "target_unavailable",
            "Logical lead bindings must belong to and target a physical thread on the local environment.",
          );
        }
        for (const edge of yield* queryDirectChildEdges(command.lead)) {
          if (edge.child.kind === "worker" && edge.child.environmentId !== hereId) {
            yield* verifyIntoCache(cache, edge.child, options);
          }
        }
        break;
      }
      case "supervision.reparent": {
        if (
          command.child.kind === "worker" &&
          command.child.environmentId !== hereId &&
          (command.parent !== null || hasCallerRestrictions(options))
        ) {
          yield* verifyIntoCache(cache, command.child, options);
        }
        break;
      }
      case "lead.retire": {
        if (hasCallerRestrictions(options)) {
          for (const edge of yield* queryDirectChildEdges(command.lead)) {
            if (edge.child.kind === "worker" && edge.child.environmentId !== hereId) {
              yield* verifyIntoCache(cache, edge.child, options);
            }
          }
        }
        break;
      }
    }
  });

  const readReceipt = Effect.fnUntraced(function* (commandId: string, fingerprint: string) {
    const rows = yield* sql<ReceiptRow>`
      SELECT payload_fingerprint, result_json
      FROM shuv_lead_supervision_receipts
      WHERE command_id = ${commandId} LIMIT 1
    `.pipe(mapPersistenceError("Failed to read supervision command receipt."));
    const existing = rows[0];
    if (existing === undefined) return null;
    if (existing.payload_fingerprint !== fingerprint) {
      return yield* failSupervision(
        "request_conflict",
        "Command ID was already used with a different supervision payload.",
      );
    }
    const parsed = yield* decodeResultJson(existing.result_json).pipe(
      mapPersistenceError("Stored supervision command receipt could not be decoded."),
    );
    return { ...parsed, replayed: true } satisfies SupervisionCommandResult;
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

      // Fast idempotent replay check before any remote network round-trips or locking.
      const preReplayed = yield* readReceipt(command.commandId, fingerprint);
      if (preReplayed !== null) return preReplayed;

      const remoteCache = new Map<string, VerifiedTargetInfo>();
      yield* preverifyRemoteTargets(command, options, remoteCache);

      // For remote worker attach, pre-check local parent permissions before pushing a remote marker (fail closed).
      let pushedRemoteAttach: { readonly target: LeadTarget; readonly supervisor: LeadRef } | null =
        null;
      if (
        command.type === "supervision.reparent" &&
        command.child.kind === "worker" &&
        command.child.environmentId !== hereId &&
        command.parent !== null
      ) {
        const parentActive = yield* queryActiveBinding(command.parent);
        if (parentActive === null) {
          return yield* failSupervision(
            "target_unavailable",
            "Parent supervisor lead has no active binding.",
          );
        }
        const parentInfo = yield* resolveLocalTargetAccess(parentActive.target, options);
        const childInfo = remoteCache.get(remoteTargetCacheKey(command.child));
        if (
          parentInfo !== null &&
          childInfo !== undefined &&
          isRuntimeModeAbove(childInfo.runtimeMode, parentInfo.runtimeMode)
        ) {
          return yield* failSupervision(
            "capability_denied",
            "Supervisor runtime mode must cover the supervised subject's runtime mode.",
          );
        }
        const priorEdge = yield* queryEdgeByChildKey(supervisedSubjectKey(command.child));
        const synced = yield* pushRemoteManagedMarker(command.child, command.parent, true, options);
        if (!synced) {
          return yield* failSupervision(
            "target_unavailable",
            "Remote host did not confirm supervision marker persistence.",
          );
        }
        if (priorEdge === null || !sameLeadRef(priorEdge.parent, command.parent)) {
          pushedRemoteAttach = { target: command.child, supervisor: command.parent };
        }
      }

      const executeLocked = Effect.fnUntraced(function* (attempt: number): Effect.fn.Return<
        {
          readonly result: SupervisionCommandResult;
          readonly remoteClears: ReadonlyArray<{
            readonly target: LeadTarget;
            readonly supervisor: LeadRef;
          }>;
        },
        LeadSupervisionError
      > {
        const outcome = yield* lock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
              let rotation: LeadRotationEvent | null = null;
              const remoteClears: Array<{
                readonly target: LeadTarget;
                readonly supervisor: LeadRef;
              }> = [];

              const txResult = yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const txReplayed = yield* readReceipt(command.commandId, fingerprint);
                    if (txReplayed !== null) return txReplayed;

                    let committed: SupervisionCommandResult;

                    switch (command.type) {
                      case "lead.bind": {
                        if (
                          command.lead.homeEnvironmentId !== hereId ||
                          command.target.environmentId !== hereId
                        ) {
                          return yield* failSupervision(
                            "target_unavailable",
                            "Logical lead bindings must belong to and target a physical thread on the local environment.",
                          );
                        }
                        const nextTargetInfo = yield* resolveTargetInfoInTx(
                          command.target,
                          options,
                          remoteCache,
                        );
                        const active = yield* queryActiveBinding(command.lead);
                        const latest = active ?? (yield* queryLatestBinding(command.lead));

                        if (active !== null) {
                          yield* resolveTargetAccessInTx(active.target, options, remoteCache, {
                            allowInactiveLocal: true,
                          });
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
                          (command.expectedGeneration !== null &&
                            command.expectedGeneration !== 0) ||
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

                        // Check parent ceiling and direct child edges for new bind, rotation, and retired-lead rebind.
                        const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
                        if (ownEdge?.parent != null) {
                          const parentActive = yield* queryActiveBinding(ownEdge.parent);
                          if (parentActive !== null) {
                            const parentInfo = yield* resolveTargetInfoInTx(
                              parentActive.target,
                              options,
                              remoteCache,
                            );
                            if (
                              isRuntimeModeAbove(nextTargetInfo.runtimeMode, parentInfo.runtimeMode)
                            ) {
                              return yield* failSupervision(
                                "capability_denied",
                                "Cannot bind or rotate a supervised lead onto a thread running above its parent supervisor's runtime mode.",
                              );
                            }
                          }
                        }

                        for (const childEdge of yield* queryDirectChildEdges(command.lead)) {
                          const childTarget: LeadTarget | null =
                            childEdge.child.kind === "worker"
                              ? childEdge.child
                              : ((yield* queryActiveBinding(childEdge.child.lead))?.target ?? null);
                          if (childTarget === null) continue;
                          const childInfo = yield* resolveTargetInfoInTx(
                            childTarget,
                            options,
                            remoteCache,
                          );
                          if (
                            isRuntimeModeAbove(childInfo.runtimeMode, nextTargetInfo.runtimeMode)
                          ) {
                            return yield* failSupervision(
                              "capability_denied",
                              "Cannot rotate a lead onto a narrower-mode thread while it supervises a higher-access child.",
                            );
                          }
                        }

                        const nextGeneration = PositiveInt.make((latest?.generation ?? 0) + 1);
                        if (active !== null) {
                          yield* sql`
                              UPDATE shuv_lead_bindings
                              SET state = 'retired', retired_at = ${nowIso}
                              WHERE home_environment_id = ${active.lead.homeEnvironmentId}
                                AND lead_id = ${active.lead.leadId} AND generation = ${active.generation}
                            `.pipe(mapPersistenceError("Failed to retire previous lead binding."));
                        }

                        yield* sql`
                            INSERT INTO shuv_lead_bindings (
                              home_environment_id, lead_id, generation, role, target_environment_id,
                              target_project_id, target_thread_id, state, bound_at, retired_at
                            ) VALUES (
                              ${command.lead.homeEnvironmentId}, ${command.lead.leadId}, ${nextGeneration},
                              ${command.role}, ${command.target.environmentId}, ${command.target.projectId},
                              ${command.target.threadId}, 'active', ${nowIso}, NULL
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
                        const existingEdge = yield* queryEdgeByChildKey(childKey);
                        let childRole: LeadRole | null = null;
                        let childTargetInfo: VerifiedTargetInfo | null = null;

                        if (
                          command.child.kind === "lead" &&
                          command.parent !== null &&
                          sameLeadRef(command.child.lead, command.parent)
                        ) {
                          return yield* failSupervision(
                            "cycle",
                            "A logical lead cannot supervise itself.",
                          );
                        }

                        if (existingEdge?.parent != null && hasCallerRestrictions(options)) {
                          const existingParentActive = yield* queryActiveBinding(
                            existingEdge.parent,
                          );
                          if (existingParentActive !== null) {
                            yield* resolveTargetAccessInTx(
                              existingParentActive.target,
                              options,
                              remoteCache,
                              { allowInactiveLocal: command.parent === null },
                            );
                          }
                        }

                        if (command.child.kind === "lead") {
                          const childActive = yield* queryActiveBinding(command.child.lead);
                          if (command.parent !== null && childActive === null) {
                            return yield* failSupervision(
                              "target_unavailable",
                              "Child lead has no active binding.",
                            );
                          }
                          childRole = childActive?.role ?? null;
                          if (childActive !== null) {
                            if (command.parent !== null) {
                              childTargetInfo = yield* resolveTargetInfoInTx(
                                childActive.target,
                                options,
                                remoteCache,
                              );
                            } else if (hasCallerRestrictions(options)) {
                              yield* resolveTargetAccessInTx(
                                childActive.target,
                                options,
                                remoteCache,
                                { allowInactiveLocal: true },
                              );
                            }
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
                          childTargetInfo = yield* resolveTargetInfoInTx(
                            command.child,
                            options,
                            remoteCache,
                          );
                        } else if (hasCallerRestrictions(options)) {
                          yield* resolveTargetAccessInTx(command.child, options, remoteCache, {
                            allowInactiveLocal: true,
                          });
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
                              "A lead cannot supervise a pm supervisor.",
                            );
                          }
                          const parentTargetInfo = yield* resolveTargetInfoInTx(
                            parentActive.target,
                            options,
                            remoteCache,
                          );
                          if (
                            childTargetInfo !== null &&
                            isRuntimeModeAbove(
                              childTargetInfo.runtimeMode,
                              parentTargetInfo.runtimeMode,
                            )
                          ) {
                            return yield* failSupervision(
                              "capability_denied",
                              "Supervisor runtime mode must cover the supervised subject's runtime mode.",
                            );
                          }
                        }

                        if (command.child.kind === "lead" && command.parent !== null) {
                          const allLeadEdgeRows = yield* sql<SupervisionEdgeRow>`
                              SELECT child_key, child_kind, child_environment_id, child_thread_id,
                                child_json, parent_home_environment_id, parent_lead_id,
                                previous_parent_home_environment_id, previous_parent_lead_id,
                                revision, ownership, changed_at
                              FROM shuv_supervision_edges
                              WHERE child_kind = 'lead' AND parent_lead_id IS NOT NULL
                            `.pipe(mapPersistenceError("Failed to inspect supervision hierarchy."));
                          const parentByLeadKey = new Map<string, LeadRef>();
                          const childrenByParentKey = new Map<string, Array<string>>();
                          for (const row of allLeadEdgeRows) {
                            if (
                              row.parent_home_environment_id !== null &&
                              row.parent_lead_id !== null
                            ) {
                              const parentRef: LeadRef = {
                                homeEnvironmentId: EnvironmentId.make(
                                  row.parent_home_environment_id,
                                ),
                                leadId: LeadId.make(row.parent_lead_id),
                              };
                              parentByLeadKey.set(row.child_key, parentRef);
                              const parentKey = leadRefKey(parentRef);
                              const list = childrenByParentKey.get(parentKey);
                              if (list === undefined) {
                                childrenByParentKey.set(parentKey, [row.child_key]);
                              } else {
                                list.push(row.child_key);
                              }
                            }
                          }

                          // Walk upward from new parent to detect cycles and compute parentDepth.
                          const visitedUp = new Set<string>([childKey]);
                          let cursor: LeadRef | null = command.parent;
                          let parentDepth = 0;
                          while (cursor !== null) {
                            const cursorKey = leadRefKey(cursor);
                            if (visitedUp.has(cursorKey)) {
                              return yield* failSupervision(
                                "cycle",
                                "Reparenting would introduce a supervision cycle.",
                              );
                            }
                            visitedUp.add(cursorKey);
                            const nextParent = parentByLeadKey.get(cursorKey) ?? null;
                            if (nextParent !== null) {
                              parentDepth += 1;
                              if (parentDepth >= MAX_SUPERVISION_DEPTH) {
                                return yield* failSupervision(
                                  "cycle",
                                  "Supervision hierarchy exceeded maximum allowed depth.",
                                );
                              }
                            }
                            cursor = nextParent;
                          }

                          // Walk downward from childKey to compute movedSubtreeMaxDepth.
                          let movedSubtreeMaxDepth = 0;
                          const visitedDown = new Set<string>([childKey]);
                          const stack: Array<{ readonly key: string; readonly depth: number }> = [
                            { key: childKey, depth: 0 },
                          ];
                          while (stack.length > 0) {
                            const current = stack.pop()!;
                            if (current.depth > movedSubtreeMaxDepth) {
                              movedSubtreeMaxDepth = current.depth;
                            }
                            for (const nextChildKey of childrenByParentKey.get(current.key) ?? []) {
                              if (visitedDown.has(nextChildKey)) continue;
                              visitedDown.add(nextChildKey);
                              stack.push({ key: nextChildKey, depth: current.depth + 1 });
                            }
                          }

                          if (parentDepth + 1 + movedSubtreeMaxDepth > MAX_SUPERVISION_DEPTH) {
                            return yield* failSupervision(
                              "cycle",
                              "Supervision hierarchy exceeded maximum allowed depth.",
                            );
                          }
                        }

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
                        const childEnvId =
                          command.child.kind === "worker" ? command.child.environmentId : null;
                        const childThreadId =
                          command.child.kind === "worker" ? command.child.threadId : null;

                        yield* sql`
                            INSERT INTO shuv_supervision_edges (
                              child_key, child_kind, child_environment_id, child_thread_id,
                              child_json, parent_home_environment_id, parent_lead_id,
                              previous_parent_home_environment_id, previous_parent_lead_id,
                              revision, ownership, changed_at
                            ) VALUES (
                              ${childKey}, ${command.child.kind}, ${childEnvId}, ${childThreadId},
                              ${childJson}, ${command.parent?.homeEnvironmentId ?? null},
                              ${command.parent?.leadId ?? null},
                              ${currentParent?.homeEnvironmentId ?? null},
                              ${currentParent?.leadId ?? null},
                              ${nextRevision}, ${ownership}, ${nowIso}
                            )
                            ON CONFLICT (child_key) DO UPDATE SET
                              child_kind = excluded.child_kind,
                              child_environment_id = excluded.child_environment_id,
                              child_thread_id = excluded.child_thread_id,
                              child_json = excluded.child_json,
                              parent_home_environment_id = excluded.parent_home_environment_id,
                              parent_lead_id = excluded.parent_lead_id,
                              previous_parent_home_environment_id = excluded.previous_parent_home_environment_id,
                              previous_parent_lead_id = excluded.previous_parent_lead_id,
                              revision = excluded.revision,
                              ownership = excluded.ownership,
                              changed_at = excluded.changed_at
                          `.pipe(mapPersistenceError("Failed to persist supervision edge."));

                        if (
                          command.child.kind === "worker" &&
                          command.child.environmentId !== hereId &&
                          currentParent !== null &&
                          (command.parent === null || !sameLeadRef(currentParent, command.parent))
                        ) {
                          remoteClears.push({ target: command.child, supervisor: currentParent });
                        }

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
                        if (active !== null && hasCallerRestrictions(options)) {
                          yield* resolveTargetAccessInTx(active.target, options, remoteCache, {
                            allowInactiveLocal: true,
                          });
                        }
                        if (active === null || active.generation !== command.expectedGeneration) {
                          return yield* failSupervision(
                            "stale_binding",
                            "Cannot retire lead: active binding generation does not match expectedGeneration.",
                          );
                        }
                        // Authorize EVERY direct child that retirement will detach before committing.
                        const directChildren = yield* queryDirectChildEdges(command.lead);
                        if (hasCallerRestrictions(options)) {
                          for (const childEdge of directChildren) {
                            const childTarget: LeadTarget | null =
                              childEdge.child.kind === "worker"
                                ? childEdge.child
                                : ((yield* queryActiveBinding(childEdge.child.lead))?.target ??
                                  null);
                            if (childTarget === null) continue;
                            yield* resolveTargetAccessInTx(childTarget, options, remoteCache, {
                              allowInactiveLocal: true,
                            });
                          }
                        }
                        yield* sql`
                            UPDATE shuv_lead_bindings
                            SET state = 'retired', retired_at = ${nowIso}
                            WHERE home_environment_id = ${active.lead.homeEnvironmentId}
                              AND lead_id = ${active.lead.leadId} AND generation = ${active.generation}
                          `.pipe(mapPersistenceError("Failed to retire lead binding."));
                        // Release direct children intact without deleting adopted threads or nested subtrees.
                        const detachedChildren = yield* detachDirectChildren(command.lead, nowIso);
                        for (const edge of detachedChildren) {
                          if (edge.child.kind === "worker" && edge.child.environmentId !== hereId) {
                            remoteClears.push({ target: edge.child, supervisor: command.lead });
                          }
                        }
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
                          command_id, command_type, payload_fingerprint, result_json, created_at
                        ) VALUES (
                          ${command.commandId}, ${command.type}, ${fingerprint}, ${resultJson}, ${nowIso}
                        )
                      `.pipe(mapPersistenceError("Failed to persist supervision command receipt."));

                    return committed;
                  }),
                )
                .pipe(
                  Effect.catchIf(
                    (error) =>
                      error._tag !== "LeadSupervisionError" && error._tag !== "MissingRemoteTarget",
                    (cause) =>
                      Effect.logWarning("lead supervision transaction failed", { cause }).pipe(
                        Effect.andThen(
                          failSupervision(
                            "persistence_error",
                            "Lead supervision transaction failed.",
                          ),
                        ),
                      ),
                  ),
                  Effect.result,
                );

              if (txResult._tag === "Failure") {
                return txResult.failure;
              }
              const committed = txResult.success;
              if (!committed.replayed) {
                yield* publishSnapshotReliably();
                if (rotation !== null) yield* PubSub.publish(rotationHub, rotation);
              }
              return { _tag: "Committed" as const, result: committed, remoteClears };
            }),
          ),
        );

        if (outcome._tag === "MissingRemoteTarget") {
          if (attempt >= MAX_REMOTE_REVALIDATE_ATTEMPTS) {
            return yield* failSupervision(
              "target_unavailable",
              "Remote supervision state changed concurrently; retry the command.",
            );
          }
          yield* verifyIntoCache(remoteCache, outcome.target, options);
          return yield* executeLocked(attempt + 1);
        }
        if (outcome._tag === "LeadSupervisionError") {
          return yield* outcome;
        }
        return { result: outcome.result, remoteClears: outcome.remoteClears };
      });

      const committed = yield* executeLocked(1).pipe(
        Effect.tapError(() =>
          pushedRemoteAttach === null
            ? Effect.void
            : bestEffortClearRemoteMarker(
                pushedRemoteAttach.target,
                pushedRemoteAttach.supervisor,
                options,
              ),
        ),
      );

      for (const clear of committed.remoteClears) {
        yield* bestEffortClearRemoteMarker(clear.target, clear.supervisor, options);
      }

      return committed.result;
    },
  );

  const syncRemoteManagedMarker: LeadSupervision["Service"]["syncRemoteManagedMarker"] = Effect.fn(
    "LeadSupervision.syncRemoteManagedMarker",
  )(function* (marker, options) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        const target: LeadTarget = {
          environmentId: hereId,
          projectId: marker.projectId,
          threadId: marker.threadId,
        };
        if (marker.managed) {
          yield* resolveLocalTargetAccess(target, options);
          yield* sql`
            INSERT INTO shuv_remote_managed_threads (
              thread_id, link_session_id, supervisor_environment_id, supervisor_lead_id, marked_at
            ) VALUES (
              ${marker.threadId}, ${options.linkSessionId}, ${marker.supervisorEnvironmentId},
              ${marker.supervisorLeadId}, ${nowIso}
            )
            ON CONFLICT (thread_id, link_session_id, supervisor_environment_id, supervisor_lead_id)
            DO UPDATE SET marked_at = excluded.marked_at
          `.pipe(mapPersistenceError("Failed to persist remote managed thread marker."));
          return true;
        }
        yield* resolveLocalTargetAccess(target, options, { allowInactiveLocal: true });
        yield* sql`
          DELETE FROM shuv_remote_managed_threads
          WHERE thread_id = ${marker.threadId}
            AND link_session_id = ${options.linkSessionId}
            AND supervisor_environment_id = ${marker.supervisorEnvironmentId}
            AND supervisor_lead_id = ${marker.supervisorLeadId}
        `.pipe(mapPersistenceError("Failed to clear remote managed thread marker."));
        return false;
      }),
    );
  });

  const onThreadRemoved: LeadSupervision["Service"]["onThreadRemoved"] = Effect.fn(
    "LeadSupervision.onThreadRemoved",
  )(function* (threadId) {
    const cleanup = yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const remoteClears: Array<{
            readonly target: LeadTarget;
            readonly supervisor: LeadRef;
          }> = [];
          const txResult = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                let changed = false;
                const detached: Array<SupervisionEdge> = [];

                const activeBinding = yield* queryActiveBindingByTarget({
                  environmentId: hereId,
                  threadId,
                });
                if (activeBinding !== null) {
                  yield* sql`
                    UPDATE shuv_lead_bindings
                    SET state = 'retired', retired_at = ${nowIso}
                    WHERE home_environment_id = ${activeBinding.lead.homeEnvironmentId}
                      AND lead_id = ${activeBinding.lead.leadId} AND generation = ${activeBinding.generation}
                  `.pipe(mapPersistenceError("Failed to retire removed thread lead binding."));
                  const detachedChildren = yield* detachDirectChildren(activeBinding.lead, nowIso);
                  for (const edge of detachedChildren) {
                    detached.push(edge);
                    if (edge.child.kind === "worker" && edge.child.environmentId !== hereId) {
                      remoteClears.push({ target: edge.child, supervisor: activeBinding.lead });
                    }
                  }
                  changed = true;
                }

                // Also detach an active worker edge targeting this removed/archived/departed thread.
                const workerRows = yield* sql<SupervisionEdgeRow>`
                  SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
                    parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
                    previous_parent_lead_id, revision, ownership, changed_at
                  FROM shuv_supervision_edges
                  WHERE child_kind = 'worker'
                    AND child_environment_id = ${hereId}
                    AND child_thread_id = ${threadId}
                    AND parent_lead_id IS NOT NULL
                  LIMIT 1
                `.pipe(mapPersistenceError("Failed to load worker edge for removed thread."));
                const workerRow = workerRows[0];
                if (
                  workerRow !== undefined &&
                  workerRow.parent_home_environment_id !== null &&
                  workerRow.parent_lead_id !== null
                ) {
                  const prevParent: LeadRef = {
                    homeEnvironmentId: EnvironmentId.make(workerRow.parent_home_environment_id),
                    leadId: LeadId.make(workerRow.parent_lead_id),
                  };
                  detached.push(yield* detachEdgeRow(workerRow, prevParent, nowIso));
                  changed = true;
                }

                yield* sql`
                  DELETE FROM shuv_remote_managed_threads WHERE thread_id = ${threadId}
                `.pipe(mapPersistenceError("Failed to clear remote managed thread markers."));

                return { changed, detached };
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
                      failSupervision("persistence_error", "Failed to release supervised edges."),
                    ),
                  ),
              ),
            );
          if (txResult.changed) {
            yield* publishSnapshotReliably();
          }
          return { detached: txResult.detached, remoteClears };
        }),
      ),
    );
    for (const clear of cleanup.remoteClears) {
      yield* bestEffortClearRemoteMarker(clear.target, clear.supervisor);
    }
    return cleanup.detached;
  });

  const reconcileLocalTargets = Effect.fnUntraced(function* () {
    const leadThreads = yield* sql<{ readonly target_thread_id: string }>`
      SELECT DISTINCT target_thread_id
      FROM shuv_lead_bindings
      WHERE target_environment_id = ${hereId} AND state = 'active'
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan active lead targets."));
    const workerThreads = yield* sql<{ readonly child_thread_id: string }>`
      SELECT DISTINCT child_thread_id
      FROM shuv_supervision_edges
      WHERE child_kind = 'worker' AND child_environment_id = ${hereId}
        AND child_thread_id IS NOT NULL AND parent_lead_id IS NOT NULL
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to scan active worker targets."));
    const remoteMarkedThreads = yield* sql<{ readonly thread_id: string }>`
      SELECT DISTINCT thread_id FROM shuv_remote_managed_threads
    `.pipe(
      NodeSqliteClient.readOnly,
      mapPersistenceError("Failed to scan remote managed thread markers."),
    );

    const candidateIds = new Set<ThreadId>();
    for (const row of leadThreads) candidateIds.add(ThreadId.make(row.target_thread_id));
    for (const row of workerThreads) candidateIds.add(ThreadId.make(row.child_thread_id));
    for (const row of remoteMarkedThreads) candidateIds.add(ThreadId.make(row.thread_id));

    for (const threadId of candidateIds) {
      const thread = yield* readLocalThread(threadId);
      if (thread === null || isThreadInactive(thread)) {
        yield* onThreadRemoved(threadId);
      }
    }
  });

  const start: LeadSupervision["Service"]["start"] = Effect.fn("LeadSupervision.start")(
    function* () {
      yield* reconcileLocalTargets().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead supervision startup reconciliation failed", { cause }),
        ),
      );
      if (Option.isNone(orchestrator)) return;
      yield* forkParked(
        Stream.runForEach(orchestrator.value.streamReactorEvents("lifecycle"), (event) => {
          const removed =
            event.type === "thread.deleted" ||
            event.type === "thread.archived" ||
            (event.type === "thread.metadata-updated" &&
              event.payload.handoff?.state === "departed");
          return removed
            ? onThreadRemoved(event.threadId).pipe(
                Effect.asVoid,
                Effect.catchCause((cause) =>
                  Effect.logWarning("lead supervision thread removal reactor failed", {
                    threadId: event.threadId,
                    cause,
                  }),
                ),
              )
            : Effect.void;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("lead supervision lifecycle event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  const readSequencedSnapshot = lock.withPermits(1)(
    Effect.gen(function* () {
      return { seq: yield* Ref.get(sequence), snapshot: yield* readSnapshotUnsafe() };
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
        return {
          subject: leadSubject,
          edge: leadEdge,
          parentLead: leadEdge.parent,
          parentActiveBinding: yield* queryActiveBinding(leadEdge.parent),
        };
      }
    }
    const workerEdge = yield* queryActiveWorkerEdgeByTarget(ref);
    if (workerEdge === null || workerEdge.parent === null) return null;
    return {
      subject: workerEdge.child,
      edge: workerEdge,
      parentLead: workerEdge.parent,
      parentActiveBinding: yield* queryActiveBinding(workerEdge.parent),
    };
  });

  const isManagedThread: LeadSupervision["Service"]["isManagedThread"] = Effect.fn(
    "LeadSupervision.isManagedThread",
  )(function* (ref) {
    if ((yield* queryActiveBindingByTarget(ref)) !== null) return true;
    if ((yield* getSupervisorForThread(ref)) !== null) return true;
    if (ref.environmentId === hereId) {
      const rows = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present
        FROM shuv_remote_managed_threads
        WHERE thread_id = ${ref.threadId}
        LIMIT 1
      `.pipe(
        NodeSqliteClient.readOnly,
        mapPersistenceError("Failed to read remote managed thread marker."),
      );
      return rows.length > 0;
    }
    return false;
  });

  return LeadSupervision.of({
    start,
    snapshot,
    changes,
    rotations,
    dispatch,
    syncRemoteManagedMarker,
    getActiveBinding,
    getActiveBindingForThread,
    getEdgeForSubject,
    getSupervisorForThread,
    isManagedThread,
    onThreadRemoved,
  });
});

export const layer = Layer.effect(LeadSupervision, make);
