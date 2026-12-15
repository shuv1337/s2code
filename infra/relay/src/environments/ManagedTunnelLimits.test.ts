import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { ne } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { DEFAULT_MANAGED_TUNNEL_LIMIT, type RelayT3ChatPlan } from "@t3tools/contracts/relay";

import * as RelayDb from "../db.ts";
import { relayManagedEndpointAllocations } from "../persistence/schema.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import { parseUnlimitedTunnelUserIds, unlimitedTunnelUserIdsConfig } from "../Config.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

const BACKFILL_MIGRATION = "20261028062605_backfill_withdrawn_tunnel_allocations";
const OWNER_USER_ID = "user_2OwnerABC123";
const FRIEND_USER_ID = "user_2FriendXYZ789";

class FakeTransaction extends Context.Service<FakeTransaction, { holdsLock: boolean }>()(
  "t3code-relay/environments/ManagedTunnelLimits.test/FakeTransaction",
) {}

interface FakeDbInput {
  readonly otherSlots: () => number;
  readonly ownSlot?: boolean;
  readonly override?: number;
  readonly onLock?: () => void;
}

// Models Postgres just enough: the advisory lock only works inside a transaction and is held until it ends.
function makeFakeDb(input: FakeDbInput) {
  const userLock = Semaphore.makeUnsafe(1);
  const dialect = new PgDialect();
  return {
    $client: {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => {
        const transaction = { holdsLock: false };
        return effect.pipe(
          Effect.provideService(FakeTransaction, transaction),
          Effect.ensuring(
            Effect.suspend(() => (transaction.holdsLock ? userLock.release(1) : Effect.void)),
          ),
        );
      },
    },
    execute: () =>
      Effect.gen(function* () {
        const transaction = yield* Effect.serviceOption(FakeTransaction);
        if (transaction._tag === "None") {
          return yield* Effect.die("advisory lock taken outside a transaction");
        }
        yield* userLock.take(1);
        transaction.value.holdsLock = true;
        input.onLock?.();
        return [];
      }),
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table !== relayManagedEndpointAllocations) {
            return {
              limit: () =>
                Effect.succeed(
                  input.override === undefined ? [] : [{ maxTunnels: input.override }],
                ),
            };
          }
          const countsOthers = dialect
            .sqlToQuery(condition as never)
            .sql.includes('"relay_managed_endpoint_allocations"."environment_id" <>');
          return Effect.yieldNow.pipe(
            Effect.andThen(
              Effect.sync(() => [
                { slots: countsOthers ? input.otherSlots() : input.ownSlot ? 1 : 0 },
              ]),
            ),
          );
        },
      }),
    }),
  } as unknown as RelayDb.RelayDb["Service"];
}

const t3ChatLayer = (plan: RelayT3ChatPlan | "lookup-fails", lookups?: Array<string>) =>
  Layer.mock(T3ChatAccounts.T3ChatAccounts, {
    available: true,
    getLink: ({ userId }) => {
      lookups?.push(userId);
      return plan === "lookup-fails"
        ? Effect.fail(
            new T3ChatAccounts.T3ChatRequestFailed({
              operation: "get-link",
              cause: new Error("down"),
            }),
          )
        : Effect.succeed({ email: "theo@example.com", plan });
    },
  });

const reserve = (
  input: Omit<FakeDbInput, "otherSlots"> & {
    readonly activeTunnels: number;
    readonly plan: RelayT3ChatPlan | "lookup-fails";
    readonly lookups?: Array<string>;
    readonly unlimitedUserIds?: ReadonlySet<string>;
    readonly userId?: string;
    readonly onReserve?: () => void;
  },
) =>
  Effect.gen(function* () {
    const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    return yield* limits.withCapacity(
      { userId: input.userId ?? OWNER_USER_ID, environmentId: "env-new" },
      Effect.sync(() => input.onReserve?.()),
    );
  }).pipe(
    Effect.provide(
      ManagedTunnelLimits.layerWithUnlimitedUsers(input.unlimitedUserIds ?? new Set()).pipe(
        Layer.provide(
          Layer.succeed(
            RelayDb.RelayDb,
            makeFakeDb({ ...input, otherSlots: () => input.activeTunnels }),
          ),
        ),
        Layer.provide(t3ChatLayer(input.plan, input.lookups)),
      ),
    ),
  );

