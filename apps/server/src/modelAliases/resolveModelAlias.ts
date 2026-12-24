import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { areUsageLimitPoolPeers, usageLimitInstanceIssue } from "@t3tools/shared/usageLimits";

interface ModelAliasInput {
  readonly alias: string;
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly projectId: ProjectId;
  readonly now: number;
  readonly seat: ModelSelection | null;
  readonly threadStart: boolean;
  readonly checkCandidate?: (selection: ModelSelection) => Candidate;
}

type Candidate = { selection: ModelSelection } | { error: string };

function oneLine(text: string, maxLength: number): string {
  const line = text.slice(0, maxLength).replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

export function resolveModelAliasCandidate(
  input: Pick<ModelAliasInput, "providers" | "settings" | "projectId" | "now">,
  selection: ModelSelection,
): { selection: ModelSelection; provider: ServerProvider } | { error: string } {
  const provider = input.providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider === undefined) return { error: "is not configured" };
  // Do not copy provider process diagnostics into a durable routing reason.
  const issue = usageLimitInstanceIssue({
    ...input,
    selection,
    providers: [{ ...provider, message: undefined, unavailableReason: undefined }],
  });
  if (issue !== null) return { error: issue };
  if (provider.status !== "ready") return { error: "is not ready" };
  if (
    !provider.models.some(
      (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
    )
  )
    return { error: "does not offer this model" };
  return { selection, provider };
}

export function resolveModelAlias(
  input: ModelAliasInput,
): { selection: ModelSelection; rationale: string } | { error: string } {
  if (!input.settings.modelAliasesEnabled) return { error: "Model aliases are off in Labs." };
  const alias = input.settings.modelAliases.find(({ name }) => name === input.alias);
  if (alias === undefined) return { error: "No alias with that name is configured." };

  const checkCandidate =
    input.checkCandidate ?? ((selection) => resolveModelAliasCandidate(input, selection));
  const { seat, threadStart } = input;
  if (!threadStart && seat !== null) {
    const seatCandidate =
      alias.candidates.find(
        (selection) => selection.model === seat.model && selection.instanceId === seat.instanceId,
      ) ??
      alias.candidates.find(
        (selection) =>
          selection.model === seat.model &&
          areUsageLimitPoolPeers(input.settings, selection.instanceId, seat.instanceId),
      );
    if (seatCandidate !== undefined) {
      const candidate = checkCandidate({ ...seatCandidate, instanceId: seat.instanceId });
      if ("selection" in candidate) {
        return { selection: candidate.selection, rationale: "Kept on current seat." };
      }
    }
  }
  const skipped: string[] = [];
  for (const selection of alias.candidates) {
    const candidate = checkCandidate(selection);
    if ("selection" in candidate) {
      return {
        selection: candidate.selection,
        rationale: skipped.length === 0 ? "First choice." : `Skipped ${skipped[0]}.`,
      };
    }
    skipped.push(
      `${oneLine(selection.instanceId, 40)} · ${oneLine(selection.model, 48)}: ${oneLine(candidate.error, 120)}`,
    );
  }
  return { error: `No candidate can run now: ${skipped.join("; ")}.` };
}
