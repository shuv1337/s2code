import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  PROVIDER_ACCOUNT_SYNC_MAX_RECORDS,
  ProviderAccountSyncResult,
  ProviderAccountUsageLimitRecord,
} from "@t3tools/contracts/orchestratorMcp";
import type { PeerLink } from "@t3tools/contracts/peerLink";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  applyRecord,
  applyToInstance,
  type CheckedAccounts,
  isAcceptable,
  isExpired,
  type LocalTransition,
  localChangeTime,
  localSpentNotes,
  localTransitions,
  supersedes,
} from "../provider/accountUsageLimitSync.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/** The linked environment on the other end of an exchange, as this one knows it. */
export interface RecordSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * Keeps pooled provider accounts' quota states in step across directly linked environments, so
 * an account whose quota ran out on one machine is not picked on another. Records travel over the
 * link's own `/mcp` session; credentials never do, and accounts go as hashed keys (see
 * `providerAccountKey`), not as emails.
 */
export class ProviderAccountSync extends Context.Service<
  ProviderAccountSync,
  {
    /** Merges the states `from` originated, applies what changed here, and returns the states that originated here. */
    readonly exchange: (
      records: ReadonlyArray<ProviderAccountUsageLimitRecord>,
      from: RecordSource,
    ) => Effect.Effect<ReadonlyArray<ProviderAccountUsageLimitRecord>>;
    /** Exchanges records once with every linked environment that supports it. */
    readonly syncNow: Effect.Effect<void>;
  }
>()("t3/peer/ProviderAccountSync") {}

/** How often linked environments converge, so a peer's changes reach the side that links to it. */
const SYNC_INTERVAL = "60 seconds";
const SYNC_TOOL = "t3_provider_account_sync";
const MAX_MESSAGE_LENGTH = 2_000;
const MAX_LABEL_LENGTH = 256;
// A peer sends at most one exchange's worth, so more from one origin is a flood.
const MAX_ROWS_PER_ORIGIN = PROVIDER_ACCOUNT_SYNC_MAX_RECORDS;
const MAX_ROWS = 5 * PROVIDER_ACCOUNT_SYNC_MAX_RECORDS;

interface UsageLimitRow {
  readonly account: string;
  readonly driver: string;
  readonly spent: number;
  readonly changed_at: string;
  readonly reset_at: string | null;
  readonly origin_environment_id: string;
  readonly origin_label: string;
  readonly message: string | null;
  readonly applied: number;
  readonly checked: string;
}

const decodeRecord = Schema.decodeUnknownOption(ProviderAccountUsageLimitRecord);
const CheckedJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeChecked = Schema.decodeUnknownOption(CheckedJson);
const encodeChecked = Schema.encodeSync(CheckedJson);
const checkedOf = (row: UsageLimitRow): CheckedAccounts =>
  Option.getOrElse(decodeChecked(row.checked), () => ({}));

const recordOf = (row: UsageLimitRow) =>
  decodeRecord({
    account: row.account,
    driver: row.driver,
    spent: row.spent === 1,
    changedAt: row.changed_at,
    ...(row.reset_at === null ? {} : { resetAt: row.reset_at }),
    origin: { environmentId: row.origin_environment_id, label: row.origin_label },
    ...(row.message === null ? {} : { message: row.message }),
  });

