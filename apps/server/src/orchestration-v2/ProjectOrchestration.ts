import { projectOrchestrationInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { OrchestrationDispatchCommandError } from "@t3tools/contracts/orchestrationDispatch";
import {
  isProjectDispatchParent,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { selectProjectModel } from "../provider/orchestrationModels.ts";
import * as ServerSettings from "../serverSettings.ts";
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
    const threadId = projectOrchestratorThreadId(yield* environment.getEnvironmentId);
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
          const modelSelection = selectProjectModel({
            project,
            providers,
            capable: new Set(capable),
            settings: current,
            now: yield* Clock.currentTimeMillis,
          });
          if (modelSelection === undefined) {
            return yield* unavailable(
              "Connect a provider that supports supervised work in Settings → Providers to start the Orchestrator.",
            );
          }
          yield* enabled;
          const { projectId } = yield* folders.ensureScratchProject;
          yield* enabled;
          yield* launch
            .launch({
              commandId: CommandId.make(`open:${threadId}`),
              threadId,
              projectId,
              title: "Orchestrator",
              titleRenamed: true,
              createdBy: "user",
              creationSource: "server",
              runtimeMode: "approval-required",
              interactionMode: "default",
              workspaceStrategy: { type: "root" },
              modelSelection,
              namedInstance: { allowPoolFailover: false },
            })
            .pipe(Effect.provideService(OpeningProjectOrchestrator, true));
          return { threadId, projectId };
        },
        Effect.mapError((error) => unavailable(error.message)),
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
