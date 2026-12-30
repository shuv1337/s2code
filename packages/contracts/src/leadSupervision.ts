import * as Schema from "effect/Schema";

import {
  CommandId,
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
} from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { ScopedThreadRef } from "./environment.ts";

export const LeadId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-zA-Z0-9._:-]+$/),
).pipe(Schema.brand("LeadId"));
export type LeadId = typeof LeadId.Type;

export const LeadRole = Schema.Literals(["pm", "lead"]);
export type LeadRole = typeof LeadRole.Type;

export const LeadRef = Schema.Struct({
  homeEnvironmentId: EnvironmentId,
  leadId: LeadId,
});
export type LeadRef = typeof LeadRef.Type;

export const LeadTarget = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
});
export type LeadTarget = typeof LeadTarget.Type;

export const LeadBindingState = Schema.Literals(["active", "retired"]);
export type LeadBindingState = typeof LeadBindingState.Type;

export const LeadBinding = Schema.Struct({
  lead: LeadRef,
  role: LeadRole,
  target: LeadTarget,
  generation: PositiveInt,
  state: LeadBindingState,
  boundAt: IsoDateTime,
  retiredAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type LeadBinding = typeof LeadBinding.Type;

export const SupervisedSubject = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("lead"),
    lead: LeadRef,
  }),
  Schema.Struct({
    kind: Schema.Literal("worker"),
    environmentId: EnvironmentId,
    projectId: ProjectId,
    threadId: ThreadId,
  }),
]);
export type SupervisedSubject = typeof SupervisedSubject.Type;

export const SupervisionOwnership = Schema.Literals(["adopted", "spawned"]);
export type SupervisionOwnership = typeof SupervisionOwnership.Type;

export const SupervisionEdge = Schema.Struct({
  child: SupervisedSubject,
  parent: Schema.NullOr(LeadRef),
  previousParent: Schema.optionalKey(Schema.NullOr(LeadRef)),
  revision: NonNegativeInt,
  ownership: SupervisionOwnership,
  changedAt: IsoDateTime,
});
export type SupervisionEdge = typeof SupervisionEdge.Type;

export const SupervisorWakeKind = Schema.Literals([
  "completion",
  "question",
  "blocked",
  "pr-terminal",
]);
export type SupervisorWakeKind = typeof SupervisorWakeKind.Type;

export const SupervisorWake = Schema.Struct({
  eventId: EventId,
  recipient: LeadRef,
  source: ScopedThreadRef,
  taskId: Schema.optionalKey(NodeId),
  runId: Schema.optionalKey(RunId),
  requestId: Schema.optionalKey(RuntimeRequestId),
  kind: SupervisorWakeKind,
  expectedGeneration: PositiveInt,
});
export type SupervisorWake = typeof SupervisorWake.Type;

export const SupervisorDeliveryState = Schema.Literals([
  "pending",
  "dispatched",
  "acknowledged",
  "blocked",
  "cancelled",
]);
export type SupervisorDeliveryState = typeof SupervisorDeliveryState.Type;

