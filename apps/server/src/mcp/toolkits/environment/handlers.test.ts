import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, SecretRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";
import type { McpServerProjectOverride } from "@t3tools/contracts/agentTools";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import type { Project } from "@t3tools/contracts/project";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Tool from "effect/ai/Tool";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../policy/ManagedPolicy.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Projects from "../../../project/ProjectService.ts";

const environmentId = EnvironmentId.make("environment:preferences");
const threadId = ThreadId.make("thread:preferences");
const projectId = ProjectId.make("project:preferences");

const layerEnvironment = (overrides: {
  readonly getThreadShell: ThreadManagement.ThreadManagementService["Service"]["getThreadShell"];
  readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
  readonly saveProjectMcpServer?: (
    projectId: ProjectId,
    name: string,
    server: McpServerProjectOverride | null,
  ) => Effect.Effect<typeof DEFAULT_SERVER_SETTINGS>;
  readonly consumeSecret?: SecretRequests.SecretRequests["Service"]["consume"];
  readonly settings?: typeof DEFAULT_SERVER_SETTINGS;
  readonly settingsLayer?: Layer.Layer<Settings.ServerSettingsService>;
}) =>
  Layer.mergeAll(
    ThreadCommandExecutor.layer,
    Layer.mock(McpSignIn.McpSignIn)({
      // Saves as settings would; sign-in cleanup is McpSignIn's own concern, tested there.
      saveServer: ({ name, config, eager }) =>
        Effect.gen(function* () {
          const settings = yield* Settings.ServerSettingsService;
          return yield* settings.modifySettings((current) =>
            (typeof config === "function"
              ? config(current.mcpServers[name])
              : Effect.succeed(config)
            ).pipe(
              Effect.map((next) => ({
                mcpServers: { [name]: next },
                ...(eager === undefined ? {} : { setMcpServerEager: { name, eager } }),
              })),
            ),
          );
        }).pipe(
          Effect.provide(
            overrides.settingsLayer ??
              Layer.mock(Settings.ServerSettingsService)({
                modifySettings: (build) =>
                  build(overrides.settings ?? DEFAULT_SERVER_SETTINGS).pipe(
                    Effect.flatMap(
                      (patch) => overrides.updateSettings?.(patch) ?? Effect.die("unexpected save"),
                    ),
                  ),
              }),
          ),
        ),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId,
      requestNamespace: "provider:preferences",
      thread: {
        threadId,
        providerSessionId: "provider:preferences",
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration" as const]),
      issuedAt: 0,
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: overrides.getThreadShell,
    }),
    Layer.mock(Environment.ServerEnvironment)({
      getDescriptor: Effect.succeed({
        environmentId,
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      }),
    }),
    overrides.settingsLayer ??
      Layer.mock(Settings.ServerSettingsService)({
        getSettings: Effect.succeed(overrides.settings ?? DEFAULT_SERVER_SETTINGS),
        ...(overrides.updateSettings === undefined
          ? {}
          : { updateSettings: overrides.updateSettings }),
        modifyProjectMcpServer: (projectId, name, build) => {
          const current = overrides.settings ?? DEFAULT_SERVER_SETTINGS;
          return build(
            current.projectSettingsOverrides[projectId]?.mcpServers?.[name],
            current.mcpServers[name],
          ).pipe(
            Effect.flatMap(
              (server) =>
                overrides.saveProjectMcpServer?.(projectId, name, server) ??
                Effect.die("unexpected project server save"),
            ),
          );
        },
        // Like the real service: the patch is built from the settings it replaces.
        modifySettings: (build) =>
          build(overrides.settings ?? DEFAULT_SERVER_SETTINGS).pipe(
            Effect.flatMap(
              (patch) => overrides.updateSettings?.(patch) ?? Effect.die("unexpected save"),
            ),
          ),
      }),
    Layer.mock(Projects.ProjectService)({
      getById: (id) =>
        id === projectId
          ? Effect.succeedSome({ id: projectId } as unknown as Project)
          : Effect.succeedNone,
    }),
    Layer.mock(SecretRequests.SecretRequests)(
      overrides.consumeSecret === undefined ? {} : { consume: overrides.consumeSecret },
    ),
    Layer.mock(HostResources.HostResources)({
      read: Effect.succeed({
        sampledAt: 0,
        cpuUtilization: 0.934,
        cpuCount: 16,
        availableMemoryBytes: 3.26e9,
        totalMemoryBytes: 64e9,
        diskFreeBytes: 812e9,
        diskTotalBytes: 2e12,
      }),
      readPressure: Effect.succeed({ ...CALM_HOST_PRESSURE, memory: "severe", cpu: "elevated" }),
    }),
  );

it.effect("t3_mcp_server_update saves a secretRef as a secret and never shows it back", () => {
  const ref = SecretRef.make("secret-ref:linear");
  const clientRef = SecretRef.make("secret-ref:linear-client");
  let saved: ServerSettingsPatch | undefined;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: {
          url: "https://mcp.linear.app/mcp",
          headers: {
            Authorization: { secretRef: ref, prefix: "Bearer " },
            "X-Team": "${LINEAR_TEAM}",
          },
          oauth: { clientId: "lin-client", clientSecret: { secretRef: clientRef } },
        },
      })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved?.mcpServers?.linear?.transport).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: [
        { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
        { name: "X-Team", value: "${LINEAR_TEAM}", sensitive: false },
      ],
      oauth: { clientId: "lin-client", clientSecret: { value: "client-secret", sensitive: true } },
    });
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true }, "X-Team": "${LINEAR_TEAM}" },
          oauth: { clientId: "lin-client", clientSecret: { stored: true } },
        },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            consumeSecret: (input) =>
              input.ref === ref
                ? Effect.succeed("lin-secret")
                : input.ref === clientRef
                  ? Effect.succeed("client-secret")
                  : Effect.die("unexpected secretRef"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch;
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { linear: patch.mcpServers!.linear! },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update refuses to keep a secret across a change of transport", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server: { command: "linear-mcp", env: { Authorization: { stored: true } } },
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                linear: {
                  enabled: true,
                  transport: {
                    type: "http",
                    url: "https://mcp.linear.app/mcp",
                    headers: [
                      { name: "Authorization", value: "Bearer lin-secret", sensitive: true },
                    ],
                  },
                },
              },
            },
            updateSettings: () => Effect.die("must not save"),
          }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update with projectId switches the environment's server there", () => {
  const linear = {
    enabled: true,
    transport: {
      type: "http" as const,
      url: "https://mcp.linear.app/mcp",
      headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
    },
  };
  let saved: unknown;
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { projectId, name: "docs", server: { enabled: false } })
      .pipe(Stream.unwrap, Stream.runCollect);

    expect(saved).toEqual([projectId, "docs", { enabled: false }]);
    expect(result.at(-1)?.result).toEqual({
      servers: {
        linear: {
          enabled: true,
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { stored: true } },
        },
        docs: { enabled: false },
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings: {
              ...DEFAULT_SERVER_SETTINGS,
              mcpServers: {
                docs: {
                  enabled: true,
                  transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
                },
              },
              projectSettingsOverrides: {
                [projectId]: { defaultAutoPull: false, mcpServers: { linear } },
              },
            },
            saveProjectMcpServer: (id, name, server) =>
              Effect.sync(() => {
                saved = [id, name, server];
                return {
                  ...DEFAULT_SERVER_SETTINGS,
                  projectSettingsOverrides: {
                    [projectId]: { mcpServers: { linear, docs: { enabled: false } } },
                  },
                };
              }),
          }),
        ),
      ),
    ),
  );
});

