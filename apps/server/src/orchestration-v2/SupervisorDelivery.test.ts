import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import {
  LeadId,
  LeadSupervisionError,
  type LeadRef,
  type LeadTarget,
  type LeadTargetInspectResult,
  type LeadWakeCancelReason,
  type LeadWakeCancelResult,
  type LeadWakeDeliverResult,
  type SupervisedSubject,
  type SupervisorWakePayload,
  canonicalWakePayloadFingerprint,
  inboundSupervisorWakeRowKey,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SupervisorDelivery from "./SupervisorDelivery.ts";

const HOME_ENV = EnvironmentId.make("env:home-delivery");
const REMOTE_ENV = EnvironmentId.make("env:remote-delivery");
const PROJECT_A = ProjectId.make("project:alpha");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");

const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
          backgroundTasksEndWithProcess: true,
        }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
    ),
} as ProviderAdapter.ProviderAdapter["Service"];

const makeTestLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(HOME_ENV),
  });
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerHarness = ProviderReplayHarness.layerWithRegistry(
    { name: "supervisor-delivery" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerBase = Layer.mergeAll(layerDatabase, layerIdentity, layerProjection, layerHarness);
  const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
  const layerDelivery = SupervisorDelivery.layer.pipe(Layer.provideMerge(layerLead));
  return DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerDelivery));
};

const createThread = (threadId: ThreadId, parentThreadId?: ThreadId) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* engine.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create:${threadId}`),
      threadId,
      projectId: PROJECT_A,
      title: `Thread ${threadId}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    if (parentThreadId !== undefined) {
      const now = yield* DateTime.now;
      const created = yield* projections.getThread(threadId);
      yield* eventSink.write({
        events: [
          {
            id: `ev:lineage:${threadId}` as never,
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...created,
              lineage: {
                ...created.lineage,
                rootThreadId: parentThreadId,
                parentThreadId,
                relationshipToParent: "subagent",
              },
              updatedAt: now,
            },
          },
        ],
      });
    }
  });

const seedActiveRun = (threadId: ThreadId, runId: RunId, messageId: MessageId) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`cmd:msg:${runId}`),
      threadId,
      messageId,
      text: "Initial active turn",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  });

const leadRef = (id: string, env: EnvironmentId = HOME_ENV): LeadRef => ({
  homeEnvironmentId: env,
  leadId: LeadId.make(id),
});

const workerSubject = (
  threadId: ThreadId,
  environmentId: EnvironmentId = HOME_ENV,
): SupervisedSubject => ({
  kind: "worker",
  environmentId,
  projectId: PROJECT_A,
  threadId,
});

const edge = (c: string, t: ThreadId, p: LeadRef | null, ep: LeadRef | null = null, r = 0) => ({
  type: "supervision.reparent" as const,
  commandId: CommandId.make(c),
  child: workerSubject(t),
  expectedParent: ep,
  expectedRevision: NonNegativeInt.make(r),
  parent: p,
});

