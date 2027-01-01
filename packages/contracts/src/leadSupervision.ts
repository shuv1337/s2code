import { AuthMcpClientAccess } from "./auth.ts";
import * as Schema from "effect/Schema";

import {
  CommandId,
  EnvironmentId,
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
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const LeadId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-zA-Z0-9._:-]+$/),
).pipe(Schema.brand("LeadId"));
export type LeadId = typeof LeadId.Type;
export const SYSTEM_ORCHESTRATOR_LEAD_ID = LeadId.make("system:orchestrator");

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
  revalidationPending: Schema.optionalKey(Schema.Boolean),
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

export const SupervisorWakeKind = Schema.Literals([
  "completion",
  "question",
  "blocked",
  "pr-terminal",
]);
export type SupervisorWakeKind = typeof SupervisorWakeKind.Type;

export const SupervisorDeliveryAdmissionOrigin = Schema.Literals(["local", "inbound"]);
export type SupervisorDeliveryAdmissionOrigin = typeof SupervisorDeliveryAdmissionOrigin.Type;

export const SupervisorDeliveryState = Schema.Literals([
  "pending",
  "dispatched",
  "superseding",
  "cancelling",
  "acknowledged",
  "blocked",
  "cancelled",
  "unresolved",
]);
export type SupervisorDeliveryState = typeof SupervisorDeliveryState.Type;

export const LeadSupervisionDeliveryStateCount = Schema.Struct({
  state: SupervisorDeliveryState,
  count: NonNegativeInt,
});
export type LeadSupervisionDeliveryStateCount = typeof LeadSupervisionDeliveryStateCount.Type;

export const LeadSupervisionStatus = Schema.Struct({
  environmentId: EnvironmentId,
  bindings: Schema.Array(LeadBinding),
  edges: Schema.Array(SupervisionEdge),
  deliveryCounts: Schema.Struct({
    total: NonNegativeInt,
    byState: Schema.Array(LeadSupervisionDeliveryStateCount),
  }),
});
export type LeadSupervisionStatus = typeof LeadSupervisionStatus.Type;

export const LeadWakeCancelReason = Schema.Literals(["transfer", "final"]);
export type LeadWakeCancelReason = typeof LeadWakeCancelReason.Type;

export const SupervisorWakePayload = Schema.Struct({
  eventKey: TrimmedNonEmptyString,
  recipient: LeadRef,
  source: ScopedThreadRef,
  kind: SupervisorWakeKind,
  taskId: Schema.optionalKey(NodeId),
  runId: Schema.optionalKey(RunId),
  requestId: Schema.optionalKey(RuntimeRequestId),
  terminalOccurrence: Schema.optionalKey(TrimmedNonEmptyString),
  summary: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
});
export type SupervisorWakePayload = typeof SupervisorWakePayload.Type;

