import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ServerInstallation } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveChannelIdentity,
  resolveLegacyChannelIdentity,
} from "@t3tools/shared/channelIdentity";
import {
  PRODUCT_ID,
  LEGACY_PRODUCT_ID,
  NPM_PACKAGE_NAME,
  isOwnedCliShim,
} from "@t3tools/shared/productIdentity";

import packageJson from "../../package.json" with { type: "json" };
import {
  findPosixLauncher,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";

const PINNED_RUNTIME_ENTRY = /^(.*)\/runtime\/versions\/[^/]+\/t3$/;
const MAX_SYMLINK_HOPS = 40;

/** Follows a chain of links to the one that points into a runtime/versions dir, like the kernel would. */
export const followLauncherSymlinks = Effect.fn("invocation.followLauncherSymlinks")(function* (
  launchedAs: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current = launchedAs;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const link = yield* fs.readLink(current).pipe(Effect.option);
    if (Option.isNone(link)) return undefined;
    // A relative target resolves from the link's real directory, not the spelling that reached it.
    const realDir = yield* fs.realPath(path.dirname(current)).pipe(Effect.option);
    if (Option.isNone(realDir)) return undefined;
    const target = path.resolve(realDir.value, link.value);
    if (PINNED_RUNTIME_ENTRY.test(target)) {
      return { launcher: path.join(realDir.value, path.basename(current)), target };
    }
    current = target;
  }
  return undefined;
});

export type CliRunner = "npx" | "pnpm dlx" | "bunx";

/** Detection is best-effort; unknown installs never imply npm ownership. */
export function detectCliRunner(entryPath: string): CliRunner | null {
  const path = entryPath.replaceAll("\\", "/");
  if (path.includes("/_npx/")) {
    return "npx";
  }
  if (
    path.includes("/pnpm/dlx/") ||
    path.includes("/.pnpm/dlx/") ||
    path.includes("/pnpm-cache/dlx/")
  ) {
    return "pnpm dlx";
  }
  if (path.includes("/.bun/install/cache/") || /\/bunx-\d+-[^/]+\//.test(path)) {
    return "bunx";
  }
  return null;
}

const InstallManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  bin: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
const decodeInstallManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(InstallManifest));

/**
 * The npm launcher that started this executable (`T3CODE_NPM_LAUNCHER_PATH`), else the source
 * entry script or the executable itself. Spawned processes inherit the variable, so a launcher
 * counts only when its package is this exact version.
 */
export const resolveEntryPath = Effect.gen(function* () {
  const npmLauncher = (yield* HostProcess.Environment).T3CODE_NPM_LAUNCHER_PATH?.trim();
  if (npmLauncher) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifest = yield* fs
      .readFileString(path.join(path.dirname(npmLauncher), "../package.json"))
      .pipe(Effect.flatMap(decodeInstallManifest), Effect.option);
    if (
      Option.isSome(manifest) &&
      manifest.value.name === NPM_PACKAGE_NAME &&
      manifest.value.version === packageJson.version
    ) {
      return npmLauncher;
    }
  }
  if (yield* HostProcess.IsExecutable) return yield* HostProcess.ExecutablePath;
  return (yield* HostProcess.Arguments)[1] ?? "";
});

/** Retired name whose final release is a thin alias with `shuv2code` nested below it. */
const RETIRED_NPM_ALIAS = "@s2code/cli";

/**
 * npm's global layout: `<prefix>/lib/node_modules` with symlinked bins in `<prefix>/bin` on
 * POSIX, `<prefix>\node_modules` with `.cmd` shims in `<prefix>` on Windows.
 */
const NPM_GLOBAL_LAUNCHER = {
  posix:
    /^(.*?)\/lib\/node_modules\/(@s2code\/cli\/node_modules\/)?shuv2code\/bin\/shuv2code\.mjs$/,
  win32: /^(.*?)\/node_modules\/(@s2code\/cli\/node_modules\/)?shuv2code\/bin\/shuv2code\.mjs$/,
};

const npmGlobalBin = (
  path: Path.Path,
  platform: string,
  prefix: string,
  packageName: typeof NPM_PACKAGE_NAME | typeof RETIRED_NPM_ALIAS,
) => {
  const name = packageName === RETIRED_NPM_ALIAS ? PRODUCT_ID : NPM_PACKAGE_NAME;
  return platform === "win32" ? path.join(prefix, `${name}.cmd`) : path.join(prefix, "bin", name);
};

