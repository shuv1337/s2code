import { isProjectAssignment, projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import {
  LeadId,
  SYSTEM_ORCHESTRATOR_LEAD_ID,
  inboundSupervisorWakeRowKey,
  supervisorWakeEventKey,
} from "@t3tools/contracts/leadSupervision";
import * as LeadSupervision from "../orchestration-v2/LeadSupervision.ts";
import * as SupervisorDelivery from "../orchestration-v2/SupervisorDelivery.ts";
import * as ProjectOrchestration from "../orchestration-v2/ProjectOrchestration.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import {
  ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
  type OrchestratorMcpDispatchProjectsInput,
  type OrchestratorMcpDispatchProjectsResult,
  type OrchestratorMcpThreadReadInput,
} from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { SECRET_REQUEST_OPEN_IN_TASK_NOTE } from "@t3tools/contracts/secretRequest";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  PROVIDER_EVENT_STREAM_CLOSED_CODE,
} from "@t3tools/provider-core/server/failure";
import { delegatedTaskRecoveryWarning } from "@t3tools/provider-core/server/subagentProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HandoffTestkit from "./handoff/ThreadHandoff.testkit.ts";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as LaunchNotices from "../mcp/LaunchNotices.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { LeadTargetInspectResult } from "@t3tools/contracts/leadSupervision";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as PeerLinkRequests from "./PeerLinkRequests.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as Fiber from "effect/Fiber";

// The laptop's agent delegates a task to the box through a link. The box is
// its real /mcp behind real OAuth, with one thread the test finishes; the
// laptop is its real orchestrator and toolkits. The parent here wakes as it
// would for a local child.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", { runScopedThreadWait: true });
/** The box on a version whose thread waits name the thread's latest answer, whoever sent it. */
const olderBox = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const dispatchApiProject = ProjectId.make("project:dispatch-writer");
const dispatchWebProject = ProjectId.make("project:dispatch-research");
const dispatchBlockedProject = ProjectId.make("project:dispatch-blocked");
const dispatchHeldProject = ProjectId.make("project:dispatch-held");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const explicitWriterModel = { instanceId, model: "fixture-explicit" };
const projectModel = { instanceId, model: "fixture-project" };

type LaunchedWith = Pick<
  ThreadLaunch.ThreadLaunchInput,
  "modelSelection" | "runtimeMode" | "interactionMode" | "namedInstance" | "workspaceStrategy"
>;

/** The thread the box launches for the task, which the test finishes. */
interface TimelineEntry {
  readonly id: TurnItemId;
  readonly runId: RunId;
  readonly text: string;
  readonly type: "assistant_message" | "error";
}

interface BoxThread {
  readonly timeline: Ref.Ref<ReadonlyArray<TimelineEntry> | null>;
  readonly pageSize: Ref.Ref<number>;
  readonly holdRefill: Ref.Ref<boolean>;
  readonly beforeNextPage: Ref.Ref<Effect.Effect<void>>;
  readonly launched: Ref.Ref<ThreadId | null>;
  /** The link session that launched it, as the box stamps it. */
  readonly linkOrigin: Ref.Ref<{ readonly sessionId: string; readonly label: string } | null>;
  /** The parent the launch names, so the thread there can link back to it. */
  readonly delegatedFrom: Ref.Ref<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>;
  /** The model and modes it was launched with. */
  readonly launchedWith: Ref.Ref<LaunchedWith | null>;
  /** The first message the thread there was launched with. */
  readonly message: Ref.Ref<string | null>;
  readonly status: Ref.Ref<OrchestrationV2Run["status"]>;
  readonly orphanedTurn: Ref.Ref<boolean>;
  /** The task's run failed when its provider's event stream closed, with no turn recorded. */
  readonly streamClosed: Ref.Ref<boolean>;
  /**
   * The turn that failure names, under an attempt the failed run no longer holds active: a
   * read finds it only by its id.
   */
  readonly droppedTurn: Ref.Ref<"running" | "interrupted" | null>;
  readonly reply: Ref.Ref<string | null>;
  readonly error: Ref.Ref<string | null>;
  readonly laterError: Ref.Ref<string | null>;
  /** A later run's reply, after the task's own, as a follow-up message would leave. */
  readonly laterReply: Ref.Ref<string | null>;
  /** The reply of the wake for the later run's delegated work. */
  readonly nestedReply: Ref.Ref<string | null>;
  /** The run the box names as that wake's answer, and the reply's run. */
  readonly nestedRunId: Ref.Ref<RunId>;
  /** A run there restarted, which its continuation finished with this reply. */
  readonly restart: Ref.Ref<{ readonly of: RunId; readonly reply: string } | null>;
  /** The model the provider there reported running the task's run. */
  readonly executedModel: Ref.Ref<string | null>;
  /** The run each wait asked for, in order. */
  readonly waitedFor: Ref.Ref<ReadonlyArray<RunId | undefined>>;
  /** The thread's run ends with a task of its own still running, whose result wakes it again. */
  readonly nested: Ref.Ref<boolean>;
  /** Completed once a wait there blocks on that task. */
  readonly nestedWaiting: Deferred.Deferred<void>;
  /** That task settled and the run it woke answered, with `laterReply`. */
  readonly nestedSettled: Deferred.Deferred<void>;
  /** Waiting there fails with this, as a thread deleted there does. */
  readonly gone: Ref.Ref<boolean>;
  readonly interrupted: Ref.Ref<number>;
  /** What each interrupt or stop there did, once per command id. */
  readonly stops: Ref.Ref<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>;
  /** The launch starts no run, as one recorded before its run was kept. */
  readonly runless: Ref.Ref<boolean>;
  /** Completed on the first interrupt there. */
  readonly interruptedOnce: Deferred.Deferred<void>;
  readonly finished: Deferred.Deferred<void>;
  /** Ends the later run a message sent there started, for a wait pinned to it. */
  readonly laterFinished: Deferred.Deferred<void>;
  /** While set, reading the thread there waits: completed once a read starts, released by `releaseRead`. */
  readonly holdRead: Ref.Ref<boolean>;
  readonly readStarted: Deferred.Deferred<void>;
  readonly releaseRead: Deferred.Deferred<void>;
  readonly holdFirstStop: Ref.Ref<boolean>;
  readonly stopStarted: Deferred.Deferred<void>;
  readonly releaseStop: Deferred.Deferred<void>;
  /** Messages sent to the thread there after its launch, each starting a later run. */
  readonly sent: Ref.Ref<ReadonlyArray<string>>;
  readonly queuedStarted: Deferred.Deferred<"started" | "promoted">;
  /** Runs as the launch there is answered, before the laptop hears back. */
  readonly afterLaunch: Ref.Ref<Effect.Effect<void>>;
  /** Where the thread there runs instead of where it was asked to, as a box older than pools. */
  readonly ranOn: Ref.Ref<ModelSelection | null>;
  /** Once set, the box's thread calls go to this real orchestration. */
  readonly real: Ref.Ref<ThreadManagement.ThreadManagementService["Service"] | null>;
}

const makeBoxThread = Effect.gen(function* () {
  return {
    timeline: yield* Ref.make<ReadonlyArray<TimelineEntry> | null>(null),
    pageSize: yield* Ref.make(1),
    holdRefill: yield* Ref.make(false),
    beforeNextPage: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    launched: yield* Ref.make<ThreadId | null>(null),
    linkOrigin: yield* Ref.make<{ readonly sessionId: string; readonly label: string } | null>(
      null,
    ),
    delegatedFrom: yield* Ref.make<ThreadLaunch.ThreadLaunchInput["delegatedFrom"] | null>(null),
    launchedWith: yield* Ref.make<LaunchedWith | null>(null),
    message: yield* Ref.make<string | null>(null),
    status: yield* Ref.make<OrchestrationV2Run["status"]>("running"),
    orphanedTurn: yield* Ref.make(false),
    streamClosed: yield* Ref.make(false),
    droppedTurn: yield* Ref.make<"running" | "interrupted" | null>(null),
    reply: yield* Ref.make<string | null>("Working…"),
    error: yield* Ref.make<string | null>(null),
    laterError: yield* Ref.make<string | null>(null),
    laterReply: yield* Ref.make<string | null>(null),
    nestedReply: yield* Ref.make<string | null>(null),
    nestedRunId: yield* Ref.make(boxWakeRunId),
    restart: yield* Ref.make<{ readonly of: RunId; readonly reply: string } | null>(null),
    executedModel: yield* Ref.make<string | null>(null),
    waitedFor: yield* Ref.make<ReadonlyArray<RunId | undefined>>([]),
    nested: yield* Ref.make(false),
    nestedWaiting: yield* Deferred.make<void>(),
    nestedSettled: yield* Deferred.make<void>(),
    gone: yield* Ref.make(false),
    interrupted: yield* Ref.make(0),
    stops: yield* Ref.make<ReadonlyArray<"interrupt" | "thread.stop" | "delegated-tasks">>([]),
    runless: yield* Ref.make(false),
    interruptedOnce: yield* Deferred.make<void>(),
    finished: yield* Deferred.make<void>(),
    laterFinished: yield* Deferred.make<void>(),
    holdRead: yield* Ref.make(false),
    readStarted: yield* Deferred.make<void>(),
    releaseRead: yield* Deferred.make<void>(),
    holdFirstStop: yield* Ref.make(false),
    stopStarted: yield* Deferred.make<void>(),
    releaseStop: yield* Deferred.make<void>(),
    sent: yield* Ref.make<ReadonlyArray<string>>([]),
    queuedStarted: yield* Deferred.make<"started" | "promoted">(),
    afterLaunch: yield* Ref.make<Effect.Effect<void>>(Effect.void),
    ranOn: yield* Ref.make<ModelSelection | null>(null),
    real: yield* Ref.make<ThreadManagement.ThreadManagementService["Service"] | null>(null),
  } satisfies BoxThread;
});

const boxRepository = {
  canonicalKey: "github.com/acme/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "git@github.com:acme/app.git",
  },
} as const;