it.effect("t3_mcp_server_update sets how a command server starts, in its own scope", () => {
  const settingsLayer = realSettingsLayer();
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const settings = yield* Settings.ServerSettingsService;
    const update = Effect.fnUntraced(function* (input: {
      readonly projectId?: typeof projectId;
      readonly server: { readonly command: string; readonly eager?: boolean };
    }) {
      const result = yield* toolkit
        .handle("t3_mcp_server_update", { name: "watcher", ...input })
        .pipe(Stream.unwrap, Stream.runCollect);
      return result.at(-1)?.result;
    });
    expect(yield* update({ server: { command: "watch", eager: true } })).toMatchObject({
      servers: { watcher: { command: "watch", eager: true } },
    });
    yield* update({ projectId, server: { command: "own", eager: false } });
    // Left out, the project's choice stays.
    yield* update({ projectId, server: { command: "own-2" } });
    const saved = yield* settings.getSettings;
    expect(saved.eagerMcpServers).toEqual(["watcher"]);
    expect(saved.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settingsLayer,
          }),
        ),
      ),
    ),
  );
});

it.effect("an agent can switch s2code attribution on and off and read the current preference", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    for (const enabled of [true, false]) {
      const updated = yield* toolkit
        .handle("t3_environment_preferences_update", {
          s2codeAttributionEnabled: enabled,
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(updated.at(-1)?.result).toMatchObject({ s2codeAttributionEnabled: enabled });
      const read = yield* toolkit
        .handle("t3_environment_read", {})
        .pipe(Stream.unwrap, Stream.runCollect);
      expect(read.at(-1)?.result).toMatchObject({
        preferences: { s2codeAttributionEnabled: enabled },
      });
    }
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settingsLayer: realSettingsLayer(),
          }),
        ),
      ),
    ),
  ),
);

