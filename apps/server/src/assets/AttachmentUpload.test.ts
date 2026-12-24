import * as AssetSigner from "./AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import { docxFixture, docxParagraph } from "../../testkit/docxFixture.ts";
import { extractedTextPath } from "../attachmentPaths.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import {
  claimPendingAttachments,
  releaseClaimedAttachments,
} from "../orchestration-v2/AttachmentClaims.ts";
import {
  ATTACHMENT_UPLOAD_ROUTE_PREFIX,
  deletePendingAttachment,
  FreeDiskBytes,
  issueAttachmentUploadUrl,
  storeAttachmentUpload,
  validateAttachmentUploadToken,
} from "./AttachmentUpload.ts";
import {
  ATTACHMENT_UPLOAD_CHUNK_BYTES,
  ATTACHMENT_UPLOAD_OFFSET_HEADER,
} from "@t3tools/contracts/assets";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as HttpRouter from "effect/http/HttpRouter";
import * as TestClock from "effect/testing/TestClock";
import * as ServerHttp from "../http.ts";
import {
  CHUNK_UPLOAD_RESERVATION_IDLE_MS,
  resetChunkUploadReservationStateForTest,
  storeAttachmentUploadChunk,
} from "./AttachmentUpload.ts";

const layerTest = AssetSigner.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-attachment-upload-" })),
  Layer.provideMerge(
    DocumentText.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

const uploadInput = {
  name: "screenshot.png",
  mimeType: "image/png",
  sizeBytes: 6,
} as const;

const makeUploadRouteHandler = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const freeDiskBytes = yield* FreeDiskBytes;
  const shared = yield* Effect.context<
    | AssetSigner.AssetSigner
    | DocumentText.DocumentText
    | FileSystem.FileSystem
    | Path.Path
    | SecureRandom.SecureRandom
    | ServerConfig.ServerConfig
  >();
  const { handler, dispose } = HttpRouter.toWebHandler(
    Layer.merge(ServerHttp.layerAttachmentUploadRoute, ServerHttp.layerBrowserApiCors).pipe(
      Layer.provideMerge(Layer.succeedContext(shared)),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Clock.Clock, clock),
          Layer.succeed(FreeDiskBytes, freeDiskBytes),
        ),
      ),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  return (url: string, init: RequestInit) => Effect.promise(() => handler(new Request(url, init)));
});

