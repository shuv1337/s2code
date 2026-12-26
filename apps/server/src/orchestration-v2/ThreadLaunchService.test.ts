import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  ScheduledTaskId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ThreadTitleRegeneration from "./ThreadTitleRegenerationService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { vi } from "@effect/vitest";
import type { ServerProvider } from "@t3tools/contracts/server";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const projectIdWithReplay = ProjectId.make("project:launch-test");
const modelSelectionWithReplay = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelectionWithReplay.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectIdWithReplay,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelectionWithReplay,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerDb = SqlitePersistence.layerMemory;
  const layerConfig = ServerConfig.layerTest(options.workspaceRoot, {
    prefix: "t3-launch-test-",
  }).pipe(Layer.provide(layerNode));
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provide(layerNode),
  );
  const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode))),
    Layer.provide(layerConfig),
    Layer.provide(layerNode),
  );
  const layerGitWorkflow = GitWorkflow.layerGitOnly.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(layerGit),
    Layer.provide(layerVcsDriverRegistry),
    Layer.provide(layerNode),
  );
  const layerTerminalManager = Layer.effect(
    TerminalManager.TerminalManager,
    Effect.flatMap(ServerConfig.ServerConfig, (config) =>
      TerminalManager.makeWithOptions({
        logsDir: config.terminalLogsDir,
        ptyAdapter: { spawn: () => Effect.die("unused pty") },
      }),
    ),
  ).pipe(Layer.provide(ProcessRunner.layer), Layer.provide(layerConfig), Layer.provide(layerNode));
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDb));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(layerDb),
  );
  const layerThreadManagement = Layer.fresh(ThreadManagement.layer).pipe(
    Layer.provide(Layer.mergeAll(layerOrchestrator, layerServerSettings, layerReceipts)),
  );
  const layerWorktreeSetup = WorktreeSetupTracker.layer;
  const layerExternal = Layer.mergeAll(
    layerWorktreeSetup,
    layerGit,
    layerGitWorkflow,
    layerCheckpointStore,
    layerTerminalManager,
    layerServerSettings,
    ProviderRegistry.layerEmpty,
    Layer.succeed(ProjectCloneTracker.ProjectCloneTracker, {
      start: () => Effect.die("unused"),
      cancel: () => Effect.succeed(false),
      retry: () => Effect.succeed(false),
      discard: () => Effect.void,
      get: () => Effect.succeed(null),
      stream: Stream.empty,
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(id === projectIdWithReplay ? Option.some(project) : Option.none()),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: (input) => {
        setupCalls.push(input);
        return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
      },
    }),
    Layer.succeed(TextGeneration.TextGeneration, {
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
      generateBranchName:
        options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
    }),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.provide(layerGit), Layer.orDie),
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      relocateScratchProject: Effect.die("unused"),
      ensureScratchProject: Effect.die("unused"),
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
      createNamedProject: () => Effect.die("unused"),
    }),
  );
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternal,
        layerThreadManagement,
        layerReceipts,
        layerProjections,
        IdAllocator.layer,
      ).pipe(Layer.provideMerge(layerNode)),
    ),
  );
  return {
    setupCalls,
    layer: Layer.mergeAll(
      layerLaunch,
      layerThreadManagement,
      layerOutbox,
      layerOrchestrator,
      layerExternal,
    ).pipe(Layer.provideMerge(layerNode)),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInputWithReplay(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId: projectIdWithReplay,
    title: "New thread",
    modelSelection: modelSelectionWithReplay,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

const preparationSettledWithReplay = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInputWithReplay({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId: projectIdWithReplay,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettledWithReplay(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInputWithReplay({
          command: "command:launch:narrowed-retry",
          thread: "thread:narrowed",
        }),
      );
      const failed = yield* launches
        .launch({
          ...launchInputWithReplay({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInputWithReplay({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId: projectIdWithReplay,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId: projectIdWithReplay,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInputWithReplay({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettledWithReplay(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId: projectIdWithReplay,
              title: "Asker",
              modelSelection: modelSelectionWithReplay,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInputWithReplay({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal(
              (yield* preparationSettledWithReplay(below.threadId)).runs[0]?.status,
              "failed",
            );
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInputWithReplay({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettledWithReplay(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInputWithReplay({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal(
        (yield* preparationSettledWithReplay(limited.threadId)).runs[0]?.status,
        "starting",
      );
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInputWithReplay({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal(
        (yield* preparationSettledWithReplay(full.threadId)).runs[0]?.status,
        "starting",
      );
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInputWithReplay({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId: projectIdWithReplay,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("leaves delegated tasks out of the top-level project list", () =>
  withGitRepo("launch-list-filter-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = yield* launches.launch(
        launchInputWithReplay({
          command: "command:list:parent",
          thread: "thread:list-parent",
          message: "Hi",
        }),
      );
      const firstRun = (yield* threads.getThreadProjection(parent.threadId)).runs[0]!;
      yield* threads.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:list:delegate"),
        parentThreadId: parent.threadId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Subtask",
        modelSelection: modelSelectionWithReplay,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const listed = yield* threads.listProjectThreads({
        projectId: projectIdWithReplay,
        includeSubagents: false,
      });
      assert.deepEqual(
        listed.map((row) => row.id),
        [parent.threadId],
      );
    }).pipe(Effect.provide(fixture.layer));
  }),
);

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;

const adapter = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const claudeAdapter = {
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly closeTerminal?: TerminalManager.TerminalManager["Service"]["close"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  /** Defaults to a project that tracks no repository, so worktrees are single checkouts. */
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateTitle?: TextGeneration.TextGeneration["Service"]["generateThreadTitle"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly getLaunchSettings?: ServerSettings.ServerSettingsService["Service"]["getSettings"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerProviderRegistry = ProviderRegistryMock.layer(options.providers);
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
    Layer.provide(layerProviderRegistry),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const closeTerminal = vi.fn(options.closeTerminal ?? (() => Effect.void));
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const generateThreadTitle = vi.fn(
    options.generateTitle ?? (() => Effect.succeed({ title: "Generated title" })),
  );
  const layerExternalServices = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: closeTerminal }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die("unused"),
      bootstrap: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      finishClone: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
      listPage: () => Effect.die("unused"),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die("unused"),
      snapshot: Effect.die("unused"),
      getShell: () => Effect.die("unused"),
      listShells: () => Effect.die("unused"),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: runSetup,
    }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle,
      generateBranchName,
    }),
    layerServerSettings,
    layerProviderRegistry,
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: ((command) =>
                interceptDispatch(command, threads.dispatch)) as typeof threads.dispatch,
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerOrchestrator,
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        IdAllocator.layer,
        options.getLaunchSettings === undefined
          ? Layer.empty
          : Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: options.getLaunchSettings,
            }),
      ),
    ),
  );
  const layerProjectedProjects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (requestedProjectId) =>
      Effect.succeed(
        requestedProjectId === projectId
          ? Option.some({
              projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: project.defaultModelSelection,
              defaultThreadEnvMode: null,
              hasCustomTitle: false,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: project.scripts,
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              deletedAt: project.deletedAt,
            })
          : Option.none(),
      ),
  });
  const layerTitleRegeneration = Layer.fresh(ThreadTitleRegeneration.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerThreadManagement,
        layerProjectedProjects,
        layerExternalServices,
        NodeServices.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerTitleRegeneration,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ).pipe(Layer.provideMerge(NodeCrypto.layer)),
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    generateThreadTitle,
    runSetup,
    closeTerminal,
  };
}

function launchInput(input: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) {
  return {
    commandId: CommandId.make(input.command),
    ...(input.thread === undefined ? {} : { threadId: ThreadId.make(input.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    workspaceStrategy: input.workspace ?? { type: "root" as const },
    ...(input.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${input.message}:id`),
            text: input.message,
            attachments: [],
          },
        }),
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
}

it.effect.each(["a launch", "an unbound automation"] as const)(
  "starts %s on a pooled peer when its instance is auto-disabled for quota",
  (entry) => {
    const spare = { ...modelSelection, instanceId: ProviderInstanceId.make("codex_spare") };
    const pooled = { driver: adapter.driver, disableOnUsageLimit: true };
    const harness = makeHarness({
      adapters: [adapter, { ...adapter, instanceId: spare.instanceId }],
      serverSettings: {
        providerInstances: {
          [modelSelection.instanceId]: {
            ...pooled,
            enabled: false,
            usageLimitDisabled: { at: "2026-11-02T00:00:00.000Z", message: "Usage limit reached." },
          },
          [spare.instanceId]: { ...pooled, enabled: true },
        },
      },
      providers: [
        {
          instanceId: spare.instanceId,
          driver: adapter.driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-02T00:00:00.000Z",
          models: [{ slug: spare.model, name: "Codex", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
      ],
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
        ),
      ),
    );
    return Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      let threadId: ThreadId;
      if (entry === "a launch") {
        threadId = (yield* launches.launch(
          launchInput({ command: "command:spent", thread: "thread:spent", message: "Start" }),
        )).threadId;
      } else {
        const { task } = yield* tasks.upsert({
          id: ScheduledTaskId.make("scheduled-task:spent"),
          title: "Nightly audit",
          prompt: "Audit the build.",
          enabled: false,
          schedule: { type: "interval", everyMs: 3_600_000 },
          projectId,
          threadId: null,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "user",
          creationSource: "web",
        });
        const result = yield* tasks.runNow({ id: task.id });
        assert.equal(result.task.lastRunStatus, "succeeded");
        // The stored selection still seeds the next run, once the quota is back.
        assert.deepStrictEqual(result.task.modelSelection, modelSelection);
        threadId = result.threadId!;
      }
      const projection = yield* threads.getThreadProjection(threadId);
      assert.deepStrictEqual(projection.thread.modelSelection, spare);
      assert.deepStrictEqual(
        projection.runs.map((run) => run.providerInstanceId),
        [spare.instanceId],
      );
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

const spare = { ...modelSelection, instanceId: ProviderInstanceId.make("codex_spare") };
const claudeSpare = {
  ...claudeModelSelection,
  instanceId: ProviderInstanceId.make("claude_spare"),
};

/**
 * Codex instances `codex` and `codex_spare` at the given usage, pooled unless `pooled` is false.
 * With `claudeUsedPercent`, `claudeAgent` and `claude_spare` form a second pool at that usage.
 */
function poolHarness(usedPercent: {
  readonly codex: number;
  readonly spare: number;
  readonly pooled?: boolean;
  readonly claudeUsedPercent?: number;
  /** `codex_spare` advertises only this model instead. */
  readonly spareModel?: string;
  readonly modelAliases?: NonNullable<HarnessOptions["serverSettings"]>["modelAliases"];
}) {
  const member = (
    selection: { readonly instanceId: ProviderInstanceId; readonly model: string },
    driver: ProviderDriverKind,
    used: number,
  ) => ({
    instanceId: selection.instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready" as const,
    auth: { status: "authenticated" as const },
    checkedAt: "2026-11-02T00:00:00.000Z",
    models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-11-02T00:00:00.000Z",
      windows: [{ id: "five_hour", kind: "session" as const, label: "Session", usedPercent: used }],
    },
  });
  const pooledAs = (driver: ProviderDriverKind) => ({
    driver,
    disableOnUsageLimit: usedPercent.pooled !== false,
    enabled: true,
  });
  const claude = usedPercent.claudeUsedPercent;
  return makeHarness({
    adapters: [
      adapter,
      { ...adapter, instanceId: spare.instanceId },
      ...(claude === undefined
        ? []
        : [claudeAdapter, { ...claudeAdapter, instanceId: claudeSpare.instanceId }]),
    ],
    serverSettings: {
      ...(usedPercent.modelAliases === undefined
        ? {}
        : { modelAliasesEnabled: true, modelAliases: usedPercent.modelAliases }),
      providerInstances: {
        [modelSelection.instanceId]: pooledAs(adapter.driver),
        [spare.instanceId]: pooledAs(adapter.driver),
        ...(claude === undefined
          ? {}
          : {
              [claudeModelSelection.instanceId]: pooledAs(claudeAdapter.driver),
              [claudeSpare.instanceId]: pooledAs(claudeAdapter.driver),
            }),
      },
    },
    providers: [
      member(modelSelection, adapter.driver, usedPercent.codex),
      member(
        { ...spare, model: usedPercent.spareModel ?? spare.model },
        adapter.driver,
        usedPercent.spare,
      ),
      ...(claude === undefined
        ? []
        : [
            member(claudeModelSelection, claudeAdapter.driver, claude),
            member(claudeSpare, claudeAdapter.driver, claude),
          ]),
    ],
  });
}

it.effect("launches an alias on the pool's best seat and keeps it on the next turn", () => {
  const harness = poolHarness({
    codex: 50,
    spare: 10,
    modelAliases: [{ name: "fast", candidates: [modelSelection] }],
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const request = launchInput({
      command: "command:alias",
      thread: "thread:alias",
      message: "Start",
    });
    const launched = yield* launches.launch({
      ...request,
      modelSelection: { ...modelSelection, instanceId: ProviderInstanceId.make("unconfigured") },
      initialMessage: { text: "Start", attachments: [], modelAlias: "fast" },
    });
    assert.deepStrictEqual(launched.projection.thread.modelSelection, spare);
    assert.equal(launched.projection.thread.modelRouting?.alias, "fast");
    assert.equal(launched.projection.thread.modelRouting?.rationale, "First choice.");
    assert.deepStrictEqual(
      launched.projection.runs.map((run) => run.modelSelection),
      [spare],
    );
    assert.deepStrictEqual(
      launched.projection.runs[0]?.modelRouting,
      launched.projection.thread.modelRouting,
    );
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:alias:next"),
      threadId: launched.threadId,
      messageId: MessageId.make("message:alias:next"),
      text: "Next turn",
      attachments: [],
      modelAlias: "fast",
      modelSelection,
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const projection = yield* threads.getThreadProjection(launched.threadId);
    assert.deepStrictEqual(
      projection.runs.map((run) => run.modelSelection),
      [spare, spare],
    );
    assert.equal(projection.runs[1]?.modelRouting?.rationale, "Kept on current seat.");
  }).pipe(Effect.provide(harness.layer));
});

const launchedInstance = (
  name: string,
  options: {
    readonly namedInstance?: { readonly allowPoolFailover: boolean };
    readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  } = {},
) =>
  Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch({
      ...launchInput({ command: `command:${name}`, thread: `thread:${name}`, message: "Start" }),
      ...(options.modelSelection === undefined ? {} : { modelSelection: options.modelSelection }),
      ...(options.namedInstance === undefined ? {} : { namedInstance: options.namedInstance }),
    });
    const projection = yield* threads.getThreadProjection(threadId);
    return projection.runs[0]?.providerInstanceId;
  });

it.effect("starts a pooled thread on the member with the most headroom and keeps it there", () => {
  const harness = poolHarness({ codex: 80, spare: 10 });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { threadId } = yield* launches.launch(
      launchInput({ command: "command:pool-start", thread: "thread:pool-start", message: "Start" }),
    );
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:pool-start:follow-up"),
      threadId,
      messageId: MessageId.make("message:pool-start:follow-up"),
      createdBy: "user",
      creationSource: "web",
      text: "Next",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      modelSelection,
    });
    const projection = yield* threads.getThreadProjection(threadId);
    // A later turn naming another member without an explicit pick stays on the placed seat.
    assert.deepStrictEqual(
      projection.runs.map((run) => run.providerInstanceId),
      [spare.instanceId, spare.instanceId],
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("rotates unnamed thread starts among pool members tied for the most headroom", () =>
  Effect.gen(function* () {
    const started = [
      yield* launchedInstance("tie-1"),
      yield* launchedInstance("tie-2"),
      yield* launchedInstance("tie-3"),
    ];
    assert.deepStrictEqual(
      [...new Set(started)].toSorted(),
      [modelSelection.instanceId, spare.instanceId].toSorted(),
    );
    assert.notStrictEqual(started[0], started[1]);
    assert.notStrictEqual(started[1], started[2]);
  }).pipe(Effect.provide(poolHarness({ codex: 30, spare: 30 }).layer)),
);

it.effect("starts a pooled thread only on a member that has its model", () =>
  Effect.gen(function* () {
    assert.strictEqual(yield* launchedInstance("model-filter"), modelSelection.instanceId);
  }).pipe(Effect.provide(poolHarness({ codex: 80, spare: 10, spareModel: "gpt-5.5" }).layer)),
);

it.effect("starts a named pool instance as asked, though another has more headroom", () =>
  Effect.gen(function* () {
    assert.strictEqual(
      yield* launchedInstance("named", { namedInstance: { allowPoolFailover: false } }),
      modelSelection.instanceId,
    );
  }).pipe(Effect.provide(poolHarness({ codex: 80, spare: 10 }).layer)),
);

it.effect("refuses a named instance that is out of quota, naming it and why", () => {
  const harness = poolHarness({ codex: 100, spare: 10 });
  return Effect.gen(function* () {
    const failure = yield* launchedInstance("named-spent", {
      namedInstance: { allowPoolFailover: false },
    }).pipe(Effect.flip);
    assert.strictEqual(failure._tag, "ThreadManagementProviderInstanceUnavailableError");
    assert.strictEqual(
      failure.message,
      'Requested provider instance "codex" is out of quota for gpt-5.1-codex; pass allowPoolFailover: true to use another pool instance.',
    );
    const threads = yield* ThreadManagement.ThreadManagementService;
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:named-spent")));
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "moves a named instance that is out of quota to its pool only when failover is allowed",
  () =>
    Effect.gen(function* () {
      assert.strictEqual(
        yield* launchedInstance("named-failover", { namedInstance: { allowPoolFailover: true } }),
        spare.instanceId,
      );
    }).pipe(Effect.provide(poolHarness({ codex: 100, spare: 10 }).layer)),
);

it.effect(
  "refuses a named instance outside any pool without promising a pool, even with failover",
  () =>
    Effect.gen(function* () {
      const failure = yield* launchedInstance("unpooled-failover", {
        namedInstance: { allowPoolFailover: true },
      }).pipe(Effect.flip);
      assert.strictEqual(
        failure.message,
        'Requested provider instance "codex" is out of quota for gpt-5.1-codex.',
      );
    }).pipe(Effect.provide(poolHarness({ codex: 100, spare: 10, pooled: false }).layer)),
);

it.effect("rotates each pool's tied members on its own when starts alternate between pools", () =>
  Effect.gen(function* () {
    const started = yield* Effect.forEach(
      [modelSelection, claudeModelSelection, modelSelection, claudeModelSelection],
      (selection, index) => launchedInstance(`interleaved-${index}`, { modelSelection: selection }),
    );
    // A turn shared across pools would land each pool on the same member twice.
    assert.deepStrictEqual(
      [started[0], started[2]].toSorted(),
      [modelSelection.instanceId, spare.instanceId].toSorted(),
    );
    assert.deepStrictEqual(
      [started[1], started[3]].toSorted(),
      [claudeModelSelection.instanceId, claudeSpare.instanceId].toSorted(),
    );
  }).pipe(Effect.provide(poolHarness({ codex: 30, spare: 30, claudeUsedPercent: 30 }).layer)),
);

it.effect("a retried launch keeps the instance its committed thread started on", () =>
  Effect.gen(function* () {
    // Moves the tied pool's next turn off `codex`.
    assert.strictEqual(yield* launchedInstance("before-retry"), modelSelection.instanceId);
    const threads = yield* ThreadManagement.ThreadManagementService;
    // The launch's thread was created on `codex`, then its first message was lost.
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make("command:retried"),
      threadId: ThreadId.make("thread:retried"),
      projectId,
      title: "New thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    assert.strictEqual(yield* launchedInstance("retried"), modelSelection.instanceId);
  }).pipe(Effect.provide(poolHarness({ codex: 30, spare: 30 }).layer)),
);

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.effect("replays an accepted launch receipt after rebuilding the destination runtime", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const databaseLayer = Layer.succeedContext(database);
      const { threadId: _unusedThreadId, ...input } = launchInput({
        command: "command:launch:restart-receipt",
        thread: "unused",
        message: "Only once across restart",
      });
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const launched = yield* launches.launch(input);
          yield* threads.streamStoredEventsFrom({ threadId: launched.threadId }).pipe(
            Stream.filter(
              (stored) =>
                stored.commandId === CommandId.make(`${input.commandId}:release`) &&
                stored.event.type === "run.updated",
            ),
            Stream.runHead,
          );
          return launched;
        }).pipe(Effect.provide(makeHarness({ databaseLayer }).layer)),
      );
      const after = makeHarness({ databaseLayer });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const retry = yield* launches.launch(input);
        assert.isTrue(retry.resumed);
        assert.equal(retry.threadId, first.threadId);
        assert.equal(retry.projection.messages.length, 1);
        assert.equal(retry.projection.runs.length, 1);
        assert.equal(retry.projection.messages[0]?.id, first.projection.messages[0]?.id);
        assert.equal(retry.projection.runs[0]?.id, first.projection.runs[0]?.id);
        assert.equal(after.runSetup.mock.calls.length, 0);
      }).pipe(Effect.provide(after.layer));
    }),
  ),
);

// A project whose approved layout command leaves a line in `ran` each time it runs.
const withLayoutProject = <A, E>(
  test: (context: {
    readonly ran: Effect.Effect<string>;
    readonly harness: ReturnType<typeof makeHarness>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
  options: Omit<HarnessOptions, "taskFolders"> = {},
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-launch-layout-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(layerGit),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const tmp = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    const ran = path.join(tmp, "ran");
    yield* fileSystem.makeDirectory(shop);
    for (const args of [
      ["init", "-b", "main"],
      ["config", "user.email", "launch@example.test"],
      ["config", "user.name", "Launch"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd: shop, args });
    }
    yield* fileSystem.writeFileString(
      path.join(shop, "t3.json"),
      JSON.stringify({
        worktreeLayout: {
          create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
        },
      }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      // The one service the approval was recorded with, not a second one with its own records.
      const harness = makeHarness({
        ...options,
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fileSystem.readFileString(ran).pipe(Effect.orElseSucceed(() => "")),
        harness,
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, layerGit)), Effect.scoped);
};

it.live(
  "a thread started through a link below full access gets no worktree from a project's layout command",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = Effect.fnUntraced(function* (
          name: string,
          access: "full-access" | "auto-accept-edits",
        ) {
          const launched = yield* launches.launch({
            ...launchInput({
              command: `launch:${name}`,
              thread: `thread:${name}`,
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: `feature/${name}` },
            }),
            createdBy: "agent",
            creationSource: "mcp",
            linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop", access },
          });
          return yield* preparationSettled(launched.threadId);
        });

        const limited = yield* launch("limited", "auto-accept-edits");
        assert.equal(limited.runs[0]?.status, "failed");
        assert.isNull(limited.thread.worktreePath);
        assert.equal(yield* ran, "");

        // Preparing the same run again reads the link from the thread, not from a request.
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* launches.retryPreparation({
          commandId: CommandId.make("launch:limited:retry"),
          threadId: limited.thread.id,
          runId: limited.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId: limited.thread.id }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              (stored.commandId?.endsWith(":release") === true ||
                stored.event.payload.status === "failed"),
          ),
          Stream.take(2),
          Stream.runDrain,
        );
        assert.equal(yield* ran, "");

        // A first message sent into an empty thread the link started names no link; the
        // thread's own link still decides.
        const emptyThreadId = ThreadId.make("thread:limited-empty");
        yield* threads.dispatch({
          type: "thread.create",
          commandId: CommandId.make("launch:limited-empty:create"),
          threadId: emptyThreadId,
          projectId,
          title: "Linked",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          linkOrigin: {
            sessionId: "mcp-session:linked",
            label: "Linked laptop",
            access: "auto-accept-edits",
          },
        });
        yield* launches.launch({
          ...launchInput({
            command: "launch:limited-empty",
            thread: emptyThreadId,
            message: "Start",
            workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-empty" },
          }),
          reuseExistingThread: true,
        });
        const reused = yield* preparationSettled(emptyThreadId);
        assert.equal(reused.runs[0]?.status, "failed");
        assert.isNull(reused.thread.worktreePath);
        assert.equal(yield* ran, "");

        const full = yield* launch("full", "full-access");
        assert.equal(full.runs[0]?.status, "starting");
        assert.equal(yield* ran, "create\n");
      }),
    ),
);
