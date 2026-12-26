import { assert, it } from "@effect/vitest";
import { Session } from "@opencode/client/effect";
import { Mcp } from "@opencode/schema/mcp";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as UrlParams from "effect/http/UrlParams";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCode2Client from "./OpenCode2Client.ts";

const utf8Basic = (password: string) =>
  `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;

const worktree = "/worktree/has spaces #&雪";
const nativeConfig = (servers: Record<string, unknown>, experimental?: unknown) => ({
  type: "document",
  info: { mcp: { servers }, policies: { mcp: "ignored-by-decoder" } },
  experimental,
});
const localMcp = {
  type: "local",
  command: ["executor", "mcp", "--host=https://executor.test"],
} as const;

const connectForNativeMcp = (
  respond: (path: string) => Effect.Effect<Response>,
  baseUrl = "http://127.0.0.1:4096",
) =>
  Effect.gen(function* () {
    const transport = HttpClient.make((request, url) => {
      assert.strictEqual(request.method, "GET");
      assert.strictEqual(request.headers.authorization, utf8Basic("test-password"));
      assert.strictEqual(url.searchParams.get("location[directory]"), worktree);
      return respond(url.pathname).pipe(
        Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
      );
    });
    const opencode = yield* OpenCode2Client.make.pipe(
      Effect.provideService(HttpClient.HttpClient, transport),
    );
    return yield* opencode.connect({ baseUrl, password: "test-password" });
  });

describe("OpenCode2Client native MCP snapshot", () => {
  it.effect("joins a trailing-slash base URL to both native MCP endpoints", () =>
    Effect.gen(function* () {
      const connection = yield* connectForNativeMcp(
        (path) =>
          Effect.sync(() => {
            assert.oneOf(path, ["/api/config", "/api/mcp"]);
            return Response.json(
              path === "/api/config" ? [nativeConfig({ executor: localMcp })] : { data: [] },
            );
          }),
        "http://127.0.0.1:4096/",
      );
      const snapshot = yield* connection.nativeMcpSnapshot(worktree);
      assert.deepEqual(snapshot?.servers.get("executor"), localMcp);
    }),
  );

  it.effect("reads only MCP fields and replaces each server at the higher priority", () =>
    Effect.gen(function* () {
      const statuses = ["connected", "pending", "disabled", "failed", "needs_auth"];
      const config = [
        nativeConfig({
          executor: {
            ...localMcp,
            disabled: true,
            environment: { EXECUTOR_TOKEN: "not inherited" },
          },
          overridden: localMcp,
          malformed: localMcp,
          unchanged: { ...localMcp, cwd: "/worktree", environment: { NO_COLOR: "1" } },
        }),
        { type: "directory", path: worktree },
        nativeConfig(
          {
            executor: { ...localMcp, pool: true },
            overridden: { type: "remote", url: "https://executor.test/mcp" },
            malformed: { ...localMcp, environment: [] },
          },
          { diagnostics: [{ path: "$.formatter", message: "unrelated invalid setting" }] },
        ),
      ];
      const connection = yield* connectForNativeMcp((path) =>
        Effect.sync(() =>
          Response.json(
            path === "/api/config"
              ? config
              : {
                  data: statuses.map((status) => ({
                    name: status,
                    status: { status, detail: "ignored" },
                  })),
                },
          ),
        ),
      );
      const snapshot = yield* connection.nativeMcpSnapshot(worktree);

      assert.deepEqual(
        [...snapshot!.servers],
        [
          ["executor", localMcp],
          ["overridden", undefined],
          ["malformed", undefined],
          ["unchanged", { ...localMcp, cwd: "/worktree", environment: { NO_COLOR: "1" } }],
        ],
      );
      assert.deepEqual(
        [...snapshot!.statusByName],
        statuses.map((status) => [status, status]),
      );
      assert.isUndefined(snapshot!.statusByName.get("absent"));
      assert.deepEqual([...snapshot!.launchByName], []);
    }),
  );

  it.effect("decodes optional GET /api/mcp launch summaries and ignores unknown shapes", () =>
    Effect.gen(function* () {
      const localLaunch = {
        type: "local" as const,
        command: "notes-mcp",
        argCount: 2,
        cwd: worktree,
        envKeys: ["NOTES_PROFILE"],
      };
      const connection = yield* connectForNativeMcp((path) =>
        Effect.sync(() =>
          Response.json(
            path === "/api/config"
              ? []
              : {
                  data: [
                    { name: "local", status: { status: "connected" }, launch: localLaunch },
                    {
                      name: "remote",
                      status: { status: "connected" },
                      launch: {
                        type: "remote",
                        origin: "https://mcp.example",
                        queryKeys: [],
                        headerKeys: ["authorization"],
                      },
                    },
                    {
                      name: "future",
                      status: { status: "connected" },
                      launch: { type: "socket", path: "/tmp/mcp.sock" },
                    },
                    { name: "shadowed", status: { status: "connected" } },
                  ],
                },
          ),
        ),
      );
      const snapshot = yield* connection.nativeMcpSnapshot(worktree);
      assert.deepEqual(snapshot?.launchByName.get("local"), localLaunch);
      assert.deepEqual(snapshot?.launchByName.get("remote"), { type: "remote" });
      assert.isUndefined(snapshot?.launchByName.get("future"));
      assert.isUndefined(snapshot?.launchByName.get("shadowed"));
    }),
  );

  it.effect.each([
    {
      label: "broken document",
      config: [
        nativeConfig({}, { diagnostics: [{ path: "$", message: "File ignored: malformed JSON" }] }),
      ],
    },
    {
      label: "malformed MCP override",
      config: [
        nativeConfig(
          {},
          { diagnostics: [{ path: "$.mcp.servers.executor", message: "Skipped invalid setting" }] },
        ),
      ],
    },
    {
      label: "top-level config error",
      config: [{ type: "error", message: "Could not read config" }],
    },
    { label: "unexpected config container", config: { data: [] } },
    {
      label: "unexpected status shape",
      mcp: { data: [{ name: "executor", status: "connected" }] },
    },
    { label: "non-2xx status", httpStatus: 503 },
    { label: "invalid JSON", invalidJson: true },
  ])("keeps the shared fallback for $label", ({ config, mcp, httpStatus, invalidJson }) =>
    Effect.gen(function* () {
      const connection = yield* connectForNativeMcp((path) =>
        Effect.sync(() =>
          path === "/api/config"
            ? Response.json(config ?? [])
            : invalidJson === true
              ? new Response("not json")
              : Response.json(mcp ?? { data: [] }, { status: httpStatus ?? 200 }),
        ),
      );
      assert.isUndefined(yield* connection.nativeMcpSnapshot(worktree));
    }),
  );

  it.effect("starts both requests in parallel and cancels them on timeout", () =>
    Effect.gen(function* () {
      const configRequested = yield* Deferred.make<void>();
      const statusRequested = yield* Deferred.make<void>();
      const bodyCancelled = yield* Deferred.make<void>();
      const connection = yield* connectForNativeMcp((path) =>
        path === "/api/config"
          ? Deferred.succeed(configRequested, undefined).pipe(Effect.andThen(Effect.never))
          : Deferred.succeed(statusRequested, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Deferred.succeed(bodyCancelled, undefined)),
            ),
      );
      const pending = yield* connection.nativeMcpSnapshot(worktree).pipe(Effect.forkScoped);
      yield* Deferred.await(configRequested);
      yield* Deferred.await(statusRequested);
      yield* TestClock.adjust("5 seconds");
      assert.isUndefined(yield* Fiber.join(pending));
      assert.isTrue(yield* Deferred.isDone(bodyCancelled));
    }),
  );
});

describe("OpenCode2Client native MCP matches", () => {
  const connectForMatches = (
    respond: (request: {
      readonly method: string;
      readonly pathname: string;
      readonly directory: string | null;
      readonly authorization: string | undefined;
      readonly body: unknown;
    }) => Effect.Effect<Response>,
    baseUrl = "http://127.0.0.1:4096/",
  ) =>
    Effect.gen(function* () {
      const transport = HttpClient.make((request, url) => {
        const raw =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : undefined;
        return respond({
          method: request.method,
          pathname: url.pathname,
          directory: url.searchParams.get("location[directory]"),
          authorization: request.headers.authorization,
          body: raw === undefined ? undefined : JSON.parse(raw),
        }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response)));
      });
      const opencode = yield* OpenCode2Client.make.pipe(
        Effect.provideService(HttpClient.HttpClient, transport),
      );
      return yield* opencode.connect({ baseUrl, password: "test-password" });
    });

  it.effect(
    "verifies local and remote configs via POST /api/experimental/mcp/:server/matches",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ readonly pathname: string; readonly body: unknown }> = [];
        const connection = yield* connectForMatches((request) =>
          Effect.sync(() => {
            assert.strictEqual(request.method, "POST");
            assert.strictEqual(request.authorization, utf8Basic("test-password"));
            assert.strictEqual(request.directory, worktree);
            seen.push({ pathname: request.pathname, body: request.body });
            return Response.json({
              location: { directory: worktree },
              data: { matches: seen.length !== 2 },
            });
          }),
        );

        const localConfig = new Mcp.LocalConfig({
          type: "local",
          command: ["/opt/notes/bin/notes-mcp", "--profile", "work"],
          environment: { NOTES_TOKEN: "secret-1" },
        });
        const remoteConfig = new Mcp.RemoteConfig({
          type: "remote",
          url: "https://notes.example/mcp?team=core",
          headers: { Authorization: "Bearer secret-2" },
        });

        assert.strictEqual(
          yield* connection.nativeMcpMatches({
            server: "notes",
            directory: worktree,
            config: localConfig,
          }),
          "matched",
        );
        assert.strictEqual(
          yield* connection.nativeMcpMatches({
            server: "notes",
            directory: worktree,
            config: localConfig,
          }),
          "unmatched",
        );
        assert.strictEqual(
          yield* connection.nativeMcpMatches({
            server: "remote-notes",
            directory: worktree,
            config: remoteConfig,
          }),
          "matched",
        );

        assert.deepEqual(seen, [
          {
            pathname: "/api/experimental/mcp/notes/matches",
            body: {
              config: {
                type: "local",
                command: ["/opt/notes/bin/notes-mcp", "--profile", "work"],
                environment: { NOTES_TOKEN: "secret-1" },
              },
            },
          },
          {
            pathname: "/api/experimental/mcp/notes/matches",
            body: {
              config: {
                type: "local",
                command: ["/opt/notes/bin/notes-mcp", "--profile", "work"],
                environment: { NOTES_TOKEN: "secret-1" },
              },
            },
          },
          {
            pathname: "/api/experimental/mcp/remote-notes/matches",
            body: {
              config: {
                type: "remote",
                url: "https://notes.example/mcp?team=core",
                headers: { Authorization: "Bearer secret-2" },
              },
            },
          },
        ]);
      }),
  );

  it.effect("URL-encodes special server names and rejects dot-segment traversal", () =>
    Effect.gen(function* () {
      const pathnames: Array<string> = [];
      const connection = yield* connectForMatches((request) =>
        Effect.sync(() => {
          pathnames.push(request.pathname);
          return Response.json({ data: { matches: true } });
        }),
      );
      const config = new Mcp.LocalConfig({ type: "local", command: ["notes-mcp"] });

      for (const unsafe of ["", ".", ".."]) {
        assert.strictEqual(
          yield* connection.nativeMcpMatches({ server: unsafe, directory: worktree, config }),
          "unmatched",
        );
      }
      assert.deepEqual(pathnames, []);

      for (const name of ["../evil", "team/notes?x=1#frag", "notes mcp", "a%2Fb"]) {
        assert.strictEqual(
          yield* connection.nativeMcpMatches({ server: name, directory: worktree, config }),
          "matched",
        );
      }
      assert.deepEqual(pathnames, [
        "/api/experimental/mcp/..%2Fevil/matches",
        "/api/experimental/mcp/team%2Fnotes%3Fx%3D1%23frag/matches",
        "/api/experimental/mcp/notes%20mcp/matches",
        "/api/experimental/mcp/a%252Fb/matches",
      ]);
    }),
  );

  it.effect.each([
    { label: "404 Not Found (older daemon)", status: 404, expected: "unsupported" as const },
    { label: "405 Method Not Allowed", status: 405, expected: "unsupported" as const },
    { label: "500 Internal Server Error", status: 500, expected: "error" as const },
    { label: "invalid JSON", rawBody: "not json", expected: "error" as const },
    { label: "missing data wrapper", jsonBody: { matches: true }, expected: "error" as const },
    {
      label: "non-boolean matches field",
      jsonBody: { data: { matches: "true" } },
      expected: "error" as const,
    },
  ])("fails closed on $label", ({ status, rawBody, jsonBody, expected }) =>
    Effect.gen(function* () {
      const connection = yield* connectForMatches(() =>
        Effect.sync(() =>
          rawBody !== undefined
            ? new Response(rawBody, { status: status ?? 200 })
            : Response.json(jsonBody ?? { error: "failed" }, { status: status ?? 200 }),
        ),
      );
      const result = yield* connection.nativeMcpMatches({
        server: "notes",
        directory: worktree,
        config: new Mcp.LocalConfig({ type: "local", command: ["notes-mcp"] }),
      });
      assert.strictEqual(result, expected);
    }),
  );

  it.effect("cancels and fails closed when nativeMcpMatches times out", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const connection = yield* connectForMatches(() =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(cancelled, undefined)),
        ),
      );
      const pending = yield* connection
        .nativeMcpMatches({
          server: "notes",
          directory: worktree,
          config: new Mcp.LocalConfig({ type: "local", command: ["notes-mcp"] }),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      assert.strictEqual(yield* Fiber.join(pending), "error");
      assert.isTrue(yield* Deferred.isDone(cancelled));
    }),
  );
});

describe("OpenCode2Client event subscription", () => {
  it.effect("times out and cancels a subscription with no response headers", () =>
    Effect.gen(function* () {
      const cancelled = yield* Deferred.make<void>();
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          assert.strictEqual(request.url, "http://127.0.0.1:4096/api/event");
          return Effect.never.pipe(Effect.ensuring(Deferred.succeed(cancelled, undefined)));
        }),
      );
      const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
        Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
      );
      const { events } = yield* opencode.connect({
        baseUrl: "http://127.0.0.1:4096",
        password: "test-password",
      });
      const opening = yield* events.pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust("10 seconds");
      assert.isTrue(yield* Deferred.isDone(cancelled));
      const error = yield* Fiber.join(opening);
      assert.strictEqual(error._tag, "HttpClientError");
      assert.strictEqual(error.reason._tag, "TransportError");
      assert.isTrue(Cause.isTimeoutError(error.cause));
    }),
  );

  it.effect("delivers compactions from OpenCode 2.1, which sends no recent", () =>
    Effect.gen(function* () {
      const sessionID = "ses_e80415922ffetjml4RUW7tRPQL";
      // Captured from OpenCode 2.1.4.
      const frames = [
        {
          id: "evt_17fbf08bf0027kXxWvCuGCkaol",
          created: 1793144588479,
          type: "session.compaction.started",
          location: { directory: "/tmp/proj" },
          data: { sessionID, reason: "manual", inputID: "msg_17fbf08b10019CxokkaEaAaZ8f" },
          durable: { aggregateID: sessionID, seq: 16, version: 1 },
        },
        {
          id: "evt_17fbf1179001YzrfiloDXDkGMV",
          created: 1793144590713,
          type: "session.compaction.ended",
          location: { directory: "/tmp/proj" },
          data: {
            sessionID,
            reason: "manual",
            model: { id: "claude-haiku-5-5", providerID: "anthropic", variant: "default" },
            text: "## Objective\n- (none)",
            tokens: { input: 4, output: 140, reasoning: 0, cache: { read: 5113, write: 10821 } },
            cost: 0.001474155,
          },
          durable: { aggregateID: sessionID, seq: 18, version: 1 },
        },
      ];
      const transport = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          ),
        ),
      );
      const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
        Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
      );
      const { events } = yield* opencode.connect({
        baseUrl: "http://127.0.0.1:4096",
        password: "test-password",
      });

      const received = yield* Stream.runCollect(yield* events);

      assert.deepStrictEqual(
        received.map((event) => event.type),
        ["session.compaction.started", "session.compaction.ended"],
      );
    }),
  );
});

const previous = {
  id: "msg_repro088",
  type: "synthetic",
  text: "Fixture message 88",
  time: { created: 1088 },
};

const compaction = (fields: Record<string, unknown>) => ({
  type: "compaction",
  id: "msg_repro089",
  time: { created: 1089 },
  reason: "manual",
  summary: "Fixture compaction",
  ...fields,
});

const listHistory = (messages: ReadonlyArray<unknown>, encode = JSON.stringify) =>
  Effect.gen(function* () {
    const transport = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          assert.include(request.url, "/api/session/ses_repro/message");
          return HttpClientResponse.fromWeb(
            request,
            new Response(encode({ data: messages, cursor: {} }), {
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      ),
    );
    const opencode = yield* OpenCode2Client.OpenCode2Client.pipe(
      Effect.provide(OpenCode2Client.layer.pipe(Layer.provide(transport))),
    );
    const { client } = yield* opencode.connect({
      baseUrl: "http://127.0.0.1:4096",
      password: "test-password",
    });
    return yield* client.message.list({ sessionID: Session.ID.make("ses_repro"), order: "asc" });
  });

describe("OpenCode2Client message history", () => {
  it.effect.each([
    { status: "completed", shape: "native keepID", fields: { metadata: { keepID: previous.id } } },
    { status: "completed", shape: "native without metadata", fields: {} },
    {
      status: "completed",
      shape: "legacy metadata",
      fields: { metadata: { recent: previous.id } },
    },
    { status: "running", shape: "top-level", fields: { recent: previous.id } },
  ] as const)("decodes a $status compaction in the $shape format", ({ status, fields }) =>
    Effect.gen(function* () {
      const history = yield* listHistory([previous, compaction({ status, ...fields })]);

      assert.deepStrictEqual(
        history.data.map((message) => message.id),
        [previous.id, "msg_repro089"],
      );
      assert.deepInclude(history.data[1], {
        type: "compaction",
        status,
        summary: "Fixture compaction",
        recent:
          "metadata" in fields && "recent" in fields.metadata ? previous.id : (fields.recent ?? ""),
      });
    }),
  );

  it.effect("fills a compaction whose type is written with a unicode escape", () =>
    Effect.gen(function* () {
      const history = yield* listHistory([previous, compaction({ status: "completed" })], (body) =>
        JSON.stringify(body).replace('"compaction"', String.raw`"compactio\u006e"`),
      );

      assert.deepInclude(history.data[1], { type: "compaction", recent: "" });
    }),
  );
});

describe("OpenCode2Client native image jobs", () => {
  it.effect.each([{ path: "/work/image.png", location: "/work" }])(
    "reads remote image $path through its native filesystem location",
    ({ path, location }) =>
      Effect.gen(function* () {
        const transport = HttpClient.make((request) =>
          Effect.sync(() => {
            assert.strictEqual(request.url, "http://remote.test/api/fs/read/image.png");
            assert.deepEqual(UrlParams.toRecord(request.urlParams), {
              "location[directory]": location,
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(Buffer.from("iVBORw0KGgo=", "base64")),
            );
          }),
        );
        const service = yield* OpenCode2Client.make.pipe(
          Effect.provideService(HttpClient.HttpClient, transport),
        );
        const api = yield* service.connect({ baseUrl: "http://remote.test", password: "secret" });
        assert.deepEqual(yield* api.readImage(path, "/work"), {
          uri: "data:image/png;base64,iVBORw0KGgo=",
          mime: "image/png",
        });
      }),
  );
});

describe("OpenCode2Client usage limits", () => {
  it.effect("reads the connected workspace and maps Go and Console budgets", () =>
    Effect.gen(function* () {
      let workspace = "wrk_remote";
      let usageURL: string | undefined;
      const transport = HttpClient.make((request) => {
        assert.strictEqual(request.headers.authorization, utf8Basic("remote-password"));
        assert.deepStrictEqual(Array.from(request.urlParams), [
          ["location[directory]", "/remote/project"],
        ]);
        if (request.url === "https://remote.example/prefix/api/provider")
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                data: [
                  { id: "opencode", integrationID: "opencode" },
                  { id: "console-custom", integrationID: "opencode" },
                  { id: "opencode-go", integrationID: "opencode" },
                  { id: "anthropic", integrationID: "anthropic" },
                  { id: "byok" },
                ],
              }),
            ),
          );
        assert.strictEqual(
          request.url,
          "https://remote.example/prefix/api/experimental/usage/limits",
        );
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({
              location: { directory: "/remote/project" },
              data: {
                workspace: {
                  id: workspace,
                  name: workspace,
                  usageURL: usageURL ?? "https://opencode.ai/console/" + workspace,
                },
                go: {
                  rolling: { percent: 23, limited: false, resetsAt: 1793491200000 },
                  weekly: { percent: 99, limited: true, resetsAt: 1793491200000 },
                  monthly: { percent: 12, limited: false, resetsAt: 1793491200000 },
                },
                budgets: [
                  {
                    id: "all",
                    limit: 20,
                    spent: 15,
                    scope: "combined",
                    per: "set",
                    coverage: "all",
                    models: [],
                    vendors: [],
                    picked: false,
                    shared: true,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "models",
                    limit: 10,
                    spent: 12,
                    scope: "each",
                    per: "model",
                    coverage: "models",
                    models: [
                      { providerID: "opencode", modelID: "a", name: "Model A", spent: 12 },
                      { providerID: "opencode", modelID: "b", name: "Model B", spent: 2 },
                    ],
                    vendors: [],
                    picked: true,
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "zz_missing",
                    limit: 10,
                    spent: 10,
                    scope: "each",
                    per: "model",
                    coverage: "models",
                    models: [{ providerID: "opencode", modelID: "unknown", name: "Unknown spend" }],
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                  {
                    id: "zero",
                    limit: 0,
                    spent: 0,
                    scope: "each",
                    per: "set",
                    coverage: "all",
                    models: [],
                    vendors: [],
                    picked: false,
                    shared: false,
                    resetsAt: 1793491200000,
                  },
                ],
              },
            }),
          ),
        );
      });
      const opencode = yield* OpenCode2Client.make.pipe(
        Effect.provideService(HttpClient.HttpClient, transport),
      );
      const api = yield* opencode.connect({
        baseUrl: "https://remote.example/prefix",
        password: "remote-password",
      });
      const first = yield* api.usageLimits("/remote/project");
      assert.isDefined(first);
      assert.deepStrictEqual(
        first?.windows.map((window) => window.usedPercent),
        [23, 100, 12, 75, 100, 20, 100, 100],
      );
      assert.isTrue(
        first?.windows.every((window) => window.resetsAt === "2026-11-01T00:00:00.000Z"),
      );
      assert.deepStrictEqual(
        first?.windows.map((window) => window.label),
        [
          "Go session",
          "Go weekly",
          "Go monthly",
          "Shared Console budget for all spend",
          "Model A on the individual Console budget",
          "Model B on the individual Console budget",
          "Individual Console budget for all spend",
          "Most used model across Unknown spend on the individual Console budget",
        ],
      );
      assert.deepStrictEqual(first?.windows[4]?.modelIds, ["opencode/a"]);
      assert.strictEqual(first?.windows[3]?.modelIds, undefined);
      assert.deepStrictEqual(first?.windows[3]?.providerIds, ["opencode", "console-custom"]);
      assert.deepStrictEqual(first?.windows[7]?.modelIds, []);
      // OpenCode reports no account email, so the workspace is what lets environments share a row.
      assert.isString(first?.credentialFingerprint);
      workspace = "wrk_switched";
      const next = yield* api.usageLimits("/remote/project");
      assert.notStrictEqual(next?.credentialFingerprint, first?.credentialFingerprint);
      workspace = "wrk_remote";
      const otherEnvironment = yield* opencode.connect({
        baseUrl: "https://remote.example/prefix",
        password: "remote-password",
      });
      assert.strictEqual(
        (yield* otherEnvironment.usageLimits("/remote/project"))?.credentialFingerprint,
        first?.credentialFingerprint,
      );
      workspace = "wrk_switched";
      assert.strictEqual(next?.externalUsage?.label, "wrk_switched");
      assert.strictEqual(next?.externalUsage?.url, "https://opencode.ai/console/wrk_switched");
      for (const url of [
        "not a URL",
        "javascript:alert(1)",
        "custom-app://usage",
        "file:///tmp/usage",
      ]) {
        usageURL = url;
        const invalid = yield* api.usageLimits("/remote/project");
        assert.strictEqual(invalid?.externalUsage, undefined);
        assert.deepStrictEqual(invalid?.windows, next?.windows);
      }
      usageURL = "http://console.example/workspace/usage";
      assert.strictEqual((yield* api.usageLimits("/remote/project"))?.externalUsage?.url, usageURL);
    }),
  );
});