it("preferences cuts writing-style instructions at a whole grapheme", () => {
  const view = (customInstructions: string) =>
    EnvironmentHandlers.preferences({
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        customInstructions,
      },
    }).sourceControlWritingStyle;

  expect(view(`${"a".repeat(3999)}🇺🇸`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
  expect(view(`${"a".repeat(3999)}ကါ`)).toMatchObject({
    customInstructions: "a".repeat(3999),
    truncated: true,
  });
});

const storedLinear = {
  enabled: true,
  transport: {
    type: "http" as const,
    url: "https://mcp.linear.app/mcp",
    headers: [
      { name: "Authorization", value: "Bearer lin-secret", sensitive: true, valueRedacted: true },
      { name: "X-Team", value: "core", sensitive: false },
    ],
    oauth: {
      clientId: "lin-client",
      clientSecret: { value: "client-secret", sensitive: true, valueRedacted: true },
    },
  },
};
const keptSecret = { value: "", sensitive: true, valueRedacted: true };

const updateLinear = (
  server: Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"],
  options: { readonly projectId?: ProjectId } = {},
) => {
  let saved: unknown;
  const settings =
    options.projectId === undefined
      ? { ...DEFAULT_SERVER_SETTINGS, mcpServers: { linear: storedLinear } }
      : {
          ...DEFAULT_SERVER_SETTINGS,
          mcpServers: { linear: storedLinear },
          projectSettingsOverrides: {
            [options.projectId]: { mcpServers: { linear: storedLinear } },
          },
        };
  return Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", {
        name: "linear",
        server,
        ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
      })
      .pipe(Stream.unwrap, Stream.runCollect);
    return { result: result.at(-1)?.result, saved };
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settings,
            consumeSecret: () => Effect.succeed("new-secret"),
            updateSettings: (patch) =>
              Effect.sync(() => {
                saved = patch.mcpServers?.linear;
                return settings;
              }),
            saveProjectMcpServer: (_id, _name, server) =>
              Effect.sync(() => {
                saved = server;
                return settings;
              }),
          }),
        ),
      ),
    ),
  );
};

it.effect.each([{ scope: "environment" }, { scope: "project" }])(
  "t3_mcp_server_update keeps a $scope server's stored secrets when a save omits or blanks them",
  ({ scope }) =>
    Effect.gen(function* () {
      const options = scope === "project" ? { projectId } : {};
      const omitted = yield* updateLinear(
        { url: "https://mcp.linear.app/mcp", enabled: false },
        options,
      );
      expect(omitted.saved).toEqual({
        enabled: false,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", ...keptSecret }],
          oauth: { clientId: "lin-client", clientSecret: keptSecret },
        },
      });

      const blank = yield* updateLinear(
        {
          url: "https://mcp.linear.app/mcp",
          headers: { authorization: "", "X-Team": "core" },
          oauth: { clientId: "lin-client-2", clientSecret: "" },
        },
        options,
      );
      expect(blank.saved).toEqual({
        enabled: true,
        transport: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: [
            { name: "Authorization", ...keptSecret },
            { name: "X-Team", value: "core", sensitive: false },
          ],
          oauth: { clientId: "lin-client-2", clientSecret: keptSecret },
        },
      });
    }),
);

const clear = { clear: true };

it.effect("t3_mcp_server_update removes a stored secret only when it is cleared", () =>
  Effect.gen(function* () {
    const removed = yield* updateLinear({
      url: "https://mcp.linear.app/mcp",
      headers: { authorization: clear },
      oauth: { clientId: "lin-client", clientSecret: clear },
    });
    expect(removed.saved).toEqual({
      enabled: true,
      transport: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [],
        oauth: { clientId: "lin-client" },
      },
    });

    // A client that sends null for a field it leaves out must not delete anything.
    const nulled = yield* updateLinear({
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: null },
    } as never);
    expect(nulled.result).not.toHaveProperty("servers");
    expect(nulled.saved).toBeUndefined();
  }),
);