export const SupervisorDeliveryRecord = Schema.Struct({
  eventKey: TrimmedNonEmptyString,
  admissionOrigin: Schema.optionalKey(SupervisorDeliveryAdmissionOrigin),
  recipient: LeadRef,
  source: ScopedThreadRef,
  eventKind: SupervisorWakeKind,
  payloadFingerprint: TrimmedNonEmptyString,
  payload: SupervisorWakePayload,
  state: SupervisorDeliveryState,
  claimedGeneration: Schema.NullOr(PositiveInt),
  claimedTargetEnvironmentId: Schema.NullOr(EnvironmentId),
  claimedTargetProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  claimedTargetThreadId: Schema.NullOr(ThreadId),
  claimedPeerLinkId: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
  deliveryReceiptId: Schema.NullOr(TrimmedNonEmptyString),
  attemptCount: NonNegativeInt,
  nextRetryAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type SupervisorDeliveryRecord = typeof SupervisorDeliveryRecord.Type;

export const LeadTargetInspectInput = Schema.Struct({
  threadId: ThreadId,
});
export type LeadTargetInspectInput = typeof LeadTargetInspectInput.Type;

export const LeadTargetInspectResult = Schema.Struct({
  linkAccess: AuthMcpClientAccess,
  exists: Schema.Boolean,
  active: Schema.Boolean,
  projectId: Schema.NullOr(ProjectId),
  runtimeMode: Schema.NullOr(RuntimeMode),
  interactionMode: Schema.NullOr(ProviderInteractionMode),
});
export type LeadTargetInspectResult = typeof LeadTargetInspectResult.Type;

export const LeadWakeDeliverInput = Schema.Struct({
  wake: SupervisorWakePayload,
  target: LeadTarget,
  generation: PositiveInt,
  requiredRuntimeMode: RuntimeMode,
  requiredInteractionMode: ProviderInteractionMode,
});
export type LeadWakeDeliverInput = typeof LeadWakeDeliverInput.Type;

export const LeadWakeDeliverStatus = Schema.Literals([
  "queued",
  "observed",
  "cancelled",
  "blocked",
  "superseded",
]);
export type LeadWakeDeliverStatus = typeof LeadWakeDeliverStatus.Type;

export const LeadWakeDeliverResult = Schema.Struct({
  status: LeadWakeDeliverStatus,
  deliveryReceiptId: Schema.NullOr(TrimmedNonEmptyString),
  claimedGeneration: Schema.NullOr(PositiveInt),
  detail: Schema.optionalKey(TrimmedNonEmptyString),
});
export type LeadWakeDeliverResult = typeof LeadWakeDeliverResult.Type;

export const LeadWakeCancelInput = Schema.Struct({
  eventKey: TrimmedNonEmptyString,
  expectedGeneration: PositiveInt,
  target: LeadTarget,
  reason: LeadWakeCancelReason,
});
export type LeadWakeCancelInput = typeof LeadWakeCancelInput.Type;

export const LeadWakeCancelStatus = Schema.Literals([
  "cancelled",
  "not_found",
  "observed",
  "retained",
  "superseded",
]);
export type LeadWakeCancelStatus = typeof LeadWakeCancelStatus.Type;

export const LeadWakeCancelResult = Schema.Struct({
  status: LeadWakeCancelStatus,
  claimedGeneration: Schema.NullOr(PositiveInt),
  fenced: Schema.optionalKey(Schema.Boolean),
  detail: Schema.optionalKey(TrimmedNonEmptyString),
});
export type LeadWakeCancelResult = typeof LeadWakeCancelResult.Type;

/**
 * Immutable deduplication identity for a supervisor wake.
 * Deliberately excludes destination threadId and binding generation so retries
 * and lead rotations deduplicate against the single originating logical event.
 */
export const supervisorWakeEventKey = (input: {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly sourceThreadId: ThreadId;
  readonly eventKind: SupervisorWakeKind;
  readonly subjectId: string;
  readonly terminalOccurrence: string;
}): typeof TrimmedNonEmptyString.Type =>
  TrimmedNonEmptyString.make(
    JSON.stringify([
      "supervisor-wake",
      input.sourceEnvironmentId,
      input.sourceThreadId,
      input.eventKind,
      input.subjectId,
      input.terminalOccurrence,
    ]),
  );

/** Namespaces inbound peer delivery rows by authenticated peer session so peers cannot collide. */
export const inboundSupervisorWakeRowKey = (
  peerSessionId: string,
  eventKey: string,
): typeof TrimmedNonEmptyString.Type =>
  TrimmedNonEmptyString.make(JSON.stringify(["inbound", peerSessionId, eventKey]));

/**
 * Verifies byte-exact canonical `supervisorWakeEventKey` formatting and consistency
 * against the wake's source, kind, subject identifier, and terminal occurrence.
 */
export const validateCanonicalSupervisorWakeEventKey = (wake: SupervisorWakePayload): boolean => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(wake.eventKey);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length !== 6) return false;
  const [tag, sourceEnv, sourceThread, eventKind, subjectId, terminalOccurrence] = parsed;
  if (
    tag !== "supervisor-wake" ||
    sourceEnv !== wake.source.environmentId ||
    sourceThread !== wake.source.threadId ||
    eventKind !== wake.kind ||
    typeof subjectId !== "string" ||
    subjectId.length === 0 ||
    subjectId.trim() !== subjectId ||
    typeof terminalOccurrence !== "string" ||
    terminalOccurrence.length === 0 ||
    terminalOccurrence.trim() !== terminalOccurrence
  ) {
    return false;
  }
  if (wake.terminalOccurrence !== undefined && terminalOccurrence !== wake.terminalOccurrence) {
    return false;
  }
  if (wake.kind === "completion") {
    const expectedSubject = wake.taskId ?? wake.runId;
    if (expectedSubject === undefined || subjectId !== expectedSubject) return false;
  } else if (wake.kind === "question" || wake.kind === "blocked") {
    if (
      terminalOccurrence !== "pending" ||
      wake.requestId === undefined ||
      subjectId !== wake.requestId
    )
      return false;
  }
  const canonical = supervisorWakeEventKey({
    sourceEnvironmentId: wake.source.environmentId,
    sourceThreadId: wake.source.threadId,
    eventKind: wake.kind,
    subjectId,
    terminalOccurrence,
  });
  return wake.eventKey === canonical;
};

