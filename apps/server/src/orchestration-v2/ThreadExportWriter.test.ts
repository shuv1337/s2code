import * as NodeZlib from "node:zlib";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { removeStaleThreadExportTemp, writeThreadExport } from "./ThreadExportWriter.ts";

const FILE_NAME =
  "019a0000-0000-7000-8000-000000000001__0123456789abcdef0123456789abcdef.jsonl.zst";
const READABLE_PREFIX = "thread_acme-payroll-march-run";
const READABLE_FILE_NAME = `${READABLE_PREFIX}__0123456789abcdef0123456789abcdef.jsonl.zst`;
const encoder = new TextEncoder();

const unknownFailure = (method: string, path: string) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
    }),
  );

const stream = (label: string, lines: number) =>
  encoder.encode(
    Array.from({ length: lines }, (_, index) => `{"line":${index},"label":"${label}"}\n`).join(""),
  );

const modeOf = Effect.fn(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.stat(path)).mode & 0o777;
});

const transcripts = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-export-" });
  return path.join(stateDir, "transcripts");
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest))("ThreadExportWriter", (it) => {
  it.effect("publishes one owner-only, checksummed zstd frame", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const transcriptsDir = yield* transcripts;
      // Wider than allowed, as an earlier run or a restore could leave it.
      yield* fs.makeDirectory(transcriptsDir, { mode: 0o755 });
      yield* fs.chmod(transcriptsDir, 0o755);
      // Over two input chunks, so the frame spans several fed blocks.
      const bytes = stream("first", 90_000);
      assert.isAbove(bytes.length, 2 * (1 << 20));

      const written = yield* writeThreadExport({ transcriptsDir, fileName: FILE_NAME, bytes });

      const filePath = path.join(transcriptsDir, FILE_NAME);
      const file = yield* fs.readFile(filePath);
      assert.strictEqual(yield* modeOf(transcriptsDir), 0o700);
      assert.strictEqual(yield* modeOf(filePath), 0o600);
      assert.strictEqual(yield* modeOf(path.join(transcriptsDir, ".tmp")), 0o700);
      assert.deepStrictEqual(yield* fs.readDirectory(path.join(transcriptsDir, ".tmp")), []);
      assert.strictEqual(written.compressedBytes, file.length);
      assert.strictEqual(written.exportSha256, yield* digest.digestHex(Digest.sha256, file));

      // One frame: the magic number, then a header whose checksum bit is set.
      assert.deepStrictEqual([...file.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd]);
      assert.strictEqual((file[4] ?? 0) & 0x04, 0x04);
      assert.deepStrictEqual(new Uint8Array(NodeZlib.zstdDecompressSync(file)), bytes);
      const damaged = Uint8Array.from(file);
      const middle = damaged.length >> 1;
      damaged[middle] = (damaged[middle] ?? 0) ^ 0xff;
      assert.throws(() => NodeZlib.zstdDecompressSync(damaged));

      const again = yield* writeThreadExport({ transcriptsDir, fileName: FILE_NAME, bytes });
      assert.strictEqual(again.exportSha256, written.exportSha256);
    }),
  );

  it.effect("keeps the old export whole when publishing fails before the rename", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const transcriptsDir = yield* transcripts;
      const first = stream("first", 200);
      yield* writeThreadExport({ transcriptsDir, fileName: FILE_NAME, bytes: first });

      const failingRename: FileSystem.FileSystem = {
        ...fs,
        rename: (from) => unknownFailure("rename", from),
      };
      const error = yield* writeThreadExport({
        transcriptsDir,
        fileName: FILE_NAME,
        bytes: stream("second", 200),
      }).pipe(Effect.provideService(FileSystem.FileSystem, failingRename), Effect.flip);

      assert.strictEqual(error._tag, "ThreadExportWriteError");
      assert.strictEqual(error.operation, "publish");
      assert.deepStrictEqual((yield* fs.readDirectory(transcriptsDir)).toSorted(), [
        ".tmp",
        FILE_NAME,
      ]);
      assert.deepStrictEqual(yield* fs.readDirectory(path.join(transcriptsDir, ".tmp")), []);
      assert.deepStrictEqual(
        new Uint8Array(
          NodeZlib.zstdDecompressSync(yield* fs.readFile(path.join(transcriptsDir, FILE_NAME))),
        ),
        first,
      );
    }),
  );

  it.effect("keeps paths and thread names out of its errors and logs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const transcriptsDir = yield* transcripts;
      const logged: Array<string> = [];
      const logger = Logger.make(({ message, cause }) => {
        logged.push(JSON.stringify(message), Cause.pretty(cause));
      });
      const failing: FileSystem.FileSystem = {
        ...fs,
        rename: (from) => unknownFailure("rename", from),
        remove: (path) => unknownFailure("remove", path),
      };

      const error = yield* writeThreadExport({
        transcriptsDir,
        fileName: READABLE_FILE_NAME,
        bytes: stream("secret", 20),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, failing),
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        Effect.flip,
      );

      assert.deepStrictEqual(
        { operation: error.operation, reason: error.reason, threadIdHash: error.threadIdHash },
        {
          operation: "publish",
          reason: "Unknown",
          threadIdHash: "0123456789abcdef0123456789abcdef",
        },
      );
      assert.isAbove(logged.length, 0);
      for (const text of [JSON.stringify(error), String(error), error.message, ...logged]) {
        assert.notInclude(text, READABLE_PREFIX);
        assert.notInclude(text, transcriptsDir);
      }
    }),
  );

  it.effect("refuses any name the file name rule cannot produce, before touching the disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-export-" });
      const transcriptsDir = path.join(root, "state", "transcripts");
      const hash = "0123456789abcdef0123456789abcdef";
      for (const fileName of [
        "../../escaped.jsonl.zst",
        `../../escaped__${hash}.jsonl.zst`,
        `nested/name__${hash}.jsonl.zst`,
        `nested\\name__${hash}.jsonl.zst`,
        `..__${hash}x.jsonl.zst`,
        `.hidden__${hash}.jsonl.zst`,
        `${"a".repeat(65)}__${hash}.jsonl.zst`,
        `name__${hash.toUpperCase()}.jsonl.zst`,
        `name__${hash}.jsonl`,
      ]) {
        const error = yield* writeThreadExport({
          transcriptsDir,
          fileName,
          bytes: stream("escaped", 5),
        }).pipe(Effect.flip);
        assert.deepStrictEqual(
          [error.operation, error.reason, error.threadIdHash],
          ["validate", "invalid_file_name", undefined],
          fileName,
        );
      }
      assert.deepStrictEqual(yield* fs.readDirectory(root, { recursive: true }), []);
    }),
  );

  it.effect("removes what a crashed writer left under .tmp and nothing else", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const transcriptsDir = yield* transcripts;
      assert.strictEqual(yield* removeStaleThreadExportTemp(transcriptsDir), 0);

      yield* writeThreadExport({ transcriptsDir, fileName: FILE_NAME, bytes: stream("kept", 5) });
      const tempRoot = path.join(transcriptsDir, ".tmp");
      yield* fs.makeDirectory(path.join(tempRoot, "export-crashed"));
      yield* fs.writeFile(path.join(tempRoot, "export-crashed", FILE_NAME), stream("part", 1));
      yield* fs.writeFile(path.join(tempRoot, "stray.partial"), stream("part", 1));

      assert.strictEqual(yield* removeStaleThreadExportTemp(transcriptsDir), 2);
      assert.deepStrictEqual(yield* fs.readDirectory(tempRoot), []);
      assert.deepStrictEqual((yield* fs.readDirectory(transcriptsDir)).toSorted(), [
        ".tmp",
        FILE_NAME,
      ]);
    }),
  );
});
