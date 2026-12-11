// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspect ancestry before Effect loads.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Inspect ancestry before Effect loads.
import * as NodeFS from "node:fs";

const MAX_ANCESTORS = 8;
const VITE_PLUS_ENTRY = /(?:^|\/)vite-plus\/(?:bin\/vpr?|dist\/bin\.js)$/u;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Ancestry capture runs before Effect loads.
const platform = process.platform;

export function isVpLauncherArgv([executable, entry]: readonly string[]): boolean {
  const name = executable?.split("/").at(-1);
  return name === "vp" || (name === "node" && entry !== undefined && VITE_PLUS_ENTRY.test(entry));
}

function isPsLauncher(args: string): boolean {
  if (isVpLauncherArgv(args.split(/\s+/u))) return true;

  // BSD ps flattens argv; confirm a path with spaces before treating it as a single argument.
  const paths =
    /^(\S.*?\/node|node) ((?:\S.*?\/)?vite-plus\/(?:bin\/vp[r]?|dist\/bin\.js))(?=\s|$)/u.exec(
      args,
    );
  if (paths?.[1] && paths[2] && NodeFS.existsSync(paths[2])) {
    return paths[1] === "node" || NodeFS.existsSync(paths[1]);
  }
  const nativePath = /^(\S.*?\/vp)(?=\s|$)/u.exec(args)?.[1];
  return nativePath !== undefined && NodeFS.existsSync(nativePath);
}

function readProc(pid: number, file: "cmdline" | "stat"): string | undefined {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/${file}`, "utf8");
  } catch {
    return undefined;
  }
}

function readLinuxParent(pid: number): number | undefined {
  const stat = readProc(pid, "stat");
  if (stat === undefined) return undefined;
  // comm can contain spaces and parentheses; state and ppid follow its last `)`.
  const [state, ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return state === "Z" ? undefined : Number(ppid) || undefined;
}

function readPs(pids: readonly number[], fields: readonly string[]): string {
  try {
    return NodeChildProcess.execFileSync("ps", ["-ww", "-p", pids.join(","), ...fields], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

function readAncestor(pid: number) {
  if (platform === "linux") {
    const ppid = readLinuxParent(pid);
    const argv = readProc(pid, "cmdline")?.split("\0") ?? [];
    return { ppid, launcher: isVpLauncherArgv(argv) };
  }
  const [, ppid, args] =
    /^(\d+)\s+(.*)$/u.exec(readPs([pid], ["-o", "ppid=", "-o", "args="])) ?? [];
  return { ppid: Number(ppid) || undefined, launcher: args !== undefined && isPsLauncher(args) };
}

type ParentLink = { readonly pid: number; readonly ppid: number };

export function findVpLauncher(): readonly ParentLink[] | undefined {
  // Windows has neither the Unix parent-chain readers nor the Unix signal behavior.
  if (platform === "win32") return undefined;

  const links: ParentLink[] = [];
  let launcherDepth = 0;
  let pid = process.pid;
  for (let depth = 0; depth <= MAX_ANCESTORS; depth++) {
    const { ppid, launcher } = readAncestor(pid);
    if (depth > 0 && launcher) launcherDepth = depth;
    if (depth === MAX_ANCESTORS || ppid === undefined || ppid <= 1) break;
    links.push({ pid, ppid });
    pid = ppid;
  }
  // Global vp has both a native launcher and a Node CLI; keep links through both.
  return launcherDepth === 0 ? undefined : links.slice(0, launcherDepth);
}

function readLiveParents(pids: readonly number[]): ReadonlyMap<number, number | undefined> {
  if (platform === "linux") {
    return new Map(pids.map((pid) => [pid, readLinuxParent(pid)]));
  }
  const rows = readPs(pids, ["-o", "pid=", "-o", "ppid=", "-o", "state="]);
  return new Map(
    rows
      .split("\n")
      .map((row) => row.trim().split(/\s+/u))
      .filter(([, , state]) => state !== undefined && !state.startsWith("Z"))
      .map(([pid, ppid]) => [Number(pid), Number(ppid)]),
  );
}

export function isVpLauncherGone(
  links: readonly ParentLink[],
  readParents = readLiveParents,
): boolean {
  // Children of a dead launcher are reparented before its PID can be reused or reaped.
  const parents = readParents(links.map(({ pid }) => pid));
  return links.some(({ pid, ppid }) => parents.get(pid) !== ppid);
}
