import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** What a model-comparison trial is scored on. */
export const ORCHESTRATOR_RUBRIC_CRITERIA = [
  "correctness",
  "quality",
  "instructionAdherence",
  "independence",
  "time",
  "quotaEfficiency",
] as const;
export const OrchestratorRubricCriterion = Schema.Literals(ORCHESTRATOR_RUBRIC_CRITERIA);
export type OrchestratorRubricCriterion = typeof OrchestratorRubricCriterion.Type;

/** Percentage weight of each criterion. These are defaults, not measurements. */
export const ORCHESTRATOR_DEFAULT_RUBRIC: Readonly<Record<OrchestratorRubricCriterion, number>> = {
  correctness: 40,
  quality: 20,
  instructionAdherence: 15,
  independence: 10,
  time: 10,
  quotaEfficiency: 5,
};

const CriterionScore = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

/** Scores from 0 to 100. A criterion left out was not judged and does not count. */
const CriterionScoresFields = Schema.Struct({
  correctness: Schema.optionalKey(CriterionScore),
  quality: Schema.optionalKey(CriterionScore),
  instructionAdherence: Schema.optionalKey(CriterionScore),
  independence: Schema.optionalKey(CriterionScore),
  time: Schema.optionalKey(CriterionScore),
  quotaEfficiency: Schema.optionalKey(CriterionScore),
});
export const OrchestratorCriterionScores = CriterionScoresFields;
export type OrchestratorCriterionScores = typeof OrchestratorCriterionScores.Type;

/** True when a trial judged at least one rubric criterion. Unknown keys never count. */
const hasJudgedCriterion = (scores: OrchestratorCriterionScores) =>
  ORCHESTRATOR_RUBRIC_CRITERIA.some((criterion) => scores[criterion] !== undefined);

/** Recorded scores must judge something, so an empty object cannot create a measured model. */
const JudgedCriterionScores = OrchestratorCriterionScores.check(
  Schema.makeFilter(hasJudgedCriterion, {
    description: "at least one rubric criterion scored from 0 to 100",
  }),
);

export const OrchestratorTrialId = TrimmedNonEmptyString.check(Schema.isMaxLength(128));

const OrchestratorTrialFields = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  task: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  scores: JudgedCriterionScores,
  note: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
  /** The thread the trial ran in, when there is one. */
  threadId: Schema.optionalKey(ThreadId),
  /** A stable id for a trial without its own thread, so a retried record replaces it. */
  trialKey: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
});

/**
 * One measured trial a person or agent recorded after actually running it. It needs a stable
 * identity, its thread or a `trialKey`, so delivering it again never counts as new evidence.
 */
export const OrchestratorTrialInput = OrchestratorTrialFields.check(
  Schema.makeFilter((trial) => trial.threadId !== undefined || trial.trialKey !== undefined, {
    description: "a threadId or trialKey that identifies the trial",
  }),
);
export type OrchestratorTrialInput = typeof OrchestratorTrialInput.Type;

export const OrchestratorTrial = Schema.Struct({
  ...OrchestratorTrialFields.fields,
  id: OrchestratorTrialId,
  recordedAt: IsoDateTime,
});
export type OrchestratorTrial = typeof OrchestratorTrial.Type;

/** How many trials back a model's score. Not quota, not provider health. */
export const OrchestratorConfidence = Schema.Literals(["low", "medium", "high"]);
export type OrchestratorConfidence = typeof OrchestratorConfidence.Type;

export const OrchestratorModelWeight = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: Schema.String,
  trialCount: NonNegativeInt,
  /** Rubric-weighted average over the criteria its trials judged, 0 to 100. */
  weightedScore: Schema.Finite,
  averages: OrchestratorCriterionScores,
  confidence: OrchestratorConfidence,
  lastRecordedAt: IsoDateTime,
});
export type OrchestratorModelWeight = typeof OrchestratorModelWeight.Type;

