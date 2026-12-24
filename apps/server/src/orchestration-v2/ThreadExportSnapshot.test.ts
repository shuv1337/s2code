import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  makeDynamicToolItem,
  makeMessage,
  makePersistenceLayers,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  TEST_PROVIDER_DRIVER,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "./EventSink.ts";
import { serializeThreadExport } from "./ThreadExportFormat.ts";
import { readThreadExportSnapshot } from "./ThreadExportSnapshot.ts";

const layerTest = Layer.merge(makePersistenceLayers().layerAll, NodeCrypto.layerDigest);

const threadId = ThreadId.make("thread:export:snapshot");
const otherThreadId = ThreadId.make("thread:export:other");
const projectId = ProjectId.make("project:export");
const providerThreadId = ProviderThreadId.make("provider-thread:export");
const firstRun = RunId.make("run:export:1");
const secondRun = RunId.make("run:export:2");
const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-01-05T10:${String(minute).padStart(2, "0")}:00.000Z`);

const thread = makeThread(threadId, at(0), {
  projectId,
  title: "Export me",
  worktreePath: "/fixture/worktrees/export",
  delegatedFrom: {
    environmentId: EnvironmentId.make("environment-fixture"),
    threadId: otherThreadId,
    title: "Parent",
  },
  lastVisitedAt: at(59),
});

const contentEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
  providerThreadUpdatedEvent(
    "event:export:provider-thread",
    makeProviderThread(threadId, providerThreadId, at(1), {
      nativeThreadRef: {
        driver: TEST_PROVIDER_DRIVER,
        nativeId: "019a0000-0000-7000-8000-0000000000c9",
        strength: "strong",
      },
    }),
  ),
  runEvent(
    "event:export:run:1",
    "run.created",
    makeRun(threadId, firstRun, at(1), { providerThreadId }),
  ),
  runEvent(
    "event:export:run:2",
    "run.created",
    makeRun(threadId, secondRun, at(5), { ordinal: 2, providerThreadId }),
  ),
  messageUpdatedEvent(
    "event:export:message:1",
    makeMessage(threadId, MessageId.make("message:export:1"), at(1), {
      role: "user",
      runId: firstRun,
      text: "Count the berths.",
    }),
  ),
  messageUpdatedEvent(
    "event:export:message:2",
    makeMessage(threadId, MessageId.make("message:export:2"), at(6), {
      runId: secondRun,
      text: "There are three.",
    }),
  ),
  turnItemUpdatedEvent(
    "event:export:item:1",
    makeDynamicToolItem(threadId, TurnItemId.make("turn-item:export:1"), at(2), {
      runId: firstRun,
      ordinal: 1,
      output: { berths: ["north", "south"], nested: { z: 1, a: [true, null] } },
    }),
  ),
  turnItemUpdatedEvent(
    "event:export:item:2",
    makeDynamicToolItem(threadId, TurnItemId.make("turn-item:export:2"), at(6), {
      runId: secondRun,
      ordinal: 2,
      output: "three",
    }),
  ),
  turnItemUpdatedEvent(
    "event:export:item:3",
    makeDynamicToolItem(threadId, TurnItemId.make("turn-item:export:3"), at(7), {
      ordinal: 3,
      output: "no run",
    }),
  ),
];

const otherThreadEvents: ReadonlyArray<OrchestrationV2DomainEvent> = [
  threadCreatedEvent("event:export:other", makeThread(otherThreadId, at(0), { projectId })),
  messageUpdatedEvent(
    "event:export:other:message",
    makeMessage(otherThreadId, MessageId.make("message:export:other"), at(3)),
  ),
];

const store = Effect.fn(function* (events: ReadonlyArray<OrchestrationV2DomainEvent>) {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  assert.isTrue(Option.isNone(yield* readThreadExportSnapshot(threadId)));
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES (
      ${projectId}, 'Harbor', '/fixture/projects/harbor', '[]',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    )
  `;
  yield* sink.write({ events: [threadCreatedEvent("event:export:thread", thread)] });
  for (const event of events) yield* sink.write({ events: [event] });
  return yield* readThreadExportSnapshot(threadId).pipe(Effect.map(Option.getOrThrow));
});

const exported = Effect.fn(function* () {
  const snapshot = yield* readThreadExportSnapshot(threadId).pipe(Effect.map(Option.getOrThrow));
  const result = yield* serializeThreadExport(snapshot);
  if (result._tag !== "Serialized") return assert.fail(`skipped: ${result.reason}`);
  return result.bytes;
});

