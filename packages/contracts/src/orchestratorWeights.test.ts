import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { ProviderInstanceId } from "./providerInstance.ts";
import { ThreadId } from "./baseSchemas.ts";
import {
  OrchestratorRecordTrialsInput,
  summarizeOrchestratorTrials,
  type OrchestratorTrial,
} from "./orchestratorWeights.ts";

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

describe("OrchestratorRecordTrialsInput", () => {
  const decode = Schema.decodeUnknownExit(OrchestratorRecordTrialsInput);
  const input = (scores: unknown, identity: object = { trialKey: "parser-1" }) => ({
    trials: [
      { instanceId: "codex", model: "fast", task: "Fix a failing test", scores, ...identity },
    ],
  });

  it("requires a stable identity so a retry cannot count twice", () => {
    expect(decode(input({ correctness: 80 }, {}))._tag).toBe("Failure");
    expect(decode(input({ correctness: 80 }, { threadId: "thread-1" }))._tag).toBe("Success");
  });

  it("rejects trials that judged nothing, including unknown criteria", () => {
    expect(decode(input({}))._tag).toBe("Failure");
    expect(decode(input({ vibes: 90 }))._tag).toBe("Failure");
  });

  it("accepts a legitimate zero", () => {
    expect(decode(input({ correctness: 0 }))._tag).toBe("Success");
  });
});

describe("repeated trials", () => {
  it("counts one trial delivered twice once, and never counts unjudged trials", () => {
    const threadId = ThreadId.make("thread-1");
    const snapshot = summarizeOrchestratorTrials([
      { ...trial("a", "fast", "2026-12-01T00:00:00.000Z", { correctness: 40 }), threadId },
      { ...trial("b", "fast", "2026-12-01T00:01:00.000Z", { correctness: 60 }), threadId },
      trial("c", "empty", "2026-12-02T00:00:00.000Z", {}),
    ]);
    expect(snapshot.trialCount).toBe(1);
    expect(
      snapshot.models.map((model) => [model.model, model.trialCount, model.weightedScore]),
    ).toEqual([["fast", 1, 60]]);
  });
});
