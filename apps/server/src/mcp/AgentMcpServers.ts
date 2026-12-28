/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to T3's list. Read-only: T3 never writes a provider's config.
 */
import {
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
  type AgentMcpServerWithheldValue,
} from "@t3tools/contracts/agentTools";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import {
  ClaudeSettings,
  CodexSettings,
  resolveProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as McpServerIcons from "./McpServerIcons.ts";
import {
  type AgentMcpReferenceStyle,
  redactArguments,
  redactCommand,
  redactServerUrl,
} from "@t3tools/shared/agentMcpServerRedaction";
import * as Stream from "effect/Stream";
import { type ParseError } from "jsonc-parser";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly withheld: ReadonlyArray<AgentMcpServerWithheldValue>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

const headerKey = (name: string) => name.toLowerCase();

const plainReference = (value: string) => (REFERENCE.test(value) ? value : undefined);

function noteWithheld(
  valuesToEnter: Array<string>,
  withheld: Array<AgentMcpServerWithheldValue>,
  values: ReadonlyArray<AgentMcpServerWithheldValue>,
) {
  for (const value of values) {
    withheld.push(value);
    valuesToEnter.push(
      value.kind === "argument"
        ? `argument ${value.index + 1}`
        : value.kind === "url"
          ? "URL"
          : "command",
    );
  }
}

/**
 * Written values stay behind for the user to enter again; a plain reference or "" comes along.
 * A blank name would fail the whole server's decode, so it is skipped, and only the first entry
 * per `key` is kept so a discarded duplicate never asks for a value.
 */
function variables(
  record: unknown,
  valuesToEnter: Array<string>,
  label = (name: string) => name,
  key = (name: string) => name,
  reference: (value: string) => string | undefined = plainReference,
) {
  if (!isRecord(record)) return [];
  const seen = new Set<string>();
  return Object.entries(record).flatMap(([rawName, value]) => {
    const name = rawName.trim();
    if (name === "" || typeof value !== "string" || seen.has(key(name))) return [];
    seen.add(key(name));
    if (value === "") return [{ name, value, sensitive: false }];
    const carried = reference(value);
    if (carried !== undefined) return [{ name, value: carried, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor, GitHub Copilot, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(
  name: string,
  entry: unknown,
  style: AgentMcpReferenceStyle,
  project?: string,
): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const withheld: Array<AgentMcpServerWithheldValue> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  // As in a pasted settings.json entry: `enabled` wins over `disabled` when both are set.
  const disabled = "enabled" in entry ? entry.enabled === false : entry.disabled === true;
  const common = {
    valuesToEnter,
    withheld,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const sourceArgs = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    const safeCommand = redactCommand(command, style);
    const safeArgs = redactArguments(sourceArgs, style);
    noteWithheld(valuesToEnter, withheld, safeCommand.withheld);
    noteWithheld(valuesToEnter, withheld, safeArgs.withheld);
    return found(
      name,
      {
        type: "stdio",
        command: safeCommand.command,
        args: safeArgs.args,
        env: variables(entry.env, valuesToEnter),
      },
      common,
    );
  }
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (url === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  // Claude's WebSocket servers aren't HTTP ones, and T3 has no transport for them.
  if (entry.type === "ws") return undefined;
  const safeUrl = redactServerUrl(url, style);
  noteWithheld(valuesToEnter, withheld, safeUrl.withheld);
  const headers = variables(
    entry.headers,
    valuesToEnter,
    (header) => `${header} header`,
    headerKey,
  );
  return found(name, { type: "http", url: safeUrl.url, headers }, common);
}

function jsonServers(
  servers: unknown,
  style: AgentMcpReferenceStyle,
  project?: string,
): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(
    ([name, entry]) => jsonEntry(name, entry, style, project) ?? [],
  );
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(
  text: string,
  style: AgentMcpReferenceStyle,
): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers, style) : [];
}

export const parseCursorJson = (text: string) => parseMcpServersJson(text, "cursor");
export const parseLiteralMcpServersJson = (text: string) => parseMcpServersJson(text, "literal");

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers, "claude"),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, "claude", folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const withheld: Array<AgentMcpServerWithheldValue> = [];
    const common = {
      valuesToEnter,
      withheld,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap((item) => {
      // Codex also takes `{ name, source }`; T3 starts the server on its own host either way.
      const variable = (
        typeof item === "string" ? item : isRecord(item) ? stringOf(item.name) : undefined
      )?.trim();
      return variable ? [{ name: variable, value: `\${${variable}:-}` }] : [];
    });
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const sourceArgs = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const safeCommand = redactCommand(command, "literal");
      const safeArgs = redactArguments(sourceArgs, "literal");
      noteWithheld(valuesToEnter, withheld, safeCommand.withheld);
      noteWithheld(valuesToEnter, withheld, safeArgs.withheld);
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return (
        found(
          name,
          { type: "stdio", command: safeCommand.command, args: safeArgs.args, env },
          common,
        ) ?? []
      );
    }
    const url = stringOf(entry.url);
    if (url === undefined) return [];
    const safeUrl = redactServerUrl(url, "literal");
    noteWithheld(valuesToEnter, withheld, safeUrl.withheld);
    const bearer = stringOf(entry.bearer_token_env_var)?.trim();
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, (header) => `${header} header`, headerKey),
        ...(bearer ? [{ name: "Authorization", value: `Bearer \${${bearer}}` }] : []),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) => {
              const name = header.trim();
              const reference = stringOf(variable)?.trim();
              return name && reference ? [{ name, value: `\${${reference}:-}` }] : [];
            })
          : []),
      ],
      headerKey,
    );
    return found(name, { type: "http", url: safeUrl.url, headers }, common) ?? [];
  });
}

