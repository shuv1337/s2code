import type { ModelSelection, ProjectId, ServerProvider, ServerSettings } from "@t3tools/contracts";
import { areUsageLimitPoolPeers, usageLimitInstanceIssue } from "@t3tools/shared/usageLimits";

interface ModelAliasInput {
  readonly alias: string;
  readonly settings: ServerSettings;
  readonly providers: readonly ServerProvider[];
  readonly projectId: ProjectId | null;
  readonly now: number;
  readonly seat: ModelSelection | null;
  readonly threadStart: boolean;
}

function oneLine(text: string, maxLength: number): string {
  const line = text.slice(0, maxLength).replace(/\s+/g, " ").trim();
  return text.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}

function candidateIssue(input: ModelAliasInput, selection: ModelSelection): string | null {
  const provider = input.providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (provider === undefined) return "is not configured";
  // Do not copy provider process diagnostics into a durable routing reason.
  const issue = usageLimitInstanceIssue({
    ...input,
    selection,
    providers: [{ ...provider, message: undefined, unavailableReason: undefined }],
  });
  if (issue !== null) return issue;
  if (provider.status !== "ready") return "is not ready";
  return provider.models.some(
    (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
  )
    ? null
    : "does not offer this model";
}

export function resolveModelAlias(
  input: ModelAliasInput,
): { selection: ModelSelection; rationale: string } | { error: string } {
  if (!input.settings.modelAliasesEnabled) return { error: "Model aliases are off in Labs." };
  const alias = input.settings.modelAliases.find(({ name }) => name === input.alias);
  if (alias === undefined) return { error: "No alias with that name is configured." };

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
      const selection = { ...seatCandidate, instanceId: seat.instanceId };
      if (candidateIssue(input, selection) === null) {
        return { selection, rationale: "Kept on current seat." };
      }
    }
  }
  const skipped: string[] = [];
  for (const selection of alias.candidates) {
    const issue = candidateIssue(input, selection);
    if (issue === null) {
      return {
        selection,
        rationale: skipped.length === 0 ? "First choice." : `Skipped ${skipped[0]}.`,
      };
    }
    skipped.push(
      `${oneLine(selection.instanceId, 40)} · ${oneLine(selection.model, 48)}: ${oneLine(issue, 120)}`,
    );
  }
  return { error: `No candidate can run now: ${skipped.join("; ")}.` };
}