it.effect("reads one thread's stored rows in a form the serializer exports whole", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const snapshot = yield* store([...otherThreadEvents, ...contentEvents]);

    assert.deepStrictEqual(snapshot.project, { path: "/fixture/projects/harbor", name: "Harbor" });
    assert.deepStrictEqual(
      [snapshot.runs.length, snapshot.messages.length, snapshot.turnItems.length],
      [2, 2, 3],
    );

    const result = yield* serializeThreadExport(snapshot);
    if (result._tag !== "Serialized") return assert.fail(`skipped: ${result.reason}`);
    const records = new TextDecoder()
      .decode(result.bytes)
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const [header] = records;
    assert.strictEqual(header?.threadId, threadId);
    assert.strictEqual(header?.title, "Export me");
    assert.strictEqual(header?.projectPath, "/fixture/projects/harbor");
    assert.strictEqual(header?.worktreePath, "/fixture/worktrees/export");
    assert.strictEqual(header?.driver, TEST_PROVIDER_DRIVER);
    // The last content instant, not the visit the thread row carries.
    assert.strictEqual(header?.updatedAt, "2026-01-05T10:07:00.000Z");
    assert.deepStrictEqual(header?.delegatedFrom, {
      environmentId: "environment-fixture",
      threadId: otherThreadId,
      title: "Parent",
    });
    assert.deepStrictEqual(header?.providerThreads, [
      {
        providerThreadId,
        driver: TEST_PROVIDER_DRIVER,
        nativeId: "019a0000-0000-7000-8000-0000000000c9",
      },
    ]);
    assert.deepStrictEqual(
      records
        .filter((record) => record.recordType === "run")
        .map((record) => [record.runId, record.ordinal, record.driver, record.model]),
      [
        [firstRun, 1, TEST_PROVIDER_DRIVER, "gpt-5.4"],
        [secondRun, 2, TEST_PROVIDER_DRIVER, "gpt-5.4"],
      ],
    );
    assert.deepStrictEqual(
      records
        .filter((record) => record.recordType === "message")
        .map((record) => [record.role, record.text, record.createdBy]),
      [
        ["user", "Count the berths.", "user"],
        ["assistant", "There are three.", "agent"],
      ],
    );

    const items = records.filter((record) => record.recordType === "turn_item");
    assert.deepStrictEqual(
      items.map((record) => [record.turnItemId, record.runOrdinal, record.type]),
      [
        ["turn-item:export:1", 1, "dynamic_tool"],
        ["turn-item:export:2", 2, "dynamic_tool"],
        ["turn-item:export:3", null, "dynamic_tool"],
      ],
    );
    // The payload is the stored row, whole, and not the trimmed form clients are sent.
    const stored = yield* sql<{ readonly turn_item_id: string; readonly payload_json: string }>`
      SELECT turn_item_id, payload_json FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
    `;
    assert.deepStrictEqual(
      Object.fromEntries(items.map((record) => [record.turnItemId, record.payload])),
      Object.fromEntries(stored.map((row) => [row.turn_item_id, JSON.parse(row.payload_json)])),
    );

    // Asked for, the stored text comes along byte for byte and changes nothing in the export.
    const raw = yield* readThreadExportSnapshot(threadId, { includeRaw: true }).pipe(
      Effect.map(Option.getOrThrow),
    );
    assert.deepStrictEqual(
      Object.fromEntries(raw.turnItems.map((item) => [item.turnItemId, item.payloadJson])),
      Object.fromEntries(stored.map((row) => [row.turn_item_id, row.payload_json])),
    );
    assert.isFalse(snapshot.turnItems.some((item) => "payloadJson" in item));
    assert.deepStrictEqual(yield* serializeThreadExport(raw), result);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("exports the same bytes whatever order the rows are stored in", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* store([...otherThreadEvents, ...contentEvents]);
    const before = yield* exported();

    // Store the thread's rows again, newest first, so every table scan meets them reversed.
    for (const table of [
      "orchestration_v2_projection_provider_threads",
      "orchestration_v2_projection_runs",
      "orchestration_v2_projection_messages",
      "orchestration_v2_projection_turn_items",
    ]) {
      yield* sql.unsafe(`CREATE TEMP TABLE moved AS SELECT * FROM ${table} WHERE thread_id = ?`, [
        threadId,
      ]);
      yield* sql.unsafe(`DELETE FROM ${table} WHERE thread_id = ?`, [threadId]);
      yield* sql.unsafe(`INSERT INTO ${table} SELECT * FROM moved ORDER BY rowid DESC`);
      yield* sql.unsafe("DROP TABLE moved");
    }

    assert.deepStrictEqual(yield* exported(), before);
  }).pipe(Effect.provide(layerTest)),
);
