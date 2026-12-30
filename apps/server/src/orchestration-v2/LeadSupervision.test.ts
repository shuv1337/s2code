import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  LeadId,
  type LeadRef,
  LeadSupervisionError,
  type SupervisedSubject,
  deriveSupervisorWakeEventId,
} from "@t3tools/contracts/leadSupervision";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as SupervisorDelivery from "./SupervisorDelivery.ts";

const HOME_ENV = EnvironmentId.make("env:home-dev");
const REMOTE_ENV = EnvironmentId.make("env:remote-bot");
const PROJECT_A = ProjectId.make("project:alpha");
const PROJECT_B = ProjectId.make("project:beta");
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

const makeTestLayer = (options?: {
  readonly retryDelaysMs?: ReadonlyArray<number>;
  readonly drainInterval?: Duration.Duration;
  readonly remoteTransport?: SupervisorDelivery.RemoteSupervisorWakeSender;
  readonly remoteTargetVerifier?: LeadSupervision.RemoteTargetVerifier;
}) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerIdentity = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(HOME_ENV),
  });
  const layerProjection = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerDatabase),
  );
  const layerHarness = ProviderReplayHarness.layerWithRegistry(
    { name: "lead-supervision" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
    },
  );
  const layerBase = Layer.mergeAll(layerDatabase, layerIdentity, layerProjection, layerHarness);
  const layerSupervision = LeadSupervision.layer.pipe(
    Layer.provide(
      options?.remoteTargetVerifier === undefined
        ? Layer.empty
        : Layer.succeed(
            LeadSupervision.LeadSupervisionRemoteTargetVerifier,
            options.remoteTargetVerifier,
          ),
    ),
    Layer.provideMerge(layerBase),
  );
  const layerDeliveryConfig = Layer.mergeAll(
    options?.retryDelaysMs === undefined
      ? Layer.empty
      : Layer.succeed(SupervisorDelivery.SupervisorWakeRetryDelaysMs, options.retryDelaysMs),
    options?.drainInterval === undefined
      ? Layer.empty
      : Layer.succeed(SupervisorDelivery.SupervisorDeliveryDrainInterval, options.drainInterval),
    options?.remoteTransport === undefined
      ? Layer.empty
      : Layer.succeed(SupervisorDelivery.SupervisorRemoteWakeTransport, options.remoteTransport),
  );
  const layerDelivery = SupervisorDelivery.layer.pipe(
    Layer.provide(layerDeliveryConfig),
    Layer.provideMerge(layerSupervision),
  );
  return DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerDelivery));
};

const createProjectAndThread = Effect.fn("LeadSupervisionTest.createThread")(function* (input: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly worktreePath?: string | null;
  readonly branch?: string | null;
}) {
  const engine = yield* Orchestrator.OrchestratorV2;
  yield* engine.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`cmd:create:${input.threadId}`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title ?? `Thread ${input.threadId}`,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: input.branch ?? "main",
    worktreePath: input.worktreePath ?? `/tmp/wt-${input.threadId.replace(/[^a-zA-Z0-9_-]/g, "-")}`,
  });
});

const pmRef: LeadRef = { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("pm:root") };
const lead1Ref: LeadRef = { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("lead:alpha") };
const lead2Ref: LeadRef = { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("lead:nested") };