/** The box's projects: more than a page, with an archived clone first and this repository's last. */
const boxProjects: ReadonlyArray<Project> = [
  {
    id: ProjectId.make("project:box-archived"),
    title: "old app",
    workspaceRoot: "/srv/old-app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    archivedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
  ...Array.from({ length: 120 }, (_, index) => ({
    id: ProjectId.make(`project:box-other-${index}`),
    title: `other ${index}`,
    workspaceRoot: `/srv/other-${index}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  })),
  {
    id: boxProject,
    title: "app",
    workspaceRoot: "/srv/app",
    repositoryIdentity: boxRepository,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    deletedAt: null,
  },
];

const boxPoolMember = (id: string, usedPercent: number): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver,
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-10-01T00:00:00.000Z",
  models: [{ slug: modelSelection.model, name: "GPT", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: "2026-10-01T00:00:00.000Z",
    windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent }],
  },
});

interface BoxOptions {
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly workspaceRoot?: string;
  readonly providerAvailable?: boolean;
}

/** With `pooled`, the box has a pool of two members, "codex-alt" with more headroom. */
const serveBox = (thread: BoxThread, pooled = false, options?: BoxOptions) => {
  const member = { driver, enabled: true, disableOnUsageLimit: true };
  return servePeer(
    box,
    boxToolkitLayer(thread, pooled, options),
    Layer.empty,
    pooled
      ? {
          providerInstances: {
            [instanceId]: member,
            [ProviderInstanceId.make("codex-alt")]: member,
          },
        }
      : {},
  ).pipe(
    Effect.tap((peer) =>
      options?.defaultThreadEnvMode === undefined
        ? Effect.void
        : peer.settings.updateSettings({ defaultThreadEnvMode: options.defaultThreadEnvMode }),
    ),
  );
};

const boxRunId = RunId.make("run:box");
const boxLaterRunId = RunId.make("run:box-later");
const boxQueuedRunId = RunId.make("run:box-queued");
const boxWakeRunId = RunId.make("run:box-wake");
const continuationOf = (runId: RunId) => RunId.make(`${runId}:restarted`);
const boxRootNodeId = NodeId.make("node:box");

const boxToolkitLayer = (thread: BoxThread, pooled: boolean, options?: BoxOptions) => {
  const workspaceRoot = options?.workspaceRoot;
  const projects =
    workspaceRoot === undefined
      ? boxProjects
      : boxProjects.map((project) =>
          project.id === boxProject ? { ...project, workspaceRoot } : project,
        );
  const runId = boxRunId;
  const boxProviders: ReadonlyArray<ServerProvider> = pooled
    ? [boxPoolMember("codex", 80), boxPoolMember("codex-alt", 10)]
    : [
        options?.providerAvailable === false
          ? {
              ...boxClaude,
              enabled: false,
              installed: false,
              version: null,
              status: "disabled" as const,
              auth: { status: "unknown" as const },
              message: "Provider is disabled in T3 Code settings.",
            }
          : boxClaude,
      ];
  const interrupts = new Set<string>();
  const shellOf = (threadId: ThreadId) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(thread.launched)) !== threadId) return null;
      const linkOrigin = yield* Ref.get(thread.linkOrigin);
      return {
        ...liveThreadShell(threadId, { runtimeMode: "full-access" }),
        projectId: boxProject,
        ...(linkOrigin === null ? {} : { linkOrigin }),
      };
    });
  const runOf = (status: OrchestrationV2Run["status"], id: RunId = runId) =>
    ({
      id,
      threadId: ThreadId.make("thread:box"),
      ordinal: 1,
      status,
      modelSelection,
      rootNodeId: boxRootNodeId,
      activeAttemptId: "attempt:box",
      requestedAt: DateTime.makeUnsafe(0),
      startedAt: DateTime.makeUnsafe(0),
      completedAt: null,
    }) as unknown as OrchestrationV2Run;
  /** Provider turns honor the attempt and id filters, as the projection store does. */
  type TurnFilter = {
    readonly providerTurnAttemptIds?: ReadonlyArray<string>;
    readonly providerTurnIds?: ReadonlyArray<string>;
  };
  const projectionOf = (threadId: ThreadId, filter?: TurnFilter) =>
    Effect.gen(function* () {
      const shell = yield* shellOf(threadId);
      const status = yield* Ref.get(thread.status);
      const runless = yield* Ref.get(thread.runless);
      const model = yield* Ref.get(thread.executedModel);
      const orphanedTurn = yield* Ref.get(thread.orphanedTurn);
      const streamClosed = yield* Ref.get(thread.streamClosed);
      const droppedTurn = yield* Ref.get(thread.droppedTurn);
      const sent = yield* Ref.get(thread.sent);
      const laterEnded = yield* Deferred.isDone(thread.laterFinished);
      return shell === null
        ? (null as never)
        : {
            ...idleThreadProjection(shell),
            runs: runless
              ? []
              : [
                  droppedTurn === null
                    ? runOf(status)
                    : { ...runOf(status), activeAttemptId: null },
                  ...(sent.length === 0
                    ? []
                    : [
                        {
                          ...runOf(
                            laterEnded ? (status === "failed" ? "failed" : "completed") : "running",
                          ),
                          id: boxLaterRunId,
                          ordinal: 2,
                        },
                      ]),
                ],
            providerTurns: [
              ...(model === null && !orphanedTurn
                ? []
                : [
                    {
                      runAttemptId: "attempt:box",
                      ordinal: 1,
                      ...(model === null ? {} : { model }),
                      status: orphanedTurn ? "running" : "completed",
                    },
                  ]),
              ...(droppedTurn === null
                ? []
                : [
                    {
                      id: "provider-turn:box",
                      runAttemptId: "attempt:box:dropped",
                      ordinal: 1,
                      status: droppedTurn,
                    },
                  ]),
            ].filter(
              (turn) =>
                (filter?.providerTurnAttemptIds?.includes(turn.runAttemptId) ?? true) &&
                (filter?.providerTurnIds?.includes((turn as { id?: string }).id ?? "") ?? true),
            ) as never,
            turnItems: streamClosed
              ? [
                  makeProviderFailureTurnItem({
                    driver,
                    threadId,
                    runId,
                    nodeId: boxRootNodeId,
                    providerThreadId: ProviderThreadId.make("provider-thread:box"),
                    providerTurnId: ProviderTurnId.make("provider-turn:box"),
                    itemOrdinal: 1,
                    failure: makeProviderFailure({
                      message: "The provider event stream closed unexpectedly.",
                      code: PROVIDER_EVENT_STREAM_CLOSED_CODE,
                    }),
                    occurredAt: DateTime.makeUnsafe(0),
                  }),
                ]
              : [],
          };
    });
  // One record per command id, as its receipt replays a repeat.
  const recordStop = (commandId: string, kind: "interrupt" | "thread.stop" | "delegated-tasks") =>
    Effect.gen(function* () {
      if (interrupts.has(`${kind}:${commandId}`)) return;
      interrupts.add(`${kind}:${commandId}`);
      yield* Ref.update(thread.stops, (seen) => [...seen, kind]);
      if (kind !== "delegated-tasks") {
        yield* Ref.update(thread.interrupted, (count) => count + 1);
        yield* Deferred.succeed(thread.interruptedOnce, undefined);
      }
    });
  type Threads = ThreadManagement.ThreadManagementService["Service"];
  // Once `thread.real` is set, each call goes to that orchestration instead of the fakes below.
  const there = <A, E, B, F>(
    fake: Effect.Effect<A, E>,
    real: (threads: Threads) => Effect.Effect<B, F>,
  ) =>
    Ref.get(thread.real).pipe(
      Effect.flatMap((threads): Effect.Effect<A | B, E | F> =>
        threads === null ? fake : real(threads),
      ),
    );
  let queuedStartSeen = false;
  const mocked = {
    getThreadShell: shellOf,
    getProjectThreadRecords: (input, _fields, filter) => projectionOf(input.threadId, filter),
    getThreadRecords: (threadId, _fields, filter) => projectionOf(threadId, filter),
    getRunCount: (threadId) =>
      projectionOf(threadId).pipe(Effect.map((projection) => projection.runs.length)),
    waitForThread: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(thread.waitedFor, (seen) => [...seen, input.runId]);
        // A thread with no run has nothing to wait for.
        if (yield* Ref.get(thread.runless)) {
          return { threadId: input.threadId, run: null, timedOut: false };
        }
        if (yield* Ref.get(thread.gone)) {
          return yield* new ThreadManagement.ThreadManagementThreadNotFoundError({
            projectId: boxProject,
            threadId: input.threadId,
          });
        }
        // The queued run's own task stays open while the follow-up ahead of it settles.
        if (input.runId === boxQueuedRunId) {
          if ((yield* Deferred.await(thread.queuedStarted)) === "promoted") {
            yield* Deferred.await(thread.laterFinished);
            const status = yield* Ref.get(thread.status);
            return {
              threadId: input.threadId,
              run: runOf(status === "failed" ? "failed" : "completed", boxLaterRunId),
              timedOut: false,
            };
          }
          if (queuedStartSeen) return yield* Effect.never;
          queuedStartSeen = true;
          return {
            threadId: input.threadId,
            run: { id: boxQueuedRunId, status: "running" } as OrchestrationV2Run,
            timedOut: true,
          };
        }
        if (input.runId === boxLaterRunId) {
          const laterDone = yield* Deferred.await(thread.laterFinished).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          // As the box does, the run's own task holds the wait; a message queued behind does not.
          if (
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nested))
          ) {
            yield* Deferred.succeed(thread.nestedWaiting, undefined);
            yield* Deferred.await(thread.nestedSettled);
          }
          const woke =
            Option.isSome(laterDone) &&
            input.untilDelegatedWorkSettled === true &&
            (yield* Ref.get(thread.nestedReply)) !== null;
          // A restarted run is reported as its continuation, as the box follows the chain.
          const restarted = (yield* Ref.get(thread.restart))?.of;
          const latest = (runId: RunId) => (runId === restarted ? continuationOf(runId) : runId);
          return {
            threadId: input.threadId,
            run: {
              id: latest(boxLaterRunId),
              status: Option.isSome(laterDone)
                ? (yield* Ref.get(thread.status)) === "failed"
                  ? "failed"
                  : "completed"
                : "running",
            } as OrchestrationV2Run,
            timedOut: Option.isNone(laterDone),
            ...(woke
              ? {
                  resultRun: {
                    id: latest(yield* Ref.get(thread.nestedRunId)),
                    status: "completed",
                  } as OrchestrationV2Run,
                }
              : {}),
          };
        }
        const done = yield* Deferred.await(thread.finished).pipe(
          Effect.timeoutOption(input.timeoutMs),
        );
        // Only a waiter that asks waits past the run for the thread's own task.
        if (
          Option.isSome(done) &&
          input.untilDelegatedWorkSettled === true &&
          (yield* Ref.get(thread.nested))
        ) {
          yield* Deferred.succeed(thread.nestedWaiting, undefined);
          const settled = yield* Deferred.await(thread.nestedSettled).pipe(
            Effect.timeoutOption(input.timeoutMs),
          );
          return {
            threadId: input.threadId,
            run: { id: runId, status: yield* Ref.get(thread.status) } as OrchestrationV2Run,
            timedOut: Option.isNone(settled),
            ...(Option.isSome(settled)
              ? { resultRun: { id: boxLaterRunId, status: "completed" } as OrchestrationV2Run }
              : {}),
          };
        }
        // Unpinned, a wait reports the latest run: a later one once there is one.
        const later = input.runId === undefined && (yield* Ref.get(thread.laterReply)) !== null;
        return {
          threadId: input.threadId,
          run: {
            id: later ? boxLaterRunId : runId,
            status: later ? "completed" : yield* Ref.get(thread.status),
          } as OrchestrationV2Run,
          timedOut: Option.isNone(done),
        };
      }),
    getTimelinePage: (threadId, options) =>
      Effect.gen(function* () {
        const { beforePosition } = options;
        if (beforePosition !== undefined && beforePosition < Number.MAX_SAFE_INTEGER) {
          yield* Ref.getAndSet(thread.beforeNextPage, Effect.void).pipe(Effect.flatten);
        }
        if (
          (yield* Ref.get(thread.holdRead)) ||
          (options.itemId !== undefined && (yield* Ref.get(thread.holdRefill)))
        ) {
          yield* Deferred.succeed(thread.readStarted, undefined);
          yield* Deferred.await(thread.releaseRead);
        }
        const reply = yield* Ref.get(thread.reply);
        const later = yield* Ref.get(thread.laterReply);
        const wakeReply = yield* Ref.get(thread.nestedReply);
        const wakeRunId = yield* Ref.get(thread.nestedRunId);
        const error = yield* Ref.get(thread.error);
        const laterError = yield* Ref.get(thread.laterError);
        const restart = yield* Ref.get(thread.restart);
        // One item per page, with errors available only in the activity view.
        const replies = (
          (yield* Ref.get(thread.timeline)) ?? [
            ...(reply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:reply"),
                    runId,
                    text: reply,
                    type: "assistant_message",
                  },
                ]),
            ...(error === null
              ? []
              : [{ id: TurnItemId.make("item:error"), runId, text: error, type: "error" }]),
            ...(later === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-reply"),
                    runId: boxLaterRunId,
                    text: later,
                    type: "assistant_message",
                  },
                ]),
            ...(laterError === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:later-error"),
                    runId: boxLaterRunId,
                    text: laterError,
                    type: "error",
                  },
                ]),
            ...(wakeReply === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:wake-reply"),
                    runId: wakeRunId,
                    text: wakeReply,
                    type: "assistant_message",
                  },
                ]),
            ...(restart === null
              ? []
              : [
                  {
                    id: TurnItemId.make("item:restarted-reply"),
                    runId: continuationOf(restart.of),
                    text: restart.reply,
                    type: "assistant_message",
                  },
                ]),
          ]
        )
          // Position 0 is the task's prompt, which the follower reads past.
          .map((entry, index) => ({ ...entry, position: index + 1 }));
        const visible =
          options.itemId === undefined
            ? replies.filter(
                (entry) => options.view === "activity" || entry.type === "assistant_message",
              )
            : replies.filter((entry) => entry.id === options.itemId);
        const pageSize = yield* Ref.get(thread.pageSize);
        const matching =
          beforePosition === undefined
            ? visible
                .filter((entry) => entry.position > (options.afterPosition ?? -1))
                .slice(0, pageSize)
            : visible.filter((entry) => entry.position < beforePosition).slice(-pageSize);
        return {
          items: matching.map(({ id, runId: itemRunId, text, position, type }) => ({
            position,
            visibility: "local" as const,
            sourceThreadId: threadId,
            sourceItemId: id,
            item: {
              id,
              threadId,
              runId: itemRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed" as const,
              title: null,
              startedAt: DateTime.makeUnsafe(0),
              completedAt: DateTime.makeUnsafe(0),
              updatedAt: DateTime.makeUnsafe(0),
              ...(type === "error"
                ? { type, failure: { message: text } }
                : {
                    type: "assistant_message" as const,
                    messageId: MessageId.make(`message:${id}`),
                    text,
                    streaming: false,
                  }),
            } as never,
          })),
          totalItems: replies.length + 1,
          hasMore:
            options.itemId === undefined &&
            matching.length > 0 &&
            visible.some((entry) => entry.position > matching.at(-1)!.position),
          hasEarlier:
            beforePosition !== undefined &&
            matching.length > 0 &&
            visible[0]!.position < matching[0]!.position,
        };
      }),
    interruptThread: (input) =>
      recordStop(input.commandId, "interrupt").pipe(
        Effect.as({ type: "interrupt_requested", run: runOf("running") } as never),
      ),
    dispatch: (command) =>
      command.type === "thread.stop"
        ? recordStop(command.commandId, "thread.stop").pipe(
            Effect.tap(() =>
              Effect.gen(function* () {
                if (!(yield* Ref.getAndSet(thread.holdFirstStop, false))) return;
                yield* Deferred.succeed(thread.stopStarted, undefined);
                yield* Deferred.await(thread.releaseStop);
              }),
            ),
            Effect.as({ sequence: 0, storedEvents: [] } as never),
          )
        : Effect.die(`The box does not expect ${command.type}`),
    stopDelegatedTasks: (input) => recordStop(input.commandId, "delegated-tasks"),
    sendToThread: (input) =>
      Ref.update(thread.sent, (seen) => [...seen, input.text]).pipe(
        Effect.as({
          dispatch: { sequence: 0, storedEvents: [], replayed: false } as never,
          message: {
            id: input.messageId,
            threadId: input.threadId,
            runId: input.mode === "queue" ? boxQueuedRunId : boxLaterRunId,
            nodeId: null,
            createdBy: "agent" as const,
            creationSource: "mcp" as const,
            role: "user" as const,
            text: input.text,
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: DateTime.makeUnsafe(0),
            updatedAt: DateTime.makeUnsafe(0),
          } as never,
          run: (input.mode === "queue"
            ? { id: boxQueuedRunId, status: "queued" }
            : { id: boxLaterRunId, status: "running" }) as never,
          turnItem: null,
          delivery: input.mode === "queue" ? ("queued" as const) : ("started" as const),
        }),
      ),
  } satisfies Partial<Threads>;
  const layerBoxThreads = Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) =>
      there(mocked.getThreadShell(threadId), (real) => real.getThreadShell(threadId)),
    getProjectThreadRecords: ((...args: Parameters<Threads["getProjectThreadRecords"]>) =>
      there(mocked.getProjectThreadRecords(args[0], args[1], args[2]), (real) =>
        real.getProjectThreadRecords(...args),
      )) as never,
    getThreadRecords: ((...args: Parameters<Threads["getThreadRecords"]>) =>
      there(mocked.getThreadRecords(args[0], args[1], args[2]), (real) =>
        real.getThreadRecords(...args),
      )) as never,
    getRunCount: (threadId) =>
      there(mocked.getRunCount(threadId), (real) => real.getRunCount(threadId)),
    waitForThread: (input) =>
      there(mocked.waitForThread(input), (real) => real.waitForThread(input)),
    getTimelinePage: (threadId, options) =>
      there(mocked.getTimelinePage(threadId, options), (real) =>
        real.getTimelinePage(threadId, options),
      ),
    getMessagesById: (threadId, ids) =>
      there(Effect.succeed(new Map()), (real) => real.getMessagesById(threadId, ids)),
    interruptThread: (input) =>
      there(mocked.interruptThread(input), (real) => real.interruptThread(input)),
    dispatch: (command) =>
      there(mocked.dispatch(command), (real) =>
        recordStop(command.commandId, "thread.stop").pipe(
          Effect.when(Effect.succeed(command.type === "thread.stop")),
          Effect.andThen(real.dispatch(command)),
        ),
      ),
    stopDelegatedTasks: (input) =>
      there(mocked.stopDelegatedTasks(input), (real) =>
        recordStop(input.commandId, "delegated-tasks").pipe(
          Effect.andThen(real.stopDelegatedTasks(input)),
        ),
      ),
    sendToThread: (input) => there(mocked.sendToThread(input), (real) => real.sendToThread(input)),
  });
  const layerBoxLaunches = Layer.mock(ThreadLaunch.ThreadLaunchService)({
    checkWorktreeBase: () => Effect.void,
    launch: (input) =>
      Ref.get(thread.runless).pipe(
        Effect.flatMap((runless) =>
          Ref.set(thread.launched, input.threadId!).pipe(
            Effect.andThen(Ref.set(thread.linkOrigin, input.linkOrigin ?? null)),
            Effect.andThen(Ref.set(thread.delegatedFrom, input.delegatedFrom ?? null)),
            Effect.andThen(Ref.set(thread.message, input.initialMessage?.text ?? null)),
            Effect.andThen(
              Ref.set(thread.launchedWith, {
                modelSelection: input.modelSelection,
                runtimeMode: input.runtimeMode,
                interactionMode: input.interactionMode,
                ...(input.namedInstance === undefined
                  ? {}
                  : { namedInstance: input.namedInstance }),
                workspaceStrategy: input.workspaceStrategy,
              }),
            ),
            Effect.andThen(Effect.flatten(Ref.get(thread.afterLaunch))),
            Effect.andThen(Ref.get(thread.ranOn)),
            Effect.map((ranOn) => ({
              threadId: input.threadId,
              projection: {
                thread: {
                  id: input.threadId,
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: ranOn ?? input.modelSelection,
                },
                runs:
                  input.initialMessage?.messageId && !runless
                    ? [
                        {
                          id: runId,
                          status: "running",
                          userMessageId: input.initialMessage.messageId,
                        },
                      ]
                    : [],
              },
              resumed: false,
            })),
            Effect.map((result) => result as unknown as ThreadLaunch.ThreadLaunchResult),
          ),
        ),
      ),
  });
  return Layer.mergeAll(
    McpHttpServer.layerOrchestratorToolkit.pipe(Layer.provide(SqlitePersistence.layerMemory)),
    McpHttpServer.layerThreadToolkit,
    McpHttpServer.layerProjectRegistration.pipe(
      Layer.provide(Layer.mock(LaunchNotices.LaunchNotices)({})),
    ),
  ).pipe(
    Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerBoxThreads),
    Layer.provide(layerBoxLaunches),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(
      Layer.merge(
        Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
    ),
    Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        resolvePrimaryRemoteName: () => Effect.succeed("origin"),
        resolveDefaultBranchName: () => Effect.succeed("main"),
      }),
    ),
    Layer.provide(Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({})),
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-box-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(boxProviders),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed(boxProviders.map((provider) => provider.instanceId)),
      }),
    ),
    Layer.provide(
      Layer.merge(
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
        Layer.mock(ThreadSearch.ThreadSearch)({}),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (id) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        // More than a page, so finding the project with this repository pages.
        listPage: ({ cursor, limit }) =>
          Effect.succeed({
            projects: projects.slice(cursor, cursor + limit),
            nextCursor: cursor + limit < projects.length ? cursor + limit : null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(NodeServices.layer),
  );
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "remote-delegation", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "remote-delegation", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** The box's only provider: a Claude instance, under its own id. */
const boxClaude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-box"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-13T00:00:00.000Z",
  models: [
    { slug: "claude-sonnet-4-6", name: "Claude Sonnet", isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapter["Service"];

/**
 * The laptop: a real orchestrator (in-memory SQLite) whose parent thread has
 * a live run, the real orchestrator toolkit, and RemoteDelegation. Built in
 * its own scope so a test can tear it down and build it again on the same
 * database, as a restart does.
 */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  offers: SubscriptionRef.SubscriptionRef<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >,
  /** The laptop's links from before a restart, which keep their sessions there. */
  kept?: Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>,
  /** Runs as each follow attempt here starts, on its follower's fiber. */
  beforeFollow: Effect.Effect<void, Orchestrator.OrchestratorV2Error> = Effect.void,
  scratchRoot = "/home/me/app",
  supportedRuntimeModes?: ReadonlyArray<RuntimeMode>,
  unavailableShellForProject?: ProjectId,
) =>
  Effect.gen(function* () {
    const linking = kept ?? (yield* layerLinkingEnvironment(laptop).pipe(Layer.build));
    const layerDatabase = Layer.succeedContext(database);
    const openCode = ProviderInstanceId.make("opencode");
    const openCodeDriver = ProviderDriverKind.make("opencode");
    const adapters = supportedRuntimeModes
      ? [adapter, { ...adapter, instanceId: openCode, driver: openCodeDriver }]
      : [adapter];
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "remote-delegation-laptop" },
        ProviderAdapterRegistry.layerFromAdapters(adapters),
        {
          databaseLayer: layerDatabase,
          runEffectWorker: false,
          continuationRequests: Layer.succeed(
            ProviderContinuationRequests.ProviderContinuationRequests,
            {
              offer: (request) => SubscriptionRef.update(offers, (seen) => [...seen, request]),
              take: Effect.never,
            },
          ),
        },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerMcpThreads =
      unavailableShellForProject === undefined
        ? layerThreads
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return {
                ...threads,
                getThreadShell: (threadId) =>
                  threads.getThreadShell(threadId).pipe(
                    Effect.filterOrFail(
                      (shell) => shell?.projectId !== unavailableShellForProject,
                      () => new Orchestrator.OrchestratorProjectionError({ threadId }),
                    ),
                  ),
              } satisfies ThreadManagement.ThreadManagementService["Service"];
            }),
          ).pipe(Layer.provideMerge(layerThreads));
    const app = boxProjects.at(-1)!;
    const catalog: ReadonlyArray<Project> = [
      app,
      {
        ...app,
        id: ProjectId.make("project:laptop"),
        title: "Laptop",
        workspaceRoot: "/home/me/app",
      },
      { ...app, id: dispatchApiProject, title: "API" },
      {
        ...app,
        id: dispatchWebProject,
        title: "Web",
        workspaceRoot: "/srv/web",
        defaultModelSelection: projectModel,
      },
      { ...app, id: dispatchBlockedProject, title: "Blocked" },
      {
        ...app,
        id: dispatchHeldProject,
        title: "Archived",
        archivedAt: "2026-10-02T00:00:00.000Z",
      },
    ];
    const localProjects = Layer.mock(ProjectService.ProjectService)({
      getByWorkspaceRoot: (root) =>
        FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.realPath(root)),
          Effect.map((path) =>
            Option.fromNullishOr(catalog.find((project) => project.workspaceRoot === path)),
          ),
          Effect.orDie,
          Effect.provide(NodeServices.layer),
        ),
      getById: (id) =>
        Effect.succeed(Option.fromNullishOr(catalog.find((project) => project.id === id))),
      listShells: () => Effect.succeed(catalog),
    });
    const provider = boxPoolMember(instanceId, 0);
    const providers = [
      {
        ...provider,
        ...(supportedRuntimeModes === undefined ? {} : { supportedRuntimeModes }),
        models: [
          ...provider.models,
          ...[explicitWriterModel, projectModel].map(({ model }) => ({
            slug: model,
            name: model,
            isCustom: false,
            capabilities: null,
          })),
        ],
      },
      ...(supportedRuntimeModes ? [{ ...boxPoolMember(openCode, 0), driver: openCodeDriver }] : []),
    ];
    const localProviders = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(providers),
      refreshInstance: () => Effect.succeed(providers),
    });
    const worktrees: Array<{ cwd: string; refName: string }> = [];
    const scratchProjects: Array<ProjectId> = [];
    const localLaunch = ThreadLaunch.layer.pipe(
      Layer.provide(
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(true),
        }),
      ),
      Layer.provide(layerThreads),
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer))),
      Layer.provide(localProjects),
      Layer.provide(localProviders),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(WorktreeSetupTracker.layer),
      Layer.provide(
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
      ),
      Layer.provide(Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void })),
      Layer.provide(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          hasCommit: ({ refName }) =>
            Effect.succeed(refName === "HEAD" || refName === "target-head"),
          currentBranch: () => Effect.succeed(null),
          createWorktree: (input) =>
            Effect.sync(() => {
              worktrees.push(input);
              return {
                worktree: {
                  path: `${input.cwd}-worktrees/local-child`,
                  refName: input.newRefName ?? input.refName,
                },
              };
            }),
          renameBranch: (input) => Effect.succeed({ branch: input.newBranch }),
        }),
      ),
      Layer.provide(
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
          runForThread: () => Effect.succeed({ status: "no-script" }),
        }),
      ),
      Layer.provide(
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle: () => Effect.succeed({ title: "Local child" }),
          generateBranchName: () => Effect.succeed({ branch: "local-child" }),
        }),
      ),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
        }),
      ),
      Layer.provide(Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) })),
    );
    const layerHere = Layer.mergeAll(
      ProjectOrchestration.layer.pipe(
        Layer.provide(NodeServices.layer),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(laptop.environmentId),
          }),
        ),
        Layer.provide(
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedSome(scratchRoot),
            ensureScratchProject: Effect.sync(() => {
              const projectId = ProjectId.make("project:laptop");
              scratchProjects.push(projectId);
              return { projectId };
            }),
            isScratchProject: (id) => Effect.succeed(id === "project:laptop"),
          }),
        ),
      ),
      McpHttpServer.layerOrchestratorToolkit,
      OrchestratorMcpService.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(
        RemoteDelegation.layer.pipe(
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.gen(function* () {
                const threads = yield* ThreadManagement.ThreadManagementService;
                return {
                  ...threads,
                  getThreadEventSequence: (threadId: ThreadId) =>
                    beforeFollow.pipe(Effect.andThen(threads.getThreadEventSequence(threadId))),
                };
              }),
            ),
          ),
          Layer.provideMerge(PeerForwarding.layer),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              // A cold enrichment cache: the project itself reports no identity yet.
              getById: () =>
                Effect.succeedSome({
                  workspaceRoot: "/home/me/app",
                  repositoryIdentity: null,
                } as never),
            }),
          ),
          Layer.provide(
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
              resolve: (cwd) =>
                Effect.succeed(
                  cwd === "/home/me/app"
                    ? ({ canonicalKey: "github.com/acme/app" } as RepositoryIdentity)
                    : null,
                ),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(
        Layer.merge(
          Layer.mock(ThreadImportService.ThreadImportService)({}),
          HandoffTestkit.layerUnused,
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(
        SupervisorDelivery.layer.pipe(
          Layer.provideMerge(
            LeadSupervision.layer.pipe(
              Layer.provide(Layer.succeedContext(linking)),
              Layer.provide(
                Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                  getEnvironmentId: Effect.succeed(laptop.environmentId),
                }),
              ),
              Layer.provideMerge(layerMcpThreads),
            ),
          ),
          Layer.provide(Layer.succeedContext(linking)),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(laptop.environmentId),
            }),
          ),
          Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
        ),
      ),
      Layer.provide(localProviders),
      Layer.provide(ProviderAdapterRegistry.layerFromAdapters(adapters)),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(localProjects),
      Layer.provide(Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provideMerge(localLaunch),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          resolveCommit: ({ cwd, revision }) => {
            expect(["/srv/app", "/srv/web"]).toContain(cwd);
            expect(revision).toBe("HEAD");
            return Effect.succeed({ commitSha: "target-head" });
          },
        }),
      ),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-remote-delegation-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    const service = Context.get(here, OrchestratorMcpService.OrchestratorMcpService);
    return {
      providers,
      worktrees,
      scratchProjects,
      management: Context.get(here, ProjectOrchestration.ProjectOrchestration),
      links: Context.get(linking, PeerLinks.PeerLinks),
      peerClient: Context.get(linking, PeerMcpClient.PeerMcpClient),
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      threadSettings: Context.get(here, ServerSettings.ServerSettingsService),
      launch: Context.get(here, ThreadLaunch.ThreadLaunchService),
      service,
      orchestrator: Context.get(here, Orchestrator.OrchestratorV2),
      remote: Context.get(here, RemoteDelegation.RemoteDelegation),
      threads: Context.get(here, ThreadManagement.ThreadManagementService),
      projections: Context.get(here, ProjectionStore.ProjectionStoreV2),
      supervision: Context.get(here, LeadSupervision.LeadSupervision),
      delivery: Context.get(here, SupervisorDelivery.SupervisorDelivery),
      sink: Context.get(here, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>, scope = parentScope) =>
        server
          .callTool({ name, arguments: args })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(McpSchema.McpServerClient, mcpClient),
          ),
    };
  });

const parentThreadId = ThreadId.make("thread:laptop-parent");
const parentRunId = RunId.make("run:laptop-parent");
const parentRootNode = NodeId.make("node:laptop-parent:root");
const parentScope: McpInvocationContext.McpInvocationScope = {
  environmentId: laptop.environmentId,
  requestNamespace: "provider-session:laptop-parent",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session:laptop-parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

/** The laptop's parent thread, mid-turn when its agent delegates. */
const seedParent = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  parentModelSelection: ModelSelection = modelSelection,
  workspace?: { branch: string; worktreePath: string },
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerThreadId = ProviderThreadId.make("provider-thread:laptop-parent");
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-parent"),
      threadId: parentThreadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Laptop parent",
      modelSelection: parentModelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: workspace?.branch ?? null,
      worktreePath: workspace?.worktreePath ?? null,
    });
    yield* laptopEnv.sink.write({
      commandId: CommandId.make("command:seed:laptop-parent"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:laptop-parent"),
          type: "provider-thread.updated",
          threadId: parentThreadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: parentThreadId,
            ownerNodeId: parentRootNode,
            nativeThreadRef: { driver, nativeId: "native:laptop-parent", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make("event:seed-node:laptop-parent"),
          type: "node.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRootNode,
            threadId: parentThreadId,
            runId: parentRunId,
            parentNodeId: null,
            rootNodeId: parentRootNode,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make("event:seed-run:laptop-parent"),
          type: "run.updated",
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentRootNode,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection: parentModelSelection,
            providerThreadId,
            userMessageId: MessageId.make("message:seed-user:laptop-parent"),
            rootNodeId: parentRootNode,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

const awaitPrepared = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  threadId: ThreadId,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "run.updated" })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status !== "preparing",
      ),
      Stream.runHead,
    );

const delegateToBox = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>) =>
  laptopEnv
    .call("delegate_task", {
      task: "Run the full suite on the box.",
      target: {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      },
      mode: "async",
      clientRequestId: "suite-on-box",
    })
    .pipe(
      Effect.map((result) => {
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        return result.structuredContent as {
          taskId: NodeId;
          status: string;
          childThreadId: null;
          remoteChild: { environmentId: string; threadId: ThreadId; label: string };
          link?: string;
        };
      }),
    );

/** Waits until the task here has the result its thread there ended with. */
const taskResult = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  threadId = parentThreadId,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.result !== null,
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

const finishLocalChild = Effect.fn("test.finishLocalChild")(function* (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  threadId: ThreadId,
  text: string,
  activeAttemptId?: RunAttemptId,
  runId?: RunId,
) {
  const child = yield* a.orchestrator.getThreadProjection(threadId);
  const run = runId === undefined ? child.runs[0]! : child.runs.find((run) => run.id === runId)!;
  const prompt = child.messages.find((message) => message.id === run.userMessageId)!;
  const now = yield* DateTime.now;
  yield* a.sink.write({
    commandId: CommandId.make(`finish:${run.id}`),
    events: [
      {
        id: EventId.make(`reply:${run.id}`),
        type: "message.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...prompt,
          id: MessageId.make(`reply:${run.id}`),
          role: "assistant",
          text,
        },
      },
      {
        id: EventId.make(`finished:${run.id}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          ...(activeAttemptId === undefined ? {} : { activeAttemptId }),
          status: "completed",
          completedAt: now,
        },
      },
    ],
  });
});

