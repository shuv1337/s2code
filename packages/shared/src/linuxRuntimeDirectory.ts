// oxlint-disable-next-line effecttsgo/node-builtin-import -- Shared by the Node CLI bootstrap and the process launcher.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The Linux socket budget applies to the path passed to Node.
import * as NodePath from "node:path";
import * as HostProcess from "./HostProcess.ts";

export function isWritableLinuxRuntimeDirectory(
  directory: string,
  kind: "private" | "temp" | "shared",
) {
  try {
    const stat = NodeFS.statSync(directory);
    const owned = stat.uid === HostProcess.UserId.defaultValue();
    const privateDirectory = owned && (stat.mode & 0o077) === 0;
    const safeTemp = owned && (stat.mode & 0o022) === 0;
    const sticky = (owned || stat.uid === 0) && (stat.mode & 0o1000) !== 0;
    const safe =
      kind === "private" ? privateDirectory : kind === "temp" ? safeTemp || sticky : sticky;
    if (!stat.isDirectory() || !safe) return false;
    NodeFS.accessSync(directory, NodeFS.constants.W_OK | NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function selectLinuxRuntimeDirectory(
  candidates: ReadonlyArray<readonly [string | undefined, "private" | "temp" | "shared"]>,
  socketSuffix: string,
  maxSocketBytes: number,
) {
  for (const [candidate, kind] of candidates) {
    if (!candidate || !NodePath.isAbsolute(candidate)) continue;
    const directory = NodePath.normalize(candidate);
    if (
      Buffer.byteLength(NodePath.join(directory, socketSuffix)) <= maxSocketBytes &&
      isWritableLinuxRuntimeDirectory(directory, kind)
    ) {
      return directory;
    }
  }
  return undefined;
}
