import { graphemePrefixByCodePoints } from "@t3tools/shared/graphemes";

import type {
  McpServerConfig,
  McpServerProjectOverride,
  McpServerVariable,
} from "@t3tools/contracts/agentTools";
import type { ProjectId, SecretRef } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { parseCredentialDestination } from "../../mcpUpstreamDestination.ts";
import { readCaller, unavailable } from "../../threadAccess.ts";
import { EnvironmentToolkit } from "./tools.ts";
import { sameMcpServerBinding } from "@t3tools/shared/serverSettings";

function cutInstructions(text: string, limit: number) {
  const kept = graphemePrefixByCodePoints(text, limit);
  return { text: kept, truncated: kept.length < text.length };
}

export function preferences(settings: ServerSettings) {
  const {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    s2codeAttributionEnabled,
    backgroundActivity,
    sourceControlWritingStyle,
  } = settings;
  const instructions = cutInstructions(sourceControlWritingStyle.customInstructions, 4000);
  return {
    environmentName,
    defaultThreadEnvMode,
    newWorktreesStartFromOrigin,
    enableProviderUpdateChecks,
    s2codeAttributionEnabled,
    backgroundActivity: { profile: backgroundActivity.profile },
    sourceControlWritingStyle: {
      ...sourceControlWritingStyle,
      customInstructions: instructions.text,
      truncated: instructions.truncated,
    },
  };
}
type McpServerEntry = McpServerConfig | McpServerProjectOverride;

/** MCP servers as `t3_mcp_servers_read` shows them: a secret only as `{ stored }`. */
function mcpServersView(settings: ServerSettings, projectId: ProjectId | undefined) {
  const servers: { readonly [name: string]: McpServerEntry } =
    projectId === undefined
      ? settings.mcpServers
      : (settings.projectSettingsOverrides[projectId]?.mcpServers ?? {});
  const values = (variables: ReadonlyArray<McpServerVariable>) =>
    Object.fromEntries(
      variables.map((variable) => [
        variable.name,
        variable.sensitive ? { stored: variable.value !== "" } : variable.value,
      ]),
    );
  return {
    servers: Object.fromEntries(
      Object.entries(servers).map(([name, { enabled, transport }]) => [
        name,
        transport === undefined
          ? { enabled }
          : transport.type === "stdio"
            ? {
                enabled,
                command: transport.command,
                args: transport.args,
                ...(mcpServerStartsEagerly(settings, projectId, name) ? { eager: true } : {}),
                env: values(transport.env),
              }
            : {
                enabled,
                url: transport.url,
                headers: values(transport.headers),
                ...(transport.oauth === undefined
                  ? {}
                  : {
                      oauth: {
                        clientId: transport.oauth.clientId,
                        ...(transport.oauth.issuer === undefined
                          ? {}
                          : { issuer: transport.oauth.issuer }),
                        ...(transport.oauth.tokenEndpoint === undefined
                          ? {}
                          : { tokenEndpoint: transport.oauth.tokenEndpoint }),
                        ...(transport.oauth.clientSecret === undefined
                          ? {}
                          : {
                              clientSecret: transport.oauth.clientSecret.sensitive
                                ? { stored: transport.oauth.clientSecret.value !== "" }
                                : transport.oauth.clientSecret.value,
                            }),
                      },
                    }),
              },
      ]),
    ),
  };
}

type McpValue =
  | string
  | { readonly secretRef: SecretRef; readonly prefix?: string }
  | { readonly stored: true };
type McpValueInput =
  | string
  | {
      readonly secretRef?: SecretRef;
      readonly prefix?: string;
      readonly stored?: boolean;
      readonly clear?: boolean;
    };
interface McpServerInput {
  readonly enabled?: boolean;
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: { readonly [name: string]: McpValueInput };
  readonly eager?: boolean;
  readonly url?: string;
  readonly headers?: { readonly [name: string]: McpValueInput };
  readonly oauth?: {
    readonly clientId: string;
    readonly issuer?: string;
    readonly tokenEndpoint?: string;
    readonly clientSecret?: McpValueInput;
  };
}

