import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isSameInstallationChannel,
  resolveChannelIdentity,
  resolveLegacyChannelIdentity,
  SEPARATE_CHANNEL_INSTALL_MESSAGE,
} from "@t3tools/shared/channelIdentity";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHANNELS,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
  releaseAssetUrl,
  updateFeedFileName,
  type CliReleaseChannel,
} from "@t3tools/shared/cliRelease";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  canonicalizeLauncherPath,
  ensurePinnedRuntimeInstalled,
  findPosixLaunchers,
  generatedWindowsForwarderTarget,
  generatedWindowsShimTarget,
  isOwnedVersionsTarget,
  isUnpublishedRelease,
  joinRawPosixPath,
  ownedLauncherNames,
  pinnedRuntimePaths,
  PinnedRuntimeInstallError,
  PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
  prunePinnedRuntimes,
  readPinnedRuntimeLaunchers,
  readPosixLauncher,
  recordPinnedRuntimeLauncher,
  resolveLauncherPath,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  decodeServiceUnit,
  isExactServiceVersion,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { followLauncherSymlinks, forkCliCommand, hostShellWord } from "./invocation.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";
import { formatCliHomeFlag, resolveCliCommand } from "./invocation.ts";
import { windowsForwarderShim } from "./windowsForwarderShim.ts";

import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as Cause from "effect/Cause";
import * as CliError from "effect/cli/CliError";

/** Use the launcher just repointed, not this process's old versioned executable. */
export const formatUpdatedLauncherCommand = (launcher: string, baseDir: string) =>
  `'${launcher.replaceAll("'", `'"'"'`)}' serve ${formatCliHomeFlag(baseDir)}`;

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

const isPinnedRuntimeInstallError = Schema.is(PinnedRuntimeInstallError);

const resolveGithubToken = (
  explicitToken: string | undefined,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined =>
  explicitToken?.trim() ||
  environment.GH_TOKEN?.trim() ||
  environment.GITHUB_TOKEN?.trim() ||
  undefined;

const buildAuthenticatedUpdateCommand = (input: {
  readonly requestedVersion?: string | undefined;
  readonly channel?: CliReleaseChannel | undefined;
  readonly allowDowngrade?: boolean;
  readonly assumeYes?: boolean;
}): string => {
  const parts = [forkCliCommand("update")];
  if (input.requestedVersion !== undefined) {
    parts.push(input.requestedVersion);
  } else if (input.channel !== undefined) {
    parts.push("--channel", input.channel);
  }
  if (input.allowDowngrade) parts.push("--allow-downgrade");
  if (input.assumeYes) parts.push("--yes");
  parts.push("--github-token", "$(gh auth token)");
  return parts.join(" ");
};

export const resolveNewestVersion = Effect.fn("cli.update.resolve_newest")(function* (
  channel: CliReleaseChannel,
  explicitGithubToken?: string | undefined,
  retryCommand?: string | undefined,
) {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = resolveGithubToken(explicitGithubToken, environment);
  // GitHub includes every asset and release note. Try a short first page for frequent
  // background checks, then restart at page one at full size to avoid skipping releases.
  const recentCount = channel === "nightly" ? 5 : 20;
  for (let page = channel === "preview" ? 1 : 0; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const url = page === 0 ? cliReleaseIndexPageUrl(1, recentCount) : cliReleaseIndexPageUrl(page);
    const request = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError((error) => {
        const status =
          HttpClientError.isHttpClientError(error) && error.reason._tag === "StatusCodeError"
            ? error.reason.response.status
            : undefined;
        if (githubToken !== undefined && (status === 401 || status === 403)) {
          return new CliUpdateError({
            reason:
              "GitHub rejected the provided token while listing S2Code releases. Check `--github-token` (or GH_TOKEN / GITHUB_TOKEN).",
            cause: error,
          });
        }
        return new CliUpdateError({ reason: "Could not list S2Code releases.", cause: error });
      }),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new CliUpdateError({
              reason: "Timed out listing s2code releases.",
              cause: new Cause.TimeoutError(),
            }),
          ),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: "The s2code release index had an unexpected shape.",
            cause,
          }),
      ),
    );
    const version = newestCliReleaseVersion(releases, channel, {
      includeDrafts: channel === "preview" && githubToken !== undefined,
    });
    if (version !== undefined) return version;
    if (releases.length === 0) break;
  }
  if (channel === "preview") {
    const command = retryCommand ?? buildAuthenticatedUpdateCommand({ channel: "preview" });
    return yield* new CliUpdateError({
      reason:
        githubToken === undefined
          ? `No published preview release was found. If it's behind auth, run \`${command}\`.`
          : "No preview release was found. Make sure your GitHub token has access to shuv1337/s2code.",
    });
  }
  return yield* new CliUpdateError({ reason: `No published ${channel} release was found.` });
});

