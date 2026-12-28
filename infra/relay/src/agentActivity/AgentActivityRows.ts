import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RelayAgentActivityState as RelayAgentActivityStateSchema } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { PLAN_SEPARATELY } from "../persistence/planSeparately.ts";
import { relayAgentActivityRows, relayEnvironmentLinks } from "../persistence/schema.ts";
import { MAX_AGENT_ACTIVITY_ROW_TTL_MS } from "./agentActivityPayloads.ts";

export class AgentActivityRowUpsertPersistenceError extends Schema.TaggedError<AgentActivityRowUpsertPersistenceError>()(
  "AgentActivityRowUpsertPersistenceError",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist agent activity state for environment ${this.environmentId}, thread ${this.threadId}.`;
  }
}

export class AgentActivityRowPrunePersistenceError extends Schema.TaggedError<AgentActivityRowPrunePersistenceError>()(
  "AgentActivityRowPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune finished and expired agent activity rows.";
  }
}

const TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES = 30;

// A row remembers a proof for one to two windows. A window must outlast a proof, which the relay
// accepts for up to seven minutes: five plus a minute of clock tolerance each way.
const PROOF_WINDOW_SECONDS = 10 * 60;

export class AgentActivityRowListPersistenceError extends Schema.TaggedError<AgentActivityRowListPersistenceError>()(
  "AgentActivityRowListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list agent activity state for user ${this.userId}.`;
  }
}

export interface PublishedActivityRow {
  readonly state: RelayAgentActivityState;
  readonly directIosPush: (typeof relayAgentActivityRows.$inferSelect)["directIosPush"];
}

export class AgentActivityRows extends Context.Service<
  AgentActivityRows,
  {
    /**
     * Stores a published state, or a tombstone for `null`. False when the proof was already
     * applied to the thread, in which case nothing is written.
     */
    readonly write?: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proofJti?: string;
      readonly directIosPush?: ReadonlyArray<string> | null;
    }) => Effect.Effect<boolean, AgentActivityRowUpsertPersistenceError>;
    readonly upsert: (input: {
      readonly environmentPublicKey: string;
      readonly state: RelayAgentActivityState;
      readonly directIosPush?: ReadonlyArray<string> | null;
    }) => Effect.Effect<void, AgentActivityRowUpsertPersistenceError>;
    /** Deletes finished rows after a short grace and any row the read side already treats as expired. */
    readonly prune: Effect.Effect<void, AgentActivityRowPrunePersistenceError>;
    readonly remove: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
    }) => Effect.Effect<void, AgentActivityRowUpsertPersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<ReadonlyArray<PublishedActivityRow>, AgentActivityRowListPersistenceError>;
    readonly getForUserThread: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly threadId: string;
    }) => Effect.Effect<PublishedActivityRow | null, AgentActivityRowListPersistenceError>;
  }
>()("t3code-relay/agentActivity/AgentActivityRows") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityStateJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentActivityStateSchema),
);

const decodeRelayAgentActivityState = Schema.decodeUnknownOption(RelayAgentActivityStateSchema);
const publishedColumns = {
  stateJson: relayAgentActivityRows.stateJson,
  directIosPush: relayAgentActivityRows.directIosPush,
};

function decodePublishedRow(
  row: Pick<typeof relayAgentActivityRows.$inferSelect, keyof typeof publishedColumns>,
) {
  return Option.map(decodeRelayAgentActivityState(row.stateJson), (state) => ({
    state,
    directIosPush: row.directIosPush,
  }));
}

const directIosPushClaim = (
  hashes: ReadonlyArray<string> | null | undefined,
  nowMs: number,
): (typeof relayAgentActivityRows.$inferSelect)["directIosPush"] =>
  hashes?.length ? { hashes, writtenAtMs: nowMs } : null;