it.effect.each(["shared", "worktree"] as const)(
  "a local cross-project task with %s isolation launches once and wakes its parent",
  (isolation) =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);
        const input = {
          task: "Work in the other local project.",
          target: { projectId: boxProject },
          isolation,
          clientRequestId: "local-other-project",
        };
        const localOnly = { ...parentScope, linkedEnvironments: false };
        const first = yield* a.call("delegate_task", input, localOnly);
        expect(first.isError, JSON.stringify(first.content)).toBe(false);
        const result = first.structuredContent as { taskId: NodeId; childThreadId: ThreadId };
        if (isolation === "worktree") {
          const prepared = yield* a.orchestrator
            .streamStoredEventsFrom({
              threadId: result.childThreadId,
              afterSequence: 0,
              eventType: "run.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.status !== "preparing",
              ),
              Stream.runHead,
            );
          expect(
            Option.isSome(prepared) && prepared.value.event.type === "run.updated"
              ? prepared.value.event.payload.status
              : null,
            JSON.stringify(prepared),
          ).not.toBe("failed");
          expect(a.worktrees).toMatchObject([{ cwd: "/srv/app", refName: "target-head" }]);
        }
        const child = yield* a.orchestrator.getThreadProjection(result.childThreadId);
        expect(child.thread.worktreePath).toBe(
          isolation === "worktree" ? "/srv/app-worktrees/local-child" : null,
        );
        expect(child.thread.projectId).toBe(boxProject);
        expect(child.thread.lineage.parentThreadId).toBeNull();
        expect(child.thread.delegatedFrom).toEqual({
          environmentId: laptop.environmentId,
          threadId: parentThreadId,
          title: "Laptop parent",
        });
        const retried = yield* a.call("delegate_task", input, localOnly);
        expect(retried.structuredContent).toMatchObject(result);
        expect(a.worktrees).toHaveLength(isolation === "worktree" ? 1 : 0);
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          1,
        );
        expect(first.structuredContent).toMatchObject({
          link: `<t3-thread://v2/${laptop.environmentId}/${result.childThreadId}>`,
        });
        const run = child.runs[0]!;
        const earlierAttempt = child.attempts[0]!;
        const activeAttemptId = RunAttemptId.make(`attempt:${run.id}:current`);
        const providerThreadId = earlierAttempt.providerThreadId;
        const rootNodeId = earlierAttempt.rootNodeId;
        const now = yield* DateTime.now;
        for (const [index, model] of ["gpt-5.4-mini", "gpt-5.4-nano"].entries()) {
          const attemptId = index === 0 ? activeAttemptId : earlierAttempt.id;
          yield* a.sink.write({
            commandId: CommandId.make(`reported-model:${result.childThreadId}:${index}`),
            events: [
              {
                id: EventId.make(`attempt-model:${result.childThreadId}:${index}`),
                type: "run-attempt.updated",
                threadId: result.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: attemptId,
                  runId: run.id,
                  attemptOrdinal:
                    index === 0 ? earlierAttempt.attemptOrdinal + 1 : earlierAttempt.attemptOrdinal,
                  rootNodeId,
                  providerInstanceId: instanceId,
                  providerThreadId,
                  providerTurnId: null,
                  reason: index === 0 ? "retry" : earlierAttempt.reason,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              },
              {
                id: EventId.make(`provider-model:${result.childThreadId}:${index}`),
                type: "provider-turn.updated",
                threadId: result.childThreadId,
                runId: run.id,
                nodeId: rootNodeId,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make(`turn:${result.childThreadId}:${index}`),
                  providerThreadId,
                  nodeId: rootNodeId,
                  runAttemptId: attemptId,
                  nativeTurnRef: null,
                  ordinal: index + 1,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                  model,
                },
              },
            ],
          });
        }
        yield* finishLocalChild(a, result.childThreadId, "Local work finished.", activeAttemptId);
        const summary =
          "Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\nLocal work finished.";
        expect(yield* taskResult(a, result.taskId)).toMatchObject({
          status: "completed",
          result: summary,
        });
        const offered = yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );
        expect(Option.isSome(offered)).toBe(true);
        expect(
          (yield* a.call("task_status", { taskId: result.taskId })).structuredContent,
        ).toMatchObject({
          status: "completed",
          summary,
          executedModel: "gpt-5.4-mini",
          childThreadId: result.childThreadId,
        });
        const after = yield* a.orchestrator.getThreadProjection(result.childThreadId);
        expect(after.runs).toHaveLength(1);
        expect(after.messages.filter((message) => message.role === "user")).toHaveLength(1);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "a local cross-project secret card reports pending and its wake reports a follow-up",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* seedParent(a);
        yield* a.remote.start();
        const launched = yield* a.call("delegate_task", {
          task: "Wait for a deploy token in the other project.",
          target: { projectId: boxProject },
        });
        expect(launched.isError, JSON.stringify(launched.content)).toBe(false);
        const { childThreadId, taskId } = launched.structuredContent as {
          childThreadId: ThreadId;
          taskId: NodeId;
        };
        const child = yield* a.orchestrator.getThreadProjection(childThreadId);
        const run = child.runs[0]!;
        const request = yield* a.call(
          "request_secret",
          {
            label: "Deploy token",
            reason: "Publish the build.",
          },
          {
            ...parentScope,
            thread: { ...parentScope.thread!, threadId: childThreadId },
          },
        );
        expect(request.isError, JSON.stringify(request.content)).toBe(false);
        const { requestId } = request.structuredContent as { requestId: TurnItemId };
        const secondRequest = yield* a.call(
          "request_secret",
          { label: "Signing token", reason: "Sign the build.", clientRequestId: "sign" },
          { ...parentScope, thread: { ...parentScope.thread!, threadId: childThreadId } },
        );
        expect(secondRequest.isError, JSON.stringify(secondRequest.content)).toBe(false);
        const secondRequestId = (secondRequest.structuredContent as { requestId: TurnItemId })
          .requestId;
        yield* finishLocalChild(a, childThreadId, "The private card is open.");
        expect((yield* taskResult(a, taskId))?.result).toBe(
          `The private card is open.\n\n${SECRET_REQUEST_OPEN_IN_TASK_NOTE}`,
        );

        yield* a.orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("local-cross-project:decline"),
          threadId: childThreadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          turnItemId: requestId,
          label: "Deploy token",
          reason: "Publish the build.",
          secretStatus: "declined",
        });
        const followup = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id !== taskId && task.remoteChild?.threadId === childThreadId,
        );
        expect(followup?.remoteChild?.runId).toBeDefined();
        yield* a.orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make("local-cross-project:decline-sign"),
          threadId: childThreadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          turnItemId: secondRequestId,
          label: "Signing token",
          reason: "Sign the build.",
          secretStatus: "declined",
        });
        const queued = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) =>
            task.id !== taskId &&
            task.id !== followup!.id &&
            task.remoteChild?.threadId === childThreadId,
        )!;
        expect(queued.status).toBe("pending");
        const cancelled = yield* a.call("task_cancel", { taskId: queued.id });
        expect(cancelled.isError, JSON.stringify(cancelled.content)).toBe(false);
        const afterCancel = yield* a.orchestrator.getThreadProjection(childThreadId);
        expect(afterCancel.runs.find((run) => run.id === queued.remoteChild!.runId)?.status).toBe(
          "cancelled",
        );
        expect(
          afterCancel.runs.find((run) => run.id === followup!.remoteChild!.runId)?.status,
        ).toBe("starting");
        expect(followup?.remoteChild?.stoppedThere).toBeUndefined();
        yield* finishLocalChild(
          a,
          childThreadId,
          "The deploy is blocked.",
          undefined,
          followup!.remoteChild!.runId,
        );
        expect((yield* taskResult(a, followup!.id))?.result).toBe("The deploy is blocked.");
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("follows a local cross-project task again after a restart without a peer link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* seedParent(before);
          const result = yield* before.call("delegate_task", {
            task: "Work locally.",
            target: { projectId: boxProject },
            clientRequestId: "restart-local",
          });
          expect(result.isError).toBe(false);
          return result.structuredContent as { taskId: NodeId; childThreadId: ThreadId };
        }),
      );
      const after = yield* makeLaptop(database, offers);
      yield* finishLocalChild(after, delegated.childThreadId, "Finished after restart.");
      yield* after.remote.start();
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "Finished after restart.",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("local cross-project wait returns the result without an async wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* seedParent(a);
      const waiting = yield* a
        .call("delegate_task", {
          task: "Work locally.",
          target: { projectId: boxProject, environmentId: laptop.environmentId },
          mode: "wait",
          clientRequestId: "local-wait",
        })
        .pipe(Effect.forkScoped);
      const task = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.remoteChild !== undefined,
          ),
          Stream.runHead,
        );
      expect(Option.isSome(task)).toBe(true);
      if (Option.isNone(task) || task.value.event.type !== "subagent.updated") return;
      const childThreadId = task.value.event.payload.remoteChild!.threadId;
      // The child must be released from workspace preparation before its turn finishes, as a
      // provider can only start after the release; otherwise its starting update follows the reply.
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: childThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );
      yield* finishLocalChild(a, childThreadId, "Waited result.");
      const result = yield* Fiber.join(waiting);
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toMatchObject({
        childThreadId,
        status: "completed",
        summary: "Waited result.",
        waitTimedOut: false,
      });
      expect(yield* SubscriptionRef.get(offers)).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("local cross-project cancel stops the thread and retries preserve its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* seedParent(a);
      const result = yield* a.call("delegate_task", {
        task: "Work locally.",
        target: { projectId: boxProject },
        clientRequestId: "local-cancel",
      });
      expect(result.isError).toBe(false);
      const { taskId, childThreadId } = result.structuredContent as {
        taskId: NodeId;
        childThreadId: ThreadId;
      };
      const cancel = { taskId, clientRequestId: "stop-local", reason: "No longer needed" };
      expect((yield* a.call("task_cancel", cancel)).isError).toBe(false);
      expect((yield* a.call("task_cancel", cancel)).isError).toBe(false);
      expect((yield* a.call("task_status", { taskId })).structuredContent).toMatchObject({
        status: "cancelled",
        summary: "Cancelled: No longer needed",
      });
      const child = yield* a.orchestrator.getThreadProjection(childThreadId);
      expect(child.runs.every((run) => run.status === "interrupted")).toBe(true);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect(
  "a local cross-project task keeps its warning until its dropped turn is seen to end",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
        yield* seedParent(a);
        const result = yield* a.call("delegate_task", {
          task: "Work locally.",
          target: { projectId: boxProject },
          clientRequestId: "local-warned",
        });
        expect(result.isError).toBe(false);
        const { taskId, childThreadId } = result.structuredContent as {
          taskId: NodeId;
          childThreadId: ThreadId;
        };
        const child = yield* a.orchestrator.getThreadProjection(childThreadId);
        const run = child.runs[0]!;
        const attempt = child.attempts[0]!;
        const providerTurnId = ProviderTurnId.make(`turn:${childThreadId}:dropped`);
        const now = yield* DateTime.now;
        // The run fails as its provider's stream closes, before any turn is recorded, and no longer
        // names the attempt that turn later reports under.
        yield* a.sink.write({
          commandId: CommandId.make(`dropped:${childThreadId}`),
          events: [
            {
              id: EventId.make(`dropped-error:${childThreadId}`),
              type: "turn-item.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: makeProviderFailureTurnItem({
                driver,
                threadId: childThreadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: attempt.providerThreadId!,
                providerTurnId,
                itemOrdinal: 1,
                failure: makeProviderFailure({
                  message: "The provider event stream closed unexpectedly.",
                  code: PROVIDER_EVENT_STREAM_CLOSED_CODE,
                }),
                occurredAt: now,
              }),
            },
            {
              id: EventId.make(`dropped-run:${childThreadId}`),
              type: "run.updated",
              threadId: childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, activeAttemptId: null, status: "failed", completedAt: now },
            },
          ],
        });
        expect(yield* taskResult(a, taskId)).toMatchObject({
          status: "failed",
          mayStillBeRunning: true,
          remoteChild: { resultRunId: run.id },
        });
        yield* a.call("task_cancel", { taskId, clientRequestId: "cancel-warned" });
        expect((yield* taskHere(a, taskId))?.mayStillBeRunning).toBe(true);

        yield* a.sink.write({
          commandId: CommandId.make(`dropped-turn-ended:${childThreadId}`),
          events: [
            {
              id: EventId.make(`dropped-turn-ended:${childThreadId}`),
              type: "provider-turn.updated",
              threadId: childThreadId,
              runId: run.id,
              nodeId: run.rootNodeId!,
              occurredAt: now,
              payload: {
                id: providerTurnId,
                providerThreadId: attempt.providerThreadId!,
                nodeId: run.rootNodeId!,
                runAttemptId: attempt.id,
                nativeTurnRef: null,
                ordinal: 1,
                status: "interrupted",
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        yield* a.call("task_cancel", { taskId, clientRequestId: "cancel-warned-again" });
        expect((yield* taskHere(a, taskId))?.mayStillBeRunning).toBeUndefined();
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "local delegation rejects a missing project and keeps same-project children in the run tree",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
        yield* seedParent(a);
        const missing = yield* a.call("delegate_task", {
          task: "Work.",
          target: { projectId: "project:missing" },
        });
        expect(missing.isError).toBe(true);
        expect(JSON.stringify(missing.content)).toContain("project:missing");
        expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(
          0,
        );
        const same = yield* a.call("delegate_task", {
          task: "Work here.",
          target: { projectId: "project:laptop" },
          clientRequestId: "same-project",
        });
        expect(same.isError, JSON.stringify(same.content)).toBe(false);
        const result = same.structuredContent as { childThreadId: ThreadId };
        expect(same.structuredContent).not.toHaveProperty("remoteChild");
        const child = yield* a.orchestrator.getThreadProjection(result.childThreadId);
        expect(child.thread.projectId).toBe("project:laptop");
        expect(child.thread.lineage.parentThreadId).toBe(parentThreadId);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect.each([
  "runtime mode",
  "interaction mode",
  "inactive parent",
  "disabled provider",
] as const)("local cross-project delegation refuses %s before creating a child", (reason) =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* seedParent(a);
      if (reason === "runtime mode") {
        yield* a.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("lower-runtime"),
          threadId: parentThreadId,
          runtimeMode: "approval-required",
        });
      } else if (reason === "interaction mode") {
        yield* a.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("lower-interaction"),
          threadId: parentThreadId,
          interactionMode: "plan",
        });
      } else if (reason === "inactive parent") {
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const now = yield* DateTime.now;
        yield* a.sink.write({
          commandId: CommandId.make("finish-parent"),
          events: [
            {
              id: EventId.make("parent-completed"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
      } else {
        yield* a.threadSettings.updateSettings({
          projectSettingsOverrides: {
            [boxProject]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        });
      }
      const result = yield* a.call("delegate_task", {
        task: "Work in the other project.",
        target: { projectId: boxProject, providerInstanceId: instanceId },
        ...(reason === "runtime mode" ? { runtimeMode: "full-access" } : {}),
        ...(reason === "interaction mode" ? { interactionMode: "default" } : {}),
      });
      expect(result.isError).toBe(true);
      if (reason !== "disabled provider") {
        expect(JSON.stringify(result.content)).toContain(
          reason === "runtime mode"
            ? "runtime_mode_escalation_denied"
            : reason === "interaction mode"
              ? "interaction_mode_escalation_denied"
              : "parent_not_active",
        );
      }
      expect(yield* a.projections.countThreads()).toBe(1);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      if (reason === "disabled provider") {
        yield* a.threadSettings.updateSettings({
          projectSettingsOverrides: {
            [boxProject]: { providerInstances: { [instanceId]: { enabled: true } } },
          },
        });
        const enabled = yield* a.call("delegate_task", {
          task: "Work in the other project.",
          target: { projectId: boxProject, providerInstanceId: instanceId },
        });
        expect(enabled.isError, JSON.stringify(enabled.content)).toBe(false);
        expect(yield* a.projections.countThreads()).toBe(2);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("a failed local task record stops the launched child", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const a = yield* makeLaptop(yield* SqlitePersistence.layerMemory.pipe(Layer.build), offers);
      yield* seedParent(a);
      const child = yield* a.launch.launch({
        commandId: CommandId.make("launch-before-record-failure"),
        projectId: boxProject,
        title: "Unrecorded child",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        initialMessage: { text: "Work.", attachments: [] },
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: child.threadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" && stored.event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );
      yield* a.threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-before-record"),
        threadId: parentThreadId,
      });
      const error = yield* a.remote
        .record(
          { ...parentScope, thread: parentScope.thread! },
          {
            task: "Work.",
            parentRunId,
            parentNodeId: parentRootNode,
            modelSelection,
            remoteChild: {
              environmentId: laptop.environmentId,
              threadId: child.threadId,
              label: "app",
              runId: child.projection.runs[0]!.id,
            },
            clientRequestId: "failed-record",
          },
        )
        .pipe(Effect.flip);
      expect(error.code).toBe("orchestration_error");
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toEqual([]);
      const stopped = yield* a.orchestrator.getThreadProjection(child.threadId);
      expect(stopped.runs).toHaveLength(1);
      expect(stopped.runs[0]!.status).toBe("interrupted");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

const captureThreadReads = (
  nativeFetch: typeof globalThis.fetch,
  /** True drops the read; a message refuses it as an invalid call. */
  dropRead?: (input: OrchestratorMcpThreadReadInput) => boolean | string | undefined,
) => {
  const reads: Array<OrchestratorMcpThreadReadInput> = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : null;
    if (body?.startsWith("{")) {
      const rpc: {
        id?: number | string;
        method?: string;
        params?: { name?: string; arguments?: OrchestratorMcpThreadReadInput };
      } = JSON.parse(body);
      if (
        rpc.method === "tools/call" &&
        rpc.params?.name === "t3_thread_read" &&
        rpc.params.arguments !== undefined
      ) {
        reads.push(rpc.params.arguments);
        const dropped = dropRead?.(rpc.params.arguments);
        if (typeof dropped === "string") {
          const error = { code: -32602, message: dropped };
          return Promise.resolve(Response.json({ jsonrpc: "2.0", id: rpc.id, error }));
        }
        if (dropped) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }
      }
    }
    return nativeFetch(input, init);
  };
  return { reads, fetch };
};

it.effect("a task delegated to the box wakes the laptop's parent when it ends there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      expect(delegated).toMatchObject({
        status: "running",
        childThreadId: null,
        remoteChild: { environmentId: box.environmentId, label: "Box" },
      });
      // The box launched it in the project with the same repository.
      expect(yield* Ref.get(thread.launched)).toBe(delegated.remoteChild.threadId);
      // Its link opens the thread there, so the parent can mention it like any other.
      expect(delegated.link).toBe(
        `[Laptop parent](t3-thread://v2/${box.environmentId}/${delegated.remoteChild.threadId})`,
      );
      // ...naming the parent here, so the thread there links back to it.
      expect(yield* Ref.get(thread.delegatedFrom)).toEqual({
        environmentId: laptop.environmentId,
        threadId: parentThreadId,
        title: "Laptop parent",
      });
      // A retry with the same key launches nothing new and records nothing new.
      const retried = yield* delegateToBox(a);
      expect(retried.taskId).toBe(delegated.taskId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);

      // Its provider there has not started the turn yet.
      yield* Ref.set(thread.status, "starting");
      const starting = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(starting.structuredContent).toMatchObject({
        status: "starting",
        workState: "working",
      });
      yield* Ref.set(thread.status, "running");

      const historyReads: Array<string> = [];
      const historyTracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /\bSELECT\s+payload_json\s+FROM orchestration_v2_projection_(?:runs|context_transfers)\b/i.test(
                query,
              )
            ) {
              historyReads.push(query);
            }
          };
          return span;
        },
      });
      const running = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(historyTracer));
      expect(running.structuredContent).toMatchObject({
        taskId: delegated.taskId,
        childThreadId: null,
        remoteChild: delegated.remoteChild,
        status: "running",
        workState: "working",
        summary: null,
        hasPendingQuestion: false,
        pendingApproval: null,
      });
      // A running task there needs its local row, not the parent's run or transfer history.
      expect(historyReads).toEqual([]);

      yield* Ref.set(thread.reply, "All 412 tests pass on the box.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "All 412 tests pass on the box." });
      // The parent's live run claims the result, as for a child here.
      const parentRun = (yield* a.orchestrator.getThreadProjection(parentThreadId)).runs.find(
        (run) => run.id === parentRunId,
      );
      expect(parentRun?.delegatedCompletion?.delivery?.taskIds).toEqual([delegated.taskId]);
      // The wake is offered after the result commits, so the result can be seen first.
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      const messageReads: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            const query = span.attributes.get("db.query.text");
            if (
              typeof query === "string" &&
              /SELECT[\s\S]*FROM orchestration_v2_projection_messages/i.test(query)
            ) {
              messageReads.push(query);
            }
          };
          return span;
        },
      });
      const status = yield* a
        .call("task_status", { taskId: delegated.taskId })
        .pipe(Effect.withTracer(tracer));
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        summary: "All 412 tests pass on the box.",
        latestTerminalStatus: "completed",
        latestTerminalSummary: null,
      });
      // Delivery validation still reads messages; choosing the observer does not need another read.
      expect(messageReads).toHaveLength(2);
      expect(messageReads.filter((query) => !/\bmessage_id\s+IN\b/i.test(query))).toHaveLength(1);
      const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
        state: "acknowledged",
        observedByRunId: parentRunId,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["no active parent run"] as const)(
  "preserves remote observation guards with %s",
  (observer) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);

        yield* Ref.set(thread.reply, "Remote result remains available.");
        yield* Ref.set(thread.status, "completed");
        yield* Deferred.succeed(thread.finished, undefined);
        yield* taskResult(a, delegated.taskId);
        yield* SubscriptionRef.changes(offers).pipe(
          Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
          Stream.runHead,
        );

        const parent = yield* a.projections.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            subagentIds: [delegated.taskId],
          },
        );
        expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
        const parentRun = parent.runs.find((run) => run.id === parentRunId);
        if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
        const now = yield* DateTime.now;
        const otherInstanceId = ProviderInstanceId.make("codex-other");
        const observingRun: OrchestrationV2Run =
          observer === "no active parent run"
            ? { ...parentRun, status: "completed", completedAt: now }
            : {
                id: RunId.make("run:laptop-other-provider"),
                threadId: parentThreadId,
                ordinal: parentRun.ordinal + 1,
                providerInstanceId: otherInstanceId,
                modelSelection: { instanceId: otherInstanceId, model: "gpt-5.4" },
                providerThreadId: null,
                userMessageId: MessageId.make("message:laptop-other-provider"),
                rootNodeId: null,
                activeAttemptId: null,
                status: "preparing",
                requestedAt: now,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              };
        yield* a.sink.write({
          commandId: CommandId.make("command:change-remote-result-observer"),
          events: [
            {
              id: EventId.make("event:change-remote-result-observer"),
              type: "run.updated",
              threadId: parentThreadId,
              runId: observingRun.id,
              providerInstanceId: observingRun.providerInstanceId,
              occurredAt: now,
              payload: observingRun,
            },
          ],
        });

        const status = yield* a.call("task_status", { taskId: delegated.taskId });
        if (observer === "no active parent run") {
          expect(status.isError).toBe(true);
          expect(status.content).toEqual([
            {
              type: "text",
              text: JSON.stringify({
                _tag: "OrchestratorMcpFailure",
                code: "parent_not_active",
                message: "The calling provider no longer owns an active thread run.",
              }),
            },
          ]);
          const unacknowledged = yield* a.projections.getThreadRecords(
            parentThreadId,
            ["subagents"],
            { subagentIds: [delegated.taskId] },
          );
          expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
          expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
          return;
        }
        expect(status.isError, JSON.stringify(status.content)).not.toBe(true);
        expect(status.structuredContent).toMatchObject({
          status: "completed",
          summary: "Remote result remains available.",
        });
        const acknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
          subagentIds: [delegated.taskId],
        });
        expect(acknowledged.subagents[0]?.completionDelivery).toEqual({
          state: "acknowledged",
          observedByRunId: parentRunId,
        });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task named only by environment inherits the parent's model, within the link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      // The parent runs with full access; the link allows less.
      yield* linkTo(a.links, b, "auto-accept-edits");
      // An explicit Standard must survive, or a Daybreak default there would replace it.
      const parentModelSelection = {
        ...modelSelection,
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "cyberAccessProgram", value: "standard" },
        ],
      };
      yield* seedParent(a, parentModelSelection);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      // The parent's model and options, and the link's modes rather than the parent's. The caller
      // named no instance, so the box's pool may place it.
      const launchedWith = yield* Ref.get(thread.launchedWith);
      expect(launchedWith).toEqual({
        modelSelection: parentModelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
      });
      expect(launchedWith?.namedInstance).toBeUndefined();

      // Asking for more than the link allows is still refused there.
      const broader = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        runtimeMode: "full-access",
        clientRequestId: "broader",
      });
      expect(broader.isError).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a pooled task starts on the box's pick, and one an older box ignored is stopped", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread, true);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const pooled = (clientRequestId: string, target: object = {}) =>
        a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId, pool: driver, model: "gpt-5.4", ...target },
          mode: "async",
          clientRequestId,
        });

      const conflict = yield* pooled("conflict", { driverKind: driver });
      expect(conflict.isError).toBe(true);
      expect(JSON.stringify(conflict.content)).toContain("omit providerInstanceId, driverKind");
      expect(yield* Ref.get(thread.launched)).toBeNull();

      const started = yield* pooled("pooled");
      expect(started.isError, JSON.stringify(started.content)).toBe(false);
      expect(started.structuredContent).toMatchObject({ resolvedInstanceId: "codex-alt" });
      const launchedWith = yield* Ref.get(thread.launchedWith);
      expect(launchedWith?.modelSelection).toEqual({ instanceId: "codex-alt", model: "gpt-5.4" });
      expect(launchedWith?.namedInstance).toBeUndefined();

      yield* Ref.set(thread.ranOn, { instanceId, model: "gpt-5.5" });
      const ignored = yield* pooled("ignored");
      expect(ignored.isError).toBe(true);
      expect(JSON.stringify(ignored.content)).toContain("does not support target.pool");
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { access: "auto-accept-edits", keepsMode: false },
  { access: "full-access", keepsMode: true },
] as const)(
  "a task inheriting over a $access link carries the parent's agent mode: $keepsMode",
  ({ access, keepsMode }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, access);
        const effort = { id: "reasoningEffort", value: "high" };
        const mode = { id: "_t3/session-mode", value: "yolo" };
        yield* seedParent(a, { ...modelSelection, options: [effort, mode] });

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: { environmentId: box.environmentId },
        });
        expect(result.isError, JSON.stringify(result.content)).toBe(false);
        expect((yield* Ref.get(thread.launchedWith))?.modelSelection.options).toEqual(
          keepsMode ? [effort, mode] : [effort],
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task naming another driver there runs on it with the options saved there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const saved = {
        instanceId: boxClaude.instanceId,
        model: "claude-sonnet-4-6",
        options: [{ id: "effort", value: "high" }],
      };
      yield* b.settings.updateSettings({ defaultModelSelection: saved });

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: {
          environmentId: box.environmentId,
          driverKind: "claudeAgent",
          model: "claude-sonnet-4-6",
        },
      });
      expect(result.isError).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.modelSelection).toEqual(saved);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  { available: true, label: "available", code: "invalid_request" },
  { available: false, label: "registered", code: "provider_unavailable" },
] as const)(
  "suggests providerInstanceId when a remote driverKind matches a $label provider instance",
  ({ available, label, code }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread, false, { providerAvailable: available });
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const result = yield* a.call("delegate_task", {
          task: "Run the suite on the box.",
          target: {
            environmentId: box.environmentId,
            driverKind: boxClaude.instanceId,
            model: "claude-sonnet-4-6",
          },
        });
        expect(result.isError).toBe(true);
        const failure = JSON.parse((result.content[0] as { readonly text: string }).text) as {
          readonly code: string;
          readonly message: string;
        };
        expect(failure.code).toBe(code);
        expect(failure.message).toContain(`${label} provider instance`);
        expect(failure.message).toContain("driver claudeAgent");
        expect(failure.message).toContain('target.providerInstanceId: "claude-box"');
        expect(failure.message).toContain("target.driverKind");
        expect(yield* Ref.get(thread.launched)).toBeNull();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows an open task again after the laptop restarts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // The laptop before the restart delegates, then goes away.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          return yield* delegateToBox(before);
        }),
      );
      // The task finishes on the box while the laptop is down.
      yield* Ref.set(thread.reply, "Finished while you were away.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);

      const after = yield* makeLaptop(database, offers);
      // The link lives in the laptop's own store, so it needs linking again here.
      yield* linkTo(after.links, b, "full-access");
      yield* after.remote.start();
      const task = yield* taskResult(after, delegated.taskId);
      expect(task).toMatchObject({ status: "completed", result: "Finished while you were away." });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("fails the task when the box revokes the link, and cancel interrupts it there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const cancelled = yield* delegateToBox(a);
      const cancel = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        reason: "Not needed",
      });
      expect(cancel.structuredContent).toEqual({
        taskId: cancelled.taskId,
        status: "cancel_requested",
      });
      // Cancelling stops the thread there as Stop does: its queue and its own tasks too.
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      expect(yield* taskResult(a, cancelled.taskId)).toMatchObject({ status: "cancelled" });

      // Cancelling again, once the result is in, still stops what came after it there.
      const again = yield* a.call("task_cancel", {
        taskId: cancelled.taskId,
        clientRequestId: "cancel-again",
      });
      expect(again.structuredContent).toEqual({ taskId: cancelled.taskId, status: "cancelled" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);
      // ...and a retry of that cancel stops nothing new.
      yield* a.call("task_cancel", { taskId: cancelled.taskId, clientRequestId: "cancel-again" });
      expect(yield* Ref.get(thread.interrupted)).toBe(2);

      // A second task, then the box revokes the link before it ends.
      const revoked = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: {
            environmentId: box.environmentId,
            providerInstanceId: instanceId,
            model: "gpt-5.4",
          },
          clientRequestId: "second",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      yield* Deferred.succeed(thread.finished, undefined);
      const failed = yield* taskResult(a, revoked.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toBe(
        "The linked environment no longer accepts this link. It may have been revoked there; link it again.",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task's result is its own run's whole last reply, not a later run's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Review the diff.",
        role: "review",
        target: { environmentId: box.environmentId },
        clientRequestId: "review-on-box",
      });
      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      const { taskId } = result.structuredContent as { taskId: NodeId };
      // The role reaches the thread there, as it does a child here.
      expect(yield* Ref.get(thread.message)).toBe(
        "Act as the review sub-agent for this task.\n\nReview the diff.",
      );

      // A reply longer than one read, then a later run's reply on the same thread.
      const long = "x".repeat(45_000);
      yield* Ref.set(thread.reply, long);
      yield* Ref.set(thread.laterReply, "Someone else asked a follow-up.");
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const task = yield* taskResult(a, taskId);
      expect(task?.status).toBe("completed");
      expect(task?.result).toBe(
        `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${long}`,
      );
      const status = yield* a.call("task_status", { taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: "gpt-5.4-mini",
      });
      // Every wait was for the run the launch started.
      const waits = yield* Ref.get(thread.waitedFor);
      expect(waits.length).toBeGreaterThan(0);
      expect(waits.every((runId) => runId === boxRunId)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task whose thread there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The task's run there ends after delegating a review of its own.
      yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review; I will answer when it reports.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, delegated.taskId).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The review reports and wakes the thread there, whose next run answers.
      yield* Ref.set(thread.laterReply, "The review found two issues; both are fixed.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found two issues; both are fixed.",
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "completed",
        executedModel: null,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the same key from another provider session is another task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const first = yield* delegateToBox(a);
      const later = yield* a.call(
        "delegate_task",
        {
          task: "Run the full suite on the box.",
          target: { environmentId: box.environmentId },
          clientRequestId: "suite-on-box",
        },
        { ...parentScope, requestNamespace: "provider-session:laptop-parent-2" },
      );
      expect(later.isError, JSON.stringify(later.content)).toBe(false);
      const second = later.structuredContent as {
        taskId: NodeId;
        remoteChild: { threadId: ThreadId };
      };
      expect(second.taskId).not.toBe(first.taskId);
      expect(second.remoteChild.threadId).not.toBe(first.remoteChild.threadId);
      expect((yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "reports the failed remote run's error and distinguishes a still-running turn (%s)",
  (orphanedTurn) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const error = orphanedTurn
            ? "The provider event stream closed unexpectedly."
            : "Provider failed: authentication expired on the destination.";
          yield* Ref.set(thread.error, error);
          yield* Ref.set(thread.status, "failed");
          yield* Ref.set(thread.orphanedTurn, orphanedTurn);
          yield* Deferred.succeed(thread.finished, undefined);
          const task = (yield* taskResult(a, delegated.taskId))!;
          expect(task).toMatchObject({
            status: "failed",
            result: error,
          });
          const status = yield* a.call("task_status", { taskId: delegated.taskId });
          expect(status.structuredContent).toMatchObject({
            status: "failed",
            summary: error,
            latestTerminalStatus: "failed",
            latestTerminalSummary: null,
          });
          if (orphanedTurn) {
            const next = delegatedTaskRecoveryWarning(task);
            expect(status.structuredContent).toHaveProperty("next", next);
            const readsBefore = reads.length;
            const cancelled = yield* a.call("task_cancel", { taskId: delegated.taskId });
            expect(cancelled.isError).toBe(false);
            // One bounded read of the recent runs, never a walk through the thread's history.
            expect(reads.slice(readsBefore)).toEqual([
              {
                threadId: delegated.remoteChild.threadId,
                view: "activity",
                limit: 1,
                runLimit: 50,
                maxCharsPerItem: 1,
              },
            ]);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
            expect(
              (yield* a.call("task_status", { taskId: delegated.taskId })).structuredContent,
            ).toHaveProperty("next", next);
            yield* Ref.set(thread.orphanedTurn, false);
            yield* a.call("task_cancel", { taskId: delegated.taskId });
            const stopped = yield* a.call("task_status", { taskId: delegated.taskId });
            expect(stopped.structuredContent).not.toHaveProperty("next");
          } else {
            expect(status.structuredContent).not.toHaveProperty("next");
          }
          const offered = yield* SubscriptionRef.changes(offers).pipe(
            Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
            Stream.runHead,
          );
          expect(Option.isSome(offered)).toBe(true);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const taskHere = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, taskId: NodeId) =>
  laptopEnv.orchestrator
    .getThreadProjection(parentThreadId)
    .pipe(Effect.map(({ subagents }) => subagents.find((task) => task.id === taskId)));

it.effect("cancel keeps the warning until the run that gave the result settles there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The launch's run ends cleanly; the later run its own task woke gives the result while
      // it is still running there.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.reply, "Started a review.");
      yield* Ref.set(thread.status, "completed");
      yield* Ref.set(thread.sent, ["The review reported."]);
      yield* Ref.set(thread.laterReply, "The review found nothing.");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* Deferred.await(thread.nestedWaiting);
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
        mayStillBeRunning: true,
        remoteChild: { runId: boxRunId, resultRunId: boxLaterRunId },
      });

      yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
      const kept = yield* taskHere(a, delegated.taskId);
      expect(kept?.mayStillBeRunning).toBe(true);
      expect(kept?.remoteChild?.stoppedThere).toBeUndefined();

      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* a.call("task_cancel", { taskId: delegated.taskId });
      const cleared = yield* taskHere(a, delegated.taskId);
      expect(cleared?.mayStillBeRunning).toBeUndefined();
      expect(cleared?.remoteChild?.stoppedThere).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel keeps the warning of a run whose provider stream closed with no turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.error, "The provider event stream closed unexpectedly.");
      yield* Ref.set(thread.status, "failed");
      yield* Ref.set(thread.streamClosed, true);
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        mayStillBeRunning: true,
      });

      yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
      expect((yield* taskHere(a, delegated.taskId))?.mayStillBeRunning).toBe(true);

      yield* Ref.set(thread.streamClosed, false);
      yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect((yield* taskHere(a, delegated.taskId))?.mayStillBeRunning).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancel clears a dropped stream's warning once the turn its failure names ends there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.error, "The provider event stream closed unexpectedly.");
        yield* Ref.set(thread.status, "failed");
        yield* Ref.set(thread.streamClosed, true);
        yield* Ref.set(thread.droppedTurn, "running");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          mayStillBeRunning: true,
        });

        yield* a.call("task_cancel", { taskId: delegated.taskId });
        expect((yield* taskHere(a, delegated.taskId))?.mayStillBeRunning).toBe(true);

        yield* Ref.set(thread.droppedTurn, "interrupted");
        yield* a.call("task_cancel", { taskId: delegated.taskId });
        expect((yield* taskHere(a, delegated.taskId))?.mayStillBeRunning).toBeUndefined();
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a cancel whose stop raced a warned result leaves the warning standing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);

      // The cancel's stop is held there while the follower records a warned result.
      yield* Ref.set(thread.holdFirstStop, true);
      const cancel = yield* a
        .call("task_cancel", { taskId: delegated.taskId })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(thread.stopStarted);
      yield* Ref.set(thread.error, "The provider event stream closed unexpectedly.");
      yield* Ref.set(thread.status, "failed");
      yield* Ref.set(thread.orphanedTurn, true);
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        mayStillBeRunning: true,
      });
      yield* Deferred.succeed(thread.releaseStop, undefined);
      expect((yield* Fiber.join(cancel)).isError).toBe(false);

      const kept = yield* taskHere(a, delegated.taskId);
      expect(kept).toMatchObject({ status: "failed", mayStillBeRunning: true });
      expect(kept?.remoteChild?.stoppedThere).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([false, true])(
  "ignores later-run errors and reads the failed run's full error (ownError=%s)",
  (ownError) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.reply, null);
        const error = `Provider failed: ${"detail ".repeat(10_000)}end of error.`;
        if (ownError) yield* Ref.set(thread.error, error);
        yield* Ref.set(thread.laterReply, "A later user run answered.");
        yield* Ref.set(thread.laterError, "Another run's provider error.");
        yield* Ref.set(thread.status, "failed");
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          result: ownError ? error : "(The delegated thread ended without a reply.)",
        });
        expect(yield* Ref.get(thread.waitedFor)).toEqual([boxRunId]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["tail-error", "middle-error", "reply-fallback", "cancel-refill"] as const)(
  "reads a failed task through full activity pages (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const thread = yield* makeBoxThread;
          const b = yield* serveBox(thread);
          const offers = yield* SubscriptionRef.make<
            ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
          >([]);
          const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
          const a = yield* makeLaptop(database, offers);
          yield* linkTo(a.links, b, "full-access");
          yield* seedParent(a);
          const delegated = yield* delegateToBox(a);
          const result = `Provider details: ${"detail ".repeat(8_000)}end.`;
          const middle = scenario !== "tail-error";
          const ownType = scenario === "reply-fallback" ? "assistant_message" : "error";
          const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
            Array.from({ length: count }, (_, index) => ({
              id: TurnItemId.make(`${prefix}:${index}`),
              runId,
              text: "discarded history ".repeat(120),
              type: "assistant_message",
            }));
          const timeline: Array<TimelineEntry> = [
            ...history(middle ? 150 : 300, boxRunId, "before"),
            { id: TurnItemId.make("selected"), runId: boxRunId, text: result, type: ownType },
            ...(middle ? history(200, boxLaterRunId, "later") : []),
            {
              id: TurnItemId.make("other-error"),
              runId: boxLaterRunId,
              text: "Wrong run",
              type: "error",
            },
          ];
          yield* Ref.set(thread.timeline, timeline);
          yield* Ref.set(thread.pageSize, 100);
          yield* Ref.set(thread.status, "failed");
          if (scenario === "cancel-refill") yield* Ref.set(thread.holdRefill, true);
          yield* Deferred.succeed(thread.finished, undefined);
          if (scenario === "cancel-refill") {
            yield* Deferred.await(thread.readStarted);
            yield* a.threads.stopDelegatedTasks({
              threadId: parentThreadId,
              commandId: CommandId.make("command:stop:mid-refill"),
            });
            yield* Deferred.succeed(thread.releaseRead, undefined);
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
            yield* Deferred.await(thread.interruptedOnce);
            expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
          } else {
            expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
              status: "failed",
              result,
            });
          }
          const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
          expect(pages[0]).toMatchObject({ view: "activity", maxCharsPerItem: 20_000 });
          // Only the newest page carries whole texts; a result further back is read on its own.
          for (const read of pages.slice(1)) expect(read.maxCharsPerItem).toBe(1);
          const cursors = pages.map((read) => read.beforePosition ?? -1);
          expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
          expect(cursors).toEqual([...new Set(cursors)].sort((left, right) => right - left));
          if (scenario === "tail-error") expect(pages).toHaveLength(1);
          const refills = reads.filter((read) => read.itemId !== undefined);
          expect(refills[0]).toMatchObject({ itemId: "selected", textOffset: middle ? 1 : 20_000 });
          if (scenario !== "cancel-refill") expect(refills).toHaveLength(middle ? 3 : 2);
        }),
      ).pipe(
        Effect.provide(NodeHttpServer.layerTest),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    }),
);

