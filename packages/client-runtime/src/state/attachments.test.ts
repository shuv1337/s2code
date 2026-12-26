import { describe, expect, it } from "@effect/vitest";
import type {
  AttachmentCreateUploadUrlInput,
  AttachmentCreateUploadUrlResult,
  AttachmentDeleteInput,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { AtomCommand } from "./runtime.ts";
import {
  directFileAttachmentUploadBytes,
  attachmentBatchLimitMessage,
  attachmentPickerLimits,
  previewFileMimeType,
  runAttachmentUploadCycle,
  addedOrderIndex,
  beginAttachmentAddition,
  endAttachmentAddition,
  insertInAddedOrder,
} from "./attachments.ts";

const environmentId = EnvironmentId.make("environment-1");
const registry = {} as AtomRegistry.AtomRegistry;

type CreateUploadUrlCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentCreateUploadUrlInput },
  AttachmentCreateUploadUrlResult,
  never
>;

type RemoveCommand = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: AttachmentDeleteInput },
  unknown,
  never
>;

function makeCreateUploadUrl(attachmentId: string): CreateUploadUrlCommand {
  return {
    label: "test:create-upload-url",
    run: () =>
      Effect.succeed({
        attachmentId,
        relativeUrl: `/api/attachments/upload/${attachmentId}`,
        expiresAt: 1,
      }),
  };
}

const removeCalls: string[] = [];
const remove: RemoveCommand = {
  label: "test:remove",
  run: (_registry, input) =>
    Effect.sync(() => {
      removeCalls.push(input.input.attachmentId);
    }),
};

const uploadInput: AttachmentCreateUploadUrlInput = {
  type: "file",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

it("shows the route's file limit and names the image that puts a batch over its limit", () => {
  const mb = 1024 * 1024;
  expect(attachmentPickerLimits(2048 * mb)).toEqual({
    files: "Up to 100 attachments · 2 GB per file",
    images: "Images up to 10 MB each · 80 MB total",
  });
  expect(attachmentPickerLimits(50 * mb).files).toBe("Up to 100 attachments · 50 MB per file");
  const batch = [
    { type: "file", name: "slides.pdf", sizeBytes: 150 * mb },
    ...Array.from({ length: 8 }, (_, i) => ({
      type: "image",
      name: `${i}.png`,
      sizeBytes: 10 * mb,
    })),
  ];
  expect(attachmentBatchLimitMessage(batch)).toBeNull();
  expect(
    attachmentBatchLimitMessage([
      ...batch,
      { type: "image", name: "extra.png", sizeBytes: 1 },
      { type: "file", name: "notes.txt", sizeBytes: 32 },
    ]),
  ).toBe(
    "'extra.png' exceeds the 80 MB total image limit. Remove an image or choose a smaller one.",
  );
});

describe("runAttachmentUploadCycle", () => {
  it.effect("aborts the transfer and deletes the fresh mint when interrupted", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const transferStarted = Promise.withResolvers<void>();
      let aborted = false;
      const cycle = yield* Effect.forkChild(
        runAttachmentUploadCycle({
          registry,
          createUploadUrl: makeCreateUploadUrl("pending-cancelled"),
          remove,
          environmentId,
          upload: uploadInput,
          resolveUploadUrl: () => "https://environment.test/upload",
          transport: () =>
            Effect.callback<void>(() => {
              transferStarted.resolve();
              return Effect.sync(() => {
                aborted = true;
              });
            }),
        }),
      );
      yield* Effect.promise(() => transferStarted.promise);
      yield* Fiber.interrupt(cycle);

      expect(aborted).toBe(true);
      expect(removeCalls).toEqual(["pending-cancelled"]);
    }),
  );

  it.effect("keeps the minted id on transfer failure so the caller can retry or release", () =>
    Effect.gen(function* () {
      removeCalls.length = 0;
      const result = yield* runAttachmentUploadCycle({
        registry,
        createUploadUrl: makeCreateUploadUrl("pending-failed"),
        remove,
        environmentId,
        upload: uploadInput,
        resolveUploadUrl: () => "https://environment.test/upload",
        transport: () => Effect.fail({ _tag: "UploadRejected", status: 413 } as const),
      });

      expect(result).toMatchObject({
        status: "failed",
        step: "transfer",
        attachmentId: "pending-failed",
      });
      expect(removeCalls).toEqual([]);
    }),
  );
});

describe("previewFileMimeType", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

  it("reads a generic image's type from its bytes and keeps any definite type", () => {
    expect(
      previewFileMimeType({ kind: "image", reportedType: "application/octet-stream", head: png }),
    ).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "", head: png })).toBe("image/png");
    expect(previewFileMimeType({ kind: "image", reportedType: "image/jpeg; q=1", head: png })).toBe(
      "image/jpeg",
    );
    expect(
      previewFileMimeType({ kind: "video", reportedType: "application/octet-stream", head: png }),
    ).toBe("application/octet-stream");
  });
});

describe("directFileAttachmentUploadBytes", () => {
  it("allows up to 2 GiB on any route when chunkedUploads is supported, and clamps older non-direct routes to 50 MiB", () => {
    const twoGiB = 2 * 1024 * 1024 * 1024;
    const fiftyMiB = 50 * 1024 * 1024;
    expect(directFileAttachmentUploadBytes(twoGiB, false, true)).toBe(twoGiB);
    expect(directFileAttachmentUploadBytes(twoGiB, false, false)).toBe(fiftyMiB);
    expect(directFileAttachmentUploadBytes(twoGiB, true, false)).toBe(twoGiB);
  });
});

describe("insertInAddedOrder", () => {
  const item = (id: string) => ({ id });
  const ids = (held: ReadonlyArray<{ readonly id: string }>) => held.map(({ id }) => id);

  it("puts a slow attachment ahead of the ones added while it was preparing", () => {
    const slow = beginAttachmentAddition();
    const slower = beginAttachmentAddition();
    const fast = beginAttachmentAddition();
    let held = insertInAddedOrder([item("before")], [item("fast")], fast);
    endAttachmentAddition(fast);
    // With no addition, like a path nobody wired up, it is appended.
    held = insertInAddedOrder(held, [item("unprepared")]);
    expect(ids(held)).toEqual(["before", "fast", "unprepared"]);
    // A preparing tile is drawn where its attachment will land.
    expect(addedOrderIndex(held, slower)).toBe(1);

    held = insertInAddedOrder(held, [item("slower-1"), item("slower-2")], slower);
    endAttachmentAddition(slower);
    held = insertInAddedOrder(held, [item("slow")], slow);
    endAttachmentAddition(slow);

    expect(ids(held)).toEqual(["before", "slow", "slower-1", "slower-2", "fast", "unprepared"]);
  });

  it("keeps a preparing attachment behind ones moved or restored into the draft meanwhile", () => {
    const slow = beginAttachmentAddition();
    // Added before `slow`, and only now back in the draft: a move or a restore has no addition.
    const held = insertInAddedOrder([], [item("earlier")]);

    expect(ids(insertInAddedOrder(held, [item("slow")], slow))).toEqual(["earlier", "slow"]);
    endAttachmentAddition(slow);
  });

  it("appends when nothing was added meanwhile, also after its addition has ended", () => {
    const first = beginAttachmentAddition();
    const second = beginAttachmentAddition();
    endAttachmentAddition(first);
    const held = insertInAddedOrder([item("held")], [item("first")], first);

    expect(ids(insertInAddedOrder(held, [item("second")], second))).toEqual([
      "held",
      "first",
      "second",
    ]);
    endAttachmentAddition(second);
  });
});
