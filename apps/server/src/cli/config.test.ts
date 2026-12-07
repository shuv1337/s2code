// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import * as TestConsole from "effect/testing/TestConsole";

import {
  DesktopBackendBootstrap,
  type DesktopBackendBootstrap as DesktopBackendBootstrapValue,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import {
  DEFAULT_HOME_DIRECTORY,
  PRODUCT_HOME_MARKER,
  PRODUCT_ID,
} from "@t3tools/shared/productIdentity";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import packageJson from "../../package.json" with { type: "json" };
import { ServiceLauncherHostProcess } from "../cloud/serviceLauncherClient.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
} from "../cloud/serviceProtocol.ts";
import * as ServerConfig from "../config.ts";
import { deriveServerPaths } from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { readServerSettingsFromDisk } from "../serverSettings.ts";
import { resolveLocalOrigin } from "../startupAccess.ts";
import { resolveServerConfig } from "./config.ts";
import { serveCommand } from "./server.ts";
import * as Redacted from "effect/Redacted";

const deriveExplicitServerPaths = (baseDir: string, devUrl: URL | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(baseDir, { recursive: true });
    yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "shuv2code\n");
    return yield* deriveServerPaths(baseDir, devUrl, { baseDirIsExplicit: true });
  });

const encodeDesktopBootstrap = Schema.encodeEffect(Schema.fromJsonString(DesktopBackendBootstrap));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const makeDesktopBootstrap = (
  overrides: Partial<DesktopBackendBootstrapValue> = {},
): DesktopBackendBootstrapValue => ({
  mode: "desktop",
  noBrowser: true,
  port: 4888,
  t3Home: "/tmp/t3-bootstrap-home",
  host: "127.0.0.1",
  desktopBootstrapToken: "desktop-bootstrap-token",
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
  ...overrides,
});

const liveProcess = Effect.acquireRelease(
  Effect.promise(async () => {
    const child = NodeChildProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    await NodeEvents.EventEmitter.once(child, "spawn");
    return child;
  }),
  (child) =>
    Effect.promise(async () => {
      const exited = NodeEvents.EventEmitter.once(child, "exit");
      child.kill();
      await exited;
    }),
);

