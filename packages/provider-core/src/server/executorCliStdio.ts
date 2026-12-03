// @effect-diagnostics nodeBuiltinImport:off -- The pure recognizer needs both POSIX and Windows path rules.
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
    (command !== basename && !path.isAbsolute(command)) ||
    (cwd !== undefined && cwd.trim() !== "") ||
    Object.keys(env ?? {}).some((key) => !HARMLESS_ENV.has(key))
  ) {
    return null;
  }

  let mcp = false;
  let origin: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "mcp" && !mcp) {
      mcp = true;
      continue;
    }
    if (origin !== undefined) return null;
    const host =
      arg === "--host" ? args[++index] : arg.startsWith("--host=") ? arg.slice(7) : undefined;
    if (host === undefined || !isValidExecutorRegistryOrigin(host)) return null;
    origin = host;
  }
  return mcp && origin !== undefined ? { command, origin } : null;
}

export function matchesExecutorCliStdioTarget(
  shared: ExecutorCliStdioTarget,
  native: ExecutorCliStdioTarget,
  resolveExecutable: (command: string) => string | null,
  platform = HostProcess.Platform.defaultValue(),
): boolean {
  if (shared.origin !== native.origin) return false;
  const sharedPath = resolveExecutable(shared.command);
  const nativePath = resolveExecutable(native.command);
  if (sharedPath === null || nativePath === null) return false;
  return platform === "win32"
    ? sharedPath.toLowerCase() === nativePath.toLowerCase()
    : sharedPath === nativePath;
}
