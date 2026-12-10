import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: (input) =>
    Effect.succeed({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      providerSessionId: input.providerSessionId,
      providerSession: {
        id: input.providerSessionId,
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        status: "ready",
        cwd: input.runtimePolicy.cwd,
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "secret-request-record" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const projectId = ProjectId.make("project:secret-request-record");
const movedProjectId = ProjectId.make("project:secret-request-record:moved");
const threadId = ThreadId.make("thread:secret-request-record");
const providerThreadId = ProviderThreadId.make("provider-thread:secret-request-record");
const runId = RunId.make("run:secret-request-record");
const steeredAttemptId = RunAttemptId.make("attempt:secret-request-record:2");
const originalRoot = NodeId.make("node:secret-request-record:original");
const steeredRoot = NodeId.make("node:secret-request-record:steered");
const originalTurnId = ProviderTurnId.make("provider-turn:secret-request-record:original");
const messageId = MessageId.make("message:secret-request-record");
const cardId = TurnItemId.make("turn-item:secret-request:secret-request-record");
const staleCardId = TurnItemId.make("turn-item:secret-request:secret-request-record:stale");
const now = DateTime.makeUnsafe("2026-11-11T20:00:00.000Z");

const seedRunningTurn = Effect.fn("seedRunningTurn")(function* (
  scope: string,
  openSession = false,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const seededThreadId = ThreadId.make(`thread:${scope}`);
  const seededSessionId = ProviderSessionId.make(`session:${scope}`);
  const seededProviderThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
  const seededRunId = RunId.make(`run:${scope}`);
  const seededAttemptId = RunAttemptId.make(`attempt:${scope}:1`);
  const seededRoot = NodeId.make(`node:${scope}:original`);
  const seededTurnId = ProviderTurnId.make(`provider-turn:${scope}:original`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${scope}`),
    threadId: seededThreadId,
    projectId,
    title: scope,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  if (openSession) {
    yield* providerSessions.open({
      threadId: seededThreadId,
      providerSessionId: seededSessionId,
      modelSelection,
      runtimePolicy: {
        cwd: process.cwd(),
        runtimeMode: "full-access",
        interactionMode: "default",
      },
    });
  }
  yield* projections.apply({
    id: EventId.make(`${scope}:session`),
    type: "provider-session.attached",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededSessionId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      status: "ready",
      cwd: "/repo",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:provider-thread`),
    type: "provider-thread.updated",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededProviderThreadId,
      driver: adapter.driver,
      providerInstanceId: instanceId,
      providerSessionId: seededSessionId,
      appThreadId: seededThreadId,
      ownerNodeId: null,
      nativeThreadRef: { driver: adapter.driver, nativeId: `native:${scope}`, strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:run`),
    type: "run.created",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededRunId,
      threadId: seededThreadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId: seededProviderThreadId,
      userMessageId: MessageId.make(`message:${scope}`),
      rootNodeId: seededRoot,
      activeAttemptId: seededAttemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:node`),
    type: "node.updated",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededRoot,
      threadId: seededThreadId,
      runId: seededRunId,
      parentNodeId: null,
      rootNodeId: seededRoot,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId: seededProviderThreadId,
      providerTurnId: seededTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:attempt-1`),
    type: "run-attempt.created",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededAttemptId,
      runId: seededRunId,
      attemptOrdinal: 1,
      rootNodeId: seededRoot,
      providerInstanceId: instanceId,
      providerThreadId: seededProviderThreadId,
      providerTurnId: seededTurnId,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });
  yield* projections.apply({
    id: EventId.make(`${scope}:turn`),
    type: "provider-turn.updated",
    threadId: seededThreadId,
    occurredAt: now,
    payload: {
      id: seededTurnId,
      providerThreadId: seededProviderThreadId,
      nodeId: seededRoot,
      runAttemptId: seededAttemptId,
      nativeTurnRef: { driver: adapter.driver, nativeId: `turn:${scope}`, strength: "strong" },
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  });

  const record = (
    commandId: string,
    nodeId: NodeId,
    turnItemId: TurnItemId,
    change: {
      readonly detached?: true;
      readonly delivered?: true;
      readonly secretStatus?: "saved" | "declined";
      readonly call?: { readonly id: string; readonly runId: RunId; readonly nodeId: NodeId };
      readonly label?: string;
    } = {},
  ) =>
    orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make(commandId),
      threadId: seededThreadId,
      runId: seededRunId,
      nodeId,
      turnItemId,
      label: "Booking details",
      reason: "To check the passenger in.",
      secretStatus: "pending" as const,
      ...change,
    });
  const endRun = Effect.gen(function* () {
    const run = (yield* orchestrator.getThreadProjection(seededThreadId)).runs.find(
      (candidate) => candidate.id === seededRunId,
    )!;
    yield* projections.apply({
      id: EventId.make(`${scope}:run-completed`),
      type: "run.updated",
      threadId: seededThreadId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
  });
  /** A later run in the thread, running under its own root, as a wake or a user message starts. */
  const laterRun = Effect.fn("laterRun")(function* (name: string) {
    const asked = (yield* orchestrator.getThreadProjection(seededThreadId)).runs.find(
      (candidate) => candidate.id === seededRunId,
    )!;
    const id = RunId.make(`run:${scope}:${name}`);
    const rootNodeId = NodeId.make(`node:${scope}:${name}`);
    const attemptId = RunAttemptId.make(`attempt:${scope}:${name}`);
    const turnId = ProviderTurnId.make(`provider-turn:${scope}:${name}`);
    yield* projections.apply({
      id: EventId.make(`${scope}:${name}:run`),
      type: "run.created",
      threadId: seededThreadId,
      occurredAt: now,
      payload: {
        ...asked,
        id,
        ordinal: 2,
        userMessageId: MessageId.make(`message:${scope}:${name}`),
        rootNodeId,
        activeAttemptId: attemptId,
        status: "running",
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:${name}:node`),
      type: "node.updated",
      threadId: seededThreadId,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId: seededThreadId,
        runId: id,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: true,
        providerThreadId: seededProviderThreadId,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:${name}:attempt`),
      type: "run-attempt.created",
      threadId: seededThreadId,
      occurredAt: now,
      payload: {
        id: attemptId,
        runId: id,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: instanceId,
        providerThreadId: seededProviderThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`${scope}:${name}:turn`),
      type: "provider-turn.updated",
      threadId: seededThreadId,
      occurredAt: now,
      payload: {
        id: turnId,
        providerThreadId: seededProviderThreadId,
        nodeId: rootNodeId,
        runAttemptId: attemptId,
        nativeTurnRef: {
          driver: adapter.driver,
          nativeId: `turn:${scope}:${name}`,
          strength: "strong",
        },
        ordinal: 2,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    const end = (status: "completed" | "cancelled") =>
      Effect.gen(function* () {
        const run = (yield* orchestrator.getThreadProjection(seededThreadId)).runs.find(
          (candidate) => candidate.id === id,
        )!;
        yield* projections.apply({
          id: EventId.make(`${scope}:${name}:run-${status}`),
          type: "run.updated",
          threadId: seededThreadId,
          occurredAt: now,
          payload: { ...run, status, completedAt: now },
        });
      });
    return { id, rootNodeId, end };
  });
  const wakes = (turnItemId: TurnItemId) =>
    orchestrator
      .getThreadProjection(seededThreadId)
      .pipe(
        Effect.map((projection) =>
          projection.messages.filter(
            (message) => message.id === MessageId.make(`message:secret-request:${turnItemId}`),
          ),
        ),
      );
  const readCard = (id: TurnItemId) =>
    projections
      .getThreadRecords(seededThreadId, ["turnItems"], {
        turnItemTypes: ["secret_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) => {
          const item = records.turnItems.find((candidate) => candidate.id === id);
          return item?.type === "secret_request" ? item : undefined;
        }),
      );
  return {
    threadId: seededThreadId,
    runId: seededRunId,
    rootNodeId: seededRoot,
    turnId: seededTurnId,
    record,
    readCard,
    endRun,
    laterRun,
    wakes,
  };
});

/**
 * A pending secret card must stay closable after a steering restart replaces the
 * run's root node: the call that opened it only ever carries the card's own node,
 * so rejecting that node wedges the card open forever.
 */
it.effect("closes a secret card recorded under an earlier root after a steering restart", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const { record, readCard } = yield* seedRunningTurn("secret-request-record");

    yield* record("secret-request-record:open", originalRoot, cardId);
    const opened = yield* readCard(cardId);
    assert.equal(opened?.secretStatus, "pending");
    assert.equal(opened?.providerTurnId, originalTurnId);

    // The user steers while the card waits: the run's root moves to a new attempt.
    yield* projections.apply({
      id: EventId.make("secret-request-record:run-steered"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: steeredRoot,
        activeAttemptId: steeredAttemptId,
        status: "starting",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("secret-request-record:attempt-2"),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id: steeredAttemptId,
        runId,
        attemptOrdinal: 2,
        rootNodeId: steeredRoot,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "steering_restart",
        status: "pending",
        startedAt: null,
        completedAt: null,
      },
    });

    // The waiting call only carries the card's own node; closing must still work.
    yield* orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make("secret-request-record:close"),
      threadId,
      runId,
      nodeId: originalRoot,
      turnItemId: cardId,
      label: "Booking details",
      reason: "To check the passenger in.",
      secretStatus: "cancelled" as const,
    });
    const cancelled = yield* readCard(cardId);
    assert.equal(cancelled?.secretStatus, "cancelled");
    assert.equal(cancelled?.status, "cancelled");
    // Closing through the card's own node keeps the identity it was asked with,
    // even though the run's active attempt has no provider turn of its own.
    assert.equal(cancelled?.nodeId, originalRoot);
    assert.equal(cancelled?.providerTurnId, originalTurnId);

    // A new card may not be opened under the stale root.
    const stale = yield* Effect.flip(
      record("secret-request-record:stale-open", originalRoot, staleCardId),
    );
    assert.match(String((stale as { cause?: unknown }).cause ?? ""), /is not the root of run/);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dismisses pending secret cards on user steers, restarts, and interrupts, keeps them on queued or automatic steers, and awaits steer settlement",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const seeded = yield* seedRunningTurn("secret-steer-dismiss", true);

      // Queued messages, agent steers, and scheduled steers leave the pending card open;
      // promoting the queued message to a user steer dismisses it immediately.
      const promotedCard = TurnItemId.make("turn-item:secret:promoted");
      yield* seeded.record("open:promoted", seeded.rootNodeId, promotedCard);
      assert.isNotNull(
        (yield* orchestrator.getThreadShell(seeded.threadId))?.pendingRuntimeRequest,
      );

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("queue-while-secret"),
        threadId: seeded.threadId,
        messageId: MessageId.make("message:queued"),
        text: "after this, check the lights",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("agent-steer-while-secret"),
        threadId: seeded.threadId,
        messageId: MessageId.make("message:agent-steer"),
        text: "background agent update",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: seeded.runId },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("scheduled-steer-while-secret"),
        threadId: seeded.threadId,
        messageId: MessageId.make("message:scheduled-steer"),
        text: "scheduled reminder",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: seeded.runId },
        createdBy: "user",
        creationSource: "server",
        scheduledTaskId: ScheduledTaskId.make("task:scheduled-secret"),
      });
      assert.equal((yield* seeded.readCard(promotedCard))?.secretStatus, "pending");

      const queuedRun = (yield* orchestrator.getThreadProjection(seeded.threadId)).runs.find(
        (run) => run.status === "queued",
      )!;
      yield* orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("promote-steer"),
        threadId: seeded.threadId,
        queuedRunId: queuedRun.id,
        targetRunId: seeded.runId,
      });
      assert.equal((yield* seeded.readCard(promotedCard))?.secretStatus, "cancelled");
      assert.isNull((yield* orchestrator.getThreadShell(seeded.threadId))?.pendingRuntimeRequest);

      // Direct active user steer dismisses the card and `awaitActiveSteerDelivery` waits until settled.
      const directCard = TurnItemId.make("turn-item:secret:direct");
      yield* seeded.record("open:direct", seeded.rootNodeId, directCard);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("direct-steer"),
        threadId: seeded.threadId,
        messageId: MessageId.make("message:direct-steer"),
        text: "im signed into it with google",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: seeded.runId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* seeded.readCard(directCard))?.secretStatus, "cancelled");
      assert.isNull((yield* orchestrator.getThreadShell(seeded.threadId))?.pendingRuntimeRequest);

      const waiter = yield* orchestrator
        .awaitActiveSteerDelivery(seeded.threadId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      assert.isUndefined(waiter.pollUnsafe());
      const cancelledIds = yield* outbox.cancelUnsettled({
        threadId: seeded.threadId,
        effectTypes: ["provider-turn.steer"],
        reason: "settled in test",
      });
      assert.isAbove(cancelledIds.length, 0);
      yield* outbox.signalCancellations(cancelledIds);
      yield* Fiber.join(waiter);

      // Interrupt-restart steer dismisses pending cards before the worker runs.
      const restartCard = TurnItemId.make("turn-item:secret:restart");
      yield* seeded.record("open:restart", seeded.rootNodeId, restartCard);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-steer"),
        threadId: seeded.threadId,
        messageId: MessageId.make("message:restart-steer"),
        text: "start over with google",
        attachments: [],
        dispatchMode: { type: "restart_active", targetRunId: seeded.runId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* seeded.readCard(restartCard))?.secretStatus, "cancelled");

      // `run.interrupt` (Stop or interrupt-then-queue restart) also dismisses pending cards.
      const interrupted = yield* seedRunningTurn("secret-interrupt-dismiss");
      const interruptCard = TurnItemId.make("turn-item:secret:interrupt");
      yield* interrupted.record("open:interrupt", interrupted.rootNodeId, interruptCard);
      yield* interrupted.record("detach:interrupt", interrupted.rootNodeId, interruptCard, {
        detached: true,
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-while-secret"),
        threadId: interrupted.threadId,
        runId: interrupted.runId,
        reason: "user_stop",
      });
      assert.equal((yield* interrupted.readCard(interruptCard))?.secretStatus, "cancelled");
      assert.isNull(
        (yield* orchestrator.getThreadShell(interrupted.threadId))?.pendingRuntimeRequest,
      );
      yield* orchestrator.awaitActiveSteerDelivery(interrupted.threadId);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a detached secret card outlives its run, wakes the thread when answered, and closes only when the user stops or moves on",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // Cards are stamped by the clock, after the seeded run was requested.
      yield* TestClock.setTime(DateTime.toEpochMillis(now) + 60_000);
      const card = TurnItemId.make("turn-item:secret:durable");
      const openDetached = Effect.fn("openDetached")(function* (scope: string, live = false) {
        const seeded = yield* seedRunningTurn(scope, live);
        yield* seeded.record(`${scope}:open`, seeded.rootNodeId, card);
        yield* seeded.record(`${scope}:detach`, seeded.rootNodeId, card, { detached: true });
        if (live) return seeded;
        yield* seeded.endRun;
        // The agent is done, and the thread still asks the user for the secret.
        assert.equal((yield* seeded.readCard(card))?.detached, true);
        assert.isNotNull(
          (yield* orchestrator.getThreadShell(seeded.threadId))?.pendingRuntimeRequest,
        );
        return seeded;
      });

      // The answer lands after the run: the same commit saves the card and wakes the thread.
      const answered = yield* openDetached("secret-durable-answer");
      yield* answered.record("answer:saved", answered.rootNodeId, card, { secretStatus: "saved" });
      const saved = yield* answered.readCard(card);
      assert.equal(saved?.secretStatus, "saved");
      assert.isUndefined(saved?.detached);
      const [wake] = yield* answered.wakes(card);
      assert.equal(wake?.notification?.sourceRunId, answered.runId);
      const woken = (yield* orchestrator.getThreadProjection(answered.threadId)).runs.find(
        (run) => run.userMessageId === wake?.id,
      );
      assert.isDefined(woken);
      assert.isNull((yield* orchestrator.getThreadShell(answered.threadId))?.pendingRuntimeRequest);

      // A call is still waiting on an attached card: the answer is that call's to return, and
      // marking it delivered wakes nobody.
      const attached = yield* seedRunningTurn("secret-durable-attached");
      const call = { id: "attached:call", runId: attached.runId, nodeId: attached.rootNodeId };
      yield* attached.record("attached:open", attached.rootNodeId, card, { call });
      yield* attached.record("attached:saved", attached.rootNodeId, card, {
        secretStatus: "saved",
      });
      assert.include(yield* attached.readCard(card), { secretStatus: "saved" });
      assert.isUndefined((yield* attached.readCard(card))?.delivered);
      yield* attached.record("attached:delivered", attached.rootNodeId, card, {
        call,
        delivered: true,
      });
      assert.equal((yield* attached.readCard(card))?.delivered, true);
      // Letting go after returning it changes nothing.
      yield* attached.record("attached:let-go", attached.rootNodeId, card, {
        call,
        detached: true,
      });
      assert.deepEqual(yield* attached.wakes(card), []);

      // Stop, settle and archive close the card. An answer that lost that race changes nothing
      // and wakes nobody.
      for (const close of ["thread.stop", "thread.settle", "thread.archive"] as const) {
        const closed = yield* openDetached(`secret-durable-${close}`);
        yield* orchestrator.dispatch({
          type: close,
          commandId: CommandId.make(`close:${close}`),
          threadId: closed.threadId,
        });
        assert.equal((yield* closed.readCard(card))?.secretStatus, "cancelled", close);
        yield* closed.record(`late:${close}`, closed.rootNodeId, card, { secretStatus: "saved" });
        assert.equal((yield* closed.readCard(card))?.secretStatus, "cancelled", close);
        assert.deepEqual(yield* closed.wakes(card), [], close);
      }

      // No call waits on a detached card, so a steer has nothing to unblock by closing it.
      const steered = yield* openDetached("secret-durable-steered", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-past-detached"),
        threadId: steered.threadId,
        messageId: MessageId.make("message:steer-past-detached"),
        text: "also check the lights",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: steered.runId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* steered.readCard(card))?.secretStatus, "pending");

      // Once the user writes again the thread no longer waits on the card, which stays open.
      const movedOn = yield* openDetached("secret-durable-moved-on");
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("moved-on"),
        threadId: movedOn.threadId,
        messageId: MessageId.make("message:moved-on"),
        text: "never mind, look at the lights first",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.isNull((yield* orchestrator.getThreadShell(movedOn.threadId))?.pendingRuntimeRequest);
      assert.equal((yield* movedOn.readCard(card))?.secretStatus, "pending");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "the answer's commit hands it to the call still waiting on the card, or wakes the thread when that call's run is over",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* TestClock.setTime(DateTime.toEpochMillis(now) + 60_000);
      const card = TurnItemId.make("turn-item:secret:waiter");
      const setRun = Effect.fn("setRun")(function* (
        seeded: { readonly threadId: ThreadId; readonly runId: RunId },
        change: Partial<OrchestrationV2Run>,
        name: string,
      ) {
        const run = (yield* orchestrator.getThreadProjection(seeded.threadId)).runs.find(
          (candidate) => candidate.id === seeded.runId,
        )!;
        yield* projections.apply({
          id: EventId.make(`${seeded.threadId}:${name}`),
          type: "run.updated",
          threadId: seeded.threadId,
          occurredAt: now,
          payload: { ...run, ...change },
        });
      });
      const attachedHere = Effect.fn("attachedHere")(function* (scope: string) {
        const seeded = yield* seedRunningTurn(scope);
        const call = { id: `${scope}:call`, runId: seeded.runId, nodeId: seeded.rootNodeId };
        yield* seeded.record(`${scope}:open`, seeded.rootNodeId, card, { call });
        return { ...seeded, call };
      });

      // A crash or a failed detach left the card attached in a run that is over: the shell still
      // shows the thread waiting on the user, and the answer wakes it.
      const stranded = yield* attachedHere("secret-waiter-stranded");
      yield* stranded.endRun;
      assert.isUndefined((yield* stranded.readCard(card))?.detached);
      assert.isNotNull(
        (yield* orchestrator.getThreadShell(stranded.threadId))?.pendingRuntimeRequest,
      );
      yield* stranded.record("stranded:saved", stranded.rootNodeId, card, {
        secretStatus: "saved",
      });
      const [wake] = yield* stranded.wakes(card);
      assert.include(wake?.text, `requestId "${card}"`);

      // A run that is only draining after its turn (`waiting`) reads no tool result.
      const draining = yield* attachedHere("secret-waiter-draining");
      yield* setRun(draining, { status: "waiting" }, "draining");
      yield* draining.record("draining:saved", draining.rootNodeId, card, {
        secretStatus: "saved",
      });
      assert.isUndefined((yield* draining.readCard(card))?.waitingCall);
      assert.lengthOf(yield* draining.wakes(card), 1);

      // A steering restart moved the run to another provider: the call that asked is gone.
      const switched = yield* attachedHere("secret-waiter-switched");
      yield* setRun(
        switched,
        { providerInstanceId: ProviderInstanceId.make("claude") },
        "switched",
      );
      yield* switched.record("switched:saved", switched.rootNodeId, card, {
        secretStatus: "saved",
      });
      assert.lengthOf(yield* switched.wakes(card), 1);

      // The call held the answer but was aborted before returning it: letting go wakes the
      // thread once. So does marking it delivered after the call's run ended.
      for (const exit of ["let-go", "late-delivery"] as const) {
        const held = yield* attachedHere(`secret-waiter-${exit}`);
        yield* held.record(`${exit}:saved`, held.rootNodeId, card, { secretStatus: "saved" });
        assert.deepEqual((yield* held.readCard(card))?.waitingCall, held.call);
        assert.deepEqual(yield* held.wakes(card), []);
        if (exit === "late-delivery") yield* held.endRun;
        for (const attempt of [1, 2]) {
          yield* held.record(`${exit}:${attempt}`, held.rootNodeId, card, {
            call: held.call,
            ...(exit === "let-go" ? { detached: true } : { delivered: true }),
          });
        }
        assert.isUndefined((yield* held.readCard(card))?.delivered, exit);
        assert.lengthOf(yield* held.wakes(card), 1, exit);
      }

      // The server died while the call held the answer: startup recovery queues the wake effect,
      // and the worker wakes the thread once, however often the effect runs.
      const restarted = yield* attachedHere("secret-waiter-restarted");
      yield* restarted.record("restarted:saved", restarted.rootNodeId, card, {
        secretStatus: "saved",
      });
      assert.deepEqual(yield* restarted.wakes(card), []);
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      for (const attempt of [1, 2]) {
        const commandId = CommandId.make(`secret-waiter-restarted:recovery:${attempt}`);
        yield* eventSink.writeWithEffects({
          commandId,
          events: [],
          effects: [
            {
              id: `effect:secret-request-wake:${card}:${attempt}`,
              commandId,
              threadId: restarted.threadId,
              request: { type: "secret-request.wake", turnItemId: card },
            },
          ],
        });
        yield* worker.drain();
      }
      assert.lengthOf(yield* restarted.wakes(card), 1);

      // A later run's call waits on a card an earlier run opened, and the retry keeps what the
      // user was asked. The thread shows it waiting on the user while that call waits.
      const reattach = Effect.fn("reattach")(function* (scope: string, openSession = false) {
        const seeded = yield* seedRunningTurn(scope, openSession);
        yield* seeded.record(`${scope}:open`, seeded.rootNodeId, card);
        yield* seeded.record(`${scope}:detach`, seeded.rootNodeId, card, { detached: true });
        yield* seeded.endRun;
        const later = yield* seeded.laterRun("later");
        const call = { id: `${scope}:call`, runId: later.id, nodeId: later.rootNodeId };
        yield* seeded.record(`${scope}:attach`, seeded.rootNodeId, card, {
          call,
          label: "A different label",
        });
        const attached = yield* seeded.readCard(card);
        assert.equal(attached?.label, "Booking details");
        assert.deepEqual(attached?.waitingCall, call);
        assert.isUndefined(attached?.detached);
        return { ...seeded, later, call };
      });
      const live = yield* reattach("secret-waiter-live");
      for (const shell of [
        yield* orchestrator.getThreadShell(live.threadId),
        ProjectionStore.threadShellFromProjection(
          yield* orchestrator.getThreadProjection(live.threadId),
        ),
      ]) {
        assert.equal(String(shell?.pendingRuntimeRequest?.id), card);
      }
      // Another call that let go of it changes nothing.
      yield* live.record("live:stale-detach", live.rootNodeId, card, {
        detached: true,
        call: { ...live.call, id: "secret-waiter-live:stale-call" },
      });
      assert.deepEqual((yield* live.readCard(card))?.waitingCall, live.call);
      // Only a call in the card's own run holds an answer: this one wakes the thread, and the
      // later call returns `pending`.
      yield* live.record("live:saved", live.rootNodeId, card, { secretStatus: "saved" });
      assert.equal((yield* live.readCard(card))?.secretStatus, "saved");
      assert.isUndefined((yield* live.readCard(card))?.waitingCall);
      assert.lengthOf(yield* live.wakes(card), 1);

      // Stopping or steering the later run frees its call by closing the card it waits on.
      const stopped = yield* reattach("secret-waiter-stopped");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("secret-waiter-stopped:interrupt"),
        threadId: stopped.threadId,
        runId: stopped.later.id,
        reason: "user_stop",
      });
      assert.equal((yield* stopped.readCard(card))?.secretStatus, "cancelled");
      const steered = yield* reattach("secret-waiter-steered", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("secret-waiter-steered:steer"),
        threadId: steered.threadId,
        messageId: MessageId.make("message:secret-waiter-steered"),
        text: "use the staging one",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: steered.later.id },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* steered.readCard(card))?.secretStatus, "cancelled");

      // Deleting the thread closes its card in the same commit; a stale answer is refused.
      const deleted = yield* seedRunningTurn("secret-waiter-deleted");
      yield* deleted.record("deleted:open", deleted.rootNodeId, card);
      yield* deleted.record("deleted:detach", deleted.rootNodeId, card, { detached: true });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("secret-waiter-deleted:delete"),
        threadId: deleted.threadId,
      });
      assert.equal((yield* deleted.readCard(card))?.secretStatus, "cancelled");
      const refused = yield* Effect.flip(
        deleted.record("deleted:late", deleted.rootNodeId, card, { secretStatus: "saved" }),
      );
      assert.match(String((refused as { cause?: unknown }).cause ?? ""), /is deleted/);
      assert.equal((yield* deleted.readCard(card))?.secretStatus, "cancelled");

      // Moving the thread to another project closes its card; a late answer changes nothing.
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      for (const id of [projectId, movedProjectId]) {
        yield* projectStore.apply({
          type: "project.created",
          payload: {
            projectId: id,
            title: id,
            workspaceRoot: "/repo-secret-move",
            defaultModelSelection: null,
            scripts: [],
            createdAt: DateTime.formatIso(now),
            updatedAt: DateTime.formatIso(now),
          },
        } as never);
      }
      const moved = yield* seedRunningTurn("secret-waiter-moved");
      yield* moved.record("moved:open", moved.rootNodeId, card);
      yield* moved.record("moved:detach", moved.rootNodeId, card, { detached: true });
      yield* moved.endRun;
      yield* orchestrator.dispatch({
        type: "thread.project.adopt-folder",
        commandId: CommandId.make("secret-waiter-moved:adopt"),
        threadId: moved.threadId,
        projectId: movedProjectId,
      });
      assert.equal((yield* moved.readCard(card))?.secretStatus, "cancelled");
      yield* moved.record("moved:late", moved.rootNodeId, card, { secretStatus: "saved" });
      assert.equal((yield* moved.readCard(card))?.secretStatus, "cancelled");
      assert.deepEqual(yield* moved.wakes(card), []);
    }).pipe(Effect.provide(layerTest)),
);
