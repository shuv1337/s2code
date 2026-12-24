import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  HistoryEvictionReport,
  HistoryEvictionSettings,
} from "@t3tools/contracts/historyOffload";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Digest from "effect/crypto/Digest";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as SessionRecall from "../mcp/SessionRecallService.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import {
  archivePathOf,
  evictionCutoffs,
  isThreadEligibleForEviction,
  makeHistoryEvictionReport,
  selectNextEvictionCandidate,
} from "./ThreadBodyEvictionPlanner.ts";
import * as ThreadBodyRestore from "./ThreadBodyRestoreService.ts";
import {
  isLosslessCanonicalPayload,
  LEDGER_STATES_WITH_STUBS,
  makeEvictedTurnItemStub,
} from "./ThreadBodyStub.ts";
import { serializeThreadExport } from "./ThreadExportFormat.ts";
import {
  readThreadExportFileIdentity,
  sameThreadExportFileIdentity,
  verifyThreadExport,
  type ThreadExportFileIdentity,
} from "./ThreadExportReader.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const LOW_DISK_BYTES = 1024 * 1024 * 1024;
const MAX_WAL_BYTES = 256 * 1024 * 1024;
const OUTAGE_PAUSE_MILLIS = 60 * 60 * 1000;
const MAX_SKIPPED_THREADS_PER_PASS = 50;
const LOG_VALUE_LIMIT = 256;

const boundedLogText = (value: unknown): string => {
  const text = typeof value === "string" ? value : String(value);
  return text.length <= LOG_VALUE_LIMIT ? text : `${text.slice(0, LOG_VALUE_LIMIT)}…`;
};

/** How much of wall time an eviction pass may spend working; the rest is rest. */
export const ThreadBodyEvictionDutyCycle = Context.Reference<number>(
  "t3/orchestration-v2/ThreadBodyEviction/DutyCycle",
  { defaultValue: () => 0.1 },
);

export const ThreadBodyEvictionPassIntervalMillis = Context.Reference<number>(
  "t3/orchestration-v2/ThreadBodyEviction/PassIntervalMillis",
  { defaultValue: () => 60_000 },
);

/** Test/ops narrow seam; production reads `BackgroundPolicy.shouldRunHostWork`. */
export const ThreadBodyEvictionShouldRunHostWork = Context.Reference<
  Effect.Effect<boolean> | undefined
>("t3/orchestration-v2/ThreadBodyEviction/ShouldRunHostWork", {
  defaultValue: () => undefined,
});

/** Test/ops observer of completed start-loop passes. */
export const ThreadBodyEvictionPassObserver = Context.Reference<
  ((result: HistoryEvictionPassResult) => Effect.Effect<void>) | undefined
>("t3/orchestration-v2/ThreadBodyEviction/PassObserver", {
  defaultValue: () => undefined,
});

export interface HistoryEvictionPassResult {
  readonly status:
    | "disabled"
    | "idle"
    | "skip_limit"
    | "cap_reached"
    | "paused"
    | "outage_paused"
    | "aborted"
    | "sql_error";
  readonly evictedThreads: number;
  readonly evictedItems: number;
  readonly skippedThreads: number;
  readonly restoredThreads: number;
  readonly restoreFailedThreads: number;
}

export interface HistoryEvictionRecoveryResult {
  readonly recoveredThreads: number;
  readonly restoredThreads: number;
  readonly failedThreads: number;
  readonly failed: boolean;
}

class HistoryEvictionReportError extends Schema.TaggedError<HistoryEvictionReportError>()(
  "HistoryEvictionReportError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the thread history to report on.";
  }
}

