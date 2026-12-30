import {
  ORCHESTRATOR_RUBRIC_CRITERIA,
  OrchestratorWeightsError,
  type OrchestratorConfidence,
  type OrchestratorModelWeight,
  type OrchestratorRubricCriterion,
  type OrchestratorWeightsSnapshot,
} from "@t3tools/contracts/orchestratorWeights";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { mSource, msg, type M } from "gt-i18n";

/** Client-only commands offered in the Orchestrator conversation. None reach a provider. */
export const ORCHESTRATOR_SLASH_COMMANDS = ["weights", "confidence", "orchestrator"] as const;
export type OrchestratorSlashCommand = (typeof ORCHESTRATOR_SLASH_COMMANDS)[number];

export function orchestratorSlashCommandDescription(
  command: OrchestratorSlashCommand,
  resolve: M = mSource,
): string {
  switch (command) {
    case "weights":
      return resolve(msg("Show measured model weights and the scoring rubric"));
    case "confidence":
      return resolve(msg("Show how many trials back each model's score"));
    case "orchestrator":
      return resolve(msg("Show Orchestrator status, access and commands"));
  }
}

/**
 * The Orchestrator command a whole draft names, or null. Only exact commands match, so
 * `/weights tune` and ordinary text still go to the agent.
 */
export function parseOrchestratorSlashCommand(text: string): OrchestratorSlashCommand | null {
  const match = /^\/([a-z]+)$/u.exec(text.trim());
  const name = match?.[1];
  return name !== undefined && (ORCHESTRATOR_SLASH_COMMANDS as ReadonlyArray<string>).includes(name)
    ? (name as OrchestratorSlashCommand)
    : null;
}

export type OrchestratorWeightsIndicator =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unmeasured" }
  | {
      readonly kind: "measured";
      readonly top: OrchestratorModelWeight;
      readonly modelCount: number;
      readonly trialCount: number;
      readonly lowConfidenceCount: number;
      readonly updatedAt: string | null;
    };

/** `snapshot` is undefined while loading and null when the server cannot provide one. */
export function orchestratorWeightsIndicator(
  snapshot: OrchestratorWeightsSnapshot | null | undefined,
): OrchestratorWeightsIndicator {
  if (snapshot === undefined) return { kind: "loading" };
  if (snapshot === null) return { kind: "unavailable" };
  const top = snapshot.models[0];
  if (top === undefined) return { kind: "unmeasured" };
  return {
    kind: "measured",
    top,
    modelCount: snapshot.models.length,
    trialCount: snapshot.trialCount,
    lowConfidenceCount: snapshot.models.filter((model) => model.confidence === "low").length,
    updatedAt: snapshot.updatedAt,
  };
}

export function orchestratorWeightsHeadline(
  indicator: OrchestratorWeightsIndicator,
  resolve: M = mSource,
): string {
  switch (indicator.kind) {
    case "loading":
      return resolve(msg("Checking model weights…"));
    case "unavailable":
      return resolve(msg("Model weights are unavailable on this environment"));
    case "unmeasured":
      return resolve(msg("Model weights have not been measured yet"));
    case "measured": {
      const { modelCount, trialCount } = indicator;
      return resolve(msg`Measured models: ${{ modelCount }}. Trials: ${{ trialCount }}.`);
    }
  }
}

export function orchestratorWeightsDetail(
  indicator: OrchestratorWeightsIndicator,
  resolve: M = mSource,
): string {
  switch (indicator.kind) {
    case "loading":
      return "";
    case "unavailable":
      return resolve(
        msg("Update this environment's S2Code server to measure and keep model weights."),
      );
    case "unmeasured":
      return resolve(
        msg("Draft a comparison to measure model weights. It runs only when you send it."),
      );
    case "measured": {
      const model = indicator.top.model;
      const score = String(indicator.top.weightedScore);
      const confidence = orchestratorConfidenceLabel(indicator.top.confidence, resolve);
      return resolve(msg`Highest: ${{ model }} at ${{ score }}, ${{ confidence }} confidence.`);
    }
  }
}

const isOrchestratorWeightsError = Schema.is(OrchestratorWeightsError);

/** A server that has the feature says why it failed; without a reason, the server predates it. */
export function orchestratorWeightsUnavailableDetail(
  failure: unknown,
  resolve: M = mSource,
): string {
  return isOrchestratorWeightsError(failure)
    ? failure.detail
    : orchestratorWeightsDetail({ kind: "unavailable" }, resolve);
}

export function orchestratorConfidenceLabel(
  confidence: OrchestratorConfidence,
  resolve: M = mSource,
): string {
  switch (confidence) {
    case "low":
      return resolve(msg("low"));
    case "medium":
      return resolve(msg("medium"));
    case "high":
      return resolve(msg("high"));
  }
}

export function orchestratorConfidenceExplanation(resolve: M = mSource): string {
  return resolve(
    msg(
      "Confidence counts the trials behind a score: low under 3, medium 3 or 4, high 5 or more. It does not reflect quota or provider health.",
    ),
  );
}

export function orchestratorRubricExplanation(resolve: M = mSource): string {
  return resolve(
    msg(
      "Rubric weights are defaults used to combine trial scores. They are not measurements, and the Orchestrator never changes routing from them on its own.",
    ),
  );
}

