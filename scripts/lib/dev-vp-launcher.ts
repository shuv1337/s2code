// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect ancestry before Effect loads.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Inspect ancestry before Effect loads.
import * as NodeFS from "node:fs";

const VITE_PLUS_ENTRY = /(?:^|\/)vite-plus\/(?:bin\/vpr?|dist\/bin\.js)$/u;
// oxlint-disable-next-line t3code/no-global-process-runtime -- Ancestry capture runs before Effect loads.
const platform = process.platform;

export function vpLauncherKind([executable, entry]: readonly string[]):
  | "native"
  | "node"
  | undefined {
  const name = executable?.split("/").at(-1);
  if (name === "vp") return "native";
  if (name === "node" && entry !== undefined && VITE_PLUS_ENTRY.test(entry)) return "node";
  return undefined;
}

function psLauncherKind(args: string): ReturnType<typeof vpLauncherKind> {
  const kind = vpLauncherKind(args.split(/\s+/u));
  if (kind !== undefined) return kind;

  // BSD ps flattens argv; confirm a path with spaces before treating it as a single argument.
  const paths =
    /^(\S.*?\/node|node) ((?:\S.*?\/)?vite-plus\/(?:bin\/vpr?|dist\/bin\.js))(?=\s|$)/u.exec(args);
  if (
    paths?.[1] &&
    paths[2] &&
    NodeFS.existsSync(paths[2]) &&
    (paths[1] === "node" || NodeFS.existsSync(paths[1]))
  ) {
    return "node";
  }
  const nativePath = /^(\S.*?\/vp)(?=\s|$)/u.exec(args)?.[1];
  if (nativePath !== undefined && NodeFS.existsSync(nativePath)) return "native";
  return undefined;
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

function readPs(pids: readonly number[], fields: readonly string[]): string | undefined {
  const result = NodeChildProcess.spawnSync("ps", ["-ww", "-p", pids.join(","), ...fields], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error === undefined && result.status === 0) return result.stdout.trim();
  // BSD ps exits 1 without diagnostics when no selected process exists.
  if (result.error === undefined && result.status === 1 && result.stderr.trim() === "") {
    return result.stdout.trim();
  }
  return undefined;
}

function readAncestor(pid: number) {
  if (platform === "linux") {
    const ppid = readLinuxParent(pid);
    const argv = readProc(pid, "cmdline")?.split("\0") ?? [];
    return { ppid, launcher: vpLauncherKind(argv) };
  }
  const [, ppid, args] =
    /^(\d+)\s+(.*)$/u.exec(readPs([pid], ["-o", "ppid=", "-o", "args="]) ?? "") ?? [];
  return {
    ppid: Number(ppid) || undefined,
    launcher: args === undefined ? undefined : psLauncherKind(args),
  };
}

type ParentLink = { readonly pid: number; readonly ppid: number };

export function findVpLauncher(): readonly ParentLink[] | undefined {
  // Windows has neither the Unix parent-chain readers nor the Unix signal behavior.
  if (platform === "win32") return undefined;

  const { ppid } = readAncestor(process.pid);
  if (ppid === undefined || ppid <= 1) return undefined;
  const parent = readAncestor(ppid);
  if (parent.launcher === undefined) return undefined;

  const links = [{ pid: process.pid, ppid }];
  // Global vp starts the Node CLI directly. Never watch wrappers or other outer launchers.
  if (
    parent.launcher === "node" &&
    parent.ppid !== undefined &&
    parent.ppid > 1 &&
    readAncestor(parent.ppid).launcher === "native"
  ) {
    links.push({ pid: ppid, ppid: parent.ppid });
  }
  return links;
}

function readLiveParents(
  pids: readonly number[],
): ReadonlyMap<number, number | undefined> | undefined {
  if (platform === "linux") {
    return new Map(pids.map((pid) => [pid, readLinuxParent(pid)]));
  }
  const rows = readPs(pids, ["-o", "pid=", "-o", "ppid=", "-o", "state="]);
  if (rows === undefined) return undefined;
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
  return parents !== undefined && links.some(({ pid, ppid }) => parents.get(pid) !== ppid);
}