describe("LeadSupervision & SupervisorDelivery", () => {
  it.effect(
    "permits PM -> Lead -> Lead -> Worker nesting while preserving execution lineage untouched",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const pmThread = ThreadId.make("thread:pm-1");
        const lead1Thread = ThreadId.make("thread:lead-1");
        const lead2Thread = ThreadId.make("thread:lead-2");
        const workerThread = ThreadId.make("thread:worker-1");
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: pmThread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: lead1Thread });
        yield* createProjectAndThread({ projectId: PROJECT_B, threadId: lead2Thread });
        yield* createProjectAndThread({
          projectId: PROJECT_B,
          threadId: workerThread,
          branch: "feat/worker-1",
          worktreePath: "/tmp/wt-worker-1",
        });
        const beforeWorker = yield* projections.getThread(workerThread);

        const pmBound = yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:bind-pm"),
          lead: pmRef,
          role: "pm",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: pmThread },
        });
        expect(pmBound.binding?.generation).toBe(1);
        expect(pmBound.replayed).toBe(false);

        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:bind-l1"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: lead1Thread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:bind-l2"),
          lead: lead2Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_B, threadId: lead2Thread },
        });

        // PM -> Lead 1 -> Lead 2 -> Worker
        const e1 = yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:rep-l1"),
          child: { kind: "lead", lead: lead1Ref },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: pmRef,
          ownership: "adopted",
        });
        const e2 = yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:rep-l2"),
          child: { kind: "lead", lead: lead2Ref },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
          ownership: "adopted",
        });
        const workerSubject: SupervisedSubject = {
          kind: "worker",
          environmentId: HOME_ENV,
          projectId: PROJECT_B,
          threadId: workerThread,
        };
        const e3 = yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:rep-w1"),
          child: workerSubject,
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead2Ref,
          ownership: "adopted",
        });

        expect(e1.edge?.parent).toEqual(pmRef);
        expect(e2.edge?.parent).toEqual(lead1Ref);
        expect(e3.edge?.parent).toEqual(lead2Ref);
        expect(e3.edge?.revision).toBe(1);

        const workerSupervisor = yield* supervision.getSupervisorForThread({
          environmentId: HOME_ENV,
          threadId: workerThread,
        });
        expect(workerSupervisor?.parentLead).toEqual(lead2Ref);
        expect(workerSupervisor?.parentActiveBinding?.target.threadId).toBe(lead2Thread);

        // Execution lineage and thread metadata remain completely untouched.
        const afterWorker = yield* projections.getThread(workerThread);
        expect(afterWorker.lineage).toEqual(beforeWorker.lineage);
        expect(afterWorker.delegatedFrom).toEqual(beforeWorker.delegatedFrom);
        expect(afterWorker.forkedFrom).toEqual(beforeWorker.forkedFrom);
        expect(afterWorker.linkOrigin).toEqual(beforeWorker.linkOrigin);
        expect(afterWorker.projectId).toBe(beforeWorker.projectId);
        expect(afterWorker.branch).toBe("feat/worker-1");
        expect(afterWorker.worktreePath).toBe("/tmp/wt-worker-1");
        expect(afterWorker.runtimeMode).toBe(beforeWorker.runtimeMode);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects self-parenting, indirect cycles, concurrent inverse moves, invalid roles, and CAS conflicts",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;

        const pmThread = ThreadId.make("thread:cyc-pm");
        const l1Thread = ThreadId.make("thread:cyc-l1");
        const l2Thread = ThreadId.make("thread:cyc-l2");
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: pmThread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: l1Thread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: l2Thread });

        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:cyc-bind-pm"),
          lead: pmRef,
          role: "pm",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: pmThread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:cyc-bind-l1"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: l1Thread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:cyc-bind-l2"),
          lead: lead2Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: l2Thread },
        });

        // Self-parenting rejected.
        const selfFail = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:self-parent"),
            child: { kind: "lead", lead: lead1Ref },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead1Ref,
          }),
        );
        expect(selfFail.reason).toBe("cycle");

        // Lead cannot supervise a PM.
        const roleFail = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:lead-over-pm"),
            child: { kind: "lead", lead: pmRef },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead1Ref,
          }),
        );
        expect(roleFail.reason).toBe("invalid_role");

        // Concurrent inverse moves (lead1 -> lead2 vs lead2 -> lead1) cannot both succeed.
        const [invA, invB] = yield* Effect.all(
          [
            Effect.exit(
              supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:inv-a"),
                child: { kind: "lead", lead: lead1Ref },
                expectedParent: null,
                expectedRevision: NonNegativeInt.make(0),
                parent: lead2Ref,
              }),
            ),
            Effect.exit(
              supervision.dispatch({
                type: "supervision.reparent",
                commandId: CommandId.make("cmd:inv-b"),
                child: { kind: "lead", lead: lead2Ref },
                expectedParent: null,
                expectedRevision: NonNegativeInt.make(0),
                parent: lead1Ref,
              }),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(Exit.isSuccess(invA) !== Exit.isSuccess(invB)).toBe(true);
        const failedInv = Exit.isFailure(invA) ? invA : invB;
        assert.isTrue(Exit.isFailure(failedInv));
        expect(String(failedInv)).toContain("cycle");

        // Stale CAS revision & attempting to attach a second parent without matching current parent.
        const staleFail = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:second-parent"),
            child: { kind: "lead", lead: Exit.isSuccess(invA) ? lead1Ref : lead2Ref },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: pmRef,
          }),
        );
        expect(staleFail.reason).toBe("stale_edge");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "supports idempotent command replay, reversible detach, undo, and rejects stale undo or conflicting commandId",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;

        const leadThread = ThreadId.make("thread:det-lead");
        const workerThread = ThreadId.make("thread:det-worker");
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: leadThread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: workerThread });

        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:det-bind"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: leadThread },
        });

        const worker: SupervisedSubject = {
          kind: "worker",
          environmentId: HOME_ENV,
          projectId: PROJECT_A,
          threadId: workerThread,
        };
        const attachCmd = {
          type: "supervision.reparent" as const,
          commandId: CommandId.make("cmd:det-attach"),
          child: worker,
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
        };
        const attached = yield* supervision.dispatch(attachCmd);
        expect(attached.replayed).toBe(false);
        expect(attached.edge?.revision).toBe(1);

        // Exact replay returns receipt without bumping revision.
        const replayed = yield* supervision.dispatch(attachCmd);
        expect(replayed.replayed).toBe(true);
        expect(replayed.edge?.revision).toBe(1);

        // Different payload under same commandId fails with request_conflict.
        const conflict = yield* Effect.flip(supervision.dispatch({ ...attachCmd, parent: null }));
        expect(conflict.reason).toBe("request_conflict");

        // Detach (parent: null) keeps tombstone with previousParent.
        const detached = yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:det-detach"),
          child: worker,
          expectedParent: lead1Ref,
          expectedRevision: NonNegativeInt.make(1),
          parent: null,
        });
        expect(detached.edge?.parent).toBeNull();
        expect(detached.edge?.previousParent).toEqual(lead1Ref);
        expect(detached.edge?.revision).toBe(2);

        // Undo via ordinary CAS back to previousParent.
        const undone = yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:det-undo"),
          child: worker,
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(2),
          parent: lead1Ref,
        });
        expect(undone.edge?.parent).toEqual(lead1Ref);
        expect(undone.edge?.revision).toBe(3);

        // Stale undo fails closed.
        const staleUndo = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:det-stale-undo"),
            child: worker,
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(2),
            parent: lead1Ref,
          }),
        );
        expect(staleUndo.reason).toBe("stale_edge");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "retiring a lead or deleting its physical thread releases adopted children intact and never deletes them",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const delivery = yield* SupervisorDelivery.SupervisorDeliveryService;
        const engine = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const lead1Thread = ThreadId.make("thread:ret-l1");
        const lead2Thread = ThreadId.make("thread:ret-l2");
        const adoptedWorker1 = ThreadId.make("thread:ret-w1");
        const nestedWorker2 = ThreadId.make("thread:ret-w2");
        for (const threadId of [lead1Thread, lead2Thread, adoptedWorker1, nestedWorker2]) {
          yield* createProjectAndThread({ projectId: PROJECT_A, threadId });
        }

        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:ret-bind-l1"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: lead1Thread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:ret-bind-l2"),
          lead: lead2Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: lead2Thread },
        });
        // Lead 1 -> Lead 2 -> nestedWorker2, and Lead 1 -> adoptedWorker1
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:ret-rep-l2"),
          child: { kind: "lead", lead: lead2Ref },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
          ownership: "adopted",
        });
        const w1Subject: SupervisedSubject = {
          kind: "worker",
          environmentId: HOME_ENV,
          projectId: PROJECT_A,
          threadId: adoptedWorker1,
        };
        const w2Subject: SupervisedSubject = {
          kind: "worker",
          environmentId: HOME_ENV,
          projectId: PROJECT_A,
          threadId: nestedWorker2,
        };
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:ret-rep-w1"),
          child: w1Subject,
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
          ownership: "adopted",
        });
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:ret-rep-w2"),
          child: w2Subject,
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead2Ref,
          ownership: "adopted",
        });

        // 1) Retiring Lead 1 releases Lead 2 & adoptedWorker1, keeping Lead 2 -> nestedWorker2 intact!
        const retired = yield* supervision.dispatch({
          type: "lead.retire",
          commandId: CommandId.make("cmd:ret-retire-l1"),
          lead: lead1Ref,
          expectedGeneration: PositiveInt.make(1),
        });
        expect(retired.binding?.state).toBe("retired");
        expect(retired.detachedChildren).toHaveLength(2);
        expect((yield* supervision.getEdgeForSubject(w1Subject))?.parent).toBeNull();
        expect(
          (yield* supervision.getEdgeForSubject({ kind: "lead", lead: lead2Ref }))?.parent,
        ).toBeNull();
        expect((yield* supervision.getEdgeForSubject(w2Subject))?.parent).toEqual(lead2Ref);
        expect((yield* projections.getThread(adoptedWorker1)).deletedAt).toBeNull();
        expect((yield* projections.getThread(lead2Thread)).deletedAt).toBeNull();

        // 2) Deleting Lead 2's physical thread via Orchestrator must NOT delete nestedWorker2!
        yield* engine.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("cmd:ret-delete-l2-thread"),
          threadId: lead2Thread,
        });
        const storedDeletionEvents = yield* Stream.runCollect(
          engine
            .streamStoredEventsFrom({
              threadId: lead2Thread,
              afterSequence: 0,
              eventType: "thread.deleted",
            })
            .pipe(Stream.take(1)),
        );
        for (const stored of storedDeletionEvents) {
          yield* delivery.handleEvent(stored.event);
        }
        expect((yield* projections.getThread(lead2Thread)).deletedAt).not.toBeNull();
        expect((yield* projections.getThread(nestedWorker2)).deletedAt).toBeNull();
        expect(yield* supervision.getActiveBinding(lead2Ref)).toBeNull();
        expect((yield* supervision.getEdgeForSubject(w2Subject))?.parent).toBeNull();
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rotates lead binding generation, fences old generation, preserves immutable eventId dedup, and transfers queued wakes without duplication",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const delivery = yield* SupervisorDelivery.SupervisorDeliveryService;
        const engine = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const g1Thread = ThreadId.make("thread:rot-g1");
        const g2Thread = ThreadId.make("thread:rot-g2");
        const workerThread = ThreadId.make("thread:rot-worker");
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: g1Thread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: g2Thread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: workerThread });

        // Start an active turn on g1Thread so supervisor wakes queue behind it until started.
        yield* engine.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("cmd:rot-g1-active"),
          threadId: g1Thread,
          messageId: MessageId.make("msg:rot-g1-active"),
          text: "Hold g1 active while wakes arrive.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });

        const gen1 = yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:rot-bind-g1"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: g1Thread },
        });
        expect(gen1.binding?.generation).toBe(1);

        // Record a wake with immutable eventId independent of destination thread & generation.
        const eventId = deriveSupervisorWakeEventId({
          recipient: lead1Ref,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          taskId: NodeId.make("task:rot-1"),
          kind: "completion",
          occurrence: "completed",
        });
        const recorded1 = yield* delivery.recordWake({
          eventId,
          recipient: lead1Ref,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          taskId: NodeId.make("task:rot-1"),
          kind: "completion",
          text: "Worker finished task:rot-1.",
          summary: TrimmedNonEmptyString.make("Worker completed task:rot-1"),
        });
        expect(recorded1.deduplicated).toBe(false);

        // Identical duplicate wake deduplicates cleanly.
        const recordedDup = yield* delivery.recordWake({
          eventId,
          recipient: lead1Ref,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          taskId: NodeId.make("task:rot-1"),
          kind: "completion",
          text: "Worker finished task:rot-1.",
          summary: TrimmedNonEmptyString.make("Worker completed task:rot-1"),
        });
        expect(recordedDup.deduplicated).toBe(true);

        // Conflicting payload under same eventId is rejected.
        const payloadConflict = yield* Effect.flip(
          delivery.recordWake({
            eventId,
            recipient: lead1Ref,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            taskId: NodeId.make("task:rot-1"),
            kind: "completion",
            text: "Tampered payload.",
            summary: TrimmedNonEmptyString.make("Worker completed task:rot-1"),
          }),
        );
        expect(payloadConflict.reason).toBe("request_conflict");

        // Dispatch wake to generation 1 (queues on g1Thread).
        const dispatchedG1 = yield* delivery.deliverWake(eventId);
        expect(dispatchedG1.state).toBe("dispatched");
        expect(dispatchedG1.claimedGeneration).toBe(1);
        expect(dispatchedG1.targetThreadId).toBe(g1Thread);

        // Also record & observe a second wake on g1 so we prove observed wakes are NOT duplicated on rotation!
        const observedEventId = EventId.make("wake:observed-on-g1");
        yield* delivery.recordWake({
          eventId: observedEventId,
          recipient: lead1Ref,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          kind: "blocked",
          text: "Already observed wake.",
          summary: TrimmedNonEmptyString.make("Already observed wake"),
        });
        yield* delivery.deliverWake(observedEventId);
        const acked = yield* delivery.acknowledgeWake({
          eventId: observedEventId,
          generation: PositiveInt.make(1),
          receiptRef: "run:already-seen",
        });
        expect(acked).toBe(true);

        // Wrong expectedThread on rotation is rejected with stale_binding.
        const badRotate = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:rot-bad"),
            lead: lead1Ref,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: g2Thread },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: g2Thread },
          }),
        );
        expect(badRotate.reason).toBe("stale_binding");

        // Rotate lead1 from g1Thread (gen 1) -> g2Thread (gen 2).
        const gen2 = yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:rot-bind-g2"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: NonNegativeInt.make(1),
          expectedThread: { environmentId: HOME_ENV, threadId: g1Thread },
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: g2Thread },
        });
        expect(gen2.binding?.generation).toBe(2);
        expect(gen2.binding?.target.threadId).toBe(g2Thread);

        // Old generation is fenced!
        const fenced = yield* Effect.flip(
          delivery.receivePeerWake({
            wake: {
              eventId: EventId.make("wake:stale-gen1"),
              recipient: lead1Ref,
              source: { environmentId: REMOTE_ENV, threadId: workerThread },
              kind: "completion",
              expectedGeneration: PositiveInt.make(1),
            },
            text: "Stale wake for gen 1",
            summary: TrimmedNonEmptyString.make("Stale wake"),
          }),
        );
        expect(fenced.reason).toBe("stale_binding");

        // Reconcile rotation: unconsumed wake moves to g2Thread at gen 2; observed wake stays acknowledged!
        yield* delivery.reconcileRotation({
          lead: lead1Ref,
          previousBinding: gen1.binding!,
          nextBinding: gen2.binding!,
        });

        const transferred = yield* delivery.getDelivery(eventId);
        expect(transferred?.state).toBe("dispatched");
        expect(transferred?.claimedGeneration).toBe(2);
        expect(transferred?.targetThreadId).toBe(g2Thread);

        const g2Records = yield* projections.getThreadRecords(g2Thread, ["messages"]);
        expect(
          g2Records.messages.filter(
            (m) =>
              m.id === SupervisorDelivery.supervisorWakeMessageId(eventId, PositiveInt.make(2)),
          ),
        ).toHaveLength(1);
        // Observed wake must NOT have been re-sent to g2Thread.
        expect(
          g2Records.messages.filter(
            (m) =>
              m.id ===
              SupervisorDelivery.supervisorWakeMessageId(observedEventId, PositiveInt.make(2)),
          ),
        ).toHaveLength(0);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "retains failed terminal deliveries for bounded retry instead of dropping them, and isolates blocked deliveries",
    () => {
      const attemptsByEvent = new Map<string, number>();
      const remoteTransport: SupervisorDelivery.RemoteSupervisorWakeSender = ({ wake }) => {
        const count = (attemptsByEvent.get(wake.eventId) ?? 0) + 1;
        attemptsByEvent.set(wake.eventId, count);
        if (wake.eventId === EventId.make("wake:poison-fail") || count === 1) {
          return Effect.fail(
            new LeadSupervisionError({
              reason: "target_unavailable",
              detail: TrimmedNonEmptyString.make("peer offline"),
            }),
          );
        }
        return Effect.succeed({ receiptRef: `remote:ack:${count}` });
      };

      return Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const delivery = yield* SupervisorDelivery.SupervisorDeliveryService;

        const remoteLead: LeadRef = {
          homeEnvironmentId: HOME_ENV,
          leadId: LeadId.make("lead:rem"),
        };
        const remoteLeadThread = ThreadId.make("thread:remote-lead");
        const localLeadThread = ThreadId.make("thread:local-healthy");
        const workerThread = ThreadId.make("thread:retry-worker");
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: localLeadThread });
        yield* createProjectAndThread({ projectId: PROJECT_A, threadId: workerThread });

        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:retry-bind-rem"),
          lead: remoteLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: REMOTE_ENV, projectId: PROJECT_B, threadId: remoteLeadThread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:retry-bind-loc"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localLeadThread },
        });

        const transientEventId = EventId.make("wake:transient-fail");
        const poisonEventId = EventId.make("wake:poison-fail");
        const healthyEventId = EventId.make("wake:healthy-neighbor");

        yield* delivery.recordWake({
          eventId: transientEventId,
          recipient: remoteLead,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          kind: "completion",
          text: "Transient failure then recovery.",
          summary: TrimmedNonEmptyString.make("Transient completion"),
        });
        yield* delivery.recordWake({
          eventId: poisonEventId,
          recipient: remoteLead,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          kind: "pr-terminal",
          text: "Always failing remote wake.",
          summary: TrimmedNonEmptyString.make("Poison PR terminal"),
        });
        yield* delivery.recordWake({
          eventId: healthyEventId,
          recipient: lead1Ref,
          source: { environmentId: HOME_ENV, threadId: workerThread },
          kind: "completion",
          text: "Healthy local neighbor.",
          summary: TrimmedNonEmptyString.make("Healthy neighbor"),
        });

        const baseTime = yield* DateTime.now;
        // Attempt 1: remote fails -> delivery stays pending (NOT dropped!), while healthy neighbor dispatches!
        yield* delivery.drainDueDeliveries(baseTime);
        const afterFirst = yield* delivery.getDelivery(transientEventId);
        expect(afterFirst?.state).toBe("pending");
        expect(afterFirst?.attemptCount).toBe(1);
        expect(afterFirst?.lastError).toContain("peer offline");
        expect(afterFirst?.nextRetryAt).not.toBeNull();
        expect((yield* delivery.getDelivery(healthyEventId))?.state).toBe("dispatched");

        // Attempt 2 after backoff: transient recovers -> dispatched; poison exhausts bounded retries -> blocked (still retained!).
        const afterBackoff = DateTime.addDuration(baseTime, Duration.seconds(30));
        yield* delivery.drainDueDeliveries(afterBackoff);
        expect((yield* delivery.getDelivery(transientEventId))?.state).toBe("dispatched");
        expect((yield* delivery.getDelivery(transientEventId))?.receiptRef).toBe("remote:ack:2");

        const poisonAfter = yield* delivery.getDelivery(poisonEventId);
        expect(poisonAfter?.state).toBe("blocked");
        expect(poisonAfter?.attemptCount).toBe(2);
        expect(attemptsByEvent.get(transientEventId)).toBe(2);
        expect(attemptsByEvent.get(poisonEventId)).toBe(2);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            retryDelaysMs: [1_000, 2_000],
            remoteTransport,
            remoteTargetVerifier: (target) =>
              Effect.succeed({ projectId: target.projectId, runtimeMode: "full-access" }),
          }),
        ),
      );
    },
  );

  it.effect(
    "enforces strict non-increasing permissions on bind and reparent, and suppresses duplicate physical question wakes",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;
        const delivery = yield* SupervisorDelivery.SupervisorDeliveryService;
        const questionReactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;

        const restrictedLeadThread = ThreadId.make("thread:perm-lead-restricted");
        const fullAccessWorkerThread = ThreadId.make("thread:perm-worker-full");
        const restrictedWorkerThread = ThreadId.make("thread:perm-worker-restricted");
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: restrictedLeadThread,
          runtimeMode: "approval-required",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: fullAccessWorkerThread,
          runtimeMode: "full-access",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: restrictedWorkerThread,
          runtimeMode: "approval-required",
        });

        // Lower-access caller cannot bind a full-access thread.
        const bindDenied = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.bind",
              commandId: CommandId.make("cmd:perm-bind-denied"),
              lead: lead1Ref,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: HOME_ENV,
                projectId: PROJECT_A,
                threadId: fullAccessWorkerThread,
              },
            },
            { callerMaxRuntimeMode: "approval-required" },
          ),
        );
        expect(bindDenied.reason).toBe("capability_denied");

        // Bind restrictedLeadThread (approval-required).
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:perm-bind-lead"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: restrictedLeadThread,
          },
        });

        // Restricted supervisor cannot adopt a higher-access (full-access) worker!
        const adoptDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:perm-adopt-denied"),
            child: {
              kind: "worker",
              environmentId: HOME_ENV,
              projectId: PROJECT_A,
              threadId: fullAccessWorkerThread,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: lead1Ref,
          }),
        );
        expect(adoptDenied.reason).toBe("capability_denied");

        // Adopting a same-access worker succeeds and keeps runtimeMode unchanged.
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:perm-adopt-ok"),
          child: {
            kind: "worker",
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: restrictedWorkerThread,
          },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
        });
        expect((yield* projections.getThread(restrictedWorkerThread)).runtimeMode).toBe(
          "approval-required",
        );

        // Stream subscription emits live updates.
        const fiber = yield* Stream.runCollect(Stream.take(supervision.changes, 2)).pipe(
          Effect.forkChild,
        );
        const now = yield* DateTime.now;
        const questionEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("evt:q-1"),
          type: "runtime-request.updated",
          threadId: restrictedWorkerThread,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("req:q-1"),
            nodeId: NodeId.make("node:q-1"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:q-1"),
            },
            createdAt: now,
            resolvedAt: null,
          },
        };
        yield* delivery.handleEvent(questionEvent);
        yield* questionReactor.handle(questionEvent);

        const snapshots = yield* Fiber.join(fiber);
        expect(snapshots.length).toBe(2);
        const leadMessages = (yield* projections.getThreadRecords(restrictedLeadThread, [
          "messages",
        ])).messages;
        expect(leadMessages).toHaveLength(1);
        expect(leadMessages[0]?.text).toContain("req:q-1");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces rotation/retire caller ceilings, parent/child non-increasing permissions on rotation, bound-lead worker alias bans, and fail-closed remote validation",
    () =>
      Effect.gen(function* () {
        const supervision = yield* LeadSupervision.LeadSupervision;

        const fullParentThread = ThreadId.make("thread:r1-full-parent");
        const fullLeadThread = ThreadId.make("thread:r1-full-lead");
        const narrowLeadThread = ThreadId.make("thread:r1-narrow-lead");
        const fullWorkerThread = ThreadId.make("thread:r1-full-worker");
        const narrowParentThread = ThreadId.make("thread:r1-narrow-parent");
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: fullParentThread,
          runtimeMode: "full-access",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: fullLeadThread,
          runtimeMode: "full-access",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: narrowLeadThread,
          runtimeMode: "approval-required",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: fullWorkerThread,
          runtimeMode: "full-access",
        });
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: narrowParentThread,
          runtimeMode: "approval-required",
        });

        // Unverified remote target fails closed!
        const unverifiedRemote = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-unverified-remote"),
            lead: { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("lead:unverified") },
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_B,
              threadId: ThreadId.make("thread:remote-missing"),
            },
          }),
        );
        expect(unverifiedRemote.reason).toBe("target_unavailable");

        // Bind fullLeadThread as lead1 and adopt fullWorkerThread under it.
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:r1-bind-l1"),
          lead: lead1Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: fullLeadThread },
        });
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:r1-adopt-w1"),
          child: {
            kind: "worker",
            environmentId: HOME_ENV,
            projectId: PROJECT_A,
            threadId: fullWorkerThread,
          },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: lead1Ref,
        });

        // Lower-access caller cannot rotate or retire a full-access bound lead!
        const rotateDeniedCaller = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.bind",
              commandId: CommandId.make("cmd:r1-rot-low-caller"),
              lead: lead1Ref,
              role: "lead",
              expectedGeneration: NonNegativeInt.make(1),
              expectedThread: { environmentId: HOME_ENV, threadId: fullLeadThread },
              target: {
                environmentId: HOME_ENV,
                projectId: PROJECT_A,
                threadId: narrowLeadThread,
              },
            },
            { callerMaxRuntimeMode: "approval-required" },
          ),
        );
        expect(rotateDeniedCaller.reason).toBe("capability_denied");

        const retireDeniedCaller = yield* Effect.flip(
          supervision.dispatch(
            {
              type: "lead.retire",
              commandId: CommandId.make("cmd:r1-retire-low-caller"),
              lead: lead1Ref,
              expectedGeneration: PositiveInt.make(1),
            },
            { callerMaxRuntimeMode: "approval-required" },
          ),
        );
        expect(retireDeniedCaller.reason).toBe("capability_denied");

        // Rotating lead1 onto a narrower-mode thread while supervising a full-access child fails!
        const narrowRotateDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-rot-narrow-child"),
            lead: lead1Ref,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: fullLeadThread },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: narrowLeadThread },
          }),
        );
        expect(narrowRotateDenied.reason).toBe("capability_denied");
        expect((yield* supervision.getActiveBinding(lead1Ref))?.generation).toBe(1);

        // Bound-lead worker alias ban: cannot adopt an active lead thread as a worker subject,
        // and cannot bind a lead onto a thread actively adopted as a worker!
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:r1-bind-pm"),
          lead: pmRef,
          role: "pm",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: fullParentThread },
        });
        const aliasWorkerDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:r1-alias-worker"),
            child: {
              kind: "worker",
              environmentId: HOME_ENV,
              projectId: PROJECT_A,
              threadId: fullLeadThread,
            },
            expectedParent: null,
            expectedRevision: NonNegativeInt.make(0),
            parent: pmRef,
          }),
        );
        expect(aliasWorkerDenied.reason).toBe("invalid_role");

        const bindOverWorkerDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-bind-over-worker"),
            lead: lead2Ref,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: fullWorkerThread },
          }),
        );
        expect(bindOverWorkerDenied.reason).toBe("invalid_role");

        // Rotating a supervised child lead onto a thread above its parent's mode fails!
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:r1-bind-narrow-parent"),
          lead: { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("lead:narrow-parent") },
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: narrowParentThread },
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:r1-bind-narrow-child"),
          lead: lead2Ref,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: narrowLeadThread },
        });
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:r1-attach-narrow-child"),
          child: { kind: "lead", lead: lead2Ref },
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(0),
          parent: { homeEnvironmentId: HOME_ENV, leadId: LeadId.make("lead:narrow-parent") },
        });
        const extraFullThread = ThreadId.make("thread:r1-extra-full");
        yield* createProjectAndThread({
          projectId: PROJECT_A,
          threadId: extraFullThread,
          runtimeMode: "full-access",
        });
        const rotateAboveParentDenied = yield* Effect.flip(
          supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:r1-rot-above-parent"),
            lead: lead2Ref,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: narrowLeadThread },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: extraFullThread },
          }),
        );
        expect(rotateAboveParentDenied.reason).toBe("capability_denied");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "recovers incomplete dispatched claims after crash, reconciles superseded wakes on direct deliverWake, and drives bounded retries to blocked in start()",
    () => {
      const remoteTransport: SupervisorDelivery.RemoteSupervisorWakeSender = () =>
        Effect.fail(
          new LeadSupervisionError({
            reason: "target_unavailable",
            detail: TrimmedNonEmptyString.make("remote offline"),
          }),
        );

      return Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const supervision = yield* LeadSupervision.LeadSupervision;
          const delivery = yield* SupervisorDelivery.SupervisorDeliveryService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;

          const localLeadThread = ThreadId.make("thread:crash-lead-g1");
          const localLeadThreadG2 = ThreadId.make("thread:crash-lead-g2");
          const workerThread = ThreadId.make("thread:crash-worker");
          yield* createProjectAndThread({ projectId: PROJECT_A, threadId: localLeadThread });
          yield* createProjectAndThread({ projectId: PROJECT_A, threadId: localLeadThreadG2 });
          yield* createProjectAndThread({ projectId: PROJECT_A, threadId: workerThread });

          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:crash-bind-local"),
            lead: lead1Ref,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localLeadThread },
          });

          // 1) Simulate crash AFTER persisting state='dispatched' BEFORE engine.dispatch/receipt_ref landed.
          const crashedEventId = EventId.make("wake:crashed-before-dispatch");
          yield* delivery.recordWake({
            eventId: crashedEventId,
            recipient: lead1Ref,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            kind: "completion",
            text: "Recovered after crash.",
            summary: TrimmedNonEmptyString.make("Recovered completion"),
          });
          yield* sql`
            UPDATE shuv_supervisor_deliveries
            SET
              state = 'dispatched',
              claimed_generation = 1,
              target_environment_id = ${HOME_ENV},
              target_thread_id = ${localLeadThread},
              receipt_ref = NULL
            WHERE event_id = ${crashedEventId}
          `;

          yield* delivery.drainDueDeliveries();
          const recovered = yield* delivery.getDelivery(crashedEventId);
          expect(recovered?.state).toBe("dispatched");
          expect(recovered?.receiptRef).not.toBeNull();
          const lead1Msgs = (yield* projections.getThreadRecords(localLeadThread, ["messages"]))
            .messages;
          expect(lead1Msgs.some((m) => m.text === "Recovered after crash.")).toBe(true);

          // 2) Direct deliverWake after rotation reconciles an already-started run on g1 -> acknowledged without duplicating on g2!
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:crash-rot-g2"),
            lead: lead1Ref,
            role: "lead",
            expectedGeneration: NonNegativeInt.make(1),
            expectedThread: { environmentId: HOME_ENV, threadId: localLeadThread },
            target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: localLeadThreadG2 },
          });
          const reconciledDirect = yield* delivery.deliverWake(crashedEventId);
          expect(reconciledDirect.state).toBe("acknowledged");
          const lead2Msgs = (yield* projections.getThreadRecords(localLeadThreadG2, ["messages"]))
            .messages;
          expect(lead2Msgs).toHaveLength(0);

          // 3) Production start() periodic drain progresses a persistently failing remote wake to blocked!
          const remoteLead: LeadRef = {
            homeEnvironmentId: HOME_ENV,
            leadId: LeadId.make("lead:drain-remote"),
          };
          yield* supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:drain-bind-remote"),
            lead: remoteLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: REMOTE_ENV,
              projectId: PROJECT_B,
              threadId: ThreadId.make("thread:drain-remote-lead"),
            },
          });
          const failingRemoteEvent = EventId.make("wake:start-drain-blocked");
          yield* delivery.recordWake({
            eventId: failingRemoteEvent,
            recipient: remoteLead,
            source: { environmentId: HOME_ENV, threadId: workerThread },
            kind: "pr-terminal",
            text: "Will exhaust retries via start() loop.",
            summary: TrimmedNonEmptyString.make("Failing remote wake"),
          });

          yield* delivery.start();
          // Step TestClock past the initial drain + retry backoff + second drain interval.
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.seconds(5));
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.seconds(5));
          yield* Effect.yieldNow;

          const finalRemote = yield* delivery.getDelivery(failingRemoteEvent);
          expect(finalRemote?.state).toBe("blocked");
          expect(finalRemote?.attemptCount).toBe(2);
        }),
      ).pipe(
        Effect.provide(
          makeTestLayer({
            retryDelaysMs: [1_000, 2_000],
            drainInterval: Duration.seconds(2),
            remoteTransport,
            remoteTargetVerifier: (target) =>
              Effect.succeed({ projectId: target.projectId, runtimeMode: "full-access" }),
          }),
        ),
      );
    },
  );
});