/** A launcher script execs the runtime itself, so look for the script that runs it. */
const findLauncherScript = Effect.fn("invocation.findLauncherScript")(function* (
  launchedAs: string,
  versionsDir: string,
) {
  const launcher = yield* findPosixLauncher({ launchedAs, versionsDir });
  // None for a runtime started directly, as SSH launches do, or through a copy.
  if (launcher === undefined) return undefined;
  const target = yield* readPosixLauncherTarget(launcher);
  return target === undefined ? undefined : { launcher, target };
});

/** Prove the running package and its global bin belong together before suggesting an update. */
const resolveOwnedServerInstallation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const entry = yield* fs.realPath(yield* resolveEntryPath);
  const runtime = PINNED_RUNTIME_ENTRY.exec(entry);
  if (runtime) {
    const launchedAs = yield* resolveLauncherPath;
    if (launchedAs === undefined) return null;
    const isLink = yield* fs.readLink(launchedAs).pipe(Effect.isSuccess);
    const versionsDir = path.join(runtime[1] || "/", "runtime/versions");
    let found = isLink
      ? yield* followLauncherSymlinks(launchedAs)
      : yield* findLauncherScript(launchedAs, versionsDir);
    const legacyLauncherName = resolveLegacyChannelIdentity(packageJson.version).executableName;
    if (
      found !== undefined &&
      path.basename(found.launcher) === legacyLauncherName &&
      path.basename(launchedAs) !== legacyLauncherName
    ) {
      found = { launcher: launchedAs, target: found.target };
    }
    if (found !== undefined) {
      const legacyLauncher = path.join(path.dirname(found.launcher), legacyLauncherName);
      if (found.target === legacyLauncher) {
        const legacyLink = yield* fs.readLink(legacyLauncher).pipe(Effect.option);
        const legacyTarget = Option.isSome(legacyLink)
          ? path.resolve(path.dirname(legacyLauncher), legacyLink.value)
          : yield* readPosixLauncherTarget(legacyLauncher);
        if (legacyTarget !== undefined) found = { launcher: found.launcher, target: legacyTarget };
      }
    }
    if (found === undefined) {
      const legacyLauncher = path.join(path.dirname(launchedAs), legacyLauncherName);
      if (legacyLauncher !== launchedAs) {
        const legacyLink = yield* fs.readLink(legacyLauncher).pipe(Effect.option);
        const legacyFound = Option.isSome(legacyLink)
          ? {
              launcher: legacyLauncher,
              target: path.resolve(path.dirname(legacyLauncher), legacyLink.value),
            }
          : yield* findLauncherScript(legacyLauncher, versionsDir);
        if (legacyFound !== undefined && PINNED_RUNTIME_ENTRY.test(legacyFound.target)) {
          found = legacyFound;
        }
      }
    }
    if (found === undefined) return null;
    const { launcher, target } = found;
    // Keep the home as the launcher spells it; `t3 update` only repoints launchers into that spelling.
    const linked = PINNED_RUNTIME_ENTRY.exec(target);
    if (!linked || (yield* fs.realPath(linked[1] || "/")) !== (runtime[1] || "/")) return null;
    return {
      kind: "t3-launcher",
      launcher,
      baseDir: linked[1] || "/",
    } satisfies ServerInstallation;
  }
  const match = NPM_GLOBAL_LAUNCHER[platform === "win32" ? "win32" : "posix"].exec(
    entry.replaceAll("\\", "/"),
  );
  if (!match) {
    const runner = detectCliRunner(entry);
    return runner === null
      ? null
      : ({ kind: runner === "pnpm dlx" ? "pnpm-dlx" : runner } satisfies ServerInstallation);
  }
  const prefix = match[1] || "/";
  if (
    prefix.includes("/node_modules/") ||
    /\/(?:Cellar|Caskroom)\//i.test(prefix) ||
    /\/mise\/installs\/(?!node\/)[^/]+\//.test(prefix)
  )
    return null;

  const packageName = match[2] ? RETIRED_NPM_ALIAS : NPM_PACKAGE_NAME;
  const packageRoot = path.join(
    prefix,
    platform === "win32" ? "" : "lib",
    "node_modules",
    packageName,
  );
  const manifest = yield* fs
    .readFileString(path.join(packageRoot, "package.json"))
    .pipe(Effect.flatMap(decodeInstallManifest));
  const binPath = manifest.bin?.[packageName === RETIRED_NPM_ALIAS ? PRODUCT_ID : NPM_PACKAGE_NAME];
  if (manifest.name !== packageName || !binPath) return null;
  const bin = yield* fs.realPath(path.join(packageRoot, binPath));
  // The alias's bin imports the nested launcher; shuv2code's own bin is the launcher.
  if (packageName === NPM_PACKAGE_NAME && bin !== entry) return null;
  const globalBin = npmGlobalBin(path, platform, prefix, packageName);
  if (platform === "win32") {
    // npm's cmd-shim names its target relative to the shim's own folder.
    const shim = yield* fs.readFileString(globalBin);
    if (!shim.includes(`"%dp0%\\${path.relative(prefix, bin).replaceAll("/", "\\")}"`)) return null;
  } else if ((yield* fs.realPath(globalBin)) !== bin) {
    return null;
  }
  return { kind: "npm-global", prefix, packageName } as const;
}).pipe(Effect.orElseSucceed(() => null));

