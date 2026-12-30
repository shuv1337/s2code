import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS shuv_supervisor_deliveries (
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
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'acknowledged', 'blocked', 'cancelled')),
      claimed_generation INTEGER CHECK (claimed_generation IS NULL OR claimed_generation >= 1),
      claimed_target_environment_id TEXT,
      claimed_target_project_id TEXT,
      claimed_target_thread_id TEXT,
      delivery_receipt_id TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK (
        (admission_origin = 'local' AND inbound_peer_session_id IS NULL) OR
        (admission_origin = 'inbound' AND inbound_peer_session_id IS NOT NULL)
      )
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_pending_retry_idx
    ON shuv_supervisor_deliveries (next_retry_at, created_at)
    WHERE state = 'pending' AND admission_origin = 'local'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_dispatched_lead_idx
    ON shuv_supervisor_deliveries (recipient_home_environment_id, recipient_lead_id, claimed_generation)
    WHERE state = 'dispatched' AND admission_origin = 'local'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_dispatched_target_idx
    ON shuv_supervisor_deliveries (claimed_target_environment_id, claimed_target_thread_id, delivery_receipt_id)
    WHERE state = 'dispatched'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_source_idx
    ON shuv_supervisor_deliveries (source_environment_id, source_thread_id, event_kind, state)
  `;
});
