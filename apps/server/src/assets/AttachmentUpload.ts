// oxlint-disable effecttsgo/node-builtin-import -- exclusive copy and streaming hashes are filesystem boundaries missing from Effect's API.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  AttachmentUploadSigningKeyError,
  type AttachmentCreateUploadUrlInput,
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
} from "@t3tools/contracts/assets";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "@t3tools/contracts/chatAttachment";
import { isSvgAttachment } from "@t3tools/shared/image";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { attachmentStoragePaths, resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../auth/utils.ts";
import * as AssetSigner from "./AssetSigner.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as Semaphore from "effect/Semaphore";
import { parseChunkUploadPartEntry } from "../attachmentStore.ts";

export const ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload";
export const CHUNK_UPLOAD_RESERVATION_IDLE_MS = 5 * 60_000;

const PENDING_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60_000;
const lastPendingSweepByDirectory = new Map<string, number>();

function attachmentClaimRelativePath(claims: {
  readonly type: "image" | "file";
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
}): string {
  const extension =
    claims.type === "file"
      ? attachmentFileExtension(claims.name)
      : inferImageExtension({ mimeType: claims.mimeType, fileName: claims.name });
  return `${claims.attachmentId}${extension}`;
}

function chunkUploadPartRelativePath(claims: {
  readonly type: "image" | "file";
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}): string {
  return `${attachmentClaimRelativePath(claims)}.${claims.sizeBytes}.upload.part`;
}

const statOrNull = (filePath: string) =>
  Effect.promise(() => NodeFSP.stat(filePath).catch(() => null));

const AttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  type: Schema.Literals(["image", "file"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("image" as const)),
  ),
  attachmentId: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type AttachmentUploadClaims = typeof AttachmentUploadClaims.Type;

const attachmentUploadClaimsJson = Schema.fromJsonString(AttachmentUploadClaims);
const decodeAttachmentUploadClaims = Schema.decodeUnknownOption(attachmentUploadClaimsJson);
const encodeAttachmentUploadClaims = Schema.encodeSync(attachmentUploadClaimsJson);

function decodeClaims(encodedPayload: string): AttachmentUploadClaims | null {
  try {
    return Option.getOrNull(decodeAttachmentUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

export const issueAttachmentUploadUrl = Effect.fn("AttachmentUpload.issueUrl")(function* (
  input: AttachmentCreateUploadUrlInput,
) {
  const config = yield* ServerConfig.ServerConfig;
  const nowMs = yield* Clock.currentTimeMillis;
  const previousSweep = lastPendingSweepByDirectory.get(config.attachmentsDir);
  if (
    previousSweep === undefined ||
    nowMs - previousSweep >= PENDING_ATTACHMENT_SWEEP_INTERVAL_MS
  ) {
    lastPendingSweepByDirectory.set(config.attachmentsDir, nowMs);
    const swept = sweepStalePendingAttachments({
      attachmentsDir: config.attachmentsDir,
      nowMs,
    });
    if (swept.deleted > 0) {
      yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
    }
  }

  const attachmentType = input.type ?? "image";
  const name =
    attachmentType === "file" && isSvgAttachment(input) && !/\.svg$/i.test(input.name)
      ? `${input.name}.svg`
      : input.name;
  const attachmentId = createPendingAttachmentId(
    attachmentType === "file" ? attachmentFileExtension(name) : undefined,
  );
  const expiresAt = nowMs + ATTACHMENT_UPLOAD_URL_TTL_MS;
  const encodedPayload = base64UrlEncode(
    encodeAttachmentUploadClaims({
      version: 1,
      kind: "attachment-upload",
      type: attachmentType,
      attachmentId,
      name,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      expiresAt,
    }),
  );

  const signer = yield* AssetSigner.AssetSigner;
  const signature = yield* signer
    .sign(encodedPayload)
    .pipe(Effect.mapError((cause) => new AttachmentUploadSigningKeyError({ cause })));
  return {
    attachmentId,
    relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signature}`,
    expiresAt,
  };
});

export const validateAttachmentUploadToken = Effect.fn("AttachmentUpload.validateToken")(function* (
  token: string,
  options?: { readonly allowActiveChunkedUpload?: boolean },
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) {
    return null;
  }

  const signer = yield* AssetSigner.AssetSigner;
  const verified = yield* signer.verify(encodedPayload, signature).pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to load the attachment upload signing key.", { cause }),
    ),
    Effect.orElseSucceed(() => false),
  );
  if (!verified) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  if (!claims) {
    return null;
  }
  const nowMs = yield* Clock.currentTimeMillis;
  if (claims.expiresAt > nowMs) {
    return claims;
  }
  if (!options?.allowActiveChunkedUpload) {
    return null;
  }

  const config = yield* ServerConfig.ServerConfig;
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: chunkUploadPartRelativePath(claims),
  });
  if (partPath) {
    const partStat = yield* statOrNull(partPath);
    if (
      partStat?.isFile() &&
      partStat.size > 0 &&
      nowMs - partStat.mtimeMs <= ATTACHMENT_UPLOAD_URL_TTL_MS
    ) {
      return claims;
    }
  }
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: attachmentClaimRelativePath(claims),
  });
  if (finalPath) {
    const finalStat = yield* statOrNull(finalPath);
    if (
      finalStat?.isFile() &&
      finalStat.size === claims.sizeBytes &&
      nowMs - finalStat.mtimeMs <= ATTACHMENT_UPLOAD_URL_TTL_MS
    ) {
      return claims;
    }
  }
  return null;
});

const LARGE_UPLOAD_FREE_SPACE_RESERVE_BYTES = 1024 * 1024 * 1024;

export const FreeDiskBytes = Context.Reference<(directory: string) => Effect.Effect<number>>(
  "t3/assets/AttachmentUpload/FreeDiskBytes",
  {
    defaultValue: () => (directory) =>
      Effect.promise(() =>
        NodeFSP.statfs(directory).then(
          (disk) => disk.bavail * disk.bsize,
          // A file system that does not report free space must not block uploads.
          () => Number.POSITIVE_INFINITY,
        ),
      ),
  },
);

/** Disk room held for single-request large uploads in progress, by attachments directory. */
const largeUploadClaimedBytes = new Map<string, number>();

interface ChunkUploadReservation {
  readonly directory: string;
  readonly remainingClaimBytes: number;
  readonly updatedAtMs: number;
}

const chunkUploadReservations = new Map<string, ChunkUploadReservation>();
/** Attachments with a chunk being written; their reservation cannot go idle mid-transfer. */
const activeChunkWriters = new Set<string>();
const uploadReservationCumulativeClaimedBytes = new Map<string, number>();
const seededChunkReservationDirectories = new Set<string>();
const reservationSeedGate = Semaphore.makeUnsafe(1);

export function resetChunkUploadReservationStateForTest(): void {
  chunkUploadReservations.clear();
  activeChunkWriters.clear();
  seededChunkReservationDirectories.clear();
}

const seedDirectoryChunkReservations =
  /* Runs under the caller's upload span on the first disk check for an attachments directory. */
  Effect.fnUntraced(function* (directory: string) {
    if (seededChunkReservationDirectories.has(directory)) return;
    yield* reservationSeedGate.withPermits(1)(
      Effect.gen(function* () {
        if (seededChunkReservationDirectories.has(directory)) return;
        const nowMs = yield* Clock.currentTimeMillis;
        const entries = yield* Effect.promise(() =>
          NodeFSP.readdir(directory).catch(() => [] as string[]),
        );
        for (const entry of entries) {
          const parsed = parseChunkUploadPartEntry(entry);
          if (
            !parsed ||
            parsed.sizeBytes <= PROVIDER_SEND_TURN_MAX_FILE_BYTES ||
            chunkUploadReservations.has(parsed.attachmentId)
          ) {
            continue;
          }
          const partPath = resolveAttachmentRelativePath({
            attachmentsDir: directory,
            relativePath: entry,
          });
          if (!partPath) continue;
          const stat = yield* statOrNull(partPath);
          if (stat?.isFile() && nowMs - stat.mtimeMs <= CHUNK_UPLOAD_RESERVATION_IDLE_MS) {
            chunkUploadReservations.set(parsed.attachmentId, {
              directory,
              remainingClaimBytes: Math.max(0, parsed.sizeBytes - stat.size) + parsed.sizeBytes,
              updatedAtMs: stat.mtimeMs,
            });
          }
        }
        seededChunkReservationDirectories.add(directory);
      }),
    );
  });

function pruneAndSumClaimedBytes(
  directory: string,
  nowMs: number,
  excludeAttachmentId?: string,
): number {
  let total = largeUploadClaimedBytes.get(directory) ?? 0;
  for (const [attachmentId, reservation] of chunkUploadReservations) {
    if (
      !activeChunkWriters.has(attachmentId) &&
      nowMs - reservation.updatedAtMs > CHUNK_UPLOAD_RESERVATION_IDLE_MS
    ) {
      chunkUploadReservations.delete(attachmentId);
      continue;
    }
    if (reservation.directory === directory && attachmentId !== excludeAttachmentId) {
      total += reservation.remainingClaimBytes;
    }
  }
  return total;
}

const cumulativeClaimedBytes = (directory: string) =>
  uploadReservationCumulativeClaimedBytes.get(directory) ?? 0;

const recordCumulativeClaim = (directory: string, claimBytes: number) => {
  if (claimBytes <= 0) return;
  uploadReservationCumulativeClaimedBytes.set(
    directory,
    cumulativeClaimedBytes(directory) + claimBytes,
  );
};

// A reservation acquired after the free-space sample may not appear in its snapshot,
// so count it even if it finished before the check. Decreases stay conservative.
function claimedBytesSinceSample(
  directory: string,
  claimedAtSample: number,
  cumulativeAtSample: number,
): number {
  return claimedAtSample + (cumulativeClaimedBytes(directory) - cumulativeAtSample);
}

/**
 * Holds disk room for a large upload until the scope closes, or gives false when there is none.
 * A send copies the upload into its thread, so a file needs its size twice, plus a reserve.
 * The free space is sampled before the check, so each upload in progress keeps its whole claim.
 * The check and the claim are one synchronous step, so two requests cannot take the same room.
 */
const reserveLargeUploadSpace = (directory: string, sizeBytes: number) => {
  const claimBytes = sizeBytes * 2;
  return Effect.acquireRelease(
    Effect.gen(function* () {
      yield* seedDirectoryChunkReservations(directory);
      const readFreeDiskBytes = yield* FreeDiskBytes;
      const claimedAtSample = pruneAndSumClaimedBytes(directory, yield* Clock.currentTimeMillis);
      const cumulativeAtSample = cumulativeClaimedBytes(directory);
      const freeBytes = yield* readFreeDiskBytes(directory);
      const claimed = claimedBytesSinceSample(directory, claimedAtSample, cumulativeAtSample);
      if (freeBytes < LARGE_UPLOAD_FREE_SPACE_RESERVE_BYTES + claimed + claimBytes) {
        return false;
      }
      largeUploadClaimedBytes.set(
        directory,
        (largeUploadClaimedBytes.get(directory) ?? 0) + claimBytes,
      );
      recordCumulativeClaim(directory, claimBytes);
      return true;
    }),
    (reserved) =>
      Effect.sync(() => {
        if (reserved) {
          largeUploadClaimedBytes.set(
            directory,
            (largeUploadClaimedBytes.get(directory) ?? 0) - claimBytes,
          );
        }
      }),
  );
};

const reserveChunkUploadSpace =
  /* Shares the enclosing AttachmentUpload.storeChunk span. */
  Effect.fnUntraced(function* (input: {
    readonly attachmentId: string;
    readonly directory: string;
    readonly sizeBytes: number;
    readonly offset: number;
  }) {
    yield* seedDirectoryChunkReservations(input.directory);
    const readFreeDiskBytes = yield* FreeDiskBytes;
    const neededBytes = input.sizeBytes - input.offset + input.sizeBytes;
    const claimedAtSample = pruneAndSumClaimedBytes(
      input.directory,
      yield* Clock.currentTimeMillis,
      input.attachmentId,
    );
    const previousReservation = chunkUploadReservations.get(input.attachmentId);
    const previousClaimBytes =
      previousReservation?.directory === input.directory
        ? previousReservation.remainingClaimBytes
        : 0;
    const cumulativeAtSample = cumulativeClaimedBytes(input.directory);
    const freeBytes = yield* readFreeDiskBytes(input.directory);
    const nowMs = yield* Clock.currentTimeMillis;
    const otherClaimed = claimedBytesSinceSample(
      input.directory,
      claimedAtSample,
      cumulativeAtSample,
    );
    if (freeBytes < LARGE_UPLOAD_FREE_SPACE_RESERVE_BYTES + otherClaimed + neededBytes) {
      return false;
    }
    recordCumulativeClaim(input.directory, neededBytes - previousClaimBytes);
    chunkUploadReservations.set(input.attachmentId, {
      directory: input.directory,
      remainingClaimBytes: neededBytes,
      updatedAtMs: nowMs,
    });
    return true;
  });

const chunkUploadGates = new Map<string, { readonly gate: Semaphore.Semaphore; pending: number }>();

const withAttachmentChunkGate = <A, E, R>(
  attachmentId: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const held = chunkUploadGates.get(attachmentId);
      const entry = held ?? { gate: Semaphore.makeUnsafe(1), pending: 0 };
      if (held === undefined) chunkUploadGates.set(attachmentId, entry);
      entry.pending += 1;
      return entry;
    }),
    (entry) => entry.gate.withPermits(1)(effect),
    (entry) =>
      Effect.sync(() => {
        entry.pending -= 1;
        if (entry.pending === 0) chunkUploadGates.delete(attachmentId);
      }),
  );

// Publishing without replacement keeps an upload and its cached text immutable.
const publishUploadedAttachment =
  /* Shares the enclosing AttachmentUpload.store or AttachmentUpload.storeChunk span. */
  Effect.fnUntraced(function* (input: {
    readonly partPath: string;
    readonly finalPath: string;
    readonly sizeBytes: number;
    readonly modifiedAtMs?: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const published = yield* fileSystem.link(input.partPath, input.finalPath).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        if (error.reason._tag === "AlreadyExists") return Effect.succeed(false);
        return Effect.tryPromise({
          try: () =>
            NodeFSP.copyFile(input.partPath, input.finalPath, NodeFSP.constants.COPYFILE_EXCL),
          catch: (cause) =>
            PlatformError.systemError({
              _tag:
                cause instanceof Error && "code" in cause && cause.code === "EEXIST"
                  ? "AlreadyExists"
                  : "Unknown",
              module: "FileSystem",
              method: "copyFile",
              pathOrDescriptor: input.finalPath,
              cause,
            }),
        }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (copyError) => copyError.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
        );
      }),
    );
    if (!published) {
      if (Number((yield* fileSystem.stat(input.finalPath)).size) !== input.sizeBytes) {
        return false;
      }
      const hashes = yield* Effect.forEach([input.partPath, input.finalPath], (file) =>
        fileSystem.stream(file).pipe(
          Stream.runFold(
            () => NodeCrypto.createHash("sha256"),
            (hash, chunk) => hash.update(chunk),
          ),
          Effect.map((hash) => hash.digest("hex")),
        ),
      );
      if (hashes[0] !== hashes[1]) {
        return false;
      }
    } else if (input.modifiedAtMs !== undefined) {
      const modifiedSeconds = input.modifiedAtMs / 1000;
      yield* Effect.promise(() =>
        NodeFSP.utimes(input.finalPath, modifiedSeconds, modifiedSeconds).catch(() => undefined),
      );
    }
    const documents = yield* DocumentText.DocumentText;
    yield* documents.ensure(input.finalPath);
    return true;
  });

export type StoreAttachmentUploadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly detail: string };

export const storeAttachmentUpload = Effect.fn("AttachmentUpload.store")(function* (
  claims: AttachmentUploadClaims,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
) {
  if (body instanceof Uint8Array && body.byteLength !== claims.sizeBytes) {
    return {
      ok: false,
      status: 400,
      detail: `Body was ${body.byteLength} bytes, expected ${claims.sizeBytes}.`,
    } satisfies StoreAttachmentUploadResult;
  }

  const config = yield* ServerConfig.ServerConfig;
  const relativePath = attachmentClaimRelativePath(claims);
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath,
  });
  const random = yield* SecureRandom.SecureRandom;
  const partId = yield* random.uuidV4();
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: `${relativePath}.${partId}.part`,
  });
  if (!finalPath || !partPath) {
    return { ok: false, status: 500, detail: "Failed to resolve attachment path." };
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let receivedBytes = 0;
  const bodyStream = body instanceof Uint8Array ? Stream.make(body) : body;
  return yield* Effect.gen(function* () {
    const directory = path.dirname(finalPath);
    // Made first, so a new attachments directory still gets its free space checked.
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    if (
      claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES &&
      !(yield* reserveLargeUploadSpace(directory, claims.sizeBytes))
    ) {
      return {
        ok: false,
        status: 507,
        detail: "Not enough disk space for this file.",
      } satisfies StoreAttachmentUploadResult;
    }
    yield* Stream.run(
      bodyStream.pipe(
        Stream.takeWhile((chunk) => {
          receivedBytes += chunk.byteLength;
          return receivedBytes <= claims.sizeBytes;
        }),
      ),
      fileSystem.sink(partPath),
    );
    if (receivedBytes !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StoreAttachmentUploadResult;
    }
    const published = yield* publishUploadedAttachment({
      partPath,
      finalPath,
      sizeBytes: receivedBytes,
    });
    if (!published) {
      return { ok: false, status: 409, detail: "Attachment already uploaded." };
    }
    return { ok: true } satisfies StoreAttachmentUploadResult;
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload.", {
        attachmentId: claims.attachmentId,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail: "Failed to persist upload.",
        } satisfies StoreAttachmentUploadResult),
      ),
    ),
    Effect.ensuring(
      fileSystem.remove(partPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
    ),
  );
});

class ChunkUploadWriteError extends Schema.TaggedError<ChunkUploadWriteError>()(
  "ChunkUploadWriteError",
  {
    operation: Schema.Literals(["open", "write", "utimes"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} attachment upload chunk.`;
  }
}

type StoreAttachmentUploadChunkResult =
  | {
      readonly ok: true;
      readonly complete: boolean;
      readonly uploadOffset: number;
    }
  | {
      readonly ok: false;
      readonly status: 409;
      readonly uploadOffset: number;
      readonly detail: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly uploadOffset?: undefined;
      readonly detail: string;
    };

export const storeAttachmentUploadChunk = Effect.fn("AttachmentUpload.storeChunk")(function* (
  claims: AttachmentUploadClaims,
  offset: number,
  expectedChunkBytes: number | undefined,
  body: HttpServerRequest.HttpServerRequest["stream"],
) {
  const config = yield* ServerConfig.ServerConfig;
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: attachmentClaimRelativePath(claims),
  });
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath: chunkUploadPartRelativePath(claims),
  });
  if (!finalPath || !partPath) {
    return {
      ok: false,
      status: 500,
      detail: "Failed to resolve attachment path.",
    } satisfies StoreAttachmentUploadChunkResult;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(finalPath);
  const reserveSpace = claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES;

  return yield* withAttachmentChunkGate(
    claims.attachmentId,
    Effect.gen(function* () {
      activeChunkWriters.add(claims.attachmentId);
      yield* fileSystem.makeDirectory(directory, { recursive: true });

      const finalStat = yield* statOrNull(finalPath);
      if (finalStat !== null) {
        if (!finalStat.isFile() || finalStat.size !== claims.sizeBytes) {
          return {
            ok: false,
            status: 409,
            detail: "Attachment already uploaded.",
          } satisfies StoreAttachmentUploadChunkResult;
        }
        const documents = yield* DocumentText.DocumentText;
        yield* documents.ensure(finalPath);
        yield* fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore);
        chunkUploadReservations.delete(claims.attachmentId);
        return {
          ok: true,
          complete: true,
          uploadOffset: claims.sizeBytes,
        } satisfies StoreAttachmentUploadChunkResult;
      }

      const partStat = yield* statOrNull(partPath);
      const storedOffset = partStat?.isFile() ? partStat.size : 0;
      if (offset !== storedOffset) {
        return {
          ok: false,
          status: 409,
          uploadOffset: storedOffset,
          detail: `Expected upload offset ${storedOffset}, received ${offset}.`,
        } satisfies StoreAttachmentUploadChunkResult;
      }

      const maxChunkBytes = Math.min(claims.sizeBytes - offset, ATTACHMENT_UPLOAD_CHUNK_BYTES);
      if (
        offset < 0 ||
        maxChunkBytes <= 0 ||
        (expectedChunkBytes !== undefined &&
          (expectedChunkBytes < 1 || expectedChunkBytes > maxChunkBytes))
      ) {
        return {
          ok: false,
          status: 400,
          detail: "Invalid chunk bounds.",
        } satisfies StoreAttachmentUploadChunkResult;
      }

      if (
        reserveSpace &&
        !(yield* reserveChunkUploadSpace({
          attachmentId: claims.attachmentId,
          directory,
          sizeBytes: claims.sizeBytes,
          offset,
        }))
      ) {
        return {
          ok: false,
          status: 507,
          detail: "Not enough disk space for this file.",
        } satisfies StoreAttachmentUploadChunkResult;
      }

      const byteCeiling = expectedChunkBytes ?? maxChunkBytes;
      let committed = false;
      const writeResult = yield* Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => NodeFSP.open(partPath, offset === 0 ? "w" : "r+"),
          catch: (cause) => new ChunkUploadWriteError({ operation: "open", path: partPath, cause }),
        }),
        (fileHandle) =>
          Effect.gen(function* () {
            let receivedBytes = 0;
            let writtenBytes = 0;
            yield* Stream.runForEach(
              body.pipe(
                Stream.takeWhile((chunk) => {
                  receivedBytes += chunk.byteLength;
                  return receivedBytes <= byteCeiling;
                }),
              ),
              Effect.fnUntraced(function* (chunk) {
                let chunkOffset = 0;
                while (chunkOffset < chunk.byteLength) {
                  const { bytesWritten } = yield* Effect.tryPromise({
                    try: () =>
                      fileHandle.write(
                        chunk,
                        chunkOffset,
                        chunk.byteLength - chunkOffset,
                        offset + writtenBytes,
                      ),
                    catch: (cause) =>
                      new ChunkUploadWriteError({ operation: "write", path: partPath, cause }),
                  });
                  if (bytesWritten <= 0) {
                    return yield* new ChunkUploadWriteError({
                      operation: "write",
                      path: partPath,
                    });
                  }
                  chunkOffset += bytesWritten;
                  writtenBytes += bytesWritten;
                }
              }),
            );
            if (receivedBytes > byteCeiling) {
              return {
                ok: false as const,
                status: 400,
                uploadOffset: undefined,
                detail: `Chunk exceeded the expected maximum of ${byteCeiling} bytes.`,
              };
            }
            if (writtenBytes === 0) {
              return {
                ok: false as const,
                status: 400,
                uploadOffset: undefined,
                detail: "Chunk body must not be empty.",
              };
            }
            if (expectedChunkBytes !== undefined && writtenBytes !== expectedChunkBytes) {
              return {
                ok: false as const,
                status: 400,
                uploadOffset: undefined,
                detail: `Chunk was ${writtenBytes} bytes, expected ${expectedChunkBytes}.`,
              };
            }
            const nextOffset = offset + writtenBytes;
            const completedAtMs = yield* Clock.currentTimeMillis;
            const completedSeconds = completedAtMs / 1000;
            yield* Effect.tryPromise({
              try: () => fileHandle.utimes(completedSeconds, completedSeconds),
              catch: (cause) =>
                new ChunkUploadWriteError({ operation: "utimes", path: partPath, cause }),
            });
            committed = true;
            return { ok: true as const, nextOffset, completedAtMs };
          }),
        (fileHandle) =>
          Effect.promise(async () => {
            if (!committed && offset > 0) {
              await fileHandle.truncate(offset).catch(() => undefined);
            }
            await fileHandle.close().catch(() => undefined);
            if (!committed && offset === 0) {
              await NodeFSP.rm(partPath, { force: true }).catch(() => undefined);
            }
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (!committed && offset === 0) {
                  chunkUploadReservations.delete(claims.attachmentId);
                }
              }),
            ),
          ),
      );

      if (!writeResult.ok) {
        return writeResult satisfies StoreAttachmentUploadChunkResult;
      }

      if (writeResult.nextOffset < claims.sizeBytes) {
        if (reserveSpace) {
          chunkUploadReservations.set(claims.attachmentId, {
            directory,
            remainingClaimBytes: claims.sizeBytes - writeResult.nextOffset + claims.sizeBytes,
            updatedAtMs: writeResult.completedAtMs,
          });
        }
        return {
          ok: true,
          complete: false,
          uploadOffset: writeResult.nextOffset,
        } satisfies StoreAttachmentUploadChunkResult;
      }

      const published = yield* publishUploadedAttachment({
        partPath,
        finalPath,
        sizeBytes: claims.sizeBytes,
        modifiedAtMs: writeResult.completedAtMs,
      }).pipe(
        Effect.ensuring(
          fileSystem.remove(partPath, { force: true }).pipe(
            Effect.ignore,
            Effect.tap(() =>
              Effect.sync(() => {
                chunkUploadReservations.delete(claims.attachmentId);
              }),
            ),
          ),
        ),
      );
      if (!published) {
        return {
          ok: false,
          status: 409,
          detail: "Attachment already uploaded.",
        } satisfies StoreAttachmentUploadChunkResult;
      }
      return {
        ok: true,
        complete: true,
        uploadOffset: claims.sizeBytes,
      } satisfies StoreAttachmentUploadChunkResult;
    }).pipe(Effect.ensuring(Effect.sync(() => activeChunkWriters.delete(claims.attachmentId)))),
  ).pipe(
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload chunk.", {
        attachmentId: claims.attachmentId,
        offset,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail: "Failed to persist upload.",
        } satisfies StoreAttachmentUploadChunkResult),
      ),
    ),
  );
});

