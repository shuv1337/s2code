import { ThreadId, type TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import { decodeTurnItemPayload } from "./ProjectionStore.ts";
import * as ThreadBodyLock from "./ThreadBodyLock.ts";
import {
  evictedBodyOf,
  LEDGER_STATES_WITH_STUBS,
  restoreEvictedTurnItem,
} from "./ThreadBodyStub.ts";
import { readThreadExportTurnItems, ThreadExportReadError } from "./ThreadExportReader.ts";
import { VIEW_STATE_EVENTS } from "./ThreadExportService.ts";

// Opening one archived item usually leads to its neighbors, and each read hashes the whole file.
const CACHED_EXPORTS = 4;
const CACHED_BYTES_PER_EXPORT = 16 * 1024 * 1024;
// Long enough that opening several items of one broken export hashes it once.
const CACHED_FAILURE = "5 seconds";
const EVENT_BATCH_SIZE = 512;
const EVENT_BATCH_WINDOW = "1 second";

/**
 * The thread keeps its stubs, and a refused command leaves no receipt, so sending the same command
 * again retries both.
 */
export class ThreadBodyRestoreError extends Schema.TaggedError<ThreadBodyRestoreError>()(
  "ThreadBodyRestoreError",
  {
    threadId: ThreadId,
    /** A `ThreadExportReadError` reason, `item_mismatch` or `database`; the ledger keeps it too. */
    category: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not restore this thread's archived tool output (${this.category}), so the request was not carried out. Try again.`;
  }
}

interface TimelineRow {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly item: OrchestrationV2TurnItem;
}

export const isEvictedTurnItem = (item: OrchestrationV2TurnItem) =>
  "evicted" in item && item.evicted !== undefined;

export class ThreadBodyRestore extends Context.Service<
  ThreadBodyRestore,
  {
    /**
     * A stored turn item with its whole body, read from the thread's export if it was evicted.
     * When the export cannot give it back, the stub, marked unavailable. Null for no such item.
     */
    readonly readArchivedItem: (input: {
      readonly threadId: ThreadId;
      readonly itemId: TurnItemId;
    }) => Effect.Effect<OrchestrationV2TurnItem | null, SqlError.SqlError | Schema.SchemaError>;
    /** The same for every evicted row of a timeline, reading each export once. */
    readonly withArchivedBodies: <Row extends TimelineRow>(
      rows: ReadonlyArray<Row>,
    ) => Effect.Effect<ReadonlyArray<Row>, SqlError.SqlError | Schema.SchemaError>;
    /**
     * Before work that reads a thread's history: restores it, and any thread whose history it is
     * about to be given.
     */
    readonly ensureRestored: (threadId: ThreadId) => Effect.Effect<void, ThreadBodyRestoreError>;
    /** Puts every evicted body back in the database. Returns how many there were. */
    readonly restoreThread: (threadId: ThreadId) => Effect.Effect<number, ThreadBodyRestoreError>;
    /** The per-thread lock restoration takes, shared with eviction and export writes. */
    readonly withThreadLock: <A, E, R>(
      threadId: ThreadId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Bumped by `ensureRestored` so an in-flight eviction skips a thread a command touched. */
    readonly restoreGeneration: (threadId: ThreadId) => Effect.Effect<number>;
    readonly evictedThreadIds: Effect.Effect<ReadonlyArray<ThreadId>, SqlError.SqlError>;
    /** Restores any evicted thread that changes, whichever way the change came in. */
    readonly start: <E>(
      events: Stream.Stream<OrchestrationV2DomainEvent, E>,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ThreadBodyRestoreService/ThreadBodyRestore") {}

const parsePayload = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isExportReadError = Schema.is(ThreadExportReadError);

interface ExportSource {
  readonly threadId: ThreadId;
  readonly exportSha256: string;
  readonly exportRevision: string;
}

interface Stub {
  readonly itemId: TurnItemId;
  readonly payload: unknown;
}

const withUnavailableBody = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem =>
  "evicted" in item && item.evicted !== undefined
    ? { ...item, evicted: { evictedAt: item.evicted.evictedAt, unavailable: true } }
    : item;

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const sql = yield* SqlClient.SqlClient;
  const services = yield* Effect.context<Digest.Digest | FileSystem.FileSystem | Path.Path>();
  const locks = yield* ThreadBodyLock.ThreadBodyLock;
  const generations = new Map<ThreadId, number>();

  const readExport = (
    input: ExportSource & {
      readonly turnItemIds: ReadonlySet<string>;
      readonly spareBytes?: number;
    },
  ) => readThreadExportTurnItems({ ...input, stateDir }).pipe(Effect.provide(services));

  const exports = yield* Cache.makeWith(
    (source: ExportSource) =>
      readExport({ ...source, turnItemIds: new Set(), spareBytes: CACHED_BYTES_PER_EXPORT }),
    {
      capacity: CACHED_EXPORTS,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : CACHED_FAILURE),
    },
  );

  // Null when the export is missing, damaged or not the one the stubs name.
  const readArchivedPayloads = Effect.fn("ThreadBodyRestore.readArchivedPayloads")(
    function* (source: ExportSource, itemIds: ReadonlySet<string>) {
      const cached = yield* Cache.get(exports, source);
      for (const itemId of itemIds) {
        if (!cached.has(itemId)) return yield* readExport({ ...source, turnItemIds: itemIds });
      }
      return cached;
    },
    (effect, { threadId }) =>
      effect.pipe(
        Effect.catchTags({
          ThreadExportReadError: ({ reason }) =>
            Effect.logWarning("Could not read a thread's archived tool output.").pipe(
              Effect.annotateLogs({ threadId, reason }),
              Effect.as(null),
            ),
        }),
      ),
  );

  const readArchivedItems = Effect.fn("ThreadBodyRestore.readArchivedItems")(function* (
    threadId: ThreadId,
    itemIds: ReadonlyArray<TurnItemId>,
  ) {
    // Read again rather than trusting the caller's copies, which a restore may have replaced.
    const rows = yield* sql<{ readonly turn_item_id: TurnItemId; readonly payload_json: string }>`
      SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND turn_item_id IN (SELECT value FROM json_each(${yield* encodeJson(itemIds)}))
    `.pipe(NodeSqliteClient.readOnly);
    const items = new Map<TurnItemId, OrchestrationV2TurnItem>();
    const bySource = new Map<string, { source: ExportSource; stubs: Array<Stub> }>();
    for (const row of rows) {
      // Unavailable until its export gives the body back, so a marker naming none stays that way.
      items.set(
        row.turn_item_id,
        withUnavailableBody(yield* decodeTurnItemPayload(row.payload_json)),
      );
      const payload = Option.getOrUndefined(parsePayload(row.payload_json));
      const evicted = evictedBodyOf(payload);
      if (evicted === undefined) continue;
      const { exportSha256, exportRevision } = evicted;
      const key = `${exportSha256}:${exportRevision}`;
      const group = bySource.get(key) ?? {
        source: { threadId, exportSha256, exportRevision },
        stubs: [],
      };
      group.stubs.push({ itemId: row.turn_item_id, payload });
      bySource.set(key, group);
    }
    for (const { source, stubs } of bySource.values()) {
      const archived = yield* readArchivedPayloads(
        source,
        new Set(stubs.map(({ itemId }) => itemId)),
      );
      for (const { itemId, payload } of stubs) {
        const whole = restoreEvictedTurnItem(payload, archived?.get(itemId), source);
        if (Option.isNone(whole)) continue;
        items.set(itemId, yield* decodeTurnItemPayload(yield* encodeJson(whole.value)));
      }
    }
    return items as ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  });

  const readArchivedItem: ThreadBodyRestore["Service"]["readArchivedItem"] = ({
    threadId,
    itemId,
  }) =>
    readArchivedItems(threadId, [itemId]).pipe(Effect.map((items) => items.get(itemId) ?? null));

  const withArchivedBodies = Effect.fn("ThreadBodyRestore.withArchivedBodies")(function* <
    Row extends TimelineRow,
  >(rows: ReadonlyArray<Row>) {
    const evicted = new Map<ThreadId, Array<TurnItemId>>();
    for (const row of rows) {
      if (!isEvictedTurnItem(row.item)) continue;
      const itemIds = evicted.get(row.sourceThreadId) ?? [];
      itemIds.push(row.sourceItemId);
      evicted.set(row.sourceThreadId, itemIds);
    }
    if (evicted.size === 0) return rows;
    const read = new Map<ThreadId, ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>>();
    for (const [threadId, itemIds] of evicted) {
      read.set(threadId, yield* readArchivedItems(threadId, itemIds));
    }
    return rows.map((row) => {
      const item = isEvictedTurnItem(row.item)
        ? read.get(row.sourceThreadId)?.get(row.sourceItemId)
        : undefined;
      return item === undefined ? row : { ...row, item };
    });
  });

  const readBodies = Effect.fn("ThreadBodyRestore.readBodies")(function* (threadId: ThreadId) {
    const mismatch = new ThreadBodyRestoreError({ threadId, category: "item_mismatch" });
    const rows = yield* ProjectionMaintenance.readBodyStubs(sql, threadId).pipe(
      NodeSqliteClient.readOnly,
    );
    if (rows[0] === undefined) return [];
    // A thread has one export file, so stubs that name two versions of it cannot all come back.
    const source = evictedBodyOf(Option.getOrUndefined(parsePayload(rows[0].payload_json)));
    if (source === undefined) return yield* mismatch;
    const archived = yield* readExport({
      threadId,
      exportSha256: source.exportSha256,
      exportRevision: source.exportRevision,
      turnItemIds: new Set(rows.map((row) => row.turn_item_id)),
    });
    const bodies: Array<ProjectionMaintenance.BodySwap> = [];
    for (const { turn_item_id: itemId, payload_json: stubJson } of rows) {
      const stub = Option.getOrUndefined(parsePayload(stubJson));
      const whole = restoreEvictedTurnItem(stub, archived.get(itemId), source);
      if (Option.isNone(whole)) return yield* mismatch;
      bodies.push({ itemId, stubJson, payloadJson: yield* encodeJson(whole.value) });
    }
    return bodies;
  });

  const recordFailure = Effect.fn("ThreadBodyRestore.recordFailure")(
    function* (error: ThreadBodyRestoreError) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        UPDATE orchestration_v2_body_archive
        SET state = 'restore_failed', last_error_category = ${error.category}, updated_at = ${now}
        WHERE thread_id = ${error.threadId} AND state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
      `;
    },
    Effect.ignore({ log: "Warn", message: "Could not record a failed restore." }),
  );

  const restoreThreadUnlocked = Effect.fn("ThreadBodyRestore.restoreThread")(function* (
    threadId: ThreadId,
  ) {
    const evicted = yield* sql`
      SELECT 1 FROM orchestration_v2_body_archive
      WHERE thread_id = ${threadId} AND state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
    `.pipe(NodeSqliteClient.readOnly);
    if (evicted.length === 0) return 0;
    const items = yield* readBodies(threadId);
    yield* maintenance.restoreBodyStubs({ threadId, items });
    return items.length;
  });
  const restoreThreadEffect = (threadId: ThreadId) =>
    restoreThreadUnlocked(threadId).pipe(
      Effect.mapError((cause) =>
        cause._tag === "ThreadBodyRestoreError"
          ? cause
          : isExportReadError(cause)
            ? new ThreadBodyRestoreError({ threadId, category: cause.reason })
            : new ThreadBodyRestoreError({ threadId, category: "database", cause }),
      ),
      Effect.tapError(recordFailure),
    );
  const restoreThread = Effect.fn("ThreadBodyRestore.restoreThread")(
    (threadId: ThreadId) => restoreThreadEffect(threadId),
    (restore, threadId) => locks.withLock(threadId, restore),
  );

  const ensureRestored = Effect.fn("ThreadBodyRestore.ensureRestored")(function* (
    threadId: ThreadId,
  ) {
    // A pending transfer's text is only built from its source when the target's next run starts.
    const evicted = yield* sql<{ readonly thread_id: ThreadId }>`
      SELECT thread_id FROM orchestration_v2_body_archive
      WHERE state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
        AND thread_id IN (
          SELECT ${threadId}
          UNION ALL
          SELECT source_thread_id FROM orchestration_v2_projection_context_transfers
          WHERE type = 'fork' AND target_thread_id = ${threadId} AND status = 'pending'
          UNION ALL
          SELECT source_thread_id FROM orchestration_v2_projection_context_transfers
          WHERE type = 'merge_back' AND status = 'pending' AND target_thread_id = ${threadId}
        )
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) => new ThreadBodyRestoreError({ threadId, category: "database", cause }),
      ),
    );
    const ids = [...new Set([threadId, ...evicted.map((row) => row.thread_id)])];
    yield* Effect.forEach(
      ids,
      (id) =>
        locks.withLock(
          id,
          Effect.gen(function* () {
            generations.set(id, (generations.get(id) ?? 0) + 1);
            return yield* restoreThreadEffect(id);
          }),
        ),
      { discard: true },
    );
  });

  const restoreGeneration = (threadId: ThreadId) =>
    Effect.sync(() => generations.get(threadId) ?? 0);

  const evictedThreadIds = sql<{ readonly thread_id: ThreadId }>`
    SELECT thread_id FROM orchestration_v2_body_archive
    WHERE state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
    ORDER BY thread_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map((row) => row.thread_id)),
    Effect.withSpan("ThreadBodyRestore.evictedThreadIds"),
  );

  // Untraced: it runs for every batch of domain events, and nearly always finds nothing to do.
  const restoreChanged = Effect.fnUntraced(
    function* (changed: ReadonlyArray<ThreadId>) {
      const evicted = yield* sql<{ readonly thread_id: ThreadId }>`
        SELECT thread_id FROM orchestration_v2_body_archive
        WHERE thread_id IN ${sql.in([...new Set(changed)])}
          AND state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
      `.pipe(NodeSqliteClient.readOnly);
      yield* Effect.forEach(
        evicted,
        ({ thread_id: threadId }) =>
          restoreThread(threadId).pipe(
            Effect.catchTags({
              ThreadBodyRestoreError: ({ category }) =>
                Effect.logWarning("Could not restore a changed thread's archived output.").pipe(
                  Effect.annotateLogs({ threadId, category }),
                ),
            }),
          ),
        { discard: true },
      );
    },
    Effect.ignore({ log: "Warn", message: "Could not check changed threads for archived output." }),
  );

  const start = Effect.fn("ThreadBodyRestore.start")(function* <E>(
    events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  ) {
    yield* events.pipe(
      // The purge removes a deleted thread's rows and its ledger entry.
      Stream.filter(
        (event) => !VIEW_STATE_EVENTS.has(event.type) && event.type !== "thread.deleted",
      ),
      Stream.map((event) => event.threadId),
      Stream.groupedWithin(EVENT_BATCH_SIZE, EVENT_BATCH_WINDOW),
      Stream.runForEach(restoreChanged),
      Effect.catchCause((cause) =>
        Effect.logWarning("Stopped restoring archived output when threads change.", cause),
      ),
      Effect.forkScoped,
    );
  });

  return ThreadBodyRestore.of({
    readArchivedItem,
    withArchivedBodies,
    ensureRestored,
    restoreThread,
    withThreadLock: locks.withLock,
    restoreGeneration,
    evictedThreadIds,
    start,
  });
});

export const layer = Layer.effect(ThreadBodyRestore, make);

/** For a store no thread was ever evicted from. */
export const layerNone = Layer.succeed(ThreadBodyRestore, {
  readArchivedItem: Effect.fn("ThreadBodyRestore.readArchivedItem")(() => Effect.succeed(null)),
  withArchivedBodies: Effect.succeed,
  ensureRestored: Effect.fn("ThreadBodyRestore.ensureRestored")(() => Effect.void),
  restoreThread: Effect.fn("ThreadBodyRestore.restoreThread")(() => Effect.succeed(0)),
  withThreadLock: Effect.fn("ThreadBodyRestore.withThreadLock")(
    <A, E, R>(_threadId: ThreadId, effect: Effect.Effect<A, E, R>) => effect,
  ),
  restoreGeneration: Effect.fn("ThreadBodyRestore.restoreGeneration")(() => Effect.succeed(0)),
  evictedThreadIds: Effect.succeed([]),
  start: Effect.fn("ThreadBodyRestore.start")(() => Effect.void),
});