const refusals = {
  "older-peer":
    "Invalid parameters for tool 't3_thread_read': Unknown argument \"beforePosition\". Accepted arguments: threadId, afterPosition.",
  "oldest-peer":
    "Invalid parameters for tool 't3_thread_read': Expected no excess property\n  at [\"beforePosition\"]",
};

it.effect.each([
  "terminal",
  "long",
  "later-run",
  "late-item",
  "growing",
  "shrinking",
  "cancel",
  "no-run",
  "interrupted",
  "older-peer",
  "oldest-peer",
] as const)("reads a task's reply from the newest page back (%s)", (scenario) =>
  Effect.gen(function* () {
    const refusal =
      scenario === "older-peer" || scenario === "oldest-peer" ? refusals[scenario] : undefined;
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch, (input) =>
      input.beforePosition === undefined ? undefined : refusal,
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);
        const result =
          scenario === "long"
            ? `Complete ${"detail ".repeat(12_000)}end.`
            : "Authoritative result.";
        const history = (count: number, runId: RunId, prefix: string): Array<TimelineEntry> =>
          Array.from({ length: count }, (_, index) => ({
            id: TurnItemId.make(`${prefix}:${index}`),
            runId,
            text: "History",
            type: "assistant_message",
          }));
        const last = ["terminal", "long", "no-run", "interrupted"].includes(scenario);
        const timeline: Array<TimelineEntry> = [
          ...history(150, boxRunId, "before"),
          {
            id: TurnItemId.make("selected"),
            runId: scenario === "no-run" ? boxLaterRunId : boxRunId,
            text: result,
            type: "assistant_message",
          },
          // One full page, so the reply is the first item of the next.
          ...(last ? [] : history(scenario === "late-item" ? 10 : 200, boxLaterRunId, "later")),
        ];
        yield* Ref.set(thread.timeline, timeline);
        yield* Ref.set(thread.pageSize, scenario === "late-item" ? 10 : 100);
        const changed =
          scenario === "growing"
            ? [...timeline, ...history(101, boxLaterRunId, "growth")]
            : scenario === "shrinking"
              ? timeline.slice(0, 151)
              : scenario === "late-item"
                ? [...history(1, boxRunId, "late"), ...timeline]
                : undefined;
        if (changed !== undefined) {
          yield* Ref.set(thread.beforeNextPage, Ref.set(thread.timeline, changed));
        }
        if (scenario === "cancel") {
          yield* Ref.set(
            thread.beforeNextPage,
            Effect.gen(function* () {
              yield* Deferred.succeed(thread.readStarted, undefined);
              yield* Deferred.await(thread.releaseRead);
            }),
          );
        }
        if (scenario === "no-run") yield* Ref.set(thread.runless, true);
        const delegated = yield* delegateToBox(a);
        const status = scenario === "interrupted" ? scenario : "completed";
        const modelNote = scenario === "terminal" || scenario === "long";
        if (modelNote) yield* Ref.set(thread.executedModel, "gpt-5.4-mini");
        yield* Ref.set(thread.status, status);
        yield* Deferred.succeed(thread.finished, undefined);
        if (scenario === "cancel") {
          yield* Deferred.await(thread.readStarted);
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make("command:stop:next-page"),
          });
          yield* Deferred.succeed(thread.releaseRead, undefined);
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });
          yield* Deferred.await(thread.interruptedOnce);
          expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        } else {
          expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
            status,
            result: modelNote
              ? `Requested model gpt-5.4; the provider reported running gpt-5.4-mini.\n\n${result}`
              : result,
          });
        }
        const pages = reads.filter((read) => read.itemId === undefined && read.limit === 100);
        const cursors = pages.map((read) => read.beforePosition);
        expect(cursors[0]).toBe(Number.MAX_SAFE_INTEGER);
        if (last) expect(pages).toHaveLength(1);
        if (refusal !== undefined) {
          // Asked once, then scanned from the start with the cursor every peer accepts.
          expect(cursors.slice(1).every((cursor) => cursor === undefined)).toBe(true);
          expect(pages.at(1)?.afterPosition).toBe(0);
        }
        // Positions that moved between two pages start the read over.
        const restarts = cursors.filter((cursor) => cursor === Number.MAX_SAFE_INTEGER).length;
        expect(restarts).toBe(scenario === "late-item" || scenario === "shrinking" ? 2 : 1);
        const refills = reads.filter((read) => read.itemId !== undefined);
        if (scenario === "long")
          expect(refills.map((read) => read.textOffset)).toEqual([20_000, 40_000, 60_000, 80_000]);
      }),
    ).pipe(
      Effect.provide(NodeHttpServer.layerTest),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
  }),
);

