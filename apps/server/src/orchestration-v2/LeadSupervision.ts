import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  type CommandId,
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
  LeadTargetInspectResult,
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
  type OrchestrationV2DomainEvent,
  type OrchestrationV2LinkOrigin,
} from "@t3tools/contracts/orchestrationV2";
import {
  isInteractionModeAbove,
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_SUPERVISION_DEPTH = 32;
const STREAM_RETRY_MAX_BACKOFF = Duration.seconds(5);

const LeadSupervisionStreamRetryDelay = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/LeadSupervision/StreamRetryDelay",
  { defaultValue: () => Duration.millis(200) },
);

export const LeadSupervisionRemoteInspectTimeout = Context.Reference<Duration.Duration>(
  "t3/orchestration-v2/LeadSupervision/RemoteInspectTimeout",
  { defaultValue: () => Duration.seconds(10) },
);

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
  readonly revalidation_pending_at?: string | null;
}

interface ReceiptRow {
  readonly payload_fingerprint: string;
  readonly result_json: string;
}

export interface LeadSupervisionDispatchOptions {
  readonly callerMaxRuntimeMode?: RuntimeMode | undefined;
  readonly callerMaxInteractionMode?: ProviderInteractionMode | undefined;
  readonly callerLinkOrigin?: OrchestrationV2LinkOrigin | undefined;
  readonly callerNamespace?: string | undefined;
}

export interface LeadRotationEvent {
  readonly lead: LeadRef;
  readonly previousBinding: LeadBinding;
  readonly nextBinding: LeadBinding;
}

export interface LeadRetirementEvent {
  readonly lead: LeadRef;
  readonly retiredBinding: LeadBinding;
}

export interface LeadModeDetachEvent {
  readonly cancellingEventKeys: ReadonlyArray<string>;
}

export interface ThreadSupervisorMatch {
  readonly subject: SupervisedSubject;
  readonly edge: SupervisionEdge;
  readonly parentLead: LeadRef;
  readonly parentActiveBinding: LeadBinding | null;
}

export interface ActiveSupervisedLocalTarget {
  readonly subject: SupervisedSubject;
  readonly parentLead: LeadRef;
  readonly threadId: ThreadId;
  readonly changedAt: IsoDateTime;
}

interface SequencedSnapshot {
  readonly seq: number;
  readonly snapshot: LeadSupervisionSnapshot;
}

