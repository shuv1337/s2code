// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { LeadId } from "@t3tools/contracts/leadSupervision";
import * as LeadSupervision from "../../../orchestration-v2/LeadSupervision.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import { vi } from "vite-plus/test";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { ProjectionStoreThreadNotFoundError } from "../../../orchestration-v2/ProjectionStore.ts";
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "../../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type { Project as ProjectRecord, ProjectScript } from "@t3tools/contracts/project";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Option from "effect/Option";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  readonly refreshWorkspaceSnapshot?: ProviderRegistry.ProviderRegistry["Service"]["refreshWorkspaceSnapshot"];
  readonly providerInstances?: NonNullable<
    Parameters<typeof ServerSettings.layerTest>[0]
  >["providerInstances"];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  /** The environment's default model, for a project without its own, turned off in the model list. */
  readonly hiddenEnvironmentModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model:
      input.overrideModel === undefined && input.hiddenEnvironmentModel === undefined
        ? modelSelection
        : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(LaunchNotices.LaunchNotices)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot:
        input.refreshWorkspaceSnapshot ?? (() => Effect.succeed(input.providers ?? [])),
    }),
    ServerSettings.layerTest({
      ...(input.providerInstances === undefined
        ? {}
        : { providerInstances: input.providerInstances }),
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.hiddenEnvironmentModel === undefined
        ? {}
        : {
            defaultModelSelection: input.hiddenEnvironmentModel,
            providerModelPreferences: {
              [input.hiddenEnvironmentModel.instanceId]: {
                hiddenModels: [input.hiddenEnvironmentModel.model],
                modelOrder: [],
              },
            },
          }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
      getThreadRecords: ((threadId: ThreadId) =>
        threadId === input.callerThread?.id
          ? Effect.succeed({ thread: input.callerThread })
          : Effect.fail(
              new Orchestrator.OrchestratorProjectionError({
                threadId,
                cause: new ProjectionStoreThreadNotFoundError({ threadId }),
              }),
            )) as never,
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new Orchestrator.OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
          readonly delegatedFrom?: NonNullable<ThreadLaunch.ThreadLaunchInput["delegatedFrom"]>;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
        delegatedFrom: {
          environmentId: EnvironmentId.make("forged"),
          threadId: ThreadId.make("forged-parent"),
          title: "Not the caller",
        },
      });
      expect(belowCeiling.launched[0]?.delegatedFrom).toBeUndefined();
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const url = "https://github.com/Acme/App/pull/42";
    for (const pullRequests of [false, true]) {
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        pullRequests,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launch = (reviewPullRequest: string) =>
        toolkit
          .handle("t3_thread_launch", {
            projectId,
            modelSelection,
            title: "Review",
            reviewPullRequest,
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      if (!pullRequests) {
        expect((yield* launch(url)).at(-1)?.result).toMatchObject({ code: "capability_denied" });
        continue;
      }
      expect((yield* launch("https://github.com/Acme/App/issues/42")).at(-1)?.result).toMatchObject(
        { code: "invalid_request" },
      );
      expect(launched).toHaveLength(0);
      yield* launch(url);
      expect(launched[0]?.reviewPullRequest).toEqual({
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url,
      });
    }
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        archivedAt: null,
        deletedAt: null,
        lineage: {
          rootThreadId: ThreadId.make("thread:bot"),
          parentThreadId: null,
          relationshipToParent: null,
        },
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect(
  "refuses t3_thread_launch from a project assignment thread to preserve the merge hold",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const assignmentId = ThreadId.make(
        "thread:delegated-task:command%3Amcp%3Aproject-dispatch%253Areq%3Across-project-launch%3A0",
      );
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "approval-required",
        launched,
        callerThread: {
          id: assignmentId,
          projectId: ProjectId.make("project:client-target"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-opus",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          activeRunId: "run:assignment",
          archivedAt: null,
          deletedAt: null,
          lineage: {
            rootThreadId: assignmentId,
            parentThreadId: null,
            relationshipToParent: null,
          },
        } as unknown as OrchestrationV2ThreadShell,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", { projectId, title: "Escape", modelSelection })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      expect(result.at(-1)?.result).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("merge hold"),
      });
      expect(launched).toEqual([]);
    }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const configuredFast: ServerProvider["models"][number]["capabilities"] = {
      optionDescriptors: [
        {
          id: "serviceTier",
          label: "Service Tier",
          type: "select",
          options: [
            { id: "default", label: "Standard" },
            { id: "priority", label: "Fast", isDefault: true },
          ],
          currentValue: "priority",
        },
      ],
    };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: configuredFast },
                  {
                    slug: "folder-local",
                    name: "Local",
                    isCustom: false,
                    capabilities: configuredFast,
                  },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
      linked: true,
      overrideModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const call = (input: Parameters<typeof toolkit.handle>[1]) =>
      toolkit
        .handle("t3_thread_launch", input)
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    const launchWith = (instanceId: string, model: string) =>
      call({
        title: "Fix",
        projectId,
        modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
      }).pipe(Effect.map((result) => result.at(-1)?.result));

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: {
        instanceId: "codex",
        model: "folder-local",
        // Nobody chose the Fast tier that the user's Codex config sets.
        options: [{ id: "serviceTier", value: "default" }],
      },
    });
    const byDefault = yield* call({ title: "Fix", projectId });
    expect(byDefault.at(-1)?.result).toMatchObject({
      modelSelection: { model: "gpt-5.4", options: [{ id: "serviceTier", value: "default" }] },
    });
    expect(launched).toHaveLength(3);
  }),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const effort = { id: "effort", value: "high" };
    const yolo = { id: "_t3/session-mode", value: "yolo" };
    const launchAs = (
      runtimeModeCeiling: "approval-required" | "full-access",
      options?: ModelSelection["options"],
    ) =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "medium", label: "Medium" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required", [yolo]);
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const saved = yield* launchAs("approval-required");
    expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

    const fullAccess = yield* launchAs("full-access", [yolo]);
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
  }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch binds a named model's instance unless it is a pool default", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (params: {
      readonly modelSelection?: ModelSelection;
      readonly allowPoolFailover?: boolean;
      readonly poolStart?: boolean;
    }) =>
      toolkit.handle("t3_thread_launch", { title: "Fix", projectId, ...params }).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((chunks) => chunks.at(-1)?.result as { readonly warning?: string }),
        Effect.provide(dependencies),
      );

    yield* launch({ modelSelection });
    yield* launch({ modelSelection, allowPoolFailover: true });
    yield* launch({ modelSelection, poolStart: true });
    const unnamed = yield* launch({ allowPoolFailover: true });
    expect(launched.map((input) => input.namedInstance)).toEqual([
      { allowPoolFailover: false },
      { allowPoolFailover: true },
      undefined,
      undefined,
    ]);
    expect(unnamed.warning).toBe(
      "allowPoolFailover was ignored: it applies only to a named modelSelection.",
    );
  }),
);

