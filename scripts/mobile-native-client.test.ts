import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import Plist from "plist";
import { vi } from "vite-plus/test";

import {
  mobileDevClientAppId,
  mobileDevClientUrl,
  resolveMobileIosBundleIdentifier,
} from "./lib/mobile-release-identity.ts";
import {
  androidSdk,
  buildRunTitle,
  installedBinary,
  NativeClientError,
  prebuildAndroid,
  remoteBuildState,
  verifyEasIosBundleId,
} from "./mobile-native-client.ts";

const caches = [".gradle/history", "app/.cxx/object"];

it.layer(Layer.merge(NodeCrypto.layer, NodeServices.layer))("installedBinary", (it) => {
  it.effect("finds the fork's installed Android package even with an iOS bundle override", () =>
    Effect.gen(function* () {
      const binary = yield* installedBinary("android", "device", (program, args) => {
        assert.strictEqual(program, "adb");
        switch (args[4]) {
          case "list":
            return Effect.succeed(
              args.at(-1) === "dev.shuv.shuv2code.dev" ? "package:dev.shuv.shuv2code.dev" : "",
            );
          case "path":
            assert.strictEqual(args.at(-1), "dev.shuv.shuv2code.dev");
            return Effect.succeed("package:/data/app/base.apk");
          default:
            assert.strictEqual(args[3], "sha256sum");
            return Effect.succeed(`${"a".repeat(64)}  /data/app/base.apk`);
        }
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          T3CODE_IOS_BUNDLE_IDENTIFIER: "dev.example.app",
        }),
      );
      assert.match(binary ?? "", /^[a-f0-9]{64}$/);
    }),
  );

  it.effect("reports invalid iOS settings as a native client error", () =>
    Effect.gen(function* () {
      const error = yield* installedBinary("ios", "device", () =>
        Effect.die("Invalid identity must fail before querying the simulator"),
      ).pipe(
        Effect.provideService(HostProcess.Environment, { S2CODE_IOS_BUNDLE_IDENTIFIER: "invalid" }),
        Effect.flip,
      );
      assert.strictEqual(error._tag, "NativeClientError");
      assert.include(error.message, "IOS_BUNDLE_IDENTIFIER must be a reverse-DNS identifier");
    }),
  );
});

it("opens the fork's development client and matches its iOS simulator bundle", () => {
  const metro = "http://192.0.2.1:8081/?a=b&c=d";
  const url = new URL(mobileDevClientUrl(metro));
  assert.strictEqual(url.protocol, "s2code-dev:");
  assert.strictEqual(url.hostname, "expo-development-client");
  assert.strictEqual(url.searchParams.get("url"), metro);
  assert.strictEqual(mobileDevClientAppId("ios", {}), "dev.shuv.shuv2code.dev");

  const env = {
    T3CODE_IOS_BUNDLE_IDENTIFIER: " dev.example.fork ",
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "dev.example.personal",
  };
  assert.strictEqual(mobileDevClientAppId("ios", env), "dev.example.fork.dev");
  assert.strictEqual(resolveMobileIosBundleIdentifier("development", env), "dev.example.personal");
  assert.strictEqual(
    mobileDevClientAppId("ios", {
      ...env,
      S2CODE_IOS_BUNDLE_IDENTIFIER: " dev.example.current ",
      SHUV2CODE_IOS_BUNDLE_IDENTIFIER: "dev.example.legacy",
    }),
    "dev.example.current.dev",
  );
  assert.strictEqual(
    mobileDevClientAppId("ios", {
      ...env,
      S2CODE_IOS_BUNDLE_IDENTIFIER: " ",
      SHUV2CODE_IOS_BUNDLE_IDENTIFIER: "dev.example.legacy",
    }),
    "dev.example.legacy.dev",
  );
  assert.strictEqual(
    mobileDevClientAppId("ios", { ...env, S2CODE_IOS_BUNDLE_IDENTIFIER: "" }),
    "dev.shuv.shuv2code.dev",
  );
  const personal = {
    S2CODE_IOS_PERSONAL_TEAM: "1",
    S2CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: "dev.example.fork-personal",
  };
  assert.strictEqual(
    resolveMobileIosBundleIdentifier("development", personal),
    "dev.example.fork-personal",
  );
  assert.strictEqual(mobileDevClientAppId("ios", personal), "dev.shuv.shuv2code.dev");
});

