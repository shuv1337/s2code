import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, EventId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import {
  makeMessage,
  makePersistenceLayers,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { FreeDiskBytes } from "../assets/AttachmentUpload.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadBodyLock from "./ThreadBodyLock.ts";
import { threadExportFileName } from "./ThreadExportFormat.ts";
import * as ThreadExportService from "./ThreadExportService.ts";

const T0 = DateTime.makeUnsafe("2026-01-05T10:00:00.000Z");
const later = (minutes: number) => DateTime.add(T0, { minutes });
const PLENTY = Number.MAX_SAFE_INTEGER;

const layerPolicy = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);

/** One server's export service over a shared database and state folder. */
const layerExport = (input: {
  readonly baseDir: string;
  readonly enabled: boolean;
  readonly freeDiskBytes?: (directory: string) => Effect.Effect<number>;
}) =>
  ThreadExportService.layer.pipe(
    Layer.provide(layerPolicy),
    Layer.provideMerge(ThreadBodyLock.layer),
    Layer.provideMerge(
      ServerSettings.ServerSettingsService.layerTest({
        history: { offload: { enabled: input.enabled } },
      }),
    ),
    Layer.provideMerge(ServerConfig.layerTest("/fixture/cwd", input.baseDir)),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ThreadExportService.ThreadExportBackfillIntervalMillis, 0),
        Layer.succeed(FreeDiskBytes, input.freeDiskBytes ?? (() => Effect.succeed(PLENTY))),
        Layer.succeed(HostProcess.HomeDirectory, "/fixture/home"),
        Layer.succeed(HostProcess.Environment, {}),
      ),
    ),
  );

