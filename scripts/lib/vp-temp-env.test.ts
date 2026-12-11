// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise the real Vite+ task runner as a child process.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Create the cache and disk-backed temporary fixture.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Use the host paths Vite+ receives in its environment.
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";
import { vitePlusTempEnv } from "./vp-temp-env.ts";

it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "spawns a real cached Vite+ task with a short alias for a long disk-backed TMPDIR",
  () => {
    const checkout = NodePath.resolve(import.meta.dirname, "../..");
    const fixture = NodeFS.mkdtempSync(NodePath.join(checkout, "node_modules", "vp-runtime-"));
    try {
      const longTemp = NodePath.join(fixture, "worktree-temp-directory-".repeat(5));
      NodeFS.mkdirSync(longTemp, { mode: 0o700 });
      NodeFS.writeFileSync(NodePath.join(fixture, "package.json"), '{"type":"module"}');
      NodeFS.writeFileSync(
        NodePath.join(fixture, "probe.mjs"),
        `import { realpathSync } from "node:fs";
         if (realpathSync(process.env.TMPDIR) !== ${JSON.stringify(NodeFS.realpathSync(longTemp))}) process.exit(9);
         console.log("cached Vite+ task reached the disk-backed temp directory");`,
      );
      NodeFS.writeFileSync(
        NodePath.join(fixture, "vite.config.ts"),
        `export default { run: { tasks: { probe: { command: "node probe.mjs", cache: { input: ["probe.mjs"], untrackedEnv: ["TMPDIR"] } } } } };`,
      );
      using temp = vitePlusTempEnv({
        ...process.env,
        TMPDIR: longTemp,
        XDG_RUNTIME_DIR: undefined,
        NODE_OPTIONS: "",
        VP_REMOTE_CACHE: "off",
        VITE_CACHE_PATH: NodePath.join(fixture, "cache"),
      });
      expect(Buffer.byteLength(longTemp)).toBeGreaterThan(108);
      expect(Buffer.byteLength(temp.env.TMPDIR!)).toBeLessThan(52);
      const runtime = { XDG_RUNTIME_DIR: temp.env.TMPDIR };
      using xdgOnly = vitePlusTempEnv(runtime);
      expect(xdgOnly.env).toEqual(runtime);
      const result = NodeChildProcess.spawnSync(
        process.execPath,
        [NodePath.join(checkout, "node_modules/vite-plus/dist/bin.js"), "run", "probe"],
        { cwd: fixture, env: temp.env, encoding: "utf8" },
      );
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain("cached Vite+ task reached the disk-backed temp directory");
    } finally {
      NodeFS.rmSync(fixture, { recursive: true, force: true });
    }
  },
);
