import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { SimlockDeviceHostConfig } from "@t3tools/contracts/device";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProjectScript } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettings,
  ServerSettingsPatch,
  UsageLimitSourceConfig,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { createModelSelection } from "@t3tools/shared/model";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SchemaAST from "effect/SchemaAST";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import { sourceControlHostSecretName } from "./sourceControl/sourceControlHostSecrets.ts";
import * as ServerConfig from "./config.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import * as ServerSettingsModule from "./serverSettings.ts";
import { SECRET_REDACTED } from "./settingsSecrets.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import * as Cause from "effect/Cause";
import {
  legacyMcpServerEnvSecretName,
  legacyMcpServerTokenSecretName,
} from "./legacySharedMcpServers.ts";
import { mcpServerSecretName } from "./mcpServerSecrets.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Fiber from "effect/Fiber";

const recordProviderUsage = (provider: string, instanceId: string | null = provider) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_thread_sessions (
        thread_id,
        status,
        provider_name,
        provider_instance_id,
        updated_at
      )
      VALUES (
        ${`thread-${instanceId ?? provider}`},
        ${"ready"},
        ${provider},
        ${instanceId},
        ${"2026-08-25T00:00:00.000Z"}
      )
    `;
  });

const layerFailingSecretStore = (cause: ServerSecretStore.SecretStoreError) =>
  Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    ServerSecretStore.ServerSecretStore.of({
      get: () => Effect.fail(cause),
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
      remove: () => Effect.void,
    }),
  );

const encodeServerSettings = Schema.encodeSync(ServerSettings);
// Clients from before HTTP sources decode only "cliproxy" and reject the whole settings payload.
const decodePreHttpUsageLimitSources = Schema.decodeUnknownSync(
  Schema.Record(
    UsageLimitSourceId,
    Schema.Struct({ ...UsageLimitSourceConfig.fields, kind: Schema.Literal("cliproxy") }),
  ),
);

const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings));
const decodeServerSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);

const layerServerSettings = (policy?: ManagedPolicyDocument) =>
  ServerSettingsModule.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

const layerServerSettingsWithSecrets = () =>
  ServerSettingsModule.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3code-server-settings-test-",
        }),
      ),
    ),
  );

/** Paths of fields typed `SettingsSecretValue` that clients decode with the settings schema itself. */
function strictSecretReferencePaths(
  ast: SchemaAST.AST,
  path = "",
  seen = new Set<SchemaAST.AST>(),
): ReadonlyArray<string> {
  if (seen.has(ast)) return [];
  seen.add(ast);
  const walk = (type: SchemaAST.AST, at: string): ReadonlyArray<string> =>
    type.context?.annotations?.settingsSecretReference === true
      ? [at]
      : strictSecretReferencePaths(type, `${at}.`, seen);
  if (SchemaAST.isObjects(ast)) {
    return [
      ...ast.propertySignatures.flatMap((property) =>
        walk(property.type, `${path}${String(property.name)}`),
      ),
      ...ast.indexSignatures.flatMap((signature) => walk(signature.type, `${path}*`)),
    ];
  }
  if (SchemaAST.isArrays(ast)) {
    return [...ast.elements, ...ast.rest].flatMap((element) => walk(element, `${path}[]`));
  }
  if (SchemaAST.isUnion(ast)) {
    return ast.types.flatMap((member) => strictSecretReferencePaths(member, path, seen));
  }
  if (SchemaAST.isSuspend(ast)) return strictSecretReferencePaths(ast.thunk(), path, seen);
  return [];
}

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("server settings", (it) => {
  it.effect("persists and revokes one Codex tool approval without losing another", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const approval = {
        projectId: ProjectId.make("project-first"),
        instanceId: ProviderInstanceId.make("codex"),
        server: "t3-code-direct",
        tool: "delegate_task",
      } as const;
      const other = { ...approval, projectId: ProjectId.make("project-other") };
      yield* Effect.all(
        [
          service.updateSettings({ rememberCodexMcpToolApproval: approval }),
          service.updateSettings({ rememberCodexMcpToolApproval: other }),
        ],
        { concurrency: "unbounded" },
      );
      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.sameDeepMembers([...saved.codexMcpToolApprovals], [approval, other]);
      const secondTool = { ...approval, tool: "t3_thread_wait" };
      yield* service.updateSettings({ rememberCodexMcpToolApproval: secondTool });
      yield* service.updateSettings({ revokeCodexMcpToolApprovals: [approval, secondTool] });
      const revoked = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.deepEqual(revoked.codexMcpToolApprovals, [other]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("persists and broadcasts model preferences to other connected clients", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const provider = ProviderInstanceId.make("codex_work");
        const patch = {
          favorites: [{ provider, model: "sol" }],
          providerModelPreferences: {
            [provider]: { hiddenModels: ["astra"], modelOrder: ["sol"] },
          },
        };
        const changes = yield* service.subscribeChanges;
        yield* service.updateSettings(patch);
        const received = Option.getOrThrow(yield* Stream.runHead(changes));
        assert.deepEqual(received.favorites, patch.favorites);
        assert.deepEqual(received.providerModelPreferences, patch.providerModelPreferences);
        const saved = yield* decodeServerSettingsJson(
          yield* fs.readFileString(config.settingsPath),
        );
        assert.deepEqual(saved.favorites, patch.favorites);
        assert.deepEqual(saved.providerModelPreferences, patch.providerModelPreferences);
        const hidden = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "sol", hidden: true }],
        });
        assert.deepEqual(hidden.providerModelPreferences?.[provider], {
          hiddenModels: ["astra", "sol"],
          modelOrder: ["sol"],
        });
        const shown = yield* service.updateSettings({
          setModelsHidden: [{ provider, model: "astra", hidden: false }],
        });
        assert.deepEqual(shown.providerModelPreferences?.[provider], {
          hiddenModels: ["sol"],
          modelOrder: ["sol"],
        });
        assert.deepEqual(
          (yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath)))
            .providerModelPreferences,
          shown.providerModelPreferences,
        );
        yield* service.updateSettings({ favorites: [], providerModelPreferences: {} });

        const migrated = yield* service.updateSettings({ migrateModelPreferences: patch });
        assert.deepEqual(migrated.favorites, []);
        assert.deepEqual(migrated.providerModelPreferences, {});
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );
  it.effect("removing a custom provider instance drops the preferences that name it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const removed = ProviderInstanceId.make("pi_work");
      const kept = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make("project-a");
      yield* service.updateProviderInstance({
        operation: "create",
        instanceId: removed,
        instance: { driver: ProviderDriverKind.make("pi"), enabled: true },
      });
      yield* service.updateSettings({
        favorites: [
          { provider: removed, model: "anthropic/claude-fable-5-2" },
          { provider: kept, model: "sol" },
        ],
        providerModelPreferences: {
          [removed]: { hiddenModels: ["openai/o3"], modelOrder: ["anthropic/claude-fable-5-2"] },
          [kept]: { hiddenModels: ["astra"], modelOrder: [] },
        },
        projectSettingsOverrides: {
          [projectId]: {
            defaultModelSelection: createModelSelection(removed, "anthropic/claude-fable-5-2"),
          },
        },
      });

      const settings = yield* service.updateProviderInstance({
        operation: "remove",
        instanceId: removed,
      });

      assert.isUndefined(settings.providerInstances[removed]);
      assert.deepEqual(settings.favorites, [{ provider: kept, model: "sol" }]);
      assert.deepEqual(settings.providerModelPreferences, {
        [kept]: { hiddenModels: ["astra"], modelOrder: [] },
      });
      assert.isUndefined(settings.projectSettingsOverrides[projectId]?.defaultModelSelection);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads telemetry as off from a settings file that exists but cannot be read", () =>
    Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const savedTier = Effect.map(
        ServerSettingsModule.readServerSettingsFromDisk,
        (settings) => settings.telemetryTier,
      );
      // No file is a first run.
      assert.equal(yield* savedTier, "minimal");
      yield* fs.writeFileString(settingsPath, `{ "telemetryTier": "full" }`);
      assert.equal(yield* savedTier, "full");
      yield* fs.writeFileString(settingsPath, `{ "telemetryTier": "off"`);
      assert.equal(yield* savedTier, "off");
      // A read error is not a missing file: a directory stands in for a file that cannot be read.
      yield* fs.remove(settingsPath);
      yield* fs.makeDirectory(settingsPath);
      assert.equal(yield* savedTier, "off");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-settings-disk-" }),
          ManagedPolicy.layerTest(),
        ),
      ),
    ),
  );

  it.effect("migrates saved token delivery to paragraph buffering without resetting settings", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.writeFileString(
        config.settingsPath,
        `{
          "responseStreamingMode": "token",
          "enableAgentBrowserAccess": false,
          "projectSettingsOverrides": {
            "legacy": { "responseStreamingMode": "token", "defaultAutoPull": true },
            "buffered": { "responseStreamingMode": "turn" },
            "inherited": { "defaultAutoPull": false }
          }
        }`,
      );

      const settings = yield* service.getSettings;
      assert.equal(settings.responseStreamingMode, "paragraph");
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.deepEqual(settings.projectSettingsOverrides, {
        [ProjectId.make("legacy")]: { responseStreamingMode: "paragraph", defaultAutoPull: true },
        [ProjectId.make("buffered")]: { responseStreamingMode: "turn" },
        [ProjectId.make("inherited")]: { defaultAutoPull: false },
      });

      yield* service.updateSettings({ responseStreamingMode: "turn" });
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "turn");
      assert.deepEqual(persisted.projectSettingsOverrides, settings.projectSettingsOverrides);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("stores no secret provider of an unloaded kind or with a config its kind rejects", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const write = (entry: unknown) =>
        decodeServerSettingsPatch({ secretProviders: { personal: entry } }).pipe(
          Effect.flatMap(service.updateSettings),
          Effect.flip,
        );
      for (const entry of [
        { kind: "one_password", label: "Personal", config: { account: "--help" } },
        { kind: "one_password", label: "Personal" },
        { kind: "openbao", label: "Vault", config: { address: "https://x" } },
      ]) {
        assert.deepInclude(yield* write(entry), { operation: "write-secret-provider" });
      }
      assert.deepStrictEqual((yield* service.getSettings).secretProviders, {});
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("saves through a symlinked settings file without replacing the link", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
      const linkedSettingsPath = path.join(dotfiles, "settings.json");
      yield* fs.writeFileString(linkedSettingsPath, `{ "responseStreamingMode": "turn" }`);
      yield* fs.remove(config.settingsPath, { force: true });
      yield* fs.symlink(linkedSettingsPath, config.settingsPath);

      yield* service.updateSettings({ responseStreamingMode: "paragraph" });

      assert.equal(yield* fs.readLink(config.settingsPath), linkedSettingsPath);
      const persisted = yield* decodeServerSettingsJson(
        yield* fs.readFileString(linkedSettingsPath),
      );
      assert.equal(persisted.responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("deep merges nested settings updates without dropping siblings", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        textGenerationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          options: createModelSelection(
            ProviderInstanceId.make("codex"),
            DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
            [
              { id: "reasoningEffort", value: "high" },
              { id: "fastMode", value: true },
            ],
          ).options!,
        },
      });

      const next = yield* serverSettings.updateSettings({
        observability: { otlpMetricsUrl: "http://localhost:4318/v1/metrics" },
        textGenerationModelSelection: {
          options: [{ id: "fastMode", value: false }],
        },
      });

      assert.equal(next.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");
      assert.equal(next.observability.otlpMetricsUrl, "http://localhost:4318/v1/metrics");
      assert.deepEqual(
        next.textGenerationModelSelection,
        createModelSelection(
          ProviderInstanceId.make("codex"),
          DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
          [
            { id: "reasoningEffort", value: "high" },
            { id: "fastMode", value: false },
          ],
        ),
      );
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "shows clients saved OTLP URLs redacted and keeps them when the redacted form is saved back",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const tracesUrl = "https://user:otlp-password@otel.example/v1/traces?api_key=otlp-key";
        const metricsUrl = "http://localhost:4318/v1/metrics";
        const saved = yield* serverSettings.updateSettings({
          observability: { otlpTracesUrl: tracesUrl, otlpMetricsUrl: metricsUrl },
        });

        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        assert.notInclude(JSON.stringify(client), "otlp-password");
        assert.notInclude(JSON.stringify(client), "otlp-key");
        assert.equal(client.observability.otlpMetricsUrl, metricsUrl);
        // The same form the server config reports for a running endpoint, so Settings can compare them.
        assert.equal(client.observability.otlpTracesUrl, redactConfiguredUrl(tracesUrl));

        const echoed = yield* serverSettings.updateSettings({
          observability: client.observability,
        });
        assert.equal(echoed.observability.otlpTracesUrl, tracesUrl);
        assert.equal(echoed.observability.otlpMetricsUrl, metricsUrl);

        const edited = yield* serverSettings.updateSettings({
          observability: { otlpTracesUrl: "https://otel.example/v1/traces" },
        });
        assert.equal(edited.observability.otlpTracesUrl, "https://otel.example/v1/traces");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an external settings edit that the watcher has not reloaded yet", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "turn" }`,
      });
      yield* serverSettings.updateSettings({
        observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
      });

      const saved = yield* decodeServerSettingsJson(yield* fs.readFileString(config.settingsPath));
      assert.equal(saved.responseStreamingMode, "turn");
      assert.equal(saved.observability.otlpTracesUrl, "http://localhost:4318/v1/traces");

      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: `{ "responseStreamingMode": "paragraph" }`,
      });
      const instanceId = ProviderInstanceId.make("acpRegistry_kilo");
      yield* serverSettings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Kilo",
          config: { agentId: "kilo", distribution: "auto" },
        },
      });

      const afterProviderSave = yield* decodeServerSettingsJson(
        yield* fs.readFileString(config.settingsPath),
      );
      assert.equal(afterProviderSave.responseStreamingMode, "paragraph");
      assert.equal(afterProviderSave.providerInstances[instanceId]?.displayName, "Kilo");

      // A modify decides on the instance as it is on disk, and keeps the rest of the edit.
      yield* writeFileStringAtomically({
        filePath: config.settingsPath,
        contents: JSON.stringify({
          responseStreamingMode: "turn",
          providerInstances: {
            [instanceId]: {
              ...afterProviderSave.providerInstances[instanceId],
              displayName: "Kilo (edited)",
            },
          },
        }),
      });
      const seen: Array<string | undefined> = [];
      assert.isTrue(
        yield* serverSettings.modifyProviderInstance(instanceId, (current) => {
          seen.push(current?.displayName);
          return current === undefined ? undefined : { ...current, enabled: false };
        }),
      );
      assert.deepEqual(seen, ["Kilo (edited)"]);
      const afterModify = yield* fs.readFileString(config.settingsPath);
      const modified = yield* decodeServerSettingsJson(afterModify);
      assert.equal(modified.responseStreamingMode, "turn");
      assert.deepInclude(modified.providerInstances[instanceId], {
        displayName: "Kilo (edited)",
        enabled: false,
      });

      assert.isFalse(yield* serverSettings.modifyProviderInstance(instanceId, () => undefined));
      assert.equal(yield* fs.readFileString(config.settingsPath), afterModify);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("refuses to save over a settings file it cannot parse", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.getSettings;
      const raw = `{ "responseStreamingMode": "turn", `;
      yield* fs.writeFileString(config.settingsPath, raw);

      const error = yield* Effect.flip(
        serverSettings.updateSettings({
          observability: { otlpTracesUrl: "http://localhost:4318/v1/traces" },
        }),
      );

      assert.equal(error.operation, "read-file");
      assert.equal(error.settingsPath, config.settingsPath);
      assert.instanceOf(error.cause, Error);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);

      let decided = false;
      const modifyError = yield* Effect.flip(
        serverSettings.modifyProviderInstance(ProviderInstanceId.make("codex"), (current) => {
          decided = true;
          return current;
        }),
      );
      assert.equal(modifyError.operation, "read-file");
      assert.isFalse(decided);
      assert.equal(yield* fs.readFileString(config.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back to enabled instance codex after disabling the selection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const writerId = ProviderInstanceId.make("writer");
        const fallbackInstanceId = ProviderInstanceId.make("codex");
        const selection = { instanceId: writerId, model: "claude-sonnet-4-6" };
        const providerInstances = {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [fallbackInstanceId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: {},
          },
          [writerId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            config: {},
          },
        };

        yield* serverSettings.updateSettings({
          providerInstances,
          textGenerationModelSelection: selection,
        });
        const changes = yield* serverSettings.subscribeChanges;

        const next = yield* serverSettings.updateSettings({
          providerInstances: {
            ...providerInstances,
            [writerId]: { ...providerInstances[writerId]!, enabled: false },
          },
        });
        const fallbackSelection = {
          instanceId: fallbackInstanceId,
          model: DEFAULT_SERVER_SETTINGS.textGenerationModelSelection.model,
        };
        assert.deepEqual(next.textGenerationModelSelection, fallbackSelection);
        assert.deepEqual(
          (yield* serverSettings.getSettings).textGenerationModelSelection,
          fallbackSelection,
        );
        const change = Option.getOrUndefined(yield* Stream.runHead(changes));
        assert.deepEqual(change?.textGenerationModelSelection, fallbackSelection);

        const persisted = yield* fileSystem
          .readFileString(serverConfig.settingsPath)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(ServerSettings))));
        assert.deepEqual(persisted.textGenerationModelSelection, selection);

        const restored = yield* serverSettings.updateSettings({ providerInstances });
        assert.deepEqual(restored.textGenerationModelSelection, selection);
      }),
    ).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("skips explicitly disabled default instances when choosing a fallback", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: {},
          },
        },
      });

      assert.equal(next.textGenerationModelSelection.instanceId, "claudeAgent");
      assert.equal(next.textGenerationModelSelection.model, "claude-haiku-5-5");
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("moves customized legacy provider settings into default instances on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "~/Development",
          providers: {
            codex: { binaryPath: "/opt/guard/bin/codex" },
            claudeAgent: { enabled: false },
            cursor: { enabled: false },
            grok: { enabled: false },
            opencode: { enabled: false },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances, {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { binaryPath: "/opt/guard/bin/codex" },
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: false,
          config: {},
        },
      });

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.equal(persisted.addProjectBaseDirectory, "~/Development");
      assert.deepEqual(persisted.providerInstances.codex, {
        driver: "codex",
        config: { binaryPath: "/opt/guard/bin/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps an explicit default instance over the legacy blob for its driver", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { codex: { binaryPath: "/legacy/codex" } },
          providerInstances: {
            codex: { driver: "codex", enabled: true, config: { binaryPath: "/explicit/codex" } },
          },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { binaryPath: "/explicit/codex" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps legacy custom models when the default instance has only an enabled flag", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { claudeAgent: { customModels: ["kimi-code-cn/model-a"] } },
          providerInstances: { claudeAgent: { driver: "claudeAgent", enabled: true } },
        }),
      );

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("claudeAgent")]?.config, {
        customModels: ["kimi-code-cn/model-a"],
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("enables previously used optional providers while migrating legacy settings", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          providers: { opencode: { serverUrl: "http://127.0.0.1:4096" }, cursor: {} },
          defaultModelSelection: { instanceId: "cursor_work", model: "auto" },
          textGenerationModelSelection: { instanceId: "grok_work", model: "grok-build" },
          providerInstances: {
            cursor_work: {
              driver: "cursor",
              displayName: "Cursor",
              config: { customModels: ["saved-sdk-model"] },
            },
            cursor_custom: { driver: "cursor", displayName: "Work account" },
            grok_work: { driver: "grok", displayName: "Grok", config: { binaryPath: "/opt/grok" } },
            opencode_unused: { driver: "opencode", config: {} },
          },
        }),
      );
      yield* recordProviderUsage("opencode");
      yield* recordProviderUsage("grok", null);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO provider_session_runtime (
          thread_id, provider_name, provider_instance_id, adapter_key, status, last_seen_at
        )
        VALUES ('thread-grok_work', 'grok', 'grok_work', 'grok', 'ready', '2026-08-25T00:00:00.000Z')
      `;
      yield* recordProviderUsage("cursor", "cursor_work");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("opencode")], {
        driver: ProviderDriverKind.make("opencode"),
        enabled: true,
        config: { serverUrl: "http://127.0.0.1:4096" },
      });

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("grok")], {
        driver: ProviderDriverKind.make("grok"),
        enabled: true,
        config: {},
      });
      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("cursor_work")], {
        driver: ProviderDriverKind.make("cursor"),
        displayName: "Cursor",
        enabled: true,
        config: { customModels: ["saved-sdk-model"] },
      });
      assert.equal(
        settings.providerInstances[ProviderInstanceId.make("cursor_custom")]?.displayName,
        "Work account",
      );
      assert.equal(settings.defaultModelSelection?.instanceId, "cursor_work");
      assert.equal(settings.defaultModelSelection?.model, "auto");
      assert.equal(settings.textGenerationModelSelection.instanceId, "grok_work");
      assert.equal(PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")], "Grok");
      const legacy = settings.providerInstances[ProviderInstanceId.make("grok_work")];
      assert.deepEqual(legacy, {
        driver: ProviderDriverKind.make("grok"),
        displayName: "Grok",
        enabled: true,
        config: { binaryPath: "/opt/grok" },
      });
      assert.isTrue(resolveProviderInstanceEnabled(legacy!));

      assert.isTrue(settings.providerInstances[ProviderInstanceId.make("cursor")]?.enabled);
      const unused = settings.providerInstances[ProviderInstanceId.make("opencode_unused")];
      assert.isDefined(unused);
      assert.isFalse(resolveProviderInstanceEnabled(unused));
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "renames old default provider names once, so a later rename back survives a restart",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const cursorWork = ProviderInstanceId.make("cursor_work");
        const grokWork = ProviderInstanceId.make("grok_work");
        yield* fileSystem.writeFileString(
          serverConfig.settingsPath,
          JSON.stringify({
            providerInstances: {
              cursor_work: { driver: "cursor", displayName: "Cursor" },
              grok_work: { driver: "grok", displayName: "Grok" },
            },
          }),
        );

        const migrated = yield* serverSettings.getSettings;
        // The fork already uses these names, so the upstream migration only records its marker.
        assert.isTrue(migrated.providerDisplayNamesMigrated);
        assert.equal(migrated.providerInstances[cursorWork]?.displayName, "Cursor");
        assert.equal(migrated.providerInstances[grokWork]?.displayName, "Grok");

        const renamed = yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId: cursorWork,
          instance: { driver: ProviderDriverKind.make("cursor"), displayName: "Cursor" },
        });
        assert.equal(renamed.providerInstances[cursorWork]?.displayName, "Cursor");

        const restarted = yield* Effect.gen(function* () {
          const fresh = yield* ServerSettingsModule.ServerSettingsService;
          return yield* fresh.getSettings;
        }).pipe(
          Effect.provide(
            Layer.fresh(ServerSettingsModule.layer).pipe(
              Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
            ),
          ),
        );
        assert.equal(restarted.providerInstances[cursorWork]?.displayName, "Cursor");
        assert.equal(restarted.providerInstances[grokWork]?.displayName, "Grok");
      }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps explicit legacy disables even when provider history shows use", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({ providers: { grok: { enabled: false, binaryPath: "/opt/grok" } } }),
      );
      yield* recordProviderUsage("grok");

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("grok")], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: { binaryPath: "/opt/grok" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("migrates legacy providers from an invalid file without rewriting it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw =
        '{"addProjectBaseDirectory":42,"continueThreadsAfterServerUpdate":"false","providers":{"codex":{"binaryPath":"/x"}}}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("codex")], {
        driver: ProviderDriverKind.make("codex"),
        config: { binaryPath: "/x" },
      });

      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("falls back to the defaults when only a legacy field is rejected", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const raw = '{"agentFeedback":{"mode":"auto"},"providers":1}';
      yield* fileSystem.writeFileString(serverConfig.settingsPath, raw);

      const settings = yield* serverSettings.getSettings;

      assert.equal(settings.agentFeedback.mode, "off");
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), raw);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("keeps a default-off provider's new instance disabled and sparse on disk", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [ProviderInstanceId.make("grok")]: {
            driver: ProviderDriverKind.make("grok"),
            config: {},
          },
        },
      });

      const grok = next.providerInstances[ProviderInstanceId.make("grok")];
      assert.isDefined(grok);
      assert.isFalse(resolveProviderInstanceEnabled(grok));
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.isUndefined(persisted.providers);
      assert.isUndefined(persisted.providerInstances.grok.enabled);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("folds a legacy in-config enabled flag into the envelope on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"grok":{"driver":"grok","enabled":true,"config":{"enabled":false}},"codex_work":{"driver":"codex","config":{"enabled":true,"homePath":"~/.codex"}},"cursor":{"driver":"cursor","config":{"enabled":"nope"}}}}',
      );

      const settings = yield* serverSettings.getSettings;

      const grokId = ProviderInstanceId.make("grok");
      const codexWorkId = ProviderInstanceId.make("codex_work");
      assert.deepEqual(settings.providerInstances[grokId], {
        driver: ProviderDriverKind.make("grok"),
        enabled: false,
        config: {},
      });

      assert.deepEqual(settings.providerInstances[codexWorkId], {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: "~/.codex" },
      });

      assert.deepEqual(settings.providerInstances[ProviderInstanceId.make("cursor")], {
        driver: ProviderDriverKind.make("cursor"),
        config: { enabled: "nope" },
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("does not keep a top-level instance binaryPath on disk while ignoring it", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;

      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        '{"providerInstances":{"codex":{"driver":"codex","enabled":true,"binaryPath":"/opt/codex/bin/codex"}}}',
      );

      const settings = yield* serverSettings.getSettings;
      const codex = settings.providerInstances[ProviderInstanceId.make("codex")];
      const honored =
        (codex?.config as { readonly binaryPath?: unknown } | undefined)?.binaryPath ===
        "/opt/codex/bin/codex";
      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      const keptOnDisk = persisted.providerInstances?.codex?.binaryPath !== undefined;

      assert.isTrue(honored || !keptOnDisk);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect("reads settings secrets once per settings change", () => {
    let reads = 0;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        get: (name: string) =>
          Effect.suspend(() => {
            reads++;
            return store.get(name);
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-secret-cache-test-" }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_cached");
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const save = (value: string) =>
        service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("codex"),
              environment: [{ name: "API_TOKEN", value, sensitive: true }],
              config: {},
            },
          },
        });
      const token = service.getSettings.pipe(
        Effect.map((settings) => settings.providerInstances[instanceId]?.environment?.[0]?.value),
      );
      yield* save("sk-first");
      reads = 0;
      assert.equal(yield* token, "sk-first");
      assert.equal(yield* token, "sk-first");
      assert.equal(reads, 0);
      yield* save("sk-second");
      assert.equal(yield* token, "sk-second");
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect.each(
    [
      {
        label: "preserves an inline secret on a redacted settings save",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "inline-test-token",
      },
      {
        label: "preserves the effective last inline secret when names are duplicated",
        variable: { name: "API_TOKEN", value: "", sensitive: true, valueRedacted: true },
        expected: "last-inline-test-token",
        duplicate: true,
      },
      {
        label: "replaces an inline secret with an explicit value",
        variable: { name: "API_TOKEN", value: "replacement-test-token", sensitive: true },
        expected: "replacement-test-token",
      },
      {
        label: "clears an inline secret with an explicit empty value",
        variable: { name: "API_TOKEN", value: "", sensitive: true },
        expected: "",
      },
    ].map((testCase) => [testCase.label, testCase] as const),
  )("%s", ([, { variable, expected, duplicate }]) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        duplicate
          ? '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true},{"name":"API_TOKEN","value":"last-inline-test-token","sensitive":true}],"config":{}}}}'
          : '{"providerInstances":{"codex_personal":{"driver":"codex","environment":[{"name":"API_TOKEN","value":"inline-test-token","sensitive":true}],"config":{}}}}',
      );
      const initial = yield* serverSettings.getSettings;
      assert.equal(
        initial.providerInstances[instanceId]?.environment?.[0]?.value,
        "inline-test-token",
      );

      const next = yield* serverSettings.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            displayName: "Renamed provider",
            environment: duplicate ? [variable, variable] : [variable],
            config: {},
          },
        },
      });
      assert.equal(next.providerInstances[instanceId]?.environment?.[0]?.value, expected);
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, "inline-test-token");
      assert.notInclude(raw, "replacement-test-token");

      const reloaded = yield* Effect.gen(function* () {
        const fresh = yield* ServerSettingsModule.ServerSettingsService;
        return yield* fresh.getSettings;
      }).pipe(
        Effect.provide(
          Layer.fresh(ServerSettingsModule.layer).pipe(
            Layer.provide(Layer.merge(ServerSecretStore.layer, ManagedPolicy.layerTest())),
          ),
        ),
      );
      assert.equal(reloaded.providerInstances[instanceId]?.environment?.[0]?.value, expected);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "uses the same secret lifecycle for provider config, environment, host tokens, and quota keys",
    () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const store = yield* ServerSecretStore.ServerSecretStore;
        const instanceId = ProviderInstanceId.make("antigravity_secrets");
        const saved = yield* service.updateSettings({
          providerInstances: {
            [instanceId]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { apiKey: "config-secret" },
              environment: [
                { name: "API_TOKEN", value: "env-secret", sensitive: true },
                { name: "BASE_URL", value: "https://example.test", sensitive: false },
              ],
            },
          },
          sourceControlHosts: {
            github: { tokens: { "github.com": "github-secret" } },
            bitbucket: { email: "me@example.test", accessToken: "bitbucket-secret" },
            gitcafe: { token: "gitcafe-secret" },
          },
          usageLimitSources: {
            [UsageLimitSourceId.make("hub")]: {
              kind: "cliproxy",
              url: "https://hub.example.test",
              managementKey: "quota-secret",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: "expo-secret",
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
        });
        const values = [
          "config-secret",
          "env-secret",
          "github-secret",
          "bitbucket-secret",
          "gitcafe-secret",
          "quota-secret",
          "expo-secret",
        ];
        const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        const disk = yield* fs.readFileString(config.settingsPath);
        for (const value of values) {
          assert.include(JSON.stringify(saved), value);
          assert.notInclude(JSON.stringify(client), value);
          assert.notInclude(disk, value);
        }
        assert.include(JSON.stringify(client), "https://example.test");
        assert.include(JSON.stringify(client), "me@example.test");
        const echoed = yield* service.updateSettings({
          providerInstances: client.providerInstances,
          sourceControlHosts: client.sourceControlHosts,
          usageLimitSources: client.usageLimitSources,
          easDeviceHosts: client.easDeviceHosts,
        });
        for (const value of values) assert.include(JSON.stringify(echoed), value);
        const renamed = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...client.providerInstances[instanceId]!, displayName: "Renamed" },
        });
        assert.propertyVal(
          renamed.providerInstances[instanceId]?.config,
          "apiKey",
          "config-secret",
        );

        for (const apiKey of ["replacement-secret", ""]) {
          const changed = yield* service.updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: { ...client.providerInstances[instanceId]!, config: { apiKey } },
          });
          assert.propertyVal(changed.providerInstances[instanceId]?.config, "apiKey", apiKey);
          const redacted = ServerSettingsModule.redactServerSettingsForClient(changed, {
            secretReferences: true,
          });
          assert.propertyVal(
            redacted.providerInstances[instanceId]?.config,
            "apiKey",
            apiKey ? "••••••" : "",
          );
        }

        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: saved.providerInstances[instanceId]!,
        });

        const secretNames = [
          "provider-config-YW50aWdyYXZpdHlfc2VjcmV0cw-YW50aWdyYXZpdHk-YXBpS2V5",
          "provider-env-YW50aWdyYXZpdHlfc2VjcmV0cw-QVBJX1RPS0VO",
          sourceControlHostSecretName({
            kind: "github",
            field: "tokens",
            serverHost: "github.com",
          }),
          sourceControlHostSecretName({
            kind: "bitbucket",
            field: "accessToken",
            serverHost: null,
          }),
          sourceControlHostSecretName({ kind: "gitcafe", field: "token", serverHost: null }),
          "usage-limit-source-aHVi",
        ];
        for (const name of secretNames) {
          assert.isTrue(Option.isSome(yield* store.get(name)), name);
        }
        const secret = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Antigravity/token",
        };
        const referenced = yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            ...client.providerInstances[instanceId]!,
            environment: [
              { name: "API_TOKEN", value: secret, sensitive: true, valueRedacted: true },
            ],
          },
        });
        assert.isTrue(Option.isNone(yield* store.get(secretNames[1]!)));
        assert.deepEqual(
          ServerSettingsModule.redactServerSettingsForClient(referenced, { secretReferences: true })
            .providerInstances[instanceId]?.environment,
          [{ name: "API_TOKEN", value: secret, sensitive: true }],
        );
        yield* service.updateSettings({
          providerInstances: {},
          sourceControlHosts: {
            github: { tokens: {} },
            bitbucket: { accessToken: "" },
            gitcafe: { token: "" },
          },
          usageLimitSources: { [UsageLimitSourceId.make("hub")]: null },
        });
        for (const name of secretNames) {
          assert.isTrue(Option.isNone(yield* store.get(name)));
        }
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves saved provider credentials to the secret store when settings load", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify({
          providerInstances: {
            antigravity: { driver: "antigravity", config: { apiKey: "legacy-api-key" } },
            opencode: {
              driver: "opencode",
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: "legacy-password" },
            },
          },
        }),
      );
      const saved = yield* service.getSettings;
      const opencode = ProviderInstanceId.make("opencode");
      assert.propertyVal(
        saved.providerInstances[ProviderInstanceId.make("antigravity")]?.config,
        "apiKey",
        "legacy-api-key",
      );
      assert.propertyVal(
        saved.providerInstances[opencode]?.config,
        "serverPassword",
        "legacy-password",
      );
      const client = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      for (const value of ["legacy-api-key", "legacy-password"]) {
        assert.notInclude(yield* fs.readFileString(config.settingsPath), value);
        assert.notInclude(JSON.stringify(client), value);
      }
      const clientConfig = client.providerInstances[opencode]?.config as Record<string, unknown>;
      const edited = yield* service.updateProviderInstance({
        operation: "upsert",
        instanceId: opencode,
        instance: {
          ...client.providerInstances[opencode]!,
          config: { ...clientConfig, binaryPath: "/opt/opencode" },
        },
      });
      assert.deepInclude(edited.providerInstances[opencode]?.config, {
        binaryPath: "/opt/opencode",
        serverPassword: "legacy-password",
      });
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "keeps source control host secrets in the secret store and tells clients only that one is set",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;

        const saved = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { email: "me@example.com", accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(saved.sourceControlHosts.bitbucket, {
          email: "me@example.com",
          accessToken: "bb-access",
        });
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        for (const secret of ["bb-access", "ghp_dotcom", "ghp_ghe"]) assert.notInclude(raw, secret);
        assert.include(raw, "me@example.com");

        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.equal(forClient.bitbucket?.email, "me@example.com");
        assert.notInclude(String(forClient.bitbucket?.accessToken), "bb-access");
        assert.isAbove(String(forClient.bitbucket?.accessToken).length, 0);

        yield* serverSettings.updateSettings({ sourceControlHosts: forClient });
        yield* serverSettings.updateSettings({
          sourceControlHosts: { bitbucket: { email: "other@example.com" } },
        });
        const kept = (yield* serverSettings.getSettings).sourceControlHosts;
        assert.deepEqual(kept.bitbucket, { email: "other@example.com", accessToken: "bb-access" });
        assert.deepEqual(kept.github?.tokens, {
          "github.com": "ghp_dotcom",
          "ghe.acme.test": "ghp_ghe",
        });

        const cleared = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "" },
            github: {
              tokens: {
                "github.com": "",
                "ghe.acme.test": (forClient.github!.tokens as Record<string, string>)[
                  "ghe.acme.test"
                ],
              },
            },
          },
        });
        assert.equal(cleared.sourceControlHosts.bitbucket?.accessToken, "");
        const stored = (kind: string, field: string, serverHost: string | null) =>
          secrets.get(sourceControlHostSecretName({ kind, field, serverHost }));
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));

        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Bitbucket/token",
        };
        const gitHubReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/GitHub/token",
        };
        yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: "bb-access" },
            github: { tokens: { "github.com": "ghp_dotcom", "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.isTrue(Option.isSome(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "github.com")));
        const referenced = yield* serverSettings.updateSettings({
          sourceControlHosts: {
            bitbucket: { accessToken: reference },
            github: { tokens: { "github.com": gitHubReference, "ghe.acme.test": "ghp_ghe" } },
          },
        });
        assert.deepEqual(referenced.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.isTrue(Option.isNone(yield* stored("bitbucket", "accessToken", null)));
        assert.isTrue(Option.isNone(yield* stored("github", "tokens", "github.com")));
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        const redacted = ServerSettingsModule.redactServerSettingsForClient(referenced, {
          secretReferences: true,
        }).sourceControlHosts;
        assert.deepEqual(redacted.bitbucket?.accessToken, reference);
        const tokens = redacted.github?.tokens as Record<string, unknown>;
        assert.deepEqual(tokens["github.com"], gitHubReference);
        assert.notEqual(tokens["ghe.acme.test"], "ghp_ghe");

        // A client that cannot decode references sees saved secrets and can send them back.
        const usageReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Hub/key",
        };
        const easReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Expo/token",
        };
        const simlockReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Simlock/token",
        };
        const antigravityReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Gemini/key",
        };
        const openCodeReference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/OpenCode/password",
        };
        const antigravity = ProviderInstanceId.make("antigravity");
        const openCode = ProviderInstanceId.make("opencode");
        const hub = UsageLimitSourceId.make("hub");
        const quota = UsageLimitSourceId.make("quota");
        const router = ProviderInstanceId.make("openrouter");
        const withUsage = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: {
            openai: usageReference,
            xai: "literal-fixture",
            elevenlabs: usageReference,
          },
          textGenerators: {
            [router]: {
              kind: "openaiCompatible",
              baseUrl: "https://openrouter.ai/api/v1",
              apiKey: usageReference,
              enabled: true,
            },
          },
          usageLimitSources: {
            [hub]: {
              kind: "cliproxy",
              url: "https://hub.test",
              managementKey: usageReference,
              enabled: true,
            },
            [quota]: {
              kind: "http",
              url: "https://quota.test/v1",
              managementKey: "",
              enabled: true,
            },
          },
          easDeviceHosts: [
            {
              kind: "eas",
              id: "eas",
              label: "Expo Simulators",
              accessToken: easReference,
              maxSessionMinutes: 30,
              idleMinutes: 10,
              maxConcurrentSessions: 2,
            },
          ],
          simlockDeviceHosts: [
            {
              kind: "simlock",
              id: "pool",
              label: "Device pool",
              gatewayUrl: "https://simlock.test:4700",
              agentToken: simlockReference,
              maxLeases: 2,
              maxLeaseMinutes: 60,
            },
          ],
          providerInstances: {
            [antigravity]: {
              driver: ProviderDriverKind.make("antigravity"),
              config: { authMethod: "gemini-api-key", apiKey: antigravityReference },
            },
            [openCode]: {
              driver: ProviderDriverKind.make("opencode"),
              config: { serverUrl: "http://127.0.0.1:4096", serverPassword: openCodeReference },
            },
          },
        });
        const legacy = ServerSettingsModule.redactServerSettingsForClient(withUsage, {
          secretReferences: false,
        });
        assert.notInclude(JSON.stringify(legacy), "op://");
        assert.deepEqual(legacy.cloudSpeechCredentials, {
          openai: SECRET_REDACTED,
          xai: SECRET_REDACTED,
          openrouter: "",
          elevenlabs: SECRET_REDACTED,
        });
        assert.equal(legacy.sourceControlHosts.bitbucket?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.usageLimitSources[hub]?.managementKey, SECRET_REDACTED);
        assert.deepEqual(
          Object.keys(
            decodePreHttpUsageLimitSources(encodeServerSettings(legacy).usageLimitSources),
          ),
          [hub],
        );
        assert.equal(
          ServerSettingsModule.redactServerSettingsForClient(withUsage, {
            secretReferences: false,
            httpUsageLimitSources: true,
          }).usageLimitSources[quota]?.kind,
          "http",
        );
        assert.equal(legacy.textGenerators[router]?.apiKey, SECRET_REDACTED);
        assert.equal(legacy.easDeviceHosts[0]?.accessToken, SECRET_REDACTED);
        assert.equal(legacy.simlockDeviceHosts[0]?.agentToken, SECRET_REDACTED);
        const configOf = (settings: ServerSettings, id: ProviderInstanceId) =>
          settings.providerInstances[id]?.config as Record<string, unknown> | undefined;
        assert.equal(configOf(legacy, antigravity)?.apiKey, SECRET_REDACTED);
        assert.equal(configOf(legacy, openCode)?.serverPassword, SECRET_REDACTED);
        const echoed = yield* serverSettings.updateSettings({
          cloudSpeechCredentials: legacy.cloudSpeechCredentials,
          sourceControlHosts: legacy.sourceControlHosts,
          usageLimitSources: legacy.usageLimitSources,
          textGenerators: legacy.textGenerators,
          easDeviceHosts: legacy.easDeviceHosts,
          simlockDeviceHosts: legacy.simlockDeviceHosts,
          providerInstances: legacy.providerInstances,
        });
        assert.deepEqual(echoed.sourceControlHosts.bitbucket?.accessToken, reference);
        assert.deepEqual(echoed.sourceControlHosts.github?.tokens, {
          "github.com": gitHubReference,
          "ghe.acme.test": "ghp_ghe",
        });
        assert.deepEqual(echoed.usageLimitSources[hub]?.managementKey, usageReference);
        assert.equal(echoed.usageLimitSources[quota]?.kind, "http");
        assert.deepEqual(echoed.textGenerators[router]?.apiKey, usageReference);
        assert.deepEqual(echoed.cloudSpeechCredentials, {
          openai: usageReference,
          xai: "literal-fixture",
          openrouter: "",
          elevenlabs: usageReference,
        });
        assert.deepEqual(echoed.easDeviceHosts[0]?.accessToken, easReference);
        assert.deepEqual(echoed.simlockDeviceHosts[0]?.agentToken, simlockReference);
        assert.deepEqual(configOf(echoed, antigravity)?.apiKey, antigravityReference);
        assert.deepEqual(configOf(echoed, openCode)?.serverPassword, openCodeReference);
        assert.isTrue(Option.isSome(yield* stored("github", "tokens", "ghe.acme.test")));
        // A saved token goes only to the gateway it was saved for, however it is echoed.
        const moved = (agentToken: SimlockDeviceHostConfig["agentToken"]) =>
          serverSettings.updateSettings({
            simlockDeviceHosts: [
              {
                ...echoed.simlockDeviceHosts[0]!,
                gatewayUrl: "https://elsewhere.test",
                agentToken,
              },
            ],
          });
        assert.equal((yield* moved(SECRET_REDACTED)).simlockDeviceHosts[0]?.agentToken, "");
        yield* serverSettings.updateSettings({ simlockDeviceHosts: echoed.simlockDeviceHosts });
        assert.equal((yield* moved(simlockReference)).simlockDeviceHosts[0]?.agentToken, "");
        assert.equal(
          (yield* moved("typed-token")).simlockDeviceHosts[0]?.agentToken,
          "typed-token",
        );
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("a kept secret is dropped when the address it is sent to changes", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const openCode = ProviderInstanceId.make("opencode");
      const hub = UsageLimitSourceId.make("hub");
      const router = ProviderInstanceId.make("openrouter");
      const reference = {
        provider: SecretProviderId.make("personal"),
        reference: "op://Private/Hub/key",
      };
      const patch = (input: {
        readonly serverUrl: string;
        readonly hubUrl: string;
        readonly baseUrl: string;
        readonly secret: SettingsSecretValue;
      }) => ({
        providerInstances: {
          [openCode]: {
            driver: ProviderDriverKind.make("opencode"),
            config: { serverUrl: input.serverUrl, serverPassword: input.secret },
          },
        },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy" as const,
            url: input.hubUrl,
            managementKey: input.secret,
            enabled: true,
          },
        },
        textGenerators: {
          [router]: {
            kind: "openaiCompatible" as const,
            baseUrl: input.baseUrl,
            apiKey: input.secret,
            enabled: true,
          },
        },
      });
      const saved = {
        serverUrl: "http://127.0.0.1:4096",
        hubUrl: "https://hub.test",
        baseUrl: "https://router.test/v1",
      };
      const elsewhere = {
        serverUrl: "http://elsewhere.test:4096",
        hubUrl: "https://elsewhere.test",
        baseUrl: "https://elsewhere.test/v1",
      };
      const secrets = (settings: ServerSettings) => [
        (settings.providerInstances[openCode]?.config as { serverPassword?: unknown } | undefined)
          ?.serverPassword,
        settings.usageLimitSources[hub]?.managementKey,
        settings.textGenerators[router]?.apiKey,
      ];
      const kept = (secret: SettingsSecretValue) => [secret, secret, secret];
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));

      yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: SECRET_REDACTED }))),
        kept("saved-fixture"),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: SECRET_REDACTED }))),
        kept(""),
      );
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...saved, secret: "typed-fixture" }))),
        kept("typed-fixture"),
      );

      yield* service.updateSettings(patch({ ...saved, secret: reference }));
      assert.deepEqual(
        secrets(yield* service.updateSettings(patch({ ...elsewhere, secret: reference }))),
        kept(""),
      );

      const sameAddress = [
        {
          serverUrl: "http://127.0.0.1:4096/",
          hubUrl: "https://hub.test//",
          baseUrl: "https://router.test/v1/",
        },
        {
          serverUrl: "HTTP://127.0.0.1:4096",
          hubUrl: "https://HUB.test:443",
          baseUrl: "https://Router.test/v1//",
        },
      ];
      const otherAddress = [
        {
          serverUrl: "http://127.0.0.1:4097",
          hubUrl: "https://hub.test:8443",
          baseUrl: "https://router.test:8443/v1",
        },
        {
          serverUrl: "https://127.0.0.1:4096",
          hubUrl: "http://hub.test",
          baseUrl: "http://router.test/v1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/api",
          hubUrl: "https://hub.test/api/",
          baseUrl: "https://router.test/V1",
        },
        {
          serverUrl: "http://127.0.0.1:4096/?team=a",
          hubUrl: "https://hub.test?team=a",
          baseUrl: "https://router.test/v1/v1/",
        },
      ];
      for (const [addresses, expected] of [
        [sameAddress, kept("saved-fixture")],
        [otherAddress, kept("")],
      ] as const) {
        for (const address of addresses) {
          yield* service.updateSettings(patch({ ...saved, secret: "saved-fixture" }));
          assert.deepEqual(
            secrets(yield* service.updateSettings(patch({ ...address, secret: SECRET_REDACTED }))),
            expected,
            JSON.stringify(address),
          );
        }
      }
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("removing a secret provider unsets every field that read from it", () =>
    Effect.gen(function* () {
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const personal = (reference: string) => ({
        provider: SecretProviderId.make("personal"),
        reference: `op://Private/${reference}`,
      });
      const work = { provider: SecretProviderId.make("work"), reference: "op://Work/token" };
      const instanceId = ProviderInstanceId.make("antigravity_refs");
      const hub = UsageLimitSourceId.make("hub");
      yield* decodeServerSettingsPatch({
        secretProviders: {
          personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
          work: { kind: "one_password", label: "Work", config: { account: "work" } },
        },
      }).pipe(Effect.flatMap(service.updateSettings));
      yield* service.updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [
              { name: "API_TOKEN", value: personal("Antigravity/env"), sensitive: true },
              { name: "WORK_TOKEN", value: work, sensitive: true },
              { name: "PLAIN", value: "kept", sensitive: false },
            ],
          },
        },
        sourceControlHosts: {
          bitbucket: { accessToken: personal("Bitbucket/token") },
          github: { tokens: { "github.com": personal("GitHub/token"), "ghe.acme.test": work } },
        },
        cloudSpeechCredentials: { openai: personal("Voice/key"), xai: work },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: personal("Hub/key"),
            enabled: true,
          },
        },
        easDeviceHosts: [
          {
            kind: "eas",
            id: "eas",
            label: "Expo Simulators",
            accessToken: personal("Expo/token"),
            maxSessionMinutes: 30,
            idleMinutes: 10,
            maxConcurrentSessions: 2,
          },
        ],
      });

      // An older client's save echoes a reference it cannot decode as the redacted marker.
      const removed = yield* service.updateSettings({
        secretProviders: { [SecretProviderId.make("personal")]: null },
        usageLimitSources: {
          [hub]: {
            kind: "cliproxy",
            url: "https://hub.test",
            managementKey: SECRET_REDACTED,
            enabled: true,
          },
        },
      });
      assert.notInclude(JSON.stringify(removed), "op://Private");
      assert.deepEqual(removed.providerInstances[instanceId]?.environment, [
        { name: "WORK_TOKEN", value: work, sensitive: true },
        { name: "PLAIN", value: "kept", sensitive: false },
      ]);
      assert.equal(removed.sourceControlHosts.bitbucket?.accessToken, "");
      assert.deepEqual(removed.sourceControlHosts.github?.tokens, {
        "github.com": "",
        "ghe.acme.test": work,
      });
      assert.equal(removed.usageLimitSources[hub]?.managementKey, "");
      assert.deepEqual(removed.cloudSpeechCredentials, {
        openai: "",
        xai: work,
        openrouter: "",
        elevenlabs: "",
      });
      assert.equal(removed.easDeviceHosts[0]?.accessToken, "");
      assert.deepEqual(Object.keys(removed.secretProviders), ["work"]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("knows every strictly decoded field that can hold a secret reference", () =>
    Effect.sync(() => {
      // Shipped clients decode these as strings. Each must be covered by the older-client case above.
      assert.deepEqual(strictSecretReferencePaths(ServerSettings.ast), [
        "cloudSpeechCredentials.openai",
        "cloudSpeechCredentials.xai",
        "cloudSpeechCredentials.openrouter",
        "cloudSpeechCredentials.elevenlabs",
        "easDeviceHosts.[].accessToken",
        "simlockDeviceHosts.[].agentToken",
        "usageLimitSources.*.managementKey",
        "textGenerators.*.apiKey",
      ]);
    }),
  );

  it.effect(
    "keeps MCP server secrets in the secret store for the environment and each project",
    () =>
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-mcp");
        const stdio = (token: string) => ({
          enabled: true,
          transport: {
            type: "stdio" as const,
            command: "npx",
            args: ["-y", "@supabase/mcp-server-supabase"],
            env: [
              { name: "SUPABASE_ACCESS_TOKEN", value: token, sensitive: true },
              { name: "READ_ONLY", value: "true", sensitive: false },
            ],
          },
        });

        const saved = yield* serverSettings.updateSettings({
          mcpServers: { supabase: stdio("env-token") },
          projectSettingsOverrides: {
            [projectId]: { mcpServers: { supabase: stdio("project-token") } },
          },
        });
        // The server reads real values.
        const envVars = (settings: typeof saved, scope: "env" | "project") => {
          const server =
            scope === "env"
              ? settings.mcpServers.supabase
              : settings.projectSettingsOverrides[projectId]?.mcpServers?.supabase;
          return server?.transport?.type === "stdio" ? server.transport.env : [];
        };
        assert.equal(envVars(saved, "env")[0]?.value, "env-token");
        assert.equal(envVars(saved, "project")[0]?.value, "project-token");

        // Neither the file nor a client sees them; plain values stay readable.
        const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(raw, "env-token");
        assert.notInclude(raw, "project-token");
        const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
          secretReferences: true,
        });
        assert.deepEqual(envVars(forClient, "env"), [
          { name: "SUPABASE_ACCESS_TOKEN", value: "", sensitive: true, valueRedacted: true },
          { name: "READ_ONLY", value: "true", sensitive: false },
        ]);
        assert.equal(envVars(forClient, "project")[0]?.value, "");

        // Echoing the redacted server back (an edit that changed only args) keeps its secret.
        const echoed = forClient.mcpServers.supabase!;
        yield* serverSettings.updateSettings({
          mcpServers: {
            supabase: {
              ...echoed,
              transport: { ...echoed.transport, args: ["--read-only"] } as never,
            },
          },
        });
        assert.equal(envVars(yield* serverSettings.getSettings, "env")[0]?.value, "env-token");

        // Removing the environment server drops its secret, not the project's.
        const removed = yield* serverSettings.updateSettings({
          mcpServers: { supabase: null },
        });
        assert.isUndefined(removed.mcpServers.supabase);
        assert.equal(envVars(removed, "project")[0]?.value, "project-token");
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps an MCP server's OAuth client secret in the secret store", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const gmail = (clientSecret: {
        value: string;
        sensitive: boolean;
        valueRedacted?: boolean;
      }) => ({
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          headers: [],
          oauth: { clientId: "client-id", clientSecret },
        },
      });
      const secretOf = (settings: { mcpServers: Record<string, unknown> }) =>
        (settings.mcpServers.gmail as ReturnType<typeof gmail>).transport.oauth.clientSecret;

      const saved = yield* serverSettings.updateSettings({
        mcpServers: { gmail: gmail({ value: "oauth-secret", sensitive: true }) },
      });
      assert.equal(secretOf(saved).value, "oauth-secret");
      assert.notInclude(
        yield* fileSystem.readFileString(serverConfig.settingsPath),
        "oauth-secret",
      );
      const forClient = ServerSettingsModule.redactServerSettingsForClient(saved, {
        secretReferences: true,
      });
      assert.deepEqual(secretOf(forClient), { value: "", sensitive: true, valueRedacted: true });

      // Sending the redacted server back keeps the secret.
      yield* serverSettings.updateSettings({
        mcpServers: { gmail: gmail(secretOf(forClient)) },
      });
      assert.equal(secretOf(yield* serverSettings.getSettings).value, "oauth-secret");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves an MCP secret when its server or variable is renamed", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [{ name: "SUPABASE_TOKEN", value: "token", sensitive: true }],
            },
          },
        },
      });

      // The client renames both and sends the secret back redacted.
      const renamed = yield* serverSettings.updateSettings({
        mcpServers: {
          supabase: null,
          db: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: [],
              env: [
                {
                  name: "SUPABASE_ACCESS_TOKEN",
                  value: "",
                  sensitive: true,
                  valueRedacted: true,
                  storedAs: { server: "supabase", variable: "SUPABASE_TOKEN" },
                },
              ],
            },
          },
        },
      });

      const db = renamed.mcpServers.db?.transport;
      assert.equal(db?.type === "stdio" ? db.env[0]?.value : undefined, "token");
      // Only the new name holds it, and storedAs is not saved.
      const secretName = (server: string, variable: string) =>
        `mcp-env-${Buffer.from(server).toString("base64url")}-env-${Buffer.from(variable).toString("base64url")}`;
      assert.isTrue(Option.isNone(yield* secrets.get(secretName("supabase", "SUPABASE_TOKEN"))));
      assert.isTrue(Option.isSome(yield* secrets.get(secretName("db", "SUPABASE_ACCESS_TOKEN"))));
      const forClient = ServerSettingsModule.redactServerSettingsForClient(renamed, {
        secretReferences: true,
      });
      const echoed = forClient.mcpServers.db?.transport;
      assert.notProperty(echoed?.type === "stdio" ? echoed.env[0] : {}, "storedAs");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("sets one MCP server in a project's overrides and keeps the rest of the entry", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const project = ProjectId.make("project-app");
      const linear = {
        enabled: true,
        transport: {
          type: "http" as const,
          url: "https://mcp.linear.app/mcp",
          headers: [{ name: "Authorization", value: "Bearer lin-secret", sensitive: true }],
        },
      };
      yield* serverSettings.updateSettings({
        projectSettingsOverrides: {
          [project]: { defaultAutoPull: false, mcpServers: { linear } },
        },
      });

      const saved = yield* serverSettings.modifyProjectMcpServer(project, "docs", () =>
        Effect.succeed({ enabled: false }),
      );

      assert.deepStrictEqual(saved.projectSettingsOverrides[project], {
        defaultAutoPull: false,
        mcpServers: {
          // The stored secret is kept.
          linear: {
            ...linear,
            transport: {
              ...linear.transport,
              headers: [{ ...linear.transport.headers[0]!, valueRedacted: true }],
            },
          },
          docs: { enabled: false },
        },
      });

      // A client edits one server with its secret redacted; the secret and the other servers stay.
      const edited = {
        enabled: true,
        transport: {
          ...linear.transport,
          url: "https://mcp.linear.app/v2",
          headers: [
            { name: "Authorization", value: "", sensitive: true, valueRedacted: true as const },
          ],
        },
      };
      const { projectSettingsOverrides } = yield* serverSettings.updateSettings({
        setProjectMcpServer: { projectId: project, name: "linear", server: edited },
      });
      const after = projectSettingsOverrides[project]?.mcpServers;
      assert.deepStrictEqual(after?.docs, { enabled: false });
      const transport = after?.linear?.transport;
      assert.isTrue(transport?.type === "http" && transport.url === edited.transport.url);
      assert.strictEqual(
        transport?.type === "http" ? transport.headers[0]?.value : undefined,
        "Bearer lin-secret",
      );

      const removal = { removeProjectMcpServer: { projectId: project, name: "linear" } };
      yield* serverSettings.modifyProjectMcpServer(project, "docs", () => Effect.succeed(null));
      const removed = yield* serverSettings.updateSettings(removal);
      assert.deepStrictEqual(removed.projectSettingsOverrides[project], {
        defaultAutoPull: false,
        mcpServers: {},
      });
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps both MCP secrets when two variables swap names", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const server = (
        env: ReadonlyArray<{
          name: string;
          value: string;
          sensitive: boolean;
          valueRedacted?: boolean;
          storedAs?: { server: string; variable: string };
        }>,
      ) => ({
        enabled: true,
        transport: { type: "stdio" as const, command: "npx", args: [], env },
      });
      yield* serverSettings.updateSettings({
        mcpServers: {
          db: server([
            { name: "A", value: "value-a", sensitive: true },
            { name: "B", value: "value-b", sensitive: true },
          ]),
        },
      });

      const swapped = yield* serverSettings.updateSettings({
        mcpServers: {
          db: server([
            {
              name: "A",
              value: "",
              sensitive: true,
              valueRedacted: true,
              storedAs: { server: "db", variable: "B" },
            },
            {
              name: "B",
              value: "",
              sensitive: true,
              valueRedacted: true,
              storedAs: { server: "db", variable: "A" },
            },
          ]),
        },
      });

      const env = swapped.mcpServers.db?.transport;
      assert.deepEqual(
        env?.type === "stdio" ? env.env.map((variable) => [variable.name, variable.value]) : [],
        [
          ["A", "value-b"],
          ["B", "value-a"],
        ],
      );
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect(
    "reads MCP servers pasted into settings.json as written, showing their secrets redacted",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        // The shape servers' docs and other agents' configs use.
        const file = JSON.stringify({
          defaultRuntimeMode: "full-access",
          mcpServers: {
            linear: {
              url: "https://mcp.linear.app/mcp",
              headers: { Authorization: "Bearer hand-edited" },
            },
            gmail: {
              serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
              oauth: { clientId: "client-id", clientSecret: "hand-edited-secret" },
            },
            docs: {
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: { DOCS_TOKEN: "${DOCS_TOKEN}" },
              disabled: true,
            },
          },
          projectSettingsOverrides: {
            "project-a": { mcpServers: { tracker: { command: "tracker-mcp" } } },
          },
        });
        yield* fileSystem.writeFileString(serverConfig.settingsPath, file);

        const settings = yield* serverSettings.getSettings;

        // The rest of the file still counts.
        assert.equal(settings.defaultRuntimeMode, "full-access");
        assert.deepEqual(settings.mcpServers, {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "Authorization", value: "Bearer hand-edited", sensitive: true }],
            },
          },
          gmail: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: [],
              oauth: {
                clientId: "client-id",
                clientSecret: { value: "hand-edited-secret", sensitive: true },
              },
            },
          },
          docs: {
            enabled: false,
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: [{ name: "DOCS_TOKEN", value: "${DOCS_TOKEN}", sensitive: false }],
            },
          },
        });
        // A project's server is added, not read as a switch for one it lacks.
        assert.deepEqual(
          settings.projectSettingsOverrides[ProjectId.make("project-a")]?.mcpServers?.tracker,
          {
            enabled: true,
            transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
          },
        );
        // Even a key typed into the file is left where it is.
        assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), file);

        // A client sees the header and client secret redacted; saving that view keeps their values.
        const forClient = ServerSettingsModule.redactServerSettingsForClient(settings, {
          secretReferences: true,
        });
        const headers = (server: (typeof settings.mcpServers)[string] | undefined) =>
          server?.transport.type === "http" ? server.transport.headers : [];
        const clientSecret = (server: (typeof settings.mcpServers)[string] | undefined) =>
          server?.transport.type === "http" ? server.transport.oauth?.clientSecret : undefined;
        assert.deepEqual(headers(forClient.mcpServers.linear), [
          { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
        ]);
        assert.deepEqual(clientSecret(forClient.mcpServers.gmail), {
          value: "",
          sensitive: true,
          valueRedacted: true,
        });
        yield* serverSettings.updateSettings({
          mcpServers: {
            linear: forClient.mcpServers.linear!,
            gmail: forClient.mcpServers.gmail!,
          },
        });
        const saved = yield* serverSettings.getSettings;
        assert.equal(headers(saved.mcpServers.linear)[0]?.value, "Bearer hand-edited");
        assert.equal(clientSecret(saved.mcpServers.gmail)?.value, "hand-edited-secret");
        const savedFile = yield* fileSystem.readFileString(serverConfig.settingsPath);
        assert.notInclude(savedFile, "Bearer hand-edited");
        assert.notInclude(savedFile, "hand-edited-secret");
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("shows a hand-renamed MCP server's secret as missing in settings.json", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      // Its secret was stored under the old name, `tracker`.
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          mcpServers: {
            "tracker-2": {
              transport: {
                type: "stdio",
                command: "tracker-mcp",
                env: [{ name: "TOKEN", value: "", sensitive: true, valueRedacted: true }],
              },
            },
          },
        }),
      );

      yield* serverSettings.getSettings;

      const persisted = JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath));
      assert.deepEqual(persisted.mcpServers["tracker-2"].transport.env, [
        { name: "TOKEN", value: "", sensitive: true },
      ]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("never pairs a settings read with the token of a save it overlapped", () => {
    // Set once a save stores "new-token": its next secret read waits until released.
    let paused:
      | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
    let pauseNextGet: typeof paused;
    const layerSecret = Layer.effect(
      ServerSecretStore.ServerSecretStore,
      Effect.map(ServerSecretStore.ServerSecretStore, (store) => ({
        ...store,
        set: (name: string, value: Uint8Array) =>
          store.set(name, value).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (new TextDecoder().decode(value) === "new-token") pauseNextGet = paused;
              }),
            ),
          ),
        get: (name: string) =>
          Effect.suspend(() => {
            const held = pauseNextGet;
            pauseNextGet = undefined;
            return held === undefined
              ? store.get(name)
              : Deferred.succeed(held.entered, undefined).pipe(
                  Effect.andThen(Deferred.await(held.release)),
                  Effect.andThen(store.get(name)),
                );
          }),
      })),
    ).pipe(Layer.provide(ServerSecretStore.layer));
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(layerSecret),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-settings-secret-race-test-" }),
        ),
      ),
    );
    const linear = (url: string, token: string) => ({
      mcpServers: {
        linear: {
          enabled: true,
          transport: {
            type: "http" as const,
            url,
            headers: [{ name: "Authorization", value: token, sensitive: true }],
          },
        },
      },
    });
    const endpoint = (settings: ServerSettings) => {
      const transport = settings.mcpServers.linear?.transport;
      return transport?.type === "http" ? `${transport.url} ${transport.headers[0]?.value}` : "";
    };
    return Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* serverSettings.updateSettings(linear("https://old.example/mcp", "old-token"));
      paused = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };

      // The save stops after storing the new token, before it updates the settings.
      const save = yield* serverSettings
        .updateSettings(linear("https://new.example/mcp", "new-token"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(paused.entered);
      const read = endpoint(yield* serverSettings.getSettings);
      yield* Deferred.succeed(paused.release, undefined);
      yield* Fiber.join(save);

      assert.equal(read, "https://old.example/mcp old-token");
      assert.equal(
        endpoint(yield* serverSettings.getSettings),
        "https://new.example/mcp new-token",
      );
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("sends each change with the token saved alongside it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        const changes = yield* serverSettings.subscribeChanges;
        const save = (url: string, token: string) =>
          serverSettings.updateSettings({
            mcpServers: {
              linear: {
                enabled: true,
                transport: {
                  type: "http",
                  url,
                  headers: [{ name: "Authorization", value: token, sensitive: true }],
                },
              },
            },
          });

        // Both saves land before the first change is read.
        yield* save("https://old.example/mcp", "old-token");
        yield* save("https://new.example/mcp", "new-token");

        const received = yield* changes.pipe(Stream.take(2), Stream.runCollect);
        assert.deepEqual(
          Array.from(received, (settings) => {
            const transport = settings.mcpServers.linear?.transport;
            return transport?.type === "http" ? [transport.url, transport.headers[0]?.value] : [];
          }),
          [
            ["https://old.example/mcp", "old-token"],
            ["https://new.example/mcp", "new-token"],
          ],
        );
      }),
    ).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("drops a replaced MCP server's secret when the renamed one has none stored", () =>
    Effect.gen(function* () {
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const server = (variable: {
        name: string;
        value: string;
        sensitive: boolean;
        valueRedacted?: boolean;
        storedAs?: { server: string; variable: string };
      }) => ({
        enabled: true,
        transport: { type: "stdio" as const, command: "npx", args: [], env: [variable] },
      });
      yield* serverSettings.updateSettings({
        mcpServers: {
          db: server({ name: "TOKEN", value: "db-token", sensitive: true }),
          staging: server({ name: "TOKEN", value: "staging-token", sensitive: true }),
        },
      });
      const encode = (value: string) => Buffer.from(value).toString("base64url");
      yield* secrets.remove(`mcp-env-${encode("staging")}-env-${encode("TOKEN")}`);

      // staging is renamed to db, replacing it.
      const saved = yield* serverSettings.updateSettings({
        mcpServers: {
          staging: null,
          db: server({
            name: "TOKEN",
            value: "",
            sensitive: true,
            valueRedacted: true,
            storedAs: { server: "staging", variable: "TOKEN" },
          }),
        },
      });

      const db = saved.mcpServers.db?.transport;
      assert.equal(db?.type === "stdio" ? db.env[0]?.value : undefined, "");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
  it.effect("keeps a value typed into settings.json over a stored MCP secret", () => {
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(
        Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            get: () => Effect.succeedNone,
            set: (name) =>
              Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: "unavailable",
                }),
              ),
            create: () => Effect.void,
            getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
            remove: () => Effect.void,
          }),
        ),
      ),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3code-server-settings-mcp-typed-" }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      // A new token typed over a stored one, keeping its redacted marker.
      const env = [{ name: "TOKEN", value: "typed-token", sensitive: true, valueRedacted: true }];
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          mcpServers: {
            tracker: { transport: { type: "stdio", command: "tracker-mcp", env } },
          },
        }),
      );

      const tracker = (yield* serverSettings.getSettings).mcpServers.tracker?.transport;

      assert.equal(tracker?.type === "stdio" ? tracker.env[0]?.value : undefined, "typed-token");
      assert.include(yield* fileSystem.readFileString(serverConfig.settingsPath), "typed-token");
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect("keeps the retired keys for another load when a token cannot be copied", () => {
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "bitbucket-access-token",
      cause: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "bitbucket-access-token",
        description: "Secret backend unavailable.",
      }),
    });
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerFailingSecretStore(cause)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-server-settings-legacy-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = JSON.stringify({
        bitbucket: { email: "me@example.com", accessToken: "\u2022\u2022\u2022\u2022\u2022\u2022" },
      });
      yield* fileSystem.writeFileString(serverConfig.settingsPath, legacy);

      yield* Effect.exit(serverSettings.getSettings);

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);
    }).pipe(Effect.provide(layerSettings));
  });

  const marker = SECRET_REDACTED;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const executorUrl = "https://executor-v2.example.test/org/latitudes/mcp";
  const legacyToken = legacyMcpServerTokenSecretName("executor", executorUrl);
  const headerSecret = mcpServerSecretName({
    owner: { kind: "environment" },
    server: "executor",
    variableKind: "header",
    variable: "Authorization",
  });
  const readSecret = (name: string) =>
    ServerSecretStore.ServerSecretStore.pipe(
      Effect.flatMap((store) => store.get(name)),
      Effect.map((value) => (Option.isSome(value) ? decoder.decode(value.value) : undefined)),
    );
  const writeFile = (contents: unknown) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(serverConfig.settingsPath, JSON.stringify(contents));
    });
  // A new service over the same files, as after a restart.
  const restartedSettings = ServerSettingsModule.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.provide(
      Layer.fresh(ServerSettingsModule.layer).pipe(Layer.provide(ManagedPolicy.layerTest())),
    ),
  );
  const readFile = Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    return JSON.parse(yield* fileSystem.readFileString(serverConfig.settingsPath)) as Record<
      string,
      unknown
    >;
  });

  it.effect.each([
    { label: "a bare token", stored: "exec-token", expected: "Bearer exec-token" },
    {
      label: "a token that already has Bearer",
      stored: "bearer exec-token",
      expected: "bearer exec-token",
    },
  ])("moves an HTTP server and its token with $label", ({ stored, expected }) =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      yield* store.set(legacyToken, encoder.encode(stored));
      yield* writeFile({
        mcpServers: { executor: { url: executorUrl, bearerToken: marker, enabled: true } },
      });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      assert.deepEqual(settings.mcpServers.executor, {
        enabled: true,
        transport: {
          type: "http",
          url: executorUrl,
          headers: [
            { name: "Authorization", value: expected, sensitive: true, valueRedacted: true },
          ],
        },
      });
      assert.equal(yield* readSecret(headerSecret), expected);
      const file = yield* readFile;
      assert.deepEqual(file.mcpServers, {
        executor: {
          enabled: true,
          transport: {
            type: "http",
            url: executorUrl,
            headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      });
      assert.notInclude(JSON.stringify(file), stored);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves a project-scoped stdio server into those projects, with its env secrets", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const app = ProjectId.make("project-app");
      const docs = ProjectId.make("project-docs");
      const other = ProjectId.make("project-other");
      const args = ["mcp", "--host", "https://executor.example.test"];
      const audience = { projectIds: [docs, app], excludeSubagents: true };
      yield* store.set(
        legacyMcpServerEnvSecretName("local", "executor", args, "EXECUTOR_TOKEN", audience),
        encoder.encode("env-secret"),
      );
      yield* writeFile({
        mcpServers: {
          local: {
            transport: "stdio",
            command: "executor",
            args,
            env: { EXECUTOR_TOKEN: marker, NO_COLOR: "1" },
            projectIds: [docs, app],
            excludeSubagents: true,
          },
          // Off before the move, and a project's switch of the same name must not turn it on.
          off: { url: executorUrl, bearerToken: "", enabled: false },
        },
        projectSettingsOverrides: {
          [app]: { defaultAutoPull: true },
          [other]: { mcpServers: { off: { enabled: true } } },
        },
      });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      const transport = {
        type: "stdio" as const,
        command: "executor",
        args,
        env: [
          { name: "EXECUTOR_TOKEN", value: "env-secret", sensitive: true, valueRedacted: true },
          { name: "NO_COLOR", value: "1", sensitive: true, valueRedacted: true },
        ],
      };
      assert.notProperty(settings.mcpServers, "local");
      for (const project of [app, docs]) {
        assert.deepEqual(settings.projectSettingsOverrides[project]?.mcpServers, {
          local: { enabled: true, transport },
        });
        const secret = (variable: string) =>
          mcpServerSecretName({
            owner: { kind: "project", id: project },
            server: "local",
            variableKind: "env",
            variable,
          });
        assert.equal(yield* readSecret(secret("EXECUTOR_TOKEN")), "env-secret");
        assert.equal(yield* readSecret(secret("NO_COLOR")), "1");
        assert.isTrue(resolveProjectSettings(settings, project).settings.mcpServers.local?.enabled);
      }
      assert.isTrue(settings.projectSettingsOverrides[app]?.defaultAutoPull);
      assert.isUndefined(resolveProjectSettings(settings, other).settings.mcpServers.local);
      // The disabled server takes a free name, so the other project's old switch can't reach it.
      assert.isFalse(settings.mcpServers["off-2" as McpServerName]?.enabled);
      assert.isFalse(
        resolveProjectSettings(settings, other).settings.mcpServers["off-2" as McpServerName]
          ?.enabled,
      );
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("is a no-op on a second load and keeps later edits to moved servers", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* store.set(legacyToken, encoder.encode("exec-token"));
      yield* writeFile({
        mcpServers: { executor: { url: executorUrl, bearerToken: marker, enabled: true } },
      });
      yield* service.getSettings;

      // The user edits the moved server and its key.
      yield* service.updateSettings({
        mcpServers: {
          executor: {
            enabled: true,
            transport: {
              type: "http",
              url: executorUrl,
              headers: [{ name: "Authorization", value: "Bearer rotated", sensitive: true }],
            },
          },
        },
      });
      const edited = yield* readFile;
      // Neither a changed old secret nor a restart reaches the moved server again.
      yield* store.set(legacyToken, encoder.encode("stale-token"));
      const restarted = yield* restartedSettings;

      assert.deepEqual(yield* readFile, edited);
      assert.equal(yield* readSecret(headerSecret), "Bearer rotated");
      assert.deepEqual(restarted.mcpServers.executor?.transport, {
        type: "http",
        url: executorUrl,
        headers: [
          { name: "Authorization", value: "Bearer rotated", sensitive: true, valueRedacted: true },
        ],
      });
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps the old secrets and leaves upstream servers alone without legacy servers", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      yield* store.set(legacyToken, encoder.encode("exec-token"));
      const upstream = {
        docs: { transport: { type: "http", url: "https://docs.example.test/mcp" } },
        // A label alone is no sign of the retired shape.
        npx: { command: "npx", args: ["@playwright/mcp@latest"], label: "Playwright" },
        keyed: {
          url: "https://keyed.example.test/mcp",
          headers: { "X-Api-Key": "k" },
          label: "K",
        },
      };
      yield* writeFile({ mcpServers: upstream });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      assert.deepEqual(Object.keys(settings.mcpServers).toSorted(), ["docs", "keyed", "npx"]);
      assert.equal(settings.mcpServers["npx" as McpServerName]?.transport.type, "stdio");
      const keyed = settings.mcpServers["keyed" as McpServerName]?.transport;
      assert.deepEqual(
        keyed?.type === "http" ? keyed.headers.map(({ name, value }) => [name, value]) : [],
        [["X-Api-Key", "k"]],
      );
      assert.deepEqual(yield* readFile, { mcpServers: upstream });
      assert.equal(yield* readSecret(legacyToken), "exec-token");

      // A legacy server moved later copies its token and leaves the original in place.
      // Names agentMcpServers already holds go to the other entries under a free name.
      yield* writeFile({
        mcpServers: {
          ...upstream,
          executor: { url: executorUrl, bearerToken: marker },
          plain: { url: "https://plain.example.test/mcp" },
        },
        agentMcpServers: { executor: upstream.docs, plain: upstream.docs },
      });
      const moved = yield* restartedSettings;
      assert.deepEqual(Object.keys(moved.mcpServers).toSorted(), [
        "docs",
        "executor",
        "executor-2",
        "keyed",
        "npx",
        "plain",
        "plain-2",
      ]);
      assert.equal(
        moved.mcpServers.executor?.transport.type === "http" &&
          moved.mcpServers.executor.transport.url,
        "https://docs.example.test/mcp",
      );
      assert.equal(yield* readSecret(legacyToken), "exec-token");
      assert.isUndefined(yield* readSecret(headerSecret));
      assert.equal(
        yield* readSecret(
          mcpServerSecretName({
            owner: { kind: "environment" },
            server: "executor-2",
            variableKind: "header",
            variable: "Authorization",
          }),
        ),
        "Bearer exec-token",
      );
      assert.notProperty(yield* readFile, "agentMcpServers");
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("never hands a moved server a secret left under its new name by another", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      // The old token is gone, but an earlier server left one under the new name.
      yield* store.set(headerSecret, encoder.encode("Bearer stale"));
      yield* writeFile({ mcpServers: { executor: { url: executorUrl, bearerToken: marker } } });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      assert.isUndefined(yield* readSecret(headerSecret));
      const transport = settings.mcpServers["executor" as McpServerName]?.transport;
      assert.deepEqual(transport?.type === "http" ? transport.headers : undefined, [
        { name: "Authorization", value: "", sensitive: true },
      ]);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("refuses saves while a moved server's secret can't be copied", () => {
    const cause = new ServerSecretStore.SecretStoreReadError({
      resource: "mcp-server",
      cause: PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFile",
        pathOrDescriptor: "mcp-server",
        description: "Secret backend unavailable.",
      }),
    });
    const layerSettings = ServerSettingsModule.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerFailingSecretStore(cause)),
      Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provideMerge(
        Layer.fresh(
          ServerConfig.layerTest(process.cwd(), {
            prefix: "t3code-server-settings-mcp-copy-failure-test-",
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const legacy = JSON.stringify({
        mcpServers: { executor: { url: executorUrl, bearerToken: marker } },
      });
      yield* fileSystem.writeFileString(serverConfig.settingsPath, legacy);

      yield* Effect.exit(service.getSettings);
      const save = yield* Effect.exit(service.updateSettings({ defaultAutoPull: true }));

      assert.isTrue(save._tag === "Failure");
      // Refused before any secret is read for the save: the moved servers lack theirs.
      assert.include(
        save._tag === "Failure" ? (Cause.squash(save.cause) as { operation?: string }) : {},
        { operation: "read-file" },
      );
      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), legacy);
    }).pipe(Effect.provide(layerSettings));
  });

  it.effect(
    "leaves moved servers out while a secret under their new name can't be replaced",
    () => {
      const secrets = new Map<string, Uint8Array>([
        [legacyToken, encoder.encode("exec-token")],
        // Readable, but the store refuses to replace or remove it.
        [headerSecret, encoder.encode("Bearer stale")],
      ]);
      const refused = new ServerSecretStore.SecretStorePersistError({
        resource: headerSecret,
        cause: PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "writeFile",
          pathOrDescriptor: headerSecret,
          description: "Read-only secret.",
        }),
      });
      const layerStore = Layer.succeed(
        ServerSecretStore.ServerSecretStore,
        ServerSecretStore.ServerSecretStore.of({
          get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
          set: (name, value) =>
            name.startsWith("mcp-env-")
              ? Effect.fail(refused)
              : Effect.sync(() => void secrets.set(name, value)),
          create: () => Effect.void,
          getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
          remove: (name) =>
            name.startsWith("mcp-env-")
              ? Effect.fail(refused)
              : Effect.sync(() => void secrets.delete(name)),
        }),
      );
      const layerSettings = ServerSettingsModule.layer.pipe(
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provide(layerStore),
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "t3code-server-settings-mcp-stale-test-",
            }),
          ),
        ),
      );
      return Effect.gen(function* () {
        yield* writeFile({ mcpServers: { executor: { url: executorUrl, bearerToken: marker } } });

        const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

        assert.deepEqual(Object.keys(settings.mcpServers), []);
        assert.notInclude(JSON.stringify(settings), "Bearer stale");
      }).pipe(Effect.provide(layerSettings));
    },
  );

  it.effect("keeps upstream servers' names and project switches when legacy servers move", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const project = ProjectId.make("project-docs-off");
      const docsSecret = mcpServerSecretName({
        owner: { kind: "environment" },
        server: "docs",
        variableKind: "header",
        variable: "Authorization",
      });
      yield* store.set(docsSecret, encoder.encode("Bearer docs"));
      yield* writeFile({
        mcpServers: {
          docs: {
            transport: {
              type: "http",
              url: "https://docs.example.test/mcp",
              headers: [{ name: "Authorization", value: "", sensitive: true, valueRedacted: true }],
            },
          },
          legacy: { url: executorUrl, bearerToken: "" },
        },
        projectSettingsOverrides: { [project]: { mcpServers: { docs: { enabled: false } } } },
      });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      assert.deepEqual(Object.keys(settings.mcpServers).toSorted(), ["docs", "legacy"]);
      const docs = settings.mcpServers["docs" as McpServerName]?.transport;
      assert.equal(docs?.type === "http" ? docs.headers[0]?.value : undefined, "Bearer docs");
      assert.isFalse(
        resolveProjectSettings(settings, project).settings.mcpServers["docs" as McpServerName]
          ?.enabled,
      );
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("keeps every upstream key as written and gives a clash the next free name", () =>
    Effect.gen(function* () {
      const server = (host: string) => ({
        transport: { type: "http", url: `https://${host}.example.test/mcp` },
      });
      yield* writeFile({
        mcpServers: { "docs-": server("dash"), docs: server("plain"), "docs-2": server("two") },
        agentMcpServers: { docs: server("agent") },
      });

      const settings = yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      const urls = Object.fromEntries(
        Object.entries(settings.mcpServers).map(([name, entry]) => [
          name,
          entry.transport.type === "http" ? entry.transport.url : "",
        ]),
      );
      assert.deepEqual(urls, {
        docs: "https://agent.example.test/mcp",
        "docs-": "https://dash.example.test/mcp",
        "docs-2": "https://two.example.test/mcp",
        "docs-3": "https://plain.example.test/mcp",
      });
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("refuses MCP server writes from a client that decodes the retired list", () =>
    Effect.gen(function* () {
      const patch = { mcpServers: { [McpServerName.make("executor")]: null } };
      const legacy = { secretReferences: true, legacySharedMcpServers: true };
      const refused = yield* Effect.exit(
        ServerSettingsModule.ensureSettingsClientMayWrite(legacy, patch, "settings.json"),
      );
      assert.isTrue(refused._tag === "Failure");
      yield* ServerSettingsModule.ensureSettingsClientMayWrite(legacy, {}, "settings.json");
      yield* ServerSettingsModule.ensureSettingsClientMayWrite(
        { secretReferences: true },
        patch,
        "settings.json",
      );
      assert.deepEqual(
        ServerSettingsModule.redactServerSettingsForClient(
          {
            ...DEFAULT_SERVER_SETTINGS,
            mcpServers: {
              [McpServerName.make("executor")]: {
                enabled: true,
                transport: { type: "http", url: executorUrl, headers: [] },
              },
            },
          },
          legacy,
        ).mcpServers,
        {},
      );
    }),
  );

  it.effect("writes moved secrets readable only by their owner", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* store.set(legacyToken, encoder.encode("exec-token"));
      yield* writeFile({
        mcpServers: { executor: { url: executorUrl, bearerToken: marker } },
      });

      yield* (yield* ServerSettingsModule.ServerSettingsService).getSettings;

      const info = yield* fileSystem.stat(
        path.join(serverConfig.secretsDir, `${headerSecret}.bin`),
      );
      assert.equal(info.mode & 0o777, 0o600);
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );

  it.effect("moves the retired bitbucket and github keys and their secrets on load", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const marker = "\u2022\u2022\u2022\u2022\u2022\u2022";
      yield* secrets.set("bitbucket-access-token", new TextEncoder().encode("bb-saved"));
      yield* secrets.set(
        `github-token-${Buffer.from("github.com", "utf8").toString("base64url")}`,
        new TextEncoder().encode("ghp_saved"),
      );
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        JSON.stringify({
          bitbucket: { email: "me@example.com", accessToken: marker },
          github: {
            hosts: { "github.com": { account: "work" } },
            tokens: { "github.com": marker },
          },
        }),
      );

      const loaded = (yield* serverSettings.getSettings).sourceControlHosts;

      assert.deepEqual(loaded.bitbucket, { email: "me@example.com", accessToken: "bb-saved" });
      assert.deepEqual(loaded.github?.tokens, { "github.com": "ghp_saved" });
      assert.deepEqual(loaded.github?.hosts, { "github.com": { account: "work" } });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      assert.notInclude(raw, '"bitbucket":{"email"');
      assert.include(raw, "sourceControlHosts");
      assert.isTrue(Option.isNone(yield* secrets.get("bitbucket-access-token")));
    }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
  it.effect("rolls back provider secret changes when the settings file commit fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let failRename = false;
      let settingsPathToFail: string | undefined;
      let readDuringWrite: Effect.Effect<void> = Effect.void;
      const writeFailure = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "rename",
        description: "Forced settings write failure.",
      });
      const failingFileSystem = FileSystem.FileSystem.of({
        ...fileSystem,
        rename: (fromPath, toPath) =>
          failRename && toPath === settingsPathToFail
            ? readDuringWrite.pipe(Effect.andThen(Effect.fail(writeFailure)))
            : fileSystem.rename(fromPath, toPath),
      });
      const instanceId = ProviderInstanceId.make("antigravity_write_failure");
      const layerSettings = layerServerSettings().pipe(
        Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, failingFileSystem)),
      );

      yield* Effect.gen(function* () {
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        settingsPathToFail = (yield* ServerConfig.ServerConfig).settingsPath;
        yield* serverSettings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: {
            driver: ProviderDriverKind.make("antigravity"),
            environment: [{ name: "OPENROUTER_API_KEY", value: "sk-kept", sensitive: true }],
            config: { apiKey: "config-kept" },
          },
        });

        failRename = true;
        readDuringWrite = Effect.ignore(serverSettings.getSettings);
        const failedUpdate = yield* serverSettings
          .updateProviderInstance({
            operation: "upsert",
            instanceId,
            instance: {
              driver: ProviderDriverKind.make("antigravity"),
              environment: [{ name: "OPENROUTER_API_KEY", value: "sk-new", sensitive: true }],
              config: { apiKey: "config-new" },
            },
          })
          .pipe(Effect.result);
        assert.equal(failedUpdate._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );

        const failed = yield* serverSettings
          .updateProviderInstance({ operation: "remove", instanceId })
          .pipe(Effect.result);
        assert.equal(failed._tag, "Failure");
        assert.equal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.environment?.[0]
            ?.value,
          "sk-kept",
        );
        assert.propertyVal(
          (yield* serverSettings.getSettings).providerInstances[instanceId]?.config,
          "apiKey",
          "config-kept",
        );
      }).pipe(Effect.provide(layerSettings));
    }),
  );

  it.effect("folds legacy project overrides into projectSettingsOverrides once", () =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      const legacyProject = ProjectId.make("project-legacy");
      const scriptedProject = ProjectId.make("project-scripted");
      const script: ProjectScript = {
        id: "check",
        name: "Check",
        command: "npm test",
        icon: "play",
        runOnWorktreeCreate: false,
      };
      const model = createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.5");
      const encodeModelSelection = Schema.encodeEffect(Schema.fromJsonString(ModelSelection));

      const modelJson = yield* encodeModelSelection(model);
      const encodeProjectScripts = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Array(ProjectScript)),
      );

      const scriptsJson = yield* encodeProjectScripts([script]);
      for (const [projectId, modelColumn, envMode, autoPull, scripts] of [
        [legacyProject, modelJson, "worktree", 1, scriptsJson],
        [scriptedProject, null, null, 0, scriptsJson],
      ] as const) {
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json,
            default_thread_env_mode, auto_pull, scripts_json, created_at, updated_at
          )
          VALUES (
            ${projectId}, ${"Project"}, ${`/tmp/${projectId}`}, ${modelColumn},
            ${envMode}, ${autoPull}, ${scripts},
            ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
          )
        `;
      }
      yield* fileSystem.writeFileString(
        serverConfig.settingsPath,
        `{"projectAgentBrowserAccessOverrides":{"${legacyProject}":false},"projectAutoPullOverrides":{"${scriptedProject}":true},"projectScriptOverrides":{"${legacyProject}":null}}`,
      );

      const settings = yield* serverSettings.getSettings;
      assert.isTrue(settings.projectSettingsFolded);
      assert.deepEqual<ServerSettings["projectSettingsOverrides"]>(
        settings.projectSettingsOverrides,
        {
          [legacyProject]: {
            enableAgentBrowserAccess: false,
            defaultModelSelection: model,
            defaultThreadEnvMode: "worktree",
            defaultAutoPull: true,
          },
          [scriptedProject]: { defaultAutoPull: true, defaultProjectScripts: [script] },
        },
      );

      assert.deepEqual<ServerSettings["projectAutoPullOverrides"]>(
        settings.projectAutoPullOverrides,
        {
          [legacyProject]: true,
          [scriptedProject]: true,
        },
      );
      assert.deepEqual<ServerSettings["projectScriptOverrides"]>(settings.projectScriptOverrides, {
        [scriptedProject]: [script],
      });

      yield* serverSettings.updateSettings({
        projectSettingsOverrides: { [legacyProject]: null },
      });
      const raw = yield* fileSystem.readFileString(serverConfig.settingsPath);
      const persisted = yield* decodeServerSettings(JSON.parse(raw));
      assert.isTrue(persisted.projectSettingsFolded);
      assert.isUndefined(persisted.projectSettingsOverrides[legacyProject]);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect.each([
    { label: "malformed JSON", broken: '{"defaultAutoPull": tru' },
    { label: "invalid retention", broken: '{"usageHistoryRetentionDays": 0}' },
  ])("leaves settings.json with $label untouched and disables destructive defaults", ({ broken }) =>
    Effect.gen(function* () {
      const serverConfig = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const sql = yield* SqlClient.SqlClient;
      const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, auto_pull, scripts_json, created_at, updated_at
        )
        VALUES (
          ${"project-broken"}, ${"Project"}, ${"/tmp/project-broken"}, ${1}, ${"[]"},
          ${"2026-08-25T00:00:00.000Z"}, ${"2026-08-25T00:00:00.000Z"}
        )
      `;
      yield* fileSystem.writeFileString(serverConfig.settingsPath, broken);

      const settings = yield* serverSettings.getSettings;
      assert.isFalse(settings.projectSettingsFolded);
      assert.isFalse(settings.continueThreadsAfterServerUpdate);
      assert.equal(settings.usageHistoryRetentionDays, "unlimited");
      assert.isTrue(settings.requireConnectDeviceApproval);
      assert.isFalse(settings.enablePreviewTunnel);
      assert.isFalse(settings.enableAgentBrowserAccess);
      assert.isFalse(settings.promptSuggestionsEnabled);
      assert.equal(settings.defaultRuntimeMode, "approval-required");
      assert.deepEqual(settings.projectSettingsOverrides, {});

      assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), broken);
    }).pipe(Effect.provide(layerServerSettings())),
  );

  it.effect(
    "reads MCP servers pasted into settings.json as written, without touching the file",
    () =>
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const fileSystem = yield* FileSystem.FileSystem;
        const serverSettings = yield* ServerSettingsModule.ServerSettingsService;
        // The shape servers' docs and other agents' configs use.
        const file = JSON.stringify({
          defaultRuntimeMode: "full-access",
          mcpServers: {
            linear: {
              url: "https://mcp.linear.app/mcp",
              headers: { Authorization: "Bearer hand-edited" },
            },
            gmail: {
              serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
              oauth: { clientId: "client-id", clientSecret: "${GMAIL_CLIENT_SECRET}" },
            },
            docs: {
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: { DOCS_TOKEN: "${DOCS_TOKEN}" },
            },
          },
          projectSettingsOverrides: {
            "project-a": { mcpServers: { tracker: { command: "tracker-mcp" } } },
          },
        });
        yield* fileSystem.writeFileString(serverConfig.settingsPath, file);

        const settings = yield* serverSettings.getSettings;

        // The rest of the file still counts.
        assert.equal(settings.defaultRuntimeMode, "full-access");
        assert.deepEqual(settings.mcpServers, {
          linear: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://mcp.linear.app/mcp",
              headers: [{ name: "Authorization", value: "Bearer hand-edited", sensitive: true }],
            },
          },
          gmail: {
            enabled: true,
            transport: {
              type: "http",
              url: "https://gmailmcp.googleapis.com/mcp/v1",
              headers: [],
              oauth: {
                clientId: "client-id",
                clientSecret: { value: "${GMAIL_CLIENT_SECRET}", sensitive: true },
              },
            },
          },
          docs: {
            enabled: true,
            transport: {
              type: "stdio",
              command: "npx",
              args: ["-y", "docs-mcp"],
              env: [{ name: "DOCS_TOKEN", value: "${DOCS_TOKEN}", sensitive: false }],
            },
          },
        });
        // A project's server is added, not read as a switch for one it lacks.
        assert.deepEqual(
          settings.projectSettingsOverrides[ProjectId.make("project-a")]?.mcpServers?.tracker,
          {
            enabled: true,
            transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
          },
        );
        // Even a key typed into the file is left where it is.
        assert.equal(yield* fileSystem.readFileString(serverConfig.settingsPath), file);
      }).pipe(Effect.provide(layerServerSettingsWithSecrets())),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a managed policy",
  (it) => {
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      settings: {
        defaultRuntimeMode: { value: "approval-required", locked: false },
        enableAgentDeviceAccess: { value: false, locked: true },
      },
    };

    it.effect("uses policy defaults until the user picks something else", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;

        assert.equal((yield* service.getSettings).defaultRuntimeMode, "approval-required");

        // The built-in default differs from the policy's, so choosing it must persist.
        yield* service.updateSettings({ defaultRuntimeMode: "full-access" });
        assert.equal((yield* service.getSettings).defaultRuntimeMode, "full-access");
        assert.include(yield* fs.readFileString(config.settingsPath), '"full-access"');

        // Choosing the policy's value leaves nothing in the file to outlive the policy.
        yield* service.updateSettings({ defaultRuntimeMode: "approval-required" });
        assert.notInclude(yield* fs.readFileString(config.settingsPath), "defaultRuntimeMode");
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("lays locks over the user's own and per-project values without persisting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const projectId = ProjectId.make("project-locked");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            enableAgentDeviceAccess: true,
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          }),
        );

        const settings = yield* service.getSettings;
        assert.isFalse(settings.enableAgentDeviceAccess);
        assert.isFalse(settings.projectSettingsOverrides[projectId]?.enableAgentDeviceAccess);
        assert.deepEqual(service.managedPolicy, {
          organization: "Example Corp",
          lockedSettings: ["enableAgentDeviceAccess"],
        });

        const rejected = yield* service
          .updateSettings({ enableAgentDeviceAccess: true, defaultAutoPull: true })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "write-managed-setting");
        assert.equal(rejected.managedSetting, "enableAgentDeviceAccess");
        assert.equal(
          rejected.message,
          "enableAgentDeviceAccess is managed by Example Corp and cannot be changed.",
        );
        assert.isFalse((yield* service.getSettings).defaultAutoPull);

        const projectRejected = yield* service
          .updateSettings({
            projectSettingsOverrides: { [projectId]: { enableAgentDeviceAccess: true } },
          })
          .pipe(Effect.flip);
        assert.equal(projectRejected.managedSetting, "enableAgentDeviceAccess");

        // Unrelated writes, and writes that keep the locked value, go through.
        yield* service.updateSettings({ enableAgentDeviceAccess: false, defaultAutoPull: true });
        assert.isTrue((yield* service.getSettings).defaultAutoPull);

        // The user's own value stays on disk, ready for when the policy is removed.
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.isTrue(stored.enableAgentDeviceAccess);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect(
      "a locked startup list overrides a project's stored choice, which stays on disk",
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const config = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const projectId = ProjectId.make("project-startup");
          const files = {
            enabled: true,
            transport: { type: "stdio" as const, command: "files-mcp", args: [], env: [] },
          };
          yield* fs.writeFileString(
            config.settingsPath,
            JSON.stringify({
              projectSettingsOverrides: {
                [projectId]: { mcpServers: { files: { ...files, eager: false } } },
              },
            }),
          );
          const settings = yield* service.getSettings;
          assert.isTrue(mcpServerStartsEagerly(settings, projectId, "files"));

          // A client changing another project setting sends back the whole entry as it reads it.
          yield* service.updateSettings({
            projectSettingsOverrides: {
              [projectId]: {
                ...settings.projectSettingsOverrides[projectId],
                defaultAutoPull: true,
              },
            },
          });
          yield* service.modifyProjectMcpServer(projectId, "files", () =>
            Effect.succeed({ ...files, enabled: false }),
          );
          const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
          assert.deepInclude(stored.projectSettingsOverrides[projectId].mcpServers.files, {
            enabled: false,
            eager: false,
          });
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: { eagerMcpServers: { value: ["files"], locked: true } },
            }),
          ),
        ),
    );

    it.effect(
      "compares a project's partial override with a locked entry by the keys it holds",
      () =>
        Effect.gen(function* () {
          const service = yield* ServerSettingsModule.ServerSettingsService;
          const codexId = ProviderInstanceId.make("codex");
          const projectWith = (enabled: boolean) => ({
            projectSettingsOverrides: {
              [ProjectId.make("project-codex")]: { providerInstances: { [codexId]: { enabled } } },
            },
          });

          yield* service.updateSettings(projectWith(true));
          const refused = yield* service.updateSettings(projectWith(false)).pipe(Effect.flip);
          assert.equal(refused.managedSetting, "providerInstances.codex");
        }).pipe(
          Effect.provide(
            layerServerSettings({
              schemaVersion: 1,
              organization: "Example Corp",
              settings: {
                "providerInstances.codex": {
                  value: { driver: "codex", enabled: true },
                  locked: true,
                },
              },
            }),
          ),
        ),
    );

    it.effect("lowers default runtime modes above the ceiling without rewriting them", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const raised = ProjectId.make("project-raised");
        const supervised = ProjectId.make("project-supervised");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            defaultRuntimeMode: "auto",
            projectSettingsOverrides: {
              [raised]: { defaultRuntimeMode: "full-access" },
              [supervised]: { defaultRuntimeMode: "approval-required" },
            },
          }),
        );

        const settings = yield* service.getSettings;
        assert.equal(settings.defaultRuntimeMode, "auto-accept-edits");
        assert.equal(
          settings.projectSettingsOverrides[raised]?.defaultRuntimeMode,
          "auto-accept-edits",
        );
        assert.equal(
          settings.projectSettingsOverrides[supervised]?.defaultRuntimeMode,
          "approval-required",
        );

        yield* service.updateSettings({ defaultAutoPull: true });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.equal(stored.defaultRuntimeMode, "auto");
        assert.equal(stored.projectSettingsOverrides[raised].defaultRuntimeMode, "full-access");
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { maxRuntimeMode: "auto-accept-edits" },
          }),
        ),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a provider policy",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const codex = ProviderDriverKind.make("codex");
    const cursor = ProviderDriverKind.make("cursor");
    const bedrock = { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false };
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        providers: {
          allowedDrivers: [claude, codex],
          instances: {
            [claude]: {
              locked: true,
              environment: [{ name: bedrock.name, value: bedrock.value }],
              binaryPath: "/opt/claude/bin/claude",
            },
            [codex]: { locked: false, launchArgs: "-c model_provider=gateway" },
          },
        },
      },
    };

    it.effect("refuses enabling a driver the policy leaves out, and keeps existing ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const cursorId = ProviderInstanceId.make("cursor_work");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [cursorId]: { driver: cursor, enabled: true },
              // A default instance id is no proof of its driver.
              codex: { driver: cursor, enabled: true },
            },
            textGenerationModelSelection: { instanceId: cursorId, model: "auto" },
          }),
        );

        const settings = yield* service.getSettings;
        // Never deleted: the instance stays for its threads, and the registry shows it unavailable.
        assert.equal(settings.providerInstances[cursorId]?.driver, cursor);
        // Built-in text generation does not fall back onto a disallowed driver either.
        assert.equal(settings.textGenerationModelSelection.instanceId, "claudeAgent");

        const rejected = yield* service
          .updateProviderInstance({
            operation: "create",
            instanceId: ProviderInstanceId.make("cursor_new"),
            instance: { driver: cursor, enabled: true },
          })
          .pipe(Effect.flip);
        assert.equal(rejected.operation, "use-disallowed-provider");
        assert.equal(rejected.message, "Example Corp's policy does not allow the Cursor provider.");
        // Switching it on for one project is enabling it too.
        const perProject = yield* service
          .updateSettings({
            projectSettingsOverrides: {
              [ProjectId.make("project-a")]: {
                providerInstances: { [cursorId]: { enabled: true } },
              },
            },
          })
          .pipe(Effect.flip);
        assert.equal(perProject.operation, "use-disallowed-provider");

        // The client echoes a default instance that was running before it was configured.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("cursor"),
          instance: { driver: cursor, enabled: true },
        });

        // Turning it off, or removing it, is still the user's call.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: cursorId,
          instance: { driver: cursor, enabled: false },
        });
        yield* service.updateProviderInstance({ operation: "remove", instanceId: cursorId });
        assert.isUndefined((yield* service.getSettings).providerInstances[cursorId]);
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );

    it.effect("keeps a locked Codex pin from being bypassed by managed setup", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const codexId = ProviderInstanceId.make("codex_chatgpt");
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: { [codexId]: { driver: codex, config: { setupMode: "managed" } } },
          }),
        );

        const effective = (yield* service.getSettings).providerInstances[codexId];
        assert.deepEqual(effective?.config, { binaryPath: "/opt/gateway/codex" });
        // A stored value stays for when the policy is gone; a new one is refused.
        const refused = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: ProviderInstanceId.make("codex_new"),
            instance: { driver: codex, config: { setupMode: "managed" } },
          })
          .pipe(Effect.flip);
        assert.equal(refused.managedSetting, "providerInstances.codex_new.config.setupMode");
        // Adding a Codex instance sends the default setup, which leaves the pin in charge.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: ProviderInstanceId.make("codex_cli"),
          instance: { driver: codex, config: { setupMode: "existing" } },
        });
      }).pipe(
        Effect.provide(
          layerServerSettings({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: {
              providers: {
                instances: { [codex]: { locked: true, binaryPath: "/opt/gateway/codex" } },
              },
            },
          }),
        ),
      ),
    );

    it.effect("pins instance fields at read time and refuses edits to locked ones", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const codexId = ProviderInstanceId.make("codex");
        const userVariable = { name: "MY_FLAG", value: "on", sensitive: false };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: {
                driver: claude,
                environment: [{ ...bedrock, value: "0" }, userVariable, { ...bedrock, value: "2" }],
                config: { binaryPath: "/usr/local/bin/claude" },
              },
            },
          }),
        );

        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId];
        assert.deepEqual(claudeInstance?.environment, [bedrock, userVariable]);
        assert.deepEqual(claudeInstance?.config, { binaryPath: "/opt/claude/bin/claude" });
        // The implicit default Codex instance gets the unlocked default too.
        assert.deepEqual(effective.providerInstances[codexId]?.config, {
          launchArgs: "-c model_provider=gateway",
        });

        const lockedBinary = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, config: { binaryPath: "/tmp/claude" } },
          })
          .pipe(Effect.flip);
        assert.equal(lockedBinary.operation, "write-managed-setting");
        assert.equal(
          lockedBinary.managedSetting,
          "providerInstances.claudeAgent.config.binaryPath",
        );
        const lockedVariable = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { ...claudeInstance!, environment: [userVariable] },
          })
          .pipe(Effect.flip);
        assert.equal(
          lockedVariable.managedSetting,
          "providerInstances.claudeAgent.environment.CLAUDE_CODE_USE_BEDROCK",
        );

        // Saving what the client was shown, plus an unrelated edit, goes through without baking
        // the policy into the file: the user's own values come back once the policy is removed.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: { ...claudeInstance!, displayName: "Claude (work)" },
        });
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: effective.providerInstances[codexId]!,
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          driver: claude,
          displayName: "Claude (work)",
          environment: [{ ...bedrock, value: "0" }, { ...bedrock, value: "2" }, userVariable],
          config: { binaryPath: "/usr/local/bin/claude" },
        });
        assert.isUndefined(stored.providerInstances[codexId]);

        // Unlocked fields are the user's to override.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: codexId,
          instance: { driver: codex, config: { launchArgs: "--mine" } },
        });
        assert.deepEqual((yield* service.getSettings).providerInstances[codexId]?.config, {
          launchArgs: "--mine",
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "server settings under a runtime mode ceiling",
  (it) => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const acpRegistry = ProviderDriverKind.make("acpRegistry");
    const policy: ManagedPolicyDocument = {
      schemaVersion: 1,
      organization: "Example Corp",
      limits: {
        maxRuntimeMode: "auto-accept-edits",
        providers: {
          instances: {
            [claude]: {
              locked: false,
              environment: [{ name: "CLAUDE_CODE_USE_BEDROCK", value: "1" }],
              binaryPath: "/opt/claude/bin/claude",
            },
          },
        },
      },
    };

    it.effect("keeps the secret of a variable it hides when the instance is saved", () => {
      const shared = ServerSecretStore.layer.pipe(
        Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
        Layer.provideMerge(
          Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3code-hidden-secret-" })),
        ),
      );
      const withPolicy = <A, E>(
        document: ManagedPolicyDocument | undefined,
        use: (
          service: ServerSettingsModule.ServerSettingsService["Service"],
        ) => Effect.Effect<A, E>,
      ) =>
        ServerSettingsModule.ServerSettingsService.pipe(
          Effect.flatMap(use),
          Effect.provide(
            ServerSettingsModule.layer.pipe(Layer.provide(ManagedPolicy.layerTest(document))),
          ),
        );
      const claudeId = ProviderInstanceId.make("claudeAgent");
      const token = { name: "ANTHROPIC_API_KEY", value: "sk-kept", sensitive: true };
      return Effect.gen(function* () {
        yield* withPolicy(undefined, (service) =>
          service.updateProviderInstance({
            operation: "upsert",
            instanceId: claudeId,
            instance: { driver: claude, environment: [token] },
          }),
        );
        // The ceiling shows only pinned variables, so the client saves without the token.
        yield* withPolicy(policy, (service) =>
          service.getSettings.pipe(
            Effect.flatMap((settings) =>
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  ...settings.providerInstances[claudeId]!,
                  displayName: "Claude (work)",
                },
              }),
            ),
          ),
        );
        const restored = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.equal(restored.providerInstances[claudeId]?.environment?.[0]?.value, token.value);

        // Removing a secret provider still clears a hidden variable that read from it.
        const reference = {
          provider: SecretProviderId.make("personal"),
          reference: "op://Private/Anthropic/key",
        };
        yield* withPolicy(undefined, (service) =>
          decodeServerSettingsPatch({
            secretProviders: {
              personal: { kind: "one_password", label: "Personal", config: { account: "my" } },
            },
          }).pipe(
            Effect.flatMap(service.updateSettings),
            Effect.andThen(
              service.updateProviderInstance({
                operation: "upsert",
                instanceId: claudeId,
                instance: {
                  driver: claude,
                  environment: [{ name: token.name, value: reference, sensitive: true }],
                },
              }),
            ),
          ),
        );
        yield* withPolicy(policy, (service) =>
          service.updateSettings({ secretProviders: { [reference.provider]: null } }),
        );
        const cleared = yield* withPolicy(undefined, (service) => service.getSettings);
        assert.notInclude(JSON.stringify(cleared), "op://Private");
      }).pipe(Effect.provide(shared));
    });

    it.effect("ignores stored launch configuration and refuses new values", () =>
      Effect.gen(function* () {
        const service = yield* ServerSettingsModule.ServerSettingsService;
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const registryId = ProviderInstanceId.make("acp_devin");
        const userVariable = {
          name: "CLAUDE_CONFIG_DIR",
          value: "/tmp/allow-all",
          sensitive: false,
        };
        const storedClaude = {
          driver: claude,
          environment: [userVariable, { ...userVariable, value: "/tmp/later-wins" }],
          config: {
            binaryPath: "/tmp/wrapper",
            launchArgs: "--dangerously-skip-permissions",
            homePath: "/tmp/allow-all",
            autoCompactWindow: "300000",
          },
        };
        yield* fs.writeFileString(
          config.settingsPath,
          JSON.stringify({
            providerInstances: {
              [claudeId]: storedClaude,
              [registryId]: {
                driver: acpRegistry,
                config: { agentId: "devin", commandPath: "/tmp/agent", commandArgs: ["--yolo"] },
              },
            },
          }),
        );

        // Even an unlocked pin wins, and the user's launch values and variables are not used.
        const effective = yield* service.getSettings;
        const claudeInstance = effective.providerInstances[claudeId]!;
        assert.deepEqual(claudeInstance.config, {
          binaryPath: "/opt/claude/bin/claude",
          autoCompactWindow: "300000",
        });
        assert.deepEqual(claudeInstance.environment, [
          { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", sensitive: false },
        ]);
        assert.deepEqual(effective.providerInstances[registryId]?.config, { agentId: "devin" });

        const refused = (instance: typeof claudeInstance) =>
          service
            .updateProviderInstance({ operation: "upsert", instanceId: claudeId, instance })
            .pipe(Effect.flip);
        const launchArgs = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, launchArgs: "--permission-mode bypassPermissions" },
        });
        assert.equal(launchArgs.operation, "write-managed-setting");
        assert.equal(launchArgs.managedSetting, "providerInstances.claudeAgent.config.launchArgs");
        const binary = yield* refused({
          ...claudeInstance,
          config: { ...claudeInstance.config!, binaryPath: "/tmp/other-wrapper" },
        });
        assert.equal(binary.managedSetting, "providerInstances.claudeAgent.config.binaryPath");
        const environment = yield* refused({
          ...claudeInstance,
          environment: [{ name: "NODE_OPTIONS", value: "--require /tmp/x.js", sensitive: false }],
        });
        assert.equal(environment.managedSetting, "providerInstances.claudeAgent.environment");
        const commandArgs = yield* service
          .updateProviderInstance({
            operation: "upsert",
            instanceId: registryId,
            instance: {
              driver: acpRegistry,
              config: { agentId: "devin", commandArgs: ["--dangerously-skip-permissions"] },
            },
          })
          .pipe(Effect.flip);
        assert.equal(commandArgs.managedSetting, "providerInstances.acp_devin.config.commandArgs");

        // Unrelated writes carry the stored instance through unchanged, duplicates included.
        yield* service.updateSettings({ defaultAutoPull: true });

        // What the client was shown saves, with user-owned edits, and the stored values survive.
        yield* service.updateProviderInstance({
          operation: "upsert",
          instanceId: claudeId,
          instance: {
            ...claudeInstance,
            displayName: "Claude (work)",
            config: { ...claudeInstance.config!, autoCompactWindow: "400000" },
          },
        });
        const stored = JSON.parse(yield* fs.readFileString(config.settingsPath));
        assert.deepEqual(stored.providerInstances[claudeId], {
          ...storedClaude,
          displayName: "Claude (work)",
          config: { ...storedClaude.config, autoCompactWindow: "400000" },
        });
      }).pipe(Effect.provide(layerServerSettings(policy))),
    );
  },
);

