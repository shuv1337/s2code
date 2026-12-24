import { EnvironmentId, type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadReadResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../src/config.ts";
import type { McpInvocationScope } from "../src/mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../src/mcp/OrchestratorMcpService.ts";
import * as CommandOutputHub from "../src/orchestration-v2/CommandOutputHub.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import { makeEvictedTurnItemStub } from "../src/orchestration-v2/ThreadBodyStub.ts";
import * as ThreadExportFormat from "../src/orchestration-v2/ThreadExportFormat.ts";
import { readThreadExportSnapshot } from "../src/orchestration-v2/ThreadExportSnapshot.ts";
import { writeThreadExport } from "../src/orchestration-v2/ThreadExportWriter.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as McpToolkitSupport from "../testkit/McpToolkitSupport.ts";
import { projectThreadProjectionForWire } from "../src/orchestration-v2/WireProjection.ts";
import { Provider, Story, Thread } from "../testkit/story/Story.ts";

const OUTPUT = Array.from({ length: 2_000 }, (_, line) => `line ${line}: ünïcode ✓`).join("\n");
const EVICTED_AT = "2026-12-01T00:00:00.000Z";
const itemId = TurnItemId.make("item:build");
const otherItemId = TurnItemId.make("item:test");

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/** `t3_thread_read` over the story's own threads; the base layer's own service has another store. */
const layerMcp = (threads: ThreadManagementService.ThreadManagementService["Service"]) =>
  OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.succeed(ThreadManagementService.ThreadManagementService, threads)),
    Layer.provide(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-history-eviction-" })),
  );
