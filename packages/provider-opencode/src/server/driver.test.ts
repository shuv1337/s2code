// oxlint-disable effecttsgo/node-builtin-import -- lays out fake opencode binaries with chmod and symlinks synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { OpenCodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderMaintenance from "@t3tools/provider-core/server/maintenanceResolver";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCode2Client from "./v2/OpenCode2ClientService.ts";
import {
  enrichOpenCodeSnapshotWithVersionAdvisory,
  OpenCodeDriver,
  openCodeUpdateFor,
} from "./driver.ts";
import {
  OPENCODE_2_RESPONSES,
  OPENCODE_2_WORKSPACE_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const serverStarts: Array<string> = [];
const reachedServer = (operation: string) =>
  Effect.sync(() => serverStarts.push(operation)).pipe(
    Effect.andThen(
      Effect.fail(
        new OpenCodeRuntime.OpenCodeRuntimeError({
          operation,
          detail: "reached a 1.x server path",
        }),
      ),
    ),
  );
const openCode2Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const noHttp = HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP"));

const layer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode2Runtime),
  // Warm the lazy client module once so TestClock tests don't advance past timeouts during TS transform.
  Layer.effectDiscard(
    OpenCode2Client.makeLazy.pipe(
      Effect.flatMap((client) =>
        client.connect({ baseUrl: "http://127.0.0.1:4096", password: "" }),
      ),
      Effect.provideService(HttpClient.HttpClient, noHttp),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const create = (config: Partial<OpenCodeSettings>, http: HttpClient.HttpClient, enabled = true) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make("opencode-test"),
    displayName: undefined,
    environment: [{ name: "OPENCODE_AUTH_CONTENT", sensitive: false, value: "{}" }],
    enabled,
    usageAccess: Effect.succeed(true),
    config: { ...OpenCodeDriver.defaultConfig(), ...config },
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

const openCode2Project = "/work/project-with-config";
const openCode2Model = (providerID: string, id: string, name: string) => ({
  id,
  modelID: id,
  providerID,
  name,
  package: "@opencode/ai/providers/openai-compatible",
  settings: {},
  compatibility: {},
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1789516800000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 1000000, output: 65536 },
});
// Serves one machine catalog everywhere plus extra models for the project directory.
const makeOpenCode2ProjectInstance = (
  projectCatalog: "listed" | "models-unavailable" | "providers-unavailable",
) =>
  Effect.gen(function* () {
    const machineModels = [openCode2Model("opencode", "big-pickle", "Big Pickle")];
    const projectModels = [
      ...machineModels,
      openCode2Model("uni", "medium-gpt", "Medium GPT"),
      openCode2Model("uni", "large-gpt", "Large GPT"),
    ];
    const replay = replayOpenCodeServer(
      { ...OPENCODE_2_RESPONSES, ...OPENCODE_2_WORKSPACE_RESPONSES },
      "secret",
    );
    const server = HttpClient.make((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/api/model" && pathname !== "/api/provider") {
        return replay.execute(request);
      }
      const directory = Option.getOrUndefined(
        UrlParams.getFirst(request.urlParams, "location[directory]"),
      );
      const isProject = directory === openCode2Project;
      const data = pathname === "/api/provider" ? [] : isProject ? projectModels : machineModels;
      const unavailable =
        isProject &&
        ((pathname === "/api/model" && projectCatalog === "models-unavailable") ||
          (pathname === "/api/provider" && projectCatalog === "providers-unavailable"));
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          // An external server without a requested location answers for its own default.
          new Response(
            JSON.stringify({ location: { directory: directory ?? "/srv/remote" }, data }),
            {
              status: unavailable ? 503 : 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      );
    });
    const instance = yield* create(
      { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
      server,
    );
    const ready = yield* instance.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.status === "ready"),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(ready);
    // Catalog reads repeat until two agree, so let them settle on the test clock.
    return (cwd: string) =>
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(instance.snapshotForCwd!(cwd));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(read);
      });
  });

it("never assumes a prompt cache lifetime or an idle compaction mode by default", () => {
  assert.deepInclude(OpenCodeDriver.defaultConfig(), {
    anthropicPromptCacheTtl: "auto",
    idleCompaction: "default",
  });
});

