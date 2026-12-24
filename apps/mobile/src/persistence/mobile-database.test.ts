import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { vi } from "vite-plus/test";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createCloudAccountService, type CloudAccountSource } from "@t3tools/client-runtime/relay";
import type * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));
vi.mock("expo-secure-store", () => ({}));

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileSecureStorage from "./mobile-secure-storage";
import * as IosPushPreferences from "./ios-push-preferences";
import {
  disconnectIosPushTargets,
  outgoingIosPushPreferences,
} from "../features/agent-awareness/directIosPushOwner";
import {
  createDirectIosPushRegistration,
  defaultIosPushPreference,
} from "../features/agent-awareness/directIosPushRegistration";

async function sqliteDatabase() {
  const { DatabaseSync } = await import("node:sqlite");
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA user_version = 1");
  const database = {
    execAsync: async (sql: string) => {
      sqlite.exec(sql);
    },
    runAsync: async (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).run(...args),
    getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).get(...args),
    getAllAsync: async (sql: string, ...args: Array<string | number>) =>
      sqlite.prepare(sql).all(...args),
    withExclusiveTransactionAsync: async (run: (transaction: unknown) => Promise<void>) => {
      await run(database);
    },
    closeAsync: async () => {
      sqlite.close();
    },
  };
  openDatabaseAsync.mockResolvedValueOnce(database);
  return sqlite;
}

describe("offline pull request cache", () => {
  const environmentId = EnvironmentId.make("cached-environment");
  const otherEnvironment = EnvironmentId.make("other-environment");

  it.effect("restores saved records and clears them with the environment", () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      yield* database.saveCache(environmentId, "pull-request", "v1:list", 1, '{"entries":[]}');
      yield* database.saveCache(otherEnvironment, "pull-request", "v1:list", 1, "other");
      expect(yield* database.loadCache(environmentId, "pull-request", "v1:list")).toEqual(
        Option.some('{"entries":[]}'),
      );
      yield* database.clearEnvironmentCache(environmentId);
      expect((yield* database.loadCache(environmentId, "pull-request", "v1:list"))._tag).toBe(
        "None",
      );
      expect((yield* database.loadCache(otherEnvironment, "pull-request", "v1:list"))._tag).toBe(
        "Some",
      );
    }),
  );

  it.effect(
    "trims pull-request caches by expiry, count, and UTF-8 bytes without touching other scopes",
    () =>
      Effect.gen(function* () {
        const sqlite = yield* Effect.promise(sqliteDatabase);
        const database = yield* MobileDatabase.make;
        const now = 1_700_000_000_000;
        using _now = vi.spyOn(Date, "now").mockReturnValue(now);

        const insert = sqlite.prepare(
          `INSERT INTO client_cache (environment_id, kind, cache_key, schema_version, payload, updated_at)
         VALUES (?, ?, ?, 1, ?, ?)`,
        );
        // 30-day expired entry and other environment / kind entries that must be untouched.
        insert.run(
          environmentId,
          "pull-request",
          "expired",
          "old",
          now - 30 * 24 * 60 * 60_000 - 1,
        );
        insert.run(
          otherEnvironment,
          "pull-request",
          "other-env",
          "x".repeat(1024),
          now - 40 * 24 * 60 * 60_000,
        );
        insert.run(environmentId, "other-kind", "other-kind", "keep", now - 40 * 24 * 60 * 60_000);

        // Fill 8 entries of 4 MiB each using 4-byte UTF-8 emojis (1,048,576 code points = 4 MiB)
        // plus tied timestamps to exercise deterministic `ORDER BY updated_at DESC, cache_key` eviction.
        const fourMibUtf8 = "😀".repeat(1024 * 1024);
        for (let index = 0; index < 8; index += 1) {
          insert.run(environmentId, "pull-request", `patch-${index}`, fourMibUtf8, now - 1_000);
        }

        // Adding a newest entry pushes total over 32 MiB, evicting the expired entry and `patch-7` (highest key on tie).
        yield* database.saveCache(environmentId, "pull-request", "newest", 1, "ok");

        const remaining = (
          sqlite
            .prepare(
              "SELECT cache_key FROM client_cache WHERE environment_id = ? AND kind = 'pull-request' ORDER BY cache_key",
            )
            .all(environmentId) as Array<{ readonly cache_key: string }>
        ).map((row) => row.cache_key);

        expect(remaining).toEqual([
          "newest",
          "patch-0",
          "patch-1",
          "patch-2",
          "patch-3",
          "patch-4",
          "patch-5",
          "patch-6",
        ]);

        // Verify other environment and other kind rows survived intact.
        const untouched = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? OR kind = ?",
          )
          .get(otherEnvironment, "other-kind") as { readonly count: number };
        expect(untouched.count).toBe(2);

        // Verify 256-row cap with small entries.
        sqlite.exec(
          `DELETE FROM client_cache WHERE environment_id = '${environmentId}' AND kind = 'pull-request'`,
        );
        for (let index = 0; index < 257; index += 1) {
          insert.run(
            environmentId,
            "pull-request",
            `row-${String(index).padStart(3, "0")}`,
            "x",
            now - 1_000,
          );
        }
        yield* database.saveCache(environmentId, "pull-request", "row-top", 1, "x");
        const countRow = sqlite
          .prepare(
            "SELECT COUNT(*) AS count FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'",
          )
          .get(environmentId) as { readonly count: number };
        expect(countRow.count).toBe(256);
      }),
  );

  it.effect("skips schema migration on reopen once user_version is current", () =>
    Effect.gen(function* () {
      const { DatabaseSync } = yield* Effect.promise(() => import("node:sqlite"));
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec("PRAGMA user_version = 1");
      const withExclusiveTransactionAsync = vi.fn(
        async (run: (transaction: unknown) => Promise<void>) => {
          await run(database);
        },
      );
      const database = {
        execAsync: async (sql: string) => {
          sqlite.exec(sql);
        },
        runAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).run(...args),
        getFirstAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).get(...args),
        getAllAsync: async (sql: string, ...args: Array<string | number>) =>
          sqlite.prepare(sql).all(...args),
        withExclusiveTransactionAsync,
        closeAsync: async () => undefined,
      };
      openDatabaseAsync.mockResolvedValueOnce(database).mockResolvedValueOnce(database);

      const first = yield* MobileDatabase.make;
      yield* first.saveCache(environmentId, "shell", "snapshot", 1, '{"ok":true}');
      yield* first.saveIosPushPreferencesJson('{"enabled":true}');
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);

      const reopened = yield* MobileDatabase.make;
      expect(withExclusiveTransactionAsync).toHaveBeenCalledTimes(1);
      expect(yield* reopened.loadCache(environmentId, "shell", "snapshot")).toEqual(
        Option.some('{"ok":true}'),
      );
      expect(yield* reopened.loadIosPushPreferencesJson).toBe('{"enabled":true}');
      sqlite.close();
    }),
  );
});