interface VerifiedTargetInfo {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

type RemoteInspectionEntry =
  | {
      readonly kind: "active";
      readonly projectId: ProjectId;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode;
      readonly linkIdentity: string;
      readonly linkAccess: AuthMcpClientAccess;
      readonly linkExpiresAtIso: string;
    }
  | {
      readonly kind: "cleanup_allowed";
      readonly reason: LeadSupervisionErrorReason;
      readonly detail: string;
      readonly confirmedUnavailable?: boolean | undefined;
    };

type RemoteInspectionMap = ReadonlyMap<string, RemoteInspectionEntry>;

const remoteTargetKey = (target: Pick<LeadTarget, "environmentId" | "threadId">): string =>
  `${target.environmentId}\0${target.threadId}`;

const minRuntimeMode = (left: RuntimeMode, right: RuntimeMode): RuntimeMode =>
  isRuntimeModeAbove(left, right) ? right : left;

const minInteractionMode = (
  left: ProviderInteractionMode,
  right: ProviderInteractionMode,
): ProviderInteractionMode => (isInteractionModeAbove(left, right) ? right : left);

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

const sameLinkOrigin = (
  left: OrchestrationV2LinkOrigin | null | undefined,
  right: OrchestrationV2LinkOrigin | null | undefined,
): boolean => left != null && right != null && left.sessionId === right.sessionId;

const hasCallerRestrictions = (options?: LeadSupervisionDispatchOptions): boolean =>
  options?.callerMaxRuntimeMode !== undefined ||
  options?.callerMaxInteractionMode !== undefined ||
  options?.callerLinkOrigin !== undefined;

const isThreadInactive = (thread: {
  readonly deletedAt: DateTime.Utc | null;
  readonly archivedAt: DateTime.Utc | null;
  readonly handoff?: { readonly state: string } | null | undefined;
}): boolean =>
  thread.deletedAt !== null || thread.archivedAt !== null || thread.handoff?.state === "departed";

const isModeAboveParent = (child: VerifiedTargetInfo, parent: VerifiedTargetInfo): boolean =>
  isRuntimeModeAbove(child.runtimeMode, parent.runtimeMode) ||
  isInteractionModeAbove(child.interactionMode, parent.interactionMode);

const scopedReceiptKey = (commandId: CommandId, callerNamespace: string | undefined): string =>
  callerNamespace === undefined
    ? commandId
    : `ns:${encodeURIComponent(callerNamespace)}:${commandId}`;

export class LeadSupervision extends Context.Service<
  LeadSupervision,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly snapshot: () => Effect.Effect<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly changes: Stream.Stream<LeadSupervisionSnapshot, LeadSupervisionError>;
    readonly rotations: Stream.Stream<LeadRotationEvent>;
    /** Serializes supervision mutations (including rotation) with delivery claim/rebind. */
    readonly withLock: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
    /** Registers a hook invoked inside the unified lock immediately after a rotation commits. */
    readonly registerRotationHook: (
      hook: (event: LeadRotationEvent) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Registers a hook invoked inside the unified lock immediately after a lead retirement commits. */
    readonly registerRetirementHook: (
      hook: (event: LeadRetirementEvent) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    /** Registers a hook invoked inside the unified lock immediately after mode-violation detaches invalidate wakes. */
    readonly registerModeDetachHook: (
      hook: (event: LeadModeDetachEvent) => Effect.Effect<void>,
    ) => Effect.Effect<void, never, Scope.Scope>;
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
    readonly listActiveSupervisedLocalTargets: () => Effect.Effect<
      ReadonlyArray<ActiveSupervisedLocalTarget>,
      LeadSupervisionError
    >;
    readonly isManagedThread: (
      ref: ScopedThreadRef,
    ) => Effect.Effect<boolean, LeadSupervisionError>;
    readonly onThreadRemoved: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<SupervisionEdge>, LeadSupervisionError>;
    readonly revalidateThreadModes: (
      threadId: ThreadId,
      options?: { readonly markPendingBeforeInspect?: boolean | undefined },
    ) => Effect.Effect<ReadonlyArray<SupervisionEdge>, LeadSupervisionError>;
    readonly syncThreadProject: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, LeadSupervisionError>;
  }
>()("t3/orchestration-v2/LeadSupervision") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const hereId = yield* environmentIdentity.getEnvironmentId;
  const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const peerLinks = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const peerMcpClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const streamRetryBase = yield* LeadSupervisionStreamRetryDelay;
  const remoteInspectTimeout = yield* LeadSupervisionRemoteInspectTimeout;
  const lock = yield* Semaphore.make(1);
  const sequence = yield* Ref.make(0);
  const commitVersion = yield* Ref.make(0);
  const publishedVersion = yield* Ref.make(0);
  const publishRetryTrigger = yield* Queue.sliding<void>(1);
  const updates = yield* PubSub.sliding<SequencedSnapshot>(1);
  const rotationHub = yield* PubSub.unbounded<LeadRotationEvent>();
  const rotationHooks = yield* Ref.make<
    ReadonlyArray<(event: LeadRotationEvent) => Effect.Effect<void>>
  >([]);
  const retirementHooks = yield* Ref.make<
    ReadonlyArray<(event: LeadRetirementEvent) => Effect.Effect<void>>
  >([]);
  const modeDetachHooks = yield* Ref.make<
    ReadonlyArray<(event: LeadModeDetachEvent) => Effect.Effect<void>>
  >([]);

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
      ...(row.revalidation_pending_at != null ? { revalidationPending: true } : {}),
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
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      ORDER BY child_key
    `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to read supervision edges."));
    return {
      bindings: bindingRows.map(bindingFromRow),
      edges: yield* Effect.forEach(edgeRows, edgeFromRow),
    } satisfies LeadSupervisionSnapshot;
  });

  const flushPendingPublicationUnlocked = Effect.fnUntraced(function* () {
    const targetVersion = yield* Ref.get(commitVersion);
    const alreadyPublished = yield* Ref.get(publishedVersion);
    if (alreadyPublished >= targetVersion) return;
    yield* Effect.gen(function* () {
      const latestVersion = yield* Ref.get(commitVersion);
      const snap = yield* readSnapshotUnsafe();
      const seq = yield* Ref.updateAndGet(sequence, (current) => current + 1);
      yield* PubSub.publish(updates, { seq, snapshot: snap });
      yield* Ref.update(publishedVersion, (current) => Math.max(current, latestVersion));
    }).pipe(
      Effect.retry(Schedule.recurs(2)),
      // Retain pending commitVersion > publishedVersion on transient failure so background retry / later calls catch subscribers up.
      Effect.catchCause((cause) =>
        Effect.logWarning(
          "lead supervision snapshot publication failed; retaining pending update",
          {
            cause,
          },
        ).pipe(Effect.andThen(Queue.offer(publishRetryTrigger, undefined)), Effect.asVoid),
      ),
    );
  });

  const flushPendingPublicationLocked = Effect.fnUntraced(function* () {
    yield* lock.withPermits(1)(flushPendingPublicationUnlocked());
  });

  const markCommittedAndPublish = Effect.fnUntraced(function* () {
    yield* Ref.update(commitVersion, (current) => current + 1);
    yield* flushPendingPublicationUnlocked();
  });

  const readLocalThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    return yield* projectionStore
      .findThread(threadId)
      .pipe(mapPersistenceError("Failed to read local thread projection."));
  });

  const resolvePeerLinkSnapshot = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    if (Option.isNone(peerLinks) || peerLinks.value.disabled !== undefined) {
      return null;
    }
    const linkOpt = yield* peerLinks.value.get(environmentId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("lead supervision failed to read peer link", {
          environmentId,
          cause,
        }).pipe(Effect.as(Option.none())),
      ),
    );
    if (Option.isNone(linkOpt)) return null;
    const link = linkOpt.value;
    const secretRows = yield* sql<{ readonly secret_name: string }>`
      SELECT secret_name
      FROM peer_environment_links
      WHERE environment_id = ${environmentId}
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (secretRows === null) return null;
    const linkIdentity =
      secretRows[0]?.secret_name ?? `link:${environmentId}:${DateTime.formatIso(link.linkedAt)}`;
    return {
      link,
      linkIdentity,
      linkExpiresAtIso: DateTime.formatIso(link.expiresAt),
    };
  });

  const verifyCachedRemoteLinks = Effect.fnUntraced(function* (
    targets: ReadonlyArray<LeadTarget>,
    remoteCache: RemoteInspectionMap,
  ): Effect.fn.Return<boolean> {
    const now = yield* DateTime.now;
    const checkedEnvs = new Set<string>();
    for (const target of targets) {
      if (target.environmentId === hereId) continue;
      const entry = remoteCache.get(remoteTargetKey(target));
      if (entry === undefined || entry.kind !== "active") continue;
      if (checkedEnvs.has(target.environmentId)) continue;
      checkedEnvs.add(target.environmentId);
      const snap = yield* resolvePeerLinkSnapshot(target.environmentId);
      if (
        snap === null ||
        snap.linkIdentity !== entry.linkIdentity ||
        snap.link.access !== entry.linkAccess ||
        snap.linkExpiresAtIso !== entry.linkExpiresAtIso ||
        snap.link.access === "read-only" ||
        DateTime.isLessThanOrEqualTo(snap.link.expiresAt, now) ||
        isRuntimeModeAbove(entry.runtimeMode, snap.link.access)
      ) {
        return false;
      }
    }
    return true;
  });

  const inspectRemoteTarget = Effect.fnUntraced(function* (
    target: LeadTarget,
  ): Effect.fn.Return<RemoteInspectionEntry> {
    if (Option.isNone(peerLinks) || Option.isNone(peerMcpClient)) {
      return {
        kind: "cleanup_allowed",
        reason: "target_unavailable",
        detail: "Peer links are unavailable on this environment for remote target inspection.",
      };
    }
    if (peerLinks.value.disabled !== undefined) {
      return {
        kind: "cleanup_allowed",
        reason: "target_unavailable",
        detail: peerLinks.value.disabled,
      };
    }
    const linkSnap = yield* resolvePeerLinkSnapshot(target.environmentId);
    if (linkSnap === null) {
      return {
        kind: "cleanup_allowed",
        reason: "target_unavailable",
        detail: `Target environment ${target.environmentId} is not linked.`,
      };
    }
    const { link, linkIdentity, linkExpiresAtIso } = linkSnap;
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
      return {
        kind: "cleanup_allowed",
        reason: "target_unavailable",
        detail: `Peer link to ${target.environmentId} has expired.`,
      };
    }
    if (link.access === "read-only") {
      return {
        kind: "cleanup_allowed",
        reason: "capability_denied",
        detail: `Peer link to ${target.environmentId} is read-only.`,
      };
    }
    const inspectedExit = yield* Effect.exit(
      peerMcpClient.value
        .call({
          environmentId: target.environmentId,
          tool: "t3_lead_target_inspect",
          arguments: { threadId: target.threadId },
          limits: { runtimeMode: link.access, interactionMode: "default" },
          expectedLinkIdentity: linkIdentity,
          success: LeadTargetInspectResult,
        })
        .pipe(
          Effect.timeoutOption(remoteInspectTimeout),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: `Remote target inspection for ${target.environmentId} timed out.`,
                  }),
                ),
              onSome: Effect.succeed,
            }),
          ),
        ),
    );
    if (inspectedExit._tag === "Failure") {
      const failureOpt = inspectedExit.cause.reasons.find((reason) => reason._tag === "Fail");
      const err =
        failureOpt !== undefined && failureOpt._tag === "Fail"
          ? (failureOpt.error as OrchestratorMcpFailure)
          : undefined;
      return {
        kind: "cleanup_allowed",
        reason: err?.code === "capability_denied" ? "capability_denied" : "target_unavailable",
        detail: err?.message ?? "Remote target inspection failed.",
      };
    }
    const inspected = inspectedExit.value;
    if (
      !inspected.exists ||
      !inspected.active ||
      inspected.projectId === null ||
      inspected.runtimeMode === null ||
      inspected.interactionMode === null
    ) {
      return {
        kind: "cleanup_allowed",
        reason: "target_unavailable",
        detail:
          "Remote target thread is unavailable, archived, deleted, moved, or is a provider-native subagent.",
        confirmedUnavailable: true,
      };
    }
    // Fail closed when the remote thread runs above the peer link's approved access, matching McpToolAccess.writesThreads.
    if (isRuntimeModeAbove(inspected.runtimeMode, link.access)) {
      return {
        kind: "cleanup_allowed",
        reason: "capability_denied",
        detail: `Remote target thread runs in ${inspected.runtimeMode}, above the peer link's approved ${link.access} access.`,
      };
    }
    return {
      kind: "active",
      projectId: inspected.projectId,
      runtimeMode: minRuntimeMode(inspected.runtimeMode, link.access),
      interactionMode: minInteractionMode(inspected.interactionMode, "default"),
      linkIdentity,
      linkAccess: link.access,
      linkExpiresAtIso,
    };
  });

  const inspectRemoteTargets = Effect.fnUntraced(function* (
    targets: ReadonlyArray<LeadTarget>,
  ): Effect.fn.Return<RemoteInspectionMap> {
    const cache = new Map<string, RemoteInspectionEntry>();
    for (const target of targets) {
      if (target.environmentId === hereId) continue;
      const key = remoteTargetKey(target);
      if (cache.has(key)) continue;
      cache.set(key, yield* inspectRemoteTarget(target));
    }
    return cache;
  });

  const resolveTargetAccess = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    remoteCache: RemoteInspectionMap,
    flags?: {
      readonly allowInactiveLocal?: boolean | undefined;
      readonly requireProjectId?: boolean | undefined;
    },
  ): Effect.fn.Return<VerifiedTargetInfo | null, LeadSupervisionError> {
    const allowInactiveLocal = flags?.allowInactiveLocal === true;
    if (target.environmentId !== hereId) {
      if (options?.callerLinkOrigin !== undefined) {
        return yield* failSupervision(
          "capability_denied",
          "A linked caller may not supervise targets across peer links.",
        );
      }
      const entry = remoteCache.get(remoteTargetKey(target));
      if (entry === undefined) {
        if (allowInactiveLocal) return null;
        return yield* failSupervision(
          "target_unavailable",
          "Remote target could not be inspected.",
        );
      }
      if (entry.kind === "cleanup_allowed") {
        // Cleanup authorization (retire/rotate-away/detach) succeeds even for restricted controllers
        // when the old remote link is removed, expired, disabled, read-only, or unreachable.
        if (allowInactiveLocal) return null;
        return yield* failSupervision(entry.reason, entry.detail);
      }
      if (
        (flags?.requireProjectId === true || !allowInactiveLocal) &&
        entry.projectId !== target.projectId
      ) {
        return yield* failSupervision(
          "target_unavailable",
          "Remote target thread projectId does not match.",
        );
      }
      if (
        options?.callerMaxRuntimeMode !== undefined &&
        isRuntimeModeAbove(entry.runtimeMode, options.callerMaxRuntimeMode)
      ) {
        return yield* failSupervision(
          "capability_denied",
          "Caller cannot bind, rotate, retire, or supervise a thread running above its permitted runtime mode.",
        );
      }
      if (
        options?.callerMaxInteractionMode !== undefined &&
        isInteractionModeAbove(entry.interactionMode, options.callerMaxInteractionMode)
      ) {
        return yield* failSupervision(
          "capability_denied",
          "Caller cannot bind, rotate, retire, or supervise a thread running above its permitted interaction mode.",
        );
      }
      return { runtimeMode: entry.runtimeMode, interactionMode: entry.interactionMode };
    }
    const thread = yield* readLocalThread(target.threadId);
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
      (flags?.requireProjectId === true && thread.projectId !== target.projectId) ||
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
    if (
      options?.callerMaxInteractionMode !== undefined &&
      isInteractionModeAbove(thread.interactionMode, options.callerMaxInteractionMode)
    ) {
      return yield* failSupervision(
        "capability_denied",
        "Caller cannot bind, rotate, retire, or supervise a thread running above its permitted interaction mode.",
      );
    }
    return { runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode };
  });

  const resolveTargetInfo = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    remoteCache: RemoteInspectionMap,
    requireProjectId = false,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError> {
    const info = yield* resolveTargetAccess(target, options, remoteCache, { requireProjectId });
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
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      WHERE child_key = ${childKey} LIMIT 1
    `.pipe(mapPersistenceError("Failed to load supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryEdgeRowByChildKey = Effect.fnUntraced(function* (childKey: string) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      WHERE child_key = ${childKey} LIMIT 1
    `.pipe(mapPersistenceError("Failed to load supervision edge row."));
    return rows[0] ?? null;
  });

  const queryActiveWorkerEdgeByTarget = Effect.fnUntraced(function* (ref: ScopedThreadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      WHERE child_kind = 'worker'
        AND child_environment_id = ${ref.environmentId}
        AND child_thread_id = ${ref.threadId}
        AND parent_lead_id IS NOT NULL
      LIMIT 1
    `.pipe(mapPersistenceError("Failed to load active worker supervision edge."));
    return rows[0] === undefined ? null : yield* edgeFromRow(rows[0]);
  });

  const queryDirectChildEdgeRows = Effect.fnUntraced(function* (lead: LeadRef) {
    return yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      WHERE parent_home_environment_id = ${lead.homeEnvironmentId}
        AND parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load direct supervised child edge rows."));
  });

  const queryDirectChildEdges = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* queryDirectChildEdgeRows(lead);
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
        revision = ${nextRevision}, changed_at = ${nowIso},
        revalidation_pending_at = NULL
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
      revalidation_pending_at: null,
    });
  });

  const detachDirectChildren = Effect.fnUntraced(function* (lead: LeadRef, nowIso: IsoDateTime) {
    const rows = yield* queryDirectChildEdgeRows(lead);
    return yield* Effect.forEach(rows, (row) => detachEdgeRow(row, lead, nowIso));
  });

  const queryPreviouslyDetachedChildEdges = Effect.fnUntraced(function* (lead: LeadRef) {
    const rows = yield* sql<SupervisionEdgeRow>`
      SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
        parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
        previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
      FROM shuv_supervision_edges
      WHERE previous_parent_home_environment_id = ${lead.homeEnvironmentId}
        AND previous_parent_lead_id = ${lead.leadId}
      ORDER BY child_key
    `.pipe(mapPersistenceError("Failed to load previously detached supervised child edges."));
    return yield* Effect.forEach(rows, edgeFromRow);
  });

  const collectRemoteTargetsForCommand = Effect.fnUntraced(function* (
    command: SupervisionCommand,
  ): Effect.fn.Return<ReadonlyArray<LeadTarget>, LeadSupervisionError> {
    const targets: Array<LeadTarget> = [];
    const pushTarget = (target: LeadTarget | null | undefined) => {
      if (target != null && target.environmentId !== hereId) {
        targets.push(target);
      }
    };
    const pushLeadTargets = Effect.fnUntraced(function* (lead: LeadRef) {
      pushTarget((yield* queryActiveBinding(lead))?.target);
      pushTarget((yield* queryLatestBinding(lead))?.target);
    });
    const pushChildEdges = Effect.fnUntraced(function* (edges: ReadonlyArray<SupervisionEdge>) {
      for (const edge of edges) {
        if (edge.child.kind === "worker") {
          pushTarget(edge.child);
        } else {
          yield* pushLeadTargets(edge.child.lead);
        }
      }
    });

    switch (command.type) {
      case "lead.bind": {
        pushTarget(command.target);
        yield* pushLeadTargets(command.lead);
        const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
        if (ownEdge?.parent != null) {
          yield* pushLeadTargets(ownEdge.parent);
        }
        yield* pushChildEdges(yield* queryDirectChildEdges(command.lead));
        return targets;
      }
      case "supervision.reparent": {
        if (command.child.kind === "worker") {
          pushTarget(command.child);
        } else {
          yield* pushLeadTargets(command.child.lead);
        }
        if (command.parent !== null) {
          yield* pushLeadTargets(command.parent);
        }
        const existingEdge = yield* queryEdgeByChildKey(supervisedSubjectKey(command.child));
        if (existingEdge?.parent != null) {
          yield* pushLeadTargets(existingEdge.parent);
        }
        if (existingEdge?.previousParent != null) {
          yield* pushLeadTargets(existingEdge.previousParent);
        }
        return targets;
      }
      case "lead.retire": {
        yield* pushLeadTargets(command.lead);
        yield* pushChildEdges(yield* queryDirectChildEdges(command.lead));
        yield* pushChildEdges(yield* queryPreviouslyDetachedChildEdges(command.lead));
        return targets;
      }
    }
  });

  const authorizeBeforeReplay = Effect.fnUntraced(function* (
    command: SupervisionCommand,
    options: LeadSupervisionDispatchOptions | undefined,
    remoteCache: RemoteInspectionMap,
  ) {
    if (!hasCallerRestrictions(options)) return;
    switch (command.type) {
      case "lead.bind": {
        yield* resolveTargetAccess(command.target, options, remoteCache, {
          allowInactiveLocal: true,
        });
        const latest = yield* queryLatestBinding(command.lead);
        if (latest !== null) {
          yield* resolveTargetAccess(latest.target, options, remoteCache, {
            allowInactiveLocal: true,
          });
        }
        // Mirror parent and direct-child checks enforced during fresh lead.bind execution.
        const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
        if (ownEdge?.parent != null) {
          const parentLatest = yield* queryLatestBinding(ownEdge.parent);
          if (parentLatest !== null) {
            yield* resolveTargetAccess(parentLatest.target, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        for (const childEdge of yield* queryDirectChildEdges(command.lead)) {
          const childTarget: LeadTarget | null =
            childEdge.child.kind === "worker"
              ? childEdge.child
              : ((yield* queryLatestBinding(childEdge.child.lead))?.target ?? null);
          if (childTarget !== null) {
            yield* resolveTargetAccess(childTarget, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        return;
      }
      case "supervision.reparent": {
        if (command.child.kind === "worker") {
          yield* resolveTargetAccess(command.child, options, remoteCache, {
            allowInactiveLocal: true,
          });
        } else {
          const childLatest = yield* queryLatestBinding(command.child.lead);
          if (childLatest !== null) {
            yield* resolveTargetAccess(childLatest.target, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        if (command.parent !== null) {
          const parentLatest = yield* queryLatestBinding(command.parent);
          if (parentLatest !== null) {
            yield* resolveTargetAccess(parentLatest.target, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        const existingEdge = yield* queryEdgeByChildKey(supervisedSubjectKey(command.child));
        if (existingEdge?.parent != null) {
          const existingParentLatest = yield* queryLatestBinding(existingEdge.parent);
          if (existingParentLatest !== null) {
            yield* resolveTargetAccess(existingParentLatest.target, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        // On detach replays, existingEdge.parent is already null while previousParent holds the prior supervisor.
        if (existingEdge?.previousParent != null) {
          const prevParentLatest = yield* queryLatestBinding(existingEdge.previousParent);
          if (prevParentLatest !== null) {
            yield* resolveTargetAccess(prevParentLatest.target, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        return;
      }
      case "lead.retire": {
        const latest = yield* queryLatestBinding(command.lead);
        if (latest !== null) {
          yield* resolveTargetAccess(latest.target, options, remoteCache, {
            allowInactiveLocal: true,
          });
        }
        const seenChildKeys = new Set<string>();
        const allAffectedChildren = [
          ...(yield* queryDirectChildEdges(command.lead)),
          ...(yield* queryPreviouslyDetachedChildEdges(command.lead)),
        ];
        for (const childEdge of allAffectedChildren) {
          const key = supervisedSubjectKey(childEdge.child);
          if (seenChildKeys.has(key)) continue;
          seenChildKeys.add(key);
          const childTarget: LeadTarget | null =
            childEdge.child.kind === "worker"
              ? childEdge.child
              : ((yield* queryLatestBinding(childEdge.child.lead))?.target ?? null);
          if (childTarget !== null) {
            yield* resolveTargetAccess(childTarget, options, remoteCache, {
              allowInactiveLocal: true,
            });
          }
        }
        return;
      }
    }
  });

  const readReceipt = Effect.fnUntraced(function* (receiptKey: string, fingerprint: string) {
    const rows = yield* sql<ReceiptRow>`
      SELECT payload_fingerprint, result_json
      FROM shuv_lead_supervision_receipts
      WHERE command_id = ${receiptKey} LIMIT 1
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

  const remoteBindingGenKey = sql<{
    readonly k: string;
  }>`SELECT home_environment_id || ':' || lead_id || ':' || generation AS k FROM shuv_lead_bindings WHERE state = 'active' AND target_environment_id != ${hereId} ORDER BY k`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map((r) => r.k).join(",")),
    mapPersistenceError("Failed to snapshot remote binding generations."),
  );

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
      const receiptKey = scopedReceiptKey(command.commandId, options?.callerNamespace);

      const commitTransactionLocked = Effect.fnUntraced(function* (
        remoteCache: RemoteInspectionMap,
      ) {
        const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
        let rotation: LeadRotationEvent | null = null;
        let retirement: LeadRetirementEvent | null = null;

        const txResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              // Enforce caller authorization before checking or returning any stored receipt.
              yield* authorizeBeforeReplay(command, options, remoteCache);
              const txReplayed = yield* readReceipt(receiptKey, fingerprint);
              if (txReplayed !== null) return txReplayed;

              let committed: SupervisionCommandResult;

              switch (command.type) {
                case "lead.bind": {
                  if (command.lead.homeEnvironmentId !== hereId) {
                    return yield* failSupervision(
                      "target_unavailable",
                      "Logical lead bindings must be homed on the local environment.",
                    );
                  }
                  const nextTargetInfo = yield* resolveTargetInfo(
                    command.target,
                    options,
                    remoteCache,
                    true,
                  );
                  const active = yield* queryActiveBinding(command.lead);
                  const latest = active ?? (yield* queryLatestBinding(command.lead));

                  if (active !== null) {
                    yield* resolveTargetAccess(active.target, options, remoteCache, {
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
                    yield* resolveTargetAccess(latest.target, options, remoteCache, {
                      allowInactiveLocal: true,
                    });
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

                  // Enforce parent/child non-increasing mode ceilings on initial bind, rotation, and retired-lead rebind.
                  const ownEdge = yield* queryEdgeByChildKey(leadRefKey(command.lead));
                  if (ownEdge?.parent != null) {
                    if (command.target.environmentId !== hereId) {
                      return yield* failSupervision(
                        "target_unavailable",
                        "Cannot bind a supervised child lead to a remote environment until remote child-event forwarding is supported.",
                      );
                    }
                    const parentActive = yield* queryActiveBinding(ownEdge.parent);
                    if (parentActive !== null) {
                      const parentInfo = yield* resolveTargetInfo(
                        parentActive.target,
                        options,
                        remoteCache,
                      );
                      if (isModeAboveParent(nextTargetInfo, parentInfo)) {
                        return yield* failSupervision(
                          "capability_denied",
                          "Cannot bind or rotate a supervised lead onto a thread running above its parent supervisor's mode.",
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
                    const childInfo = yield* resolveTargetInfo(childTarget, options, remoteCache);
                    if (isModeAboveParent(childInfo, nextTargetInfo)) {
                      return yield* failSupervision(
                        "capability_denied",
                        "Cannot bind or rotate a lead onto a narrower-mode thread while it supervises a higher-access child.",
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

                  // Clear pending revalidation on direct children since new target was freshly verified.
                  yield* sql`
                    UPDATE shuv_supervision_edges
                    SET revalidation_pending_at = NULL
                    WHERE parent_home_environment_id = ${command.lead.homeEnvironmentId}
                      AND parent_lead_id = ${command.lead.leadId}
                      AND revalidation_pending_at IS NOT NULL
                  `.pipe(mapPersistenceError("Failed to clear pending revalidation on rotation."));

                  // Durably unblock definitively refused deliveries atomically with rotation/rebind so a crash
                  // before the post-commit rotation hook runs can never strand a blocked wake.
                  if (active !== null || latest !== null) {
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
                        AND recipient_home_environment_id = ${command.lead.homeEnvironmentId}
                        AND recipient_lead_id = ${command.lead.leadId}
                        AND state = 'blocked'
                        AND (claimed_generation IS NULL OR claimed_generation < ${nextGeneration})
                    `.pipe(
                      mapPersistenceError(
                        "Failed to durably unblock refused supervisor deliveries on rotation.",
                      ),
                    );
                  }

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
                  } else if (latest !== null) {
                    rotation = {
                      lead: command.lead,
                      previousBinding: latest,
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
                  if (
                    (command.child.kind === "worker" && command.child.environmentId !== hereId) ||
                    (command.child.kind === "lead" &&
                      command.child.lead.homeEnvironmentId !== hereId) ||
                    (command.parent !== null && command.parent.homeEnvironmentId !== hereId)
                  ) {
                    return yield* failSupervision(
                      "target_unavailable",
                      "Supervision edges only support subjects and parents on the local environment.",
                    );
                  }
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
                    const existingParentActive = yield* queryActiveBinding(existingEdge.parent);
                    if (existingParentActive !== null) {
                      yield* resolveTargetAccess(
                        existingParentActive.target,
                        options,
                        remoteCache,
                        {
                          allowInactiveLocal: command.parent === null,
                        },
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
                    if (
                      command.parent !== null &&
                      childActive !== null &&
                      childActive.target.environmentId !== hereId
                    ) {
                      return yield* failSupervision(
                        "target_unavailable",
                        "Cannot adopt a child lead whose active binding targets a remote environment until remote child-event forwarding is supported.",
                      );
                    }
                    childRole = childActive?.role ?? null;
                    if (childActive !== null) {
                      if (command.parent !== null) {
                        childTargetInfo = yield* resolveTargetInfo(
                          childActive.target,
                          options,
                          remoteCache,
                        );
                      } else if (hasCallerRestrictions(options)) {
                        yield* resolveTargetAccess(childActive.target, options, remoteCache, {
                          allowInactiveLocal: true,
                        });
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
                    childTargetInfo = yield* resolveTargetInfo(
                      command.child,
                      options,
                      remoteCache,
                      true,
                    );
                  } else if (hasCallerRestrictions(options)) {
                    yield* resolveTargetAccess(command.child, options, remoteCache, {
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
                    const parentTargetInfo = yield* resolveTargetInfo(
                      parentActive.target,
                      options,
                      remoteCache,
                    );
                    if (
                      childTargetInfo !== null &&
                      isModeAboveParent(childTargetInfo, parentTargetInfo)
                    ) {
                      return yield* failSupervision(
                        "capability_denied",
                        "Supervisor runtime and interaction modes must cover the supervised subject.",
                      );
                    }
                  }

                  if (command.child.kind === "lead" && command.parent !== null) {
                    const allLeadEdgeRows = yield* sql<SupervisionEdgeRow>`
                      SELECT child_key, child_kind, child_environment_id, child_thread_id,
                        child_json, parent_home_environment_id, parent_lead_id,
                        previous_parent_home_environment_id, previous_parent_lead_id,
                        revision, ownership, changed_at, revalidation_pending_at
                      FROM shuv_supervision_edges
                      WHERE child_kind = 'lead' AND parent_lead_id IS NOT NULL
                    `.pipe(mapPersistenceError("Failed to inspect supervision hierarchy."));
                    const parentByLeadKey = new Map<string, LeadRef>();
                    const childrenByParentKey = new Map<string, Array<string>>();
                    for (const row of allLeadEdgeRows) {
                      if (row.parent_home_environment_id !== null && row.parent_lead_id !== null) {
                        const parentRef: LeadRef = {
                          homeEnvironmentId: EnvironmentId.make(row.parent_home_environment_id),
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

                  if (command.parent === null && existingEdge === null) {
                    return yield* failSupervision(
                      "stale_edge",
                      "Cannot detach a subject that has no supervision edge.",
                    );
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
                      revision, ownership, changed_at, revalidation_pending_at
                    ) VALUES (
                      ${childKey}, ${command.child.kind}, ${childEnvId}, ${childThreadId},
                      ${childJson}, ${command.parent?.homeEnvironmentId ?? null},
                      ${command.parent?.leadId ?? null},
                      ${currentParent?.homeEnvironmentId ?? null},
                      ${currentParent?.leadId ?? null},
                      ${nextRevision}, ${ownership}, ${nowIso}, NULL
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
                      changed_at = excluded.changed_at,
                      revalidation_pending_at = NULL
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
                  if (command.lead.homeEnvironmentId !== hereId) {
                    return yield* failSupervision(
                      "target_unavailable",
                      "Logical lead retirement only supports leads on the local environment.",
                    );
                  }
                  const active = yield* queryActiveBinding(command.lead);
                  if (active !== null && hasCallerRestrictions(options)) {
                    yield* resolveTargetAccess(active.target, options, remoteCache, {
                      allowInactiveLocal: true,
                    });
                  }
                  if (active === null || active.generation !== command.expectedGeneration) {
                    return yield* failSupervision(
                      "stale_binding",
                      "Cannot retire lead: active binding generation does not match expectedGeneration.",
                    );
                  }
                  const directChildren = yield* queryDirectChildEdges(command.lead);
                  if (hasCallerRestrictions(options)) {
                    for (const childEdge of directChildren) {
                      const childTarget: LeadTarget | null =
                        childEdge.child.kind === "worker"
                          ? childEdge.child
                          : ((yield* queryActiveBinding(childEdge.child.lead))?.target ?? null);
                      if (childTarget === null) continue;
                      yield* resolveTargetAccess(childTarget, options, remoteCache, {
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
                  const detachedChildren = yield* detachDirectChildren(command.lead, nowIso);
                  const retiredBinding: LeadBinding = {
                    ...active,
                    state: "retired",
                    retiredAt: nowIso,
                  };
                  retirement = { lead: command.lead, retiredBinding };
                  committed = {
                    commandId: command.commandId,
                    replayed: false,
                    binding: retiredBinding,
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
                  ${receiptKey}, ${command.type}, ${fingerprint}, ${resultJson}, ${nowIso}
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

        if (!txResult.replayed) {
          // Fence old-generation deliveries BEFORE releasing the unified lock.
          if (rotation !== null) {
            const hooks = yield* Ref.get(rotationHooks);
            for (const hook of hooks) {
              yield* hook(rotation).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("lead rotation hook failed", {
                    lead: rotation?.lead,
                    cause,
                  }),
                ),
              );
            }
          }
          if (retirement !== null) {
            const hooks = yield* Ref.get(retirementHooks);
            for (const hook of hooks) {
              yield* hook(retirement).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("lead retirement hook failed", {
                    lead: retirement?.lead,
                    cause,
                  }),
                ),
              );
            }
          }
          yield* markCommittedAndPublish();
          if (rotation !== null) yield* PubSub.publish(rotationHub, rotation);
        } else {
          yield* flushPendingPublicationUnlocked();
        }
        return txResult;
      });

      // Perform remote peer inspection OUTSIDE the global lock in an interruptible region with bounded timeout,
      // then reacquire the lock and re-verify target freshness before committing.
      const remoteCache = new Map<string, RemoteInspectionEntry>();
      for (let pass = 0; pass < 3; pass += 1) {
        const [neededTargets, genBefore] = yield* lock.withPermits(1)(
          Effect.all([collectRemoteTargetsForCommand(command), remoteBindingGenKey]),
        );
        const missingTargets = neededTargets.filter(
          (target) => !remoteCache.has(remoteTargetKey(target)),
        );
        if (missingTargets.length > 0) {
          const inspected = yield* inspectRemoteTargets(missingTargets);
          for (const [k, v] of inspected) {
            remoteCache.set(k, v);
          }
        }
        const attempt = yield* lock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const currentTargets = yield* collectRemoteTargetsForCommand(command);
              const newlyMissing = currentTargets.filter(
                (target) => !remoteCache.has(remoteTargetKey(target)),
              );
              const linksStillValid =
                newlyMissing.length === 0 &&
                (yield* remoteBindingGenKey) === genBefore &&
                (yield* verifyCachedRemoteLinks(currentTargets, remoteCache));
              if (!linksStillValid) {
                remoteCache.clear();
                return { _tag: "retry" as const };
              }
              return {
                _tag: "done" as const,
                result: yield* commitTransactionLocked(remoteCache),
              };
            }),
          ),
        );
        if (attempt._tag === "done") return attempt.result;
      }
      return yield* failSupervision(
        "stale_binding",
        "Concurrent supervision mutations changed remote targets during inspection; retry.",
      );
    },
  );

  const onThreadRemoved: LeadSupervision["Service"]["onThreadRemoved"] = Effect.fn(
    "LeadSupervision.onThreadRemoved",
  )(function* (threadId) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
          const txResult = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                // Revalidate thread activity inside the write transaction so a concurrent restore/create cannot be retired.
                const current = yield* readLocalThread(threadId);
                if (current !== null && !isThreadInactive(current)) {
                  return {
                    changed: false,
                    detached: [] as Array<SupervisionEdge>,
                    retiredBinding: null as LeadBinding | null,
                  };
                }

                let changed = false;
                let retiredBinding: LeadBinding | null = null;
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
                  detached.push(...(yield* detachDirectChildren(activeBinding.lead, nowIso)));
                  retiredBinding = { ...activeBinding, state: "retired", retiredAt: nowIso };
                  changed = true;
                }

                const workerRows = yield* sql<SupervisionEdgeRow>`
                  SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
                    parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
                    previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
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

                return { changed, detached, retiredBinding };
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
          if (txResult.retiredBinding !== null) {
            const hooks = yield* Ref.get(retirementHooks);
            const event: LeadRetirementEvent = {
              lead: txResult.retiredBinding.lead,
              retiredBinding: txResult.retiredBinding,
            };
            for (const hook of hooks) {
              yield* hook(event).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("lead retirement hook failed", {
                    lead: event.lead,
                    cause,
                  }),
                ),
              );
            }
          }
          if (txResult.changed) {
            yield* markCommittedAndPublish();
          }
          return txResult.detached;
        }),
      ),
    );
  });

  const collectRemoteTargetsForModeRevalidation = Effect.fnUntraced(function* (threadId: ThreadId) {
    const remoteTargetsToInspect: Array<LeadTarget> = [];
    const preWorkerEdge = yield* queryActiveWorkerEdgeByTarget({
      environmentId: hereId,
      threadId,
    });
    if (preWorkerEdge?.parent != null) {
      const parentActive = yield* queryActiveBinding(preWorkerEdge.parent);
      if (parentActive !== null && parentActive.target.environmentId !== hereId) {
        remoteTargetsToInspect.push(parentActive.target);
      }
    }
    const preActiveBinding = yield* queryActiveBindingByTarget({
      environmentId: hereId,
      threadId,
    });
    if (preActiveBinding !== null) {
      const ownEdge = yield* queryEdgeByChildKey(leadRefKey(preActiveBinding.lead));
      if (ownEdge?.parent != null) {
        const parentActive = yield* queryActiveBinding(ownEdge.parent);
        if (parentActive !== null && parentActive.target.environmentId !== hereId) {
          remoteTargetsToInspect.push(parentActive.target);
        }
      }
      for (const childEdge of yield* queryDirectChildEdges(preActiveBinding.lead)) {
        if (childEdge.child.kind === "lead") {
          const childActive = yield* queryActiveBinding(childEdge.child.lead);
          if (childActive !== null && childActive.target.environmentId !== hereId) {
            remoteTargetsToInspect.push(childActive.target);
          }
        }
      }
    }
    return remoteTargetsToInspect;
  });

  const invalidateWakesForModeDetachedEdge = Effect.fnUntraced(function* (
    previousParent: LeadRef,
    source: ScopedThreadRef,
    nowIso: IsoDateTime,
  ) {
    yield* sql`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelled',
        cancellation_kind = 'final',
        pending_retarget_json = NULL,
        cancel_requested_at = NULL,
        cancel_requested_generation = NULL,
        uncertain_replacement_generation = NULL,
        next_retry_at = NULL,
        last_error = 'Supervision edge detached due to mode violation.',
        updated_at = ${nowIso}
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${previousParent.homeEnvironmentId}
        AND recipient_lead_id = ${previousParent.leadId}
        AND source_environment_id = ${source.environmentId}
        AND source_thread_id = ${source.threadId}
        AND state IN ('pending', 'blocked')
    `.pipe(mapPersistenceError("Failed to cancel pending wakes for mode-detached edge."));

    const cancelling = yield* sql<{ readonly event_key: string }>`
      UPDATE shuv_supervisor_deliveries
      SET state = 'cancelling',
        cancellation_kind = 'final',
        pending_retarget_json = NULL,
        cancel_requested_at = COALESCE(cancel_requested_at, ${nowIso}),
        next_retry_at = NULL,
        last_error = 'Supervision edge detached due to mode violation.',
        updated_at = ${nowIso}
      WHERE admission_origin = 'local'
        AND recipient_home_environment_id = ${previousParent.homeEnvironmentId}
        AND recipient_lead_id = ${previousParent.leadId}
        AND source_environment_id = ${source.environmentId}
        AND source_thread_id = ${source.threadId}
        AND state IN ('dispatched', 'superseding')
      RETURNING event_key
    `.pipe(mapPersistenceError("Failed to mark queued wakes cancelling for mode-detached edge."));

    return cancelling.map((row) => row.event_key);
  });

  const runModeDetachHooks = Effect.fnUntraced(function* (
    threadId: ThreadId,
    cancellingEventKeys: ReadonlyArray<string>,
  ) {
    if (cancellingEventKeys.length === 0) return;
    const hooks = yield* Ref.get(modeDetachHooks);
    const event: LeadModeDetachEvent = { cancellingEventKeys };
    for (const hook of hooks) {
      yield* hook(event).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead mode-detach hook failed", {
            threadId,
            cause,
          }),
        ),
      );
    }
  });

  const revalidateLocalEdgesLocked = Effect.fnUntraced(function* (threadId: ThreadId) {
    const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const txResult = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const thread = yield* readLocalThread(threadId);
          if (thread === null || isThreadInactive(thread)) {
            return {
              changed: false,
              detached: [] as Array<SupervisionEdge>,
              cancellingEventKeys: [] as Array<string>,
            };
          }
          const threadModes: VerifiedTargetInfo = {
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
          };
          const detached: Array<SupervisionEdge> = [];
          const cancellingEventKeys: Array<string> = [];
          let markerChanged = false;
          const emptyRemoteCache: RemoteInspectionMap = new Map();
          const ignoreUnavailable = <A>(ef: Effect.Effect<A, LeadSupervisionError>) =>
            ef.pipe(
              Effect.catchIf(
                (err) => err.reason === "target_unavailable" || err.reason === "capability_denied",
                () => Effect.succeed(null),
              ),
            );

          const detachForModeViolation = Effect.fnUntraced(function* (
            edgeRow: SupervisionEdgeRow,
            parentRef: LeadRef,
            source: ScopedThreadRef,
          ) {
            detached.push(yield* detachEdgeRow(edgeRow, parentRef, nowIso));
            cancellingEventKeys.push(
              ...(yield* invalidateWakesForModeDetachedEdge(parentRef, source, nowIso)),
            );
          });

          const checkLocalParentEdge = Effect.fnUntraced(function* (
            edgeRow: SupervisionEdgeRow,
            parentRef: LeadRef,
            source: ScopedThreadRef,
          ) {
            const parentActive = yield* queryActiveBinding(parentRef);
            if (parentActive === null || parentActive.target.environmentId !== hereId) return;
            const parentModes = yield* resolveTargetAccess(
              parentActive.target,
              undefined,
              emptyRemoteCache,
              { allowInactiveLocal: true },
            ).pipe(ignoreUnavailable);
            if (parentModes !== null && isModeAboveParent(threadModes, parentModes)) {
              yield* detachForModeViolation(edgeRow, parentRef, source);
            } else if (parentModes !== null && edgeRow.revalidation_pending_at != null) {
              yield* sql`
                UPDATE shuv_supervision_edges
                SET revalidation_pending_at = NULL
                WHERE child_key = ${edgeRow.child_key}
              `.pipe(mapPersistenceError("Failed to clear pending revalidation marker."));
              markerChanged = true;
            }
          });

          // Case 1: local worker edge against local parent.
          const workerRows = yield* sql<SupervisionEdgeRow>`
            SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
              parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
              previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
            FROM shuv_supervision_edges
            WHERE child_kind = 'worker'
              AND child_environment_id = ${hereId}
              AND child_thread_id = ${threadId}
              AND parent_lead_id IS NOT NULL
            LIMIT 1
          `.pipe(mapPersistenceError("Failed to load worker edge for local mode revalidation."));
          const workerRow = workerRows[0];
          if (
            workerRow !== undefined &&
            workerRow.parent_home_environment_id !== null &&
            workerRow.parent_lead_id !== null
          ) {
            const parentRef: LeadRef = {
              homeEnvironmentId: EnvironmentId.make(workerRow.parent_home_environment_id),
              leadId: LeadId.make(workerRow.parent_lead_id),
            };
            yield* checkLocalParentEdge(workerRow, parentRef, {
              environmentId: hereId,
              threadId,
            });
          }

          // Case 2: active local lead — revalidate local parent AND all direct local children synchronously.
          const activeBinding = yield* queryActiveBindingByTarget({
            environmentId: hereId,
            threadId,
          });
          if (activeBinding !== null) {
            const ownRow = yield* queryEdgeRowByChildKey(leadRefKey(activeBinding.lead));
            if (
              ownRow !== null &&
              ownRow.parent_home_environment_id !== null &&
              ownRow.parent_lead_id !== null
            ) {
              const parentRef: LeadRef = {
                homeEnvironmentId: EnvironmentId.make(ownRow.parent_home_environment_id),
                leadId: LeadId.make(ownRow.parent_lead_id),
              };
              yield* checkLocalParentEdge(ownRow, parentRef, {
                environmentId: activeBinding.target.environmentId,
                threadId: activeBinding.target.threadId,
              });
            }

            for (const childRow of yield* queryDirectChildEdgeRows(activeBinding.lead)) {
              const childEdge = yield* edgeFromRow(childRow);
              const childTarget: LeadTarget | null =
                childEdge.child.kind === "worker"
                  ? childEdge.child
                  : ((yield* queryActiveBinding(childEdge.child.lead))?.target ?? null);
              if (childTarget === null || childTarget.environmentId !== hereId) continue;
              const childModes = yield* resolveTargetAccess(
                childTarget,
                undefined,
                emptyRemoteCache,
                { allowInactiveLocal: true },
              ).pipe(ignoreUnavailable);
              if (childModes === null) continue;
              if (isModeAboveParent(childModes, threadModes)) {
                yield* detachForModeViolation(childRow, activeBinding.lead, {
                  environmentId: childTarget.environmentId,
                  threadId: childTarget.threadId,
                });
              }
            }
          }

          return {
            changed: detached.length > 0 || markerChanged,
            detached,
            cancellingEventKeys,
          };
        }),
      )
      .pipe(
        Effect.catchIf(
          (error) => error._tag !== "LeadSupervisionError",
          (cause) =>
            Effect.logWarning("lead supervision local mode revalidation failed", {
              threadId,
              cause,
            }).pipe(
              Effect.andThen(
                failSupervision(
                  "persistence_error",
                  "Failed to revalidate local supervision modes.",
                ),
              ),
            ),
        ),
      );
    yield* runModeDetachHooks(threadId, txResult.cancellingEventKeys);
    if (txResult.changed) {
      yield* markCommittedAndPublish();
    }
    return txResult.detached;
  });

  const fenceRemoteRevalidationLocked = Effect.fnUntraced(function* (threadId: ThreadId) {
    const fenceIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
    const fenced = yield* sql<{ readonly child_key: string }>`
      UPDATE shuv_supervision_edges
      SET revalidation_pending_at = ${fenceIso}
      WHERE parent_lead_id IS NOT NULL
        AND revalidation_pending_at IS NULL
        AND (
          (child_kind = 'worker' AND child_environment_id = ${hereId} AND child_thread_id = ${threadId})
          OR child_key IN (
            SELECT '["lead",' || json_quote(home_environment_id) || ',' || json_quote(lead_id) || ']'
            FROM shuv_lead_bindings
            WHERE state = 'active' AND target_environment_id = ${hereId} AND target_thread_id = ${threadId}
          )
        )
      RETURNING child_key
    `.pipe(mapPersistenceError("Failed to fence pending remote mode revalidation."));
    if (fenced.length > 0) {
      yield* markCommittedAndPublish();
    }
  });

  const revalidateThreadModesInternal = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options?: {
      readonly markPendingBeforeInspect?: boolean | undefined;
      readonly initialRemoteCache?: RemoteInspectionMap | undefined;
    },
  ) {
    const markPendingBeforeInspect = options?.markPendingBeforeInspect !== false;
    // Perform remote peer inspection OUTSIDE the global lock with bounded timeout before committing,
    // after revalidating local edges synchronously under lock FIRST so local children are never left exposed.
    const remoteCache = new Map<string, RemoteInspectionEntry>(options?.initialRemoteCache ?? []);
    const accumulatedDetached: Array<SupervisionEdge> = [];

    for (let pass = 0; pass < 3; pass += 1) {
      const preStep = yield* lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            if (pass === 0) {
              const localDetached = yield* revalidateLocalEdgesLocked(threadId);
              accumulatedDetached.push(...localDetached);
            }
            const targets = yield* collectRemoteTargetsForModeRevalidation(threadId);
            if (targets.length === 0) {
              return { _tag: "done" as const };
            }
            if (pass === 0 && markPendingBeforeInspect) {
              yield* fenceRemoteRevalidationLocked(threadId);
            }
            return {
              _tag: "inspect" as const,
              targets,
              genBefore: yield* remoteBindingGenKey,
            };
          }),
        ),
      );
      if (preStep._tag === "done") {
        return accumulatedDetached;
      }

      const missingTargets = preStep.targets.filter(
        (target) => !remoteCache.has(remoteTargetKey(target)),
      );
      if (missingTargets.length > 0) {
        const inspected = yield* inspectRemoteTargets(missingTargets);
        for (const [k, v] of inspected) {
          remoteCache.set(k, v);
        }
      }

      const attempt = yield* lock.withPermits(1)(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const currentTargets = yield* collectRemoteTargetsForModeRevalidation(threadId);
            const newlyMissing = currentTargets.filter(
              (target) => !remoteCache.has(remoteTargetKey(target)),
            );
            const linksStillValid =
              newlyMissing.length === 0 &&
              (yield* remoteBindingGenKey) === preStep.genBefore &&
              (yield* verifyCachedRemoteLinks(currentTargets, remoteCache));
            if (!linksStillValid) {
              remoteCache.clear();
              return { _tag: "retry" as const };
            }

            const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
            const txResult = yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const thread = yield* readLocalThread(threadId);
                  if (thread === null || isThreadInactive(thread)) {
                    return {
                      changed: false,
                      detached: [] as Array<SupervisionEdge>,
                      cancellingEventKeys: [] as Array<string>,
                    };
                  }
                  const threadModes: VerifiedTargetInfo = {
                    runtimeMode: thread.runtimeMode,
                    interactionMode: thread.interactionMode,
                  };
                  const detached: Array<SupervisionEdge> = [];
                  const cancellingEventKeys: Array<string> = [];
                  let markerChanged = false;
                  const ignoreUnavailable = <A>(ef: Effect.Effect<A, LeadSupervisionError>) =>
                    ef.pipe(
                      Effect.catchIf(
                        (err) =>
                          err.reason === "target_unavailable" || err.reason === "capability_denied",
                        () => Effect.succeed(null),
                      ),
                    );

                  const detachForModeViolation = Effect.fnUntraced(function* (
                    edgeRow: SupervisionEdgeRow,
                    parentRef: LeadRef,
                    source: ScopedThreadRef,
                  ) {
                    detached.push(yield* detachEdgeRow(edgeRow, parentRef, nowIso));
                    cancellingEventKeys.push(
                      ...(yield* invalidateWakesForModeDetachedEdge(parentRef, source, nowIso)),
                    );
                  });

                  const markEdgePendingIfUnset = Effect.fnUntraced(function* (childKey: string) {
                    const updated = yield* sql<{ readonly child_key: string }>`
                      UPDATE shuv_supervision_edges
                      SET revalidation_pending_at = ${nowIso}
                      WHERE child_key = ${childKey}
                        AND revalidation_pending_at IS NULL
                      RETURNING child_key
                    `.pipe(mapPersistenceError("Failed to persist pending revalidation marker."));
                    if (updated.length > 0) markerChanged = true;
                  });

                  const checkEdgeAgainstParent = Effect.fnUntraced(function* (
                    edgeRow: SupervisionEdgeRow,
                    parentRef: LeadRef,
                    source: ScopedThreadRef,
                  ) {
                    const parentActive = yield* queryActiveBinding(parentRef);
                    if (parentActive === null) return;
                    if (parentActive.target.environmentId !== hereId) {
                      const entry = remoteCache.get(remoteTargetKey(parentActive.target));
                      if (entry?.kind === "active") {
                        if (isModeAboveParent(threadModes, entry)) {
                          yield* detachForModeViolation(edgeRow, parentRef, source);
                        } else if (entry.projectId !== parentActive.target.projectId) {
                          // Remote supervisor moved projects: do not clear pending revalidation as verified.
                          yield* markEdgePendingIfUnset(edgeRow.child_key);
                        } else if (edgeRow.revalidation_pending_at != null) {
                          yield* sql`
                            UPDATE shuv_supervision_edges
                            SET revalidation_pending_at = NULL
                            WHERE child_key = ${edgeRow.child_key}
                          `.pipe(
                            mapPersistenceError("Failed to clear pending revalidation marker."),
                          );
                          markerChanged = true;
                        }
                      } else if (
                        entry?.kind === "cleanup_allowed" &&
                        entry.confirmedUnavailable === true
                      ) {
                        // Remote supervisor thread was authoritatively confirmed missing/deleted/archived/subagent.
                        yield* detachForModeViolation(edgeRow, parentRef, source);
                      } else {
                        // Peer auth/link/transport/read-only failures are NOT proven mode violations:
                        // retain revalidation_pending_at without detaching or cancelling wakes so recovery/rotation stays possible.
                        yield* markEdgePendingIfUnset(edgeRow.child_key);
                      }
                      return;
                    }

                    const parentModes = yield* resolveTargetAccess(
                      parentActive.target,
                      undefined,
                      remoteCache,
                      { allowInactiveLocal: true },
                    ).pipe(ignoreUnavailable);
                    if (parentModes !== null && isModeAboveParent(threadModes, parentModes)) {
                      yield* detachForModeViolation(edgeRow, parentRef, source);
                    } else if (parentModes !== null && edgeRow.revalidation_pending_at != null) {
                      yield* sql`
                        UPDATE shuv_supervision_edges
                        SET revalidation_pending_at = NULL
                        WHERE child_key = ${edgeRow.child_key}
                      `.pipe(mapPersistenceError("Failed to clear pending revalidation marker."));
                      markerChanged = true;
                    }
                  });

                  // Case 1: thread is a supervised worker — detach if promoted above its supervisor.
                  const workerRows = yield* sql<SupervisionEdgeRow>`
                    SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
                      parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
                      previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
                    FROM shuv_supervision_edges
                    WHERE child_kind = 'worker'
                      AND child_environment_id = ${hereId}
                      AND child_thread_id = ${threadId}
                      AND parent_lead_id IS NOT NULL
                    LIMIT 1
                  `.pipe(mapPersistenceError("Failed to load worker edge for mode revalidation."));
                  const workerRow = workerRows[0];
                  if (
                    workerRow !== undefined &&
                    workerRow.parent_home_environment_id !== null &&
                    workerRow.parent_lead_id !== null
                  ) {
                    const parentRef: LeadRef = {
                      homeEnvironmentId: EnvironmentId.make(workerRow.parent_home_environment_id),
                      leadId: LeadId.make(workerRow.parent_lead_id),
                    };
                    yield* checkEdgeAgainstParent(workerRow, parentRef, {
                      environmentId: hereId,
                      threadId,
                    });
                  }

                  // Case 2: thread is an active lead — revalidate both its parent edge and all direct children.
                  const activeBinding = yield* queryActiveBindingByTarget({
                    environmentId: hereId,
                    threadId,
                  });
                  if (activeBinding !== null) {
                    const ownRow = yield* queryEdgeRowByChildKey(leadRefKey(activeBinding.lead));
                    if (
                      ownRow !== null &&
                      ownRow.parent_home_environment_id !== null &&
                      ownRow.parent_lead_id !== null
                    ) {
                      const parentRef: LeadRef = {
                        homeEnvironmentId: EnvironmentId.make(ownRow.parent_home_environment_id),
                        leadId: LeadId.make(ownRow.parent_lead_id),
                      };
                      yield* checkEdgeAgainstParent(ownRow, parentRef, {
                        environmentId: activeBinding.target.environmentId,
                        threadId: activeBinding.target.threadId,
                      });
                    }

                    for (const childRow of yield* queryDirectChildEdgeRows(activeBinding.lead)) {
                      const childEdge = yield* edgeFromRow(childRow);
                      const childTarget: LeadTarget | null =
                        childEdge.child.kind === "worker"
                          ? childEdge.child
                          : ((yield* queryActiveBinding(childEdge.child.lead))?.target ?? null);
                      if (childTarget === null) continue;
                      const childModes = yield* resolveTargetAccess(
                        childTarget,
                        undefined,
                        remoteCache,
                        { allowInactiveLocal: true },
                      ).pipe(ignoreUnavailable);
                      if (childModes === null) continue;
                      if (isModeAboveParent(childModes, threadModes)) {
                        yield* detachForModeViolation(childRow, activeBinding.lead, {
                          environmentId: childTarget.environmentId,
                          threadId: childTarget.threadId,
                        });
                      }
                    }
                  }

                  return {
                    changed: detached.length > 0 || markerChanged,
                    detached,
                    cancellingEventKeys,
                  };
                }),
              )
              .pipe(
                Effect.catchIf(
                  (error) => error._tag !== "LeadSupervisionError",
                  (cause) =>
                    Effect.logWarning("lead supervision mode revalidation failed", {
                      threadId,
                      cause,
                    }).pipe(
                      Effect.andThen(
                        failSupervision(
                          "persistence_error",
                          "Failed to revalidate supervision modes.",
                        ),
                      ),
                    ),
                ),
              );
            yield* runModeDetachHooks(threadId, txResult.cancellingEventKeys);
            if (txResult.changed) {
              yield* markCommittedAndPublish();
            }
            return { _tag: "done" as const, detached: txResult.detached };
          }),
        ),
      );
      if (attempt._tag === "done") {
        accumulatedDetached.push(...attempt.detached);
        return accumulatedDetached;
      }
    }
    return yield* failSupervision(
      "stale_binding",
      "Concurrent supervision mutations changed remote targets during mode revalidation; retry.",
    );
  });

  const revalidateThreadModes: LeadSupervision["Service"]["revalidateThreadModes"] = Effect.fn(
    "LeadSupervision.revalidateThreadModes",
  )(function* (threadId, options) {
    return yield* revalidateThreadModesInternal(threadId, options);
  });

  const syncThreadProject: LeadSupervision["Service"]["syncThreadProject"] = Effect.fn(
    "LeadSupervision.syncThreadProject",
  )(function* (threadId) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const changed = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const thread = yield* readLocalThread(threadId);
                if (thread === null) return false;
                let didChange = false;

                const activeBinding = yield* queryActiveBindingByTarget({
                  environmentId: hereId,
                  threadId,
                });
                if (activeBinding !== null && activeBinding.target.projectId !== thread.projectId) {
                  yield* sql`
                    UPDATE shuv_lead_bindings
                    SET target_project_id = ${thread.projectId}
                    WHERE home_environment_id = ${activeBinding.lead.homeEnvironmentId}
                      AND lead_id = ${activeBinding.lead.leadId}
                      AND generation = ${activeBinding.generation}
                  `.pipe(mapPersistenceError("Failed to update lead target projectId."));
                  didChange = true;
                }

                const workerRows = yield* sql<SupervisionEdgeRow>`
                  SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
                    parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
                    previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
                  FROM shuv_supervision_edges
                  WHERE child_kind = 'worker'
                    AND child_environment_id = ${hereId}
                    AND child_thread_id = ${threadId}
                  LIMIT 1
                `.pipe(mapPersistenceError("Failed to load worker edge for project move."));
                const workerRow = workerRows[0];
                if (workerRow !== undefined) {
                  const decoded = yield* edgeFromRow(workerRow);
                  if (
                    decoded.child.kind === "worker" &&
                    decoded.child.projectId !== thread.projectId
                  ) {
                    const nextChild: SupervisedSubject = {
                      ...decoded.child,
                      projectId: thread.projectId,
                    };
                    const nextChildJson = yield* encodeSubjectJson(nextChild).pipe(
                      mapPersistenceError("Failed to encode updated worker subject."),
                    );
                    yield* sql`
                      UPDATE shuv_supervision_edges
                      SET child_json = ${nextChildJson}
                      WHERE child_key = ${workerRow.child_key}
                    `.pipe(mapPersistenceError("Failed to update worker edge projectId."));
                    didChange = true;
                  }
                }

                return didChange;
              }),
            )
            .pipe(
              Effect.catchIf(
                (error) => error._tag !== "LeadSupervisionError",
                (cause) =>
                  Effect.logWarning("lead supervision project sync failed", {
                    threadId,
                    cause,
                  }).pipe(
                    Effect.andThen(
                      failSupervision("persistence_error", "Failed to sync thread project."),
                    ),
                  ),
              ),
            );
          if (changed) {
            yield* markCommittedAndPublish();
          }
          return changed;
        }),
      ),
    );
  });

  const reconcileLocalTargets = Effect.fnUntraced(function* (options?: {
    readonly deferRemoteRevalidation?: boolean | undefined;
  }) {
    const deferRemoteRevalidation = options?.deferRemoteRevalidation === true;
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

    const candidateIds = new Set<ThreadId>();
    for (const row of leadThreads) candidateIds.add(ThreadId.make(row.target_thread_id));
    for (const row of workerThreads) candidateIds.add(ThreadId.make(row.child_thread_id));

    const deferredRemoteThreads: Array<{
      readonly threadId: ThreadId;
      readonly remoteTargets: ReadonlyArray<LeadTarget>;
    }> = [];

    for (const threadId of candidateIds) {
      const thread = yield* readLocalThread(threadId);
      if (thread === null || isThreadInactive(thread)) {
        yield* onThreadRemoved(threadId);
      } else {
        yield* syncThreadProject(threadId);
        if (deferRemoteRevalidation) {
          // Keep remote peer inspection off server startup critical path:
          // revalidate local edges and persist revalidation_pending_at fences synchronously (zero network I/O).
          const remoteTargets = yield* lock.withPermits(1)(
            Effect.uninterruptible(
              Effect.gen(function* () {
                yield* revalidateLocalEdgesLocked(threadId);
                const targets = yield* collectRemoteTargetsForModeRevalidation(threadId);
                if (targets.length > 0) {
                  yield* fenceRemoteRevalidationLocked(threadId);
                }
                return targets;
              }),
            ),
          );
          if (remoteTargets.length > 0) {
            deferredRemoteThreads.push({ threadId, remoteTargets });
          }
        } else {
          yield* revalidateThreadModes(threadId);
        }
      }
    }
    yield* flushPendingPublicationLocked();
    return deferredRemoteThreads;
  });

  // Propagate persistence/projection failures so the checkpoint only advances after durable handling.
  const handleLifecycleEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (
      event.type === "thread.deleted" ||
      event.type === "thread.archived" ||
      (event.type === "thread.metadata-updated" && event.payload.handoff?.state === "departed")
    ) {
      yield* onThreadRemoved(event.threadId).pipe(Effect.asVoid);
      return;
    }
    if (event.type === "thread.metadata-updated") {
      yield* syncThreadProject(event.threadId).pipe(Effect.asVoid);
      return;
    }
    if (
      event.type === "thread.runtime-mode-updated" ||
      event.type === "thread.interaction-mode-updated"
    ) {
      yield* revalidateThreadModes(event.threadId).pipe(Effect.asVoid);
    }
  });

  const start: LeadSupervision["Service"]["start"] = Effect.fn("LeadSupervision.start")(
    function* () {
      // Capture event sequence BEFORE startup reconciliation so events committed mid-scan are never missed.
      const capturedSequence = Option.isSome(orchestrator)
        ? yield* orchestrator.value.getLatestEventSequence().pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("lead supervision failed to capture startup event sequence", {
                cause,
              }).pipe(Effect.as(0)),
            ),
          )
        : 0;
      const checkpoint = yield* Ref.make(capturedSequence);

      const deferredRemoteThreads = yield* reconcileLocalTargets({
        deferRemoteRevalidation: true,
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("lead supervision startup reconciliation failed", { cause }).pipe(
            Effect.as(
              [] as ReadonlyArray<{
                readonly threadId: ThreadId;
                readonly remoteTargets: ReadonlyArray<LeadTarget>;
              }>,
            ),
          ),
        ),
      );

      if (deferredRemoteThreads.length > 0) {
        // Run startup remote target inspections in an activation-gated background fiber, deduplicated by remote target.
        yield* forkParked(
          Effect.gen(function* () {
            const uniqueTargets: Array<LeadTarget> = [];
            const seen = new Set<string>();
            for (const entry of deferredRemoteThreads) {
              for (const target of entry.remoteTargets) {
                const key = remoteTargetKey(target);
                if (seen.has(key)) continue;
                seen.add(key);
                uniqueTargets.push(target);
              }
            }
            const sharedCache = yield* inspectRemoteTargets(uniqueTargets);
            for (const entry of deferredRemoteThreads) {
              yield* revalidateThreadModesInternal(entry.threadId, {
                markPendingBeforeInspect: false,
                initialRemoteCache: sharedCache,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("lead supervision startup remote revalidation failed", {
                    threadId: entry.threadId,
                    cause,
                  }),
                ),
              );
            }
          }),
        );
      }

      yield* forkParked(
        Effect.forever(
          Queue.take(publishRetryTrigger).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                let retryAttempt = 0;
                while ((yield* Ref.get(publishedVersion)) < (yield* Ref.get(commitVersion))) {
                  retryAttempt += 1;
                  const delay = Duration.min(
                    Duration.times(streamRetryBase, Math.pow(2, Math.min(retryAttempt - 1, 5))),
                    STREAM_RETRY_MAX_BACKOFF,
                  );
                  yield* Effect.sleep(delay);
                  yield* flushPendingPublicationLocked();
                }
              }),
            ),
          ),
        ),
      );

      if (Option.isNone(orchestrator)) return;
      const engine = orchestrator.value;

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
                    yield* handleLifecycleEvent(stored.event);
                    yield* Ref.update(checkpoint, (cur) => Math.max(cur, stored.sequence));
                    yield* flushPendingPublicationLocked();
                    attempt = 0;
                  }),
              ),
            );
            if (streamExit._tag === "Success") {
              // Bounded test stream ended cleanly; flush any pending publication and exit.
              yield* flushPendingPublicationLocked();
              return;
            }
            attempt += 1;
            const backoff = Duration.min(
              Duration.times(streamRetryBase, Math.pow(2, Math.min(attempt - 1, 6))),
              STREAM_RETRY_MAX_BACKOFF,
            );
            yield* Effect.logWarning(
              "lead supervision lifecycle stream failed; retrying from checkpoint",
              { afterSequence, attempt, cause: streamExit.cause },
            );
            yield* Effect.sleep(backoff);
            yield* reconcileLocalTargets().pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("lead supervision recovery reconciliation failed", { cause }),
              ),
            );
          }
        }),
      );
    },
  );

  const readSequencedSnapshot = lock.withPermits(1)(
    Effect.gen(function* () {
      yield* flushPendingPublicationUnlocked();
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

  const withLock: LeadSupervision["Service"]["withLock"] = (effect) => lock.withPermits(1)(effect);

  const registerRotationHook: LeadSupervision["Service"]["registerRotationHook"] = (hook) =>
    Effect.acquireRelease(
      Ref.update(rotationHooks, (current) => [...current, hook]),
      () =>
        Ref.update(rotationHooks, (current) => current.filter((candidate) => candidate !== hook)),
    ).pipe(Effect.asVoid);

  const registerRetirementHook: LeadSupervision["Service"]["registerRetirementHook"] = (hook) =>
    Effect.acquireRelease(
      Ref.update(retirementHooks, (current) => [...current, hook]),
      () =>
        Ref.update(retirementHooks, (current) => current.filter((candidate) => candidate !== hook)),
    ).pipe(Effect.asVoid);

  const registerModeDetachHook: LeadSupervision["Service"]["registerModeDetachHook"] = (hook) =>
    Effect.acquireRelease(
      Ref.update(modeDetachHooks, (current) => [...current, hook]),
      () =>
        Ref.update(modeDetachHooks, (current) => current.filter((candidate) => candidate !== hook)),
    ).pipe(Effect.asVoid);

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

  const listActiveSupervisedLocalTargets: LeadSupervision["Service"]["listActiveSupervisedLocalTargets"] =
    Effect.fn("LeadSupervision.listActiveSupervisedLocalTargets")(function* () {
      const results: Array<ActiveSupervisedLocalTarget> = [];
      const workerRows = yield* sql<SupervisionEdgeRow>`
        SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
          parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
          previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
        FROM shuv_supervision_edges
        WHERE child_kind = 'worker'
          AND child_environment_id = ${hereId}
          AND child_thread_id IS NOT NULL
          AND parent_home_environment_id IS NOT NULL
          AND parent_lead_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to list supervised workers."));
      for (const row of workerRows) {
        const edge = yield* edgeFromRow(row);
        if (edge.parent === null || edge.child.kind !== "worker") continue;
        results.push({
          subject: edge.child,
          parentLead: edge.parent,
          threadId: edge.child.threadId,
          changedAt: edge.changedAt,
        });
      }

      const leadRows = yield* sql<SupervisionEdgeRow>`
        SELECT child_key, child_kind, child_environment_id, child_thread_id, child_json,
          parent_home_environment_id, parent_lead_id, previous_parent_home_environment_id,
          previous_parent_lead_id, revision, ownership, changed_at, revalidation_pending_at
        FROM shuv_supervision_edges
        WHERE child_kind = 'lead'
          AND parent_home_environment_id IS NOT NULL
          AND parent_lead_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly, mapPersistenceError("Failed to list supervised leads."));
      for (const row of leadRows) {
        const edge = yield* edgeFromRow(row);
        if (edge.parent === null || edge.child.kind !== "lead") continue;
        const active = yield* queryActiveBinding(edge.child.lead);
        if (active === null || active.target.environmentId !== hereId) continue;
        results.push({
          subject: edge.child,
          parentLead: edge.parent,
          threadId: active.target.threadId,
          changedAt: edge.changedAt,
        });
      }
      return results;
    });

  const isManagedThread: LeadSupervision["Service"]["isManagedThread"] = Effect.fn(
    "LeadSupervision.isManagedThread",
  )(function* (ref) {
    if ((yield* queryActiveBindingByTarget(ref)) !== null) return true;
    return (yield* getSupervisorForThread(ref)) !== null;
  });

  return LeadSupervision.of({
    start,
    snapshot,
    changes,
    rotations,
    withLock,
    registerRotationHook,
    registerRetirementHook,
    registerModeDetachHook,
    dispatch,
    getActiveBinding,
    getActiveBindingForThread,
    getEdgeForSubject,
    getSupervisorForThread,
    listActiveSupervisedLocalTargets,
    isManagedThread,
    onThreadRemoved,
    revalidateThreadModes,
    syncThreadProject,
  });
});

export const layer = Layer.effect(LeadSupervision, make);
