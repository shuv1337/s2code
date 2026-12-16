import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import { FORK_MIGRATIONS_TABLE, forkMigrationEntries } from "./ForkMigrations.ts";

type MigrationRow = { readonly id: number; readonly name: string };
const forkIdByName = new Map<string, number>(forkMigrationEntries.map(([id, name]) => [name, id]));

export const readForkMigrationLedger = Effect.fn("readForkMigrationLedger")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${FORK_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return [];
  return yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM ${sql(FORK_MIGRATIONS_TABLE)}
  `;
});

// Fork rows once shared this ledger (receipts and pairing at 62/63, peer links
// at 63/64). Upstream now owns those ids, including its own PeerLinks at 70.
// The migrator will not revisit an id at or below its highest, so after moving
// a fork row, run the upstream migration when a later upstream row is recorded.
export function planForkMigrationTrack<Row extends MigrationRow>(
  upstreamNames: ReadonlyMap<number, string>,
  recorded: ReadonlyArray<Row>,
  forkLedger: ReadonlyArray<MigrationRow>,
) {
  const moves: Array<{ readonly row: Row; readonly forkId: number }> = [];
  const unknown: Array<string> = [];
  const seenForkIds = new Set<number>();
  const remaining = recorded.filter((row) => {
    if (row.id < 62 || upstreamNames.get(row.id) === row.name) return true;
    // A newer upstream migration may reuse a fork name. Keep unknown IDs for compatibility checks.
    const forkId = upstreamNames.has(row.id) ? forkIdByName.get(row.name) : undefined;
    if (forkId === undefined) {
      unknown.push(`${row.id}:${row.name}`);
      return true;
    }
    moves.push({ row, forkId });
    return false;
  });
  if (moves.length > 0 && unknown.length > 0) {
    return {
      reason: `Cannot move fork migrations while the upstream ledger has unrecognized rows: ${unknown.join(", ")}.`,
    };
  }
  const forkNames = new Map(forkLedger.map(({ id, name }) => [id, name]));
  for (const { row, forkId } of moves) {
    if (seenForkIds.has(forkId)) {
      return {
        reason: `Fork migration ${row.name} is recorded more than once in the upstream ledger.`,
      };
    }
    seenForkIds.add(forkId);
    const existing = forkNames.get(forkId);
    if (existing !== undefined && existing !== row.name) {
      return { reason: `Fork ledger id ${forkId} is ${existing}, not ${row.name}.` };
    }
    forkNames.set(forkId, row.name);
  }
  // The fork migrator skips every id at or below its highest.
  const highestMovedForkId = Math.max(0, ...seenForkIds);
  const missingLower = forkMigrationEntries.flatMap(([id, name]) =>
    id < highestMovedForkId && forkNames.get(id) !== name ? [`${id}_${name}`] : [],
  );
  if (missingLower.length > 0) {
    return {
      reason: `Cannot move fork migrations while earlier fork migrations are missing from the fork ledger: ${missingLower.join(", ")}.`,
    };
  }
  const latest = remaining.at(-1)?.id ?? 0;
  const backfills: MigrationRow[] = [];
  for (const { row } of moves) {
    if (row.id > latest) continue;
    const name = upstreamNames.get(row.id);
    if (name === undefined) {
      return {
        reason: `Cannot adopt upstream migration ${row.id}; this build has no migration with that id.`,
      };
    }
    backfills.push({ id: row.id, name });
  }
  return { remaining, moves, backfills, latestForkId: Math.max(0, ...forkNames.keys()) };
}

export const reconcileForkMigrationTrack = Effect.fn("reconcileForkMigrationTrack")(function* (
  upstream: ReadonlyArray<readonly [number, string, () => Promise<unknown>]>,
) {
  const sql = yield* SqlClient.SqlClient;
  const upstreamNames = new Map(upstream.map(([id, name]) => [id, name]));
  const upstreamById = new Map(upstream.map(([id, , load]) => [id, load]));
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return { moved: [], backfilled: [] };
      const history = yield* sql<MigrationRow & { readonly created_at: string }>`
        SELECT migration_id AS id, name, created_at FROM effect_sql_migrations
        ORDER BY migration_id
      `;
      const plan = planForkMigrationTrack(upstreamNames, history, yield* readForkMigrationLedger());
      if (plan.reason !== undefined) {
        return yield* new Migrator.MigrationError({ kind: "BadState", message: plan.reason });
      }
      if (plan.moves.length === 0) return { moved: [], backfilled: [] };

      yield* sql`CREATE TABLE IF NOT EXISTS ${sql(FORK_MIGRATIONS_TABLE)} (
        migration_id integer PRIMARY KEY NOT NULL,
        created_at datetime NOT NULL DEFAULT current_timestamp,
        name VARCHAR(255) NOT NULL
      )`;
      for (const { row, forkId } of plan.moves) {
        yield* sql`
          INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name, created_at)
          VALUES (${forkId}, ${row.name}, ${row.created_at})
          ON CONFLICT (migration_id) DO NOTHING
        `;
        yield* sql`
          DELETE FROM effect_sql_migrations
          WHERE migration_id = ${row.id} AND name = ${row.name}
        `;
      }

      for (const { id, name } of plan.backfills) {
        const loaded = (yield* Effect.promise(upstreamById.get(id)!)) as {
          readonly default: Effect.Effect<unknown, never, SqlClient.SqlClient>;
        };
        yield* loaded.default.pipe(
          Effect.mapError(
            (cause) =>
              new Migrator.MigrationError({
                cause,
                kind: "Failed",
                message: `Migration "${id}_${name}" failed`,
              }),
          ),
        );
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${id}, ${name})
        `;
      }
      return {
        moved: plan.moves.map(({ row, forkId }) => [forkId, row.name] as const),
        backfilled: plan.backfills.map(({ id, name }) => [id, name] as const),
      };
    }),
  );
});