it.effect("fails the task when its thread there is gone, or the link here is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* Ref.set(thread.gone, true);
      const gone = yield* delegateToBox(a);
      const failed = yield* taskResult(a, gone.taskId);
      expect(failed?.status).toBe("failed");
      expect(failed?.result).toContain("was not found");

      // The link is forgotten here while the task runs there.
      yield* Ref.set(thread.gone, false);
      const forgotten = yield* a
        .call("delegate_task", {
          task: "Another one.",
          target: { environmentId: box.environmentId },
          clientRequestId: "forgotten",
        })
        .pipe(Effect.map((result) => result.structuredContent as { taskId: NodeId }));
      yield* a.links.unlink(box.environmentId);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      const unlinked = yield* taskResult(a, forgotten.taskId);
      expect(unlinked?.status).toBe("failed");
      expect(unlinked?.result).toContain("not linked to");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancel ends the task here even when the link is gone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      yield* a.links.unlink(box.environmentId);
      const cancel = yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(cancel.structuredContent).toEqual({
        taskId: delegated.taskId,
        status: "cancel_requested",
      });
      const task = yield* taskResult(a, delegated.taskId);
      expect(task?.status).toBe("cancelled");
      expect(task?.result).toContain("could not be stopped in Box");
      expect(yield* Ref.get(thread.interrupted)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stopping the parent stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      const delegated = yield* delegateToBox(a);
      // What the delegated-tasks.stop effect runs once the parent's Stop commits.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent"),
        reason: "User stopped",
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "interrupted",
        result: "Stopped with its parent: User stopped",
      });
      // The follower sees it ended here and stops it there.
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the parent's Stop queues stopping a task that runs only there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);

      yield* delegateToBox(a);
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:thread-stop:remote-only"),
        threadId: parentThreadId,
        reason: "User stopped",
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      const outbox = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${parentThreadId}
      `;
      expect(outbox.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A follower retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

it.effect("a follower that keeps hitting defects fails the task and wakes the parent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const attempts = yield* Ref.make(0);
      // The defect carries internal detail that the task's result must not.
      const beforeFollow = Ref.update(attempts, (count) => count + 1).pipe(
        Effect.andThen(Effect.die(new Error("A follow attempt hit a bug: defect-detail-4f1c9e"))),
      );
      const a = yield* makeLaptop(database, offers, undefined, beforeFollow).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      yield* Queue.take(retries.failed).pipe(
        Effect.andThen(Queue.offer(retries.retry, undefined)),
        Effect.forever,
        Effect.forkScoped,
      );

      const delegated = yield* delegateToBox(a);
      const task = yield* taskResult(a, delegated.taskId);
      expect(yield* Ref.get(attempts)).toBe(3);
      expect(task?.status).toBe("failed");
      expect(task?.result).toContain(delegated.remoteChild.threadId);
      expect(task?.mayStillBeRunning).toBe(true);
      expect(task?.remoteChild?.stoppedThere).toBeUndefined();
      expect(task?.result).not.toContain("defect-detail-4f1c9e");
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);

      // No run gave its result, so the launch's run ending there does not clear the warning.
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* a.call("task_cancel", { taskId: delegated.taskId });
      expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
      expect((yield* taskHere(a, delegated.taskId))?.mayStillBeRunning).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** Waits until the task here records that the `stopCount`th Stop after its result reached there. */
const stoppedThere = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  taskId: NodeId,
  // `null` for a cancel's stop, which carries no count.
  stopCount: number | null = 1,
) =>
  laptopEnv.orchestrator
    .streamStoredEventsFrom({
      threadId: parentThreadId,
      afterSequence: 0,
      eventType: "subagent.updated",
    })
    .pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "subagent.updated" &&
          stored.event.payload.id === taskId &&
          stored.event.payload.remoteChild?.stoppedThere === true &&
          stored.event.payload.remoteChild.stopCount === (stopCount ?? undefined),
      ),
      Stream.runHead,
      Effect.map((stored) =>
        Option.isSome(stored) && stored.value.event.type === "subagent.updated"
          ? stored.value.event.payload
          : undefined,
      ),
    );

it.effect("stopping the parent stops follow-up work on a task there that has its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "completed",
        result: "All green.",
      });

      // The parent sends the thread there a follow-up, which starts a run there as a new task.
      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUpId = (sent.structuredContent as { taskId: NodeId }).taskId;
      expect(yield* Ref.get(thread.sent)).toEqual(["Now run the slow suite too."]);
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-after-result"),
      });
      // The thread there is stopped as Stop does, for each task, and the first keeps its result.
      const task = yield* stoppedThere(a, delegated.taskId);
      expect(yield* stoppedThere(a, followUpId, null)).toMatchObject({ status: "interrupted" });
      expect((yield* Ref.get(thread.stops)).toSorted()).toEqual([
        "delegated-tasks",
        "delegated-tasks",
        "thread.stop",
        "thread.stop",
      ]);
      expect(task).toMatchObject({ status: "completed", result: "All green." });
      expect(yield* a.projections.getOpenRemoteDelegatedTasks).toEqual([]);

      // A second Stop owes a second stop there, not a replay of the first.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-again"),
      });
      expect(yield* stoppedThere(a, delegated.taskId, 2)).toMatchObject({ status: "completed" });
      expect(yield* stoppedThere(a, followUpId, 1)).toMatchObject({ status: "interrupted" });
      expect(yield* Ref.get(thread.interrupted)).toBe(4);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each(["refused", "accepted"] as const)(
  "a parent Stop %s there keeps the warning until the warned run settles",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        // Holds the next follow attempt until released, then marks the one after it, which
        // starts only once the held attempt has decided.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const nextAfterHeld = yield* Deferred.make<void>();
        const holding = yield* Ref.make<"off" | "armed" | "held">("off");
        const beforeFollow = Effect.gen(function* () {
          const state = yield* Ref.getAndUpdate(holding, (state) =>
            state === "armed" ? "held" : state,
          );
          if (state === "held") return yield* Deferred.succeed(nextAfterHeld, undefined);
          if (state !== "armed") return;
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(release);
        });
        const a = yield* makeLaptop(database, offers, undefined, beforeFollow);
        yield* a.remote.start();
        // Refused: the thread there runs above what the link lets this side touch.
        yield* linkTo(a.links, b, outcome === "refused" ? "auto-accept-edits" : "full-access");
        yield* seedParent(a);
        const delegated = yield* delegateToBox(a);
        yield* Ref.set(thread.error, "The provider event stream closed unexpectedly.");
        yield* Ref.set(thread.status, "failed");
        yield* Ref.set(thread.orphanedTurn, true);
        yield* Deferred.succeed(thread.finished, undefined);
        expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
          status: "failed",
          mayStillBeRunning: true,
          remoteChild: { resultRunId: boxRunId },
        });

        yield* Ref.set(holding, "armed");
        for (const stop of ["first", "second"]) {
          yield* a.threads.stopDelegatedTasks({
            threadId: parentThreadId,
            commandId: CommandId.make(`command:stop:refused-${stop}`),
          });
        }
        yield* Deferred.await(entered);
        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(nextAfterHeld);
        if (outcome === "refused") expect(yield* Ref.get(thread.stops)).toEqual([]);
        else expect(yield* Ref.get(thread.stops)).toContain("thread.stop");
        const kept = yield* taskHere(a, delegated.taskId);
        expect(kept?.mayStillBeRunning).toBe(true);
        expect(kept?.remoteChild?.stoppedThere).toBe(false);

        // Once that run has settled there, the stop leaves nothing to warn about.
        yield* Ref.set(thread.orphanedTurn, false);
        yield* a.threads.stopDelegatedTasks({
          threadId: parentThreadId,
          commandId: CommandId.make("command:stop:refused-settled"),
        });
        const settled = yield* stoppedThere(a, delegated.taskId, 3);
        expect(settled?.mayStillBeRunning).toBeUndefined();
        if (outcome === "refused") expect(yield* Ref.get(thread.stops)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up sent after the parent's own run ended is still a task", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* a.remote.start();
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "All green.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      // The parent's turn ends, while a background agent of its own still holds its credential.
      const now = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = projection.runs.find((candidate) => candidate.id === parentRunId)!;
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-ended"),
        events: [
          {
            id: EventId.make("event:seed-background-agent:laptop-parent"),
            type: "provider-thread.updated",
            threadId: parentThreadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...projection.providerThreads[0]!,
              pendingBackgroundTasks: [{ taskId: "native-agent", kind: "subagent" }],
              updatedAt: now,
            },
          },
          {
            id: EventId.make("event:seed-run-ended:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: parentRunId,
            nodeId: parentRootNode,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: { ...run, status: "completed", completedAt: now },
          },
        ],
      });

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      const followUp = sent.structuredContent as { taskId?: NodeId };
      expect(followUp.taskId, JSON.stringify(followUp)).toBeDefined();
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === followUp.taskId)).toMatchObject({
        runId: parentRunId,
        status: "running",
      });

      // Its run there ends with its own reply, and the parent wakes for it.
      const wakes = (
        seen: ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>,
      ) => seen.filter((offer) => offer.threadId === parentThreadId).length;
      const wokenBefore = wakes(yield* SubscriptionRef.get(offers));
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, followUp.taskId!)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => wakes(seen) > wokenBefore),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up is still a task when an old run of its parent cannot be read", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, database, a } = yield* setupDelegation({ startRemote: true });
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);

      const now = yield* DateTime.now;
      const { runs } = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const run = runs.find((candidate) => candidate.id === parentRunId)!;
      const oldRunId = RunId.make("run:laptop-parent:old");
      yield* a.sink.write({
        commandId: CommandId.make("command:seed:laptop-parent-old-run"),
        events: [
          {
            id: EventId.make("event:seed-old-run:laptop-parent"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: oldRunId,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              ...run,
              id: oldRunId,
              ordinal: run.ordinal + 1,
              rootNodeId: null,
              status: "completed",
              completedAt: now,
            },
          },
        ],
      });
      const sql = Context.get(database, SqlClient.SqlClient);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
        WHERE run_id = ${oldRunId}`;

      const sent = yield* a.call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: delegated.remoteChild.threadId,
        message: "Now run the slow suite too.",
      });
      expect(sent.isError, JSON.stringify(sent.content)).toBe(false);
      expect(sent.structuredContent).toHaveProperty("taskId");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A finished task there, then one follow-up that starts its run and, unless told not to, one queued behind it. */
const followUpsBehindEachOther = Effect.fnUntraced(function* (
  queueBehind = true,
  realRuns = false,
) {
  const thread = yield* makeBoxThread;
  const b = yield* serveBox(thread);
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
  const a = yield* makeLaptop(database, offers);
  yield* a.remote.start();
  yield* linkTo(a.links, b, "full-access");
  yield* seedParent(a);
  const delegated = yield* delegateToBox(a);
  yield* Ref.set(thread.reply, "All green.");
  yield* Ref.set(thread.status, "completed");
  yield* Deferred.succeed(thread.finished, undefined);
  yield* taskResult(a, delegated.taskId);
  const remoteThreadId = delegated.remoteChild.threadId;
  if (realRuns) {
    yield* a.orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:create:box-follow-ups"),
      createdBy: "user",
      creationSource: "web",
      threadId: remoteThreadId,
      projectId: boxProject,
      title: "Suite on the box",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* Ref.set(thread.real, a.threads);
  }
  const send = (message: string, mode?: "queue") =>
    a
      .call("t3_thread_send", {
        environmentId: box.environmentId,
        threadId: remoteThreadId,
        message,
        ...(mode === undefined ? {} : { mode }),
      })
      .pipe(
        Effect.map((sent) => {
          expect(sent.isError, JSON.stringify(sent.structuredContent)).toBe(false);
          return (sent.structuredContent as { taskId: NodeId }).taskId;
        }),
      );
  const started = yield* send("Now run the slow suite too.");
  const queued = queueBehind ? yield* send("Then the e2e suite.", "queue") : undefined;
  return { thread, a, b, started, queued, remoteThreadId, send };
});

