// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest is one-shot; a decompressed export may not fit in memory.
import * as NodeCrypto from "node:crypto";
import * as NodeZlib from "node:zlib";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  THREAD_EXPORT_DIRECTORY,
  THREAD_EXPORT_SCHEMA_VERSION,
  threadExportFileName,
  threadIdHashOfExportFileName,
  zeroThreadExportRevision,
} from "./ThreadExportFormat.ts";

const READ_CHUNK_BYTES = 1 << 20;
// The session indexer refuses longer lines too, so no reader of an export accepts one.
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const NEWLINE = 0x0a;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;
const ZSTD_CHECKSUM_FLAG = 0x04;

const ThreadExportReadReason = Schema.Literals([
  "invalid_thread_id",
  "missing",
  /** A link or anything else that is not the plain file or folder an export writer makes. */
  "unsafe_path",
  "unreadable",
  "sha256_mismatch",
  "corrupt",
  "line_too_long",
  "unsupported_header",
  "thread_mismatch",
  "revision_mismatch",
]);
type ThreadExportReadReason = typeof ThreadExportReadReason.Type;

/** Holds no cause, as `ThreadExportWriteError`: paths and parse errors quote unredacted text. */
export class ThreadExportReadError extends Schema.TaggedError<ThreadExportReadError>()(
  "ThreadExportReadError",
  { reason: ThreadExportReadReason, threadIdHash: Schema.optionalKey(Schema.String) },
) {
  override get message(): string {
    return `Could not read a thread export: ${this.reason}.`;
  }
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isHeader = Schema.is(
  Schema.Struct({
    recordType: Schema.Literal("header"),
    schemaVersion: Schema.Literal(THREAD_EXPORT_SCHEMA_VERSION),
    threadId: Schema.String,
    exportRevision: Schema.String,
  }),
);
const isTurnItem = Schema.is(
  Schema.Struct({
    recordType: Schema.Literal("turn_item"),
    turnItemId: Schema.String,
    payload: Schema.Unknown,
  }),
);

const decodeUtf8 = Option.liftThrowable((bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
);

interface ThreadExportSource {
  /** The server's own state folder. The rest of the path comes only from the thread ID. */
  readonly stateDir: string;
  readonly threadId: string;
  readonly exportRevision: string;
}

/**
 * The compressed file, held whole so that what was hashed is what gets parsed even if the
 * exporter publishes a new file meanwhile.
 */
const loadThreadExport = Effect.fn("ThreadExportReader.load")(function* (
  source: Pick<ThreadExportSource, "stateDir" | "threadId">,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const posix = (yield* HostProcess.Platform) !== "win32";
  const fileName = yield* threadExportFileName(source.threadId);
  const threadIdHash = threadIdHashOfExportFileName(fileName);
  if (threadIdHash === undefined) {
    return yield* new ThreadExportReadError({ reason: "invalid_thread_id" });
  }
  const fail = (reason: ThreadExportReadReason) =>
    new ThreadExportReadError({ reason, threadIdHash });
  const unreadable = (error: PlatformError.PlatformError) =>
    fail(error.reason._tag === "NotFound" ? "missing" : "unreadable");

  const transcriptsDir = path.join(source.stateDir, THREAD_EXPORT_DIRECTORY);
  const filePath = path.join(transcriptsDir, fileName);
  const folder = yield* fs.lstat(transcriptsDir).pipe(Effect.mapError(unreadable));
  if (folder.type !== "Directory") return yield* fail("unsafe_path");
  const entry = yield* fs.lstat(filePath).pipe(Effect.mapError(unreadable));
  if (entry.type !== "File") return yield* fail("unsafe_path");

  const hash = NodeCrypto.createHash("sha256");
  const chunks: Array<Uint8Array> = [];
  let compressedBytes = 0;
  yield* Effect.scoped(
    Effect.gen(function* () {
      // Windows cannot refuse a link at open, so there the check above is the only one.
      const file = yield* fs.open(filePath, { flag: "r", ...(posix ? { noFollow: true } : {}) });
      while (true) {
        const chunk = yield* file.readAlloc(READ_CHUNK_BYTES);
        if (Option.isNone(chunk)) return;
        hash.update(chunk.value);
        chunks.push(chunk.value);
        compressedBytes += chunk.value.byteLength;
      }
    }),
  ).pipe(Effect.mapError(unreadable));

  const head = chunks[0] ?? new Uint8Array();
  // Without the frame checksum zstd accepts damaged content, and the writer always sets it.
  if (
    ZSTD_MAGIC.some((byte, index) => head[index] !== byte) ||
    ((head[ZSTD_MAGIC.length] ?? 0) & ZSTD_CHECKSUM_FLAG) === 0
  ) {
    return yield* fail("corrupt");
  }
  return { filePath, chunks, compressedBytes, exportSha256: hash.digest("hex"), fail };
});

type LoadedThreadExport = Effect.Success<ReturnType<typeof loadThreadExport>>;

/**
 * Hands each line to `onLine`, first checking the header against the thread and revision the
 * caller expects. Holds one line at a time; `onLine` returns false to stop early.
 */
const scanThreadExport = Effect.fn("ThreadExportReader.scan")(function* (
  source: ThreadExportSource,
  { chunks, fail }: LoadedThreadExport,
  onLine: (line: string, index: number) => Effect.Effect<boolean, ThreadExportReadError>,
) {
  let pending: Array<Uint8Array> = [];
  let pendingBytes = 0;
  let index = 0;
  let stopped = false;

  // Untraced: it runs for every line inside the scan's span.
  const takeLine = Effect.fnUntraced(function* (bytes: Uint8Array) {
    const line = decodeUtf8(bytes);
    if (Option.isNone(line)) return yield* fail("corrupt");
    if (index === 0) {
      const header = parseJson(line.value);
      if (Option.isNone(header)) return yield* fail("corrupt");
      if (!isHeader(header.value)) return yield* fail("unsupported_header");
      if (header.value.threadId !== source.threadId) return yield* fail("thread_mismatch");
      if (header.value.exportRevision !== source.exportRevision) {
        return yield* fail("revision_mismatch");
      }
    }
    const more = yield* onLine(line.value, index);
    index += 1;
    return more;
  });

  // Untraced: it runs for every decompressed chunk inside the scan's span.
  const takeChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, start);
      const end = newline === -1 ? chunk.length : newline;
      pending.push(chunk.subarray(start, end));
      pendingBytes += end - start;
      if (pendingBytes > MAX_LINE_BYTES) return yield* fail("line_too_long");
      if (newline === -1) return true;
      const bytes = Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      start = newline + 1;
      if (!(yield* takeLine(bytes))) {
        stopped = true;
        return false;
      }
    }
    return true;
  });

  yield* Stream.fromIterable(chunks).pipe(
    NodeStream.pipeThroughSimple(() => NodeZlib.createZstdDecompress()),
    Stream.mapError(() => fail("corrupt")),
    Stream.runForEachWhile(takeChunk),
  );
  // Every line ends in a newline, so leftover bytes or no header at all mean a cut stream.
  if (!stopped && (pendingBytes > 0 || index === 0)) return yield* fail("corrupt");
});

