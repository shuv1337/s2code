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
// Over ten times the largest export seen; past it a thread is left alone rather than read.
const MAX_COMPRESSED_BYTES = 256 * 1024 * 1024;
const NEWLINE = 0x0a;
const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_CHECKSUM_BYTES = 4;

const ThreadExportReadReason = Schema.Literals([
  "invalid_thread_id",
  "missing",
  /** A link or anything else that is not the plain file or folder an export writer makes. */
  "unsafe_path",
  "unreadable",
  "too_large",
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

const isThreadExportReadError = Schema.is(ThreadExportReadError);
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
 * Follows the compressed bytes through the one checksummed frame the writer makes (RFC 8878).
 * The decoder ignores bytes after a frame and decodes a second one, so it cannot tell.
 * `accept` returns false once the bytes stop being that frame.
 */
function makeFrameCheck() {
  let header: Array<number> = [];
  let expected: "frame" | "block" | "end" = "frame";
  let skip = 0;

  const readHeader = (): boolean => {
    if (expected === "frame") {
      const [a = 0, b = 0, c = 0, d = 0, descriptor = 0] = header;
      const checksum = (descriptor & 0x04) !== 0;
      const dictionary = (descriptor & 0x03) !== 0;
      if ((a | (b << 8) | (c << 16) | (d << 24)) >>> 0 !== ZSTD_MAGIC) return false;
      if (!checksum || dictionary) return false;
      const singleSegment = (descriptor & 0x20) !== 0;
      const sizeFlag = descriptor >>> 6;
      skip = (singleSegment ? 0 : 1) + (sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag);
      expected = "block";
      return true;
    }
    const [a = 0, b = 0, c = 0] = header;
    const block = a | (b << 8) | (c << 16);
    const type = (block >>> 1) & 3;
    if (type === 3) return false;
    // A run-length block stores one byte, whatever size it expands to.
    skip = type === 1 ? 1 : block >>> 3;
    if ((block & 1) === 1) {
      skip += ZSTD_CHECKSUM_BYTES;
      expected = "end";
    }
    return true;
  };

  return {
    accept: (chunk: Uint8Array): boolean => {
      let at = 0;
      while (at < chunk.length) {
        if (skip > 0) {
          const step = Math.min(skip, chunk.length - at);
          skip -= step;
          at += step;
          continue;
        }
        if (expected === "end") return false;
        header.push(chunk[at] ?? 0);
        at += 1;
        if (header.length < (expected === "frame" ? 5 : 3)) continue;
        if (!readHeader()) return false;
        header = [];
      }
      return true;
    },
    isComplete: () => expected === "end" && skip === 0,
  };
}

export interface ThreadExportFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint | null;
  readonly size: number;
}

export const sameThreadExportFileIdentity = (
  left: ThreadExportFileIdentity,
  right: ThreadExportFileIdentity,
): boolean => left.dev === right.dev && left.ino === right.ino && left.size === right.size;

const fileIdentityOf = (info: FileSystem.File.Info): Option.Option<ThreadExportFileIdentity> =>
  info.type === "File"
    ? Option.some({
        dev: info.dev,
        ino: Option.match(info.ino, {
          onNone: () => null,
          onSome: (ino) => ino,
        }),
        size: Number(info.size),
      })
    : Option.none();

export const readThreadExportFileIdentity = Effect.fn("ThreadExportReader.identity")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(filePath).pipe(
    Effect.map(fileIdentityOf),
    Effect.catchCause(() => Effect.succeed(Option.none<ThreadExportFileIdentity>())),
  );
});

/**
 * Hands each line to `onLine`, first checking the header against the thread and revision the
 * caller expects. One pass over one open file hashes the very bytes it decodes, holding a line at
 * a time, so trust nothing from `onLine` until this returns and the digest is the expected one.
 */