// Takes its table's name, so callers select from `relayAgentActivityRows`. Narrow by thread here:
// Postgres cannot push an outer filter into a separately planned subquery.
const rowsOfLinkedEnvironment = (threadId?: string) =>
  new QueryBuilder()
    .select()
    .from(relayAgentActivityRows)
    .where(
      and(
        eq(relayAgentActivityRows.environmentId, relayEnvironmentLinks.environmentId),
        eq(relayAgentActivityRows.environmentPublicKey, relayEnvironmentLinks.environmentPublicKey),
        threadId === undefined ? undefined : eq(relayAgentActivityRows.threadId, threadId),
      ),
    )
    .offset(PLAN_SEPARATELY)
    .as("relay_agent_activity_rows");

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return AgentActivityRows.of({
    write: Effect.fn("relay.agent_activity_rows.write")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      const persistenceError = (cause: unknown) =>
        new AgentActivityRowUpsertPersistenceError({
          environmentId: input.environmentId,
          threadId: input.threadId,
          cause: Redacted.make(cause),
        });
      const now = yield* DateTime.now;
      const stateJson =
        input.state === null
          ? sql`'null'::jsonb`
          : yield* encodeRelayAgentActivityStateJson(input.state).pipe(
              Effect.flatMap(decodeJsonString),
              Effect.map(Function.cast<unknown, RelayAgentActivityState>),
              Effect.mapError(persistenceError),
            );
      const directIosPush = directIosPushClaim(input.directIosPush, now.epochMilliseconds);
      const row = relayAgentActivityRows;
      const inWindow = sql`${row.proofWindowStart} > excluded.proof_window_start - ${sql.raw(String(PROOF_WINDOW_SECONDS))}`;
      const proofJtis = input.proofJti === undefined ? null : [input.proofJti];
      const written = yield* (
        db
          .insert(row)
          .values({
            environmentId: input.environmentId,
            environmentPublicKey: input.environmentPublicKey,
            threadId: input.threadId,
            stateJson,
            directIosPush,
            updatedAt: input.state?.updatedAt ?? DateTime.formatIso(now),
            createdAt: DateTime.formatIso(now),
            proofWindowStart: proofJtis === null ? null : Math.floor(now.epochMilliseconds / 1_000),
            proofJtis,
          })
          // The publish replay guard: `setWhere` skips a proof the row already applied. Order does not
          // matter, because a host whose clock stepped back still signs valid proofs.
          .onConflictDoUpdate({
            target: [row.environmentId, row.environmentPublicKey, row.threadId],
            set: {
              stateJson: sql`excluded.state_json`,
              directIosPush:
                input.directIosPush === undefined
                  ? sql`${row.directIosPush}`
                  : sql`excluded.direct_ios_push`,
              updatedAt: sql`excluded.updated_at`,
              proofWindowStart: sql`case when ${inWindow} then ${row.proofWindowStart} else excluded.proof_window_start end`,
              proofJtis: sql`case when ${inWindow} then ${row.proofJtis} || excluded.proof_jtis else excluded.proof_jtis end`,
              previousProofJtis: sql`case when ${inWindow} then ${row.previousProofJtis} else ${row.proofJtis} end`,
            },
            ...(proofJtis === null
              ? {}
              : {
                  setWhere: sql`not coalesce(${row.proofJtis} @> excluded.proof_jtis, false) and not coalesce(${row.previousProofJtis} @> excluded.proof_jtis, false)`,
                }),
          })
          .returning({ threadId: row.threadId })
          .pipe(Effect.mapError(persistenceError))
      );
      return written.length > 0;
    }),

    upsert: Effect.fn("relay.agent_activity_rows.upsert")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.state.environmentId,
        "relay.thread_id": input.state.threadId,
      });
      const now = yield* DateTime.now;
      const directIosPush = directIosPushClaim(input.directIosPush, now.epochMilliseconds);
      const stateJson = yield* encodeRelayAgentActivityStateJson(input.state).pipe(
        Effect.flatMap(decodeJsonString),
        Effect.map(Function.cast<unknown, RelayAgentActivityState>),
        Effect.mapError(
          (cause) =>
            new AgentActivityRowUpsertPersistenceError({
              environmentId: input.state.environmentId,
              threadId: input.state.threadId,
              cause,
            }),
        ),
      );
      yield* db
        .insert(relayAgentActivityRows)
        .values({
          environmentId: input.state.environmentId,
          environmentPublicKey: input.environmentPublicKey,
          threadId: input.state.threadId,
          stateJson,
          directIosPush,
          updatedAt: input.state.updatedAt,
          createdAt: DateTime.formatIso(now),
        })
        .onConflictDoUpdate({
          target: [
            relayAgentActivityRows.environmentId,
            relayAgentActivityRows.environmentPublicKey,
            relayAgentActivityRows.threadId,
          ],
          set: {
            stateJson,
            directIosPush,
            updatedAt: input.state.updatedAt,
          },
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentActivityRowUpsertPersistenceError({
                environmentId: input.state.environmentId,
                threadId: input.state.threadId,
                cause: Redacted.make(cause),
              }),
          ),
        );
    }),

    remove: Effect.fn("relay.agent_activity_rows.remove")(function* (input) {
      yield* db
        .delete(relayAgentActivityRows)
        .where(
          and(
            eq(relayAgentActivityRows.environmentId, input.environmentId),
            eq(relayAgentActivityRows.environmentPublicKey, input.environmentPublicKey),
            eq(relayAgentActivityRows.threadId, input.threadId),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new AgentActivityRowUpsertPersistenceError({
                environmentId: input.environmentId,
                threadId: input.threadId,
                cause: Redacted.make(cause),
              }),
          ),
        );
    }),

    prune: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const terminalCutoff = DateTime.subtract(now, {
        minutes: TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
      });
      const terminalBefore = DateTime.formatIso(terminalCutoff);
      const expiredBefore = DateTime.formatIso(
        DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS }),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity_prune.terminal_before": terminalBefore,
        "relay.agent_activity_prune.expired_before": expiredBefore,
      });
      yield* db.delete(relayAgentActivityRows).where(
        and(
          or(
            and(
              sql`(${relayAgentActivityRows.stateJson} ->> 'phase' IN ('completed', 'failed') or jsonb_typeof(${relayAgentActivityRows.stateJson}) = 'null')`,
              lt(relayAgentActivityRows.updatedAt, terminalBefore),
            ),
            lt(relayAgentActivityRows.updatedAt, expiredBefore),
          ),
          // `updatedAt` is the state's own time, so a just-published row can already look old.
          // Keep it until every proof in its window has expired, or one could be replayed.
          or(
            isNull(relayAgentActivityRows.proofWindowStart),
            lt(
              relayAgentActivityRows.proofWindowStart,
              Math.floor(terminalCutoff.epochMilliseconds / 1_000),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.mapError((cause) => new AgentActivityRowPrunePersistenceError({ cause })),
      Effect.withSpan("relay.agent_activity_rows.prune"),
    ),

    listForUser: Effect.fn("relay.agent_activity_rows.list_for_user")(function* (input) {
      return yield* db
        .select(publishedColumns)
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment())
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) => rows.flatMap((row) => Option.toArray(decodePublishedRow(row)))),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUserThread: Effect.fn("relay.agent_activity_rows.get_for_user_thread")(function* (input) {
      return yield* db
        .select(publishedColumns)
        .from(relayEnvironmentLinks)
        .crossJoinLateral(rowsOfLinkedEnvironment(input.threadId))
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) => {
            for (const row of rows) {
              const decoded = decodePublishedRow(row);
              if (Option.isSome(decoded)) {
                return decoded.value;
              }
            }
            return null;
          }),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),
  });
});

export const layer = Layer.effect(AgentActivityRows, make);
