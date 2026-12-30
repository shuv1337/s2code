// oxlint-disable effecttsgo/node-builtin-import -- the Windows cleanup child must outlive this process, and scoped ChildProcess kills children on exit
// Windows cleanup must outlive this executable to delete its directory; scoped ChildProcess kills children on exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";

import * as BootService from "../cloud/bootService.ts";
import {
  findPosixLauncher,
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import { resolveServerInstallation, resolveUninstallGuidance } from "./invocation.ts";
import {
  resolveChannelIdentity,
  resolveLegacyChannelIdentity,
} from "@t3tools/shared/channelIdentity";
import packageJson from "../../package.json" with { type: "json" };
import { findWindowsShim, readLauncherTarget } from "./update.ts";
import { windowsForwarderShim } from "./windowsForwarderShim.ts";
import { awaitDetachedSpawn } from "../process/windowsVerbatimSpawn.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";

export class CliUninstallError extends Schema.TaggedError<CliUninstallError>()(
  "CliUninstallError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface UninstallPlan {
  readonly service: boolean;
  readonly otherHomeService: string | undefined;
  /** The unit of an installed service whose T3 home could not be read. */
  readonly unknownHomeService: string | undefined;
  readonly versionsDir: string;
  readonly launchers: ReadonlyArray<string>;
  readonly runtimeDir: string | undefined;
  /** `service.env` opens this home to the network, which the next install must not inherit. */
  readonly networkSettings: string | undefined;
  readonly userdataDir: string;
}

const NETWORK_SETTINGS = ["S2CODE_LAN", "SHUV2CODE_LAN", "S2CODE_HOST", "SHUV2CODE_HOST"] as const;

/** Delete only launchers targeting this home's runtime/versions. */
export const findOwnedLauncher = Effect.fn("cli.uninstall.find_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly versionsDir: string;
  readonly version?: string;
}) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return undefined;
  if (platform === "win32") {
    const shimPath = yield* findWindowsShim(input.launchedAs, input.version);
    if (shimPath === undefined) return undefined;
    const fs = yield* FileSystem.FileSystem;
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.orElseSucceed(() => ""));
    const legacy = path.join(
      path.dirname(shimPath),
      `${resolveLegacyChannelIdentity(input.version ?? packageJson.version).executableName}.cmd`,
    );
    if (
      generatedWindowsShimTarget(contents) === undefined &&
      contents !== windowsForwarderShim(legacy)
    )
      return undefined;
    return (yield* ownsLauncher(shimPath, input.versionsDir, input.version)) ? shimPath : undefined;
  }
  if (
    !isVersionExecutable(path, input.versionsDir, input.launchedAs) &&
    ![
      resolveChannelIdentity(input.version ?? packageJson.version).executableName,
      resolveLegacyChannelIdentity(input.version ?? packageJson.version).executableName,
      "s2c",
    ].includes(path.basename(input.launchedAs))
  )
    return undefined;
  return yield* findPosixLauncher({
    launchedAs: input.launchedAs,
    versionsDir: input.versionsDir,
    version: input.version,
  });
});

/**
 * Whether `launcher` is a link, unedited `t3` script, unedited `t3.cmd`, or the canonical `.cmd`
 * forwarder to such a legacy shim, into this home's runtime/versions.
 */
const ownsLauncher = Effect.fn("cli.uninstall.owns_launcher")(function* (
  launcher: string,
  versionsDir: string,
  version?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const scriptTarget =
    platform === "win32"
      ? (yield* readLauncherTarget(launcher, version))?.target
      : yield* readPosixLauncherTarget(launcher);
  // The link or script text keeps a pruned (dangling) target; the real path sees through a
  // symlinked or junctioned T3 home.
  const targets = [
    ...(platform === "win32"
      ? []
      : [
          yield* fs.readLink(launcher).pipe(
            Effect.map((link) => path.resolve(path.dirname(launcher), link)),
            Effect.orElseSucceed(() => undefined),
          ),
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined)),
        ]),
    scriptTarget,
    scriptTarget !== undefined
      ? yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => undefined))
      : undefined,
  ];
  return targets.some(
    (target) =>
      target !== undefined &&
      (isVersionExecutable(path, versionsDir, target) ||
        isVersionExecutable(path, realVersionsDir, target)),
  );
});

/**
 * Launchers recorded in `runtime/launchers` by the install scripts and `t3 install` that still
 * point into this home's runtime/versions. npx can run a different version than the installed
 * one, so the launcher this process started from does not always name them.
 */