export const readLauncherTarget = Effect.fn("cli.update.read_launcher_target")(function* (
  launcher: string,
  version = packageJson.version,
  baseDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = (yield* HostProcess.Platform) === "win32";
  // Untraced helper inside the `read_launcher_target` span.
  const readSmallFile = Effect.fnUntraced(function* (file: string) {
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File" || info.value.size > 4096n) {
      return undefined;
    }
    return yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  });
  const suffix = windows ? ".cmd" : "";
  const canonical = `${resolveChannelIdentity(version).executableName}${suffix}`;
  const legacy = path.join(
    path.dirname(launcher),
    `${resolveLegacyChannelIdentity(version).executableName}${suffix}`,
  );
  const samePath = (left: string, right: string) =>
    windows ? left.toLowerCase() === right.toLowerCase() : left === right;

  if (windows) {
    const content = yield* readSmallFile(launcher);
    if (content === undefined) return undefined;
    const forwardedCmd = generatedWindowsForwarderTarget(content);
    if (forwardedCmd !== undefined) {
      const resolvedForwarded = path.resolve(path.dirname(launcher), forwardedCmd);
      if (!samePath(path.basename(launcher), canonical) || !samePath(resolvedForwarded, legacy)) {
        return undefined;
      }
      const legacyContent = yield* readSmallFile(legacy);
      if (legacyContent === undefined) return undefined;
      const forwardedTarget = generatedWindowsShimTarget(legacyContent);
      if (forwardedTarget === undefined) return undefined;
      return { target: path.resolve(path.dirname(legacy), forwardedTarget), forwarder: true };
    }
    const directTarget = generatedWindowsShimTarget(content);
    if (directTarget === undefined) return undefined;
    return { target: path.resolve(path.dirname(launcher), directTarget), forwarder: false };
  }

  const platform = yield* HostProcess.Platform;
  const readPosix = Effect.fnUntraced(function* (file: string) {
    const parentReal =
      (yield* canonicalizeLauncherPath({
        target: path.dirname(file),
        platform,
      })) ?? path.dirname(file);
    const link = yield* fs.readLink(file).pipe(Effect.option);
    if (Option.isSome(link)) {
      return { target: joinRawPosixPath(parentReal, link.value) };
    }
    const parsed = yield* readPosixLauncher(file, { baseDir });
    if (parsed === undefined) return undefined;
    return {
      target: joinRawPosixPath(parentReal, parsed.target),
      ...(parsed.exportLine !== undefined ? { exportLine: parsed.exportLine } : {}),
    };
  });

  const entry = yield* readPosix(launcher);
  if (entry === undefined) return undefined;
  const canonicalEntryLocation = yield* canonicalizeLauncherPath({
    target: entry.target,
    platform,
    followLastSymlink: false,
  });
  const canonicalLegacyLocation = yield* canonicalizeLauncherPath({
    target: legacy,
    platform,
    followLastSymlink: false,
  });
  if (
    samePath(path.basename(launcher), canonical) &&
    canonicalEntryLocation !== undefined &&
    canonicalLegacyLocation !== undefined &&
    samePath(canonicalEntryLocation, canonicalLegacyLocation)
  ) {
    const forwarded = yield* readPosix(legacy);
    return forwarded === undefined ? undefined : { target: forwarded.target, forwarder: true };
  }
  return {
    target: entry.target,
    forwarder: false,
    ...(entry.exportLine !== undefined ? { exportLine: entry.exportLine } : {}),
  };
});

