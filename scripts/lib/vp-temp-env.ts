// oxlint-disable-next-line effecttsgo/node-builtin-import -- A short-lived symlink preserves the caller's temp filesystem for Vite+.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vite+ needs the short lexical pathname, not its realpath.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isWritableLinuxRuntimeDirectory,
  selectLinuxRuntimeDirectory,
} from "@t3tools/shared/linuxRuntimeDirectory";

const socketSuffix = "x".repeat(55);

export function vitePlusTempEnv(
  base: NodeJS.ProcessEnv,
  platform = HostProcess.Platform.defaultValue(),
) {
  let aliasRoot: string | undefined;
  let env = base;
  if (
    platform === "linux" &&
    base.XDG_RUNTIME_DIR &&
    !selectLinuxRuntimeDirectory([[base.XDG_RUNTIME_DIR, "private"]], socketSuffix, 107)
  ) {
    env = { ...env, XDG_RUNTIME_DIR: undefined };
  }
  if (
    platform === "linux" &&
    base.TMPDIR &&
    Buffer.byteLength(`${base.TMPDIR}/${socketSuffix}`) > 107
  ) {
    const candidates = [
      [env.XDG_RUNTIME_DIR, "private"],
      ["/tmp", "shared"],
    ] as const;
    let directory: string | undefined;
    if (NodePath.isAbsolute(base.TMPDIR) && isWritableLinuxRuntimeDirectory(base.TMPDIR, "temp")) {
      const aliasBase = selectLinuxRuntimeDirectory(candidates, `vp-XXXXXX/t/${socketSuffix}`, 107);
      if (aliasBase) {
        try {
          aliasRoot = NodeFS.mkdtempSync(NodePath.join(aliasBase, "vp-"));
          const alias = NodePath.join(aliasRoot, "t");
          NodeFS.symlinkSync(base.TMPDIR, alias, "dir");
          directory = alias;
        } catch {}
      }
    }
    env = { ...env, TMPDIR: directory ?? "/tmp" };
  }
  return {
    env,
    [Symbol.dispose]() {
      if (aliasRoot) NodeFS.rmSync(aliasRoot, { recursive: true, force: true });
    },
  };
}
