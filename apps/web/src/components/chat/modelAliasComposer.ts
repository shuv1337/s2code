import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ServerSettings } from "@t3tools/contracts";

export function composerModelAliasMenu(
  settings: Pick<ServerSettings, "modelAliasesEnabled" | "modelAliases">,
) {
  return settings.modelAliasesEnabled && settings.modelAliases.length > 0
    ? settings.modelAliases
    : null;
}

export function composerModelAliasInput(
  modelAlias: string | undefined,
  dispatchMode: ComposerDispatchMode,
) {
  return modelAlias !== undefined && dispatchMode !== "steer" && dispatchMode !== "restart"
    ? { modelAlias }
    : {};
}
