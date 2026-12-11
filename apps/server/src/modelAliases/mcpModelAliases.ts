import {
  isProviderDriverKind,
  type ModelRouting,
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
  type ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { agentModePickRefusal } from "../mcp/delegatedTaskModes.ts";
import { advertisedModel, checkModelOptions } from "../mcp/modelTargetOptions.ts";
import { resolveModelAlias } from "./resolveModelAlias.ts";

type Thread = OrchestrationV2ThreadProjection["thread"];
type CandidateContext = {
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly now: number;
};

function resolveAliasForThread(context: CandidateContext, thread: Thread, alias: string) {
  return resolveModelAlias({
    ...context,
    alias,
    projectId: thread.projectId,
    seat: null,
    threadStart: true,
    prepareCandidate: (selection, provider) => {
      if (!context.orchestrationCapableInstanceIds.has(selection.instanceId)) {
        return { error: "has no V2 provider adapter" };
      }
      const model = advertisedModel(provider, selection.model);
      const options = checkModelOptions(provider, selection.model, selection.options, model);
      if (Result.isFailure(options)) return { error: options.failure.message };
      const refusal = agentModePickRefusal({
        callerRuntimeMode: thread.runtimeMode,
        picked: options.success,
        descriptors: model?.capabilities?.optionDescriptors ?? [],
        held:
          selection.instanceId === thread.modelSelection.instanceId
            ? thread.modelSelection.options
            : undefined,
      });
      return refusal === undefined
        ? {
            selection: {
              ...selection,
              ...(options.success === undefined ? {} : { options: options.success }),
            },
          }
        : { error: refusal.message };
    },
  });
}

export function appendModelAliasPools(
  capabilities: OrchestratorMcpCapabilitiesResult,
  input: CandidateContext & { readonly parent: Thread | undefined; readonly linked: boolean },
): OrchestratorMcpCapabilitiesResult {
  const { parent, settings } = input;
  if (
    parent === undefined ||
    input.linked ||
    !settings.modelAliasesEnabled ||
    settings.modelAliases.length === 0
  ) {
    return capabilities;
  }
  const aliases = settings.modelAliases.map(({ name, description, candidates }) => {
    const pool = `alias:${name}`;
    const text = description?.trim();
    const available = "selection" in resolveAliasForThread(input, parent, name);
    return {
      pool,
      driver: pool,
      label: `${name}${text ? `: ${text}` : ""}${available ? "" : " (unavailable: no eligible candidate)"}`,
      memberInstanceIds: [...new Set(candidates.map(({ instanceId }) => instanceId))],
      models: [],
    };
  });
  return { ...capabilities, pools: [...(capabilities.pools ?? []), ...aliases] };
}

type ConcreteTargetInput = {
  readonly parent: { readonly thread: Thread };
  readonly target: OrchestratorMcpTarget | undefined;
  readonly providers: readonly ServerProvider[];
  readonly cwd: string | undefined;
  readonly skipProjectEnablementFilter?: boolean;
  readonly skipAgentModeRefusal?: boolean;
};

export type ResolvedTarget = {
  readonly modelSelection: ModelSelection;
  readonly supportedRuntimeModes: readonly RuntimeMode[] | undefined;
  readonly modelRouting?: ModelRouting;
};

export function makeResolveDelegationTarget(deps: {
  readonly resolveTargetRechecking: (
    input: ConcreteTargetInput,
  ) => Effect.Effect<ResolvedTarget, OrchestratorMcpFailure>;
  readonly withWorkspaceModels: (
    providers: readonly ServerProvider[],
    cwd: string | undefined,
  ) => readonly ServerProvider[];
  readonly getSettings: Effect.Effect<ServerSettings, OrchestratorMcpFailure>;
  readonly orchestrationCapableInstanceIds: Effect.Effect<ReadonlySet<ProviderInstanceId>>;
}) {
  return Effect.fn("ModelAliases.resolveDelegation")(function* (
    input: Omit<
      ConcreteTargetInput,
      "target" | "skipProjectEnablementFilter" | "skipAgentModeRefusal"
    > & {
      readonly target: OrchestratorMcpDelegateTaskInput["target"];
      readonly isRetryOfAcceptedDelegation?: boolean;
      readonly pooledSelection?: ModelSelection | undefined;
    },
  ): Effect.fn.Return<ResolvedTarget, OrchestratorMcpFailure> {
    const { pool, ...target } = input.target ?? {};
    if (pool === undefined || isProviderDriverKind(pool)) {
      const pooled = input.pooledSelection;
      const concreteTarget = input.target === undefined ? undefined : { ...target, pool };
      return yield* deps.resolveTargetRechecking({
        ...input,
        target:
          pooled !== undefined
            ? { ...target, providerInstanceId: pooled.instanceId, model: pooled.model }
            : concreteTarget,
        skipProjectEnablementFilter: input.isRetryOfAcceptedDelegation === true,
        skipAgentModeRefusal: input.isRetryOfAcceptedDelegation === true,
      });
    }
    if (input.pooledSelection !== undefined) {
      return { modelSelection: input.pooledSelection, supportedRuntimeModes: undefined };
    }
    if (target.providerInstanceId !== undefined || target.driverKind !== undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass target.pool, or providerInstanceId or driverKind, not both.",
      });
    }
    if (
      target.model !== undefined ||
      target.options !== undefined ||
      target.allowPoolFailover !== undefined
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "An alias sets the provider, model, and options. Omit model, options, and allowPoolFailover.",
      });
    }
    const alias = pool.slice("alias:".length);
    const now = yield* Clock.currentTimeMillis;
    const providers = deps.withWorkspaceModels(input.providers, input.cwd);
    const resolved = resolveAliasForThread(
      {
        providers,
        now,
        settings: yield* deps.getSettings,
        orchestrationCapableInstanceIds: yield* deps.orchestrationCapableInstanceIds,
      },
      input.parent.thread,
      alias,
    );
    if ("error" in resolved) {
      return yield* new OrchestratorMcpFailure({
        code: "model_alias_unavailable",
        message: `Model alias "${alias}": ${resolved.error}`,
      });
    }
    return {
      modelSelection: resolved.selection,
      supportedRuntimeModes: providers.find(
        (provider) => provider.instanceId === resolved.selection.instanceId,
      )?.supportedRuntimeModes,
      modelRouting: { alias, rationale: resolved.rationale, at: DateTime.makeUnsafe(now) },
    };
  });
}