export const findRecordedLaunchers = Effect.fn("cli.uninstall.find_recorded_launchers")(function* (
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs
    .readFileString(path.join(path.dirname(versionsDir), "launchers"))
    .pipe(Effect.orElseSucceed(() => ""));
  const owned: Array<string> = [];
  for (const launcher of recorded.split(/\r?\n/).filter(Boolean)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

/**
 * The launchers in the install bin dir and on PATH that point into this home's
 * runtime/versions. Installs from before launchers were recorded left them unrecorded.
 */
const findUnrecordedLaunchers = Effect.fn("cli.uninstall.find_unrecorded_launchers")(function* (
  versionsDir: string,
  names: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const candidates = [
    // Resolved as `s2code install` resolves it.
    path.resolve(
      environment["S2CODE_INSTALL_BIN_DIR"]?.trim() ||
        environment["SHUV2CODE_INSTALL_BIN_DIR"]?.trim() ||
        path.join(home, ".local", "bin"),
    ),
    // A relative PATH entry names a different folder in every working directory.
    ...(environment["PATH"] ?? environment["Path"] ?? "")
      .split(platform === "win32" ? ";" : ":")
      .filter((directory) => path.isAbsolute(directory)),
  ]
    .flatMap((directory) =>
      names.map((name) => path.join(directory, platform === "win32" ? `${name}.cmd` : name)),
    )
    // A version's own entry on PATH goes with the runtime directory.
    .filter((candidate) => !launcherOwnsVersionsDir(path, versionsDir, candidate));
  const owned: Array<string> = [];
  for (const launcher of new Set(candidates)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

// cmd.exe needs verbatim quoting and literal paths, with delayed expansion disabled. The shell
// starts in System32 and runs ping from there, whatever directory `t3 uninstall` was run in.
// Detached, it has no console, so ping would open a window of its own without headless conhost.
export function spawnWindowsRemoval(environment: NodeJS.ProcessEnv, dir: string) {
  const ping = windowsSystem32Path(environment, "ping.exe");
  const conhost = windowsSystem32Path(environment, "conhost.exe");
  return NodeChildProcess.spawn(
    environment["ComSpec"] ?? environment["COMSPEC"] ?? windowsSystem32Path(environment, "cmd.exe"),
    [
      "/d",
      "/v:off",
      "/s",
      "/c",
      '"start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%T3_UNINSTALL_RUNTIME%""',
    ],
    {
      cwd: NodePath.win32.dirname(ping),
      env: {
        ...process.env,
        T3_UNINSTALL_CONHOST: conhost,
        T3_UNINSTALL_PING: ping,
        T3_UNINSTALL_RUNTIME: dir,
      },
      windowsVerbatimArguments: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

const planUninstall = Effect.fn("cli.uninstall.plan")(function* (input: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  const installedBaseDir =
    status.supported && status.installed ? status.installedBaseDir : undefined;
  const servesThisHome = installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const identities = [
    resolveChannelIdentity(packageJson.version),
    resolveLegacyChannelIdentity(packageJson.version),
  ];
  const ownsUnit =
    status.unitPath !== undefined &&
    identities
      .flatMap((identity) => [`${identity.serviceName}.service`, `${identity.serviceLabel}.plist`])
      .includes(path.basename(status.unitPath));
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const runtimeDir = path.dirname(versionsDir);
  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const launcher = yield* findOwnedLauncher({ launchedAs, versionsDir });
  const launchers = launcher === undefined ? [] : [launcher];
  if (launcher !== undefined) {
    const platform = yield* HostProcess.Platform;
    for (const name of new Set([...identities.map((identity) => identity.executableName), "s2c"])) {
      const candidate = path.join(
        path.dirname(launcher),
        `${name}${platform === "win32" ? ".cmd" : ""}`,
      );
      if (launchers.includes(candidate)) continue;
      if (platform === "win32") {
        const target = (yield* readLauncherTarget(candidate))?.target;
        if (target !== undefined && launcherOwnsVersionsDir(path, versionsDir, target)) {
          launchers.push(candidate);
        }
      } else if (yield* findOwnedLauncher({ launchedAs: candidate, versionsDir })) {
        launchers.push(candidate);
      }
    }
  }
  const serviceEnv = yield* CliService.readServiceEnv(input.baseDir);
  const owned = [
    ...new Set([
      ...launchers,
      ...(yield* findRecordedLaunchers(versionsDir)),
      ...(yield* findUnrecordedLaunchers(versionsDir, [
        ...new Set([...identities.map((identity) => identity.executableName), "s2c"]),
      ])),
    ]),
  ];
  // A canonical forwarder is owned through its legacy shim, so it is removed first.
  const forwarders = new Set<string>();
  if ((yield* HostProcess.Platform) === "win32") {
    for (const candidate of owned) {
      if ((yield* readLauncherTarget(candidate))?.forwarder === true) forwarders.add(candidate);
    }
  }
  const plan: UninstallPlan = {
    service: servesThisHome && ownsUnit,
    otherHomeService: servesThisHome || !ownsUnit ? undefined : installedBaseDir,
    unknownHomeService:
      status.supported && status.installed && ownsUnit && installedBaseDir === undefined
        ? status.unitPath
        : undefined,
    versionsDir,
    launchers: [
      ...owned.filter((candidate) => forwarders.has(candidate)),
      ...owned.filter((candidate) => !forwarders.has(candidate)),
    ],
    runtimeDir: (yield* fs.exists(runtimeDir).pipe(Effect.orElseSucceed(() => false)))
      ? runtimeDir
      : undefined,
    networkSettings: NETWORK_SETTINGS.some((key) => Object.hasOwn(serviceEnv.entries, key))
      ? serviceEnv.path
      : undefined,
    userdataDir: path.join(input.baseDir, "userdata"),
  };
  return plan;
});

export const uninstallCommand = Command.make("uninstall", {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Remove this fork installation: its background service, launcher, and downloaded versions. Your projects and threads are kept.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, { prepareDirectories: false });
      return yield* runUninstall({ baseDir: config.baseDir, assumeYes: flags.yes }).pipe(
        Effect.provide(CliService.layer(config)),
        // Without a cause, the message is the whole story: print it, not a stack.
        Effect.catchIf(
          (error) => error._tag === "CliUninstallError" && error.cause === undefined,
          (error) =>
            Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
        ),
      );
    }),
  ),
);

const logLeftService = (plan: UninstallPlan) =>
  plan.unknownHomeService !== undefined
    ? Console.log(
        `An S2Code service definition was found, but its S2Code home could not be determined, so it was not removed. Check ${plan.unknownHomeService}.`,
      )
    : plan.otherHomeService === undefined
      ? Effect.void
      : Console.log(
          `The S2Code service serves ${plan.otherHomeService}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(plan.otherHomeService)}\` to remove it.`,
        );

export const runUninstall = Effect.fn("cli.uninstall.run")(function* (input: {
  readonly baseDir: string;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const service = yield* BootService.BootService;
  const plan = yield* planUninstall({ baseDir: input.baseDir });

  if (
    !plan.service &&
    plan.launchers.length === 0 &&
    plan.runtimeDir === undefined &&
    plan.networkSettings === undefined
  ) {
    yield* Console.log(`Nothing to remove: s2code is not installed for ${input.baseDir}.`);
    yield* Console.log(`  ${yield* resolveUninstallGuidance}`);
    yield* logLeftService(plan);
    return;
  }

  yield* Console.log("This will remove:");
  if (plan.service) yield* Console.log("  the background service (stopping it first)");
  for (const launcher of plan.launchers) yield* Console.log(`  the launcher at ${launcher}`);
  if (plan.runtimeDir !== undefined) {
    yield* Console.log(`  every downloaded version under ${plan.runtimeDir}`);
  }
  if (plan.networkSettings !== undefined) {
    yield* Console.log(
      `  the local network and host settings in ${plan.networkSettings}, so a new install starts on this machine only`,
    );
  }
  yield* Console.log(
    `Your projects, threads, and settings under ${plan.userdataDir} are kept. Delete that directory yourself if you want them gone too.`,
  );

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUninstallError({
        reason:
          "Not a terminal, so nothing was removed. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({
        message: "Remove this s2code installation from this machine?",
        initial: false,
      }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  // The prompt can wait a long time; keep a service or launcher that changed hands meanwhile.
  if (plan.service && (yield* service.status).otherBaseDir !== undefined) {
    yield* Console.log("Left the background service: it now serves another S2Code home.");
  } else if (plan.service) {
    yield* service.uninstall;
    yield* Console.log("Removed the background service.");
  }
  // Check them all before removing any, since an alias stops resolving once its launcher is gone.
  const owned = yield* Effect.filter(plan.launchers, (launcher) =>
    ownsLauncher(launcher, plan.versionsDir),
  );
  for (const launcher of plan.launchers) {
    if (!owned.includes(launcher)) {
      yield* Console.log(`Left ${launcher}: it no longer runs this s2code.`);
      continue;
    }
    yield* fs.remove(launcher, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({
            reason: `Could not remove the launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
    yield* Console.log(`Removed ${launcher}.`);
  }
  if (plan.runtimeDir !== undefined) {
    // Windows refuses to unlink this running executable; a detached shell removes it after exit.
    if (platform === "win32") {
      const runtimeDir = plan.runtimeDir;
      const notScheduled = (cause: Error) =>
        new CliUninstallError({
          reason: `Could not schedule removal of ${runtimeDir}. Delete it yourself once this window is closed.`,
          cause,
        });
      yield* awaitDetachedSpawn(() => spawnWindowsRemoval(environment, runtimeDir)).pipe(
        Effect.mapError(notScheduled),
      );
      yield* Console.log(`${runtimeDir} will be removed once s2code exits.`);
    } else {
      yield* fs
        .remove(plan.runtimeDir, { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CliUninstallError({ reason: `Could not remove ${plan.runtimeDir}.`, cause }),
          ),
        );
      yield* Console.log(`Removed ${plan.runtimeDir}.`);
    }
  }
  if (plan.networkSettings !== undefined) {
    yield* CliService.writeServiceEnv(
      input.baseDir,
      Object.fromEntries(NETWORK_SETTINGS.map((key) => [key, undefined])),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({ reason: `Could not update ${plan.networkSettings}.`, cause }),
      ),
    );
    yield* Console.log(`Reset the local network and host settings in ${plan.networkSettings}.`);
  }
  yield* Console.log("");
  yield* Console.log(
    "This s2code installation is uninstalled. Upstream and other channels are unchanged.",
  );
  if (
    !(yield* HostProcess.IsExecutable) ||
    (yield* resolveServerInstallation)?.kind === "npm-global"
  )
    yield* Console.log(yield* resolveUninstallGuidance);
  yield* logLeftService(plan);
});