/** The version an update mirror's feed file for this platform offers on `channel`. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (
  mirror: { readonly organization: string; readonly feedUrl: string },
  channel: CliReleaseChannel,
) {
  if (channel === "preview") {
    return yield* new CliUpdateError({
      reason: `${mirror.organization}'s update mirror has no preview builds.`,
    });
  }
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(
    channel === "nightly" ? "nightly" : "latest",
    yield* HostProcess.Platform,
    yield* HostProcess.Architecture,
  );
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new CliUpdateError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const { fromYaml } = yield* Effect.promise(() => import("@t3tools/shared/schemaYaml"));
  const { version } = yield* Schema.decodeEffect(
    fromYaml(Schema.Struct({ version: Schema.String })),
  )(body).pipe(Effect.mapError(() => unreadable));
  if (!isExactServiceVersion(version) || cliReleaseChannelOf(version) !== channel) {
    return yield* unreadable;
  }
  return version;
});

/**
 * Only a launcher that already points into this home's `runtime/versions` tree is touched; a
 * plain copy of the executable, or a launcher for some other install, is left alone. It is
 * recorded before it moves, so prune never meets a repointed launcher it does not know about.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
  readonly currentVersion?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const ownsTarget = (candidate: string) =>
    isOwnedVersionsTarget({ versionsDir, realVersionsDir, candidate, platform });
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not record the s2code launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
  // Keep outer aliases intact: start from the link that points into runtime/versions. A forwarder
  // already names its legacy command, so it stays the launcher.
  const launchedAs =
    platform === "win32" ||
    (yield* readLauncherTarget(input.launchedAs, input.currentVersion, input.baseDir))?.forwarder
      ? input.launchedAs
      : ((yield* followLauncherSymlinks(input.launchedAs))?.launcher ?? input.launchedAs);
  // argv0 names the runtime, not the script that ran it, so repoint every one that runs it.
  const launchers =
    platform === "win32"
      ? yield* findWindowsShims(input.launchedAs, input.currentVersion, versionsDir)
      : yield* findPosixLaunchers({
          launchedAs,
          versionsDir,
          version: input.currentVersion,
        });
  const launcher = launchers[0];
  if (launcher === undefined) return Option.none<string>();
  const current = yield* readLauncherTarget(launcher, input.currentVersion, input.baseDir);
  if (current === undefined || !(yield* ownsTarget(current.target))) return Option.none<string>();
  if (platform !== "win32" && path.resolve(input.launchedAs) !== path.resolve(launcher)) {
    const launchedAsIsLink = yield* fs.readLink(input.launchedAs).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (launchedAsIsLink) {
      yield* remember(input.launchedAs);
    }
  }
  const version = input.currentVersion ?? packageJson.version;
  const aliases = new Set(
    launchers.flatMap((owned) => [
      owned,
      ...[
        resolveChannelIdentity(version).executableName,
        resolveLegacyChannelIdentity(version).executableName,
        "s2c",
      ].map((name) =>
        path.join(path.dirname(owned), `${name}${platform === "win32" ? ".cmd" : ""}`),
      ),
    ]),
  );
  const samePath = (left: string, right: string) =>
    platform === "win32"
      ? path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
      : path.resolve(left) === path.resolve(right);
  // Read every alias before rewriting any, so a forwarder still names its legacy shim's old target.
  const read = yield* Effect.forEach(aliases, (alias) =>
    Effect.gen(function* () {
      const existing = yield* readLauncherTarget(alias, version, input.baseDir);
      if (existing === undefined || !(yield* ownsTarget(existing.target))) return [];
      // Beside another launcher that runs this runtime, a sibling may run a different version.
      if (
        !launchers.some((owned) => samePath(owned, alias)) &&
        !samePath(path.dirname(alias), path.dirname(launcher)) &&
        !samePath(existing.target, current.target)
      ) {
        return [];
      }
      return [{ alias, existing }];
    }),
  );
  for (const { alias, existing } of read.flat()) {
    yield* remember(alias);
    if (existing.forwarder) {
      // Unix keeps the symlink. Windows rewrites the bytes in place so a shim
      // from before the repair still points at the legacy command, not the exe.
      if (platform !== "win32") continue;
      const legacyShim = path.join(
        path.dirname(alias),
        `${resolveLegacyChannelIdentity(version).executableName}.cmd`,
      );
      const repaired = windowsForwarderShim(legacyShim);
      if ((yield* fs.readFileString(alias).pipe(Effect.orElseSucceed(() => ""))) === repaired) {
        continue;
      }
      yield* fs.writeFileString(alias, repaired).pipe(
        Effect.mapError(
          (cause) =>
            new CliUpdateError({
              reason: `Could not update the s2code launcher at ${alias}.`,
              cause,
            }),
        ),
      );
      continue;
    }
    const replacement =
      platform === "win32"
        ? fs.writeFileString(alias, `@echo off\r\n"${input.targetEntryPath}" %*`)
        : writePosixLauncher({
            launcher: alias,
            executable: input.targetEntryPath,
            exclusive: false,
            exportLine: existing.exportLine,
          });
    yield* replacement.pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not update the s2code launcher at ${alias}.`,
            cause,
          }),
      ),
    );
  }
  if (platform !== "win32") {
    const realLaunchers = new Set<string>();
    for (const owned of launchers) {
      const real = yield* canonicalizeLauncherPath({ target: owned, platform });
      if (real !== undefined) realLaunchers.add(real);
    }
    if (realLaunchers.size > 0) {
      const environment = yield* HostProcess.Environment;
      const home = environment["HOME"]?.trim() || (yield* HostProcess.HomeDirectory);
      const cwd = yield* HostProcess.WorkingDirectory;
      const searchPath = environment["PATH"] ?? "";
      const aliasDirs = new Set<string>([
        ...[
          environment["S2CODE_INSTALL_BIN_DIR"]?.trim(),
          environment["SHUV2CODE_INSTALL_BIN_DIR"]?.trim(),
          environment["T3CODE_INSTALL_BIN_DIR"]?.trim(),
        ].filter((entry): entry is string => entry !== undefined && entry.length > 0),
        path.join(home, ".local", "bin"),
        ...(searchPath.length === 0
          ? []
          : searchPath.split(":").map((directory) => path.resolve(cwd, directory || "."))),
      ]);
      const names = ownedLauncherNames(version, "linux");
      for (const directory of aliasDirs) {
        for (const name of names) {
          const candidate = path.join(directory, name);
          if (launchers.some((owned) => path.resolve(candidate) === path.resolve(owned))) continue;
          const isLink = yield* fs.readLink(candidate).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!isLink) continue;
          const resolved = yield* canonicalizeLauncherPath({ target: candidate, platform });
          if (resolved !== undefined && realLaunchers.has(resolved)) {
            yield* remember(candidate);
          }
        }
      }
    }
  }
  return Option.some(launcher);
});

/**
 * On Windows a `.cmd` shim is what PATH resolves, but the executable it runs
 * only ever sees its own path. Walk PATH and recorded launchers for the channel's shims
 * whose target is the running executable; those are the launchers the install script wrote.
 */
