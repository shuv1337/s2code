import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { FORK_MIGRATIONS_TABLE } from "./ForkMigrations.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 163 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("adds the body archive ledger to a database from before it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE orchestration_v2_body_archive`;
      yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 9`;

      yield* runMigrations();

      const write = (threadId: string, state: string) => sql`
        INSERT INTO orchestration_v2_body_archive (
          thread_id, export_file_name, export_sha256, export_revision, archive_host,
          archive_logical_path, verified_at, verified_location, state, updated_at
        )
        VALUES (${threadId}, 'f', 's', 'r', 'h', 'home/f', 't', 'live', ${state}, 't')
      `;
      for (const state of [
        "evicting",
        "evicted",
        "aborted",
        "restoring",
        "restored",
        "restore_failed",
      ]) {
        yield* write(`thread-${state}`, state);
      }
      // A thread has one ledger row, and a state no reader knows is refused.
      assert.isTrue(Exit.isFailure(yield* Effect.exit(write("thread-evicted", "restored"))));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(write("thread-other", "gone"))));
      assert.deepStrictEqual(
        yield* sql`
          SELECT evicted_items, evicted_bytes FROM orchestration_v2_body_archive
          WHERE thread_id = 'thread-evicting'
        `,
        [{ evicted_items: 0, evicted_bytes: 0 }],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades fork ledger from 0010 to 0011 for lead supervision while preserving upstream ledger",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const upstreamBefore = yield* history;

        // Simulate a database at fork ledger 0010 before 0011_LeadSupervision ran.
        yield* sql`DROP TABLE shuv_lead_supervision_receipts`;
        yield* sql`DROP TABLE shuv_supervision_edges`;
        yield* sql`DROP TABLE shuv_lead_bindings`;
        yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 11`;

        yield* runMigrations();
        // Repeat startup is idempotent and leaves the upstream ledger untouched.
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, upstreamBefore);

        const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id = 11
        `;
        assert.deepStrictEqual(forkRows, [{ migration_id: 11, name: "LeadSupervision" }]);

        // Active unique partial index enforces one active target per physical thread.
        yield* sql`
          INSERT INTO shuv_lead_bindings (
            home_environment_id, lead_id, generation, role,
            target_environment_id, target_project_id, target_thread_id,
            state, bound_at
          ) VALUES (
            'env-1', 'lead-a', 1, 'lead',
            'env-1', 'proj-1', 'thread-1',
            'active', '2026-12-30T00:00:00.000Z'
          )
        `;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_lead_bindings (
                home_environment_id, lead_id, generation, role,
                target_environment_id, target_project_id, target_thread_id,
                state, bound_at
              ) VALUES (
                'env-1', 'lead-b', 1, 'lead',
                'env-1', 'proj-1', 'thread-1',
                'active', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );

        // Active worker partial unique index enforces one active supervisor per physical worker thread.
        yield* sql`
          INSERT INTO shuv_supervision_edges (
            child_key, child_kind, child_environment_id, child_thread_id, child_json,
            parent_home_environment_id, parent_lead_id, revision, ownership, changed_at
          ) VALUES (
            'worker-key-1', 'worker', 'env-1', 'thread-w1', '{}',
            'env-1', 'lead-a', 1, 'adopted', '2026-12-30T00:00:00.000Z'
          )
        `;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervision_edges (
                child_key, child_kind, child_environment_id, child_thread_id, child_json,
                parent_home_environment_id, parent_lead_id, revision, ownership, changed_at
              ) VALUES (
                'worker-key-2', 'worker', 'env-1', 'thread-w1', '{}',
                'env-1', 'lead-b', 1, 'adopted', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades fork ledger from 0011 to 0012 for supervisor deliveries while preserving upstream ledger",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const upstreamBefore = yield* history;

        // Simulate a database at fork ledger 0011 before 0012_SupervisorDelivery ran.
        yield* sql`DROP TABLE shuv_supervisor_deliveries`;
        yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 12`;

        yield* runMigrations();
        // Repeat startup is idempotent and leaves the upstream ledger untouched.
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, upstreamBefore);

        const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id = 12
        `;
        assert.deepStrictEqual(forkRows, [{ migration_id: 12, name: "SupervisorDelivery" }]);

        // Valid insert succeeds; invalid event_kind or generation fail CHECK constraints.
        yield* sql`
          INSERT INTO shuv_supervisor_deliveries (
            event_key, recipient_home_environment_id, recipient_lead_id,
            source_environment_id, source_thread_id, event_kind,
            payload_fingerprint, payload_json, state,
            claimed_generation, attempt_count, created_at, updated_at
          ) VALUES (
            'evt-1', 'env-1', 'lead-a',
            'env-1', 'thread-w1', 'completion',
            'fp-1', '{}', 'pending',
            NULL, 0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
          )
        `;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-kind', 'env-1', 'lead-a',
                'env-1', 'thread-w1', 'unknown',
                'fp-2', '{}', 'pending',
                0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                claimed_generation, attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-gen', 'env-1', 'lead-a',
                'env-1', 'thread-w1', 'question',
                'fp-3', '{}', 'dispatched',
                0, 0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );

        // Partial indexes serve local pending retry drains and local dispatched rotation reconciliation.
        const pendingPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT event_key FROM shuv_supervisor_deliveries
          WHERE admission_origin = 'local'
            AND state = 'pending'
            AND (next_retry_at IS NULL OR next_retry_at <= '2026-12-30T00:01:00.000Z')
          ORDER BY created_at
        `;
        assert.isTrue(
          pendingPlan.some((row) =>
            row.detail.includes("shuv_supervisor_deliveries_pending_retry_idx"),
          ),
          pendingPlan.map((row) => row.detail).join("\n"),
        );

        const dispatchedPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT event_key FROM shuv_supervisor_deliveries
          WHERE admission_origin = 'local'
            AND state IN ('dispatched', 'superseding', 'cancelling')
            AND recipient_home_environment_id = 'env-1'
            AND recipient_lead_id = 'lead-a'
        `;
        assert.isTrue(
          dispatchedPlan.some((row) =>
            row.detail.includes("shuv_supervisor_deliveries_dispatched_lead_idx"),
          ),
          dispatchedPlan.map((row) => row.detail).join("\n"),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "upgrades fork ledger from 0012 to 0013 for cross-host supervisor deliveries while preserving existing rows and upstream ledger",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const upstreamBefore = yield* history;

        // Simulate a database at fork ledger 0012 with an existing local delivery row before 0013 ran.
        yield* sql`DROP TABLE shuv_supervisor_deliveries`;
        yield* sql`DELETE FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id >= 13`;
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
            state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'acknowledged', 'blocked', 'cancelled')),
            claimed_generation INTEGER CHECK (claimed_generation IS NULL OR claimed_generation >= 1),
            claimed_target_environment_id TEXT,
            claimed_target_thread_id TEXT,
            delivery_receipt_id TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
            next_retry_at TEXT,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
        yield* sql`
          INSERT INTO shuv_supervisor_deliveries (
            event_key, recipient_home_environment_id, recipient_lead_id,
            source_environment_id, source_thread_id, event_kind,
            payload_fingerprint, payload_json, state,
            claimed_generation, claimed_target_environment_id, claimed_target_thread_id,
            delivery_receipt_id, attempt_count, next_retry_at, last_error,
            created_at, updated_at
          ) VALUES (
            'evt-pre-0013', 'env-1', 'lead-a',
            'env-1', 'thread-w1', 'completion',
            'fp-pre', '{}', 'dispatched',
            2, 'env-1', 'thread-l1',
            'msg-1', 3, NULL, NULL,
            '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
          )
        `;

        yield* runMigrations();
        // Repeat startup is idempotent and leaves the upstream ledger untouched.
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* history, upstreamBefore);

        const forkRows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM ${sql(FORK_MIGRATIONS_TABLE)} WHERE migration_id = 13
        `;
        assert.deepStrictEqual(forkRows, [
          { migration_id: 13, name: "CrossHostSupervisorDelivery" },
        ]);

        // Pre-existing row preserved with admission_origin = 'local' and monotonic attempt_count intact.
        const migrated = yield* sql<{
          readonly admission_origin: string;
          readonly inbound_peer_session_id: string | null;
          readonly claimed_target_project_id: string | null;
          readonly pending_retarget_json: string | null;
          readonly cancel_requested_at: string | null;
          readonly cancel_requested_generation: number | null;
          readonly required_runtime_mode: string | null;
          readonly required_interaction_mode: string | null;
          readonly attempt_count: number;
        }>`
          SELECT admission_origin, inbound_peer_session_id, claimed_target_project_id,
            pending_retarget_json, cancel_requested_at, cancel_requested_generation,
            required_runtime_mode, required_interaction_mode, attempt_count
          FROM shuv_supervisor_deliveries WHERE event_key = 'evt-pre-0013'
        `;
        assert.deepStrictEqual(migrated, [
          {
            admission_origin: "local",
            inbound_peer_session_id: null,
            claimed_target_project_id: null,
            pending_retarget_json: null,
            cancel_requested_at: null,
            cancel_requested_generation: null,
            required_runtime_mode: null,
            required_interaction_mode: null,
            attempt_count: 3,
          },
        ]);

        // Paired CHECK constraints enforce admission_origin <-> inbound_peer_session_id and intermediate states.
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-inbound', 'inbound', NULL,
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b1', '{}', 'pending',
                0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-local', 'local', 'peer-sess-1',
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b2', '{}', 'pending',
                0, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                pending_retarget_json, attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-superseding', 'local', NULL,
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b3', '{}', 'superseding',
                NULL, 1, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                cancel_requested_at, attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-cancelling', 'local', NULL,
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b4', '{}', 'cancelling',
                NULL, 1, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                cancel_requested_generation, attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-cancel-gen', 'local', NULL,
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b5', '{}', 'pending',
                2, 1, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_deliveries (
                event_key, admission_origin, inbound_peer_session_id,
                recipient_home_environment_id, recipient_lead_id,
                source_environment_id, source_thread_id, event_kind,
                payload_fingerprint, payload_json, state,
                required_runtime_mode, attempt_count, created_at, updated_at
              ) VALUES (
                'evt-bad-req-mode', 'inbound', 'peer-sess-1',
                'env-1', 'lead-a', 'env-1', 'thread-w1', 'completion',
                'fp-b6', '{}', 'pending',
                'not-a-mode', 1, '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );

        // Local inflight partial index is guarded with admission_origin = 'local'.
        const inflightPlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT event_key FROM shuv_supervisor_deliveries
          WHERE admission_origin = 'local'
            AND state IN ('dispatched', 'superseding', 'cancelling')
            AND (next_retry_at IS NULL OR next_retry_at <= '2026-12-30T00:01:00.000Z')
          ORDER BY created_at
        `;
        assert.isTrue(
          inflightPlan.some((row) =>
            row.detail.includes("shuv_supervisor_deliveries_local_inflight_idx"),
          ),
          inflightPlan.map((row) => row.detail).join("\n"),
        );

        // Inbound cancellation fence table & edge revalidation_pending_at column exist and enforce constraints.
        yield* sql`
          INSERT INTO shuv_supervisor_inbound_fences (
            row_key, inbound_peer_session_id, event_key, fenced_generation, reason,
            created_at, updated_at
          ) VALUES (
            'fence-1', 'peer-1', 'evt-1', 1, 'transfer',
            '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
          )
        `;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(sql`
              INSERT INTO shuv_supervisor_inbound_fences (
                row_key, inbound_peer_session_id, event_key, fenced_generation, reason,
                created_at, updated_at
              ) VALUES (
                'fence-bad', 'peer-1', 'evt-2', 0, 'transfer',
                '2026-12-30T00:00:00.000Z', '2026-12-30T00:00:00.000Z'
              )
            `),
          ),
        );
        const edgeCols = yield* sql<{ readonly name: string }>`
          PRAGMA table_info(shuv_supervision_edges)
        `;
        assert.isTrue(edgeCols.some((c) => c.name === "revalidation_pending_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("builds the authored and resuming message indexes past a malformed user message", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 183 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages
          (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('broken', 'thread-a', 'user', 0, '2026-01-01', '2026-01-01', 'not json')
      `;

      yield* runMigrations({ toMigrationInclusive: 186 });

      const indexes = yield* sql`PRAGMA index_list(orchestration_v2_projection_messages)`;
      assert.includeMembers(
        indexes.map((index) => index.name),
        [
          "orchestration_v2_projection_messages_latest_authored_idx",
          "orchestration_v2_projection_messages_resuming_idx",
        ],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refreshes the search text of settled messages with multiline or quoted code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 187 });
      const code = "Find `before\nold\\_東京\nafter`.";
      const stale = "Find `before\nold_東京\nafter`.";
      const quote = serializeAssistantCitation({
        version: 1,
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        messageId: MessageId.make("message"),
        text: "東京",
        start: 0,
        end: 2,
        prefix: "",
        suffix: "",
      });
      const insert = (
        id: string,
        streaming: number,
        text: string,
        searchText: string | null,
      ) => sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json, search_text
        ) VALUES (
          ${id}, 'thread', 'user', ${streaming}, '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify({ text })}, ${searchText}
        )
      `;
      yield* insert("code", 0, code, stale);
      yield* insert("quote", 0, `See \`${quote}\`.`, null);
      yield* insert("streaming", 1, code, stale);

      yield* runMigrations({ toMigrationInclusive: 188 });

      const rows = yield* sql`
        SELECT message_id, search_text, cjk_bigrams
        FROM orchestration_v2_projection_messages ORDER BY message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "code", search_text: null, cjk_bigrams: "東京" },
        { message_id: "quote", search_text: "See `東京`.", cjk_bigrams: "東京" },
        { message_id: "streaming", search_text: stale, cjk_bigrams: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