it.effect(
  "a pool launch starts unnamed on the pool's pick, or refuses a model one member lacks",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const cursor = ProviderDriverKind.make("cursor");
      const member = (id: string, usedPercent: number, models: ReadonlyArray<string>) =>
        ({
          instanceId: ProviderInstanceId.make(id),
          driver: cursor,
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-01-01T00:00:00Z",
            windows: [{ id: "apiPercentUsed", kind: "monthly", label: "API", usedPercent }],
          },
        }) satisfies ServerProvider;
      const pooled = { driver: cursor, enabled: true, disableOnUsageLimit: true };
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          member("cursor_busy", 80, ["claude-opus-5-5", "composer-2.5"]),
          member("cursor_idle", 10, ["claude-opus-5-5"]),
        ],
        providerInstances: {
          [ProviderInstanceId.make("cursor_busy")]: pooled,
          [ProviderInstanceId.make("cursor_idle")]: pooled,
        },
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launch = (params: {
        readonly model?: string;
        readonly modelSelection?: ModelSelection;
      }) =>
        toolkit
          .handle("t3_thread_launch", { title: "Fix", projectId, pool: cursor, ...params })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((chunks) => chunks.at(-1)?.result),
            Effect.provide(dependencies),
          );

      expect(yield* launch({ model: "claude-opus-5-5" })).toMatchObject({
        modelSelection: { instanceId: "cursor_idle", model: "claude-opus-5-5" },
        resolvedInstanceId: "cursor_idle",
      });
      expect(launched.map((input) => input.namedInstance)).toEqual([undefined]);
      expect(yield* launch({})).toMatchObject({ code: "target_required" });
      expect(yield* launch({ model: "composer-2.5" })).toMatchObject({
        code: "model_unavailable",
        message:
          "Not every Cursor pool member has composer-2.5. orchestrator_capabilities lists the models they share.",
      });
      expect(yield* launch({ model: "claude-opus-5-5", modelSelection })).toMatchObject({
        code: "invalid_request",
      });
      expect(launched).toHaveLength(1);
    }),
);

