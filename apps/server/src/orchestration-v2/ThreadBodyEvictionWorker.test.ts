import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { HistoryEvictionSettings } from "@t3tools/contracts/historyOffload";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as ServerConfig from "../config.ts";
import * as SessionRecall from "../mcp/SessionRecallService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadBodyEvictionService from "./ThreadBodyEvictionService.ts";
import * as ThreadBodyLock from "./ThreadBodyLock.ts";
import * as ThreadBodyRestore from "./ThreadBodyRestoreService.ts";
import { LEDGER_STATES_WITH_STUBS, makeEvictedTurnItemStub } from "./ThreadBodyStub.ts";
import { serializeThreadExport, THREAD_EXPORT_DIRECTORY } from "./ThreadExportFormat.ts";
import { verifyThreadExport } from "./ThreadExportReader.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";
import { writeThreadExport } from "./ThreadExportWriter.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import {
  makeDynamicToolItem,
  makePersistenceLayers,
  makeThread,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-06-30T12:00:00.000Z");
const LONG_AGO = DateTime.subtract(NOW, { days: 60 });
const PLENTY = Number.MAX_SAFE_INTEGER;
const WAL_LIMIT = 256 * 1024 * 1024;

const DEFAULTS: HistoryEvictionSettings = {
  mode: "on",
  childAfterDays: 7,
  topLevelAfterDays: 30,
  quietHours: 24,
  maxThreads: 50,
  archiveHost: "box",
};

const recallScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
fs.appendFileSync(path.join(__dirname, "sess-recall-calls.jsonl"), JSON.stringify(request) + "\\n");
const controlPath = path.join(__dirname, "sess-recall-control.json");
const control = fs.existsSync(controlPath)
  ? JSON.parse(fs.readFileSync(controlPath, "utf8"))
  : { mode: "verified" };
const out = (value, code) => {
  process.stdout.write(JSON.stringify(value));
  process.exit(code);
};
if (control.mode === "answer") {
  out({ schema: "sess-verify.v1", corpus: "central", verified: false, location: null,
    firstVerifiedAt: null, indexedDigestMatch: false, reason: control.reason }, 1);
}
if (control.mode === "error") {
  out({ error: { code: control.code, message: "test breaker" } }, 2);
}
if (control.mode === "match") {
  if (request.sha256 === control.sha256) {
    out({ schema: "sess-verify.v1", corpus: "central", verified: true, location: "live",
      firstVerifiedAt: "2026-06-01T00:00:00.000Z", indexedDigestMatch: true, reason: null }, 0);
  }
  out({ schema: "sess-verify.v1", corpus: "central", verified: false, location: null,
    firstVerifiedAt: null, indexedDigestMatch: false, reason: "digest_or_file_missing" }, 1);
}
out({ schema: "sess-verify.v1", corpus: "central", verified: true, location: control.location || "live",
  firstVerifiedAt: "2026-06-01T00:00:00.000Z", indexedDigestMatch: true, reason: null }, 0);
