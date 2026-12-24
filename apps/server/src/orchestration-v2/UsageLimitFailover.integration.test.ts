import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { markInstanceSpent, restoreSpentInstance } from "../cli/pool.ts";
import * as ServerConfig from "../config.ts";
import { disableInstanceOnExhaustedQuota } from "../provider/usageLimitAutoDisable.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { layerNoTaskFolders } from "../../testkit/ProviderTurnStartFixtures.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as UsageLimitFailoverWorker from "./UsageLimitFailoverWorker.ts";

const cursor = ProviderDriverKind.make("cursor");
const codex = ProviderDriverKind.make("codex");
const model = "claude-opus-5-5";
const instance = (name: string) => ProviderInstanceId.make(name);

const spent = instance("cursor_spent");
const busy = instance("cursor_busy");
const fresh = instance("cursor_fresh");
const manual = instance("cursor_manual");
const reserve = instance("cursor_reserve");
// A second, independent pool: its failover is the barrier that proves the worker has already
// decided about every earlier failure, since it handles failure events in commit order.
const sentinelSource = instance("codex_sentinel_source");
const sentinelTarget = instance("codex_sentinel_target");

interface PoolMember {
  readonly continuationKey?: string;
  readonly driver: ProviderDriverKind;
  readonly usedPercent: number;
  readonly enabled?: boolean;
  /** Default: only `model`. */
  readonly models?: ReadonlyArray<string>;
  /** The provider rejects every turn on this instance with this failure. */
  readonly failure?: OrchestrationV2ProviderFailure;
  /** Turns on this instance stay in flight until this opens. */
  readonly gate?: Deferred.Deferred<void>;
}

const quotaSpent = makeProviderFailure({
  class: "usage_limit",
  message: "You've hit your usage limit.",
  code: "usage_limit",
  retryable: false,
});

// Pooled threads start on the member with the most headroom, so the failing source gets it.
const sentinelPool: Record<string, PoolMember> = {
  [sentinelSource]: { driver: codex, usedPercent: 0, failure: quotaSpent },
  [sentinelTarget]: { driver: codex, usedPercent: 50 },
};

const selection = (instanceId: ProviderInstanceId): ModelSelection => ({ instanceId, model });

const layerPlatform = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-usage-limit-failover-",
});
const layerCheckpointStore = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatform),
    ),
  ),
);

/** The provider boundary: a CLI that streams a turn and then either completes or fails it. */
const makeProviderInstance = (
  instanceId: ProviderInstanceId,
  member: PoolMember,
  startedTurns: Ref.Ref<ReadonlyArray<ProviderInstanceId>>,
  deliveries: Ref.Ref<ReadonlyArray<ProviderAdapter.ProviderAdapterTurnInput>>,
  resumes: Ref.Ref<ReadonlyArray<ProviderInstanceId>>,
): ProviderInstance => {
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver: member.driver,
    getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        const unused = () => Effect.die("unused by the failover tests");
        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId,
          driver: member.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession: {
            id: sessionInput.providerSessionId,
            driver: member.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
            model,
            capabilities: AcpProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromPubSub(events),
          ensureThread: (threadInput) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${instanceId}:${threadInput.threadId}`),
              driver: member.driver,
              providerInstanceId: instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: threadInput.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver: member.driver,
                nativeId: `${instanceId}:${threadInput.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) =>
            Ref.update(resumes, (ids) => [...ids, instanceId]).pipe(Effect.as(providerThread)),
          compactThread: unused,
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              yield* Ref.update(deliveries, (inputs) => [...inputs, turnInput]);
              yield* Ref.update(startedTurns, (started) => [...started, instanceId]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${instanceId}:${turnInput.attemptId}`,
              );
              const status = member.failure === undefined ? "completed" : "failed";
              const publish = (event: ProviderAdapter.ProviderAdapterEvent) =>
                PubSub.publish(events, event);
              const publishTurn = (
                turnStatus: "running" | typeof status,
                startedAt: DateTime.Utc,
                completedAt: DateTime.Utc | null,
              ) =>
                publish({
                  type: "provider_turn.updated",
                  driver: member.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: member.driver,
                      nativeId: `native-turn:${turnInput.attemptId}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: turnStatus,
                    startedAt,
                    completedAt,
                  },
                });
              const startedAt = yield* DateTime.now;
              if (member.gate !== undefined) {
                yield* publishTurn("running", startedAt, null);
                yield* Deferred.await(member.gate);
              }
              const at = yield* DateTime.now;
              yield* publishTurn(status, startedAt, at);
              yield* publish({
                type: "turn_item.updated",
                driver: member.driver,
                turnItem: {
                  id: TurnItemId.make(`turn-item:${instanceId}:${turnInput.attemptId}`),
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  nodeId: turnInput.rootNodeId,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: turnInput.runOrdinal * 100 + 1,
                  status,
                  title: null,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  type: "assistant_message",
                  messageId: MessageId.make(`message:${instanceId}:${turnInput.attemptId}`),
                  text: `Partial work from ${instanceId}`,
                  streaming: false,
                },
              });
              yield* publish({
                type: "turn.terminal",
                driver: member.driver,
                providerThreadId: turnInput.providerThread.id,
                providerTurnId,
                runOrdinal: turnInput.runOrdinal,
                ...(member.failure === undefined
                  ? { status: "completed", failure: null }
                  : {
                      status: "failed",
                      failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                      failure: member.failure,
                    }),
                threadDisposition: "reusable",
              });
            }).pipe(Effect.forkDetach, Effect.asVoid),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: unused,
          rollbackThread: unused,
          forkThread: unused,
        };
        return runtime;
      }),
  };
  return {
    instanceId,
    driverKind: member.driver,
    continuationIdentity: {
      driverKind: member.driver,
      continuationKey: member.continuationKey ?? `account:${instanceId}`,
    },
    displayName: undefined,
    enabled: true,
    snapshot: {
      getSnapshot: Effect.succeed(serverProvider(instanceId, member, true)),
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter: adapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  };
};

