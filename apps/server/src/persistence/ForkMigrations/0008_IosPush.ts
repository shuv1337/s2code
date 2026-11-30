import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE ios_push_devices (
    installation_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    token TEXT NOT NULL,
    topic TEXT NOT NULL,
    aps_environment TEXT NOT NULL,
    triggers_json TEXT NOT NULL,
    preview TEXT NOT NULL,
    subscribed_at TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`;
  yield* sql`CREATE INDEX ios_push_devices_session_idx ON ios_push_devices(session_id)`;
  yield* sql`CREATE TABLE ios_push_outbox (
    id TEXT PRIMARY KEY,
    installation_id TEXT NOT NULL,
    notification_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    run_id TEXT,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL,
    confirming INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL,
    next_attempt_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(installation_id, notification_id)
  )`;
  yield* sql`CREATE INDEX ios_push_outbox_due_idx ON ios_push_outbox(state, next_attempt_at)`;
  yield* sql`CREATE INDEX ios_push_outbox_expiry_idx ON ios_push_outbox(expires_at)`;
});