const findWindowsShims = Effect.fn("cli.update.find_windows_shims")(function* (
  executablePath: string,
  version = packageJson.version,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const channelNames = [
    `${resolveChannelIdentity(version).executableName}.cmd`,
    `${resolveLegacyChannelIdentity(version).executableName}.cmd`,
  ];
  const channelNameSet = new Set(channelNames.map((name) => name.toLowerCase()));
  const fallbackNames = ownedLauncherNames(version, "win32").filter(
    (name) => !channelNameSet.has(name.toLowerCase()),
  );
  const allNameSet = new Set([...channelNames, ...fallbackNames].map((name) => name.toLowerCase()));
  const directories = [
    ...(environment["S2CODE_INSTALL_BIN_DIR"] ? [environment["S2CODE_INSTALL_BIN_DIR"]] : []),
    ...(environment["SHUV2CODE_INSTALL_BIN_DIR"] ? [environment["SHUV2CODE_INSTALL_BIN_DIR"]] : []),
    ...(environment["T3CODE_INSTALL_BIN_DIR"] ? [environment["T3CODE_INSTALL_BIN_DIR"]] : []),
    ...(versionsDir !== undefined
      ? [path.join(path.dirname(path.dirname(versionsDir)), "bin")]
      : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ].filter((entry) => entry.trim().length > 0);
  const primaryCandidates: Array<string> = [];
  const fallbackCandidates: Array<string> = [];
  const channelOwnedDirs = new Set<string>();
  // Untraced helper inside the `find_windows_shim` span.
  const dirHasChannelShim = Effect.fnUntraced(function* (directory: string) {
    const key = path.resolve(directory).toLowerCase();
    if (channelOwnedDirs.has(key)) return true;
    for (const name of channelNames) {
      const candidate = path.join(directory, name);
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        channelOwnedDirs.add(key);
        return true;
      }
    }
    return false;
  });
  for (const directory of directories) {
    for (const name of channelNames) {
      primaryCandidates.push(path.join(directory, name));
    }
    // Preserve channel isolation: when a channel-suffixed shim exists in this directory,
    // do not fall back to un-suffixed command names in the same directory.
    if (!(yield* dirHasChannelShim(directory))) {
      for (const name of fallbackNames) {
        fallbackCandidates.push(path.join(directory, name));
      }
    }
  }
  if (versionsDir !== undefined) {
    const recorded = yield* readPinnedRuntimeLaunchers(path.dirname(path.dirname(versionsDir)));
    for (const shimPath of recorded) {
      const base = path.basename(shimPath).toLowerCase();
      if (channelNameSet.has(base)) {
        primaryCandidates.push(shimPath);
      } else if (allNameSet.has(base) && !(yield* dirHasChannelShim(path.dirname(shimPath)))) {
        fallbackCandidates.push(shimPath);
      }
    }
  }
  const shims: Array<string> = [];
  const seen = new Set<string>();
  for (const shimPath of [...primaryCandidates, ...fallbackCandidates]) {
    const key = path.resolve(shimPath).toLowerCase();
    if (seen.has(key)) continue;
    const target = (yield* readLauncherTarget(shimPath, version))?.target;
    if (
      target !== undefined &&
      path.resolve(target).toLowerCase() === path.resolve(executablePath).toLowerCase()
    ) {
      seen.add(key);
      shims.push(shimPath);
    }
  }
  return shims;
});

