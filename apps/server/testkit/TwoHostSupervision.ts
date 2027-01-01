import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  NodeId,
  NonNegativeInt,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { LeadId, type LeadRef, type SupervisedSubject } from "@t3tools/contracts/leadSupervision";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2LinkOrigin, ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- forwards peer /mcp calls to the real McpHttpServer-registered tools across Host B restarts.
import * as McpServer from "effect/ai/McpServer";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as McpHttpServer from "../src/mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../src/mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../src/mcp/OrchestratorMcpService.ts";
import { CodexProviderCapabilities } from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as DelegatedTaskQuestionReactor from "../src/orchestration-v2/DelegatedTaskQuestionReactor.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as LeadSupervision from "../src/orchestration-v2/LeadSupervision.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectOrchestration from "../src/orchestration-v2/ProjectOrchestration.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as PullRequestSyncReactor from "../src/orchestration-v2/PullRequestSyncReactor.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as SupervisorDelivery from "../src/orchestration-v2/SupervisorDelivery.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../src/orchestration-v2/ThreadSearch.ts";
import * as PeerLinks from "../src/peer/PeerLinks.ts";
import { descriptorOf, linkTo, servePeer, type ServedPeer } from "../src/peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../src/peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../src/peer/RemoteDelegation.ts";
import * as PullRequestReviewGuides from "../src/persistence/PullRequestReviewGuides.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ProcessRunner from "../src/processRunner.ts";
import * as ProjectCloneTracker from "../src/project/ProjectCloneTracker.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as DocumentText from "../src/provider/DocumentText.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as PullRequestReviewGuideService from "../src/pullRequest/PullRequestReviewGuideService.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as SourceControlProviderRegistry from "../src/sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../src/sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../src/vcs/VcsProjectConfig.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as McpToolkitSupport from "./McpToolkitSupport.ts";
import { makeProviderSession, makeProviderThread } from "./PersistenceFixtures.ts";
import { gitManagerTestLayer, pullRequestServiceTestLayer } from "./PullRequestFixtures.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

export const HOST_A_ENV = EnvironmentId.make("env-shuvdev");
export const HOST_B_ENV = EnvironmentId.make("env-shuvbot");
export const PROJECT_A_ID = ProjectId.make("project:alpha");
export const PROJECT_B_ID = ProjectId.make("project:beta-research");
export const PROJECT_C_ID = ProjectId.make("project:gamma-writer");

/** Intentionally reused across Host A and Host B to prove strict environment scoping. */
export const SHARED_WORKER_THREAD_ID = ThreadId.make("thread:shared-worker");
export const SHARED_REQUEST_ID = RuntimeRequestId.make("req:shared-1");

export const PM_THREAD_ID = ThreadId.make("thread:pm-host-a");
export const HOST_B_LEAD_G1_THREAD_ID = ThreadId.make("thread:lead-g1");
export const HOST_B_LEAD_G2_THREAD_ID = ThreadId.make("thread:lead-g2");
export const HOST_B_SUBLEAD_THREAD_ID = ThreadId.make("thread:sublead-n");
export const HOST_B_UNFENCED_USER_THREAD_ID = ThreadId.make("thread:host-b-unfenced-user");

const PM_LEAD_REF: LeadRef = {
  homeEnvironmentId: HOST_A_ENV,
  leadId: LeadId.make("lead:pm"),
};
export const HOST_B_LEAD_REF: LeadRef = {
  homeEnvironmentId: HOST_B_ENV,
  leadId: LeadId.make("lead:bot-main"),
};
export const HOST_B_SUBLEAD_REF: LeadRef = {
  homeEnvironmentId: HOST_B_ENV,
  leadId: LeadId.make("lead:bot-sub"),
};

export const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
export const CODEX_DRIVER = ProviderDriverKind.make("codex");
export const DEFAULT_MODEL_SELECTION: ModelSelection = {
  instanceId: CODEX_INSTANCE_ID,
  model: "gpt-5.4",
};

const HOST_A_DESCRIPTOR: ExecutionEnvironmentDescriptor = descriptorOf(HOST_A_ENV, "shuvdev", {
  runScopedThreadWait: true,
  leadSupervision: true,
});
const HOST_B_DESCRIPTOR: ExecutionEnvironmentDescriptor = descriptorOf(HOST_B_ENV, "shuvbot", {
  runScopedThreadWait: true,
  leadSupervision: true,
});

const DEFAULT_PROVIDER: ServerProvider = {
  instanceId: CODEX_INSTANCE_ID,
  driver: CODEX_DRIVER,
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-30T00:00:00.000Z",
  models: [
    {
      slug: DEFAULT_MODEL_SELECTION.model,
      name: "GPT-5.4",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

const mcpClient: McpSchema.McpServerClient["Service"] = {
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "two-host-acceptance", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "two-host-acceptance", version: "1.0.0" },
  },
  getClient: Effect.die("Two-host test client does not expose reverse RPC"),
};

export interface CapturedProviderTurn {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly text: string;
  readonly cwd: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export interface HeldTurnHandle {
  /** Resolves once the held turn has started on the provider adapter. */
  readonly awaitStarted: Effect.Effect<CapturedProviderTurn>;
  /** Completes this specific held turn with `response`. */
  readonly release: (response?: string) => Effect.Effect<void>;
}

export interface AdapterController {
  readonly adapter: ProviderAdapter.ProviderAdapter["Service"];
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedProviderTurn>>;
  /**
   * Enqueues a FIFO hold for the next started turn on `threadId` and returns a handle to await
   * its start and release it. Safe to register for a subsequent turn before releasing the current one.
   */
  readonly holdThread: (threadId: ThreadId) => Effect.Effect<HeldTurnHandle>;
  /** Waits until the oldest held turn on `threadId` has started. */
  readonly awaitTurnStarted: (threadId: ThreadId) => Effect.Effect<CapturedProviderTurn>;
  /** Completes the oldest unreleased held turn on `threadId` with `response`. */
  readonly releaseTurn: (threadId: ThreadId, response?: string) => Effect.Effect<void>;
}

const unimplementedProtocol = (detail: string) =>
  Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver: CODEX_DRIVER, detail }));

interface QueuedTurnHold {
  readonly started: Deferred.Deferred<CapturedProviderTurn>;
  readonly release: Deferred.Deferred<string>;
  claimed: boolean;
  released: boolean;
}