it.effect("t3_mcp_server_update replaces a header written with different casing", () =>
  Effect.gen(function* () {
    const updated = yield* updateLinear({
      url: storedLinear.transport.url,
      headers: { authorization: "new-value" },
    });
    expect(updated.saved).toMatchObject({
      transport: { headers: [{ name: "authorization", value: "new-value", sensitive: false }] },
    });
  }),
);

it.effect("t3_mcp_server_update rejects repeated HTTP header names regardless of casing", () =>
  Effect.gen(function* () {
    const refused = yield* updateLinear({
      url: storedLinear.transport.url,
      headers: { Authorization: "a", authorization: "b" },
    });
    expect(refused.result).toMatchObject({
      code: "invalid_request",
      message: "Each header can be given once; header names ignore case.",
    });
    expect(refused.saved).toBeUndefined();
  }),
);

it.effect("t3_mcp_server_update names the allowed characters and a fixed name", () =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { name: "My-Server", server: { command: "x" } })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)).toMatchObject({
      isFailure: true,
      result: {
        message: expect.stringContaining(
          'Use lowercase letters, digits, "-" and "_", starting with a letter, e.g. "my-server".',
        ),
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it.effect.each([
  { url: storedLinear.transport.url, headers: { Authorization: null } },
  { command: "db-mcp", env: { TOKEN: null } },
  { url: storedLinear.transport.url, oauth: { clientId: "lin-client", clientSecret: null } },
])("t3_mcp_server_update explains how to clear a null value (%j)", (server) =>
  Effect.gen(function* () {
    const toolkit = yield* EnvironmentToolkit;
    const result = yield* toolkit
      .handle("t3_mcp_server_update", { name: "linear", server })
      .pipe(Stream.unwrap, Stream.runCollect);
    expect(result.at(-1)).toMatchObject({
      isFailure: true,
      result: {
        message: expect.stringContaining("{ clear: true }"),
      },
    });
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({ getThreadShell: () => Effect.succeed(liveThreadShell(threadId)) }),
        ),
      ),
    ),
  ),
);

it.effect("t3_mcp_server_update moves a renamed secret header only with a new value", () =>
  Effect.gen(function* () {
    const unstored = yield* updateLinear({
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: clear, "X-Api-Key": { stored: true } },
    });
    expect(unstored.result).toMatchObject({ code: "invalid_request" });
    expect(unstored.saved).toBeUndefined();

    const renamed = yield* updateLinear(
      {
        url: "https://mcp.linear.app/mcp",
        headers: {
          Authorization: clear,
          "X-Api-Key": { secretRef: SecretRef.make("secret-ref:key") },
        },
      },
      { projectId },
    );
    expect(renamed.saved).toMatchObject({
      transport: {
        headers: [{ name: "X-Api-Key", value: "new-secret", sensitive: true }],
      },
    });
  }),
);

it.effect("t3_mcp_server_update sends saved secrets to a new url only when given again", () =>
  Effect.gen(function* () {
    const url = "https://mcp.elsewhere.example/mcp";
    const clearedOAuth = { clientId: "lin-client", clientSecret: clear };
    for (const server of [
      { url },
      { url, headers: { Authorization: "" }, oauth: clearedOAuth },
      { url, headers: { Authorization: clear }, oauth: { clientId: "lin-client" } },
      { url, headers: { Authorization: { stored: true } }, oauth: clearedOAuth },
    ]) {
      const refused = yield* updateLinear(server);
      expect(refused.result).toMatchObject({ code: "invalid_request" });
      expect(refused.saved).toBeUndefined();
    }

    const moved = yield* updateLinear({
      url,
      headers: { Authorization: { secretRef: SecretRef.make("secret-ref:key") } },
      oauth: clearedOAuth,
    });
    expect(moved.saved).toEqual({
      enabled: true,
      transport: {
        type: "http",
        url,
        headers: [{ name: "Authorization", value: "new-secret", sensitive: true }],
        oauth: { clientId: "lin-client" },
      },
    });
  }),
);

it.effect("t3_mcp_server_update refuses an `oauth` switch without a url in a project", () =>
  Effect.gen(function* () {
    const switched = yield* updateLinear({ oauth: { clientId: "lin-client" } }, { projectId });
    expect(switched.result).toMatchObject({ code: "invalid_request" });
    expect(switched.saved).toBeUndefined();
  }),
);

it.effect("t3_mcp_server_update drops stored secrets when the transport changes", () =>
  Effect.gen(function* () {
    const switched = yield* updateLinear({ command: "linear-mcp" });
    expect(switched.saved).toEqual({
      enabled: true,
      transport: { type: "stdio", command: "linear-mcp", args: [], env: [] },
    });
  }),
);

