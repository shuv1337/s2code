// oxlint-disable effecttsgo/node-builtin-import -- Exercise real subprocess ancestry and signals.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveProductEnvironment } from "@t3tools/shared/productIdentity";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTimersPromises from "node:timers/promises";
import { createDevRunnerEnv, resolveDevRunnerHome } from "./dev-runner-program.ts";
import { isVpLauncherGone, vpLauncherKind } from "./lib/dev-vp-launcher.ts";

it("ignores inherited upstream homes outside worktrees and honors only explicit fork selections", () => {
  expect(resolveDevRunnerHome(undefined, undefined, { T3CODE_HOME: "/upstream" })).toBeUndefined();
  expect(
    resolveDevRunnerHome(undefined, undefined, {
      T3CODE_HOME: "/upstream",
      S2CODE_HOME: "/fork",
    }),
  ).toBe("/fork");
  expect(resolveDevRunnerHome(undefined, "/worktree/.t3", { T3CODE_HOME: "/upstream" })).toBe(
    "/worktree/.t3",
  );
});

it.effect.each(["dev", "dev:desktop"] as const)(
  "preserves managed dev home and port through the %s startup adapter",
  (mode) =>
    Effect.gen(function* () {
      const env = yield* createDevRunnerEnv({
        mode,
        baseEnv: {
          T3CODE_HOME: "/upstream",
          S2CODE_HOME: "/stale",
          T3CODE_DEV_AUTH_TOKEN: "development-token",
        },
        serverOffset: 0,
        webOffset: 0,
        t3Home: "/disposable/worktree/.t3",
        port: 4773,
        browser: undefined,
        autoBootstrapProjectFromCwd: undefined,
        logWebSocketEvents: undefined,
        host: undefined,
        devUrl: undefined,
      }).pipe(Effect.provide(NodeServices.layer));
      const resolved = resolveProductEnvironment(env);
      expect(resolved.T3CODE_HOME).toBe("/disposable/worktree/.t3");
      expect(resolved.T3CODE_PORT).toBe("4773");
      if (mode === "dev") expect(resolved.T3CODE_DEV_AUTH_TOKEN).toBe("development-token");
    }),
);

