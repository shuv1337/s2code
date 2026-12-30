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
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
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
import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const MAX_SUPERVISION_DEPTH = 32;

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

  const resolveLocalTargetAccess = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    flags?: {
      readonly allowInactiveLocal?: boolean | undefined;
      readonly requireProjectId?: boolean | undefined;
    },
  ): Effect.fn.Return<VerifiedTargetInfo | null, LeadSupervisionError> {
    if (target.environmentId !== hereId) {
      return yield* failSupervision("target_unavailable", "Only local targets are supported.");
    }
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
    return { runtimeMode: thread.runtimeMode };
  });

  const resolveLocalTargetInfo = Effect.fnUntraced(function* (
    target: LeadTarget,
    options: LeadSupervisionDispatchOptions | undefined,
    requireProjectId = false,
  ): Effect.fn.Return<VerifiedTargetInfo, LeadSupervisionError> {
    const info = yield* resolveLocalTargetAccess(target, options, { requireProjectId });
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

      const commitLocal = Effect.fnUntraced(function* () {
        return yield* lock.withPermits(1)(
          Effect.uninterruptible(
            Effect.gen(function* () {
              const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
              let rotation: LeadRotationEvent | null = null;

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
                        const nextTargetInfo = yield* resolveLocalTargetInfo(
                          command.target,
                          options,
                          true,
                        );
                        const active = yield* queryActiveBinding(command.lead);
                        const latest = active ?? (yield* queryLatestBinding(command.lead));

                        if (active !== null) {
                          yield* resolveLocalTargetAccess(active.target, options, {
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
                            const parentInfo = yield* resolveLocalTargetInfo(
                              parentActive.target,
                              options,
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
                          const childInfo = yield* resolveLocalTargetInfo(childTarget, options);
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
                        if (
                          (command.child.kind === "worker" &&
                            command.child.environmentId !== hereId) ||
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
                          const existingParentActive = yield* queryActiveBinding(
                            existingEdge.parent,
                          );
                          if (existingParentActive !== null) {
                            yield* resolveLocalTargetAccess(existingParentActive.target, options, {
                              allowInactiveLocal: command.parent === null,
                            });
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
                              childTargetInfo = yield* resolveLocalTargetInfo(
                                childActive.target,
                                options,
                              );
                            } else if (hasCallerRestrictions(options)) {
                              yield* resolveLocalTargetAccess(childActive.target, options, {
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
                          childTargetInfo = yield* resolveLocalTargetInfo(
                            command.child,
                            options,
                            true,
                          );
                        } else if (hasCallerRestrictions(options)) {
                          yield* resolveLocalTargetAccess(command.child, options, {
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
                          const parentTargetInfo = yield* resolveLocalTargetInfo(
                            parentActive.target,
                            options,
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
                          yield* resolveLocalTargetAccess(active.target, options, {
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
                            yield* resolveLocalTargetAccess(childTarget, options, {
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
                    (error) => error._tag !== "LeadSupervisionError",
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
                );

              if (!txResult.replayed) {
                yield* publishSnapshotReliably();
                if (rotation !== null) yield* PubSub.publish(rotationHub, rotation);
              }
              return txResult;
            }),
          ),
        );
      });

      return yield* commitLocal();
    },
  );

  const onThreadRemoved: LeadSupervision["Service"]["onThreadRemoved"] = Effect.fn(
    "LeadSupervision.onThreadRemoved",
  )(function* (threadId) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          // Revalidate current thread state under lock so delayed lifecycle events cannot retire a live thread.
          const current = yield* readLocalThread(threadId);
          if (current !== null && !isThreadInactive(current)) {
            return [] as ReadonlyArray<SupervisionEdge>;
          }
          const nowIso = IsoDateTime.make(DateTime.formatIso(yield* DateTime.now));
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
                  detached.push(...(yield* detachDirectChildren(activeBinding.lead, nowIso)));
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
          return txResult.detached;
        }),
      ),
    );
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

    const candidateIds = new Set<ThreadId>();
    for (const row of leadThreads) candidateIds.add(ThreadId.make(row.target_thread_id));
    for (const row of workerThreads) candidateIds.add(ThreadId.make(row.child_thread_id));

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
    return (yield* getSupervisorForThread(ref)) !== null;
  });

  return LeadSupervision.of({
    start,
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
  });
});

export const layer = Layer.effect(LeadSupervision, make);