/** An omitted or blank value keeps a stored secret; only `{ clear: true }` removes it. */
function resolveValue(value: McpValueInput | undefined, stored: boolean): McpValue | undefined {
  if (typeof value === "object" && value.clear === true) return undefined;
  if (typeof value === "string" && value !== "") return value;
  if (typeof value === "object" && value.secretRef !== undefined) {
    return value.prefix === undefined
      ? { secretRef: value.secretRef }
      : { secretRef: value.secretRef, prefix: value.prefix };
  }
  if (stored || (typeof value === "object" && value.stored === true)) return { stored: true };
  return value === "" ? "" : undefined;
}
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** Omitted keeps the saved pin; blank clears it; non-empty must pass the credential destination policy. */
function resolveOAuthPin(
  field: "issuer" | "tokenEndpoint",
  value: string | undefined,
  saved: string | undefined,
): Effect.Effect<string | undefined, OrchestratorMcpFailure> {
  if (value === undefined) return Effect.succeed(saved);
  const trimmed = value.trim();
  if (trimmed === "") return Effect.undefined;
  const parsed = parseCredentialDestination(trimmed);
  if (parsed === undefined || parsed.hash !== "" || (field === "issuer" && parsed.search !== "")) {
    return Effect.fail(
      invalid(
        `\`oauth.${field}\` must be an https:// URL (or http:// on localhost) without credentials${field === "issuer" ? ", query or fragment" : " or fragment"}.`,
      ),
    );
  }
  return Effect.succeed(trimmed);
}