describe("AttachmentUpload", () => {
  it.effect.each([false, true])(
    "persists and replays immutable uploads (hard links unsupported: %s)",
    (unsupported) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = (claims: Parameters<typeof storeAttachmentUpload>[0], bytes: Uint8Array) =>
          storeAttachmentUpload(claims, bytes).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              unsupported
                ? {
                    ...fileSystem,
                    link: () =>
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "link",
                        }),
                      ),
                  }
                : fileSystem,
            ),
          );
        const bytes = docxFixture(docxParagraph("Violet crates: 19"));
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name: "cargo.docx",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: bytes.length,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) throw new Error("Expected upload claims");
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        expect(yield* store(claims, bytes)).toEqual({ ok: true });
        const filePath = path.join(config.attachmentsDir, `${issued.attachmentId}.docx`);
        const sidecar = extractedTextPath(filePath);
        expect(yield* fileSystem.readFileString(sidecar)).toContain("Violet crates: 19");
        const replacement = docxFixture(docxParagraph("Violet crates: 28"));
        expect(yield* store(claims, replacement)).toMatchObject({
          ok: false,
          status: 409,
        });
        expect(yield* fileSystem.readFile(filePath)).toEqual(Buffer.from(bytes));
        expect(yield* fileSystem.readFileString(sidecar)).toContain("Violet crates: 19");
        const claimed = yield* claimPendingAttachments({
          threadId: "document-thread",
          attachments: [
            {
              type: "file",
              id: ChatAttachmentId.make(issued.attachmentId),
              name: claims.name,
              mimeType: claims.mimeType,
              sizeBytes: bytes.length,
            },
          ],
        });
        expect(claimed.claimedPaths).toHaveLength(2);
        expect(yield* fileSystem.readFileString(claimed.claimedPaths[1]!)).toContain(
          "Violet crates: 19",
        );
        yield* deletePendingAttachment(issued.attachmentId);
        expect(yield* fileSystem.exists(filePath)).toBe(false);
        expect(yield* fileSystem.exists(sidecar)).toBe(false);
        expect(yield* fileSystem.exists(claimed.claimedPaths[1]!)).toBe(true);
        yield* releaseClaimedAttachments(claimed.claimedPaths);
        expect(yield* fileSystem.exists(claimed.claimedPaths[1]!)).toBe(false);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect("rejects tampered and malformed upload tokens", () =>
    Effect.gen(function* () {
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const [payload, signature] = token.split(".");

      expect(yield* validateAttachmentUploadToken(`${payload}x.${signature}`)).toBeNull();
      expect(yield* validateAttachmentUploadToken(`${token}.extra`)).toBeNull();
      expect(yield* validateAttachmentUploadToken("garbage")).toBeNull();
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores the expected bytes without leaving temporary files", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, new Uint8Array([1, 2, 3]))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* storeAttachmentUpload(claims, new Uint8Array(6))).toEqual({ ok: true });
      expect(
        yield* fileSystem.exists(path.join(config.attachmentsDir, `${issued.attachmentId}.png`)),
      ).toBe(true);
      expect(
        (yield* fileSystem.readDirectory(config.attachmentsDir)).filter((entry) =>
          entry.endsWith(".part"),
        ),
      ).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("streams generic files to a path with their original extension", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "report.PDF",
        mimeType: "application/pdf",
        sizeBytes: 6,
      });
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(
        yield* storeAttachmentUpload(
          claims,
          Stream.make(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6])),
        ),
      ).toEqual({ ok: true });
      expect(issued.attachmentId).toMatch(/-pdf$/);
      expect(
        yield* fileSystem.readFile(path.join(config.attachmentsDir, `${issued.attachmentId}.pdf`)),
      ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));

      yield* deletePendingAttachment(issued.attachmentId);
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("removes partial streamed uploads that exceed their signed size", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const issued = yield* issueAttachmentUploadUrl(uploadInput);
      const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
      const claims = yield* validateAttachmentUploadToken(token);
      if (!claims) {
        throw new Error("Expected valid upload claims.");
      }

      expect(yield* storeAttachmentUpload(claims, Stream.make(new Uint8Array(7)))).toMatchObject({
        ok: false,
        status: 400,
      });
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("deletes pending uploads without deleting thread-owned copies", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const uuid = "00000000-0000-4000-8000-0000000000dd";
      const pendingPath = path.join(config.attachmentsDir, `pending-${uuid}.png`);
      const claimedPath = path.join(config.attachmentsDir, `thread-1-${uuid}.png`);
      yield* fileSystem.writeFileString(pendingPath, "pixels");
      yield* fileSystem.writeFileString(claimedPath, "pixels");

      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`pending-${uuid}`);
      yield* deletePendingAttachment(`thread-1-${uuid}`);

      expect(yield* fileSystem.exists(pendingPath)).toBe(false);
      expect(yield* fileSystem.exists(claimedPath)).toBe(true);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("counts large uploads in progress against the free disk space", () => {
    const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1;
    // One byte short of two uploads: each needs its size twice, on top of the 1 GiB reserve.
    const freeDiskBytes = sizeBytes * 4 + 1024 ** 3 - 1;
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const largeClaims = Effect.fn(function* (name: string) {
        const issued = yield* issueAttachmentUploadUrl({
          type: "file",
          name,
          mimeType: "video/mp4",
          sizeBytes,
        });
        const claims = yield* validateAttachmentUploadToken(
          issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
        );
        if (!claims) {
          throw new Error("Expected valid upload claims.");
        }
        return claims;
      });

      // The first upload keeps its whole claim while its bytes arrive.
      const reading = yield* Deferred.make<void>();
      const first = yield* storeAttachmentUpload(
        yield* largeClaims("first.mp4"),
        Stream.make(new Uint8Array(1)).pipe(
          Stream.concat(
            Stream.fromEffect(Deferred.succeed(reading, undefined)).pipe(
              Stream.flatMap(() => Stream.never),
            ),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reading);

      const second = yield* largeClaims("second.mp4");
      expect(
        yield* storeAttachmentUpload(second, Stream.die("A refused upload must not be read.")),
      ).toMatchObject({ ok: false, status: 507 });

      // An interrupted upload gives its room back, so the next one is read.
      yield* Fiber.interrupt(first);
      expect(yield* storeAttachmentUpload(second, Stream.make(new Uint8Array(1)))).toMatchObject({
        ok: false,
        status: 400,
      });

      // An upload finishing while free disk space is sampled still counts against the sample.
      const sampling = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const paused = yield* storeAttachmentUpload(
        yield* largeClaims("paused.mp4"),
        Stream.die("A refused upload must not be read."),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () =>
          Deferred.succeed(sampling, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(freeDiskBytes),
          ),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(sampling);
      expect(
        yield* storeAttachmentUpload(
          yield* largeClaims("racing.mp4"),
          Stream.make(new Uint8Array(1)),
        ),
      ).toMatchObject({ ok: false, status: 400 });
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(paused)).toMatchObject({ ok: false, status: 507 });
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(
      Effect.provideService(FreeDiskBytes, () => Effect.succeed(freeDiskBytes)),
      Effect.provide(layerTest),
    );
  });

  it.effect(
    "counts a chunk reservation acquired while a large upload samples free disk space",
    () => {
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024;
      const freeDiskBytes = 1024 ** 3 + sizeBytes * 4 - 1;
      return Effect.gen(function* () {
        let pauseNextSample = false;
        const sampling = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const freeDisk = () => {
          if (!pauseNextSample) return Effect.succeed(freeDiskBytes);
          pauseNextSample = false;
          return Deferred.succeed(sampling, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(freeDiskBytes),
          );
        };
        return yield* Effect.scoped(
          Effect.gen(function* () {
            resetChunkUploadReservationStateForTest();
            yield* Effect.addFinalizer(() => Effect.sync(resetChunkUploadReservationStateForTest));
            const claimsFor = (name: string) =>
              Effect.gen(function* () {
                const issued = yield* issueAttachmentUploadUrl({
                  type: "file",
                  name,
                  mimeType: "video/mp4",
                  sizeBytes,
                });
                const claims = yield* validateAttachmentUploadToken(
                  issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
                );
                if (!claims) throw new Error("Expected valid upload claims.");
                return claims;
              });

            const large = yield* claimsFor("large.mp4");
            pauseNextSample = true;
            const largeUpload = yield* storeAttachmentUpload(
              large,
              Stream.die("A refused upload must not be read."),
            ).pipe(Effect.forkChild);
            yield* Deferred.await(sampling);

            const chunked = yield* claimsFor("chunked.mp4");
            expect(
              yield* storeAttachmentUploadChunk(
                chunked,
                0,
                undefined,
                Stream.make(new Uint8Array(4)),
              ),
            ).toMatchObject({ ok: true, complete: false, uploadOffset: 4 });
            yield* Deferred.succeed(resume, undefined);
            expect(yield* Fiber.join(largeUpload)).toMatchObject({ ok: false, status: 507 });
            yield* deletePendingAttachment(chunked.attachmentId);
          }),
        ).pipe(Effect.provideService(FreeDiskBytes, freeDisk), Effect.provide(layerTest));
      });
    },
  );

  it.effect(
    "counts a large upload finishing while a chunked upload samples free disk space",
    () => {
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024;
      const freeDiskBytes = 1024 ** 3 + sizeBytes * 4 - 1;
      return Effect.gen(function* () {
        let pauseNextSample = false;
        const sampling = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        const freeDisk = () => {
          if (!pauseNextSample) return Effect.succeed(freeDiskBytes);
          pauseNextSample = false;
          return Deferred.succeed(sampling, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(freeDiskBytes),
          );
        };
        return yield* Effect.scoped(
          Effect.gen(function* () {
            resetChunkUploadReservationStateForTest();
            yield* Effect.addFinalizer(() => Effect.sync(resetChunkUploadReservationStateForTest));
            const claimsFor = (name: string) =>
              Effect.gen(function* () {
                const issued = yield* issueAttachmentUploadUrl({
                  type: "file",
                  name,
                  mimeType: "video/mp4",
                  sizeBytes,
                });
                const claims = yield* validateAttachmentUploadToken(
                  issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
                );
                if (!claims) throw new Error("Expected valid upload claims.");
                return claims;
              });

            const chunked = yield* claimsFor("chunked.mp4");
            pauseNextSample = true;
            const chunkUpload = yield* storeAttachmentUploadChunk(
              chunked,
              0,
              undefined,
              Stream.make(new Uint8Array(4)),
            ).pipe(Effect.forkChild);
            yield* Deferred.await(sampling);

            const large = yield* claimsFor("large.mp4");
            const reserved = yield* Deferred.make<void>();
            const largeUpload = yield* storeAttachmentUpload(
              large,
              Stream.fromEffect(Deferred.succeed(reserved, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.never),
              ),
            ).pipe(Effect.forkChild);
            yield* Deferred.await(reserved);
            yield* Fiber.interrupt(largeUpload);
            yield* Deferred.succeed(resume, undefined);
            expect(yield* Fiber.join(chunkUpload)).toMatchObject({ ok: false, status: 507 });
          }),
        ).pipe(Effect.provideService(FreeDiskBytes, freeDisk), Effect.provide(layerTest));
      });
    },
  );

  it.effect(
    "accepts >50 MiB multi-chunk uploads over tunneled routes and exposes Upload-Offset",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-19T12:00:00Z"));
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const send = yield* makeUploadRouteHandler;

          const firstChunk = new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES);
          firstChunk[0] = 0x11;
          firstChunk[firstChunk.byteLength - 1] = 0x22;
          const secondChunk = new Uint8Array(
            PROVIDER_SEND_TURN_MAX_FILE_BYTES - ATTACHMENT_UPLOAD_CHUNK_BYTES + 16,
          );
          secondChunk[0] = 0x33;
          secondChunk[secondChunk.byteLength - 1] = 0x44;
          const sizeBytes = firstChunk.byteLength + secondChunk.byteLength;

          const issued = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "capture.mp4",
            mimeType: "video/mp4",
            sizeBytes,
          });
          const tunnelHeaders = {
            origin: "https://app.t3.codes",
            "cf-ray": "8f1-SJC",
            "x-forwarded-for": "203.0.113.7",
          };

          const firstResponse = yield* send(
            `https://tunnel.example${issued.relativeUrl}?offset=0`,
            {
              method: "POST",
              headers: {
                ...tunnelHeaders,
                "content-length": String(firstChunk.byteLength),
              },
              body: firstChunk,
            },
          );
          expect(firstResponse.status).toBe(202);
          expect(firstResponse.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe(
            String(firstChunk.byteLength),
          );
          expect(
            firstResponse.headers.get("access-control-expose-headers")?.toLowerCase(),
          ).toContain(ATTACHMENT_UPLOAD_OFFSET_HEADER);

          const finalResponse = yield* send(
            `https://tunnel.example${issued.relativeUrl}?offset=${firstChunk.byteLength}`,
            {
              method: "POST",
              headers: {
                ...tunnelHeaders,
                "content-length": String(secondChunk.byteLength),
              },
              body: secondChunk,
            },
          );
          expect(finalResponse.status).toBe(204);
          expect(finalResponse.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe(
            String(sizeBytes),
          );

          const stored = yield* fileSystem.readFile(
            path.join(config.attachmentsDir, `${issued.attachmentId}.mp4`),
          );
          expect(stored.byteLength).toBe(sizeBytes);
          expect([
            stored[0],
            stored[firstChunk.byteLength - 1],
            stored[firstChunk.byteLength],
            stored[sizeBytes - 1],
          ]).toEqual([0x11, 0x22, 0x33, 0x44]);
          expect(
            (yield* fileSystem.readDirectory(config.attachmentsDir)).filter((entry) =>
              entry.endsWith(".part"),
            ),
          ).toEqual([]);
        }),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () => Effect.succeed(Number.POSITIVE_INFINITY)),
        Effect.provide(layerTest),
      ),
  );

  it.effect(
    "reports 409 offset_mismatch without reading or mutating bytes and replays 204 when finalized",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-19T12:00:00Z"));
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const send = yield* makeUploadRouteHandler;

          const issued = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "archive.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 10,
          });
          const token = issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length);
          const claims = yield* validateAttachmentUploadToken(token);
          if (!claims) throw new Error("Expected upload claims");

          expect(
            yield* storeAttachmentUploadChunk(
              claims,
              4,
              3,
              Stream.die("Mismatched chunk offset must not pull the request stream."),
            ),
          ).toMatchObject({
            ok: false,
            status: 409,
            uploadOffset: 0,
          });

          const beforeStartMismatch = yield* send(
            `https://backend.example${issued.relativeUrl}?offset=4`,
            {
              method: "POST",
              headers: { "content-length": "3" },
              body: new Uint8Array([9, 9, 9]),
            },
          );
          expect(beforeStartMismatch.status).toBe(409);
          expect(beforeStartMismatch.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("0");
          expect(yield* Effect.promise(() => beforeStartMismatch.json())).toEqual({
            error: "offset_mismatch",
            offset: 0,
          });

          const firstChunk = yield* send(`https://backend.example${issued.relativeUrl}?offset=0`, {
            method: "POST",
            headers: { "content-length": "4" },
            body: new Uint8Array([1, 2, 3, 4]),
          });
          expect(firstChunk.status).toBe(202);
          expect(firstChunk.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("4");

          const partPath = path.join(
            config.attachmentsDir,
            `${issued.attachmentId}.bin.10.upload.part`,
          );
          for (const wrongOffset of [0, 6]) {
            const mismatch = yield* send(
              `https://backend.example${issued.relativeUrl}?offset=${wrongOffset}`,
              {
                method: "POST",
                headers: { "content-length": "2" },
                body: new Uint8Array([8, 8]),
              },
            );
            expect(mismatch.status).toBe(409);
            expect(mismatch.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("4");
            expect(yield* Effect.promise(() => mismatch.json())).toEqual({
              error: "offset_mismatch",
              offset: 4,
            });
          }
          expect(yield* fileSystem.readFile(partPath)).toEqual(Buffer.from([1, 2, 3, 4]));

          // A truncated chunk rolls back to the previous offset so retries see intact bytes.
          expect(
            yield* storeAttachmentUploadChunk(claims, 4, 4, Stream.make(new Uint8Array([7, 7]))),
          ).toMatchObject({ ok: false, status: 400 });
          expect(yield* fileSystem.readFile(partPath)).toEqual(Buffer.from([1, 2, 3, 4]));

          const finalChunk = yield* send(`https://backend.example${issued.relativeUrl}?offset=4`, {
            method: "POST",
            headers: { "content-length": "6" },
            body: new Uint8Array([5, 6, 7, 8, 9, 10]),
          });
          expect(finalChunk.status).toBe(204);
          expect(finalChunk.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("10");

          const finalizedReplay = yield* send(
            `https://backend.example${issued.relativeUrl}?offset=4`,
            {
              method: "POST",
              headers: { "content-length": "6" },
              body: new Uint8Array([9, 9, 9, 9, 9, 9]),
            },
          );
          expect(finalizedReplay.status).toBe(204);
          expect(finalizedReplay.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("10");
          expect(
            yield* fileSystem.readFile(
              path.join(config.attachmentsDir, `${issued.attachmentId}.bin`),
            ),
          ).toEqual(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "extends chunk upload token validity while chunks arrive within 10 minutes and expires once idle",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse("2026-12-19T12:00:00Z"));
          const send = yield* makeUploadRouteHandler;

          const active = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "slow-link.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 9,
          });
          const unused = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "unused.bin",
            mimeType: "application/octet-stream",
            sizeBytes: 9,
          });

          yield* TestClock.adjust("6 minutes");
          const chunk0 = yield* send(`https://backend.example${active.relativeUrl}?offset=0`, {
            method: "POST",
            headers: { "content-length": "3" },
            body: new Uint8Array([1, 2, 3]),
          });
          expect(chunk0.status).toBe(202);

          // 12 minutes after issue: unused tokens are expired, while active chunked uploads continue.
          yield* TestClock.adjust("6 minutes");
          const expiredUnusedStart = yield* send(
            `https://backend.example${unused.relativeUrl}?offset=0`,
            {
              method: "POST",
              headers: { "content-length": "3" },
              body: new Uint8Array([1, 2, 3]),
            },
          );
          expect(expiredUnusedStart.status).toBe(404);
          const expiredUnusedNonZero = yield* send(
            `https://backend.example${unused.relativeUrl}?offset=3`,
            {
              method: "POST",
              headers: { "content-length": "3" },
              body: new Uint8Array([4, 5, 6]),
            },
          );
          expect(expiredUnusedNonZero.status).toBe(404);

          const chunk1 = yield* send(`https://backend.example${active.relativeUrl}?offset=3`, {
            method: "POST",
            headers: { "content-length": "3" },
            body: new Uint8Array([4, 5, 6]),
          });
          expect(chunk1.status).toBe(202);
          expect(chunk1.headers.get(ATTACHMENT_UPLOAD_OFFSET_HEADER)).toBe("6");

          yield* TestClock.adjust("7 minutes");
          const stillActiveProbe = yield* send(
            `https://backend.example${active.relativeUrl}?offset=3`,
            {
              method: "POST",
              headers: { "content-length": "3" },
              body: new Uint8Array([4, 5, 6]),
            },
          );
          expect(stillActiveProbe.status).toBe(409);

          // 11 minutes idle since chunk1 completed at minute 12 -> token is now expired.
          yield* TestClock.adjust("4 minutes");
          const idleExpired = yield* send(`https://backend.example${active.relativeUrl}?offset=6`, {
            method: "POST",
            headers: { "content-length": "3" },
            body: new Uint8Array([7, 8, 9]),
          });
          expect(idleExpired.status).toBe(404);
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds a 5-minute idle disk reservation across restarts and releases on expiry or delete",
    () => {
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024;
      const chunkBytes = 1024;
      // One byte short of holding one partial upload (after chunk 0) plus a second full upload.
      const freeDiskBytes = 1024 ** 3 + (sizeBytes - chunkBytes + sizeBytes) + sizeBytes * 2 - 1;
      return Effect.scoped(
        Effect.gen(function* () {
          resetChunkUploadReservationStateForTest();
          yield* Effect.addFinalizer(() => Effect.sync(resetChunkUploadReservationStateForTest));
          yield* TestClock.setTime(Date.parse("2026-12-19T12:00:00Z"));
          expect(CHUNK_UPLOAD_RESERVATION_IDLE_MS).toBe(5 * 60_000);

          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const send = yield* makeUploadRouteHandler;
          const chunk = new Uint8Array(chunkBytes);

          const first = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "first.mp4",
            mimeType: "video/mp4",
            sizeBytes,
          });
          const second = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "second.mp4",
            mimeType: "video/mp4",
            sizeBytes,
          });
          const third = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "third.mp4",
            mimeType: "video/mp4",
            sizeBytes,
          });

          const postChunk0 = (relativeUrl: string) =>
            send(`https://backend.example${relativeUrl}?offset=0`, {
              method: "POST",
              headers: { "content-length": String(chunkBytes) },
              body: chunk,
            });

          expect((yield* postChunk0(first.relativeUrl)).status).toBe(202);
          expect((yield* postChunk0(second.relativeUrl)).status).toBe(507);

          // Simulate a server restart: on-disk *.upload.part files re-seed active reservations.
          resetChunkUploadReservationStateForTest();
          yield* TestClock.adjust("2 minutes");
          expect((yield* postChunk0(second.relativeUrl)).status).toBe(507);

          // Once idle past 5 minutes, the abandoned upload stops blocking new large uploads.
          yield* TestClock.adjust("4 minutes");
          expect((yield* postChunk0(second.relativeUrl)).status).toBe(202);
          expect((yield* postChunk0(third.relativeUrl)).status).toBe(507);

          // Deleting a pending upload removes its partial file and frees its reservation immediately.
          yield* deletePendingAttachment(second.attachmentId);
          expect(
            (yield* fileSystem.readDirectory(config.attachmentsDir)).some((entry) =>
              entry.startsWith(`${second.attachmentId}.`),
            ),
          ).toBe(false);
          expect((yield* postChunk0(third.relativeUrl)).status).toBe(202);
        }),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () => Effect.succeed(freeDiskBytes)),
        Effect.provide(layerTest),
      );
    },
  );

  it.effect(
    "caps each chunk at 32 MiB with or without Content-Length and rolls back overflow",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const send = yield* makeUploadRouteHandler;
          const sizeBytes = ATTACHMENT_UPLOAD_CHUNK_BYTES * 2 + 16;
          const issued = yield* issueAttachmentUploadUrl({
            type: "file",
            name: "oversized.bin",
            mimeType: "application/octet-stream",
            sizeBytes,
          });
          const claims = yield* validateAttachmentUploadToken(
            issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
          );
          if (!claims) throw new Error("Expected upload claims");
          const partPath = path.join(
            config.attachmentsDir,
            `${issued.attachmentId}.bin.${sizeBytes}.upload.part`,
          );
          const fullChunk = new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES);
          const overflow = () => Stream.make(fullChunk, new Uint8Array(1));

          const declaredOverflow = yield* send(
            `https://backend.example${issued.relativeUrl}?offset=0`,
            {
              method: "POST",
              headers: { "content-length": String(ATTACHMENT_UPLOAD_CHUNK_BYTES + 1) },
              body: new Uint8Array(ATTACHMENT_UPLOAD_CHUNK_BYTES + 1),
            },
          );
          expect(declaredOverflow.status).toBe(400);
          expect(yield* fileSystem.exists(partPath)).toBe(false);

          expect(yield* storeAttachmentUploadChunk(claims, 0, undefined, overflow())).toMatchObject(
            { ok: false, status: 400 },
          );
          expect(yield* fileSystem.exists(partPath)).toBe(false);

          expect(
            yield* storeAttachmentUploadChunk(claims, 0, undefined, Stream.make(fullChunk)),
          ).toMatchObject({
            ok: true,
            complete: false,
            uploadOffset: ATTACHMENT_UPLOAD_CHUNK_BYTES,
          });
          expect(
            yield* storeAttachmentUploadChunk(
              claims,
              ATTACHMENT_UPLOAD_CHUNK_BYTES,
              undefined,
              overflow(),
            ),
          ).toMatchObject({ ok: false, status: 400 });
          expect((yield* fileSystem.stat(partPath)).size).toBe(
            BigInt(ATTACHMENT_UPLOAD_CHUNK_BYTES),
          );
        }),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () => Effect.succeed(Number.POSITIVE_INFINITY)),
        Effect.provide(layerTest),
      ),
  );

  it.effect("deletes a pending upload only after its in-flight final chunk settles", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const issued = yield* issueAttachmentUploadUrl({
        type: "file",
        name: "racing.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 4,
      });
      const claims = yield* validateAttachmentUploadToken(
        issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
      );
      if (!claims) throw new Error("Expected upload claims");

      const reading = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const chunk = yield* storeAttachmentUploadChunk(
        claims,
        0,
        4,
        Stream.make(new Uint8Array([1, 2, 3, 4])).pipe(
          Stream.concat(
            Stream.fromEffect(
              Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ).pipe(Stream.drain),
          ),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reading);

      const deletion = yield* deletePendingAttachment(issued.attachmentId).pipe(Effect.forkChild);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(chunk)).toMatchObject({ ok: true, complete: true });
      yield* Fiber.join(deletion);

      expect(
        yield* fileSystem.exists(path.join(config.attachmentsDir, `${issued.attachmentId}.bin`)),
      ).toBe(false);
      expect(yield* fileSystem.readDirectory(config.attachmentsDir)).toEqual([]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps the disk reservation of a chunk still being written past the idle window",
    () => {
      const sizeBytes = PROVIDER_SEND_TURN_MAX_FILE_BYTES + 1024;
      // One byte short of holding a whole second upload next to the first.
      const freeDiskBytes = 1024 ** 3 + sizeBytes * 4 - 1;
      return Effect.scoped(
        Effect.gen(function* () {
          resetChunkUploadReservationStateForTest();
          yield* Effect.addFinalizer(() => Effect.sync(resetChunkUploadReservationStateForTest));
          yield* TestClock.setTime(Date.parse("2026-12-19T12:00:00Z"));
          const largeClaims = Effect.fn(function* (name: string) {
            const issued = yield* issueAttachmentUploadUrl({
              type: "file",
              name,
              mimeType: "video/mp4",
              sizeBytes,
            });
            const claims = yield* validateAttachmentUploadToken(
              issued.relativeUrl.slice(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`.length),
            );
            if (!claims) throw new Error("Expected upload claims");
            return claims;
          });
          const first = yield* largeClaims("slow.mp4");
          const second = yield* largeClaims("second.mp4");

          const reading = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const slowChunk = yield* storeAttachmentUploadChunk(
            first,
            0,
            1024,
            Stream.make(new Uint8Array(1024)).pipe(
              Stream.concat(
                Stream.fromEffect(
                  Deferred.succeed(reading, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  ),
                ).pipe(Stream.drain),
              ),
            ),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(reading);

          yield* TestClock.adjust(CHUNK_UPLOAD_RESERVATION_IDLE_MS + 60_000);
          expect(
            yield* storeAttachmentUploadChunk(
              second,
              0,
              1024,
              Stream.die("A refused chunk must not be read."),
            ),
          ).toMatchObject({ ok: false, status: 507 });

          yield* Deferred.succeed(release, undefined);
          expect(yield* Fiber.join(slowChunk)).toMatchObject({ ok: true, uploadOffset: 1024 });
        }),
      ).pipe(
        Effect.provideService(FreeDiskBytes, () => Effect.succeed(freeDiskBytes)),
        Effect.provide(layerTest),
      );
    },
  );
});