const removePendingAttachmentFiles =
  /* Shares the enclosing AttachmentUpload.deletePending span. */
  Effect.fnUntraced(function* (attachmentId: string) {
    chunkUploadReservations.delete(attachmentId);
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const attachmentPath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (attachmentPath) {
      yield* Effect.forEach(
        attachmentStoragePaths(attachmentPath),
        (storedPath) => fileSystem.remove(storedPath, { force: true }).pipe(Effect.ignore),
        { discard: true },
      );
    }

    const entries = yield* fileSystem
      .readDirectory(config.attachmentsDir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    yield* Effect.forEach(
      entries,
      (entry) => {
        if (parseChunkUploadPartEntry(entry)?.attachmentId !== attachmentId) {
          return Effect.void;
        }
        const partPath = resolveAttachmentRelativePath({
          attachmentsDir: config.attachmentsDir,
          relativePath: entry,
        });
        return partPath
          ? fileSystem.remove(partPath, { force: true }).pipe(Effect.ignore)
          : Effect.void;
      },
      { discard: true },
    );
    chunkUploadReservations.delete(attachmentId);
  });

export const deletePendingAttachment = Effect.fn("AttachmentUpload.deletePending")(function* (
  attachmentId: string,
) {
  if (parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return;
  }
  // Waits out an in-flight chunk so a final chunk cannot publish the file after this returns.
  yield* withAttachmentChunkGate(attachmentId, removePendingAttachmentFiles(attachmentId));
});
