// @effect-diagnostics nodeBuiltinImport:off - runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterAll } from "vite-plus/test";
import { removeTempRoot, TEST_TEMP_PARENT_ENV, testTempBase } from "./longTempDirGlobalSetup.ts";

// Many fixtures mkdtemp without removing the directory, and leaked trees exhaust a tmpfs /tmp's
// inodes. Each test file gets its own temp root, removed after its last hook; the run's global
// setup removes the parent. Workers keep the first values they saw, since a file whose hooks never
// run leaves the env pointing at its root when isolation is off.
const registry = globalThis as { [key: symbol]: TempEnv | undefined };
interface TempEnv {
  readonly rootPrefix: string;
  readonly inherited: ReadonlyArray<readonly [string, string | undefined]>;
}
const tempEnv = (registry[Symbol.for("t3code.testTempEnv")] ??= {
  rootPrefix: process.env[TEST_TEMP_PARENT_ENV]
    ? `${process.env[TEST_TEMP_PARENT_ENV]}${NodePath.sep}`
    : NodePath.join(testTempBase(), "t3-"),
  inherited: (["TMPDIR", "TEMP", "TMP"] as const).map((name) => [name, process.env[name]]),
});

const fileTempDir = NodeFS.mkdtempSync(tempEnv.rootPrefix);
for (const [name] of tempEnv.inherited) process.env[name] = fileTempDir;

afterAll(() => {
  for (const [name, value] of tempEnv.inherited) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeTempRoot(fileTempDir);
});