const serverProvider = (
  instanceId: ProviderInstanceId,
  member: PoolMember,
  enabled: boolean,
): ServerProvider => ({
  instanceId,
  driver: member.driver,
  enabled,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-02T00:00:00.000Z",
  models: (member.models ?? [model]).map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-11-02T00:00:00.000Z",
    windows: [
      {
        id: "apiPercentUsed",
        kind: "monthly",
        label: "API",
        usedPercent: member.usedPercent,
      },
    ],
  },
});

/** One server boot; a restart is another boot over the same database file. */
interface Boot {
  readonly probesReady?: SubscriptionRef.SubscriptionRef<boolean>;
  readonly databasePath?: string;
  readonly startedTurns?: Ref.Ref<ReadonlyArray<ProviderInstanceId>>;
  /** A boot without a worker stands for a server that went down before it acted. */
  readonly failoverWorker?: boolean;
  readonly effectWorker?: boolean;
}

/**
 * The real orchestrator, ingestor, effect worker, dispatch chokepoint and failover worker over a
 * real database; only the provider instances and their usage snapshots are stand-ins.
 */
const runPool = <A, E, R>(
  pool: Record<string, PoolMember>,
  body: (input: {
    readonly startedTurns: Ref.Ref<ReadonlyArray<ProviderInstanceId>>;
    readonly deliveries: Ref.Ref<ReadonlyArray<ProviderAdapter.ProviderAdapterTurnInput>>;
    readonly resumes: Ref.Ref<ReadonlyArray<ProviderInstanceId>>;
  }) => Effect.Effect<A, E, R>,
  boot: Boot = {},
) =>
  Effect.gen(function* () {
    const workspaceScope = yield* Effect.scope;
    const startedTurns =
      boot.startedTurns ?? (yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]));
    const deliveries = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterTurnInput>>([]);
    const resumes = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
    const members = Object.entries({ ...pool, ...sentinelPool }).map(
      ([name, member]) => [instance(name), member] as const,
    );
    const layerInstances = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(
          members
            .filter(([id]) => id === instanceId)
            .map(([id, member]) =>
              makeProviderInstance(id, member, startedTurns, deliveries, resumes),
            )[0],
        ),
      listInstances: Effect.succeed(
        members.map(([id, member]) =>
          makeProviderInstance(id, member, startedTurns, deliveries, resumes),
        ),
      ),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    });
    const layerSettings = ServerSettings.layerTest({
      providerInstances: Object.fromEntries(
        members.map(([id, member]) => [
          id,
          {
            driver: member.driver,
            enabled: member.enabled ?? true,
            disableOnUsageLimit: true,
          },
        ]),
      ),
    });
    // Like the live registry, snapshots follow the settings: a disabled instance reports disabled.
    const layerProviders = Layer.unwrap(
      ServerSettings.ServerSettingsService.use((settings) =>
        Effect.succeed(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            streamChanges: boot.probesReady
              ? SubscriptionRef.changes(boot.probesReady).pipe(Stream.map(() => []))
              : Stream.empty,
            getProviders: settings.getSettings.pipe(
              Effect.zipWith(
                boot.probesReady ? SubscriptionRef.get(boot.probesReady) : Effect.succeed(true),
                ({ providerInstances }, ready) =>
                  members.map(([id, member]) =>
                    !ready && id === fresh
                      ? {
                          ...serverProvider(id, member, true),
                          auth: { status: "unknown" as const },
                          models: [],
                        }
                      : serverProvider(id, member, providerInstances[id]?.enabled !== false),
                  ),
              ),
              Effect.orDie,
            ),
          }),
        ),
      ),
    );
    const layerRuntime = Layer.mergeAll(
      RuntimeLayer.layer,
      RuntimeLayer.layerEventSink,
      EffectOutbox.layer,
      ProjectStore.layer,
      CommandReceiptStore.layer,
      boot.failoverWorker === false
        ? Layer.empty
        : UsageLimitFailoverWorker.layer.pipe(
            Layer.provide(Layer.merge(RuntimeLayer.layer, RuntimeLayer.layerEventSink)),
          ),
    ).pipe(
      Layer.provide(McpSessionRegistryTestkit.layer),
      Layer.provide(McpProviderSessions.layer),
      Layer.provide(
        boot.databasePath === undefined
          ? SqlitePersistence.layerMemory
          : SqlitePersistence.layerFromPath(boot.databasePath),
      ),
      Layer.provide(layerCheckpointStore),
      Layer.provide(layerServerConfig),
      Layer.provide(ModelManifest.layerTest),
      Layer.provide(layerInstances),
      Layer.provide(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          repositoryRoot: (cwd) => Effect.succeed(cwd),
          pruneWorktrees: () => Effect.void,
          createWorktree: () => Effect.succeed({} as never),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
      ),
      Layer.provide(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
      ),
      Layer.provide(layerNoTaskFolders),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(layerPlatform),
      Layer.provideMerge(layerProviders.pipe(Layer.provideMerge(layerSettings))),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        // Production starts the daemon from server startup, not from the runtime layer.
        if (boot.effectWorker !== false) yield* EffectWorker.runDaemon.pipe(Effect.forkScoped);
        // Checkpoint capture can still be writing Git objects when the body sees a completed run.
        return yield* body({ startedTurns, deliveries, resumes }).pipe(
          Scope.provide(workspaceScope),
        );
      }).pipe(Effect.provide(layerRuntime)),
    );
  }).pipe(Effect.scoped);

