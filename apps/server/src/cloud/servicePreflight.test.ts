import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  migrationManifest,
  runMigrations,
} from "../persistence/Migrations.ts";
import CommandReceiptIdentity from "../persistence/ForkMigrations/0001_CommandReceiptIdentity.ts";
import WatchPairingRequests from "../persistence/ForkMigrations/0002_WatchPairingRequests.ts";
import PeerLinks from "../persistence/Migrations/070_PeerLinks.ts";
import PeerLinkFence from "../persistence/Migrations/071_PeerLinkFence.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

import { runServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain(
    "curl -fsSL https://raw.githubusercontent.com/shuv1337/s2code/main/scripts/install.sh | S2CODE_VERSION=9.8.7 sh",
  );
  expect(reason).toContain("~/.local/bin/s2code service install");
  expect(reason).toContain("s2code --version");
  expect(reason).toContain("which -a s2code");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

it.layer(NodeServices.layer)("service preflight database", (it) => {
  it.effect.each([
    { ledger: "missing", reason: "earlier fork migrations are missing" },
    { ledger: "duplicate", reason: "Fork migration PeerLinks is recorded more than once" },
    { ledger: "conflicting", reason: "Fork ledger id 3 is Unexpected, not PeerLinks" },
    { ledger: "valid", reason: null },
  ] as const)(
    "agrees with startup about legacy peer rows and a $ledger fork ledger",
    ({ ledger, reason }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databasePath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-fork-" }),
          "state.sqlite",
        );
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* runMigrations({ toMigrationInclusive: 62 });
          yield* PeerLinks;
          yield* PeerLinkFence;
          yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (63, 'PeerLinks'), (64, 'PeerLinkFence')`;
          if (ledger === "duplicate") {
            yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (65, 'PeerLinks')`;
          }
          if (ledger === "valid" || ledger === "conflicting") {
            yield* CommandReceiptIdentity;
            yield* WatchPairingRequests;
            yield* sql`CREATE TABLE shuv_fork_sql_migrations (
            migration_id INTEGER PRIMARY KEY NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            name TEXT NOT NULL
          )`;
            yield* sql`INSERT INTO shuv_fork_sql_migrations (migration_id, name)
            VALUES (1, 'CommandReceiptIdentity'), (2, 'WatchPairingRequests')`;
            if (ledger === "conflicting") {
              yield* sql`INSERT INTO shuv_fork_sql_migrations (migration_id, name) VALUES (3, 'Unexpected')`;
            }
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

        const before = yield* fs.readFile(databasePath);
        const preflight = runServicePreflight({
          databasePath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        });
        expect(yield* fs.readFile(databasePath)).toEqual(before);
        const startup = Effect.void.pipe(
          Effect.provide(SqlitePersistence.layerFromPath(databasePath)),
        );
        if (reason === null) {
          expect(preflight.status).toBe("ready");
          yield* startup;
        } else {
          expect(preflight.status).toBe("blocked");
          if (preflight.status !== "blocked") throw new Error("Expected preflight to block");
          expect(preflight.reason).toContain(reason);
          const failure = yield* startup.pipe(Effect.flip);
          expect(failure).toMatchObject({ kind: "BadState", message: preflight.reason });
          expect(yield* fs.readFile(databasePath)).toEqual(before);
        }
      }),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = (target = databasePath) =>
        runServicePreflight({ databasePath: target, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(preflight(preview).status).toBe("ready");

      const newerId = BUILD_MIGRATION_HEAD + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // The first V2 start would import the incompatible state.sqlite above.
      expect(preflight(path.join(path.dirname(databasePath), "statev2.sqlite"))).toEqual(result);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(preflight(unreadable).status).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
