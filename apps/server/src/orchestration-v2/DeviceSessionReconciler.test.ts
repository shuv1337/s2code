import { expect, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { DeviceId } from "@t3tools/contracts/device";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as DeviceService from "../device/DeviceService.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as DeviceSessionReconciler from "./DeviceSessionReconciler.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const child = ThreadId.make("child");
const parent = ThreadId.make("parent");
const shell: OrchestrationV2ThreadShell = {
  ...liveThreadShell(child, { activeRunId: null }),
  lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
};
const now = DateTime.makeUnsafe(0);
const run: OrchestrationV2Run = {
  id: RunId.make("run"),
  threadId: child,
  ordinal: 1,
  providerInstanceId: shell.providerInstanceId,
  modelSelection: shell.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make("message"),
  rootNodeId: NodeId.make("node"),
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
};
const task: OrchestrationV2Subagent = {
  id: NodeId.make("task"),
  threadId: parent,
  runId: null,
  parentNodeId: NodeId.make("node"),
  origin: "app_owned",
  createdBy: "agent",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: shell.providerInstanceId,
  providerThreadId: null,
  childThreadId: child,
  nativeTaskRef: null,
  prompt: "review",
  title: null,
  model: null,
  status: "completed",
  result: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};
const finished: OrchestrationV2DomainEvent = {
  id: EventId.make("child-result"),
  type: "subagent.updated",
  threadId: parent,
  occurredAt: now,
  payload: task,
};
const session = {
  threadId: child,
  hostId: "local",
  deviceId: DeviceId.make("device"),
  platform: "ios" as const,
  openedAt: DateTime.formatIso(now),
};
const fixture = Effect.fn("DeviceSessionReconcilerTest.fixture")(function* (input: {
  shell?: OrchestrationV2ThreadShell | null;
  event?: OrchestrationV2DomainEvent;
  activeChild?: boolean;
  claimedWake?: boolean;
  runWake?: boolean;
  openedAt?: string;
  queued?: boolean;
  restart?: boolean;
  readFails?: boolean;
  noSession?: boolean;
}) {
  let currentShell = input.shell === undefined ? shell : input.shell;
  let held = !input.noSession;
  let reads = 0;
  let hostSweeps = 0;
  const drainedStream = yield* Deferred.make<void>();
  const worker = yield* DeviceSessionReconciler.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.make(input.event ?? finished).pipe(
            Stream.ensuring(Deferred.succeed(drainedStream, undefined)),
          ),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.suspend(() => {
              reads++;
              expect(threadId).toBe(child);
              return input.readFails
                ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
                : Effect.succeed(currentShell);
            }),
          getThreadRecords: () =>
            Effect.succeed({
              ...idleThreadProjection(shell),
              runs: input.queued
                ? [{ ...run, status: "queued" }]
                : input.runWake
                  ? [
                      {
                        ...run,
                        delegatedCompletion: {
                          disposition: "open",
                          nextGeneration: 2,
                          delivery: {
                            generation: 1,
                            taskIds: [task.id],
                            messageId: run.userMessageId!,
                          },
                        },
                      },
                    ]
                  : [run],
              subagents: input.activeChild
                ? [{ ...task, threadId: child, status: "running" }]
                : input.claimedWake
                  ? [{ ...task, completionDelivery: { state: "claimed", observedByRunId: null } }]
                  : [],
            }),
        }),
        Layer.mock(EffectOutbox.EffectOutboxV2)({
          hasUnsettledEffect: () => Effect.succeed(input.restart === true),
        }),
        Layer.mock(DeviceService.DeviceService)({
          state: Effect.sync(() => ({
            hostStatus: "idle",
            hosts: [],
            devices: [],
            hostStatuses: {},
            sessions: held ? [session] : [],
            revision: 1,
            onboardingCompleted: true,
            agentAccessEnabled: true,
            hubBasePath: "/device",
          })),
          sessionsForThread: (id) => Effect.succeed(held && id === child ? [session] : []),
          releaseThreadSessionsIf: (id, check) =>
            Effect.gen(function* () {
              if (
                id === child &&
                held &&
                (yield* check({ ...session, openedAt: input.openedAt ?? session.openedAt }))
              )
                held = false;
            }),
          reconcileRunningHosts: Effect.sync(() => {
            hostSweeps++;
          }),
        }),
      ),
    ),
  );
  yield* Deferred.await(drainedStream);
  yield* worker.drain;
  return {
    held: () => held,
    reads: () => reads,
    sweeps: () => hostSweeps,
    removeThread: () => {
      currentShell = null;
    },
    drain: worker.drain,
  };
});