const OPENCODE_ENTRY_KEYS = new Set([
  "type",
  "command",
  "environment",
  "url",
  "headers",
  "enabled",
  "disabled",
]);
const OPENCODE_OAUTH_KEYS = new Set(["client_id", "clientId", "client_secret", "clientSecret"]);
const OPENCODE_ENV = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g;
const OPENCODE_REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;

// OpenCode writes `{env:NAME}` where T3 reads `${NAME}`. They differ for an unset variable only:
// OpenCode starts the server with an empty value, T3 leaves the server out and names the variable.
const fromOpenCodeEnv = (text: string) =>
  text.replace(OPENCODE_ENV, (_match, name: string) => `\${${name}}`);
// `{file:path}` and a reference inside other text are values to enter: T3 reads neither.
const openCodeReference = (value: string) =>
  OPENCODE_REFERENCE.test(value) ? fromOpenCodeEnv(value) : undefined;
const isOpenCodeServer = (entry: unknown): entry is Record<string, unknown> =>
  isRecord(entry) && (entry.type === "local" || entry.type === "remote");

function openCodeEntry(name: string, entry: Record<string, unknown>): FoundMcpServer | undefined {
  const valuesToEnter: Array<string> = [];
  const withheld: Array<AgentMcpServerWithheldValue> = [];
  // T3 keeps a registered client's id and secret; every other sign-in setting is left out.
  const oauth = entry.type === "remote" && isRecord(entry.oauth) ? entry.oauth : {};
  const clientId = (stringOf(oauth.client_id) ?? stringOf(oauth.clientId))?.trim() || undefined;
  const dropped = Object.keys(entry).flatMap((key) => {
    if (OPENCODE_ENTRY_KEYS.has(key)) return [];
    if (key !== "oauth" || clientId === undefined) return [key];
    return Object.keys(oauth).flatMap((setting) =>
      OPENCODE_OAUTH_KEYS.has(setting) ? [] : [`oauth.${setting}`],
    );
  });
  const common = {
    valuesToEnter,
    withheld,
    dropped,
    disabled: entry.disabled === true || entry.enabled === false,
  };
  if (entry.type === "local") {
    const [command, ...args] = Array.isArray(entry.command)
      ? entry.command.filter((part) => typeof part === "string")
      : [];
    const safeCommand = redactCommand(command ?? "", "opencode");
    const safeArgs = redactArguments(args, "opencode");
    noteWithheld(valuesToEnter, withheld, safeCommand.withheld);
    noteWithheld(valuesToEnter, withheld, safeArgs.withheld);
    const env = variables(
      entry.environment,
      valuesToEnter,
      undefined,
      undefined,
      openCodeReference,
    );
    return found(
      name,
      { type: "stdio", command: safeCommand.command, args: safeArgs.args, env },
      common,
    );
  }
  const headers = variables(
    entry.headers,
    valuesToEnter,
    (header) => `${header} header`,
    headerKey,
    openCodeReference,
  );
  const secret = stringOf(oauth.client_secret) ?? stringOf(oauth.clientSecret);
  const secretReference = secret === undefined ? undefined : openCodeReference(secret);
  if (clientId !== undefined && secret !== undefined && secretReference === undefined) {
    valuesToEnter.push("OAuth client secret");
  }
  const safeUrl = redactServerUrl(stringOf(entry.url) ?? "", "opencode");
  noteWithheld(valuesToEnter, withheld, safeUrl.withheld);
  return found(
    name,
    {
      type: "http",
      url: safeUrl.url,
      headers,
      ...(clientId === undefined
        ? {}
        : {
            oauth: {
              clientId: fromOpenCodeEnv(clientId),
              ...(secret === undefined
                ? {}
                : {
                    clientSecret: {
                      value: secretReference ?? "",
                      sensitive: secretReference === undefined,
                    },
                  }),
            },
          }),
    },
    common,
  );
}