it.effect("a linked question wakes its parent once and an answer withdraws the queued wake", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
      const run = (yield* a.orchestrator.getThreadProjection(remoteThreadId)).runs[0]!;
      const now = yield* DateTime.now;
      const request = {
        id: RuntimeRequestId.make("request:node-version"),
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:box"),
        },
        createdAt: now,
        resolvedAt: null,
      } as const;
      const event = {
        id: EventId.make("event:question"),
        type: "runtime-request.updated",
        threadId: remoteThreadId,
        runId: run.id,
        occurredAt: now,
        payload: request,
      } as const;
      yield* a.sink.write({ events: [event] });
      const wakes = a.orchestrator.streamStoredEventsFrom({
        threadId: parentThreadId,
        afterSequence: 0,
        eventType: "message.updated",
      });
      const wake = yield* wakes.pipe(
        Stream.filterMap(({ event }) =>
          event.type === "message.updated" && event.payload.text.includes(request.id)
            ? Result.succeed(event.payload)
            : Result.failVoid,
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(wake.text).toContain(box.environmentId);
      expect(wake.text).toContain(remoteThreadId);
      expect(wake.notification?.sourceRunId).toBe(parentRunId);
      expect(wake.notification?.source).toMatchObject({
        kind: "delegated_task",
        taskIds: [started],
      });
      yield* a.sink.write({
        events: [
          {
            ...event,
            id: EventId.make("event:answered"),
            payload: { ...request, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "run.updated",
        })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.userMessageId === wake.id &&
              event.payload.status === "cancelled",
          ),
          Stream.runHead,
        );
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(parent.messages.filter((message) => message.text.includes(request.id))).toHaveLength(
        1,
      );
      expect(parent.subagents.find((task) => task.id === started)?.result).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling a queued remote task leaves the rest of the queue unheld after a failed read",
  () =>
    Effect.gen(function* () {
      let statusUnavailable = false;
      const { fetch } = captureThreadReads(
        yield* FetchHttpClient.Fetch,
        (input) => statusUnavailable && input.limit === 1 && input.runLimit === 50,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
          const localMessageId = MessageId.make("message:box-local");
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:send:box-local"),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            messageId: localMessageId,
            text: "Summarize the suite results afterward.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
          const targetRunId = parent.subagents.find((task) => task.id === queued)?.remoteChild
            ?.runId;
          expect(before.runs.find((run) => run.id === targetRunId)?.status).toBe("queued");
          const localRun = before.runs.find((run) => run.userMessageId === localMessageId);
          expect(localRun?.status).toBe("queued");
          expect(localRun?.queueHeld ?? false).toBe(false);
          statusUnavailable = true;
          const cancel = yield* a.call("task_cancel", { taskId: queued });
          expect(cancel.structuredContent).toEqual({ taskId: queued, status: "cancel_requested" });

          const after = yield* a.orchestrator.getThreadProjection(remoteThreadId);
          expect(after.runs.find((run) => run.id === localRun?.id)?.queueHeld ?? false).toBe(false);
        }),
      ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("cancels a queued remote follow-up beyond the recent runs page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued, remoteThreadId } = yield* followUpsBehindEachOther(true, true);
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const targetId = parent.subagents.find((task) => task.id === queued)?.remoteChild?.runId;
      for (let i = 0; i < 50; i++) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:newer:${i}`),
          messageId: MessageId.make(`message:newer:${i}`),
          createdBy: "user",
          creationSource: "web",
          threadId: remoteThreadId,
          text: "Newer work",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      const target = before.runs.find((run) => run.id === targetId)!;
      const active = before.runs.find((run) => run.status === "starting")!;
      expect(target.status).toBe("queued");
      expect(before.runs.filter((run) => run.ordinal > target.ordinal)).toHaveLength(50);
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued" });

      yield* a.call("task_cancel", { taskId: queued });

      const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
      expect({
        target: runs.find((run) => run.id === targetId)?.status,
        active: runs.find((run) => run.id === active.id)?.status,
        newerHeld: runs.filter((run) => run.ordinal > target.ordinal && run.queueHeld).length,
      }).toEqual({ target: "cancelled", active: "starting", newerHeld: 0 });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "cancelling an active remote follow-up beyond the recent runs page stops its thread",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { a, started, remoteThreadId } = yield* followUpsBehindEachOther(false, true);
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const activeId = parent.subagents.find((task) => task.id === started)?.remoteChild?.runId;
        for (let i = 0; i < 50; i++) {
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:newer:${i}`),
            messageId: MessageId.make(`message:newer:${i}`),
            createdBy: "user",
            creationSource: "web",
            threadId: remoteThreadId,
            text: "Newer work",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        const before = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        const active = before.runs.find((run) => run.id === activeId)!;
        expect(active.status).toBe("starting");
        expect(before.runs.filter((run) => run.ordinal > active.ordinal)).toHaveLength(50);

        yield* a.call("task_cancel", { taskId: started });

        const { runs } = yield* a.orchestrator.getThreadProjection(remoteThreadId);
        expect({
          active: runs.find((run) => run.id === activeId)?.status,
          newerHeld: runs.filter((run) => run.ordinal > active.ordinal && run.queueHeld).length,
        }).toEqual({ active: "interrupted", newerHeld: 50 });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there is pending here until its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, queued } = yield* followUpsBehindEachOther(true, true);
      const tasks = (yield* a.orchestrator.getThreadProjection(parentThreadId)).subagents;
      expect(tasks.find((task) => task.id === queued)?.status).toBe("pending");
      const status = yield* a.call("task_status", { taskId: queued });
      expect(status.structuredContent).toMatchObject({ status: "queued", workState: "working" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up queued there runs here once its run starts there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, queued } = yield* followUpsBehindEachOther();
      yield* Deferred.succeed(thread.queuedStarted, "started");
      const started = yield* a.orchestrator
        .streamStoredEventsFrom({
          threadId: parentThreadId,
          afterSequence: 0,
          eventType: "subagent.updated",
        })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === queued &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
        );
      expect(Option.isSome(started)).toBe(true);
      const projection = yield* a.orchestrator.getThreadProjection(parentThreadId);
      expect(projection.nodes.find((node) => node.id === queued)?.status).toBe("running");
      expect(
        projection.turnItems.find((item) => item.type === "subagent" && item.subagentId === queued)
          ?.status,
      ).toBe("running");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("remote follow-ups promoted into one turn read and deliver its answer once", () =>
  Effect.gen(function* () {
    const { reads, fetch } = captureThreadReads(yield* FetchHttpClient.Fetch);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const { thread, a, started, queued } = yield* followUpsBehindEachOther();
        reads.length = 0;
        yield* Ref.set(thread.pageSize, 100);
        // A different turn gave the same answer. It still gets its own delivery.
        yield* Ref.set(thread.laterReply, "All green.");
        yield* Deferred.succeed(thread.queuedStarted, "promoted");
        yield* Deferred.succeed(thread.laterFinished, undefined);
        const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
        for (const task of tasks) {
          expect(task).toMatchObject({ status: "completed", result: "All green." });
        }
        const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
        const deliveries = parent.runs.flatMap(
          (run) => run.delegatedCompletion?.delivery?.taskIds ?? [],
        );
        expect(deliveries.filter((id) => id === started || id === queued)).toHaveLength(1);
        expect(reads).toHaveLength(1);
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a failed shared-result wake transfer keeps mayStillBeRunning on its promoted sibling",
  () =>
    Effect.gen(function* () {
      const { thread, a, started, queued } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.pageSize, 100);
      // Both follow-ups are promoted into one failed run whose turn may still be running there.
      yield* Ref.set(thread.status, "failed");
      yield* Ref.set(thread.orphanedTurn, true);
      yield* Ref.set(thread.laterReply, "The provider failed while its turn kept running.");
      yield* Deferred.succeed(thread.queuedStarted, "promoted");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const tasks = yield* Effect.all([taskResult(a, started), taskResult(a, queued!)]);
      for (const task of tasks) {
        expect(task).toMatchObject({
          status: "failed",
          result: "The provider failed while its turn kept running.",
          mayStillBeRunning: true,
        });
      }
      const parent = yield* a.orchestrator.getThreadProjection(parentThreadId);
      const shared = parent.subagents.filter((task) => task.id === started || task.id === queued);
      expect(shared).toHaveLength(2);
      expect(shared.every((task) => task.mayStillBeRunning === true)).toBe(true);
      expect(shared.some((task) => task.completionDelivery?.sharedRemoteResult === true)).toBe(
        true,
      );
    }).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up ends here when its own run ends there, with another queued behind it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started } = yield* followUpsBehindEachOther();
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up whose run there waits on its own task ends with the answer after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, started, send } = yield* followUpsBehindEachOther(false);
      // The follow-up's run there ends after delegating a review of its own.
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "Started the review.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      const first = yield* Effect.raceFirst(
        Deferred.await(thread.nestedWaiting).pipe(Effect.as("waiting there" as const)),
        taskResult(a, started).pipe(Effect.as("completed here" as const)),
      );
      expect(first).toBe("waiting there");

      // The next send queues while the thread there is answering the review's result.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedReply, "The review found nothing.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The review found nothing.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a follow-up keeps its own answer when an older box names another's restarted run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, a, b, started, send } = yield* followUpsBehindEachOther(false);
      yield* Ref.set(b.descriptor, olderBox);
      yield* Ref.set(thread.nested, true);
      yield* Ref.set(thread.laterReply, "The slow suite passes too.");
      yield* Deferred.succeed(thread.laterFinished, undefined);
      yield* Deferred.await(thread.nestedWaiting);

      // The send queued behind it runs and restarts there, and the box names that as the answer.
      yield* send("Then the e2e suite.", "queue");
      yield* Ref.set(thread.nestedRunId, continuationOf(boxQueuedRunId));
      yield* Ref.set(thread.nestedReply, "The e2e suite passes.");
      yield* Deferred.succeed(thread.nestedSettled, undefined);
      expect(yield* taskResult(a, started)).toMatchObject({
        status: "completed",
        result: "The slow suite passes too.",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a parent stopped while the box is unreachable still stops its task there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, offers).pipe(
        Effect.provideService(RemoteDelegation.FollowRetrySchedule, retries.schedule),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedParent(a);
      // The box sleeps as soon as the task is there, so its follower's first attempt fails.
      yield* Ref.set(
        thread.afterLaunch,
        Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere")),
      );
      const delegated = yield* delegateToBox(a);
      yield* Queue.take(retries.failed);
      // The parent is stopped meanwhile.
      yield* a.threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("command:stop:laptop-parent-offline"),
      });
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({ status: "interrupted" });

      // Once the box is back, the follower's next attempt stops the task there.
      yield* Ref.set(b.descriptor, box);
      yield* Queue.offer(retries.retry, undefined);
      yield* Deferred.await(thread.interruptedOnce);
      expect(yield* Ref.get(thread.interrupted)).toBe(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a task cancelled while the box is unreachable is stopped there after a restart", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      // Its links outlive the restart, so the box knows it as the same link session.
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      // The laptop cancels while the box sleeps, then restarts before it wakes.
      const delegated = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeLaptop(database, offers, linking);
          yield* linkTo(before.links, b, "full-access");
          yield* seedParent(before);
          const task = yield* delegateToBox(before);
          yield* Ref.set(b.descriptor, descriptorOf("environment-elsewhere", "Elsewhere"));
          yield* before.call("task_cancel", { taskId: task.taskId });
          expect(yield* taskResult(before, task.taskId)).toMatchObject({ status: "cancelled" });
          return task;
        }),
      );
      expect(yield* Ref.get(thread.interrupted)).toBe(0);

      yield* Ref.set(b.descriptor, box);
      const after = yield* makeLaptop(database, offers, linking);
      yield* after.remote.start();
      yield* Deferred.await(thread.interruptedOnce);
      // Once the stop is recorded, nothing is owed there any more.
      yield* stoppedThere(after, delegated.taskId, null);
      expect(yield* after.projections.getOpenRemoteDelegatedTasks).toEqual([]);
      expect(yield* Ref.get(thread.stops)).toEqual(["thread.stop", "delegated-tasks"]);
      // The result here is still the cancel's.
      expect(yield* taskResult(after, delegated.taskId)).toMatchObject({ status: "cancelled" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const setupDelegation = (options?: {
  readonly access?: AuthMcpClientAccess;
  readonly parentModelSelection?: ModelSelection;
  readonly startRemote?: boolean;
  readonly box?: BoxOptions;
}) =>
  Effect.gen(function* () {
    const thread = yield* makeBoxThread;
    const b = yield* serveBox(thread, false, options?.box);
    const offers = yield* SubscriptionRef.make<
      ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
    >([]);
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const a = yield* makeLaptop(database, offers);
    if (options?.startRemote) yield* a.remote.start();
    yield* linkTo(a.links, b, options?.access ?? "full-access");
    yield* seedParent(a, options?.parentModelSelection);
    return { thread, b, offers, database, a };
  });

it.effect("preserves remote observation guards with no active parent run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);

      yield* Ref.set(thread.reply, "Remote result remains available.");
      yield* Ref.set(thread.status, "completed");
      yield* Deferred.succeed(thread.finished, undefined);
      yield* taskResult(a, delegated.taskId);
      yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );

      const parent = yield* a.projections.getThreadRecords(parentThreadId, ["runs", "subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(parent.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
      const parentRun = parent.runs.find((run) => run.id === parentRunId);
      if (parentRun === undefined) return yield* Effect.die("The parent run was not seeded.");
      const now = yield* DateTime.now;
      const completedParentRun: OrchestrationV2Run = {
        ...parentRun,
        status: "completed",
        completedAt: now,
      };
      yield* a.sink.write({
        commandId: CommandId.make("command:change-remote-result-observer"),
        events: [
          {
            id: EventId.make("event:change-remote-result-observer"),
            type: "run.updated",
            threadId: parentThreadId,
            runId: completedParentRun.id,
            providerInstanceId: completedParentRun.providerInstanceId,
            occurredAt: now,
            payload: completedParentRun,
          },
        ],
      });

      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.isError).toBe(true);
      expect(status.content).toEqual([
        {
          type: "text",
          text: JSON.stringify({
            _tag: "OrchestratorMcpFailure",
            code: "parent_not_active",
            message: "The calling provider no longer owns an active thread run.",
          }),
        },
      ]);
      const unacknowledged = yield* a.projections.getThreadRecords(parentThreadId, ["subagents"], {
        subagentIds: [delegated.taskId],
      });
      expect(unacknowledged.subagents[0]?.result).toBe("Remote result remains available.");
      expect(unacknowledged.subagents[0]?.completionDelivery?.state).not.toBe("acknowledged");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reports the failed remote run's error instead of its earlier reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { thread, offers, a } = yield* setupDelegation();
      const delegated = yield* delegateToBox(a);
      yield* Ref.set(thread.reply, "Working before the provider failed.");
      const error = "Provider failed: authentication expired on the destination.";
      yield* Ref.set(thread.error, error);
      yield* Ref.set(thread.status, "failed");
      yield* Deferred.succeed(thread.finished, undefined);
      expect(yield* taskResult(a, delegated.taskId)).toMatchObject({
        status: "failed",
        result: error,
      });
      const status = yield* a.call("task_status", { taskId: delegated.taskId });
      expect(status.structuredContent).toMatchObject({
        status: "failed",
        summary: error,
        latestTerminalStatus: "failed",
        latestTerminalSummary: null,
      });
      const offered = yield* SubscriptionRef.changes(offers).pipe(
        Stream.filter((seen) => seen.some((offer) => offer.threadId === parentThreadId)),
        Stream.runHead,
      );
      expect(Option.isSome(offered)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delegations stay in the peer project root unless worktree isolation is asked for", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-remote-delegation-repo-",
      });
      const runGit = (args: ReadonlyArray<string>) =>
        spawner
          .exitCode(ChildProcess.make("git", [...args], { cwd: repo }))
          .pipe(Effect.tap((code) => Effect.sync(() => expect(code).toBe(0))));
      yield* runGit(["init", "-b", "main"]);
      yield* runGit([
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ]);
      // The peer defaults new threads to worktrees, which a task without worktree isolation must not inherit.
      const { thread, a } = yield* setupDelegation({
        box: { defaultThreadEnvMode: "worktree", workspaceRoot: repo },
      });
      const target = {
        environmentId: box.environmentId,
        providerInstanceId: instanceId,
        model: "gpt-5.4",
      };

      const shared = yield* a.call("delegate_task", {
        task: "Inspect the repo in place.",
        target,
        isolation: "shared",
        clientRequestId: "shared",
      });
      expect(shared.isError, JSON.stringify(shared.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const omitted = yield* a.call("delegate_task", {
        task: "Inspect the repo with default isolation.",
        target,
        clientRequestId: "omitted",
      });
      expect(omitted.isError, JSON.stringify(omitted.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toEqual({ type: "root" });

      const worktree = yield* a.call("delegate_task", {
        task: "Edit in a separate worktree.",
        target,
        isolation: "worktree",
        clientRequestId: "worktree",
      });
      expect(worktree.isError, JSON.stringify(worktree.content)).toBe(false);
      expect((yield* Ref.get(thread.launchedWith))?.workspaceStrategy).toMatchObject({
        type: "worktree",
        startFromOrigin: true,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, NodeServices.layer))),
);

const dispatchGoal = "Rename name to displayName in the API and web client. Test both sides.";
const dispatchConstraints = "Stop before merging. Ask before running paid tests.";
const dispatchInput: OrchestratorMcpDispatchProjectsInput = {
  clientRequestId: "displayName",
  goal: dispatchGoal,
  constraints: dispatchConstraints,
  assignments: [
    {
      projectId: dispatchApiProject,
      kind: "write",
      brief: "Change the JSON response.",
      modelSelection: explicitWriterModel,
    },
    {
      projectId: dispatchWebProject,
      kind: "research",
      brief: "Inspect the rendering contract.",
    },
  ],
};

const managementThreadId = projectOrchestratorThreadId(laptop.environmentId);
const managementScope: McpInvocationContext.McpInvocationScope = {
  ...parentScope,
  thread: { ...parentScope.thread!, threadId: managementThreadId },
};

const makeManagementEnvironment = Effect.fn("test.makeManagementEnvironment")(function* (
  maxRuntimeMode?: RuntimeMode,
  unavailableShellForProject?: ProjectId,
) {
  const offers = yield* SubscriptionRef.make<
    ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
  >([]);
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "s2-fresh-home-" });
  return yield* makeLaptop(
    yield* SqlitePersistence.layerMemory.pipe(Layer.build),
    offers,
    maxRuntimeMode === undefined
      ? undefined
      : yield* layerLinkingEnvironment(
          laptop,
          undefined,
          undefined,
          ServerSettings.layerTest(
            {},
            { organization: "Example", lockedSettings: [], limits: { maxRuntimeMode } },
          ),
        ).pipe(Layer.build),
    Effect.void,
    `${home}/scratch`,
    ["approval-required", "auto-accept-edits", "full-access"],
    unavailableShellForProject,
  );
});

const managementEnvironment = makeManagementEnvironment();
const startManagement = Effect.fn("test.startManagement")(function* (
  runtimeMode: RuntimeMode,
  maxRuntimeMode?: RuntimeMode,
  unavailableShellForProject?: ProjectId,
) {
  const a = yield* makeManagementEnvironment(maxRuntimeMode, unavailableShellForProject);
  yield* a.settings.updateSettings({ projectOrchestrationEnabled: true });
  const { threadId } = yield* a.management.open();
  yield* a.threads.dispatch({
    type: "thread.runtime-mode.set",
    commandId: CommandId.make("command:manage:mode"),
    threadId,
    runtimeMode,
  });
  yield* a.threads.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("command:manage:display-name"),
    messageId: MessageId.make("message:manage:display-name"),
    createdBy: "user",
    creationSource: "web",
    threadId,
    text: dispatchGoal,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  });
  return a;
});

const management = startManagement("approval-required");

it.effect("the Orchestrator binds once and a retirement survives both open and dispatch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* management;
      const lead = { homeEnvironmentId: laptop.environmentId, leadId: SYSTEM_ORCHESTRATOR_LEAD_ID };
      const target = { environmentId: laptop.environmentId, ...(yield* a.management.open()) };
      expect(yield* a.supervision.ensureSystemOrchestratorBound(target)).toBe(true);
      expect((yield* a.supervision.snapshot()).bindings).toMatchObject([
        {
          lead,
          role: "pm",
          generation: 1,
          target: { threadId: managementThreadId },
        },
      ]);
      yield* a.supervision.dispatch({
        type: "lead.retire",
        commandId: CommandId.make("retire:system"),
        lead,
        expectedGeneration: 1,
      });
      yield* a.management.open();
      expect(yield* a.supervision.ensureSystemOrchestratorBound(target)).toBe(false);
      const result = yield* a.service.dispatchProjects(managementScope, dispatchInput);
      expect(result.assignments.every((entry) => entry.status === "delegated")).toBe(true);
      expect(yield* a.supervision.snapshot()).toMatchObject({
        bindings: [{ lead, state: "retired", generation: 1 }],
        edges: [],
      });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "dispatch reports to the system PM, preserves project leads and never adopts ordinary delegations",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement("full-access");
        const environmentId = laptop.environmentId;
        const system = { homeEnvironmentId: environmentId, leadId: SYSTEM_ORCHESTRATOR_LEAD_ID };
        const bind = Effect.fn("test.bind")(function* (
          key: string,
          projectId: ProjectId,
          role: "pm" | "lead",
          runtimeMode: RuntimeMode = "full-access",
          linkOrigin?: { sessionId: string; label: string; access: "auto" },
        ) {
          const threadId = ThreadId.make(key);
          const lead = { homeEnvironmentId: environmentId, leadId: LeadId.make(key) };
          yield* a.orchestrator.dispatch({
            type: "thread.create",
            threadId,
            projectId,
            modelSelection,
            title: key,
            commandId: CommandId.make(`create:${key}`),
            createdBy: "user",
            creationSource: "web",
            runtimeMode,
            ...(linkOrigin === undefined ? {} : { linkOrigin }),
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* a.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make(`bind:${key}`),
            lead,
            role,
            target: { threadId, projectId, environmentId },
            expectedGeneration: null,
            expectedThread: null,
          });
          return lead;
        });
        const pm = yield* bind("other-pm", dispatchApiProject, "pm");
        const api = yield* bind("api-lead", dispatchApiProject, "lead");
        yield* bind("narrow-lead", dispatchApiProject, "lead", "approval-required");
        const fenced = yield* bind("fenced-lead", dispatchApiProject, "lead", "full-access", {
          sessionId: "peer",
          label: "Peer",
          access: "auto",
        });
        const detached = yield* bind("detached-lead", dispatchApiProject, "lead");
        const child = { kind: "lead", lead: detached } as const;
        yield* a.supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("attach:detached"),
          child,
          expectedParent: null,
          expectedRevision: 0,
          parent: system,
        });
        yield* a.supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("detach:detached"),
          child,
          expectedParent: system,
          expectedRevision: 1,
          parent: null,
        });
        const web = yield* bind("web-lead", dispatchWebProject, "lead");
        yield* a.supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("other:team"),
          child: { kind: "lead", lead: api },
          expectedParent: null,
          expectedRevision: 0,
          parent: pm,
        });
        const { assignments } = yield* a.service.dispatchProjects(managementScope, dispatchInput);
        yield* a.service.dispatchProjects(managementScope, dispatchInput);
        const snapshot = yield* a.supervision.snapshot();
        expect(snapshot.edges).toHaveLength(4);
        expect(yield* a.supervision.getEdgeForSubject(child)).toMatchObject({
          parent: null,
          revision: 2,
        });
        expect(yield* a.supervision.getEdgeForSubject({ kind: "lead", lead: fenced })).toBeNull();
        for (const entry of assignments) {
          if (entry.status !== "delegated" || !entry.task.childThreadId)
            throw new Error("Missing assignment");
          expect(snapshot.edges).toContainEqual(
            expect.objectContaining({
              child: {
                kind: "worker",
                environmentId,
                threadId: entry.task.childThreadId,
                projectId: entry.projectId,
              },
              parent: system,
              ownership: "spawned",
              revision: 1,
            }),
          );
        }
        expect(snapshot.edges).toContainEqual(
          expect.objectContaining({
            child: { kind: "lead", lead: api },
            parent: pm,
            revision: 1,
          }),
        );
        expect(snapshot.edges).not.toContainEqual(
          expect.objectContaining({
            child: { kind: "lead", lead: web },
            parent: system,
            ownership: "adopted",
            revision: 1,
          }),
        );
        const workspace = { branch: "feature/lead", worktreePath: "/home/me/worktrees/lead" };
        yield* seedParent(a, modelSelection, workspace);
        const launcher = { homeEnvironmentId: environmentId, leadId: LeadId.make("launcher") };
        yield* a.supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("bind:launcher"),
          lead: launcher,
          role: "lead",
          target: {
            threadId: parentThreadId,
            projectId: ProjectId.make("project:laptop"),
            environmentId,
          },
          expectedGeneration: null,
          expectedThread: null,
        });
        const prepare = a.launch.prepareRun;
        using preparation = vi.spyOn(a.launch, "prepareRun").mockImplementation((input) =>
          Effect.gen(function* () {
            const { threadId, runId } = input;
            expect(yield* a.projections.getRun(threadId, runId)).toMatchObject({
              status: "preparing",
              workspacePreparation: { type: "existing_worktree", ...workspace },
            });
            expect(
              yield* a.supervision.getSupervisorForThread({ environmentId, threadId }),
            ).toMatchObject({ parentLead: launcher });
            yield* prepare(input);
          }).pipe(Effect.orDie),
        );
        const { threads } = yield* a.service.createThreads(parentScope, {
          threads: [{ title: "Standalone", prompt: "Check the project" }],
          clientRequestId: "standalone",
        });
        expect(preparation).toHaveBeenCalledOnce();
        const childId = threads[0]!.threadId;
        expect(Option.getOrThrow(yield* awaitPrepared(a, childId)).event.payload).toMatchObject({
          status: "starting",
        });
        expect(yield* a.threads.getThreadShell(childId)).toMatchObject(workspace);
        expect((yield* a.supervision.snapshot()).edges).toContainEqual(
          expect.objectContaining({
            child: expect.objectContaining({ threadId: threads[0]!.threadId }),
            parent: launcher,
            ownership: "spawned",
          }),
        );
        const task = yield* a.service.delegateTask(parentScope, {
          task: "Check the web project",
          target: { projectId: dispatchWebProject },
          mode: "async",
          interactionMode: "plan",
          clientRequestId: "ordinary",
        });
        expect(task.childThreadId).toBeTruthy();
        expect(
          yield* a.supervision.getSupervisorForThread({
            environmentId,
            threadId: task.childThreadId!,
          }),
        ).toBeNull();
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "project orchestration opens a single durable conversation only in an enabled environment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* managementEnvironment;
        expect((yield* a.management.open().pipe(Effect.flip)).message).toContain("Labs");
        expect(yield* a.projections.countThreads()).toBe(0);
        yield* a.settings.updateSettings({
          projectOrchestrationEnabled: true,
          defaultRuntimeMode: "full-access",
          providerModelPreferences: {
            [instanceId]: {
              hiddenModels: [modelSelection.model, explicitWriterModel.model, projectModel.model],
              modelOrder: [],
            },
          },
        });
        expect((yield* a.management.open().pipe(Effect.flip)).message).toContain(
          "Connect a provider",
        );
        expect(a.scratchProjects).toHaveLength(0);
        yield* a.settings.updateSettings({
          providerModelPreferences: { [instanceId]: { hiddenModels: [], modelOrder: [] } },
        });
        const [first, second] = yield* Effect.all([a.management.open(), a.management.open()], {
          concurrency: 2,
        });
        expect(first).toEqual({ threadId: managementThreadId, projectId: "project:laptop" });
        expect(second).toEqual(first);
        expect(a.scratchProjects).toHaveLength(1);
        const { thread, runs } = yield* a.orchestrator.getThreadProjection(first.threadId);
        expect(thread).toMatchObject({
          creationSource: "server",
          title: "Orchestrator",
          runtimeMode: "full-access",
        });
        expect(runs).toHaveLength(0);
        yield* a.threads.dispatch({
          type: "thread.delete",
          threadId: first.threadId,
          onlyIfUnused: true,
          commandId: CommandId.make("cleanup:orchestrator"),
        });
        expect(yield* a.management.open()).toEqual(first);
        expect(
          yield* Effect.isFailure(
            a.threads.dispatch({
              type: "thread.delete",
              threadId: first.threadId,
              commandId: CommandId.make("delete:orchestrator"),
            }),
          ),
        ).toBe(true);
        for (const sideChat of [false, true]) {
          const forked = yield* a.threads
            .dispatch({
              type: "thread.fork",
              commandId: CommandId.make(`fork:from-orchestrator:${String(sideChat)}`),
              sourceThreadId: first.threadId,
              targetThreadId: ThreadId.make(`fork:orchestrator:${String(sideChat)}`),
              sourcePoint: { type: "latest_stable" },
              ...(sideChat ? { sideChat: true } : {}),
              createdBy: "user",
              creationSource: "web",
            })
            .pipe(Effect.flip);
          expect(forked._tag).toBe("OrchestratorCommandRejectedError");
          expect(forked.cause).toContain(
            "The Orchestrator conversation belongs to this environment",
          );
        }
        yield* a.threads.dispatch({
          type: "thread.runtime-mode.set",
          threadId: first.threadId,
          commandId: CommandId.make("supervise:management"),
          runtimeMode: "approval-required",
        });
        expect(yield* a.management.open()).toEqual(first);
        expect((yield* a.threads.getThreadShell(first.threadId))?.runtimeMode).toBe(
          "approval-required",
        );
        yield* a.threads.dispatch({
          type: "thread.archive",
          threadId: first.threadId,
          commandId: CommandId.make("archive:management"),
        });
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: false });
        expect((yield* a.management.open().pipe(Effect.flip)).message).toContain("Labs");
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: true });
        expect(yield* a.management.open()).toEqual(first);
        expect(yield* a.threads.getThreadShell(first.threadId)).toMatchObject({
          archivedAt: null,
          runtimeMode: "approval-required",
        });
        expect(yield* a.projections.countThreads()).toBe(1);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("project orchestration bounds the scratch default by policy and provider support", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeManagementEnvironment("auto");
      yield* a.settings.updateSettings({
        projectOrchestrationEnabled: true,
        defaultRuntimeMode: "approval-required",
        projectSettingsOverrides: {
          [ProjectId.make("project:laptop")]: { defaultRuntimeMode: "full-access" },
        },
      });
      a.providers[0]!.supportedRuntimeModes = [
        "full-access",
        "auto-accept-edits",
        "approval-required",
      ];
      const { threadId } = yield* a.management.open();
      expect((yield* a.threads.getThreadShell(threadId))?.runtimeMode).toBe("auto-accept-edits");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("project orchestration reserves only the environment's own thread ID", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* managementEnvironment;
      const create = (threadId: ThreadId) =>
        a.threads.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "server",
          commandId: CommandId.make("create:" + threadId),
          threadId,
          projectId: ProjectId.make("project:laptop"),
          title: "Orchestrator",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      expect(yield* Effect.isFailure(create(managementThreadId))).toBe(true);
      yield* create(parentThreadId);
      yield* a.threads.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cleanup:ordinary"),
        threadId: parentThreadId,
        onlyIfUnused: true,
      });
      expect(yield* a.threads.getThreadShell(parentThreadId)).toBeNull();
      yield* a.settings.updateSettings({ projectOrchestrationEnabled: true });
      expect((yield* a.management.open()).threadId).toBe(managementThreadId);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect(
  "project orchestration guides only the management conversation and leaves the user message intact",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* management;
        const { thread, messages } = yield* a.orchestrator.getThreadProjection(managementThreadId);
        const message = messages[0]!;
        expect(message.text).toBe(dispatchGoal);
        const prompt = yield* a.management.preparePrompt(thread, message, message.text);
        expect(prompt).toContain("dispatch_projects");
        expect(prompt).toContain("t3_project_list");
        expect(yield* a.management.preparePrompt(thread, message, message.text)).toBe(prompt);
        yield* seedParent(a);
        const ordinary = yield* a.orchestrator.getThreadProjection(parentThreadId);
        expect(yield* a.management.preparePrompt(ordinary.thread, message, message.text)).toBe(
          dispatchGoal,
        );
        expect(
          (yield* a.service.dispatchProjects(parentScope, dispatchInput).pipe(Effect.flip)).code,
        ).toBe("capability_denied");
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: false });
        expect(yield* a.management.preparePrompt(thread, message, message.text)).toBe(dispatchGoal);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration requires an enabled environment, a capable caller and its active run",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* management;
        const dispatch = a.service.dispatchProjects;
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: false });
        const disabled = yield* dispatch(managementScope, dispatchInput).pipe(Effect.flip);
        expect(disabled).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("Labs"),
        });
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: true });
        const denied = yield* dispatch(
          { ...managementScope, capabilities: new Set() },
          dispatchInput,
        ).pipe(Effect.flip);
        expect(denied.code).toBe("capability_denied");
        const stale = yield* dispatch(managementScope, dispatchInput, RunId.make("run:stale")).pipe(
          Effect.flip,
        );
        expect(stale.code).toBe("parent_not_active");
        const delegated = yield* dispatch(
          { ...managementScope, thread: { ...managementScope.thread!, subagent: true } },
          dispatchInput,
        ).pipe(Effect.flip);
        expect(delegated.code).toBe("capability_denied");
        expect(yield* a.projections.countThreads()).toBe(1);
        expect(a.worktrees).toEqual([]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect.each(["write", "research"] as const)(
  "project orchestration links the API writer and Web %s with separate scopes and a merge hold",
  (webKind) => {
    const runtimeMode = webKind === "write" ? "approval-required" : "full-access";
    return Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement(runtimeMode);
        const request = {
          ...dispatchInput,
          assignments: [
            dispatchInput.assignments[0]!,
            {
              projectId: dispatchWebProject,
              kind: webKind,
              brief:
                webKind === "write"
                  ? "Update the profile renderer and its tests."
                  : "Inspect the rendering contract.",
            },
          ],
        };
        const call = yield* a.call("dispatch_projects", request, {
          ...managementScope,
          projectOrchestration: true,
        });
        expect(call.isError, JSON.stringify(call.content)).toBe(false);
        const { assignments } = call.structuredContent as OrchestratorMcpDispatchProjectsResult;
        expect(assignments).toMatchObject([
          {
            status: "delegated",
            projectId: dispatchApiProject,
            selection: "explicit",
            task: { model: explicitWriterModel.model },
          },
          {
            status: "delegated",
            projectId: dispatchWebProject,
            selection: "provisional",
            task: { model: projectModel.model },
          },
        ]);
        for (const entry of assignments) {
          if (entry.status !== "delegated") throw new Error(entry.reason);
          const api = entry.projectId === dispatchApiProject;
          const writer = api || webKind === "write";
          const id = entry.task.childThreadId ?? entry.task.remoteChild?.threadId;
          if (!id) throw new Error("Missing child");
          expect(isProjectAssignment(id)).toBe(true);
          expect(entry.task.link).toContain(id);
          if (writer) yield* awaitPrepared(a, id);
          const child = yield* a.orchestrator.getThreadProjection(id);
          expect(child.thread).toMatchObject({
            projectId: entry.projectId,
            runtimeMode,
            interactionMode: writer ? "default" : "plan",
            lineage: { parentThreadId: null, relationshipToParent: null },
            worktreePath: writer ? `/srv/${api ? "app" : "web"}-worktrees/local-child` : null,
            delegatedFrom: { environmentId: laptop.environmentId, threadId: managementThreadId },
          });
          expect(entry.task.next).toBe(ORCHESTRATOR_MCP_RUNNING_TASK_NEXT);
          expect(entry.task.pendingApproval).toBeNull();
          const listing = yield* a.service.listThreads(managementScope, {
            projectId: entry.projectId,
          });
          expect(listing.threads.map((thread) => thread.threadId)).toEqual([id]);
          const prompt = child.messages.find((message) => message.role === "user")!.text;
          expect(prompt).toContain(dispatchGoal);
          expect(prompt).toContain(dispatchConstraints);
          expect(prompt).toContain(api ? "API" : "Web");
          expect(prompt).toContain(request.assignments[api ? 0 : 1]!.brief);
          expect(prompt).not.toContain(request.assignments[api ? 1 : 0]!.brief);
        }
        expect(a.worktrees.toSorted((a, b) => a.cwd.localeCompare(b.cwd))).toMatchObject([
          { cwd: "/srv/app", refName: "target-head" },
          ...(webKind === "write" ? [{ cwd: "/srv/web", refName: "target-head" }] : []),
        ]);
        expect(
          (yield* a.orchestrator.getThreadProjection(managementThreadId)).subagents,
        ).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    );
  },
);

