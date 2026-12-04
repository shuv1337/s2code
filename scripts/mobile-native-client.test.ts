import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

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
