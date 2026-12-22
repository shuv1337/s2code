import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE orchestration_v2_body_archive (
    thread_id TEXT PRIMARY KEY,
    export_file_name TEXT NOT NULL,
    export_sha256 TEXT NOT NULL,
    export_revision TEXT NOT NULL,
    archive_host TEXT NOT NULL,
    archive_logical_path TEXT NOT NULL,
    verified_at TEXT NOT NULL,
    verified_location TEXT NOT NULL,
    state TEXT NOT NULL CHECK (
      state IN ('evicting', 'evicted', 'aborted', 'restoring', 'restored', 'restore_failed')
    ),
    evicted_at TEXT,
    evicted_items INTEGER NOT NULL DEFAULT 0,
    evicted_bytes INTEGER NOT NULL DEFAULT 0,
    restored_at TEXT,
    last_error_category TEXT,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX orchestration_v2_body_archive_state_idx
    ON orchestration_v2_body_archive(state, updated_at)`;
});
