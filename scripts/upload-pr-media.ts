#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";

const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const videoExtensions = new Set([".mp4", ".mov", ".webm"]);
const maxFileSize = 25 * 1024 * 1024;
const gistIdPattern = /^[a-f0-9]+$/i;
const gistAuthHelp =
  "Run `gh auth refresh -h github.com -s gist`, or use an active GitHub credential with gist write access.";

class PrMediaError extends Schema.TaggedError<PrMediaError>()("PrMediaError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const validatePrMedia = Effect.fn("uploadPrMedia.validatePrMedia")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const extension = path.extname(file).toLowerCase();
  const image = imageExtensions.has(extension);
  if (!image && !videoExtensions.has(extension)) {
    return yield* new PrMediaError({ message: `Unsupported image or video format: ${file}` });
  }

  const source = path.resolve(file);
  const info = yield* fs
    .stat(source)
    .pipe(
      Effect.mapError(
        (cause) =>
          new PrMediaError({ message: `Cannot read ${file}; check that the file exists.`, cause }),
      ),
    );
  if (info.type !== "File" || info.size === 0n || info.size > maxFileSize) {
    return yield* new PrMediaError({
      message: `${file} must be a non-empty regular file no larger than 25 MiB.`,
    });
  }
  return { source, stem: path.basename(file, path.extname(file)), extension, image };
});

export function namePrMedia(
  media: ReadonlyArray<Effect.Success<ReturnType<typeof validatePrMedia>>>,
  existingNames: ReadonlyArray<string>,
) {
  const taken = new Set(existingNames.map((name) => name.toLowerCase()));
  return media.map((file) => {
    const stem = file.stem
      .replace(/[^a-z0-9_-]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 120);
    const base = stem || "media";
    let filename = `${base}${file.extension}`;
    for (let suffix = 2; taken.has(filename.toLowerCase()); suffix++) {
      filename = `${base}-${suffix}${file.extension}`;
    }
    taken.add(filename.toLowerCase());
    return { ...file, filename };
  });
}

export function formatPrMediaLink(
  owner: string,
  gistId: string,
  sha: string,
  file: { readonly filename: string; readonly image: boolean },
) {
  const url = `https://gist.githubusercontent.com/${owner}/${gistId}/raw/${sha}/${file.filename}`;
  return { url, markdown: `${file.image ? "!" : ""}[${file.filename}](${url})` };
}

const runCommand = Effect.fn("uploadPrMedia.runCommand")(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd: string,
  failureMessage: string,
) {
  // Never forward CLI diagnostics: users may have enabled GH_DEBUG or GIT_TRACE.
  const child = yield* ChildProcess.make(program, args, {
    cwd,
    stdin: "ignore",
    stderr: "ignore",
    env: { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
    extendEnv: true,
  }).pipe(Effect.mapError((cause) => new PrMediaError({ message: failureMessage, cause })));
  const [output, status] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  ).pipe(Effect.mapError((cause) => new PrMediaError({ message: failureMessage, cause })));
  if (status !== 0) {
    return yield* new PrMediaError({ message: `${failureMessage} (${program} exit ${status})` });
  }
  return output.trim();
}, Effect.scoped);

const uploadPrMedia = Effect.fn("uploadPrMedia")(function* (input: {
  readonly files: ReadonlyArray<string>;
  readonly gist: string | undefined;
  readonly description: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const media = yield* Effect.forEach(input.files, validatePrMedia);
  if (!(yield* resolveCommandPath("gh"))) {
    return yield* new PrMediaError({
      message: "Install GitHub CLI (`gh`): https://cli.github.com/. Then run `gh auth login`.",
    });
  }
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-media-" });
  const owner = yield* runCommand(
    "gh",
    ["api", "user", "--jq", ".login"],
    temp,
    "Could not identify the GitHub account. Run `gh auth login -h github.com`.",
  );
  if (!/^[a-z0-9-]+$/i.test(owner)) {
    return yield* new PrMediaError({ message: "GitHub CLI did not return an account login." });
  }

  const placeholder = "upload-pr-media.txt";
  let gistId = input.gist;
  if (gistId === undefined) {
    // Gist creation needs a text file; Git uploads the media bytes in the next commit.
    yield* fs.writeFileString(path.join(temp, placeholder), "PR media upload\n");
    const gistUrl = yield* runCommand(
      "gh",
      ["gist", "create", "--desc", input.description, placeholder],
      temp,
      `Could not create the gist. ${gistAuthHelp}`,
    );
    gistId = gistUrl.split("/").at(-1);
    if (gistId === undefined || !gistIdPattern.test(gistId)) {
      return yield* new PrMediaError({ message: "GitHub CLI did not return a gist ID." });
    }
  }

  const checkout = path.join(temp, "gist");
  const remote = `https://gist.github.com/${gistId}.git`;
  yield* runCommand(
    "gh",
    ["gist", "clone", remote, checkout],
    temp,
    `Could not clone gist ${gistId}. Check that it exists and is accessible. ${gistAuthHelp}`,
  );
  const git = (args: ReadonlyArray<string>, failureMessage: string) =>
    runCommand("git", args, checkout, failureMessage);
  if (input.gist === undefined) {
    yield* git(["rm", "--", placeholder], `Could not remove the placeholder from gist ${gistId}.`);
  }
  const files = namePrMedia(media, yield* fs.readDirectory(checkout));
  for (const file of files) {
    yield* fs.copyFile(file.source, path.join(checkout, file.filename));
  }
  yield* git(
    ["add", "--force", "--", ...files.map(({ filename }) => filename)],
    `Could not stage PR media in gist ${gistId}.`,
  );
  yield* git(
    ["commit", "-m", "Upload PR media"],
    `Could not commit to gist ${gistId}. Check Git's \`user.name\`, \`user.email\`, and signing settings.`,
  );
  yield* git(
    [
      "-c",
      "credential.https://gist.github.com.helper=",
      "-c",
      "credential.https://gist.github.com.helper=!gh auth git-credential",
      "push",
      remote,
      "HEAD",
    ],
    `Could not push gist ${gistId}. Check that the active GitHub account owns it. ${gistAuthHelp} Retry with \`--gist ${gistId}\`.`,
  );
  const sha = yield* git(["rev-parse", "HEAD"], `Could not read the revision of gist ${gistId}.`);
  for (const file of files) {
    const { url, markdown } = formatPrMediaLink(owner, gistId, sha, file);
    yield* Console.log(`${url}\n${markdown}`);
  }
}, Effect.scoped);

const command = Command.make(
  "upload-pr-media",
  {
    files: Argument.String("files").pipe(Argument.variadic({ min: 1 })),
    gist: Flag.String("gist").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(gistIdPattern))),
      Flag.withDescription("Reuse a gist owned by the active GitHub account."),
      Flag.optional,
      Flag.map(Option.getOrUndefined),
    ),
    description: Flag.String("description").pipe(
      Flag.withDescription("Description for a new gist."),
      Flag.withDefault("PR media"),
    ),
  },
  uploadPrMedia,
).pipe(Command.withDescription("Upload PR images and videos to an unlisted GitHub gist."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
