import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  LeadId,
  type LeadRef,
  type SupervisedSubject,
  canonicalWakePayloadFingerprint,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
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

const makeTestLayer = (options?: { readonly peerMcp?: PeerMcpClient.PeerMcpClient["Service"] }) => {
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
  const layerPeer =
    options?.peerMcp === undefined
      ? Layer.empty
      : Layer.succeed(PeerMcpClient.PeerMcpClient, options.peerMcp);
  const layerBase = Layer.mergeAll(
    layerDatabase,
    layerIdentity,
    layerProjection,
    layerHarness,
    layerPeer,
  );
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
          expect(caughtUp?.claimedTargetThreadId).toBe(logicalLeadThread);
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "isolates terminal remote denials as blocked while retrying transient errors and delivering unrelated neighbor wakes",
    () => {
      const calls: Array<{
        readonly eventKey: string;
        readonly limits: PeerMcpClient.PeerCallLimits;
      }> = [];
      let transientCount = 0;

      const mockPeerMcp: PeerMcpClient.PeerMcpClient["Service"] = {
        call: (input) =>
          Effect.gen(function* () {
            const args = input.arguments as { readonly eventKey: string };
            calls.push({ eventKey: args.eventKey, limits: input.limits });
            if (args.eventKey.includes("terminal-denied")) {
              return yield* new OrchestratorMcpFailure({
                code: "capability_denied",
                message: "Peer denied wake delivery.",
              });
            }
            if (args.eventKey.includes("reply-lost")) {
              return yield* PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" });
            }
            if (args.eventKey.includes("transient-retry") && transientCount === 0) {
              transientCount += 1;
              return yield* PeerMcpClient.PeerTransportFailure.from({
                kind: "unreachable",
                label: "Remote",
                urls: ["http://127.0.0.1:1"],
              });
            }
            return {
              eventKey: args.eventKey,
              replayed: false,
              status: "acknowledged",
              deliveryReceiptId: `remote-receipt:${args.eventKey}`,
              targetThreadId: ThreadId.make("thread:remote-lead"),
            } as never;
          }),
      };

      return Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const engine = yield* Orchestrator.OrchestratorV2;
          const delivery = yield* SupervisorDelivery.SupervisorDelivery;

          // Create a narrow (approval-required / plan) worker to confirm T3-Mode-Limit is NOT artificially narrowed to sourceThread.runtimeMode.
          const worker = ThreadId.make("thread:local-narrow-worker");
          yield* engine.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("cmd:create-narrow-worker"),
            threadId: worker,
            projectId: PROJECT_A,
            title: "Narrow Worker",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "plan",
            branch: null,
            worktreePath: null,
          });
          const remoteLead = leadRef("lead:remote-target");
          yield* sql`
            INSERT INTO shuv_lead_bindings (
              home_environment_id, lead_id, generation, role,
              target_environment_id, target_project_id, target_thread_id,
              state, bound_at
            ) VALUES (
              ${HOME_ENV}, ${remoteLead.leadId}, 1, 'lead',
              ${REMOTE_ENV}, ${PROJECT_A}, 'thread:remote-lead',
              'active', '2026-12-30T00:00:00.000Z'
            )
          `;

          const keyDenied = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:terminal-denied",
            terminalOccurrence: "settled",
          });
          const keyReplyLost = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:reply-lost",
            terminalOccurrence: "settled",
          });
          const keyTransient = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: "task:transient-retry",
            terminalOccurrence: "settled",
          });
          const keyNeighbor = supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "pr-terminal",
            subjectId: "acme/repo#42",
            terminalOccurrence: "merged:2026-12-30T00:00:00.000Z",
          });

          for (const [key, kind] of [
            [keyDenied, "completion"],
            [keyReplyLost, "completion"],
            [keyTransient, "completion"],
            [keyNeighbor, "pr-terminal"],
          ] as const) {
            yield* delivery.enqueueWake({
              eventKey: key,
              recipient: remoteLead,
              source: { environmentId: HOME_ENV, threadId: worker },
              kind,
              summary: TrimmedNonEmptyString.make(`Wake ${key}`),
              text: TrimmedNonEmptyString.make(`Wake body ${key}`),
            });
          }

          // Pass 1 isolates terminal denials as blocked, retains ambiguous replyLost as dispatched,
          // backs off transient unreachable errors, and delivers unrelated neighbor wakes.
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(keyDenied))?.state).toBe("blocked");
          expect((yield* delivery.getDelivery(keyReplyLost))?.state).toBe("dispatched");
          expect((yield* delivery.getDelivery(keyTransient))?.state).toBe("pending");
          expect((yield* delivery.getDelivery(keyTransient))?.nextRetryAt).not.toBeNull();
          expect((yield* delivery.getDelivery(keyNeighbor))?.state).toBe("acknowledged");

          // Verify T3-Mode-Limit was NOT artificially narrowed to the worker's approval-required/plan mode.
          expect(
            calls.every(
              (c) =>
                c.limits.runtimeMode === "full-access" && c.limits.interactionMode === "default",
            ),
          ).toBe(true);

          // Advance TestClock past retry backoff -> keyTransient succeeds, keyDenied stays blocked,
          // keyReplyLost stays dispatched (never duplicated!).
          yield* TestClock.adjust(Duration.seconds(5));
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(keyTransient))?.state).toBe("acknowledged");
          expect((yield* delivery.getDelivery(keyDenied))?.state).toBe("blocked");
          expect((yield* delivery.getDelivery(keyReplyLost))?.state).toBe("dispatched");
          expect(calls.filter((c) => c.eventKey === keyReplyLost)).toHaveLength(1);
          expect(calls.filter((c) => c.eventKey === keyDenied)).toHaveLength(1);
        }),
      ).pipe(Effect.provide(makeTestLayer({ peerMcp: mockPeerMcp })));
    },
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
});
