import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import {
  assertProjectMergeAllowed,
  assertProjectThreadSendAllowed,
  assertTargetWithinLimits,
  readThread,
} from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-access" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
};

const readBare = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, id] of existing.entries()) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${index}:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:thread-access"),
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    return yield* readThread(threadId).pipe(Effect.flip);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const error = yield* readBare([bareId], client, ThreadId.make(`thread_${bareId}`));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("calls a malformed id malformed instead of pointing at linked environments", () =>
  Effect.gen(function* () {
    for (const threadId of [
      "mcp:launch:",
      "mcp:launch:$T3_THREAD_ID",
      "mcp:launch:undefined",
      "undefined",
      "${T3_THREAD_ID}",
      "import:pi:",
      "import::session",
      "thread_import:pi:",
    ]) {
      const error = yield* readBare([], client, ThreadId.make(threadId));

      expect(error.code).toBe("thread_not_found");
      expect(error.message).toContain("not a well-formed thread id");
      expect(error.message).not.toContain("t3_environment_links");
    }
    const unknownLaunch = yield* readBare(
      [],
      client,
      ThreadId.make(`mcp:launch:${"a".repeat(64)}`),
    );
    expect(unknownLaunch.message).toBe(`The thread was not found. ${linksHint}`);
  }),
);

it.effect("keeps the hint and suggestion for an imported id named from a transcript file", () =>
  Effect.gen(function* () {
    const imported = ThreadId.make("import:pi:Sprint review");

    const missing = yield* readBare([], client, imported);
    expect(missing.message).toBe(`The thread was not found. ${linksHint}`);
    const attached = yield* readBare([imported], client, ThreadId.make(`thread_${imported}`));
    expect(attached.message).toBe(
      `The thread was not found. Did you mean \`${imported}\`? ${linksHint}`,
    );
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("tells callers when an environmentId was passed as threadId", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], client, ThreadId.make(client.environmentId));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("this environment's id, not a thread id");
    expect(error.message).toContain("t3-thread://v2/<environmentId>/<threadId>");
    expect(error.message).not.toContain("t3_environment_links");
  }),
);

it.effect(
  "assertProjectMergeAllowed traverses launchedFrom, delegatedFrom, and lineage and stops on cycles",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projectId = ProjectId.make("project:thread-access");
      const assignmentId = ThreadId.make(
        "thread:delegated-task:command%3Amcp%3Aproject-dispatch%253Areq%3Across-project-launch%3A0",
      );
      const launchedId = ThreadId.make("thread:launched-from-assignment");
      const nestedLaunchedId = ThreadId.make("thread:launched-from-launched");
      const remoteLaunchedId = ThreadId.make("thread:launched-from-remote-assignment");
      const ordinaryId = ThreadId.make("thread:ordinary");

      const create = (
        threadId: ThreadId,
        extra: {
          readonly launchedFrom?: {
            readonly threadId: ThreadId;
            readonly environmentId?: EnvironmentId;
          };
          readonly delegatedFrom?: {
            readonly environmentId: EnvironmentId;
            readonly threadId: ThreadId;
            readonly title: string;
          };
        } = {},
      ) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: threadId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          ...extra,
        });

      yield* create(assignmentId);
      yield* create(launchedId, { launchedFrom: { threadId: assignmentId } });
      yield* create(nestedLaunchedId, { launchedFrom: { threadId: launchedId } });
      yield* create(remoteLaunchedId, {
        launchedFrom: {
          environmentId: EnvironmentId.make("environment:remote"),
          threadId: assignmentId,
        },
      });
      yield* create(ordinaryId);

      for (const id of [launchedId, nestedLaunchedId, remoteLaunchedId]) {
        const shell = (yield* threads.getThreadShell(id))!;
        const error = yield* assertProjectMergeAllowed({
          scope: client,
          threads,
          caller: shell,
        }).pipe(Effect.flip);
        expect(error).toMatchObject({
          code: "capability_denied",
          message: expect.stringContaining("on hold"),
        });
      }

      const ordinaryShell = (yield* threads.getThreadShell(ordinaryId))!;
      yield* assertProjectMergeAllowed({ scope: client, threads, caller: ordinaryShell });

      // A cyclic provenance graph terminates cleanly without infinite recursion.
      const cycleA = ThreadId.make("thread:cycle-a");
      const cycleB = ThreadId.make("thread:cycle-b");
      const cyclicThreads = new Map([
        [
          cycleA,
          {
            ...liveThreadShell(cycleA),
            delegatedFrom: {
              environmentId: client.environmentId,
              threadId: cycleB,
              title: "B",
            },
          },
        ],
        [
          cycleB,
          {
            ...liveThreadShell(cycleB),
            delegatedFrom: {
              environmentId: client.environmentId,
              threadId: cycleA,
              title: "A",
            },
          },
        ],
      ]);
      const cyclicManagement = ThreadManagement.ThreadManagementService.of({
        ...threads,
        getThreadShell: (id) => Effect.succeed(cyclicThreads.get(id) ?? null),
      });
      yield* assertProjectMergeAllowed({
        scope: client,
        threads: cyclicManagement,
        caller: cyclicThreads.get(cycleA)!,
      });
    }).pipe(Effect.provide(makeThreadsLayer())),
);

it.effect(
  "assertProjectThreadSendAllowed permits held threads to send only to their descendants",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const projectId = ProjectId.make("project:thread-access");
      const assignmentId = ThreadId.make(
        "thread:delegated-task:command%3Amcp%3Aproject-dispatch%253Areq%3Across-project-launch%3A1",
      );
      const childId = ThreadId.make("thread:assignment-child-delegate");
      const grandchildId = ThreadId.make("thread:assignment-grandchild");
      const unrelatedId = ThreadId.make("thread:unrelated");

      const create = (
        threadId: ThreadId,
        extra: {
          readonly delegatedFrom?: {
            readonly environmentId: EnvironmentId;
            readonly threadId: ThreadId;
            readonly title: string;
          };
          readonly launchedFrom?: { readonly threadId: ThreadId };
        } = {},
      ) =>
        orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`send-test:${threadId}`),
          threadId,
          projectId,
          title: threadId,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "agent",
          creationSource: "mcp",
          ...extra,
        });

      yield* create(assignmentId);
      yield* create(childId, {
        delegatedFrom: {
          environmentId: client.environmentId,
          threadId: assignmentId,
          title: "Assignment",
        },
      });
      yield* create(grandchildId, { launchedFrom: { threadId: childId } });
      yield* create(unrelatedId);

      const assignment = (yield* threads.getThreadShell(assignmentId))!;
      const child = (yield* threads.getThreadShell(childId))!;
      const grandchild = (yield* threads.getThreadShell(grandchildId))!;
      const unrelated = (yield* threads.getThreadShell(unrelatedId))!;

      yield* assertProjectThreadSendAllowed({ scope: client, threads, caller: assignment }, child);
      yield* assertProjectThreadSendAllowed(
        { scope: client, threads, caller: assignment },
        grandchild,
      );
      yield* assertProjectThreadSendAllowed({ scope: client, threads, caller: unrelated }, child);

      for (const caller of [assignment, child]) {
        const refused = yield* assertProjectThreadSendAllowed(
          { scope: client, threads, caller },
          unrelated,
        ).pipe(Effect.flip);
        expect(refused.code).toBe("capability_denied");
      }
    }).pipe(Effect.provide(makeThreadsLayer())),
);