const scanThreadExport = Effect.fn("ThreadExportReader.scan")(function* (
  source: ThreadExportSource,
  onLine: (
    line: string,
    index: number,
    fail: (reason: ThreadExportReadReason) => ThreadExportReadError,
  ) => Effect.Effect<void, ThreadExportReadError>,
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
  // Windows cannot refuse a link at open, so there the check above is the only one.
  const file = yield* fs
    .open(filePath, { flag: "r", ...(posix ? { noFollow: true } : {}) })
    .pipe(Effect.mapError(unreadable));
  const opened = yield* file.stat.pipe(Effect.mapError(unreadable));
  if (opened.size > MAX_COMPRESSED_BYTES) return yield* fail("too_large");
  const fileIdentity = Option.getOrUndefined(fileIdentityOf(opened));
  if (fileIdentity === undefined) return yield* fail("unsafe_path");

  const hash = NodeCrypto.createHash("sha256");
  const frame = makeFrameCheck();
  let compressedBytes = 0;
  // Uninterruptible, so a chunk taken from the file is always counted: the decoder can finish, and
  // interrupt its input, before the end of the file.
  const nextChunk = file.readAlloc(READ_CHUNK_BYTES).pipe(
    Effect.mapError(unreadable),
    Effect.flatMap((chunk) => {
      if (Option.isNone(chunk)) return Effect.undefined;
      compressedBytes += chunk.value.byteLength;
      // Again here, since the file can grow after the size was read.
      if (compressedBytes > MAX_COMPRESSED_BYTES) return Effect.fail(fail("too_large"));
      hash.update(chunk.value);
      return frame.accept(chunk.value) ? Effect.succeed(chunk.value) : Effect.fail(fail("corrupt"));
    }),
    Effect.uninterruptible,
  );

  let pending: Array<Uint8Array> = [];
  let pendingBytes = 0;
  let index = 0;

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
    yield* onLine(line.value, index, fail);
    index += 1;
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
      if (newline === -1) return;
      const bytes = Buffer.concat(pending, pendingBytes);
      pending = [];
      pendingBytes = 0;
      start = newline + 1;
      yield* takeLine(bytes);
    }
  });

  yield* Stream.unfold(undefined, () =>
    Effect.map(nextChunk, (chunk) =>
      chunk === undefined ? undefined : ([chunk, undefined] as const),
    ),
  ).pipe(
    NodeStream.pipeThroughSimple(() => NodeZlib.createZstdDecompress()),
    Stream.mapError((error) => (isThreadExportReadError(error) ? error : fail("corrupt"))),
    Stream.runForEach(takeChunk),
  );
  while ((yield* nextChunk) !== undefined);
  // Every line ends in a newline, so leftover bytes or no header at all mean a cut stream.
  if (!frame.isComplete() || pendingBytes > 0 || index === 0) return yield* fail("corrupt");
  return { filePath, compressedBytes, exportSha256: hash.digest("hex"), fileIdentity, fail };
}, Effect.scoped);

export interface VerifiedThreadExport {
  readonly filePath: string;
  /** SHA-256 of the compressed file as read here, which is what the archive is asked about. */
  readonly exportSha256: string;
  readonly compressedBytes: number;
  /** Identity of the open file that was hashed, so a later rename can be detected. */
  readonly fileIdentity: ThreadExportFileIdentity;
}

/**
 * Proves the thread's export on disk holds exactly `exportRevision`: its header names the thread
 * and revision, and the whole stream hashes to that revision, so every record in it is the one
 * the caller's own snapshot serialized.
 */
export const verifyThreadExport = Effect.fn("ThreadExportReader.verify")(function* (
  source: ThreadExportSource,
) {
  const hash = NodeCrypto.createHash("sha256");
  const { filePath, exportSha256, compressedBytes, fileIdentity, fail } = yield* scanThreadExport(
    source,
    (line, index) =>
      Effect.sync(() => {
        hash.update(index === 0 ? zeroThreadExportRevision(line, source.exportRevision) : line);
        hash.update("\n");
      }),
  );
  if (hash.digest("hex") !== source.exportRevision) return yield* fail("corrupt");
  return {
    filePath,
    exportSha256,
    compressedBytes,
    fileIdentity,
  } satisfies VerifiedThreadExport;
});

/**
 * The exported payloads of the named turn items; an ID the export lacks is absent. The file must
 * still hash to `exportSha256`, recorded when it was verified, so nothing else is trusted.
 * Memory is bounded by the payloads asked for, so ask for many items in batches. `spareBytes`
 * also keeps other turn items while they fit, for a caller that will want more of the file.
 */
export const readThreadExportTurnItems = Effect.fn("ThreadExportReader.readTurnItems")(function* (
  source: ThreadExportSource & {
    readonly exportSha256: string;
    readonly turnItemIds: ReadonlySet<string>;
    readonly spareBytes?: number;
  },
) {
  const found = new Map<string, unknown>();
  let missing = source.turnItemIds.size;
  let spareBytes = source.spareBytes ?? 0;
  const { exportSha256, fail } = yield* scanThreadExport(source, (line, index, failLine) =>
    Effect.suspend(() => {
      if (index === 0) return Effect.void;
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (missing === 0 && lineBytes > spareBytes) return Effect.void;
      const record = parseJson(line);
      if (Option.isNone(record)) return Effect.fail(failLine("corrupt"));
      if (!isTurnItem(record.value)) return Effect.void;
      const { turnItemId, payload } = record.value;
      if (source.turnItemIds.has(turnItemId)) {
        if (!found.has(turnItemId)) missing -= 1;
      } else if (lineBytes <= spareBytes) {
        spareBytes -= lineBytes;
      } else {
        return Effect.void;
      }
      found.set(turnItemId, payload);
      return Effect.void;
    }),
  );
  if (exportSha256 !== source.exportSha256) return yield* fail("sha256_mismatch");
  return found as ReadonlyMap<string, unknown>;
});