/**
 * OpenCode's and Shuvcode's `opencode.json`: `mcp.servers.<name>`, or `mcp.<name>` as older
 * configs write it. As both CLIs read it, an entry with a `type` is a server whatever its name,
 * so `mcp.servers` holds servers only when it isn't one itself.
 */
export function parseOpenCodeJson(text: string): ReadonlyArray<FoundMcpServer> {
  // The CLIs ignore a file that doesn't parse, where the parser would still hand back its start.
  const errors: Array<ParseError> = [];
  const file: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isRecord(file) || !isRecord(file.mcp)) return [];
  const { servers } = file.mcp;
  // The CLIs let `mcp.servers` win over an older entry of the same name.
  const entries = new Map([
    ...Object.entries(file.mcp),
    ...(isRecord(servers) && !isOpenCodeServer(servers) ? Object.entries(servers) : []),
  ]);
  return [...entries].flatMap(([name, entry]) =>
    isOpenCodeServer(entry) ? (openCodeEntry(name, entry) ?? []) : [],
  );
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const enabledInstances = (
  providerInstances: ProviderInstanceConfigMap,
  driver: "claudeAgent" | "codex" | "githubCopilot",
) =>
  Object.values(providerInstances).filter(
    (instance) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
  );

const configFiles = Effect.fn("AgentMcpServers.configFiles")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const dir = (variable: string, fallback: string) => {
    const value = env[variable]?.trim();
    return value === undefined || value.length === 0 ? path.join(home, fallback) : value;
  };
  // An instance's own environment can move its home, as it does when T3 starts the agent.
  const variable = (instance: ProviderInstanceConfig, name: string) => {
    const value = instance.environment?.findLast((entry) => entry.name === name)?.value;
    return (
      (typeof value === "string" ? expandHomeVariable(name, value, home) : env[name])?.trim() ?? ""
    );
  };
  const claudeFiles: Array<string> = [];
  for (const instance of enabledInstances(providerInstances, "claudeAgent")) {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const configDir = variable(instance, "CLAUDE_CONFIG_DIR");
    // Without CLAUDE_CONFIG_DIR, Claude keeps .claude.json in the home folder, not ~/.claude.
    const folder =
      config.value.homePath.trim().length > 0 || configDir.length > 0
        ? yield* resolveClaudeHomePath(config.value, { CLAUDE_CONFIG_DIR: configDir })
        : home;
    claudeFiles.push(path.join(folder, ".claude.json"));
  }
  const codexFiles: Array<string> = [];
  for (const instance of enabledInstances(providerInstances, "codex")) {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const codexHome = variable(instance, "CODEX_HOME");
    // Managed Codex keeps its configured shared home and sets CODEX_HOME itself at launch.
    const settings =
      config.value.setupMode !== "managed" &&
      config.value.homePath.trim().length === 0 &&
      codexHome.length > 0
        ? { ...config.value, homePath: codexHome }
        : config.value;
    // A shadow home links the shared home's config.toml.
    const layout = yield* resolveCodexHomeLayout(settings);
    codexFiles.push(path.join(layout.sharedHomePath, "config.toml"));
  }
  const copilotHome = path.join(home, ".copilot");
  const copilotFiles = [
    dir("COPILOT_HOME", ".copilot"),
    ...enabledInstances(providerInstances, "githubCopilot").map(
      (instance) => variable(instance, "COPILOT_HOME") || copilotHome,
    ),
  ].map((folder) => path.join(folder, "mcp-config.json"));
  const unique = (files: Array<string>) => [...new Set(files)];
  return [
    ...unique(claudeFiles).map((file) => ({
      agent: "Claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      path: file,
      parse: parseClaudeJson,
    })),
    ...unique(codexFiles).map((file) => ({
      agent: "Codex",
      driver: ProviderDriverKind.make("codex"),
      path: file,
      parse: parseCodexToml,
    })),
    {
      agent: "Cursor",
      driver: ProviderDriverKind.make("cursor"),
      // CURSOR_CONFIG_DIR moves only Cursor's cli-config.json; it loads MCP servers from here.
      path: path.join(home, ".cursor", "mcp.json"),
      parse: parseCursorJson,
    },
    ...unique(copilotFiles).map((file) => ({
      agent: "GitHub Copilot",
      driver: ProviderDriverKind.make("githubCopilot"),
      path: file,
      parse: parseLiteralMcpServersJson,
    })),
    {
      agent: "Kiro",
      driver: ProviderDriverKind.make("kiro"),
      path: path.join(home, ".kiro", "settings", "mcp.json"),
      parse: parseLiteralMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "config", "mcp_config.json"),
      parse: parseLiteralMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      parse: parseLiteralMcpServersJson,
    },
    {
      agent: "fx",
      driver: ProviderDriverKind.make("fx"),
      path: path.join(dir("FX_HOME", ".fx"), "mcp.json"),
      parse: parseLiteralMcpServersJson,
    },
    // Both run on the OpenCode driver and read either file name from `$OPENCODE_CONFIG_DIR`, else
    // from their own folder under `$XDG_CONFIG_HOME`. A folder both read lists under the first.
    ...(["Shuvcode", "OpenCode"] as const).flatMap((agent) =>
      ["opencode.json", "opencode.jsonc"].map((file) => ({
        agent,
        driver: ProviderDriverKind.make("opencode"),
        path: path.join(
          env.OPENCODE_CONFIG_DIR?.trim() ||
            path.join(dir("XDG_CONFIG_HOME", ".config"), agent.toLowerCase()),
          file,
        ),
        parse: parseOpenCodeJson,
      })),
    ),
  ] satisfies ReadonlyArray<ConfigFile>;
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({
  name,
  transport,
  unsupported,
  withheld,
}: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Another sign-in client is another server. Its secret here is a reference or left to enter.
  const oauth = transport.type === "http" ? transport.oauth : undefined;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...(oauth === undefined ? [] : ["oauth", oauth.clientId, oauth.clientSecret?.value ?? ""]),
    ...withheld.map((value) =>
      value.kind === "argument" ? `withheld:argument:${value.index}` : `withheld:${value.kind}`,
    ),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
  }