const makeControllableAdapter = (
  hostScope: Scope.Closeable,
  options?: {
    readonly defaultResponse?: string;
  },
): Effect.Effect<AdapterController> =>
  Effect.gen(function* () {
    const defaultResponse = options?.defaultResponse ?? "Completed deterministically.";
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedProviderTurn>>([]);
    const holdQueues = new Map<ThreadId, Array<QueuedTurnHold>>();
    const activeTurnFibers = new Map<
      ProviderTurnId,
      {
        readonly fiber: Fiber.Fiber<void>;
        readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
      }
    >();

    // Interrupt every held turn fiber and drop pending holds when the host runtime scope closes.
    yield* Scope.addFinalizer(
      hostScope,
      Effect.gen(function* () {
        const running = Array.from(activeTurnFibers.values());
        activeTurnFibers.clear();
        holdQueues.clear();
        yield* Effect.forEach(running, ({ fiber }) => Fiber.interrupt(fiber), {
          concurrency: "unbounded",
          discard: true,
        });
      }),
    );

    const removeHold = (threadId: ThreadId, target: QueuedTurnHold) => {
      const queue = holdQueues.get(threadId);
      if (queue === undefined) return;
      const idx = queue.indexOf(target);
      if (idx !== -1) queue.splice(idx, 1);
      if (queue.length === 0) holdQueues.delete(threadId);
    };

    const holdThread = (threadId: ThreadId): Effect.Effect<HeldTurnHandle> =>
      Effect.gen(function* () {
        const entry: QueuedTurnHold = {
          started: yield* Deferred.make<CapturedProviderTurn>(),
          release: yield* Deferred.make<string>(),
          claimed: false,
          released: false,
        };
        const queue = holdQueues.get(threadId) ?? [];
        queue.push(entry);
        holdQueues.set(threadId, queue);
        return {
          awaitStarted: Deferred.await(entry.started),
          release: (response = defaultResponse) =>
            Effect.suspend(() => {
              entry.released = true;
              return Deferred.succeed(entry.release, response).pipe(Effect.asVoid);
            }),
        };
      });

    const awaitTurnStarted = (threadId: ThreadId) =>
      Effect.suspend(() => {
        const entry = holdQueues.get(threadId)?.[0];
        return entry === undefined
          ? Effect.die(`No hold registered for thread ${threadId}`)
          : Deferred.await(entry.started);
      });

    const releaseTurn = (threadId: ThreadId, response = defaultResponse) =>
      Effect.suspend(() => {
        const entry = holdQueues.get(threadId)?.find((item) => !item.released);
        if (entry === undefined) return Effect.void;
        entry.released = true;
        return Deferred.succeed(entry.release, response).pipe(Effect.asVoid);
      });

    const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
      instanceId: CODEX_INSTANCE_ID,
      driver: CODEX_DRIVER,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (sessionInput) =>
        Effect.gen(function* () {
          const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
          const now = yield* DateTime.now;
          const sessionCwd = sessionInput.runtimePolicy.cwd ?? process.cwd();
          const providerSession = makeProviderSession(sessionInput.providerSessionId, now, {
            driver: CODEX_DRIVER,
            providerInstanceId: CODEX_INSTANCE_ID,
            cwd: sessionCwd,
            model: DEFAULT_MODEL_SELECTION.model,
            capabilities: CodexProviderCapabilities,
          });
          const providerTurnUpdate = (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            providerTurnId: ProviderTurnId,
            status: "running" | "completed",
            startedAt: DateTime.Utc,
            completedAt: DateTime.Utc | null,
          ): ProviderAdapter.ProviderAdapterEvent => ({
            type: "provider_turn.updated",
            driver: CODEX_DRIVER,
            providerTurn: {
              id: providerTurnId,
              providerThreadId: turnInput.providerThread.id,
              nodeId: turnInput.rootNodeId,
              runAttemptId: turnInput.attemptId,
              nativeTurnRef: {
                driver: CODEX_DRIVER,
                nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                strength: "strong",
              },
              ordinal: turnInput.runOrdinal,
              status,
              startedAt,
              completedAt,
            },
          });
          const finishTurn = (
            turnInput: ProviderAdapter.ProviderAdapterTurnInput,
            providerTurnId: ProviderTurnId,
            response: string,
          ) =>
            Effect.gen(function* () {
              const eventTime = yield* DateTime.now;
              const completionEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                providerTurnUpdate(turnInput, providerTurnId, "completed", eventTime, eventTime),
                {
                  type: "turn_item.updated",
                  driver: CODEX_DRIVER,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: "completed",
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: CODEX_DRIVER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ];
              yield* PubSub.publishAll(events, completionEvents);
            });

          return {
            instanceId: CODEX_INSTANCE_ID,
            driver: CODEX_DRIVER,
            providerSessionId: sessionInput.providerSessionId,
            providerSession,
            events: Stream.fromPubSub(events),
            ensureThread: (threadInput) =>
              Effect.gen(function* () {
                const createdAt = yield* DateTime.now;
                const nativeThreadId = `${CODEX_DRIVER}:${threadInput.threadId}`;
                return makeProviderThread(
                  threadInput.threadId,
                  ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                  createdAt,
                  {
                    driver: CODEX_DRIVER,
                    providerInstanceId: CODEX_INSTANCE_ID,
                    providerSessionId: sessionInput.providerSessionId,
                    nativeThreadRef: {
                      driver: CODEX_DRIVER,
                      nativeId: nativeThreadId,
                      strength: "strong",
                    },
                    firstRunOrdinal: null,
                    lastRunOrdinal: null,
                  },
                );
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turnInput) =>
              Effect.gen(function* () {
                const providerTurnId = ProviderTurnId.make(
                  `provider-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                );
                const captured: CapturedProviderTurn = {
                  threadId: turnInput.threadId,
                  runId: turnInput.runId,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  text: turnInput.message.text,
                  cwd: turnInput.runtimePolicy.cwd ?? sessionCwd,
                  runtimeMode: turnInput.runtimePolicy.runtimeMode,
                  interactionMode: turnInput.runtimePolicy.interactionMode,
                };
                yield* Ref.update(capturedTurns, (seen) => [...seen, captured]);
                const hold = holdQueues.get(turnInput.threadId)?.find((item) => !item.claimed);
                if (hold !== undefined) {
                  hold.claimed = true;
                  yield* PubSub.publish(
                    events,
                    providerTurnUpdate(
                      turnInput,
                      providerTurnId,
                      "running",
                      yield* DateTime.now,
                      null,
                    ),
                  );
                  yield* Deferred.succeed(hold.started, captured);
                  const fiber = yield* Deferred.await(hold.release).pipe(
                    Effect.flatMap((reply) => finishTurn(turnInput, providerTurnId, reply)),
                    Effect.ensuring(
                      Effect.sync(() => {
                        activeTurnFibers.delete(providerTurnId);
                        removeHold(turnInput.threadId, hold);
                      }),
                    ),
                    Effect.forkIn(hostScope),
                  );
                  activeTurnFibers.set(providerTurnId, { fiber, turnInput });
                  return;
                }
                yield* finishTurn(turnInput, providerTurnId, defaultResponse);
              }),
            steerTurn: () => Effect.void,
            interruptTurn: ({ providerTurnId }) =>
              Effect.gen(function* () {
                const held = activeTurnFibers.get(providerTurnId);
                if (held === undefined) return;
                yield* Fiber.interrupt(held.fiber);
                yield* PubSub.publish(events, {
                  type: "turn.terminal",
                  driver: CODEX_DRIVER,
                  providerThreadId: held.turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: held.turnInput.runOrdinal,
                  status: "interrupted",
                  failure: null,
                  threadDisposition: "reusable",
                });
              }),
            respondToRuntimeRequest: () => Effect.void,
            readThreadSnapshot: () => unimplementedProtocol("readThreadSnapshot unused"),
            rollbackThread: () => unimplementedProtocol("rollbackThread unused"),
            forkThread: () => unimplementedProtocol("forkThread unused"),
          };
        }),
    };

    return {
      adapter,
      capturedTurns,
      holdThread,
      awaitTurnStarted,
      releaseTurn,
    };
  });

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make("git", [...args], {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Two Host Test",
          GIT_AUTHOR_EMAIL: "two-host@example.test",
          GIT_COMMITTER_NAME: "Two Host Test",
          GIT_COMMITTER_EMAIL: "two-host@example.test",
        },
      }),
    );
    return output;
  });

/** Creates a disposable local Git repository on `main` with one commit and zero remotes. */
const initDisposableGitRepo = (repoDir: string, readmeText: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(repoDir, { recursive: true });
    yield* fs.writeFileString(path.join(repoDir, "README.md"), `${readmeText}\n`);
    yield* runGit(repoDir, ["init", "-b", "main"]);
    yield* runGit(repoDir, ["config", "user.name", "Two Host Test"]);
    yield* runGit(repoDir, ["config", "user.email", "two-host@example.test"]);
    yield* runGit(repoDir, ["add", "README.md"]);
    yield* runGit(repoDir, ["commit", "-m", "Initial commit"]);
  });

export interface HostProjectSeed {
  readonly id: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}

export interface HostRuntime {
  readonly scope: Scope.Closeable;
  readonly shutdownSignal: Deferred.Deferred<void>;
  readonly sql: SqlClient.SqlClient;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly projects: ProjectService.ProjectService["Service"];
  readonly projectStore: ProjectStore.ProjectStoreV2["Service"];
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly launch: ThreadLaunch.ThreadLaunchService["Service"];
  readonly search: ThreadSearch.ThreadSearch["Service"];
  readonly supervision: LeadSupervision.LeadSupervision["Service"];
  readonly delivery: SupervisorDelivery.SupervisorDelivery["Service"];
  readonly questionReactor: DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor["Service"];
  readonly links: PeerLinks.PeerLinks["Service"];
  readonly remote: RemoteDelegation.RemoteDelegation["Service"];
  readonly mcpService: OrchestratorMcpService.OrchestratorMcpService["Service"];
  readonly mcpServer: McpServer.McpServer["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly repositories: SourceControlRepositoryService.SourceControlRepositoryService["Service"];
  readonly adapter: AdapterController;
}

export interface HostCounters {
  readonly mergeCalls: Ref.Ref<number>;
  readonly pushCalls: Ref.Ref<number>;
}

export interface HostWakeMetrics {
  readonly admissionReceipts: number;
  readonly dispatchedWakes: number;
  readonly providerTurns: number;
  readonly acknowledgedWakes: number;
  readonly mergeCalls: number;
  readonly pushCalls: number;
}

export interface ManagedHost {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly dbPath: string;
  readonly baseDir: string;
  readonly counters: HostCounters;
  readonly runtimeRef: Ref.Ref<HostRuntime>;
  readonly runtime: () => Effect.Effect<HostRuntime>;
  readonly restart: (options?: {
    readonly startDelivery?: boolean;
    readonly startSupervision?: boolean;
    readonly recoverOnStartup?: boolean;
  }) => Effect.Effect<HostRuntime>;
  readonly callTool: (
    name: string,
    args: Record<string, unknown>,
    scope: McpInvocationContext.McpInvocationScope,
  ) => Effect.Effect<
    McpSchema.CallToolResult,
    McpSchema.InternalError | McpSchema.InvalidParams | McpSchema.McpErrorBase
  >;
  readonly createThread: (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly title?: string;
    readonly runtimeMode?: RuntimeMode;
    readonly interactionMode?: ProviderInteractionMode;
    readonly branch?: string | null;
    readonly worktreePath?: string | null;
    readonly linkOrigin?: OrchestrationV2LinkOrigin;
    readonly group?: ThreadGroup;
  }) => Effect.Effect<void>;
  readonly startActiveTurn: (input: {
    readonly threadId: ThreadId;
    readonly text: string;
    readonly commandId?: string;
    readonly messageId?: string;
    readonly hold?: boolean;
  }) => Effect.Effect<RunId>;
  readonly seedPendingMessageQuestion: (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly nodeId?: NodeId;
    readonly question?: string;
  }) => Effect.Effect<void>;
  readonly makeThreadScope: (
    threadId: ThreadId,
    options?: { readonly subagent?: boolean; readonly requestNamespace?: string },
  ) => McpInvocationContext.McpInvocationScope;
  readonly makeControllerScope: (
    access?: AuthMcpClientAccess,
  ) => McpInvocationContext.McpInvocationScope;
  readonly wakeMetrics: (threadId?: ThreadId) => Effect.Effect<HostWakeMetrics>;
}

interface HostSpec {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly baseDir: string;
  readonly dbPath: string;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly counters: HostCounters;
}

const makePersistentServerConfig = (
  baseDir: string,
  dbPath: string,
): Effect.Effect<ServerConfig.ServerConfig["Service"], never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = path.join(baseDir, "userdata");
    const logsDir = path.join(stateDir, "logs");
    const providerLogsDir = path.join(logsDir, "provider");
    const terminalLogsDir = path.join(logsDir, "terminals");
    const attachmentsDir = path.join(stateDir, "attachments");
    const environmentThemesDir = path.join(stateDir, "themes");
    const worktreesDir = path.join(baseDir, "worktrees");
    const providerStatusCacheDir = path.join(baseDir, "caches");
    const secretsDir = path.join(stateDir, "secrets");
    for (const dir of [
      stateDir,
      logsDir,
      providerLogsDir,
      terminalLogsDir,
      attachmentsDir,
      environmentThemesDir,
      worktreesDir,
      providerStatusCacheDir,
      secretsDir,
    ]) {
      yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.orDie);
    }
    return {
      logLevel: "Error",
      traceMinLevel: "Info",
      traceTimingEnabled: false,
      traceBatchWindowMs: 200,
      traceMaxBytes: 1024 * 1024,
      traceMaxFiles: 2,
      otelEnvironment: { resourceAttributes: {}, serviceName: "t3code-two-host-test" } as never,
      otlpTracesUrl: undefined,
      otlpMetricsUrl: undefined,
      otlpLogsUrl: undefined,
      otlpTracesExport: { enabled: false, url: undefined } as never,
      otlpMetricsExport: { enabled: false, url: undefined } as never,
      otlpLogsExport: { enabled: false, url: undefined } as never,
      mode: "web",
      port: 0,
      host: undefined,
      cwd: baseDir,
      baseDir,
      staticDir: undefined,
      devUrl: undefined,
      devAllowedOrigins: [],
      noBrowser: true,
      startupPresentation: "browser",
      tailscaleServeEnabled: false,
      tailscaleServePort: 443,
      desktopBootstrapToken: undefined,
      autoBootstrapProjectFromCwd: false,
      logWebSocketEvents: false,
      stateDir,
      dbPath,
      keybindingsConfigPath: path.join(stateDir, "keybindings.json"),
      settingsPath: path.join(stateDir, "settings.json"),
      providerStatusCacheDir,
      worktreesDir,
      worktreeCheckoutCacheDir: path.join(providerStatusCacheDir, "worktree-checkouts"),
      workflowsDir: path.join(baseDir, "workflows"),
      attachmentsDir,
      browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
      environmentThemesDir,
      logsDir,
      serverLogPath: path.join(logsDir, "server.log"),
      serverTracePath: path.join(logsDir, "server.trace.ndjson"),
      providerLogsDir,
      providerEventLogPath: path.join(providerLogsDir, "events.log"),
      terminalLogsDir,
      anonymousIdPath: path.join(stateDir, "anonymous-id"),
      environmentIdPath: path.join(stateDir, "environment-id"),
      serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      secretsDir,
    };
  });

const bootHostRuntime = (
  spec: HostSpec,
  options?: {
    readonly startSupervision?: boolean;
    readonly startDelivery?: boolean;
    readonly recoverOnStartup?: boolean;
  },
): Effect.Effect<HostRuntime, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const shutdownSignal = yield* Deferred.make<void>();
    yield* Scope.addFinalizer(
      scope,
      Deferred.succeed(shutdownSignal, undefined).pipe(Effect.asVoid),
    );
    const adapter = yield* makeControllableAdapter(scope);
    const config = yield* makePersistentServerConfig(spec.baseDir, spec.dbPath);

    const layerConfig = Layer.succeed(ServerConfig.ServerConfig, config);
    const layerDatabase = SqlitePersistence.layerFromPath(spec.dbPath).pipe(
      Layer.provide(NodeServices.layer),
    );
    const layerEnv = Layer.mergeAll(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(spec.descriptor.environmentId),
          getDescriptor: Effect.succeed(spec.descriptor),
        }),
      ),
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(spec.descriptor.environmentId),
      }),
    );
    const layerManagedPolicy = ManagedPolicy.layerTest();
    const layerSettings = ServerSettings.layerTest({
      providerInstances: {
        [CODEX_INSTANCE_ID]: { driver: CODEX_DRIVER, enabled: true },
      },
      ...spec.settings,
    }).pipe(Layer.provide(layerManagedPolicy));
    const layerAdapters = ProviderAdapterRegistry.layerFromAdapters([adapter.adapter]);
    const layerProviders = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (empty) =>
        ProviderRegistry.ProviderRegistry.of({
          ...empty,
          getProviders: Effect.succeed([DEFAULT_PROVIDER]),
          refresh: () => Effect.succeed([DEFAULT_PROVIDER]),
          refreshInstance: () => Effect.succeed([DEFAULT_PROVIDER]),
          reloadSecretsAndRefresh: () => Effect.succeed([DEFAULT_PROVIDER]),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const layerStores = Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ProjectStore.layer,
      CommandReceiptStore.layer,
    ).pipe(Layer.provideMerge(layerDatabase));

    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: `two-host-${spec.descriptor.label}` },
      layerAdapters,
      {
        databaseLayer: layerDatabase,
        serverConfig: layerConfig,
        runEffectWorker: false,
        recoverOnStartup: options?.recoverOnStartup ?? false,
        threadGroupsEnabled: true,
        settings: {
          providerInstances: {
            [CODEX_INSTANCE_ID]: { driver: CODEX_DRIVER, enabled: true },
          },
          ...spec.settings,
        },
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    ).pipe(Layer.provide(layerEnv));

    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(layerOrchestrator),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(layerSettings),
      Layer.provideMerge(layerManagedPolicy),
      Layer.provideMerge(layerSecrets),
      Layer.provideMerge(layerEnv),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const layerLead = LeadSupervision.layer.pipe(Layer.provideMerge(layerThreads));
    const layerDelivery = SupervisorDelivery.layer.pipe(Layer.provideMerge(layerLead));
    const layerQuestionReactor = DelegatedTaskQuestionReactor.layer.pipe(
      Layer.provideMerge(layerDelivery),
    );

    const layerPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
      // Loopback test peers live on 127.0.0.1 so only `localhost` stands for self.
      Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
      Layer.provide(layerEnv),
      Layer.provide(layerDatabase),
      Layer.provide(layerSecrets),
      Layer.provide(layerSettings),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    // Wrap GitVcsDriver.pushCurrentBranch BEFORE layerMcpSupport and re-wire
    // SourceControlRepositoryService / ProjectCloneTracker over the spy so every push path counts.
    const layerSpyGitVcs = Layer.effect(
      GitVcsDriver.GitVcsDriver,
      Effect.gen(function* () {
        const realGit = yield* GitVcsDriver.GitVcsDriver;
        return GitVcsDriver.GitVcsDriver.of({
          ...realGit,
          pushCurrentBranch: (cwd, branch, opts) =>
            Ref.update(spec.counters.pushCalls, (n) => n + 1).pipe(
              Effect.andThen(realGit.pushCurrentBranch(cwd, branch, opts)),
            ),
        });
      }),
    ).pipe(
      Layer.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              VcsProcess.layer.pipe(Layer.provide(ProcessRunner.layer)),
              VcsProjectConfig.layer,
            ),
          ),
        ),
      ),
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
    );

    const layerMcpSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(layerSpyGitVcs),
      Layer.provideMerge(layerPeerLinks),
      Layer.provideMerge(layerQuestionReactor),
      Layer.provideMerge(layerProviders),
      Layer.provideMerge(layerAdapters),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );

    const layerSpyPullRequests = Layer.mergeAll(
      pullRequestServiceTestLayer({
        runAction: () =>
          Ref.update(spec.counters.mergeCalls, (n) => n + 1).pipe(Effect.as(undefined)),
      }),
      gitManagerTestLayer({}),
      WorkspaceFolders.layer,
    ).pipe(Layer.provideMerge(layerMcpSupport));

    const layerPullRequestServices = Layer.mergeAll(
      PullRequestReviewGuideService.layer.pipe(Layer.provide(PullRequestReviewGuides.layer)),
      PullRequestSyncReactor.layer,
    ).pipe(Layer.provideMerge(layerSpyPullRequests));

    const layerLocalSourceControlProviders = Layer.effect(
      SourceControlProviderRegistry.SourceControlProviderRegistry,
      Effect.map(SourceControlProviderRegistry.SourceControlProviderRegistry, (real) =>
        SourceControlProviderRegistry.SourceControlProviderRegistry.of({
          ...real,
          get: (kind) =>
            real.get(kind).pipe(
              Effect.map((provider) => ({
                ...provider,
                createRepository: ({ repository }) =>
                  Effect.succeed({
                    nameWithOwner: repository,
                    url: `file://${spec.baseDir}/probe-https.git`,
                    sshUrl: `file://${spec.baseDir}/probe-ssh.git`,
                  }),
              })),
            ),
        }),
      ),
    ).pipe(Layer.provideMerge(layerPullRequestServices));

    // Layer.fresh bypasses MemoMap reuse of the non-spy instances inside layerMcpToolkitSupport.
    const layerSpySourceControl = Layer.fresh(ProjectCloneTracker.layer).pipe(
      Layer.provideMerge(Layer.fresh(SourceControlRepositoryService.layer)),
      Layer.provideMerge(layerSpyGitVcs),
      Layer.provideMerge(layerLocalSourceControlProviders),
    );

    const layerProjectOrchestration = ProjectOrchestration.layer.pipe(
      Layer.provideMerge(layerSpySourceControl),
    );

    const layerMcp = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerPullRequestsToolkit,
      OrchestratorMcpService.layer,
    ).pipe(
      Layer.provide(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(layerProviders),
      Layer.provideMerge(layerAdapters),
      Layer.provideMerge(layerProjectOrchestration),
      Layer.fresh,
    );

    const built = yield* Layer.buildWithScope(layerMcp, scope).pipe(Effect.orDie);
    const runtime: HostRuntime = {
      scope,
      shutdownSignal,
      sql: Context.get(built, SqlClient.SqlClient),
      orchestrator: Context.get(built, Orchestrator.OrchestratorV2),
      eventSink: Context.get(built, EventSink.EventSinkV2),
      worker: Context.get(built, EffectWorker.OrchestrationEffectWorkerV2),
      projections: Context.get(built, ProjectionStore.ProjectionStoreV2),
      projects: Context.get(built, ProjectService.ProjectService),
      projectStore: Context.get(built, ProjectStore.ProjectStoreV2),
      threads: Context.get(built, ThreadManagement.ThreadManagementService),
      launch: Context.get(built, ThreadLaunch.ThreadLaunchService),
      search: Context.get(built, ThreadSearch.ThreadSearch),
      supervision: Context.get(built, LeadSupervision.LeadSupervision),
      delivery: Context.get(built, SupervisorDelivery.SupervisorDelivery),
      questionReactor: Context.get(
        built,
        DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor,
      ),
      links: Context.get(built, PeerLinks.PeerLinks),
      remote: Context.get(built, RemoteDelegation.RemoteDelegation),
      mcpService: Context.get(built, OrchestratorMcpService.OrchestratorMcpService),
      mcpServer: Context.get(built, McpServer.McpServer),
      settings: Context.get(built, ServerSettings.ServerSettingsService),
      repositories: Context.get(
        built,
        SourceControlRepositoryService.SourceControlRepositoryService,
      ),
      adapter,
    };

    if (options?.startSupervision !== false) {
      yield* runtime.supervision.start().pipe(Scope.provide(scope));
    }
    if (options?.startDelivery !== false) {
      yield* runtime.delivery.start().pipe(Scope.provide(scope));
    }
    return runtime;
  });

