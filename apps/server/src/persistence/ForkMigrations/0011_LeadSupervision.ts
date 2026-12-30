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
      child_environment_id TEXT,
      child_thread_id TEXT,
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
    CREATE UNIQUE INDEX IF NOT EXISTS shuv_supervision_edges_active_worker_thread_idx
    ON shuv_supervision_edges (child_environment_id, child_thread_id)
    WHERE child_kind = 'worker' AND parent_lead_id IS NOT NULL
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
    CREATE TABLE IF NOT EXISTS shuv_remote_managed_threads (
      thread_id TEXT NOT NULL,
      link_session_id TEXT NOT NULL,
      supervisor_environment_id TEXT NOT NULL,
      supervisor_lead_id TEXT NOT NULL,
      marked_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, link_session_id, supervisor_environment_id, supervisor_lead_id)
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS shuv_remote_managed_threads_thread_idx
    ON shuv_remote_managed_threads (thread_id)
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
