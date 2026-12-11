// oxlint-disable-next-line effecttsgo/node-builtin-import -- The pure recognizer needs both POSIX and Windows path rules.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface ExecutorCliStdioTarget {
  readonly command: string;
  readonly origin: string;
}

export function isValidExecutorRegistryOrigin(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    url.origin === value &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
          url.hostname.endsWith(".localhost"))))
  );
}

const HARMLESS_ENV = new Set([
  "EXECUTOR_NO_UPDATE_CHECK",
  "NO_COLOR",
  "FORCE_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
]);

const isAbsoluteCommand = (command: string, platform: NodeJS.Platform) =>
  platform === "win32"
    ? /^(?:[a-z]:[\\/]|[\\/]{2}(?![.?][\\/])[^\\/]+[\\/][^\\/]+[\\/])/i.test(command)
    : NodePath.posix.isAbsolute(command);

export function parseExecutorCliStdioTarget(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
}): ExecutorCliStdioTarget | null {
  const { command, args, env, cwd, platform = HostProcess.Platform.defaultValue() } = input;
  // Use the requested platform's path rules even when testing on another host.
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const basename = path.basename(command);
  const executor =
    platform === "win32"
      ? /^executor(?:\.(?:exe|cmd|bat|ps1))?$/i.test(basename)
      : basename === "executor";
  if (
    !executor ||
    command !== command.trim() ||
    !command.endsWith(basename) ||
    command.includes("\0") ||
    (command !== basename && !isAbsoluteCommand(command, platform)) ||
    (cwd !== undefined && cwd.trim() !== "") ||
    Object.keys(env ?? {}).some((key) => !HARMLESS_ENV.has(key))
  ) {
    return null;
  }

  const [subcommand, hostFlag, hostValue] = args;
  if (subcommand !== "mcp") return null;
  const origin =
    args.length === 3 && hostFlag === "--host"
      ? hostValue
      : args.length === 2 && hostFlag?.startsWith("--host=")
        ? hostFlag.slice("--host=".length)
        : undefined;
  return origin !== undefined && isValidExecutorRegistryOrigin(origin) ? { command, origin } : null;
}

export function matchesExecutorCliStdioTarget(
  shared: ExecutorCliStdioTarget,
  native: ExecutorCliStdioTarget,
  resolveExecutable: (command: string, side: "shared" | "native") => string | null,
  platform = HostProcess.Platform.defaultValue(),
): boolean {
  if (shared.origin !== native.origin) return false;
  const sharedPath = resolveExecutable(shared.command, "shared");
  const nativePath = resolveExecutable(native.command, "native");
  if (sharedPath === null || nativePath === null) return false;
  return platform === "win32"
    ? sharedPath.toLowerCase() === nativePath.toLowerCase()
    : sharedPath === nativePath;
}
