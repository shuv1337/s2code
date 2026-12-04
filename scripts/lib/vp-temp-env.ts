// @effect-diagnostics-next-line nodeBuiltinImport:off -- A short-lived symlink preserves the caller's temp filesystem for Vite+.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Vite+ needs the short lexical pathname, not its realpath.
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
  if (platform === "linux" && (base.TMPDIR || base.XDG_RUNTIME_DIR)) {
    const candidates = [
      [base.XDG_RUNTIME_DIR, "private"],
      ["/tmp", "shared"],
    ] as const;
    let directory = selectLinuxRuntimeDirectory([[base.TMPDIR, "temp"]], socketSuffix, 107);
    if (
      !directory &&
      base.TMPDIR &&
      NodePath.isAbsolute(base.TMPDIR) &&
      isWritableLinuxRuntimeDirectory(base.TMPDIR, "temp")
    ) {
      const aliasBase = selectLinuxRuntimeDirectory(candidates, `vp-XXXXXX/t/${socketSuffix}`, 107);
      if (aliasBase) {
        try {
          aliasRoot = NodeFS.mkdtempSync(NodePath.join(aliasBase, "vp-"));
          const alias = NodePath.join(aliasRoot, "t");
          NodeFS.symlinkSync(base.TMPDIR, alias, "dir");
          directory = alias;
        } catch {
          // A short runtime directory still works if the alias could not be created.
        }
      }
    }
    directory ??= selectLinuxRuntimeDirectory(candidates, socketSuffix, 107);
    if (directory) {
      const runtime = selectLinuxRuntimeDirectory(
        [
          [base.XDG_RUNTIME_DIR, "private"],
          [directory, "private"],
        ],
        socketSuffix,
        107,
      );
      env = { ...base, TMPDIR: directory, XDG_RUNTIME_DIR: runtime };
    }
  }
  return {
    env,
    [Symbol.dispose]() {
      if (aliasRoot) NodeFS.rmSync(aliasRoot, { recursive: true, force: true });
    },
  };
}