export const SupervisorDelivery = Schema.Struct({
  eventId: EventId,
  recipient: LeadRef,
  source: ScopedThreadRef,
  taskId: Schema.optionalKey(NodeId),
  runId: Schema.optionalKey(RunId),
  requestId: Schema.optionalKey(RuntimeRequestId),
  kind: SupervisorWakeKind,
  claimedGeneration: Schema.NullOr(PositiveInt),
  targetEnvironmentId: Schema.NullOr(EnvironmentId),
  targetThreadId: Schema.NullOr(ThreadId),
  state: SupervisorDeliveryState,
  attemptCount: NonNegativeInt,
  nextRetryAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
  receiptRef: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SupervisorDelivery = typeof SupervisorDelivery.Type;

export const LeadBindCommand = Schema.Struct({
  type: Schema.Literal("lead.bind"),
  commandId: CommandId,
  lead: LeadRef,
  role: LeadRole,
  expectedGeneration: Schema.NullOr(NonNegativeInt),
  expectedThread: Schema.NullOr(ScopedThreadRef),
  target: LeadTarget,
});
export type LeadBindCommand = typeof LeadBindCommand.Type;

export const SupervisionReparentCommand = Schema.Struct({
  type: Schema.Literal("supervision.reparent"),
  commandId: CommandId,
  child: SupervisedSubject,
  expectedParent: Schema.NullOr(LeadRef),
  expectedRevision: NonNegativeInt,
  parent: Schema.NullOr(LeadRef),
  ownership: Schema.optionalKey(SupervisionOwnership),
});
export type SupervisionReparentCommand = typeof SupervisionReparentCommand.Type;

export const LeadRetireCommand = Schema.Struct({
  type: Schema.Literal("lead.retire"),
  commandId: CommandId,
  lead: LeadRef,
  expectedGeneration: PositiveInt,
});
export type LeadRetireCommand = typeof LeadRetireCommand.Type;

export const SupervisionCommand = Schema.Union([
  LeadBindCommand,
  SupervisionReparentCommand,
  LeadRetireCommand,
]);
export type SupervisionCommand = typeof SupervisionCommand.Type;

export const SupervisionCommandResult = Schema.Struct({
  commandId: CommandId,
  replayed: Schema.Boolean,
  binding: Schema.optionalKey(LeadBinding),
  previousBinding: Schema.optionalKey(Schema.NullOr(LeadBinding)),
  edge: Schema.optionalKey(SupervisionEdge),
  previousEdge: Schema.optionalKey(Schema.NullOr(SupervisionEdge)),
  detachedChildren: Schema.optionalKey(Schema.Array(SupervisionEdge)),
});
export type SupervisionCommandResult = typeof SupervisionCommandResult.Type;

export const LeadSupervisionSnapshot = Schema.Struct({
  bindings: Schema.Array(LeadBinding),
  edges: Schema.Array(SupervisionEdge),
  deliveries: Schema.Array(SupervisorDelivery),
});
export type LeadSupervisionSnapshot = typeof LeadSupervisionSnapshot.Type;

export const LeadSupervisionErrorReason = Schema.Literals([
  "stale_binding",
  "stale_edge",
  "cycle",
  "invalid_role",
  "target_unavailable",
  "capability_denied",
  "request_conflict",
  "persistence_error",
]);
export type LeadSupervisionErrorReason = typeof LeadSupervisionErrorReason.Type;

export class LeadSupervisionError extends Schema.TaggedError<LeadSupervisionError>()(
  "LeadSupervisionError",
  {
    reason: LeadSupervisionErrorReason,
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export const leadRefKey = (lead: LeadRef): string =>
  `lead:${encodeURIComponent(lead.homeEnvironmentId)}:${encodeURIComponent(lead.leadId)}`;

export const supervisedSubjectKey = (subject: SupervisedSubject): string =>
  subject.kind === "lead"
    ? leadRefKey(subject.lead)
    : `worker:${encodeURIComponent(subject.environmentId)}:${encodeURIComponent(subject.projectId)}:${encodeURIComponent(subject.threadId)}`;

export const sameLeadRef = (left: LeadRef | null, right: LeadRef | null): boolean =>
  left === null || right === null
    ? left === right
    : left.homeEnvironmentId === right.homeEnvironmentId && left.leadId === right.leadId;

export const sameScopedThreadRef = (
  left: ScopedThreadRef | null,
  right: ScopedThreadRef | null,
): boolean =>
  left === null || right === null
    ? left === right
    : left.environmentId === right.environmentId && left.threadId === right.threadId;

/**
 * Derives an immutable wake EventId from the originating event identity only,
 * excluding destination thread and binding generation so rotation never splits deduplication.
 */
export const deriveSupervisorWakeEventId = (input: {
  readonly recipient: LeadRef;
  readonly source: ScopedThreadRef;
  readonly taskId?: NodeId | undefined;
  readonly runId?: RunId | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly kind: SupervisorWakeKind;
  readonly occurrence?: string | undefined;
}): EventId =>
  EventId.make(
    `wake:${canonicalJsonDigest({
      recipient: input.recipient,
      source: input.source,
      taskId: input.taskId ?? null,
      runId: input.runId ?? null,
      requestId: input.requestId ?? null,
      kind: input.kind,
      occurrence: input.occurrence ?? null,
    })}`,
  );
