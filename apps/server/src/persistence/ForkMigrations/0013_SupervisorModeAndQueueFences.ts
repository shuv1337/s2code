import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // SQLite needs a table rebuild to widen the delivery state CHECK.
  yield* sql`ALTER TABLE shuv_supervisor_deliveries RENAME TO shuv_supervisor_deliveries_0012`;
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
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'acknowledged', 'blocked', 'cancelling', 'cancelled', 'superseding')),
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
      cancellation_kind TEXT CHECK (cancellation_kind IN ('transfer', 'final'))
    )
  `;

  yield* sql`
    INSERT INTO shuv_supervisor_deliveries (
      event_key, recipient_home_environment_id, recipient_lead_id,
      source_environment_id, source_thread_id, event_kind,
      payload_fingerprint, payload_json, state, claimed_generation,
      claimed_target_environment_id, claimed_target_thread_id, delivery_receipt_id,
      attempt_count, next_retry_at, last_error, created_at, updated_at
    )
    SELECT * FROM shuv_supervisor_deliveries_0012
  `;
  yield* sql`DROP TABLE shuv_supervisor_deliveries_0012`;
  // 0012 acknowledged preparing and starting runs. Return confirmed unstarted
  // receipts to reconciliation so rotation can transfer them to the current lead.
  yield* sql`
    UPDATE shuv_supervisor_deliveries AS wake SET state = 'dispatched'
    WHERE wake.state = 'acknowledged' AND wake.source_environment_id = wake.claimed_target_environment_id
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.thread_id = wake.claimed_target_thread_id
          AND run.status IN ('queued', 'preparing', 'starting', 'failed', 'interrupted')
          AND json_extract(run.payload_json, '$.userMessageId') = wake.delivery_receipt_id
          AND json_type(run.payload_json, '$.startedAt') = 'null'
      )
  `;
  // 0012 never recorded dispatch modes. A source may since have narrowed, so require
  // the strongest pair for legacy claims and leave unverifiable sources null (refused).
  yield* sql`
    UPDATE shuv_supervisor_deliveries AS wake
    SET required_runtime_mode = 'full-access',
        required_interaction_mode = 'default'
    FROM orchestration_v2_projection_threads AS source
    WHERE wake.source_thread_id = source.thread_id
      AND ((wake.state = 'pending' AND wake.source_environment_id = wake.recipient_home_environment_id)
        OR (wake.state IN ('dispatched', 'acknowledged')
          AND wake.source_environment_id = wake.claimed_target_environment_id))
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_pending_retry_idx
    ON shuv_supervisor_deliveries (next_retry_at, created_at)
    WHERE state = 'pending'
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_dispatched_lead_idx
    ON shuv_supervisor_deliveries (recipient_home_environment_id, recipient_lead_id, claimed_generation)
    WHERE state IN ('dispatched', 'cancelling', 'superseding')
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_target_receipt_idx
    ON shuv_supervisor_deliveries (claimed_target_thread_id, delivery_receipt_id)
  `;

  yield* sql`
    CREATE INDEX shuv_supervisor_deliveries_source_idx
    ON shuv_supervisor_deliveries (source_environment_id, source_thread_id, event_kind, state)
  `;
});