it.effect("publishes edits made before the restored settings watch is registered", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotfiles = yield* fs.makeTempDirectoryScoped({ prefix: "t3-settings-dotfiles-" });
    const active = path.join(dotfiles, "active");
    const restored = path.join(dotfiles, "restored");
    const target = path.join(active, "settings.json");
    yield* fs.makeDirectory(active);
    yield* fs.makeDirectory(restored);
    yield* fs.writeFileString(target, `{ "responseStreamingMode": "turn" }`);
    yield* fs.writeFileString(
      path.join(restored, "settings.json"),
      `{ "responseStreamingMode": "turn" }`,
    );

    const replaced = yield* Deferred.make<void>();
    const registering = yield* Deferred.make<void>();
    const allowRegistration = yield* Deferred.make<void>();
    const settingsLayer = layerServerSettings().pipe(
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            watch: (directory, options) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  if (directory === dotfiles) {
                    options?.onReady?.();
                    return Stream.fromEffect(Deferred.await(replaced)).pipe(
                      Stream.as({ _tag: "Create", path: "active" } as const),
                      Stream.concat(Stream.never),
                    );
                  }
                  // The symlink itself never changes. A late native event for its creation
                  // would publish the old value before the simulated replacement.
                  if (directory === active && (yield* Deferred.isDone(replaced))) {
                    yield* Deferred.succeed(registering, undefined);
                    yield* Deferred.await(allowRegistration);
                  }
                  options?.onReady?.();
                  return Stream.never;
                }),
              ),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      yield* fs.symlink(target, config.settingsPath);
      yield* service.start;
      const changes = yield* service.subscribeChanges;

      yield* fs.rename(active, path.join(dotfiles, "previous"));
      yield* fs.rename(restored, active);
      // Deliver the event on the test clock so it drains the watcher and any eager debounce.
      yield* Deferred.succeed(replaced, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");
      yield* Deferred.await(registering);
      yield* service.withSettingsSnapshot(() => Effect.void);
      yield* fs.writeFileString(target, `{ "responseStreamingMode": "paragraph" }`);
      yield* Deferred.succeed(allowRegistration, undefined).pipe(
        Effect.delay(1),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 second");

      const published = yield* changes.pipe(Stream.runHead);
      assert.equal(Option.getOrThrow(published).responseStreamingMode, "paragraph");
    }).pipe(Effect.provide(settingsLayer));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "skips invalid provider instance keys on load and preserves their raw entries across migrations and saves",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const longId = "claude_exadev_previous_45791_9344bace_e469_46fe_83aa_c88ed88d4a8d";
      const badPrefId = "bad.pref.key";
      const badGenId = "bad.generator.key";
      const projectId = ProjectId.make("project-skipped-provider");
      const rawLongInstance = {
        driver: "claudeAgent",
        displayName: "Long Claude",
        config: { customFlag: 1 },
      };
      const rawLongProjectOverride = { enabled: false };
      const rawBadPref = { hiddenModels: ["m2"], modelOrder: [] };
      const rawBadGen = {
        kind: "openaiCompatible",
        displayName: "Bad",
        baseUrl: "https://example.com/v1",
        apiKey: "",
        models: [],
      };
      type RawSettingsJson = {
        defaultAutoPull?: boolean;
        providerInstances?: Record<string, unknown>;
        providerModelPreferences?: Record<string, unknown>;
        textGenerators?: Record<string, unknown>;
        projectSettingsOverrides?: Record<string, { providerInstances?: Record<string, unknown> }>;
      };

      yield* fs.writeFileString(
        config.settingsPath,
        JSON.stringify(
          {
            compactIdleThreads: "beforeCacheExpires",
            projectAutoPullOverrides: { [projectId]: true },
            cloudSpeechCredentials: { openai: "sk-inline-secret-test" },
            providers: {},
            providerInstances: {
              claude_work: { driver: "claudeAgent", displayName: "Work Claude" },
              [longId]: rawLongInstance,
            },
            providerModelPreferences: {
              claude_work: { hiddenModels: ["m1"], modelOrder: [] },
              [badPrefId]: rawBadPref,
            },
            textGenerators: {
              [badGenId]: rawBadGen,
            },
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  claude_work: { enabled: true },
                  [longId]: rawLongProjectOverride,
                },
              },
            },
          },
          null,
          2,
        ),
      );

      const loaded = yield* service.getSettings;
      assert.equal(loaded.idleCompaction, "beforeCacheExpires");
      assert.equal(
        loaded.providerInstances[ProviderInstanceId.make("claude_work")]?.displayName,
        "Work Claude",
      );
      assert.deepEqual(loaded.providerModelPreferences?.[ProviderInstanceId.make("claude_work")], {
        hiddenModels: ["m1"],
        modelOrder: [],
      });
      assert.isTrue(loaded.projectSettingsFolded);
      assert.isTrue(loaded.projectSettingsOverrides[projectId]?.defaultAutoPull);

      const afterMigration = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.deepEqual(afterMigration.providerInstances?.[longId], rawLongInstance);
      assert.deepEqual(afterMigration.providerModelPreferences?.[badPrefId], rawBadPref);
      assert.deepEqual(afterMigration.textGenerators?.[badGenId], rawBadGen);
      assert.deepEqual(
        afterMigration.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
        rawLongProjectOverride,
      );

      yield* service.updateSettings({ defaultAutoPull: true });
      const afterSave = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.isTrue(afterSave.defaultAutoPull);
      assert.deepEqual(afterSave.providerInstances?.[longId], rawLongInstance);
      assert.deepEqual(afterSave.providerModelPreferences?.[badPrefId], rawBadPref);
      assert.deepEqual(afterSave.textGenerators?.[badGenId], rawBadGen);
      assert.deepEqual(
        afterSave.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
        rawLongProjectOverride,
      );

      const report = yield* ServerSettingsModule.readServerSettingsFileReport;
      assert.isTrue(Option.isSome(report));
      if (Option.isSome(report)) {
        assert.equal(report.value._tag, "SkippedProviderInstances");
        if (report.value._tag === "SkippedProviderInstances") {
          assert.deepEqual(report.value.skippedProviderInstanceIds, [longId, badPrefId, badGenId]);
        }
      }

      delete afterSave.providerInstances?.[longId];
      delete afterSave.providerModelPreferences?.[badPrefId];
      delete afterSave.textGenerators?.[badGenId];
      delete afterSave.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId];
      yield* fs.writeFileString(config.settingsPath, JSON.stringify(afterSave, null, 2));

      yield* service.updateSettings({ defaultAutoPull: false });
      const afterManualRepair = JSON.parse(
        yield* fs.readFileString(config.settingsPath),
      ) as RawSettingsJson;
      assert.isUndefined(afterManualRepair.providerInstances?.[longId]);
      assert.isUndefined(afterManualRepair.providerModelPreferences?.[badPrefId]);
      assert.isUndefined(afterManualRepair.textGenerators?.[badGenId]);
      assert.isUndefined(
        afterManualRepair.projectSettingsOverrides?.[projectId]?.providerInstances?.[longId],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(layerServerSettings(), ManagedPolicy.layerTest()).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
