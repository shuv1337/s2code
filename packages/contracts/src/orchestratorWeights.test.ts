import { describe, expect, it } from "@effect/vitest";

import { ProviderInstanceId } from "./providerInstance.ts";
import { summarizeOrchestratorTrials, type OrchestratorTrial } from "./orchestratorWeights.ts";

const trial = (
  id: string,
  model: string,
  recordedAt: string,
  scores: OrchestratorTrial["scores"],
): OrchestratorTrial => ({
  id,
  instanceId: ProviderInstanceId.make("codex"),
  model,
  task: "Fix a failing test",
  scores,
  recordedAt,
});

describe("summarizeOrchestratorTrials", () => {
  it("reports no measured models when nothing was recorded", () => {
    const snapshot = summarizeOrchestratorTrials([]);
    expect(snapshot.models).toEqual([]);
    expect(snapshot.trialCount).toBe(0);
    expect(snapshot.updatedAt).toBeNull();
    expect(snapshot.rubric.correctness).toBe(40);
  });

  it("weights only judged criteria and counts trials for confidence", () => {
    const snapshot = summarizeOrchestratorTrials([
      trial("a", "fast", "2026-12-01T00:00:00.000Z", { correctness: 50, time: 100 }),
      trial("b", "careful", "2026-12-02T00:00:00.000Z", { correctness: 90 }),
      trial("c", "careful", "2026-12-03T00:00:00.000Z", { correctness: 70 }),
      trial("d", "careful", "2026-12-04T00:00:00.000Z", { correctness: 80 }),
    ]);
    expect(snapshot.models.map((model) => [model.model, model.weightedScore])).toEqual([
      ["careful", 80],
      // (50 * 40 + 100 * 10) / 50
      ["fast", 60],
    ]);
    expect(snapshot.models.map((model) => model.confidence)).toEqual(["medium", "low"]);
    expect(snapshot.recentTrials[0]?.id).toBe("d");
    expect(snapshot.updatedAt).toBe("2026-12-04T00:00:00.000Z");
  });
});
