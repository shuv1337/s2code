import * as NodeZlib from "node:zlib";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { threadIdHashOfExportFileName } from "./ThreadExportFormat.ts";

// The frame is part of the cross-repo contract: one frame, level 3, checksum on, one thread, no
// dictionary, and fixed input chunks so equal input gives equal blocks.
const ZSTD_LEVEL = 3;
const INPUT_CHUNK_BYTES = 1 << 20;
const OWNER_ONLY_DIRECTORY = 0o700;
const OWNER_ONLY_FILE = 0o600;
const TEMP_DIRECTORY = ".tmp";

/**
 * Holds no cause: a platform error carries the path, and an export's file name starts with the
 * readable thread ID. `reason` is the error's category, never its text.
 */
export class ThreadExportWriteError extends Schema.TaggedError<ThreadExportWriteError>()(
  "ThreadExportWriteError",
  {
    operation: Schema.Literals(["validate", "compress", "prepare", "write", "publish", "clean"]),
    reason: Schema.String,
    threadIdHash: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return `Could not ${this.operation} a thread export: ${this.reason}.`;
  }
}

const platformReason = (error: PlatformError.PlatformError) => error.reason._tag;

const logSanitized = (message: string, error: PlatformError.PlatformError) =>
  Effect.logWarning(message).pipe(Effect.annotateLogs({ reason: platformReason(error) }));

export interface WrittenThreadExport {
  /** SHA-256 of the published file, which is what a reader fingerprints. */
  readonly exportSha256: string;
  readonly compressedBytes: number;
}

export const compressThreadExport = Effect.fn("ThreadExportWriter.compress")(function* (
  bytes: Uint8Array,
) {
  return yield* Effect.callback<Uint8Array, ThreadExportWriteError>((resume) => {
    const stream = NodeZlib.createZstdCompress({
      params: {
        [NodeZlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
        [NodeZlib.constants.ZSTD_c_checksumFlag]: 1,
        [NodeZlib.constants.ZSTD_c_nbWorkers]: 0,
      },
    });
    const frame: Array<Uint8Array> = [];
    stream.on("data", (chunk: Uint8Array) => frame.push(chunk));
    stream.once("error", (error: NodeJS.ErrnoException) =>
      resume(
        Effect.fail(
          new ThreadExportWriteError({ operation: "compress", reason: error.code ?? "zstd" }),
        ),
      ),
    );
    stream.once("end", () => resume(Effect.succeed(Buffer.concat(frame))));
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK_BYTES) {
      stream.write(bytes.subarray(offset, offset + INPUT_CHUNK_BYTES));
    }
    stream.end();
    return Effect.sync(() => stream.destroy());
  });
});

const tempRootOf = (path: Path.Path, transcriptsDir: string) =>
  path.join(transcriptsDir, TEMP_DIRECTORY);

/**
 * Publishes one thread's export so a reader sees the whole old file or the whole new one. The
 * file is owner-only from creation because exports are unredacted.
 */
export const writeThreadExport = Effect.fn("ThreadExportWriter.write")(function* (input: {
  readonly transcriptsDir: string;
  readonly fileName: string;
  /** The uncompressed canonical stream. */
  readonly bytes: Uint8Array;
}) {
  // Before anything touches the disk: any other name could leave `transcripts/`.
  const threadIdHash = threadIdHashOfExportFileName(input.fileName);
  if (threadIdHash === undefined) {
    return yield* new ThreadExportWriteError({
      operation: "validate",
      reason: "invalid_file_name",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const posix = (yield* HostProcess.Platform) !== "win32";
  const failed =
    (operation: ThreadExportWriteError["operation"]) =>
    <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
      Effect.mapError(
        effect,
        (error) =>
          new ThreadExportWriteError({ operation, reason: platformReason(error), threadIdHash }),
      );

  const compressed = yield* compressThreadExport(input.bytes).pipe(
    Effect.mapError(
      (error) =>
        new ThreadExportWriteError({
          operation: error.operation,
          reason: error.reason,
          threadIdHash,
        }),
    ),
  );
  const exportSha256 = yield* digest.digestHex(Digest.sha256, compressed);
  const tempRoot = tempRootOf(path, input.transcriptsDir);
  // chmod, since the umask narrows a creation mode and an earlier run may have left a wider one.
  const ownerOnlyDirectory = (directory: string) =>
    fs
      .makeDirectory(directory, { recursive: true, mode: OWNER_ONLY_DIRECTORY })
      .pipe(Effect.andThen(posix ? fs.chmod(directory, OWNER_ONLY_DIRECTORY) : Effect.void));
  yield* ownerOnlyDirectory(input.transcriptsDir).pipe(
    Effect.andThen(ownerOnlyDirectory(tempRoot)),
    failed("prepare"),
  );

  yield* Effect.scoped(
    Effect.gen(function* () {
      // Its own folder, so two writers of one thread never share a partial file.
      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ directory: tempRoot, prefix: "export-" }),
        (directory) =>
          fs
            .remove(directory, { recursive: true })
            .pipe(
              Effect.catch((error) =>
                logSanitized("Could not remove a thread export's temporary folder.", error),
              ),
            ),
      ).pipe(failed("prepare"));
      const tempPath = path.join(tempDirectory, input.fileName);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tempPath, { flag: "wx", mode: OWNER_ONLY_FILE });
          if (posix) yield* fs.chmod(tempPath, OWNER_ONLY_FILE);
          yield* file.writeAll(compressed);
          // Without the sync, a crash soon after the rename can leave the export empty.
          yield* file.sync;
        }),
      ).pipe(failed("write"));
      yield* fs
        .rename(tempPath, path.join(input.transcriptsDir, input.fileName))
        .pipe(failed("publish"));
    }),
  );
  // Persists the rename. The export is already in place, so a failure here is not a failed write.
  if (posix) {
    yield* fs.open(input.transcriptsDir, { flag: "r" }).pipe(
      Effect.flatMap((directory) => directory.sync),
      Effect.scoped,
      Effect.catch((error) => logSanitized("Could not sync the transcripts folder.", error)),
    );
  }
  return { exportSha256, compressedBytes: compressed.length } satisfies WrittenThreadExport;
});

/**
 * Removes what a crashed writer left under `.tmp/`, returning how many entries went. Run it at
 * start, before any export: it cannot tell a stale partial file from one being written.
 */
export const removeStaleThreadExportTemp = Effect.fn("ThreadExportWriter.removeStaleTemp")(
  function* (transcriptsDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempRoot = tempRootOf(path, transcriptsDir);
    const entries = yield* fs.readDirectory(tempRoot).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<ReadonlyArray<string>>([]),
      ),
      Effect.mapError(
        (error) =>
          new ThreadExportWriteError({ operation: "clean", reason: platformReason(error) }),
      ),
    );
    yield* Effect.forEach(
      entries,
      (entry) =>
        fs
          .remove(path.join(tempRoot, entry), { recursive: true, force: true })
          .pipe(
            Effect.mapError(
              (error) =>
                new ThreadExportWriteError({ operation: "clean", reason: platformReason(error) }),
            ),
          ),
      { discard: true },
    );
    return entries.length;
  },
);