it.layer(NodeServices.layer)("cli config resolution", (it) => {
  const defaultObservabilityConfig = {
    traceMinLevel: "Info",
    traceTimingEnabled: true,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    devAllowedOrigins: [],
  } as const;

  const openBootstrapFd = Effect.fn(function* (payload: DesktopBackendBootstrapValue) {
    const fs = yield* FileSystem.FileSystem;
    const filePath = yield* fs.makeTempFileScoped({ prefix: "t3-bootstrap-", suffix: ".ndjson" });
    const encoded = yield* encodeDesktopBootstrap(payload);
    yield* fs.writeFileString(filePath, `${encoded}\n`);
    return yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.openSync(filePath, "r")),
      // Windows cannot reopen the fd through /proc or /dev/fd, so the reader closes it.
      (fd) =>
        Effect.sync(() => {
          try {
            NodeFS.closeSync(fd);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
          }
        }),
    );
  });

  it.effect("keeps stale records and supervised startup out of the manual launch preflight", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-" });
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      for (const [name, pid, mode, rejectRunningServer] of [
        ["stale", 2_147_483_647, "web", true],
        ["own-pid", process.pid, "web", true],
        ["desktop", child.pid, "desktop", true],
        ["serve", child.pid, "web", false],
      ] as const) {
        const baseDir = path.join(root, name);
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "shuv2code\n");
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(root, `${name}-project`);
        const configResult = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some(mode),
            port: Option.some(8788),
            cwd: Option.some(cwd),
          },
          Option.none(),
          { rejectRunningServer },
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.result,
        );
        assert(Result.isSuccess(configResult));
        expect(configResult.success.cwd).toBe(cwd);
        expect(yield* fs.exists(cwd)).toBe(true);
      }
    }),
  );

  const acquireOwnership = (baseDir: string) =>
    acquireServerOwnership(NodePath.join(baseDir, "userdata", "server-runtime.json")).pipe(
      Effect.provide(Layer.merge(ProcessRunner.layer, NodeCrypto.layer)),
      Effect.provideService(HostProcess.HomeDirectory, baseDir),
      Effect.provideService(HostProcess.Environment, {}),
    );

  const resolveManualWebLaunch = (baseDir: string, cwd: string) =>
    resolveServerConfig({ ...minimalWebFlags(baseDir), cwd: Option.some(cwd) }, Option.none(), {
      rejectRunningServer: true,
    }).pipe(
      Effect.provide(
        Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      ),
      Effect.mapError(String),
      Effect.result,
    );

  it.effect("refuses a manual web launch while a lock-aware server owns the T3 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-live-" });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), `${PRODUCT_ID}\n`);
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      const owner = yield* acquireOwnership(baseDir);
      yield* owner.publish({
        version: 1,
        pid: child.pid,
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: "2026-10-01T00:00:00.000Z",
      });
      const cwd = path.join(baseDir, "project");
      const result = yield* resolveManualWebLaunch(baseDir, cwd);
      assert(Result.isFailure(result));
      expect(result.failure).toContain("An S2Code server is already running");
      expect(result.failure).toContain(`pid ${child.pid}`);
      expect(yield* fs.exists(cwd)).toBe(false);
    }),
  );

  it.effect("refuses a manual web launch when a pre-lock record belongs to a live process", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-legacy-" });
      yield* fs.writeFileString(path.join(baseDir, ".product-identity"), `${PRODUCT_ID}\n`);
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        yield* encodeUnknownJson({
          version: 1,
          pid: child.pid,
          port: 3773,
          origin: "http://127.0.0.1:3773",
          startedAt: "2026-10-01T00:00:00.000Z",
        }),
      );
      const cwd = path.join(baseDir, "project");
      const result = yield* resolveManualWebLaunch(baseDir, cwd);
      assert(Result.isFailure(result));
      expect(result.failure).toContain(`pid ${child.pid}`);
      expect(yield* fs.exists(cwd)).toBe(false);
    }),
  );

  it.effect(
    "allows a manual web launch when a lock-aware record's PID was reused by an unrelated process",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-reused-" });
        const child = yield* liveProcess;
        assert(child.pid !== undefined);
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(path.join(baseDir, ".product-identity"), "shuv2code\n");
        // The killed server's lock file stays behind, released.
        yield* Effect.scoped(acquireOwnership(baseDir));
        yield* fs.writeFileString(
          path.join(baseDir, "userdata", "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid: child.pid,
            ownerId: "4ec9f94a-0000-4000-8000-000000000000",
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const cwd = path.join(baseDir, "project");
        const result = yield* resolveManualWebLaunch(baseDir, cwd);
        expect(result).toEqual(Result.succeed(expect.objectContaining({ cwd })));
      }),
  );

  it.effect("names the pair command for the refused server's home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const child = yield* liveProcess;
      assert(child.pid !== undefined);
      for (const source of ["flag", "T3CODE_HOME", "default"] as const) {
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-preflight-pair-" });
        const baseDir = source === "default" ? path.join(home, DEFAULT_HOME_DIRECTORY) : home;
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        // This fork claims a nonempty home only after its product marker is there.
        yield* fs.writeFileString(path.join(baseDir, PRODUCT_HOME_MARKER), `${PRODUCT_ID}\n`);
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          yield* encodeUnknownJson({
            version: 1,
            pid: child.pid,
            port: 3773,
            origin: "http://127.0.0.1:3773",
            startedAt: "2026-10-01T00:00:00.000Z",
          }),
        );
        const error = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            baseDir: source === "flag" ? Option.some(baseDir) : Option.none(),
            cwd: Option.some(path.join(home, "project")),
          },
          Option.none(),
          { rejectRunningServer: true },
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: source === "T3CODE_HOME" ? { T3CODE_HOME: baseDir } : {},
                }),
              ),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.flip,
        );
        // A temp dir with spaces or backslashes is single-quoted for the shell.
        const homePattern = baseDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        expect(String(error)).toMatch(
          new RegExp(`pair --base-dir (${homePattern}|'${homePattern}')`),
        );
      }
    }),
  );

  it.effect("enables a trimmed reusable auth token only for web dev mode", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-dev-auth-" })),
      );
      const flags = {
        mode: Option.some("web" as const),
        port: Option.some(8788),
        host: Option.none<string>(),
        baseDir: Option.some(baseDir),
        cwd: Option.none<string>(),
        devUrl: Option.some(new URL("http://127.0.0.1:5173")),
        noBrowser: Option.none<boolean>(),
        bootstrapFd: Option.none<number>(),
        autoBootstrapProjectFromCwd: Option.none<boolean>(),
        logWebSocketEvents: Option.none<boolean>(),
        tailscaleServeEnabled: Option.none<boolean>(),
        tailscaleServePort: Option.none<number>(),
        lan: Option.none<boolean>(),
      };
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromEnv({
          env: {
            T3CODE_DEV_AUTH_TOKEN: "  reusable-dev-auth-token-that-is-long-enough  ",
          },
        }),
      );
      const web = yield* resolveServerConfig(flags, Option.none()).pipe(
        Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)),
      );
      const desktop = yield* resolveServerConfig(
        { ...flags, mode: Option.some("desktop" as const) },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));

      expect(web.devAuthToken).toBeDefined();
      if (web.devAuthToken === undefined) {
        return yield* Effect.die("Expected reusable dev auth token.");
      }
      expect(Redacted.value(web.devAuthToken)).toBe("reusable-dev-auth-token-that-is-long-enough");
      expect(desktop.devAuthToken).toBeUndefined();
    }),
  );

  it.effect("does not expose an invalid reusable auth token", () =>
    Effect.gen(function* () {
      const secret = "short-secret";
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-dev-auth-invalid-" })),
      );
      const flags = {
        mode: Option.some("web" as const),
        port: Option.some(8788),
        host: Option.none<string>(),
        baseDir: Option.some(baseDir),
        cwd: Option.none<string>(),
        devUrl: Option.some(new URL("http://127.0.0.1:5173")),
        noBrowser: Option.none<boolean>(),
        bootstrapFd: Option.none<number>(),
        autoBootstrapProjectFromCwd: Option.none<boolean>(),
        logWebSocketEvents: Option.none<boolean>(),
        tailscaleServeEnabled: Option.none<boolean>(),
        tailscaleServePort: Option.none<number>(),
        lan: Option.none<boolean>(),
      };
      const layerConfig = ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_DEV_AUTH_TOKEN: secret } }),
      );
      const error = yield* resolveServerConfig(flags, Option.none()).pipe(
        Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)),
        Effect.flip,
      );
      const desktop = yield* resolveServerConfig(
        { ...flags, mode: Option.some("desktop" as const) },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));
      const staticWeb = yield* resolveServerConfig(
        { ...flags, devUrl: Option.none() },
        Option.none(),
      ).pipe(Effect.provide(Layer.mergeAll(layerConfig, NetService.layer)));

      expect(String(error)).not.toContain(secret);
      const serialized = yield* encodeUnknownJson(error);
      expect(serialized).not.toContain(secret);
      expect(desktop.devAuthToken).toBeUndefined();
      expect(staticWeb.devAuthToken).toBeUndefined();
    }),
  );

  it.effect("applies flag then env precedence over bootstrap envelope values", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-env-wins");
      const fd = yield* openBootstrapFd(
        makeDesktopBootstrap({
          port: 4888,
          host: "127.0.0.2",
          t3Home: "/tmp/t3-bootstrap-home",
          noBrowser: false,
          desktopBootstrapToken: "desktop-token",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        }),
      );
      const derivedPaths = yield* deriveExplicitServerPaths(
        baseDir,
        new URL("http://127.0.0.1:4173"),
      );

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.none(),
          port: Option.some(8788),
          host: Option.some("127.0.0.1"),
          baseDir: Option.none(),
          cwd: Option.none(),
          devUrl: Option.some(new URL("http://127.0.0.1:4173")),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.some("Debug"),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_MODE: "web",
                  T3CODE_BOOTSTRAP_FD: String(fd),
                  T3CODE_HOME: baseDir,
                  T3CODE_NO_BROWSER: "true",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                  T3CODE_LOG_WS_EVENTS: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Debug",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 8788,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: "127.0.0.1",
        staticDir: undefined,
        devUrl: new URL("http://127.0.0.1:4173"),
        noBrowser: true,
        startupPresentation: "browser",
        desktopBootstrapToken: "desktop-token",
        autoBootstrapProjectFromCwd: true,
        logWebSocketEvents: true,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  it.effect("forces noBrowser and disables auto-bootstrap for headless startup presentation", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-headless-base");
      const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);

      const resolved = yield* resolveServerConfig(
        {
          mode: Option.some("web"),
          port: Option.some(3773),
          host: Option.none(),
          baseDir: Option.some(baseDir),
          cwd: Option.none(),
          devUrl: Option.none(),
          noBrowser: Option.none(),
          bootstrapFd: Option.none(),
          autoBootstrapProjectFromCwd: Option.none(),
          logWebSocketEvents: Option.none(),
          tailscaleServeEnabled: Option.none(),
          tailscaleServePort: Option.none(),
          lan: Option.none(),
        },
        Option.none(),
        {
          startupPresentation: "headless",
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_NO_BROWSER: "false",
                  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "true",
                },
              }),
            ),
            NetService.layer,
          ),
        ),
      );

      expect(resolved).toEqual({
        logLevel: "Info",
        ...defaultObservabilityConfig,
        mode: "web",
        port: 3773,
        cwd: process.cwd(),
        baseDir,
        ...derivedPaths,
        host: undefined,
        staticDir: resolved.staticDir,
        devUrl: undefined,
        noBrowser: true,
        startupPresentation: "headless",
        desktopBootstrapToken: undefined,
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      });
    }),
  );

  const minimalWebFlags = (baseDir: string) => ({
    mode: Option.some("web" as const),
    port: Option.some(3773),
    host: Option.none<string>(),
    baseDir: Option.some(baseDir),
    cwd: Option.none<string>(),
    devUrl: Option.none<URL>(),
    noBrowser: Option.none<boolean>(),
    bootstrapFd: Option.none<number>(),
    autoBootstrapProjectFromCwd: Option.none<boolean>(),
    logWebSocketEvents: Option.none<boolean>(),
    tailscaleServeEnabled: Option.none<boolean>(),
    tailscaleServePort: Option.none<number>(),
    lan: Option.none<boolean>(),
  });

  it.effect("binds, selects a port for and announces 127.0.0.1 when the host is localhost", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-localhost-host-" })),
      );
      const selected: Array<string | undefined> = [];
      const config = yield* resolveServerConfig(
        { ...minimalWebFlags(baseDir), port: Option.none(), host: Option.some("localhost") },
        Option.none(),
        {
          selectAutomaticPort: (_preferred, host) =>
            Effect.sync(() => {
              selected.push(host);
              return 50_123;
            }),
        },
      ).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );

      expect(config.host).toBe("127.0.0.1");
      expect(selected).toEqual(["127.0.0.1"]);
      expect(resolveLocalOrigin(config.host, config.port)).toBe("http://127.0.0.1:50123");
    }),
  );

  it.effect("uses the automatic port selector only when no port is configured", () =>
    Effect.gen(function* () {
      const baseDir = yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "t3-cli-auto-port-" })),
      );
      const selected: Array<readonly [number, string | undefined]> = [];
      const selectAutomaticPort = (preferred: number, host: string | undefined) =>
        Effect.sync(() => {
          selected.push([preferred, host]);
          return 50_123;
        });
      const resolvePort = (flags: {
        readonly mode?: Option.Option<"web" | "desktop">;
        readonly port: Option.Option<number>;
        readonly host?: Option.Option<string>;
      }) =>
        resolveServerConfig({ ...minimalWebFlags(baseDir), ...flags }, Option.none(), {
          selectAutomaticPort,
        }).pipe(
          Effect.map((config) => config.port),
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
        );

      expect(yield* resolvePort({ port: Option.none() })).toBe(50_123);
      expect(yield* resolvePort({ port: Option.none(), host: Option.some("100.64.0.7") })).toBe(
        50_123,
      );
      expect(selected).toEqual([
        [3773, undefined],
        [3773, "100.64.0.7"],
      ]);
      expect(yield* resolvePort({ port: Option.some(8788) })).toBe(8788);
      expect(
        yield* resolvePort({ mode: Option.some("desktop" as const), port: Option.none() }),
      ).toBe(3773);
      expect(selected).toHaveLength(2);
    }),
  );

  it.effect(
    "resolves each signal's endpoint through T3CODE_OTLP_*_URL, an OTEL endpoint, the bootstrap envelope, and persisted Settings, in that order",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-cli-config-otel-precedence-",
        });
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
        yield* fs.writeFileString(
          derivedPaths.settingsPath,
          `${JSON.stringify({ observability: { otlpLogsUrl: "http://settings:4318/v1/logs" } })}\n`,
        );

        const fd = yield* openBootstrapFd(
          makeDesktopBootstrap({
            otlpMetricsUrl: "http://bootstrap:4318/v1/metrics",
            otlpLogsUrl: "",
          }),
        );

        const resolved = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            mode: Option.some("desktop"),
            port: Option.some(4888),
            bootstrapFd: Option.some(fd),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T3CODE_OTLP_TRACES_URL: "http://t3:4318/v1/traces",
                    T3CODE_OTLP_HEADERS: "x-key=secret",
                    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otel-traces:4318/custom",
                    OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "http://otel-metrics:4318/custom",
                    OTEL_EXPORTER_OTLP_HEADERS: "x-key=otel",
                  },
                }),
              ),
              NetService.layer,
            ),
          ),
        );

        expect(resolved.otlpTracesUrl).toBe("http://t3:4318/v1/traces");
        expect(resolved.otlpTracesExport.headers).toEqual({ "x-key": "secret" });
        expect(resolved.otlpMetricsUrl).toBe("http://otel-metrics:4318/custom");
        expect(resolved.otlpMetricsExport).toEqual({
          ...DEFAULT_SIGNAL_EXPORT,
          protocol: "http/protobuf",
          headers: { "x-key": "otel" },
        });
        expect(resolved.otlpLogsUrl).toBe("http://settings:4318/v1/logs");
        expect(resolved.otlpLogsExport.headers).toBeUndefined();
        expect(resolved).toMatchObject({
          otlpTracesVariable: "S2CODE_OTLP_TRACES_URL",
          otlpMetricsVariable: "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
        });
        expect(resolved.otlpLogsVariable).toBeUndefined();
      }),
  );

  it.effect("listens on private networks per T3CODE_LAN, else under the service launcher", () =>
    Effect.gen(function* () {
      const { join } = yield* Path.Path;
      const baseDir = join(NodeOS.tmpdir(), "t3-cli-config-service-host");
      const resolveHost = (input: {
        readonly connected: boolean;
        readonly env?: Record<string, string>;
      }) =>
        resolveServerConfig(minimalWebFlags(baseDir), Option.none()).pipe(
          Effect.map(({ host, privateNetworkOnly }) => ({ host, privateNetworkOnly })),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
              NetService.layer,
            ),
          ),
          Effect.provideService(HostProcess.Environment, {
            [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify({
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              childVersion: packageJson.version,
            }),
          }),
          Effect.provideService(ServiceLauncherHostProcess, {
            connected: input.connected,
            send: () => false,
            on: () => undefined,
            off: () => undefined,
          }),
        );

      // A service installed before T3CODE_LAN existed.
      expect(yield* resolveHost({ connected: true })).toEqual({
        host: "0.0.0.0",
        privateNetworkOnly: true,
      });
      // `service.env` reaches the server as its environment.
      expect(yield* resolveHost({ connected: true, env: { T3CODE_HOST: "127.0.0.1" } })).toEqual({
        host: "127.0.0.1",
        privateNetworkOnly: undefined,
      });
      expect(yield* resolveHost({ connected: true, env: { T3CODE_LAN: "false" } })).toEqual({
        host: undefined,
        privateNetworkOnly: undefined,
      });
      expect(yield* resolveHost({ connected: false, env: { T3CODE_LAN: "true" } })).toEqual({
        host: "0.0.0.0",
        privateNetworkOnly: true,
      });
      // Without the launcher's IPC channel the context was inherited, e.g. by
      // `t3 serve` started from an agent inside the service.
      expect(yield* resolveHost({ connected: false })).toEqual({
        host: undefined,
        privateNetworkOnly: undefined,
      });
    }),
  );

  it.effect(
    "seeds userdata/settings.json on a fresh --base-dir and loads the seeded settings on startup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-fresh-" });
        const homeDir = path.join(root, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const seedFile = path.join(homeDir, "seed-settings.json");
        const seedContents = `${JSON.stringify({
          defaultRuntimeMode: "auto",
          observability: { otlpLogsUrl: "http://seeded:4318/v1/logs" },
        })}\n`;
        yield* fs.writeFileString(seedFile, seedContents);

        const baseDir = path.join(root, "fresh-s2code-home");
        const config = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            seedSettings: Option.some("~/seed-settings.json"),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );

        expect(yield* fs.exists(path.join(baseDir, PRODUCT_HOME_MARKER))).toBe(true);
        expect(yield* fs.readFileString(config.settingsPath)).toBe(seedContents);
        if ((yield* HostProcess.Platform) !== "win32") {
          const stat = yield* fs.stat(config.settingsPath);
          expect(stat.mode & 0o777).toBe(0o600);
        }
        expect(config.otlpLogsUrl).toBe("http://seeded:4318/v1/logs");

        const loadedSettings = yield* readServerSettingsFromDisk.pipe(
          Effect.provide(Layer.merge(ServerConfig.layer(config), ManagedPolicy.layerTest())),
        );
        expect(loadedSettings.defaultRuntimeMode).toBe("auto");
        expect(loadedSettings.observability.otlpLogsUrl).toBe("http://seeded:4318/v1/logs");
      }),
  );

  it.effect(
    "refuses to overwrite an existing userdata/settings.json when --seed-settings is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-existing-" });
        const baseDir = path.join(root, "existing-home");
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
        const existingContents = `${JSON.stringify({ defaultRuntimeMode: "approval-required" })}\n`;
        yield* fs.writeFileString(derivedPaths.settingsPath, existingContents);

        const seedFile = path.join(root, "seed.json");
        yield* fs.writeFileString(seedFile, `${JSON.stringify({ defaultRuntimeMode: "auto" })}\n`);

        const error = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            seedSettings: Option.some(seedFile),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.flip,
        );

        expect(String(error)).toContain("Refusing to overwrite existing settings file");
        expect(yield* fs.readFileString(derivedPaths.settingsPath)).toBe(existingContents);
      }),
  );

  it.effect(
    "rejects missing, directory, invalid JSON, or non-object --seed-settings without touching userdata/settings.json",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-invalid-" });
        const invalidJson = path.join(root, "invalid.json");
        const arrayJson = path.join(root, "array.json");
        const dirPath = path.join(root, "dir");
        yield* fs.writeFileString(invalidJson, "{ not valid json");
        yield* fs.writeFileString(arrayJson, '["not", "an", "object"]');
        yield* fs.makeDirectory(dirPath, { recursive: true });

        for (const [name, seedPath, expected] of [
          ["empty", "", "--seed-settings requires a non-empty file path"],
          ["whitespace", "   ", "--seed-settings requires a non-empty file path"],
          ["missing", path.join(root, "does-not-exist.json"), "Could not read --seed-settings"],
          ["directory", dirPath, "must be a regular file"],
          ["invalid-json", invalidJson, "is not valid JSON"],
          ["json-array", arrayJson, "must contain a JSON object"],
        ] as const) {
          const baseDir = path.join(root, `home-${name}`);
          const error = yield* resolveServerConfig(
            {
              ...minimalWebFlags(baseDir),
              seedSettings: Option.some(seedPath),
            },
            Option.none(),
          ).pipe(
            Effect.provide(
              Layer.merge(
                NetService.layer,
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              ),
            ),
            Effect.flip,
          );

          expect(String(error)).toContain(expected);
          expect(yield* fs.exists(path.join(baseDir, "userdata", "settings.json"))).toBe(false);
        }
      }),
  );

  it.effect(
    "still rejects an unmarked non-empty foreign --base-dir before --seed-settings runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-foreign-" });
        const foreignDir = path.join(root, "foreign-home");
        yield* fs.makeDirectory(foreignDir, { recursive: true });
        yield* fs.writeFileString(path.join(foreignDir, "sentinel.txt"), "foreign");
        const seedFile = path.join(root, "seed.json");
        yield* fs.writeFileString(seedFile, `${JSON.stringify({ defaultRuntimeMode: "auto" })}\n`);

        const error = yield* resolveServerConfig(
          {
            ...minimalWebFlags(foreignDir),
            seedSettings: Option.some(seedFile),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.flip,
        );

        expect(String(error)).toContain("Cannot establish product ownership");
        expect(yield* fs.exists(path.join(foreignDir, PRODUCT_HOME_MARKER))).toBe(false);
        expect(yield* fs.exists(path.join(foreignDir, "userdata", "settings.json"))).toBe(false);
      }),
  );

  it.effect(
    "refuses to overwrite a dangling symlink at userdata/settings.json when --seed-settings is set",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-symlink-" });
        const baseDir = path.join(root, "symlink-home");
        const derivedPaths = yield* deriveExplicitServerPaths(baseDir, undefined);
        yield* fs.makeDirectory(path.dirname(derivedPaths.settingsPath), { recursive: true });
        const missingTarget = path.join(path.dirname(derivedPaths.settingsPath), "missing.json");
        yield* fs.symlink(missingTarget, derivedPaths.settingsPath);

        const seedFile = path.join(root, "seed.json");
        yield* fs.writeFileString(seedFile, `${JSON.stringify({ defaultRuntimeMode: "auto" })}\n`);

        const error = yield* resolveServerConfig(
          {
            ...minimalWebFlags(baseDir),
            seedSettings: Option.some(seedFile),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.flip,
        );

        expect(String(error)).toContain("Refusing to overwrite existing settings file");
        const linkInfo = yield* fs.lstat(derivedPaths.settingsPath);
        expect(linkInfo.type).toBe("SymbolicLink");
        expect(yield* fs.exists(missingTarget)).toBe(false);
      }),
  );

  it.effect(
    "seeds dev/settings.json with lenient UTF-8 BOM JSON when devUrl is set without an explicit baseDir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-seed-dev-" });
        const homeDir = path.join(root, "home");
        yield* fs.makeDirectory(homeDir, { recursive: true });
        const seedFile = path.join(root, "lenient-seed.json");
        const seedBody = '{\n  // seeded comment\n  "defaultRuntimeMode": "auto",\n}\n';
        yield* fs.writeFileString(seedFile, `\uFEFF${seedBody}`);

        const config = yield* resolveServerConfig(
          {
            ...minimalWebFlags(root),
            baseDir: Option.none(),
            devUrl: Option.some(new URL("http://127.0.0.1:5173")),
            seedSettings: Option.some(seedFile),
          },
          Option.none(),
        ).pipe(
          Effect.provide(
            Layer.merge(
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.provideService(HostProcess.HomeDirectory, homeDir),
        );

        expect(config.settingsPath).toBe(path.join(config.baseDir, "dev", "settings.json"));
        expect(yield* fs.exists(path.join(config.baseDir, "userdata", "settings.json"))).toBe(
          false,
        );
        expect(yield* fs.readFileString(config.settingsPath)).toBe(seedBody);

        const loadedSettings = yield* readServerSettingsFromDisk.pipe(
          Effect.provide(Layer.merge(ServerConfig.layer(config), ManagedPolicy.layerTest())),
        );
        expect(loadedSettings.defaultRuntimeMode).toBe("auto");
      }),
  );

  it.effect("exposes --seed-settings on serve --help", () =>
    Effect.gen(function* () {
      yield* Command.runWith(serveCommand, { version: "0.0.0" })(["--help"]);
      const help = (yield* TestConsole.logLines).join("\n");
      expect(help).toContain("--seed-settings");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(Layer.fresh(TestConsole.layer), NetService.layer, NodeCrypto.layer),
      ),
    ),
  );
});
