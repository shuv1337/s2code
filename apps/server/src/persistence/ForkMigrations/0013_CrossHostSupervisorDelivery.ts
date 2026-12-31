import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE shuv_supervisor_deliveries_0013 (
      event_key TEXT PRIMARY KEY NOT NULL,
      admission_origin TEXT NOT NULL DEFAULT 'local' CHECK (admission_origin IN ('local', 'inbound')),
      inbound_peer_session_id TEXT,
      recipient_home_environment_id TEXT NOT NULL,
      recipient_lead_id TEXT NOT NULL,
      source_environment_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      event_kind TEXT NOT NULL CHECK (event_kind IN ('completion', 'question', 'blocked', 'pr-terminal')),
      payload_fingerprint TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'superseding', 'cancelling', 'acknowledged', 'blocked', 'cancelled')),
      claimed_generation INTEGER CHECK (claimed_generation IS NULL OR claimed_generation >= 1),
      claimed_target_environment_id TEXT,
      claimed_target_project_id TEXT,
      claimed_target_thread_id TEXT,
      delivery_receipt_id TEXT,
      pending_retarget_json TEXT,
      cancel_requested_at TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (admission_origin = 'local' AND inbound_peer_session_id IS NULL) OR
        (admission_origin = 'inbound' AND inbound_peer_session_id IS NOT NULL)
      ),
      CHECK (
        (state = 'superseding' AND pending_retarget_json IS NOT NULL) OR
        (state != 'superseding' AND pending_retarget_json IS NULL)
      ),
      CHECK (
        (state = 'cancelling' AND cancel_requested_at IS NOT NULL) OR
        (state != 'cancelling' AND cancel_requested_at IS NULL)
      )
    )
  `;

  yield* sql`
    INSERT INTO shuv_supervisor_deliveries_0013 (
      event_key, admission_origin, inbound_peer_session_id,
      recipient_home_environment_id, recipient_lead_id,
      source_environment_id, source_thread_id, event_kind,
      payload_fingerprint, payload_json, state,
      claimed_generation, claimed_target_environment_id, claimed_target_project_id,
      claimed_target_thread_id, delivery_receipt_id,
      pending_retarget_json, cancel_requested_at,
      attempt_count, next_retry_at, last_error,
      created_at, updated_at
    )
    SELECT
      event_key, 'local', NULL,
      recipient_home_environment_id, recipient_lead_id,
      source_environment_id, source_thread_id, event_kind,
      payload_fingerprint, payload_json, state,
      claimed_generation, claimed_target_environment_id, NULL,
      claimed_target_thread_id, delivery_receipt_id,
      NULL, NULL,
      attempt_count, next_retry_at, last_error,
      created_at, updated_at
    FROM shuv_supervisor_deliveries
  `;

  yield* sql`DROP TABLE shuv_supervisor_deliveries`;
  yield* sql`ALTER TABLE shuv_supervisor_deliveries_0013 RENAME TO shuv_supervisor_deliveries`;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_pending_retry_idx
    ON shuv_supervisor_deliveries (next_retry_at, created_at)
    WHERE admission_origin = 'local' AND state = 'pending'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_dispatched_lead_idx
    ON shuv_supervisor_deliveries (recipient_home_environment_id, recipient_lead_id, claimed_generation)
    WHERE admission_origin = 'local' AND state IN ('dispatched', 'superseding', 'cancelling')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_local_inflight_idx
    ON shuv_supervisor_deliveries (next_retry_at, created_at)
    WHERE admission_origin = 'local' AND state IN ('dispatched', 'superseding', 'cancelling')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_dispatched_target_idx
    ON shuv_supervisor_deliveries (claimed_target_environment_id, claimed_target_thread_id, delivery_receipt_id)
    WHERE state IN ('dispatched', 'superseding', 'cancelling')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_source_idx
    ON shuv_supervisor_deliveries (source_environment_id, source_thread_id, event_kind, state)
  `;
});