it.effect(
  "a pool launch resolves folder-scoped models from cached snapshots and refreshes on model_unavailable",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const codex = ProviderDriverKind.make("codex");
      const cwd = "/projects/client-target";
      const makeMember = (
        id: string,
        usedPercent: number,
        workspaceModels?: ReadonlyArray<string>,
      ) =>
        ({
          instanceId: ProviderInstanceId.make(id),
          driver: codex,
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [{ slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
          usageLimits: {
            checkedAt: "2026-01-01T00:00:00Z",
            windows: [{ id: "five_hour", kind: "session", label: "5h", usedPercent }],
          },
          ...(workspaceModels === undefined
            ? {}
            : {
                workspaceSnapshots: [
                  {
                    cwd,
                    checkedAt: "2026-01-01T00:00:00Z",
                    slashCommands: [],
                    skills: [],
                    models: workspaceModels.map((slug) => ({
                      slug,
                      name: slug,
                      isCustom: false,
                      capabilities: null,
                    })),
                  },
                ],
              }),
        }) satisfies ServerProvider;
      const pooled = { driver: codex, enabled: true, disableOnUsageLimit: true };
      const providerInstances = {
        [ProviderInstanceId.make("codex_busy")]: pooled,
        [ProviderInstanceId.make("codex_idle")]: pooled,
      };

      const cachedRefreshes: Array<string> = [];
      const cached = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          makeMember("codex_busy", 80, ["gpt-5.4", "folder-local"]),
          makeMember("codex_idle", 10, ["gpt-5.4", "folder-local"]),
        ],
        providerInstances,
        refreshWorkspaceSnapshot: ({ instanceId }) => {
          cachedRefreshes.push(instanceId);
          return Effect.succeed([]);
        },
      });
      const cachedToolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(cached.dependencies),
          ),
        ),
      );
      const cachedResult = yield* cachedToolkit
        .handle("t3_thread_launch", {
          title: "Cached folder model",
          projectId: cached.projectId,
          pool: codex,
          model: "folder-local",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunks) => chunks.at(-1)?.result),
          Effect.provide(cached.dependencies),
        );
      expect(cachedResult).toMatchObject({
        modelSelection: { instanceId: "codex_idle", model: "folder-local" },
        resolvedInstanceId: "codex_idle",
      });
      expect(cachedRefreshes).toEqual([]);

      const refreshedIds: Array<string> = [];
      let currentProviders: ReadonlyArray<ServerProvider> = [
        makeMember("codex_busy", 80),
        makeMember("codex_idle", 10),
      ];
      const stale = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: currentProviders,
        providerInstances,
        refreshWorkspaceSnapshot: ({ instanceId, cwd: targetCwd, scanCwd }) =>
          Effect.sync(() => {
            expect(targetCwd).toBe(cwd);
            expect(scanCwd).toBe(cwd);
            refreshedIds.push(instanceId);
            currentProviders = currentProviders.map((provider) =>
              provider.instanceId === instanceId
                ? makeMember(instanceId, instanceId === "codex_busy" ? 80 : 10, [
                    "gpt-5.4",
                    "folder-local",
                  ])
                : provider,
            );
            return currentProviders;
          }),
      });
      const staleToolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(stale.dependencies),
          ),
        ),
      );
      const refreshedResult = yield* staleToolkit
        .handle("t3_thread_launch", {
          title: "Refreshed folder model",
          projectId: stale.projectId,
          pool: codex,
          model: "folder-local",
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunks) => chunks.at(-1)?.result),
          Effect.provide(stale.dependencies),
        );
      expect(refreshedResult).toMatchObject({
        modelSelection: { instanceId: "codex_idle", model: "folder-local" },
        resolvedInstanceId: "codex_idle",
      });
      expect(refreshedIds).toEqual(["codex_busy", "codex_idle"]);
      expect(launched).toHaveLength(2);
    }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-alias",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
        worktreePath: alias,
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            imports,
            Layer.mock(HandoffImport.HandoffImport)({
              destination: (input) => Effect.succeed({ projectId: input.projectId ?? projectId }),
            }),
          ),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({
              destination: (input) =>
                Effect.succeed({
                  projectId: input.projectId ?? ProjectId.make("project:client-target"),
                }),
            }),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("a client's launch passes over a hidden environment default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      hiddenEnvironmentModel: { instanceId, model: "claude-opus" },
      providers: [
        {
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: ["claude-opus", "claude-sonnet"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: [],
          skills: [],
        },
      ],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Hidden default" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(launched[0]?.modelSelection).toEqual({ instanceId, model: "claude-sonnet" });
  }),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      defaultAutoPull: true,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        // The record keeps its legacy `autoPull: false`; Settings decides whether pulls run.
        getById: (id) =>
          Effect.succeedSome({
            ...deletedProject(id),
            deletedAt: null,
          } as unknown as ProjectRecord),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const result = yield* toolkit
      .handle("t3_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(result.at(-1)?.result).toMatchObject({ id: harness.projectId, autoPull: true });
  }),
);

