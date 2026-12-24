import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeUtil from "node:util";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { syncAgentHomesManifest } from "../project/AgentHomesManifest.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ThreadBodyLock from "./ThreadBodyLock.ts";
import { serializeThreadExport, THREAD_EXPORT_DIRECTORY } from "./ThreadExportFormat.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";
import { removeStaleThreadExportTemp, writeThreadExport } from "./ThreadExportWriter.ts";

const STATE_FILE = "thread-export-state.json";
const STATE_SCHEMA = "s2code-thread-export-state.v1";
const QUIET_MILLIS = 10 * 60_000;
const RECONCILE_INTERVAL = "1 hour";
const PAUSE_MILLIS = 60_000;
const STATE_FLUSH_MILLIS = 5_000;
const LOW_DISK_BYTES = 1024 * 1024 * 1024;

/** Order matters: backfill exports every child thread before any top-level one. */
const COHORTS = [
  "settled-children",
  "quiet-children",
  "settled-top-level",
  "quiet-top-level",
] as const;
type ThreadExportCohort = (typeof COHORTS)[number];

/**
 * These change nothing an export holds, so they never queue one, nor restore archived bodies.
 */
export const VIEW_STATE_EVENTS = new Set<OrchestrationV2DomainEvent["type"]>([
  "thread.active-reordered",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.snoozed",
  "thread.unsnoozed",
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
  "thread.tags-updated",
  "thread.auto-settle-set",
  "thread.pull-request-synced",
  "thread.pull-request-link-updated",
  "thread.issue-synced",
  "thread.guest-share-updated",
  "thread.runtime-mode-updated",
  "thread.interaction-mode-updated",
  "thread.model-selection-updated",
  "thread.tool-overrides-updated",
  "provider-session.attached",
  "provider-session.updated",
  "provider-session.detached",
]);

/** The gap between backfill exports, about four threads a second. */
export const ThreadExportBackfillIntervalMillis = Context.Reference<number>(
  "t3/orchestration-v2/ThreadExportService/BackfillIntervalMillis",
  { defaultValue: () => 250 },
);

const ThreadExportRecord = Schema.Struct({
  /** The thread row's `updated_at` when the export was taken; content events advance it. */
  sourceUpdatedAt: Schema.String,
  exportRevision: Schema.NullOr(Schema.String),
  counts: Schema.optionalKey(Schema.Tuple([Schema.Number, Schema.Number, Schema.Number])),
  deleted: Schema.optionalKey(Schema.Boolean),
});
type ThreadExportRecord = typeof ThreadExportRecord.Type;

const CohortProgress = Schema.Struct({
  cohort: Schema.Literals(COHORTS),
  total: Schema.Number,
  done: Schema.Number,
});
type CohortProgress = typeof CohortProgress.Type;
type CohortTally = { -readonly [Key in keyof CohortProgress]: CohortProgress[Key] };

const ThreadExportState = Schema.Struct({
  schema: Schema.Literal(STATE_SCHEMA),
  threads: Schema.Record(Schema.String, ThreadExportRecord),
  dirty: Schema.Array(Schema.String),
  backfill: Schema.Struct({
    reconciledAt: Schema.NullOr(Schema.String),
    cohorts: Schema.Array(CohortProgress),
  }),
});
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadExportState));
const encodeState = Schema.encodeSync(Schema.fromJsonString(ThreadExportState));

export interface ThreadExportStatus {
  readonly enabled: boolean;
  readonly backfill: "starting" | "running" | "paused" | "idle";
  readonly reconciledAt: string | null;
  /** Threads the last reconcile found to export, per cohort in backfill order. */
  readonly cohorts: ReadonlyArray<CohortProgress>;
}

