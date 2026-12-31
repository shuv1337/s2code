import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { NativeClientError, nativeBuildMode, resolveArtifact } from "./mobile-native-client.ts";
import { installedBinary } from "./mobile-native-client.ts";
import {
  MOBILE_DEV_IOS_TARGET,
  MOBILE_VARIANTS,
  mobileDevClientAppId,
  mobileDevClientUrl,
  resolveMobileIosBundleIdentifier,
} from "./lib/mobile-release-identity.ts";
import Plist from "plist";
import { verifyEasIosBundleId } from "./mobile-native-client.ts";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";
import * as ChildProcess from "effect/process/ChildProcess";

const fingerprint = "b".repeat(40);
// No PATH and no shared cache: a build or Blacksmith dispatch that slips through fails fast.
const isolatedHome = (environment: Record<string, string> = {}, marker = false) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
    if (marker) {
      yield* fs.makeDirectory(path.join(home, ".config/t3-task-cache"), { recursive: true });
      yield* fs.writeFileString(path.join(home, ".config/t3-task-cache/remote-only"), "");
    }
    const env = { HOME: home, PATH: "", T3_NATIVE_CLIENT_CACHE: "off", ...environment };
    return { fs, path, home, env };
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer))(
  "remote-only builds",
  (it) => {
    it.effect("the marker wins over T3_NATIVE_CLIENT_BUILD=local", () =>
      Effect.gen(function* () {
        const mode = (environment: Record<string, string>, marker: boolean) =>
          isolatedHome(environment, marker).pipe(
            Effect.flatMap(({ home, env }) =>
              nativeBuildMode(home).pipe(Effect.provideService(HostProcess.Environment, env)),
            ),
            Effect.map((result) => result.mode),
          );
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, true), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "remote" }, false), "remote");
        assert.strictEqual(yield* mode({ T3_NATIVE_CLIENT_BUILD: "local" }, false), "local");
        assert.strictEqual(yield* mode({}, false), "default");
      }),
    );

    it.effect("keeps local builds off if the marker cannot be checked", () =>
      Effect.gen(function* () {
        const { home, env, fs, path } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" });
        yield* fs.writeFileString(path.join(home, ".config"), "not a directory");
        const result = yield* nativeBuildMode(home).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(result.mode, "remote");
      }),
    );

    it.effect("fails with next steps instead of building after a miss", () =>
      Effect.gen(function* () {
        const { env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "local" }, true);
        const error = yield* resolveArtifact(home, "android", "arm64-v8a", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
          Effect.flip,
        );
        assert.instanceOf(error, NativeClientError);
        assert.include(error.message, "never builds one (~/.config/t3-task-cache/remote-only");
        assert.include(error.message, "bash infra/task-cache/install.sh");
        assert.include(error.message, "vp run mobile:install android --prepare --abi arm64-v8a");
      }),
    );

    it.effect("still uses a client that is already cached here", () =>
      Effect.gen(function* () {
        const { fs, path, env, home } = yield* isolatedHome({ T3_NATIVE_CLIENT_BUILD: "remote" });
        const directory = path.join(
          home,
          ".cache/t3code/native-clients/artifacts/android/development-x86_64",
          fingerprint,
        );
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "app-debug.apk"), "apk");
        const artifact = yield* resolveArtifact(home, "android", "x86_64", fingerprint).pipe(
          Effect.provideService(HostProcess.Environment, env),
        );
        assert.strictEqual(artifact.source, "local");
      }),
    );
  },
);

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
});

it.layer(Layer.merge(NodeCrypto.layer, NodeServices.layer))("installedBinary", (it) => {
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
  assert.strictEqual(MOBILE_DEV_IOS_TARGET, "S2CodeDev");
  assert.deepStrictEqual(
    Object.values(MOBILE_VARIANTS).map(({ displayName }) => displayName),
    ["s2code Dev", "s2code Nightly", "s2code"],
  );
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