/**
 * Semantic payload digest excluding wall-clock createdAt so live events and
 * startup catch-up produce the same fingerprint for the same logical wake.
 */
export const canonicalWakePayloadFingerprint = (
  wake: Omit<SupervisorWakePayload, "createdAt">,
): typeof TrimmedNonEmptyString.Type =>
  TrimmedNonEmptyString.make(
    canonicalJsonDigest({
      eventKey: wake.eventKey,
      recipient: wake.recipient,
      source: wake.source,
      kind: wake.kind,
      ...(wake.taskId === undefined ? {} : { taskId: wake.taskId }),
      ...(wake.runId === undefined ? {} : { runId: wake.runId }),
      ...(wake.requestId === undefined ? {} : { requestId: wake.requestId }),
      ...(wake.terminalOccurrence === undefined
        ? {}
        : { terminalOccurrence: wake.terminalOccurrence }),
      summary: wake.summary,
      text: wake.text,
    }),
  );

/**
 * Canonical task-completion wake builder shared by Orchestrator (synchronous pre-disposal
 * durable admission) and SupervisorDelivery (live handling & startup catch-up) so both
 * produce byte-for-byte identical event keys and payload fingerprints.
 */
export const buildTaskCompletionSupervisorWake = (input: {
  readonly recipient: LeadRef;
  readonly source: ScopedThreadRef;
  readonly taskId: NodeId;
  readonly runId: RunId | null;
  readonly status: "completed" | "failed" | "cancelled" | "interrupted";
  readonly label?: string | undefined;
  readonly result?: string | null | undefined;
}): Omit<SupervisorWakePayload, "createdAt"> => {
  const summary = TrimmedNonEmptyString.make(
    `Supervised task${input.label === undefined ? "" : ` "${input.label}"`} ${input.status}`,
  );
  const resultBody = input.result?.trim();
  const text = TrimmedNonEmptyString.make(
    `Supervised task ${input.taskId} on thread ${input.source.threadId} finished with status ${input.status}.${resultBody ? `\n\n${resultBody}` : ""}`,
  );
  return {
    eventKey: supervisorWakeEventKey({
      sourceEnvironmentId: input.source.environmentId,
      sourceThreadId: input.source.threadId,
      eventKind: "completion",
      subjectId: input.taskId,
      terminalOccurrence: "settled",
    }),
    recipient: input.recipient,
    source: input.source,
    kind: "completion",
    taskId: input.taskId,
    ...(input.runId === null ? {} : { runId: input.runId }),
    terminalOccurrence: TrimmedNonEmptyString.make("settled"),
    summary,
    text,
  };
};