const getOverride = (override?: number) =>
  Effect.gen(function* () {
    const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
    return yield* limits.getOverride({ userId: OWNER_USER_ID });
  }).pipe(
    Effect.provide(
      ManagedTunnelLimits.layer.pipe(
        Layer.provide(
          Layer.succeed(
            RelayDb.RelayDb,
            makeFakeDb({
              otherSlots: () => 0,
              ...(override === undefined ? {} : { override }),
            }),
          ),
        ),
        Layer.provide(t3ChatLayer("free")),
      ),
    ),
  );

describe("ManagedTunnelLimits", () => {
  it.effect(
    "loads the unlimited allowlist through ConfigProvider and redacts malformed values",
    () =>
      Effect.gen(function* () {
        const warnings: Array<Logger.Options<unknown>> = [];
        const logger = Logger.layer([Logger.make((entry) => warnings.push(entry))], {
          mergeWithExisting: false,
        });
        const load = (env: Readonly<Record<string, string>>) =>
          unlimitedTunnelUserIdsConfig.pipe(
            Effect.provide(
              Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })), logger),
            ),
          );

        expect(yield* load({})).toEqual(new Set());
        expect(warnings).toEqual([]);

        const malformed = "not-an-id";
        expect(
          yield* load({
            RELAY_UNLIMITED_TUNNEL_USER_IDS: `${OWNER_USER_ID},${malformed}`,
          }),
        ).toEqual(new Set());
        expect(warnings).toHaveLength(1);
        const warning = Logger.formatLogFmt.log(warnings[0]!);
        expect(warning).toContain("Ignoring malformed unlimited tunnel user allowlist");
        expect(warning).not.toContain(OWNER_USER_ID);
        expect(warning).not.toContain(malformed);
      }),
  );

  it.effect("uses five tunnels as the default cap", () =>
    Effect.gen(function* () {
      expect(DEFAULT_MANAGED_TUNNEL_LIMIT).toBe(5);

      const error = yield* Effect.flip(
        reserve({ activeTunnels: 5, plan: "free", unlimitedUserIds: new Set() }),
      );
      expect(error).toMatchObject({
        _tag: "ManagedTunnelLimitExceeded",
        activeTunnels: 5,
        maxTunnels: 5,
      });
    }),
  );

  it.effect("lets an allowlisted Clerk user exceed the cap", () =>
    reserve({
      activeTunnels: 5,
      plan: "free",
      unlimitedUserIds: new Set([OWNER_USER_ID]),
    }),
  );

  it.effect("lets the allowlist beat a database override", () =>
    reserve({
      override: 1,
      activeTunnels: 1,
      plan: "free",
      unlimitedUserIds: new Set([OWNER_USER_ID]),
    }),
  );

  it.effect("still locks and reserves for an allowlisted user", () => {
    const calls: Array<string> = [];
    return reserve({
      activeTunnels: 5,
      plan: "free",
      unlimitedUserIds: new Set([OWNER_USER_ID]),
      onLock: () => calls.push("lock"),
      onReserve: () => calls.push("reserve"),
    }).pipe(Effect.tap(() => Effect.sync(() => expect(calls).toEqual(["lock", "reserve"]))));
  });

  it.effect("refuses non-allowlisted and case-mismatched users at five", () =>
    Effect.gen(function* () {
      const unlimitedUserIds = new Set([OWNER_USER_ID]);
      for (const userId of [FRIEND_USER_ID, OWNER_USER_ID.toLowerCase()]) {
        const error = yield* Effect.flip(
          reserve({ activeTunnels: 5, plan: "free", unlimitedUserIds, userId }),
        );
        expect(error).toMatchObject({
          _tag: "ManagedTunnelLimitExceeded",
          userId,
          activeTunnels: 5,
          maxTunnels: 5,
        });
      }
    }),
  );

  it("fails closed for empty, wildcard, or malformed allowlists", () => {
    expect(parseUnlimitedTunnelUserIds("").userIds).toEqual(new Set());
    expect(parseUnlimitedTunnelUserIds(" ,  , ").userIds).toEqual(new Set());
    expect(parseUnlimitedTunnelUserIds("*")).toMatchObject({
      userIds: new Set(),
      malformed: true,
    });
    expect(parseUnlimitedTunnelUserIds(`${OWNER_USER_ID}, *`)).toMatchObject({
      userIds: new Set(),
      malformed: true,
    });
    expect(parseUnlimitedTunnelUserIds("owner@example.com")).toMatchObject({
      userIds: new Set(),
      malformed: true,
    });
  });

  it("trims valid Clerk user ids and ignores blank entries", () => {
    expect(parseUnlimitedTunnelUserIds(` ${OWNER_USER_ID}, ,${FRIEND_USER_ID}, `)).toEqual({
      userIds: new Set([OWNER_USER_ID, FRIEND_USER_ID]),
      malformed: false,
    });
  });

  it.effect("rejects concurrent reservations past the limit", () => {
    const reserved: Array<string> = [];
    const attempts = DEFAULT_MANAGED_TUNNEL_LIMIT + 2;

    return Effect.gen(function* () {
      const limits = yield* ManagedTunnelLimits.ManagedTunnelLimits;
      const results = yield* Effect.forEach(
        Array.from({ length: attempts }, (_, index) => `environment-${index}`),
        (environmentId) =>
          limits
            .withCapacity(
              { userId: "user-1", environmentId },
              Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => reserved.push(environmentId)))),
            )
            .pipe(Effect.result),
        { concurrency: "unbounded" },
      );

      expect(reserved).toHaveLength(DEFAULT_MANAGED_TUNNEL_LIMIT);
      expect(
        results.filter(
          (result) =>
            result._tag === "Failure" && result.failure._tag === "ManagedTunnelLimitExceeded",
        ),
      ).toHaveLength(2);
    }).pipe(
      Effect.provide(
        ManagedTunnelLimits.layer.pipe(
          Layer.provide(
            Layer.succeed(RelayDb.RelayDb, makeFakeDb({ otherSlots: () => reserved.length })),
          ),
          Layer.provide(t3ChatLayer("free")),
        ),
      ),
    );
  });

  it.effect("counts each allocation by its tunnel and link state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const pg = yield* Effect.acquireRelease(
        Effect.promise(() => PGlite.create()),
        (client) => Effect.promise(() => client.close()),
      );
      const path = yield* Path.Path;
      const migrationsDir = yield* path.fromFileUrl(
        new URL("../../migrations/postgres/", import.meta.url),
      );
      const migrations = (yield* fs.readDirectory(migrationsDir)).toSorted();
      const applyMigrations = (names: ReadonlyArray<string>) =>
        Effect.forEach(names, (name) =>
          fs
            .readFileString(`${migrationsDir}${name}/migration.sql`)
            .pipe(Effect.flatMap((migration) => Effect.promise(() => pg.exec(migration)))),
        );
      const backfill = migrations.indexOf(BACKFILL_MIGRATION);
      expect(backfill).toBeGreaterThan(-1);
      yield* applyMigrations(migrations.slice(0, backfill));

      const at = (minutes: number) => `2026-10-27T12:${String(minutes).padStart(2, "0")}:00.000Z`;
      const cases: ReadonlyArray<{
        readonly environmentId: string;
        readonly counted: boolean;
        readonly allocation: {
          readonly tunnelId?: string;
          readonly releasedAt?: number;
          readonly updatedAt: number;
        };
        readonly link?: {
          readonly revoked?: boolean;
          readonly publishOnly?: boolean;
          readonly updatedAt: number;
        };
      }> = [
        { environmentId: "pending", counted: true, allocation: { updatedAt: 50 } },
        { environmentId: "abandoned-reservation", counted: false, allocation: { updatedAt: 10 } },
        {
          environmentId: "live",
          counted: true,
          allocation: { tunnelId: "t", updatedAt: 10 },
          link: { updatedAt: 12 },
        },
        {
          environmentId: "released",
          counted: false,
          allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 20 },
        },
        {
          environmentId: "re-reserved-after-release",
          counted: true,
          allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 50 },
        },
        {
          environmentId: "revoked",
          counted: false,
          allocation: { tunnelId: "t", updatedAt: 10 },
          link: { revoked: true, updatedAt: 20 },
        },
        {
          environmentId: "revoked-pending",
          counted: false,
          allocation: { updatedAt: 50 },
          link: { revoked: true, updatedAt: 55 },
        },
        {
          environmentId: "publish-only",
          counted: false,
          allocation: { tunnelId: "t", updatedAt: 10 },
          link: { publishOnly: true, updatedAt: 20 },
        },
        // Reprovisioned after a revoke, but the Worker died before rewriting the link.
        {
          environmentId: "reprovision-before-link",
          counted: true,
          allocation: { tunnelId: "t", updatedAt: 20 },
          link: { revoked: true, updatedAt: 10 },
        },
        {
          environmentId: "reserved-before-link-rewrite",
          counted: true,
          allocation: { updatedAt: 50 },
          link: { revoked: true, updatedAt: 48 },
        },
        // Tunnel deleted but the row survived; deprovision marked it released, then a relink stalled.
        {
          environmentId: "released-after-failed-removal-then-reserved",
          counted: false,
          allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 30 },
          link: { revoked: true, updatedAt: 15 },
        },
        {
          environmentId: "withdrawn-at-provisioning-write",
          counted: false,
          allocation: { tunnelId: "t", updatedAt: 20 },
          link: { revoked: true, updatedAt: 20 },
        },
        { environmentId: "self", counted: false, allocation: { tunnelId: "t", updatedAt: 10 } },
      ];
      // Written before the deploy: claimDeprovision bumped updatedAt past the revoke, then cleanup failed.
      const legacyCases: typeof cases = [
        {
          environmentId: "legacy-failed-deprovision",
          counted: false,
          allocation: { tunnelId: "t", updatedAt: 30 },
          link: { revoked: true, updatedAt: 20 },
        },
        {
          environmentId: "legacy-failed-publish-only-deprovision",
          counted: false,
          allocation: { tunnelId: "t", updatedAt: 30 },
          link: { publishOnly: true, updatedAt: 20 },
        },
        {
          environmentId: "legacy-live",
          counted: true,
          allocation: { tunnelId: "t", updatedAt: 30 },
          link: { updatedAt: 20 },
        },
      ];
      const insert = (entries: typeof cases) =>
        Effect.forEach(entries, (entry) =>
          Effect.promise(async () => {
            await pg.query(
              `insert into relay_managed_endpoint_allocations
                (user_id, environment_id, hostname, tunnel_id, tunnel_name, tunnel_released_at, created_at, updated_at)
                values ('user-1', $1::text, $1::text, $2, $1::text, $3, $4, $4)`,
              [
                entry.environmentId,
                entry.allocation.tunnelId ?? null,
                entry.allocation.releasedAt === undefined ? null : at(entry.allocation.releasedAt),
                at(entry.allocation.updatedAt),
              ],
            );
            const link = entry.link;
            if (link !== undefined) {
              await pg.query(
                `insert into relay_environment_links
                  (user_id, environment_id, environment_public_key, endpoint_http_base_url,
                   endpoint_ws_base_url, endpoint_provider_kind, revoked_at, managed_tunnels_enabled,
                   created_at, updated_at)
                  values ('user-1', $1, 'key', 'https://e', 'wss://e', 'cloudflare_tunnel', $2, $3, $4, $4)`,
                [
                  entry.environmentId,
                  link.revoked === true ? at(link.updatedAt) : null,
                  link.publishOnly !== true,
                  at(link.updatedAt),
                ],
              );
            }
          }),
        );
      yield* insert(legacyCases);
      yield* applyMigrations(migrations.slice(backfill));
      yield* insert(cases);
      yield* Effect.promise(() =>
        pg.query(
          `insert into relay_managed_endpoint_allocations
            (user_id, environment_id, hostname, tunnel_id, tunnel_name, created_at, updated_at)
            values ('user-2', 'other-user', 'other-user', 't', 'other-user', $1, $1)`,
          [at(10)],
        ),
      );

      const counted = yield* Effect.promise(() =>
        drizzle({ client: pg })
          .select({ environmentId: relayManagedEndpointAllocations.environmentId })
          .from(relayManagedEndpointAllocations)
          .where(
            ManagedTunnelLimits.countedAllocations({
              userId: "user-1",
              environmentId: "self",
              pendingCutoff: at(45),
              environment: ne,
            }),
          ),
      );

      expect(counted.map((row) => row.environmentId).toSorted()).toEqual(
        [...legacyCases, ...cases]
          .filter((entry) => entry.counted)
          .map((entry) => entry.environmentId)
          .toSorted(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("raises the cap to the linked T3 Chat plan's limit", () =>
    Effect.gen(function* () {
      for (const [plan, limit] of [
        ["pro", 10],
        ["premier", 100],
      ] as const) {
        yield* reserve({ activeTunnels: limit - 1, plan });
        const error = yield* Effect.flip(reserve({ activeTunnels: limit, plan }));
        expect(error).toMatchObject({ _tag: "ManagedTunnelLimitExceeded", maxTunnels: limit });
      }
    }),
  );

  it.effect("treats a manual override as the exact cap", () =>
    Effect.gen(function* () {
      const lookups: Array<string> = [];
      for (const override of [1, 200]) {
        const error = yield* Effect.flip(
          reserve({ override, activeTunnels: override, plan: "premier", lookups }),
        );
        expect(error).toMatchObject({ _tag: "ManagedTunnelLimitExceeded", maxTunnels: override });
        expect(yield* getOverride(override)).toBe(override);
      }
      expect(yield* getOverride()).toBeNull();
      expect(lookups).toEqual([]);
    }),
  );
});

