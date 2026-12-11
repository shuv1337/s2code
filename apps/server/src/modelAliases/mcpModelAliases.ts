import {
  type ModelRouting,
  type OrchestratorMcpCapabilitiesResult,
  type OrchestratorMcpDelegateTaskInput,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { resolveModelAlias } from "./resolveModelAlias.ts";

type AliasPlacement = Omit<
  Parameters<typeof resolveModelAlias>[0],
  "alias" | "seat" | "threadStart"
>;

type McpAliasPlacement = AliasPlacement & {
  readonly orchestrationCapableInstanceIds: ReadonlySet<
    AliasPlacement["providers"][number]["instanceId"]
  >;
};

const delegationProviders = ({ providers, orchestrationCapableInstanceIds }: McpAliasPlacement) =>
  providers.filter(({ instanceId }) => orchestrationCapableInstanceIds.has(instanceId));

export function modelAliasCapabilityPools(
  input: McpAliasPlacement,
): NonNullable<OrchestratorMcpCapabilitiesResult["pools"]> {
  if (!input.settings.modelAliasesEnabled) return [];
  const providers = delegationProviders(input);
  return input.settings.modelAliases.map(({ name, description, candidates }) => {
    const pool = `alias:${name}` as const;
    const resolved = resolveModelAlias({
      ...input,
      providers,
      alias: name,
      seat: null,
      threadStart: true,
    });
    return {
      pool,
      label: pool,
      ...(description === undefined ? {} : { description }),
      available: "selection" in resolved,
      memberInstanceIds: [...new Set(candidates.map(({ instanceId }) => instanceId))],
      models: [...new Set(candidates.map(({ model }) => model))],
    };
  });
}

export const resolveDelegatedModelAlias = Effect.fn("ModelAliases.resolveDelegation")(function* (
  input: McpAliasPlacement & {
    readonly pool: `alias:${string}`;
    readonly target: OrchestratorMcpDelegateTaskInput["target"];
  },
) {
  const { target } = input;
  if (
    target?.model !== undefined ||
    target?.options !== undefined ||
    target?.allowPoolFailover === true
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "An alias sets the model and options. Pass only target.pool.",
    });
  }
  const alias = input.pool.slice("alias:".length);
  const resolved = resolveModelAlias({
    ...input,
    providers: delegationProviders(input),
    alias,
    seat: null,
    threadStart: true,
  });
  if ("error" in resolved) {
    return yield* new OrchestratorMcpFailure({
      code: "model_alias_unavailable",
      message: `Model alias "${alias}": ${resolved.error}`,
    });
  }
  return {
    selection: resolved.selection,
    modelRouting: {
      alias,
      rationale: resolved.rationale,
      at: DateTime.makeUnsafe(input.now),
    } satisfies ModelRouting,
  };
});