const send = (
  threadId: ThreadId,
  id: string,
  text: string,
  options: {
    readonly modelSelection?: ModelSelection;
    readonly manualContinuationOfRunId?: RunId;
    readonly queue?: boolean;
    readonly failoverChainId?: RunId;
  } = {},
) =>
  ThreadManagementService.ThreadManagementService.use((threads) =>
    threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      messageId: MessageId.make(id),
      threadId,
      text,
      attachments: [],
      dispatchMode: { type: options.queue ? "queue_after_active" : "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      ...(options.failoverChainId === undefined
        ? {}
        : { failoverChainId: options.failoverChainId }),
      ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
      ...(options.manualContinuationOfRunId === undefined
        ? {}
        : { manualContinuationOfRunId: options.manualContinuationOfRunId }),
    }),
  );

const startThread = Effect.fn("UsageLimitFailoverTest.startThread")(function* (
  name: string,
  instanceId: ProviderInstanceId,
  workspaceRoot?: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const now = DateTime.formatIso(yield* DateTime.now);
  const projectId = ProjectId.make(`project:${name}`);
  const threadId = ThreadId.make(`thread:${name}`);
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`seed:${projectId}`),
    aggregateKind: "project",
    aggregateId: projectId,
    occurredAt: now,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId,
      title: name,
      workspaceRoot: workspaceRoot ?? (yield* checkpointWorkspace(name)),
      defaultModelSelection: selection(instanceId),
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId,
    title: name,
    modelSelection: selection(instanceId),
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  yield* send(threadId, `${name}:first`, "Do the work.");
  return threadId;
});

/**
 * A pooled thread starts on the member with the most headroom, so `instanceId` must have it; its
 * quota then runs out while the first turn waits on `gate`.
 */
const startThreadThenSpendQuota = Effect.fn("UsageLimitFailoverTest.startThreadThenSpendQuota")(
  function* (
    name: string,
    instanceId: ProviderInstanceId,
    gate: Deferred.Deferred<void>,
    workspaceRoot?: string,
  ) {
    const threadId = yield* startThread(name, instanceId, workspaceRoot);
    assert.isTrue(yield* disableInstanceOnExhaustedQuota(instanceId, quotaSpent));
    yield* Deferred.succeed(gate, undefined);
    return threadId;
  },
);

const awaitThread = Effect.fn("UsageLimitFailoverTest.awaitThread")(function* (
  threadId: ThreadId,
  ready: (projection: OrchestrationV2ThreadProjection) => boolean,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(threadId);
  if (ready(current)) return current;
  const [match] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(threadId)),
    Stream.filter(ready),
    Stream.take(1),
    Stream.runCollect,
  );
  return match ?? (yield* Effect.die("The event stream ended before the thread was ready."));
});

