import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import serverPackageJson from "../../../server/package.json" with { type: "json" };
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { resolveDesktopSshCliRunner } from "./DesktopSshEnvironment.ts";

const packagedEnvironment = DesktopEnvironment.DesktopEnvironment.pipe(
  Effect.provide(
    DesktopEnvironment.layer({
      dirname: "/Applications/T3 Code.app/Contents/Resources/app.asar/dist-electron",
      homeDirectory: "/Users/alice",
      platform: "darwin",
      processArch: "arm64",
      appVersion: "0.0.22",
      appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
      isPackaged: true,
      resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest({})),
      ),
    ),
  ),
);

describe("resolveDesktopSshCliRunner", () => {
  it.effect("keeps the development build's version with the remote entry point", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;

      assert.deepStrictEqual(
        yield* resolveDesktopSshCliRunner(
          {
            ...environment,
            isDevelopment: true,
            appVersion: "0.0.22-nightly.1",
            devRemoteT3ServerEntryPath: Option.some("/test/dev/server.mjs"),
          },
          {},
          Effect.never,
        ),
        {
          nodeScriptPath: "/test/dev/server.mjs",
          version: "0.0.22-nightly.1",
          nodeEngineRange: serverPackageJson.engines.node,
        },
      );
    }),
  );

  it.effect.each([
    { [CLI_RELEASE_BASE_URL_ENV]: " https://mirror.example.com/s2code " },
    { SHUV2CODE_RELEASE_BASE_URL: "https://mirror.example.com/s2code" },
    {
      [CLI_RELEASE_BASE_URL_ENV]: "https://mirror.example.com/s2code",
      SHUV2CODE_RELEASE_BASE_URL: "https://legacy.example.com/s2code",
    },
  ])("downloads the remote runner from the release mirror (%j)", (env) =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;
      assert.deepStrictEqual(yield* resolveDesktopSshCliRunner(environment, env, Effect.never), {
        archiveVersion: "0.0.22",
        releaseBaseUrl: "https://mirror.example.com/s2code",
      });
    }),
  );

  it.effect("uses the default release archive after 30 seconds of stalled discovery", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;
      const runner = yield* resolveDesktopSshCliRunner(environment, {}, Effect.never).pipe(
        Effect.forkChild({ startImmediately: true }),
      );

      yield* TestClock.adjust("29 seconds");
      assert.isUndefined(runner.pollUnsafe());
      yield* TestClock.adjust("1 second");
      assert.isDefined(runner.pollUnsafe());
      assert.deepStrictEqual(yield* Fiber.join(runner), { archiveVersion: "0.0.22" });
    }),
  );

  it.effect("preserves SSH caller interruption while waiting for discovery", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;
      const waiting = yield* Deferred.make<void>();
      const awaitDiscovery = Deferred.succeed(waiting, undefined).pipe(
        Effect.andThen(Effect.never),
      );
      const runner = yield* resolveDesktopSshCliRunner(environment, {}, awaitDiscovery).pipe(
        Effect.forkChild,
      );

      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(runner);
      const exit = yield* Fiber.await(runner);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    }),
  );
});