type VerifyOutcome =
  | {
      readonly _tag: "ok";
      readonly archive: ProjectionMaintenance.BodyArchive;
      readonly archiveFilePath: string;
      readonly archiveIdentity: ThreadExportFileIdentity;
      readonly items: ReadonlyArray<ProjectionMaintenance.BodySwap>;
    }
  | { readonly _tag: "skip"; readonly reason: string }
  | { readonly _tag: "pause"; readonly reason: string }
  | { readonly _tag: "abort"; readonly reason: "invalid_request" };

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export class ThreadBodyEviction extends Context.Service<
  ThreadBodyEviction,
  {
    /** What eviction would do now under the current settings. It changes nothing. */
    readonly report: (options: {
      readonly verify: boolean;
    }) => Effect.Effect<HistoryEvictionReport, HistoryEvictionReportError>;
    /** Whether any of the thread's large bodies may be only in its export now. */
    readonly isEvicted: (threadId: ThreadId) => Effect.Effect<boolean, SqlError.SqlError>;
    /** One bounded eviction pass. Only `mode: "on"` may write. */
    readonly runOnce: () => Effect.Effect<HistoryEvictionPassResult>;
    /**
     * Aborts leftover `evicting` / `aborted` / `restore_failed` ledger rows and restores their
     * stubbed rows. Only `mode: "on"` may write.
     */
    readonly recover: () => Effect.Effect<HistoryEvictionRecoveryResult>;
    /** Follows settings in the background until the scope closes. */
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/orchestration-v2/ThreadBodyEvictionService/ThreadBodyEviction") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const viewers = yield* ThreadViewers.ThreadViewers;
  const recall = yield* SessionRecall.SessionRecallService;
  const policy = yield* Effect.serviceOption(BackgroundPolicy.BackgroundPolicy);
  const bodies = yield* ThreadBodyRestore.ThreadBodyRestore;
  const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
  const sql = yield* SqlClient.SqlClient;
  const services = yield* Effect.context<
    Digest.Digest | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient
  >().pipe(
    // Keep the caller's scope: provide must not swap it for the layer's build scope.
    Effect.map((context) => Context.omit(Scope.Scope)(context)),
  );
  const outageUntil = yield* Ref.make<number | null>(null);

  const readEvictionSettings = settings.getSettings.pipe(
    Effect.map((current) => current.history.offload.eviction),
    Effect.catchCause(() => Effect.succeed(undefined as HistoryEvictionSettings | undefined)),
  );
  const writeAllowedFor = Effect.fn("ThreadBodyEviction.writeAllowedFor")(function* (
    threadId: ThreadId,
  ) {
    const current = yield* readEvictionSettings;
    if (current?.mode !== "on") return false;
    if (current.maxThreads === null) return true;
    const client = yield* SqlClient.SqlClient;
    const [row] = yield* client<{ readonly count: number }>`
      SELECT COUNT(*) AS count
      FROM orchestration_v2_body_archive
      WHERE thread_id <> ${threadId}
        AND state IN ${client.in(LEDGER_STATES_WITH_STUBS)}
    `;
    return (row?.count ?? 0) < current.maxThreads;
  });
  const eligibleNowFor = Effect.fn("ThreadBodyEviction.eligibleNowFor")(function* (
    threadId: ThreadId,
  ) {
    const current = yield* readEvictionSettings;
    if (current?.mode !== "on") return false;
    const now = yield* DateTime.now;
    return yield* isThreadEligibleForEviction({
      threadId,
      cutoffs: evictionCutoffs(now, current),
      isViewed: viewers.isViewed,
    });
  });

  const report = Effect.fn("ThreadBodyEviction.serverReport")(
    function* ({ verify }: { readonly verify: boolean }) {
      const { history } = yield* settings.getSettings;
      return yield* makeHistoryEvictionReport({
        settings: history.offload.eviction,
        stateDir: config.stateDir,
        isViewed: viewers.isViewed,
        askArchive: verify ? recall.verify : undefined,
      });
    },
    Effect.mapError((cause) => new HistoryEvictionReportError({ cause })),
    Effect.provide(services),
  );

  const isEvicted = Effect.fn("ThreadBodyEviction.isEvicted")(function* (threadId: ThreadId) {
    const rows = yield* sql`
      SELECT 1 FROM orchestration_v2_body_archive
      WHERE thread_id = ${threadId} AND state IN ${sql.in(LEDGER_STATES_WITH_STUBS)}
    `;
    return rows.length > 0;
  }, NodeSqliteClient.readOnly);

  const shouldRunHostWork = Effect.gen(function* () {
    const override = yield* ThreadBodyEvictionShouldRunHostWork;
    if (override !== undefined) return yield* override;
    return Option.isSome(policy) ? yield* policy.value.shouldRunHostWork : true;
  });

  const backpressure = Effect.fnUntraced(function* () {
    if (!(yield* shouldRunHostWork)) return "host" as const;
    const free = yield* FreeDiskBytes.pipe(
      Effect.flatMap((readFree) => readFree(config.stateDir)),
      Effect.catchCause(() => Effect.succeed(0)),
    );
    if (!Number.isFinite(free) || free < LOW_DISK_BYTES) return "disk" as const;
    const walBytes = yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return yield* fs.stat(`${config.dbPath}-wal`).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(0),
        ),
      );
    }).pipe(Effect.catchCause(() => Effect.succeed(MAX_WAL_BYTES + 1)));
    if (walBytes > MAX_WAL_BYTES) return "wal" as const;
    return undefined;
  });

  const verifyThread = Effect.fnUntraced(function* (
    threadId: ThreadId,
    eviction: HistoryEvictionSettings,
    nowIso: string,
  ): Effect.fn.Return<
    VerifyOutcome,
    SqlError.SqlError,
    Digest.Digest | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient
  > {
    const snapshot = yield* readThreadExportSnapshot(threadId, { includeRaw: true }).pipe(
      Effect.catchTags({
        ThreadExportSnapshotReadError: () =>
          Effect.logWarning("Could not read a thread for eviction.").pipe(
            Effect.annotateLogs({ threadId }),
            Effect.as(Option.none()),
          ),
        ThreadExportStoredJsonError: () =>
          Effect.logWarning("A thread cannot be evicted from unreadable stored JSON.").pipe(
            Effect.annotateLogs({ threadId }),
            Effect.as(Option.none()),
          ),
      }),
    );
    if (Option.isNone(snapshot)) return { _tag: "skip", reason: "export_stale" };
    const current = yield* serializeThreadExport(snapshot.value).pipe(
      Effect.catchTags({
        ThreadExportFormatError: ({ category, recordType }) =>
          Effect.logWarning("A thread cannot be serialized for eviction.").pipe(
            Effect.annotateLogs({ threadId, category, recordType }),
            Effect.as({ _tag: "Skipped" as const, reason: "exportable" as const }),
          ),
      }),
    );
    if (current._tag === "Skipped") return { _tag: "skip", reason: current.reason };
    const revision = current.exportRevision;

    const exported = yield* verifyThreadExport({
      stateDir: config.stateDir,
      threadId,
      exportRevision: revision,
    }).pipe(
      Effect.catchTags({
        ThreadExportReadError: ({ reason }) =>
          Effect.logInfo("A thread export is not ready for eviction.").pipe(
            Effect.annotateLogs({ threadId, reason }),
            Effect.as(undefined),
          ),
      }),
    );
    if (exported === undefined) return { _tag: "skip", reason: "not_archived" };
    const logicalPath = yield* archivePathOf(exported.filePath);
    if (Option.isNone(logicalPath)) return { _tag: "skip", reason: "archive_path_unsupported" };
    const host = eviction.archiveHost ?? (yield* HostProcess.Hostname).toLowerCase();
    const answer = yield* recall
      .verify({ host, logicalPath: logicalPath.value, sha256: exported.exportSha256 })
      .pipe(
        Effect.catchTags({
          SessionRecallError: (error) => Effect.succeed({ recallError: error.code } as const),
        }),
      );
    if ("recallError" in answer) {
      return answer.recallError === "invalid_request"
        ? { _tag: "abort", reason: "invalid_request" }
        : { _tag: "pause", reason: answer.recallError };
    }
    const verified =
      answer.verified === true &&
      answer.schema === "sess-verify.v1" &&
      answer.corpus === "central" &&
      (answer.location === "live" || answer.location === "versions");
    if (!verified) {
      if (answer.reason === "digest_or_file_missing") {
        return { _tag: "skip", reason: "not_archived" };
      }
      if (answer.reason === "invalid_request") {
        return { _tag: "abort", reason: "invalid_request" };
      }
      if (
        answer.reason === "nas_guard_failed" ||
        answer.reason === "archive_unavailable" ||
        answer.reason === null
      ) {
        return { _tag: "pause", reason: answer.reason ?? "archive_unavailable" };
      }
      return { _tag: "pause", reason: "archive_unavailable" };
    }

    const marker = {
      exportSha256: exported.exportSha256,
      exportRevision: revision,
      evictedAt: nowIso,
    };
    const items: Array<ProjectionMaintenance.BodySwap> = [];
    for (const item of snapshot.value.turnItems) {
      if (item.payloadJson === undefined) continue;
      // The lossless round-trip is checked for every candidate before any row is touched.
      if (!isLosslessCanonicalPayload(item.payload)) continue;
      const stub = makeEvictedTurnItemStub(item.payload, marker);
      if (Option.isNone(stub)) continue;
      items.push({
        itemId: item.turnItemId,
        payloadJson: item.payloadJson,
        stubJson: yield* encodeJson(stub.value).pipe(Effect.orDie),
      });
    }
    if (items.length === 0) return { _tag: "skip", reason: "nothing_to_evict" };
    return {
      _tag: "ok",
      archive: {
        exportFileName: current.fileName,
        exportSha256: exported.exportSha256,
        exportRevision: revision,
        archiveHost: host,
        archiveLogicalPath: logicalPath.value,
        verifiedAt: nowIso,
        verifiedLocation: answer.location,
        evictedAt: nowIso,
      },
      archiveFilePath: exported.filePath,
      archiveIdentity: exported.fileIdentity,
      items,
    };
  });

  const archiveUnchanged = (filePath: string, identity: ThreadExportFileIdentity) =>
    readThreadExportFileIdentity(filePath).pipe(
      Effect.provide(services),
      Effect.map(
        (current) =>
          Option.isSome(current) && sameThreadExportFileIdentity(current.value, identity),
      ),
    );

  const recover = Effect.fn("ThreadBodyEviction.recover")(function* () {
    const result: {
      -readonly [K in keyof HistoryEvictionRecoveryResult]: HistoryEvictionRecoveryResult[K];
    } = {
      recoveredThreads: 0,
      restoredThreads: 0,
      failedThreads: 0,
      failed: false,
    };
    const current = yield* readEvictionSettings;
    if (current?.mode !== "on") return result;
    const loop = Effect.gen(function* () {
      const rows = yield* sql<{ readonly thread_id: ThreadId; readonly state: string }>`
        SELECT thread_id, state FROM orchestration_v2_body_archive
        WHERE state IN ('evicting', 'aborted', 'restore_failed')
        ORDER BY thread_id
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const now = DateTime.formatIso(yield* DateTime.now);
        if (row.state === "evicting") {
          yield* sql`
            UPDATE orchestration_v2_body_archive
            SET state = 'aborted', updated_at = ${now}
            WHERE thread_id = ${row.thread_id} AND state = 'evicting'
          `;
        }
        result.recoveredThreads += 1;
        const restored = yield* bodies.restoreThread(row.thread_id).pipe(
          Effect.as(true),
          Effect.catchTags({
            ThreadBodyRestoreError: ({ category }) =>
              Effect.logWarning("Could not restore a thread left by an interrupted eviction.").pipe(
                Effect.annotateLogs({ threadId: row.thread_id, category }),
                Effect.as(false),
              ),
          }),
        );
        if (restored) result.restoredThreads += 1;
        else {
          result.failedThreads += 1;
          result.failed = true;
        }
        yield* Effect.yieldNow;
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not recover interrupted history evictions.").pipe(
          Effect.annotateLogs({ error: boundedLogText(cause) }),
          Effect.andThen(
            Effect.sync(() => {
              result.failed = true;
            }),
          ),
          Effect.asVoid,
        ),
      ),
    );
    yield* loop;
    return result;
  }, Effect.provide(services));

  const runOnce = Effect.fn("ThreadBodyEviction.pass")(function* () {
    const result: {
      -readonly [K in keyof HistoryEvictionPassResult]: HistoryEvictionPassResult[K];
    } = {
      status: "idle",
      evictedThreads: 0,
      evictedItems: 0,
      skippedThreads: 0,
      restoredThreads: 0,
      restoreFailedThreads: 0,
    };
    const current = yield* readEvictionSettings;
    if (current?.mode !== "on") {
      return { ...result, status: "disabled" as const };
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const pausedUntil = yield* Ref.get(outageUntil);
    if (pausedUntil !== null) {
      if (nowMs < pausedUntil) return { ...result, status: "outage_paused" as const };
      yield* Ref.set(outageUntil, null);
    }

    const attempted = new Set<ThreadId>();
    const pace = Effect.fnUntraced(function* (workStart: number) {
      const elapsed = (yield* Clock.currentTimeMillis) - workStart;
      const duty = yield* ThreadBodyEvictionDutyCycle;
      if (duty > 0 && duty < 1 && elapsed > 0) {
        const restMillis = Math.ceil(elapsed * (1 / duty - 1));
        if (restMillis > 0) yield* Effect.sleep(Duration.millis(restMillis));
      }
      yield* Effect.yieldNow;
    });

    const loop = Effect.gen(function* () {
      while (true) {
        const latest = yield* readEvictionSettings;
        if (latest?.mode !== "on") {
          result.status =
            result.evictedThreads > 0 || result.skippedThreads > 0 ? "idle" : "disabled";
          return;
        }
        if ((yield* backpressure()) !== undefined) {
          result.status = "paused";
          return;
        }
        const selection = yield* selectNextEvictionCandidate({
          settings: latest,
          isViewed: viewers.isViewed,
          exclude: attempted,
        });
        if (selection.capReached) {
          result.status = "cap_reached";
          return;
        }
        if (selection.candidate === null) {
          result.status = "idle";
          return;
        }
        const { threadId } = selection.candidate;
        attempted.add(threadId);
        const workStart = yield* Clock.currentTimeMillis;
        const generation = yield* bodies.restoreGeneration(threadId);
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const gate = yield* verifyThread(threadId, latest, nowIso);

        if (gate._tag === "skip") {
          yield* Effect.logInfo("Skipped a thread for eviction.").pipe(
            Effect.annotateLogs({ threadId, reason: gate.reason }),
          );
          result.skippedThreads += 1;
          yield* pace(workStart);
          if (result.skippedThreads >= MAX_SKIPPED_THREADS_PER_PASS) {
            result.status = "skip_limit";
            return;
          }
          continue;
        }
        if (gate._tag === "pause") {
          const nowMillis = yield* Clock.currentTimeMillis;
          yield* Ref.set(outageUntil, nowMillis + OUTAGE_PAUSE_MILLIS);
          yield* Effect.logWarning("Paused history eviction after an archive outage.").pipe(
            Effect.annotateLogs({ reason: gate.reason }),
          );
          result.status = "outage_paused";
          return;
        }
        if (gate._tag === "abort") {
          result.status = "aborted";
          yield* Effect.logError("History eviction aborted the pass after a refused request.").pipe(
            Effect.annotateLogs({ reason: gate.reason }),
          );
          return;
        }

        const outcome = yield* bodies.withThreadLock(
          threadId,
          Effect.gen(function* () {
            if (viewers.isViewed(threadId)) {
              return { _tag: "skipped" as const };
            }
            if ((yield* bodies.restoreGeneration(threadId)) !== generation) {
              return { _tag: "skipped" as const };
            }
            if ((yield* backpressure()) !== undefined) {
              return { _tag: "paused" as const };
            }
            if (!(yield* writeAllowedFor(threadId))) {
              return { _tag: "skipped" as const };
            }
            if (!(yield* eligibleNowFor(threadId))) {
              return { _tag: "skipped" as const };
            }
            if (!(yield* archiveUnchanged(gate.archiveFilePath, gate.archiveIdentity))) {
              return { _tag: "skipped" as const };
            }
            const installed = yield* maintenance.installBodyStubs({
              threadId,
              archive: gate.archive,
              items: gate.items,
              isEnabled: writeAllowedFor(threadId),
              verifyEligibility: eligibleNowFor(threadId),
              verifySource: archiveUnchanged(gate.archiveFilePath, gate.archiveIdentity),
            });
            if (installed.outcome === "evicted") {
              return { _tag: "evicted" as const, items: installed.installed };
            }
            if (installed.outcome === "aborted") {
              return { _tag: "mid_aborted" as const, items: installed.installed };
            }
            return { _tag: "skipped" as const };
          }),
        );

        if (outcome._tag === "skipped") {
          result.skippedThreads += 1;
          yield* pace(workStart);
          if (result.skippedThreads >= MAX_SKIPPED_THREADS_PER_PASS) {
            result.status = "skip_limit";
            return;
          }
          continue;
        }
        if (outcome._tag === "paused") {
          result.status = "paused";
          return;
        }
        if (outcome._tag === "mid_aborted") {
          result.skippedThreads += 1;
          const restored = yield* bodies.restoreThread(threadId).pipe(
            Effect.as(true),
            Effect.catchTags({
              ThreadBodyRestoreError: ({ category }) =>
                Effect.logWarning(
                  "Could not restore a thread whose eviction stopped mid-thread.",
                ).pipe(Effect.annotateLogs({ threadId, category }), Effect.as(false)),
            }),
          );
          if (restored) result.restoredThreads += 1;
          else {
            result.restoreFailedThreads += 1;
          }
          yield* pace(workStart);
          if (result.skippedThreads >= MAX_SKIPPED_THREADS_PER_PASS) {
            result.status = "skip_limit";
            return;
          }
          continue;
        }

        result.evictedThreads += 1;
        result.evictedItems += outcome.items;
        yield* pace(workStart);
      }
    });

    yield* loop.pipe(
      Effect.catchTags({
        SqlError: (error) =>
          Effect.logWarning("History eviction paused after a database error.").pipe(
            Effect.annotateLogs({ error: boundedLogText(error) }),
            Effect.andThen(
              Effect.sync(() => {
                result.status = "sql_error";
              }),
            ),
            Effect.asVoid,
          ),
        ProjectionMaintenanceError: (error) =>
          Effect.logWarning("History eviction paused after a projection maintenance error.").pipe(
            Effect.annotateLogs({ error: boundedLogText(error) }),
            Effect.andThen(
              Effect.sync(() => {
                result.status = "sql_error";
              }),
            ),
            Effect.asVoid,
          ),
      }),
      Effect.catchCause((cause) =>
        Effect.logWarning("History eviction pass stopped unexpectedly.").pipe(
          Effect.annotateLogs({ cause: boundedLogText(cause) }),
          Effect.andThen(
            Effect.sync(() => {
              result.status = "sql_error";
            }),
          ),
          Effect.asVoid,
        ),
      ),
    );
    return result;
  }, Effect.provide(services));

  const start = Effect.fn("ThreadBodyEviction.start")(function* () {
    const wake = yield* Queue.sliding<void>(1);
    const changes = yield* settings.subscribeChanges;
    yield* changes.pipe(
      Stream.runForEach(() =>
        Effect.sync(() => {
          Queue.offerUnsafe(wake, undefined);
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("History eviction stopped following settings.").pipe(
          Effect.annotateLogs({ cause: boundedLogText(cause) }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        let recovered = false;
        while (true) {
          const current = yield* readEvictionSettings;
          const enabled = current?.mode === "on";
          if (!enabled) {
            recovered = false;
          } else {
            if (!recovered) {
              const recovery = yield* recover();
              recovered = !recovery.failed;
            }
            if (recovered) {
              const pass = yield* runOnce();
              const observer = yield* ThreadBodyEvictionPassObserver;
              if (observer !== undefined) yield* observer(pass);
              if (pass.status === "sql_error" || pass.restoreFailedThreads > 0) {
                recovered = false;
              }
            }
          }
          if (enabled) {
            const interval = yield* ThreadBodyEvictionPassIntervalMillis;
            if (interval > 0) {
              yield* Queue.take(wake).pipe(Effect.timeoutOption(Duration.millis(interval)));
            } else {
              yield* Queue.take(wake);
            }
          } else {
            yield* Queue.take(wake);
          }
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("History eviction stopped.").pipe(
            Effect.annotateLogs({ cause: boundedLogText(cause) }),
          ),
        ),
      ),
    );
  }, Effect.provide(services));

  return ThreadBodyEviction.of({ report, isEvicted, runOnce, recover, start });
});

export const layer = Layer.effect(ThreadBodyEviction, make);
