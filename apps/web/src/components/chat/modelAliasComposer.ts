import type { ComposerDispatchMode } from "@t3tools/client-runtime/state/composer-dispatch";
import type { ServerSettings } from "@t3tools/contracts/settings";

type ComposerAliasSettings = Pick<ServerSettings, "modelAliasesEnabled" | "modelAliases">;

export function composerModelAliasMenu(settings: ComposerAliasSettings) {
  return settings.modelAliasesEnabled && settings.modelAliases.length > 0
    ? settings.modelAliases
    : null;
}

export function activeComposerModelAlias(
  settings: ComposerAliasSettings | null,
  storedAlias: string | undefined,
  isEditingQueuedMessage: boolean,
) {
  return !isEditingQueuedMessage &&
    settings?.modelAliasesEnabled &&
    settings.modelAliases.some(({ name }) => name === storedAlias)
    ? storedAlias
    : undefined;
}

export function composerModelAliasForMode(
  modelAlias: string | undefined,
  dispatchMode: ComposerDispatchMode,
  freshContext = false,
) {
  return !freshContext && (dispatchMode === "steer" || dispatchMode === "restart")
    ? undefined
    : modelAlias;
}

export function composerModelAliasInput(
  activeAlias: string | undefined,
  dispatchMode: ComposerDispatchMode,
) {
  const modelAlias = composerModelAliasForMode(activeAlias, dispatchMode);
  return modelAlias === undefined ? {} : { modelAlias };
}
