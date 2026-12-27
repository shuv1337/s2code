import { ORCHESTRATOR_MEASURE_PROMPT } from "@t3tools/client-runtime/state/orchestrator-weights";
import { describe, expect, it } from "vite-plus/test";

import { orchestratorComparisonDraft } from "./orchestratorComparisonDraft.ts";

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
