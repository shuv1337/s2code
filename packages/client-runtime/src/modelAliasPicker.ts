import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ComposerDispatchMode } from "./state/composerDispatch.ts";

type AliasSettings = Pick<ServerSettings, "modelAliasesEnabled" | "modelAliases">;
export type ModelAliasOption = AliasSettings["modelAliases"][number];

export function visibleModelAliases(
  settings: AliasSettings | undefined,
  query = "",
): ReadonlyArray<ModelAliasOption> {
  if (!settings?.modelAliasesEnabled) return [];
  const search = query.trim().toLowerCase();
  return search === ""
    ? settings.modelAliases
    : settings.modelAliases.filter(
        ({ name, description }) =>
          name.includes(search) || description?.toLowerCase().includes(search),
      );
}

export function findModelAlias(settings: AliasSettings | undefined, name: string | undefined) {
  return name === undefined
    ? undefined
    : visibleModelAliases(settings).find((alias) => alias.name === name);
}

export function modelAliasForDispatch(
  alias: string | undefined,
  mode: ComposerDispatchMode | "start" | undefined,
): string | undefined {
  return mode === "steer" || mode === "restart" ? undefined : alias;
}

export function threadModelRoutingLabel(
  thread: Pick<OrchestrationV2AppThread, "modelRouting" | "modelSelection"> | undefined,
): string | null {
  if (thread?.modelRouting == null) return null;
  const { alias } = thread.modelRouting;
  const { model } = thread.modelSelection;
  return alias === null ? model : `${alias} → ${model}`;
}
