import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ModelAliasName, type ModelRouting } from "@t3tools/contracts/modelAliases";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type { ThreadManagementProviderInstanceDisabledError } from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { InstanceResolution } from "../provider/spentInstanceResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { resolveModelAlias } from "./resolveModelAlias.ts";

export class ThreadManagementModelAliasUnavailableError extends Schema.TaggedError<ThreadManagementModelAliasUnavailableError>()(
  "ThreadManagementModelAliasUnavailableError",
  { alias: ModelAliasName, reason: Schema.String.check(Schema.isMaxLength(1800)) },
) {
  override get message(): string {
    return `Model alias "${this.alias}": ${this.reason}`;
  }
}

export const makeModelAliasResolver = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  return Effect.fn("ModelAliases.resolve")(function* (input: {
    readonly alias: string;
    readonly projectId: ProjectId;
    readonly seat: ModelSelection | null;
    readonly threadStart: boolean;
  }) {
    const at = yield* DateTime.now;
    const result = resolveModelAlias({
      ...input,
      settings: yield* settings.getSettings.pipe(Effect.orDie),
      providers: Option.isSome(registry) ? yield* registry.value.getProviders : [],
      now: DateTime.toEpochMillis(at),
    });
    if ("error" in result) {
      return yield* new ThreadManagementModelAliasUnavailableError({
        alias: input.alias,
        reason: result.error,
      });
    }
    return {
      selection: result.selection,
      modelRouting: { alias: input.alias, rationale: result.rationale, at } satisfies ModelRouting,
    };
  });
});

type DispatchWithoutModelAlias =
  | Exclude<OrchestrationV2ServerCommand, { type: "message.dispatch" }>
  | (Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }> & {
      readonly modelAlias?: never;
    });
type DispatchResolution = Pick<InstanceResolution, "threadStart">;
type DispatchFailure =
  | Orchestrator.OrchestratorV2Error
  | ThreadManagementProviderInstanceDisabledError;
type DispatchError<Command> =
  | DispatchFailure
  | (Command extends DispatchWithoutModelAlias
      ? never
      : ThreadManagementModelAliasUnavailableError);

export function makeDispatchWithModelAliases(
  resolve: Effect.Success<typeof makeModelAliasResolver>,
  orchestrator: Pick<Orchestrator.OrchestratorV2["Service"], "getThreadRecords" | "getRunCount">,
  hasReceipt: (commandId: OrchestrationV2ServerCommand["commandId"]) => Effect.Effect<boolean>,
  hydrate: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<void, Orchestrator.OrchestratorV2Error>,
  dispatchRouted: (
    command: OrchestrationV2ServerCommand,
    resolution?: DispatchResolution,
  ) => Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, DispatchFailure>,
) {
  const routeModelAlias = Effect.fn("ModelAliases.dispatch")(function* (
    command: OrchestrationV2ServerCommand,
    threadStartOverride: boolean | undefined,
  ): Effect.fn.Return<
    OrchestrationV2ServerCommand,
    ThreadManagementModelAliasUnavailableError | Orchestrator.OrchestratorV2Error
  > {
    if (
      command.type !== "message.dispatch" ||
      command.modelAlias === undefined ||
      command.dispatchMode.type === "steer_active" ||
      command.dispatchMode.type === "restart_active" ||
      command.deliveryIntent === "steer" ||
      command.deliveryIntent === "restart" ||
      (yield* hasReceipt(command.commandId))
    ) {
      return command;
    }
    const { thread } = yield* orchestrator.getThreadRecords(command.threadId, []);
    const resolved = yield* resolve({
      alias: command.modelAlias,
      projectId: thread.projectId,
      seat: thread.modelSelection,
      threadStart: threadStartOverride ?? (yield* orchestrator.getRunCount(command.threadId)) === 0,
    });
    // An alias selects the next turn's seat; "auto" must not convert it into a live steer.
    const { deliveryIntent: _deliveryIntent, ...message } = command;
    return {
      ...message,
      modelSelection: resolved.selection,
      modelSelectionExplicit: true,
      modelRouting: resolved.modelRouting,
    };
  });
  function dispatch<Command extends OrchestrationV2ServerCommand>(
    command: Command,
    resolution?: DispatchResolution,
  ): Effect.Effect<Orchestrator.OrchestratorV2DispatchResult, DispatchError<Command>>;
  function dispatch(command: OrchestrationV2ServerCommand, resolution?: DispatchResolution) {
    if (command.type !== "message.dispatch" || command.modelAlias === undefined) {
      return hydrate(command).pipe(Effect.andThen(dispatchRouted(command, resolution)));
    }
    return hydrate(command).pipe(
      Effect.andThen(routeModelAlias(command, resolution?.threadStart)),
      Effect.flatMap((routed) => dispatchRouted(routed, resolution)),
    );
  }
  return dispatch;
}