const mcpServerConfig = Effect.fn("EnvironmentToolkit.mcpServerConfig")(function* (
  server: McpServerInput,
  existing: McpServerEntry | undefined,
  projectId: ProjectId | undefined,
) {
  if ((server.command === undefined) === (server.url === undefined)) {
    return yield* invalid("Give either `command` or `url`.");
  }
  if (server.command !== undefined && server.headers !== undefined) {
    return yield* invalid("`headers` go with `url`.");
  }
  if (
    server.url !== undefined &&
    (server.args !== undefined || server.env !== undefined || server.eager !== undefined)
  ) {
    return yield* invalid("`args`, `env` and `eager` go with `command`.");
  }
  if (server.command !== undefined && server.oauth !== undefined) {
    return yield* invalid("`oauth` goes with `url`.");
  }
  // Keys are stored per transport (env or header), so one survives only on the same transport.
  const transport = existing?.transport;
  const sameTransport =
    transport !== undefined && (server.command !== undefined) === (transport.type === "stdio");
  const variableKey = (name: string) => (server.command === undefined ? name.toLowerCase() : name);
  const storedVariables = !sameTransport
    ? []
    : transport.type === "stdio"
      ? transport.env
      : transport.headers;
  const stored = new Map<string, string>();
  const duplicateStoredHeaders = new Set<string>();
  for (const { name, sensitive, value } of storedVariables) {
    if (!sensitive || value === "") continue;
    const key = variableKey(name);
    const previousName = stored.get(key);
    if (previousName !== undefined && previousName !== name) duplicateStoredHeaders.add(key);
    stored.set(key, name);
  }
  const given = (server.command === undefined ? server.headers : server.env) ?? {};
  const givenEntries = Object.entries(given);
  const givenByKey = new Map(givenEntries.map((entry) => [variableKey(entry[0]), entry]));
  if (givenByKey.size !== givenEntries.length) {
    return yield* invalid("Each header can be given once; header names ignore case.");
  }
  const contradictory = [...Object.values(given), server.oauth?.clientSecret].some(
    (value) =>
      typeof value === "object" &&
      ((value.secretRef !== undefined && (value.clear === true || value.stored === true)) ||
        (value.clear === true && value.stored !== undefined) ||
        (value.prefix !== undefined && value.secretRef === undefined)),
  );
  if (contradictory) {
    return yield* invalid(
      "Give `secretRef`, `{ stored: true }` or `{ clear: true }` alone, and `prefix` only with `secretRef`.",
    );
  }
  const entries = [
    ...givenByKey.values(),
    ...[...stored]
      .filter(([key]) => !givenByKey.has(key))
      .map(([, name]) => [name, undefined] as const),
  ].flatMap(([name, value]) => {
    const storedName = stored.get(variableKey(name));
    const resolved = resolveValue(value, storedName !== undefined);
    if (resolved === undefined) return [];
    const kept = typeof resolved === "object" && "stored" in resolved;
    return [[kept ? (storedName ?? name) : name, resolved] as const];
  });
  // Checked before any secretRef is used: each one is good for a single save.
  for (const [name, value] of entries) {
    if (typeof value === "string") continue;
    if ("stored" in value) {
      const key = variableKey(name);
      if (duplicateStoredHeaders.has(key)) {
        return yield* invalid(
          `Multiple stored headers match ${name}. Give it a replacement value or \`{ clear: true }\` to resolve the duplicates.`,
        );
      }
      if (!stored.has(key)) return yield* invalid(`No secret is stored for ${name}.`);
    }
    if ("secretRef" in value && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  // The shared servers' rule: a saved secret goes only to the URL or command line it was saved for.
  const sameDestination =
    transport?.type === "stdio"
      ? transport.command === server.command &&
        transport.args.length === (server.args ?? []).length &&
        transport.args.every((arg, index) => arg === server.args?.[index])
      : transport !== undefined &&
        server.url !== undefined &&
        sameMcpServerBinding({ url: transport.url }, { url: server.url });
  const savedOAuth =
    server.url !== undefined && transport?.type === "http" ? transport.oauth : undefined;
  const storedOAuthSecret =
    savedOAuth?.clientSecret?.sensitive === true && savedOAuth.clientSecret.value !== "";
  // On the same URL, an omitted `oauth` keeps the saved client and pins; on a new URL, a stored
  // secret still flows into the repoint guard below instead of being dropped silently.
  const requestedOAuth =
    server.oauth === undefined && savedOAuth !== undefined && (sameDestination || storedOAuthSecret)
      ? {
          clientId: savedOAuth.clientId,
          ...(sameDestination &&
          savedOAuth.clientSecret !== undefined &&
          !savedOAuth.clientSecret.sensitive
            ? { clientSecret: savedOAuth.clientSecret.value }
            : {}),
        }
      : server.oauth;
  const oauthSecret =
    requestedOAuth === undefined
      ? undefined
      : resolveValue(requestedOAuth.clientSecret, storedOAuthSecret);
  if (oauthSecret !== undefined && typeof oauthSecret !== "string") {
    if ("stored" in oauthSecret && !storedOAuthSecret) {
      return yield* invalid("No OAuth client secret is stored for this server.");
    }
    if ("secretRef" in oauthSecret && projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
  }
  const savedOAuthPins = sameDestination ? savedOAuth : undefined;
  const oauthIssuer =
    requestedOAuth === undefined
      ? undefined
      : yield* resolveOAuthPin("issuer", requestedOAuth.issuer, savedOAuthPins?.issuer);
  const oauthTokenEndpoint =
    requestedOAuth === undefined
      ? undefined
      : yield* resolveOAuthPin(
          "tokenEndpoint",
          requestedOAuth.tokenEndpoint,
          savedOAuthPins?.tokenEndpoint,
        );
  const kept = [
    ...entries.flatMap(([name, value]) =>
      typeof value !== "string" && "stored" in value ? [name] : [],
    ),
    ...(oauthSecret !== undefined && typeof oauthSecret !== "string" && "stored" in oauthSecret
      ? ["oauth.clientSecret"]
      : []),
  ];
  if (!sameDestination && kept.length > 0) {
    return yield* invalid(
      `Saved secrets (${kept.join(", ")}) only go where they were saved. With a new ${server.url === undefined ? "command or args" : "url"}, give each a new value or \`{ clear: true }\`.`,
    );
  }
  const secretRequests = yield* SecretRequests.SecretRequests;
  const variables = yield* Effect.forEach(
    entries,
    ([name, value]): Effect.Effect<McpServerVariable, OrchestratorMcpFailure> =>
      typeof value === "string"
        ? Effect.succeed({ name, value, sensitive: false })
        : "stored" in value
          ? Effect.succeed({ name, value: "", sensitive: true, valueRedacted: true })
          : secretRequests.consume({ ref: value.secretRef, projectId: projectId! }).pipe(
              Effect.mapError((error) => invalid(error.message)),
              Effect.map((secret) => ({
                name,
                value: (value.prefix ?? "") + secret,
                sensitive: true,
              })),
            ),
  );
  const clientSecret =
    oauthSecret === undefined
      ? undefined
      : typeof oauthSecret === "string"
        ? { value: oauthSecret, sensitive: false }
        : "stored" in oauthSecret
          ? { value: "", sensitive: true, valueRedacted: true }
          : yield* secretRequests
              .consume({ ref: oauthSecret.secretRef, projectId: projectId! })
              .pipe(
                Effect.mapError((error) => invalid(error.message)),
                Effect.map((secret) => ({
                  value: (oauthSecret.prefix ?? "") + secret,
                  sensitive: true,
                })),
              );
  const oauth =
    requestedOAuth === undefined
      ? {}
      : {
          oauth: {
            clientId: requestedOAuth.clientId,
            ...(oauthIssuer === undefined ? {} : { issuer: oauthIssuer }),
            ...(oauthTokenEndpoint === undefined ? {} : { tokenEndpoint: oauthTokenEndpoint }),
            ...(clientSecret === undefined ? {} : { clientSecret }),
          },
        };
  return {
    enabled: server.enabled ?? true,
    transport:
      server.command === undefined
        ? { type: "http" as const, url: server.url!, headers: variables, ...oauth }
        : {
            type: "stdio" as const,
            command: server.command,
            args: server.args ?? [],
            env: variables,
          },
  } satisfies McpServerConfig;
});

/** A project's entry: its own server, or with only `enabled`, a switch on the environment's. */
const projectServerEntry = Effect.fn("EnvironmentToolkit.projectServerEntry")(function* (
  server: McpServerInput,
  existing: McpServerProjectOverride | undefined,
  inherited: McpServerConfig | undefined,
  projectId: ProjectId | undefined,
) {
  if (server.command !== undefined || server.url !== undefined) {
    const config = yield* mcpServerConfig(server, existing, projectId);
    return server.eager === undefined ? config : { ...config, eager: server.eager };
  }
  if (
    server.args !== undefined ||
    server.env !== undefined ||
    server.headers !== undefined ||
    server.oauth !== undefined ||
    server.eager !== undefined ||
    server.enabled === undefined
  ) {
    return yield* invalid(
      "Give `command` or `url`, or only `enabled` to switch the environment's.",
    );
  }
  if (inherited === undefined) {
    return yield* invalid("The environment has no server by that name to switch.");
  }
  return { enabled: server.enabled } satisfies McpServerProjectOverride;
});

const requireProject = Effect.fn("EnvironmentToolkit.requireProject")(function* (
  projectId: ProjectId,
) {
  const projects = yield* Project.ProjectService;
  const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
  if (Option.isNone(project)) return yield* invalid("The project was not found.");
});

const GB = 1e9;
const gigabytes = (bytes: number) => Math.round((bytes / GB) * 10) / 10;

const machine = Effect.gen(function* () {
  const hostResources = yield* HostResources.HostResources;
  const [snapshot, pressure] = yield* Effect.all([hostResources.read, hostResources.readPressure], {
    concurrency: "unbounded",
  });
  return {
    pressure: {
      memory: pressure.memory,
      cpu: pressure.cpu,
      io: pressure.io,
      disk: pressure.disk,
    },
    cpuCount: snapshot.cpuCount,
    cpuUsedPercent:
      snapshot.cpuUtilization === null ? null : Math.round(snapshot.cpuUtilization * 100),
    memoryAvailableGb: gigabytes(snapshot.availableMemoryBytes),
    memoryTotalGb: gigabytes(snapshot.totalMemoryBytes),
    diskFreeGb:
      snapshot.diskFreeBytes === undefined || snapshot.diskFreeBytes === null
        ? null
        : gigabytes(snapshot.diskFreeBytes),
  };
});

const access = Effect.gen(function* () {
  const context = yield* readCaller();
  const environment = yield* Environment.ServerEnvironment;
  const descriptor = yield* environment.getDescriptor;
  if (descriptor.environmentId !== context.scope.environmentId)
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This credential belongs to another environment.",
    });
  return { ...context, descriptor, settings: yield* Settings.ServerSettingsService };
});
export const layer = McpToolAccess.toLayer(EnvironmentToolkit, {
  t3_environment_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const { descriptor, settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      return {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        serverVersion: descriptor.serverVersion,
        platform: descriptor.platform,
        preferences: preferences(current),
        machine: yield* machine,
      };
    }),
  ),
  t3_environment_preferences_update: McpToolAccess.writesEnvironment((patch, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const { settings } = yield* access;
        return preferences(
          yield* settings.updateSettings(patch).pipe(Effect.mapError(unavailable)),
        );
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
  t3_mcp_servers_read: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const { settings } = yield* access;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      if (projectId !== undefined) yield* requireProject(projectId);
      return mcpServersView(current, projectId);
    }),
  ),
  t3_mcp_server_update: McpToolAccess.writesEnvironment(({ projectId, name, server }, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const update = Effect.gen(function* () {
        const { caller } = yield* check;
        const { settings } = yield* access;

        if (
          server?.eager !== undefined &&
          isManagedSettingPath(settings.managedPolicy, "eagerMcpServers")
        )
          return yield* invalid("A policy sets which servers start with every session.");
        if (projectId !== undefined) {
          yield* requireProject(projectId);
          const saved = yield* settings
            .modifyProjectMcpServer(projectId, name, (current, inherited) =>
              server === null
                ? Effect.succeed(null)
                : projectServerEntry(server, current, inherited, caller?.projectId),
            )
            .pipe(
              Effect.mapError((error) =>
                error._tag === "OrchestratorMcpFailure" ? error : unavailable(),
              ),
            );
          return mcpServersView(saved, projectId);
        }
        // Checked and resolved on the snapshot being written, so a concurrent repoint can't take a kept secret.
        const saved = yield* (yield* McpSignIn.McpSignIn)
          .saveServer({
            threadId: scope.thread?.threadId,
            name,
            config: (previous) =>
              server === null
                ? Effect.succeed(null)
                : mcpServerConfig(server, previous, caller?.projectId),
            eager: server?.eager,
          })
          .pipe(
            Effect.mapError((error) => {
              if (error._tag === "OrchestratorMcpFailure") return error;
              if (error._tag === "ProviderMcpSignInError") {
                return new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.detail,
                });
              }
              return unavailable();
            }),
          );
        return mcpServersView(saved, undefined);
      });
      return yield* scope.thread === undefined
        ? update
        : executor.withLock(scope.thread.threadId, update);
    }),
  ),
});