export const OrchestratorWeightsSnapshot = Schema.Struct({
  /** The rubric scores are weighted with. Always the defaults today. */
  rubric: Schema.Struct({
    correctness: Schema.Finite,
    quality: Schema.Finite,
    instructionAdherence: Schema.Finite,
    independence: Schema.Finite,
    time: Schema.Finite,
    quotaEfficiency: Schema.Finite,
  }),
  /** Measured models, best weighted score first. Empty until a trial is recorded. */
  models: Schema.Array(OrchestratorModelWeight),
  /** The most recent trials, newest first, so a person can audit or remove one. */
  recentTrials: Schema.Array(OrchestratorTrial),
  trialCount: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type OrchestratorWeightsSnapshot = typeof OrchestratorWeightsSnapshot.Type;

export const OrchestratorRecordTrialsInput = Schema.Struct({
  trials: Schema.Array(OrchestratorTrialInput).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export type OrchestratorRecordTrialsInput = typeof OrchestratorRecordTrialsInput.Type;

export const OrchestratorClearTrialsInput = Schema.Struct({
  /** Trials to remove. Omit to remove every recorded trial. */
  trialIds: Schema.optionalKey(
    Schema.Array(OrchestratorTrialId).check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  ),
});
export type OrchestratorClearTrialsInput = typeof OrchestratorClearTrialsInput.Type;

export class OrchestratorWeightsError extends Schema.TaggedError<OrchestratorWeightsError>()(
  "OrchestratorWeightsError",
  {
    reason: Schema.Literals(["disabled", "readFailed", "writeFailed"]),
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/** The store keeps at most this many trials, dropping the oldest. */
export const ORCHESTRATOR_MAX_TRIALS = 500;
/** Trials listed in a snapshot's `recentTrials`. */
const ORCHESTRATOR_RECENT_TRIALS = 20;

function orchestratorConfidence(trialCount: number): OrchestratorConfidence {
  if (trialCount >= 5) return "high";
  if (trialCount >= 3) return "medium";
  return "low";
}

/** Identifies one trial, so a repeated delivery of it is not counted as new evidence. */
export const orchestratorTrialKey = (
  trial: Pick<OrchestratorTrialInput, "instanceId" | "model" | "task" | "threadId" | "trialKey">,
) =>
  trial.trialKey !== undefined
    ? [trial.instanceId, trial.model, "key", trial.trialKey].join("\u0000")
    : trial.threadId !== undefined
      ? [trial.instanceId, trial.model, trial.task, trial.threadId].join("\u0000")
      : undefined;

/** Trials that count as evidence: judged ones, keeping only the newest of each repeated trial. */
function countedOrchestratorTrials(
  trials: ReadonlyArray<OrchestratorTrial>,
): ReadonlyArray<OrchestratorTrial> {
  const newest = new Map<string, OrchestratorTrial>();
  const counted: Array<OrchestratorTrial> = [];
  for (const trial of trials) {
    if (!hasJudgedCriterion(trial.scores)) continue;
    const key = orchestratorTrialKey(trial);
    if (key === undefined) {
      counted.push(trial);
      continue;
    }
    const previous = newest.get(key);
    if (previous === undefined || trial.recordedAt >= previous.recordedAt) newest.set(key, trial);
  }
  return [...counted, ...newest.values()];
}

/** Averages each criterion a model's trials judged, then weights the judged criteria only. */
export function summarizeOrchestratorTrials(
  trials: ReadonlyArray<OrchestratorTrial>,
  rubric: Readonly<Record<OrchestratorRubricCriterion, number>> = ORCHESTRATOR_DEFAULT_RUBRIC,
): OrchestratorWeightsSnapshot {
  const counted = countedOrchestratorTrials(trials);
  const byModel = new Map<string, Array<OrchestratorTrial>>();
  for (const trial of counted) {
    const key = `${trial.instanceId}\u0000${trial.model}`;
    const group = byModel.get(key);
    if (group === undefined) byModel.set(key, [trial]);
    else group.push(trial);
  }
  const models = [...byModel.values()].map((group): OrchestratorModelWeight => {
    const averages: Partial<Record<OrchestratorRubricCriterion, number>> = {};
    let weighted = 0;
    let weightTotal = 0;
    for (const criterion of ORCHESTRATOR_RUBRIC_CRITERIA) {
      const values = group.flatMap((trial) => {
        const value = trial.scores[criterion];
        return value === undefined ? [] : [value];
      });
      if (values.length === 0) continue;
      const average = values.reduce((sum, value) => sum + value, 0) / values.length;
      averages[criterion] = Math.round(average * 10) / 10;
      weighted += average * rubric[criterion];
      weightTotal += rubric[criterion];
    }
    const first = group[0]!;
    return {
      instanceId: first.instanceId,
      model: first.model,
      trialCount: group.length,
      weightedScore: weightTotal === 0 ? 0 : Math.round((weighted / weightTotal) * 10) / 10,
      averages,
      confidence: orchestratorConfidence(group.length),
      lastRecordedAt: group.reduce(
        (latest, trial) => (trial.recordedAt > latest ? trial.recordedAt : latest),
        first.recordedAt,
      ),
    };
  });
  const newestFirst = [...counted].sort((left, right) =>
    right.recordedAt.localeCompare(left.recordedAt),
  );
  return {
    rubric: { ...rubric },
    models: models.sort(
      (left, right) =>
        right.weightedScore - left.weightedScore || right.trialCount - left.trialCount,
    ),
    recentTrials: newestFirst.slice(0, ORCHESTRATOR_RECENT_TRIALS),
    trialCount: counted.length,
    updatedAt: newestFirst[0]?.recordedAt ?? null,
  };
}
