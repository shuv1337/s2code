import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
  type OrchestratorMcpTarget,
} from "@t3tools/contracts/orchestratorMcp";
import { isProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { refuseAgentModePick } from "../mcp/delegatedTaskModes.ts";
import { resolveModelAlias, resolveModelAliasCandidate } from "./resolveModelAlias.ts";

type Thread = OrchestrationV2ThreadProjection["thread"];
type CandidateChecks = {
  readonly advertisedModel: (
    provider: ServerProvider,
    model: string,
  ) => ServerProviderModel | undefined;
  readonly validateModelOptions: (
    provider: ServerProvider,
    model: string,
    options: readonly ProviderOptionSelection[] | undefined,
    descriptorModel: ServerProviderModel | undefined,
  ) => Effect.Effect<readonly ProviderOptionSelection[] | undefined, OrchestratorMcpFailure>;
};
type CandidateContext = CandidateChecks & {
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly orchestrationCapableInstanceIds: ReadonlySet<ProviderInstanceId>;
  readonly now: number;
};

type DelegationTarget =
  | { readonly kind: "concrete"; readonly target: OrchestratorMcpTarget | undefined }
  | { readonly kind: "alias"; readonly name: string };

export function validateDelegationAliasTarget(
  input: OrchestratorMcpDelegateTaskInput["target"],
): Effect.Effect<DelegationTarget, OrchestratorMcpFailure> {
  if (input === undefined) return Effect.succeed({ kind: "concrete", target: undefined });
  const { pool, ...target } = input;
  if (pool === undefined || isProviderDriverKind(pool)) {
    return Effect.succeed({ kind: "concrete", target: { ...target, pool } });
  }
  if (target.providerInstanceId !== undefined || target.driverKind !== undefined) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Pass target.pool, or providerInstanceId or driverKind, not both.",
      }),
    );
  }
  if (
    target.model !== undefined ||
    target.options !== undefined ||
    target.allowPoolFailover !== undefined
  ) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "An alias sets the provider, model, and options. Omit model, options, and allowPoolFailover.",
      }),
    );
  }
  return Effect.succeed({ kind: "alias", name: pool.slice("alias:".length) });
}

const checkAliasCandidate = Effect.fnUntraced(function* (
  context: CandidateContext,
  thread: Thread,
  selection: ModelSelection,
) {
  const candidate = resolveModelAliasCandidate(
    { ...context, projectId: thread.projectId },
    selection,
  );
  if ("error" in candidate) return candidate;
  if (!context.orchestrationCapableInstanceIds.has(selection.instanceId)) {
    return { error: "has no V2 provider adapter" };
  }
  const { provider } = candidate;
  const model = context.advertisedModel(provider, selection.model);
  return yield* context
    .validateModelOptions(provider, selection.model, selection.options, model)
    .pipe(
      Effect.tap((picked) =>
        refuseAgentModePick({
          callerRuntimeMode: thread.runtimeMode,
          picked,
          descriptors: model?.capabilities?.optionDescriptors ?? [],
          held:
            selection.instanceId === thread.modelSelection.instanceId
              ? thread.modelSelection.options
              : undefined,
        }),
      ),
      Effect.map((options) => ({
        selection: { ...selection, ...(options === undefined ? {} : { options }) },
      })),
      Effect.catch((error) => Effect.succeed({ error: error.message })),
    );
});

const resolveAliasForThread = Effect.fnUntraced(function* (
  context: CandidateContext,
  thread: Thread,
  alias: string,
) {
  const candidates = context.settings.modelAliasesEnabled
    ? (context.settings.modelAliases.find(({ name }) => name === alias)?.candidates ?? [])
    : [];
  const checked = new Map(
    yield* Effect.forEach(candidates, (selection) =>
      checkAliasCandidate(context, thread, selection).pipe(
        Effect.map((result) => [selection, result] as const),
      ),
    ),
  );
  const resolution = resolveModelAlias({
    ...context,
    alias,
    projectId: thread.projectId,
    seat: null,
    threadStart: true,
    checkCandidate: (selection) => checked.get(selection) ?? { error: "is not configured" },
  });
  return { resolution, checkedCandidates: checked };
});