/** Records must decode on every peer, so free text is cut to the contract's bounds. */
const clip = (text: string, max: number) => text.slice(0, max).trim();

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  // Merges, local records and applies each read a record before replacing it.
  const lock = yield* Semaphore.make(1);
  const syncRequested = yield* Queue.sliding<void>(1);
  // Instance and cleared-note pairs an apply turned back on, so the watcher does not take them
  // for the user's re-enable. Read and written under `lock`.
  const appliedEnables = new Set<string>();
  const enableKey = (instanceId: string, noteAt: string) => `${instanceId}\n${noteAt}`;

  const self = environment.getDescriptor.pipe(
    Effect.map((descriptor) => ({
      environmentId: descriptor.environmentId,
      label: clip(descriptor.label, MAX_LABEL_LENGTH) || descriptor.environmentId,
    })),
  );

  // Only states that started here, since a peer cannot tell a passed-on state from its origin's.
  // Stored times are canonical, so their text orders them.
  const readLocal = Effect.gen(function* () {
    const here = (yield* self).environmentId;
    const rows = yield* sql<UsageLimitRow>`
      SELECT * FROM (
        SELECT * FROM provider_account_usage_limits WHERE origin_environment_id = ${here}
        ORDER BY changed_at DESC LIMIT ${PROVIDER_ACCOUNT_SYNC_MAX_RECORDS}
      ) ORDER BY account
    `;
    return rows.flatMap((row) => Option.toArray(recordOf(row)));
  });

  /** The account's state, unless it is one this environment would no longer take. */
  const readOne = (account: string, nowMs: number) =>
    sql<UsageLimitRow>`
      SELECT * FROM provider_account_usage_limits WHERE account = ${account}
    `.pipe(
      Effect.map((rows) => {
        const record = rows[0] === undefined ? undefined : Option.getOrUndefined(recordOf(rows[0]));
        return record !== undefined && isAcceptable(record, nowMs) ? record : undefined;
      }),
    );

  /**
   * Stores `record` when it replaces what is known for its account. Callers hold `lock`.
   * Untraced: it runs per record inside the merge or record span that called it.
   */
  const store = Effect.fnUntraced(function* (
    record: ProviderAccountUsageLimitRecord,
    applied: boolean,
    nowMs: number,
  ) {
    if (!supersedes(record, yield* readOne(record.account, nowMs))) return false;
    yield* sql`
      INSERT INTO provider_account_usage_limits (
        account, driver, spent, changed_at, reset_at, origin_environment_id, origin_label,
        message, applied, checked
      ) VALUES (
        ${record.account}, ${record.driver}, ${record.spent ? 1 : 0}, ${record.changedAt},
        ${record.resetAt ?? null}, ${record.origin.environmentId}, ${record.origin.label},
        ${record.message ?? null}, ${applied ? 1 : 0}, '{}'
      )
      ON CONFLICT (account) DO UPDATE SET
        driver = excluded.driver,
        spent = excluded.spent,
        changed_at = excluded.changed_at,
        reset_at = excluded.reset_at,
        origin_environment_id = excluded.origin_environment_id,
        origin_label = excluded.origin_label,
        message = excluded.message,
        applied = excluded.applied,
        checked = excluded.checked
    `;
    return true;
  });

  /** Drops reset quotas, then the oldest states past each origin's and the total cap. Callers hold `lock`. */
  const prune = Effect.fnUntraced(function* (nowMs: number) {
    yield* sql`
      DELETE FROM provider_account_usage_limits
      WHERE spent = 1 AND reset_at <= ${DateTime.formatIso(DateTime.makeUnsafe(nowMs))}
    `;
    yield* sql`
      DELETE FROM provider_account_usage_limits WHERE account IN (
        SELECT account FROM (
          SELECT account, ROW_NUMBER() OVER (
            PARTITION BY origin_environment_id ORDER BY changed_at DESC, account
          ) AS position
          FROM provider_account_usage_limits
        ) WHERE position > ${MAX_ROWS_PER_ORIGIN}
      )
    `;
    yield* sql`
      DELETE FROM provider_account_usage_limits WHERE account IN (
        SELECT account FROM provider_account_usage_limits
        ORDER BY changed_at DESC, account LIMIT -1 OFFSET ${MAX_ROWS}
      )
    `;
  });

  const merge = Effect.fn("ProviderAccountSync.merge")(function* (
    records: ReadonlyArray<ProviderAccountUsageLimitRecord>,
    from: RecordSource,
  ) {
    const here = (yield* self).environmentId;
    const nowMs = yield* Clock.currentTimeMillis;
    // Taken as the caller's own, a state it claims for this environment or a third one would be
    // passed on as that one's.
    const accepted =
      from.environmentId === here
        ? []
        : records.filter(
            (record) =>
              record.origin.environmentId === from.environmentId && isAcceptable(record, nowMs),
          );
    if (accepted.length < records.length) {
      yield* Effect.logWarning("provider-account-sync.records-refused", {
        environmentId: from.environmentId,
        refused: records.length - accepted.length,
      });
    }
    const origin = {
      environmentId: from.environmentId,
      label: clip(from.label, MAX_LABEL_LENGTH) || from.environmentId,
    };
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        for (const record of accepted) yield* store({ ...record, origin }, false, nowMs);
        yield* prune(nowMs);
      }),
    );
  });

  /**
   * Brings settings in line with other environments' records: a reset once, and a spent account
   * again whenever a pool member's account changes.
   */
  const applyPending = Effect.fn("ProviderAccountSync.applyPending")(function* () {
    const here = (yield* self).environmentId;
    const nowMs = yield* Clock.currentTimeMillis;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        yield* prune(nowMs);
        const rows = yield* sql<UsageLimitRow>`
          SELECT * FROM provider_account_usage_limits
          WHERE origin_environment_id != ${here} AND (spent = 1 OR applied = 0)
          ORDER BY account
        `;
        for (const row of rows) {
          const record = Option.getOrUndefined(recordOf(row));
          if (record === undefined || !isAcceptable(record, nowMs)) continue;
          yield* Effect.gen(function* () {
            const instances = (yield* settings.getSettings).providerInstances;
            const providers = yield* registry.getProviders;
            const before = checkedOf(row);
            const application = applyRecord({
              record,
              self: here,
              instances,
              providers,
              checked: before,
            });
            let checked = application.checked;
            for (const { instanceId, change } of application.changes) {
              let cleared: string | undefined;
              const wrote = yield* settings.modifyProviderInstance(instanceId, (current) => {
                cleared = current?.usageLimitDisabled?.at;
                return applyToInstance(record, change, current);
              });
              if (wrote && change === "enable" && cleared !== undefined) {
                appliedEnables.add(enableKey(instanceId, cleared));
              }
              if (!wrote && change === "disable") {
                // Left as the user saved it, so it is checked again rather than counted as seen.
                const { [instanceId]: _decided, ...rest } = checked;
                const prior = before[instanceId];
                checked = prior === undefined ? rest : { ...rest, [instanceId]: prior };
              }
            }
            const checkedJson = encodeChecked(checked);
            if (row.applied === 1 && row.checked === checkedJson) return;
            // Only the record that was applied; a newer one merged since starts over.
            yield* sql`
              UPDATE provider_account_usage_limits SET applied = 1, checked = ${checkedJson}
              WHERE account = ${record.account}
                AND changed_at = ${record.changedAt}
                AND origin_environment_id = ${record.origin.environmentId}
            `;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("provider-account-sync.apply-failed", { cause }),
            ),
          );
        }
      }),
    );
  });

  const applyPendingSafely = applyPending().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("provider-account-sync.apply-failed", { cause }),
    ),
  );

  /** Records what this environment saw happen to its own instances. */
  const recordLocal = Effect.fn("ProviderAccountSync.recordLocal")(function* (
    transitions: ReadonlyArray<LocalTransition>,
    startup: boolean,
  ) {
    const origin = yield* self;
    const nowMs = yield* Clock.currentTimeMillis;
    const recorded = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        let recorded = false;
        for (const transition of transitions) {
          const current = yield* readOne(transition.account, nowMs);
          let changedAt: string;
          if (transition.spent) {
            // A note from before this run is recorded as it was, unless something newer is known.
            if (
              startup &&
              current !== undefined &&
              Date.parse(current.changedAt) >= Date.parse(transition.at)
            ) {
              continue;
            }
            changedAt = localChangeTime(
              nowMs,
              startup ? undefined : current,
              Date.parse(transition.at),
            );
          } else {
            // Only a user turning on what a quota turned off resets it; applied resets do not.
            if (appliedEnables.delete(enableKey(transition.instanceId, transition.at))) continue;
            if (current?.spent !== true) continue;
            changedAt = localChangeTime(nowMs, current);
          }
          const message =
            transition.spent && transition.message !== undefined
              ? clip(transition.message, MAX_MESSAGE_LENGTH)
              : "";
          const record: ProviderAccountUsageLimitRecord = {
            account: transition.account,
            driver: transition.driver,
            spent: transition.spent,
            changedAt,
            ...(transition.spent && transition.resetAt !== undefined
              ? { resetAt: transition.resetAt }
              : {}),
            origin,
            ...(message === "" ? {} : { message }),
          };
          if (isExpired(record, nowMs)) continue;
          const stored = yield* store(record, true, nowMs);
          recorded = recorded || stored;
        }
        return recorded;
      }),
    );
    if (recorded) yield* Queue.offer(syncRequested, undefined);
  });

  const syncWith = Effect.fn("ProviderAccountSync.syncWith")(
    function* (link: PeerLink) {
      // An unreachable or older peer is skipped without a call, so its link shows no error.
      const resolved = yield* links.resolve(link.environmentId).pipe(Effect.option);
      if (Option.isNone(resolved) || resolved.value.capabilities.providerAccountSync !== true) {
        return;
      }
      const result = yield* peers.call({
        environmentId: link.environmentId,
        tool: SYNC_TOOL,
        arguments: { from: (yield* self).environmentId, records: yield* readLocal },
        limits: { runtimeMode: "full-access", interactionMode: "default" },
        success: ProviderAccountSyncResult,
      });
      if (result.environmentId !== link.environmentId) {
        return yield* Effect.logWarning("provider-account-sync.peer-mismatch", {
          environmentId: link.environmentId,
        });
      }
      // Named as the user linked it, not as the peer calls itself.
      yield* merge(result.records, { environmentId: link.environmentId, label: link.label });
      yield* applyPending();
    },
    (effect, link) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("provider-account-sync.peer-failed", {
            environmentId: link.environmentId,
            cause,
          }),
        ),
      ),
  );

  const syncNow: ProviderAccountSync["Service"]["syncNow"] = Effect.gen(function* () {
    const current = yield* settings.getSettings;
    if (managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") !== undefined) return;
    // Without a pool or a state to pass on, an exchange could change nothing on either side.
    const pooled = Object.values(current.providerInstances).some(
      (instance) => instance.disableOnUsageLimit === true,
    );
    if (!pooled && (yield* sql`SELECT 1 FROM provider_account_usage_limits LIMIT 1`).length === 0) {
      return;
    }
    const now = yield* DateTime.now;
    const stored = yield* links.stored;
    yield* Effect.forEach(
      stored.filter((link) => DateTime.isGreaterThan(link.expiresAt, now)),
      syncWith,
      { concurrency: "unbounded", discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("provider-account-sync.sync-failed", { cause })),
    Effect.withSpan("ProviderAccountSync.syncNow"),
  );

  const exchange: ProviderAccountSync["Service"]["exchange"] = Effect.fn(
    "ProviderAccountSync.exchange",
  )(function* (records, from) {
    yield* merge(records, from);
    yield* applyPendingSafely;
    return yield* readLocal;
  }, Effect.orDie);

  // Subscribed before the snapshot below is read, so no change falls between them.
  const changes = yield* settings.subscribeChanges;
  yield* forkParked(
    Effect.gen(function* () {
      let previous = (yield* settings.getSettings).providerInstances;
      yield* recordLocal(localSpentNotes(previous), true);
      yield* applyPendingSafely;
      yield* Stream.runForEach(changes, (next) => {
        const transitions = localTransitions(previous, next.providerInstances);
        previous = next.providerInstances;
        // An instance joining the pool rebuilds no provider, so it is checked from here.
        return (
          transitions.length === 0
            ? Effect.void
            : recordLocal(transitions, false).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("provider-account-sync.record-failed", { cause }),
                ),
              )
        ).pipe(Effect.andThen(applyPendingSafely));
      });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("provider-account-sync.watch-failed", { cause }),
      ),
    ),
  );
  // A finished sign-in probe can reveal a pool member's account.
  yield* forkParked(Stream.runForEach(registry.streamChanges, () => applyPendingSafely));
  yield* forkParked(Queue.take(syncRequested).pipe(Effect.andThen(syncNow), Effect.forever));
  yield* forkParked(
    Queue.offer(syncRequested, undefined).pipe(Effect.repeat(Schedule.spaced(SYNC_INTERVAL))),
  );

  return ProviderAccountSync.of({ exchange, syncNow });
});

export const layer = Layer.effect(ProviderAccountSync, make);