`;

interface WorkerInput {
  readonly baseDir: string;
  readonly scriptPath: string;
  readonly settings: Partial<HistoryEvictionSettings>;
  readonly pausedHost?: boolean | undefined;
  readonly freeDiskBytes?: ((directory: string) => Effect.Effect<number>) | undefined;
  readonly observer?:
    | ((result: ThreadBodyEvictionService.HistoryEvictionPassResult) => Effect.Effect<void>)
    | undefined;
  readonly passIntervalMillis?: number | undefined;
  readonly dutyCycle?: number | undefined;
  readonly fileDatabase?: boolean | undefined;
}

const makeWorkerLayer = (input: WorkerInput) => {
  const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const persistence = makePersistenceLayers(
    input.fileDatabase === true
      ? SqlitePersistence.layerFromPath(`${input.baseDir}/userdata/statev2.sqlite`).pipe(
          Layer.orDie,
          Layer.provide(platform),
        )
      : undefined,
  );
  const settingsLayer = ServerSettings.layerTest({
    history: {
      offload: {
        enabled: true,
        eviction: { ...DEFAULTS, ...input.settings },
      },
    },
  });
  const base = Layer.mergeAll(
    persistence.layerAll,
    ProcessRunner.layer,
    ServerConfig.layerTest("/fixture/cwd", input.baseDir),
    settingsLayer,
    ThreadViewers.layer,
    ThreadBodyLock.layer,
    Layer.succeed(FreeDiskBytes, input.freeDiskBytes ?? (() => Effect.succeed(PLENTY))),
    Layer.succeed(HostProcess.HomeDirectory, input.baseDir),
    Layer.succeed(HostProcess.Hostname, "box"),
    Layer.succeed(
      ThreadBodyEvictionService.ThreadBodyEvictionShouldRunHostWork,
      Effect.succeed(input.pausedHost !== true),
    ),
    Layer.succeed(ThreadBodyEvictionService.ThreadBodyEvictionDutyCycle, input.dutyCycle ?? 1),
    Layer.succeed(
      ThreadBodyEvictionService.ThreadBodyEvictionPassIntervalMillis,
      input.passIntervalMillis ?? 0,
    ),
    Layer.succeed(ThreadBodyEvictionService.ThreadBodyEvictionPassObserver, input.observer),
  ).pipe(Layer.provideMerge(platform));
  const recall = SessionRecall.layerWith({ binaryPath: input.scriptPath }).pipe(
    Layer.provide(base),
  );
  const deps = Layer.mergeAll(base, recall);
  const restore = ThreadBodyRestore.layer.pipe(Layer.provide(deps));
  const eviction = ThreadBodyEvictionService.layer.pipe(
    Layer.provideMerge(restore),
    Layer.provide(deps),
  );
  return Layer.mergeAll(base, deps, restore, eviction);
};

const readRecallCalls = (baseDir: string, path: Path.Path, fs: FileSystem.FileSystem) =>
  fs.readFileString(path.join(baseDir, "sess-recall-calls.jsonl")).pipe(
    Effect.option,
    Effect.map((file) =>
      Option.isNone(file)
        ? 0
        : file.value.split("\n").filter((line) => line.trim().length > 0).length,
    ),
  );

interface WorkerContext {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly sql: SqlClient.SqlClient;
  readonly eviction: ThreadBodyEvictionService.ThreadBodyEviction["Service"];
  readonly restore: ThreadBodyRestore.ThreadBodyRestore["Service"];
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly viewers: ThreadViewers.ThreadViewers["Service"];
  readonly setRecallControl: (
    control:
      | { readonly mode: "verified"; readonly location?: "live" | "versions" }
      | { readonly mode: "answer"; readonly reason: string }
      | { readonly mode: "error"; readonly code: string }
      | { readonly mode: "match"; readonly sha256: string },
  ) => Effect.Effect<void>;
  readonly recallCalls: Effect.Effect<number>;
}

const withWorker = <A, E, R>(
  input: Omit<WorkerInput, "baseDir" | "scriptPath">,
  body: (context: WorkerContext) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-eviction-worker-" }),
      );
      const scriptPath = path.join(baseDir, "sess-recall");
      const controlPath = path.join(baseDir, "sess-recall-control.json");
      yield* fs.writeFileString(scriptPath, recallScript);
      yield* fs.chmod(scriptPath, 0o755);
      yield* fs.writeFileString(controlPath, JSON.stringify({ mode: "verified" }));
      const layer = makeWorkerLayer({ ...input, baseDir, scriptPath });
      return yield* Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
        const config = yield* ServerConfig.ServerConfig;
        const sql = yield* SqlClient.SqlClient;
        const eviction = yield* ThreadBodyEvictionService.ThreadBodyEviction;
        const restore = yield* ThreadBodyRestore.ThreadBodyRestore;
        const settings = yield* ServerSettings.ServerSettingsService;
        const viewers = yield* ThreadViewers.ThreadViewers;
        return yield* body({
          baseDir,
          stateDir: config.stateDir,
          dbPath: config.dbPath,
          fs,
          path,
          sql,
          eviction,
          restore,
          settings,
          viewers,
          setRecallControl: (control) =>
            fs.writeFileString(controlPath, JSON.stringify(control)).pipe(Effect.orDie),
          recallCalls: readRecallCalls(baseDir, path, fs),
        });
      }).pipe(Effect.provide(layer));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const seedThread = (input: {
  readonly threadId: ThreadId;
  readonly itemCount?: number;
  readonly overrides?: Partial<OrchestrationV2AppThread> | undefined;
}) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const thread = makeThread(input.threadId, LONG_AGO, {
      settledOverride: "settled",
      settledAt: LONG_AGO,
      ...input.overrides,
    });
    const items = Array.from({ length: input.itemCount ?? 1 }, (_, index) =>
      makeDynamicToolItem(
        input.threadId,
        TurnItemId.make(`item:${input.threadId}:${index}`),
        LONG_AGO,
        {
          ordinal: index + 1,
          output: { index, body: "x".repeat(4_000) },
        },
      ),
    );
    yield* sink.write({
      events: [
        threadCreatedEvent(`event:${input.threadId}:created`, thread),
        ...items.map((item, index) =>
          turnItemUpdatedEvent(`event:${input.threadId}:item:${index}`, item),
        ),
      ],
    });
    return { thread, items };
  });

const writeExport = (threadId: ThreadId, stateDir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const snapshot = Option.getOrThrow(yield* readThreadExportSnapshot(threadId));
    const serialized = yield* serializeThreadExport(snapshot);
    assert(serialized._tag === "Serialized");
    if (serialized._tag !== "Serialized") return yield* Effect.die("skipped export");
    const written = yield* writeThreadExport({
      transcriptsDir: path.join(stateDir, THREAD_EXPORT_DIRECTORY),
      fileName: serialized.fileName,
      bytes: serialized.bytes,
    });
    return {
      exportRevision: serialized.exportRevision,
      exportSha256: written.exportSha256,
      fileName: serialized.fileName,
      bytes: serialized.bytes,
    };
  });

const storedRows = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly turn_item_id: string;
      readonly payload_json: string;
      readonly updated_at: string;
    }>`
      SELECT turn_item_id, payload_json, updated_at
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
      ORDER BY turn_item_id
    `;
  });

const ledgerRows = (threadId?: ThreadId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return threadId === undefined
      ? yield* sql<{
          readonly thread_id: string;
          readonly state: string;
          readonly evicted_items: number;
          readonly export_sha256: string;
        }>`SELECT thread_id, state, evicted_items, export_sha256 FROM orchestration_v2_body_archive ORDER BY thread_id`
      : yield* sql<{
          readonly thread_id: string;
          readonly state: string;
          readonly evicted_items: number;
          readonly export_sha256: string;
        }>`SELECT thread_id, state, evicted_items, export_sha256 FROM orchestration_v2_body_archive WHERE thread_id = ${threadId}`;
  });

const writeCount = (statements: ReadonlyArray<string>) =>
  statements.filter((query) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/iu.test(query)).length;

it.effect.each(["off", "dry_run"] as const)("mode %s reads nothing and writes nothing", (mode) =>
  withWorker({ settings: { mode } }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:${mode}`);
      yield* seedThread({ threadId, itemCount: 3 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const queries: Array<string> = [];
      const observe: Statement.Transformer = (statement) => {
        queries.push(statement.compile()[0]);
        return Effect.succeed(statement);
      };
      const result = yield* context.eviction
        .runOnce()
        .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
      assert.equal(result.status, "disabled");
      assert.equal(writeCount(queries), 0);
      assert.equal(yield* context.recallCalls, 0);
      assert.deepEqual(yield* ledgerRows(), []);
      assert.deepEqual(yield* storedRows(threadId), before);
    }),
  ),
);

