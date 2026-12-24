import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  EnvironmentId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const instanceId = ProviderInstanceId.make("codex");
const otherInstanceId = ProviderInstanceId.make("codex-other");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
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
        capabilities: CodexProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      events: Stream.never,
    } as unknown as ProviderAdapter.ProviderAdapterSessionRuntime),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const makeLayerTest = (options?: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "secret-request-record" },
      ProviderAdapterRegistry.layerFromAdapters([
        adapter,
        { ...adapter, instanceId: otherInstanceId },
      ]),
      { ...options, databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
const layerTest = makeLayerTest();
const pooled = { driver: adapter.driver, disableOnUsageLimit: true };
const layerSpentProvider = makeLayerTest({
  settings: {
    providerInstances: {
      [instanceId]: {
        ...pooled,
        enabled: false,
        usageLimitDisabled: { at: "2026-11-11T20:00:00.000Z", message: "Usage limit reached." },
      },
      [otherInstanceId]: { ...pooled, enabled: true },
    },
  },
}).pipe(
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          instanceId: otherInstanceId,
          driver: adapter.driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-11T20:00:00.000Z",
          models: [
            {
              slug: modelSelection.model,
              name: modelSelection.model,
              isCustom: false,
              capabilities: null,
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ]),
    }),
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
      capabilities: CodexProviderCapabilities,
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
      readonly secretStatus?: "saved" | "declined";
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
  const openLegacy = Effect.fn("openLegacy")(function* (id: TurnItemId) {
    yield* record(`legacy:open:${scope}:${id}`, seededRoot, id);
    const { providerInstanceId: _provider, projectId: _project, ...card } = (yield* readCard(id))!;
    yield* projections.apply({
      id: EventId.make(`legacy:seed:${scope}:${id}`),
      type: "turn-item.updated",
      threadId: seededThreadId,
      occurredAt: now,
      payload: card,
    });
  });
  return {
    threadId: seededThreadId,
    runId: seededRunId,
    rootNodeId: seededRoot,
    turnId: seededTurnId,
    record,
    readCard,
    endRun,
    openLegacy,
    wakes,
  };
});