it.layer(layer)("OpenCodeDriver runtime selection", (it) => {
  it.effect.each(["cold", "cached", "forbidden", "reconnect"] as const)(
    "reports external subscription failures (%s)",
    (mode) =>
      Effect.gen(function* () {
        const cached = mode !== "cold";
        const forbidden = mode === "forbidden" || mode === "reconnect";
        const queryMarker = "private-event-query";
        const origin = "https://open.example.test:4096";
        const logged = yield* Deferred.make<string>();
        const logger = Logger.make(({ message, cause }) => {
          if (String(message).startsWith("Could not reconnect to the OpenCode event stream")) {
            Deferred.doneUnsafe(logged, Effect.succeed(JSON.stringify(Cause.squash(cause))));
          }
        });
        let events = new TransformStream();
        let online = cached;
        const requests: string[] = [];
        const http = HttpClient.make((request, url) => {
          const route = /\/api\/\w+$/u.exec(url.search)?.[0] ?? url.pathname;
          requests.push(route);
          if (!online && url.href.includes(queryMarker)) {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json(queryMarker, { status: 403 })),
            );
          }
          if (!online) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new TypeError("fetch failed", {
                    cause: new AggregateError([
                      new Error("IPv6 failed"),
                      Object.assign(new Error("IPv4 refused"), { code: "ECONNREFUSED" }),
                    ]),
                  }),
                }),
              }),
            );
          }
          const response =
            route === "/api/event"
              ? new Response((events = new TransformStream()).readable, {
                  headers: { "content-type": "text/event-stream" },
                })
              : route === "/api/info"
                ? Response.json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body))
                : Response.json({ location: { directory: "/work" }, data: [] });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        });
        const serverUrl = forbidden ? `${origin}/?token=${queryMarker}` : origin;
        const instance = yield* create({ serverUrl }, http).pipe(
          Effect.provide(TestProviderHost.layer({ runBackgroundWork: false })),
        );
        const open = (id: string) =>
          instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make(id),
            providerSessionId: ProviderSessionId.make(id),
            modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          });
        const checkDiagnostic = (diagnostic: string) => {
          assert.include(diagnostic, `${origin} failed (HTTP 403)`);
          assert.notInclude(diagnostic, queryMarker);
        };
        if (mode === "reconnect") {
          yield* open("opencode-first-session").pipe(Effect.provide(Logger.layer([logger])));
          online = false;
          yield* Effect.promise(() => events.writable.close());
          yield* TestClock.adjust("10 seconds");
          return checkDiagnostic(yield* Deferred.await(logged));
        }
        if (cached) {
          yield* Effect.scoped(open("opencode-first-session"));
          online = false;
        }
        requests.length = 0;
        const error = yield* Effect.scoped(open("opencode-unreachable-session")).pipe(Effect.flip);
        assert.instanceOf(error, ProviderAdapterOpenSessionError);
        if (forbidden) return checkDiagnostic(JSON.stringify(error.cause));
        assert.equal(
          knownProviderFailureMessage(error),
          "Could not reach the OpenCode server at https://open.example.test:4096 (ECONNREFUSED). Check that the server is running and reachable.",
        );
        assert.deepEqual(requests, [cached ? "/api/event" : "/api/info"]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("never starts a 1.x server for an OpenCode 2 instance", () =>
    Effect.gen(function* () {
      const instance = yield* create({}, noHttp);
      // Let the startup status check finish so lazy text-generation loading only records its own start.
      yield* Effect.yieldNow;
      yield* instance.snapshot.refresh;
      serverStarts.length = 0;
      yield* Effect.flip(
        instance.textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "hello",
          modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
        }),
      );
      assert.deepStrictEqual(serverStarts, ["start"]);
    }),
  );

  it.effect.each([
    { version: "2.3.0", enabled: false, config: '{"compaction":{"auto":true}}' },
    { version: "2.3.1", enabled: true, config: '{"compaction":{"background":false}}' },
    { version: "2.5.1", enabled: false, config: '{"compaction":{env:CONFIG}}' },
    {
      version: "2.3.1",
      enabled: false,
      config: '{ /* local */ "compaction": {"buffer": 8000,}, "model": "opencode/big-pickle", }',
      expected: { compaction: { buffer: 8000, background: false }, model: "opencode/big-pickle" },
    },
  ])(
    "starts OpenCode $version with background compaction enabled=$enabled",
    ({ version, enabled, config, expected }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string | undefined>();
        yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-compaction"),
          displayName: undefined,
          environment: [{ name: "OPENCODE_CONFIG_CONTENT", value: config, sensitive: false }],
          enabled: true,
          usageAccess: Effect.succeed(false),
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(
            TestProviderHost.layer({
              settings: { ...DEFAULT_SERVER_SETTINGS, backgroundCompactionEnabled: enabled },
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, noHttp),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () =>
              Effect.succeed({ stdout: `opencode v${version}\n`, stderr: "", code: 0 }),
            startOpenCodeServerProcess: ({ environment }) =>
              Deferred.succeed(started, environment?.OPENCODE_CONFIG_CONTENT).pipe(
                Effect.andThen(reachedServer("start")),
              ),
          }),
        );
        const content = yield* Deferred.await(started);
        if (expected) assert.deepStrictEqual(JSON.parse(content ?? "null"), expected);
        else assert.strictEqual(content, config);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["1.18.32", "opencode v2.2.4", "opencode v2.2.5"])(
    "advertises native goal support only for supported OpenCode versions: %s",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-goal-capability-" });
        const binaryPath = NodePath.join(
          root,
          "lib",
          "node_modules",
          "@opencode",
          "cli",
          "bin",
          "opencode",
        );
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "");
        const instance = yield* create({ binaryPath }, noHttp).pipe(
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () => Effect.succeed({ stdout: version, stderr: "", code: 0 }),
          }),
        );
        yield* instance.snapshot.resolveMaintenance({ fresh: true });
        const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
        assert.equal(
          capabilities.turns.supportsNativeGoals === true,
          version.endsWith("2.2.5") || version.endsWith("2.2.6"),
        );
      }),
  );

  it.effect("caches a cold OpenCode 2 directory's skills only after its scan ends", () =>
    Effect.gen(function* () {
      // OpenCode 2.2.7: touching a location lists it as loaded with built-in commands and skills
      // at once, while provider.list waits for the scan that adds the project's skills.
      const scanEnded = yield* Deferred.make<void>();
      const builtinSkills = JSON.stringify({
        location: { directory: "/work" },
        data: (
          JSON.parse(OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body).data as Array<{
            id: string;
          }>
        ).filter((skill) => skill.id !== "plum"),
      });
      // A real skill file under a top-level /builtin directory keeps its path.
      const allSkills = OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body.replace(
        "/work/.opencode/",
        "/builtin/work/.opencode/",
      );
      const http = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        const json = (body: string) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(JSON.parse(body))));
        const afterScan = (body: string) =>
          Deferred.await(scanEnded).pipe(Effect.andThen(json(body)));
        switch (path) {
          case "/api/info":
            return json(
              JSON.stringify({
                ...JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body),
                version: "2.2.7",
              }),
            );
          case "/api/event":
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream(), {
                  headers: { "content-type": "text/event-stream" },
                }),
              ),
            );
          case "/api/debug/location":
            return json('[{"directory":"/work"}]');
          case "/api/provider":
          case "/api/model":
            return afterScan('{"location":{"directory":"/work"},"data":[]}');
          case "/api/model/default":
            return afterScan('{"location":{"directory":"/work"}}');
          case "/api/command":
            return json(OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body);
          case "/api/skill":
            return Deferred.isDone(scanEnded).pipe(
              Effect.flatMap((done) => json(done ? allSkills : builtinSkills)),
            );
          default:
            return Effect.die(`Unexpected request: ${path}`);
        }
      });
      const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, http);

      const snapshot = yield* instance.snapshotForCwd!("/work").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(scanEnded, undefined);
      yield* TestClock.adjust("30 seconds");
      const { skills } = yield* Fiber.join(snapshot);
      assert.include(
        skills.map((skill) => skill.name),
        "plum",
      );
      assert.deepEqual(
        skills.map((skill) => skill.path),
        ["skill://opencode", "/builtin/work/.opencode/skills/plum/SKILL.md", "skill://report"],
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["probe", "error", "empty"] as const)(
    "recovers discovery without a manual refresh after %s",
    (initialCatalog) =>
      Effect.gen(function* () {
        const releaseCatalog = yield* Deferred.make<void>();
        const discoveryLogs: Array<Record<string, unknown>> = [];
        const logger = Logger.make(({ message, fiber }) => {
          if (Array.isArray(message) && message.includes("OpenCode discovery failed")) {
            discoveryLogs.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
          }
        });
        let catalogAvailable = false;
        let modelReads = 0;
        const replies = {
          ...OPENCODE_2_RESPONSES,
          "/api/provider": {
            status: 200,
            contentType: "application/json",
            body: '{"location":{"directory":"/work"},"data":[]}',
          },
          "/api/model": {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              location: { directory: "/work" },
              data: [
                {
                  id: "big-pickle",
                  modelID: "big-pickle",
                  providerID: "opencode",
                  name: "Big Pickle",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: {},
                  compatibility: {},
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  variants: [],
                  time: { released: 1789516800000 },
                  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                  status: "active",
                  enabled: true,
                  limit: { context: 1000000, output: 65536 },
                },
              ],
            }),
          },
        };
        const replay = replayOpenCodeServer(replies, "secret");
        const server = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (initialCatalog === "probe" && !catalogAvailable) {
              yield* Deferred.await(releaseCatalog);
              return HttpClientResponse.fromWeb(
                request,
                new Response('{"_tag":"InternalServerError","message":"server starting"}', {
                  status: 503,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (new URL(request.url).pathname === "/api/model") {
              modelReads += 1;
              yield* Deferred.await(releaseCatalog);
              if (!catalogAvailable) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    initialCatalog === "error"
                      ? '{"_tag":"InternalServerError","message":"catalog unavailable"}'
                      : '{"location":{"directory":"/work"},"data":[]}',
                    {
                      status: initialCatalog === "error" ? 500 : 200,
                      headers: { "content-type": "application/json" },
                    },
                  ),
                );
              }
            }
            return yield* replay.execute(request);
          }),
        );
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          server,
        ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.installed &&
              snapshot.status === (initialCatalog === "empty" ? "warning" : "error"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseCatalog, undefined);
        yield* TestClock.adjust("5 seconds");
        const [failed] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(failed?.auth.status, "unknown");
        assert.deepStrictEqual(failed?.models, []);
        if (initialCatalog === "probe") assert.strictEqual(failed?.version, null);
        assert.strictEqual(discoveryLogs.length, 1);
        assert.strictEqual(discoveryLogs[0]?.providerInstanceId, "opencode-test");
        assert.strictEqual(discoveryLogs[0]?.serverMode, "external");
        assert.strictEqual(
          discoveryLogs[0]?.phase,
          initialCatalog === "probe" ? "version" : "models",
        );

        catalogAvailable = true;
        const recovered = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* instance.snapshot.getSnapshot).status, "ready");
        const [ready] = Array.from(yield* Fiber.join(recovered));
        assert.strictEqual(ready?.auth.status, "authenticated");
        assert.deepStrictEqual(
          ready?.models.map((model) => model.slug),
          ["opencode/big-pickle"],
        );

        const readsAfterRecovery = modelReads;
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual(modelReads, readsAfterRecovery);
        assert.strictEqual(discoveryLogs.length, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
    Effect.gen(function* () {
      const snapshotFor = yield* makeOpenCode2ProjectInstance("listed");

      const projectSnapshot = yield* snapshotFor(openCode2Project);
      assert.deepStrictEqual(projectSnapshot.models.map((entry) => entry.slug).toSorted(), [
        "opencode/big-pickle",
        "uni/large-gpt",
        "uni/medium-gpt",
      ]);
      const otherSnapshot = yield* snapshotFor("/work/other-project");
      assert.deepStrictEqual(
        otherSnapshot.models.map((entry) => entry.slug),
        ["opencode/big-pickle"],
      );
      assert.strictEqual(otherSnapshot.workspaceModels, undefined);
      assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([{ name: "reads no Go key before usage access is allowed", usageAccess: false }])(
    "$name when the local server has no Console workspace",
    ({ usageAccess }) =>
      Effect.gen(function* () {
        let goUsageReads = 0;
        const usageStarted = yield* Deferred.make<void>();
        const server = HttpClient.make((request) => {
          if (request.url === "https://opencode.ai/zen/go/v1/usage") {
            goUsageReads += 1;
            assert.strictEqual(request.headers.authorization, "Bearer test-go-key");
            const window = { percent: 10, resetsAt: "2026-11-01T00:00:00.000Z" };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ usage: { rolling: window, weekly: window, monthly: window } }),
              ),
            );
          }
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            const response = HttpClientResponse.fromWeb(
              request,
              Response.json({ location: { directory: "/work" }, data: null }),
            );
            return Deferred.succeed(usageStarted, undefined).pipe(Effect.as(response));
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const runtime = {
          ...openCode2Runtime,
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.0.18";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-go-key-only"),
          usageAccess: Effect.succeed(usageAccess),
          displayName: undefined,
          environment: [
            {
              name: "OPENCODE_AUTH_CONTENT",
              sensitive: true,
              value: JSON.stringify({ "opencode-go": { type: "api", key: "test-go-key" } }),
            },
            { name: "OPENCODE_API_KEY", sensitive: true, value: "" },
          ],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(usageStarted);
        yield* TestClock.adjust("5 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        if (!usageAccess) {
          assert.strictEqual(snapshot?.usageLimits?.needsUsageAccess, true);
          assert.strictEqual(goUsageReads, 0);
          return;
        }
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
        assert.strictEqual(goUsageReads, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reads OpenCode 2 workspace usage limits when cold version probe plus server startup exceed 10 seconds",
    () =>
      Effect.gen(function* () {
        let serverStartsCount = 0;
        const meter = { percent: 12, limited: false, resetsAt: Date.parse("2026-12-07T00:00:00Z") };
        const server = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  location: { directory: "/work" },
                  data: {
                    workspace: {
                      id: "ws_cold",
                      name: "Workspace",
                      usageURL: "https://opencode.ai/console",
                    },
                    go: { rolling: meter, weekly: meter, monthly: meter },
                    budgets: [],
                  },
                }),
              ),
            );
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const slowColdRuntime = {
          ...openCode2Runtime,
          runOpenCodeCommand: () =>
            Effect.sleep("8 seconds").pipe(
              Effect.as({ stdout: "opencode v2.4.5\n", stderr: "", code: 0 }),
            ),
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              serverStartsCount += 1;
              yield* Effect.sleep("4 seconds");
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.4.5";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-cold-start-usage"),
          usageAccess: Effect.succeed(true),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, slowColdRuntime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("8 seconds");
        yield* TestClock.adjust("4 seconds");
        yield* TestClock.adjust("6 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(serverStartsCount, 1);
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

// npm links into opencode-ai for 1.x and @opencode/cli for 2.x.
const npmGlobalInstall = (
  prefix: string,
  packagePath: ReadonlyArray<string>,
  bin: string,
  command = "opencode",
) => {
  const target = NodePath.join(prefix, "lib", "node_modules", ...packagePath, "bin", bin);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, "#!/bin/sh\n");
  NodeFS.chmodSync(target, 0o755);
  const link = NodePath.join(prefix, "bin", command);
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  NodeFS.writeFileSync(NodePath.join(prefix, "bin", "npm"), "#!/bin/sh\n", { mode: 0o755 });
  return link;
};
const resolveUpdate = (generation: "v1" | "v2", binaryPath: string) =>
  ProviderMaintenance.resolveProviderMaintenanceCapabilitiesEffect(openCodeUpdateFor(generation), {
    binaryPath,
    env: { PATH: NodePath.dirname(binaryPath) },
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("resolving an update must not spawn")),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "updates npm-global OpenCode by generation and runs upgrade only for its own installer's path",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-update-" }),
      );
      const v2Prefix = NodePath.join(root, "v2");
      const v1Prefix = NodePath.join(root, "v1");
      const v2 = yield* resolveUpdate(
        "v2",
        npmGlobalInstall(v2Prefix, ["@opencode", "cli"], "opencode.exe"),
      );
      assert.deepStrictEqual(v2.update?.args, [
        "install",
        "-g",
        "--prefix",
        v2Prefix,
        "--allow-scripts=@opencode/cli",
        "@opencode/cli@latest",
      ]);
      const v1 = yield* resolveUpdate(
        "v1",
        npmGlobalInstall(v1Prefix, ["opencode-ai"], "opencode"),
      );
      assert.strictEqual(v1.update?.args.at(-1), "opencode-ai@latest");
      NodeFS.writeFileSync(
        NodePath.join(v2Prefix, "lib/node_modules/@opencode/cli/package.json"),
        '{"name":"shuvcode"}',
      );
      const fork = yield* resolveUpdate("v2", NodePath.join(v2Prefix, "bin", "opencode"));
      assert.isNull(fork.update);
      assert.isNull(
        (yield* resolveUpdate("v2", NodePath.join(v1Prefix, "bin", "opencode"))).update,
      );
      assert.isNull(
        (yield* resolveUpdate("v1", NodePath.join(v2Prefix, "bin", "opencode"))).update,
      );
      const executable = (...segments: ReadonlyArray<string>) => {
        const path = NodePath.join(root, ...segments);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, "#!/bin/sh\n");
        NodeFS.chmodSync(path, 0o755);
        return path;
      };
      const launcher = executable("launcher", "opencode");
      const native = executable(".opencode", "bin", "opencode");
      for (const generation of ["v1", "v2"] as const) {
        assert.isNull((yield* resolveUpdate(generation, launcher)).update);
        const update = (yield* resolveUpdate(generation, native)).update;
        assert.deepStrictEqual(update?.args, ["upgrade", "--method", "curl"]);
        assert.strictEqual(update?.env?.HOME, root);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("recognizes owned and unowned Windows shuvcode shims without targeting OpenCode", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-windows-shuvcode-update-")),
    );
    const ownedShim = NodePath.join(root, "shuvcode.cmd");
    const stockCommand = [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\node_modules\\shuvcode-node\\launcher.exe"   %*',
      "",
    ].join("\r\n");
    NodeFS.writeFileSync(ownedShim, stockCommand);
    const manifest = NodePath.join(root, "node_modules", "shuvcode-node", "package.json");
    NodeFS.mkdirSync(NodePath.dirname(manifest), { recursive: true });
    NodeFS.writeFileSync(manifest, '{"name":"shuvcode-node","bin":{"shuvcode":"launcher.exe"}}');
    NodeFS.writeFileSync(NodePath.join(NodePath.dirname(manifest), "launcher.exe"), "");

    const resolver = openCodeUpdateFor("v2");
    const owned = yield* resolver.resolve({
      binaryPath: "shuvcode.cmd",
      resolvedCommandPath: ownedShim,
      realCommandPath: ownedShim,
      env: {},
      platform: "win32",
    });
    assert.strictEqual(owned.packageName, "shuvcode-node");
    assert.deepStrictEqual(owned.update?.args, ["upgrade"]);
    assert.strictEqual(owned.update?.executable, ownedShim);

    const context = {
      binaryPath: "shuvcode.cmd",
      resolvedCommandPath: ownedShim,
      realCommandPath: ownedShim,
      env: {},
      platform: "win32" as const,
    };
    const stockNodeShim = stockCommand.replace(
      /^"%dp0%.*$/m,
      () => String.raw`
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\node_modules\shuvcode-node\launcher.exe" %*`,
    );
    NodeFS.writeFileSync(ownedShim, stockNodeShim);
    assert.deepStrictEqual((yield* resolver.resolve(context)).update?.args, ["upgrade"]);
    NodeFS.writeFileSync(ownedShim, stockCommand.replace("launcher.exe", "unrelated.exe"));
    assert.isNull((yield* resolver.resolve(context)).update);
    NodeFS.writeFileSync(ownedShim, stockCommand.replace("SETLOCAL", "EXIT /b"));
    assert.isNull((yield* resolver.resolve(context)).update);
    NodeFS.writeFileSync(ownedShim, stockCommand);
    NodeFS.writeFileSync(manifest, '{"name":"@opencode/cli","bin":{"shuvcode":"launcher.exe"}}');
    assert.isNull((yield* resolver.resolve(context)).update);

    for (const extension of ["cmd", "bat", "exe", "ps1"] as const) {
      const unownedPath = NodePath.join(root, ".bun", "bin", `shuvcode.${extension}`);
      const unowned = yield* resolver.resolve({
        binaryPath: `shuvcode.${extension}`,
        resolvedCommandPath: unownedPath,
        realCommandPath: unownedPath,
        env: {},
        platform: "win32",
      });
      assert.strictEqual(unowned.packageName, "shuvcode");
      assert.isNull(unowned.update);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "uses shuvcode's native updater for npm and keeps Bun aliases intact",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-shuvcode-update-")),
      );
      const npmBinary = npmGlobalInstall(
        NodePath.join(root, "npm"),
        ["shuvcode"],
        "launcher.mjs",
        "shuvcode",
      );
      const npmManifest = NodePath.join(
        root,
        "npm",
        "lib",
        "node_modules",
        "shuvcode",
        "package.json",
      );
      NodeFS.writeFileSync(npmManifest, '{"name":"shuvcode"}');
      const npm = yield* resolveUpdate("v2", npmBinary);
      assert.strictEqual(npm.packageName, "shuvcode");
      assert.deepStrictEqual(npm.update, {
        command: `${npmBinary} upgrade`,
        executable: npmBinary,
        args: ["upgrade"],
        lockKey: "opencode-native",
      });

      const bunRoot = NodePath.join(root, ".bun");
      const bunTarget = NodePath.join(
        bunRoot,
        "install",
        "global",
        "node_modules",
        "opencode-fork-alias",
        "bin",
        "launcher",
      );
      NodeFS.mkdirSync(NodePath.dirname(bunTarget), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(NodePath.dirname(NodePath.dirname(bunTarget)), "package.json"),
        '{"name":"shuvcode-node-darwin-arm64","version":"2.0.30"}',
      );
      NodeFS.writeFileSync(
        NodePath.join(bunRoot, "install", "global", "package.json"),
        '{"dependencies":{"opencode-fork-alias":"npm:shuvcode-node-darwin-arm64@^2.0.0"}}',
      );
      NodeFS.writeFileSync(bunTarget, "#!/bin/sh\n");
      NodeFS.chmodSync(bunTarget, 0o755);
      const bunBinary = NodePath.join(bunRoot, "bin", "opencode");
      NodeFS.mkdirSync(NodePath.dirname(bunBinary), { recursive: true });
      NodeFS.symlinkSync(bunTarget, bunBinary);
      NodeFS.writeFileSync(NodePath.join(bunRoot, "bin", "bun"), "#!/bin/sh\n", { mode: 0o755 });
      const bun = yield* resolveUpdate("v2", bunBinary);
      assert.strictEqual(bun.packageName, "shuvcode-node-darwin-arm64");
      assert.deepStrictEqual(bun.update?.args, [
        "i",
        "-g",
        "--trust",
        "opencode-fork-alias@npm:shuvcode-node-darwin-arm64@latest",
      ]);

      NodeFS.writeFileSync(npmManifest, '{"name":"@opencode/cli"}');
      assert.isNull((yield* resolveUpdate("v2", npmBinary)).update);
    }),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "keeps an unowned shuvcode binary manual and never targets upstream OpenCode",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-standalone-shuvcode-")),
      );
      const binary = NodePath.join(root, "shuvcode");
      NodeFS.writeFileSync(binary, "#!/bin/sh\n");
      NodeFS.chmodSync(binary, 0o755);

      const capabilities = yield* resolveUpdate("v2", binary);
      assert.strictEqual(capabilities.packageName, "shuvcode");
      assert.isNull(capabilities.update);
    }),
);

const externalServerProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("shuvcode-server"),
  driver: ProviderDriverKind.make("opencode"),
  enabled: true,
  installed: true,
  version: "2.0.28-shuv.1",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-17T12:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const shuvcodeMaintenance = ProviderMaintenance.makeProviderMaintenanceCapabilities({
  provider: ProviderDriverKind.make("opencode"),
  packageName: "shuvcode",
  updateExecutable: "/opt/shuvcode/bin/shuvcode",
  updateArgs: ["upgrade"],
  updateLockKey: "opencode-native",
});

it.effect("compares an external server against the installed shuvcode version", () =>
  Effect.gen(function* () {
    const current = yield* enrichOpenCodeSnapshotWithVersionAdvisory({
      snapshot: externalServerProvider,
      maintenanceCapabilities: shuvcodeMaintenance,
      installedRuntime: { generation: "v2", version: "2.0.30-shuv.1" },
      usesExternalServer: true,
      enableProviderUpdateChecks: true,
    });
    assert.strictEqual(current.version, "2.0.28-shuv.1");
    assert.strictEqual(current.versionAdvisory?.currentVersion, "2.0.30-shuv.1");
    assert.strictEqual(current.versionAdvisory?.status, "current");
    assert.include(
      current.versionAdvisory?.message ?? "",
      "will use the new version after it restarts",
    );

    const behind = yield* enrichOpenCodeSnapshotWithVersionAdvisory({
      snapshot: externalServerProvider,
      maintenanceCapabilities: shuvcodeMaintenance,
      installedRuntime: { generation: "v2", version: "2.0.29-shuv.1" },
      usesExternalServer: true,
      enableProviderUpdateChecks: true,
    });
    assert.strictEqual(behind.versionAdvisory?.status, "behind_latest");
    assert.strictEqual(behind.versionAdvisory?.updateCommand, "/opt/shuvcode/bin/shuvcode upgrade");
  }).pipe(
    Effect.provideServiceEffect(
      ProviderLatestVersions.ProviderLatestVersions,
      ProviderLatestVersions.make([["shuvcode", "2.0.30-shuv.1"]]),
    ),
    Effect.provideService(HttpClient.HttpClient, noHttp),
  ),
);