it.effect("evicts a thread in chunks, reads a body back, and restores exact payloads", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:happy");
      yield* seedThread({ threadId, itemCount: 55 });
      const exported = yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const beforePayloads = before.map((row) => JSON.parse(row.payload_json) as unknown);

      const result = yield* context.eviction.runOnce();
      assert.equal(result.status, "idle");
      assert.equal(result.evictedThreads, 1);
      assert.equal(result.evictedItems, 55);
      assert.deepEqual(yield* ledgerRows(threadId), [
        {
          thread_id: threadId,
          state: "evicted",
          evicted_items: 55,
          export_sha256: exported.exportSha256,
        },
      ]);
      const after = yield* storedRows(threadId);
      assert.equal(after.length, 55);
      assert.isTrue(
        after.every((row) => {
          const payload = JSON.parse(row.payload_json) as { readonly evicted?: unknown };
          return payload.evicted !== undefined;
        }),
      );
      assert.deepEqual(
        after.map((row) => row.updated_at),
        before.map((row) => row.updated_at),
      );
      assert.isTrue(yield* context.eviction.isEvicted(threadId));

      const firstId = TurnItemId.make(`item:${threadId}:0`);
      const restoredRead = yield* context.restore.readArchivedItem({
        threadId,
        itemId: firstId,
      });
      assert.equal(restoredRead?.type, "dynamic_tool");
      if (restoredRead?.type !== "dynamic_tool") return yield* Effect.die("not a tool item");
      assert.deepEqual(restoredRead.output, { index: 0, body: "x".repeat(4_000) });
      assert.isUndefined(restoredRead.evicted);

      const stillExported = yield* verifyThreadExport({
        stateDir: context.stateDir,
        threadId,
        exportRevision: exported.exportRevision,
      });
      assert.equal(stillExported.exportSha256, exported.exportSha256);

      yield* context.restore.ensureRestored(threadId);
      assert.deepEqual(yield* ledgerRows(threadId), [
        {
          thread_id: threadId,
          state: "restored",
          evicted_items: 55,
          export_sha256: exported.exportSha256,
        },
      ]);
      const restored = yield* storedRows(threadId);
      assert.deepEqual(
        restored.map((row) => JSON.parse(row.payload_json) as unknown),
        beforePayloads,
      );
      assert.deepEqual(
        restored.map((row) => row.updated_at),
        before.map((row) => row.updated_at),
      );
      const snapshot = Option.getOrThrow(yield* readThreadExportSnapshot(threadId));
      const serialized = yield* serializeThreadExport(snapshot);
      assert(serialized._tag === "Serialized");
      if (serialized._tag === "Serialized") {
        assert.equal(serialized.exportRevision, exported.exportRevision);
      }
      assert.isFalse(yield* context.eviction.isEvicted(threadId));
    }),
  ),
);

it.effect("skips a viewed thread while it is open and evicts it after viewing ends", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:viewed");
      yield* seedThread({ threadId, itemCount: 2 });
      yield* writeExport(threadId, context.stateDir);
      const whileViewed = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* context.viewers.view(threadId);
          return yield* context.eviction.runOnce();
        }),
      );
      assert.equal(whileViewed.evictedThreads, 0);
      assert.deepEqual(yield* ledgerRows(), []);
      const after = yield* context.eviction.runOnce();
      assert.equal(after.evictedThreads, 1);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "evicted");
    }),
  ),
);