export class ThreadExportService extends Context.Service<
  ThreadExportService,
  {
    /**
     * Follows `history.offload.enabled` for the life of the scope. Off, it subscribes to nothing,
     * writes nothing and runs no timers.
     */
    readonly start: <E>(
      events: Stream.Stream<OrchestrationV2DomainEvent, E>,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly handleDomainEvent: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    readonly status: Effect.Effect<ThreadExportStatus>;
    /** Resolves once nothing is due: queued exports done, backfill finished or paused. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ThreadExportService") {}

interface ThreadRow {
  readonly thread_id: string;
  readonly updated_at: string;
  readonly settled: number;
  readonly delegated: number;
}

interface BackfillEntry {
  readonly threadId: ThreadId;
  readonly cohort: ThreadExportCohort;
}

/**
 * Threads whose row changed since their recorded export, children first. An unsettled thread that
 * changed within the quiet period is left to its own events.
 */
function planBackfill(
  rows: ReadonlyArray<ThreadRow>,
  records: ReadonlyMap<string, ThreadExportRecord>,
  nowMillis: number,
) {
  const entries = rows
    .filter((row) => records.get(row.thread_id)?.sourceUpdatedAt !== row.updated_at)
    .flatMap((row) => {
      const settled = row.settled !== 0;
      const changedAt = Date.parse(row.updated_at);
      // An unreadable time counts as quiet and sorts last.
      if (!settled && changedAt > nowMillis - QUIET_MILLIS) return [];
      const cohort: ThreadExportCohort =
        row.delegated !== 0
          ? settled
            ? "settled-children"
            : "quiet-children"
          : settled
            ? "settled-top-level"
            : "quiet-top-level";
      const time = Number.isNaN(changedAt) ? Number.NEGATIVE_INFINITY : changedAt;
      return [{ row, time, rank: COHORTS.indexOf(cohort), cohort }];
    })
    // Newest history first within a cohort.
    .toSorted(
      (left, right) =>
        left.rank - right.rank ||
        (right.time > left.time ? 1 : right.time < left.time ? -1 : 0) ||
        (left.row.thread_id < right.row.thread_id ? -1 : 1),
    )
    .map(({ row, cohort }): BackfillEntry => ({ threadId: row.thread_id as ThreadId, cohort }));
  const cohorts = COHORTS.map((cohort) => ({
    cohort,
    total: entries.filter((entry) => entry.cohort === cohort).length,
    done: 0,
  }));
  return { entries, cohorts };
}

interface Run {
  readonly records: Map<string, ThreadExportRecord>;
  readonly immediate: Set<ThreadId>;
  /** Thread to the time it has been quiet long enough to export. */
  readonly debounced: Map<ThreadId, number>;
  readonly wake: Queue.Queue<void>;
  readonly idleWaiters: Array<Deferred.Deferred<void>>;
  backfill: ReadonlyArray<BackfillEntry>;
  backfillIndex: number;
  cohorts: Array<CohortTally>;
  reconciledAt: string | null;
  starting: boolean;
  /** Saved progress is read; until then a save would drop it. */
  loaded: boolean;
  inFlight: boolean;
  nextBackfillAt: number;
  pausedUntil: number;
  stateChanged: boolean;
  flushedAt: number;
}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const policy = yield* BackgroundPolicy.BackgroundPolicy;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const locks = yield* ThreadBodyLock.ThreadBodyLock;
  const services = yield* Effect.context<
    Digest.Digest | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient
  >().pipe(
    // Keep the caller's scope: provide must not swap it for the layer's build scope.
    Effect.map((context) => Context.omit(Scope.Scope)(context)),
  );
  const transcriptsDir = path.join(config.stateDir, THREAD_EXPORT_DIRECTORY);
  const statePath = path.join(config.stateDir, STATE_FILE);
  const followLock = yield* Semaphore.make(1);
  let run: Run | undefined;
  let syncSettings: Effect.Effect<void> | undefined;

  const isIdle = (current: Run, now: number) =>
    !current.starting &&
    !current.inFlight &&
    current.immediate.size === 0 &&
    ![...current.debounced.values()].some((due) => due <= now) &&
    (current.backfillIndex >= current.backfill.length || current.pausedUntil > now);

  const releaseIdle = (current: Run) =>
    Effect.forEach(current.idleWaiters.splice(0), (waiter) => Deferred.succeed(waiter, undefined), {
      discard: true,
    });

  const signal = (current: Run) => Queue.offerUnsafe(current.wake, undefined);

  const flushState = Effect.fn("ThreadExportService.flushState")(function* (current: Run) {
    if (!current.stateChanged || !current.loaded) return;
    current.stateChanged = false;
    current.flushedAt = yield* Clock.currentTimeMillis;
    const contents = encodeState({
      schema: STATE_SCHEMA,
      threads: Object.fromEntries(current.records),
      dirty: [...new Set([...current.immediate, ...current.debounced.keys()])],
      backfill: { reconciledAt: current.reconciledAt, cohorts: current.cohorts },
    });
    yield* writeFileStringAtomically({ filePath: statePath, contents, mode: 0o600 }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not save thread export progress.").pipe(
          Effect.annotateLogs({ reason: error.reason._tag }),
          Effect.andThen(
            Effect.sync(() => {
              current.stateChanged = true;
            }),
          ),
        ),
      ),
    );
  });

  const loadState = Effect.fn("ThreadExportService.loadState")(function* () {
    const text = yield* fs.readFileString(statePath).pipe(Effect.option);
    if (Option.isNone(text)) return undefined;
    const state = decodeState(text.value);
    if (Option.isNone(state)) {
      yield* Effect.logWarning(
        "Thread export progress is unreadable; every thread is checked again.",
      );
      return undefined;
    }
    return state.value;
  });

  const remember = (current: Run, threadId: ThreadId, record: ThreadExportRecord) => {
    current.records.set(threadId, record);
    current.stateChanged = true;
  };

  /**
   * One thread: a short read-only read, then serialize, compress and publish with the transaction
   * closed. Returns false when low disk deferred it. Shares the per-thread lock with eviction, so a
   * snapshot is never published from under an in-progress stub install.
   */
  const exportThread = Effect.fn("ThreadExportService.exportThread")(function* (
    current: Run,
    threadId: ThreadId,
  ) {
    return yield* locks.withLock(
      threadId,
      Effect.gen(function* () {
        // Read before the snapshot: a change in between leaves the record older, never newer.
        const [source] = yield* sql<{ readonly updated_at: string }>`
      SELECT updated_at FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
        if (source === undefined) return true;
        const snapshot = yield* readThreadExportSnapshot(threadId);
        if (Option.isNone(snapshot)) return true;
        const result = yield* serializeThreadExport(snapshot.value);
        const record = current.records.get(threadId);
        const keep = () =>
          remember(current, threadId, {
            ...record,
            sourceUpdatedAt: source.updated_at,
            exportRevision: record?.exportRevision ?? null,
          });
        // Stubs and purged tombstones never replace the export already on disk.
        if (result._tag === "Skipped") {
          keep();
          return true;
        }

        const exists = yield* fs
          .exists(path.join(transcriptsDir, result.fileName))
          .pipe(Effect.orElseSucceed(() => false));
        if (exists && record?.exportRevision === result.exportRevision) {
          keep();
          return true;
        }
        const counts = [
          result.counts.runs,
          result.counts.messages,
          result.counts.turnItems,
        ] as const;
        const deleted = snapshot.value.thread.deletedAt !== null;
        // A purge removes a deleted thread's rows over time; only a whole one may replace its export.
        const recordedCounts = record?.counts;
        if (
          deleted &&
          exists &&
          (record?.deleted === true ||
            recordedCounts === undefined ||
            counts.some((count, index) => count < (recordedCounts[index] ?? 0)))
        ) {
          keep();
          return true;
        }

        const free = yield* (yield* FreeDiskBytes)(config.stateDir);
        if (free < LOW_DISK_BYTES) {
          current.pausedUntil = (yield* Clock.currentTimeMillis) + PAUSE_MILLIS;
          yield* Effect.logWarning("Thread exports paused: the disk is nearly full.");
          return false;
        }
        yield* writeThreadExport({
          transcriptsDir,
          fileName: result.fileName,
          bytes: result.bytes,
        });
        remember(current, threadId, {
          sourceUpdatedAt: source.updated_at,
          exportRevision: result.exportRevision,
          counts,
          ...(deleted ? { deleted: true } : {}),
        });
        return true;
      }),
    );
  });

  // Errors carry no thread ID or path; exports are unredacted and their names start with the ID.
  const exportLogged = (current: Run, threadId: ThreadId) =>
    exportThread(current, threadId).pipe(
      Effect.catchTags({
        ThreadExportFormatError: (error) =>
          Effect.logWarning("A thread cannot be exported.").pipe(
            Effect.annotateLogs({ category: error.category, recordType: error.recordType }),
            Effect.as(true),
          ),
        ThreadExportStoredJsonError: (error) =>
          Effect.logWarning("A thread cannot be exported.").pipe(
            Effect.annotateLogs({ table: error.table }),
            Effect.as(true),
          ),
        ThreadExportWriteError: (error) =>
          Effect.logWarning("Could not write a thread export.").pipe(
            Effect.annotateLogs({ operation: error.operation, reason: error.reason }),
            Effect.as(true),
          ),
        ThreadExportSnapshotReadError: () =>
          Effect.logWarning("Could not read a thread for export.").pipe(Effect.as(true)),
        SqlError: () =>
          Effect.logWarning("Could not read a thread for export.").pipe(Effect.as(true)),
      }),
    );

  const reconcile = Effect.fn("ThreadExportService.reconcile")(function* (current: Run) {
    const rows = yield* sql<ThreadRow>`
      SELECT thread_id, updated_at,
        (json_extract(payload_json, '$.settledAt') IS NOT NULL
          OR archived_at IS NOT NULL OR deleted_at IS NOT NULL) AS settled,
        CASE WHEN json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
          OR json_type(payload_json, '$.delegatedFrom') = 'object' THEN 1 ELSE 0 END AS delegated
      FROM orchestration_v2_projection_threads
    `.pipe(NodeSqliteClient.readOnly);
    const now = yield* Clock.currentTimeMillis;
    const plan = planBackfill(rows, current.records, now);
    current.backfill = plan.entries;
    current.backfillIndex = 0;
    current.cohorts = plan.cohorts;
    current.reconciledAt = DateTime.formatIso(DateTime.makeUnsafe(now));
    current.stateChanged = true;
    signal(current);
  });

  const reconcileLogged = (current: Run) =>
    reconcile(current).pipe(
      Effect.catch(() => Effect.logWarning("Could not list threads to export.")),
    );

  // Untraced: a short helper called inside step on every wake.
  const takeBackfill = Effect.fnUntraced(function* (current: Run, now: number) {
    if (current.backfillIndex >= current.backfill.length) return undefined;
    if (now < Math.max(current.nextBackfillAt, current.pausedUntil)) return undefined;
    // Yields to the host: battery, low power or a locked screen, as background activity is set.
    if (!(yield* policy.shouldRunHostWork)) {
      current.pausedUntil = now + PAUSE_MILLIS;
      return undefined;
    }
    while (current.backfillIndex < current.backfill.length) {
      const entry = current.backfill[current.backfillIndex++]!;
      const progress = current.cohorts.find((cohort) => cohort.cohort === entry.cohort);
      // A queued event exports it sooner.
      if (current.immediate.has(entry.threadId) || current.debounced.has(entry.threadId)) {
        if (progress !== undefined) progress.done += 1;
        continue;
      }
      return { entry, progress, plan: current.backfill };
    }
    return undefined;
  });

  // Untraced: it runs once per wake; the export and flush it calls carry their own spans.
  const step = Effect.fnUntraced(function* (current: Run) {
    const now = yield* Clock.currentTimeMillis;
    const [immediate] = current.immediate;
    let threadId: ThreadId | undefined = immediate;
    if (threadId !== undefined) current.immediate.delete(threadId);
    if (threadId === undefined) {
      let due: [ThreadId, number] | undefined;
      for (const entry of current.debounced) {
        if (entry[1] <= now && (due === undefined || entry[1] < due[1])) due = entry;
      }
      if (due !== undefined) {
        threadId = due[0];
        current.debounced.delete(threadId);
      }
    }
    if (threadId !== undefined) {
      const eventThread = threadId;
      current.inFlight = true;
      const done = yield* exportLogged(current, eventThread).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            current.immediate.add(eventThread);
            current.stateChanged = true;
          }),
        ),
        Effect.ensuring(Effect.sync(() => (current.inFlight = false))),
      );
      // Low disk: try again once the pause ends.
      if (!done && !current.debounced.has(eventThread)) {
        current.debounced.set(eventThread, current.pausedUntil);
      }
    } else {
      const next = yield* takeBackfill(current, now);
      if (next !== undefined) {
        current.inFlight = true;
        const done = yield* exportLogged(current, next.entry.threadId).pipe(
          Effect.ensuring(Effect.sync(() => (current.inFlight = false))),
        );
        if (done) {
          if (next.progress !== undefined) next.progress.done += 1;
        } else if (current.backfill === next.plan && current.backfillIndex > 0) {
          current.backfillIndex -= 1;
        }
        current.nextBackfillAt = now + (yield* ThreadExportBackfillIntervalMillis);
        current.stateChanged = true;
      } else {
        // Nothing due: save progress, release drains, and sleep until the next deadline.
        yield* flushState(current);
        if (isIdle(current, now)) yield* releaseIdle(current);
        const deadlines = [...current.debounced.values()];
        if (current.backfillIndex < current.backfill.length) {
          deadlines.push(Math.max(current.nextBackfillAt, current.pausedUntil));
        }
        const wait = deadlines.length === 0 ? undefined : Math.max(0, Math.min(...deadlines) - now);
        const woken = Queue.take(current.wake);
        yield* wait === undefined ? woken : Effect.timeoutOption(woken, wait);
        return;
      }
    }
    if (current.stateChanged && now - current.flushedAt >= STATE_FLUSH_MILLIS) {
      yield* flushState(current);
    }
  });

  // Untraced: it runs for every domain event the server commits.
  const handleDomainEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    const current = run;
    if (current === undefined || VIEW_STATE_EVENTS.has(event.type)) return;
    const { threadId } = event;
    const queued = current.immediate.has(threadId) || current.debounced.has(threadId);
    if (event.type === "thread.settled" || event.type === "thread.deleted") {
      current.debounced.delete(threadId);
      current.immediate.add(threadId);
    } else if (!current.immediate.has(threadId)) {
      // Each change restarts the quiet period. One in flight still gets this later pass.
      current.debounced.set(threadId, (yield* Clock.currentTimeMillis) + QUIET_MILLIS);
    }
    // A later deadline for a thread already queued changes nothing the worker waits on.
    if (queued && !current.immediate.has(threadId)) return;
    if (!queued) current.stateChanged = true;
    signal(current);
  });

  const activate = Effect.fn("ThreadExportService.activate")(function* <E>(
    current: Run,
    events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  ) {
    // Nothing else writes yet, so whatever is under .tmp/ is a crashed writer's.
    yield* removeStaleThreadExportTemp(transcriptsDir).pipe(
      Effect.catchTags({
        ThreadExportWriteError: (error) =>
          Effect.logWarning("Could not clear stale thread export files.").pipe(
            Effect.annotateLogs({ reason: error.reason }),
          ),
      }),
    );
    const saved = yield* loadState();
    const now = yield* Clock.currentTimeMillis;
    if (saved !== undefined) {
      for (const [threadId, record] of Object.entries(saved.threads)) {
        current.records.set(threadId, record);
      }
      // Changes that never got their export before the server stopped.
      for (const threadId of saved.dirty) current.debounced.set(threadId as ThreadId, now);
      current.reconciledAt = saved.backfill.reconciledAt;
      current.cohorts = saved.backfill.cohorts.map((progress) => ({ ...progress }));
    }
    current.loaded = true;
    yield* Stream.runForEach(events, handleDomainEvent).pipe(
      Effect.catchCause(() => Effect.logWarning("Thread export stopped following thread changes.")),
      Effect.forkScoped,
    );
    yield* reconcileLogged(current);
    current.starting = false;
    yield* Effect.forever(step(current)).pipe(
      Effect.catchCause(() => Effect.logError("Thread export stopped.")),
      Effect.forkScoped,
    );
    yield* Effect.sleep(RECONCILE_INTERVAL).pipe(
      Effect.andThen(reconcileLogged(current)),
      Effect.forever,
      Effect.forkScoped,
    );
  });

  const syncManifest = (instances: ReturnType<typeof deriveProviderInstanceConfigMap>) =>
    syncAgentHomesManifest({ stateDir: config.stateDir, instances }).pipe(
      Effect.as(true),
      Effect.catchTags({
        AgentHomesManifestWriteError: () =>
          Effect.logWarning("Could not write the agent homes manifest.").pipe(Effect.as(false)),
      }),
    );

  const start = Effect.fn("ThreadExportService.start")(function* <E>(
    events: Stream.Stream<OrchestrationV2DomainEvent, E>,
  ) {
    const parent = yield* Effect.scope;
    const changes = yield* settings.subscribeChanges;
    let active: Scope.Closeable | undefined;
    let manifestInstances: ReturnType<typeof deriveProviderInstanceConfigMap> | undefined;
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        syncSettings = undefined;
        return active === undefined ? Effect.void : Scope.close(active, Exit.void);
      }),
    );
    // Untraced: runs per settings update; the operations it starts carry their own spans.
    const follow = Effect.fnUntraced(function* (latest: ServerSettings) {
      if (!latest.history.offload.enabled) {
        manifestInstances = undefined;
        if (active === undefined) return;
        const closing = active;
        active = undefined;
        return yield* Scope.close(closing, Exit.void);
      }
      const instances = deriveProviderInstanceConfigMap(latest);
      if (
        !NodeUtil.isDeepStrictEqual(instances, manifestInstances) &&
        (yield* syncManifest(instances))
      ) {
        manifestInstances = instances;
      }
      if (active !== undefined) return;
      active = yield* Scope.fork(parent, "sequential");
      const current: Run = {
        records: new Map(),
        immediate: new Set(),
        debounced: new Map(),
        wake: yield* Queue.sliding<void>(1),
        idleWaiters: [],
        backfill: [],
        backfillIndex: 0,
        cohorts: COHORTS.map((cohort) => ({ cohort, total: 0, done: 0 })),
        reconciledAt: null,
        starting: true,
        loaded: false,
        inFlight: false,
        nextBackfillAt: 0,
        pausedUntil: 0,
        stateChanged: false,
        flushedAt: 0,
      };
      run = current;
      yield* Scope.addFinalizer(
        active,
        Effect.suspend(() => {
          if (run === current) run = undefined;
          return flushState(current).pipe(Effect.andThen(releaseIdle(current)));
        }).pipe(Effect.provide(services)),
      );
      yield* activate(current, events).pipe(
        Effect.catchCause(() =>
          Effect.logWarning("Thread export could not start.").pipe(
            Effect.andThen(
              Effect.suspend(() => {
                current.starting = false;
                return releaseIdle(current);
              }),
            ),
          ),
        ),
        Scope.provide(active),
        Effect.forkIn(active),
      );
    });
    const followLatest = (latest: ServerSettings) => followLock.withPermits(1)(follow(latest));
    const sync = settings.getSettings.pipe(
      Effect.flatMap(followLatest),
      Effect.catchCause(() => Effect.logWarning("Thread export could not read settings.")),
      Effect.provide(services),
    );
    syncSettings = sync;
    yield* forkParked(
      sync.pipe(
        Effect.andThen(Stream.runForEach(changes, followLatest)),
        Effect.catchCause(() => Effect.logWarning("Thread export stopped following settings.")),
      ),
    );
  }, Effect.provide(services));

  const status = Effect.suspend(() => {
    const current = run;
    if (current === undefined) {
      return Effect.succeed<ThreadExportStatus>({
        enabled: false,
        backfill: "idle",
        reconciledAt: null,
        cohorts: [],
      });
    }
    return Effect.map(Clock.currentTimeMillis, (now): ThreadExportStatus => ({
      enabled: true,
      backfill: current.starting
        ? "starting"
        : current.backfillIndex >= current.backfill.length
          ? "idle"
          : current.pausedUntil > now
            ? "paused"
            : "running",
      reconciledAt: current.reconciledAt,
      cohorts: current.cohorts.map((progress) => ({ ...progress })),
    }));
  });

  const waitIdle = (current: Run | undefined) => {
    if (current === undefined) return Effect.void;
    return Effect.gen(function* () {
      if (isIdle(current, yield* Clock.currentTimeMillis) && !current.stateChanged) return;
      const waiter = yield* Deferred.make<void>();
      current.idleWaiters.push(waiter);
      signal(current);
      yield* Deferred.await(waiter);
    });
  };
  // Applies the current settings first, so a drain after a settings change sees its effect.
  const drain = Effect.suspend(() => syncSettings ?? Effect.void).pipe(
    Effect.andThen(Effect.suspend(() => waitIdle(run))),
  );

  return ThreadExportService.of({
    start,
    handleDomainEvent,
    status,
    drain,
  });
});

export const layer = Layer.effect(ThreadExportService, make);
