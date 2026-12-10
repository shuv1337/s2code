// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs at entry, before Effect loads.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs at entry, before Effect loads.
import * as NodeFS from "node:fs";

// Linux reads /proc; macOS and other Unixes ask ps. Windows has neither, so nothing is watched.
function readProcess(pid: number, field: "ppid" | "comm"): string | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    // comm can hold spaces and parentheses, so fields are read after its last `)`.
    if (field === "ppid") return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
    return stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      NodeFS.existsSync("/proc/self/stat")
    ) {
      return undefined;
    }
  }
  try {
    const output = NodeChildProcess.execFileSync("ps", ["-o", `${field}=`, "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    // macOS prints comm as the executable's full path.
    return output.trim().split("/").pop() || undefined;
  } catch {
    return undefined;
  }
}

const readParentPid = (pid: number) => Number(readProcess(pid, "ppid")) || undefined;

/**
 * `vp run dev` starts the runner under vite-plus's Node CLI, itself under the
 * `vp` binary. Neither passes SIGTERM on nor stops its task when it exits.
 * Returns the chain from this process up to its `vp` ancestor, if it has one.
 */
export function findVpLauncher(): ReadonlyArray<number> | undefined {
  const chain = [process.pid];
  for (let depth = 0; depth < 3; depth++) {
    const parent = readParentPid(chain.at(-1)!);
    if (parent === undefined || parent <= 1) return undefined;
    chain.push(parent);
    if (readProcess(parent, "comm") === "vp") return chain;
  }
  return undefined;
}

/**
 * True once any link of the chain breaks. An exiting process's children are
 * reparented at once, so this also catches a `vp` left as an unreaped zombie.
 */
export function isVpLauncherGone(chain: ReadonlyArray<number>): boolean {
  return chain.slice(0, -1).some((pid, index) => readParentPid(pid) !== chain[index + 1]);
}
