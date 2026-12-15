import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";

import { threadExportFixtureSnapshots } from "../../testkit/ThreadExportFixture.ts";
import {
  serializeThreadExport,
  threadExportEligibility,
  threadExportFileName,
  type ThreadExportSnapshot,
} from "./ThreadExportFormat.ts";

const { topLevel, child, unsettled } = threadExportFixtureSnapshots;
const decoder = new TextDecoder();
const encoder = new TextEncoder();

const serialized = Effect.fn(function* (snapshot: ThreadExportSnapshot) {
  const result = yield* serializeThreadExport(snapshot);
  if (result._tag !== "Serialized") return assert.fail(`skipped: ${result.reason}`);
  const text = decoder.decode(result.bytes);
  return { ...result, text, lines: text.split("\n") };
});

const recordsOf = (lines: ReadonlyArray<string>) =>
  lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>);

const headerOf = (lines: ReadonlyArray<string>) => recordsOf(lines)[0] ?? {};

const withThreadPayload = (
  snapshot: ThreadExportSnapshot,
  change: Record<string, unknown>,
): ThreadExportSnapshot => ({
  ...snapshot,
  thread: {
    ...snapshot.thread,
    payload: { ...(snapshot.thread.payload as Record<string, unknown>), ...change },
  },
});

const withItemPayload = (
  snapshot: ThreadExportSnapshot,
  index: number,
  payload: unknown,
): ThreadExportSnapshot => ({
  ...snapshot,
  turnItems: snapshot.turnItems.map((item, at) => (at === index ? { ...item, payload } : item)),
});

const rotated = <A>(rows: ReadonlyArray<A>, by: number): ReadonlyArray<A> => [
  ...rows.slice(by % rows.length),
  ...rows.slice(0, by % rows.length),
];