const realSettingsLayer = (policy?: ManagedPolicyDocument) =>
  Settings.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-mcp-update-test-" })),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.orDie,
  );

it.effect.each([
  {
    action: "replace",
    value: { secretRef: SecretRef.make("secret-ref:replacement") },
    expected: [{ name: "Authorization", value: "replacement-secret", sensitive: true }],
  },
  { action: "clear", value: clear, expected: [] },
])(
  "t3_mcp_server_update requires an explicit $action for duplicate stored headers",
  ({ value, expected }) => {
    const settingsLayer = realSettingsLayer();
    const url = storedLinear.transport.url;
    const headers = [
      { name: "authorization", value: "lowercase-secret", sensitive: true },
      { name: "Authorization", value: "uppercase-secret", sensitive: true },
    ];
    return Effect.gen(function* () {
      const settings = yield* Settings.ServerSettingsService;
      const toolkit = yield* EnvironmentToolkit;
      const update = (
        headers?: NonNullable<
          Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"]
        >["headers"],
      ) =>
        toolkit
          .handle("t3_mcp_server_update", {
            name: "linear",
            server: { url, ...(headers === undefined ? {} : { headers }) },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      const saved = (settings: typeof DEFAULT_SERVER_SETTINGS) =>
        settings.mcpServers.linear?.transport;
      yield* settings.updateSettings({
        mcpServers: { linear: { enabled: true, transport: { type: "http", url, headers } } },
      });
      const before = saved(yield* settings.getSettings);
      expect(before).toMatchObject({ headers });

      for (const attempt of [
        undefined,
        { authorization: "" },
        { authorization: { stored: true } },
      ]) {
        const refused = yield* update(attempt);
        expect(refused.at(-1)?.result).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("{ clear: true }"),
        });
        expect(saved(yield* settings.getSettings)).toEqual(before);
      }

      const resolved = yield* update({ Authorization: value });
      expect(resolved.at(-1)?.isFailure).toBe(false);
      expect(saved(yield* settings.getSettings)).toMatchObject({ headers: expected });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              consumeSecret: () => Effect.succeed("replacement-secret"),
              settingsLayer,
            }),
          ),
        ),
      ),
    );
  },
);

it.effect.each([{ scope: "environment" }, { scope: "project" }])(
  "t3_mcp_server_update checks the destination after a concurrent $scope save",
  ({ scope }) =>
    Effect.gen(function* () {
      // Completes when the edit asks to write, after any read it made before the write lock.
      const writes = yield* Ref.make(0);
      const editWriting = yield* Deferred.make<void>();
      const counted = Ref.updateAndGet(writes, (count) => count + 1).pipe(
        Effect.flatMap((count) =>
          count === 2 ? Deferred.succeed(editWriting, undefined) : Effect.void,
        ),
      );
      const settingsLayer = Layer.effect(
        Settings.ServerSettingsService,
        Effect.map(Settings.ServerSettingsService, (real) =>
          Settings.ServerSettingsService.of({
            ...real,
            modifySettings: (build) => counted.pipe(Effect.andThen(real.modifySettings(build))),
            modifyProjectMcpServer: (id, name, build) =>
              counted.pipe(Effect.andThen(real.modifyProjectMcpServer(id, name, build))),
          }),
        ),
      ).pipe(Layer.provide(realSettingsLayer()));
      const oldUrl = "https://mcp.linear.app/mcp";
      const newUrl = "https://mcp.elsewhere.example/mcp";
      const linear = (url: string, token: string) => ({
        enabled: true,
        transport: {
          type: "http" as const,
          url,
          headers: [{ name: "Authorization", value: token, sensitive: true }],
        },
      });
      const patch = (url: string, token: string): ServerSettingsPatch => {
        const servers = { linear: linear(url, token) };
        return scope === "project"
          ? { projectSettingsOverrides: { [projectId]: { mcpServers: servers } } }
          : { mcpServers: servers };
      };
      yield* Effect.gen(function* () {
        const settings = yield* Settings.ServerSettingsService;
        const toolkit = yield* EnvironmentToolkit;
        yield* settings.updateSettings(patch(oldUrl, "old-secret"));
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const repoint = yield* settings
          .modifySettings(() =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(patch(newUrl, "new-secret")),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const edit = yield* toolkit
          .handle("t3_mcp_server_update", {
            ...(scope === "project" ? { projectId } : {}),
            name: "linear",
            server: { url: oldUrl, enabled: false },
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(editWriting);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(repoint);

        expect((yield* Fiber.join(edit)).at(-1)?.result).toMatchObject({ code: "invalid_request" });
        const saved = yield* settings.getSettings;
        const servers =
          scope === "project"
            ? saved.projectSettingsOverrides[projectId]?.mcpServers
            : saved.mcpServers;
        expect(servers?.linear?.transport).toMatchObject({
          url: newUrl,
          headers: [{ name: "Authorization", value: "new-secret" }],
        });
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
            Layer.provideMerge(
              layerEnvironment({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
                settingsLayer,
              }),
            ),
          ),
        ),
      );
    }),
);

it.effect(
  "t3_mcp_server_update refuses contradictory values, an empty project entry and a project repoint",
  () =>
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:key");
      for (const [server, options] of [
        [
          {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: { clear: true, secretRef: ref } },
          },
          {},
        ],
        [
          {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: { clear: true, stored: true } },
          },
          {},
        ],
        [
          { url: "https://mcp.linear.app/mcp", headers: { Authorization: { prefix: "Bearer " } } },
          {},
        ],
        [
          {
            url: "https://mcp.linear.app/mcp",
            oauth: { clientId: "lin-client", clientSecret: { clear: true, secretRef: ref } },
          },
          {},
        ],
        [
          {
            url: "https://mcp.linear.app/mcp",
            headers: { Authorization: { stored: true, secretRef: ref } },
          },
          { projectId },
        ],
        [{}, { projectId }],
        // A project server's saved secrets stay at its url too.
        [{ url: "https://mcp.elsewhere.example/mcp" }, { projectId }],
      ] as const) {
        const refused = yield* updateLinear(server, options);
        expect(refused.result).toMatchObject({ code: "invalid_request" });
        expect(refused.saved).toBeUndefined();
      }
    }),
);

