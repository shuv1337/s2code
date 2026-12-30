import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PROJECT_ASSIGNMENT_THREAD_PREFIX } from "@t3tools/contracts/environment";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import { buildCodexTurnStartParams } from "./Adapters/CodexAdapter.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        driver: ProviderDriverKind.make(instanceId),
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = (onLookup?: () => void) =>
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread(input) {
        onLookup?.();
        return Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace);
      },
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "/project-root",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
) {
  const database = SqlitePersistence.layerMemory;
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:runtime-policy:project"),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/project-root",
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [...trackedFolders],
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
      return projects;
    }),
  ).pipe(
    Layer.provide(store),
    Layer.provideMerge(projections),
    Layer.provideMerge(database),
    Layer.orDie,
  );
}

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provideMerge(seededProjectStoreLayer(options?.trackedFolders)),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.effect("resolves the checkpoint root without walking the workspace until turn start", () => {
  let lookups = 0;
  const workspaceFolders = layerWorkspaceFoldersTest(() => {
    lookups++;
  });
  return Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
    assert.equal(lookups, 0);
    assert.equal(checkpoint.cwd, "/project-root");
    assert.isUndefined(checkpoint.workspace);
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.equal(lookups, 1);
    assert.equal(turn.cwd, checkpoint.cwd);
    assert.deepEqual(turn.workspace, trackedWorkspace);
    assert.equal(turn.s2codeAttributionEnabled, true);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        workspaceFolders,
        settings: { s2codeAttributionEnabled: true },
      }),
    ),
  );
});

it.effect(
  "hands a turn its checkout's forge variables, kept secret until an adapter reads them",
  () => {
    const checkouts: Array<string> = [];
    const agentEnvironment = Layer.succeed(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
        forCheckout: (cwd) =>
          Effect.sync(() => {
            checkouts.push(cwd);
            return { GH_TOKEN: Redacted.make("work-token") };
          }),
      }),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
      assert.isUndefined(checkpoint.environment);
      const turn = yield* policy.resolve({ thread, modelSelection });
      assert.deepEqual(checkouts, ["/project-root"]);
      assert.notInclude(JSON.stringify(turn), "work-token");
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), { GH_TOKEN: "work-token" });
    }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment })));
  },
);

