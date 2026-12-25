import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as BootService from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPinnedRuntimeLaunchers,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  repointLauncher,
  formatUpdatedLauncherCommand,
  resolveMirrorVersion,
  resolveNewestVersion,
  runUpdate,
  isForkBootServiceCgroup,
  readLauncherTarget,
} from "./update.ts";
import { windowsForwarderShim } from "./windowsForwarderShim.ts";
import packageJson from "../../package.json" with { type: "json" };

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const emptyBootServiceLayer = (input: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-service-home-" });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (command) =>
          command.command === "busctl"
            ? Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected boot service command: ${command.command}`),
      });
      return BootService.layer({
        baseDir: input.baseDir,
        logsDir: input.logsDir,
        cliVersion: "0.0.0",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected boot service http request")),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

const unusedProcessRunnerLayer = Layer.succeed(
  ProcessRunner.ProcessRunner,
  ProcessRunner.ProcessRunner.of({
    run: () => Effect.die("unexpected process run"),
  }),
);

it("recognizes only exact fork boot service cgroup components", () => {
  for (const unit of ["s2code-v2", "s2code-v2-nightly", "s2code-v2-preview"]) {
    assert.isTrue(isForkBootServiceCgroup(`0::/user.slice/${unit}.service\n`));
    assert.isTrue(isForkBootServiceCgroup(`0::/user.slice/${unit}.service/child`));
  }
  for (const unit of ["t3code.service", "s2code-v2.service-other", "not-s2code-v2.service"])
    assert.isFalse(isForkBootServiceCgroup(`0::/user.slice/${unit}`));
});
it.effect("authenticates each release page until the requested channel is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/shuv1337/s2code/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(`${page}/${url.searchParams.get("per_page")}`);
      const tag_name = page === "1" ? "v1.2.4-preview.20260101.1" : "v1.2.3";
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([{ tag_name }])));
    });
    const version = yield* resolveNewestVersion("stable").pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3");
    assert.deepStrictEqual(pages, ["1/20", "1/100", "2/100"]);
  }),
);

it.effect(
  "uses --github-token to resolve draft preview releases and explains auth when missing",
  () =>
    Effect.gen(function* () {
      const authHeaders: Array<string | undefined> = [];
      const httpClient = HttpClient.make((request) => {
        authHeaders.push(request.headers.authorization);
        const releases =
          request.headers.authorization === "Bearer cli-token"
            ? [
                { tag_name: "v1.2.5", draft: true },
                { tag_name: "v1.2.5-preview.20261112.4603", draft: true },
                { tag_name: "v1.2.4" },
              ]
            : [{ tag_name: "v1.2.4" }];
        return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(releases)));
      });

      const previewVersion = yield* resolveNewestVersion("preview", "cli-token").pipe(
        Effect.provideService(HostProcess.Environment, { GH_TOKEN: "env-token" }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      assert.equal(previewVersion, "1.2.5-preview.20261112.4603");
      assert.deepStrictEqual(authHeaders, ["Bearer cli-token"]);

      // Stable still ignores draft releases even when authenticated.
      const stableVersion = yield* resolveNewestVersion("stable", "cli-token").pipe(
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      assert.equal(stableVersion, "1.2.4");

      const unauthenticated = yield* resolveNewestVersion("preview").pipe(
        Effect.flip,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([]))),
          ),
        ),
      );
      assert.equal(
        unauthenticated.message,
        "No published preview release was found. If it's behind auth, run `s2code update --channel preview --github-token $(gh auth token)`.",
      );

      const rejected = yield* resolveNewestVersion("preview", "bad-token").pipe(
        Effect.flip,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("Unauthorized", { status: 401 })),
            ),
          ),
        ),
      );
      assert.include(rejected.message, "GitHub rejected the provided token");
    }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/t3code/?token=abc",
    };
    const resolve = (
      channel: "stable" | "nightly" | "preview",
      platform: NodeJS.Platform,
      arch: string,
      feed: string,
    ) =>
      resolveMirrorVersion(mirror, channel).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(
      yield* resolve("stable", "darwin", "arm64", "version: 1.4.0\nfiles: []\n"),
      "1.4.0",
    );
    assert.equal(
      yield* resolve("nightly", "linux", "arm64", "version: '1.5.0-nightly.20261101.2'\n"),
      "1.5.0-nightly.20261101.2",
    );
    assert.equal(
      yield* resolve("stable", "win32", "x64", "'version': '1.4.0'\nfiles: []\n"),
      "1.4.0",
    );
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/t3code/latest-mac.yml?token=abc",
      "https://updates.example.com/t3code/nightly-linux-arm64.yml?token=abc",
      "https://updates.example.com/t3code/latest.yml?token=abc",
    ]);
    // A feed for the wrong track is not trusted to mean the requested one.
    assert.include(
      yield* resolve("stable", "win32", "x64", "version: 1.5.0-nightly.20261101.2\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
    assert.include(yield* resolve("preview", "win32", "x64", ""), "has no preview builds");
  }),
);

it.layer(NodeServices.layer)("t3 update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: {
      readonly channel?: "stable" | "nightly";
      readonly requestedVersion?: string;
      readonly currentVersion?: string;
    } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      channel: input.channel,
      requestedVersion: input.requestedVersion,
      ...(input.currentVersion ? { currentVersion: input.currentVersion } : {}),
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
          unusedProcessRunnerLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages S2Code updates.");
    }),
  );

  it.effect("refuses nightly releases when the policy disallows them", () =>
    Effect.gen(function* () {
      // Channels are separate installs, so a nightly install updates within nightly.
      const byChannel = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { currentVersion: "1.2.0-nightly.20261020.1" },
      );
      const byVersion = yield* runWithPolicy(
        { mode: "auto", allowNightly: false },
        { currentVersion: "1.2.0", requestedVersion: "1.2.0-nightly.20261028.1" },
      );
      for (const error of [byChannel, byVersion]) {
        assert.equal(
          error.message,
          "Example Corp manages S2Code updates. Only stable releases can be installed.",
        );
      }
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/t3code" },
        { channel: "stable", currentVersion: "1.2.0" },
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("t3 update over an installed service", (it) => {
  it.effect("keeps a service from before S2CODE_LAN on the local network", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-lan-" });
      const currentVersion = "1.2.0-nightly.20261020.1";
      const targetVersion = "1.2.0-nightly.20261028.1";
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      const target = path.join(baseDir, "runtime", "versions", targetVersion);
      yield* fs.makeDirectory(target, { recursive: true });
      yield* fs.writeFileString(path.join(target, "t3"), "");
      yield* fs.writeFileString(path.join(target, ".install-product"), "s2code\n");
      yield* fs.writeFileString(path.join(target, ".install-complete"), `${targetVersion}\n`);
      const serviceEnv = path.join(baseDir, "service.env");
      yield* fs.writeFileString(serviceEnv, "# my settings\n");
      const installs: Array<{ readonly allowDowngrade?: boolean; readonly start?: boolean }> = [];
      const service = BootService.BootService.of({
        status: Effect.succeed({
          supported: true,
          installed: true,
          current: true,
          installedVersion: currentVersion,
          installedBaseDir: baseDir,
          unitPath: path.join(baseDir, "s2code-v2-nightly.service"),
          logPath: path.join(baseDir, "service.log"),
        }),
        install: (options) =>
          Effect.sync(() => {
            installs.push(options ?? {});
            return {
              program: [path.join(target, "t3"), "__service-launcher"],
              baseDir,
              logPath: path.join(baseDir, "service.log"),
              unitPath: path.join(baseDir, "s2code-v2-nightly.service"),
            };
          }),
        restart: Effect.die("unexpected restart"),
        withStopped: () => Effect.die("unexpected stop"),
        uninstall: Effect.die("unexpected uninstall"),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(
        Layer.succeed(BootService.BootService, service),
      );

      yield* runUpdate({
        baseDir,
        logsDir: path.join(baseDir, "logs"),
        databasePath: path.join(baseDir, "state.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        currentVersion,
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ManagedPolicy.layerTest(),
            Layer.succeed(BootService.BootService, service),
            Layer.succeed(
              ProcessRunner.ProcessRunner,
              ProcessRunner.ProcessRunner.of({
                run: (input) =>
                  input.args?.includes("__service-preflight")
                    ? unrelatedLsof.run(input).pipe(
                        Effect.map((result) => ({
                          ...result,
                          stdout: JSON.stringify({
                            status: "ready",
                            version: targetVersion,
                            launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                          }),
                        })),
                      )
                    : input.args?.includes("--version")
                      ? unrelatedLsof
                          .run(input)
                          .pipe(
                            Effect.map((result) => ({ ...result, stdout: `v${targetVersion}\n` })),
                          )
                      : unrelatedLsof.run(input),
              }),
            ),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected download")),
            ),
          ),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.HomeDirectory, baseDir),
        Effect.provideService(HostProcess.IsExecutable, false),
      );

      assert.deepStrictEqual(installs, [{ allowDowngrade: false, start: true }]);
      // A running service with no S2CODE_LAN keeps listening, so an update must not record off.
      assert.equal(yield* fs.readFileString(serviceEnv), "# my settings\n");
    }),
  );
});

it.layer(NodeServices.layer)("t3 update launcher", (it) => {
  it.effect.each(["linux", "win32"] as const)(
    "updates same-home direct aliases and preserves the old-updater bridge on %s",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "s2code-alias-update-" });
        const versionsDir = path.join(root, "runtime", "versions");
        const oldExe = path.join(versionsDir, "1.0.0-nightly.1", "t3");
        const newExe = path.join(versionsDir, "1.0.0-nightly.2", "t3");
        const foreignExe = path.join(root, "other", "runtime", "versions", "1.0.0", "t3");
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin);
        for (const executable of [oldExe, newExe, foreignExe]) {
          yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
          yield* fs.writeFileString(executable, "");
        }
        const suffix = platform === "win32" ? ".cmd" : "";
        const canonical = path.join(bin, `s2code-nightly${suffix}`);
        const legacy = path.join(bin, `shuv2code-nightly${suffix}`);
        const foreignAlias = path.join(bin, `s2c${suffix}`);
        const stable = path.join(bin, `s2code${suffix}`);
        const write = (file: string, target: string) =>
          platform === "win32"
            ? fs.writeFileString(file, `@echo off\r\n"${target}" %*`)
            : fs.symlink(target, file);
        yield* write(legacy, oldExe);
        if (platform === "win32") {
          yield* fs.writeFileString(canonical, `@echo off\r\n"${legacy}" %*`);
        } else {
          yield* write(canonical, legacy);
        }
        yield* write(foreignAlias, foreignExe);
        yield* write(stable, oldExe);
        const update = repointLauncher({
          launchedAs: platform === "win32" ? oldExe : canonical,
          currentVersion: "1.0.0-nightly.1",
          baseDir: root,
          targetEntryPath: newExe,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: bin }));
        assert.equal(Option.getOrUndefined(yield* update), canonical);
        assert.deepEqual(yield* readLauncherTarget(canonical, "1.0.0-nightly.1"), {
          target: newExe,
          forwarder: true,
        });
        assert.equal((yield* readLauncherTarget(legacy, "1.0.0-nightly.1"))?.target, newExe);
        assert.equal((yield* readLauncherTarget(foreignAlias))?.target, foreignExe);
        assert.equal((yield* readLauncherTarget(stable))?.target, oldExe);
        if (platform === "win32") {
          assert.equal(yield* fs.readFileString(canonical), windowsForwarderShim(legacy));
        }
        yield* fs.remove(canonical);
        yield* fs.remove(legacy);
        yield* write(canonical, oldExe);
        yield* write(legacy, oldExe);
        yield* update;
        assert.equal((yield* readLauncherTarget(canonical, "1.0.0-nightly.1"))?.target, newExe);
        assert.equal((yield* readLauncherTarget(legacy, "1.0.0-nightly.1"))?.target, newExe);
        if (platform === "win32") {
          assert.equal(yield* fs.readFileString(canonical), `@echo off\r\n"${newExe}" %*`);
          assert.equal(yield* fs.readFileString(legacy), `@echo off\r\n"${newExe}" %*`);
        }
      }).pipe(Effect.provideService(HostProcess.Platform, platform), Effect.scoped),
  );

  it.effect("upgrades a Windows forwarder whose bin path contains a space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "s2code-shim-parse-" });
      const bin = path.join(root, "Program Files (x86)", "installer bin");
      const version = "1.0.0-nightly.1";
      const versionsDir = path.join(root, "runtime", "versions");
      const oldExe = path.join(versionsDir, version, "t3.exe");
      const newExe = path.join(versionsDir, "1.0.0-nightly.2", "t3.exe");
      for (const executable of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "");
      }
      const legacy = path.join(bin, "shuv2code-nightly.cmd");
      const canonical = path.join(bin, "s2code-nightly.cmd");
      yield* fs.makeDirectory(bin, { recursive: true });
      const repaired = windowsForwarderShim(legacy);
      assert.isFalse(repaired.includes("call "));
      assert.isFalse(repaired.endsWith("\n"));
      const repoint = (launchedAs: string) =>
        repointLauncher({
          launchedAs,
          currentVersion: version,
          baseDir: root,
          targetEntryPath: newExe,
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: bin,
            T3CODE_INSTALL_BIN_DIR: bin,
          }),
        );
      for (const previous of [`@echo off\r\n"${legacy}" %*`, `@echo off\r\ncall "${legacy}" %*`]) {
        yield* fs.writeFileString(legacy, `@echo off\r\n"${oldExe}" %*`);
        yield* fs.writeFileString(canonical, previous);
        assert.deepEqual(yield* readLauncherTarget(canonical, version), {
          target: oldExe,
          forwarder: true,
        });
        assert.equal(Option.getOrUndefined(yield* repoint(oldExe)), canonical);
        assert.equal(yield* fs.readFileString(canonical), repaired);
        assert.equal(yield* fs.readFileString(legacy), `@echo off\r\n"${newExe}" %*`);
        assert.deepEqual(yield* readLauncherTarget(canonical, version), {
          target: newExe,
          forwarder: true,
        });
        assert.equal(Option.getOrUndefined(yield* repoint(newExe)), canonical);
        assert.equal(yield* fs.readFileString(canonical), repaired);
        assert.equal(yield* fs.readFileString(legacy), `@echo off\r\n"${newExe}" %*`);
      }
    }).pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.scoped),
  );
  it.effect.each(["1.2.3", "1.2.3-nightly.20261014.1", "1.2.3-preview.20261014.1"])(
    "rejects cross-channel flags and exact versions from %s without side effects",
    (currentVersion) =>
      Effect.gen(function* () {
        for (const [channel, requestedVersion] of [
          ["stable", "1.3.0"],
          ["nightly", "1.3.0-nightly.20261014.2"],
          ["preview", "1.3.0-preview.20261014.2"],
        ] as const) {
          if (
            currentVersion.includes("-nightly.") === requestedVersion.includes("-nightly.") &&
            currentVersion.includes("-preview.") === requestedVersion.includes("-preview.")
          )
            continue;
          for (const selection of [
            { channel, requestedVersion: undefined },
            { channel: undefined, requestedVersion },
          ]) {
            const error = yield* runUpdate({
              ...selection,
              currentVersion,
              baseDir: "/never-touch",
              logsDir: "/never-touch/logs",
              databasePath: "/never-touch/state.sqlite",
              serverRuntimeStatePath: "/never-touch/runtime.json",
              allowDowngrade: true,
              assumeYes: true,
            }).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("must not download or query releases")),
              ),
              Effect.provideService(ProcessRunner.ProcessRunner, {
                run: () => Effect.die("must not spawn"),
              }),
              Effect.provideService(BootService.BootService, {
                status: Effect.die("must not inspect services"),
                install: () => Effect.die("must not install services"),
                restart: Effect.die("must not restart services"),
                withStopped: () => Effect.die("must not stop services"),
                uninstall: Effect.die("must not uninstall services"),
              }),
              Effect.provide(ManagedPolicy.layerTest()),
              Effect.flip,
            );
            assert.include(error.message, "Install the other channel separately");
          }
        }
      }),
  );

  it.effect.each(["nightly", "preview"])("repoints only the owned %s Windows shim", (channel) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "channel-shim-" });
      const version = `1.2.3-${channel}.20261014.1`;
      const oldExe = path.join(root, "runtime", "versions", version, "t3.exe");
      const newExe = path.join(
        root,
        "runtime",
        "versions",
        `1.3.0-${channel}.20261014.2`,
        "t3.exe",
      );
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin);
      yield* fs.makeDirectory(path.join(root, "runtime"));
      const content = `@echo off\r\n"${oldExe}" %*`;
      const stableShim = path.join(bin, "s2code.cmd");
      const shim = path.join(bin, `s2code-${channel}.cmd`);
      yield* fs.writeFileString(stableShim, content);
      yield* fs.writeFileString(shim, content);
      const repointed = yield* repointLauncher({
        currentVersion: version,
        launchedAs: oldExe,
        baseDir: root,
        targetEntryPath: newExe,
      }).pipe(Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: bin }));
      assert.equal(Option.getOrUndefined(repointed), shim);
      assert.include(yield* fs.readFileString(shim), newExe);
      assert.equal(yield* fs.readFileString(stableShim), content);
      const foreign = `@echo off\r\n"${path.join(root, "other-home", "t3.exe")}" %*`;
      yield* fs.writeFileString(shim, foreign);
      // Even when s2code.cmd is recorded in runtime/launchers, channel isolation keeps it untouched
      // while the channel's own shim exists in the same directory.
      yield* fs.writeFileString(path.join(root, "runtime", "launchers"), `${stableShim}\r\n`);
      const ignored = yield* repointLauncher({
        currentVersion: version,
        launchedAs: oldExe,
        baseDir: root,
        targetEntryPath: newExe,
      }).pipe(Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: bin }));
      assert.equal(ignored._tag, "None");
      assert.equal(yield* fs.readFileString(shim), foreign);
      assert.equal(yield* fs.readFileString(stableShim), content);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
  it.effect("repoints a symlink that lives in a runtime versions tree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const oldExe = path.join(root, "runtime/versions/1.0.0/t3");
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const script = path.join(root, "bin/t3-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(root, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
      assert.equal(
        formatUpdatedLauncherCommand(Option.getOrThrow(repointed), "/fork home"),
        `'${launcher}' serve --base-dir '/fork home'`,
      );
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { via: "the physical T3 home", symlinked: false },
    { via: "a symlink to the T3 home", symlinked: true },
    { via: "an alias to the launcher", symlinked: false, throughAlias: true },
  ])("updates the version a legacy symlink runs using $via", ({ symlinked, throughAlias }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }));
      const home = path.join(root, "home");
      const alias = path.join(root, "home-link");
      const baseDir = symlinked ? alias : home;
      const oldExe = path.join(home, "runtime/versions/1.0.0/t3");
      const newExe = path.join(baseDir, "runtime/versions/2.0.0/t3");
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(home);
      if (symlinked) yield* fs.symlink(home, alias);
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.symlink(oldExe, launcher);
      const command = throughAlias ? path.join(root, "t3") : launcher;
      if (throughAlias) yield* fs.symlink("bin/t3", command);
      const script = path.join(root, "bin/t3-script");
      yield* fs.writeFileString(script, posixLauncherScript(oldExe), { mode: 0o755 });
      yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${script}\n`);

      const repointed = yield* repointLauncher({
        launchedAs: command,
        baseDir,
        targetEntryPath: newExe,
      });

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      if (throughAlias) assert.equal(yield* fs.readLink(command), "bin/t3");
      for (const file of [launcher, script]) {
        assert.equal(yield* fs.readFileString(file), posixLauncherScript(newExe));
      }
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
      assert.equal(
        formatUpdatedLauncherCommand(Option.getOrThrow(repointed), "/fork home"),
        `'${launcher}' serve --base-dir '/fork home'`,
      );
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "s2code.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "t3.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "t3.exe");
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", "s2code.cmd");
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", "s2code.cmd");
      const wrapped = `@echo off\r\nset T3_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("leaves a sibling beside another launcher that runs a different version", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t3.exe");
      const shim = (version: string) => `@echo off\r\n"${exe(version)}" %*`;
      const dirA = path.join(root, "a bin");
      const dirB = path.join(root, "b bin");
      const primary = path.join(dirA, "s2code.cmd");
      const secondary = path.join(dirB, "s2code.cmd");
      const olderSibling = path.join(dirB, "s2c.cmd");
      yield* fs.makeDirectory(path.join(baseDir, "runtime"), { recursive: true });
      for (const [file, version] of [
        [primary, "1.0.0"],
        [secondary, "1.0.0"],
        [olderSibling, "0.9.0"],
      ] as const) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, shim(version));
      }

      yield* repointLauncher({
        launchedAs: exe("1.0.0"),
        baseDir,
        targetEntryPath: exe("2.0.0"),
      }).pipe(Effect.provideService(HostProcess.Environment, { PATH: `${dirA};${dirB}` }));

      for (const file of [primary, secondary]) {
        assert.equal(yield* fs.readFileString(file), shim("2.0.0"));
      }
      assert.equal(yield* fs.readFileString(olderSibling), shim("0.9.0"));
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "t3.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "t3.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "t3.exe");
        const targetEntryPath = path.join(linkedHome, "runtime", "versions", "2.0.0", "t3.exe");
        const shim = path.join(root, "bin", "t3.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "t3");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/s2code");
        const alias = path.join(root, "alias/s2code");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/s2code");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/s2code");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  // regression: #478 manual `s2code update` must also repoint the 3-line <baseDir>/bin/shuv2code wrapper with empty runtime/launchers
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints the 3-line legacy <baseDir>/bin/shuv2code wrapper via executable or ~/.local/bin symlink while preserving S2CODE_HOME and adopting aliases",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "s2code-issue478-update-" }),
        );
        const baseDir = path.join(root, ".shuv2code-v2-nightly");
        const oldVersion = "0.1.7-nightly.20261107.112";
        const midVersion = "0.1.11-nightly.20261122.145";
        const newVersion = "0.1.11-nightly.20261123.146";
        const entry = (version: string) => path.join(baseDir, "runtime/versions", version, "t3");
        for (const version of [oldVersion, midVersion, newVersion]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), "", { mode: 0o755 });
        }
        const exportLine =
          'export S2CODE_HOME="${S2CODE_HOME:-${SHUV2CODE_HOME:-$HOME/.shuv2code-v2-nightly}}"';
        const legacyWrapper = [
          "#!/bin/sh",
          exportLine,
          `exec "$HOME/.shuv2code-v2-nightly/runtime/versions/${oldVersion}/t3" "$@"`,
          "",
        ].join("\n");
        const baseLauncher = path.join(baseDir, "bin/shuv2code");
        const localBin = path.join(root, ".local/bin");
        const legacyAlias = path.join(localBin, "shuv2code");
        const canonicalAlias = path.join(localBin, "s2code");
        yield* fs.makeDirectory(path.dirname(baseLauncher), { recursive: true });
        yield* fs.writeFileString(baseLauncher, legacyWrapper, { mode: 0o755 });
        yield* fs.makeDirectory(localBin, { recursive: true });
        yield* fs.symlink(baseLauncher, legacyAlias);
        yield* fs.symlink(baseLauncher, canonicalAlias);

        // Started via the script, argv0 is the version executable, and runtime/launchers is empty.
        const viaExec = yield* repointLauncher({
          launchedAs: entry(oldVersion),
          currentVersion: oldVersion,
          baseDir,
          targetEntryPath: entry(midVersion),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: root, PATH: "" }),
          Effect.provideService(HostProcess.HomeDirectory, root),
        );
        assert.equal(Option.getOrUndefined(viaExec), baseLauncher);
        assert.equal(
          yield* fs.readFileString(baseLauncher),
          posixLauncherScript(entry(midVersion), exportLine),
        );
        assert.equal(yield* fs.readLink(canonicalAlias), baseLauncher);
        assert.equal(yield* fs.readLink(legacyAlias), baseLauncher);
        const recordedAfterExec = yield* readPinnedRuntimeLaunchers(baseDir);
        assert.include(recordedAfterExec, baseLauncher);
        assert.include(recordedAfterExec, canonicalAlias);
        assert.include(recordedAfterExec, legacyAlias);

        // Started with launchedAs set to the ~/.local/bin/s2code symlink pointing at <baseDir>/bin/shuv2code.
        const viaSymlink = yield* repointLauncher({
          launchedAs: canonicalAlias,
          currentVersion: midVersion,
          baseDir,
          targetEntryPath: entry(newVersion),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: root, PATH: "" }),
          Effect.provideService(HostProcess.HomeDirectory, root),
        );
        assert.equal(Option.getOrUndefined(viaSymlink), baseLauncher);
        assert.equal(
          yield* fs.readFileString(baseLauncher),
          posixLauncherScript(entry(newVersion), exportLine),
        );
        assert.equal(yield* fs.readLink(canonicalAlias), baseLauncher);
        assert.equal(yield* fs.readLink(legacyAlias), baseLauncher);
        const recorded = yield* readPinnedRuntimeLaunchers(baseDir);
        assert.include(recorded, baseLauncher);
        assert.include(recorded, canonicalAlias);
        assert.include(recorded, legacyAlias);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect(
    "leaves a custom Windows .cmd wrapper mentioning the running executable untouched",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "s2code-custom-cmd-" });
        const version = "1.2.3-nightly.20261014.1";
        const oldExe = path.join(root, "runtime", "versions", version, "t3.exe");
        const newExe = path.join(root, "runtime", "versions", "1.2.3-nightly.20261015.2", "t3.exe");
        for (const file of [oldExe, newExe]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const customWrapper = [
          "@echo off",
          `rem wrapper for "${oldExe}"`,
          "set MY_CUSTOM_FLAG=1",
          `"${oldExe}" %*`,
        ].join("\r\n");
        const shim = path.join(bin, "s2code-nightly.cmd");
        yield* fs.writeFileString(shim, customWrapper);

        assert.isUndefined(yield* readLauncherTarget(shim, version));
        const repointed = yield* repointLauncher({
          currentVersion: version,
          launchedAs: oldExe,
          baseDir: root,
          targetEntryPath: newExe,
        }).pipe(Effect.provideService(HostProcess.Environment, { T3CODE_INSTALL_BIN_DIR: bin }));

        assert.equal(repointed._tag, "None");
        assert.equal(yield* fs.readFileString(shim), customWrapper);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect(
    "discovers and repoints legacy <baseDir>/bin/shuv2code.cmd on nightly with empty runtime/launchers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "s2code-win-legacy-nightly-" });
        const version = "0.1.11-nightly.20261121.143";
        const nextVersion = "0.1.11-nightly.20261122.145";
        const oldExe = path.join(root, "runtime", "versions", version, "t3.exe");
        const newExe = path.join(root, "runtime", "versions", nextVersion, "t3.exe");
        for (const file of [oldExe, newExe]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        const legacyBinShim = path.join(root, "bin", "shuv2code.cmd");
        yield* fs.makeDirectory(path.dirname(legacyBinShim), { recursive: true });
        yield* fs.writeFileString(legacyBinShim, `@echo off\r\n"${oldExe}" %*`);

        const repointed = yield* repointLauncher({
          currentVersion: version,
          launchedAs: oldExe,
          baseDir: root,
          targetEntryPath: newExe,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));

        assert.equal(Option.getOrUndefined(repointed), legacyBinShim);
        assert.equal(yield* fs.readFileString(legacyBinShim), `@echo off\r\n"${newExe}" %*`);
        assert.include(yield* readPinnedRuntimeLaunchers(root), legacyBinShim);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not treat a foreign alias with `..` after a symlink as a local legacy forwarder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "s2code-foreign-forwarder-" });
        const version = "1.0.0-nightly.1";
        const oldExe = path.join(root, "runtime/versions", version, "t3");
        const newExe = path.join(root, "runtime/versions", "1.0.0-nightly.2", "t3");
        const foreignDir = path.join(root, "foreign");
        const foreignSub = path.join(foreignDir, "sub");
        const foreignLegacy = path.join(foreignDir, "shuv2code-nightly");
        const foreignExe = path.join(foreignDir, "runtime/versions/1.0.0/t3");
        yield* fs.makeDirectory(foreignSub, { recursive: true });
        for (const file of [oldExe, newExe, foreignExe]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "", { mode: 0o755 });
        }
        yield* fs.symlink(foreignExe, foreignLegacy);

        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const legacy = path.join(bin, "shuv2code-nightly");
        const canonical = path.join(bin, "s2code-nightly");
        const foreignLink = path.join(bin, "foreign-link");
        yield* fs.symlink(oldExe, legacy);
        yield* fs.symlink(foreignSub, foreignLink);
        // Lexically collapses to `<bin>/shuv2code-nightly`, but physically resolves to `<foreign>/shuv2code-nightly`.
        const trickyTarget = `${foreignLink}/../shuv2code-nightly`;
        yield* fs.symlink(trickyTarget, canonical);

        const read = yield* readLauncherTarget(canonical, version, root);
        assert.isFalse(read?.forwarder);

        const repointed = yield* repointLauncher({
          launchedAs: legacy,
          currentVersion: version,
          baseDir: root,
          targetEntryPath: newExe,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: bin }));

        assert.equal(Option.getOrUndefined(repointed), legacy);
        assert.equal(yield* fs.readLink(canonical), trickyTarget);
        assert.notInclude(yield* readPinnedRuntimeLaunchers(root), canonical);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/t3\n" },
    { name: "Windows launcher records", recorded: "C:\\t3.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/t" },
    // Another process's append is cut short after t3 update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/t3\n", cut: "/opt/t" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "t3"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the T3 home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "t3");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/t3"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/t3"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches t3.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/t3"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/t3");
      const copy = path.join(root, "copy/t3");
      const foreign = path.join(root, "foreign/t3");
      const elsewhere = path.join(root, "elsewhere/t3");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/t3");
      const otherLauncher = path.join(root, "other/bin/t3");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const launcher = path.join(root, "bin/t3");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/t3"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "t3"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

// Without terminals, update skips its restart prompt whatever runs the test.
const withoutTerminals = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: false });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

it.layer(NodeServices.layer)("t3 update with a background service", (it) => {
  it.effect("names the version a service with a pending restart still runs", () =>
    Effect.gen(function* () {
      yield* withoutTerminals;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "s2code update " });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      const version = packageJson.version;
      const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
      yield* fs.writeFileString(path.join(runtime.versionDir, ".install-product"), "s2code\n");
      const unitPath = path.join(baseDir, "t3code.service");
      const logPath = path.join(baseDir, "boot-service.log");
      // An earlier `t3 update` pointed the service at this version without restarting it.
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: true,
          current: false,
          installedVersion: version,
          installedBaseDir: baseDir,
          problems: ["restart-pending"],
          unitPath,
          logPath,
        }),
        install: () => Effect.succeed({ program: [runtime.entryPath], baseDir, unitPath, logPath }),
      });
      vi.spyOn(BootService, "layer").mockReturnValue(service);
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          input.args?.includes("__service-preflight") === true
            ? unrelatedLsof.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: JSON.stringify({
                    status: "ready",
                    version,
                    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                  }),
                })),
              )
            : unrelatedLsof.run(input),
      });

      const output = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: version,
        allowDowngrade: false,
        assumeYes: false,
      }).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.match(
        output,
        new RegExp(
          `Background service still running the version before ${version}\\. Run \`[^\`]+ service restart --base-dir '${baseDir}'\` when you are ready to switch it to ${version}\\.`,
        ),
      );
      // The home holds a space, so the printed command is quoted to paste into a shell.
      assert.include(output, `  Run '${runtime.entryPath}'`);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});

