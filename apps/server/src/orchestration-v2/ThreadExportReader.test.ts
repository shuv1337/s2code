import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { threadExportFixtureSnapshots } from "../../testkit/ThreadExportFixture.ts";
import { makeEvictedTurnItemStub, restoreEvictedTurnItem } from "./ThreadBodyStub.ts";
import { serializeThreadExport, type ThreadExportSnapshot } from "./ThreadExportFormat.ts";
import { readThreadExportTurnItems, verifyThreadExport } from "./ThreadExportReader.ts";
import { compressThreadExport, writeThreadExport } from "./ThreadExportWriter.ts";

const { topLevel, child } = threadExportFixtureSnapshots;
const threadId = topLevel.thread.threadId;
const ZERO = "0".repeat(64);

const serialized = Effect.fn(function* (snapshot: ThreadExportSnapshot) {
  const result = yield* serializeThreadExport(snapshot);
  return result._tag === "Serialized" ? result : assert.fail(`skipped: ${result.reason}`);
});

/** A state folder holding the fixture's top-level thread, as the exporter publishes it. */
const published = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-export-reader-" });
  const stateDir = path.join(root, "state");
  const transcriptsDir = path.join(stateDir, "transcripts");
  const { bytes, fileName, exportRevision } = yield* serialized(topLevel);
  const { exportSha256 } = yield* writeThreadExport({ transcriptsDir, fileName, bytes });
  return {
    root,
    transcriptsDir,
    filePath: path.join(transcriptsDir, fileName),
    bytes,
    exportSha256,
    source: { stateDir, threadId, exportRevision },
  };
});

const layerTest = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest);