describe("SupervisorDelivery", () => {
  it.effect(
    "deduplicates wakes across steered/restarted runs, rejects payload conflicts, and fences rotation from gen 1 to gen 2",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const leadG1 = ThreadId.make("thread:lead-g1");
          const leadG2 = ThreadId.make("thread:lead-g2");
          const worker = ThreadId.make("thread:worker-rot");
          yield* createThread(leadG1);
          yield* createThread(leadG2);
          yield* createThread(worker);

          // Keep leadG1 busy with an active run so the wake queues unconsumed on gen 1.
          yield* seedActiveRun(
            leadG1,
            RunId.make("run:lead-g1-busy"),
            MessageId.make("msg:g1-busy"),
          );

          const lead = leadRef("lead:rot");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:bind-g1"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG1 },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:adopt-worker"),
            child: workerSubject(worker),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          yield* delivery.start();

          // Enqueue wake using immutable eventKey (excludes destination thread & generation).
          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:steered-1",
            terminalOccurrence: "settled",
          });
          const wakeInput = {
            eventKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion" as const,
            taskId: NodeId.make("task:steered-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Worker task finished"),
            text: TrimmedNonEmptyString.make("Task task:steered-1 completed."),
          };
          const first = yield* delivery.enqueueWake(wakeInput);
          expect(first.replayed).toBe(false);

          // Identical retry (steered/restarted continuation) replays without duplicate admission.
          const retry = yield* delivery.enqueueWake(wakeInput);
          expect(retry.replayed).toBe(true);
          expect(retry.record.eventKey).toBe(eventKey);

          // Mismatched payload bytes under the same eventKey fail with request_conflict.
          const conflict = yield* Effect.flip(
            delivery.enqueueWake({
              ...wakeInput,
              text: TrimmedNonEmptyString.make("Different payload bytes"),
            }),
          );
          expect(conflict.reason).toBe("request_conflict");

          // Drain delivers wake to leadG1 as a queued run (because leadG1 is busy).
          yield* delivery.drain();
          const afterG1Drain = yield* delivery.getDelivery(eventKey);
          expect(afterG1Drain?.state).toBe("dispatched");
          expect(afterG1Drain?.claimedGeneration).toBe(1);
          expect(afterG1Drain?.claimedTargetThreadId).toBe(leadG1);

          const g1QueuedBefore = (yield* projections.getThreadRecords(leadG1, [
            "runs",
          ])).runs.filter((run) => run.userMessageId === afterG1Drain?.deliveryReceiptId);
          expect(g1QueuedBefore).toHaveLength(1);
          expect(g1QueuedBefore[0]?.status).toBe("queued");

          // Rotate lead from leadG1 (gen 1) -> leadG2 (gen 2).
          // Unified rotation lock atomically cancels the unconsumed queued run on gen 1 and resets row to pending.
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:rotate-g2"),
            lead,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: leadG1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG2 },
          });

          // Drain now delivers the wake to leadG2 (gen 2), while leadG1's queued run is cancelled.
          yield* delivery.drain();
          const afterG2Drain = yield* delivery.getDelivery(eventKey);
          expect(afterG2Drain?.claimedGeneration).toBe(2);
          expect(afterG2Drain?.claimedTargetThreadId).toBe(leadG2);
          expect(["dispatched", "acknowledged"]).toContain(afterG2Drain?.state);

          const g1RunAfter = (yield* projections.getThreadRecords(leadG1, ["runs"])).runs.find(
            (run) => run.id === g1QueuedBefore[0]!.id,
          );
          expect(g1RunAfter?.status).toBe("cancelled");

          const g2Runs = (yield* projections.getThreadRecords(leadG2, ["runs"])).runs;
          expect(g2Runs).toHaveLength(1);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "reconciles superseded and incomplete dispatched claims on startup drain and retains dispatched on unknown observation",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const leadG1 = ThreadId.make("thread:crash-g1");
          const leadG2 = ThreadId.make("thread:crash-g2");
          const worker = ThreadId.make("thread:crash-worker");
          yield* createThread(leadG1);
          yield* createThread(leadG2);
          yield* createThread(worker);
          yield* seedActiveRun(
            leadG1,
            RunId.make("run:crash-busy"),
            MessageId.make("msg:crash-busy"),
          );

          const lead = leadRef("lead:crash");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:crash-bind-g1"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG1 },
          });

          // Enqueue and dispatch wake #1 to leadG1 BEFORE starting rotation hook (simulates crash right after rotation commit!).
          const keySuperseded = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:superseded",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: keySuperseded,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            summary: TrimmedNonEmptyString.make("Superseded wake"),
            text: TrimmedNonEmptyString.make("Superseded wake body"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(keySuperseded))?.claimedGeneration).toBe(1);

          // Rotate without rotation hook active -> simulates crash immediately after rotation SQL commit!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:crash-rotate-g2"),
            lead,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: leadG1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG2 },
          });

          // Insert an incomplete `dispatched` row (no target/receipt recorded before crash).
          const keyIncomplete = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "blocked",
            subjectId: "req:incomplete",
            terminalOccurrence: "pending",
          });
          const incompletePayload = {
            eventKey: keyIncomplete,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "blocked" as const,
            summary: TrimmedNonEmptyString.make("Incomplete claim"),
            text: TrimmedNonEmptyString.make("Incomplete claim body"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          yield* sql`
            INSERT INTO shuv_supervisor_deliveries (
              event_key, recipient_home_environment_id, recipient_lead_id,
              source_environment_id, source_thread_id, event_kind,
              payload_fingerprint, payload_json, state,
              claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
              delivery_receipt_id, attempt_count, next_retry_at, last_error,
              created_at, updated_at
            ) VALUES (
              ${keyIncomplete}, ${HOME_ENV}, ${lead.leadId},
              ${HOME_ENV}, ${worker}, 'blocked',
              ${canonicalWakePayloadFingerprint(incompletePayload)}, ${JSON.stringify(incompletePayload)}, 'dispatched',
              1, NULL, NULL,
              NULL, 1, NULL, NULL,
              '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
            )
          `;

          // Insert a remote-target `dispatched` row whose observation/cancellation status is unknown.
          const keyUnknownRemote = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:unknown-remote",
            terminalOccurrence: "settled",
          });
          const remotePayload = {
            eventKey: keyUnknownRemote,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion" as const,
            summary: TrimmedNonEmptyString.make("Unknown remote"),
            text: TrimmedNonEmptyString.make("Unknown remote body"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          yield* sql`
            INSERT INTO shuv_supervisor_deliveries (
              event_key, recipient_home_environment_id, recipient_lead_id,
              source_environment_id, source_thread_id, event_kind,
              payload_fingerprint, payload_json, state,
              claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
              delivery_receipt_id, attempt_count, next_retry_at, last_error,
              created_at, updated_at
            ) VALUES (
              ${keyUnknownRemote}, ${HOME_ENV}, ${lead.leadId},
              ${HOME_ENV}, ${worker}, 'completion',
              ${canonicalWakePayloadFingerprint(remotePayload)}, ${JSON.stringify(remotePayload)}, 'dispatched',
              1, ${REMOTE_ENV}, 'thread:remote-old',
              'remote:receipt-1', 1, NULL, NULL,
              '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
            )
          `;

          // Startup drain reconciles superseded + incomplete claims onto leadG2,
          // while RETAINING `dispatched` on the unknown remote observation (zero duplicates!).
          yield* delivery.drain();

          const supersededAfter = yield* delivery.getDelivery(keySuperseded);
          expect(supersededAfter?.claimedGeneration).toBe(2);
          expect(supersededAfter?.claimedTargetThreadId).toBe(leadG2);

          const incompleteAfter = yield* delivery.getDelivery(keyIncomplete);
          expect(incompleteAfter?.claimedGeneration).toBe(2);
          expect(incompleteAfter?.claimedTargetThreadId).toBe(leadG2);

          const unknownAfter = yield* delivery.getDelivery(keyUnknownRemote);
          expect(unknownAfter?.state).toBe("dispatched");
          expect(unknownAfter?.claimedGeneration).toBe(1);
          expect(unknownAfter?.claimedTargetEnvironmentId).toBe(REMOTE_ENV);

          const g2Runs = (yield* projections.getThreadRecords(leadG2, ["runs"])).runs;
          expect(g2Runs).toHaveLength(2);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "preserves #776 questionHeld semantics when target lead has a pending message-backed question",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const leadThread = ThreadId.make("thread:qhold-lead");
          const workerThread = ThreadId.make("thread:qhold-worker");
          yield* createThread(leadThread);
          yield* createThread(workerThread);

          const lead = leadRef("lead:qhold");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:qhold-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadThread },
          });

          // Seed a pending message-backed user_input question on the idle lead thread.
          const now = yield* DateTime.now;
          const questionId = RuntimeRequestId.make("req:lead-pending-question");
          yield* eventSink.write({
            events: [
              {
                id: "event:qhold-req" as never,
                type: "runtime-request.updated",
                threadId: leadThread,
                nodeId: NodeId.make("node:qhold-1"),
                occurredAt: now,
                payload: {
                  id: questionId,
                  nodeId: NodeId.make("node:qhold-1"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });

          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerThread,
            eventKind: "completion",
            subjectId: "task:qhold-1",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            kind: "completion",
            summary: TrimmedNonEmptyString.make("Worker done while lead has question"),
            text: TrimmedNonEmptyString.make("Worker completed while lead awaits user answer."),
          });
          yield* delivery.drain();

          // Wake MUST queue with explicitQueue: true, queueHeld: true, questionHeld: true
          // and MUST NOT steer through, dismiss, or answer the pending question!
          const leadRec = yield* projections.getThreadRecords(leadThread, [
            "runs",
            "runtimeRequests",
          ]);
          const pendingReq = leadRec.runtimeRequests.find((r) => r.id === questionId);
          expect(pendingReq?.status).toBe("pending");
          expect(leadRec.runs).toHaveLength(1);
          expect(leadRec.runs[0]?.status).toBe("queued");
          expect(leadRec.runs[0]?.explicitQueue).toBe(true);
          expect(leadRec.runs[0]?.queueHeld).toBe(true);
          expect(leadRec.runs[0]?.questionHeld).toBe(true);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "suppresses duplicate physical-parent wakes for supervised questions while keeping unsupervised questions unchanged, and catches up request.runId on startup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const eventSink = yield* EventSink.EventSinkV2;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const questionReactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const physicalParent = ThreadId.make("thread:phys-parent");
          const logicalLeadThread = ThreadId.make("thread:logical-lead");
          const supervisedChild = ThreadId.make("thread:sup-child");
          const unsupervisedChild = ThreadId.make("thread:unsup-child");
          yield* createThread(physicalParent);
          yield* createThread(logicalLeadThread);
          yield* createThread(supervisedChild, physicalParent);
          yield* createThread(unsupervisedChild, physicalParent);

          const lead = leadRef("lead:q-router");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:q-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: logicalLeadThread },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:q-adopt"),
            child: workerSubject(supervisedChild),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          const now = yield* DateTime.now;
          const supTaskId = NodeId.make("task:sup-q");
          const unsupTaskId = NodeId.make("task:unsup-q");
          const supRunId = RunId.make("run:sup-child-asking");
          const supNodeId = NodeId.make("node:sup-child-asking");
          const unsupRunId = RunId.make("run:unsup-child-asking");
          const unsupNodeId = NodeId.make("node:unsup-child-asking");
          const supReqId = RuntimeRequestId.make("req:sup-q-1");
          const unsupReqId = RuntimeRequestId.make("req:unsup-q-1");

          // Seed subagents on physicalParent and runs/nodes/pending user_input requests on both children.
          yield* eventSink.write({
            events: [
              {
                id: "ev:sub-sup" as never,
                type: "subagent.updated",
                threadId: physicalParent,
                nodeId: supTaskId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: supTaskId,
                  threadId: physicalParent,
                  runId: null,
                  parentNodeId: NodeId.make("node:parent-root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  childThreadId: supervisedChild,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  model: modelSelection.model,
                  title: "Supervised child task",
                  prompt: "Do supervised work",
                  status: "running",
                  result: null,
                  completionWake: "always",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: "ev:sub-unsup" as never,
                type: "subagent.updated",
                threadId: physicalParent,
                nodeId: unsupTaskId,
                driver,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: unsupTaskId,
                  threadId: physicalParent,
                  runId: null,
                  parentNodeId: NodeId.make("node:parent-root"),
                  origin: "app_owned",
                  createdBy: "agent",
                  childThreadId: unsupervisedChild,
                  providerThreadId: null,
                  nativeTaskRef: null,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  model: modelSelection.model,
                  title: "Unsupervised child task",
                  prompt: "Do unsupervised work",
                  status: "running",
                  result: null,
                  completionWake: "always",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                },
              },
              {
                id: "ev:run-sup" as never,
                type: "run.updated",
                threadId: supervisedChild,
                runId: supRunId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: supRunId,
                  threadId: supervisedChild,
                  ordinal: 1,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: ProviderThreadId.make("pt:sup"),
                  userMessageId: MessageId.make("msg:sup-u1"),
                  rootNodeId: supNodeId,
                  activeAttemptId: null,
                  status: "running",
                  delegatedTaskId: supTaskId,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: "ev:node-sup" as never,
                type: "node.updated",
                threadId: supervisedChild,
                runId: supRunId,
                nodeId: supNodeId,
                occurredAt: now,
                payload: {
                  id: supNodeId,
                  threadId: supervisedChild,
                  runId: supRunId,
                  parentNodeId: null,
                  rootNodeId: supNodeId,
                  kind: "root_turn",
                  status: "running",
                  countsForRun: true,
                  providerThreadId: ProviderThreadId.make("pt:sup"),
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: "ev:req-sup" as never,
                type: "runtime-request.updated",
                threadId: supervisedChild,
                runId: supRunId,
                nodeId: supNodeId,
                occurredAt: now,
                payload: {
                  id: supReqId,
                  nodeId: supNodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:sup"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                id: "ev:run-unsup" as never,
                type: "run.updated",
                threadId: unsupervisedChild,
                runId: unsupRunId,
                providerInstanceId: modelSelection.instanceId,
                occurredAt: now,
                payload: {
                  id: unsupRunId,
                  threadId: unsupervisedChild,
                  ordinal: 1,
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: ProviderThreadId.make("pt:unsup"),
                  userMessageId: MessageId.make("msg:unsup-u1"),
                  rootNodeId: unsupNodeId,
                  activeAttemptId: null,
                  status: "running",
                  delegatedTaskId: unsupTaskId,
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: "ev:req-unsup" as never,
                type: "runtime-request.updated",
                threadId: unsupervisedChild,
                runId: unsupRunId,
                nodeId: unsupNodeId,
                occurredAt: now,
                payload: {
                  id: unsupReqId,
                  nodeId: unsupNodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:unsup"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });

          // DelegatedTaskQuestionReactor MUST suppress physical-parent wake for supervisedChild,
          // and MUST still wake physicalParent for unsupervisedChild!
          yield* questionReactor.handle({
            id: "ev:live-sup" as never,
            type: "runtime-request.updated",
            threadId: supervisedChild,
            runId: supRunId,
            nodeId: supNodeId,
            occurredAt: now,
            payload: {
              id: supReqId,
              nodeId: supNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:sup"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* questionReactor.handle({
            id: "ev:live-unsup" as never,
            type: "runtime-request.updated",
            threadId: unsupervisedChild,
            runId: unsupRunId,
            nodeId: unsupNodeId,
            occurredAt: now,
            payload: {
              id: unsupReqId,
              nodeId: unsupNodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:unsup"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          });

          const physicalMessages = (yield* projections.getThreadRecords(physicalParent, [
            "messages",
          ])).messages;
          expect(physicalMessages.some((m) => m.text.includes(unsupReqId))).toBe(true);
          expect(physicalMessages.some((m) => m.text.includes(supReqId))).toBe(false);

          // Startup catch-up in SupervisorDelivery catches the pending question WITH request.runId parity
          // and delivers it to logicalLeadThread!
          yield* delivery.start();
          const qKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: supervisedChild,
            eventKind: "question",
            subjectId: supReqId,
            terminalOccurrence: "pending",
          });
          const caughtUp = yield* delivery.getDelivery(qKey);
          expect(caughtUp).not.toBeNull();
          expect(caughtUp?.payload.runId).toBe(supRunId);
          expect(caughtUp?.payload.taskId).toBe(supTaskId);
          expect(caughtUp?.payload.text).toContain(HOME_ENV);
          expect(caughtUp?.claimedTargetThreadId).toBe(logicalLeadThread);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "suppresses physical-parent delegated completion wakes for supervised tasks while routing completion to logical lead and leaving unsupervised tasks unchanged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const physicalParent = ThreadId.make("thread:comp-phys-parent");
          const logicalLeadThread = ThreadId.make("thread:comp-logical-lead");
          const supervisedChild = ThreadId.make("thread:comp-sup-child");
          const unsupervisedChild = ThreadId.make("thread:comp-unsup-child");
          yield* createThread(physicalParent);
          yield* createThread(logicalLeadThread);
          yield* createThread(supervisedChild);
          yield* createThread(unsupervisedChild);

          const lead = leadRef("lead:comp-router");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:comp-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: logicalLeadThread },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:comp-adopt"),
            child: workerSubject(supervisedChild),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          // Start a run on physicalParent so it can own remote delegated tasks.
          yield* seedActiveRun(
            physicalParent,
            RunId.make("run:comp-parent-1"),
            MessageId.make("msg:comp-parent-1"),
          );
          const parentRec = yield* projections.getThreadRecords(physicalParent, ["runs"]);
          const parentRun = parentRec.runs[0]!;
          const parentRootNode = parentRun.rootNodeId!;

          yield* delivery.start();

          // Record two remote-style tasks on physicalParent: one for supervisedChild, one for unsupervisedChild.
          const supReq = yield* engine.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("cmd:comp-req-sup"),
            parentThreadId: physicalParent,
            parentRunId: parentRun.id,
            parentNodeId: parentRootNode,
            task: "Supervised child work",
            driver,
            modelSelection,
            remoteChild: {
              environmentId: HOME_ENV,
              threadId: supervisedChild,
              label: "Local",
            },
            completionWake: "always",
          });
          const supTaskId = (
            supReq.storedEvents.find((s) => s.event.type === "subagent.updated")!.event.payload as {
              readonly id: NodeId;
            }
          ).id;

          const unsupReq = yield* engine.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("cmd:comp-req-unsup"),
            parentThreadId: physicalParent,
            parentRunId: parentRun.id,
            parentNodeId: parentRootNode,
            task: "Unsupervised child work",
            driver,
            modelSelection,
            remoteChild: {
              environmentId: HOME_ENV,
              threadId: unsupervisedChild,
              label: "Local",
            },
            completionWake: "always",
          });
          const unsupTaskId = (
            unsupReq.storedEvents.find((s) => s.event.type === "subagent.updated")!.event
              .payload as { readonly id: NodeId }
          ).id;

          // Complete BOTH tasks.
          const completedSup = yield* engine.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("cmd:comp-done-sup"),
            parentThreadId: physicalParent,
            taskId: supTaskId,
            status: "completed",
            result: "Supervised result OK",
          });
          yield* engine.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("cmd:comp-done-unsup"),
            parentThreadId: physicalParent,
            taskId: unsupTaskId,
            status: "completed",
            result: "Unsupervised result OK",
          });

          // Orchestrator MUST suppress physical-parent completion delivery for supervisedChild ("disposed")
          // while preserving normal "claimed" physical-parent delivery for unsupervisedChild!
          const afterSubagents = (yield* projections.getThreadRecords(physicalParent, [
            "subagents",
          ])).subagents;
          const supAfter = afterSubagents.find((s) => s.id === supTaskId);
          const unsupAfter = afterSubagents.find((s) => s.id === unsupTaskId);
          expect(supAfter?.completionDelivery?.state).toBe("disposed");
          expect(unsupAfter?.completionDelivery?.state).toBe("claimed");

          // Route the committed subagent.updated event deterministically through SupervisorDelivery (idempotent with stream).
          for (const stored of completedSup.storedEvents) {
            yield* delivery.handleEvent(stored.event);
          }
          const compKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: supervisedChild,
            eventKind: "completion",
            subjectId: supTaskId,
            terminalOccurrence: "settled",
          });
          yield* delivery.drain();
          const delivered = yield* delivery.getDelivery(compKey);
          expect(delivered).not.toBeNull();
          expect(delivered?.claimedTargetThreadId).toBe(logicalLeadThread);
          expect(["dispatched", "acknowledged"]).toContain(delivered?.state);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "durably admits supervised completion before disposing physical wake even if detached immediately before async consumption",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* Orchestrator.OrchestratorV2;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const physicalParent = ThreadId.make("thread:pre-disposal-phys");
          const logicalLeadThread = ThreadId.make("thread:pre-disposal-lead");
          const worker = ThreadId.make("thread:pre-disposal-worker");
          yield* createThread(physicalParent);
          yield* createThread(logicalLeadThread);
          yield* createThread(worker);

          const lead = leadRef("lead:pre-disposal");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:pd-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: logicalLeadThread },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:pd-adopt"),
            child: workerSubject(worker),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          yield* seedActiveRun(
            physicalParent,
            RunId.make("run:pd-parent-1"),
            MessageId.make("msg:pd-parent-1"),
          );
          const parentRun = (yield* projections.getThreadRecords(physicalParent, ["runs"]))
            .runs[0]!;
          const req = yield* engine.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("cmd:pd-req"),
            parentThreadId: physicalParent,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Race detach completion",
            driver,
            modelSelection,
            remoteChild: { environmentId: HOME_ENV, threadId: worker, label: "Local" },
            completionWake: "always",
          });
          const taskId = (
            req.storedEvents.find((s) => s.event.type === "subagent.updated")!.event.payload as {
              readonly id: NodeId;
            }
          ).id;

          // Complete task BEFORE starting SupervisorDelivery, then immediately detach the worker!
          yield* engine.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("cmd:pd-done"),
            parentThreadId: physicalParent,
            taskId,
            status: "completed",
            result: "Must not be lost on immediate detach",
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:pd-detach"),
            child: workerSubject(worker),
            expectedParent: lead,
            expectedRevision: NonNegativeInt.make(1),
            parent: null,
          });

          // Drain delivers the durably pre-admitted wake to logicalLeadThread even though worker is now detached.
          yield* delivery.drain();
          const compKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: taskId,
            terminalOccurrence: "settled",
          });
          const record = yield* delivery.getDelivery(compKey);
          expect(record).not.toBeNull();
          expect(record?.claimedTargetThreadId).toBe(logicalLeadThread);
          expect(["dispatched", "acknowledged"]).toContain(record?.state);
          // Cross-project remoteChild run.updated does not emit a duplicate worker completion wake.
          const now = yield* DateTime.now;
          const wRun = RunId.make("run:pd-worker-1");
          yield* delivery.handleEvent({
            id: "ev:pd-run-done" as never,
            type: "run.updated",
            threadId: worker,
            runId: wRun,
            occurredAt: now,
            payload: {
              ...parentRun,
              id: wRun,
              threadId: worker,
              status: "completed",
              completedAt: now,
            },
          });
          expect(
            (yield* delivery.listDeliveries()).filter((d) => d.source.threadId === worker),
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "deduplicates PR terminal wakes on thread.pull-request-link-updated with stable identity and scopes task question cancellation by task ownership",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const eventSink = yield* EventSink.EventSinkV2;
          const now = yield* DateTime.now;

          const leadThread = ThreadId.make("thread:prq-lead");
          const worker = ThreadId.make("thread:prq-worker");
          yield* createThread(leadThread);
          yield* createThread(worker);
          const lead = leadRef("lead:prq");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:prq-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadThread },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:prq-adopt"),
            child: workerSubject(worker),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          // 1. Emit thread.pull-request-link-updated twice (second backfills mergedAt / updatedAt) -> single stable wake!
          const prBase = {
            host: "github.com",
            repository: "acme/repo",
            number: 77,
            url: "https://github.com/acme/repo/pull/77",
            source: "manual" as const,
            linkedAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
            stack: null,
            snapshot: {
              state: "merged" as const,
              title: "Ship R1 fixes",
              headBranch: "feat/r1",
              baseBranch: "main",
              isDraft: false,
              updatedAt: IsoDateTime.make("2026-12-30T00:01:00.000Z"),
              syncedAt: IsoDateTime.make("2026-12-30T00:01:00.000Z"),
              closedAt: null,
              mergedAt: null,
            },
          };
          yield* delivery.handleEvent({
            id: "ev:pr-link-1" as never,
            type: "thread.pull-request-link-updated",
            threadId: worker,
            occurredAt: now,
            payload: prBase,
          });
          yield* delivery.handleEvent({
            id: "ev:pr-link-2" as never,
            type: "thread.pull-request-link-updated",
            threadId: worker,
            occurredAt: now,
            payload: {
              ...prBase,
              snapshot: {
                ...prBase.snapshot,
                updatedAt: IsoDateTime.make("2026-12-30T00:02:00.000Z"),
                syncedAt: IsoDateTime.make("2026-12-30T00:02:00.000Z"),
                mergedAt: IsoDateTime.make("2026-12-30T00:01:30.000Z"),
              },
            },
          });
          yield* delivery.drain();
          const prKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "pr-terminal",
            subjectId: "github.com/acme/repo#77",
            terminalOccurrence: "merged",
          });
          expect((yield* delivery.getDelivery(prKey))?.state).toBe("acknowledged");
          const allPrRows = (yield* delivery.listDeliveries()).filter(
            (r) => r.recipient.leadId === lead.leadId && r.eventKind === "pr-terminal",
          );
          expect(allPrRows).toHaveLength(1);

          // 2. Two overlapping tasks on the same worker have distinct pending questions; settling task 1 cancels ONLY task 1's question.
          const task1Id = NodeId.make("task:overlap-1");
          const task2Id = NodeId.make("task:overlap-2");
          const task1RunId = RunId.make("run:overlap-1");
          const task2RunId = RunId.make("run:overlap-2");
          const task1NodeId = NodeId.make("node:overlap-1");
          const task2NodeId = NodeId.make("node:overlap-2");
          const req1 = RuntimeRequestId.make("req:overlap-1");
          const req2 = RuntimeRequestId.make("req:overlap-2");
          // Keep leadThread busy so question wakes remain queued ("dispatched") rather than immediately acknowledged.
          yield* seedActiveRun(
            leadThread,
            RunId.make("run:prq-lead-busy"),
            MessageId.make("msg:prq-lead-busy"),
          );
          yield* eventSink.write({
            events: [
              {
                id: "ev:ov-run1" as never,
                type: "run.created",
                threadId: worker,
                runId: task1RunId,
                occurredAt: now,
                payload: {
                  id: task1RunId,
                  threadId: worker,
                  ordinal: PositiveInt.make(1),
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:ov-1"),
                  rootNodeId: task1NodeId,
                  activeAttemptId: null,
                  delegatedTaskId: task1Id,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: "ev:ov-run2" as never,
                type: "run.created",
                threadId: worker,
                runId: task2RunId,
                occurredAt: now,
                payload: {
                  id: task2RunId,
                  threadId: worker,
                  ordinal: PositiveInt.make(2),
                  providerInstanceId: modelSelection.instanceId,
                  modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("msg:ov-2"),
                  rootNodeId: task2NodeId,
                  activeAttemptId: null,
                  delegatedTaskId: task2Id,
                  status: "running",
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              },
              {
                id: "ev:ov-n1" as never,
                type: "node.updated",
                threadId: worker,
                runId: task1RunId,
                nodeId: task1NodeId,
                occurredAt: now,
                payload: {
                  id: task1NodeId,
                  threadId: worker,
                  runId: task1RunId,
                  parentNodeId: null,
                  rootNodeId: task1NodeId,
                  kind: "root_turn",
                  status: "running",
                  countsForRun: true,
                  providerThreadId: ProviderThreadId.make("pt:ov-1"),
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: "ev:ov-n2" as never,
                type: "node.updated",
                threadId: worker,
                runId: task2RunId,
                nodeId: task2NodeId,
                occurredAt: now,
                payload: {
                  id: task2NodeId,
                  threadId: worker,
                  runId: task2RunId,
                  parentNodeId: null,
                  rootNodeId: task2NodeId,
                  kind: "root_turn",
                  status: "running",
                  countsForRun: true,
                  providerThreadId: ProviderThreadId.make("pt:ov-2"),
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: null,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: "ev:ov-r1" as never,
                type: "runtime-request.updated",
                threadId: worker,
                runId: task1RunId,
                nodeId: task1NodeId,
                occurredAt: now,
                payload: {
                  id: req1,
                  nodeId: task1NodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:ov-1"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                id: "ev:ov-r2" as never,
                type: "runtime-request.updated",
                threadId: worker,
                runId: task2RunId,
                nodeId: task2NodeId,
                occurredAt: now,
                payload: {
                  id: req2,
                  nodeId: task2NodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:ov-2"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          yield* delivery.handleEvent({
            id: "ev:ov-q1" as never,
            type: "runtime-request.updated",
            threadId: worker,
            runId: task1RunId,
            nodeId: task1NodeId,
            occurredAt: now,
            payload: {
              id: req1,
              nodeId: task1NodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:ov-1"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* delivery.handleEvent({
            id: "ev:ov-q2" as never,
            type: "runtime-request.updated",
            threadId: worker,
            runId: task2RunId,
            nodeId: task2NodeId,
            occurredAt: now,
            payload: {
              id: req2,
              nodeId: task2NodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:ov-2"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* delivery.drain();

          // Settle task 1 only -> req1's wake is cancelled, req2's wake remains dispatched!
          yield* delivery.handleEvent({
            id: "ev:ov-settle-1" as never,
            type: "subagent.updated",
            threadId: leadThread,
            occurredAt: now,
            payload: {
              id: task1Id,
              threadId: leadThread,
              origin: "app_owned",
              runId: RunId.make("run:prq-lead-busy"),
              parentNodeId: NodeId.make("node:parent-root"),
              childThreadId: worker,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: null,
              driver,
              model: modelSelection.model,
              modelSelection,
              title: "Overlap 1",
              prompt: "Overlap 1",
              status: "completed",
              createdBy: "agent",
              nativeTaskRef: null,
              result: "Done 1",
              updatedAt: now,
              startedAt: now,
              completedAt: now,
            },
          });

          const q1Key = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "question",
            subjectId: req1,
            terminalOccurrence: "pending",
          });
          const q2Key = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "question",
            subjectId: req2,
            terminalOccurrence: "pending",
          });
          expect((yield* delivery.getDelivery(q1Key))?.state).toBe("cancelled");
          expect((yield* delivery.getDelivery(q2Key))?.state).toBe("dispatched");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "routes adopted ordinary fork completions across failure+continuation, cancels stale pending questions before dispatch, and prevents duplicate wakes when a queued wake was promoted to steer",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const eventSink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;

          const originParent = ThreadId.make("thread:fork-origin");
          const leadG1 = ThreadId.make("thread:fork-lead-g1");
          const leadG2 = ThreadId.make("thread:fork-lead-g2");
          const forkWorker = ThreadId.make("thread:fork-worker");
          yield* createThread(originParent);
          yield* createThread(leadG1);
          yield* createThread(leadG2);
          yield* createThread(forkWorker);

          // Give forkWorker an ordinary fork lineage (parentThreadId !== null, relationshipToParent: "fork").
          const forkRec = yield* projections.getThread(forkWorker);
          yield* eventSink.write({
            events: [
              {
                id: "ev:fork-lineage" as never,
                type: "thread.metadata-updated",
                threadId: forkWorker,
                occurredAt: now,
                payload: {
                  ...forkRec,
                  lineage: {
                    ...forkRec.lineage,
                    rootThreadId: originParent,
                    parentThreadId: originParent,
                    relationshipToParent: "fork",
                  },
                  updatedAt: now,
                },
              },
            ],
          });

          const lead = leadRef("lead:fork-and-steer");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:fs-bind-g1"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG1 },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:fs-adopt"),
            child: workerSubject(forkWorker),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          // 1. Adopted ordinary fork emits distinct wakes for failed run and subsequent continuation run.
          const run1 = RunId.make("run:fork-fail-1");
          const run2 = RunId.make("run:fork-cont-2");
          const commonRunFields = {
            threadId: forkWorker,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("msg:fork-trigger"),
            rootNodeId: NodeId.make("node:fork-root"),
            activeAttemptId: null,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          };
          yield* eventSink.write({
            events: [
              {
                id: "ev:fork-run-1-seed" as never,
                type: "run.created",
                threadId: forkWorker,
                runId: run1,
                occurredAt: now,
                payload: {
                  ...commonRunFields,
                  id: run1,
                  ordinal: PositiveInt.make(1),
                  status: "failed",
                },
              },
            ],
          });
          yield* delivery.handleEvent({
            id: "ev:fork-run-fail" as never,
            type: "run.updated",
            threadId: forkWorker,
            runId: run1,
            occurredAt: now,
            payload: {
              ...commonRunFields,
              id: run1,
              ordinal: PositiveInt.make(1),
              status: "failed",
            },
          });
          yield* delivery.handleEvent({
            id: "ev:fork-run-ok" as never,
            type: "run.updated",
            threadId: forkWorker,
            runId: run2,
            occurredAt: now,
            payload: {
              ...commonRunFields,
              id: run2,
              ordinal: PositiveInt.make(2),
              manualContinuationOfRunId: run1,
              status: "completed",
            },
          });
          yield* delivery.drain();
          const failKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: forkWorker,
            eventKind: "completion",
            subjectId: run1,
            terminalOccurrence: "terminal",
          });
          const contKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: forkWorker,
            eventKind: "completion",
            subjectId: run1,
            terminalOccurrence: `completed:${run2}`,
          });
          expect((yield* delivery.getDelivery(failKey))?.state).toBe("acknowledged");
          expect(["dispatched", "acknowledged"]).toContain(
            (yield* delivery.getDelivery(contKey))?.state,
          );

          // 2. Pending local question wake whose request is already resolved cancels before dispatch.
          const resolvedReq = RuntimeRequestId.make("req:already-resolved");
          const resolvedNode = NodeId.make("node:already-resolved");
          yield* eventSink.write({
            events: [
              {
                id: "ev:resolved-req" as never,
                type: "runtime-request.updated",
                threadId: forkWorker,
                nodeId: resolvedNode,
                occurredAt: now,
                payload: {
                  id: resolvedReq,
                  nodeId: resolvedNode,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "resolved",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:res"),
                  },
                  createdAt: now,
                  resolvedAt: now,
                },
              },
            ],
          });
          const staleQKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: forkWorker,
            eventKind: "question",
            subjectId: resolvedReq,
            terminalOccurrence: "pending",
          });
          yield* delivery.enqueueWake({
            eventKey: staleQKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: forkWorker },
            kind: "question",
            requestId: resolvedReq,
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Stale question"),
            text: TrimmedNonEmptyString.make("Should cancel before dispatch"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(staleQKey))?.state).toBe("cancelled");

          // 3. Promoted queued wake (message.runId moved to active run) is treated as acknowledged on rotation, never resent!
          yield* seedActiveRun(
            leadG1,
            RunId.make("run:promo-active"),
            MessageId.make("msg:promo-active"),
          );
          const activeRun = (yield* projections.getThreadRecords(leadG1, ["runs"])).runs.find(
            (r) => r.status !== "queued",
          )!;
          const promoKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: forkWorker,
            eventKind: "completion",
            subjectId: "task:promoted-steer",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: promoKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: forkWorker },
            kind: "completion",
            summary: TrimmedNonEmptyString.make("Promoted steer wake"),
            text: TrimmedNonEmptyString.make("This wake gets promoted to steer on gen 1"),
          });
          yield* delivery.drain();
          const queuedPromo = yield* delivery.getDelivery(promoKey);
          expect(queuedPromo?.state).toBe("dispatched");
          expect(queuedPromo?.deliveryReceiptId).not.toBeNull();

          // Simulate promoting the queued wake message into activeRun (updating message.runId in projection).
          const g1Msgs = (yield* projections.getThreadRecords(leadG1, ["messages"])).messages;
          const promoMsg = g1Msgs.find((m) => m.id === queuedPromo!.deliveryReceiptId)!;
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET payload_json = json_set(payload_json, '$.runId', ${activeRun.id})
            WHERE thread_id = ${leadG1} AND message_id = ${promoMsg.id}
          `;

          // Rotate leadG1 -> leadG2 -> promoted wake must stay acknowledged on gen 1, NOT resent to leadG2!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:fs-bind-g2"),
            lead,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: leadG1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadG2 },
          });
          yield* delivery.drain();
          const afterRotate = yield* delivery.getDelivery(promoKey);
          expect(afterRotate?.state).toBe("acknowledged");
          expect(afterRotate?.claimedGeneration).toBe(1);
          expect(afterRotate?.claimedTargetThreadId).toBe(leadG1);
          const g2Msgs = (yield* projections.getThreadRecords(leadG2, ["messages"])).messages;
          expect(g2Msgs.some((m) => m.text.includes("promoted to steer"))).toBe(false);

          // 4. Startup catch-up skips pre-adoption completed runs using edge.changedAt watermark.
          const preRun = RunId.make("run:wm-pre");
          const preEv = {
            id: "ev:wm-pre" as never,
            type: "run.created" as const,
            threadId: originParent,
            runId: preRun,
            occurredAt: now,
            payload: {
              ...commonRunFields,
              id: preRun,
              threadId: originParent,
              ordinal: PositiveInt.make(1),
              status: "completed" as const,
            },
          };
          yield* eventSink.write({ events: [preEv] });
          yield* TestClock.adjust(Duration.seconds(10));
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:wm-adopt"),
            child: workerSubject(originParent),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });
          yield* delivery.start();
          expect(
            (yield* delivery.listDeliveries()).some((d) => d.source.threadId === originParent),
          ).toBe(false);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "preserves inbound row and advances attempt_count on rejected-receipt retry without reusing command IDs, and isolates inbound rows from local drain",
    () => {
      let failNextDispatchWithRejectedReceipt = true;
      const seenCommandIds: Array<CommandId> = [];

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-inbound-retry" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerWrappedOrchestrator = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.gen(function* () {
          const base = yield* Orchestrator.OrchestratorV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"] = (command) =>
            Effect.gen(function* () {
              if (
                command.type === "message.dispatch" &&
                command.commandId.startsWith("server:supervisor-wake:")
              ) {
                seenCommandIds.push(command.commandId);
                if (failNextDispatchWithRejectedReceipt) {
                  failNextDispatchWithRejectedReceipt = false;
                  const now = yield* DateTime.now;
                  yield* receipts
                    .upsert({
                      commandId: command.commandId,
                      threadId: command.threadId,
                      commandType: "message.dispatch",
                      acceptedAt: now,
                      resultSequence: NonNegativeInt.make(0),
                      status: "rejected",
                      error: "Transient rejected receipt",
                    })
                    .pipe(Effect.orDie);
                  return yield* new Orchestrator.OrchestratorCommandRejectedError({
                    commandId: command.commandId,
                    commandType: "message.dispatch",
                    cause: "Transient rejected receipt",
                  });
                }
              }
              return yield* base.dispatch(command);
            });
          return {
            ...base,
            dispatch,
          };
        }),
      );
      const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerReceipts,
      );
      const layerWithWrapped = layerWrappedOrchestrator.pipe(Layer.provideMerge(layerBase));
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerWithWrapped));
      const layerDelivery = SupervisorDelivery.layer.pipe(Layer.provideMerge(layerLead));

      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;

          const targetThread = ThreadId.make("thread:inbound-target");
          yield* createThread(targetThread);

          const peerSessionId = "peer-session-alpha";
          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-worker"),
            eventKind: "completion",
            subjectId: "task:inbound-retry-1",
            terminalOccurrence: "settled",
          });
          const wake: SupervisorWakePayload = {
            eventKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-worker") },
            kind: "completion",
            taskId: NodeId.make("task:inbound-retry-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Remote worker completed"),
            text: TrimmedNonEmptyString.make("Inbound wake body for retry test"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          const target: LeadTarget = {
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: targetThread,
          };

          // 1. First inbound delivery fails with a rejected receipt: row MUST be preserved (not deleted!)
          //    in state='pending' with attempt_count=1.
          const firstFailure = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId,
              wake,
              target,
              generation: PositiveInt.make(1),
            }),
          );
          expect(firstFailure.reason).toBe("persistence_error");

          const rowKey = inboundSupervisorWakeRowKey(peerSessionId, eventKey);
          const afterFailure = yield* delivery.getDelivery(rowKey);
          expect(afterFailure).not.toBeNull();
          expect(afterFailure?.admissionOrigin).toBe("inbound");
          expect(afterFailure?.state).toBe("pending");
          expect(afterFailure?.attemptCount).toBe(1);
          expect(seenCommandIds).toHaveLength(1);
          expect(seenCommandIds[0]).toContain(":g1:a1");

          // 2. Local drain() MUST NEVER touch or re-dispatch the inbound pending row.
          yield* delivery.drain();
          const afterLocalDrain = yield* delivery.getDelivery(rowKey);
          expect(afterLocalDrain?.state).toBe("pending");
          expect(afterLocalDrain?.attemptCount).toBe(1);
          expect(seenCommandIds).toHaveLength(1);

          // 3. Retry receiveInboundWake once transient failure clears -> attempt_count advances to 2,
          //    uses fresh commandId (:a2, NEVER reusing rejected :a1), and delivers cleanly!
          const secondResult = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target,
            generation: PositiveInt.make(1),
          });
          expect(["queued", "observed"]).toContain(secondResult.status);
          expect(secondResult.claimedGeneration).toBe(1);
          expect(seenCommandIds).toHaveLength(2);
          expect(seenCommandIds[1]).toContain(":g1:a2");
          expect(seenCommandIds[1]).not.toBe(seenCommandIds[0]);

          const msgs = (yield* projections.getThreadRecords(targetThread, ["messages"])).messages;
          expect(msgs.some((m) => m.text.includes("Inbound wake body for retry test"))).toBe(true);

          // Verify inbound_peer_session_id stored in SQLite.
          const [raw] = yield* sql<{
            readonly admission_origin: string;
            readonly inbound_peer_session_id: string | null;
            readonly attempt_count: number;
          }>`
            SELECT admission_origin, inbound_peer_session_id, attempt_count
            FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey}
          `;
          expect(raw).toEqual({
            admission_origin: "inbound",
            inbound_peer_session_id: peerSessionId,
            attempt_count: 2,
          });
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "survives crash between old-generation cancel and higher-generation replacement without terminalizing or resurrecting genuinely terminal inbound rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;

          const t1 = ThreadId.make("thread:inbound-super-t1");
          const t2 = ThreadId.make("thread:inbound-super-t2");
          yield* createThread(t1);
          yield* createThread(t2);
          // Keep t1 busy so gen=1 wake lands queued.
          yield* seedActiveRun(t1, RunId.make("run:t1-busy"), MessageId.make("msg:t1-busy"));

          const peerSessionId = "peer-session-crash";
          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-w2"),
            eventKind: "completion",
            subjectId: "task:crash-replace-1",
            terminalOccurrence: "settled",
          });
          const wake: SupervisorWakePayload = {
            eventKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-w2") },
            kind: "completion",
            taskId: NodeId.make("task:crash-replace-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Crash replace test"),
            text: TrimmedNonEmptyString.make(
              "Replacement survives crash between cancel and dispatch",
            ),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          const target1: LeadTarget = {
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: t1,
          };
          const target2: LeadTarget = {
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: t2,
          };

          const g1 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: target1,
            generation: PositiveInt.make(1),
          });
          expect(g1.status).toBe("queued");
          expect(g1.claimedGeneration).toBe(1);

          // Simulate a crash RIGHT AFTER persisting 'superseding' and cancelling T1's queued run,
          // BEFORE dispatching replacement gen=2 onto T2!
          const rowKey = inboundSupervisorWakeRowKey(peerSessionId, eventKey);
          const t1Runs = (yield* projections.getThreadRecords(t1, ["runs"])).runs;
          const queuedT1Run = t1Runs.find(
            (r) => r.status === "queued" && r.userMessageId === g1.deliveryReceiptId,
          )!;
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'superseding',
              pending_retarget_json = ${JSON.stringify({ generation: 2, target: target2 })}
            WHERE event_key = ${rowKey}
          `;
          yield* engine.dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make("cmd:simulate-mid-crash-cancel"),
            threadId: t1,
            runId: queuedT1Run.id,
          });

          // Row is in 'superseding' (NEVER terminal 'cancelled'!) with attempt_count preserved.
          const midCrash = yield* delivery.getDelivery(rowKey);
          expect(midCrash?.state).toBe("superseding");
          expect(midCrash?.claimedGeneration).toBe(1);
          expect(midCrash?.attemptCount).toBe(1);

          // Retry after restart: resumes replacement onto T2, advances claimed_generation to 2, attempt_count to 2!
          const g2 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: target2,
            generation: PositiveInt.make(2),
          });
          expect(["queued", "observed"]).toContain(g2.status);
          expect(g2.claimedGeneration).toBe(2);

          const afterResume = yield* delivery.getDelivery(rowKey);
          expect(afterResume?.claimedGeneration).toBe(2);
          expect(afterResume?.claimedTargetThreadId).toBe(t2);
          expect(afterResume?.attemptCount).toBe(2);
          const t2Msgs = (yield* projections.getThreadRecords(t2, ["messages"])).messages;
          expect(
            t2Msgs.some((m) =>
              m.text.includes("Replacement survives crash between cancel and dispatch"),
            ),
          ).toBe(true);

          // Genuinely terminal 'acknowledged' and 'cancelled' inbound rows are NEVER resurrected!
          const t3 = ThreadId.make("thread:inbound-super-t3-idle");
          yield* createThread(t3);
          const target3: LeadTarget = {
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: t3,
          };
          const ackEventKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-w2"),
            eventKind: "completion",
            subjectId: "task:terminal-ack",
            terminalOccurrence: "settled",
          });
          const ackWake: SupervisorWakePayload = {
            ...wake,
            eventKey: ackEventKey,
            taskId: NodeId.make("task:terminal-ack"),
          };
          const ackRes1 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: ackWake,
            target: target3,
            generation: PositiveInt.make(1),
          });
          expect(ackRes1.status).toBe("observed");
          const ackResHigher = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: ackWake,
            target: target1,
            generation: PositiveInt.make(2),
          });
          expect(ackResHigher.status).toBe("observed");
          expect(ackResHigher.claimedGeneration).toBe(1);

          const cancelEventKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-w2"),
            eventKind: "question",
            subjectId: "req:terminal-cancel",
            terminalOccurrence: "pending",
          });
          const cancelWake: SupervisorWakePayload = {
            eventKey: cancelEventKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-w2") },
            kind: "question",
            requestId: RuntimeRequestId.make("req:terminal-cancel"),
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Question to cancel"),
            text: TrimmedNonEmptyString.make("Question body"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: cancelWake,
            target: target1,
            generation: PositiveInt.make(1),
          });
          const cancelled = yield* delivery.cancelInboundWake({
            peerSessionId,
            eventKey: cancelEventKey,
            expectedGeneration: PositiveInt.make(1),
            target: target1,
          });
          expect(cancelled.status).toBe("cancelled");
          const resurrectAttempt = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: cancelWake,
            target: target2,
            generation: PositiveInt.make(2),
          });
          expect(resurrectAttempt.status).toBe("cancelled");
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "handles cross-environment rotation (remote A -> local and remote A -> remote B), same-peer rotation, and remote question cancellation with zero duplicates",
    () => {
      const REMOTE_A = EnvironmentId.make("env:remote-a");
      const REMOTE_B = EnvironmentId.make("env:remote-b");
      const calls: Array<{
        readonly env: EnvironmentId;
        readonly tool: string;
        readonly args: Record<string, unknown>;
      }> = [];
      const remoteQueue = new Map<
        string,
        { generation: number; threadId: ThreadId; observed?: boolean }
      >();

      const makeLink = (envId: EnvironmentId): PeerLink => ({
        environmentId: envId,
        label: envId,
        urls: ["https://peer.example"],
        access: "full-access",
        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
        lastReachedAt: null,
        lastError: null,
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-cross-env-rotation" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_A || envId === REMOTE_B ? Option.some(makeLink(envId)) : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            calls.push({ env: input.environmentId, tool: input.tool, args: input.arguments });
            if (input.tool === "t3_lead_target_inspect") {
              const result: LeadTargetInspectResult = {
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: "full-access",
                interactionMode: "default",
              };
              return Effect.succeed(result as never);
            }
            if (input.tool === "t3_lead_wake_deliver") {
              const wake = input.arguments.wake as { eventKey: string };
              const target = input.arguments.target as LeadTarget;
              const gen = input.arguments.generation as number;
              const mapKey = `${input.environmentId}:${wake.eventKey}`;
              const cur = remoteQueue.get(mapKey);
              if (cur?.observed) {
                const result: LeadWakeDeliverResult = {
                  status: "observed",
                  deliveryReceiptId: TrimmedNonEmptyString.make(`msg:${mapKey}:g${cur.generation}`),
                  claimedGeneration: PositiveInt.make(cur.generation),
                };
                return Effect.succeed(result as never);
              }
              remoteQueue.set(mapKey, { generation: gen, threadId: target.threadId });
              const result: LeadWakeDeliverResult = {
                status: "queued",
                deliveryReceiptId: TrimmedNonEmptyString.make(`msg:${mapKey}:g${gen}`),
                claimedGeneration: PositiveInt.make(gen),
              };
              return Effect.succeed(result as never);
            }
            if (input.tool === "t3_lead_wake_cancel") {
              const eventKey = input.arguments.eventKey as string;
              const mapKey = `${input.environmentId}:${eventKey}`;
              const cur = remoteQueue.get(mapKey);
              if (cur === undefined) {
                const result: LeadWakeCancelResult = {
                  status: "not_found",
                  claimedGeneration: null,
                  fenced: true,
                };
                return Effect.succeed(result as never);
              }
              if (cur.observed) {
                const result: LeadWakeCancelResult = {
                  status: "observed",
                  claimedGeneration: PositiveInt.make(cur.generation),
                };
                return Effect.succeed(result as never);
              }
              remoteQueue.delete(mapKey);
              const result: LeadWakeCancelResult = {
                status: "cancelled",
                claimedGeneration: PositiveInt.make(cur.generation),
              };
              return Effect.succeed(result as never);
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(Layer.provideMerge(layerLead));

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const localLeadThread = ThreadId.make("thread:local-rot-target");
          const workerThread = ThreadId.make("thread:local-rot-worker");
          yield* createThread(localLeadThread);
          yield* createThread(workerThread);
          yield* delivery.start();

          // 1. Cross-environment rotation: remote A -> remote B -> local!
          const lead1 = leadRef("lead:cross-env");
          const remoteAT1 = ThreadId.make("thread:remote-a-t1");
          const remoteAT2 = ThreadId.make("thread:remote-a-t2");
          const remoteBT1 = ThreadId.make("thread:remote-b-t1");

          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:ce-bind-a1"),
            lead: lead1,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteAT1 },
          });
          yield* supervision.dispatch(edge("cmd:ce-adopt", workerThread, lead1));

          const key1 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerThread,
            eventKind: "completion",
            subjectId: "task:cross-env-1",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key1,
            recipient: lead1,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            kind: "completion",
            taskId: NodeId.make("task:cross-env-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Cross-env task done"),
            text: TrimmedNonEmptyString.make("Cross-env wake payload"),
          });
          yield* delivery.drain();
          const afterA1 = yield* delivery.getDelivery(key1);
          expect(afterA1?.state).toBe("dispatched");
          expect(afterA1?.claimedTargetEnvironmentId).toBe(REMOTE_A);
          expect(afterA1?.claimedTargetThreadId).toBe(remoteAT1);
          expect(afterA1?.claimedGeneration).toBe(1);

          // Same-peer rotation: remote A T1 (gen 1) -> remote A T2 (gen 2)
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:ce-bind-a2"),
            lead: lead1,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteAT1 },
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteAT2 },
          });
          yield* delivery.drain();
          const afterA2 = yield* delivery.getDelivery(key1);
          expect(afterA2?.state).toBe("dispatched");
          expect(afterA2?.claimedTargetEnvironmentId).toBe(REMOTE_A);
          expect(afterA2?.claimedTargetThreadId).toBe(remoteAT2);
          expect(afterA2?.claimedGeneration).toBe(2);

          // Cross-env rotation: remote A (gen 2) -> remote B (gen 3)
          calls.length = 0;
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:ce-bind-b3"),
            lead: lead1,
            role: "lead",
            expectedGeneration: PositiveInt.make(2),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteAT2 },
            target: { environmentId: REMOTE_B, projectId: PROJECT_A, threadId: remoteBT1 },
          });
          yield* delivery.drain();
          const afterB3 = yield* delivery.getDelivery(key1);
          expect(afterB3?.state).toBe("dispatched");
          expect(afterB3?.claimedTargetEnvironmentId).toBe(REMOTE_B);
          expect(afterB3?.claimedTargetThreadId).toBe(remoteBT1);
          expect(afterB3?.claimedGeneration).toBe(3);
          // Verify old peer A was cancelled BEFORE new peer B was delivered!
          const cancelIdx = calls.findIndex(
            (c) => c.env === REMOTE_A && c.tool === "t3_lead_wake_cancel",
          );
          const deliverBIdx = calls.findIndex(
            (c) => c.env === REMOTE_B && c.tool === "t3_lead_wake_deliver",
          );
          expect(cancelIdx).toBeGreaterThanOrEqual(0);
          expect(deliverBIdx).toBeGreaterThan(cancelIdx);
          expect(remoteQueue.has(`${REMOTE_A}:${key1}`)).toBe(false);

          // Cross-env rotation: remote B (gen 3) -> local (gen 4)
          calls.length = 0;
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:ce-bind-local4"),
            lead: lead1,
            role: "lead",
            expectedGeneration: PositiveInt.make(3),
            expectedThread: { environmentId: REMOTE_B, threadId: remoteBT1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localLeadThread },
          });
          yield* delivery.drain();
          const afterLocal4 = yield* delivery.getDelivery(key1);
          expect(["dispatched", "acknowledged"]).toContain(afterLocal4?.state);
          expect(afterLocal4?.claimedTargetEnvironmentId).toBe(HOME_ENV);
          expect(afterLocal4?.claimedTargetThreadId).toBe(localLeadThread);
          expect(afterLocal4?.claimedGeneration).toBe(4);
          expect(calls.some((c) => c.env === REMOTE_B && c.tool === "t3_lead_wake_cancel")).toBe(
            true,
          );
          expect(remoteQueue.has(`${REMOTE_B}:${key1}`)).toBe(false);
          const localMsgs = (yield* projections.getThreadRecords(localLeadThread, ["messages"]))
            .messages;
          expect(localMsgs.filter((m) => m.text.includes("Cross-env wake payload"))).toHaveLength(
            1,
          );

          // 2. Remote question resolution withdraws queued remote wake via t3_lead_wake_cancel!
          yield* supervision.dispatch(edge("cmd:ce-det", workerThread, null, lead1, 1));
          const qLead = leadRef("lead:remote-question");
          const remoteAQ = ThreadId.make("thread:remote-a-q");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:q-bind-a"),
            lead: qLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteAQ },
          });
          const reqId = RuntimeRequestId.make("req:remote-q-1");
          const qKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerThread,
            eventKind: "question",
            subjectId: reqId,
            terminalOccurrence: "pending",
          });
          // Enqueue and deliver directly to Remote A (bypassing pending runtimeRequest check by setting kind="completion"? No, seed pending runtimeRequest!).
          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          yield* eventSink.write({
            events: [
              {
                id: "ev:remote-q-req" as never,
                type: "runtime-request.updated",
                threadId: workerThread,
                occurredAt: now,
                payload: {
                  id: reqId,
                  nodeId: NodeId.make("node:rq-1"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:rq-1"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          yield* delivery.enqueueWake({
            eventKey: qKey,
            recipient: qLead,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            kind: "question",
            requestId: reqId,
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Remote question"),
            text: TrimmedNonEmptyString.make("Answer remote question"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(qKey))?.state).toBe("dispatched");
          expect(remoteQueue.has(`${REMOTE_A}:${qKey}`)).toBe(true);

          // Resolve question -> sends t3_lead_wake_cancel to Remote A and transitions local row to cancelled!
          calls.length = 0;
          yield* delivery.handleEvent({
            id: "ev:remote-q-resolved" as never,
            type: "runtime-request.updated",
            threadId: workerThread,
            occurredAt: now,
            payload: {
              id: reqId,
              nodeId: NodeId.make("node:rq-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "resolved",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:rq-1"),
              },
              createdAt: now,
              resolvedAt: now,
            },
          });
          expect((yield* delivery.getDelivery(qKey))?.state).toBe("cancelled");
          expect(calls.some((c) => c.env === REMOTE_A && c.tool === "t3_lead_wake_cancel")).toBe(
            true,
          );
          expect(remoteQueue.has(`${REMOTE_A}:${qKey}`)).toBe(false);
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "preserves remote claims across uncertain send/cancel/observation outcomes and never advances claimed_generation on retained old-target replies",
    () => {
      const REMOTE_A = EnvironmentId.make("env:remote-uncertain");
      let deliverMode:
        | "replyLost"
        | "gatewaySent"
        | "malformed"
        | "queuedGen1"
        | "retainedOldGen1"
        | "observedGen1" = "replyLost";
      let cancelMode: "replyLost" | "retained" | "cancelled" = "replyLost";

      const makeLink = (envId: EnvironmentId): PeerLink => ({
        environmentId: envId,
        label: envId,
        urls: ["https://peer.example"],
        access: "full-access",
        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
        lastReachedAt: null,
        lastError: null,
      });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-uncertain" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(envId === REMOTE_A ? Option.some(makeLink(envId)) : Option.none()),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              const result: LeadTargetInspectResult = {
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: "full-access",
                interactionMode: "default",
              };
              return Effect.succeed(result as never);
            }
            if (input.tool === "t3_lead_wake_deliver") {
              if (deliverMode === "replyLost") {
                return Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
              }
              if (deliverMode === "gatewaySent") {
                return Effect.fail(
                  PeerMcpClient.PeerTransportFailure.from({
                    kind: "gateway",
                    status: 524,
                    toolRequestSent: true,
                  }),
                );
              }
              if (deliverMode === "malformed") {
                return Effect.fail(
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "The linked environment answered in an unexpected shape.",
                  }),
                );
              }
              if (deliverMode === "queuedGen1" || deliverMode === "retainedOldGen1") {
                const result: LeadWakeDeliverResult = {
                  status: "queued",
                  deliveryReceiptId: TrimmedNonEmptyString.make("msg:remote-g1"),
                  claimedGeneration: PositiveInt.make(1),
                };
                return Effect.succeed(result as never);
              }
              const result: LeadWakeDeliverResult = {
                status: "observed",
                deliveryReceiptId: TrimmedNonEmptyString.make("msg:remote-g1"),
                claimedGeneration: PositiveInt.make(1),
              };
              return Effect.succeed(result as never);
            }
            if (input.tool === "t3_lead_wake_cancel") {
              if (cancelMode === "replyLost") {
                return Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
              }
              if (cancelMode === "retained") {
                const result: LeadWakeCancelResult = {
                  status: "retained",
                  claimedGeneration: PositiveInt.make(1),
                };
                return Effect.succeed(result as never);
              }
              const result: LeadWakeCancelResult = {
                status: "cancelled",
                claimedGeneration: PositiveInt.make(1),
              };
              return Effect.succeed(result as never);
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(10)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(5)),
        ),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const localTarget = ThreadId.make("thread:uncertain-local-target");
          const worker = ThreadId.make("thread:uncertain-worker");
          yield* createThread(localTarget);
          yield* createThread(worker);
          yield* delivery.start();

          const lead = leadRef("lead:uncertain");
          const remoteT1 = ThreadId.make("thread:remote-u-t1");
          const remoteT2 = ThreadId.make("thread:remote-u-t2");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:u-bind-1"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteT1 },
          });
          yield* supervision.dispatch(edge("cmd:u-adopt", worker, lead));

          const key = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:uncertain-1",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            taskId: NodeId.make("task:uncertain-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Uncertain wake"),
            text: TrimmedNonEmptyString.make("Uncertain remote wake payload"),
          });

          // 1. Ambiguous post-send failures (replyLost, gateway(toolRequestSent), malformed) ALL preserve
          //    state='dispatched' with claimed_generation=1 and monotonically increment persisted attempt_count!
          deliverMode = "replyLost";
          yield* delivery.drain();
          const afterReplyLost = yield* delivery.getDelivery(key);
          expect(afterReplyLost?.state).toBe("dispatched");
          expect(afterReplyLost?.claimedGeneration).toBe(1);
          expect(afterReplyLost?.attemptCount).toBe(1);

          yield* TestClock.adjust(Duration.seconds(1));
          deliverMode = "gatewaySent";
          yield* delivery.drain();
          const afterGateway = yield* delivery.getDelivery(key);
          expect(afterGateway?.state).toBe("dispatched");
          expect(afterGateway?.claimedGeneration).toBe(1);
          expect(afterGateway?.attemptCount).toBe(2);

          yield* TestClock.adjust(Duration.seconds(1));
          deliverMode = "malformed";
          yield* delivery.drain();
          const afterMalformed = yield* delivery.getDelivery(key);
          expect(afterMalformed?.state).toBe("dispatched");
          expect(afterMalformed?.claimedGeneration).toBe(1);
          expect(afterMalformed?.attemptCount).toBe(3);

          // 2. Same-peer rotation to remoteT2 (gen=2) when remote peer returns a RETAINED old-target reply
          //    ({ status: "queued", claimedGeneration: 1 }): MUST NOT advance claimed_generation to 2!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:u-bind-2"),
            lead,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteT1 },
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteT2 },
          });
          deliverMode = "retainedOldGen1";
          yield* delivery.drain();
          const afterRetained = yield* delivery.getDelivery(key);
          expect(afterRetained?.state).toBe("superseding");
          expect(afterRetained?.claimedGeneration).toBe(1);
          expect(afterRetained?.claimedTargetThreadId).toBe(remoteT1);

          // 3. Cross-env rotation to localTarget (gen=3) under uncertain/retained cancel outcomes:
          //    MUST retain superseding at gen=1 and NEVER dispatch to localTarget until cancel confirms!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:u-bind-3"),
            lead,
            role: "lead",
            expectedGeneration: PositiveInt.make(2),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteT2 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localTarget },
          });
          cancelMode = "replyLost";
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key))?.state).toBe("superseding");
          expect((yield* delivery.getDelivery(key))?.claimedGeneration).toBe(1);
          expect(
            (yield* projections.getThreadRecords(localTarget, ["messages"])).messages,
          ).toHaveLength(0);

          yield* TestClock.adjust(Duration.seconds(1));
          cancelMode = "retained";
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key))?.state).toBe("superseding");
          expect((yield* delivery.getDelivery(key))?.claimedGeneration).toBe(1);
          expect(
            (yield* projections.getThreadRecords(localTarget, ["messages"])).messages,
          ).toHaveLength(0);

          // Once remote cancel confirms 'cancelled', transfer to localTarget succeeds cleanly!
          yield* TestClock.adjust(Duration.seconds(1));
          cancelMode = "cancelled";
          yield* delivery.drain();
          const finalRecord = yield* delivery.getDelivery(key);
          expect(["dispatched", "acknowledged"]).toContain(finalRecord?.state);
          expect(finalRecord?.claimedTargetEnvironmentId).toBe(HOME_ENV);
          expect(finalRecord?.claimedGeneration).toBe(3);
          expect(
            (yield* projections.getThreadRecords(localTarget, ["messages"])).messages.filter((m) =>
              m.text.includes("Uncertain remote wake payload"),
            ),
          ).toHaveLength(1);
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "enforces reciprocal wake-loop guard, auto-unblocks blocked deliveries on rotation, and cancels queued wakes when a detached independent worker question resolves",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;

          const pmThread = ThreadId.make("thread:p2-pm");
          const leadOld = ThreadId.make("thread:p2-lead-old");
          const leadNew = ThreadId.make("thread:p2-lead-new");
          const indWorker = ThreadId.make("thread:p2-independent-worker");
          yield* createThread(pmThread);
          yield* createThread(leadOld);
          yield* createThread(leadNew);
          yield* createThread(indWorker);
          yield* delivery.start();

          const pm = leadRef("lead:p2-pm");
          const lead = leadRef("lead:p2-lead");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-bind-pm"),
            lead: pm,
            role: "pm",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: pmThread },
          });
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-bind-lead1"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadOld },
          });
          // PM supervises lead; lead supervises indWorker.
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:p2-adopt-lead"),
            child: { kind: "lead", lead },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: pm,
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:p2-adopt-worker"),
            child: workerSubject(indWorker),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead,
          });

          // 1. Reciprocal wake-loop guard: a completed run on `leadOld` whose userMessageId is a
          //    supervisor wake (`message:supervisor-wake:...`) MUST NOT enqueue a wake to `pm`!
          const now = yield* DateTime.now;
          const wakeTriggeredRunId = RunId.make("run:wake-triggered-on-lead");
          yield* delivery.handleEvent({
            id: "ev:wake-loop-run" as never,
            type: "run.updated",
            threadId: leadOld,
            runId: wakeTriggeredRunId,
            occurredAt: now,
            payload: {
              id: wakeTriggeredRunId,
              threadId: leadOld,
              ordinal: PositiveInt.make(1),
              status: "completed",
              userMessageId: MessageId.make("message:supervisor-wake:abc123:g1"),
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              providerSessionId: ProviderSessionId.make("ps:loop"),
              providerThreadId: ProviderThreadId.make("pt:loop"),
              createdAt: now,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              stopRequested: false,
              error: null,
              errorClass: null,
              errorCode: null,
              assistantMessageId: null,
              output: null,
              outputSchema: null,
              questionHeld: false,
              backgroundWake: false,
              quiet: false,
              permissionDenied: false,
              delegatedCompletion: null,
            } as never,
          });
          expect(
            (yield* delivery.listDeliveries()).some((d) => d.source.threadId === leadOld),
          ).toBe(false);

          // 2. Detached independent worker question resolution cancels its queued wake!
          //    Keep leadOld busy so the question wake lands queued.
          yield* seedActiveRun(
            leadOld,
            RunId.make("run:p2-lead-busy"),
            MessageId.make("msg:p2-busy"),
          );
          const reqId = RuntimeRequestId.make("req:detached-ind-q");
          const qKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: indWorker,
            eventKind: "question",
            subjectId: reqId,
            terminalOccurrence: "pending",
          });
          yield* eventSink.write({
            events: [
              {
                id: "ev:ind-q-pending" as never,
                type: "runtime-request.updated",
                threadId: indWorker,
                occurredAt: now,
                payload: {
                  id: reqId,
                  nodeId: NodeId.make("node:ind-q"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:ind-q"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          yield* delivery.handleEvent({
            id: "ev:ind-q-pending-2" as never,
            type: "runtime-request.updated",
            threadId: indWorker,
            occurredAt: now,
            payload: {
              id: reqId,
              nodeId: NodeId.make("node:ind-q"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:ind-q"),
              },
              createdAt: now,
              resolvedAt: null,
            },
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(qKey))?.state).toBe("dispatched");

          // Detach the independent worker BEFORE its question resolves!
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:p2-detach-ind"),
            child: workerSubject(indWorker),
            expectedParent: lead,
            expectedRevision: NonNegativeInt.make(1),
            parent: null,
          });

          // Resolve the question -> queued wake on leadOld MUST still be cancelled!
          yield* delivery.handleEvent({
            id: "ev:ind-q-answered" as never,
            type: "runtime-request.updated",
            threadId: indWorker,
            occurredAt: now,
            payload: {
              id: reqId,
              nodeId: NodeId.make("node:ind-q"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "resolved",
              responseCapability: {
                type: "live",
                providerSessionId: ProviderSessionId.make("ps:ind-q"),
              },
              createdAt: now,
              resolvedAt: now,
            },
          });
          expect((yield* delivery.getDelivery(qKey))?.state).toBe("cancelled");

          // 3. Auto-unblock 'blocked' rows when lead rotates to a fresh active binding!
          const blockedKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: indWorker,
            eventKind: "completion",
            subjectId: "task:was-blocked",
            terminalOccurrence: "settled",
          });
          // Archive leadOld so delivery blocks on leadOld, then rotate to leadNew.
          yield* engine.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd:p2-archive-old"),
            threadId: leadOld,
          });
          yield* delivery.enqueueWake({
            eventKey: blockedKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: indWorker },
            kind: "completion",
            taskId: NodeId.make("task:was-blocked"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Blocked wake"),
            text: TrimmedNonEmptyString.make("Auto-unblocked wake body"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(blockedKey))?.state).toBe("blocked");

          // Rotate leadOld -> leadNew -> blocked row automatically unblocks and delivers onto leadNew!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-bind-lead2"),
            lead,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: leadOld },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadNew },
          });
          yield* delivery.drain();
          const afterUnblock = yield* delivery.getDelivery(blockedKey);
          expect(["dispatched", "acknowledged"]).toContain(afterUnblock?.state);
          expect(afterUnblock?.claimedTargetThreadId).toBe(leadNew);
          expect(
            (yield* projections.getThreadRecords(leadNew, ["messages"])).messages.some((m) =>
              m.text.includes("Auto-unblocked wake body"),
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces generation-scoped inbound fences, allows A -> B -> A transfer re-admission at higher generation, and rejects same-generation target mismatch on pending inbound rows",
    () => {
      let failFirst = true;
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-inbound-fences" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
      const layerWrappedOrchestrator = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.gen(function* () {
          const base = yield* Orchestrator.OrchestratorV2;
          const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
          const dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"] = (command) =>
            Effect.gen(function* () {
              if (
                command.type === "message.dispatch" &&
                command.commandId.startsWith("server:supervisor-wake:") &&
                failFirst
              ) {
                failFirst = false;
                const now = yield* DateTime.now;
                yield* receipts
                  .upsert({
                    commandId: command.commandId,
                    threadId: command.threadId,
                    commandType: "message.dispatch",
                    acceptedAt: now,
                    resultSequence: NonNegativeInt.make(0),
                    status: "rejected",
                    error: "Rejected on attempt 1",
                  })
                  .pipe(Effect.orDie);
                return yield* new Orchestrator.OrchestratorCommandRejectedError({
                  commandId: command.commandId,
                  commandType: "message.dispatch",
                  cause: "Rejected on attempt 1",
                });
              }
              return yield* base.dispatch(command);
            });
          return { ...base, dispatch };
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerReceipts,
      );
      const layerWithWrapped = layerWrappedOrchestrator.pipe(Layer.provideMerge(layerBase));
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerWithWrapped));
      const layerDelivery = SupervisorDelivery.layer.pipe(Layer.provideMerge(layerLead));

      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const tA1 = ThreadId.make("thread:fence-a1");
          const tA2 = ThreadId.make("thread:fence-a2");
          yield* createThread(tA1);
          yield* createThread(tA2);
          const peerSession = "peer-fence-session";

          // 1. Fix #13: Same-generation retry on a pending inbound row with a DIFFERENT target thread/project fails with request_conflict!
          const pendingKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-src-13"),
            eventKind: "completion",
            subjectId: "task:pending-mismatch",
            terminalOccurrence: "settled",
          });
          const pendingWake: SupervisorWakePayload = {
            eventKey: pendingKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-src-13") },
            kind: "completion",
            taskId: NodeId.make("task:pending-mismatch"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Pending mismatch"),
            text: TrimmedNonEmptyString.make("Pending mismatch body"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId: peerSession,
              wake: pendingWake,
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
              generation: PositiveInt.make(1),
            }),
          );
          const mismatchThreadErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId: peerSession,
              wake: pendingWake,
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA2 },
              generation: PositiveInt.make(1),
            }),
          );
          expect(mismatchThreadErr.reason).toBe("request_conflict");
          const mismatchProjectErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId: peerSession,
              wake: pendingWake,
              target: {
                environmentId: HOME_ENV,
                projectId: ProjectId.make("project:other"),
                threadId: tA1,
              },
              generation: PositiveInt.make(1),
            }),
          );
          expect(mismatchProjectErr.reason).toBe("request_conflict");

          // 2. Fix #2: cancelInboundWake on an absent row persists a generation-scoped fence and returns fenced=true.
          //    A delayed deliver at <= fencedGeneration is rejected WITHOUT dispatching!
          const fenceKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-src-2"),
            eventKind: "completion",
            subjectId: "task:delayed-fence",
            terminalOccurrence: "settled",
          });
          const fenceWake: SupervisorWakePayload = {
            eventKey: fenceKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-src-2") },
            kind: "completion",
            taskId: NodeId.make("task:delayed-fence"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Delayed wake"),
            text: TrimmedNonEmptyString.make("Should be fenced on gen 1"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          const cancelAbsent = yield* delivery.cancelInboundWake({
            peerSessionId: peerSession,
            eventKey: fenceKey,
            expectedGeneration: PositiveInt.make(1),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
            reason: "transfer",
          });
          expect(cancelAbsent.status).toBe("not_found");
          expect(cancelAbsent.fenced).toBe(true);

          // Delayed gen 1 delivery arrives AFTER transfer cancel -> rejected without dispatching!
          const delayedGen1 = yield* delivery.receiveInboundWake({
            peerSessionId: peerSession,
            wake: fenceWake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
            generation: PositiveInt.make(1),
          });
          expect(delayedGen1.status).toBe("cancelled");
          expect((yield* projections.getThreadRecords(tA1, ["messages"])).messages).toHaveLength(0);

          // 3. Fix #3 (A -> B -> A): Returning to Host A at gen 3 > 1 after a `transfer` cancellation IS admitted!
          yield* seedActiveRun(tA2, RunId.make("run:a2-busy"), MessageId.make("msg:a2-busy"));
          const returnKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-src-3"),
            eventKind: "completion",
            subjectId: "task:aba-return",
            terminalOccurrence: "settled",
          });
          const returnWake: SupervisorWakePayload = {
            eventKey: returnKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-src-3") },
            kind: "completion",
            taskId: NodeId.make("task:aba-return"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("ABA wake"),
            text: TrimmedNonEmptyString.make("Delivered on return to Host A at gen 3"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          const g1Queued = yield* delivery.receiveInboundWake({
            peerSessionId: peerSession,
            wake: returnWake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA2 },
            generation: PositiveInt.make(1),
          });
          expect(g1Queued.status).toBe("queued");

          const transferCancel = yield* delivery.cancelInboundWake({
            peerSessionId: peerSession,
            eventKey: returnKey,
            expectedGeneration: PositiveInt.make(1),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA2 },
            reason: "transfer",
          });
          expect(transferCancel.status).toBe("cancelled");
          expect(transferCancel.fenced).toBe(true);
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling', cancellation_kind = 'transfer', cancel_requested_at = '2026-12-30T00:00:00.000Z' WHERE event_key = ${inboundSupervisorWakeRowKey(peerSession, returnKey)}`;

          // Returning at gen 3 > 1 onto idle tA1 succeeds cleanly!
          const g3Returned = yield* delivery.receiveInboundWake({
            peerSessionId: peerSession,
            wake: returnWake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
            generation: PositiveInt.make(3),
          });
          expect(["queued", "observed"]).toContain(g3Returned.status);
          expect(g3Returned.claimedGeneration).toBe(3);
          expect(
            (yield* projections.getThreadRecords(tA1, ["messages"])).messages.some((m) =>
              m.text.includes("Delivered on return to Host A at gen 3"),
            ),
          ).toBe(true);

          // Whereas a `final` cancellation permanently blocks even higher generations!
          const finalKey = supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: ThreadId.make("thread:remote-src-3"),
            eventKind: "question",
            subjectId: "req:final-block",
            terminalOccurrence: "pending",
          });
          const finalWake: SupervisorWakePayload = {
            eventKey: finalKey,
            recipient: leadRef("lead:remote-home", REMOTE_ENV),
            source: { environmentId: REMOTE_ENV, threadId: ThreadId.make("thread:remote-src-3") },
            kind: "question",
            requestId: RuntimeRequestId.make("req:final-block"),
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Final question"),
            text: TrimmedNonEmptyString.make("Final withdrawn question"),
            createdAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
          };
          yield* delivery.cancelInboundWake({
            peerSessionId: peerSession,
            eventKey: finalKey,
            expectedGeneration: PositiveInt.make(1),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
            reason: "final",
          });
          const higherAfterFinal = yield* delivery.receiveInboundWake({
            peerSessionId: peerSession,
            wake: finalWake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: tA1 },
            generation: PositiveInt.make(5),
          });
          expect(higherAfterFinal.status).toBe("cancelled");
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "covers R1 remote invariants: never markBlocked on uncertain probes, lost gen 1->2 replacement reply escalation, remote lead retirement withdrawal, re-paired link fail-closed unresolved, conditional terminal writes, local question recheck before probe, and edge revalidation suspension",
    () => {
      const REMOTE_A = EnvironmentId.make("env:remote-r1-a");
      let linkLinkedAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      let remoteInspectReachable = true;
      let remoteInspectMode: "auto" | "full-access" = "full-access";
      let deliverBehavior: (
        args: Record<string, unknown>,
      ) => Effect.Effect<LeadWakeDeliverResult, OrchestratorMcpFailure> = () =>
        Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
      let cancelBehavior: (
        args: Record<string, unknown>,
      ) => Effect.Effect<LeadWakeCancelResult, OrchestratorMcpFailure> = () =>
        Effect.succeed({
          status: "cancelled",
          claimedGeneration: PositiveInt.make(1),
          fenced: true,
        });
      const cancelCalls: Array<{
        expectedGeneration: number;
        reason?: LeadWakeCancelReason | undefined;
      }> = [];
      const deliverCalls: Array<{ generation: number; eventKey: string }> = [];

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      );
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-r1-remote" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_A
              ? Option.some<PeerLink>({
                  environmentId: REMOTE_A,
                  label: "Remote A",
                  urls: ["https://remote-a.example"],
                  access: "full-access",
                  linkedAt: linkLinkedAt,
                  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  lastReachedAt: null,
                  lastError: null,
                })
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              if (!remoteInspectReachable) {
                return Effect.fail(
                  PeerMcpClient.PeerTransportFailure.from({
                    kind: "unreachable",
                    label: "Remote A",
                    urls: ["https://remote-a.example"],
                  }),
                );
              }
              const res: LeadTargetInspectResult = {
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: remoteInspectMode,
                interactionMode: "default",
              };
              return Effect.succeed(res as never);
            }
            if (input.tool === "t3_lead_wake_deliver") {
              const wake = input.arguments.wake as { eventKey: string };
              deliverCalls.push({
                generation: input.arguments.generation as number,
                eventKey: wake.eventKey,
              });
              return deliverBehavior(input.arguments) as never;
            }
            if (input.tool === "t3_lead_wake_cancel") {
              cancelCalls.push({
                expectedGeneration: input.arguments.expectedGeneration as number,
                reason: input.arguments.reason as LeadWakeCancelReason | undefined,
              });
              return cancelBehavior(input.arguments) as never;
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(1)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(10)),
        ),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;

          const localTarget = ThreadId.make("thread:r1-local-target");
          const worker = ThreadId.make("thread:r1-worker");
          yield* createThread(localTarget);
          yield* createThread(worker);
          yield* delivery.start();

          // Fix #1: uncertain remote probes never markBlocked even past MAX_DELIVERY_ATTEMPTS.
          const lead1 = leadRef("lead:r1-never-block");
          const remoteT1 = ThreadId.make("thread:r1-remote-t1");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-nb-bind"),
            lead: lead1,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteT1 },
          });
          yield* supervision.dispatch(edge("cmd:r1-adopt", worker, lead1));
          const key1 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:r1-never-block",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key1,
            recipient: lead1,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            taskId: NodeId.make("task:r1-never-block"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Never block"),
            text: TrimmedNonEmptyString.make("Never block body"),
          });
          deliverBehavior = () =>
            Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
          for (let i = 0; i < 15; i += 1) {
            yield* TestClock.adjust(Duration.minutes(6));
            yield* delivery.drain();
          }
          const after15 = yield* delivery.getDelivery(key1);
          expect(after15?.state).toBe("dispatched");
          expect(after15?.attemptCount).toBeGreaterThanOrEqual(15);
          deliverBehavior = () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "runtime_mode_escalation_denied",
                message: "Mode rose",
              }),
            );
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key1))?.state).toBe("dispatched");

          // Fix #6: re-pairing the peer link while a remote claim is outstanding fails closed to unresolved.
          deliverCalls.length = 0;
          cancelCalls.length = 0;
          linkLinkedAt = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          const afterRepair = yield* delivery.getDelivery(key1);
          expect(afterRepair?.state).toBe("unresolved");
          expect(deliverCalls).toHaveLength(0);
          expect(cancelCalls).toHaveLength(0);
          // Rotating lead1 does NOT auto-unblock 'unresolved'!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-nb-rotate"),
            lead: lead1,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteT1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localTarget },
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key1))?.state).toBe("unresolved");

          // Fix #4: lost replacement reply on same-peer gen 1->2 followed by cross-env rotation to local.
          const lead4 = leadRef("lead:r1-lost-replace");
          const r4t1 = ThreadId.make("thread:r4-t1");
          const r4t2 = ThreadId.make("thread:r4-t2");
          const local4 = ThreadId.make("thread:r4-local");
          yield* createThread(local4);
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r4-b1"),
            lead: lead4,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r4t1 },
          });
          yield* supervision.dispatch(edge("cmd:r4-adopt", worker, lead4, lead1, 1));
          const key4 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:r4-lost-replace",
            terminalOccurrence: "settled",
          });
          deliverBehavior = (args) =>
            Effect.succeed({
              status: "queued",
              deliveryReceiptId: TrimmedNonEmptyString.make(`msg:r4:g${args.generation}`),
              claimedGeneration: PositiveInt.make(args.generation as number),
            });
          yield* delivery.enqueueWake({
            eventKey: key4,
            recipient: lead4,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            taskId: NodeId.make("task:r4-lost-replace"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Lost replace"),
            text: TrimmedNonEmptyString.make("Lost replace transferred to local4"),
          });
          yield* delivery.drain();

          // Rotate same-peer gen 1 -> gen 2; peer commits gen 2 internally, but reply is LOST!
          deliverBehavior = () =>
            Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r4-b2"),
            lead: lead4,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: r4t1 },
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r4t2 },
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key4))?.state).toBe("superseding");
          expect((yield* delivery.getDelivery(key4))?.claimedGeneration).toBe(1);

          // Rotate next to local4 (gen 3); peer holds gen 2, rejects gen 1 with superseded(2) and accepts gen 2!
          cancelCalls.length = 0;
          cancelBehavior = (args) => {
            const expGen = args.expectedGeneration as number;
            if (expGen < 2) {
              return Effect.succeed({
                status: "superseded",
                claimedGeneration: PositiveInt.make(2),
              });
            }
            return Effect.succeed({
              status: "cancelled",
              claimedGeneration: PositiveInt.make(2),
              fenced: true,
            });
          };
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r4-b3"),
            lead: lead4,
            role: "lead",
            expectedGeneration: PositiveInt.make(2),
            expectedThread: { environmentId: REMOTE_A, threadId: r4t2 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: local4 },
          });
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          expect(
            cancelCalls.some((c) => c.expectedGeneration === 2 && c.reason === "transfer"),
          ).toBe(true);
          const afterR4 = yield* delivery.getDelivery(key4);
          expect(["dispatched", "acknowledged"]).toContain(afterR4?.state);
          expect(afterR4?.claimedTargetThreadId).toBe(local4);
          expect(afterR4?.claimedGeneration).toBe(3);
          yield* supervision.dispatch(edge("cmd:r4-det", worker, null, lead4, 2));

          // Fix #2 & #5: unfenced not_found rejected, and retiring remote lead withdraws queued wake.
          const lead5 = leadRef("lead:r1-retire-remote");
          const r5t1 = ThreadId.make("thread:r5-t1");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r5-b1"),
            lead: lead5,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r5t1 },
          });
          const key5 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:r5-retire",
            terminalOccurrence: "settled",
          });
          deliverBehavior = () =>
            Effect.succeed({
              status: "queued",
              deliveryReceiptId: TrimmedNonEmptyString.make("msg:r5:g1"),
              claimedGeneration: PositiveInt.make(1),
            });
          yield* delivery.enqueueWake({
            eventKey: key5,
            recipient: lead5,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            taskId: NodeId.make("task:r5-retire"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Retire remote wake"),
            text: TrimmedNonEmptyString.make("Retire remote wake body"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key5))?.state).toBe("dispatched");

          // Retire lead5 -> activeBinding === null; unfenced not_found MUST NOT release claim; fenced cancelled withdraws & defers to pending!
          deliverCalls.length = 0;
          cancelCalls.length = 0;
          cancelBehavior = () => Effect.succeed({ status: "not_found", claimedGeneration: null });
          yield* supervision.dispatch({
            type: "lead.retire",
            commandId: CommandId.make("cmd:r5-retire"),
            lead: lead5,
            expectedGeneration: PositiveInt.make(1),
          });
          yield* delivery.drain();
          // Must NEVER call t3_lead_wake_deliver against retired target!
          expect(deliverCalls).toHaveLength(0);
          expect(cancelCalls.some((c) => c.reason === "transfer")).toBe(true);
          expect((yield* delivery.getDelivery(key5))?.state).toBe("dispatched");

          cancelBehavior = () =>
            Effect.succeed({
              status: "cancelled",
              claimedGeneration: PositiveInt.make(1),
              fenced: true,
            });
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key5))?.state).toBe("pending");

          // Fix #7: concurrent rotation during in-flight old-gen refusal proceeds to the new target.
          const lead7 = leadRef("lead:r1-concurrent-refusal");
          const r7t1 = ThreadId.make("thread:r7-t1");
          const local7 = ThreadId.make("thread:r7-local");
          yield* createThread(local7);
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r7-b1"),
            lead: lead7,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r7t1 },
          });
          const key7 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:r7-race",
            terminalOccurrence: "settled",
          });
          const inFlightStarted = yield* Deferred.make<void>();
          const releaseRefusal = yield* Deferred.make<void>();
          deliverBehavior = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(inFlightStarted, undefined);
              yield* Deferred.await(releaseRefusal);
              return {
                status: "blocked" as const,
                deliveryReceiptId: null,
                claimedGeneration: PositiveInt.make(1),
                detail: TrimmedNonEmptyString.make("Old remote thread deleted"),
              };
            });
          yield* delivery.enqueueWake({
            eventKey: key7,
            recipient: lead7,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "completion",
            taskId: NodeId.make("task:r7-race"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Race refusal"),
            text: TrimmedNonEmptyString.make("Should proceed to local7 despite old refusal"),
          });
          const drainFiber = yield* Effect.forkChild(delivery.drain());
          yield* Deferred.await(inFlightStarted);

          // Rotate lead7 to local7 WHILE gen-1 remote call is still in flight!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r7-b2"),
            lead: lead7,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: r7t1 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: local7 },
          });
          yield* Deferred.succeed(releaseRefusal, undefined);
          yield* Fiber.join(drainFiber);
          yield* delivery.drain();
          const after7 = yield* delivery.getDelivery(key7);
          expect(["dispatched", "acknowledged"]).toContain(after7?.state);
          expect(after7?.claimedTargetThreadId).toBe(local7);

          // Fix #12: resolved local question transitions remote claim to cancelling before probing.
          const lead12 = leadRef("lead:r1-q-recheck");
          const r12t1 = ThreadId.make("thread:r12-t1");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r12-b1"),
            lead: lead12,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r12t1 },
          });
          const now = yield* DateTime.now;
          const req12 = RuntimeRequestId.make("req:r12-resolved-before-probe");
          yield* eventSink.write({
            events: [
              {
                id: "ev:r12-pending" as never,
                type: "runtime-request.updated",
                threadId: worker,
                occurredAt: now,
                payload: {
                  id: req12,
                  nodeId: NodeId.make("node:r12"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:r12"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          const key12 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "question",
            subjectId: req12,
            terminalOccurrence: "pending",
          });
          deliverBehavior = () =>
            Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
          yield* delivery.enqueueWake({
            eventKey: key12,
            recipient: lead12,
            source: { environmentId: HOME_ENV, threadId: worker },
            kind: "question",
            requestId: req12,
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Q12"),
            text: TrimmedNonEmptyString.make("Q12 body"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key12))?.state).toBe("dispatched");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'superseding', pending_retarget_json = ${JSON.stringify({ generation: 2, target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: "thread:r12-t2" } })} WHERE event_key = ${key12}`;

          // Resolve request directly in projection (simulating resolution missed during downtime).
          yield* eventSink.write({
            events: [
              {
                id: "ev:r12-resolved" as never,
                type: "runtime-request.updated",
                threadId: worker,
                occurredAt: now,
                payload: {
                  id: req12,
                  nodeId: NodeId.make("node:r12"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "resolved",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:r12"),
                  },
                  createdAt: now,
                  resolvedAt: now,
                },
              },
            ],
          });
          deliverCalls.length = 0;
          cancelCalls.length = 0;
          cancelBehavior = () =>
            Effect.succeed({
              status: "cancelled",
              claimedGeneration: PositiveInt.make(1),
              fenced: true,
            });
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          expect(deliverCalls).toHaveLength(0);
          expect(cancelCalls.some((c) => c.reason === "final")).toBe(true);
          expect((yield* delivery.getDelivery(key12))?.state).toBe("cancelled");

          // Fix #8: suspend wake delivery while source worker edge has revalidationPending=true.
          const lead8 = leadRef("lead:r1-reval-suspend");
          const r8t1 = ThreadId.make("thread:r8-t1");
          const worker8 = ThreadId.make("thread:r8-worker");
          yield* engine.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create-r8-worker"),
            threadId: worker8,
            projectId: PROJECT_A,
            title: "Worker 8",
            modelSelection,
            runtimeMode: "auto",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          remoteInspectMode = "auto";
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r8-b1"),
            lead: lead8,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r8t1 },
          });
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:r8-adopt"),
            child: workerSubject(worker8),
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead8,
          });
          // Promote worker8 while REMOTE_A is unreachable -> edge marked revalidationPending=true!
          remoteInspectReachable = false;
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:r8-promote"),
            threadId: worker8,
            runtimeMode: "full-access",
          });
          yield* supervision.revalidateThreadModes(worker8);

          const key8 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker8,
            eventKind: "completion",
            subjectId: "task:r8-suspended",
            terminalOccurrence: "settled",
          });
          deliverCalls.length = 0;
          yield* delivery.enqueueWake({
            eventKey: key8,
            recipient: lead8,
            source: { environmentId: HOME_ENV, threadId: worker8 },
            kind: "completion",
            taskId: NodeId.make("task:r8-suspended"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Suspended wake"),
            text: TrimmedNonEmptyString.make("Must NOT deliver while revalidation is pending"),
          });
          yield* delivery.drain();
          expect(deliverCalls).toHaveLength(0);
          expect((yield* delivery.getDelivery(key8))?.state).toBe("pending");
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'dispatched', claimed_generation = 1, claimed_target_environment_id = ${REMOTE_A}, claimed_target_project_id = ${PROJECT_A}, claimed_target_thread_id = ${r8t1}, next_retry_at = NULL WHERE event_key = ${key8}`;
          yield* delivery.drain();
          expect(deliverCalls).toHaveLength(0);

          // Once REMOTE_A recovers in 'auto' mode (< worker8's 'full-access'), revalidation detaches edge and cancels wake!
          remoteInspectReachable = true;
          yield* TestClock.adjust(Duration.minutes(6));
          yield* delivery.drain();
          yield* delivery.drain();
          expect(deliverCalls).toHaveLength(0);
          expect((yield* delivery.getDelivery(key8))?.state).toBe("cancelled");
          expect((yield* supervision.getEdgeForSubject(workerSubject(worker8)))?.parent).toBeNull();

          // Ordinary worker detachment (no mode violation) preserves an already-admitted remote completion across probe!
          const workerDet = ThreadId.make("thread:r8-ordinary-detach");
          yield* createThread(workerDet);
          const leadDet = leadRef("lead:r8-ordinary-detach");
          const rDet = ThreadId.make("thread:r8-det-t1");
          remoteInspectMode = "full-access";
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r8-det-bind"),
            lead: leadDet,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: rDet },
          });
          yield* supervision.dispatch(edge("cmd:r8-det-adopt", workerDet, leadDet));
          const keyDet = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerDet,
            eventKind: "completion",
            subjectId: "task:r8-ordinary-detach",
            terminalOccurrence: "settled",
          });
          deliverBehavior = () =>
            Effect.succeed({
              status: "queued" as const,
              deliveryReceiptId: TrimmedNonEmptyString.make("msg:r8-det-queued"),
              claimedGeneration: PositiveInt.make(1),
            });
          yield* delivery.enqueueWake({
            eventKey: keyDet,
            recipient: leadDet,
            source: { environmentId: HOME_ENV, threadId: workerDet },
            kind: "completion",
            taskId: NodeId.make("task:r8-ordinary-detach"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Admitted before user detach"),
            text: TrimmedNonEmptyString.make("Must NOT be cancelled by ordinary detach"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(keyDet))?.state).toBe("dispatched");
          // User detaches workerDet ordinarily -> probe confirms observed instead of cancelling!
          yield* supervision.dispatch(edge("cmd:r8-det-user", workerDet, null, leadDet, 1));
          deliverBehavior = () =>
            Effect.succeed({
              status: "observed" as const,
              deliveryReceiptId: TrimmedNonEmptyString.make("msg:r8-det-queued"),
              claimedGeneration: PositiveInt.make(1),
            });
          yield* TestClock.adjust(Duration.minutes(15));
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(keyDet))?.state).toBe("acknowledged");
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "preserves uncertain remote claims and completes cross-env transfer cleanly across a full service restart over a shared SQLite file",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fs.makeTempDirectoryScoped({
            prefix: "supervisor-delivery-restart-",
          });
          const dbPath = path.join(tempDir, "state.sqlite");

          const REMOTE_A = EnvironmentId.make("env:remote-restart-a");
          const remoteT1 = ThreadId.make("thread:restart-remote-t1");
          const localTarget = ThreadId.make("thread:restart-local-target");
          const worker = ThreadId.make("thread:restart-worker");
          const lead = leadRef("lead:restart-test");
          const wakeKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:restart-1",
            terminalOccurrence: "settled",
          });

          let deliverShouldFail = true;
          let cancelOutcome: "replyLost" | "retained" | "cancelled" = "replyLost";

          const makeRestartLayer = () => {
            const layerDatabase = SqlitePersistence.layerFromPath(dbPath).pipe(
              Layer.provide(NodeServices.layer),
            );
            const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(HOME_ENV),
            });
            const layerProjection = ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            );
            const layerHarness = ProviderReplayHarness.layerWithRegistry(
              { name: "supervisor-delivery-restart" },
              ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            );
            const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
              disabled: undefined,
              get: (envId: EnvironmentId) =>
                Effect.succeed(
                  envId === REMOTE_A
                    ? Option.some<PeerLink>({
                        environmentId: REMOTE_A,
                        label: "Remote A",
                        urls: ["https://remote-a.example"],
                        access: "full-access",
                        linkedAt: DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
                        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                        lastReachedAt: null,
                        lastError: null,
                      })
                    : Option.none(),
                ),
            } as unknown as PeerLinks.PeerLinks["Service"]);
            const layerPeerMcp = Layer.succeed(
              PeerMcpClient.PeerMcpClient,
              PeerMcpClient.PeerMcpClient.of({
                call: (input) => {
                  if (input.tool === "t3_lead_target_inspect") {
                    const res: LeadTargetInspectResult = {
                      exists: true,
                      active: true,
                      projectId: PROJECT_A,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    };
                    return Effect.succeed(res as never);
                  }
                  if (input.tool === "t3_lead_wake_deliver") {
                    if (deliverShouldFail) {
                      return Effect.fail(
                        PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }),
                      );
                    }
                    const res: LeadWakeDeliverResult = {
                      status: "queued",
                      deliveryReceiptId: TrimmedNonEmptyString.make("msg:restart-g1"),
                      claimedGeneration: PositiveInt.make(1),
                    };
                    return Effect.succeed(res as never);
                  }
                  if (input.tool === "t3_lead_wake_cancel") {
                    if (cancelOutcome === "replyLost") {
                      return Effect.fail(
                        PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }),
                      );
                    }
                    if (cancelOutcome === "retained") {
                      const res: LeadWakeCancelResult = {
                        status: "retained",
                        claimedGeneration: PositiveInt.make(1),
                      };
                      return Effect.succeed(res as never);
                    }
                    const res: LeadWakeCancelResult = {
                      status: "cancelled",
                      claimedGeneration: PositiveInt.make(1),
                      fenced: true,
                    };
                    return Effect.succeed(res as never);
                  }
                  return Effect.die(`Unexpected tool ${input.tool}`);
                },
              }),
            );
            const layerBase = Layer.mergeAll(
              layerDatabase,
              layerIdentity,
              layerProjection,
              layerHarness,
              layerPeerLinks,
              layerPeerMcp,
            );
            const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
            return SupervisorDelivery.layer.pipe(
              Layer.provideMerge(layerLead),
              Layer.provide(
                Layer.succeed(
                  SupervisorDelivery.SupervisorDeliveryRetryBaseDelay,
                  Duration.millis(10),
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  SupervisorDelivery.SupervisorDeliveryDrainInterval,
                  Duration.minutes(10),
                ),
              ),
            );
          };

          // Instance 1: uncertain send + rotate to localTarget + uncertain cancel, then tear down.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const supervision = yield* LeadSupervision.LeadSupervision;
              const delivery = yield* SupervisorDelivery.SupervisorDelivery;
              yield* createThread(localTarget);
              yield* createThread(worker);
              yield* delivery.start();

              yield* supervision.dispatch({
                type: "lead.bind",
                commandId: CommandId.make("cmd:rst-b1"),
                lead,
                role: "lead",
                expectedGeneration: null,
                expectedThread: null,
                target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteT1 },
              });
              yield* delivery.enqueueWake({
                eventKey: wakeKey,
                recipient: lead,
                source: { environmentId: HOME_ENV, threadId: worker },
                kind: "completion",
                taskId: NodeId.make("task:restart-1"),
                terminalOccurrence: TrimmedNonEmptyString.make("settled"),
                summary: TrimmedNonEmptyString.make("Restart test"),
                text: TrimmedNonEmptyString.make(
                  "Survives full process restart without duplicates",
                ),
              });
              deliverShouldFail = true;
              yield* delivery.drain();
              expect((yield* delivery.getDelivery(wakeKey))?.state).toBe("dispatched");

              // Rotate to localTarget -> transitions to 'superseding'; cancel fails with replyLost.
              yield* supervision.dispatch({
                type: "lead.bind",
                commandId: CommandId.make("cmd:rst-b2"),
                lead,
                role: "lead",
                expectedGeneration: PositiveInt.make(1),
                expectedThread: { environmentId: REMOTE_A, threadId: remoteT1 },
                target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localTarget },
              });
              cancelOutcome = "replyLost";
              yield* delivery.drain();
              const beforeShutdown = yield* delivery.getDelivery(wakeKey);
              expect(beforeShutdown?.state).toBe("superseding");
              expect(beforeShutdown?.claimedGeneration).toBe(1);
            }).pipe(Effect.provide(makeRestartLayer())),
          );

          // Instance 2: rebuild LeadSupervision + SupervisorDelivery over the same SQLite file.
          yield* TestClock.adjust(Duration.seconds(10));
          cancelOutcome = "retained";
          yield* Effect.scoped(
            Effect.gen(function* () {
              const delivery = yield* SupervisorDelivery.SupervisorDelivery;
              const projections = yield* ProjectionStore.ProjectionStoreV2;

              // Startup recovery runs drain() while cancel is still 'retained':
              // MUST preserve 'superseding' claim at gen 1 and emit ZERO messages on localTarget!
              yield* delivery.start();
              const afterRestartRetained = yield* delivery.getDelivery(wakeKey);
              expect(afterRestartRetained?.state).toBe("superseding");
              expect(afterRestartRetained?.claimedGeneration).toBe(1);
              expect(
                (yield* projections.getThreadRecords(localTarget, ["messages"])).messages,
              ).toHaveLength(0);

              // Once remote cancel confirms 'cancelled', transfer completes to localTarget with exactly 1 message!
              yield* TestClock.adjust(Duration.seconds(10));
              cancelOutcome = "cancelled";
              yield* delivery.drain();
              const afterTransfer = yield* delivery.getDelivery(wakeKey);
              expect(["dispatched", "acknowledged"]).toContain(afterTransfer?.state);
              expect(afterTransfer?.claimedTargetThreadId).toBe(localTarget);
              expect(afterTransfer?.claimedGeneration).toBe(2);
              expect(
                (yield* projections.getThreadRecords(localTarget, ["messages"])).messages.filter(
                  (m) => m.text.includes("Survives full process restart without duplicates"),
                ),
              ).toHaveLength(1);
            }).pipe(Effect.provide(makeRestartLayer())),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "P1 #1: atomically invalidates pending and queued wakes on mode-violation detach (preserving user detach) and never bypasses getSupervisorForThread lookup errors",
    () => {
      let failSupervisorLookup = false;
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-p1-mode-detach" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerBase = Layer.mergeAll(layerDatabase, layerIdentity, layerProjection, layerHarness);
      const layerLeadRaw = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerLeadWrapped = Layer.effect(
        LeadSupervision.LeadSupervision,
        Effect.gen(function* () {
          const inner = yield* LeadSupervision.LeadSupervision;
          return LeadSupervision.LeadSupervision.of({
            ...inner,
            getSupervisorForThread: (ref) =>
              failSupervisorLookup
                ? Effect.fail(
                    new LeadSupervisionError({
                      reason: "persistence_error",
                      detail: TrimmedNonEmptyString.make("Simulated supervision lookup failure"),
                    }),
                  )
                : inner.getSupervisorForThread(ref),
          });
        }),
      ).pipe(Layer.provide(layerLeadRaw));
      const layerAllLead = Layer.mergeAll(layerBase, layerLeadWrapped);
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerAllLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(10)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(5)),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const autoLeadThread = ThreadId.make("thread:p1-auto-lead");
          const workerPromote = ThreadId.make("thread:p1-worker-promote");
          const workerUserDetach = ThreadId.make("thread:p1-worker-user-detach");
          const workerLookupErr = ThreadId.make("thread:p1-worker-lookup-err");

          for (const [id, title] of [
            [autoLeadThread, "Auto Lead"],
            [workerPromote, "Worker Promote"],
            [workerUserDetach, "Worker User Detach"],
            [workerLookupErr, "Worker Lookup Err"],
          ] as const) {
            yield* engine.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`cmd:create-${id}`),
              threadId: id,
              projectId: PROJECT_A,
              title,
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
          }

          yield* delivery.start();
          const lead = leadRef("lead:p1-auto");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p1-bind"),
            lead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: autoLeadThread },
          });
          yield* supervision.dispatch(edge("cmd:p1-adopt-1", workerPromote, lead));
          yield* supervision.dispatch(edge("cmd:p1-adopt-2", workerUserDetach, lead));
          yield* supervision.dispatch(edge("cmd:p1-adopt-3", workerLookupErr, lead));

          // Put a real active run on autoLeadThread (via message.dispatch with runEffectWorker: false)
          // so subsequent supervisor wakes queue behind it cleanly.
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:p1-lead-busy"),
            threadId: autoLeadThread,
            messageId: MessageId.make("msg:p1-lead-busy"),
            text: "Keep auto lead busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          // 1. Enqueue queued wake + pending wake for workerPromote.
          const queuedKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerPromote,
            eventKind: "completion",
            subjectId: "task:p1-queued",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: queuedKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: workerPromote },
            kind: "completion",
            taskId: NodeId.make("task:p1-queued"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Queued wake"),
            text: TrimmedNonEmptyString.make("Must be cancelled on mode violation"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(queuedKey))?.state).toBe("dispatched");

          // Configure failure mock BEFORE enqueueWake so background drain never races test setup.
          failSupervisorLookup = true;
          const pendingKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerPromote,
            eventKind: "completion",
            subjectId: "task:p1-pending",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: pendingKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: workerPromote },
            kind: "completion",
            taskId: NodeId.make("task:p1-pending"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Pending wake"),
            text: TrimmedNonEmptyString.make("Must be cancelled atomically before drain"),
          });
          failSupervisorLookup = false;

          // Promote workerPromote above autoLeadThread -> revalidateThreadModes detaches AND cancels BOTH wakes!
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:p1-promote"),
            threadId: workerPromote,
            runtimeMode: "full-access",
          });
          const detached = yield* supervision.revalidateThreadModes(workerPromote);
          expect(detached).toHaveLength(1);
          expect((yield* delivery.getDelivery(pendingKey))?.state).toBe("cancelled");
          expect((yield* delivery.getDelivery(queuedKey))?.state).toBe("cancelled");

          // Drain must NOT dispatch either invalidated wake!
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(pendingKey))?.state).toBe("cancelled");
          const leadMsgsAfterPromote = (yield* projections.getThreadRecords(autoLeadThread, [
            "messages",
          ])).messages;
          expect(
            leadMsgsAfterPromote.some((m) =>
              m.text.includes("Must be cancelled atomically before drain"),
            ),
          ).toBe(false);

          // 2. Ordinary user-initiated detach preserves already-admitted pending wakes!
          const userDetachKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerUserDetach,
            eventKind: "completion",
            subjectId: "task:p1-user-detach",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: userDetachKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: workerUserDetach },
            kind: "completion",
            taskId: NodeId.make("task:p1-user-detach"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("User detach wake"),
            text: TrimmedNonEmptyString.make("Preserved across ordinary user detach"),
          });
          yield* supervision.dispatch(edge("cmd:p1-user-detach", workerUserDetach, null, lead, 1));
          yield* delivery.drain();
          expect(["dispatched", "acknowledged"]).toContain(
            (yield* delivery.getDelivery(userDetachKey))?.state,
          );

          // 3. Lookup error from getSupervisorForThread NEVER converts to null / bypasses gate or cancels wake!
          // Configure failure mock BEFORE enqueueWake so background drain never races test setup.
          failSupervisorLookup = true;
          const lookupErrKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerLookupErr,
            eventKind: "completion",
            subjectId: "task:p1-lookup-err",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: lookupErrKey,
            recipient: lead,
            source: { environmentId: HOME_ENV, threadId: workerLookupErr },
            kind: "completion",
            taskId: NodeId.make("task:p1-lookup-err"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Lookup error wake"),
            text: TrimmedNonEmptyString.make("Must wait with backoff on lookup error"),
          });
          yield* delivery.drain();
          const afterErr = yield* delivery.getDelivery(lookupErrKey);
          expect(afterErr?.state).toBe("pending");
          expect(afterErr?.nextRetryAt).not.toBeNull();
          expect(afterErr?.lastError).toContain("verify supervision edge");

          // Once lookup recovers and backoff elapses, wake delivers cleanly!
          failSupervisorLookup = false;
          yield* TestClock.adjust(Duration.seconds(10));
          yield* delivery.drain();
          expect(["dispatched", "acknowledged"]).toContain(
            (yield* delivery.getDelivery(lookupErrKey))?.state,
          );
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "P1 #2: persists cancel_requested_generation before side effects so interrupted transfer cancellation blocks delayed higher-gen delivery",
    () => {
      const layer = makeTestLayer();
      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;

          const t1 = ThreadId.make("thread:p1-2-t1");
          const t2 = ThreadId.make("thread:p1-2-t2");
          yield* createThread(t1);
          yield* createThread(t2);

          // Keep T1 busy via real message.dispatch so gen-1 inbound wake stays queued.
          const now = yield* DateTime.now;
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:p1-2-busy"),
            threadId: t1,
            messageId: MessageId.make("msg:p1-2-busy"),
            text: "Keep T1 busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          const peerSessionId = "peer-session-p1-2";
          const remoteEnv = EnvironmentId.make("env:remote-sender-p1-2");
          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: remoteEnv,
            sourceThreadId: ThreadId.make("thread:remote-w-p1-2"),
            eventKind: "completion",
            subjectId: "task:p1-2-crash",
            terminalOccurrence: "settled",
          });
          const wake: SupervisorWakePayload = {
            eventKey,
            recipient: { homeEnvironmentId: remoteEnv, leadId: LeadId.make("lead:p1-2") },
            source: {
              environmentId: remoteEnv,
              threadId: ThreadId.make("thread:remote-w-p1-2"),
            },
            kind: "completion",
            taskId: NodeId.make("task:p1-2-crash"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Transfer fence crash test"),
            text: TrimmedNonEmptyString.make("Delayed gen 2 must NOT dispatch after cancel"),
            createdAt: IsoDateTime.make(DateTime.formatIso(now)),
          };

          // 1. Admit gen 1 on T1 (queued behind busyRunId).
          const g1 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(g1.status).toBe("queued");

          // 2. Simulate interrupted transfer cancel for expectedGeneration=2:
          // markCancelling persisted state='cancelling', cancellation_kind='transfer', cancel_requested_generation=2,
          // and cancelled the queued run, then CRASHED before inserting into shuv_supervisor_inbound_fences!
          const cancelRes = yield* delivery.cancelInboundWake({
            peerSessionId,
            eventKey,
            expectedGeneration: PositiveInt.make(2),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            reason: "transfer",
          });
          expect(cancelRes.status).toBe("cancelled");
          expect(cancelRes.fenced).toBe(true);

          const rowKey = inboundSupervisorWakeRowKey(peerSessionId, eventKey);
          const nowIso = DateTime.formatIso(now);
          yield* sql`DELETE FROM shuv_supervisor_inbound_fences WHERE row_key = ${rowKey}`;
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'cancelling',
              cancellation_kind = 'transfer',
              cancel_requested_at = ${nowIso},
              cancel_requested_generation = 2
            WHERE event_key = ${rowKey}
          `;

          // 3. Delayed gen-2 delivery arrives during cancelling recovery:
          // MUST honor max(claimed_generation=1, cancel_requested_generation=2) = 2, write fence=2, and return cancelled!
          const delayedG2 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
            generation: PositiveInt.make(2),
          });
          expect(delayedG2.status).toBe("cancelled");
          expect(delayedG2.claimedGeneration).toBe(2);
          expect((yield* projections.getThreadRecords(t2, ["messages"])).messages).toHaveLength(0);

          const fenceRows = yield* sql<{
            readonly fenced_generation: number;
            readonly reason: string;
          }>`SELECT fenced_generation, reason FROM shuv_supervisor_inbound_fences WHERE row_key = ${rowKey}`;
          expect(fenceRows).toEqual([{ fenced_generation: 2, reason: "transfer" }]);

          // 4. Genuine strictly-higher gen-3 return to this host dispatches cleanly!
          const g3 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
            generation: PositiveInt.make(3),
          });
          expect(["queued", "observed"]).toContain(g3.status);
          expect(g3.claimedGeneration).toBe(3);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "P1 #3: bounds t3_lead_wake_deliver and t3_lead_wake_cancel per-call so hung peers never stall drain or lifecycle cancellation",
    () => {
      const REMOTE_HUNG = EnvironmentId.make("env:remote-hung");
      const REMOTE_Q = EnvironmentId.make("env:remote-cancel-hung");
      let hangDeliverOn: EnvironmentId | null = REMOTE_HUNG;
      let hangCancelOn: EnvironmentId | null = null;

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-p1-timeout" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const makePeerLink = (envId: EnvironmentId): PeerLink => ({
        environmentId: envId,
        label: `Peer ${envId}`,
        urls: [`https://${envId}.example`],
        access: "full-access",
        linkedAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
        expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
        lastReachedAt: null,
        lastError: null,
      });
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_HUNG || envId === REMOTE_Q
              ? Option.some(makePeerLink(envId))
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              const res: LeadTargetInspectResult = {
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: "full-access",
                interactionMode: "default",
              };
              return Effect.succeed(res as never);
            }
            if (input.tool === "t3_lead_wake_deliver") {
              if (input.environmentId === hangDeliverOn) {
                return Effect.never;
              }
              const res: LeadWakeDeliverResult = {
                status: "queued",
                deliveryReceiptId: TrimmedNonEmptyString.make("msg:remote-q-ok"),
                claimedGeneration: PositiveInt.make(1),
              };
              return Effect.succeed(res as never);
            }
            if (input.tool === "t3_lead_wake_cancel") {
              if (input.environmentId === hangCancelOn) {
                return Effect.never;
              }
              const res: LeadWakeCancelResult = {
                status: "cancelled",
                claimedGeneration: PositiveInt.make(1),
                fenced: true,
              };
              return Effect.succeed(res as never);
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.LeadSupervisionRemoteCallTimeout, Duration.millis(50)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(10)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(5)),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;

          const localTarget = ThreadId.make("thread:p1-3-local-lead");
          const w1 = ThreadId.make("thread:p1-3-w1");
          const w2 = ThreadId.make("thread:p1-3-w2");
          yield* createThread(localTarget);
          yield* createThread(w1);
          yield* createThread(w2);

          const hungLead = leadRef("lead:p1-3-hung");
          const localLead = leadRef("lead:p1-3-local");
          const qLead = leadRef("lead:p1-3-q");

          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p1-3-bind-hung"),
            lead: hungLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_HUNG,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:remote-hung-t1"),
            },
          });
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p1-3-bind-local"),
            lead: localLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localTarget },
          });
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p1-3-bind-q"),
            lead: qLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_Q,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:remote-q-t1"),
            },
          });
          yield* supervision.dispatch(edge("cmd:p1-3-adopt-1", w1, hungLead));
          yield* supervision.dispatch(edge("cmd:p1-3-adopt-2", w2, localLead));

          // 1. Enqueue Wake 1 (hung remote deliver) BEFORE Wake 2 (healthy local deliver).
          const key1 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w1,
            eventKind: "completion",
            subjectId: "task:p1-3-hung-1",
            terminalOccurrence: "settled",
          });
          const key2 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w2,
            eventKind: "completion",
            subjectId: "task:p1-3-healthy-2",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key1,
            recipient: hungLead,
            source: { environmentId: HOME_ENV, threadId: w1 },
            kind: "completion",
            taskId: NodeId.make("task:p1-3-hung-1"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Hung peer wake"),
            text: TrimmedNonEmptyString.make("Will time out"),
          });
          yield* delivery.enqueueWake({
            eventKey: key2,
            recipient: localLead,
            source: { environmentId: HOME_ENV, threadId: w2 },
            kind: "completion",
            taskId: NodeId.make("task:p1-3-healthy-2"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Healthy neighbor wake"),
            text: TrimmedNonEmptyString.make("Must deliver despite hung neighbor"),
          });

          const drainFiber = yield* Effect.forkChild(delivery.drain());
          yield* TestClock.adjust(Duration.millis(100));
          yield* Fiber.join(drainFiber);

          // Wake 1 timed out -> claim preserved with backoff; Wake 2 delivered in same drain pass!
          const after1 = yield* delivery.getDelivery(key1);
          expect(after1?.state).toBe("dispatched");
          expect(after1?.nextRetryAt).not.toBeNull();
          expect(after1?.lastError).toContain("timed out");
          expect(["dispatched", "acknowledged"]).toContain(
            (yield* delivery.getDelivery(key2))?.state,
          );
          expect(
            (yield* projections.getThreadRecords(localTarget, ["messages"])).messages.some((m) =>
              m.text.includes("Must deliver despite hung neighbor"),
            ),
          ).toBe(true);

          // 2. Hung t3_lead_wake_cancel during lifecycle runtime-request resolution times out without stalling!
          hangDeliverOn = null;
          const now = yield* DateTime.now;
          const reqId = RuntimeRequestId.make("req:p1-3-cancel-hung");
          const qKey = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w2,
            eventKind: "question",
            subjectId: reqId,
            terminalOccurrence: "pending",
          });
          yield* eventSink.write({
            events: [
              {
                id: "ev:p1-3-req-pending" as never,
                type: "runtime-request.updated",
                threadId: w2,
                occurredAt: now,
                payload: {
                  id: reqId,
                  nodeId: NodeId.make("node:p1-3-rq"),
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: {
                    type: "live",
                    providerSessionId: ProviderSessionId.make("ps:p1-3-rq"),
                  },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
            ],
          });
          yield* delivery.enqueueWake({
            eventKey: qKey,
            recipient: qLead,
            source: { environmentId: HOME_ENV, threadId: w2 },
            kind: "question",
            requestId: reqId,
            terminalOccurrence: TrimmedNonEmptyString.make("pending"),
            summary: TrimmedNonEmptyString.make("Remote question"),
            text: TrimmedNonEmptyString.make("Remote question wake"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(qKey))?.state).toBe("dispatched");

          hangCancelOn = REMOTE_Q;
          const cancelFiber = yield* Effect.forkChild(
            delivery.handleEvent({
              id: "ev:p1-3-req-resolved" as never,
              type: "runtime-request.updated",
              threadId: w2,
              occurredAt: now,
              payload: {
                id: reqId,
                nodeId: NodeId.make("node:p1-3-rq"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "resolved",
                responseCapability: {
                  type: "live",
                  providerSessionId: ProviderSessionId.make("ps:p1-3-rq"),
                },
                createdAt: now,
                resolvedAt: now,
              },
            }),
          );
          yield* TestClock.adjust(Duration.millis(100));
          yield* Fiber.join(cancelFiber);

          const afterCancelTimeout = yield* delivery.getDelivery(qKey);
          expect(afterCancelTimeout?.state).toBe("cancelling");
          expect(afterCancelTimeout?.nextRetryAt).not.toBeNull();
          expect(afterCancelTimeout?.lastError).toContain("timed out");
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "P1 #4: treats failed/interrupted inbound queued runs with startedAt === null as confirmed unobserved so cancel, fencing, and higher-gen replacement succeed",
    () => {
      const layer = makeTestLayer();
      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;

          const t1 = ThreadId.make("thread:p1-4-t1");
          const t2 = ThreadId.make("thread:p1-4-t2");
          yield* createThread(t1);
          yield* createThread(t2);

          const now = yield* DateTime.now;
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:p1-4-busy"),
            threadId: t1,
            messageId: MessageId.make("msg:p1-4-busy"),
            text: "Keep T1 busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          const peerSessionId = "peer-session-p1-4";
          const remoteEnv = EnvironmentId.make("env:remote-sender-p1-4");
          const failQueuedRunBeforeStart = (
            threadId: ThreadId,
            receiptMessageId: string,
            terminalStatus: "failed" | "interrupted",
          ) =>
            Effect.gen(function* () {
              const rec = yield* projections.getThreadRecords(threadId, ["runs"]);
              const run = rec.runs.find((r) => r.userMessageId === receiptMessageId);
              expect(run).toBeDefined();
              yield* eventSink.write({
                events: [
                  {
                    id: `ev:fail-start-${run!.id}` as never,
                    type: "run.updated",
                    threadId,
                    runId: run!.id,
                    occurredAt: now,
                    payload: {
                      ...run!,
                      status: terminalStatus,
                      startedAt: null,
                      queuePosition: null,
                      completedAt: now,
                    },
                  },
                ],
              });
            });

          const makeWake = (subject: string): SupervisorWakePayload => {
            const eventKey = supervisorWakeEventKey({
              sourceEnvironmentId: remoteEnv,
              sourceThreadId: ThreadId.make("thread:remote-w-p1-4"),
              eventKind: "completion",
              subjectId: subject,
              terminalOccurrence: "settled",
            });
            return {
              eventKey,
              recipient: { homeEnvironmentId: remoteEnv, leadId: LeadId.make("lead:p1-4") },
              source: {
                environmentId: remoteEnv,
                threadId: ThreadId.make("thread:remote-w-p1-4"),
              },
              kind: "completion",
              taskId: NodeId.make(subject),
              terminalOccurrence: TrimmedNonEmptyString.make("settled"),
              summary: TrimmedNonEmptyString.make(`Wake ${subject}`),
              text: TrimmedNonEmptyString.make(`Payload ${subject}`),
              createdAt: IsoDateTime.make(DateTime.formatIso(now)),
            };
          };

          // A: failQueuedRunStart -> cancelInboundWake cleanly cancels and fences instead of returning 'retained'!
          const wakeA = makeWake("task:p1-4-cancel");
          const admitA = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeA,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(admitA.status).toBe("queued");
          yield* failQueuedRunBeforeStart(t1, admitA.deliveryReceiptId!, "failed");

          const cancelA = yield* delivery.cancelInboundWake({
            peerSessionId,
            eventKey: wakeA.eventKey,
            expectedGeneration: PositiveInt.make(1),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            reason: "transfer",
          });
          expect(cancelA.status).toBe("cancelled");
          expect(cancelA.fenced).toBe(true);
          const rowKeyA = inboundSupervisorWakeRowKey(peerSessionId, wakeA.eventKey);
          const fenceA = yield* sql<{ readonly fenced_generation: number }>`
            SELECT fenced_generation FROM shuv_supervisor_inbound_fences WHERE row_key = ${rowKeyA}
          `;
          expect(fenceA).toEqual([{ fenced_generation: 1 }]);

          // B: failQueuedRunStart -> same-peer higher-gen replacement cleanly supersedes onto T2!
          const wakeB = makeWake("task:p1-4-replace");
          const admitB = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeB,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(admitB.status).toBe("queued");
          yield* failQueuedRunBeforeStart(t1, admitB.deliveryReceiptId!, "failed");

          const replaceB = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeB,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
            generation: PositiveInt.make(2),
          });
          expect(["queued", "observed"]).toContain(replaceB.status);
          expect(replaceB.claimedGeneration).toBe(2);

          // C: interrupted queued run with startedAt === null -> same-gen probe returns 'blocked' (not 'queued' forever)!
          const wakeC = makeWake("task:p1-4-probe");
          const admitC = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeC,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(admitC.status).toBe("queued");
          yield* failQueuedRunBeforeStart(t1, admitC.deliveryReceiptId!, "interrupted");

          const probeC = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeC,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(probeC.status).toBe("blocked");
          expect(probeC.claimedGeneration).toBe(1);
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "P2 #5: retains previous claimed_generation and pending_retarget_json until replacement admission is confirmed",
    () => {
      const t1 = ThreadId.make("thread:p2-5-t1");
      const t2 = ThreadId.make("thread:p2-5-t2");
      let failT2DispatchOnce = true;
      const t2DispatchCommandIds: Array<string> = [];

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-p2-5-retarget" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerOrchestratorWrapped = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.gen(function* () {
          const inner = yield* Orchestrator.OrchestratorV2;
          return Orchestrator.OrchestratorV2.of({
            ...inner,
            dispatch: (command) => {
              if (command.type === "message.dispatch" && command.threadId === t2) {
                t2DispatchCommandIds.push(command.commandId);
                if (failT2DispatchOnce) {
                  failT2DispatchOnce = false;
                  return Effect.fail(
                    new Orchestrator.OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause: "Simulated transient replacement dispatch failure",
                    }),
                  );
                }
              }
              return inner.dispatch(command);
            },
          });
        }),
      ).pipe(Layer.provide(layerHarness));
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerOrchestratorWrapped,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;

          yield* createThread(t1);
          yield* createThread(t2);

          const now = yield* DateTime.now;
          yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:p2-5-busy"),
            threadId: t1,
            messageId: MessageId.make("msg:p2-5-busy"),
            text: "Keep T1 busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });

          const peerSessionId = "peer-session-p2-5";
          const remoteEnv = EnvironmentId.make("env:remote-sender-p2-5");
          const eventKey = supervisorWakeEventKey({
            sourceEnvironmentId: remoteEnv,
            sourceThreadId: ThreadId.make("thread:remote-w-p2-5"),
            eventKind: "completion",
            subjectId: "task:p2-5-retarget",
            terminalOccurrence: "settled",
          });
          const wake: SupervisorWakePayload = {
            eventKey,
            recipient: { homeEnvironmentId: remoteEnv, leadId: LeadId.make("lead:p2-5") },
            source: {
              environmentId: remoteEnv,
              threadId: ThreadId.make("thread:remote-w-p2-5"),
            },
            kind: "completion",
            taskId: NodeId.make("task:p2-5-retarget"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Replacement safety test"),
            text: TrimmedNonEmptyString.make("Do not advance claimed_generation prematurely"),
            createdAt: IsoDateTime.make(DateTime.formatIso(now)),
          };

          const g1 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(g1.status).toBe("queued");

          // Attempt gen-2 replacement while T2 dispatch fails transiently before commit:
          const failErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId,
              wake,
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
              generation: PositiveInt.make(2),
            }),
          );
          expect(failErr.reason).toBe("persistence_error");

          // MUST retain state='superseding', claimed_generation=1, claimed_target_thread_id=T1, pending_retarget_json!=NULL,
          // and monotonic attempt_count=2!
          const rowKey = inboundSupervisorWakeRowKey(peerSessionId, eventKey);
          const midRows = yield* sql<{
            readonly state: string;
            readonly claimed_generation: number | null;
            readonly claimed_target_thread_id: string | null;
            readonly pending_retarget_json: string | null;
            readonly attempt_count: number;
          }>`
            SELECT state, claimed_generation, claimed_target_thread_id, pending_retarget_json, attempt_count
            FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey}
          `;
          expect(midRows[0]?.state).toBe("superseding");
          expect(midRows[0]?.claimed_generation).toBe(1);
          expect(midRows[0]?.claimed_target_thread_id).toBe(t1);
          expect(midRows[0]?.pending_retarget_json).not.toBeNull();
          expect(midRows[0]?.attempt_count).toBe(2);

          // Retry gen-2 replacement -> uses a fresh commandId and NOW advances claimed_generation to 2!
          const g2 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
            generation: PositiveInt.make(2),
          });
          expect(["queued", "observed"]).toContain(g2.status);
          expect(g2.claimedGeneration).toBe(2);
          expect(t2DispatchCommandIds).toHaveLength(2);
          expect(t2DispatchCommandIds[0]).not.toBe(t2DispatchCommandIds[1]);

          const afterRows = yield* sql<{
            readonly state: string;
            readonly claimed_generation: number | null;
            readonly claimed_target_thread_id: string | null;
            readonly pending_retarget_json: string | null;
          }>`
            SELECT state, claimed_generation, claimed_target_thread_id, pending_retarget_json
            FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey}
          `;
          expect(["dispatched", "acknowledged"]).toContain(afterRows[0]?.state);
          expect(afterRows[0]?.claimed_generation).toBe(2);
          expect(afterRows[0]?.claimed_target_thread_id).toBe(t2);
          expect(afterRows[0]?.pending_retarget_json).toBeNull();
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "P2 #6, #7, #8: reconciles stranded blocked rows on drain after rotation crash, blocks remote-only supervisor mode downgrades, and stops retrying receiver-blocked remote probes",
    () => {
      const REMOTE_A = EnvironmentId.make("env:p2-remote-a");
      let remoteInspectMode: "full-access" | "auto" = "full-access";
      let deliverCallsCount = 0;
      let deliverBehavior: () => Effect.Effect<
        LeadWakeDeliverResult,
        OrchestratorMcpFailure
      > = () =>
        Effect.succeed({
          status: "queued",
          deliveryReceiptId: TrimmedNonEmptyString.make("msg:p2-ok"),
          claimedGeneration: PositiveInt.make(1),
        });

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-p2-678" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_A
              ? Option.some({
                  environmentId: REMOTE_A,
                  label: "Remote P2",
                  urls: ["https://remote-p2.example"],
                  access: "full-access",
                  linkedAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  lastReachedAt: null,
                  lastError: null,
                } satisfies PeerLink)
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              const res: LeadTargetInspectResult = {
                exists: true,
                active: true,
                projectId: PROJECT_A,
                runtimeMode: remoteInspectMode,
                interactionMode: "default",
              };
              return Effect.succeed(res as never);
            }
            if (input.tool === "t3_lead_wake_deliver") {
              deliverCallsCount += 1;
              return deliverBehavior() as never;
            }
            if (input.tool === "t3_lead_wake_cancel") {
              const res: LeadWakeCancelResult = {
                status: "cancelled",
                claimedGeneration: PositiveInt.make(1),
                fenced: true,
              };
              return Effect.succeed(res as never);
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(10)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(5)),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;

          const localG2 = ThreadId.make("thread:p2-6-local-g2");
          const localG8 = ThreadId.make("thread:p2-8-local-g2");
          const localAuto = ThreadId.make("thread:p2-7-local-auto");
          const workerFull = ThreadId.make("thread:p2-7-worker-full");
          const workerProbe = ThreadId.make("thread:p2-8-worker");
          yield* createThread(localG2);
          yield* createThread(localG8);
          yield* createThread(workerFull);
          yield* createThread(workerProbe);
          yield* engine.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create-p2-local-auto"),
            threadId: localAuto,
            projectId: PROJECT_A,
            title: "Auto Target",
            modelSelection,
            runtimeMode: "auto",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* delivery.start();

          // P2 #6: Rotation crash recovery reconciles stranded 'blocked' rows against newer active binding.
          const lead6 = leadRef("lead:p2-6-blocked-crash");
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-6-b1"),
            lead: lead6,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_A,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:p2-6-r1"),
            },
          });
          const key6Blocked = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerProbe,
            eventKind: "completion",
            subjectId: "task:p2-6-blocked",
            terminalOccurrence: "settled",
          });
          const key6Unresolved = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerProbe,
            eventKind: "completion",
            subjectId: "task:p2-6-unresolved",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key6Blocked,
            recipient: lead6,
            source: { environmentId: HOME_ENV, threadId: workerProbe },
            kind: "completion",
            taskId: NodeId.make("task:p2-6-blocked"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Blocked gen 1 wake"),
            text: TrimmedNonEmptyString.make("Recovered on drain after rotation crash"),
          });
          yield* delivery.enqueueWake({
            eventKey: key6Unresolved,
            recipient: lead6,
            source: { environmentId: HOME_ENV, threadId: workerProbe },
            kind: "completion",
            taskId: NodeId.make("task:p2-6-unresolved"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Unresolved wake"),
            text: TrimmedNonEmptyString.make("Must stay unresolved"),
          });
          // Simulate crash between committing rotation (gen 2 active in DB) and running rotation hook:
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'blocked', claimed_generation = 1, last_error = 'Definitively refused at gen 1'
            WHERE event_key = ${key6Blocked}
          `;
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'unresolved', claimed_generation = 1, last_error = 'Peer re-paired'
            WHERE event_key = ${key6Unresolved}
          `;
          yield* sql`
            UPDATE shuv_lead_bindings
            SET state = 'retired', retired_at = ${nowIso}
            WHERE home_environment_id = ${HOME_ENV} AND lead_id = ${lead6.leadId} AND generation = 1
          `;
          yield* sql`
            INSERT INTO shuv_lead_bindings (
              home_environment_id, lead_id, generation, role, target_environment_id,
              target_project_id, target_thread_id, state, bound_at, retired_at
            ) VALUES (
              ${HOME_ENV}, ${lead6.leadId}, 2, 'lead', ${HOME_ENV},
              ${PROJECT_A}, ${localG2}, 'active', ${nowIso}, NULL
            )
          `;
          yield* delivery.drain();
          const after6Blocked = yield* delivery.getDelivery(key6Blocked);
          expect(["dispatched", "acknowledged"]).toContain(after6Blocked?.state);
          expect(after6Blocked?.claimedGeneration).toBe(2);
          expect(after6Blocked?.claimedTargetThreadId).toBe(localG2);
          expect((yield* delivery.getDelivery(key6Unresolved))?.state).toBe("unresolved");

          // P2 #7: Remote-only supervisor downgrade blocks wake without local mode events.
          const lead7 = leadRef("lead:p2-7-remote-downgrade");
          remoteInspectMode = "full-access";
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-7-b1"),
            lead: lead7,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_A,
              projectId: PROJECT_A,
              threadId: ThreadId.make("thread:p2-7-r1"),
            },
          });
          yield* supervision.dispatch(edge("cmd:p2-7-adopt", workerFull, lead7));

          // Remote supervisor downgrades to 'auto' on REMOTE_A only (no local event!).
          remoteInspectMode = "auto";
          deliverCallsCount = 0;
          const key7 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerFull,
            eventKind: "completion",
            subjectId: "task:p2-7-downgraded",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key7,
            recipient: lead7,
            source: { environmentId: HOME_ENV, threadId: workerFull },
            kind: "completion",
            taskId: NodeId.make("task:p2-7-downgraded"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Remote downgraded wake"),
            text: TrimmedNonEmptyString.make("Must NOT deliver to downgraded remote supervisor"),
          });
          yield* delivery.drain();
          expect(deliverCallsCount).toBe(0);
          expect((yield* delivery.getDelivery(key7))?.state).toBe("cancelled");
          expect(
            (yield* supervision.getEdgeForSubject(workerSubject(workerFull)))?.parent,
          ).toBeNull();

          // Receiver-side defense: validateInboundTargetThread rejects requiredRuntimeMode > target thread mode!
          const inboundModeErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId: "peer-session-p2-7",
              wake: {
                eventKey: supervisorWakeEventKey({
                  sourceEnvironmentId: REMOTE_A,
                  sourceThreadId: ThreadId.make("thread:remote-src-full"),
                  eventKind: "completion",
                  subjectId: "task:p2-7-inbound-check",
                  terminalOccurrence: "settled",
                }),
                recipient: { homeEnvironmentId: REMOTE_A, leadId: LeadId.make("lead:remote-7") },
                source: {
                  environmentId: REMOTE_A,
                  threadId: ThreadId.make("thread:remote-src-full"),
                },
                kind: "completion",
                taskId: NodeId.make("task:p2-7-inbound-check"),
                terminalOccurrence: TrimmedNonEmptyString.make("settled"),
                summary: TrimmedNonEmptyString.make("Inbound mode check"),
                text: TrimmedNonEmptyString.make("Should be refused on auto target"),
                createdAt: IsoDateTime.make(nowIso),
              },
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localAuto },
              generation: PositiveInt.make(1),
              requiredRuntimeMode: "full-access",
              requiredInteractionMode: "default",
            }),
          );
          expect(inboundModeErr.reason).toBe("capability_denied");

          // P2 #8: Authoritative receiver-confirmed 'blocked' on probe stops retrying and unblocks on rotation.
          remoteInspectMode = "full-access";
          const lead8 = leadRef("lead:p2-8-receiver-blocked");
          const remoteT8 = ThreadId.make("thread:p2-8-r1");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-8-b1"),
            lead: lead8,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: remoteT8 },
          });
          yield* supervision.dispatch(edge("cmd:p2-8-adopt", workerProbe, lead8));

          // Configure failure mock BEFORE enqueueWake so background drain never races test setup.
          deliverCallsCount = 0;
          deliverBehavior = () =>
            Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
          const key8 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: workerProbe,
            eventKind: "completion",
            subjectId: "task:p2-8-blocked-probe",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key8,
            recipient: lead8,
            source: { environmentId: HOME_ENV, threadId: workerProbe },
            kind: "completion",
            taskId: NodeId.make("task:p2-8-blocked-probe"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Receiver blocked probe"),
            text: TrimmedNonEmptyString.make("Must block cleanly and unblock on rotation"),
          });

          // Initial send hits replyLost -> claim preserved in 'dispatched'.
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key8))?.state).toBe("dispatched");
          expect(deliverCallsCount).toBe(1);

          // Probe receives authoritative receiver-confirmed 'blocked' at gen 1 -> transitions cleanly to 'blocked'!
          deliverBehavior = () =>
            Effect.succeed({
              status: "blocked",
              deliveryReceiptId: null,
              claimedGeneration: PositiveInt.make(1),
              detail: TrimmedNonEmptyString.make("Receiver confirmed target thread deleted"),
            });
          yield* TestClock.adjust(Duration.seconds(10));
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key8))?.state).toBe("blocked");
          expect(deliverCallsCount).toBe(2);

          // Subsequent drain passes do NOT retry forever!
          yield* TestClock.adjust(Duration.minutes(10));
          yield* delivery.drain();
          expect(deliverCallsCount).toBe(2);
          expect((yield* delivery.getDelivery(key8))?.state).toBe("blocked");

          // Rotating lead8 to localG8 cleanly unblocks and delivers!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:p2-8-b2-local"),
            lead: lead8,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: remoteT8 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localG8 },
          });
          yield* delivery.drain();
          const after8Rotated = yield* delivery.getDelivery(key8);
          expect(["dispatched", "acknowledged"]).toContain(after8Rotated?.state);
          expect(after8Rotated?.claimedGeneration).toBe(2);
          expect(
            (yield* projections.getThreadRecords(localG8, ["messages"])).messages.some((m) =>
              m.text.includes("Must block cleanly and unblock on rotation"),
            ),
          ).toBe(true);
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "R1 Fixes #1, #11, #12: persists superseding intent on replacement from blocked/cancelled/pending, recovers same-thread blocked wakes on higher gen, and enforces persisted required modes on queued inbound runs",
    () => {
      const t1 = ThreadId.make("thread:r1-112-t1");
      const t2 = ThreadId.make("thread:r1-112-t2");
      let failDispatchTarget: ThreadId | null = null;

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-r1-1-11-12" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerOrchestratorWrapped = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.gen(function* () {
          const inner = yield* Orchestrator.OrchestratorV2;
          return Orchestrator.OrchestratorV2.of({
            ...inner,
            dispatch: (command) => {
              if (command.type === "message.dispatch" && command.threadId === failDispatchTarget) {
                failDispatchTarget = null;
                return Effect.fail(
                  new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Simulated transient failure during replacement from cancelled/blocked",
                  }),
                );
              }
              return inner.dispatch(command);
            },
          });
        }),
      ).pipe(Layer.provide(layerHarness));
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerOrchestratorWrapped,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const sql = yield* SqlClient.SqlClient;

          yield* createThread(t1);
          yield* createThread(t2);
          const now = yield* DateTime.now;
          const peerSessionId = "peer-session-r1-112";
          const remoteEnv = EnvironmentId.make("env:remote-r1-112");

          // Keep T1 busy so inbound wakes queue on T1.
          const busyDispatch = yield* engine.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:r1-112-t1-busy"),
            threadId: t1,
            messageId: MessageId.make("msg:r1-112-t1-busy"),
            text: "Keep T1 busy",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          });
          const activeRunId = busyDispatch.storedEvents.flatMap((s) =>
            s.event.type === "run.created" ? [s.event.payload.id] : [],
          )[0]!;

          const makeWake = (subject: string): SupervisorWakePayload => ({
            eventKey: supervisorWakeEventKey({
              sourceEnvironmentId: remoteEnv,
              sourceThreadId: ThreadId.make("thread:remote-w-r1-112"),
              eventKind: "completion",
              subjectId: subject,
              terminalOccurrence: "settled",
            }),
            recipient: { homeEnvironmentId: remoteEnv, leadId: LeadId.make("lead:r1-112") },
            source: {
              environmentId: remoteEnv,
              threadId: ThreadId.make("thread:remote-w-r1-112"),
            },
            kind: "completion",
            taskId: NodeId.make(subject),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make(`Wake ${subject}`),
            text: TrimmedNonEmptyString.make(`Payload ${subject}`),
            createdAt: IsoDateTime.make(DateTime.formatIso(now)),
          });

          // Fix 1: Higher-gen replacement from 'cancelled' (transfer) persists 'superseding' + pending_retarget_json
          // BEFORE engine.dispatch so transient failure retains superseding intent and prior claimed_generation!
          const wakeCancelReplace = makeWake("task:r1-cancel-supersede");
          const g1 = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeCancelReplace,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
          });
          expect(g1.status).toBe("queued");
          const cancelRes = yield* delivery.cancelInboundWake({
            peerSessionId,
            eventKey: wakeCancelReplace.eventKey,
            expectedGeneration: PositiveInt.make(1),
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            reason: "transfer",
          });
          expect(cancelRes.status).toBe("cancelled");

          failDispatchTarget = t2;
          const failErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId,
              wake: wakeCancelReplace,
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
              generation: PositiveInt.make(2),
            }),
          );
          expect(failErr.reason).toBe("persistence_error");
          const rowKey1 = inboundSupervisorWakeRowKey(peerSessionId, wakeCancelReplace.eventKey);
          const midRows = yield* sql<{
            readonly state: string;
            readonly claimed_generation: number | null;
            readonly pending_retarget_json: string | null;
          }>`SELECT state, claimed_generation, pending_retarget_json FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey1}`;
          expect(midRows[0]?.state).toBe("superseding");
          expect(midRows[0]?.claimed_generation).toBe(1);
          expect(midRows[0]?.pending_retarget_json).not.toBeNull();

          const g2Retry = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeCancelReplace,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t2 },
            generation: PositiveInt.make(2),
          });
          expect(["queued", "observed"]).toContain(g2Retry.status);
          expect(g2Retry.claimedGeneration).toBe(2);

          // Fix 12: Higher-generation rebind to the SAME thread recovers a 'blocked' wake,
          // and if still refused returns claimedGeneration === input.generation so sender doesn't infinite-backoff!
          const wakeSameThreadBlocked = makeWake("task:r1-blocked-same-thread");
          const rowKey2 = inboundSupervisorWakeRowKey(
            peerSessionId,
            wakeSameThreadBlocked.eventKey,
          );
          const g1Blocked = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeSameThreadBlocked,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
            requiredRuntimeMode: "full-access",
          });
          expect(g1Blocked.status).toBe("queued");
          yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeSameThreadBlocked,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(1),
            requiredRuntimeMode: "auto",
            requiredInteractionMode: "default",
          });
          const mRows = yield* sql<{
            readonly m: string;
          }>`SELECT required_runtime_mode || ':' || required_interaction_mode AS m FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey2}`;
          expect(mRows[0]?.m).toBe("full-access:default");
          // Mark row blocked at gen 1 and downgrade T1 to 'auto' so gen-2 on SAME thread t1 is still refused:
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'blocked', last_error = 'Previously blocked at gen 1'
            WHERE event_key = ${rowKey2}
          `;
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:r1-112-t1-downgrade-auto"),
            threadId: t1,
            runtimeMode: "auto",
          });
          const g2StillRefused = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeSameThreadBlocked,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(2),
            requiredRuntimeMode: "full-access",
          });
          expect(g2StillRefused.status).toBe("blocked");
          expect(g2StillRefused.claimedGeneration).toBe(2);

          // Restore T1 to 'full-access' -> gen 3 on SAME thread t1 recovers cleanly!
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:r1-112-t1-restore-full"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          const g3Recovered = yield* delivery.receiveInboundWake({
            peerSessionId,
            wake: wakeSameThreadBlocked,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
            generation: PositiveInt.make(3),
            requiredRuntimeMode: "full-access",
          });
          expect(["queued", "observed"]).toContain(g3Recovered.status);
          expect(g3Recovered.claimedGeneration).toBe(3);

          // Fix 11: Persisted required_runtime_mode blocks promoting/starting queued inbound wake after target downgrades!
          const rowKey2Cols = yield* sql<{ readonly required_runtime_mode: string | null }>`
            SELECT required_runtime_mode FROM shuv_supervisor_deliveries WHERE event_key = ${rowKey2}
          `;
          expect(rowKey2Cols[0]?.required_runtime_mode).toBe("full-access");

          const queuedRuns = (yield* projections.getThreadRecords(t1, ["runs"])).runs;
          const queuedG3Run = queuedRuns.find(
            (r) => r.userMessageId === g3Recovered.deliveryReceiptId && r.status === "queued",
          );
          expect(queuedG3Run).toBeDefined();

          // Downgrade T1 to 'auto' AFTER g3 was queued -> queued-message.promote-to-steer MUST reject (including superseding pending_retarget_json)!
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd:r1-112-t1-downgrade-queued"),
            threadId: t1,
            runtimeMode: "auto",
          });
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'superseding', claimed_target_thread_id = ${t2}, required_runtime_mode = NULL, pending_retarget_json = ${JSON.stringify({ generation: 3, target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 }, requiredRuntimeMode: "full-access" })} WHERE event_key = ${rowKey2}`;
          const promoteErr = yield* Effect.flip(
            engine.dispatch({
              type: "queued-message.promote-to-steer",
              commandId: CommandId.make("cmd:r1-112-promote-refused"),
              threadId: t1,
              queuedRunId: queuedG3Run!.id,
              targetRunId: activeRunId,
            }),
          );
          expect(promoteErr._tag).toBe("OrchestratorDispatchError");
          // Higher-gen superseding resume with weaker incoming mode MUST preserve stricter pending_retarget_json mode:
          const resumeErr = yield* Effect.flip(
            delivery.receiveInboundWake({
              peerSessionId,
              wake: wakeSameThreadBlocked,
              target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: t1 },
              generation: PositiveInt.make(4),
              requiredRuntimeMode: "auto",
            }),
          );
          expect(resumeErr.reason).toBe("capability_denied");
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );

  it.effect(
    "R1 Fixes #2, #4, #8: rejects stale-edge late admission, prevents in-flight transfer cancel from resurrecting mode-cancelled wakes, and rechecks claimed state after async revalidation",
    () => {
      const REMOTE_A = EnvironmentId.make("env:r1-f48-remote-a");
      let inspectHook: (() => Effect.Effect<void>) | null = null;
      let cancelHook: (() => Effect.Effect<void>) | null = null;
      let deliverCalls = 0;

      const layerDatabase = SqlitePersistence.layerMemory;
      const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(HOME_ENV),
      });
      const layerProjection = ProjectionStore.layer.pipe(Layer.provide(layerDatabase));
      const layerHarness = ProviderReplayHarness.layerWithRegistry(
        { name: "supervisor-delivery-r1-2-4-8" },
        ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      );
      const layerPeerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        disabled: undefined,
        get: (envId: EnvironmentId) =>
          Effect.succeed(
            envId === REMOTE_A
              ? Option.some({
                  environmentId: REMOTE_A,
                  label: "Remote F48",
                  urls: ["https://remote-f48.example"],
                  access: "full-access",
                  linkedAt: DateTime.makeUnsafe("2026-12-30T00:00:00.000Z"),
                  expiresAt: DateTime.makeUnsafe("2027-01-01T00:00:00.000Z"),
                  lastReachedAt: null,
                  lastError: null,
                } satisfies PeerLink)
              : Option.none(),
          ),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeerMcp = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            if (input.tool === "t3_lead_target_inspect") {
              return Effect.gen(function* () {
                if (inspectHook !== null) yield* inspectHook();
                const res: LeadTargetInspectResult = {
                  exists: true,
                  active: true,
                  projectId: PROJECT_A,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                };
                return res as never;
              });
            }
            if (input.tool === "t3_lead_wake_deliver") {
              deliverCalls += 1;
              const res: LeadWakeDeliverResult = {
                status: "queued",
                deliveryReceiptId: TrimmedNonEmptyString.make("msg:f48-queued"),
                claimedGeneration: PositiveInt.make(1),
              };
              return Effect.succeed(res as never);
            }
            if (input.tool === "t3_lead_wake_cancel") {
              return Effect.gen(function* () {
                if (cancelHook !== null) yield* cancelHook();
                const res: LeadWakeCancelResult = {
                  status: "cancelled",
                  claimedGeneration: PositiveInt.make(1),
                  fenced: true,
                };
                return res as never;
              });
            }
            return Effect.die(`Unexpected tool ${input.tool}`);
          },
        }),
      );
      const layerBase = Layer.mergeAll(
        layerDatabase,
        layerIdentity,
        layerProjection,
        layerHarness,
        layerPeerLinks,
        layerPeerMcp,
      );
      const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerBase));
      const layerDelivery = SupervisorDelivery.layer.pipe(
        Layer.provideMerge(layerLead),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryRetryBaseDelay, Duration.millis(10)),
        ),
        Layer.provide(
          Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, Duration.minutes(5)),
        ),
        Layer.provide(NodeCrypto.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;
          const engine = yield* Orchestrator.OrchestratorV2;
          const sql = yield* SqlClient.SqlClient;

          const autoLeadThread = ThreadId.make("thread:f2-auto-lead");
          const localG2 = ThreadId.make("thread:f4-local-g2");
          const localG8 = ThreadId.make("thread:f8-local-g2");
          const w2 = ThreadId.make("thread:f2-worker");
          const w4 = ThreadId.make("thread:f4-worker");
          const w8 = ThreadId.make("thread:f8-worker");

          yield* engine.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create-f2-auto-lead"),
            threadId: autoLeadThread,
            projectId: PROJECT_A,
            title: "Auto Lead",
            modelSelection,
            runtimeMode: "auto",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* createThread(localG2);
          yield* createThread(localG8);
          yield* createThread(w2);
          yield* createThread(w4);
          yield* createThread(w8);

          // Fix 2: Stale expectedEdgeRevision after detach is rejected at enqueueWake,
          // and local dispatch enforces source-vs-target mode compatibility under lock even when detached!
          const lead2 = leadRef("lead:f2-local-auto");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:f2-bind"),
            lead: lead2,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: autoLeadThread },
          });
          const key2Stale = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w2,
            eventKind: "completion",
            subjectId: "task:f2-stale-edge",
            terminalOccurrence: "settled",
          });
          const staleErr = yield* Effect.flip(
            delivery.enqueueWake({
              eventKey: key2Stale,
              recipient: lead2,
              source: { environmentId: HOME_ENV, threadId: w2 },
              kind: "completion",
              taskId: NodeId.make("task:f2-stale-edge"),
              terminalOccurrence: TrimmedNonEmptyString.make("settled"),
              summary: TrimmedNonEmptyString.make("Stale edge wake"),
              text: TrimmedNonEmptyString.make("Must be rejected"),
              expectedEdgeRevision: 1,
            }),
          );
          expect(staleErr.reason).toBe("request_conflict");

          // Even if admitted directly without expectedEdgeRevision (detached), full-access source -> auto local lead MUST cancel!
          const key2ModeBypass = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w2,
            eventKind: "completion",
            subjectId: "task:f2-mode-bypass",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key2ModeBypass,
            recipient: lead2,
            source: { environmentId: HOME_ENV, threadId: w2 },
            kind: "completion",
            taskId: NodeId.make("task:f2-mode-bypass"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Late incompatible wake"),
            text: TrimmedNonEmptyString.make("Must be cancelled under lock"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key2ModeBypass))?.state).toBe("cancelled");

          // Fix 4: In-flight transfer cancel reply MUST NOT resurrect a concurrent final 'cancelling' transition!
          const lead4 = leadRef("lead:f4-transfer-vs-cancel");
          const r4 = ThreadId.make("thread:f4-remote");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:f4-b1"),
            lead: lead4,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r4 },
          });
          yield* supervision.dispatch(edge("cmd:f4-adopt", w4, lead4));
          const key4 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w4,
            eventKind: "completion",
            subjectId: "task:f4-race",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key4,
            recipient: lead4,
            source: { environmentId: HOME_ENV, threadId: w4 },
            kind: "completion",
            taskId: NodeId.make("task:f4-race"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Transfer vs cancel"),
            text: TrimmedNonEmptyString.make("Must stay cancelled"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key4))?.state).toBe("dispatched");

          // Rotate lead4 to localG2 -> puts key4 into 'superseding'; pause in-flight transfer cancel!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:f4-b2-local"),
            lead: lead4,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: r4 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localG2 },
          });
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'superseding',
              pending_retarget_json = ${JSON.stringify({
                generation: 2,
                target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localG2 },
              })},
              next_retry_at = NULL
            WHERE event_key = ${key4}
          `;
          const cancelStarted = yield* Deferred.make<void>();
          const releaseCancel = yield* Deferred.make<void>();
          cancelHook = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(cancelStarted, undefined);
              yield* Deferred.await(releaseCancel);
            });
          const f4Drain = yield* Effect.forkChild(delivery.drain());
          yield* Deferred.await(cancelStarted);
          // Concurrent final mode-violation cancellation transitions row to 'cancelling' ('final') mid-flight!
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET state = 'cancelling',
              cancellation_kind = 'final',
              pending_retarget_json = NULL,
              cancel_requested_at = ${nowIso}
            WHERE event_key = ${key4}
          `;
          yield* Deferred.succeed(releaseCancel, undefined);
          yield* Fiber.join(f4Drain);
          cancelHook = null;
          // In-flight transfer cancel finalized 'cancelled' instead of resurrecting to 'pending'!
          expect((yield* delivery.getDelivery(key4))?.state).toBe("cancelled");

          // Fix 8: Post-revalidation lock recheck prevents probing stale target if rotated during async passRevalidationGate!
          const lead8 = leadRef("lead:f8-recheck");
          const r8 = ThreadId.make("thread:f8-remote");
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:f8-b1"),
            lead: lead8,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: REMOTE_A, projectId: PROJECT_A, threadId: r8 },
          });
          yield* supervision.dispatch(edge("cmd:f8-adopt", w8, lead8));
          const key8 = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: w8,
            eventKind: "completion",
            subjectId: "task:f8-recheck",
            terminalOccurrence: "settled",
          });
          yield* delivery.enqueueWake({
            eventKey: key8,
            recipient: lead8,
            source: { environmentId: HOME_ENV, threadId: w8 },
            kind: "completion",
            taskId: NodeId.make("task:f8-recheck"),
            terminalOccurrence: TrimmedNonEmptyString.make("settled"),
            summary: TrimmedNonEmptyString.make("Probe recheck"),
            text: TrimmedNonEmptyString.make("Must NOT probe after rotation"),
          });
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(key8))?.state).toBe("dispatched");

          // Next probe runs passRevalidationGate; rotate lead8 to localG8 WHILE inspect is in flight!
          deliverCalls = 0;
          const probeInspectStarted = yield* Deferred.make<void>();
          const releaseProbeInspect = yield* Deferred.make<void>();
          inspectHook = () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(probeInspectStarted, undefined);
              yield* Deferred.await(releaseProbeInspect);
            });
          yield* TestClock.adjust(Duration.minutes(10));
          const f8Drain = yield* Effect.forkChild(delivery.drain());
          yield* Deferred.await(probeInspectStarted);
          inspectHook = null;
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:f8-b2-local"),
            lead: lead8,
            role: "lead",
            expectedGeneration: PositiveInt.make(1),
            expectedThread: { environmentId: REMOTE_A, threadId: r8 },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localG8 },
          });
          yield* Deferred.succeed(releaseProbeInspect, undefined);
          yield* Fiber.join(f8Drain);
          // Post-revalidation lock recheck noticed rotation -> skipped stale t3_lead_wake_deliver probe!
          expect(deliverCalls).toBe(0);
        }),
      ).pipe(Effect.provide(layerDelivery));
    },
  );
});