const withExport = <A, E, R>(
  input: Parameters<typeof layerExport>[0],
  body: (service: ThreadExportService.ThreadExportService["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const service = yield* ThreadExportService.ThreadExportService;
    yield* service.start(Stream.never);
    yield* service.drain;
    return yield* body(service);
  }).pipe(Effect.scoped, Effect.provide(layerExport(input)));

let eventCount = 0;
const lifecycleEvent = (
  type: "thread.settled" | "thread.deleted",
  thread: OrchestrationV2AppThread,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:export-service:${(eventCount += 1)}`),
  type,
  threadId: thread.id,
  providerInstanceId: thread.providerInstanceId,
  occurredAt: thread.updatedAt,
  payload: thread,
});

const write = Effect.fn(function* (...events: ReadonlyArray<OrchestrationV2DomainEvent>) {
  const sink = yield* EventSink.EventSinkV2;
  for (const event of events) yield* sink.write({ events: [event] });
});

const message = (thread: OrchestrationV2AppThread, id: string, text: string, minutes = 1) =>
  messageUpdatedEvent(
    `event:export-service:${id}`,
    makeMessage(thread.id, MessageId.make(id), later(minutes), { text }),
  );

const seed = Effect.fn(function* (thread: OrchestrationV2AppThread, text: string) {
  yield* write(
    threadCreatedEvent(`event:export-service:created:${thread.id}`, thread),
    message(thread, `message:${thread.id}`, text),
  );
});

const workspace = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-export-" }),
  );
  const stateDir = path.join(baseDir, "userdata");
  const transcripts = path.join(stateDir, "transcripts");
  const exportPath = (threadId: ThreadId) =>
    threadExportFileName(threadId).pipe(Effect.map((name) => path.join(transcripts, name)));
  const exported = Effect.fn(function* (threadId: ThreadId) {
    const bytes = yield* fs.readFile(yield* exportPath(threadId));
    const lines = new TextDecoder()
      .decode(NodeZlib.zstdDecompressSync(bytes))
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return {
      header: lines[0] ?? {},
      texts: lines.filter((line) => line.recordType === "message").map((line) => line.text),
    };
  });
  const inode = Effect.fn(function* (threadId: ThreadId) {
    return Option.getOrThrow((yield* fs.stat(yield* exportPath(threadId))).ino);
  });
  const exists = Effect.fn(function* (threadId: ThreadId) {
    return yield* fs.exists(yield* exportPath(threadId));
  });
  return { baseDir, stateDir, transcripts, exported, inode, exists };
});

const layerTest = Layer.mergeAll(
  makePersistenceLayers().layerAll,
  NodeServices.layer,
  NodeCrypto.layerDigest,
);

it.effect("writes nothing while history offload is off, and clears stale temp files once on", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, stateDir, transcripts, exported } = yield* workspace;
    const thread = makeThread(ThreadId.make("thread:export-service:settled"), T0, {
      settledAt: later(2),
    });
    yield* seed(thread, "Finished work.");
    const stale = path.join(transcripts, ".tmp", "export-crashed");
    yield* fs.makeDirectory(stale, { recursive: true });
    yield* fs.writeFileString(path.join(stale, "partial.jsonl.zst"), "partial");

    yield* withExport({ baseDir, enabled: false }, (service) =>
      Effect.gen(function* () {
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", thread));
        yield* service.drain;
        assert.isFalse((yield* service.status).enabled);
        assert.deepStrictEqual(yield* fs.readDirectory(transcripts), [".tmp"]);
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(transcripts, ".tmp")), [
          "export-crashed",
        ]);
        for (const name of ["agent-homes.json", "thread-export-state.json"]) {
          assert.isFalse(yield* fs.exists(path.join(stateDir, name)), name);
        }

        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          history: { offload: { enabled: true } },
        });
        yield* service.drain;
        assert.deepStrictEqual(yield* fs.readDirectory(path.join(transcripts, ".tmp")), []);
        assert.strictEqual((yield* exported(thread.id)).header.threadId, thread.id);
        const manifest = JSON.parse(
          yield* fs.readFileString(path.join(stateDir, "agent-homes.json")),
        ) as { readonly schema: string };
        assert.strictEqual(manifest.schema, "s2code-agent-homes.v1");
        const statePath = path.join(stateDir, "thread-export-state.json");
        assert.strictEqual((yield* fs.stat(statePath)).mode & 0o777, 0o600);
        assert.deepStrictEqual((yield* service.status).cohorts, [
          { cohort: "settled-children", total: 0, done: 0 },
          { cohort: "quiet-children", total: 0, done: 0 },
          { cohort: "settled-top-level", total: 1, done: 1 },
          { cohort: "quiet-top-level", total: 0, done: 0 },
        ]);

        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          history: { offload: { enabled: false } },
        });
        yield* service.drain;
        assert.isFalse((yield* service.status).enabled);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("exports a settled or deleted thread at once and never replaces a good export", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { baseDir, exported, inode, exists } = yield* workspace;
    // The clock sits before the thread's changes, so it is active and backfill leaves it alone.
    const thread = makeThread(ThreadId.make("thread:export-service:lifecycle"), T0);
    yield* seed(thread, "First answer.");
    yield* write(message(thread, "message:lifecycle:2", "Second answer.", 3));

    yield* withExport({ baseDir, enabled: true }, (service) =>
      Effect.gen(function* () {
        assert.isFalse(yield* exists(thread.id));

        const settled = { ...thread, settledAt: later(4), updatedAt: later(4) };
        yield* write(lifecycleEvent("thread.settled", settled));
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", settled));
        yield* service.drain;
        const first = yield* exported(thread.id);
        assert.strictEqual(first.header.settledAt, "2026-01-05T10:04:00.000Z");
        assert.deepStrictEqual(first.texts, ["First answer.", "Second answer."]);
        const firstInode = yield* inode(thread.id);

        // Same revision: the file is left alone (an atomic replace would change the inode).
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", settled));
        yield* service.drain;
        assert.strictEqual(yield* inode(thread.id), firstInode);

        // A stubbed row holds a preview, never the body.
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.evicted', json('true'), '$.text', 'Sec…')
          WHERE message_id = 'message:lifecycle:2'
        `;
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", settled));
        yield* service.drain;
        assert.strictEqual(yield* inode(thread.id), firstInode);
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(json_remove(payload_json, '$.evicted'), '$.text', 'Second answer.')
          WHERE message_id = 'message:lifecycle:2'
        `;

        const deleted = { ...settled, deletedAt: later(5), updatedAt: later(5) };
        yield* write(lifecycleEvent("thread.deleted", deleted));
        yield* service.handleDomainEvent(lifecycleEvent("thread.deleted", deleted));
        yield* service.drain;
        const tombstoned = yield* exported(thread.id);
        assert.strictEqual(tombstoned.header.deletedAt, "2026-01-05T10:05:00.000Z");
        assert.deepStrictEqual(tombstoned.texts, ["First answer.", "Second answer."]);
        const deletedInode = yield* inode(thread.id);

        // A purge in progress, then a finished one: the whole export stays.
        for (const purge of [
          sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'message:lifecycle:2'`,
          sql`DELETE FROM orchestration_v2_projection_messages WHERE thread_id = ${thread.id}`,
        ]) {
          yield* purge;
          yield* service.handleDomainEvent(lifecycleEvent("thread.deleted", deleted));
          yield* service.drain;
          assert.strictEqual(yield* inode(thread.id), deletedInode);
        }
        assert.deepStrictEqual((yield* exported(thread.id)).texts, [
          "First answer.",
          "Second answer.",
        ]);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("exports again when the thread changes while its export is in flight", () =>
  Effect.gen(function* () {
    const { baseDir, exported } = yield* workspace;
    const thread = makeThread(ThreadId.make("thread:export-service:in-flight"), T0);
    yield* seed(thread, "Before.");
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let checks = 0;
    // The disk check sits between the snapshot read and the write, so it can hold the export.
    const freeDiskBytes = () =>
      (checks += 1) === 1
        ? Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(PLENTY),
          )
        : Effect.succeed(PLENTY);

    yield* withExport({ baseDir, enabled: true, freeDiskBytes }, (service) =>
      Effect.gen(function* () {
        const settled = { ...thread, settledAt: later(2), updatedAt: later(2) };
        yield* write(lifecycleEvent("thread.settled", settled));
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", settled));
        yield* Deferred.await(reached);

        const edit = message(thread, "message:in-flight:2", "After.", 3);
        yield* write(edit);
        yield* service.handleDomainEvent(edit);
        yield* Deferred.succeed(release, undefined);
        yield* service.drain;
        assert.deepStrictEqual((yield* exported(thread.id)).texts, ["Before."]);

        // The edit waits out the quiet period, then its revision replaces the older one.
        yield* TestClock.adjust("10 minutes");
        yield* service.drain;
        assert.deepStrictEqual((yield* exported(thread.id)).texts, ["Before.", "After."]);
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("backfills child threads first and resumes after a restart", () =>
  Effect.gen(function* () {
    const { baseDir, exists, inode } = yield* workspace;
    const parent = ThreadId.make("thread:export-service:parent");
    const threads = {
      settledChild: makeThread(ThreadId.make("thread:export-service:settled-child"), T0, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        settledAt: later(2),
      }),
      quietChild: makeThread(ThreadId.make("thread:export-service:quiet-child"), T0, {
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:peer"),
          threadId: parent,
          title: "Parent",
        },
      }),
      settledTop: makeThread(ThreadId.make("thread:export-service:settled-top"), T0, {
        settledAt: later(2),
      }),
      quietTop: makeThread(ThreadId.make("thread:export-service:quiet-top"), T0),
    };
    // Newest first within a cohort would put these ahead if cohorts did not order them.
    for (const [index, thread] of [
      threads.quietTop,
      threads.settledTop,
      threads.quietChild,
      threads.settledChild,
    ].entries()) {
      yield* write(
        threadCreatedEvent(`event:export-service:created:${thread.id}`, thread),
        message(thread, `message:${thread.id}`, "Work.", 10 - index),
      );
    }
    // A day later every thread is quiet.
    yield* TestClock.setTime(DateTime.toEpochMillis(later(24 * 60)));
    const written = () =>
      Effect.forEach(
        [threads.settledChild, threads.quietChild, threads.settledTop, threads.quietTop],
        (thread) => exists(thread.id),
      );

    let budget = 1;
    const freeDiskBytes = () =>
      Effect.sync(() => {
        if (budget <= 0) return 0;
        budget -= 1;
        return PLENTY;
      });
    yield* withExport({ baseDir, enabled: true, freeDiskBytes }, (service) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* written(), [true, false, false, false]);
        assert.strictEqual((yield* service.status).backfill, "paused");

        budget = 2;
        yield* TestClock.adjust("1 minute");
        yield* service.drain;
        assert.deepStrictEqual(yield* written(), [true, true, true, false]);
        assert.deepStrictEqual((yield* service.status).cohorts, [
          { cohort: "settled-children", total: 1, done: 1 },
          { cohort: "quiet-children", total: 1, done: 1 },
          { cohort: "settled-top-level", total: 1, done: 1 },
          { cohort: "quiet-top-level", total: 1, done: 0 },
        ]);
      }),
    );
    const before = yield* Effect.forEach(
      [threads.settledChild, threads.quietChild, threads.settledTop],
      (thread) => inode(thread.id),
    );

    // A restarted server reads its progress back and exports only what is left.
    yield* withExport({ baseDir, enabled: true }, (service) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* written(), [true, true, true, true]);
        assert.deepStrictEqual((yield* service.status).cohorts, [
          { cohort: "settled-children", total: 0, done: 0 },
          { cohort: "quiet-children", total: 0, done: 0 },
          { cohort: "settled-top-level", total: 0, done: 0 },
          { cohort: "quiet-top-level", total: 1, done: 1 },
        ]);
      }),
    );
    assert.deepStrictEqual(
      yield* Effect.forEach(
        [threads.settledChild, threads.quietChild, threads.settledTop],
        (thread) => inode(thread.id),
      ),
      before,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stops when its start scope closes without closing the service layer", () =>
  Effect.gen(function* () {
    const { baseDir } = yield* workspace;
    yield* Effect.gen(function* () {
      const service = yield* ThreadExportService.ThreadExportService;
      yield* Effect.scoped(service.start(Stream.never));
      assert.isFalse((yield* service.status).enabled);
      yield* service.drain;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({ history: { offload: { enabled: false } } });
      yield* settings.updateSettings({ history: { offload: { enabled: true } } });
      yield* service.drain;
      assert.isFalse((yield* service.status).enabled);
    }).pipe(Effect.provide(layerExport({ baseDir, enabled: true })));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps an interrupted event export dirty until it runs again", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir, stateDir, exists } = yield* workspace;
    const thread = makeThread(ThreadId.make("thread:export-service:interrupted"), T0);
    const other = makeThread(ThreadId.make("thread:export-service:interrupted-other"), T0);
    yield* seed(thread, "Before.");
    const reached = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    let checks = 0;
    const freeDiskBytes = () =>
      (checks += 1) === 1
        ? Deferred.succeed(reached, undefined).pipe(
            Effect.andThen(Deferred.await(blocked)),
            Effect.as(PLENTY),
          )
        : Effect.succeed(PLENTY);

    yield* withExport({ baseDir, enabled: true, freeDiskBytes }, (service) =>
      Effect.gen(function* () {
        const edit = message(thread, "message:interrupted:2", "After.", 2);
        yield* write(edit);
        yield* service.handleDomainEvent(edit);
        yield* service.drain;
        yield* TestClock.adjust("10 minutes");
        yield* Deferred.await(reached);
        // Another dirty change forces the stop finalizer to save state while this export is in flight.
        yield* service.handleDomainEvent(message(other, "message:interrupted:other", "Other.", 3));
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ history: { offload: { enabled: false } } });
        yield* service.drain;
        const state = JSON.parse(
          yield* fs.readFileString(path.join(stateDir, "thread-export-state.json")),
        ) as { readonly dirty: ReadonlyArray<string> };
        assert.include(state.dirty, thread.id);
        assert.isFalse(yield* exists(thread.id));

        yield* settings.updateSettings({ history: { offload: { enabled: true } } });
        yield* service.drain;
        assert.isTrue(yield* exists(thread.id));
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("waits for the shared per-thread lock before publishing an export", () =>
  Effect.gen(function* () {
    const { baseDir, exists } = yield* workspace;
    const thread = makeThread(ThreadId.make("thread:export-service:shared-lock"), T0, {
      settledAt: later(2),
    });
    yield* withExport({ baseDir, enabled: true }, (service) =>
      Effect.gen(function* () {
        yield* seed(thread, "Finished work.");
        const locks = yield* ThreadBodyLock.ThreadBodyLock;
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* Effect.forkChild(
          locks.withLock(
            thread.id,
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ),
        );
        yield* Deferred.await(held);
        yield* service.handleDomainEvent(lifecycleEvent("thread.settled", thread));
        const drain = yield* Effect.forkChild(service.drain);
        yield* Effect.forEach(Array.from({ length: 16 }), () => Effect.yieldNow, {
          discard: true,
        });
        assert.isFalse(yield* exists(thread.id));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(drain);
        assert.isTrue(yield* exists(thread.id));
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the new backfill plan when low disk races with reconcile", () =>
  Effect.gen(function* () {
    const { baseDir, exists } = yield* workspace;
    const thread = makeThread(ThreadId.make("thread:export-service:backfill-race"), T0, {
      settledAt: later(2),
    });
    yield* seed(thread, "Backfilled.");
    const reached = yield* Deferred.make<void>();
    const release = yield* Deferred.make<number>();
    const hourlyReconciled = yield* Deferred.make<void>();
    let checks = 0;
    const freeDiskBytes = () =>
      (checks += 1) === 1
        ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
        : Effect.succeed(PLENTY);
    let reconciles = 0;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        if (span.name === "ThreadExportService.reconcile") {
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            reconciles += 1;
            if (reconciles === 2) Deferred.doneUnsafe(hourlyReconciled, Effect.void);
          };
        }
        return span;
      },
    });

    yield* Effect.gen(function* () {
      const service = yield* ThreadExportService.ThreadExportService;
      yield* service.start(Stream.never);
      yield* Deferred.await(reached);
      yield* TestClock.adjust("1 hour");
      yield* Deferred.await(hourlyReconciled);
      yield* Deferred.succeed(release, 0);
      yield* service.drain;
      assert.strictEqual((yield* service.status).backfill, "paused");

      yield* TestClock.adjust("1 minute");
      assert.strictEqual((yield* service.status).backfill, "idle");
      yield* service.drain;
      assert.isTrue(yield* exists(thread.id));
    }).pipe(
      Effect.scoped,
      Effect.provide(layerExport({ baseDir, enabled: true, freeDiskBytes })),
      Effect.withTracer(tracer),
    );
  }).pipe(Effect.provide(layerTest)),
);