>()("t3/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    // The instances the registry runs, project-enabled ones included. Unreadable settings name
    // no Claude or Codex instance, so no file of theirs is offered.
    const providerInstances = yield* serverSettings.getSettings.pipe(
      Effect.map(deriveProviderInstanceConfigMap),
      Effect.orElseSucceed((): ProviderInstanceConfigMap => ({})),
    );
    return yield* listFrom(fs, icons, providerInstances).pipe(
      Effect.provideService(Path.Path, path),
    );
  });
  return AgentMcpServers.of({ list: list() });
});

export const layer = Layer.effect(AgentMcpServers, make);

export const AGENT_MCP_CONFIG_MAX_BYTES = 1024 * 1024;

const readConfigFile = Effect.fn("AgentMcpServers.readConfigFile")(function* (
  fs: FileSystem.FileSystem,
  file: string,
) {
  const chunks = yield* Stream.runCollect(
    fs.stream(file, { bytesToRead: AGENT_MCP_CONFIG_MAX_BYTES + 1 }),
  );
  const size = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (size > AGENT_MCP_CONFIG_MAX_BYTES) return undefined;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
});

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (
  fs: FileSystem.FileSystem,
  icons: Option.Option<McpServerIcons.McpServerIcons["Service"]>,
  providerInstances: ProviderInstanceConfigMap,
) {
  const home = yield* HostProcess.HomeDirectory;
  const tilde = (file: string) => {
    const relative = workspaceRelativeFilePath(file, home);
    if (relative === null) return file;
    return relative === "." ? "~" : `~/${relative}`;
  };
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  // A file two agents reach, such as one symlinked into both folders, names its servers once.
  const read = new Set<string>();
  for (const config of yield* configFiles(providerInstances)) {
    const file = yield* fs.realPath(config.path).pipe(Effect.orElseSucceed(() => config.path));
    if (read.has(file)) continue;
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    const text = yield* readConfigFile(fs, file).pipe(Effect.option);
    if (Option.isNone(text) || text.value === undefined) continue;
    const contents = text.value;
    read.add(file);
    // A file the agent itself couldn't read either names nothing worth offering.
    const servers = yield* Effect.try({
      try: () => config.parse(contents),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const { project, disabled, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
      } else {
        existing.sources.push(source);
        // Every file's settings T3 leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  if (Option.isNone(icons)) return { servers };
  return {
    servers: yield* Effect.forEach(
      servers,
      (server) =>
        server.transport?.type !== "http" || server.transport.url === "https://redacted.invalid/"
          ? Effect.succeed(server)
          : icons.value
              .iconFor(server.transport.url)
              .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon }))),
      { concurrency: 4 },
    ),
  };
});
