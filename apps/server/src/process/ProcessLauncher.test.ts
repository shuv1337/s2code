import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import * as ProcessLauncher from "./ProcessLauncher.ts";

it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "starts its proxy with a short socket directory even when TMPDIR is too long",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ directory: "/tmp", prefix: "s2-launcher-" });
      const longTemp = path.join(root, "é".repeat(55));
      yield* fs.makeDirectory(longTemp);
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.stubEnv("TMPDIR", longTemp)),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const env = yield* HostProcess.Environment;

      const runtimeDir = yield* ProcessLauncher.selectProcessLauncherSocketDir().pipe(
        Effect.provideService(HostProcess.Environment, { ...env, XDG_RUNTIME_DIR: root }),
      );
      expect(runtimeDir).toBe(root);

      const tempDir = yield* ProcessLauncher.selectProcessLauncherSocketDir().pipe(
        Effect.provideService(HostProcess.Environment, {
          ...env,
          TMPDIR: root,
          XDG_RUNTIME_DIR: longTemp,
        }),
      );
      expect(tempDir).toBe(root);

      const notADirectory = path.join(root, "file");
      yield* fs.writeFileString(notADirectory, "");
      const fallbackDir = yield* ProcessLauncher.selectProcessLauncherSocketDir().pipe(
        Effect.provideService(HostProcess.Environment, { ...env, XDG_RUNTIME_DIR: notADirectory }),
      );
      expect(fallbackDir).toBe("/tmp");

      yield* Effect.gen(function* () {
        const socketDir = yield* ProcessLauncher.selectProcessLauncherSocketDir();
        expect(socketDir).toBe("/tmp");
        expect(Buffer.byteLength(path.join(socketDir!, "effect-proxy-XXXXXX/socket"))).toBeLessThan(
          108,
        );
        yield* (yield* ProcessLauncher.ProcessLauncher).currentPid.pipe(
          Effect.tap((pid) => Effect.sync(() => expect(pid).toBeGreaterThan(0))),
        );
      }).pipe(
        Effect.provide(ProcessLauncher.layerServer),
        Effect.provideService(HostProcess.Environment, { ...env, XDG_RUNTIME_DIR: longTemp }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