/**
 * Proven npm bin, current fork executable/shim, or source runtime and entry;
 * never an unrelated PATH command. `pathCommand` is set when the command starts
 * with a path quoted by `quote`, which PowerShell runs only through `&`.
 */
const resolveCliInvocation = Effect.fnUntraced(function* (
  commandArgs: string,
  quote: (value: string) => string,
) {
  const args = yield* HostProcess.Arguments;
  const entry = args[1] ?? "";
  const installation = yield* resolveOwnedServerInstallation;
  if (installation?.kind === "npm-global") {
    const path = yield* Path.Path;
    const bin = npmGlobalBin(
      path,
      yield* HostProcess.Platform,
      installation.prefix,
      installation.packageName,
    );
    return {
      command: `${quote(bin)} ${commandArgs}`,
      pathCommand: true,
      launcher: false,
    };
  }
  const runner =
    installation?.kind === "npx"
      ? "npx"
      : installation?.kind === "pnpm-dlx"
        ? "pnpm dlx"
        : installation?.kind === "bunx"
          ? "bunx"
          : detectCliRunner(entry);
  if (runner !== null)
    return {
      command: `${runner} ${suggestedPackageSpec(packageJson.version)} ${commandArgs}`,
      pathCommand: false,
      launcher: false,
    };
  const launcher = yield* resolveInstallLauncher;
  if (Option.isSome(launcher))
    return {
      command: `${quote(launcher.value)} ${commandArgs}`,
      pathCommand: true,
      launcher: true,
    };
  if (entry && !entry.includes(".asar")) {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const absoluteEntry = path.resolve(yield* HostProcess.WorkingDirectory, entry);
    const resolvedEntry = yield* fs
      .realPath(absoluteEntry)
      .pipe(Effect.orElseSucceed(() => absoluteEntry));
    return {
      command: `${quote(yield* HostProcess.ExecutablePath)} ${quote(resolvedEntry)} ${commandArgs}`,
      pathCommand: true,
      launcher: false,
    };
  }
  return { command: forkCliCommand(commandArgs), pathCommand: false, launcher: false };
});

export const resolveServerInstallation = resolveOwnedServerInstallation;

/**
 * The fork package spec to suggest. The literal spec the user typed (e.g.
 * `shuv2code@nightly`) is resolved away before our process starts, so re-derive it
 * from the running version: nightly keeps its tag, stable uses the bare package,
 * and preview/PR builds pin their installed version.
 */
function suggestedPackageSpec(version: string): string {
  const channel = resolveChannelIdentity(version).channel;
  // Preview/PR recovery stays on the installed version, never a mutable tag or stable.
  return channel === "preview"
    ? `${NPM_PACKAGE_NAME}@${version}`
    : channel === "nightly"
      ? `${NPM_PACKAGE_NAME}@nightly`
      : NPM_PACKAGE_NAME;
}

export function formatCliCommand(input: {
  readonly subcommand: string;
  readonly entryPath: string;
  readonly version: string;
}): string {
  const runner = detectCliRunner(input.entryPath);
  if (runner === null) {
    return forkCliCommand(input.subcommand, input.version);
  }
  return `${runner} ${suggestedPackageSpec(input.version)} ${input.subcommand}`;
}

/** Safe fallback for messages that have no runtime invocation context. */
export const forkCliCommand = (subcommand: string, version = packageJson.version) =>
  `${resolveChannelIdentity(version).executableName} ${subcommand}`;

/** The fork command for POSIX shells and service files. */
export const resolveCliCommand = Effect.fnUntraced(function* (
  subcommand: string,
  baseDir?: string,
) {
  const commandArgs =
    baseDir === undefined ? subcommand : `${subcommand} ${formatCliHomeFlag(baseDir)}`;
  return (yield* resolveCliInvocation(commandArgs, shellWord)).command;
});

const shellWord = (value: string) =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
export const formatCliHomeFlag = (baseDir: string) => `--base-dir ${shellWord(baseDir)}`;