it.effect("removes ambient public homes when the dev runner selects its default", () =>
  Effect.gen(function* () {
    const env = yield* createDevRunnerEnv({
      mode: "dev",
      baseEnv: {
        T3CODE_HOME: "/upstream",
        S2CODE_HOME: "/stale",
        OPENCODE_CONFIG_DIR: "/live/shuvcode",
        OPENCODE_CONFIG: "/live/shuvcode/opencode.json",
        OPENCODE_CONFIG_CONTENT: '{"mcp":{}}',
      },
      serverOffset: 0,
      webOffset: 0,
      t3Home: undefined,
      port: undefined,
      browser: undefined,
      autoBootstrapProjectFromCwd: undefined,
      logWebSocketEvents: undefined,
      host: undefined,
      devUrl: undefined,
    }).pipe(Effect.provide(NodeServices.layer));
    expect(resolveProductEnvironment(env).T3CODE_HOME).toBeUndefined();
    expect(env).not.toHaveProperty("OPENCODE_CONFIG_DIR");
    expect(env).not.toHaveProperty("OPENCODE_CONFIG");
    expect(env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
  }),
);

it.each([
  [["vp", "run", "dev"], "native"],
  [["/usr/local/bin/vp", "run", "dev"], "native"],
  [["/opt/bin/node", "/repo/node_modules/vite-plus/dist/bin.js", "run", "dev"], "node"],
  [["node", "/repo with spaces/node_modules/vite-plus/bin/vp", "run", "dev"], "node"],
  [["node", "/repo/node_modules/vite-plus/bin/vpr", "dev"], "node"],
  [["node", "/repo/wrapper.js", "/repo/node_modules/vite-plus/bin/vp"], undefined],
  [["node", "/repo/not-vite-plus/bin/vp"], undefined],
  [["node", "/repo/vite-plus/bin/vpx"], undefined],
  [["node", "scripts/dev-runner.ts", "dev"], undefined],
] as const)("identifies the Vite+ launcher from argv %j", (argv, expected) => {
  expect(vpLauncherKind(argv)).toBe(expected);
});

it("requires a live parent link to both the Node CLI and the native launcher", () => {
  const links = [
    { pid: 30, ppid: 20 },
    { pid: 20, ppid: 10 },
  ];
  const parents = new Map([
    [30, 20],
    [20, 10],
  ]);
  const readParents = () => parents;
  expect(isVpLauncherGone(links, readParents)).toBe(false);
  parents.set(20, 1);
  expect(isVpLauncherGone(links, readParents)).toBe(true);
  parents.set(20, 10);
  parents.set(30, 10);
  expect(isVpLauncherGone(links, readParents)).toBe(true);
  parents.set(30, 20);
  parents.delete(20);
  expect(isVpLauncherGone(links, readParents)).toBe(true);
  expect(isVpLauncherGone(links, () => undefined)).toBe(false);
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- This subprocess fixture uses real Unix signals.
if (process.platform !== "win32") {
  it.for(["launcher", "nested launcher", "unrelated wrapper"] as const)(
    "handles the exit of a %s around the real dev runner",
    async (scenario, { onTestFinished }) => {
      using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-vp-"));
      const launcherPath = NodePath.join(temp.path, "vite-plus", "bin", "vp");
      const wrapperPath = NodePath.join(temp.path, "wrapper.cjs");
      const preloadPath = NodePath.join(temp.path, "exit-status.mjs");
      NodeFS.mkdirSync(NodePath.dirname(launcherPath), { recursive: true });
      const spawnNext = `
        const { spawn } = require("node:child_process");
        const { writeSync } = require("node:fs");
        const [role, ...args] = process.argv.slice(2);
        process.once("SIGUSR2", () => process.exit(0));
        const child = spawn(process.execPath, args, { stdio: ["ignore", "inherit", 1] });
        writeSync(1, role + "Pid=" + child.pid + "\\n");
      `;
      NodeFS.writeFileSync(launcherPath, spawnNext);
      NodeFS.writeFileSync(wrapperPath, spawnNext);
      NodeFS.writeFileSync(
        preloadPath,
        `import { writeSync } from "node:fs";
         process.on("exit", (code) => writeSync(1, "runnerExit=" + code + "\\n"));`,
      );
      NodeFS.writeFileSync(NodePath.join(temp.path, "cargo"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      NodeFS.writeFileSync(
        NodePath.join(temp.path, "vp"),
        `#!/usr/bin/env node
         const { writeSync } = require("node:fs");
         process.once("SIGTERM", () => process.exit(0));
         process.on("exit", (code) => writeSync(1, "workerExit=" + code + "\\n"));
         setInterval(() => {}, 60_000);
         writeSync(1, "workerPid=" + process.pid + "\\n");`,
        { mode: 0o755 },
      );
      const runner = [
        "runner",
        "--import",
        preloadPath,
        "dev-runner.ts",
        "dev:server",
        "--home-dir",
        NodePath.join(temp.path, "home"),
        "--port",
        "13773",
        "--no-seed",
        "--memory-limit-gb",
        "0",
      ];
      const nestedRunner =
        scenario === "nested launcher" ? ["inner", launcherPath, ...runner] : runner;
      const args = scenario === "launcher" ? runner : ["wrapper", wrapperPath, ...nestedRunner];
      const launcher = NodeChildProcess.spawn(process.execPath, [launcherPath, ...args], {
        cwd: import.meta.dirname,
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          ...process.env,
          PATH: `${temp.path}:${process.env.PATH}`,
          // The runner otherwise finds a host-wide Cargo gate in ~/.local/bin and waits on its lock.
          T3CODE_CARGO_WRAPPER: NodePath.join(temp.path, "cargo"),
          VP_RUN: "1",
        },
      });
      const launcherExit = NodeEvents.EventEmitter.once(launcher, "exit");
      const pids = new Map<string, number>();
      onTestFinished(() => {
        launcher.kill();
        for (const pid of pids.values()) {
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      });

      const output = [];
      for await (const line of NodeReadline.createInterface({ input: launcher.stdout })) {
        output.push(line);
        const [, role, pid] = /^(\w+)Pid=(\d+)$/u.exec(line) ?? [];
        if (role && pid) pids.set(role, Number(pid));
        if (line.startsWith("runnerExit=")) {
          pids.delete("runner");
          const inner = pids.get("inner");
          if (inner !== undefined) {
            process.kill(inner, "SIGTERM");
            pids.delete("inner");
          }
        }
        if (line.startsWith("workerExit=")) pids.delete("worker");
        if (role !== "worker") continue;

        if (scenario === "launcher") {
          launcher.kill("SIGTERM");
        } else {
          process.kill(pids.get("wrapper")!, "SIGUSR2");
          expect(await launcherExit).toEqual([0, null]);
          pids.delete("wrapper");
          // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Allow one actual launcher check after reparenting.
          await NodeTimersPromises.setTimeout(1000);
          process.kill(pids.get("runner")!, "SIGTERM");
        }
      }
      expect(output).toContain("workerExit=0");
      if (scenario === "launcher") {
        expect(output).toContain("runnerExit=1");
        expect(output.join("\n")).toContain(
          "The Vite+ launcher exited; the dev runner was stopped.",
        );
      } else {
        expect(output).toContain("runnerExit=130");
        expect(output.join("\n")).not.toContain("The Vite+ launcher exited");
      }
    },
  );
}
