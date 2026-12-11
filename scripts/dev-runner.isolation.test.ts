// @effect-diagnostics nodeBuiltinImport:off -- Exercise real subprocess ancestry and signals.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { resolveProductEnvironment } from "@t3tools/shared/productIdentity";
import * as Effect from "effect/Effect";
import { expect, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import { createDevRunnerEnv, resolveDevRunnerHome } from "./dev-runner-program.ts";
import { isVpLauncherArgv, isVpLauncherGone } from "./lib/dev-vp-launcher.ts";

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
      baseEnv: { T3CODE_HOME: "/upstream", S2CODE_HOME: "/stale" },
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
  }),
);

it.each([
  [["vp", "run", "dev"], true],
  [["/usr/local/bin/vp", "run", "dev"], true],
  [["/opt/bin/node", "/repo/node_modules/vite-plus/dist/bin.js", "run", "dev"], true],
  [["node", "/repo with spaces/node_modules/vite-plus/bin/vp", "run", "dev"], true],
  [["node", "/repo/node_modules/vite-plus/bin/vpr", "dev"], true],
  [["node", "/repo/wrapper.js", "/repo/node_modules/vite-plus/bin/vp"], false],
  [["node", "/repo/not-vite-plus/bin/vp"], false],
  [["node", "/repo/vite-plus/bin/vpx"], false],
  [["node", "scripts/dev-runner.ts", "dev"], false],
] as const)("identifies the Vite+ launcher from argv %j", (argv, expected) => {
  expect(isVpLauncherArgv(argv)).toBe(expected);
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
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- This subprocess fixture uses real Unix signals.
if (process.platform !== "win32") {
  it.for(["startup", "serving"])(
    "tears down and exits with an error when its Node launcher exits during %s",
    async (phase, { onTestFinished }) => {
      using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "t3-vp-"));
      const launcherPath = NodePath.join(temp.path, "vite-plus", "bin", "vp");
      NodeFS.mkdirSync(NodePath.dirname(launcherPath), { recursive: true });
      NodeFS.writeFileSync(
        launcherPath,
        `const { spawn } = require("node:child_process");
         const runner = spawn(process.execPath, ["--input-type=module", "-e", process.argv[2]],
           { stdio: ["ignore", "inherit", 1] });
         console.log("runnerPid=" + runner.pid);`,
      );
      const runner = `
        import { writeSync } from "node:fs";
        import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
        import * as Effect from "effect/Effect";
        import { runWithVpLauncher } from "./dev-runner-program.ts";
        import { findVpLauncher } from "./lib/dev-vp-launcher.ts";
        const report = (line) => writeSync(1, line + "\\n");
        process.on("exit", (code) => report("runnerExit=" + code));
        const run = Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Effect.sync(() => report("teardown")));
          report("startup");
          ${phase === "serving" ? 'report("serving");' : ""}
          yield* Effect.never;
        }).pipe(Effect.scoped);
        NodeRuntime.runMain(runWithVpLauncher(findVpLauncher(), run));
      `;
      const launcher = NodeChildProcess.spawn(process.execPath, [launcherPath, runner], {
        cwd: import.meta.dirname,
        stdio: ["ignore", "pipe", "inherit"],
      });
      let runnerPid: number | undefined;
      onTestFinished(() => {
        launcher.kill();
        if (runnerPid !== undefined) process.kill(runnerPid, "SIGTERM");
      });

      const output = [];
      for await (const line of NodeReadline.createInterface({ input: launcher.stdout })) {
        output.push(line);
        if (line.startsWith("runnerPid=")) runnerPid = Number(line.slice("runnerPid=".length));
        if (line === phase) launcher.kill("SIGTERM");
        if (line.startsWith("runnerExit=")) runnerPid = undefined;
      }
      expect(output).toContain(phase);
      expect(output).toContain("teardown");
      expect(output).toContain("runnerExit=1");
      expect(output.join("\n")).toContain("The Vite+ launcher exited; the dev runner was stopped.");
    },
  );
}
