import { describe, expect, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { formatPrMediaLink, namePrMedia, validatePrMedia } from "./upload-pr-media.ts";

function mockStat(type: FileSystem.File.Type, size: number) {
  return FileSystem.makeNoop({
    stat: () =>
      Effect.succeed({
        type,
        size: ByteSize.bytes(size),
        dev: 0n,
        mode: 0,
        atime: Option.none(),
        mtime: Option.none(),
        birthtime: Option.none(),
        ino: Option.none(),
        nlink: Option.none(),
        uid: Option.none(),
        gid: Option.none(),
        rdev: Option.none(),
        blksize: Option.none(),
        blocks: Option.none(),
      }),
  });
}

describe("validatePrMedia", () => {
  it.effect("accepts a supported regular file at the size limit", () =>
    Effect.gen(function* () {
      const media = yield* validatePrMedia("/captures/after.JPG").pipe(
        Effect.provide(Path.layer),
        Effect.provideService(FileSystem.FileSystem, mockStat("File", 25 * 1024 * 1024)),
      );
      expect(media).toEqual({
        source: "/captures/after.JPG",
        stem: "after",
        extension: ".jpg",
        image: true,
      });
    }),
  );

  it.effect.each([
    ["capture.svg", mockStat("File", 100), /Unsupported image or video format/],
    ["missing.png", FileSystem.makeNoop({}), /check that the file exists/],
    ["folder.png", mockStat("Directory", 100), /non-empty regular file/],
    ["empty.png", mockStat("File", 0), /non-empty regular file/],
    ["huge.mp4", mockStat("File", 25 * 1024 * 1024 + 1), /no larger than 25 MiB/],
  ] as const)("rejects %s before any upload", ([file, fs, message]) =>
    Effect.gen(function* () {
      const error = yield* validatePrMedia(file).pipe(
        Effect.provide(Path.layer),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.flip,
      );
      expect(error.message).toMatch(message);
    }),
  );
});

it("sanitizes names and avoids collisions with gist files and earlier uploads", () => {
  const capture = { source: "/capture.png", extension: ".png", image: true };
  const files = namePrMedia(
    [
      { ...capture, stem: "Before [menu] " },
      { ...capture, stem: "Before menu" },
      { ...capture, stem: "🖼️" },
    ],
    ["before-menu.PNG", "before-menu-2.png"],
  );
  expect(files.map(({ filename }) => filename)).toEqual([
    "Before-menu-3.png",
    "Before-menu-4.png",
    "media.png",
  ]);
});

it("prints revision-pinned raw URLs and embeds only images", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const base = `https://gist.githubusercontent.com/octocat/abcdef/raw/${sha}`;
  expect(
    formatPrMediaLink("octocat", "abcdef", sha, { filename: "after.png", image: true }),
  ).toEqual({
    url: `${base}/after.png`,
    markdown: `![after.png](${base}/after.png)`,
  });
  expect(
    formatPrMediaLink("octocat", "abcdef", sha, { filename: "demo.webm", image: false }),
  ).toEqual({
    url: `${base}/demo.webm`,
    markdown: `[demo.webm](${base}/demo.webm)`,
  });
});