it.layer(NodeServices.layer)("EAS iOS bundle", (it) => {
  it.effect("reads the archived bundle ID and rejects a mismatch before it can be cached", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const app = yield* fs.makeTempDirectoryScoped({ prefix: "eas-simulator-app-" });
      const infoPath = path.join(app, "Info.plist");
      const bundleId = "dev.shuv.shuv2code.dev";
      const binaryPlist = Buffer.from(
        "YnBsaXN0MDDRAQJfEBJDRkJ1bmRsZUlkZW50aWZpZXJfEBZkZXYuc2h1di5zaHV2MmNvZGUuZGV2CAsgAAAAAAAAAQEAAAAAAAAAAwAAAAAAAAAAAAAAAAAAADk=",
        "base64",
      );
      for (const infoPlist of [
        binaryPlist,
        Buffer.from(Plist.build({ CFBundleIdentifier: bundleId })),
      ]) {
        yield* fs.writeFile(infoPath, infoPlist);
        yield* verifyEasIosBundleId(app, bundleId);
        const error = yield* verifyEasIosBundleId(app, "dev.example.custom.dev").pipe(Effect.flip);
        assert.strictEqual(error._tag, "NativeClientError");
        assert.include(
          error.message,
          "built iOS bundle ID dev.shuv.shuv2code.dev; expected dev.example.custom.dev",
        );
        assert.include(error.message, "development-simulator");
        assert.include(error.message, "S2CODE_IOS_BUNDLE_IDENTIFIER");
      }
    }),
  );
});

it.layer(NodeServices.layer)("pair-client", (it) => {
  it.effect("opens the fork pairing route in the target platform's dev app", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const repo = yield* fs.makeTempDirectoryScoped({ prefix: "pair-client-" });
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("SHUV2CODE_IOS_BUNDLE_IDENTIFIER", "dev.example.parent")),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const parent = yield* HostProcess.Environment;
      assert.strictEqual(parent.SHUV2CODE_IOS_BUNDLE_IDENTIFIER, "dev.example.parent");
      const home = path.join(repo, "home");
      yield* fs.makeDirectory(home);
      const childEnv = {
        PATH: parent.PATH ?? "/usr/bin:/bin",
        SystemRoot: parent.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
      };
      const pairClient = yield* path.fromFileUrl(
        new URL("../.agents/skills/test-t3-mobile/scripts/pair-client.sh", import.meta.url),
      );
      const pairingUrl = "http://127.0.0.1:1337/pair?token=fixture&label=Device";
      const device = path.join(repo, "fake-agent-device");
      const deviceArgs = path.join(repo, "device-args");
      const simlockConfig = path.join(repo, "lease config.json");
      const iosConfig = path.join(repo, "ios-config.json");
      const lease = { daemonBaseUrl: "http://127.0.0.1:1338", stateDir: repo };
      yield* fs.writeFileString(simlockConfig, JSON.stringify(lease));
      yield* fs.writeFileString(iosConfig, JSON.stringify({ ...lease, platform: "ios" }));
      const simlockArgs = ["--config", simlockConfig, "--session", "lease-1"];
      yield* fs.makeDirectory(path.join(repo, "scripts/lib"), { recursive: true });
      yield* fs.makeDirectory(path.join(repo, "apps/server/src"), { recursive: true });
      for (const lib of ["mobile-release-identity.ts", "public-config.ts"]) {
        const source = yield* path.fromFileUrl(new URL(`./lib/${lib}`, import.meta.url));
        yield* fs.copyFile(source, path.join(repo, "scripts/lib", lib));
      }
      yield* fs.writeFileString(
        path.join(repo, "apps/server/src/bin.ts"),
        `process.stdout.write(${JSON.stringify(`Pair URL: ${pairingUrl}\n`)});`,
      );
      yield* fs.writeFileString(
        path.join(repo, ".env.local"),
        "SHUV2CODE_IOS_BUNDLE_IDENTIFIER=dev.example.repo\n",
      );
      yield* fs.writeFileString(
        device,
        '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > device-args\n',
        { mode: 0o755 },
      );
      assert.strictEqual(
        yield* spawner.exitCode(
          ChildProcess.make("git", ["init", "-q"], { cwd: repo, env: childEnv }),
        ),
        0,
      );

      for (const [args, shellEnv, expected] of [
        [["--platform", "ios"], {}, "dev.example.repo.dev"],
        [
          ["--platform", "ios"],
          { S2CODE_IOS_BUNDLE_IDENTIFIER: "dev.example.shell" },
          "dev.example.shell.dev",
        ],
        [
          ["--platform=android"],
          { S2CODE_IOS_BUNDLE_IDENTIFIER: "dev.example.shell" },
          "dev.shuv.shuv2code.dev",
        ],
        [simlockArgs, { SHUV2CODE_IOS_BUNDLE_IDENTIFIER: "" }, "dev.shuv.shuv2code.dev"],
        [[`--config=${iosConfig}`, "--session", "lease-1"], {}, "dev.example.repo.dev"],
        [simlockArgs, {}, undefined],
        [["--platform=invalid", "--config", iosConfig, "--session", "lease-1"], {}, undefined],
      ] as const) {
        yield* fs.remove(deviceArgs, { force: true });
        const exit = yield* spawner.exitCode(
          ChildProcess.make(
            "bash",
            [pairClient, "1337", path.join(repo, "home"), "http://127.0.0.1:1337", device, ...args],
            {
              cwd: repo,
              env: { ...childEnv, ...shellEnv },
            },
          ),
        );
        if (expected === undefined) {
          assert.strictEqual(exit, 2);
          assert.isFalse(yield* fs.exists(deviceArgs));
          continue;
        }
        assert.strictEqual(exit, 0);
        const [command, bundleId, link, ...targetArgs] = (yield* fs.readFileString(deviceArgs))
          .trimEnd()
          .split("\n");
        assert.strictEqual(command, "open");
        assert.strictEqual(bundleId, expected);
        assert.deepEqual(targetArgs, [...args]);
        const url = new URL(link ?? "");
        assert.strictEqual(
          `${url.protocol}//${url.host}${url.pathname}`,
          "s2code-dev://connections/new",
        );
        assert.strictEqual(url.searchParams.get("pairingUrl"), pairingUrl);
        assert.strictEqual(url.searchParams.get("autoConnect"), "1");
      }
    }),
  );
});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mobile = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-native-client-" });
  const android = path.join(mobile, "android");
  for (const cache of caches) {
    yield* fs.makeDirectory(path.dirname(path.join(android, cache)), { recursive: true });
    yield* fs.writeFileString(path.join(android, cache), cache);
  }
  const cleanPrebuild = Effect.gen(function* () {
    yield* fs.remove(android, { recursive: true });
    yield* fs.makeDirectory(path.join(android, "app"), { recursive: true });
    yield* fs.writeFileString(path.join(android, "app/build.gradle"), "regenerated");
  });
  const assertCachesRestored = Effect.gen(function* () {
    for (const cache of caches) {
      assert.strictEqual(yield* fs.readFileString(path.join(android, cache)), cache);
    }
    assert.deepStrictEqual(yield* fs.readDirectory(mobile), ["android"]);
  });
  return { fs, path, mobile, android, cleanPrebuild, assertCachesRestored };
});