it.layer(layerTest)("ThreadExportReader", (it) => {
  it.effect("evicts and restores every fixture body to the same rows and revision", () =>
    Effect.gen(function* () {
      const { source, exportSha256, filePath } = yield* published;
      const verified = yield* verifyThreadExport(source);
      assert.deepStrictEqual([verified.filePath, verified.exportSha256], [filePath, exportSha256]);

      const evicted: ThreadExportSnapshot = {
        ...topLevel,
        turnItems: topLevel.turnItems.map((item) => ({
          ...item,
          payload: Option.getOrElse(
            makeEvictedTurnItemStub(item.payload, {
              exportSha256,
              exportRevision: source.exportRevision,
              evictedAt: "2026-02-05T00:00:00.000Z",
            }),
            () => item.payload,
          ),
        })),
      };
      const stubbed = evicted.turnItems.filter((item) =>
        Object.hasOwn(item.payload as object, "evicted"),
      );
      assert.deepStrictEqual(
        stubbed.map((item) => [item.ordinal, item.type]),
        [
          [2, "reasoning"],
          [3, "command_execution"],
          [8, "dynamic_tool"],
          [9, "dynamic_tool"],
        ],
      );
      // The full copy cannot be overwritten while a stub stands in for a body.
      assert.deepStrictEqual(yield* serializeThreadExport(evicted), {
        _tag: "Skipped",
        reason: "evicted_stub",
      });

      const archived = yield* readThreadExportTurnItems({
        ...source,
        exportSha256,
        turnItemIds: new Set([...stubbed.map((item) => item.turnItemId), "turn-item:unknown"]),
      });
      assert.deepStrictEqual(
        [...archived.keys()].toSorted(),
        stubbed.map((item) => item.turnItemId).toSorted(),
      );
      const restored: ThreadExportSnapshot = {
        ...evicted,
        turnItems: evicted.turnItems.map((item) => ({
          ...item,
          payload: Option.getOrElse(
            restoreEvictedTurnItem(item.payload, archived.get(item.turnItemId), {
              exportSha256,
              exportRevision: source.exportRevision,
            }),
            () => item.payload,
          ),
        })),
      };
      assert.deepStrictEqual(restored, topLevel);
      assert.strictEqual((yield* serialized(restored)).exportRevision, source.exportRevision);
    }),
  );

  it.effect("refuses an export that is not the thread's own verified one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { source, bytes, filePath, exportSha256 } = yield* published;
      const text = new TextDecoder().decode(bytes);
      const zstd = (contents: string) => compressThreadExport(new TextEncoder().encode(contents));
      const good = yield* fs.readFile(filePath);
      const flipped = Uint8Array.from(good);
      // The last four bytes are the frame's checksum.
      flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 0xff;
      const other = yield* serialized(child);

      const changedBody = yield* zstd(text.replace("pnpm test", "pnpm rest"));
      const turnItemIds = new Set(["turn-item:run:fixture-top-level:1:3"]);
      const lookup = readThreadExportTurnItems({ ...source, exportSha256, turnItemIds });

      const cases: ReadonlyArray<readonly [reason: string, file: Uint8Array]> = [
        ["corrupt", flipped],
        ["corrupt", good.subarray(0, good.length >> 1)],
        ["corrupt", new Uint8Array()],
        // The decoder accepts all of these: bytes after the frame, near or far, or an empty second frame.
        ["corrupt", Buffer.concat([good, Buffer.from("garbage")])],
        ["corrupt", Buffer.concat([good, new Uint8Array(3 * 1024 * 1024)])],
        ["corrupt", Buffer.concat([good, yield* compressThreadExport(new Uint8Array())])],
        // No frame checksum, so damage inside it could go unnoticed.
        ["corrupt", NodeZlib.zstdCompressSync(bytes)],
        // A body changed under an untouched header.
        ["corrupt", changedBody],
        ["corrupt", yield* zstd(text.slice(0, -1))],
        ["unsupported_header", yield* zstd(text.replace("export.v1", "export.v2"))],
        ["thread_mismatch", yield* compressThreadExport(other.bytes)],
        ["revision_mismatch", yield* zstd(text.replace(source.exportRevision, ZERO))],
        ["line_too_long", yield* zstd(`${"x".repeat(32 * 1024 * 1024 + 1)}\n`)],
      ];
      for (const [reason, file] of cases) {
        yield* fs.writeFile(filePath, file);
        const error = yield* Effect.flip(verifyThreadExport(source));
        assert.strictEqual(error.reason, reason);
        assert.notInclude(JSON.stringify(error), threadId);
        yield* Effect.flip(lookup);
      }

      // A whole export of the same thread and revision still is not the file that was verified.
      yield* fs.writeFile(filePath, changedBody);
      assert.strictEqual((yield* Effect.flip(lookup)).reason, "sha256_mismatch");

      yield* fs.truncate(filePath, 256 * 1024 * 1024 + 1);
      assert.strictEqual((yield* Effect.flip(verifyThreadExport(source))).reason, "too_large");

      yield* fs.writeFile(filePath, good);
      const stale = yield* Effect.flip(verifyThreadExport({ ...source, exportRevision: ZERO }));
      assert.strictEqual(stale.reason, "revision_mismatch");
    }),
  );

  it.effect("reads only the plain file the thread's ID names inside the state folder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, source, transcriptsDir, filePath } = yield* published;
      const reasonOf = (from: typeof source) =>
        Effect.map(Effect.flip(verifyThreadExport(from)), (error) => error.reason);

      // A thread ID that spells a path still names a file inside `transcripts/`.
      const escaping = `../../${path.basename(root)}/outside`;
      const outside = path.join(root, "outside");
      yield* fs.copyFile(filePath, outside);
      assert.strictEqual(yield* reasonOf({ ...source, threadId: escaping }), "missing");
      assert.strictEqual(yield* reasonOf({ ...source, threadId: "" }), "invalid_thread_id");

      yield* fs.remove(filePath);
      yield* fs.symlink(outside, filePath);
      assert.strictEqual(yield* reasonOf(source), "unsafe_path");

      yield* fs.remove(filePath);
      yield* fs.copyFile(outside, filePath);
      const moved = path.join(root, "moved");
      yield* fs.rename(transcriptsDir, moved);
      yield* fs.symlink(moved, transcriptsDir);
      assert.strictEqual(yield* reasonOf(source), "unsafe_path");
    }),
  );
});
