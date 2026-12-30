import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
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

export const RemoteManagedThreadMarker = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  supervisorEnvironmentId: EnvironmentId,
  supervisorLeadId: LeadId,
  managed: Schema.Boolean,
});
export type RemoteManagedThreadMarker = typeof RemoteManagedThreadMarker.Type;

export const leadRefKey = (lead: LeadRef): string =>
  JSON.stringify(["lead", lead.homeEnvironmentId, lead.leadId]);

export const supervisedSubjectKey = (subject: SupervisedSubject): string =>
  subject.kind === "lead"
    ? leadRefKey(subject.lead)
    : JSON.stringify(["worker", subject.environmentId, subject.threadId]);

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
