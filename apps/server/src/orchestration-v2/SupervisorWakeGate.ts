import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { belowMinimumModes, type DispatchModes } from "./DispatchModeLimit.ts";

export const WAKE_MODE_REFUSAL = "Supervisor wake requires a broader execution mode.";
export const WAKE_WITHDRAWN = "Supervisor wake was withdrawn.";

export const readSupervisorWakeGate = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  messageId: MessageId,
  modes: DispatchModes,
  turnModes?: DispatchModes | null,
) {
  const [row] = yield* sql<{
    state: string;
    required_runtime_mode: RuntimeMode | null;
    required_interaction_mode: ProviderInteractionMode | null;
  }>`
    SELECT state, required_runtime_mode, required_interaction_mode
    FROM shuv_supervisor_deliveries
    WHERE claimed_target_thread_id = ${threadId} AND delivery_receipt_id = ${messageId}
  `;
  // A transferred or retried claim no longer owns its old receipt.
  if (row === undefined) {
    return messageId.startsWith("message:supervisor-wake:")
      ? { refusal: WAKE_WITHDRAWN }
      : undefined;
  }
  if (row.state === "cancelling" || row.state === "cancelled" || row.state === "superseding") {
    return { refusal: WAKE_WITHDRAWN };
  }
  const minimum = {
    minRuntimeMode: row.required_runtime_mode,
    minInteractionMode: row.required_interaction_mode,
  };
  // A legacy claim without a source projection or an attempt without started modes
  // cannot prove it meets the wake's floor.
  const incompatible =
    minimum.minRuntimeMode === null ||
    minimum.minInteractionMode === null ||
    belowMinimumModes(minimum, modes) ||
    turnModes === null ||
    (turnModes !== undefined && belowMinimumModes(minimum, turnModes));
  return { refusal: incompatible ? WAKE_MODE_REFUSAL : undefined };
});