it.layer(NodeServices.layer)("prebuildAndroid", (it) => {
  it.effect("keeps Gradle and native caches through a clean prebuild", () =>
    Effect.gen(function* () {
      const { fs, path, mobile, android, cleanPrebuild, assertCachesRestored } = yield* fixture;

      yield* prebuildAndroid(mobile, cleanPrebuild);

      assert.strictEqual(
        yield* fs.readFileString(path.join(android, "app/build.gradle")),
        "regenerated",
      );
      yield* assertCachesRestored;
    }),
  );

  it.effect("restores the caches and returns the error when prebuild fails", () =>
    Effect.gen(function* () {
      const { mobile, cleanPrebuild, assertCachesRestored } = yield* fixture;
      const failure = new NativeClientError({ message: "prebuild failed" });

      const error = yield* prebuildAndroid(
        mobile,
        cleanPrebuild.pipe(Effect.andThen(Effect.fail(failure))),
      ).pipe(Effect.flip);

      assert.strictEqual(error, failure);
      yield* assertCachesRestored;
    }),
  );
});

it.layer(NodeServices.layer)("androidSdk", (it) => {
  it.effect("skips a configured SDK path that holds no SDK", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "android-sdk-home-" });
      const sdk = path.join(home, "sdk");
      yield* fs.makeDirectory(path.join(sdk, "platform-tools"), { recursive: true });

      const resolved = yield* androidSdk.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          ANDROID_HOME: path.join(home, "stale"),
          ANDROID_SDK_ROOT: sdk,
        }),
      );

      assert.strictEqual(resolved, sdk);
    }),
  );
});

it("finds a Blacksmith build by its run title and reads its state", () => {
  const fingerprint = "a".repeat(40);
  const title = buildRunTitle("android", "x86_64", fingerprint);
  assert.strictEqual(title, `Dev client android x86_64 ${fingerprint}`);
  assert.strictEqual(buildRunTitle("ios", null, fingerprint), `Dev client ios ${fingerprint}`);
  const run = (
    createdAt: string,
    status: string,
    conclusion: string | null,
    displayTitle = title,
  ) => ({
    displayTitle,
    status,
    conclusion,
    createdAt,
  });
  const since = Date.parse("2026-11-09T12:00:00Z");
  assert.strictEqual(remoteBuildState([], title, since), "none");
  // Another client's run, and a run from before this wait, say nothing about this build.
  assert.strictEqual(
    remoteBuildState(
      [
        run(
          "2026-11-09T12:05:00Z",
          "in_progress",
          null,
          buildRunTitle("android", "arm64-v8a", fingerprint),
        ),
        run("2026-11-09T11:00:00Z", "completed", "failure"),
      ],
      title,
      since,
    ),
    "none",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "queued", null)], title, since),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "success")], title, since),
    "succeeded",
  );
  // The newest run decides: a retry that is running outranks the failure before it.
  assert.strictEqual(
    remoteBuildState(
      [
        run("2026-11-09T12:01:00Z", "completed", "failure"),
        run("2026-11-09T12:09:00Z", "in_progress", null),
      ],
      title,
      since,
    ),
    "running",
  );
  assert.strictEqual(
    remoteBuildState([run("2026-11-09T12:01:00Z", "completed", "cancelled")], title, since),
    "failed",
  );
});