const makeManagedHost = (
  spec: HostSpec,
  initialOptions?: {
    readonly startSupervision?: boolean;
    readonly startDelivery?: boolean;
  },
): Effect.Effect<ManagedHost, never, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const initial = yield* bootHostRuntime(spec, initialOptions);
    const runtimeRef = yield* Ref.make(initial);

    yield* Effect.addFinalizer(() =>
      Ref.get(runtimeRef).pipe(Effect.flatMap((rt) => Scope.close(rt.scope, Exit.void))),
    );

    const runtime = () => Ref.get(runtimeRef);

    const restart: ManagedHost["restart"] = (options) =>
      Effect.gen(function* () {
        const prev = yield* Ref.get(runtimeRef);
        yield* Scope.close(prev.scope, Exit.void);
        const next = yield* bootHostRuntime(spec, options).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        yield* Ref.set(runtimeRef, next);
        return next;
      });

    const callTool: ManagedHost["callTool"] = (name, args, scope) =>
      runtime().pipe(
        Effect.flatMap((rt) =>
          rt.mcpServer
            .callTool({ name, arguments: args })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            ),
        ),
      );

    const createThread: ManagedHost["createThread"] = (input) =>
      Effect.gen(function* () {
        const rt = yield* runtime();
        yield* rt.orchestrator
          .dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(
              `cmd:create:${spec.descriptor.environmentId}:${input.threadId}`,
            ),
            threadId: input.threadId,
            projectId: input.projectId,
            title: input.title ?? `Thread ${input.threadId}`,
            modelSelection: DEFAULT_MODEL_SELECTION,
            runtimeMode: input.runtimeMode ?? "approval-required",
            interactionMode: input.interactionMode ?? "default",
            branch: input.branch ?? null,
            worktreePath: input.worktreePath ?? null,
            ...(input.linkOrigin === undefined ? {} : { linkOrigin: input.linkOrigin }),
          })
          .pipe(Effect.orDie);
        if (input.group !== undefined) {
          yield* rt.orchestrator
            .dispatch({
              type: "thread.group.set",
              commandId: CommandId.make(
                `cmd:group:${spec.descriptor.environmentId}:${input.threadId}`,
              ),
              threadId: input.threadId,
              group: input.group,
            })
            .pipe(Effect.orDie);
        }
      });

    const startActiveTurn: ManagedHost["startActiveTurn"] = (input) =>
      Effect.gen(function* () {
        const rt = yield* runtime();
        const holdHandle =
          input.hold === true ? yield* rt.adapter.holdThread(input.threadId) : null;
        const messageId = MessageId.make(
          input.messageId ?? `msg:active:${spec.descriptor.environmentId}:${input.threadId}`,
        );
        const beforeSeq =
          holdHandle !== null
            ? null
            : yield* rt.orchestrator.getLatestEventSequence().pipe(Effect.orDie);
        yield* rt.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(
              input.commandId ?? `cmd:active:${spec.descriptor.environmentId}:${input.threadId}`,
            ),
            threadId: input.threadId,
            messageId,
            text: input.text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.orDie);
        yield* rt.worker.drain().pipe(Effect.orDie);
        if (holdHandle !== null) {
          yield* holdHandle.awaitStarted;
        } else if (beforeSeq !== null) {
          yield* rt.orchestrator.streamDomainEventsFrom(beforeSeq).pipe(
            Stream.filter(
              (event) =>
                event.type === "run.updated" &&
                event.threadId === input.threadId &&
                event.payload.userMessageId === messageId &&
                (event.payload.status === "completed" ||
                  event.payload.status === "failed" ||
                  event.payload.status === "cancelled"),
            ),
            Stream.take(1),
            Stream.runDrain,
            Effect.orDie,
          );
        }
        const { runs } = yield* rt.projections
          .getThreadRecords(input.threadId, ["runs"])
          .pipe(Effect.orDie);
        const created = runs.findLast((r) => r.userMessageId === messageId);
        if (created === undefined) {
          return yield* Effect.die(`Expected run for message ${messageId} on ${input.threadId}`);
        }
        return created.id;
      });

    const seedPendingMessageQuestion: ManagedHost["seedPendingMessageQuestion"] = (input) =>
      Effect.gen(function* () {
        const rt = yield* runtime();
        const now = yield* DateTime.now;
        const nodeId = input.nodeId ?? NodeId.make(`node:q:${input.requestId}`);
        yield* rt.eventSink
          .write({
            events: [
              {
                id: EventId.make(`ev:node:${spec.descriptor.environmentId}:${input.requestId}`),
                type: "node.updated",
                threadId: input.threadId,
                nodeId,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId: input.threadId,
                  runId: null,
                  parentNodeId: null,
                  rootNodeId: nodeId,
                  kind: "user_input_request",
                  status: "waiting",
                  countsForRun: false,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: input.requestId,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
              {
                id: EventId.make(`ev:q:${spec.descriptor.environmentId}:${input.requestId}`),
                type: "runtime-request.updated",
                threadId: input.threadId,
                nodeId,
                occurredAt: now,
                payload: {
                  id: input.requestId,
                  nodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "user_input",
                  status: "pending",
                  responseCapability: { type: "message" },
                  createdAt: now,
                  resolvedAt: null,
                },
              },
              {
                id: EventId.make(`ev:item:${spec.descriptor.environmentId}:${input.requestId}`),
                type: "turn-item.updated",
                threadId: input.threadId,
                nodeId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`item:q:${spec.descriptor.environmentId}:${input.requestId}`),
                  threadId: input.threadId,
                  runId: null,
                  nodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 500,
                  status: "waiting",
                  title: "Question",
                  startedAt: now,
                  completedAt: null,
                  updatedAt: now,
                  type: "user_input_request",
                  requestId: input.requestId,
                  questions: [
                    {
                      id: "choice",
                      header: "Confirm",
                      question: input.question ?? "Which option should we take?",
                      options: [
                        { label: "Proceed", description: "Proceed with plan" },
                        { label: "Hold", description: "Hold for review" },
                      ],
                    },
                  ],
                },
              },
            ],
          })
          .pipe(Effect.orDie);
      });

    const makeThreadScope: ManagedHost["makeThreadScope"] = (threadId, opts) => ({
      environmentId: spec.descriptor.environmentId,
      requestNamespace: opts?.requestNamespace ?? `thread:${threadId}`,
      thread: {
        threadId,
        providerSessionId: `session:${spec.descriptor.environmentId}:${threadId}`,
        providerInstanceId: CODEX_INSTANCE_ID,
        subagent: opts?.subagent ?? false,
      },
      client: undefined,
      capabilities: new Set(["orchestration", "pull-requests"]),
      issuedAt: 1,
    });

    const makeControllerScope: ManagedHost["makeControllerScope"] = (access = "full-access") => ({
      environmentId: spec.descriptor.environmentId,
      requestNamespace: `client:controller:${access}`,
      thread: undefined,
      client: {
        sessionId: `controller-${spec.descriptor.environmentId}-${access}`,
        label: "PM Controller",
        access,
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    });

    const wakeMetrics: ManagedHost["wakeMetrics"] = (threadId) =>
      Effect.gen(function* () {
        const rt = yield* runtime();
        const deliveries = yield* rt.delivery.listDeliveries().pipe(Effect.orDie);
        // A queued cancellation also increments attempt_count. Count actual wake runs
        // across generations, including the cancelled run on the former lead.
        const [dispatches] = yield* rt.sql<{ count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs
          WHERE json_extract(payload_json, '$.userMessageId') LIKE 'message:supervisor-wake:%'
        `.pipe(Effect.orDie);
        const turns = yield* Ref.get(rt.adapter.capturedTurns);
        const scopedTurns =
          threadId === undefined ? turns : turns.filter((t) => t.threadId === threadId);
        return {
          admissionReceipts: deliveries.length,
          dispatchedWakes: dispatches!.count,
          providerTurns: scopedTurns.length,
          acknowledgedWakes: deliveries.filter((d) => d.state === "acknowledged").length,
          mergeCalls: yield* Ref.get(spec.counters.mergeCalls),
          pushCalls: yield* Ref.get(spec.counters.pushCalls),
        };
      });

    return {
      descriptor: spec.descriptor,
      dbPath: spec.dbPath,
      baseDir: spec.baseDir,
      counters: spec.counters,
      runtimeRef,
      runtime,
      restart,
      callTool,
      createThread,
      startActiveTurn,
      seedPendingMessageQuestion,
      makeThreadScope,
      makeControllerScope,
      wakeMetrics,
    };
  });

const seedProject = (host: ManagedHost, seed: HostProjectSeed) =>
  Effect.gen(function* () {
    const rt = yield* host.runtime();
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* rt.projectStore
      .apply({
        sequence: 0,
        eventId: EventId.make(`ev:project:${host.descriptor.environmentId}:${seed.id}`),
        aggregateKind: "project",
        aggregateId: seed.id,
        occurredAt: now,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: seed.id,
          title: seed.title,
          workspaceRoot: seed.workspaceRoot,
          defaultModelSelection: DEFAULT_MODEL_SELECTION,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      })
      .pipe(Effect.orDie);
  });

export interface TwoHostFixture {
  readonly rootDir: string;
  readonly hostA: ManagedHost;
  readonly hostB: ManagedHost;
  readonly hostBPeer: ServedPeer;
  readonly repos: {
    readonly projectA: string;
    readonly projectB: string;
    readonly projectC: string;
  };
}

/**
 * Boots two real, independent in-process orchestration hosts (`env-shuvdev` and `env-shuvbot`)
 * with independent on-disk SQLite databases (upstream + ForkMigrations 0001-0012), disposable
 * local Git repositories, and a real loopback HTTP/OAuth `/mcp` link via `PeerLinks.testkit.ts`.
 */
export const bootTwoHostFixture = (options?: {
  readonly linkAccess?: AuthMcpClientAccess;
  readonly startHostBDelivery?: boolean;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-two-host-supervision-" });

    const hostADir = path.join(rootDir, "host-a");
    const hostBDir = path.join(rootDir, "host-b");
    const repoA = path.join(hostADir, "repos", "project-a");
    const repoB = path.join(hostBDir, "repos", "project-b");
    const repoC = path.join(hostBDir, "repos", "project-c");

    yield* initDisposableGitRepo(repoA, "Project A — Host A local workspace");
    yield* initDisposableGitRepo(repoB, "Project B — Host B shared read-only researcher");
    yield* initDisposableGitRepo(repoC, "Project C — Host B isolated writer");

    const hostACounters: HostCounters = {
      mergeCalls: yield* Ref.make(0),
      pushCalls: yield* Ref.make(0),
    };
    const hostBCounters: HostCounters = {
      mergeCalls: yield* Ref.make(0),
      pushCalls: yield* Ref.make(0),
    };

    const hostA = yield* makeManagedHost({
      descriptor: HOST_A_DESCRIPTOR,
      baseDir: hostADir,
      dbPath: path.join(hostADir, "userdata", "statev2.sqlite"),
      counters: hostACounters,
    });
    const hostB = yield* makeManagedHost(
      {
        descriptor: HOST_B_DESCRIPTOR,
        baseDir: hostBDir,
        dbPath: path.join(hostBDir, "userdata", "statev2.sqlite"),
        settings: {
          projectSettingsOverrides: {
            [PROJECT_B_ID]: {
              defaultRuntimeMode: "approval-required",
            },
            [PROJECT_C_ID]: {
              defaultRuntimeMode: "approval-required",
            },
          },
        },
        counters: hostBCounters,
      },
      { startDelivery: options?.startHostBDelivery ?? true },
    );

    yield* seedProject(hostA, { id: PROJECT_A_ID, title: "Project A", workspaceRoot: repoA });
    yield* seedProject(hostB, {
      id: PROJECT_B_ID,
      title: "Project B Research",
      workspaceRoot: repoB,
    });
    yield* seedProject(hostB, {
      id: PROJECT_C_ID,
      title: "Project C Writer",
      workspaceRoot: repoC,
    });

    // Forward every real MCP tool on Host B's loopback HTTP/OAuth endpoint through `hostB.runtimeRef`,
    // so Host B restarts keep the exact same OAuth session, URL, and `linkOrigin.sessionId`.
    const layerHostBForwardedTools = Layer.effectDiscard(
      Effect.gen(function* () {
        const outerServer = yield* McpServer.McpServer;
        const initialHostB = yield* hostB.runtime();
        for (const entry of initialHostB.mcpServer.tools) {
          // oxlint-disable-next-line t3code/no-raw-mcp-registration -- forwards through McpHttpServer-registered tools on the live Host B runtime.
          yield* outerServer.addTool({
            tool: entry.tool,
            annotations: entry.annotations,
            handle: (payload) =>
              Effect.withFiber((fiber) => {
                const scope = Context.getOrUndefined(
                  fiber.context,
                  McpInvocationContext.McpInvocationContext,
                );
                const client =
                  Context.getOrUndefined(fiber.context, McpSchema.McpServerClient) ?? mcpClient;
                if (scope === undefined) {
                  return Effect.fail(
                    new McpSchema.InternalError({ message: "Missing McpInvocationContext." }),
                  );
                }
                const isInternalError = Schema.is(McpSchema.InternalError);
                const isInvalidParams = Schema.is(McpSchema.InvalidParams);
                return hostB.runtime().pipe(
                  Effect.flatMap((liveHostB) =>
                    liveHostB.mcpServer
                      .callTool({
                        name: entry.tool.name,
                        arguments:
                          typeof payload === "object" && payload !== null && !Array.isArray(payload)
                            ? (payload as Record<string, unknown>)
                            : {},
                      })
                      .pipe(
                        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
                        Effect.provideService(McpSchema.McpServerClient, client),
                        Effect.mapError((error) =>
                          isInternalError(error) || isInvalidParams(error)
                            ? error
                            : new McpSchema.InternalError({ message: error.message }),
                        ),
                        Effect.raceFirst(
                          Deferred.await(liveHostB.shutdownSignal).pipe(
                            Effect.andThen(
                              Effect.fail(
                                new McpSchema.InternalError({
                                  message: "Host B restarted while handling MCP request.",
                                }),
                              ),
                            ),
                          ),
                        ),
                      ),
                  ),
                );
              }),
          });
        }
      }),
    );

    const hostBPeer = yield* servePeer(HOST_B_DESCRIPTOR, layerHostBForwardedTools);

    // Link Host A -> Host B over real loopback HTTP + OAuth `/mcp`.
    const hostARt = yield* hostA.runtime();
    yield* linkTo(hostARt.links, hostBPeer, options?.linkAccess ?? "approval-required");

    // Seed Host A: PM lead P (gen 1, approval-required) + local adopted worker with shared ID.
    yield* hostA.createThread({
      threadId: PM_THREAD_ID,
      projectId: PROJECT_A_ID,
      title: "PM Lead P",
      runtimeMode: "approval-required",
      worktreePath: repoA,
    });
    yield* hostA.createThread({
      threadId: SHARED_WORKER_THREAD_ID,
      projectId: PROJECT_A_ID,
      title: "Host A Local Worker",
      runtimeMode: "approval-required",
      worktreePath: repoA,
    });
    yield* hostARt.supervision
      .dispatch({
        type: "lead.bind",
        commandId: CommandId.make("cmd:seed:bind-pm"),
        lead: PM_LEAD_REF,
        role: "pm",
        expectedGeneration: null,
        expectedThread: null,
        target: { environmentId: HOST_A_ENV, projectId: PROJECT_A_ID, threadId: PM_THREAD_ID },
      })
      .pipe(Effect.orDie);
    yield* hostARt.supervision
      .dispatch({
        type: "supervision.reparent",
        commandId: CommandId.make("cmd:seed:adopt-host-a-worker"),
        child: {
          kind: "worker",
          environmentId: HOST_A_ENV,
          projectId: PROJECT_A_ID,
          threadId: SHARED_WORKER_THREAD_ID,
        } satisfies SupervisedSubject,
        expectedParent: null,
        expectedRevision: NonNegativeInt.make(0),
        parent: PM_LEAD_REF,
      })
      .pipe(Effect.orDie);

    // Seed Host B: Lead L (gen 1), rotation target g2, nested Lead N, unfenced user thread, and shared-ID worker.
    const hostBRt = yield* hostB.runtime();
    yield* hostB.createThread({
      threadId: HOST_B_LEAD_G1_THREAD_ID,
      projectId: PROJECT_C_ID,
      title: "Host B Lead L (g1)",
      runtimeMode: "approval-required",
      worktreePath: repoC,
    });
    yield* hostB.createThread({
      threadId: HOST_B_LEAD_G2_THREAD_ID,
      projectId: PROJECT_C_ID,
      title: "Host B Lead L (g2)",
      runtimeMode: "approval-required",
      worktreePath: repoC,
    });
    yield* hostB.createThread({
      threadId: HOST_B_SUBLEAD_THREAD_ID,
      projectId: PROJECT_B_ID,
      title: "Host B Nested Lead N",
      runtimeMode: "approval-required",
      worktreePath: repoB,
    });
    yield* hostB.createThread({
      threadId: HOST_B_UNFENCED_USER_THREAD_ID,
      projectId: PROJECT_C_ID,
      title: "Unfenced Host B User Thread",
      runtimeMode: "approval-required",
      worktreePath: repoC,
    });
    yield* hostB.createThread({
      threadId: SHARED_WORKER_THREAD_ID,
      projectId: PROJECT_C_ID,
      title: "Host B Shared-ID Worker",
      runtimeMode: "approval-required",
      worktreePath: repoC,
      group: {
        id: "grp-release" as never,
        name: "Release",
        icon: { kind: "lucide", name: "folder", color: "blue" },
      },
    });
    yield* hostBRt.supervision
      .dispatch({
        type: "lead.bind",
        commandId: CommandId.make("cmd:seed:bind-host-b-lead"),
        lead: HOST_B_LEAD_REF,
        role: "lead",
        expectedGeneration: null,
        expectedThread: null,
        target: {
          environmentId: HOST_B_ENV,
          projectId: PROJECT_C_ID,
          threadId: HOST_B_LEAD_G1_THREAD_ID,
        },
      })
      .pipe(Effect.orDie);
    yield* hostBRt.supervision
      .dispatch({
        type: "lead.bind",
        commandId: CommandId.make("cmd:seed:bind-host-b-sublead"),
        lead: HOST_B_SUBLEAD_REF,
        role: "lead",
        expectedGeneration: null,
        expectedThread: null,
        target: {
          environmentId: HOST_B_ENV,
          projectId: PROJECT_B_ID,
          threadId: HOST_B_SUBLEAD_THREAD_ID,
        },
      })
      .pipe(Effect.orDie);

    return {
      rootDir,
      hostA,
      hostB,
      hostBPeer,
      repos: {
        projectA: repoA,
        projectB: repoB,
        projectC: repoC,
      },
    } satisfies TwoHostFixture;
  });

export const extractCallToolJson = (result: McpSchema.CallToolResult): Record<string, unknown> => {
  if (result.structuredContent !== undefined && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const textBlock = result.content.find(
    (item): item is { readonly type: "text"; readonly text: string } => item.type === "text",
  );
  if (textBlock === undefined) {
    throw new Error(`Expected text/structured content in tool result: ${JSON.stringify(result)}`);
  }
  return JSON.parse(textBlock.text) as Record<string, unknown>;
};

export const makePullRequestLink = (input: {
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
  readonly mergedAt?: string | null;
}) => ({
  host: "github.com",
  repository: "shuv1337/s2code",
  number: input.number,
  url: `https://github.com/shuv1337/s2code/pull/${input.number}`,
  source: "manual" as const,
  linkedAt: IsoDateTime.make("2026-12-30T00:00:00.000Z"),
  stack: null,
  snapshot: {
    state: input.state,
    title: `PR #${input.number}`,
    headBranch: `feat/pr-${input.number}`,
    baseBranch: "main",
    isDraft: false,
    updatedAt: IsoDateTime.make(input.updatedAt ?? "2026-12-30T00:05:00.000Z"),
    syncedAt: IsoDateTime.make(input.updatedAt ?? "2026-12-30T00:05:00.000Z"),
    closedAt: input.state === "closed" ? IsoDateTime.make("2026-12-30T00:05:00.000Z") : null,
    mergedAt:
      input.mergedAt !== undefined
        ? input.mergedAt === null
          ? null
          : IsoDateTime.make(input.mergedAt)
        : input.state === "merged"
          ? IsoDateTime.make("2026-12-30T00:05:00.000Z")
          : null,
  },
});
