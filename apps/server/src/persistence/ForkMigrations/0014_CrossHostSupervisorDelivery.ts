import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // SQLite needs a table rebuild to widen the delivery state CHECK.
  yield* sql`ALTER TABLE shuv_supervisor_deliveries RENAME TO shuv_supervisor_deliveries_0013`;
  yield* sql`
    CREATE TABLE shuv_supervisor_deliveries (
      event_key TEXT PRIMARY KEY NOT NULL,
      recipient_home_environment_id TEXT NOT NULL,
      recipient_lead_id TEXT NOT NULL,
      source_environment_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('completion', 'question', 'blocked', 'pr-terminal')),
      payload_fingerprint TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'acknowledged', 'blocked', 'cancelling', 'cancelled', 'superseding', 'unresolved')),
      claimed_generation INTEGER CHECK (claimed_generation IS NULL OR claimed_generation >= 1),
      claimed_target_environment_id TEXT,
      claimed_target_thread_id TEXT,
      delivery_receipt_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      admitted_child_key TEXT,
      admitted_edge_revision INTEGER,
      required_runtime_mode TEXT CHECK (required_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
      required_interaction_mode TEXT CHECK (required_interaction_mode IN ('plan', 'default')),
      max_runtime_mode TEXT CHECK (max_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
      max_interaction_mode TEXT CHECK (max_interaction_mode IN ('plan', 'default')),
      cancellation_kind TEXT CHECK (cancellation_kind IN ('transfer', 'final')),
      admission_origin TEXT NOT NULL DEFAULT 'local' CHECK (admission_origin IN ('local', 'inbound')),
      inbound_peer_session_id TEXT,
      claimed_target_project_id TEXT,
      claimed_peer_link_id TEXT,
      pending_retarget_json TEXT,
      uncertain_replacement_generation INTEGER CHECK (uncertain_replacement_generation >= 1),
      cancel_requested_at TEXT,
      cancel_requested_generation INTEGER CHECK (cancel_requested_generation >= 1),
      CHECK ((admission_origin = 'local') = (inbound_peer_session_id IS NULL))
    )
  `;

  yield* sql`
    INSERT INTO shuv_supervisor_deliveries (
      event_key, recipient_home_environment_id, recipient_lead_id,
      source_environment_id, source_thread_id, event_kind,
      payload_fingerprint, payload_json, state, claimed_generation,
      claimed_target_environment_id, claimed_target_thread_id, delivery_receipt_id,
      attempt_count, next_retry_at, last_error, created_at, updated_at,
      admitted_child_key, admitted_edge_revision, required_runtime_mode, required_interaction_mode, cancellation_kind
    )
    SELECT * FROM shuv_supervisor_deliveries_0013
  `;
  yield* sql`DROP TABLE shuv_supervisor_deliveries_0013`;
  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_pending_retry_idx
    ON shuv_supervisor_deliveries (next_retry_at, created_at)
    WHERE admission_origin = 'local' AND state = 'pending'
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_dispatched_lead_idx
    ON shuv_supervisor_deliveries (recipient_home_environment_id, recipient_lead_id, claimed_generation)
    WHERE admission_origin = 'local' AND state IN ('dispatched', 'cancelling', 'superseding')
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_target_receipt_idx
    ON shuv_supervisor_deliveries (claimed_target_thread_id, delivery_receipt_id)
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_source_idx
    ON shuv_supervisor_deliveries (source_environment_id, source_thread_id, event_kind, state)
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_retarget_idx
    ON shuv_supervisor_deliveries (json_extract(pending_retarget_json, '$.receipt'))
    WHERE admission_origin = 'inbound' AND state = 'superseding'
  `;
  yield* sql`
    CREATE TABLE shuv_supervisor_inbound_fences (
      inbound_peer_session_id TEXT NOT NULL,
      event_key TEXT NOT NULL,
      fenced_generation INTEGER NOT NULL CHECK (fenced_generation >= 1),
      reason TEXT NOT NULL CHECK (reason IN ('transfer', 'final')),
      updated_at TEXT NOT NULL,
      PRIMARY KEY (inbound_peer_session_id, event_key)
    )
  `;
  yield* sql`ALTER TABLE shuv_supervision_edges ADD COLUMN revalidation_pending_at TEXT`;
});