it.effect("recovers an interrupted eviction and restores its partial stubs", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:crash");
      yield* seedThread({ threadId, itemCount: 60 });
      const exported = yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const snapshot = Option.getOrThrow(
        yield* readThreadExportSnapshot(threadId, { includeRaw: true }),
      );
      assert(snapshot.turnItems.every((item) => item.payloadJson !== undefined));
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const marker = {
        exportSha256: exported.exportSha256,
        exportRevision: exported.exportRevision,
        evictedAt: DateTime.formatIso(NOW),
      };
      const swaps = snapshot.turnItems.slice(0, 50).flatMap((item) => {
        const stub = makeEvictedTurnItemStub(item.payload, marker);
        return Option.isSome(stub) && item.payloadJson !== undefined
          ? [
              {
                itemId: item.turnItemId,
                payloadJson: item.payloadJson,
                stubJson: JSON.stringify(stub.value),
              },
            ]
          : [];
      });
      assert.equal(swaps.length, 50);
      // An interruption after the first chunk leaves the ledger evicting with stubs in place.
      yield* maintenance
        .installBodyStubs({
          threadId,
          archive: {
            exportFileName: exported.fileName,
            exportSha256: exported.exportSha256,
            exportRevision: exported.exportRevision,
            archiveHost: "box",
            archiveLogicalPath: `home/userdata/${THREAD_EXPORT_DIRECTORY}/${exported.fileName}`,
            verifiedAt: DateTime.formatIso(NOW),
            verifiedLocation: "live",
            evictedAt: DateTime.formatIso(NOW),
          },
          items: swaps,
          onChunk: () => Effect.die("simulated crash"),
        })
        .pipe(Effect.exit);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "evicting");
      assert.equal(
        (yield* storedRows(threadId)).filter((row) => row.payload_json.includes('"evicted"'))
          .length,
        50,
      );

      const recovered = yield* context.eviction.recover();
      assert.equal(recovered.recoveredThreads, 1);
      assert.equal(recovered.restoredThreads, 1);
      assert.equal(recovered.failedThreads, 0);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
      assert.deepEqual(
        after.map((row) => row.updated_at),
        before.map((row) => row.updated_at),
      );
    }),
  ),
);

it.effect("skips digest_or_file_missing for one thread and retries it next pass", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const blocked = ThreadId.make("thread:not-archived");
      const ready = ThreadId.make("thread:archived");
      yield* seedThread({ threadId: blocked, itemCount: 1 });
      yield* writeExport(blocked, context.stateDir);
      yield* seedThread({ threadId: ready, itemCount: 1 });
      const readyExport = yield* writeExport(ready, context.stateDir);
      yield* context.setRecallControl({ mode: "match", sha256: readyExport.exportSha256 });

      const first = yield* context.eviction.runOnce();
      assert.equal(first.skippedThreads, 1);
      assert.equal(first.evictedThreads, 1);
      assert.equal((yield* ledgerRows(blocked)).length, 0);
      assert.equal((yield* ledgerRows(ready))[0]?.state, "evicted");

      const blockedExport = yield* writeExport(blocked, context.stateDir);
      yield* context.setRecallControl({ mode: "match", sha256: blockedExport.exportSha256 });
      const second = yield* context.eviction.runOnce();
      assert.equal(second.evictedThreads, 1);
      assert.equal((yield* ledgerRows(blocked))[0]?.state, "evicted");
    }),
  ),
);

it.effect.each([
  { name: "nas_guard_failed", control: { mode: "answer", reason: "nas_guard_failed" } as const },
  {
    name: "archive_unavailable",
    control: { mode: "answer", reason: "archive_unavailable" } as const,
  },
  { name: "timeout", control: { mode: "error", code: "timeout" } as const },
  { name: "backend_unavailable", control: { mode: "error", code: "backend_unavailable" } as const },
])("pauses the pass for one hour after $name", ({ name, control }) =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make(`thread:outage:${name}`);
      yield* seedThread({ threadId, itemCount: 1 });
      yield* writeExport(threadId, context.stateDir);
      yield* context.setRecallControl(control);

      const first = yield* context.eviction.runOnce();
      assert.equal(first.status, "outage_paused");
      assert.equal(first.evictedThreads, 0);
      assert.equal(yield* context.recallCalls, 1);
      assert.deepEqual(yield* ledgerRows(), []);

      const immediate = yield* context.eviction.runOnce();
      assert.equal(immediate.status, "outage_paused");
      assert.equal(yield* context.recallCalls, 1);

      yield* TestClock.adjust("1 hour");
      yield* context.setRecallControl({ mode: "verified" });
      const after = yield* context.eviction.runOnce();
      assert.equal(after.evictedThreads, 1);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "evicted");
    }),
  ),
);

