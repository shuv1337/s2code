import { ORCHESTRATOR_MEASURE_PROMPT } from "@t3tools/client-runtime/state/orchestrator-weights";

/**
 * Composer text after "Draft a comparison".
 * An empty draft becomes the prompt. Text the user already wrote stays, with the prompt on a new
 * paragraph. A draft that already ends with the prompt is left alone (`null`).
 */
export function orchestratorComparisonDraft(current: string): string | null {
  const trimmed = current.trim();
  if (trimmed === "") return ORCHESTRATOR_MEASURE_PROMPT;
  if (trimmed.endsWith(ORCHESTRATOR_MEASURE_PROMPT)) return null;
  return `${current.trimEnd()}\n\n${ORCHESTRATOR_MEASURE_PROMPT}`;
}