const host = EnvironmentId.make("linked-host");
const owner = { accountId: "a", sessionId: AuthSessionId.make("host-session-a") };
const registered = {
  ...defaultIosPushPreference,
  registration: "registered",
  owners: [owner],
  installationId: "phone",
} as const;

async function switchAccounts(
  beforeDeactivate: (id: string | null) => Promise<void>,
  cleanUp: () => void,
) {
  let listener: Parameters<CloudAccountSource["addListener"]>[0] = () => {};
  const first = Promise.withResolvers<void>();
  const incoming = Promise.withResolvers<void>();
  const service = createCloudAccountService({
    beforeDeactivate,
    deactivate: () => {},
    detach: () => {},
    cleanUp: async () => cleanUp(),
    activate: ({ accountId }) => (accountId === "a" ? first : incoming).resolve(),
  });
  const detach = service.attach({
    addListener: (callback) => {
      listener = callback;
      return () => {};
    },
  });
  try {
    listener({ user: { id: "a" } });
    await first.promise;
    listener({ user: { id: "b" } });
    await incoming.promise;
    return service.getState();
  } finally {
    detach();
  }
}

function teardownController(
  store: IosPushPreferences.IosPushPreferencesStore["Service"],
  unregister: () => Promise<number>,
  context: Context.Context<never>,
) {
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- the cloud account and push controller use Promise callbacks; reuse the test context for their effects
  const run = Effect.runPromiseWith(context);
  const notices = new Map<EnvironmentId, IosPushPreferences.IosPushPreference>();
  const controller = createDirectIosPushRegistration({
    load: (id) => run(Effect.map(store.load, (preferences) => preferences[id])),
    save: (id, change) =>
      run(Effect.map(store.update(id, change), (preferences) => preferences[id])),
    connection: () => "ready",
    readNativeRegistration: async () => "unavailable",
    loadOrCreateInstallationId: async () => "phone",
    register: async () => 0,
    unregister,
    report: () => {},
    recover: (id, notice) => {
      if (notice) notices.set(id, notice);
      else notices.delete(id);
    },
  });
  return {
    teardown: () => run(controller.disable(host, { discardCredentials: true })).then(() => {}),
    notices,
  };
}