it.effect("aborts the whole pass on invalid_request", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const first = ThreadId.make("thread:invalid:first");
      const second = ThreadId.make("thread:invalid:second");
      yield* seedThread({ threadId: first, itemCount: 1 });
      yield* writeExport(first, context.stateDir);
      yield* seedThread({ threadId: second, itemCount: 1 });
      yield* writeExport(second, context.stateDir);
      yield* context.setRecallControl({ mode: "answer", reason: "invalid_request" });

      const result = yield* context.eviction.runOnce();
      assert.equal(result.status, "aborted");
      assert.equal(result.evictedThreads, 0);
      assert.equal(yield* context.recallCalls, 1);
      assert.deepEqual(yield* ledgerRows(), []);
    }),
  ),
);

it.effect("enforces the maxThreads canary cap and counts every stub-holding state", () =>
  withWorker({ settings: { maxThreads: 2 } }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:cap");
      yield* seedThread({ threadId, itemCount: 1 });
      yield* writeExport(threadId, context.stateDir);
      const sql = context.sql;
      yield* sql`
        INSERT INTO orchestration_v2_body_archive (
          thread_id, export_file_name, export_sha256, export_revision, archive_host,
          archive_logical_path, verified_at, verified_location, state, updated_at
        ) VALUES
          ('thread:cap-one', 'f', 's', 'r', 'h', 'home/f', 't', 'live', ${LEDGER_STATES_WITH_STUBS[0]}, 't'),
          ('thread:cap-two', 'f', 's', 'r', 'h', 'home/f', 't', 'live', ${LEDGER_STATES_WITH_STUBS[1]}, 't')
      `;
      const result = yield* context.eviction.runOnce();
      assert.equal(result.status, "cap_reached");
      assert.equal(result.evictedThreads, 0);
      assert.equal((yield* ledgerRows(threadId)).length, 0);
    }),
  ),
);

it.effect.each(["host", "disk", "disk_infinity", "wal", "disk_error", "wal_error"] as const)(
  "pauses for backpressure (%s)",
  (condition) =>
    withWorker(
      {
        settings: {},
        pausedHost: condition === "host",
        freeDiskBytes:
          condition === "disk"
            ? () => Effect.succeed(1024)
            : condition === "disk_infinity"
              ? () => Effect.succeed(Number.POSITIVE_INFINITY)
              : condition === "disk_error"
                ? () => Effect.die("disk stat failed")
                : () => Effect.succeed(PLENTY),
      },
      (context) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:backpressure:${condition}`);
          yield* seedThread({ threadId, itemCount: 1 });
          yield* writeExport(threadId, context.stateDir);
          if (condition === "wal") {
            const walPath = `${context.dbPath}-wal`;
            yield* context.fs.writeFileString(walPath, "");
            yield* context.fs.truncate(walPath, WAL_LIMIT + 1);
          }
          if (condition === "wal_error") {
            const walPath = `${context.dbPath}-wal`;
            yield* context.fs.symlink(walPath, walPath);
          }
          const before = yield* storedRows(threadId);
          const result = yield* context.eviction.runOnce();
          assert.equal(result.status, "paused");
          assert.equal(result.evictedThreads, 0);
          assert.deepEqual(yield* ledgerRows(), []);
          assert.deepEqual(yield* storedRows(threadId), before);
        }),
    ),
);

it.effect("pauses the pass after a SqlError", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:sql-error");
      yield* seedThread({ threadId, itemCount: 1 });
      yield* writeExport(threadId, context.stateDir);
      yield* context.sql`DROP TABLE orchestration_v2_projection_turn_items`;
      const result = yield* context.eviction.runOnce();
      assert.equal(result.status, "sql_error");
      assert.equal(result.evictedThreads, 0);
      assert.deepEqual(yield* ledgerRows(), []);
    }),
  ),
);

it.effect("aborts a mid-thread eviction on unsettle and restores the stubs it wrote", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:mid-unsettle");
      yield* seedThread({ threadId, itemCount: 60 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      let classifyCalls = 0;
      const unsettle: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (!query.includes("thread_scope")) return Effect.succeed(statement);
        classifyCalls += 1;
        if (classifyCalls !== 3) return Effect.succeed(statement);
        return context.sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.settledOverride', 'active')
          WHERE thread_id = ${threadId}
        `.pipe(Effect.orDie, Effect.as(statement));
      };
      const result = yield* context.eviction
        .runOnce()
        .pipe(Effect.provideService(Statement.CurrentTransformer, unsettle));
      assert.equal(result.evictedThreads, 0);
      assert.equal(result.skippedThreads, 1);
      assert.equal(result.restoredThreads, 1);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
      assert.deepEqual(
        after.map((row) => row.updated_at),
        before.map((row) => row.updated_at),
      );
    }),
  ),
);

