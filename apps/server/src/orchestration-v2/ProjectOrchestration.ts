import { projectOrchestrationInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  isProjectDispatchParent,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import type { ServerSettings as ServerSettingsValues } from "@t3tools/contracts/settings";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveRuntimeMode } from "../mcp/delegatedTaskModes.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { selectProjectModel } from "../provider/orchestrationModels.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LeadSupervision from "./LeadSupervision.ts";
import { OpeningProjectOrchestrator } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export class ProjectOrchestration extends Context.Service<
  ProjectOrchestration,
  {
    readonly open: () => Effect.Effect<
      { readonly threadId: ThreadId; readonly projectId: ProjectId },
      OrchestrationDispatchCommandError
    >;
    readonly preparePrompt: (
      thread: OrchestrationV2AppThread,
      message: OrchestrationV2ConversationMessage,
      text: string,
    ) => Effect.Effect<string>;
  }
>()("t3/orchestration-v2/ProjectOrchestration") {}

const unavailable = (message: string) => new OrchestrationDispatchCommandError({ message });

export const layer = Layer.effect(
  ProjectOrchestration,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* environment.getEnvironmentId;
    const threadId = projectOrchestratorThreadId(environmentId);
    const supervision = yield* LeadSupervision.LeadSupervision;
    const settings = yield* ServerSettings.ServerSettingsService;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const fileSystem = yield* FileSystem.FileSystem;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const launch = yield* ThreadLaunchService.ThreadLaunchService;
    const lock = yield* Semaphore.make(1);
    const enabled = settings.getSettings.pipe(
      Effect.filterOrFail(
        (value) => value.projectOrchestrationEnabled === true,
        () => unavailable("Enable project orchestration in Settings → Labs for this environment."),
      ),
    );

    return ProjectOrchestration.of({
      open: Effect.fn("ProjectOrchestration.open")(
        function* () {
          const current = yield* enabled;
          const shell = yield* threads.getThreadShell(threadId);
          if (shell !== null) {
            if (
              shell.deletedAt !== null ||
              shell.creationSource !== "server" ||
              !isProjectDispatchParent(shell) ||
              !(yield* folders.isScratchProject(shell.projectId))
            ) {
              return yield* unavailable(
                "The Orchestrator conversation is unavailable in this environment.",
              );
            }
            if (shell.archivedAt !== null) {
              yield* threads.dispatch({
                type: "thread.unarchive",
                commandId: CommandId.make(
                  `reopen:${threadId}:${DateTime.toEpochMillis(shell.archivedAt)}`,
                ),
                threadId,
              });
            }
            return { threadId, projectId: shell.projectId };
          }
          const root = yield* folders.scratchRoot;
          // A fresh home's scratch path is only a destination. Workspace normalization needs a real directory.
          const project =
            Option.isSome(root) && (yield* fileSystem.exists(root.value))
              ? Option.getOrUndefined(yield* projects.getByWorkspaceRoot(root.value))
              : undefined;
          const [providers, capable] = yield* Effect.all([registry.getProviders, adapters.list()], {
            concurrency: "unbounded",
          });
          const instances = new Set(capable);
          const select = Effect.fn("ProjectOrchestration.select")(function* (
            project: Project | undefined,
            values: ServerSettingsValues,
          ) {
            const { defaultRuntimeMode } = resolveProjectSettings(
              values,
              project?.id ?? null,
              project,
            ).settings;
            const limit =
              clampManagedRuntimeMode(settings.managedPolicy, defaultRuntimeMode) ??
              "approval-required";
            const modelSelection = selectProjectModel({
              project,
              providers,
              capable: instances,
              settings: values,
              runtimeMode: limit,
              now: yield* Clock.currentTimeMillis,
            });
            if (modelSelection === undefined) {
              return yield* unavailable(
                "Connect a provider in Settings → Providers that can run within the Orchestrator's access limits.",
              );
            }
            const runtimeMode = yield* resolveRuntimeMode(limit, "inherit", {
              modelSelection,
              supportedRuntimeModes: providers.find(
                (provider) => provider.instanceId === modelSelection.instanceId,
              )?.supportedRuntimeModes,
            });
            return { modelSelection, runtimeMode };
          });
          const initial = yield* select(project, current);
          yield* enabled;
          const { projectId } = yield* folders.ensureScratchProject;
          const latest = yield* enabled;
          // Bootstrap can recover a relocated scratch project with its own defaults.
          const scratch =
            project?.id === projectId
              ? project
              : Option.getOrUndefined(yield* projects.getById(projectId));
          if (scratch === undefined)
            return yield* unavailable("The Orchestrator's project is unavailable.");
          const { modelSelection, runtimeMode } =
            scratch === project && current === latest ? initial : yield* select(scratch, latest);
          yield* launch
            .launch({
              commandId: CommandId.make(`open:${threadId}`),
              threadId,
              projectId,
              title: "Orchestrator",
              titleRenamed: true,
              createdBy: "user",
              creationSource: "server",
              runtimeMode,
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              modelSelection,
              namedInstance: { allowPoolFailover: false },
            })
            .pipe(Effect.provideService(OpeningProjectOrchestrator, true));
          return { threadId, projectId };
        },
        Effect.mapError((error) => unavailable(error.message)),
        Effect.tap((target) =>
          supervision.ensureSystemOrchestratorBound({ environmentId, ...target }),
        ),
        lock.withPermits(1),
      ),
      preparePrompt: Effect.fn("ProjectOrchestration.preparePrompt")(
        function* (thread, message, text) {
          if (
            thread.id !== threadId ||
            thread.creationSource !== "server" ||
            !isProjectDispatchParent(thread) ||
            message.createdBy !== "user" ||
            message.role !== "user" ||
            message.senderThreadId !== undefined ||
            message.linkedSender !== undefined ||
            !(yield* Effect.isSuccess(enabled))
          )
            return text;
          return text + projectOrchestrationInstructions(canonicalJsonDigest(message.id));
        },
      ),
    });
  }),
);