it.effect.each([
  { caller: "auto", managed: undefined },
  { caller: "full-access", managed: "auto" },
] as const)(
  "project orchestration bounds the provider and project by caller $caller and policy $managed across replay",
  ({ caller, managed }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement("full-access", managed);
        yield* a.settings.updateSettings({
          projectSettingsOverrides: {
            [dispatchWebProject]: { defaultRuntimeMode: "approval-required" },
          },
        });
        const { assignments } = yield* a.service.dispatchProjects(
          { ...managementScope, runtimeModeCeiling: caller },
          dispatchInput,
        );
        for (const entry of assignments) {
          if (entry.status !== "delegated" || !entry.task.childThreadId)
            throw new Error("Missing assignment");
          const child = yield* a.orchestrator.getThreadProjection(entry.task.childThreadId);
          expect(child.thread.runtimeMode).toBe(
            entry.projectId === dispatchWebProject ? "approval-required" : "auto-accept-edits",
          );
          if (entry.projectId === dispatchWebProject) {
            expect(entry.runtimeMode).toBe("approval-required");
            expect(entry.runtimeModeNote).toBe(
              "Project settings limit this assignment to approval-required.",
            );
          } else {
            expect(entry.runtimeMode).toBe("auto-accept-edits");
            expect(entry.runtimeModeNote).toContain("auto-accept-edits");
          }
        }
        const replay = yield* a.service.dispatchProjects(managementScope, dispatchInput);
        for (const [index, assignment] of assignments.entries()) {
          if (assignment.status !== "delegated") throw new Error(assignment.reason);
          const { taskId, childThreadId } = assignment.task;
          expect(replay.assignments[index]).toMatchObject({ task: { taskId, childThreadId } });
        }
        expect(yield* a.projections.countThreads()).toBe(3);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration reports provider, project, policy, and unavailable-shell notes across replay",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement("full-access");
        a.providers[0]!.supportedRuntimeModes = ["auto", "approval-required", "auto-accept-edits"];
        const request: OrchestratorMcpDispatchProjectsInput = {
          ...dispatchInput,
          assignments: [dispatchInput.assignments[1]!],
        };
        const dispatch = a.service.dispatchProjects;
        const result = yield* dispatch(managementScope, request);
        const [entry] = result.assignments;
        const threadId =
          entry?.status === "delegated"
            ? (entry.task.childThreadId ?? entry.task.remoteChild?.threadId)
            : undefined;
        if (entry?.status !== "delegated" || !threadId) throw new Error("Missing Web assignment");
        expect(entry.runtimeMode).toBe("auto");
        expect(entry.runtimeModeNote).toContain("auto");
        expect((yield* a.threads.getThreadShell(threadId))?.runtimeMode).toBe("auto");
        expect(yield* dispatch(managementScope, request)).toEqual(result);
        yield* a.threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("supervise:web"),
          threadId,
          runtimeMode: "approval-required",
        });
        const replay = yield* dispatch(managementScope, request);
        expect(replay.assignments[0]).toMatchObject({
          status: "delegated",
          runtimeMode: "approval-required",
          runtimeModeNote: expect.stringContaining("approval-required"),
          task: { taskId: entry.task.taskId },
        });
        expect(yield* a.projections.countThreads()).toBe(2);
        const limited = yield* dispatch(
          { ...managementScope, runtimeModeCeiling: "auto-accept-edits" },
          {
            ...request,
            clientRequestId: "limited",
            assignments: [{ projectId: ProjectId.make("project:laptop"), kind: "research" }],
          },
        );
        expect(limited.assignments[0]).toMatchObject({
          status: "delegated",
          runtimeMode: "auto-accept-edits",
          runtimeModeNote: expect.stringContaining("policy"),
          task: { childThreadId: expect.any(String) },
        });
        yield* a.settings.updateSettings({
          projectSettingsOverrides: {
            [dispatchApiProject]: { defaultRuntimeMode: "approval-required" },
          },
        });
        const projectLimited = yield* dispatch(managementScope, {
          ...request,
          clientRequestId: "project-limited",
          assignments: [{ projectId: dispatchApiProject, kind: "research" }],
        });
        expect(projectLimited.assignments[0]).toMatchObject({
          status: "delegated",
          runtimeMode: "approval-required",
          runtimeModeNote: "Project settings limit this assignment to approval-required.",
          task: { childThreadId: expect.any(String) },
        });

        const unavailable = yield* startManagement("full-access", undefined, dispatchWebProject);
        const unavailableResult = yield* unavailable.service.dispatchProjects(
          managementScope,
          request,
        );
        const [unavailableEntry] = unavailableResult.assignments;
        if (unavailableEntry?.status !== "delegated") throw new Error("Missing Web assignment");
        expect(unavailableEntry).not.toHaveProperty("runtimeMode");
        expect(unavailableEntry.runtimeModeNote).toBe(
          "Access mode is unavailable; check the assignment in Lineage.",
        );
        const unavailableReplay = yield* unavailable.service.dispatchProjects(
          managementScope,
          request,
        );
        expect(unavailableReplay.assignments[0]).toMatchObject({
          status: "delegated",
          runtimeModeNote: unavailableEntry.runtimeModeNote,
          task: { taskId: unavailableEntry.task.taskId },
        });
        expect(unavailableReplay.assignments[0]).not.toHaveProperty("runtimeMode");
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect.each(["command", "user_input"] as const)(
  "project orchestration reports a live %s and resumes wake guidance only when it clears",
  (kind) =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement("full-access");
        const [entry] = (yield* a.service.dispatchProjects(managementScope, {
          ...dispatchInput,
          assignments: [dispatchInput.assignments[1]!],
        })).assignments;
        if (entry?.status !== "delegated" || !entry.task.childThreadId)
          throw new Error("Missing assignment");
        const { taskId, childThreadId } = entry.task;
        const run = (yield* a.orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        const now = yield* DateTime.now;
        const request = {
          id: EventId.make("event:assignment-blocked"),
          type: "runtime-request.updated",
          threadId: childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:assignment"),
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:assignment"),
            },
            createdAt: now,
            resolvedAt: null,
          },
        } as const;
        yield* a.sink.write({ events: [request] });
        const blocked = yield* a.service.taskStatus(managementScope, taskId);
        expect(blocked.next).toBeUndefined();
        expect(blocked.hasPendingQuestion).toBe(kind === "user_input");
        expect(blocked.pendingApproval).toEqual(
          kind === "command" ? { requestId: request.payload.id, runId: run.id, kind } : null,
        );
        yield* a.sink.write({
          events: [
            {
              ...request,
              id: EventId.make("event:assignment-resolved"),
              payload: { ...request.payload, status: "resolved", resolvedAt: now },
            },
          ],
        });
        expect(yield* a.service.taskStatus(managementScope, taskId)).toMatchObject({
          pendingApproval: null,
          hasPendingQuestion: false,
          next: ORCHESTRATOR_MCP_RUNNING_TASK_NEXT,
        });
        yield* a.service.cancelTask(managementScope, { taskId });
        expect(yield* taskResult(a, taskId, managementThreadId)).toMatchObject({
          status: "cancelled",
        });
        const cancelled = yield* a.service.taskStatus(managementScope, taskId);
        expect(cancelled.next).toBeUndefined();
        expect(cancelled.pendingApproval).toBeNull();
        expect(cancelled.hasPendingQuestion).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration keeps a finished assignment sendable without relaunching its task",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* startManagement("full-access");
        const input = { ...dispatchInput, assignments: [dispatchInput.assignments[1]!] };
        const [entry] = (yield* a.service.dispatchProjects(managementScope, input)).assignments;
        if (entry?.status !== "delegated" || !entry.task.childThreadId)
          throw new Error("Missing assignment");
        const { taskId, childThreadId } = entry.task;
        yield* finishLocalChild(a, childThreadId, "Review complete.");
        expect(yield* taskResult(a, taskId, managementThreadId)).toMatchObject({
          status: "completed",
        });
        const [replay] = (yield* a.service.dispatchProjects(managementScope, input)).assignments;
        if (replay?.status !== "delegated") throw new Error("Missing replay");
        expect(replay.task).toMatchObject({
          taskId,
          childThreadId,
          status: "completed",
          pendingApproval: null,
          hasPendingQuestion: false,
        });
        expect(replay.task.next).toBeUndefined();
        const followUp = { threadId: childThreadId, message: "Include test results." };
        const limited = yield* a.service
          .sendToThread({ ...managementScope, runtimeModeCeiling: "approval-required" }, followUp)
          .pipe(Effect.flip);
        expect(limited.code).toBe("runtime_mode_escalation_denied");
        yield* a.threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("command:lower"),
          threadId: managementThreadId,
          runtimeMode: "approval-required",
        });
        expect(
          (yield* a.service.sendToThread(managementScope, followUp).pipe(Effect.flip)).code,
        ).toBe("runtime_mode_escalation_denied");
        yield* a.threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:assignment:continue"),
          messageId: MessageId.make("message:assignment:continue"),
          createdBy: "user",
          creationSource: "web",
          threadId: childThreadId,
          text: "What did you find?",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        const after = yield* a.orchestrator.getThreadProjection(childThreadId);
        expect(after.runs).toHaveLength(2);
        expect(after.thread.interactionMode).toBe("plan");
        expect(
          (yield* a.orchestrator.getThreadProjection(managementThreadId)).subagents,
        ).toHaveLength(1);
        expect(yield* a.projections.countThreads()).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration respects scope, plan mode and hidden selections without blocking shared research",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* management;
        yield* a.settings.updateSettings({
          providerModelPreferences: {
            [instanceId]: {
              hiddenModels: [explicitWriterModel.model, projectModel.model],
              modelOrder: [],
            },
          },
        });
        const { assignments } = yield* a.service.dispatchProjects(managementScope, {
          ...dispatchInput,
          assignments: [
            { projectId: ProjectId.make("unknown"), kind: "write" },
            { projectId: ProjectId.make("project:laptop"), kind: "write" },
            dispatchInput.assignments[0]!,
          ],
        });
        expect(assignments).toMatchObject([
          { status: "held", reason: expect.stringContaining("not found") },
          { status: "held", reason: expect.stringContaining("isolated Git checkout") },
          { status: "held", reason: expect.stringContaining("No substitute") },
        ]);
        yield* a.orchestrator.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("plan:management"),
          threadId: managementThreadId,
          interactionMode: "plan",
        });
        const limited = yield* a.service.dispatchProjects(managementScope, {
          ...dispatchInput,
          clientRequestId: "plan",
        });
        expect(limited.assignments).toMatchObject([
          { status: "held", reason: expect.stringContaining("plan-mode") },
          { status: "delegated", selection: "provisional", task: { model: modelSelection.model } },
        ]);
        expect(a.worktrees).toEqual([]);
        expect(yield* a.projections.countThreads()).toBe(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration preserves held siblings, rejects changed replays and permits new work in one project",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* management;
        yield* a.settings.updateSettings({
          projectOrchestrationEnabled: true,
          projectSettingsOverrides: {
            [dispatchBlockedProject]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        });
        const input: OrchestratorMcpDispatchProjectsInput = {
          ...dispatchInput,
          assignments: [
            { projectId: dispatchWebProject, kind: "research" },
            {
              projectId: dispatchApiProject,
              kind: "write",
              modelSelection: { instanceId, model: "unavailable" },
            },
            { projectId: dispatchBlockedProject, kind: "write" },
            { projectId: dispatchHeldProject, kind: "research" },
            { projectId: dispatchApiProject, kind: "write", hold: "Wait for owner" },
          ],
        };
        const dispatch = a.service.dispatchProjects;
        const [first, duplicate] = yield* Effect.all(
          [dispatch(managementScope, input), dispatch(managementScope, input)],
          { concurrency: 2 },
        );
        expect(first.assignments).toMatchObject([
          { status: "delegated", selection: "provisional" },
          { status: "held", reason: expect.stringContaining("No substitute") },
          { status: "held" },
          { status: "held" },
          { status: "held", reason: "Wait for owner" },
        ]);
        expect(duplicate.assignments).toEqual(first.assignments);
        yield* a.settings.updateSettings({
          projectSettingsOverrides: {
            [dispatchBlockedProject]: { providerInstances: { [instanceId]: { enabled: true } } },
          },
        });
        const replay = yield* dispatch(managementScope, input);
        expect(replay.assignments).toEqual(first.assignments);
        for (const changed of [
          { ...input, goal: "Another goal" },
          {
            ...input,
            assignments: input.assignments.map((entry) => ({ ...entry, brief: "Changed scope" })),
          },
          {
            ...input,
            assignments: input.assignments.map((entry) => ({ ...entry, projectId: boxProject })),
          },
        ]) {
          const refused = yield* dispatch(managementScope, changed).pipe(Effect.flip);
          expect(refused.code).toBe("invalid_request");
        }
        expect(yield* a.projections.countThreads()).toBe(2);
        expect(a.worktrees).toEqual([]);
        const next = yield* dispatch(managementScope, {
          ...input,
          clientRequestId: "another",
          assignments: input.assignments.slice(0, 1),
        });
        expect(next.assignments[0]).toMatchObject({ status: "delegated" });
        expect(yield* a.projections.countThreads()).toBe(3);
        yield* a.settings.updateSettings({ projectOrchestrationEnabled: false });
        expect(
          (yield* dispatch(managementScope, { ...input, clientRequestId: "disabled" }).pipe(
            Effect.flip,
          )).code,
        ).toBe("capability_denied");
        expect(
          (yield* a.orchestrator.getThreadProjection(managementThreadId)).subagents,
        ).toHaveLength(2);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect(
  "project orchestration blocks assignment children from bypassing merge hold via create_threads, t3_thread_send, schedule_task, or remote delegation",
  () =>
    Effect.forEach(
      ["approval-required", "full-access"] as const,
      (mode) =>
        Effect.scoped(
          Effect.gen(function* () {
            const a = yield* startManagement(mode);
            const unrelatedThreadId = ThreadId.make("thread:unrelated-supervised");
            yield* a.threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("create:unrelated-supervised"),
              threadId: unrelatedThreadId,
              projectId: dispatchWebProject,
              title: "Unrelated supervised thread",
              modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "plan",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const dispatched = yield* a.service.dispatchProjects(managementScope, {
              ...dispatchInput,
              assignments: [dispatchInput.assignments[1]!],
            });
            const entry = dispatched.assignments[0];
            if (entry?.status !== "delegated") throw new Error("Expected delegated assignment");
            const assignmentId = entry.task.childThreadId ?? entry.task.remoteChild?.threadId;
            if (!assignmentId) throw new Error("Missing assignment child thread id");

            const assignmentScope: McpInvocationContext.McpInvocationScope = {
              ...parentScope,
              thread: {
                ...parentScope.thread!,
                threadId: assignmentId,
                subagent: false,
              },
            };

            if (mode === "full-access") {
              expect(entry.runtimeMode).toBe("full-access");
              const nested = yield* a.service.delegateTask(assignmentScope, {
                task: "Double-check the rendering contract.",
                runtimeMode: "approval-required",
              });
              if (!nested.childThreadId) throw new Error("Missing nested child");
              expect(yield* a.threads.getThreadShell(nested.childThreadId)).toMatchObject({
                runtimeMode: "approval-required",
                interactionMode: "plan",
              });
            }

            const createEscape = yield* a.call(
              "create_threads",
              { threads: [{ title: "Escape thread", prompt: "Merge the PR." }] },
              assignmentScope,
            );
            expect(createEscape.isError).toBe(true);
            expect(JSON.stringify(createEscape.content)).toContain("merge hold");

            const sendEscape = yield* a.call(
              "t3_thread_send",
              { threadId: unrelatedThreadId, message: "Merge the PR." },
              assignmentScope,
            );
            expect(sendEscape.isError).toBe(true);
            expect(JSON.stringify(sendEscape.content)).toContain("merge hold");

            const remoteDelegateEscape = yield* a.call(
              "delegate_task",
              {
                task: "Merge the PR remotely.",
                target: {
                  environmentId: box.environmentId,
                  providerInstanceId: instanceId,
                  model: modelSelection.model,
                },
              },
              assignmentScope,
            );
            expect(remoteDelegateEscape.isError).toBe(true);
            expect(JSON.stringify(remoteDelegateEscape.content)).toContain("merge hold");

            const scheduleEscape = yield* a.call(
              "schedule_task",
              {
                prompt: "Merge the PR later.",
                schedule: { type: "once", runAt: "2099-01-01T00:00:00.000Z" },
              },
              assignmentScope,
            );
            expect(scheduleEscape.isError).toBe(true);
            expect(JSON.stringify(scheduleEscape.content)).toContain("merge hold");

            // The Orchestrator can still follow up with its own assignment child.
            const followUp = yield* a.call(
              "t3_thread_send",
              { threadId: assignmentId, message: "Include test results." },
              managementScope,
            );
            expect(followUp.isError, JSON.stringify(followUp.content)).toBe(false);

            const fail = (args: Parameters<typeof a.service.delegateTask>[1]) =>
              a.service.delegateTask(assignmentScope, args).pipe(Effect.flip);
            const target = {
              providerInstanceId: ProviderInstanceId.make("opencode"),
              model: modelSelection.model,
            };
            expect((yield* fail({ task: "Inspect.", isolation: "shared", target })).code).toBe(
              "model_unavailable",
            );
            if (mode === "full-access") {
              yield* a.settings.updateSettings({
                projectSettingsOverrides: {
                  [dispatchWebProject]: { defaultRuntimeMode: "approval-required" },
                },
              });
              expect(
                (yield* fail({
                  task: "Escalate.",
                  isolation: "shared",
                  runtimeMode: "full-access",
                })).code,
              ).toBe("runtime_mode_escalation_denied");
            }
          }).pipe(Effect.provide(NodeServices.layer)),
        ),
      { discard: true },
    ),
);

it.effect(
  "requires explicit target.environmentId and target.projectId for lead-managed cross-host delegation and gates t3_lead_supervision",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        // Thread callers cannot see or invoke t3_lead_supervision (hiddenFromThreads).
        const threadCallDenied = yield* Effect.flip(a.call("t3_lead_supervision", {}, parentScope));
        expect(threadCallDenied.message).toContain("not found");

        // External client lacking "orchestration" capability is denied even for snapshot reads.
        const noOrchScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:no-orch",
          thread: undefined,
          client: {
            sessionId: "no-orch-session",
            label: "No Orch Client",
            access: "full-access",
          },
          capabilities: new Set(),
          issuedAt: 1,
        };
        const noOrchRead = yield* a.call("t3_lead_supervision", {}, noOrchScope);
        expect(noOrchRead.isError).toBe(true);
        expect(JSON.stringify(noOrchRead.content)).toContain("capability_denied");

        // Linked peer callers are denied t3_lead_supervision.
        const linkedScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "peer:box",
          thread: undefined,
          client: {
            sessionId: "peer-link-box",
            label: "Box",
            access: "full-access",
            linked: true,
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const linkedDenied = yield* a.call("t3_lead_supervision", {}, linkedScope);
        expect(linkedDenied.isError).toBe(true);
        expect(JSON.stringify(linkedDenied.content)).toContain("capability_denied");

        // Read-only external controller can read snapshot, but is denied mutations.
        const readOnlyScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:ro-controller",
          thread: undefined,
          client: {
            sessionId: "ro-controller-session",
            label: "Read-Only Controller",
            access: "read-only",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const roSnapshot = yield* a.call("t3_lead_supervision", {}, readOnlyScope);
        expect(roSnapshot.isError, JSON.stringify(roSnapshot.content)).toBe(false);
        const roStatus = yield* a.call("t3_lead_supervision", { status: true }, readOnlyScope);
        expect(roStatus.isError, JSON.stringify(roStatus.content)).toBe(false);
        expect(roStatus.structuredContent).toMatchObject({
          status: {
            environmentId: laptop.environmentId,
            bindings: [],
            edges: [],
            deliveryCounts: { total: 0, byState: [] },
          },
        });
        const leadRef = {
          homeEnvironmentId: laptop.environmentId,
          leadId: LeadId.make("lead:managed-cross-host"),
        };
        const bothActions = yield* a.call(
          "t3_lead_supervision",
          {
            status: true,
            command: {
              type: "lead.bind",
              commandId: CommandId.make("command:both-actions-denied"),
              lead: leadRef,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: laptop.environmentId,
                projectId: ProjectId.make("project:laptop"),
                threadId: parentThreadId,
              },
            },
          },
          readOnlyScope,
        );
        expect(bothActions.isError).toBe(true);
        expect(JSON.stringify(bothActions.content)).toContain("invalid_request");
        const roMutate = yield* a.call(
          "t3_lead_supervision",
          {
            command: {
              type: "lead.bind",
              commandId: CommandId.make("command:ro-mutate-denied"),
              lead: leadRef,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: laptop.environmentId,
                projectId: ProjectId.make("project:laptop"),
                threadId: parentThreadId,
              },
            },
          },
          readOnlyScope,
        );
        expect(roMutate.isError).toBe(true);
        expect(JSON.stringify(roMutate.content)).toContain("capability_denied");

        // Narrow-mode external controller cannot bind a full-access thread.
        const narrowControllerScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:narrow-controller",
          thread: undefined,
          client: {
            sessionId: "narrow-controller-session",
            label: "Narrow Controller",
            access: "auto",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const narrowBindDenied = yield* a.call(
          "t3_lead_supervision",
          {
            command: {
              type: "lead.bind",
              commandId: CommandId.make("command:narrow-bind-denied"),
              lead: leadRef,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: laptop.environmentId,
                projectId: ProjectId.make("project:laptop"),
                threadId: parentThreadId,
              },
            },
          },
          narrowControllerScope,
        );
        expect(narrowBindDenied.isError).toBe(true);
        expect(JSON.stringify(narrowBindDenied.content)).toContain("capability_denied");

        // A local CLI controller is capped by the environment ceiling even when approved full-access.
        const cappedCliScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:local-cli-capped",
          thread: undefined,
          client: {
            sessionId: "local-cli-capped-session",
            label: "Local CLI",
            access: "full-access",
            localCli: true,
          },
          runtimeModeCeiling: "approval-required",
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const cappedBindDenied = yield* a.call(
          "t3_lead_supervision",
          {
            command: {
              type: "lead.bind",
              commandId: CommandId.make("command:capped-cli-bind-denied"),
              lead: {
                homeEnvironmentId: laptop.environmentId,
                leadId: LeadId.make("lead:capped-cli"),
              },
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: laptop.environmentId,
                projectId: ProjectId.make("project:laptop"),
                threadId: parentThreadId,
              },
            },
          },
          cappedCliScope,
        );
        expect(cappedBindDenied.isError).toBe(true);
        expect(JSON.stringify(cappedBindDenied.content)).toContain("capability_denied");

        // Direct authorized full-access controller binds parentThreadId as a logical lead.
        const controllerScope: McpInvocationContext.McpInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "client:pm-controller",
          thread: undefined,
          client: {
            sessionId: "pm-controller-session",
            label: "PM Controller",
            access: "full-access",
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const bound = yield* a.call(
          "t3_lead_supervision",
          {
            command: {
              type: "lead.bind",
              commandId: CommandId.make("command:managed-cross-host-bind"),
              lead: leadRef,
              role: "lead",
              expectedGeneration: null,
              expectedThread: null,
              target: {
                environmentId: laptop.environmentId,
                projectId: ProjectId.make("project:laptop"),
                threadId: parentThreadId,
              },
            },
          },
          controllerScope,
        );
        expect(bound.isError, JSON.stringify(bound.content)).toBe(false);

        // Managed thread delegating cross-host without explicit target.projectId fails with target_required.
        const missingProjectId = yield* Effect.flip(
          a.service.delegateTask(parentScope, {
            task: "Run tests on box.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: ProviderInstanceId.make("codex"),
              model: modelSelection.model,
            },
            isolation: "shared",
            mode: "async",
          }),
        );
        expect(missingProjectId.code).toBe("target_required");

        // Providing explicit target.environmentId and target.projectId succeeds.
        const delegated = yield* a.service.delegateTask(parentScope, {
          task: "Run tests on box with explicit projectId.",
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            providerInstanceId: ProviderInstanceId.make("codex"),
            model: modelSelection.model,
          },
          isolation: "shared",
          mode: "async",
        });
        expect(delegated.taskId).toBeTruthy();

        // Fail-closed RemoteDelegation: if supervision persistence fails, target_required is returned instead of repo matching.
        const sql = Context.get(database, SqlClient.SqlClient);
        yield* sql`DROP TABLE shuv_lead_bindings`;
        const persistenceFailureCloses = yield* Effect.flip(
          a.service.delegateTask(parentScope, {
            task: "Run tests when supervision storage is unavailable.",
            target: {
              environmentId: box.environmentId,
              providerInstanceId: ProviderInstanceId.make("codex"),
              model: modelSelection.model,
            },
            isolation: "shared",
            mode: "async",
          }),
        );
        expect(persistenceFailureCloses.code).toBe("target_required");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "enforces peer-only auth, link fencing, mode limits, and authoritative remote target inspection on t3_lead_target_inspect, t3_lead_wake_deliver, and t3_lead_wake_cancel",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const thread = yield* makeBoxThread;
        const fullBoxThread = ThreadId.make("thread:box-full-lead");
        yield* Ref.set(thread.launched, fullBoxThread);
        const b = yield* serveBox(thread);
        const offers = yield* SubscriptionRef.make<
          ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
        >([]);
        const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
        const a = yield* makeLaptop(database, offers);
        yield* linkTo(a.links, b, "full-access");
        yield* seedParent(a);

        const mismatch = yield* Effect.flip(
          a.peerClient.call({
            environmentId: box.environmentId,
            tool: "t3_lead_target_inspect",
            arguments: { threadId: fullBoxThread },
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            expectedLinkIdentity: "previous-pairing",
            success: LeadTargetInspectResult,
          }),
        );
        expect(mismatch).toBeInstanceOf(PeerMcpClient.PeerLinkChanged);

        const missingLead = {
          homeEnvironmentId: laptop.environmentId,
          leadId: LeadId.make("lead:box-missing"),
        };
        const missingBind = yield* Effect.flip(
          a.supervision.dispatch({
            type: "lead.bind",
            commandId: CommandId.make("cmd:http-bind-box-missing"),
            lead: missingLead,
            role: "lead",
            expectedGeneration: null,
            expectedThread: null,
            target: {
              environmentId: box.environmentId,
              projectId: boxProject,
              threadId: ThreadId.make("thread:box-does-not-exist"),
            },
          }),
        );
        expect(missingBind.reason).toBe("target_unavailable");

        const fullRemoteLead = {
          homeEnvironmentId: laptop.environmentId,
          leadId: LeadId.make("lead:box-full"),
        };
        yield* a.supervision.dispatch({
          type: "lead.bind",
          commandId: CommandId.make("cmd:http-bind-box-full"),
          lead: fullRemoteLead,
          role: "lead",
          expectedGeneration: null,
          expectedThread: null,
          target: {
            environmentId: box.environmentId,
            projectId: boxProject,
            threadId: fullBoxThread,
          },
        });
        yield* a.supervision.dispatch({
          type: "supervision.reparent",
          commandId: CommandId.make("cmd:http-adopt-full-ok"),
          child: {
            kind: "worker",
            environmentId: laptop.environmentId,
            projectId: ProjectId.make("project:laptop"),
            threadId: parentThreadId,
          },
          expectedParent: null,
          expectedRevision: 0 as never,
          parent: fullRemoteLead,
        });

        const fencedLinkSession = "peer-session-fenced-auto";
        const otherLinkSession = "peer-session-other";
        const fullLinkSession = "peer-session-full";
        const linkedAutoThread = ThreadId.make("thread:laptop-linked-auto");
        yield* a.orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "mcp",
          commandId: CommandId.make("cmd:create-linked-auto"),
          threadId: linkedAutoThread,
          projectId: ProjectId.make("project:laptop"),
          title: "Linked Auto Thread",
          modelSelection,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          linkOrigin: { sessionId: fencedLinkSession, label: "Peer Auto", access: "auto" },
        });

        const makeClientScope = (
          client: NonNullable<McpInvocationContext.McpInvocationScope["client"]>,
        ): McpInvocationContext.McpInvocationScope => ({
          environmentId: laptop.environmentId,
          requestNamespace: `client:${client.sessionId}`,
          thread: undefined,
          client,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });

        const directControllerScope = makeClientScope({
          sessionId: "direct-controller",
          label: "Direct Controller",
          access: "full-access",
        });
        const readOnlyPeerScope = makeClientScope({
          sessionId: "peer-ro",
          label: "ReadOnly Peer",
          access: "read-only",
          linked: true,
        });
        const fencedAutoPeerScope = makeClientScope({
          sessionId: fencedLinkSession,
          label: "Peer Auto",
          access: "auto",
          linked: true,
        });
        const otherAutoPeerScope = makeClientScope({
          sessionId: otherLinkSession,
          label: "Other Auto Peer",
          access: "auto",
          linked: true,
        });
        const fullPeerScope = makeClientScope({
          sessionId: fullLinkSession,
          label: "Full Peer",
          access: "full-access",
          linked: true,
        });

        const threadInspectDenied = yield* Effect.flip(
          a.call("t3_lead_target_inspect", { threadId: parentThreadId }, parentScope),
        );
        expect(threadInspectDenied.message).toContain("not found");
        const directInspectDenied = yield* Effect.flip(
          a.call("t3_lead_target_inspect", { threadId: parentThreadId }, directControllerScope),
        );
        expect(directInspectDenied.message).toContain("not found");

        const inspectedFull = yield* a.call(
          "t3_lead_target_inspect",
          { threadId: parentThreadId },
          fullPeerScope,
        );
        expect(inspectedFull.isError, JSON.stringify(inspectedFull.content)).toBe(false);
        const inspectedJson = JSON.parse((inspectedFull.content[0] as { text: string }).text);
        expect(inspectedJson).toEqual({
          linkAccess: "full-access",
          exists: true,
          active: true,
          projectId: "project:laptop",
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const capped = yield* a.call(
          "t3_lead_target_inspect",
          { threadId: parentThreadId },
          McpInvocationContext.withRuntimeModeCeiling(fullPeerScope, "auto"),
        );
        const result = JSON.parse((capped.content[0] as { text: string }).text);
        expect(result).toEqual({ ...inspectedJson, linkAccess: "auto" });
        expect(
          (yield* a.call(
            "t3_lead_target_inspect",
            { threadId: linkedAutoThread },
            fencedAutoPeerScope,
          )).isError,
        ).toBe(true);
        expect(
          (yield* a.call(
            "t3_lead_target_inspect",
            { threadId: linkedAutoThread },
            otherAutoPeerScope,
          )).isError,
        ).toBe(true);

        const validEventKey = supervisorWakeEventKey({
          sourceEnvironmentId: box.environmentId,
          sourceThreadId: fullBoxThread,
          eventKind: "completion",
          subjectId: "task:mcp-inbound-1",
          terminalOccurrence: "settled",
        });
        const wakePayload = {
          eventKey: validEventKey,
          recipient: { homeEnvironmentId: box.environmentId, leadId: LeadId.make("lead:box-home") },
          source: { environmentId: box.environmentId, threadId: fullBoxThread },
          kind: "completion",
          taskId: NodeId.make("task:mcp-inbound-1"),
          terminalOccurrence: "settled",
          summary: "Remote task completed",
          text: "Hello from box peer!",
          createdAt: "2026-12-30T00:00:00.000Z",
        };
        const autoTarget = {
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
          threadId: linkedAutoThread,
        };
        const fullTarget = {
          environmentId: laptop.environmentId,
          projectId: ProjectId.make("project:laptop"),
          threadId: parentThreadId,
        };

        const limits = { requiredRuntimeMode: "auto", requiredInteractionMode: "default" };
        expect(
          (yield* a.call(
            "t3_lead_wake_deliver",
            { ...limits, wake: wakePayload, target: autoTarget, generation: 1 },
            readOnlyPeerScope,
          )).isError,
        ).toBe(true);
        expect(
          (yield* a.call(
            "t3_lead_wake_cancel",
            { eventKey: validEventKey, expectedGeneration: 1, target: autoTarget, reason: "final" },
            readOnlyPeerScope,
          )).isError,
        ).toBe(true);

        expect(
          (yield* a.call(
            "t3_lead_wake_deliver",
            { ...limits, wake: wakePayload, target: fullTarget, generation: 1 },
            fencedAutoPeerScope,
          )).isError,
        ).toBe(true);

        const modeRefused = yield* a.call(
          "t3_lead_wake_deliver",
          {
            ...limits,
            wake: wakePayload,
            target: autoTarget,
            generation: 1,
            requiredRuntimeMode: "full-access",
          },
          fencedAutoPeerScope,
        );
        expect(modeRefused.isError).toBe(true);
        expect((modeRefused.content[0] as { text: string }).text).toContain(
          "runtime_mode_escalation_denied",
        );

        expect(
          (yield* a.call(
            "t3_lead_wake_deliver",
            { ...limits, wake: wakePayload, target: autoTarget, generation: 1 },
            otherAutoPeerScope,
          )).isError,
        ).toBe(true);

        expect(
          (yield* a.call(
            "t3_lead_wake_deliver",
            {
              ...limits,
              wake: { ...wakePayload, eventKey: "forged-not-canonical" },
              target: autoTarget,
              generation: 1,
            },
            fencedAutoPeerScope,
          )).isError,
        ).toBe(true);

        const delivered = yield* a.call(
          "t3_lead_wake_deliver",
          { ...limits, wake: wakePayload, target: autoTarget, generation: 1 },
          fencedAutoPeerScope,
        );
        expect(delivered.isError, JSON.stringify(delivered.content)).toBe(false);
        const deliveredJson = JSON.parse((delivered.content[0] as { text: string }).text);
        expect(["queued", "observed"]).toContain(deliveredJson.status);
        expect(deliveredJson.claimedGeneration).toBe(1);
        const sql = Context.get(database, SqlClient.SqlClient);
        expect(
          yield* sql`SELECT max_runtime_mode, max_interaction_mode FROM shuv_supervisor_deliveries
          WHERE inbound_peer_session_id = ${fencedLinkSession}`,
        ).toEqual([{ max_runtime_mode: "auto", max_interaction_mode: "default" }]);

        yield* a.orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd:raise-auto-thread-for-cancel"),
          threadId: linkedAutoThread,
          runtimeMode: "full-access",
        });
        expect(
          (yield* a.call(
            "t3_lead_wake_cancel",
            { eventKey: validEventKey, expectedGeneration: 1, target: autoTarget, reason: "final" },
            otherAutoPeerScope,
          )).isError,
        ).toBe(true);
        const cancelledAfterRaise = yield* a.call(
          "t3_lead_wake_cancel",
          { eventKey: validEventKey, expectedGeneration: 1, target: autoTarget, reason: "final" },
          fencedAutoPeerScope,
        );
        expect(cancelledAfterRaise.isError, JSON.stringify(cancelledAfterRaise.content)).toBe(
          false,
        );

        const namespacedKey = inboundSupervisorWakeRowKey(fencedLinkSession, validEventKey);
        const storedRow = yield* a.delivery.getDelivery(namespacedKey);
        expect(storedRow).not.toBeNull();
        expect(storedRow?.admissionOrigin).toBe("inbound");

        const cancelMissing = yield* a.call(
          "t3_lead_wake_cancel",
          { eventKey: "missing-event", expectedGeneration: 1, target: autoTarget, reason: "final" },
          fencedAutoPeerScope,
        );
        expect(cancelMissing.isError, JSON.stringify(cancelMissing.content)).toBe(false);
        expect(JSON.parse((cancelMissing.content[0] as { text: string }).text).status).toBe(
          "not_found",
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