it.effect("leaves a provider instance's own GitHub token in charge of its agents", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.isUndefined(turn.environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: Effect.fn("test.forCheckout")(function* () {
              return yield* Effect.succeed({ GH_TOKEN: Redacted.make("work-token") });
            }),
          }),
        ),
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: "codex",
              environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
            },
          },
        },
      }),
    ),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("keeps shared assignment research read-only at the inherited approval level", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const resolve = (id: ThreadId) =>
        policy.resolve({ thread: { ...thread, id, interactionMode: "plan" }, modelSelection });
      const assignmentId = ThreadId.make(PROJECT_ASSIGNMENT_THREAD_PREFIX + "research");
      const research = yield* resolve(assignmentId);
      assert.equal(research.runtimeMode, "full-access");
      assert.deepEqual(research.sandboxPolicy, { type: "readOnly" });
      const params = yield* buildCodexTurnStartParams({
        nativeThreadId: "research",
        codexInput: [{ type: "text", text: "Read the release notes." }],
        runtimePolicy: research,
        modelSelection,
      });
      assert.deepEqual(params.sandboxPolicy, { type: "readOnly" });
      assert.notStrictEqual(params.approvalPolicy, "untrusted");
      assert.equal(params.collaborationMode?.mode, "plan");
      const helper = yield* policy.resolve({
        thread: {
          ...thread,
          interactionMode: "plan",
          lineage: {
            parentThreadId: assignmentId,
            rootThreadId: assignmentId,
            relationshipToParent: "subagent",
          },
        },
        modelSelection,
      });
      assert.deepEqual(helper.sandboxPolicy, { type: "readOnly" });
      assert.isUndefined((yield* resolve(thread.id)).sandboxPolicy);
      const openCodeSelection = { instanceId: ProviderInstanceId.make("opencode"), model: "m" };
      const openCodeRefused = yield* policy
        .resolve({
          thread: { ...thread, id: assignmentId, interactionMode: "plan" },
          modelSelection: openCodeSelection,
        })
        .pipe(Effect.flip);
      assert.equal(openCodeRefused._tag, "RuntimePolicyResolveError");
    }),
  );

  it.effect(
    "preserves the read-only research sandbox across cross-project helpers and their shared subagents",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const envId = EnvironmentId.make("env:local");
        const base = makeThread({ now, worktreePath: null, runtimeMode: "full-access" });
        const assignmentId = ThreadId.make(PROJECT_ASSIGNMENT_THREAD_PREFIX + "cross-project");
        const helperBId = ThreadId.make("mcp:cross-project-helper-b");
        const subagentCId = ThreadId.make("thread:delegated-task:subagent-c");
        const helperDId = ThreadId.make("mcp:cross-project-helper-d");
        const unrelatedRootId = ThreadId.make("thread:unrelated-root");
        const unrelatedHelperId = ThreadId.make("mcp:unrelated-helper");
        const unrelatedSubagentId = ThreadId.make("thread:delegated-task:unrelated-subagent");

        const assignment: OrchestrationV2AppThread = {
          ...base,
          id: assignmentId,
          interactionMode: "plan",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: assignmentId },
        };
        const helperB: OrchestrationV2AppThread = {
          ...base,
          id: helperBId,
          interactionMode: "plan",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: helperBId },
          delegatedFrom: { environmentId: envId, threadId: assignmentId, title: "Assignment" },
        };
        const subagentC: OrchestrationV2AppThread = {
          ...base,
          id: subagentCId,
          interactionMode: "plan",
          lineage: {
            parentThreadId: helperBId,
            relationshipToParent: "subagent",
            rootThreadId: helperBId,
          },
        };
        const helperD: OrchestrationV2AppThread = {
          ...base,
          id: helperDId,
          interactionMode: "plan",
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: helperDId },
          delegatedFrom: { environmentId: envId, threadId: helperBId, title: "Helper B" },
        };
        const unrelatedRoot: OrchestrationV2AppThread = {
          ...base,
          id: unrelatedRootId,
          interactionMode: "plan",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: unrelatedRootId,
          },
        };
        const unrelatedHelper: OrchestrationV2AppThread = {
          ...base,
          id: unrelatedHelperId,
          interactionMode: "plan",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: unrelatedHelperId,
          },
          delegatedFrom: { environmentId: envId, threadId: unrelatedRootId, title: "Unrelated" },
        };
        const unrelatedSubagent: OrchestrationV2AppThread = {
          ...base,
          id: unrelatedSubagentId,
          interactionMode: "plan",
          lineage: {
            parentThreadId: unrelatedHelperId,
            relationshipToParent: "subagent",
            rootThreadId: unrelatedHelperId,
          },
        };

        for (const candidate of [
          assignment,
          helperB,
          subagentC,
          helperD,
          unrelatedRoot,
          unrelatedHelper,
          unrelatedSubagent,
        ]) {
          yield* projections.apply({
            id: EventId.make(`created:${candidate.id}`),
            type: "thread.created",
            threadId: candidate.id,
            providerInstanceId,
            occurredAt: now,
            payload: candidate,
          });
        }

        for (const nested of [subagentC, helperD]) {
          const resolved = yield* policy.resolve({ thread: nested, modelSelection });
          assert.deepEqual(resolved.sandboxPolicy, { type: "readOnly" }, nested.id);
          const params = yield* buildCodexTurnStartParams({
            nativeThreadId: nested.id,
            codexInput: [{ type: "text", text: "Inspect the code." }],
            runtimePolicy: resolved,
            modelSelection,
          });
          assert.deepEqual(params.sandboxPolicy, { type: "readOnly" }, nested.id);
        }

        const unrelatedResolved = yield* policy.resolve({
          thread: unrelatedSubagent,
          modelSelection,
        });
        assert.isUndefined(unrelatedResolved.sandboxPolicy);
      }),
  );

  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});
