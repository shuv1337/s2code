import * as Fiber from "effect/Fiber";
import { readSupervisorWakeGate, WAKE_MODE_REFUSAL, WAKE_WITHDRAWN } from "./SupervisorWakeGate.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import type {
  LeadTargetInspectResult,
  LeadWakeCancelResult,
  LeadWakeDeliverResult,
} from "@t3tools/contracts/leadSupervision";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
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
  TurnItemId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import {
  type LeadTarget,
  type SupervisorWakePayload,
  inboundSupervisorWakeRowKey,
  LeadId,
  type LeadRef,
  type SupervisedSubject,
  canonicalWakePayloadFingerprint,
  supervisorWakeEventKey,
  supervisedSubjectKey,
} from "@t3tools/contracts/leadSupervision";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { derive } from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makeProviderThread, makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectWorker from "./EffectWorker.ts";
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

const busySupervisor = Effect.gen(function* () {
  const supervision = yield* LeadSupervision.LeadSupervision;
  const delivery = yield* SupervisorDelivery.SupervisorDelivery;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = ThreadId.make("thread:lead");
  const worker = ThreadId.make("thread:source");
  const recipient = leadRef("lead:fences");
  yield* createThread(threadId);
  yield* createThread(worker);
  yield* supervision.dispatch({
    type: "lead.bind",
    commandId: CommandId.make("bind"),
    lead: recipient,
    role: "lead",
    expectedGeneration: null,
    expectedThread: null,
    target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId },
  });
  yield* supervision.dispatch({
    type: "supervision.reparent",
    commandId: CommandId.make("adopt"),
    child: workerSubject(worker),
    expectedParent: null,
    expectedRevision: 0,
    parent: recipient,
  });
  yield* seedActiveRun(threadId, RunId.make("busy"), MessageId.make("msg:busy"));
  const records = yield* projections.getThreadRecords(threadId, ["runs", "attempts"]);
  const active = records.runs[0]!;
  const attempt = records.attempts.find((entry) => entry.id === active.activeAttemptId)!;
  const now = yield* DateTime.now;
  const finish = Effect.gen(function* () {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    yield* sink.write({
      events: [
        ...runs
          .filter((run) => run.status === "queued")
          .map((run) => ({
            id: EventId.make("hold:" + run.id),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, queueHeld: true },
          })),
        {
          id: EventId.make("end"),
          type: "run.updated",
          threadId,
          runId: active.id,
          occurredAt: now,
          payload: { ...active, status: "interrupted", startedAt: now, completedAt: now },
        },
      ],
    });
  });
  const wake = (key: string) => ({
    eventKey: TrimmedNonEmptyString.make(key),
    expectedEdge: { childKey: supervisedSubjectKey(workerSubject(worker)), revision: 1 },
    recipient,
    source: { environmentId: HOME_ENV, threadId: worker },
    kind: "completion" as const,
    summary: TrimmedNonEmptyString.make("Done"),
    text: TrimmedNonEmptyString.make(key),
  });
  const queue = Effect.fnUntraced(function* (key: string) {
    yield* delivery.enqueueWake(wake(key));
    yield* delivery.drain();
    const row = yield* delivery.getDelivery(TrimmedNonEmptyString.make(key));
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const run = runs.find((r) => r.userMessageId === row?.deliveryReceiptId)!;
    expect(run.status).toBe("queued");
    return run;
  });
  const promote = (queuedRunId: RunId, key: string) =>
    engine.dispatch({
      type: "queued-message.promote-to-steer",
      commandId: CommandId.make(key),
      threadId,
      queuedRunId,
      targetRunId: active.id,
    });
  const start = (runId: RunId) =>
    engine.dispatch({
      type: "queued-run.start",
      commandId: CommandId.make("start"),
      threadId,
      runId,
    });
  const narrow = engine.dispatch({
    type: "thread.interaction-mode.set",
    commandId: CommandId.make("plan"),
    threadId,
    interactionMode: "plan",
  });
  return {
    supervision,
    delivery,
    projections,
    engine,
    sink,
    sql,
    threadId,
    worker,
    active,
    attempt,
    now,
    finish,
    wake,
    queue,
    promote,
    start,
    narrow,
  };
});