it.effect("ensureRestored while verification runs prevents chunk 0 from evicting", () =>
  withWorker({ settings: {}, fileDatabase: true }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:ensure-before-chunk");
      yield* seedThread({ threadId, itemCount: 1 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let intercepted = false;
      const transformer: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (
          !intercepted &&
          query.includes("SELECT thread_id, project_id, title") &&
          query.includes("FROM orchestration_v2_projection_threads")
        ) {
          intercepted = true;
          return Deferred.succeed(paused, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const passFiber = yield* Effect.forkChild(
        context.eviction
          .runOnce()
          .pipe(Effect.provideService(Statement.CurrentTransformer, transformer)),
      );
      yield* Deferred.await(paused);
      // The worker is verifying outside the per-thread lock, so this returns promptly.
      yield* context.restore.ensureRestored(threadId);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(passFiber);
      assert.equal(result.evictedThreads, 0);
      assert.equal(result.skippedThreads, 1);
      assert.deepEqual(yield* ledgerRows(), []);
      assert.deepEqual(yield* storedRows(threadId), before);
    }),
  ),
);

it.effect("mode-off mid-thread aborts the install and restores written stubs", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:mid-mode-off");
      yield* seedThread({ threadId, itemCount: 60 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      let intercepted = false;
      let guardCalls = 0;
      const transformer: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (!query.includes("thread_scope")) return Effect.succeed(statement);
        guardCalls += 1;
        if (!intercepted && guardCalls === 2) {
          intercepted = true;
          return context.settings
            .updateSettings({
              history: { offload: { eviction: { mode: "off" } } },
            })
            .pipe(Effect.orDie, Effect.as(statement));
        }
        return Effect.succeed(statement);
      };
      const result = yield* context.eviction
        .runOnce()
        .pipe(Effect.provideService(Statement.CurrentTransformer, transformer));
      assert.equal(result.evictedThreads, 0);
      assert.equal(result.skippedThreads, 1);
      assert.equal(result.restoredThreads, 1);
      assert.equal(result.restoreFailedThreads, 0);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
    }),
  ),
);

it.effect("tightening maxThreads to zero mid-thread aborts and restores written stubs", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:mid-max-threads");
      yield* seedThread({ threadId, itemCount: 60 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      let guardCalls = 0;
      const transformer: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (!query.includes("thread_scope")) return Effect.succeed(statement);
        guardCalls += 1;
        if (guardCalls !== 2) return Effect.succeed(statement);
        return context.settings
          .updateSettings({
            history: { offload: { eviction: { maxThreads: 0 } } },
          })
          .pipe(Effect.orDie, Effect.as(statement));
      };
      const result = yield* context.eviction
        .runOnce()
        .pipe(Effect.provideService(Statement.CurrentTransformer, transformer));
      assert.equal(result.evictedThreads, 0);
      assert.equal(result.restoredThreads, 1);
      assert.equal(result.restoreFailedThreads, 0);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
    }),
  ),
);

it.effect("tightening an age cutoff during verification skips the thread without writes", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:verify-cutoff");
      yield* seedThread({ threadId, itemCount: 1 });
      yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      let intercepted = false;
      const transformer: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        if (
          !intercepted &&
          query.includes("SELECT thread_id, project_id, title") &&
          query.includes("FROM orchestration_v2_projection_threads")
        ) {
          intercepted = true;
          return context.settings
            .updateSettings({
              history: { offload: { eviction: { topLevelAfterDays: 365 } } },
            })
            .pipe(Effect.orDie, Effect.as(statement));
        }
        return Effect.succeed(statement);
      };
      const result = yield* context.eviction
        .runOnce()
        .pipe(Effect.provideService(Statement.CurrentTransformer, transformer));
      assert.equal(result.evictedThreads, 0);
      assert.equal(result.skippedThreads, 1);
      assert.deepEqual(yield* ledgerRows(), []);
      assert.deepEqual(yield* storedRows(threadId), before);
    }),
  ),
);

it.effect("bounds skipped candidates per pass", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      for (let index = 0; index < 51; index += 1) {
        yield* seedThread({ threadId: ThreadId.make(`thread:skip-limit:${index}`), itemCount: 1 });
      }
      const result = yield* context.eviction.runOnce();
      assert.equal(result.status, "skip_limit");
      assert.equal(result.skippedThreads, 50);
      assert.equal(result.evictedThreads, 0);
      assert.deepEqual(yield* ledgerRows(), []);
    }),
  ),
);

it.effect("retries a restore_failed ledger row after the export is repaired", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restore-failed-retry");
      yield* seedThread({ threadId, itemCount: 60 });
      const exported = yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const snapshot = Option.getOrThrow(
        yield* readThreadExportSnapshot(threadId, { includeRaw: true }),
      );
      const marker = {
        exportSha256: exported.exportSha256,
        exportRevision: exported.exportRevision,
        evictedAt: DateTime.formatIso(NOW),
      };
      const swaps = snapshot.turnItems.slice(0, 50).flatMap((item) => {
        const stub = makeEvictedTurnItemStub(item.payload, marker);
        return Option.isSome(stub) && item.payloadJson !== undefined
          ? [
              {
                itemId: item.turnItemId,
                payloadJson: item.payloadJson,
                stubJson: JSON.stringify(stub.value),
              },
            ]
          : [];
      });
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* maintenance
        .installBodyStubs({
          threadId,
          archive: {
            exportFileName: exported.fileName,
            exportSha256: exported.exportSha256,
            exportRevision: exported.exportRevision,
            archiveHost: "box",
            archiveLogicalPath: `home/userdata/${THREAD_EXPORT_DIRECTORY}/${exported.fileName}`,
            verifiedAt: DateTime.formatIso(NOW),
            verifiedLocation: "live",
            evictedAt: DateTime.formatIso(NOW),
          },
          items: swaps,
          onChunk: () => Effect.die("simulated crash"),
        })
        .pipe(Effect.exit);
      const exportPath = context.path.join(
        context.stateDir,
        THREAD_EXPORT_DIRECTORY,
        exported.fileName,
      );
      yield* context.fs.writeFileString(exportPath, "damaged");
      const failed = yield* context.eviction.recover();
      assert.isTrue(failed.failed);
      assert.equal(failed.failedThreads, 1);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restore_failed");

      yield* writeThreadExport({
        transcriptsDir: context.path.dirname(exportPath),
        fileName: exported.fileName,
        bytes: exported.bytes,
      });
      const recovered = yield* context.eviction.recover();
      assert.isFalse(recovered.failed);
      assert.equal(recovered.restoredThreads, 1);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
    }),
  ),
);