/** The first of {@link findWindowsShims}: the shim a user most likely ran. */
export const findWindowsShim = (
  executablePath: string,
  version = packageJson.version,
  versionsDir?: string,
) => findWindowsShims(executablePath, version, versionsDir).pipe(Effect.map((shims) => shims[0]));

const updateFlags = {
  ...projectLocationFlags,
  channel: Flag.Literals("channel", CLI_RELEASE_CHANNELS).pipe(
    Flag.withDescription(
      "The installed release channel. Install other channels separately; updates cannot switch channels.",
    ),
    Flag.optional,
  ),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
  githubToken: Flag.String("github-token").pipe(
    Flag.withDescription(
      "GitHub token for listing and downloading unlisted preview releases. Defaults to GH_TOKEN or GITHUB_TOKEN.",
    ),
    Flag.optional,
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact version to install. Defaults to the newest release on the channel.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    "Download a newer s2code and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        channel: Option.getOrUndefined(flags.channel),
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        githubToken: Option.getOrUndefined(flags.githubToken),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(CliService.layer(config), ProcessRunner.layer, ManagedPolicy.layer),
        ),
        // Without a cause, the message is the whole story: print it, not a stack.
        Effect.catchIf(
          (error) => error._tag === "CliUpdateError" && error.cause === undefined,
          (error) =>
            Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
        ),
      );
    }),
  ),
);

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  readonly serviceInstalled: boolean;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (input.serviceInstalled && (yield* belongsToBootService(state.value.pid))) return undefined;
  return state.value;
});