export function orchestratorCriterionLabel(
  criterion: OrchestratorRubricCriterion,
  resolve: M = mSource,
): string {
  switch (criterion) {
    case "correctness":
      return resolve(msg("Correctness"));
    case "quality":
      return resolve(msg("Quality and maintainability"));
    case "instructionAdherence":
      return resolve(msg("Instruction adherence"));
    case "independence":
      return resolve(msg("Independence and recovery"));
    case "time":
      return resolve(msg("Time"));
    case "quotaEfficiency":
      return resolve(msg("Quota efficiency"));
  }
}

export const orchestratorRubricRows = (
  snapshot: Pick<OrchestratorWeightsSnapshot, "rubric">,
  resolve: M = mSource,
) =>
  ORCHESTRATOR_RUBRIC_CRITERIA.map((criterion) => ({
    criterion,
    label: orchestratorCriterionLabel(criterion, resolve),
    weight: snapshot.rubric[criterion],
  }));

export function orchestratorAccessLabel(mode: RuntimeMode, resolve: M): string {
  switch (mode) {
    case "approval-required":
      return resolve(msg("Supervised"));
    case "auto-accept-edits":
      return resolve(msg("Auto-accept edits"));
    case "auto":
      return resolve(msg("Auto"));
    case "full-access":
      return resolve(msg("Full access"));
  }
}

export function orchestratorPendingAccessNote(mode: RuntimeMode, resolve: M): string {
  return resolve(
    msg`Changes to ${{ mode: orchestratorAccessLabel(mode, resolve) }} from your next message.`,
  );
}

/** What project assignments get from this thread's runtime mode. */
export function orchestratorAccessSummary(mode: RuntimeMode, resolve: M = mSource): string {
  switch (mode) {
    case "full-access":
      return resolve(
        msg(
          "Project assignments inherit Full access from this thread. Provider support, managed policy, narrower nested requests and an agent's own approval rules can still limit them.",
        ),
      );
    case "auto":
      return resolve(
        msg(
          "Project assignments inherit Auto from this thread. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
    case "auto-accept-edits":
      return resolve(
        msg(
          "Project assignments inherit Auto-accept edits from this thread. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
    case "approval-required":
      return resolve(
        msg(
          "Project assignments run Supervised, like this thread, and ask for approvals. Choose Full access in the composer for broader access, within provider and policy limits.",
        ),
      );
  }
}

export function orchestratorCommandsHint(resolve: M = mSource): string {
  return resolve(msg("Type /weights, /confidence or /orchestrator for details."));
}

/**
 * A draft the user reviews and sends; it never starts a comparison by itself. Agent prompts stay
 * English.
 */
export const ORCHESTRATOR_MEASURE_PROMPT =
  "Run a model comparison to measure the Orchestrator weights. First ask me which task, project and models to compare, and confirm before any paid runs. Score each trial from 0 to 100 on correctness, quality, instruction adherence, independence, time and quota efficiency, then record the results with orchestrator_record_trials.";

/**
 * Composer text after "Draft a comparison". An empty draft becomes the prompt. Text the user
 * already wrote stays, with the prompt on a new paragraph. A draft that already ends with the
 * prompt is left alone (`null`).
 */
export function orchestratorComparisonDraft(current: string): string | null {
  const trimmed = current.trim();
  if (trimmed === "") return ORCHESTRATOR_MEASURE_PROMPT;
  if (trimmed.endsWith(ORCHESTRATOR_MEASURE_PROMPT)) return null;
  return `${current.trimEnd()}\n\n${ORCHESTRATOR_MEASURE_PROMPT}`;
}

/**
 * The Orchestrator's current provider session, from its fresh-context runs (`/clear`): how many
 * there are and the latest one's id. A new marker means a new session, which shows the status
 * card again.
 */
export function orchestratorSessionMarker(
  runs: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly freshContext?: boolean | undefined;
  }>,
): string {
  const fresh = runs.filter((run) => run.freshContext === true && run.status !== "rolled_back");
  return `${fresh.length}:${fresh.at(-1)?.id ?? "start"}`;
}

const sessionOrdinal = (marker: string) => Number.parseInt(marker, 10);

export interface OrchestratorStatusDismissal {
  readonly session: string;
  /** Dismissed after `/clear` armed a fresh session, so it also covers the one session it starts. */
  readonly armed: boolean;
}

/** Status cards dismissed this app session, by scoped thread key. */
export const orchestratorStatusDismissalsAtom = Atom.make<
  Readonly<Record<string, OrchestratorStatusDismissal>>
>({}).pipe(Atom.keepAlive, Atom.withLabel("orchestrator-status-dismissals"));

export function isOrchestratorStatusDismissed(
  dismissal: OrchestratorStatusDismissal | undefined,
  session: string,
): boolean {
  if (dismissal === undefined) return false;
  if (dismissal.session === session) return true;
  return dismissal.armed && sessionOrdinal(session) === sessionOrdinal(dismissal.session) + 1;
}

export function withOrchestratorStatusDismissed(
  dismissals: Readonly<Record<string, OrchestratorStatusDismissal>>,
  threadKey: string,
  dismissal: OrchestratorStatusDismissal,
): Readonly<Record<string, OrchestratorStatusDismissal>> {
  return { ...dismissals, [threadKey]: dismissal };
}

/** Call when `/clear` arms a fresh session in the Orchestrator, so its card shows again. */
export function withoutOrchestratorStatusDismissal(
  dismissals: Readonly<Record<string, OrchestratorStatusDismissal>>,
  threadKey: string,
): Readonly<Record<string, OrchestratorStatusDismissal>> {
  if (!(threadKey in dismissals)) return dismissals;
  const { [threadKey]: _removed, ...rest } = dismissals;
  return rest;
}
