// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll, inject } from "vite-plus/test";
import { removeTempRoot, TEST_TEMP_PARENT_KEY, testTempBase } from "./longTempDirGlobalSetup.ts";

// Many fixtures mkdtemp without removing the directory, and leaked trees exhaust a tmpfs /tmp's
// inodes. Each test file gets its own temp root, removed after its last hook; the project's global
// setup removes the parent. Workers keep the first env and base they saw, since a file whose hooks
// never run leaves the env pointing at its root when isolation is off.
interface TempEnv {
  readonly base: string;
  readonly inherited: ReadonlyArray<readonly [string, string | undefined]>;
}
const registry = globalThis as { [key: symbol]: TempEnv | undefined };
const tempEnv = (registry[Symbol.for("t3code.testTempEnv")] ??= {
  base: testTempBase(),
  inherited: (["TMPDIR", "TEMP", "TMP"] as const).map((name) => [name, process.env[name]]),
});

// The key is not declared on Vitest's ProvidedContext: `vitest` itself does not resolve from here.
const parent = (inject as (key: string) => unknown)(TEST_TEMP_PARENT_KEY);
// Without the global setup nothing would remove a root, so only canonicalize Windows' 8.3 temp path.
if (typeof parent !== "string") {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
  if (process.platform === "win32") {
    process.env.TEMP = tempEnv.base;
    process.env.TMP = tempEnv.base;
  }
} else {
  const fileTempDir = NodeFS.mkdtempSync(`${parent}${NodePath.sep}`);
  for (const [name] of tempEnv.inherited) process.env[name] = fileTempDir;

  afterAll(() => {
    for (const [name, value] of tempEnv.inherited) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    removeTempRoot(fileTempDir);
  });
}