describe("ManagedTunnelLimits migration and counting predicate", () => {
  it.effect(
    "counts each allocation by its tunnel and link state across the backfill migration",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pg = yield* Effect.acquireRelease(
          Effect.promise(() => PGlite.create()),
          (client) => Effect.promise(() => client.close()),
        );
        const path = yield* Path.Path;
        const migrationsDir = yield* path.fromFileUrl(
          new URL("../../migrations/postgres/", import.meta.url),
        );
        const migrations = (yield* fs.readDirectory(migrationsDir)).toSorted();
        const applyMigrations = (names: ReadonlyArray<string>) =>
          Effect.forEach(names, (name) =>
            fs
              .readFileString(`${migrationsDir}${name}/migration.sql`)
              .pipe(Effect.flatMap((migration) => Effect.promise(() => pg.exec(migration)))),
          );
        const backfill = migrations.indexOf(BACKFILL_MIGRATION);
        expect(backfill).toBeGreaterThan(-1);
        yield* applyMigrations(migrations.slice(0, backfill));

        const at = (minutes: number) => `2026-10-27T12:${String(minutes).padStart(2, "0")}:00.000Z`;
        const cases: ReadonlyArray<{
          readonly environmentId: string;
          readonly counted: boolean;
          readonly allocation: {
            readonly tunnelId?: string;
            readonly releasedAt?: number;
            readonly updatedAt: number;
          };
          readonly link?: {
            readonly revoked?: boolean;
            readonly publishOnly?: boolean;
            readonly updatedAt: number;
          };
        }> = [
          { environmentId: "pending", counted: true, allocation: { updatedAt: 50 } },
          { environmentId: "abandoned-reservation", counted: false, allocation: { updatedAt: 10 } },
          {
            environmentId: "live",
            counted: true,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { updatedAt: 12 },
          },
          {
            environmentId: "released",
            counted: false,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 20 },
          },
          {
            environmentId: "re-reserved-after-release",
            counted: true,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 50 },
          },
          {
            environmentId: "revoked",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { revoked: true, updatedAt: 20 },
          },
          {
            environmentId: "revoked-pending",
            counted: false,
            allocation: { updatedAt: 50 },
            link: { revoked: true, updatedAt: 55 },
          },
          {
            environmentId: "publish-only",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 10 },
            link: { publishOnly: true, updatedAt: 20 },
          },
          // Reprovisioned after a revoke, but the Worker died before rewriting the link.
          {
            environmentId: "reprovision-before-link",
            counted: true,
            allocation: { tunnelId: "t", updatedAt: 20 },
            link: { revoked: true, updatedAt: 10 },
          },
          {
            environmentId: "reserved-before-link-rewrite",
            counted: true,
            allocation: { updatedAt: 50 },
            link: { revoked: true, updatedAt: 48 },
          },
          // Tunnel deleted but the row survived; deprovision marked it released, then a relink stalled.
          {
            environmentId: "released-after-failed-removal-then-reserved",
            counted: false,
            allocation: { tunnelId: "t", releasedAt: 20, updatedAt: 30 },
            link: { revoked: true, updatedAt: 15 },
          },
          {
            environmentId: "withdrawn-at-provisioning-write",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 20 },
            link: { revoked: true, updatedAt: 20 },
          },
          { environmentId: "self", counted: false, allocation: { tunnelId: "t", updatedAt: 10 } },
        ];
        // Written before the deploy: claimDeprovision bumped updatedAt past the revoke, then cleanup failed.
        const legacyCases: typeof cases = [
          {
            environmentId: "legacy-failed-deprovision",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 30 },
            link: { revoked: true, updatedAt: 20 },
          },
          {
            environmentId: "legacy-failed-publish-only-deprovision",
            counted: false,
            allocation: { tunnelId: "t", updatedAt: 30 },
            link: { publishOnly: true, updatedAt: 20 },
          },
          {
            environmentId: "legacy-live",
            counted: true,
            allocation: { tunnelId: "t", updatedAt: 30 },
            link: { updatedAt: 20 },
          },
        ];
        const insert = (entries: typeof cases) =>
          Effect.forEach(entries, (entry) =>
            Effect.promise(async () => {
              await pg.query(
                `insert into relay_managed_endpoint_allocations
                (user_id, environment_id, hostname, tunnel_id, tunnel_name, tunnel_released_at, created_at, updated_at)
                values ('user-1', $1::text, $1::text, $2, $1::text, $3, $4, $4)`,
                [
                  entry.environmentId,
                  entry.allocation.tunnelId ?? null,
                  entry.allocation.releasedAt === undefined
                    ? null
                    : at(entry.allocation.releasedAt),
                  at(entry.allocation.updatedAt),
                ],
              );
              const link = entry.link;
              if (link !== undefined) {
                await pg.query(
                  `insert into relay_environment_links
                  (user_id, environment_id, environment_public_key, endpoint_http_base_url,
                   endpoint_ws_base_url, endpoint_provider_kind, revoked_at, managed_tunnels_enabled,
                   created_at, updated_at)
                  values ('user-1', $1, 'key', 'https://e', 'wss://e', 'cloudflare_tunnel', $2, $3, $4, $4)`,
                  [
                    entry.environmentId,
                    link.revoked === true ? at(link.updatedAt) : null,
                    link.publishOnly !== true,
                    at(link.updatedAt),
                  ],
                );
              }
            }),
          );
        yield* insert(legacyCases);
        yield* applyMigrations(migrations.slice(backfill));
        yield* insert(cases);
        yield* Effect.promise(() =>
          pg.query(
            `insert into relay_managed_endpoint_allocations
            (user_id, environment_id, hostname, tunnel_id, tunnel_name, created_at, updated_at)
            values ('user-2', 'other-user', 'other-user', 't', 'other-user', $1, $1)`,
            [at(10)],
          ),
        );

        const counted = yield* Effect.promise(() =>
          drizzle({ client: pg })
            .select({ environmentId: relayManagedEndpointAllocations.environmentId })
            .from(relayManagedEndpointAllocations)
            .where(
              ManagedTunnelLimits.countedAllocations({
                userId: "user-1",
                environmentId: "self",
                pendingCutoff: at(45),
                environment: ne,
              }),
            ),
        );

        expect(counted.map((row) => row.environmentId).toSorted()).toEqual(
          [...legacyCases, ...cases]
            .filter((entry) => entry.counted)
            .map((entry) => entry.environmentId)
            .toSorted(),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
