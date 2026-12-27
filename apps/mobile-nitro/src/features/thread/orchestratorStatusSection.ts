import type { OrchestratorSlashCommand } from "@t3tools/client-runtime/state/orchestrator-weights";

import type { OrchestratorStatusSection } from "../../routes.ts";

/** The status sheet section a local Orchestrator command opens. */
export function orchestratorStatusSection(
  command: OrchestratorSlashCommand,
): OrchestratorStatusSection {
  switch (command) {
    case "weights":
      return "weights";
    case "confidence":
      return "confidence";
    case "orchestrator":
      return "access";
  }
}
