// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll } from "vite-plus/test";
import * as HostProcess from "../HostProcess.ts";

// Windows runner temp paths use 8.3 names; canonicalize to long names before equality checks.
if (HostProcess.Platform.defaultValue() === "win32") {
  try {
    const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } catch {}
}

// Many fixtures mkdtemp without removing the directory, and leaked trees exhaust a tmpfs /tmp's
// inodes. Each test file gets its own temp root, removed after its last hook.
const tempEnvNames = ["TMPDIR", "TEMP", "TMP"] as const;
const inheritedTempEnv = tempEnvNames.map((name) => [name, process.env[name]] as const);
const fileTempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3t-"));
for (const name of tempEnvNames) process.env[name] = fileTempDir;

afterAll(() => {
  for (const [name, value] of inheritedTempEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    NodeFS.rmSync(fileTempDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
});