/** Never offer a package removal command unless ownership of this npm prefix was proven. */
export const resolveUninstallGuidance = Effect.gen(function* () {
  const installation = yield* resolveOwnedServerInstallation;
  if (installation?.kind === "npm-global")
    return `Remove this fork's npm package with \`npm uninstall --global --prefix ${shellWord(installation.prefix)} ${installation.packageName}\`. Your upstream installation is separate.`;
  if (installation !== null && installation.kind !== "t3-launcher")
    return "This is a temporary fork package-runner launch, not a global install. Stop the process; there is no global package to uninstall.";
  return (yield* HostProcess.IsExecutable)
    ? "This standalone fork binary has no other managed installation to remove. Remove only the fork binary you installed if you no longer need it."
    : "This server runs from source or an unrecognized Node installation. Stop that process and undo only its fork setup; keep your checkout and data unless you explicitly want to remove them.";
});

/**
 * A marked fork desktop shim named by internal T3CODE_CLI_PATH, or the running
 * standalone fork binary. Source installs instead use their runtime and entry.
 */
const resolveInstallLauncher = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const shim = (yield* HostProcess.Environment).T3CODE_CLI_PATH?.trim();
  if (
    shim &&
    [
      PRODUCT_ID,
      LEGACY_PRODUCT_ID,
      `${LEGACY_PRODUCT_ID}.cmd`,
      resolveLegacyChannelIdentity(packageJson.version).executableName,
      `${resolveLegacyChannelIdentity(packageJson.version).executableName}.cmd`,
      `${PRODUCT_ID}.cmd`,
      "s2c",
      "s2c.cmd",
      resolveChannelIdentity(packageJson.version).executableName,
      `${resolveChannelIdentity(packageJson.version).executableName}.cmd`,
    ].includes(path.basename(shim))
  ) {
    const content = yield* fs.readFileString(shim).pipe(Effect.option);
    if (Option.isSome(content) && isOwnedCliShim(content.value)) return Option.some(shim);
  }
  return (yield* HostProcess.IsExecutable)
    ? Option.some(yield* HostProcess.ExecutablePath)
    : Option.none<string>();
});

/** PowerShell also treats typographic quotes as delimiters; escape them and suppress expansion. */
const powershellWord = (value: string) =>
  `"${value
    .replaceAll("`", "``")
    .replaceAll("$", "`$")
    .replace(/["\u201C\u201D\u201E]/g, "$&$&")}"`;

export const hostShellWord = (platform: NodeJS.Platform, value: string) =>
  platform === "win32" ? powershellWord(value) : shellWord(value);

/**
 * The fork command for a person to run on this host, with `args` quoted for the
 * host's shell. `launcher` tracks whether it is a self-contained launcher, so
 * sudo need not preserve a user-installed Node's PATH for it.
 */
export const resolveHostCliCommand = Effect.fnUntraced(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
) {
  const platform = yield* HostProcess.Platform;
  const quote = (value: string) => hostShellWord(platform, value);
  const invocation = yield* resolveCliInvocation(subcommand, quote);
  // PowerShell runs a quoted path only through the call operator.
  const call = platform === "win32" && invocation.pathCommand ? "& " : "";
  return {
    // An empty subcommand names the root command.
    command: [`${call}${invocation.command}`.trimEnd(), ...args.map(quote)].join(" "),
    launcher: invocation.launcher,
  };
});

/** A hint's command, run against the caller's `--base-dir` when one was given. */
export const resolveHostCliHint = (
  subcommand: string,
  baseDir: Option.Option<string>,
  args: ReadonlyArray<string> = [],
) =>
  resolveHostCliCommand(subcommand, [
    ...Option.match(baseDir, { onNone: () => [], onSome: (dir) => ["--base-dir", dir] }),
    ...args,
  ]).pipe(Effect.map(({ command }) => command));

/**
 * `sudo` resets PATH on most distributions, which drops a user-installed Node
 * (nvm, fnm, a tarball) and with it package runners, so the command carries
 * PATH through unless Node is on root's PATH too. An absolute launcher needs
 * neither.
 */
export const resolveRootCliCommand = Effect.fn("invocation.resolveRootCliCommand")(function* (
  subcommand: string,
  args: ReadonlyArray<string> = [],
) {
  const { command, launcher } = yield* resolveHostCliCommand(subcommand, args);
  if (launcher) return `sudo ${command}`;
  const executablePath = yield* HostProcess.ExecutablePath;
  const systemNode = ROOT_PATH_DIRECTORIES.some((directory) =>
    executablePath.startsWith(`${directory}/`),
  );
  return systemNode ? `sudo ${command}` : `sudo env "PATH=$PATH" ${command}`;
});

const ROOT_PATH_DIRECTORIES = [
  "/usr/local/sbin",
  "/usr/local/bin",
  "/usr/sbin",
  "/usr/bin",
  "/sbin",
  "/bin",
];