const scopeOf = (threadId: ThreadId): McpInvocationScope => ({
  environmentId: EnvironmentId.make("env-local"),
  requestNamespace: "history-eviction",
  thread: {
    threadId,
    providerSessionId: "history-eviction",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const story = Story.make({ name: "history-eviction" });

/** Every stored column of the thread's turn items, so a restore that touches anything else shows. */
const storedItems = Effect.fn(function* (threadId: ThreadId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly turn_item_id: string; readonly payload_json: string }>`
    SELECT * FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${threadId} ORDER BY turn_item_id
  `;
  // An export sorts keys, so a restored payload is the same JSON but not the same string.
  return yield* Effect.forEach(rows, ({ payload_json, ...row }) =>
    Effect.map(decodeJson(payload_json), (payload) => ({ ...row, payload_json, payload })),
  );
});

const ledgerState = (threadId: ThreadId) =>
  SqlClient.SqlClient.use((sql) =>
    sql<{ readonly state: string }>`
      SELECT state FROM orchestration_v2_body_archive WHERE thread_id = ${threadId}
    `.pipe(Effect.map((rows) => rows[0]?.state)),
  );

/** A thread whose two long command outputs are only in its export, and the rows from before. */
const makeEvicted = (threadId: ThreadId) => {
  let before: Effect.Success<ReturnType<typeof storedItems>> = [];
  let after = before;
  let exportPath = "";
  const steps = [
    ...Story.runningTurn(threadId, "build it"),
    Story.emit(
      Provider.commandItem(threadId, {
        id: itemId,
        command: "pnpm build",
        status: "completed",
        output: OUTPUT,
      }),
    ),
    Story.emit(
      Provider.commandItem(threadId, {
        id: otherItemId,
        command: "pnpm test",
        status: "completed",
        output: OUTPUT,
      }),
    ),
    Story.emit(Provider.turnCompleted(threadId)),
    Story.perform(
      "export the thread and evict both outputs",
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const { join } = yield* Path.Path;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        before = yield* storedItems(threadId);
        const snapshot = Option.getOrThrow(yield* readThreadExportSnapshot(threadId));
        const exported = yield* ThreadExportFormat.serializeThreadExport(snapshot);
        assert(exported._tag === "Serialized");
        const transcriptsDir = join(stateDir, ThreadExportFormat.THREAD_EXPORT_DIRECTORY);
        const { exportSha256 } = yield* writeThreadExport({ transcriptsDir, ...exported });
        exportPath = join(transcriptsDir, exported.fileName);
        const { exportRevision, fileName: exportFileName } = exported;
        const evicted = { exportSha256, exportRevision, evictedAt: EVICTED_AT };
        const items = yield* Effect.forEach(
          before.filter((item) => [itemId, otherItemId].some((id) => id === item.turn_item_id)),
          ({ turn_item_id, payload, payload_json }) =>
            encodeJson(Option.getOrThrow(makeEvictedTurnItemStub(payload, evicted))).pipe(
              Effect.map((stubJson) => ({
                itemId: turn_item_id,
                payloadJson: payload_json,
                stubJson,
              })),
            ),
        );
        const installed = yield* maintenance.installBodyStubs({
          threadId,
          archive: {
            exportFileName,
            exportSha256,
            exportRevision,
            archiveHost: "archive",
            archiveLogicalPath: exportFileName,
            verifiedAt: EVICTED_AT,
            verifiedLocation: "local",
            evictedAt: EVICTED_AT,
          },
          items,
        });
        assert.equal(installed.outcome, "evicted");
        assert.equal(installed.installed, 2);
        after = yield* storedItems(threadId);
        assert.notInclude(yield* encodeJson(after), "line 1000:");
      }),
    ),
  ];
  const stored = (summary: string, expected: () => typeof before, state: string) =>
    Story.perform(
      summary,
      Effect.gen(function* () {
        const known = new Set(before.map((item) => item.turn_item_id));
        const items = yield* storedItems(threadId);
        const withoutText = ({ payload_json: _, ...item }: (typeof items)[number]) => item;
        assert.deepEqual(
          items.filter((item) => known.has(item.turn_item_id)).map(withoutText),
          expected().map(withoutText),
        );
        assert.equal(yield* ledgerState(threadId), state);
      }),
    );
  return {
    steps,
    isRestored: stored("the thread is stored as before", () => before, "restored"),
    isEvictedAs: (state: string) => stored(`the stub is kept (${state})`, () => after, state),
    writeExport: (summary: string, change: (bytes: Uint8Array) => Uint8Array) =>
      Story.perform(
        summary,
        FileSystem.FileSystem.use((fs) =>
          fs
            .readFile(exportPath)
            .pipe(Effect.flatMap((bytes) => fs.writeFile(exportPath, change(bytes)))),
        ),
      ),
    /** Rewrites the second stub's marker, as a bug or a manual edit might. */
    changeOtherMarker: (summary: string, marker: unknown) =>
      Story.perform(
        summary,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_projection_turn_items
            SET payload_json = json_set(
              payload_json, '$.evicted',
              json_patch(json_extract(payload_json, '$.evicted'), ${yield* encodeJson(marker)})
            )
            WHERE turn_item_id = ${otherItemId}
          `;
          after = yield* storedItems(threadId);
        }),
      ),
    removeExport: Story.perform(
      "lose the export",
      FileSystem.FileSystem.use((fs) => fs.remove(exportPath)),
    ),
  };
};

const flipLastByte = (bytes: Uint8Array) =>
  bytes.with(bytes.length - 1, (bytes.at(-1) ?? 0) ^ 0xff);

describe("Spec: History eviction", () => {
  it.effect("reads an evicted body whole from its export, and leaves it there", () => {
    const thread = Thread.ref("evicted-read");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      Story.perform(
        "every reader gets the full output",
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const snapshot = yield* threads.getThreadSnapshot(thread);
          const projection = projectThreadProjectionForWire(snapshot.projection);
          const row = projection.visibleTurnItems.find(
            ({ sourceItemId }) => sourceItemId === itemId,
          );
          assert(row?.item.type === "command_execution");
          // Opening the thread says the body is archived, not which file on the server holds it.
          assert.deepEqual(row.item.evicted, { evictedAt: EVICTED_AT });
          assert.isTrue(row.item.outputOmitted);
          const { item } = yield* threads.getTurnItem({ threadId: thread, itemId });
          assert(item?.type === "command_execution");
          assert.equal(item.output, OUTPUT);
          assert.isUndefined(item.evicted);
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
            Effect.provide(layerMcp(threads)),
          );
          let output = "";
          let textOffset: number | null | undefined = "pnpm build\n".length;
          while (textOffset != null) {
            const read: OrchestratorMcpThreadReadResult = yield* mcp.readThread(scopeOf(thread), {
              threadId: thread,
              itemId,
              view: "activity",
              textOffset,
              maxCharsPerItem: 20_000,
            });
            output += read.items[0]?.commandOutput ?? "";
            textOffset = read.items[0]?.nextTextOffset;
          }
          assert.equal(output, OUTPUT);
          const hub = yield* CommandOutputHub.CommandOutputHub;
          const [frame] = yield* hub
            .subscribe({ threadId: thread, itemId })
            .pipe(Stream.runCollect);
          assert.equal(frame?.text, OUTPUT);
        }),
      ),
      evicted.isEvictedAs("evicted"),
    );
  });

  it.effect("restores a thread before its next turn starts", () => {
    const thread = Thread.ref("evicted-send");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      // Starts no work on the thread's history, so the body stays where it is.
      Story.when(Thread.markUnread(thread)),
      evicted.isEvictedAs("evicted"),
      Story.when(Thread.send(thread, "again")),
      Story.call(Provider.startTurn, { threadId: thread, text: /again/ }),
      evicted.isRestored,
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect("refuses a turn while the export is damaged, then accepts the retry", () => {
    const thread = Thread.ref("evicted-damaged");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      evicted.writeExport("damage the export", flipLastByte),
      Story.when(Thread.send(thread, "again")),
      Story.rejected("ThreadBodyRestoreError", /not carried out\. Try again/),
      Story.runs(thread, ["completed"]),
      evicted.isEvictedAs("restore_failed"),
      evicted.writeExport("repair the export", flipLastByte),
      Story.when(Thread.send(thread, "again")),
      Story.call(Provider.startTurn, { threadId: thread, text: /again/ }),
      evicted.isRestored,
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect.each([
    ["another file", { exportSha256: "c".repeat(64) }],
    ["another revision", { exportRevision: "c".repeat(64) }],
    // A null in a JSON merge patch removes the field.
    ["no file", { exportSha256: null }],
  ] as const)("restores nothing when one stub names %s", ([name, marker]) => {
    const thread = Thread.ref("evicted-mixed");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      evicted.changeOtherMarker(`the second stub names ${name}`, marker),
      Story.perform(
        "only the stub that names the export reads whole",
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const read = (id: TurnItemId) => threads.getTurnItem({ threadId: thread, itemId: id });
          const [whole, other] = [yield* read(itemId), yield* read(otherItemId)];
          assert(whole.item?.type === "command_execution");
          assert(other.item?.type === "command_execution");
          assert.equal(whole.item.output, OUTPUT);
          assert.deepEqual(other.item.evicted, { evictedAt: EVICTED_AT, unavailable: true });
        }),
      ),
      Story.when(Thread.send(thread, "again")),
      Story.rejected("ThreadBodyRestoreError", /item_mismatch/),
      Story.runs(thread, ["completed"]),
      evicted.isEvictedAs("restore_failed"),
    );
  });

  it.effect("restores a thread left half-evicted by a crash before its next turn starts", () => {
    const thread = Thread.ref("evicted-crashed");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      Story.perform(
        "the ledger says an eviction was interrupted",
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_body_archive SET state = 'evicting'
            WHERE thread_id = ${thread}
          `;
        }),
      ),
      evicted.isEvictedAs("evicting"),
      Story.when(Thread.send(thread, "after crash")),
      Story.call(Provider.startTurn, { threadId: thread, text: /after crash/ }),
      evicted.isRestored,
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect("says an evicted body is unavailable when its export is lost", () => {
    const thread = Thread.ref("evicted-lost");
    const evicted = makeEvicted(thread);
    return story(
      evicted.steps,
      evicted.removeExport,
      Story.perform(
        "the item is its preview, marked unavailable",
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          const { item } = yield* threads.getTurnItem({ threadId: thread, itemId });
          assert(item?.type === "command_execution");
          assert.deepEqual(item.evicted, { evictedAt: EVICTED_AT, unavailable: true });
          assert.match(item.output ?? "", /^line 0: .*archived\].*line 1999: ünïcode ✓$/su);
        }),
      ),
      Story.when(Thread.send(thread, "again")),
      Story.rejected("ThreadBodyRestoreError"),
      Story.runs(thread, ["completed"]),
    );
  });
});