export const appendModelAliasPools = Effect.fnUntraced(function* (
  capabilities: OrchestratorMcpCapabilitiesResult,
  input: CandidateContext & { readonly parent: Thread | undefined; readonly linked: boolean },
) {
  const { parent, settings } = input;
  if (
    parent === undefined ||
    input.linked ||
    !settings.modelAliasesEnabled ||
    settings.modelAliases.length === 0
  ) {
    return capabilities;
  }
  const aliases = yield* Effect.forEach(
    settings.modelAliases,
    ({ name, description, candidates }) =>
      resolveAliasForThread(input, parent, name).pipe(
        Effect.map(({ resolution }) => {
          const pool = `alias:${name}`;
          const text = description?.trim();
          const available = "selection" in resolution;
          return {
            pool,
            driver: pool,
            label: `${name}${text ? `: ${text}` : ""}${available ? "" : " (unavailable: no eligible candidate)"}`,
            memberInstanceIds: [...new Set(candidates.map(({ instanceId }) => instanceId))],
            models: [],
          };
        }),
      ),
  );
  return { ...capabilities, pools: [...(capabilities.pools ?? []), ...aliases] };
});

export function makeResolveDelegationAlias(
  deps: CandidateChecks & {
    readonly withWorkspaceModels: (
      providers: readonly ServerProvider[],
      cwd: string | undefined,
    ) => readonly ServerProvider[];
    readonly getSettings: Effect.Effect<ServerSettings, OrchestratorMcpFailure>;
    readonly orchestrationCapableInstanceIds: Effect.Effect<ReadonlySet<ProviderInstanceId>>;
    readonly resolvePoolPlacement: (
      selection: ModelSelection,
      projectId: ProjectId,
    ) => Effect.Effect<ModelSelection, OrchestratorMcpFailure>;
  },
) {
  return Effect.fn("ModelAliases.resolveDelegation")(function* (input: {
    readonly alias: string;
    readonly thread: Thread;
    readonly providers: readonly ServerProvider[];
    readonly cwd: string | undefined;
  }) {
    const { alias, thread } = input;
    const context = {
      advertisedModel: deps.advertisedModel,
      validateModelOptions: deps.validateModelOptions,
      providers: deps.withWorkspaceModels(input.providers, input.cwd),
      now: yield* Clock.currentTimeMillis,
      settings: yield* deps.getSettings,
      orchestrationCapableInstanceIds: yield* deps.orchestrationCapableInstanceIds,
    };
    const { resolution: resolved, checkedCandidates } = yield* resolveAliasForThread(
      context,
      thread,
      alias,
    );
    if ("error" in resolved) {
      return yield* new OrchestratorMcpFailure({
        code: "model_alias_unavailable",
        message: `Model alias "${alias}": ${resolved.error}`,
      });
    }
    const proposed = yield* deps.resolvePoolPlacement(resolved.selection, thread.projectId);
    const checked =
      proposed.instanceId !== resolved.selection.instanceId &&
      [...checkedCandidates.values()].some(
        (candidate) =>
          "selection" in candidate &&
          candidate.selection.instanceId === proposed.instanceId &&
          candidate.selection.model === proposed.model,
      )
        ? yield* checkAliasCandidate(context, thread, proposed)
        : undefined;
    const modelSelection =
      checked !== undefined && "selection" in checked ? checked.selection : resolved.selection;
    const rationale =
      modelSelection.instanceId === resolved.selection.instanceId
        ? resolved.rationale
        : "Usage pool selected an eligible alias candidate.";
    return {
      modelSelection,
      supportedRuntimeModes: context.providers.find(
        (provider) => provider.instanceId === modelSelection.instanceId,
      )?.supportedRuntimeModes,
      modelRouting: { alias, rationale, at: DateTime.makeUnsafe(context.now) },
    };
  });
}