export interface VerifiedThreadExport {
  readonly filePath: string;
  /** SHA-256 of the compressed file as read here, which is what the archive is asked about. */
  readonly exportSha256: string;
  readonly compressedBytes: number;
}

/**
 * Proves the thread's export on disk holds exactly `exportRevision`: its header names the thread
 * and revision, and the whole stream hashes to that revision, so every record in it is the one
 * the caller's own snapshot serialized.
 */
export const verifyThreadExport = Effect.fn("ThreadExportReader.verify")(function* (
  source: ThreadExportSource,
) {
  const loaded = yield* loadThreadExport(source);
  const hash = NodeCrypto.createHash("sha256");
  yield* scanThreadExport(source, loaded, (line, index) =>
    Effect.sync(() => {
      hash.update(index === 0 ? zeroThreadExportRevision(line, source.exportRevision) : line);
      hash.update("\n");
      return true;
    }),
  );
  if (hash.digest("hex") !== source.exportRevision) return yield* loaded.fail("corrupt");
  const { filePath, exportSha256, compressedBytes } = loaded;
  return { filePath, exportSha256, compressedBytes } satisfies VerifiedThreadExport;
});

/**
 * The exported payloads of the named turn items; an ID the export lacks is absent. The file must
 * still hash to `exportSha256`, recorded when it was verified, so nothing else is trusted.
 * Memory is bounded by the payloads asked for, so ask for many items in batches.
 */
export const readThreadExportTurnItems = Effect.fn("ThreadExportReader.readTurnItems")(function* (
  source: ThreadExportSource & {
    readonly exportSha256: string;
    readonly turnItemIds: ReadonlySet<string>;
  },
) {
  const found = new Map<string, unknown>();
  const loaded = yield* loadThreadExport(source);
  if (loaded.exportSha256 !== source.exportSha256) return yield* loaded.fail("sha256_mismatch");
  yield* scanThreadExport(source, loaded, (line, index) =>
    Effect.suspend(() => {
      if (index === 0) return Effect.succeed(source.turnItemIds.size > 0);
      const record = parseJson(line);
      if (Option.isNone(record)) return Effect.fail(loaded.fail("corrupt"));
      if (isTurnItem(record.value) && source.turnItemIds.has(record.value.turnItemId)) {
        found.set(record.value.turnItemId, record.value.payload);
      }
      return Effect.succeed(found.size < source.turnItemIds.size);
    }),
  );
  return found as ReadonlyMap<string, unknown>;
});