it.effect(
  "t3_mcp_server_update keeps a project's stored overrides when it saves or removes a server",
  () => {
    // A runtime-mode ceiling lowers what settings reads show; the file must keep what was stored.
    const settingsLayer = realSettingsLayer({
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { maxRuntimeMode: "auto-accept-edits" },
    });
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const toolkit = yield* EnvironmentToolkit;
      const update = (
        server: Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"],
      ) =>
        toolkit
          .handle("t3_mcp_server_update", { projectId, name: "docs", server })
          .pipe(Stream.unwrap, Stream.runCollect);
      const overrides = {
        defaultRuntimeMode: "full-access",
        enableAgentBrowserAccess: false,
        defaultAutoPull: false,
        providerInstances: { codex: { enabled: false } },
      };
      const stored = fs
        .readFileString(config.settingsPath)
        .pipe(Effect.map((file) => JSON.parse(file).projectSettingsOverrides[projectId]));
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({ projectSettingsOverrides: { [projectId]: overrides } }),
      );

      yield* update({ command: "docs-mcp" });
      expect(yield* stored).toEqual({
        ...overrides,
        mcpServers: {
          docs: {
            enabled: true,
            transport: { type: "stdio", command: "docs-mcp", args: [], env: [] },
          },
        },
      });

      yield* update(null);
      expect(yield* stored).toEqual({ ...overrides, mcpServers: {} });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              settingsLayer,
            }),
          ),
          Layer.provideMerge(settingsLayer),
        ),
      ),
    );
  },
);

it.effect("t3_mcp_server_update keeps a stored env secret through a real save", () => {
  const settingsLayer = realSettingsLayer();
  const env = (settings: typeof DEFAULT_SERVER_SETTINGS) => {
    const transport = settings.mcpServers.db?.transport;
    return transport?.type === "stdio" ? transport.env : [];
  };
  return Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const toolkit = yield* EnvironmentToolkit;
    const update = (
      server: Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"],
    ) =>
      toolkit
        .handle("t3_mcp_server_update", { name: "db", server })
        .pipe(Stream.unwrap, Stream.runCollect);
    yield* settings.updateSettings({
      mcpServers: {
        db: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "db-mcp",
            args: [],
            env: [{ name: "TOKEN", value: "db-secret", sensitive: true }],
          },
        },
      },
    });

    const saved = [{ name: "TOKEN", value: "db-secret", sensitive: true, valueRedacted: true }];
    yield* update({ command: "db-mcp", enabled: false });
    expect(env(yield* settings.getSettings)).toEqual(saved);

    for (const server of [{ command: "other-mcp" }, { command: "db-mcp", args: ["--other"] }]) {
      const refused = yield* update(server);
      expect(refused.at(-1)?.result).toMatchObject({ code: "invalid_request" });
    }
    expect(env(yield* settings.getSettings)).toEqual(saved);

    yield* update({ command: "db-mcp", env: { token: { clear: true } } });
    expect(env(yield* settings.getSettings)).toEqual(saved);

    yield* update({ command: "db-mcp", env: { TOKEN: { clear: true } } });
    expect(env(yield* settings.getSettings)).toEqual([]);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
        Layer.provideMerge(
          layerEnvironment({
            getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
            settingsLayer,
          }),
        ),
      ),
    ),
  );
});