it.layer(NodeServices.layer)("t3 update with a service whose home it cannot read", (it) => {
  it.effect("says the service's home could not be determined, not that it serves another", () =>
    Effect.gen(function* () {
      yield* withoutTerminals;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const targetVersion = "99.0.0";
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      yield* fs.writeFileString(path.join(runtime.versionDir, ".install-product"), "s2code\n");
      const unitPath = path.join(baseDir, "t3code.service");
      // A unit that names no home S2Code can read, such as a quoted Environment= line.
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: true,
          current: false,
          problems: [],
          unitPath,
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) =>
          input.args?.includes("__service-preflight") === true
            ? unrelatedLsof.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: JSON.stringify({
                    status: "ready",
                    version: targetVersion,
                    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                  }),
                })),
              )
            : unrelatedLsof.run(input),
      });

      const output = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.andThen(TestConsole.logLines),
        Effect.map((lines) => lines.join("\n")),
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(output, "another S2Code home");
      assert.include(
        output,
        `A background service definition was found, but its S2Code home could not be determined, so it was left unchanged. Check ${unitPath}.`,
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});

it.layer(NodeServices.layer)("t3 update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason = "This database has migrations that s2code@0.1.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.1.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.1.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "s2code@0.1.8 could not confirm it supports this database (its check exited with code 1), so s2code did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-" });
      const databasePath = path.join(baseDir, "userdata", "statev2.sqlite");
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "s2code\n");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      yield* fs.writeFileString(path.join(runtime.versionDir, ".install-product"), "s2code\n");
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });
      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`t3 v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: targetVersion,
        currentVersion: "0.1.10",
        allowDowngrade: true,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(error?.message, failure);
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(preflightArgs, [
        [
          "__service-preflight",
          "--database-path",
          databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
      ]);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("suggests rerunning with --github-token when an unauthenticated release 404s", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-404-" });
      const service = Layer.mock(BootService.BootService, {
        status: Effect.succeed<BootService.BootServiceStatus>({
          supported: true,
          installed: false,
          current: false,
          unitPath: path.join(baseDir, "t3code.service"),
          logPath: path.join(baseDir, "boot-service.log"),
        }),
      });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 })),
                ),
              ),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.equal(
        error.message,
        "No release archive was found for s2code@99.0.0. If it's behind auth, run `s2code update 99.0.0 --yes --github-token $(gh auth token)`.",
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );

  it.effect("does not blame GH_TOKEN when a custom release base URL answers 401", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-mirror-401-" });
      const service = emptyBootServiceLayer({ baseDir, logsDir: baseDir });

      const error = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath: path.join(baseDir, "userdata", "statev2.sqlite"),
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        channel: undefined,
        requestedVersion: "99.0.0",
        allowDowngrade: false,
        assumeYes: true,
      }).pipe(
        Effect.flip,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, unrelatedLsof),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                assert.isUndefined(request.headers.authorization);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(
                    request,
                    new Response("Unauthorized", { status: 401 }),
                  ),
                );
              }),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      assert.notInclude(error.message, "GitHub rejected");
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "",
        GH_TOKEN: "gh-secret",
        T3CODE_RELEASE_BASE_URL: "https://mirror.example.com/t3code",
      }),
    ),
  );
});