it.effect("start retries recovery after a failed restore", () =>
  Effect.gen(function* () {
    const passes = yield* Queue.unbounded<ThreadBodyEvictionService.HistoryEvictionPassResult>();
    yield* withWorker(
      {
        settings: { mode: "on" },
        passIntervalMillis: 3_600_000,
        observer: (result) => Queue.offer(passes, result).pipe(Effect.asVoid),
      },
      (context) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make("thread:start-retry-recovery");
          yield* seedThread({ threadId, itemCount: 60 });
          const exported = yield* writeExport(threadId, context.stateDir);
          const before = yield* storedRows(threadId);
          const snapshot = Option.getOrThrow(
            yield* readThreadExportSnapshot(threadId, { includeRaw: true }),
          );
          const marker = {
            exportSha256: exported.exportSha256,
            exportRevision: exported.exportRevision,
            evictedAt: DateTime.formatIso(NOW),
          };
          const swaps = snapshot.turnItems.slice(0, 50).flatMap((item) => {
            const stub = makeEvictedTurnItemStub(item.payload, marker);
            return Option.isSome(stub) && item.payloadJson !== undefined
              ? [
                  {
                    itemId: item.turnItemId,
                    payloadJson: item.payloadJson,
                    stubJson: JSON.stringify(stub.value),
                  },
                ]
              : [];
          });
          const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
          yield* maintenance
            .installBodyStubs({
              threadId,
              archive: {
                exportFileName: exported.fileName,
                exportSha256: exported.exportSha256,
                exportRevision: exported.exportRevision,
                archiveHost: "box",
                archiveLogicalPath: `home/userdata/${THREAD_EXPORT_DIRECTORY}/${exported.fileName}`,
                verifiedAt: DateTime.formatIso(NOW),
                verifiedLocation: "live",
                evictedAt: DateTime.formatIso(NOW),
              },
              items: swaps,
              onChunk: () => Effect.die("simulated crash"),
            })
            .pipe(Effect.exit);
          const exportPath = context.path.join(
            context.stateDir,
            THREAD_EXPORT_DIRECTORY,
            exported.fileName,
          );
          yield* context.fs.writeFileString(exportPath, "damaged");
          const failedRecorded = yield* Deferred.make<void>();
          let signaled = false;
          const transformer: Statement.Transformer = (statement) => {
            const [query] = statement.compile();
            if (
              !signaled &&
              query.includes("UPDATE orchestration_v2_body_archive") &&
              query.includes("'restore_failed'")
            ) {
              signaled = true;
              return Deferred.succeed(failedRecorded, undefined).pipe(Effect.as(statement));
            }
            return Effect.succeed(statement);
          };
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* context.eviction.start();
              yield* Deferred.await(failedRecorded);
              yield* Effect.forEach(Array.from({ length: 16 }), () => Effect.yieldNow, {
                discard: true,
              });
              assert.equal(yield* Queue.size(passes), 0);
              yield* context.sql`
                UPDATE orchestration_v2_projection_threads
                SET payload_json = json_set(payload_json, '$.settledOverride', 'active')
                WHERE thread_id = ${threadId}
              `;
              yield* writeThreadExport({
                transcriptsDir: context.path.dirname(exportPath),
                fileName: exported.fileName,
                bytes: exported.bytes,
              });
              yield* context.settings.updateSettings({
                history: { offload: { eviction: { mode: "off" } } },
              });
              yield* context.settings.updateSettings({
                history: { offload: { eviction: { mode: "on" } } },
              });
              const pass = yield* Queue.take(passes);
              assert.equal(pass.evictedThreads, 0);
            }).pipe(Effect.provideService(Statement.CurrentTransformer, transformer)),
          );
          assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
          const after = yield* storedRows(threadId);
          assert.deepEqual(
            after.map((row) => JSON.parse(row.payload_json) as unknown),
            before.map((row) => JSON.parse(row.payload_json) as unknown),
          );
        }),
    );
  }),
);