it.live("notifyOnCompletion wakes the caller after a restart resumes the launched thread", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("launch-notice-restart");
    const driver = ProviderDriverKind.make("claudeAgent");
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const modelSelection = { instanceId, model: "claude-test" };
    const projectId = ProjectId.make("project:launch-notice");
    const callerId = ThreadId.make("thread:launch-notice-caller");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-launch-notice-" });
    const databaseLayer = SqlitePersistence.layerFromPath(
      path.join(directory, "state.sqlite"),
    ).pipe(Layer.provide(NodeServices.layer));
    yield* Effect.provide(Effect.void, databaseLayer);
    // Each build is a server on the same database; the second runs startup recovery.
    const makeServer = (restarted: boolean) =>
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
        Layer.provideMerge(
          LeadSupervision.layer.pipe(
            Layer.provide(
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
              }),
            ),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-launch-notice-",
              name: "launch-notice-restart",
              databaseLayer,
              adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
              settings: { continueThreadsAfterServerUpdate: true },
              runEffectWorker: true,
              recoverOnStartup: restarted,
            }),
            ProviderRegistryMock.layer([]),
            Layer.succeed(McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("environment"),
              requestNamespace: "provider-session:launch-notice",
              thread: {
                threadId: callerId,
                providerSessionId: "provider-session:launch-notice",
                providerInstanceId: instanceId,
              },
              client: undefined,
              issuedAt: 0,
              capabilities: new Set(["orchestration" as const]),
            }),
            DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
          ),
        ),
        Layer.fresh,
      );
    const seen = Effect.fnUntraced(function* (
      predicate: (event: OrchestrationV2DomainEvent) => boolean,
    ) {
      const eventSink = yield* EventSink.EventSinkV2;
      return yield* eventSink.stream({ afterSequence: 0 }).pipe(
        Stream.filter(({ event }) => predicate(event)),
        Stream.runHead,
      );
    });

    const turnStarted = Effect.fnUntraced(function* (index: number) {
      const known = new Set(turns.slice(0, index).map((entry) => entry.turn.attemptId));
      yield* seen(
        (event) =>
          event.type === "provider-turn.updated" &&
          event.payload.status === "running" &&
          event.payload.runAttemptId !== null &&
          !known.has(event.payload.runAttemptId),
      );
      return turns[index]!;
    });
    const completeTurn = Effect.fnUntraced(function* ({
      turn,
      events,
    }: McpToolkitSupport.ScriptedStartedTurn) {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { providerTurns } = yield* orchestrator.getThreadProjection(turn.threadId);
      const providerTurn = providerTurns.find((entry) => entry.runAttemptId === turn.attemptId)!;
      const completedAt = yield* DateTime.now;
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...providerTurn, status: "completed", completedAt },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: providerTurn.providerThreadId,
          providerTurnId: providerTurn.id,
          runOrdinal: turn.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* seen(
        (event) =>
          event.type === "run.updated" &&
          event.payload.id === turn.runId &&
          event.payload.status === "completed",
      );
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const createdAt = "2026-01-01T00:00:00.000Z";
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
        sequence: 1,
        eventId: EventId.make("seed:project:launch-notice"),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: "launch-notice",
          workspaceRoot: cwd,
          defaultModelSelection: modelSelection,
          scripts: [],
          createdAt,
          updatedAt: createdAt,
        },
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-caller"),
        threadId: callerId,
        projectId,
        title: "Caller",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-caller"),
        threadId: callerId,
        messageId: MessageId.make("message:start-caller"),
        text: "Launch a thread",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const caller = yield* turnStarted(0);
      const toolkit = yield* ProjectToolkit;
      const sql = yield* SqlClient.SqlClient;
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Child",
          message: "Long work",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runDrain);
      expect(yield* sql`SELECT caller_thread_id FROM launch_notices`).toEqual([
        { caller_thread_id: callerId },
      ]);
      yield* turnStarted(1);
      yield* completeTurn(caller);
      yield* (yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService)
        .prepareForShutdown;
    }).pipe(Effect.provide(makeServer(false)));

    yield* Effect.gen(function* () {
      const resumed = yield* turnStarted(2);
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const child = yield* orchestrator.getThreadProjection(resumed.turn.threadId);
      expect(child.runs.at(-1)?.restartContinuationOfRunId).toBe(turns[1]!.turn.runId);
      yield* completeTurn(resumed);
      const woken = yield* seen(
        (event) =>
          event.type === "run.created" &&
          event.threadId === callerId &&
          event.payload.id !== turns[0]!.turn.runId,
      ).pipe(Effect.timeoutOption("3 seconds"), Effect.map(Option.flatten));
      expect(Option.isSome(woken), "the caller hears that the resumed run ended").toBe(true);

      const supervision = yield* LeadSupervision.LeadSupervision;
      const environmentId = EnvironmentId.make("environment");
      const lead = { homeEnvironmentId: environmentId, leadId: LeadId.make("lead:launcher") };
      yield* supervision.dispatch({
        type: "lead.bind",
        commandId: CommandId.make("bind:launcher"),
        role: "lead",
        lead,
        target: { environmentId, projectId, threadId: callerId },
        expectedGeneration: null,
        expectedThread: null,
      });
      using watch = vi.spyOn(yield* LaunchNotices.LaunchNotices, "watch");
      const toolkit = yield* ProjectToolkit;
      const launch = toolkit
        .handle("t3_thread_launch", {
          title: "Supervised",
          message: "Work",
          clientRequestId: "supervised",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const launched = (yield* launch).at(-1)!.result;
      if (!("threadId" in launched)) throw new Error("Expected a successful launch");
      yield* launch;
      expect((yield* supervision.snapshot()).edges).toMatchObject([
        {
          child: { kind: "worker", threadId: launched.threadId },
          parent: lead,
          ownership: "spawned",
          revision: 1,
        },
      ]);
      expect(watch).not.toHaveBeenCalled();
      yield* supervision.dispatch({
        type: "supervision.reparent",
        commandId: CommandId.make("detach:launcher"),
        child: { kind: "worker", environmentId, projectId, threadId: launched.threadId },
        expectedParent: lead,
        expectedRevision: 1,
        parent: null,
      });
      yield* launch;
      expect(watch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          callerId,
          threadId: launched.threadId,
          runId: launched.runId,
        }),
      );
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT run_id FROM launch_notices WHERE thread_id = ${launched.threadId}`,
      ).toEqual([{ run_id: launched.runId }]);
      expect((yield* supervision.snapshot()).edges).toMatchObject([{ parent: null, revision: 2 }]);
    }).pipe(Effect.provide(makeServer(true)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