it.effect.each([
  ["interactive", { shell: liveThreadShell(child, { activeRunId: null }) }],
  ["active run", { shell: { ...shell, activeRunId: run.id } }],
  [
    "pending request",
    {
      shell: {
        ...shell,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("request"),
          kind: "user_input",
          createdAt: now,
        },
      },
    },
  ],
  [
    "awaited work",
    {
      shell: {
        ...shell,
        pendingBackgroundTasks: [
          { taskId: "cmd", kind: "command", description: "build", awaited: true },
        ],
      },
    },
  ],
  ["starting turn", { shell: { ...shell, latestUserMessageAt: now } }],
  ["queued run", { queued: true }],
  ["active child", { activeChild: true }],
  ["claimed grandchild wake", { claimedWake: true }],
  ["pending run delivery", { runWake: true }],
  ["restart continuation", { restart: true }],
  ["read failure", { readFails: true }],
] as const)("keeps a claim on child completion: %s", ([, input]) =>
  Effect.gen(function* () {
    expect((yield* fixture(input)).held()).toBe(true);
  }),
);

it.effect("checks the child, not the parent, and skips projections when it has no devices", () =>
  Effect.gen(function* () {
    expect((yield* fixture({})).held()).toBe(false);
    expect((yield* fixture({ noSession: true })).reads()).toBe(0);
  }),
);

it.effect("rechecks a delegated parent when its grandchild finishes", () =>
  Effect.gen(function* () {
    const event = {
      ...finished,
      threadId: child,
      payload: { ...task, threadId: child, childThreadId: ThreadId.make("grandchild") },
    };
    expect((yield* fixture({ event })).held()).toBe(false);
  }),
);

it.effect.each(["settled", "archived", "interactive"] as const)(
  "the drift sweep preserves an explicit reopen: %s",
  (kind) =>
    Effect.gen(function* () {
      const closed =
        kind === "interactive"
          ? liveThreadShell(child, { activeRunId: null })
          : {
              ...shell,
              archivedAt: kind === "archived" ? now : null,
              settledOverride: kind === "settled" ? ("settled" as const) : null,
              settledAt: now,
            };
      const state = yield* fixture({
        shell: closed,
        openedAt: DateTime.formatIso(DateTime.makeUnsafe(1)),
      });
      yield* TestClock.adjust("5 minutes");
      yield* state.drain;
      expect(state.held()).toBe(true);
    }),
);

it.effect(
  "repairs missed lifecycle events and reconciles running hosts on the five-minute clock",
  () =>
    Effect.gen(function* () {
      const state = yield* fixture({ shell: liveThreadShell(child) });
      const previous = state.sweeps();
      state.removeThread();
      yield* TestClock.adjust("4 minutes");
      expect(state.held()).toBe(true);
      yield* TestClock.adjust("1 minute");
      yield* state.drain;
      expect(state.held()).toBe(false);
      expect(state.sweeps()).toBe(previous + 1);
    }),
);

it.effect.each(["thread.settled", "thread.archived", "thread.deleted"] as const)(
  "rechecks %s against current state before releasing",
  (type) =>
    Effect.gen(function* () {
      const event = {
        type,
        occurredAt: now,
        id: EventId.make(type),
        threadId: child,
        payload: idleThreadProjection(shell).thread,
      };
      expect((yield* fixture({ event })).held()).toBe(true);
      const current = {
        ...shell,
        settledOverride: type === "thread.settled" ? ("settled" as const) : null,
        archivedAt: type === "thread.archived" ? now : null,
        deletedAt: type === "thread.deleted" ? now : null,
      };
      expect((yield* fixture({ event, shell: current })).held()).toBe(false);
    }),
);

it.effect(
  "auto-settle releases claims through the commit time even with a historical settledAt",
  () =>
    Effect.gen(function* () {
      const event = {
        type: "thread.settled" as const,
        id: EventId.make("auto-settle"),
        threadId: child,
        occurredAt: DateTime.makeUnsafe(2),
        payload: idleThreadProjection(shell).thread,
      };
      const closed = { ...shell, settledAt: now, settledOverride: "settled" as const };
      expect(
        (yield* fixture({
          shell: closed,
          event,
          openedAt: DateTime.formatIso(DateTime.makeUnsafe(1)),
        })).held(),
      ).toBe(false);
      expect(
        (yield* fixture({
          shell: closed,
          event,
          openedAt: DateTime.formatIso(DateTime.makeUnsafe(3)),
        })).held(),
      ).toBe(true);
    }),
);