it.effect(
  "loads, updates and removes a valid host even with a corrupt neighboring record and a blocked Keychain read",
  () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      const databaseLayer = Layer.succeed(MobileDatabase.MobileDatabase, database);
      const keychain = Promise.withResolvers<void>();
      const appPreferences = yield* MobilePreferences.MobilePreferencesStore.pipe(
        Effect.provide(
          MobilePreferences.layer.pipe(
            Layer.provide(
              Layer.merge(
                databaseLayer,
                Layer.mock(MobileSecureStorage.MobileSecureStorage)({
                  getItem: () =>
                    Effect.promise(() => {
                      keychain.resolve();
                      return new Promise(() => {});
                    }),
                }),
              ),
            ),
          ),
        ),
      );
      const pushPreferences = yield* IosPushPreferences.IosPushPreferencesStore.pipe(
        Effect.provide(IosPushPreferences.layer.pipe(Layer.provide(databaseLayer))),
      );
      yield* database.saveIosPushPreferencesJson(
        JSON.stringify({
          [host]: registered,
          corrupt: { state: false },
          salvage: { ...registered, preview: "unknown" },
          ownerless: { ...defaultIosPushPreference, registration: "registered" },
        }),
      );
      const loaded = yield* Effect.option(pushPreferences.load);
      expect(loaded.valueOrUndefined?.[host]).toEqual(registered);
      const salvaged = { state: "revoke-needed", owners: [owner], installationId: "phone" };
      expect(loaded.valueOrUndefined?.salvage).toEqual(salvaged);
      const updated = yield* pushPreferences.update(host, () => ({ ...registered, label: "Home" }));
      expect(updated[host]?.label).toBe("Home");
      const busy = yield* appPreferences.load.pipe(Effect.forkChild);
      yield* Effect.promise(() => keychain.promise);

      const requests: string[] = [];
      const { teardown, notices } = teardownController(
        pushPreferences,
        async () => {
          requests.push("DELETE linked-host/phone");
          return 204;
        },
        yield* Effect.context<never>(),
      );
      const switched = yield* Effect.promise(() =>
        switchAccounts(teardown, () => requests.push("remove outgoing environment")),
      ).pipe(Effect.timeoutOption("10 seconds"), Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect((yield* Fiber.join(switched)).valueOrUndefined).toEqual({
        _tag: "Active",
        accountId: "b",
      });
      expect(requests).toEqual(["DELETE linked-host/phone", "remove outgoing environment"]);
      expect(yield* pushPreferences.load).toEqual({
        ownerless: { state: "revoke-needed" },
        salvage: salvaged,
      });
      expect(notices.size).toBe(0);
      expect(busy.pollUnsafe()).toBeUndefined();
      yield* Fiber.interrupt(busy);
    }),
);

it.effect("cold activation skips deferred teardown when the store has no outgoing targets", () =>
  Effect.gen(function* () {
    const blocked = Promise.withResolvers<void>();
    const activate = yield* Effect.promise(() =>
      disconnectIosPushTargets(
        outgoingIosPushPreferences({}, () => true),
        () => blocked.promise,
      ).then(() => "active"),
    ).pipe(Effect.timeoutOption("1 second"), Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect((yield* Fiber.join(activate)).valueOrUndefined).toBe("active");
  }),
);

it.effect(
  "leaves recovery instructions before removing A's host when A-to-B persistence rejects",
  () =>
    Effect.gen(function* () {
      yield* Effect.promise(sqliteDatabase);
      const database = yield* MobileDatabase.make;
      const pushPreferences = yield* IosPushPreferences.IosPushPreferencesStore.pipe(
        Effect.provide(
          IosPushPreferences.layer.pipe(
            Layer.provide(
              Layer.succeed(MobileDatabase.MobileDatabase, {
                ...database,
                saveIosPushPreferencesJson: (payload) =>
                  payload.includes('"state":"enabled"')
                    ? database.saveIosPushPreferencesJson(payload)
                    : Effect.fail(
                        new MobileDatabase.MobileDatabaseError({
                          operation: "save-ios-push-preferences",
                          cause: "disk busy",
                        }),
                      ),
              }),
            ),
          ),
        ),
      );
      yield* pushPreferences.update(host, () => registered);
      const { teardown, notices } = teardownController(
        pushPreferences,
        async () => 503,
        yield* Effect.context<never>(),
      );
      let recoveryWhenRemoved: IosPushPreferences.IosPushPreference | undefined;
      const state = yield* Effect.promise(() =>
        switchAccounts(teardown, () => {
          recoveryWhenRemoved = notices.get(host);
        }),
      );
      expect(state).toEqual({ _tag: "Active", accountId: "b" });
      expect(recoveryWhenRemoved).toMatchObject({ state: "revoke-needed", owners: [owner] });
      expect(yield* pushPreferences.load).toEqual({ "linked-host": registered });
    }),
);
