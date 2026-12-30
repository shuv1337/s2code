import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { Project } from "@t3tools/contracts/project";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  isProviderAvailable,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { sanitizeProviderDiagnostic } from "@t3tools/provider-core/server/failure";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { usageLimitInstanceIssue } from "@t3tools/shared/usageLimits";

export type ModelPreferences =
  | { readonly hiddenModels: ReadonlyArray<string>; readonly modelOrder: ReadonlyArray<string> }
  | undefined;

/** The models the user has not hidden, in their chosen order. */
export function visibleModels(provider: ServerProvider, preferences: ModelPreferences) {
  const order = preferences?.modelOrder ?? [];
  const rank = new Map(order.map((slug, index) => [slug, index]));
  const rankOf = (model: ServerProviderModel) => rank.get(model.slug) ?? order.length;
  return provider.models
    .filter((model) => model.isCustom || !preferences?.hiddenModels?.includes(model.slug))
    .toSorted((a, b) => rankOf(a) - rankOf(b));
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

/** With `poolCanReplace`, leaves out what pool failover moves a named instance away from. */
export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
  poolCanReplace = false,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!poolCanReplace && !isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    if (!poolCanReplace) constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!poolCanReplace && !provider.installed) {
    constraints.push("Provider executable is not installed.");
  }
  if (provider.status === "disabled" || (!poolCanReplace && provider.status === "error")) {
    constraints.push(
      (provider.message && sanitizeProviderDiagnostic(provider.message)) ||
        `Provider status is ${provider.status}.`,
    );
  }
  if (!poolCanReplace && provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

export function supportsSharedResearch({
  driver,
  supportedRuntimeModes,
}: Pick<ServerProvider, "driver" | "supportedRuntimeModes">): boolean {
  // Only Codex and Claude enforce `sandboxPolicy: { type: "readOnly" }` across all runtime modes;
  // other drivers ignore it, rely on workspace-write sandboxes, or defer to user prompts.
  // Codex advertises read-only sandbox support as Supervised.
  if (driver === "claudeAgent") return true;
  if (driver === "codex") {
    return !supportedRuntimeModes?.length || supportedRuntimeModes.includes("approval-required");
  }
  return false;
}

/** Provisional placement uses the full visible catalog. Explicit selections never fall back. */
export function selectProjectModel(input: {
  readonly project: Project | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly capable: ReadonlySet<ProviderInstanceId>;
  readonly settings: ServerSettings;
  readonly now: number;
  readonly runtimeMode?: RuntimeMode;
  readonly research?: boolean;
  readonly explicit?: ModelSelection | undefined;
  readonly inherited?: ModelSelection | undefined;
}): ModelSelection | undefined {
  const { project, settings, capable, now, explicit, inherited } = input;
  const providers = withWorkspaceModels(input.providers, project?.workspaceRoot);
  const projectId = project?.id ?? null;
  const preferred = resolveProjectSettings(settings, projectId, project).settings
    .defaultModelSelection;
  let fallback: ModelSelection | undefined;
  for (const provider of providers) {
    const { instanceId, supportedRuntimeModes } = provider;
    if (explicit && explicit.instanceId !== instanceId) continue;
    if (
      !resolveProjectProviderInstanceEnabled(settings, projectId, instanceId) ||
      providerConstraints(provider, capable.has(instanceId)).length > 0 ||
      (input.research && !supportsSharedResearch(provider)) ||
      (supportedRuntimeModes?.length &&
        !supportedRuntimeModes.some(
          (mode) => !isRuntimeModeAbove(mode, input.runtimeMode ?? "approval-required"),
        ))
    )
      continue;
    for (const { slug: model } of visibleModels(
      provider,
      settings.providerModelPreferences?.[instanceId],
    )) {
      if (explicit && explicit.model !== model) continue;
      const selection = { instanceId, model };
      if (usageLimitInstanceIssue({ settings, projectId, providers, selection, now }) !== null)
        continue;
      if (explicit) return explicit;
      if (preferred?.instanceId === instanceId && preferred.model === model) return preferred;
      if (inherited?.instanceId === instanceId && inherited.model === model) fallback = inherited;
      fallback ??= selection;
    }
  }
  return fallback;
}
