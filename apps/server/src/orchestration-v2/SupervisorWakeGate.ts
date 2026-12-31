import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import {
  belowMinimumModes,
  exceededDispatchModeLimit,
  type DispatchModes,
} from "./DispatchModeLimit.ts";

export const WAKE_MODE_REFUSAL = "Supervisor wake is outside the permitted execution modes.";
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
    admission_origin: string;
    max_runtime_mode: RuntimeMode | null;
    max_interaction_mode: ProviderInteractionMode | null;
    active: number;
    required_runtime_mode: RuntimeMode | null;
    required_interaction_mode: ProviderInteractionMode | null;
    runtime_mode: RuntimeMode | null;
    interaction_mode: ProviderInteractionMode | null;
  }>`
    SELECT wake.state, wake.admission_origin, max_runtime_mode, max_interaction_mode, required_runtime_mode, required_interaction_mode, source.runtime_mode, source.interaction_mode,
      CASE WHEN wake.admission_origin = 'inbound' THEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_threads AS target
        WHERE target.thread_id = ${threadId} AND target.project_id = wake.claimed_target_project_id
      ) ELSE EXISTS (
        SELECT 1 FROM shuv_lead_bindings AS binding
        WHERE binding.home_environment_id = wake.recipient_home_environment_id
          AND binding.lead_id = wake.recipient_lead_id AND binding.state = 'active'
          AND binding.generation = wake.claimed_generation
          AND binding.target_environment_id = wake.claimed_target_environment_id
          AND binding.target_thread_id = ${threadId}
      ) END AS active
    FROM shuv_supervisor_deliveries AS wake
    LEFT JOIN shuv_supervision_edges AS edge ON edge.child_key = wake.admitted_child_key
      AND edge.revision = wake.admitted_edge_revision
      AND edge.parent_lead_id = wake.recipient_lead_id
      AND edge.parent_home_environment_id = wake.recipient_home_environment_id
    LEFT JOIN orchestration_v2_projection_threads AS source ON edge.child_key IS NOT NULL
      AND wake.source_environment_id = wake.claimed_target_environment_id
      AND source.thread_id = wake.source_thread_id
    WHERE claimed_target_thread_id = ${threadId} AND delivery_receipt_id = ${messageId}
      AND (wake.admission_origin = 'inbound' OR wake.claimed_peer_link_id IS NULL)
    UNION ALL
    SELECT 'dispatched', admission_origin, json_extract(pending_retarget_json, '$.maxRuntimeMode'),
      json_extract(pending_retarget_json, '$.maxInteractionMode'), required_runtime_mode, required_interaction_mode,
      json_extract(pending_retarget_json, '$.requiredRuntimeMode'),
      json_extract(pending_retarget_json, '$.requiredInteractionMode'),
      EXISTS (SELECT 1 FROM orchestration_v2_projection_threads AS target
        WHERE target.thread_id = ${threadId} AND target.project_id = json_extract(pending_retarget_json, '$.target.projectId'))
    FROM shuv_supervisor_deliveries
    WHERE admission_origin = 'inbound' AND state = 'superseding'
      AND json_extract(pending_retarget_json, '$.receipt') = ${messageId}
      AND json_extract(pending_retarget_json, '$.target.threadId') = ${threadId}
  `;
  // A transferred or retried claim no longer owns its old receipt.
  if (row === undefined) {
    return messageId.startsWith("message:supervisor-wake:")
      ? { refusal: WAKE_WITHDRAWN }
      : undefined;
  }
  if (!row.active || (row.state !== "dispatched" && row.state !== "acknowledged")) {
    return { refusal: WAKE_WITHDRAWN };
  }
  if (row.admission_origin === "inbound") {
    if (row.max_runtime_mode === null || row.max_interaction_mode === null)
      return { refusal: WAKE_MODE_REFUSAL };
    const limit = { runtimeMode: row.max_runtime_mode, interactionMode: row.max_interaction_mode };
    if (
      exceededDispatchModeLimit(limit, modes) ||
      (turnModes && exceededDispatchModeLimit(limit, turnModes))
    )
      return { refusal: WAKE_MODE_REFUSAL };
  }
  const minimum = {
    minRuntimeMode: row.required_runtime_mode,
    minInteractionMode: row.required_interaction_mode,
  };
  const live = { minRuntimeMode: row.runtime_mode, minInteractionMode: row.interaction_mode };
  // A legacy claim without a source projection or an attempt without started modes
  // cannot prove it meets the wake's floor.
  const incompatible =
    minimum.minRuntimeMode === null ||
    minimum.minInteractionMode === null ||
    belowMinimumModes(minimum, modes) ||
    belowMinimumModes(live, modes) ||
    turnModes === null ||
    (turnModes !== undefined &&
      (belowMinimumModes(minimum, turnModes) || belowMinimumModes(live, turnModes)));
  return { refusal: incompatible ? WAKE_MODE_REFUSAL : undefined };
});
