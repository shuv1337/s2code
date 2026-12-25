import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  resolveChannelIdentity,
  resolveLegacyChannelIdentity,
} from "@t3tools/shared/channelIdentity";
import * as Console from "effect/Console";
import { afterEach, expect, vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  findOwnedLauncher,
  findRecordedLaunchers,
  runUninstall,
  spawnWindowsRemoval,
  uninstallCommand,
} from "./uninstall.ts";
import { windowsForwarderShim } from "./windowsForwarderShim.ts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Verify the detached Windows cleanup command without spawning it.
import * as NodeChildProcess from "node:child_process";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

it.live(
  "runs the Windows cleanup from System32 and reports failure when its shell cannot start",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-shell-" });
      const runtimeDir = path.join(baseDir, "runtime");
      yield* fs.makeDirectory(runtimeDir);
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.succeed({
              supported: false,
              installed: false,
              current: false,
              unitPath: "",
              logPath: "",
            }),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.die("unexpected uninstall"),
          }),
        ),
      );
      const actual = yield* Effect.promise(() =>
        vi.importActual<typeof import("node:child_process")>("node:child_process"),
      );
      const spawn = actual.spawn;
      const spawned: Array<Parameters<typeof spawn>> = [];
      const failedSpawn = new Promise<Error>((resolve) => {
        vi.spyOn(NodeChildProcess, "spawn").mockImplementation(
          (...args: Parameters<typeof spawn>) => {
            spawned.push(args);
            const child = spawn(...args);
            // Observe the real spawn error without letting it terminate the test runner.
            child.once("error", resolve);
            return child;
          },
        );
      });
      const result = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.result,
        Effect.provideService(HostProcess.Environment, {
          ComSpec: path.join(baseDir, "missing-cmd.exe"),
          SystemRoot: String.raw`C:\Windows`,
        }),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      yield* Effect.promise(() => failedSpawn);
      expect(result._tag, "an unavailable cleanup shell must fail uninstall").toBe("Failure");
      const [, args, options] = spawned[0]!;
      expect(args.at(-1)).toBe(
        '"start "" /wait "%T3_UNINSTALL_CONHOST%" --headless "%T3_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%T3_UNINSTALL_RUNTIME%""',
      );
      expect(options).toMatchObject({
        cwd: String.raw`C:\Windows\System32`,
        env: {
          T3_UNINSTALL_CONHOST: String.raw`C:\Windows\System32\conhost.exe`,
          T3_UNINSTALL_PING: String.raw`C:\Windows\System32\ping.exe`,
          T3_UNINSTALL_RUNTIME: runtimeDir,
        },
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer)),
    ),
);

const layerTest = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);