it.effect("start follows live mode toggles and stops with its scope", () =>
  Effect.gen(function* () {
    const passes = yield* Queue.unbounded<ThreadBodyEvictionService.HistoryEvictionPassResult>();
    yield* withWorker(
      {
        settings: { mode: "off" },
        passIntervalMillis: 3_600_000,
        observer: (result) => Queue.offer(passes, result).pipe(Effect.asVoid),
      },
      (context) =>
        Effect.gen(function* () {
          const firstId = ThreadId.make("thread:start-first");
          yield* seedThread({ threadId: firstId, itemCount: 1 });
          yield* writeExport(firstId, context.stateDir);
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* context.eviction.start();
              yield* Effect.yieldNow;
              assert.equal(yield* Queue.size(passes), 0);

              yield* context.settings.updateSettings({
                history: { offload: { eviction: { mode: "on" } } },
              });
              const firstPass = yield* Queue.take(passes);
              assert.equal(firstPass.evictedThreads, 1);

              yield* context.settings.updateSettings({
                history: { offload: { eviction: { mode: "off" } } },
              });
              yield* Effect.yieldNow;
              const secondId = ThreadId.make("thread:start-second");
              yield* seedThread({ threadId: secondId, itemCount: 1 });
              yield* writeExport(secondId, context.stateDir);
              yield* Effect.yieldNow;
              assert.equal(yield* Queue.size(passes), 0);
              assert.equal((yield* ledgerRows(secondId)).length, 0);

              yield* context.settings.updateSettings({
                history: { offload: { eviction: { mode: "on" } } },
              });
              const secondPass = yield* Queue.take(passes);
              assert.equal(secondPass.evictedThreads, 1);
            }),
          );

          const thirdId = ThreadId.make("thread:start-third");
          yield* seedThread({
            threadId: thirdId,
            itemCount: 1,
            overrides: { settledOverride: "active" },
          });
          yield* context.settings.updateSettings({
            history: { offload: { eviction: { mode: "off" } } },
          });
          yield* context.settings.updateSettings({
            history: { offload: { eviction: { mode: "on" } } },
          });
          yield* Effect.forEach(Array.from({ length: 64 }), () => Effect.yieldNow, {
            discard: true,
          });
          assert.equal(yield* Queue.size(passes), 0);
          assert.equal((yield* ledgerRows(thirdId)).length, 0);
        }),
    );
  }),
);

it.effect("restores a thread after a concurrent ensureRestored waits on the eviction lock", () =>
  withWorker({ settings: {} }, (context) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:race");
      yield* seedThread({ threadId, itemCount: 55 });
      const exported = yield* writeExport(threadId, context.stateDir);
      const before = yield* storedRows(threadId);
      const snapshot = Option.getOrThrow(
        yield* readThreadExportSnapshot(threadId, { includeRaw: true }),
      );
      const marker = {
        exportSha256: exported.exportSha256,
        exportRevision: exported.exportRevision,
        evictedAt: DateTime.formatIso(NOW),
      };
      const swaps = snapshot.turnItems.flatMap((item) => {
        const stub = makeEvictedTurnItemStub(item.payload, marker);
        return Option.isSome(stub) && item.payloadJson !== undefined
          ? [
              {
                itemId: item.turnItemId,
                payloadJson: item.payloadJson,
                stubJson: JSON.stringify(stub.value),
              },
            ]
          : [];
      });
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const firstChunkCommitted = yield* Deferred.make<void>();
      const releaseSecondChunk = yield* Deferred.make<void>();
      let chunk = 0;
      const install = context.restore.withThreadLock(
        threadId,
        maintenance.installBodyStubs({
          threadId,
          archive: {
            exportFileName: exported.fileName,
            exportSha256: exported.exportSha256,
            exportRevision: exported.exportRevision,
            archiveHost: "box",
            archiveLogicalPath: `home/userdata/${THREAD_EXPORT_DIRECTORY}/${exported.fileName}`,
            verifiedAt: DateTime.formatIso(NOW),
            verifiedLocation: "live",
            evictedAt: DateTime.formatIso(NOW),
          },
          items: swaps,
          onChunk: () =>
            Effect.gen(function* () {
              chunk += 1;
              if (chunk === 1) {
                yield* Deferred.succeed(firstChunkCommitted, undefined);
                yield* Deferred.await(releaseSecondChunk);
              }
            }),
        }),
      );
      const installFiber = yield* Effect.forkChild(install);
      yield* Deferred.await(firstChunkCommitted);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "evicting");
      const restoreFiber = yield* Effect.forkChild(context.restore.ensureRestored(threadId));
      yield* Effect.yieldNow;
      assert.isUndefined(restoreFiber.pollUnsafe());
      yield* Deferred.succeed(releaseSecondChunk, undefined);
      yield* Fiber.join(installFiber);
      yield* Fiber.join(restoreFiber);
      assert.equal((yield* ledgerRows(threadId))[0]?.state, "restored");
      const after = yield* storedRows(threadId);
      assert.deepEqual(
        after.map((row) => JSON.parse(row.payload_json) as unknown),
        before.map((row) => JSON.parse(row.payload_json) as unknown),
      );
    }),
  ),
);
