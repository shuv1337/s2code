// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "../HostProcess.ts";

/** Provided to each project's workers: that project's temp parent, holding one root per test file. */
export const TEST_TEMP_PARENT_KEY = "t3codeTestTempParent";

// Fixtures bind Unix sockets up to this many bytes below the temp dir (sun_path: 104 macOS, 108
// Linux). The parent and per-file root add "/t3-XXXXXX/XXXXXX".
const SOCKET_FIXTURE_BYTES = 32;
const ADDED_BYTES = "/t3-XXXXXX/XXXXXX".length;

/** The inherited temp dir, or /tmp when nesting roots there could overflow a fixture's socket path. */
export function testTempBase(): string {
  const platform = HostProcess.Platform.defaultValue();
  const inherited = NodeOS.tmpdir();
  // Windows runner temp paths use 8.3 names; canonicalize to long names before equality checks.
  if (platform === "win32") {
    try {
      return NodeFS.realpathSync.native(inherited);
    } catch {
      return inherited;
    }
  }
  const limit = platform === "linux" ? 107 : 103;
  return Buffer.byteLength(inherited) + ADDED_BYTES + SOCKET_FIXTURE_BYTES <= limit
    ? inherited
    : "/tmp";
}

export const removeTempRoot = (root: string) => {
  try {
    NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
};

// Vitest SIGTERMs its workers, so roots whose file hooks never ran (all tests skipped, or an import
// failure) are only reclaimed here, with the project's parent. Global setup runs once per project,
// and provide() scopes the parent to that project; process.env is shared by every project.
export function setup(project: { provide(key: string, value: string): void }) {
  const parent = NodeFS.mkdtempSync(NodePath.join(testTempBase(), "t3-"));
  project.provide(TEST_TEMP_PARENT_KEY, parent);
  return () => removeTempRoot(parent);
}
