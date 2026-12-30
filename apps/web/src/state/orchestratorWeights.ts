import {
  orchestratorWeightsDetail,
  orchestratorWeightsHeadline,
  orchestratorWeightsIndicator,
  orchestratorWeightsUnavailableDetail,
} from "@t3tools/client-runtime/state/orchestrator-weights";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

/** Streams the environment's measured weights while mounted; only Orchestrator status UI uses it. */
export function useOrchestratorWeights(environmentId: EnvironmentId) {
  const m = useMessages();
  const { data, failure, error, refresh } = useEnvironmentQuery(
    serverEnvironment.orchestratorWeights({ environmentId, input: {} }),
  );
  const snapshot = data ?? (error === null ? undefined : null);
  const indicator = orchestratorWeightsIndicator(snapshot);
  return {
    snapshot,
    indicator,
    headline: orchestratorWeightsHeadline(indicator, m),
    detail:
      indicator.kind === "unavailable"
        ? orchestratorWeightsUnavailableDetail(failure, m)
        : orchestratorWeightsDetail(indicator, m),
    refresh,
  };
}