const idle = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.every((run) => ["completed", "failed", "interrupted"].includes(run.status));
const settled = (runs: number) => (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.length === runs && idle(projection);

/** Resolves once the worker has handled every failure committed before this call. */
const failoverBarrier = Effect.fn("UsageLimitFailoverTest.failoverBarrier")(function* (
  name: string,
) {
  const threadId = yield* startThread(name, sentinelSource);
  yield* awaitThread(threadId, settled(2));
});

const awaitFailoverWorkerCaughtUp = failoverBarrier("sentinel");

const instanceSettings = (instanceId: ProviderInstanceId) =>
  ServerSettings.ServerSettingsService.use((settings) => settings.getSettings).pipe(
    Effect.map(({ providerInstances }) => providerInstances[instanceId]),
  );

describe("usage limit failover through the real runtime", () => {
  it.live("hands off to the pool member with the most headroom, once per chain", () => {
    const gate = Deferred.makeUnsafe<void>();
    return runPool(
      {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [busy]: { driver: cursor, usedPercent: 80 },
        [fresh]: { driver: cursor, usedPercent: 10, failure: quotaSpent },
      },
      ({ startedTurns }) =>
        Effect.gen(function* () {
          const threadId = yield* startThreadThenSpendQuota("headroom", spent, gate);
          const thread = yield* awaitThread(threadId, settled(2));
          yield* awaitFailoverWorkerCaughtUp;

          const [first, second] = thread.runs;
          assert.deepEqual([first?.providerInstanceId, first?.status], [spent, "failed"]);
          // The least used member took over, although "cursor_busy" sorts first by name.
          assert.deepEqual([second?.providerInstanceId, second?.status], [fresh, "failed"]);
          assert.equal(second?.userMessageId, `usage-limit-failover:${first?.id}`);
          assert.equal(thread.thread.modelSelection.instanceId, fresh);

          // The target spent its quota too, yet the chain stopped: nobody else was asked.
          const after = yield* Orchestrator.OrchestratorV2.use((o) =>
            o.getThreadProjection(threadId),
          );
          assert.lengthOf(after.runs, 2);
          assert.deepEqual(yield* Ref.get(startedTurns), [
            spent,
            fresh,
            sentinelSource,
            sentinelTarget,
          ]);
          assert.isFalse((yield* instanceSettings(busy))?.enabled === false);
        }),
    );
  });

  it.live("hands off only to a member that has the thread's model", () => {
    const gate = Deferred.makeUnsafe<void>();
    return runPool(
      {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [busy]: { driver: cursor, usedPercent: 80 },
        [fresh]: { driver: cursor, usedPercent: 10, models: ["composer-2.5"] },
      },
      ({ startedTurns }) =>
        Effect.gen(function* () {
          const threadId = yield* startThreadThenSpendQuota("model-filter", spent, gate);
          const thread = yield* awaitThread(threadId, settled(2));
          assert.deepEqual(
            thread.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [spent, "failed"],
              [busy, "completed"],
            ],
          );
          assert.notInclude(yield* Ref.get(startedTurns), fresh);
        }),
    );
  });

  it.live("never picks a hand-disabled member, and that member keeps refusing work", () => {
    const gate = Deferred.makeUnsafe<void>();
    return runPool(
      {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [busy]: { driver: cursor, usedPercent: 80 },
        [manual]: { driver: cursor, usedPercent: 0, enabled: false },
      },
      ({ startedTurns }) =>
        Effect.gen(function* () {
          const threadId = yield* startThreadThenSpendQuota("manual", spent, gate);
          const thread = yield* awaitThread(threadId, settled(2));

          // "cursor_manual" has the most headroom but is switched off by hand.
          assert.deepEqual(
            thread.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [spent, "failed"],
              [busy, "completed"],
            ],
          );

          const refused = yield* send(threadId, "manual:retry", "Try it here.", {
            modelSelection: selection(manual),
          }).pipe(Effect.flip);
          assert.equal(refused._tag, "ThreadManagementProviderInstanceDisabledError");
          assert.lengthOf(
            (yield* Orchestrator.OrchestratorV2.use((o) => o.getThreadProjection(threadId))).runs,
            2,
          );
          assert.notInclude(yield* Ref.get(startedTurns), manual);
          // Only a quota auto-disable leaves a note; this instance never gets one.
          const saved = yield* instanceSettings(manual);
          assert.deepEqual([saved?.enabled, saved?.usageLimitDisabled], [false, undefined]);
        }),
    );
  });

  it.live(
    "skips a member the dev writer marked spent and launches on another, until restored",
    () =>
      runPool(
        {
          [spent]: { driver: cursor, usedPercent: 0 },
          [fresh]: { driver: cursor, usedPercent: 10 },
        },
        ({ startedTurns }) =>
          Effect.gen(function* () {
            assert.isTrue(yield* markInstanceSpent(spent));
            const marked = yield* instanceSettings(spent);
            assert.isFalse(marked?.enabled);
            assert.isDefined(marked?.usageLimitDisabled);

            // "cursor_spent" has the most headroom and is the thread's own instance.
            const threadId = yield* startThread("marked", spent);
            const thread = yield* awaitThread(threadId, settled(1));
            assert.deepEqual(
              thread.runs.map((run) => [run.providerInstanceId, run.status]),
              [[fresh, "completed"]],
            );
            assert.notInclude(yield* Ref.get(startedTurns), spent);

            assert.isTrue(yield* restoreSpentInstance(spent));
            const restored = yield* instanceSettings(spent);
            assert.deepEqual([restored?.enabled, restored?.usageLimitDisabled], [true, undefined]);
            assert.isFalse(yield* restoreSpentInstance(spent));
          }),
      ),
  );

  it.live.each([
    ["retryable", true],
    ["unmarked", null],
  ] as const)("does not fail over a %s usage limit", ([, retryable]) =>
    runPool(
      {
        [spent]: {
          driver: cursor,
          usedPercent: 0,
          failure: makeProviderFailure({
            class: "usage_limit",
            message: "Rate limited, try again shortly.",
            retryable,
          }),
        },
        [fresh]: { driver: cursor, usedPercent: 10 },
      },
      ({ startedTurns }) =>
        Effect.gen(function* () {
          const threadId = yield* startThread("transient", spent);
          yield* awaitThread(threadId, idle);
          yield* awaitFailoverWorkerCaughtUp;

          const after = yield* Orchestrator.OrchestratorV2.use((o) =>
            o.getThreadProjection(threadId),
          );
          assert.deepEqual(
            after.runs.map((run) => [run.providerInstanceId, run.status]),
            [[spent, "failed"]],
          );
          assert.deepEqual(yield* Ref.get(startedTurns), [spent, sentinelSource, sentinelTarget]);
          // The quota is not spent, so the instance stays available.
          assert.isUndefined((yield* instanceSettings(spent))?.usageLimitDisabled);
        }),
    ),
  );

  it.live("keeps a chain from hopping again when the user resumes the failed-over run", () => {
    const gate = Deferred.makeUnsafe<void>();
    return runPool(
      {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [fresh]: { driver: cursor, usedPercent: 10, failure: quotaSpent },
        [busy]: { driver: cursor, usedPercent: 80, failure: quotaSpent },
        [reserve]: { driver: cursor, usedPercent: 90 },
      },
      ({ startedTurns }) =>
        Effect.gen(function* () {
          const threadId = yield* startThreadThenSpendQuota("chain", spent, gate);
          const [first, second] = (yield* awaitThread(threadId, settled(2))).runs;
          // The dispatch chokepoint moves the resume off the now auto-disabled "cursor_fresh".
          yield* send(threadId, "chain:resume", "Try again.", {
            manualContinuationOfRunId: second!.id,
          });
          yield* awaitThread(threadId, settled(3));
          yield* awaitFailoverWorkerCaughtUp;

          const after = yield* Orchestrator.OrchestratorV2.use((o) =>
            o.getThreadProjection(threadId),
          );
          assert.deepEqual(
            after.runs.map((run) => [run.providerInstanceId, run.status, run.failoverChainId]),
            [
              [spent, "failed", undefined],
              [fresh, "failed", first!.id],
              [busy, "failed", first!.id],
            ],
          );
          assert.notInclude(yield* Ref.get(startedTurns), reserve);
        }),
    );
  });

  it.live("leaves a snoozed thread asleep on its spent instance", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const snoozedUntil = "2099-01-01T00:00:00.000Z";
      yield* runPool(
        {
          [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
          [fresh]: { driver: cursor, usedPercent: 10 },
        },
        () =>
          Effect.gen(function* () {
            const threadId = yield* startThread("snoozed", spent);
            assert.isTrue(yield* disableInstanceOnExhaustedQuota(spent, quotaSpent));
            yield* Orchestrator.OrchestratorV2.use((o) =>
              o.dispatch({
                type: "thread.snooze",
                commandId: CommandId.make("snoozed:snooze"),
                threadId,
                snoozedUntil,
              }),
            );
            yield* Deferred.succeed(gate, undefined);
            yield* awaitThread(threadId, idle);
            yield* awaitFailoverWorkerCaughtUp;

            const after = yield* Orchestrator.OrchestratorV2.use((o) =>
              o.getThreadProjection(threadId),
            );
            assert.deepEqual(
              after.runs.map((run) => [run.providerInstanceId, run.status]),
              [[spent, "failed"]],
            );
            assert.equal(
              after.thread.snoozedUntil && DateTime.formatIso(after.thread.snoozedUntil),
              snoozedUntil,
            );
          }),
      );
    }),
  );

  it.live.each(
    [false, true].flatMap((compatible) =>
      (["while queued", "before queuing", "before an immediate start"] as const).flatMap((spend) =>
        (["user message", "monitor update"] as const).map((sender) => ({
          compatible,
          spend,
          sender,
        })),
      ),
    ),
  )(
    "moves a $sender to a fresh pooled thread when spent $spend (resume compatible: $compatible)",
    ({ compatible, spend, sender }) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        // The PR watch wakes a thread through the orchestrator, not the dispatch chokepoint.
        const sendNext = (threadId: ThreadId) =>
          sender === "user message"
            ? send(threadId, "queued:next", "Then this.", {
                queue: spend !== "before an immediate start",
              })
            : Orchestrator.OrchestratorV2.use((o) =>
                o.dispatch({
                  type: "message.dispatch",
                  commandId: CommandId.make("queued:next"),
                  messageId: MessageId.make("queued:next"),
                  threadId,
                  text: "Then this.",
                  notification: {
                    source: { kind: "monitor" },
                    outcome: "updated",
                    summary: "PR update",
                  },
                  attachments: [],
                  dispatchMode: { type: "queue_after_active" },
                  createdBy: "agent",
                  creationSource: "server",
                }),
              );
        yield* runPool(
          {
            // Most headroom, so the pooled thread starts here rather than on "cursor_fresh".
            [spent]: {
              driver: cursor,
              usedPercent: 10,
              gate,
              continuationKey: compatible ? "shared" : `account:${spent}`,
            },
            [fresh]: {
              driver: cursor,
              usedPercent: 50,
              continuationKey: compatible ? "shared" : `account:${fresh}`,
            },
          },
          ({ deliveries, resumes }) =>
            Effect.gen(function* () {
              const threadId = yield* startThread("queued", spent);
              if (spend === "before an immediate start") {
                yield* Deferred.succeed(gate, undefined);
                yield* awaitThread(threadId, settled(1));
              }
              // Another thread spends the shared quota while this one works or idles.
              if (spend !== "while queued") {
                assert.isTrue(yield* disableInstanceOnExhaustedQuota(spent, quotaSpent));
              }
              yield* sendNext(threadId);
              if (spend === "while queued") {
                assert.isTrue(yield* disableInstanceOnExhaustedQuota(spent, quotaSpent));
              }
              yield* Deferred.succeed(gate, undefined);

              const thread = yield* awaitThread(threadId, settled(2));
              const queued = thread.runs[1]!;
              assert.equal(queued.movedOffSpentInstanceId, spent);
              const providerThread = thread.providerThreads.find(
                (entry) => entry.id === queued.providerThreadId,
              );
              assert.equal(providerThread?.providerInstanceId, fresh);
              assert.equal(providerThread?.nativeThreadRef?.nativeId, `${fresh}:${threadId}`);
              assert.isTrue(
                thread.contextHandoffs.some(
                  (handoff) =>
                    handoff.strategy === "full_thread_summary" &&
                    handoff.toProviderThreadId === queued.providerThreadId,
                ),
              );
              assert.notInclude(yield* Ref.get(resumes), fresh);
              const delivered = (yield* Ref.get(deliveries)).filter(
                (input) => input.runId === queued.id,
              );
              assert.lengthOf(delivered, 1);
              const context = JSON.stringify(delivered[0]);
              assert.equal(context.split(`Partial work from ${spent}`).length - 1, 1);
              assert.deepEqual(
                thread.runs.map((run) => [run.providerInstanceId, run.status]),
                [
                  [spent, "completed"],
                  [fresh, "completed"],
                ],
              );
            }),
        );
      }),
  );

  it.live.each([false, true])(
    "fails over onto a fresh pooled thread with a handoff (resume compatible: %s)",
    (compatible) => {
      const gate = Deferred.makeUnsafe<void>();
      return runPool(
        {
          [spent]: {
            driver: cursor,
            usedPercent: 0,
            failure: quotaSpent,
            gate,
            continuationKey: compatible ? "shared" : `account:${spent}`,
          },
          [fresh]: {
            driver: cursor,
            usedPercent: 10,
            continuationKey: compatible ? "shared" : `account:${fresh}`,
          },
        },
        ({ resumes }) =>
          Effect.gen(function* () {
            const threadId = yield* startThreadThenSpendQuota("failover-handoff", spent, gate);
            const thread = yield* awaitThread(threadId, settled(2));
            const failover = thread.runs[1]!;
            assert.deepEqual(
              thread.runs.map((run) => [run.providerInstanceId, run.status]),
              [
                [spent, "failed"],
                [fresh, "completed"],
              ],
            );
            assert.equal(failover.movedOffSpentInstanceId, spent);
            assert.equal(
              thread.providerThreads.find((entry) => entry.id === failover.providerThreadId)
                ?.nativeThreadRef?.nativeId,
              `${fresh}:${threadId}`,
            );
            assert.isTrue(
              thread.contextHandoffs.some(
                (handoff) =>
                  handoff.strategy === "full_thread_summary" &&
                  handoff.toProviderThreadId === failover.providerThreadId,
              ),
            );
            assert.notInclude(yield* Ref.get(resumes), fresh);
          }),
      );
    },
  );

  it.live("forgets a queued run's move once the spent instance is restored", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* runPool(
        {
          [spent]: { driver: cursor, usedPercent: 10, gate, continuationKey: "shared" },
          [fresh]: { driver: cursor, usedPercent: 50, continuationKey: "shared" },
        },
        ({ resumes }) =>
          Effect.gen(function* () {
            const threadId = yield* startThread("restored", spent);
            assert.isTrue(yield* disableInstanceOnExhaustedQuota(spent, quotaSpent));
            yield* send(threadId, "restored:next", "Then this.", { queue: true });
            const queuedBefore = (yield* Orchestrator.OrchestratorV2.use((o) =>
              o.getThreadProjection(threadId),
            )).runs[1];
            assert.equal(queuedBefore?.movedOffSpentInstanceId, spent);
            assert.isTrue(yield* restoreSpentInstance(spent));
            yield* Deferred.succeed(gate, undefined);

            const thread = yield* awaitThread(threadId, settled(2));
            const queued = thread.runs[1]!;
            assert.equal(queued.providerInstanceId, fresh);
            assert.isUndefined(queued.movedOffSpentInstanceId);
            // Nothing is spent any more, so the compatible account resumes the native thread.
            assert.include(yield* Ref.get(resumes), fresh);
          }),
      );
    }),
  );

  it.live("restarts a running turn off a spent target instance", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* runPool(
        {
          [fresh]: { driver: cursor, usedPercent: 10, gate },
          [spent]: { driver: cursor, usedPercent: 50 },
        },
        ({ startedTurns }) =>
          Effect.gen(function* () {
            const threadId = yield* startThread("restart", fresh);
            const running = yield* awaitThread(threadId, (thread) =>
              thread.providerTurns.some((turn) => turn.status === "running"),
            );
            assert.isTrue(yield* markInstanceSpent(spent));
            // Server paths reach the orchestrator without the dispatch chokepoint.
            yield* Orchestrator.OrchestratorV2.use((o) =>
              o.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("restart:spent"),
                messageId: MessageId.make("restart:spent"),
                threadId,
                text: "Start over there.",
                attachments: [],
                modelSelection: selection(spent),
                dispatchMode: { type: "restart_active", targetRunId: running.runs[0]!.id },
                createdBy: "user",
                creationSource: "web",
              }),
            );
            const restarted = yield* awaitThread(
              threadId,
              (thread) => thread.attempts.length === 2,
            );
            assert.deepEqual(
              restarted.attempts.map((attempt) => attempt.providerInstanceId),
              [fresh, fresh],
            );
            // The restart waits on the interrupted turn, which the stand-in ends only when released.
            yield* Deferred.succeed(gate, undefined);
            const thread = yield* awaitThread(
              threadId,
              (thread) => thread.attempts[1]?.status === "running",
            );
            assert.deepEqual(
              thread.runs.map((run) => run.providerInstanceId),
              [fresh],
            );
            assert.notInclude(yield* Ref.get(startedTurns), spent);
          }),
      );
    }),
  );

  it.live("holds spent queued work despite a project enabled override", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      yield* runPool({ [spent]: { driver: cursor, usedPercent: 50, gate } }, () =>
        Effect.gen(function* () {
          const threadId = yield* startThread("override", spent);
          yield* send(threadId, "override:next", "Then this.", { queue: true });
          yield* ServerSettings.ServerSettingsService.use((settings) =>
            settings.updateSettings({
              projectSettingsOverrides: {
                [ProjectId.make("project:override")]: {
                  providerInstances: { [spent]: { enabled: true } },
                },
              },
            }),
          );
          yield* disableInstanceOnExhaustedQuota(spent, quotaSpent);
          yield* Deferred.succeed(gate, undefined);
          yield* awaitThread(threadId, (thread) => thread.runs[1]?.queueHeld === true);
          const thread = yield* Orchestrator.OrchestratorV2.use((o) =>
            o.getThreadProjection(threadId),
          );
          assert.equal(thread.runs[1]?.status, "queued");
          assert.equal(thread.runs[1]?.providerInstanceId, spent);
        }),
      );
    }),
  );

  it.live("keeps a snooze when an automatic failover dispatch arrives", () => {
    const gate = Deferred.makeUnsafe<void>();
    return runPool(
      {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [fresh]: { driver: cursor, usedPercent: 10 },
      },
      () =>
        Effect.gen(function* () {
          const threadId = yield* startThreadThenSpendQuota("automatic-snooze", spent, gate);
          const failed = (yield* awaitThread(threadId, settled(1))).runs[0]!;
          const snoozedUntil = "2099-01-01T00:00:00.000Z";
          yield* Orchestrator.OrchestratorV2.use((o) =>
            o.dispatch({
              type: "thread.snooze",
              commandId: CommandId.make("automatic-snooze:snooze"),
              threadId,
              snoozedUntil,
            }),
          );
          yield* send(threadId, "automatic-snooze:failover", "Continue.", {
            modelSelection: selection(fresh),
            manualContinuationOfRunId: failed.id,
            failoverChainId: failed.id,
          });
          const thread = yield* awaitThread(threadId, settled(2));
          assert.equal(
            thread.thread.snoozedUntil && DateTime.formatIso(thread.thread.snoozedUntil),
            snoozedUntil,
          );
          assert.equal(thread.runs[1]?.providerInstanceId, fresh);
        }),
      { failoverWorker: false },
    );
  });

  it.live("preserves a declined receipt after reboot but fails over a new run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-failover-declined-" });
      const boot = { databasePath: `${directory}/state.sqlite` };
      const threadId = ThreadId.make("thread:declined");
      const workspaceRoot = yield* checkpointWorkspace("declined");
      yield* runPool(
        {
          [spent]: { driver: cursor, usedPercent: 100, failure: quotaSpent },
          [fresh]: { driver: cursor, usedPercent: 100 },
        },
        () =>
          startThread("declined", spent, workspaceRoot).pipe(
            Effect.andThen((id) => awaitThread(id, settled(1))),
            Effect.andThen(awaitFailoverWorkerCaughtUp),
            Effect.andThen(
              Effect.gen(function* () {
                const thread = yield* Orchestrator.OrchestratorV2.use((o) =>
                  o.getThreadProjection(threadId),
                );
                const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((r) =>
                  r.getByCommandId(CommandId.make(`usage-limit-failover:${thread.runs[0]!.id}`)),
                );
                assert.isTrue(Option.isSome(receipt));
                if (Option.isSome(receipt)) {
                  assert.equal(receipt.value.status, "rejected");
                  assert.equal(receipt.value.threadId, threadId);
                  assert.equal(receipt.value.error, "Automatic usage-limit failover declined.");
                }
              }),
            ),
          ),
        boot,
      );
      yield* runPool(
        {
          [spent]: { driver: cursor, usedPercent: 100, failure: quotaSpent },
          [fresh]: { driver: cursor, usedPercent: 0 },
        },
        () =>
          Effect.gen(function* () {
            yield* failoverBarrier("sentinel-reboot");
            const thread = yield* Orchestrator.OrchestratorV2.use((o) =>
              o.getThreadProjection(threadId),
            );
            assert.lengthOf(thread.runs, 1);
            assert.equal(thread.runs[0]?.status, "failed");
            yield* ServerSettings.ServerSettingsService.use((settings) =>
              Effect.gen(function* () {
                const current = yield* settings.getSettings;
                yield* settings.updateSettings({
                  providerInstances: {
                    ...current.providerInstances,
                    [spent]: { driver: cursor, enabled: true, disableOnUsageLimit: true },
                  },
                });
              }),
            );
            yield* send(threadId, "declined:new-run", "Do new work.", {
              modelSelection: selection(spent),
            });
            const retried = yield* awaitThread(threadId, settled(3));
            assert.deepEqual(
              retried.runs.map((run) => [run.providerInstanceId, run.status]),
              [
                [spent, "failed"],
                [spent, "failed"],
                [fresh, "completed"],
              ],
            );
            assert.equal(retried.runs[2]?.failoverChainId, retried.runs[1]?.id);
          }),
        boot,
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("retries a failure seen before provider probes finish", () =>
    Effect.gen(function* () {
      const probesReady = yield* SubscriptionRef.make(false);
      yield* runPool(
        {
          [spent]: { driver: cursor, usedPercent: 100, failure: quotaSpent },
          [fresh]: { driver: cursor, usedPercent: 0 },
        },
        ({ startedTurns }) =>
          Effect.gen(function* () {
            const threadId = yield* startThread("probes", spent);
            const failed = (yield* awaitThread(threadId, settled(1))).runs[0]!;
            yield* awaitFailoverWorkerCaughtUp;
            const receipt = yield* CommandReceiptStore.CommandReceiptStoreV2.use((r) =>
              r.getByCommandId(CommandId.make(`usage-limit-failover:${failed.id}`)),
            );
            assert.isTrue(Option.isNone(receipt));
            yield* SubscriptionRef.set(probesReady, true);
            const thread = yield* awaitThread(threadId, settled(2));
            assert.equal(thread.runs[1]?.providerInstanceId, fresh);
            assert.equal(thread.runs[1]?.status, "completed");
            assert.equal((yield* Ref.get(startedTurns)).filter((id) => id === fresh).length, 1);
          }),
        { probesReady },
      );
    }),
  );

  it.live("fails over a failure the server missed while down, once across restarts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-failover-restart-" });
      const boot = {
        databasePath: `${directory}/state.sqlite`,
        startedTurns: yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]),
      };
      const gate = yield* Deferred.make<void>();
      const pool = {
        [spent]: { driver: cursor, usedPercent: 0, failure: quotaSpent, gate },
        [fresh]: { driver: cursor, usedPercent: 10 },
      };
      const threadId = ThreadId.make("thread:restart");
      const workspaceRoot = yield* checkpointWorkspace("restart");

      // Down before the failover worker saw the failure.
      yield* runPool(
        pool,
        () =>
          startThreadThenSpendQuota("restart", spent, gate, workspaceRoot).pipe(
            Effect.andThen((id) => awaitThread(id, settled(1))),
            Effect.andThen((thread) =>
              EffectOutbox.EffectOutboxV2.use((outbox) =>
                outbox.awaitSettled(`effect:checkpoint.capture:${thread.runs[0]!.id}`),
              ),
            ),
          ),
        { ...boot, failoverWorker: false },
      );
      // Up just long enough for the startup sweep to commit the failover, never starting its turn.
      yield* runPool(pool, () => awaitThread(threadId, (thread) => thread.runs.length === 2), {
        ...boot,
        effectWorker: false,
      });
      const thread = yield* runPool(
        pool,
        () => awaitThread(threadId, settled(2)).pipe(Effect.tap(() => awaitFailoverWorkerCaughtUp)),
        boot,
      );

      assert.deepEqual(
        thread.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [spent, "failed"],
          [fresh, "completed"],
        ],
      );
      assert.deepEqual(yield* Ref.get(boot.startedTurns), [
        spent,
        fresh,
        sentinelSource,
        sentinelTarget,
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