it.effect.each([{ scope: "environment" }, { scope: "project" }])(
  "t3_mcp_server_update sets, reads, preserves, updates and clears OAuth issuer and tokenEndpoint pins ($scope)",
  ({ scope }) => {
    const settingsLayer = realSettingsLayer();
    const clientRef = SecretRef.make("secret-ref:colab-client");
    const scoped = scope === "project" ? { projectId } : {};
    const url = "https://colab.googleapis.com/mcp";
    const issuer = "https://accounts.google.com";
    const tokenEndpoint = "https://oauth2.googleapis.com/token";
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const update = (
        server: Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"],
      ) =>
        toolkit.handle("t3_mcp_server_update", { ...scoped, name: "colab", server }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)),
        );
      const read = () =>
        toolkit.handle("t3_mcp_servers_read", scoped).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)?.result),
        );

      const created = yield* update({
        url,
        oauth: {
          clientId: "colab-client",
          issuer,
          tokenEndpoint,
          clientSecret: { secretRef: clientRef },
        },
      });
      expect(created?.result).toEqual({
        servers: {
          colab: {
            enabled: true,
            url,
            headers: {},
            oauth: {
              clientId: "colab-client",
              issuer,
              tokenEndpoint,
              clientSecret: { stored: true },
            },
          },
        },
      });
      expect(yield* read()).toEqual(created?.result);

      // Unrelated edit omitting `oauth` preserves pins along with the stored secret.
      const disabled = yield* update({ url, enabled: false });
      expect(disabled?.result).toEqual({
        servers: {
          colab: {
            enabled: false,
            url,
            headers: {},
            oauth: {
              clientId: "colab-client",
              issuer,
              tokenEndpoint,
              clientSecret: { stored: true },
            },
          },
        },
      });

      // Editing `oauth` while omitting `issuer` and `tokenEndpoint` preserves both pins.
      const renamedClient = yield* update({
        url,
        oauth: { clientId: "colab-client-2" },
      });
      expect(renamedClient?.result).toMatchObject({
        servers: {
          colab: {
            oauth: {
              clientId: "colab-client-2",
              issuer,
              tokenEndpoint,
              clientSecret: { stored: true },
            },
          },
        },
      });

      // Updating one pin preserves the other; clearing with "" removes only the cleared pin.
      const updatedIssuer = yield* update({
        url,
        oauth: {
          clientId: "colab-client-2",
          issuer: "https://auth.example.com/tenant",
          tokenEndpoint: "",
        },
      });
      expect(updatedIssuer?.result).toEqual({
        servers: {
          colab: {
            enabled: true,
            url,
            headers: {},
            oauth: {
              clientId: "colab-client-2",
              issuer: "https://auth.example.com/tenant",
              clientSecret: { stored: true },
            },
          },
        },
      });

      // Clearing the remaining pin with whitespace removes it cleanly.
      const clearedAll = yield* update({
        url,
        oauth: { clientId: "colab-client-2", issuer: "   " },
      });
      expect(clearedAll?.result).toEqual({
        servers: {
          colab: {
            enabled: true,
            url,
            headers: {},
            oauth: {
              clientId: "colab-client-2",
              clientSecret: { stored: true },
            },
          },
        },
      });

      // Moving to a new URL does not carry old pins over when omitted.
      yield* update({
        url,
        oauth: { clientId: "colab-client-2", issuer, tokenEndpoint, clientSecret: clear },
      });
      const moved = yield* update({
        url: "https://mcp.other.example/mcp",
        oauth: { clientId: "colab-client-2" },
      });
      expect(moved?.result).toEqual({
        servers: {
          colab: {
            enabled: true,
            url: "https://mcp.other.example/mcp",
            headers: {},
            oauth: { clientId: "colab-client-2" },
          },
        },
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              consumeSecret: (input) =>
                input.ref === clientRef
                  ? Effect.succeed("colab-secret")
                  : Effect.die("unexpected secretRef"),
              settingsLayer,
            }),
          ),
        ),
      ),
    );
  },
);