// The update the driver offers follows the version the binary reports now.
const versionOutput: { current: string | undefined } = { current: undefined };
const versionProbes: Array<string> = [];
const changingRuntime = {
  runOpenCodeCommand: ({ binaryPath }: { readonly binaryPath: string }) =>
    Effect.sync(() => versionProbes.push(binaryPath)).pipe(
      Effect.andThen(
        versionOutput.current === undefined
          ? Effect.fail(
              new OpenCodeRuntime.OpenCodeRuntimeError({
                operation: "version",
                detail: "no version",
              }),
            )
          : Effect.succeed({ stdout: versionOutput.current, stderr: "", code: 0 }),
      ),
    ),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
const layerUpdate = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, changingRuntime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const openCode1Provider = (id: string, models: ReadonlyArray<string>) => ({
  id,
  name: id,
  models: Object.fromEntries(
    models.map((model) => [model, { id: model, name: model, release_date: "2026-01-01" }]),
  ),
});
const openCode1Project = "/work/project-with-config";
const openCode1UnreadableProject = "/work/unreadable-project";
const openCode1Providers = (directory: string) => {
  const all = [
    openCode1Provider("opencode", ["big-pickle"]),
    ...(directory === openCode1Project ? [openCode1Provider("uni", ["medium-gpt"])] : []),
  ];
  return { all, connected: all.map((provider) => provider.id), default: {} };
};
const openCode1Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "1.18.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () =>
    Effect.succeed({
      url: "http://127.0.0.1:4096",
      version: "1.18.18",
      isRunning: Effect.succeed(true),
      exitCode: Effect.never,
    }),
  createOpenCodeSdkClient: ({ directory }: { readonly directory: string }) =>
    Effect.succeed({
      provider: {
        list: () =>
          directory === openCode1UnreadableProject
            ? Promise.reject(new Error("provider list failed"))
            : Promise.resolve({ data: openCode1Providers(directory) }),
      },
      app: { agents: () => Promise.resolve({ data: [] }) },
      command: { list: () => Promise.resolve({ data: [] }) },
    }),
  loadOpenCodeInventory: () =>
    Effect.succeed({ providerList: openCode1Providers("/machine"), agents: [], skills: [] }),
  loadOpenCodeSkills: () => Effect.succeed([]),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(Layer.mergeAll(layer, Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode1Runtime)))(
  "OpenCodeDriver on OpenCode 1",
  (it) => {
    it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
      Effect.gen(function* () {
        const instance = yield* create({}, noHttp);
        const ready = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Fiber.join(ready);
        const slugsOf = (snapshot: { readonly models: ReadonlyArray<{ readonly slug: string }> }) =>
          snapshot.models.map((model) => model.slug).toSorted();

        assert.deepStrictEqual(slugsOf(yield* instance.snapshotForCwd!(openCode1Project)), [
          "opencode/big-pickle",
          "uni/medium-gpt",
        ]);
        const otherSnapshot = yield* instance.snapshotForCwd!("/work/other-project");
        assert.deepStrictEqual(slugsOf(otherSnapshot), ["opencode/big-pickle"]);
        assert.strictEqual(otherSnapshot.workspaceModels, undefined);
        assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
        const unreadable = yield* instance.snapshotForCwd!(openCode1UnreadableProject);
        assert.deepStrictEqual(slugsOf(unreadable), ["opencode/big-pickle"]);
        assert.strictEqual(unreadable.workspaceModels, undefined);
        assert.strictEqual(unreadable.workspaceModelsPending, true);
      }),
    );
  },
);