it.layer(NodeCrypto.layerDigest)("ThreadExportFormat", (it) => {
  describe("canonical stream", () => {
    it.effect("is byte-identical for any row order, run after run", () =>
      Effect.gen(function* () {
        const base = yield* serialized(topLevel);
        const shuffled: ThreadExportSnapshot = {
          ...topLevel,
          providerThreads: topLevel.providerThreads.toReversed(),
          runs: topLevel.runs.toReversed(),
          messages: rotated(topLevel.messages, 3),
          turnItems: rotated(topLevel.turnItems.toReversed(), 4),
        };
        assert.deepStrictEqual((yield* serialized(shuffled)).bytes, base.bytes);
        assert.deepStrictEqual((yield* serialized(topLevel)).bytes, base.bytes);

        assert.isTrue(base.text.endsWith("\n"));
        assert.isFalse(base.text.includes("\n\n"));
        const records = recordsOf(base.lines);
        assert.deepStrictEqual(
          records.map((record) => record.recordType),
          [
            "header",
            ...topLevel.runs.map(() => "run"),
            ...topLevel.messages.map(() => "message"),
            ...topLevel.turnItems.map(() => "turn_item"),
          ],
        );
        assert.deepStrictEqual(
          records.flatMap((record) => (record.recordType === "run" ? [record.ordinal] : [])),
          [1, 2],
        );
        assert.deepStrictEqual(
          records.flatMap((record) =>
            record.recordType === "turn_item" ? [[record.runOrdinal, record.ordinal]] : [],
          ),
          topLevel.turnItems.map((item) => [item.ordinal <= 6 ? 1 : 2, item.ordinal]),
        );
      }),
    );

    it.effect("orders items without a run last and breaks ties by ID", () =>
      Effect.gen(function* () {
        const [first] = child.turnItems;
        if (first === undefined) return assert.fail("fixture has no turn items");
        const { lines } = yield* serialized({
          ...child,
          turnItems: [
            { ...first, turnItemId: "item:orphan", runId: "run:gone", ordinal: 1 },
            { ...first, turnItemId: "item:b", ordinal: 5 },
            { ...first, turnItemId: "item:no-run", runId: null, ordinal: 0 },
            { ...first, turnItemId: "item:a", ordinal: 5 },
          ],
        });
        assert.deepStrictEqual(
          recordsOf(lines)
            .filter((record) => record.recordType === "turn_item")
            .map((record) => [record.turnItemId, record.runOrdinal]),
          [
            ["item:a", 1],
            ["item:b", 1],
            ["item:no-run", null],
            ["item:orphan", null],
          ],
        );
      }),
    );

    it.effect("sorts every key by UTF-16 code unit and follows JSON.stringify", () =>
      Effect.gen(function* () {
        const stored =
          '{"b":1,"a":{"é":1,"z":[{"y":2,"x":1}],"Z":0,"10":"ten","9":"nine"},' +
          '"numbers":[1.0,-0,1e21,0.1,1e-7,123456789012345680000],' +
          '"text":"quote \\" slash / back \\\\ line \\n tab \\t bell \\u0007 sep \\u2028 é \\ud83d\\ude00",' +
          '"lone":"a\\ud800b\\udc00c","nothing":null}';
        const { lines } = yield* serialized(withItemPayload(child, 0, JSON.parse(stored)));
        const line = lines.find((entry) => entry.includes('"numbers"')) ?? "";
        assert.strictEqual(
          line.slice(line.indexOf('"payload":')),
          '"payload":{"a":{"10":"ten","9":"nine","Z":0,"z":[{"x":1,"y":2}],"é":1},"b":1,' +
            '"lone":"a\uFFFDb\uFFFDc","nothing":null,' +
            '"numbers":[1,0,1e+21,0.1,1e-7,123456789012345680000],' +
            '"text":"quote \\" slash / back \\\\ line \\n tab \\t bell \\u0007 sep \u2028 é 😀"},' +
            '"recordType":"turn_item","runId":"run:fixture-child:1","runOrdinal":1,' +
            '"status":"completed","turnItemId":"turn-item:run:fixture-child:1:1",' +
            '"type":"user_message","updatedAt":"2026-01-05T10:03:00.000Z"}',
        );
        assert.isFalse(/\\ud[89a-f]/i.test(lines.join("\n")));
        // The envelope is sorted the same way, so the header leads with `archivedAt`.
        assert.isTrue((lines[0] ?? "").startsWith('{"archivedAt":null,"createdAt":'));

        // UTF-16 order puts an astral character (a surrogate pair) before U+FFFD; code point
        // order would not.
        const astral = yield* serialized(withItemPayload(child, 0, { "\uFFFD": 2, "😀": 1 }));
        const astralLine = astral.lines.find((entry) => entry.includes("😀")) ?? "";
        assert.include(astralLine, '"payload":{"😀":1,"\uFFFD":2}');
      }),
    );

    it.effect("fails the thread on a number JSON cannot carry", () =>
      Effect.gen(function* () {
        const error = yield* serializeThreadExport(
          withItemPayload(topLevel, 2, JSON.parse('{"exitCode":1e999}')),
        ).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ThreadExportFormatError");
        assert.strictEqual(error.recordType, "turn_item");
        assert.strictEqual(error.category, "non_finite_number");
        // Exports are unredacted, so the error names the thread only by hash.
        assert.match(error.threadIdHash, /^[0-9a-f]{32}$/);
        assert.isFalse(error.message.includes(topLevel.thread.threadId));
        assert.isFalse(error.message.includes(topLevel.thread.title));
      }),
    );

    it.effect("fails the thread on keys that collide once made well-formed", () =>
      Effect.gen(function* () {
        const error = yield* serializeThreadExport(
          withItemPayload(child, 1, { nested: { "\uD800": 1, "\uDC00": 2 } }),
        ).pipe(Effect.flip);
        assert.deepStrictEqual([error.recordType, error.category], ["turn_item", "colliding_keys"]);
      }),
    );

    it.effect("fails the thread on a message without text", () =>
      Effect.gen(function* () {
        const [message] = child.messages;
        if (message === undefined) return assert.fail("fixture has no messages");
        const error = yield* serializeThreadExport({
          ...child,
          messages: [{ ...message, payload: { ...(message.payload as object), text: 42 } }],
        }).pipe(Effect.flip);
        assert.deepStrictEqual([error.recordType, error.category], ["message", "invalid_field"]);
      }),
    );

    it.effect("writes envelope instants as UTC milliseconds", () =>
      Effect.gen(function* () {
        const [run] = child.runs;
        const [message] = child.messages;
        if (run === undefined || message === undefined) return assert.fail("fixture is empty");
        const { lines } = yield* serialized({
          ...child,
          thread: { ...child.thread, createdAt: "2026-01-05T12:03:00+02:00" },
          runs: [
            {
              ...run,
              requestedAt: "2026-01-05T10:03:00Z",
              completedAt: "2026-01-05T10:05:00.123456Z",
            },
          ],
          messages: [{ ...message, createdAt: "2026-01-05T05:03:00.5-05:00" }],
        });
        const records = recordsOf(lines);
        assert.strictEqual(records[0]?.createdAt, "2026-01-05T10:03:00.000Z");
        assert.strictEqual(records[1]?.requestedAt, "2026-01-05T10:03:00.000Z");
        assert.strictEqual(records[1]?.completedAt, "2026-01-05T10:05:00.123Z");
        assert.strictEqual(records[2]?.createdAt, "2026-01-05T10:03:00.500Z");

        const error = yield* serializeThreadExport({
          ...child,
          messages: [{ ...message, updatedAt: "yesterday" }],
        }).pipe(Effect.flip);
        assert.deepStrictEqual(
          [error.recordType, error.category],
          ["message", "invalid_timestamp"],
        );
      }),
    );

    it.effect("writes absent envelope values as null and leaves view state out", () =>
      Effect.gen(function* () {
        const top = headerOf((yield* serialized(topLevel)).lines);
        assert.deepStrictEqual(Object.keys(top), [
          "archivedAt",
          "createdAt",
          "delegatedFrom",
          "deletedAt",
          "driver",
          "exportRevision",
          "lineage",
          "projectId",
          "projectName",
          "projectPath",
          "providerInstanceId",
          "providerThreads",
          "recordType",
          "schemaVersion",
          "settledAt",
          "settledOverride",
          "threadId",
          "title",
          "updatedAt",
          "worktreePath",
        ]);
        assert.strictEqual(top.schemaVersion, "s2code-thread-export.v1");
        assert.strictEqual(top.delegatedFrom, null);
        assert.strictEqual(top.driver, "opencode");
        assert.deepStrictEqual(top.lineage, {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: topLevel.thread.threadId,
          sideChat: false,
          workflowStep: null,
        });
        // The latest content instant (the settle), not the row's later visit-driven `updatedAt`.
        assert.strictEqual(top.updatedAt, "2026-01-05T10:30:00.000Z");

        const delegated = headerOf((yield* serialized(child)).lines);
        assert.deepStrictEqual(delegated.delegatedFrom, {
          environmentId: "environment-fixture-local",
          threadId: topLevel.thread.threadId,
          title: topLevel.thread.title,
        });
        assert.strictEqual(
          (delegated.lineage as Record<string, unknown>).relationshipToParent,
          "subagent",
        );

        const open = recordsOf((yield* serialized(unsettled)).lines);
        assert.strictEqual(open[0]?.settledAt, null);
        assert.strictEqual(open[0]?.settledOverride, null);
        assert.strictEqual(open[0]?.worktreePath, null);
        assert.strictEqual(open[1]?.completedAt, null);
        const providerThreads = open[0]?.providerThreads as ReadonlyArray<Record<string, unknown>>;
        assert.deepStrictEqual(
          providerThreads.map((entry) => entry.providerThreadId),
          providerThreads.map((entry) => entry.providerThreadId).toSorted(),
        );
        assert.deepStrictEqual(
          providerThreads.find((entry) => String(entry.providerThreadId).endsWith(":pending")),
          {
            providerThreadId: "provider-thread:fixture-unsettled:pending",
            driver: "codex",
            nativeId: "pending:run:fixture-unsettled:2",
          },
        );

        const bare = recordsOf(
          (yield* serialized({ ...unsettled, project: null, providerThreads: [] })).lines,
        );
        assert.strictEqual(bare[0]?.projectPath, null);
        assert.strictEqual(bare[0]?.projectName, null);
        assert.strictEqual(bare[0]?.driver, null);
        assert.strictEqual(bare[1]?.driver, null);
        assert.deepStrictEqual(bare[0]?.providerThreads, []);
      }),
    );

    it.effect("exports a capped tool output and its marker as stored", () =>
      Effect.gen(function* () {
        const capped = topLevel.turnItems.find((item) => item.ordinal === 9)?.payload as {
          readonly output: string;
        };
        assert.isTrue(capped.output.includes("of output not stored; storage cap"));
        const record = recordsOf((yield* serialized(topLevel)).lines).find(
          (entry) => entry.recordType === "turn_item" && entry.ordinal === 9,
        );
        assert.deepStrictEqual(record?.payload, capped);
      }),
    );
  });

  describe("exportRevision", () => {
    it.effect("is the SHA-256 of the stream with its own value zeroed", () =>
      Effect.gen(function* () {
        const digest = yield* Digest.Digest;
        const { text, exportRevision, lines } = yield* serialized(topLevel);
        assert.strictEqual(headerOf(lines).exportRevision, exportRevision);
        assert.strictEqual(text.split(exportRevision).length, 2);
        assert.strictEqual(
          yield* digest.digestHex(
            Digest.sha256,
            encoder.encode(text.replace(exportRevision, "0".repeat(64))),
          ),
          exportRevision,
        );
      }),
    );

    it.effect("changes with a body and not with view state", () =>
      Effect.gen(function* () {
        const base = yield* serialized(topLevel);
        const [message] = topLevel.messages;
        if (message === undefined) return assert.fail("fixture has no messages");

        const edited = yield* serialized({
          ...topLevel,
          messages: [
            { ...message, payload: { ...(message.payload as object), text: "Retry it twice." } },
            ...topLevel.messages.slice(1),
          ],
        });
        assert.notStrictEqual(edited.exportRevision, base.exportRevision);
        const output = topLevel.turnItems[2]?.payload as Record<string, unknown>;
        const reran = yield* serialized(
          withItemPayload(topLevel, 2, { ...output, output: `${String(output.output)}!` }),
        );
        assert.notStrictEqual(reran.exportRevision, base.exportRevision);

        const viewChanges: Record<string, Record<string, unknown>> = {
          visit: { lastVisitedAt: "2026-02-01T00:00:00.000Z", opens: { count: 9 } },
          pin: { pinnedAt: "2026-02-01T00:00:00.000Z", pinOrderKey: "a1" },
          snooze: {
            snoozedUntil: "2026-03-01T00:00:00.000Z",
            snoozedAt: "2026-02-01T00:00:00.000Z",
            lastSnoozeWakeAt: "2026-02-02T00:00:00.000Z",
          },
          order: { activeOrderKey: "z9", activeOrderAt: "2026-02-01T00:00:00.000Z" },
          "pull request sync": {
            linkedPullRequest: { number: 7, state: "open" },
            branchPullRequest: { number: 7, state: "open" },
            pullRequests: [{ number: 7 }],
          },
          issue: { issues: [{ id: "HARBOR-1" }] },
          share: { guestShare: { token: "fixture-share" } },
          touch: { updatedAt: "2026-02-01T00:00:00.000Z" },
        };
        for (const [name, change] of Object.entries(viewChanges)) {
          const changed = yield* serialized(withThreadPayload(topLevel, change));
          assert.deepStrictEqual(changed.bytes, base.bytes, name);
        }
      }),
    );
  });

  describe("guards", () => {
    it.effect("never exports from a row with an evicted stub", () =>
      Effect.gen(function* () {
        const stubbed = withItemPayload(topLevel, 2, {
          ...(topLevel.turnItems[2]?.payload as object),
          output: "first lines only",
          evicted: { exportRevision: "0".repeat(64) },
        });
        assert.strictEqual(threadExportEligibility(topLevel), "exportable");
        assert.strictEqual(threadExportEligibility(stubbed), "evicted_stub");
        assert.deepStrictEqual(yield* serializeThreadExport(stubbed), {
          _tag: "Skipped",
          reason: "evicted_stub",
        });

        const [message] = topLevel.messages;
        if (message === undefined) return assert.fail("fixture has no messages");
        const stubbedMessage: ThreadExportSnapshot = {
          ...topLevel,
          messages: [
            { ...message, payload: { ...(message.payload as object), text: "", evicted: true } },
            ...topLevel.messages.slice(1),
          ],
        };
        assert.strictEqual(threadExportEligibility(stubbedMessage), "evicted_stub");
      }),
    );

    it.effect("exports a deleted thread while it has content, and never its empty tombstone", () =>
      Effect.gen(function* () {
        const deleted: ThreadExportSnapshot = {
          ...topLevel,
          thread: { ...topLevel.thread, deletedAt: "2026-01-05T11:00:00.000Z" },
        };
        const header = headerOf((yield* serialized(deleted)).lines);
        assert.strictEqual(header.deletedAt, "2026-01-05T11:00:00.000Z");
        assert.strictEqual(header.updatedAt, "2026-01-05T11:00:00.000Z");

        const purged = { ...deleted, runs: [], messages: [], turnItems: [] };
        assert.strictEqual(threadExportEligibility(deleted), "exportable");
        assert.strictEqual(threadExportEligibility(purged), "purged_tombstone");
        assert.deepStrictEqual(yield* serializeThreadExport(purged), {
          _tag: "Skipped",
          reason: "purged_tombstone",
        });
      }),
    );
  });

  describe("file name", () => {
    it.effect("is a safe prefix plus a hash of the whole thread ID", () =>
      Effect.gen(function* () {
        const digest = yield* Digest.Digest;
        const hashOf = (threadId: string) =>
          Effect.map(digest.digestHex(Digest.sha256, encoder.encode(threadId)), (hex) =>
            hex.slice(0, 32),
          );
        const long = `thread:provider:claudeAgent:native-thread:${"segment%3A".repeat(30)}`;
        const cases: ReadonlyArray<readonly [threadId: string, prefix: string]> = [
          [topLevel.thread.threadId, topLevel.thread.threadId],
          [
            child.thread.threadId,
            "thread_delegated-task_command_3Amcp_3A019a0000_3Adelegate-task_3",
          ],
          ["Thread-ABC", "Thread-ABC"],
          ["thread-abc", "thread-abc"],
          [long, "thread_provider_claudeAgent_native-thread_segment_3Asegment_3Ase"],
          ["tråd/日本", "tr__d_______"],
          [".hidden.thread", "_hidden.thread"],
        ];
        const names = new Set<string>();
        for (const [threadId, prefix] of cases) {
          const name = yield* threadExportFileName(threadId);
          assert.strictEqual(name, `${prefix}__${yield* hashOf(threadId)}.jsonl.zst`);
          assert.match(name, /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
          assert.isAtMost(name.length, 108);
          names.add(name.toLowerCase());
        }
        assert.strictEqual(encoder.encode(long).length, 342);
        // Case-insensitive filesystems still keep `Thread-ABC` and `thread-abc` apart.
        assert.strictEqual(names.size, cases.length);

        const shared = "s".repeat(64);
        assert.notStrictEqual(
          yield* threadExportFileName(`${shared}:one`),
          yield* threadExportFileName(`${shared}:two`),
        );
        assert.strictEqual(
          (yield* serialized(child)).fileName,
          yield* threadExportFileName(child.thread.threadId),
        );
      }),
    );
  });
});
