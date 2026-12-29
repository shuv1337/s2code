import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProjectId, SecretRef, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { HostPressureLevel } from "@t3tools/contracts/resourceTelemetry";
import {
  BackgroundActivityProfile,
  BackgroundActivityProfileSelection,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as HostResources from "../../../resourceTelemetry/HostResources.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const PreferenceFields = {
  environmentName: ServerSettings.fields.environmentName,
  defaultThreadEnvMode: ServerSettings.fields.defaultThreadEnvMode,
  newWorktreesStartFromOrigin: ServerSettings.fields.newWorktreesStartFromOrigin,
  enableProviderUpdateChecks: ServerSettings.fields.enableProviderUpdateChecks,
  s2codeAttributionEnabled: Schema.optionalKey(Schema.Boolean),
  backgroundActivity: Schema.Struct({ profile: BackgroundActivityProfileSelection }),
  sourceControlWritingStyle: Schema.Struct({
    mode: Schema.String,
    followChangeRequestTemplates: Schema.Boolean,
    customInstructions: Schema.String,
    truncated: Schema.Boolean,
  }),
};
const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    ServerEnvironment.ServerEnvironment,
    Settings.ServerSettingsService,
    ThreadCommandExecutor.ThreadCommandExecutor,
    HostResources.HostResources,
    McpSignIn.McpSignIn,
  ],
};
const Machine = Schema.Struct({
  pressure: Schema.Struct({
    memory: HostPressureLevel,
    cpu: HostPressureLevel,
    io: HostPressureLevel,
    disk: HostPressureLevel,
  }).annotate({
    description:
      "Whether work here is stalling, by cause. `none` is fine even when busy; `elevated` slows agents; `severe` stalls or fails them.",
  }),
  cpuCount: Schema.Number,
  cpuUsedPercent: Schema.NullOr(Schema.Number),
  memoryAvailableGb: Schema.Number,
  memoryTotalGb: Schema.Number,
  diskFreeGb: Schema.NullOr(Schema.Number),
});
const EnvironmentReadTool = Tool.make("t3_environment_read", {
  ...shared,
  description:
    "Read server identity, preferences and load. Compare `machine` across linked environments to find the least loaded. Use `orchestrator_capabilities` for providers and models.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: Schema.Struct({
    environmentId: ExecutionEnvironmentDescriptor.fields.environmentId,
    label: Schema.String,
    serverVersion: Schema.String,
    platform: ExecutionEnvironmentDescriptor.fields.platform,
    preferences: Schema.Struct(PreferenceFields),
    /** Absent from older servers. */
    machine: Schema.optionalKey(Machine),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const EnvironmentPreferencesTool = Tool.make("t3_environment_preferences_update", {
  ...shared,
  description: "Live full-access or default callers only. Omitted fields stay. `''` clears.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    environmentName: ServerSettingsPatch.fields.environmentName,
    defaultThreadEnvMode: ServerSettingsPatch.fields.defaultThreadEnvMode,
    newWorktreesStartFromOrigin: ServerSettingsPatch.fields.newWorktreesStartFromOrigin,
    enableProviderUpdateChecks: ServerSettingsPatch.fields.enableProviderUpdateChecks,
    s2codeAttributionEnabled: ServerSettingsPatch.fields.s2codeAttributionEnabled,
    backgroundActivity: Schema.optionalKey(Schema.Struct({ profile: BackgroundActivityProfile })),
    sourceControlWritingStyle: ServerSettingsPatch.fields.sourceControlWritingStyle,
  }),
  success: Schema.Struct(PreferenceFields),
}).annotate(Tool.Destructive, true);
// A secret is never a plain value: settings.json holds plain values as written.
const McpValueRead = Schema.Union([Schema.String, Schema.Struct({ stored: Schema.Boolean })]);
// One object shape keeps the schema small. No null: clients may send it for an omitted field.
const McpValueWrite = Schema.Union([
  Schema.String,
  Schema.Struct({
    secretRef: Schema.optionalKey(SecretRef),
    prefix: Schema.optionalKey(Schema.String),
    stored: Schema.optionalKey(Schema.Boolean),
    clear: Schema.optionalKey(Schema.Boolean),
  }),
]).annotate({
  message: "Expected a string or value directive. To remove a value, pass `{ clear: true }`.",
});
const McpOAuthPinWrite = Schema.String.annotate({
  message: 'Expected an https:// URL string, or `""` to clear.',
});
const mcpOAuth = <Value extends Schema.Top, Pin extends Schema.Top>(value: Value, pin: Pin) =>
  Schema.Struct({
    clientId: TrimmedNonEmptyString,
    issuer: Schema.optionalKey(pin),
    tokenEndpoint: Schema.optionalKey(pin),
    clientSecret: Schema.optionalKey(value),
  });
const mcpServerFields = <Value extends Schema.Top, Pin extends Schema.Top>(
  value: Value,
  pin: Pin,
) =>
  Schema.Struct({
    enabled: Schema.optionalKey(Schema.Boolean),
    command: Schema.optionalKey(TrimmedNonEmptyString),
    args: Schema.optionalKey(Schema.Array(Schema.String)),
    eager: Schema.optionalKey(Schema.Boolean),
    env: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    url: Schema.optionalKey(TrimmedNonEmptyString),
    headers: Schema.optionalKey(Schema.Record(TrimmedNonEmptyString, value)),
    oauth: Schema.optionalKey(mcpOAuth(value, pin)),
  });
const mcpShared = {
  ...shared,
  dependencies: [...shared.dependencies, SecretRequests.SecretRequests, Project.ProjectService],
};
const McpServersReadTool = Tool.make("t3_mcp_servers_read", {
  ...mcpShared,
  description:
    "List the environment's MCP servers, or with `projectId` that project's own. A secret shows as `{ stored }`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead, TrimmedNonEmptyString)),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);
const McpServerUpdateTool = Tool.make("t3_mcp_server_update", {
  ...mcpShared,
  description:
    "Add, replace or remove (`server: null`) an environment MCP server. Live full-access/default caller only. `command` (+ `args`, `env`; `eager` starts with every session) or `url` (+ `headers`, `oauth` for registered clients like Google; `issuer`/`tokenEndpoint` keep on omit, `''` clears). Values save as written; secrets: `${ENV_VAR}` or `{ secretRef, prefix? }` from `request_secret`. Omitted/blank/`{ stored: true }` keeps a saved secret; `{ clear: true }` drops it. To rename a key, clear the old and set the new. New url/command needs saved secrets resent or cleared. With `projectId`, project-only; `{ enabled }` alone switches the environment's.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    projectId: Schema.optional(ProjectId),
    name: McpServerName,
    server: Schema.NullOr(mcpServerFields(McpValueWrite, McpOAuthPinWrite)),
  }),
  success: Schema.Struct({
    servers: Schema.Record(McpServerName, mcpServerFields(McpValueRead, TrimmedNonEmptyString)),
  }),
}).annotate(Tool.Destructive, true);
export const EnvironmentToolkit = Toolkit.make(
  EnvironmentReadTool,
  EnvironmentPreferencesTool,
  McpServersReadTool,
  McpServerUpdateTool,
);