export const isForkBootServiceCgroup = (cgroup: string) =>
  cgroup
    .split("\n")
    .some((line) => /\/(?:s2code|shuv2code)-v2(?:-nightly|-preview)?\.service(?:\/|$)/.test(line));

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return Option.isSome(cgroup) && isForkBootServiceCgroup(cgroup.value);
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly channel: CliReleaseChannel | undefined;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly currentVersion?: string;
  readonly githubToken?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);
  const githubToken = resolveGithubToken(input.githubToken, environment);

  const currentVersion = input.currentVersion ?? packageJson.version;
  if (
    input.channel !== undefined &&
    input.channel !== resolveChannelIdentity(currentVersion).channel
  )
    return yield* new CliUpdateError({ reason: SEPARATE_CHANNEL_INSTALL_MESSAGE });
  const channel = input.channel ?? resolveChannelIdentity(currentVersion).channel;
  const refusal = managedUpdateRefusal(
    policy.document,
    input.requestedVersion === undefined ? channel : cliReleaseChannelOf(input.requestedVersion),
  );
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (input.requestedVersion !== undefined && !isExactServiceVersion(input.requestedVersion)) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact s2code version.`,
    });
  }
  const retryCommand = buildAuthenticatedUpdateCommand({
    requestedVersion: input.requestedVersion,
    channel: input.channel,
    allowDowngrade: input.allowDowngrade,
    assumeYes: input.assumeYes,
  });
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const targetVersion = yield* (
    input.requestedVersion !== undefined
      ? Effect.succeed(input.requestedVersion)
      : mirror === undefined
        ? resolveNewestVersion(channel, githubToken, retryCommand)
        : resolveMirrorVersion(mirror, channel)
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));
  const targetChannel = resolveChannelIdentity(targetVersion).channel;
  if (!isSameInstallationChannel(currentVersion, targetVersion))
    return yield* new CliUpdateError({ reason: SEPARATE_CHANNEL_INSTALL_MESSAGE });

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceInstalled,
  });
  const serviceVersion = serviceInstalled ? status.installedVersion : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `s2code and its background service are already on ${targetVersion} (${targetChannel}).`
        : `s2code is already on ${targetVersion} (${targetChannel}).`,
    );
    return;
  }
  if (!input.allowDowngrade && compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    return yield* new CliUpdateError({
      reason: `s2code@${targetVersion} is older than the installed ${newestInstalled}. Pass --allow-downgrade to install it anyway.`,
    });
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion} (${targetChannel}).`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion} (${targetChannel}).`
        : alreadyOnDisk
          ? "Switching S2Code"
          : "Updating S2Code",
    executableCurrent
      ? ""
      : `${currentVersion} → ${targetVersion}${targetChannel === "stable" ? "" : ` (${targetChannel})`}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this S2Code home. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        `  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run \`${yield* resolveCliCommand("service restart", input.baseDir)}\` later.`,
      );
    }
  }

  const releaseBaseUrl =
    mirror?.feedUrl ?? (environment[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined);
  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl,
    githubToken: releaseBaseUrl === undefined ? githubToken : undefined,
    requirePublishedRelease: mirror !== undefined,
    validate: (runtime) =>
      runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `s2code@${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so s2code did not switch to it.`,
                  }),
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(
      (error): error is PinnedRuntimeInstallError =>
        isPinnedRuntimeInstallError(error) &&
        releaseBaseUrl === undefined &&
        githubToken !== undefined &&
        error.downloadHost === "api.github.com" &&
        (error.httpStatus === 401 || error.httpStatus === 403),
      (error) =>
        Effect.fail(
          new CliUpdateError({
            reason:
              "GitHub rejected the provided token while downloading S2Code. Check `--github-token` (or GH_TOKEN / GITHUB_TOKEN).",
            cause: error,
          }),
        ),
    ),
    Effect.catchIf(isUnpublishedRelease, () => {
      if (mirror !== undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `${mirror.organization}'s update mirror has no s2code@${targetVersion} for this machine.`,
          }),
        );
      }
      if (githubToken === undefined) {
        return Effect.fail(
          new CliUpdateError({
            reason: `No release archive was found for s2code@${targetVersion}. If it's behind auth, run \`${retryCommand}\`.`,
          }),
        );
      }
      return Effect.fail(
        new CliUpdateError({
          reason: `No release archive was published for s2code@${targetVersion}. Check that your token can read the S2Code release.`,
        }),
      );
    }),
  );

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    currentVersion,
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) =>
        target.install({ allowDowngrade: input.allowDowngrade, start: restartService }),
      ),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError(
        (error) =>
          new CliUpdateError({
            reason: `s2code@${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
            cause: error,
          }),
      ),
    );
  }

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const unit = yield* fs
      .readFile(status.unitPath)
      .pipe(Effect.map(decodeServiceUnit), Effect.option);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references: Option.toArray(Option.flatMapNullishOr(unit, BootService.bootServiceProgramOf)),
    });
  }

  progress.success(`Installed S2Code ${targetVersion}`);
  if (Option.isSome(repointed)) {
    yield* Console.log(
      `  Run \`${formatUpdatedLauncherCommand(repointed.value, input.baseDir)}\` to get started.\n`,
    );
  } else {
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const entry =
      platform === "win32" ? runtime.entryPath : hostShellWord(platform, runtime.entryPath);
    yield* Console.log(`  Run ${entry}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`${yield* resolveCliCommand("service restart", input.baseDir)}\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its S2Code home could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir ?? "another S2Code home"} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});
