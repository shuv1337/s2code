import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS shuv_lead_bindings (
      home_environment_id TEXT NOT NULL,
      lead_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      role TEXT NOT NULL CHECK (role IN ('pm', 'lead')),
      target_environment_id TEXT NOT NULL,
      target_project_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('active', 'retired')),
      bound_at TEXT NOT NULL,
      retired_at TEXT,
      PRIMARY KEY (home_environment_id, lead_id, generation)
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS shuv_lead_bindings_active_lead_idx
    ON shuv_lead_bindings (home_environment_id, lead_id)
    WHERE state = 'active'
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS shuv_lead_bindings_active_target_idx
    ON shuv_lead_bindings (target_environment_id, target_thread_id)
    WHERE state = 'active'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS shuv_supervision_edges (
      child_key TEXT PRIMARY KEY NOT NULL,
      child_kind TEXT NOT NULL CHECK (child_kind IN ('lead', 'worker')),
      child_json TEXT NOT NULL,
      parent_home_environment_id TEXT,
      parent_lead_id TEXT,
      previous_parent_home_environment_id TEXT,
      previous_parent_lead_id TEXT,
      revision INTEGER NOT NULL CHECK (revision >= 0),
      ownership TEXT NOT NULL CHECK (ownership IN ('adopted', 'spawned')),
      changed_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervision_edges_parent_idx
    ON shuv_supervision_edges (parent_home_environment_id, parent_lead_id)
    WHERE parent_lead_id IS NOT NULL
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervision_edges_kind_idx
    ON shuv_supervision_edges (child_kind, child_key)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS shuv_supervisor_deliveries (
      event_id TEXT PRIMARY KEY NOT NULL,
      recipient_home_environment_id TEXT NOT NULL,
      recipient_lead_id TEXT NOT NULL,
      source_environment_id TEXT NOT NULL,
      source_thread_id TEXT NOT NULL,
      task_id TEXT,
      run_id TEXT,
      request_id TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('completion', 'question', 'blocked', 'pr-terminal')),
      payload_fingerprint TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      claimed_generation INTEGER CHECK (claimed_generation IS NULL OR claimed_generation >= 1),
      target_environment_id TEXT,
      target_thread_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'acknowledged', 'blocked', 'cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at TEXT,
      last_error TEXT,
      receipt_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_pending_idx
    ON shuv_supervisor_deliveries (
      state,
      next_retry_at,
      recipient_home_environment_id,
      recipient_lead_id
    )
    WHERE state IN ('pending', 'dispatched')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_supervisor_deliveries_recipient_idx
    ON shuv_supervisor_deliveries (recipient_home_environment_id, recipient_lead_id, state)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS shuv_lead_supervision_receipts (
      command_id TEXT PRIMARY KEY NOT NULL,
      command_type TEXT NOT NULL,
      payload_fingerprint TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
});