describe("SupervisorDelivery", () => {
  it.effect("only lead failures and interruptions wake the PM on terminal runs", () =>
    Effect.gen(function* () {
      const { supervision, delivery, threadId, now, wake } = yield* busySupervisor;
      const pm = leadRef("pm");
      const pmId = ThreadId.make("pm");
      yield* createThread(pmId);
      yield* supervision.dispatch({
        type: "lead.bind",
        commandId: CommandId.make("bind:pm"),
        role: "pm",
        lead: pm,
        target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: pmId },
        expectedGeneration: null,
        expectedThread: null,
      });
      yield* supervision.dispatch({
        type: "supervision.reparent",
        commandId: CommandId.make("manage"),
        child: { kind: "lead", lead: wake("lead").recipient },
        parent: pm,
        expectedParent: null,
        expectedRevision: 0,
      });
      for (const status of ["completed", "failed", "interrupted"] as const) {
        const runId = RunId.make(status);
        yield* delivery.handleEvent({
          id: EventId.make(status),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: makeRun(threadId, runId, now, { status }),
        });
      }
      yield* delivery.handleEvent({
        id: EventId.make("lead-pr"),
        type: "thread.pull-request-link-updated",
        threadId,
        occurredAt: now,
        payload: {
          host: "github.com",
          repository: "acme/repo",
          number: 1,
          url: "https://github.com/acme/repo/pull/1",
          source: "manual",
          linkedAt: IsoDateTime.make(DateTime.formatIso(now)),
          stack: null,
          snapshot: {
            state: "merged",
            title: "Complete",
            headBranch: "topic",
            baseBranch: "main",
            isDraft: false,
            updatedAt: IsoDateTime.make(DateTime.formatIso(now)),
            syncedAt: IsoDateTime.make(DateTime.formatIso(now)),
            closedAt: null,
            mergedAt: null,
          },
        },
      });
      expect((yield* delivery.listDeliveries()).map((row) => row.payload.runId).sort()).toEqual([
        "failed",
        "interrupted",
      ]);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "holds worker success through live children, pending result delivery and awaited work, then releases it once",
    () =>
      Effect.gen(function* () {
        const { delivery, worker, sink, now } = yield* busySupervisor;
        const runId = RunId.make("work");
        const nodeId = NodeId.make("subagent");
        const task = (
          status: "waiting" | "completed",
          state?: "pending" | "claimed" | "delivered",
        ) =>
          ({
            id: EventId.make(`task:${state ?? status}`),
            type: "subagent.updated",
            threadId: worker,
            nodeId,
            occurredAt: now,
            driver,
            providerInstanceId: modelSelection.instanceId,
            payload: {
              id: nodeId,
              threadId: worker,
              runId,
              parentNodeId: NodeId.make("root"),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: ThreadId.make("child"),
              nativeTaskRef: null,
              prompt: "work",
              ...(state ? { completionDelivery: { state, observedByRunId: null } } : {}),
              title: null,
              model: null,
              status,
              result: null,
              startedAt: now,
              completedAt: status === "completed" ? now : null,
              updatedAt: now,
            },
          }) as const;
        const provider = (awaited: boolean) =>
          ({
            id: EventId.make(`provider:${awaited}`),
            type: "provider-thread.updated",
            threadId: worker,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: makeProviderThread(worker, ProviderThreadId.make("provider"), now, {
              pendingBackgroundTasks: awaited
                ? [{ kind: "command", taskId: "shell", awaited: true, runId }]
                : [],
            }),
          }) as const;
        const terminal = {
          id: EventId.make("done"),
          type: "run.updated",
          threadId: worker,
          runId,
          occurredAt: now,
          payload: makeRun(worker, runId, now),
        } as const;
        yield* sink.write({ events: [task("waiting"), terminal] });
        yield* delivery.handleEvent(terminal);
        expect(yield* delivery.listDeliveries()).toHaveLength(0);
        for (const state of ["pending", "claimed"] as const) {
          const update = task("completed", state);
          yield* sink.write({ events: [update] });
          yield* delivery.handleEvent(update);
          expect(yield* delivery.listDeliveries()).toHaveLength(0);
        }
        yield* sink.write({ events: [provider(true), task("completed", "delivered")] });
        yield* delivery.handleEvent(task("completed", "delivered"));
        expect(yield* delivery.listDeliveries()).toHaveLength(0);
        const unrelated = RunId.make("unrelated");
        for (const status of ["queued", "cancelled"] as const) {
          const update = {
            id: EventId.make(`unrelated:${status}`),
            type: status === "queued" ? ("run.created" as const) : ("run.updated" as const),
            threadId: worker,
            runId: unrelated,
            occurredAt: now,
            payload: makeRun(worker, unrelated, now, { ordinal: 2, status }),
          };
          yield* sink.write({ events: [update] });
          yield* delivery.handleEvent(update);
        }
        expect(yield* delivery.listDeliveries()).toHaveLength(0);
        yield* sink.write({ events: [provider(false)] });
        yield* delivery.handleEvent(provider(false));
        expect(yield* delivery.listDeliveries()).toMatchObject([{ payload: { runId } }]);
        yield* delivery.handleEvent(terminal);
        expect(yield* delivery.listDeliveries()).toMatchObject([{ payload: { runId } }]);
      }).pipe(Effect.provide(makeTestLayer())),
  );
  it.effect("rejects stale live and startup snapshots after the same lead re-adopts a worker", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { supervision, delivery, worker, sink, projections, now, wake } =
          yield* busySupervisor;
        const snapshot = yield* supervision.listActiveSupervisedLocalTargets();
        const old = yield* supervision.getSupervisorForThread(wake("old").source);
        const parent = wake("old").recipient;
        for (const revision of [1, 2]) {
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("edge:" + revision),
            child: workerSubject(worker),
            expectedParent: revision === 1 ? parent : null,
            expectedRevision: revision,
            parent: revision === 1 ? null : parent,
          });
        }
        yield* seedActiveRun(worker, RunId.make("work"), MessageId.make("work"));
        const run = (yield* projections.getThreadRecords(worker, ["runs"])).runs[0]!;
        const event = {
          id: EventId.make("terminal"),
          type: "run.updated" as const,
          threadId: worker,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
        };
        yield* sink.write({ events: [event] });
        using _lookup = vi
          .spyOn(supervision, "getSupervisorForThread")
          .mockReturnValueOnce(Effect.succeed(old));
        yield* delivery.handleEvent(event);
        expect(yield* delivery.listDeliveries()).toHaveLength(0);
        using _list = vi
          .spyOn(supervision, "listActiveSupervisedLocalTargets")
          .mockReturnValueOnce(Effect.succeed(snapshot));
        yield* delivery.start();
        expect(yield* delivery.listDeliveries()).toHaveLength(0);
        yield* delivery.handleEvent(event);
        expect(yield* delivery.listDeliveries()).toHaveLength(1);
      }),
    ).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("retains a remote claim without a receipt when the drain scanned a local target", () =>
    Effect.gen(function* () {
      const { queue, supervision, delivery, sql } = yield* busySupervisor;
      yield* queue("rotating");
      // Another drain completed the transfer after this scan and lost the peer's reply.
      const lock = supervision.withLock;
      using _lock = vi
        .spyOn(supervision, "withLock")
        .mockImplementationOnce(<A, E, R>(work: Effect.Effect<A, E, R>) =>
          lock(
            sql`UPDATE shuv_supervisor_deliveries SET claimed_target_environment_id = ${REMOTE_ENV},
          claimed_peer_link_id = 'original', claimed_target_project_id = ${PROJECT_A}, claimed_generation = 2,
          delivery_receipt_id = NULL`.pipe(Effect.orDie, Effect.andThen(work)),
          ),
        );
      yield* delivery.drain();
      expect(yield* delivery.getDelivery(TrimmedNonEmptyString.make("rotating"))).toMatchObject({
        state: "dispatched",
        claimedGeneration: 2,
        deliveryReceiptId: null,
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect.each(["queue", "provider", "replacement", "probe"] as const)(
    "enforces the authenticated inbound ceiling on a mode raise (%s)",
    (phase) =>
      Effect.gen(function* () {
        const {
          engine,
          delivery,
          threadId,
          worker,
          now,
          finish,
          start,
          promote,
          projections,
          sql,
        } = yield* busySupervisor;
        const setMode = (runtimeMode: "auto" | "full-access") =>
          engine.dispatch({
            type: "thread.runtime-mode.set",
            threadId,
            runtimeMode,
            commandId: CommandId.make("mode:" + runtimeMode),
          });
        yield* setMode("auto");
        const taskId = NodeId.make("task:ceiling");
        const wake = {
          eventKey: supervisorWakeEventKey({
            sourceEnvironmentId: REMOTE_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId: taskId,
            terminalOccurrence: "settled",
          }),
          recipient: leadRef("lead:peer", REMOTE_ENV),
          source: { environmentId: REMOTE_ENV, threadId: worker },
          kind: "completion" as const,
          taskId,
          summary: TrimmedNonEmptyString.make("Completed"),
          text: TrimmedNonEmptyString.make("Done"),
          createdAt: IsoDateTime.make(DateTime.formatIso(now)),
        };
        const input = {
          wake,
          peerSessionId: "ceiling",
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId },
          requiredRuntimeMode: "auto",
          requiredInteractionMode: "plan",
          maxRuntimeMode: "auto",
          maxInteractionMode: "default",
          generation: PositiveInt.make(1),
        } as const;
        const wide = { ...input, maxRuntimeMode: "full-access" } as const;
        const receipt = yield* delivery.receiveInboundWake(phase === "probe" ? wide : input);
        const queued = (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
          (r) => r.userMessageId === receipt.deliveryReceiptId,
        )!;
        expect(queued.status).toBe("queued");
        const allowed = { runtimeMode: "auto", interactionMode: "default" } as const;
        const elevated = { ...allowed, runtimeMode: "full-access" } as const;
        if (phase === "probe") {
          expect(yield* delivery.receiveInboundWake(input)).toEqual(receipt);
          expect(
            yield* delivery.receiveInboundWake({ ...wide, maxInteractionMode: "plan" }),
          ).toEqual(receipt);
          expect(yield* delivery.receiveInboundWake(wide)).toEqual(receipt);
          const plan = { ...allowed, interactionMode: "plan" } as const;
          expect(yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, plan)).toEqual(
            { refusal: undefined },
          );
          for (const modes of [allowed, { ...elevated, interactionMode: "plan" as const }]) {
            expect(
              yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, modes),
            ).toEqual({ refusal: WAKE_MODE_REFUSAL });
          }
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'pending', delivery_receipt_id = NULL`;
          expect((yield* Effect.flip(delivery.receiveInboundWake(wide))).reason).toBe(
            "persistence_error",
          );
          return;
        }
        expect(
          yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, allowed, allowed),
        ).toEqual({ refusal: undefined });
        expect(
          yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, allowed, elevated),
        ).toEqual({ refusal: WAKE_MODE_REFUSAL });
        const deny = () =>
          Effect.fail(
            new SupervisorDelivery.SupervisorDeliveryError({
              reason: "capability_denied",
              detail: TrimmedNonEmptyString.make("Denied"),
            }),
          );
        for (const auth of [{ authorizeTarget: deny }, { authorizeCancelTarget: deny }]) {
          expect(
            (yield* Effect.flip(
              delivery.receiveInboundWake({ ...input, ...auth, generation: PositiveInt.make(2) }),
            )).reason,
          ).toBe("capability_denied");
          expect(
            yield* sql`SELECT state,pending_retarget_json FROM shuv_supervisor_deliveries`,
          ).toEqual([{ state: "dispatched", pending_retarget_json: null }]);
        }
        if (phase === "replacement") {
          // Dispatch committed before the receiver promoted its pending receipt.
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'superseding',
              pending_retarget_json = ${JSON.stringify({ ...input, receipt: queued.userMessageId, maxInteractionMode: "plan" })},
              delivery_receipt_id = NULL, max_runtime_mode = 'full-access'`;
          const plan = { ...allowed, interactionMode: "plan" } as const;
          expect(yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, plan)).toEqual(
            { refusal: undefined },
          );
          expect(
            yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, allowed),
          ).toEqual({ refusal: WAKE_MODE_REFUSAL });
          expect(
            yield* readSupervisorWakeGate(sql, threadId, queued.userMessageId!, {
              ...elevated,
              interactionMode: "plan",
            }),
          ).toEqual({ refusal: WAKE_MODE_REFUSAL });
        }
        if (phase !== "provider") {
          yield* setMode("full-access");
          expect(yield* Effect.flip(promote(queued.id, "ceiling-steer"))).toMatchObject({
            cause: WAKE_MODE_REFUSAL,
          });
        }
        yield* finish;
        yield* start(queued.id);
        if (phase === "provider") {
          expect((yield* projections.getRun(threadId, queued.id))?.status).toBe("starting");
          yield* setMode("full-access");
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain(10);
        }
        expect(yield* projections.getRun(threadId, queued.id)).toMatchObject({
          status: "cancelled",
          startedAt: null,
        });
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "checks both started modes even when the thread now allows full access and default interaction",
    () =>
      Effect.gen(function* () {
        const { queue, promote, sink, active, attempt, now, threadId } = yield* busySupervisor;
        const sql = yield* SqlClient.SqlClient;
        const queued = yield* queue("completion");
        // The source has widened since admission, before the asynchronous detach.
        yield* sql`UPDATE shuv_supervisor_deliveries SET required_runtime_mode = 'auto', required_interaction_mode = 'plan'`;
        for (const startedModes of [
          { runtimeMode: "auto", interactionMode: "default" },
          { runtimeMode: "full-access", interactionMode: "plan" },
          { runtimeMode: "full-access", interactionMode: "default" },
        ] as const) {
          const key = startedModes.runtimeMode + startedModes.interactionMode;
          yield* sink.write({
            events: [
              {
                id: EventId.make("run-" + key),
                type: "run.updated",
                threadId,
                runId: active.id,
                occurredAt: now,
                payload: { ...active, status: "running", startedAt: now },
              },
              {
                id: EventId.make("attempt-" + key),
                type: "run-attempt.updated",
                threadId,
                runId: active.id,
                occurredAt: now,
                payload: { ...attempt, status: "running", startedAt: now, startedModes },
              },
            ],
          });
          if (
            startedModes.runtimeMode === "full-access" &&
            startedModes.interactionMode === "default"
          ) {
            yield* promote(queued.id, "same-command");
            break;
          }
          expect(yield* Effect.flip(promote(queued.id, "same-command"))).toMatchObject({
            _tag: "OrchestratorDispatchError",
            cause: WAKE_MODE_REFUSAL,
          });
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "refuses withdrawn wakes at promotion and start, then starts the unrelated queued user message",
    () =>
      Effect.gen(function* () {
        const { queue, sql, promote, start, finish, engine, threadId, projections, sink } =
          yield* busySupervisor;
        const states = ["cancelling", "cancelled", "superseding"];
        const queued = yield* Effect.forEach([...states, "late"], queue);
        const userMessageId = MessageId.make("msg:user");
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("user"),
          threadId,
          messageId: userMessageId,
          text: "Next",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        for (const [index, state] of states.entries()) {
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = ${state} WHERE event_key = ${state}`;
          expect(yield* Effect.flip(promote(queued[index]!.id, state))).toMatchObject({
            cause: expect.stringContaining("withdrawn"),
          });
        }
        yield* finish;
        // Commit a withdrawal after planning but before the event transaction opens.
        const write = sink.writeWithEffects;
        using _write = vi
          .spyOn(sink, "writeWithEffects")
          .mockImplementation((input) =>
            input.inTransactionBeforeCommit === undefined
              ? write(input)
              : sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling' WHERE event_key = 'late'`.pipe(
                  Effect.orDie,
                  Effect.andThen(write(input)),
                ),
          );
        yield* start(queued[0]!.id);
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        for (const wake of queued) {
          expect(runs.find((r) => r.id === wake.id)).toMatchObject({
            status: "cancelled",
            startedAt: null,
          });
        }
        expect(runs.find((r) => r.userMessageId === userMessageId)?.status).toBe("starting");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("preserves the failed worktree hold ahead of a withdrawn wake", () =>
    Effect.gen(function* () {
      const { queue, sql, threadId, projections, engine, sink, active, now } =
        yield* busySupervisor;
      const queued = yield* queue("withdrawn");
      yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling'`;
      const send = (key: string) =>
        engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          threadId,
          messageId: MessageId.make(key),
          text: key,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      yield* send("user");
      yield* sink.write({
        events: [
          {
            id: EventId.make("worktree-failed"),
            type: "run.updated",
            threadId,
            runId: active.id,
            occurredAt: now,
            payload: {
              ...active,
              status: "failed",
              startedAt: null,
              completedAt: now,
              workspacePreparation: { type: "worktree", baseRef: "main" },
            },
          },
        ],
      });
      yield* send("release");
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      expect(runs.find((r) => r.id === queued.id)).toMatchObject({
        status: "queued",
        queueHeld: true,
      });
      expect(runs.find((r) => r.userMessageId === "user")).toMatchObject({
        status: "queued",
        queueHeld: true,
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("keeps a provider usage hold across a refused wake on another provider", () =>
    Effect.gen(function* () {
      const { queue, sql, engine, active, threadId, projections, sink, now, start } =
        yield* busySupervisor;
      const wake = yield* queue("withdrawn");
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("next"),
        threadId,
        messageId: MessageId.make("next"),
        text: "Next",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const { messages, runs } = yield* projections.getThreadRecords(threadId, [
        "messages",
        "runs",
      ]);
      const user = runs.find((r) => r.userMessageId === "next")!;
      const wakeMessage = messages.find((m) => m.id === wake.userMessageId)!;
      const other = ProviderInstanceId.make("other");
      yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling'`;
      yield* sink.write({
        events: [
          {
            id: EventId.make("pin"),
            type: "message.updated",
            threadId,
            occurredAt: now,
            payload: { ...wakeMessage, followsThreadSelection: undefined },
          },
          {
            id: EventId.make("provider-b"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...wake,
              queueHeld: true,
              providerInstanceId: other,
              modelSelection: { ...modelSelection, instanceId: other },
            },
          },
          {
            id: EventId.make("hold"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...user, queueHeld: true },
          },
          {
            id: EventId.make("limited"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...active, status: "failed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("usage-limit"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("limit"),
              type: "error",
              threadId,
              runId: active.id,
              nodeId: active.rootNodeId,
              providerThreadId: active.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: null,
                retryable: null,
              },
            },
          },
        ],
      });
      yield* start(wake.id);
      expect((yield* projections.getRun(threadId, wake.id))?.status).toBe("cancelled");
      expect((yield* projections.getRun(threadId, user.id))?.status).toBe("queued");
      // A new command must rediscover the limit without the first queue loop's projection.
      expect(
        yield* Effect.flip(
          engine.dispatch({
            type: "queue.resume",
            threadId,
            commandId: CommandId.make("resume"),
          }),
        ),
      ).toMatchObject({ cause: expect.stringContaining("limited thread") });
      expect((yield* projections.getRun(threadId, user.id))?.status).toBe("queued");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "replays the committed hold release after a promotion's post-commit gate read fails",
    () =>
      Effect.gen(function* () {
        const { queue, sql, promote, finish, sink, projections, threadId, active, now } =
          yield* busySupervisor;
        const queued = yield* queue("held");
        yield* sink.write({
          events: [
            {
              id: EventId.make("park"),
              type: "run.updated",
              threadId,
              runId: queued.id,
              occurredAt: now,
              payload: { ...queued, steerWhenReadyRunId: active.id },
            },
          ],
        });
        yield* finish;
        const commit = sink.commitCommand;
        using _commit = vi
          .spyOn(sink, "commitCommand")
          .mockImplementationOnce((input) =>
            commit(input).pipe(
              Effect.tap(
                sql`ALTER TABLE shuv_supervisor_deliveries RENAME TO missing`.pipe(Effect.orDie),
              ),
            ),
          );
        expect((yield* Effect.flip(promote(queued.id, "release")))._tag).toBe(
          "OrchestratorProjectionError",
        );
        expect(yield* projections.getRun(threadId, queued.id)).toMatchObject({
          status: "queued",
          queueHeld: false,
        });
        yield* sql`ALTER TABLE missing RENAME TO shuv_supervisor_deliveries`;
        yield* promote(queued.id, "release");
        expect((yield* projections.getRun(threadId, queued.id))?.status).toBe("starting");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("captures both source modes before the first claim and checks the edge identity", () =>
    Effect.gen(function* () {
      const { delivery, wake, worker, engine, sql } = yield* busySupervisor;
      expect(
        (yield* Effect.flip(
          delivery.enqueueWake({
            ...wake("stale-subject"),
            expectedEdge: {
              childKey: supervisedSubjectKey({ kind: "lead", lead: leadRef("other") }),
              revision: 1,
            },
          }),
        )).reason,
      ).toBe("request_conflict");
      yield* delivery.enqueueWake(wake("pending"));
      yield* delivery.enqueueWake(wake("legacy-null"));
      yield* sql`UPDATE shuv_supervisor_deliveries
        SET required_runtime_mode = NULL, required_interaction_mode = NULL WHERE event_key = 'legacy-null'`;
      yield* engine.dispatch({
        type: "thread.runtime-mode.set",
        threadId: worker,
        commandId: CommandId.make("auto"),
        runtimeMode: "auto",
      });
      yield* engine.dispatch({
        type: "thread.interaction-mode.set",
        threadId: worker,
        commandId: CommandId.make("plan"),
        interactionMode: "plan",
      });
      yield* delivery.drain();
      expect(
        yield* sql`SELECT event_key, state, required_runtime_mode, required_interaction_mode
          FROM shuv_supervisor_deliveries ORDER BY event_key`,
      ).toEqual(
        ["legacy-null", "pending"].map((eventKey) => ({
          event_key: eventKey,
          state: "dispatched",
          required_runtime_mode: "full-access",
          required_interaction_mode: "default",
        })),
      );
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "rejects legacy acknowledged receipts after retirement and a new generation on the same thread",
    () =>
      Effect.gen(function* () {
        const { queue, sql, supervision, promote, threadId, wake } = yield* busySupervisor;
        const queued = yield* queue("legacy");
        const { recipient: lead } = wake("legacy");
        yield* sql`UPDATE shuv_supervisor_deliveries SET state='acknowledged'`;
        yield* supervision.dispatch({
          type: "lead.retire",
          commandId: CommandId.make("retire"),
          lead,
          expectedGeneration: 1,
        });
        expect(yield* Effect.flip(promote(queued.id, "retired"))).toMatchObject({
          cause: expect.stringContaining("withdrawn"),
        });
        yield* supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("rebind"),
          lead,
          role: "lead",
          expectedGeneration: 1,
          expectedThread: null,
          target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId },
        });
        expect(yield* Effect.flip(promote(queued.id, "rotated"))).toMatchObject({
          cause: expect.stringContaining("withdrawn"),
        });
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("transfers a superseding wake interrupted before provider start", () =>
    Effect.gen(function* () {
      const {
        queue,
        start,
        finish,
        threadId,
        projections,
        supervision,
        wake,
        delivery,
        sink,
        now,
      } = yield* busySupervisor;
      const queued = yield* queue("interrupted");
      yield* finish;
      yield* start(queued.id);
      const starting = (yield* projections.getRun(threadId, queued.id))!;
      expect(starting.status).toBe("starting");
      const next = ThreadId.make("replacement");
      yield* createThread(next);
      yield* supervision.dispatch({
        type: "lead.bind",
        commandId: CommandId.make("rotate"),
        lead: wake("interrupted").recipient,
        role: "lead",
        expectedGeneration: 1,
        expectedThread: { environmentId: HOME_ENV, threadId },
        target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: next },
      });
      const get = delivery.getDelivery(wake("interrupted").eventKey);
      expect((yield* get)?.state).toBe("superseding");
      yield* sink.write({
        events: [
          {
            id: EventId.make("interrupt"),
            type: "run.updated",
            threadId,
            runId: starting.id,
            occurredAt: now,
            payload: { ...starting, status: "interrupted", startedAt: null, completedAt: now },
          },
        ],
      });
      yield* delivery.drain();
      expect(yield* get).toMatchObject({
        state: "dispatched",
        claimedGeneration: 2,
        claimedTargetThreadId: next,
      });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("fences retirement before drain and preserves the original floor across rebind", () =>
    Effect.gen(function* () {
      const { queue, supervision, promote, wake, worker, engine, delivery, sql } =
        yield* busySupervisor;
      const queued = yield* queue("transfer");
      const { recipient: lead } = wake("transfer");
      yield* supervision.dispatch({
        type: "lead.retire",
        commandId: CommandId.make("retire"),
        lead,
        expectedGeneration: PositiveInt.make(1),
      });
      expect(yield* sql`SELECT state, cancellation_kind FROM shuv_supervisor_deliveries`).toEqual([
        { state: "superseding", cancellation_kind: "transfer" },
      ]);
      expect(yield* Effect.flip(promote(queued.id, "old"))).toMatchObject({
        cause: expect.stringContaining("withdrawn"),
      });
      const next = ThreadId.make("next");
      yield* createThread(next);
      for (const threadId of [worker, next]) {
        yield* engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("plan-" + threadId),
          threadId,
          interactionMode: "plan",
        });
      }
      yield* supervision.dispatch({
        type: "lead.bind",
        commandId: CommandId.make("rebind"),
        lead,
        role: "lead",
        expectedGeneration: PositiveInt.make(1),
        expectedThread: null,
        target: { environmentId: HOME_ENV, projectId: PROJECT_A, threadId: next },
      });
      yield* delivery.drain();
      expect(
        yield* sql`SELECT state, required_interaction_mode FROM shuv_supervisor_deliveries`,
      ).toEqual([{ state: "cancelled", required_interaction_mode: "default" }]);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("rejects a provider policy narrowed between queue start and provider execution", () =>
    Effect.gen(function* () {
      const { queue, start, finish, narrow, threadId, projections, delivery, wake } =
        yield* busySupervisor;
      const queued = yield* queue("provider");
      yield* finish;
      yield* start(queued.id);
      const sink = yield* EventSink.EventSinkV2;
      const starting = (yield* projections.getRun(threadId, queued.id))!;
      expect(
        yield* sink.writeIfRunCurrent({
          threadId,
          runId: queued.id,
          activeAttemptId: starting.activeAttemptId!,
          expectedStatus: "starting",
          events: [],
          inTransactionBeforeCommit: Effect.succeed("withdrawn"),
        }),
      ).toMatchObject({ committed: false, refusal: "withdrawn" });
      yield* narrow;
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain(10);
      expect(yield* projections.getRun(threadId, queued.id)).toMatchObject({
        status: "cancelled",
        startedAt: null,
      });
      yield* delivery.drain();
      expect((yield* delivery.getDelivery(wake("provider").eventKey))?.state).toBe("cancelled");
      const history = yield* projections.getProviderSwitchHistory(threadId, [queued.id]);
      expect(history.some((item) => "type" in item && item.type === "user_message")).toBe(false);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "retries a transient pre-start failure on the current binding with a fresh receipt",
    () =>
      Effect.gen(function* () {
        const { queue, finish, start, sink, now, projections, threadId, delivery, wake } =
          yield* busySupervisor;
        const queued = yield* queue("retry");
        const get = delivery.getDelivery(wake("retry").eventKey);
        yield* finish;
        yield* start(queued.id);
        yield* delivery.drain();
        expect((yield* get)?.state).toBe("dispatched");
        const starting = (yield* projections.getRun(threadId, queued.id))!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("failed-before-start"),
              type: "run.updated",
              threadId,
              runId: queued.id,
              occurredAt: now,
              payload: { ...starting, status: "failed", startedAt: null, completedAt: now },
            },
          ],
        });
        yield* delivery.drain();
        expect((yield* get)?.state).toBe("pending");
        const history = yield* projections.getProviderSwitchHistory(threadId, [queued.id]);
        expect(history.some((item) => "type" in item && item.type === "user_message")).toBe(false);
        yield* TestClock.adjust(Duration.seconds(3));
        yield* delivery.drain();
        const retried = yield* get;
        expect(retried?.state).toBe("dispatched");
        expect(retried?.deliveryReceiptId).not.toBe(queued.userMessageId);
        expect(
          (yield* projections.getThreadRecords(threadId, ["runs"])).runs.some(
            (r) => r.userMessageId === retried?.deliveryReceiptId,
          ),
        ).toBe(true);
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        const retry = runs.find((r) => r.userMessageId === retried?.deliveryReceiptId)!;
        // The original turn started, but the promoted wake's replacement attempt did not.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE orchestration_v2_projection_run_attempts
          SET payload_json = json_set(payload_json, '$.reason', 'steering_restart', '$.startedAt', NULL)
          WHERE attempt_id = ${retry.activeAttemptId}`;
        yield* sink.write({
          events: [
            {
              id: EventId.make("stopped-before-start"),
              type: "run.updated",
              threadId,
              runId: retry.id,
              occurredAt: now,
              payload: { ...retry, status: "interrupted", startedAt: now, completedAt: now },
            },
          ],
        });
        yield* delivery.drain();
        expect((yield* get)?.state).toBe("cancelled");
        const retryHistory = yield* projections.getTurnStartHistory(threadId, [retry.id]);
        expect(retryHistory.some((item) => item.type === "user_message")).toBe(false);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("omits a cancelled replacement wake but retains the earlier executed prompt", () =>
    Effect.gen(function* () {
      const { queue, finish, start, sink, now, projections, threadId, active, sql } =
        yield* busySupervisor;
      const queued = yield* queue("abandoned");
      yield* finish;
      yield* start(queued.id);
      const run = (yield* projections.getRun(threadId, queued.id))!;
      const history = projections
        .getProviderSwitchHistory(threadId, [active.id, run.id])
        .pipe(
          Effect.map((items) =>
            items.flatMap((item) =>
              "type" in item && item.type === "user_message" ? [item.messageId] : [],
            ),
          ),
        );
      expect(yield* history).toContain(run.userMessageId);
      yield* sql`UPDATE orchestration_v2_projection_run_attempts
        SET status = 'cancelled', payload_json = json_set(payload_json,
          '$.reason', 'steering_restart', '$.status', 'cancelled', '$.startedAt', NULL)
        WHERE attempt_id = ${run.activeAttemptId}`;
      yield* sink.write({
        events: [
          {
            id: EventId.make("cancelled-restart"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "cancelled", startedAt: now, completedAt: now },
          },
        ],
      });
      expect(yield* history).toEqual([active.userMessageId]);
      const tail = projections.getTurnItemTail(threadId, {
        runIds: [run.id],
        types: ["user_message"],
        limit: 1,
      });
      expect(yield* tail).toHaveLength(0);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = json_set(payload_json, '$.userMessageId', 'replacement') WHERE run_id = ${run.id}`;
      expect(yield* history).toContain(run.userMessageId);
      expect(yield* tail).toHaveLength(1);
      const delivery = yield* SupervisorDelivery.SupervisorDelivery;
      yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'superseding'`;
      yield* delivery.drain();
      expect((yield* delivery.listDeliveries())[0]?.state).toBe("acknowledged");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "fails closed on gate SQL errors and retries a compatible wake after ordinary detach",
    () =>
      Effect.gen(function* () {
        const {
          sink,
          queue,
          sql,
          promote,
          start,
          finish,
          projections,
          threadId,
          supervision,
          worker,
          wake,
        } = yield* busySupervisor;
        const queued = yield* queue("completion");
        yield* sql`ALTER TABLE shuv_supervisor_deliveries RENAME TO missing`;
        expect((yield* Effect.flip(promote(queued.id, "steer")))._tag).toBe(
          "OrchestratorProjectionError",
        );
        yield* finish;
        expect(yield* Effect.flip(start(queued.id))).toMatchObject({
          _tag: "OrchestratorProjectionError",
        });
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
        expect(runs.find((r) => r.id === queued.id)?.status).toBe("queued");
        yield* sql`ALTER TABLE missing RENAME TO shuv_supervisor_deliveries`;
        {
          const write = sink.writeWithEffects;
          using _write = vi.spyOn(sink, "writeWithEffects").mockImplementation((input) =>
            input.inTransactionBeforeCommit === undefined
              ? write(input)
              : write({
                  ...input,
                  inTransactionBeforeCommit:
                    sql`ALTER TABLE shuv_supervisor_deliveries RENAME TO missing`.pipe(
                      Effect.andThen(input.inTransactionBeforeCommit),
                    ),
                }),
          );
          expect(yield* Effect.flip(start(queued.id))).toMatchObject({
            _tag: "OrchestratorProjectionError",
          });
          expect((yield* projections.getRun(threadId, queued.id))?.status).toBe("queued");
        }
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("detach"),
          child: workerSubject(worker),
          expectedParent: wake("completion").recipient,
          expectedRevision: 1,
          parent: null,
        });
        yield* start(queued.id);
        expect((yield* projections.getRun(threadId, queued.id))?.status).toBe("starting");
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "finishes final withdrawal after a refused start and refuses a new dispatch below the source floor",
    () =>
      Effect.gen(function* () {
        const {
          queue,
          finish,
          narrow,
          start,
          delivery,
          wake,
          threadId,
          projections,
          supervision,
          sql,
        } = yield* busySupervisor;
        const queued = yield* queue("queued");
        yield* narrow;
        yield* delivery.enqueueWake(wake("immediate"));
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(wake("immediate").eventKey))?.state).toBe("cancelled");
        yield* finish;
        yield* start(queued.id);
        expect(
          (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
            (r) => r.id === queued.id,
          ),
        ).toMatchObject({ status: "cancelled", startedAt: null });
        yield* supervision.revalidateThreadModes(threadId);
        yield* delivery.drain();
        expect((yield* delivery.enqueueWake(wake("queued"))).replayed).toBe(true);
        expect((yield* Effect.flip(delivery.enqueueWake(wake("stale")))).reason).toBe(
          "request_conflict",
        );
        expect(yield* sql`SELECT state, cancellation_kind FROM shuv_supervisor_deliveries`).toEqual(
          [
            { state: "cancelled", cancellation_kind: "final" },
            { state: "cancelled", cancellation_kind: "final" },
          ],
        );
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("withdraws only wakes admitted by the incompatible adoption", () =>
    Effect.gen(function* () {
      const { supervision, delivery, worker, threadId, engine, queue, wake, narrow } =
        yield* busySupervisor;
      yield* engine.dispatch({
        type: "thread.interaction-mode.set",
        threadId: worker,
        commandId: CommandId.make("worker-plan"),
        interactionMode: "plan",
      });
      yield* queue("prior");
      const parent = wake("prior").recipient;
      for (const revision of [1, 2]) {
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("edge:" + revision),
          child: workerSubject(worker),
          expectedParent: revision === 1 ? parent : null,
          expectedRevision: revision,
          parent: revision === 1 ? null : parent,
        });
      }
      yield* engine.dispatch({
        type: "thread.interaction-mode.set",
        threadId: worker,
        commandId: CommandId.make("worker-default"),
        interactionMode: "default",
      });
      const current = wake("current");
      yield* delivery.enqueueWake({
        ...current,
        expectedEdge: { ...current.expectedEdge, revision: 3 },
      });
      yield* narrow;
      yield* supervision.revalidateThreadModes(threadId);
      expect((yield* delivery.getDelivery(wake("prior").eventKey))?.state).toBe("dispatched");
      expect((yield* delivery.getDelivery(current.eventKey))?.state).toBe("cancelled");
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "cancels queued runs under the mode detach hook and defers lookup errors with backoff",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sql, wake, delivery, supervision, threadId, projections, narrow } =
            yield* busySupervisor;
          yield* delivery.enqueueWake(wake("pending"));
          yield* sql`ALTER TABLE shuv_supervision_edges RENAME TO unavailable`;
          yield* delivery.drain();
          expect(yield* delivery.getDelivery(wake("pending").eventKey)).toMatchObject({
            state: "pending",
            attemptCount: 1,
            nextRetryAt: expect.any(String),
          });
          yield* sql`ALTER TABLE unavailable RENAME TO shuv_supervision_edges`;
          yield* TestClock.adjust(Duration.seconds(3));
          yield* delivery.start();
          expect((yield* delivery.getDelivery(wake("pending").eventKey))?.state).toBe("dispatched");
          yield* narrow;
          yield* supervision.revalidateThreadModes(threadId);
          const cancelled = yield* delivery.getDelivery(wake("pending").eventKey);
          expect(cancelled?.state).toBe("cancelled");
          const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
          expect(runs.find((r) => r.userMessageId === cancelled?.deliveryReceiptId)?.status).toBe(
            "cancelled",
          );
        }),
      ).pipe(Effect.provide(makeTestLayer())),
  );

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
          const complete = engine.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("cmd:pd-done"),
            parentThreadId: physicalParent,
            taskId,
            status: "completed",
            result: "Must not be lost on immediate detach",
          });
          const sql = yield* SqlClient.SqlClient;
          // Change the revision between command planning and the in-transaction admission.
          yield* sql`CREATE TRIGGER change_edge AFTER UPDATE ON orchestration_v2_projection_subagents
            WHEN NEW.status = 'completed' BEGIN
              UPDATE shuv_supervision_edges SET revision = revision + 1;
            END`;
          expect((yield* Effect.flip(complete))._tag).toBe("OrchestratorDispatchError");
          expect(yield* delivery.listDeliveries()).toHaveLength(0);
          expect(
            (yield* projections.getThreadRecords(physicalParent, ["subagents"])).subagents[0]
              ?.status,
          ).not.toBe("completed");
          yield* sql`DROP TRIGGER change_edge`;
          yield* complete;
          expect(
            yield* sql`SELECT state, required_runtime_mode, required_interaction_mode FROM shuv_supervisor_deliveries`,
          ).toEqual([
            {
              state: "pending",
              required_runtime_mode: "full-access",
              required_interaction_mode: "default",
            },
          ]);
          yield* supervision.dispatch({
            type: "supervision.reparent",
            commandId: CommandId.make("cmd:pd-detach"),
            child: workerSubject(worker),
            expectedParent: lead,
            expectedRevision: NonNegativeInt.make(1),
            parent: null,
          });

          yield* engine.dispatch({
            type: "thread.delete",
            commandId: CommandId.make("delete-before-drain"),
            threadId: worker,
          });
          expect(yield* projections.getThreadShell(worker)).toBeNull();
          // The physical delivery was already disposed before this worker was deleted.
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
          expect((yield* delivery.getDelivery(prKey))?.state).toBe("dispatched");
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
          expect((yield* delivery.getDelivery(failKey))?.state).toBe("dispatched");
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
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("running-owner"),
                type: "run.updated",
                threadId: leadG1,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "running", startedAt: now },
              },
            ],
          });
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

          const id = derive.userTurnItem({ messageId: promoMsg.id });
          yield* sql`INSERT INTO orchestration_v2_projection_turn_items
            (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
            SELECT ${id}, thread_id, ${activeRun.id}, 100, type, 'pending', updated_at,
              json_set(payload_json, '$.id', ${id}, '$.messageId', ${promoMsg.id}, '$.runId', ${activeRun.id}, '$.status', 'pending')
            FROM orchestration_v2_projection_turn_items WHERE thread_id = ${leadG1} AND type = 'user_message' LIMIT 1`;
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(promoKey))?.state).toBe("dispatched");
          yield* sql`UPDATE shuv_supervisor_deliveries SET state = 'cancelling', cancellation_kind = 'final' WHERE event_key = ${promoKey}`;
          yield* delivery.drain();
          expect((yield* delivery.getDelivery(promoKey))?.state).toBe("cancelling");
          yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed', payload_json = json_set(payload_json, '$.status', 'completed')
            WHERE json_extract(payload_json, '$.messageId') = ${promoMsg.id}`;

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
      const cancelIds: CommandId[] = [];
      let duringReplacement: MessageId | undefined;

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
          const sql = yield* SqlClient.SqlClient;
          const dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"] = (command) =>
            Effect.gen(function* () {
              if (
                command.type === "message.dispatch" &&
                command.commandId.startsWith("server:supervisor-wake:")
              ) {
                seenCommandIds.push(command.commandId);
                if (duringReplacement) {
                  const weak = { runtimeMode: "auto", interactionMode: "plan" } as const;
                  const strong = {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                  } as const;
                  expect(
                    (yield* readSupervisorWakeGate(
                      sql,
                      command.threadId,
                      duringReplacement,
                      strong,
                    ).pipe(Effect.orDie))?.refusal,
                  ).toBe(WAKE_WITHDRAWN);
                  expect(
                    (yield* readSupervisorWakeGate(
                      sql,
                      command.threadId,
                      command.messageId,
                      weak,
                    ).pipe(Effect.orDie))?.refusal,
                  ).toBe(WAKE_MODE_REFUSAL);
                  expect(
                    yield* readSupervisorWakeGate(
                      sql,
                      command.threadId,
                      command.messageId,
                      strong,
                    ).pipe(Effect.orDie),
                  ).toEqual({ refusal: undefined });
                }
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
              if (command.type === "queued-run.cancel") {
                cancelIds.push(command.commandId);
                if (cancelIds.length === 1) {
                  yield* receipts
                    .upsert({
                      commandId: command.commandId,
                      threadId: command.threadId,
                      commandType: command.type,
                      acceptedAt: yield* DateTime.now,
                      resultSequence: NonNegativeInt.make(0),
                      status: "rejected",
                      error: "Cancel rejected",
                    })
                    .pipe(Effect.orDie);
                  return yield* new Orchestrator.OrchestratorCommandRejectedError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Cancel rejected",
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
          yield* seedActiveRun(
            targetThread,
            RunId.make("run:hold"),
            MessageId.make("message:hold"),
          );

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

          const firstFailure = yield* Effect.flip(
            delivery.receiveInboundWake({
              maxRuntimeMode: "full-access",
              maxInteractionMode: "default",
              requiredRuntimeMode: "full-access",
              requiredInteractionMode: "default",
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

          yield* delivery.drain();
          const afterLocalDrain = yield* delivery.getDelivery(rowKey);
          expect(afterLocalDrain?.state).toBe("pending");
          expect(afterLocalDrain?.attemptCount).toBe(1);
          expect(seenCommandIds).toHaveLength(1);

          const secondResult = yield* delivery.receiveInboundWake({
            maxRuntimeMode: "full-access",
            maxInteractionMode: "default",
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
          const transfer = {
            peerSessionId,
            eventKey,
            target,
            expectedGeneration: PositiveInt.make(2),
            reason: "transfer" as const,
          };
          expect((yield* delivery.cancelInboundWake(transfer)).status).toBe("retained");
          expect(
            yield* sql`SELECT state,cancel_requested_generation,cancellation_kind FROM shuv_supervisor_deliveries`,
          ).toEqual([
            { state: "cancelling", cancel_requested_generation: 2, cancellation_kind: "transfer" },
          ]);
          const deliver = (generation: number, to = target) =>
            delivery.receiveInboundWake({
              maxRuntimeMode: "full-access",
              maxInteractionMode: "default",
              peerSessionId,
              wake,
              target: to,
              generation: PositiveInt.make(generation),
              requiredRuntimeMode: "auto",
              requiredInteractionMode: "plan",
            });
          expect((yield* deliver(2)).status).toBe("cancelled");
          expect((yield* delivery.cancelInboundWake(transfer)).status).toBe("cancelled");
          expect(cancelIds).toHaveLength(2);
          expect(cancelIds[1]).not.toBe(cancelIds[0]);
          const first = yield* deliver(3);
          const run = (yield* projections.getThreadRecords(targetThread, ["runs"])).runs.find(
            (r) => r.userMessageId === first.deliveryReceiptId,
          )!;
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("inbound-failed"),
                type: "run.updated",
                threadId: targetThread,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "failed", startedAt: null, completedAt: now },
              },
            ],
          });
          expect((yield* deliver(3)).deliveryReceiptId).toBeNull();
          expect((yield* deliver(3)).deliveryReceiptId).toBeNull();
          yield* TestClock.adjust(Duration.minutes(6));
          const returned = yield* deliver(3);
          expect(returned.deliveryReceiptId).not.toBe(first.deliveryReceiptId);
          expect(returned.claimedGeneration).toBe(3);
          if (!returned.deliveryReceiptId) throw new Error("Missing transfer receipt");
          duringReplacement = MessageId.make(returned.deliveryReceiptId);
          failNextDispatchWithRejectedReceipt = true;
          expect((yield* Effect.flip(deliver(4))).reason).toBe("persistence_error");
          expect(yield* delivery.getDelivery(rowKey)).toMatchObject({
            state: "superseding",
            claimedGeneration: 3,
          });
          expect(
            yield* sql`SELECT json_extract(pending_retarget_json, '$.requiredRuntimeMode') AS runtime,
            json_extract(pending_retarget_json, '$.requiredInteractionMode') AS interaction,
            json_extract(pending_retarget_json, '$.maxRuntimeMode') AS maxRuntime,
            json_extract(pending_retarget_json, '$.maxInteractionMode') AS maxInteraction FROM shuv_supervisor_deliveries`,
          ).toEqual([
            {
              runtime: "full-access",
              interaction: "default",
              maxRuntime: "full-access",
              maxInteraction: "default",
            },
          ]);
          expect((yield* deliver(4)).claimedGeneration).toBe(4);
          duringReplacement = undefined;
          const weak = ThreadId.make("thread:weak");
          yield* createThread(weak);
          const engine = yield* Orchestrator.OrchestratorV2;
          yield* engine.dispatch({
            type: "thread.runtime-mode.set",
            threadId: weak,
            runtimeMode: "auto",
            commandId: CommandId.make("lower-target"),
          });
          expect((yield* deliver(5, { ...target, threadId: weak })).status).toBe("blocked");
          expect(
            (yield* projections.getThreadRecords(targetThread, ["runs"])).runs.filter(
              (r) => r.status === "queued",
            ),
          ).toHaveLength(0);
          expect((yield* deliver(6)).claimedGeneration).toBe(6);
          expect(
            (yield* delivery.cancelInboundWake({
              ...transfer,
              expectedGeneration: PositiveInt.make(6),
              reason: "final",
            })).status,
          ).toBe("cancelled");
          expect((yield* deliver(7)).status).toBe("cancelled");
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

          let deliveries = 0;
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
                      linkAccess: "full-access",
                      exists: true,
                      active: true,
                      projectId: PROJECT_A,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                    };
                    return Effect.succeed(res as never);
                  }
                  if (input.tool === "t3_lead_wake_deliver") {
                    deliveries++;
                    if (deliveries !== 2) {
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

          yield* Effect.scoped(
            Effect.gen(function* () {
              const supervision = yield* LeadSupervision.LeadSupervision;
              const delivery = yield* SupervisorDelivery.SupervisorDelivery;
              yield* createThread(localTarget);
              yield* createThread(worker);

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

              yield* delivery.drain();
              expect((yield* delivery.getDelivery(wakeKey))?.state).toBe("dispatched");

              yield* TestClock.adjust(Duration.seconds(10));
              yield* delivery.drain();
              expect((yield* delivery.getDelivery(wakeKey))?.deliveryReceiptId).toBe(
                "msg:restart-g1",
              );
              yield* delivery.drain();
              expect((yield* delivery.getDelivery(wakeKey))?.nextRetryAt).not.toBeNull();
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

          yield* TestClock.adjust(Duration.seconds(10));
          cancelOutcome = "retained";
          yield* Effect.scoped(
            Effect.gen(function* () {
              const delivery = yield* SupervisorDelivery.SupervisorDelivery;
              const projections = yield* ProjectionStore.ProjectionStoreV2;

              yield* delivery.start();
              const afterRestartRetained = yield* delivery.getDelivery(wakeKey);
              expect(afterRestartRetained?.state).toBe("superseding");
              expect(afterRestartRetained?.claimedGeneration).toBe(1);
              expect(afterRestartRetained?.deliveryReceiptId).toBe("msg:restart-g1");
              expect(
                (yield* projections.getThreadRecords(localTarget, ["messages"])).messages,
              ).toHaveLength(0);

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
    "times out individual peer calls, preserves mode floors across A → B → A and isolates a re-paired claim",
    () => {
      const a = REMOTE_ENV;
      const b = EnvironmentId.make("env:other");
      const worker = ThreadId.make("thread:remote-source");
      const lead = leadRef("lead:topology");
      const target = (environmentId: EnvironmentId, n: number) => ({
        environmentId,
        threadId: ThreadId.make(`thread:peer-${n}`),
        projectId: PROJECT_A,
      });
      let paired = "original";
      let hang = true;
      let loseReplacement = false;
      let onReply: Effect.Effect<void, OrchestratorMcpFailure> | undefined;
      let narrow = false;
      let archived = false;
      let offline = false;
      const calls: Array<{
        environmentId: EnvironmentId;
        tool: string;
        arguments: Record<string, unknown>;
      }> = [];
      const layerLinks = Layer.succeed(PeerLinks.PeerLinks, {
        get: (environmentId: EnvironmentId) =>
          Effect.succeedSome({
            environmentId,
            access: "full-access",
            linkIdentity: paired,
            linkedAt: DateTime.makeUnsafe(0),
            expiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00Z"),
          }),
      } as unknown as PeerLinks.PeerLinks["Service"]);
      const layerPeer = Layer.succeed(
        PeerMcpClient.PeerMcpClient,
        PeerMcpClient.PeerMcpClient.of({
          call: (input) => {
            expect(input.expectedLinkIdentity).toBe(paired);
            if (input.tool === "t3_lead_target_inspect" && offline)
              return Effect.fail(
                PeerMcpClient.PeerTransportFailure.from({
                  kind: "unreachable",
                  label: "offline",
                  urls: ["https://offline.example"],
                }),
              );
            if (input.tool === "t3_lead_target_inspect")
              return Effect.succeed({
                exists: true,
                active: !archived,
                projectId: PROJECT_A,
                linkAccess: "full-access",
                runtimeMode: narrow ? "approval-required" : "full-access",
                interactionMode: "default",
              } as never);
            calls.push(input);
            if (onReply) {
              const run = onReply;
              onReply = undefined;
              return run.pipe(
                Effect.as(
                  input.tool === "t3_lead_wake_cancel"
                    ? ({
                        status: "cancelled",
                        claimedGeneration: input.arguments.expectedGeneration,
                        fenced: true,
                      } as never)
                    : ({
                        status: "blocked",
                        claimedGeneration: input.arguments.generation,
                        deliveryReceiptId: null,
                      } as never),
                ),
              );
            }
            if (hang) return Effect.never;
            if (input.tool === "t3_lead_wake_cancel")
              return Effect.succeed({
                status: "cancelled",
                claimedGeneration: input.arguments.expectedGeneration,
                fenced: true,
              } as never);
            if (archived || input.arguments.generation === 8)
              return Effect.fail(
                new OrchestratorMcpFailure({
                  code: "thread_not_sendable",
                  message: "Replacement refused",
                }),
              );
            if (loseReplacement)
              return Effect.fail(PeerMcpClient.PeerTransportFailure.from({ kind: "replyLost" }));
            return Effect.succeed({
              status: "queued",
              claimedGeneration: input.arguments.generation,
              deliveryReceiptId: "remote-receipt",
            } as never);
          },
        }),
      );
      const layers = Layer.mergeAll(
        layerPeer,
        layerLinks,
        Layer.succeed(SupervisorDelivery.LeadSupervisionRemoteCallTimeout, Duration.seconds(1)),
      );
      return Effect.gen(function* () {
        const delivery = yield* SupervisorDelivery.SupervisorDelivery;
        const supervision = yield* LeadSupervision.LeadSupervision;
        const engine = yield* Orchestrator.OrchestratorV2;
        const sql = yield* SqlClient.SqlClient;
        const bind = (generation: number, next: LeadTarget, prior: LeadTarget | null) =>
          supervision.dispatch({
            type: "lead.bind",
            lead,
            role: "lead",
            commandId: CommandId.make(`bind:${generation}`),
            expectedGeneration: generation === 1 ? null : PositiveInt.make(generation - 1),
            expectedThread: prior,
            target: next,
          });
        const wake = (subjectId: string) => ({
          eventKey: supervisorWakeEventKey({
            sourceEnvironmentId: HOME_ENV,
            sourceThreadId: worker,
            eventKind: "completion",
            subjectId,
            terminalOccurrence: "settled",
          }),
          recipient: lead,
          source: { environmentId: HOME_ENV, threadId: worker },
          kind: "completion" as const,
          taskId: NodeId.make(subjectId),
          terminalOccurrence: TrimmedNonEmptyString.make("settled"),
          summary: TrimmedNonEmptyString.make("Worker done"),
          text: TrimmedNonEmptyString.make("Worker done"),
        });
        const drainHung = Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(delivery.drain());
          yield* TestClock.adjust(Duration.seconds(2));
          yield* Fiber.join(fiber);
        });
        yield* createThread(worker);
        yield* bind(1, target(a, 1), null);
        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("attach-initial"),
          child: workerSubject(worker),
          expectedParent: null,
          expectedRevision: 0,
          parent: lead,
        });
        const { eventKey } = wake("task:original");
        yield* delivery.enqueueWake({
          ...wake("task:original"),
          expectedEdge: { childKey: supervisedSubjectKey(workerSubject(worker)), revision: 1 },
        });
        yield* drainHung;
        expect(yield* delivery.getDelivery(eventKey)).toMatchObject({
          state: "dispatched",
          claimedGeneration: 1,
          nextRetryAt: expect.any(String),
        });
        yield* sql`UPDATE shuv_supervisor_deliveries SET required_runtime_mode = 'auto', required_interaction_mode = 'plan'`;
        yield* supervision.revalidateThreadModes(worker);
        expect(
          yield* sql`SELECT required_runtime_mode AS runtime, required_interaction_mode AS interaction,
            next_retry_at AS retry FROM shuv_supervisor_deliveries`,
        ).toEqual([{ runtime: "full-access", interaction: "default", retry: null }]);
        yield* engine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower-source"),
          threadId: worker,
          runtimeMode: "auto",
        });
        yield* engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("plan-source"),
          threadId: worker,
          interactionMode: "plan",
        });
        yield* bind(2, target(b, 2), target(a, 1));
        yield* drainHung;
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_cancel",
          arguments: { reason: "transfer", expectedGeneration: 1 },
        });
        expect((yield* delivery.getDelivery(eventKey))?.claimedGeneration).toBe(1);
        hang = false;
        yield* TestClock.adjust(Duration.minutes(6));
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          environmentId: b,
          arguments: {
            generation: 2,
            requiredRuntimeMode: "full-access",
            requiredInteractionMode: "default",
          },
        });
        yield* bind(3, target(a, 3), target(b, 2));
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          environmentId: a,
          arguments: {
            generation: 3,
            requiredRuntimeMode: "full-access",
            requiredInteractionMode: "default",
          },
        });
        const remote = MessageId.make("remote-receipt");
        const modes = { runtimeMode: "auto", interactionMode: "plan" } as const;
        expect(
          yield* readSupervisorWakeGate(sql, target(a, 3).threadId, remote, modes),
        ).toBeUndefined();
        yield* bind(4, target(a, 4), target(a, 3));
        offline = true;
        yield* supervision.revalidateThreadModes(worker);
        expect(
          (yield* supervision.getSupervisorForThread(wake("task:original").source))?.edge
            .revalidationPending,
        ).toBe(true);
        offline = false;
        yield* supervision.revalidateThreadModes(worker);
        loseReplacement = true;
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_deliver",
          arguments: { generation: 4 },
        });
        expect(
          yield* sql`SELECT claimed_generation, uncertain_replacement_generation FROM shuv_supervisor_deliveries`,
        ).toEqual([{ claimed_generation: 3, uncertain_replacement_generation: 4 }]);
        offline = true;
        yield* supervision.revalidateThreadModes(worker);
        const beforeRefresh = calls.length;
        hang = true;
        yield* TestClock.adjust(Duration.minutes(6));
        yield* drainHung;
        expect(calls).toHaveLength(beforeRefresh);
        hang = false;
        offline = false;
        yield* TestClock.adjust(Duration.minutes(6));
        yield* delivery.drain();
        expect(calls).toHaveLength(beforeRefresh + 1);
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_deliver",
          arguments: { generation: 4 },
        });
        archived = true;
        yield* delivery.enqueueWake(wake("task:archived"));
        yield* delivery.drain();
        expect(yield* supervision.getActiveBinding(lead)).toBeNull();
        expect(
          yield* sql`SELECT state, cancellation_kind, required_runtime_mode, required_interaction_mode
          FROM shuv_supervisor_deliveries WHERE event_key = ${eventKey}`,
        ).toEqual([
          {
            state: "superseding",
            cancellation_kind: "transfer",
            required_runtime_mode: "full-access",
            required_interaction_mode: "default",
          },
        ]);
        archived = false;
        expect((yield* delivery.getDelivery(eventKey))?.nextRetryAt).toBeNull();
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_cancel",
          arguments: { reason: "transfer", expectedGeneration: 4 },
        });
        expect((yield* delivery.getDelivery(eventKey))?.state).toBe("pending");
        yield* bind(5, target(a, 5), null);
        yield* TestClock.adjust(Duration.minutes(6));
        yield* delivery.drain();
        const original = calls.findLast(
          (call) => (call.arguments.wake as SupervisorWakePayload)?.eventKey === eventKey,
        );
        expect(original).toMatchObject({
          tool: "t3_lead_wake_deliver",
          arguments: {
            generation: 5,
            requiredRuntimeMode: "full-access",
            requiredInteractionMode: "default",
          },
        });
        const before = calls.length;
        paired = "different";
        yield* TestClock.adjust(Duration.minutes(6));
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(eventKey))?.state).toBe("unresolved");
        yield* bind(6, target(b, 6), target(a, 5));
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(eventKey))?.state).toBe("unresolved");
        expect(calls).toHaveLength(before);

        loseReplacement = false;
        const late = wake("task:late");
        yield* delivery.enqueueWake(late);
        onReply = bind(7, target(a, 7), target(b, 6)).pipe(Effect.orDie, Effect.asVoid);
        yield* delivery.drain();
        expect(yield* delivery.getDelivery(late.eventKey)).toMatchObject({
          state: "superseding",
          claimedGeneration: 6,
        });

        yield* supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("attach-topology"),
          child: workerSubject(worker),
          expectedParent: null,
          expectedRevision: NonNegativeInt.make(2),
          parent: lead,
        });
        narrow = true;
        onReply = supervision.revalidateThreadModes(worker).pipe(Effect.orDie, Effect.asVoid);
        yield* delivery.drain();
        expect(yield* delivery.getDelivery(late.eventKey)).toMatchObject({
          state: "cancelling",
          claimedGeneration: 6,
        });
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_cancel",
          arguments: { reason: "final", expectedGeneration: 6 },
        });
        expect((yield* delivery.getDelivery(late.eventKey))?.state).toBe("cancelled");

        // Rotate between claiming the first send and planning its peer call.
        narrow = false;
        const refused = wake("task:refused");
        yield* delivery.enqueueWake(refused);
        const lock = supervision.withLock;
        using _lock = vi
          .spyOn(supervision, "withLock")
          .mockImplementationOnce(<A, E, R>(work: Effect.Effect<A, E, R>) =>
            lock(work).pipe(
              Effect.tap(() => {
                paired = "before-first-send";
                return Effect.void;
              }),
            ),
          );
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(refused.eventKey))?.state).toBe("pending");
        _lock.mockImplementationOnce(<A, E, R>(work: Effect.Effect<A, E, R>) =>
          lock(work).pipe(Effect.tap(bind(8, target(a, 8), target(a, 7)).pipe(Effect.orDie))),
        );
        yield* delivery.drain();
        expect(yield* delivery.getDelivery(refused.eventKey)).toMatchObject({
          state: "cancelling",
          claimedGeneration: 7,
        });
        yield* delivery.drain();
        expect(calls.at(-1)).toMatchObject({
          tool: "t3_lead_wake_cancel",
          arguments: { reason: "transfer", expectedGeneration: 8 },
        });
        expect((yield* delivery.getDelivery(refused.eventKey))?.state).toBe("blocked");
        const unsent = wake("task:unsent");
        yield* delivery.enqueueWake(unsent);
        onReply = bind(9, target(b, 9), target(a, 8)).pipe(
          Effect.orDie,
          Effect.andThen(PeerMcpClient.PeerTransportFailure.from({ kind: "sessionNotStarted" })),
        );
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(unsent.eventKey))?.state).toBe("pending");
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(unsent.eventKey))?.state).toBe("dispatched");
        archived = true;
        yield* delivery.drain();
        expect((yield* delivery.getDelivery(unsent.eventKey))?.state).toBe("cancelling");
        yield* delivery.drain();
        expect(calls.at(-1)?.tool).toBe("t3_lead_wake_cancel");
      }).pipe(Effect.provide(makeTestLayer().pipe(Layer.provide(layers))));
    },
  );
});
