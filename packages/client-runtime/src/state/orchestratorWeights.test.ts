import { describe, expect, it } from "@effect/vitest";

import {
  isOrchestratorStatusDismissed,
  ORCHESTRATOR_MEASURE_PROMPT,
  orchestratorComparisonDraft,
  orchestratorSessionMarker,
} from "./orchestratorWeights.ts";

describe("orchestratorComparisonDraft", () => {
  it("fills an empty composer and keeps text the user already wrote", () => {
    expect(orchestratorComparisonDraft("")).toBe(ORCHESTRATOR_MEASURE_PROMPT);
    expect(orchestratorComparisonDraft("  \n")).toBe(ORCHESTRATOR_MEASURE_PROMPT);

    const notes = "Compare only the small models, and skip paid runs.";
    expect(orchestratorComparisonDraft(notes)).toBe(`${notes}\n\n${ORCHESTRATOR_MEASURE_PROMPT}`);
    expect(orchestratorComparisonDraft(`  ${notes}  `)).toBe(
      `  ${notes}\n\n${ORCHESTRATOR_MEASURE_PROMPT}`,
    );
  });

  it("does not add the prompt again once the draft already ends with it", () => {
    expect(orchestratorComparisonDraft(ORCHESTRATOR_MEASURE_PROMPT)).toBeNull();
    expect(orchestratorComparisonDraft(`  ${ORCHESTRATOR_MEASURE_PROMPT}\n`)).toBeNull();
    expect(orchestratorComparisonDraft(`notes\n\n${ORCHESTRATOR_MEASURE_PROMPT}`)).toBeNull();
  });
});

const run = (id: string, freshContext = false) => ({ id, status: "completed", freshContext });

describe("Orchestrator status dismissal", () => {
  const initial = orchestratorSessionMarker([run("r1")]);
  const first = orchestratorSessionMarker([run("r1"), run("r2", true)]);
  const second = orchestratorSessionMarker([run("r1"), run("r2", true), run("r3", true)]);

  it("returns in a fresh session and stays hidden within one", () => {
    const dismissal = { session: initial, armed: false };
    expect(isOrchestratorStatusDismissed(dismissal, initial)).toBe(true);
    expect(isOrchestratorStatusDismissed(dismissal, first)).toBe(false);
  });

  it("covers only the session an armed /clear starts", () => {
    const dismissal = { session: initial, armed: true };
    expect(isOrchestratorStatusDismissed(dismissal, first)).toBe(true);
    expect(isOrchestratorStatusDismissed(dismissal, second)).toBe(false);
  });
});