it.layer(layerUpdate)("OpenCodeDriver updates", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "offers no package update for an unknown version and follows a changed one on a fresh read",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-driver-update-")),
        );
        const binaryPath = npmGlobalInstall(NodePath.join(root, "v1"), ["opencode-ai"], "opencode");
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-update"),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: { ...OpenCodeDriver.defaultConfig(), binaryPath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));

        versionOutput.current = undefined;
        const unknown = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.isNull(unknown.update);
        assert.isNull(unknown.packageName);
        assert.isNull(unknown.installedVersion);

        versionOutput.current = "1.18.32\n";
        const v1 = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(v1.packageName, "opencode-ai");

        versionOutput.current = "opencode v2.0.18\n";
        const v2 = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(v2.packageName, "@opencode/cli");
        assert.isNull(v2.update);
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refreshes installed and server versions for external-server advisories",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-external-shuvcode-refresh-")),
        );
        const binaryPath = NodePath.join(root, "shuvcode");
        NodeFS.writeFileSync(binaryPath, "#!/bin/sh\n");
        NodeFS.chmodSync(binaryPath, 0o755);
        let serverVersion = "2.0.28-shuv.1";
        const replay = replayOpenCodeServer(OPENCODE_2_RESPONSES, "");
        const http = HttpClient.make((request, url) => {
          if (url.hostname === "registry.npmjs.org") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({ version: "2.0.30-shuv.1" })),
            );
          }
          if (url.pathname === "/api/info") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ version: serverVersion, pid: 1234 }),
              ),
            );
          }
          return replay.execute(request);
        });
        versionOutput.current = "shuvcode v2.0.28-shuv.1\n";
        const instance = yield* create({ binaryPath, serverUrl: "http://127.0.0.1:4096" }, http);
        // A host npm answers the latest-version lookup itself, bypassing the registry stub.
        const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
        for (const key of ProviderMaintenance.latestProviderVersionCacheKeys(
          yield* instance.snapshot.resolveMaintenance({ fresh: true }),
        )) {
          yield* latestVersions.cached(key, Effect.succeed("2.0.30-shuv.1"), { fresh: true });
        }
        // Re-enrichment can republish the previous snapshot, so wait for this step's versions.
        const refreshAndReadEnriched = Effect.fn(function* (running: string, installed: string) {
          const enriched = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter(
              (snapshot) =>
                snapshot.version === running &&
                snapshot.versionAdvisory?.currentVersion === installed &&
                snapshot.versionAdvisory?.latestVersion === "2.0.30-shuv.1",
            ),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* instance.snapshot.refresh;
          return Array.from(yield* Fiber.join(enriched))[0]!;
        });

        const outdated = yield* refreshAndReadEnriched("2.0.28-shuv.1", "2.0.28-shuv.1");
        assert.strictEqual(outdated.versionAdvisory?.status, "behind_latest");

        versionOutput.current = "shuvcode v2.0.30-shuv.1\n";
        const restartPending = yield* refreshAndReadEnriched("2.0.28-shuv.1", "2.0.30-shuv.1");
        const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(maintenance.installedVersion, "2.0.30-shuv.1");
        assert.strictEqual(restartPending.version, "2.0.28-shuv.1");
        assert.strictEqual(restartPending.versionAdvisory?.status, "current");
        assert.include(restartPending.versionAdvisory?.message ?? "", "after it restarts");

        serverVersion = "2.0.30-shuv.1";
        const restarted = yield* refreshAndReadEnriched("2.0.30-shuv.1", "2.0.30-shuv.1");
        assert.strictEqual(restarted.version, "2.0.30-shuv.1");
        assert.isNull(restarted.versionAdvisory?.message);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "opens sessions through OpenCode 2 after the binary is upgraded in place from 1.x",
    () =>
      Effect.gen(function* () {
        versionOutput.current = "1.18.18\n";
        const instance = yield* create({}, noHttp);
        // Let the startup status check claim the refresh permit, then wait behind it so it
        // cannot probe after the upgrade below.
        yield* Effect.yieldNow;
        yield* instance.snapshot.refresh;
        serverStarts.length = 0;
        const openSession = instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("thread-upgraded"),
            providerSessionId: ProviderSessionId.make("session-upgraded"),
            modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(Effect.scoped, Effect.flip);

        yield* openSession;
        assert.deepStrictEqual(serverStarts, ["connect"], "1.x opens through the 1.x adapter");

        versionOutput.current = "opencode v2.2.4\n";
        serverStarts.length = 0;
        yield* openSession;
        assert.notInclude(
          serverStarts,
          "connect",
          "after upgrading to 2.x, the next session must not open through the 1.x adapter",
        );
        assert.include(serverStarts, "start", "the OpenCode 2 adapter starts its server");
      }),
  );
});
