import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

const openDatabaseAsync = vi.hoisted(() => vi.fn());

vi.mock("expo-sqlite", () => ({ openDatabaseAsync }));
vi.mock("expo-secure-store", () => ({}));
vi.mock("expo-crypto", () => ({ randomUUID: vi.fn() }));

import * as MobileDatabase from "./mobile-database";
import * as MobilePreferences from "./mobile-preferences";
import { MobileSecureStorage } from "./mobile-secure-storage";

it.effect("loads valid iOS push registrations and pending removals next to malformed entries", () =>
  Effect.gen(function* () {
    const enabled = {
      state: "enabled",
      preview: "generic",
      triggers: { approval: true, input: true, completion: true, failure: true },
    };
    const pending = { state: "pending-unregister" };
    const revoke = { state: "revoke-needed", label: "Host" };
    const store = yield* MobilePreferences.MobilePreferencesStore.pipe(
      Effect.provide(
        MobilePreferences.layer.pipe(
          Layer.provide(
            Layer.merge(
              Layer.mock(MobileDatabase.MobileDatabase)({
                loadPreferencesJson: Effect.succeedSome({
                  updatedAt: 1,
                  payload: JSON.stringify({
                    iosPushByEnvironment: {
                      good: enabled,
                      pending,
                      revoke,
                      bad: { ...enabled, preview: "invalid" },
                    },
                  }),
                }),
              }),
              Layer.mock(MobileSecureStorage)({ getItem: () => Effect.succeed(null) }),
            ),
          ),
        ),
      ),
    );
    expect((yield* store.load).iosPushByEnvironment).toEqual({ good: enabled, pending, revoke });
  }),
);

describe("offline pull request cache", () => {
  const environmentId = "cached-environment" as import("@t3tools/contracts").EnvironmentId;
  const otherEnvironment = "other-environment" as import("@t3tools/contracts").EnvironmentId;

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
});
