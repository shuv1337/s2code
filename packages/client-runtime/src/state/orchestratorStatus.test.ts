import { describe, expect, it } from "@effect/vitest";

import { isOrchestratorStatusDismissed, orchestratorSessionMarker } from "./orchestratorStatus.ts";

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