/**
 * A pending secret card must stay closable after a steering restart replaces the
 * run's root node: the card's stored node still identifies where it was asked.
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

    // The card still names its original node.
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

// Title retained by the upstream-sync gate. There is no longer a steer waiter.
it.effect(
  "dismisses pending secret cards on user steers, restarts, and interrupts, keeps them on queued or automatic steers, and awaits steer settlement",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedRunningTurn("secret-steer-dismiss", true);

      // Queued messages, agent steers, and scheduled steers leave the pending card open;
      // promoting the queued message to a user steer dismisses it immediately.
      const promotedCard = TurnItemId.make("turn-item:secret:promoted");
      yield* seeded.openLegacy(promotedCard);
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

      // Direct active user steer dismisses the legacy card.
      const directCard = TurnItemId.make("turn-item:secret:direct");
      yield* seeded.openLegacy(directCard);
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

      // Interrupt-restart steer dismisses pending cards before the worker runs.
      const restartCard = TurnItemId.make("turn-item:secret:restart");
      yield* seeded.openLegacy(restartCard);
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
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a durable secret card outlives its run, wakes the thread when answered, and closes with its thread",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      // Cards are stamped by the clock, after the seeded run was requested.
      yield* TestClock.setTime(DateTime.toEpochMillis(now) + 60_000);
      const card = TurnItemId.make("turn-item:secret:durable");
      const openCard = Effect.fn("openCard")(function* (
        scope: string,
        live = false,
        label?: string,
      ) {
        const seeded = yield* seedRunningTurn(scope, live);
        yield* seeded.record(
          `${scope}:open`,
          seeded.rootNodeId,
          card,
          label === undefined ? {} : { label },
        );
        if (live) return seeded;
        yield* seeded.endRun;
        // The agent is done, and the thread still asks the user for the secret.
        for (const shell of [
          yield* orchestrator.getThreadShell(seeded.threadId),
          ProjectionStore.threadShellFromProjection(
            yield* orchestrator.getThreadProjection(seeded.threadId),
          ),
        ]) {
          assert.equal(String(shell?.pendingRuntimeRequest?.id), card);
        }
        return seeded;
      });

      // The answer lands after the run: the same commit saves the card and wakes the thread.
      const answered = yield* openCard(
        "secret-durable-answer",
        false,
        `Booking details ${"A".repeat(300_000)}`,
      );
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("answer:snooze"),
        threadId: answered.threadId,
        snoozedUntil: "2099-01-01T00:00:00.000Z",
      });
      yield* answered.record("answer:saved", answered.rootNodeId, card, {
        secretStatus: "saved",
        label: "An answer cannot change the label",
      });
      const saved = yield* answered.readCard(card);
      assert.equal(saved?.secretStatus, "saved");
      assert.isNull(
        (yield* orchestrator.getThreadProjection(answered.threadId)).thread.snoozedUntil,
      );
      const [wake] = yield* answered.wakes(card);
      assert.include(wake?.text, `requestId "${card}"`);
      assert.include(wake?.text, "Booking details");
      assert.isBelow(wake!.text.length, 1024);
      assert.equal(wake?.notification?.sourceRunId, answered.runId);
      const woken = (yield* orchestrator.getThreadProjection(answered.threadId)).runs.find(
        (run) => run.userMessageId === wake?.id,
      );
      assert.isDefined(woken);
      assert.isNull((yield* orchestrator.getThreadShell(answered.threadId))?.pendingRuntimeRequest);

      yield* Effect.flip(
        answered.record("answer:duplicate", answered.rootNodeId, card, {
          secretStatus: "declined",
        }),
      );
      assert.lengthOf(yield* answered.wakes(card), 1);

      // Stop, settle and archive close the card. An answer that lost that race changes nothing
      // and wakes nobody.
      for (const close of [
        "thread.stop",
        "thread.settle",
        "thread.archive",
        "thread.delete",
      ] as const) {
        const closed = yield* openCard(`secret-durable-${close}`);
        yield* orchestrator.dispatch({
          type: close,
          commandId: CommandId.make(`close:${close}`),
          threadId: closed.threadId,
        });
        assert.equal((yield* closed.readCard(card))?.secretStatus, "cancelled", close);
        yield* Effect.flip(
          closed.record(`late:${close}`, closed.rootNodeId, card, { secretStatus: "saved" }),
        );
        assert.equal((yield* closed.readCard(card))?.secretStatus, "cancelled", close);
        assert.deepEqual(yield* closed.wakes(card), [], close);
      }

      const steered = yield* openCard("secret-durable-steered", true);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer-past-card"),
        threadId: steered.threadId,
        messageId: MessageId.make("message:steer-past-card"),
        text: "also check the lights",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: steered.runId },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* steered.readCard(card))?.secretStatus, "pending");

      // Once the user writes again the thread no longer waits on the card, which stays open.
      const movedOn = yield* openCard("secret-durable-moved-on");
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

it.effect("Stop disposes of a queued secret wake and refuses a new card from the stopped run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const seeded = yield* seedRunningTurn("secret-wake-stop", true);
    yield* seeded.record("stop:open", seeded.rootNodeId, cardId);
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("stop:snooze"),
      threadId: seeded.threadId,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    yield* seeded.record("stop:decline", seeded.rootNodeId, cardId, { secretStatus: "declined" });
    const [wake] = yield* seeded.wakes(cardId);
    assert.include(wake?.text, `requestId "${cardId}"`);
    const before = yield* orchestrator.getThreadProjection(seeded.threadId);
    assert.isNull(before.thread.snoozedUntil);
    const wakeRun = before.runs.find((run) => run.userMessageId === wake?.id);
    assert.equal(wakeRun?.status, "queued");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop:thread"),
      threadId: seeded.threadId,
    });
    const after = yield* orchestrator.getThreadProjection(seeded.threadId);
    assert.equal(after.runs.find((run) => run.id === wakeRun?.id)?.status, "cancelled");
    assert.lengthOf(yield* seeded.wakes(cardId), 1);
    assert.equal(after.runs.find((run) => run.id === seeded.runId)?.status, "running");
    yield* Effect.flip(seeded.record("stop:late-open", seeded.rootNodeId, staleCardId));
    assert.isUndefined(yield* seeded.readCard(staleCardId));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a handoff fences late answers and closes durable cards when the thread departs", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const seeded = yield* seedRunningTurn("secret-handoff");
    yield* seeded.record("handoff:open", seeded.rootNodeId, cardId);
    yield* seeded.endRun;
    const base = { handoffId: "test-move", environmentId: EnvironmentId.make("box"), label: "Box" };
    yield* orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("handoff:departing"),
      threadId: seeded.threadId,
      expected: null,
      handoff: { ...base, state: "departing", projectId },
    });
    const late = () =>
      seeded
        .record(`handoff:answer:${lateAttempt++}`, seeded.rootNodeId, cardId, {
          secretStatus: "saved",
        })
        .pipe(Effect.flip);
    let lateAttempt = 1;
    assert.equal((yield* late())._tag, "OrchestratorThreadMovedError");
    yield* orchestrator.dispatch({
      type: "thread.handoff.update",
      commandId: CommandId.make("handoff:departed"),
      threadId: seeded.threadId,
      expected: "departing",
      handoff: { ...base, state: "departed", threadId: ThreadId.make("thread:box") },
    });
    assert.equal((yield* seeded.readCard(cardId))?.secretStatus, "cancelled");
    assert.equal((yield* late())._tag, "OrchestratorThreadMovedError");
    assert.isEmpty(yield* seeded.wakes(cardId));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("legacy cards do not wake the agent and cannot be answered after their run ends", () =>
  Effect.gen(function* () {
    const seeded = yield* seedRunningTurn("secret-legacy");
    yield* seeded.openLegacy(cardId);
    yield* seeded.openLegacy(staleCardId);
    yield* seeded.record("legacy:answer", seeded.rootNodeId, cardId, { secretStatus: "declined" });
    assert.equal((yield* seeded.readCard(cardId))?.secretStatus, "declined");
    assert.isEmpty(yield* seeded.wakes(cardId));
    yield* seeded.endRun;
    yield* Effect.flip(
      seeded.record("legacy:late-answer", seeded.rootNodeId, staleCardId, {
        secretStatus: "saved",
      }),
    );
    assert.isEmpty(yield* seeded.wakes(staleCardId));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["provider switch", "project move", "wake failover"] as const)(
  "refuses a secret answer after a %s during storage and removes the saved value",
  (change) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      const seeded = yield* seedRunningTurn("secret-answer-race");
      yield* seeded.record("race:open", seeded.rootNodeId, cardId);
      yield* seeded.endRun;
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

      const stored = new Map<string, Uint8Array>();
      const moveOrSwitch = Effect.gen(function* () {
        if (change === "project move") {
          yield* orchestrator.dispatch({
            type: "thread.project.adopt-folder",
            commandId: CommandId.make("race:adopt"),
            threadId: seeded.threadId,
            projectId: movedProjectId,
          });
        } else if (change === "provider switch") {
          yield* orchestrator.dispatch({
            type: "provider.switch",
            commandId: CommandId.make("race:provider-switch"),
            threadId: seeded.threadId,
            modelSelection: { ...modelSelection, instanceId: otherInstanceId },
          });
        }
      });
      const dependencies = Layer.mergeAll(
        NodeCrypto.layer,
        NodeServices.layer,
        Layer.mock(SecretResolver.SecretResolver)({}),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          directory: "/unused",
          getOrCreateRandom: () => Effect.succeed(new Uint8Array(32)),
          set: (name, value) =>
            Effect.sync(() => void stored.set(name, value)).pipe(
              Effect.andThen(moveOrSwitch),
              Effect.orDie,
            ),
          create: (name, value) =>
            Effect.sync(() => void stored.set(name, value)).pipe(
              Effect.andThen(moveOrSwitch),
              Effect.orDie,
            ),
          remove: (name) => Effect.sync(() => void stored.delete(name)),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: orchestrator.dispatch,
          getThreadRecords: orchestrator.getThreadRecords,
        }),
      );
      const refused = yield* Effect.gen(function* () {
        const requests = yield* SecretRequests.SecretRequests;
        return yield* requests
          .answer({
            threadId: seeded.threadId,
            turnItemId: cardId,
            answer: { type: "save", secret: "example-token" },
          })
          .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "accepted" }));
      }).pipe(Effect.provide(SecretRequests.layer.pipe(Layer.provide(dependencies))));
      assert.equal(refused, "record_failed");
      assert.equal(stored.size, 0);
      assert.isEmpty(yield* seeded.wakes(cardId));
      const shell = yield* orchestrator.getThreadShell(seeded.threadId);
      if (change === "wake failover") {
        assert.equal((yield* seeded.readCard(cardId))?.secretStatus, "pending");
        assert.equal(shell?.providerInstanceId, instanceId);
      } else {
        assert.equal((yield* seeded.readCard(cardId))?.secretStatus, "cancelled");
        assert.isNull(shell?.pendingRuntimeRequest);
      }
    }).pipe(Effect.provide(change === "wake failover" ? layerSpentProvider : layerTest)),
);
