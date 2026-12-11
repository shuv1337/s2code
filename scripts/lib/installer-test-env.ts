import * as HostProcess from "@t3tools/shared/HostProcess";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Spawn fixtures need host-formatted paths for the child environment.
import * as NodePath from "node:path";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const inheritedKeys = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "SYSTEMDRIVE",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_ARCHITEW6432",
  "LANG",
  "LC_ALL",
  "TERM",
]);

export function installerTestEnv(
  tempRoot: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const home = NodePath.join(tempRoot, "user");
  const inherited = Object.fromEntries(
    Object.entries(process.env)
      .map(([key, value]) => [windowsHost ? key.toUpperCase() : key, value] as const)
      .filter(([key]) => inheritedKeys.has(key)),
  );
  return {
    PATH: "/usr/bin:/bin",
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    APPDATA: NodePath.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: NodePath.join(home, "AppData", "Local"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
    XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
    XDG_RUNTIME_DIR: NodePath.join(home, "run"),
    TMPDIR: tempRoot,
    TEMP: tempRoot,
    TMP: tempRoot,
    VITEST: "true",
    ...overrides,
  };
}