it.effect(
  "t3_mcp_server_update validates OAuth issuer and tokenEndpoint URLs before consuming secrets",
  () => {
    const clientRef = SecretRef.make("secret-ref:never-consumed");
    let consumed = 0;
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const update = (
        oauth: NonNullable<
          NonNullable<
            Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"]
          >["oauth"]
        >,
      ) =>
        toolkit
          .handle("t3_mcp_server_update", {
            name: "colab",
            server: { url: "https://colab.googleapis.com/mcp", oauth },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((items) => items.at(-1)),
          );

      for (const bad of [
        { clientId: "c", issuer: "http://accounts.google.com" },
        { clientId: "c", tokenEndpoint: "http://oauth2.googleapis.com/token" },
        { clientId: "c", tokenEndpoint: "http://[::ffff:127.0.0.1]:8080/token" },
        { clientId: "c", issuer: "ftp://accounts.google.com" },
        { clientId: "c", tokenEndpoint: "javascript:alert(1)" },
        { clientId: "c", issuer: "not-a-url" },
        { clientId: "c", issuer: "https://user:pass@accounts.google.com" },
        { clientId: "c", tokenEndpoint: "https://user@oauth2.googleapis.com/token" },
        { clientId: "c", issuer: "https://accounts.google.com?foo=bar" },
        { clientId: "c", issuer: "https://accounts.google.com#frag" },
        { clientId: "c", tokenEndpoint: "https://oauth2.googleapis.com/token#frag" },
      ]) {
        const refused = yield* update({ ...bad, clientSecret: { secretRef: clientRef } });
        expect(refused?.result).toMatchObject({ code: "invalid_request" });
      }
      expect(consumed).toBe(0);

      // Sending null for a pin is rejected at schema validation and does not clear anything.
      const nulled = yield* update({ clientId: "c", issuer: null } as never);
      expect(nulled).toMatchObject({
        isFailure: true,
        result: { message: expect.stringContaining('""') },
      });

      // Loopback http:// (IPv4, localhost, IPv6 ::1) matches parseCredentialDestination.
      for (const localPins of [
        {
          issuer: "http://127.0.0.1:8080/issuer",
          tokenEndpoint: "http://localhost:8080/token",
        },
        {
          issuer: "http://[::1]:8080/issuer",
          tokenEndpoint: "http://[::1]:8080/token",
        },
      ]) {
        const local = yield* update({ clientId: "c", ...localPins });
        expect(local?.isFailure).toBe(false);
        expect(local?.result).toMatchObject({
          servers: {
            colab: {
              oauth: { clientId: "c", ...localPins },
            },
          },
        });
      }
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              consumeSecret: () =>
                Effect.sync(() => {
                  consumed += 1;
                  return "secret";
                }),
              updateSettings: (patch) =>
                Effect.succeed({
                  ...DEFAULT_SERVER_SETTINGS,
                  mcpServers: { colab: patch.mcpServers!.colab! },
                }),
            }),
          ),
        ),
      ),
    );
  },
);

it.effect.each([{ scope: "environment" }, { scope: "project" }])(
  "t3_mcp_server_update preserves a secretless OAuth client and pins on same-URL omit and drops them on URL repoint ($scope)",
  ({ scope }) => {
    const settingsLayer = realSettingsLayer();
    const scoped = scope === "project" ? { projectId } : {};
    const url = "https://colab.googleapis.com/mcp";
    const issuer = "https://accounts.google.com";
    const tokenEndpoint = "https://oauth2.googleapis.com/token";
    return Effect.gen(function* () {
      const toolkit = yield* EnvironmentToolkit;
      const update = (
        server: Tool.Parameters<typeof EnvironmentToolkit.tools.t3_mcp_server_update>["server"],
      ) =>
        toolkit.handle("t3_mcp_server_update", { ...scoped, name: "colab", server }).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((items) => items.at(-1)?.result),
        );

      yield* update({
        url,
        oauth: { clientId: "public-client", issuer, tokenEndpoint },
      });

      const disabled = yield* update({ url, enabled: false });
      expect(disabled).toEqual({
        servers: {
          colab: {
            enabled: false,
            url,
            headers: {},
            oauth: { clientId: "public-client", issuer, tokenEndpoint },
          },
        },
      });

      const repointed = yield* update({ url: "https://mcp.other.example/mcp" });
      expect(repointed).toEqual({
        servers: {
          colab: {
            enabled: true,
            url: "https://mcp.other.example/mcp",
            headers: {},
          },
        },
      });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
          Layer.provideMerge(
            layerEnvironment({
              getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
              settingsLayer,
            }),
          ),
        ),
      ),
    );
  },
);