it.layer(layerTest)("t3 uninstall command", (it) => {
  it.effect.each([
    {
      label: "names another home's service it leaves installed",
      installedBaseDir: "/home/me/.s2code-v2",
      otherFromRead: 1,
      removed: [],
      output: "--base-dir '/home/me/.s2code-v2'",
    },
    {
      label: "leaves a service that serves another home by the time it is removed",
      installedBaseDir: "/home/me/.s2code-v2",
      otherFromRead: 2,
      removed: [],
      output: "Left the background service: it now serves another S2Code home.",
    },
    {
      // A unit that names no home S2Code can read, such as a quoted Environment= line.
      label: "names a service whose home it cannot read instead of saying nothing is installed",
      installedBaseDir: undefined,
      otherFromRead: Infinity,
      removed: [],
      output: `An S2Code service definition was found, but its S2Code home could not be determined, so it was not removed. Check /home/me/.config/systemd/user/${resolveChannelIdentity(packageJson.version).serviceName}.service.`,
    },
  ])("$label", (input) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
      const uninstalls: Array<true> = [];
      let reads = 0;
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(
          BootService.BootService,
          BootService.BootService.of({
            status: Effect.sync(() => ({
              supported: true,
              installed: true,
              current: true,
              ...(input.installedBaseDir === undefined
                ? {}
                : { installedBaseDir: input.installedBaseDir }),
              ...(++reads >= input.otherFromRead ? { otherBaseDir: "/home/me/.s2code-v2" } : {}),
              unitPath: `/home/me/.config/systemd/user/${resolveChannelIdentity(packageJson.version).serviceName}.service`,
              logPath: "/home/me/.s2code-v2/userdata/logs/boot-service.log",
            })),
            withStopped: (operation) => operation,
            restart: Effect.die("unexpected restart"),
            install: () => Effect.die("unexpected install"),
            uninstall: Effect.sync(() => {
              uninstalls.push(true);
              return true;
            }),
          }),
        ),
      );

      const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
        "--base-dir",
        baseDir,
        "--yes",
      ]).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );
      assert.deepStrictEqual(uninstalls, input.removed);
      assert.include(output, input.output);
    }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "removes a pre-recording install's command when run through npx",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
        const baseDir = path.join(home, ".s2code-v2");
        const entry = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        const installed = entry("0.1.0");
        for (const executable of [installed, entry(packageJson.version)]) {
          yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
          yield* fs.writeFileString(executable, "", { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
        const binDir = path.join(home, ".local/bin");
        const launcher = path.join(
          binDir,
          resolveChannelIdentity(packageJson.version).executableName,
        );
        yield* fs.makeDirectory(binDir, { recursive: true });
        yield* fs.symlink(installed, launcher);
        const alias = path.join(home, "alias-bin", path.basename(launcher));
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.symlink(launcher, alias);
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: false,
                current: false,
                unitPath: path.join(home, "t3code.service"),
                logPath: path.join(home, "boot-service.log"),
              }),
              withStopped: (operation) => operation,
              restart: Effect.die("unexpected restart"),
              install: () => Effect.die("unexpected install"),
              uninstall: Effect.die("unexpected service removal"),
            }),
          ),
        );

        yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--yes",
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(alias)}:${binDir}`,
          }),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, entry(packageJson.version)),
          Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        );

        assert.isFalse(yield* fs.exists(path.join(baseDir, "runtime")));
        for (const link of [launcher, alias]) {
          assert.isFalse(yield* fs.readLink(link).pipe(Effect.isSuccess), link);
        }
      }),
  );
});

it.layer(NodeServices.layer)("t3 uninstall launcher", (it) => {
  it.effect("claims only a launcher that points into this home's runtime tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // macOS spells the temp folder /var but resolves it to /private/var.
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-uninstall-" })
        .pipe(Effect.flatMap(fs.realPath));
      const versionsDir = path.join(root, "runtime/versions");
      const exe = path.join(versionsDir, "1.0.0/t3");
      const otherExe = path.join(root, "other/runtime/versions/1.0.0/t3");
      const copy = path.join(root, "copy/t3");
      for (const file of [exe, otherExe, copy]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      const ours = path.join(root, "bin/shuv2code");
      const theirs = path.join(root, "other/bin/t3");
      yield* fs.makeDirectory(path.dirname(ours), { recursive: true });
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.symlink(exe, ours);
      yield* fs.symlink(otherExe, theirs);

      assert.equal(
        yield* findOwnedLauncher({ launchedAs: ours, versionsDir, version: "1.0.0" }),
        ours,
      );
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: theirs, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: copy, versionsDir }));
      assert.isUndefined(yield* findOwnedLauncher({ launchedAs: undefined, versionsDir }));
      const upstreamName = path.join(root, "bin/t3");
      yield* fs.symlink(exe, upstreamName);
      assert.isUndefined(
        yield* findOwnedLauncher({ launchedAs: upstreamName, versionsDir, version: "1.0.0" }),
      );
      for (const name of ["s2code", "s2c", "shuv2code"]) {
        const launcher = path.join(root, "aliases", name);
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.symlink(exe, launcher);
        assert.equal(
          yield* findOwnedLauncher({ launchedAs: launcher, versionsDir, version: "1.0.0" }),
          launcher,
        );
      }
      for (const name of ["s2code-nightly", "shuv2code-preview"]) {
        const launcher = path.join(root, "aliases", name);
        yield* fs.symlink(exe, launcher);
        assert.isUndefined(
          yield* findOwnedLauncher({ launchedAs: launcher, versionsDir, version: "1.0.0" }),
        );
      }
      // A script launcher execs by absolute path, so argv0 names the executable.
      const scriptDir = path.join(root, "script-bin");
      const script = path.join(scriptDir, "s2code");
      yield* fs.makeDirectory(scriptDir);
      yield* fs.writeFileString(script, posixLauncherScript(exe), { mode: 0o755 });
      assert.equal(
        yield* findOwnedLauncher({ launchedAs: exe, versionsDir, version: "1.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: scriptDir }),
        ),
        script,
      );
      const editedScript = path.join(scriptDir, "t3-edited");
      yield* fs.writeFileString(editedScript, `${posixLauncherScript(exe)}# mine\n`);

      // On Windows, only the shim exactly as written is ours; a user's wrapper stays.
      const shimDir = path.join(root, "win-bin");
      const shim = path.join(shimDir, "s2code.cmd");
      yield* fs.makeDirectory(shimDir);
      const windowsOwner = (contents: string) =>
        fs
          .writeFileString(shim, contents)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: exe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          );
      assert.equal(yield* windowsOwner(`@echo off\r\n"${exe}" %*`), shim);
      assert.isUndefined(yield* windowsOwner(`@echo off\r\nset FOO=1\r\n"${exe}" %*`));

      // npx can run another version than the installed one, so uninstall also reads the
      // recorded launchers: through a symlinked home, and dangling after a prune.
      const throughAlias = path.join(root, "bin/t3-alias");
      const pruned = path.join(root, "bin/t3-pruned");
      const scriptThroughAlias = path.join(scriptDir, "t3-alias");
      const prunedScript = path.join(scriptDir, "t3-pruned");
      yield* fs.symlink(root, path.join(root, "alias"));
      yield* fs.symlink(path.join(root, "alias/runtime/versions/1.0.0/t3"), throughAlias);
      yield* fs.symlink(path.join(versionsDir, "0.9.0/t3"), pruned);
      yield* fs.writeFileString(
        scriptThroughAlias,
        posixLauncherScript(path.join(root, "alias/runtime/versions/1.0.0/t3")),
        { mode: 0o755 },
      );
      yield* fs.writeFileString(
        prunedScript,
        posixLauncherScript(path.join(versionsDir, "0.9.0/t3")),
        { mode: 0o755 },
      );
      // Another program inside a version is not a launcher.
      const sibling = path.join(root, "bin/t3-sibling");
      yield* fs.symlink(path.join(versionsDir, "1.0.0/node"), sibling);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        [
          ours,
          theirs,
          copy,
          throughAlias,
          pruned,
          sibling,
          script,
          scriptThroughAlias,
          prunedScript,
          editedScript,
          path.join(root, "missing"),
        ].join("\n") + "\n",
      );
      for (const dir of [versionsDir, path.join(root, "alias/runtime/versions")]) {
        assert.deepStrictEqual(yield* findRecordedLaunchers(dir), [
          ours,
          throughAlias,
          pruned,
          script,
          scriptThroughAlias,
          prunedScript,
        ]);
      }

      // On Windows only an unedited t3.cmd is ours; a hand-edited wrapper belongs to the user.
      const cmd = path.join(root, "bin/t3.cmd");
      const edited = path.join(root, "bin/edited.cmd");
      // A shim written through a junctioned home names the junction, not the real path.
      const cmdThroughAlias = path.join(root, "bin/t3-alias.cmd");
      const aliasExe = path.join(root, "alias/runtime/versions/1.0.0/t3");
      yield* fs.writeFileString(cmd, `@echo off\r\n"${exe}" %*`);
      yield* fs.writeFileString(edited, `@echo off\r\nset "T3CODE_HOME=D:\\other"\r\n"${exe}" %*`);
      yield* fs.writeFileString(cmdThroughAlias, `@echo off\r\n"${aliasExe}" %*`);
      yield* fs.writeFileString(
        path.join(root, "runtime/launchers"),
        `${cmd}\r\n${edited}\r\n${cmdThroughAlias}\r\n`,
      );
      assert.deepStrictEqual(
        yield* findRecordedLaunchers(versionsDir).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        ),
        [cmd, cmdThroughAlias],
      );
      assert.equal(
        yield* fs
          .writeFileString(shim, `@echo off\r\n"${aliasExe}" %*`)
          .pipe(
            Effect.andThen(findOwnedLauncher({ launchedAs: aliasExe, versionsDir })),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.provideService(HostProcess.Environment, { PATH: shimDir }),
          ),
        shim,
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
  it.effect(
    "removes the legacy service and both launcher spellings while keeping foreign aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const baseDir = path.join(root, "fork");
        const executable = path.join(baseDir, "runtime/versions/1.0.0/t3");
        const foreignExecutable = path.join(root, "other/runtime/versions/1.0.0/t3");
        const unit = path.join(root, ".config/systemd/user/shuv2code-v2.service");
        const sentinel = path.join(baseDir, "userdata/statev2.sqlite");
        for (const file of [executable, foreignExecutable, unit, sentinel]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "sentinel");
        }
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin);
        yield* fs.symlink(executable, path.join(bin, "shuv2code"));
        yield* fs.symlink(path.join(bin, "shuv2code"), path.join(bin, "s2code"));
        yield* fs.symlink(foreignExecutable, path.join(bin, "s2c"));
        yield* fs.symlink(executable, path.join(bin, "s2code-nightly"));
        let removals = 0;
        const service = BootService.BootService.of({
          status: Effect.succeed({
            supported: true,
            installed: true,
            current: true,
            unitPath: unit,
            installedBaseDir: baseDir,
            logPath: path.join(root, "service.log"),
          }),
          install: () => Effect.die("not invoked"),
          withStopped: () => Effect.die("not invoked"),
          restart: Effect.succeed("skipped"),
          uninstall: Effect.gen(function* () {
            assert.equal(yield* fs.exists(executable).pipe(Effect.orDie), true);
            removals++;
            return true;
          }),
        });
        yield* runUninstall({ baseDir, assumeYes: true }).pipe(
          Effect.provideService(BootService.BootService, service),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, path.join(bin, "shuv2code")),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        assert.equal(removals, 1);
        assert.equal(yield* fs.exists(path.join(bin, "s2code")), false);
        assert.equal(yield* fs.exists(path.join(bin, "shuv2code")), false);
        assert.equal(yield* fs.readLink(path.join(bin, "s2c")), foreignExecutable);
        assert.equal(yield* fs.readLink(path.join(bin, "s2code-nightly")), executable);
        assert.equal(yield* fs.readFileString(sentinel), "sentinel");
        assert.equal(yield* fs.readFileString(foreignExecutable), "sentinel");
      }),
  );
  const idleService = BootService.BootService.of({
    status: Effect.succeed({
      supported: false,
      installed: false,
      current: false,
      unitPath: "/nonexistent/unit",
      logPath: "/nonexistent/log",
    }),
    install: () => Effect.die("not invoked"),
    withStopped: () => Effect.die("not invoked"),
    restart: Effect.die("not invoked"),
    uninstall: Effect.die("not invoked"),
  });

  it.effect("removes an unrecorded Windows forwarder before the legacy shim it runs through", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      // No runtime directory, so no detached cmd.exe removal starts on this host.
      const baseDir = path.join(root, "fork");
      const executable = path.join(baseDir, "runtime/versions/1.0.0/t3.exe");
      const bin = path.join(root, "bin");
      const identity = resolveChannelIdentity(packageJson.version);
      const legacy = path.join(
        bin,
        `${resolveLegacyChannelIdentity(packageJson.version).executableName}.cmd`,
      );
      const forwarder = path.join(bin, `${identity.executableName}.cmd`);
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(legacy, `@echo off\r\n"${executable}" %*`);
      yield* fs.writeFileString(forwarder, windowsForwarderShim(legacy));
      const messages: string[] = [];
      yield* runUninstall({ baseDir, assumeYes: true }).pipe(
        Effect.provideService(BootService.BootService, idleService),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args) => {
            messages.push(args.join(" "));
          },
        }),
      );
      assert.deepStrictEqual(
        messages.filter((message) => message.startsWith("Removed ")),
        [`Removed ${forwarder}.`, `Removed ${legacy}.`],
      );
      assert.isFalse(yield* fs.exists(forwarder));
      assert.isFalse(yield* fs.exists(legacy));
    }),
  );

  it.effect("leaves an unrecorded upstream-named t3 on PATH, even into this home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "fork");
      const executable = path.join(baseDir, "runtime/versions/1.0.0/t3");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.writeFileString(executable, "");
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      const upstreamName = path.join(bin, "t3");
      const forkName = path.join(bin, resolveChannelIdentity(packageJson.version).executableName);
      yield* fs.symlink(executable, upstreamName);
      yield* fs.symlink(executable, forkName);
      yield* runUninstall({ baseDir, assumeYes: true }).pipe(
        Effect.provideService(BootService.BootService, idleService),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Environment, { PATH: bin }),
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      assert.equal(yield* fs.readLink(upstreamName), executable);
      assert.isFalse(yield* fs.readLink(forkName).pipe(Effect.isSuccess));
    }),
  );

  it.effect(
    "leaves upstream launchers and services untouched even when an upstream unit names this home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const baseDir = path.join(root, "fork");
        const upstream = path.join(root, "upstream");
        const executable = path.join(upstream, "runtime/versions/1.0.0/t3");
        const launcher = path.join(root, "bin/t3");
        const unit = path.join(root, ".config/systemd/user/t3code.service");
        for (const file of [executable, unit]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "upstream-sentinel");
        }
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.symlink(executable, launcher);
        let removals = 0;
        const service = BootService.BootService.of({
          status: Effect.succeed({
            supported: true,
            installed: true,
            current: true,
            unitPath: unit,
            installedBaseDir: baseDir,
            logPath: path.join(root, "upstream.log"),
          }),
          install: () => Effect.die("not invoked"),
          withStopped: () => Effect.die("not invoked"),
          restart: Effect.succeed("skipped"),
          uninstall: Effect.sync(() => {
            removals++;
            return true;
          }),
        });
        const messages: string[] = [];
        yield* runUninstall({ baseDir, assumeYes: true }).pipe(
          Effect.provideService(BootService.BootService, service),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, launcher),
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              messages.push(args.join(" "));
            },
          }),
        );
        assert.equal(removals, 0);
        assert.equal(yield* fs.readLink(launcher), executable);
        assert.equal(yield* fs.readFileString(executable), "upstream-sentinel");
        assert.equal(yield* fs.readFileString(unit), "upstream-sentinel");
        assert.notMatch(messages.join("\n"), /npm uninstall[^`]*\bt3\b/);
      }),
  );
});

it.live.runIf(HostProcess.Platform.defaultValue() === "win32")(
  "t3 uninstall has cmd.exe remove the runtime directory with System32 tools, preserving spaces and literal environment-variable syntax",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-" });
      const runtimeDir = path.join(root, "t3 home %COMSPEC% !COMSPEC! & data", "runtime");
      yield* fs.makeDirectory(path.join(runtimeDir, "versions", "1.0.0"), { recursive: true });
      yield* fs.writeFileString(path.join(runtimeDir, "versions", "1.0.0", "t3.exe"), "");

      // The directory `t3 uninstall` is run from holds its own `ping`, which must stay unused.
      const marker = path.join(root, "ping-ran.txt");
      yield* fs.writeFileString(path.join(root, "ping.cmd"), '@echo ran>"%~dp0ping-ran.txt"\r\n');
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const previous = process.cwd();
          process.chdir(root);
          return previous;
        }),
        (previous) => Effect.sync(() => process.chdir(previous)),
      );

      const child = spawnWindowsRemoval(yield* HostProcess.Environment, runtimeDir);
      yield* Effect.callback<void, Error>((resume) => {
        child.once("error", (error) => resume(Effect.fail(error)));
        child.once("exit", (code) =>
          resume(code === 0 ? Effect.void : Effect.die(`cmd.exe exited with ${code}`)),
        );
      });

      assert.isFalse(yield* fs.exists(runtimeDir));
      assert.isFalse(yield* fs.exists(marker));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const systemdProcessRunner = ProcessRunner.ProcessRunner.of({
  run: (input) =>
    Effect.succeed({
      stdout: "",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(input.command === "busctl" ? 1 : 0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

it.effect("names another home's service it leaves installed", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-cli-test-" });
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-uninstall-service-home-" });
    const unitPath = path.join(
      home,
      ".config",
      "systemd",
      "user",
      BootService.BOOT_SERVICE_UNIT_FILE,
    );
    yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
    yield* fs.writeFileString(
      unitPath,
      BootService.renderBootServiceUnit({
        program: ["/home/me/.t3/runtime/versions/1.0.0/t3", "__service-launcher"],
        baseDir: "/home/me/.t3",
        logPath: "/home/me/.t3/userdata/logs/boot-service.log",
        unitPath,
      }),
    );
    const bootServiceLayer = BootService.layer({
      baseDir,
      logsDir: path.join(baseDir, "userdata", "logs"),
      cliVersion: packageJson.version,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ProcessRunner.ProcessRunner, systemdProcessRunner),
          Layer.succeed(HostProcess.Platform, "linux"),
          Layer.succeed(HostProcess.UserId, 1000),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: home } })),
        ),
      ),
    );

    const output = yield* Command.runWith(uninstallCommand, { version: packageJson.version })([
      "--base-dir",
      baseDir,
      "--yes",
    ]).pipe(
      Effect.andThen(TestConsole.logLines),
      Effect.map((lines) => lines.join("\n")),
      Effect.provide(bootServiceLayer),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.IsExecutable, false),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
          Layer.fresh(TestConsole.layer),
        ),
      ),
    );
    assert.include(output, "--base-dir '/home/me/.t3'");
  }).pipe(Effect.provide(layerTest)),
);
