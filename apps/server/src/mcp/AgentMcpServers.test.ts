import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";
import { AgentMcpServers as AgentMcpServersPayload } from "@t3tools/contracts/agentTools";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  parseCursorJson,
  parseLiteralMcpServersJson,
  parseOpenCodeJson,
} from "./AgentMcpServers.ts";
import * as McpServerIcons from "./McpServerIcons.ts";

const fakeCredential = (agent: string, position: string) =>
  `obviously-fake-${agent}-${position}-credential`;

const secretArguments = (agent: string) => [
  "--token",
  fakeCredential(agent, "flag-value"),
  `--api-key=${fakeCredential(agent, "flag-equals")}`,
  `PASSWORD=${fakeCredential(agent, "assignment")}`,
  "-H",
  `Authorization: ${fakeCredential(agent, "header")}`,
  `https://user:${fakeCredential(agent, "argument-userinfo")}@mcp.example/path?key=${fakeCredential(agent, "argument-query")}`,
  `sk-obviously-fake-${agent}-token-shaped-1234567890`,
];

const secretUrl = (agent: string) =>
  `https://user:${fakeCredential(agent, "url-userinfo")}@mcp.example/sk-obviously-fake-${agent}-path-token-1234567890?key=${fakeCredential(agent, "url-query")}`;

const plantedCredentials = (agent: string) => [
  fakeCredential(agent, "flag-value"),
  fakeCredential(agent, "flag-equals"),
  fakeCredential(agent, "assignment"),
  fakeCredential(agent, "header"),
  fakeCredential(agent, "argument-userinfo"),
  fakeCredential(agent, "argument-query"),
  `sk-obviously-fake-${agent}-token-shaped-1234567890`,
  fakeCredential(agent, "url-userinfo"),
  `sk-obviously-fake-${agent}-path-token-1234567890`,
  fakeCredential(agent, "url-query"),
];

const jsonConfig = (agent: string) => ({
  mcpServers: {
    local: { command: "fake-mcp", args: secretArguments(agent) },
    remote: { url: secretUrl(agent) },
  },
});

const openCodeConfig = (agent: string) => ({
  mcp: {
    servers: {
      local: { type: "local", command: ["fake-mcp", ...secretArguments(agent)] },
      remote: { type: "remote", url: secretUrl(agent) },
    },
  },
});
const encodeAgentMcpServers = Schema.encodeEffect(AgentMcpServersPayload);

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it("reads OpenCode's servers under mcp.servers and as older configs write them", () => {
  const servers = parseOpenCodeJson(
    JSON.stringify({
      mcp: {
        timeout: { startup: 5000 },
        // The older shape, beside the wrapper and a setting that is no server.
        legacy: { type: "local", command: ["legacy-mcp"], enabled: false },
        servers: {
          notes: {
            type: "local",
            command: ["{env:HOME}/bin/notes-mcp", "--stdio", "{file:~/notes.args}"],
            environment: {
              NOTES_TEAM: "{env:TEAM}",
              NOTES_KEY: "sk-live-123",
              NOTES_CERT: "{file:~/.notes/cert}",
              NOTES_URL: "https://{env:HOST}/api",
            },
            cwd: "/srv/notes",
            timeout: { startup: 5000 },
            codemode: false,
            pool: true,
          },
          tracker: {
            type: "remote",
            url: "https://{env:TRACKER_HOST}/mcp",
            headers: { Authorization: "Bearer {env:TRACKER_TOKEN}", "X-Key": "sk-live-456" },
            oauth: false,
            disabled: true,
          },
          drive: {
            type: "remote",
            url: "https://drive.example/mcp",
            oauth: { client_id: "drive-client", client_secret: "sk-live-789", scope: "files" },
          },
          switchedOff: { enabled: false },
          blank: { type: "remote", url: "https://blank.example/mcp", oauth: { client_id: " " } },
        },
      },
    }),
  );
  assert.deepStrictEqual(servers, [
    {
      name: "legacy",
      transport: { type: "stdio", command: "legacy-mcp", args: [], env: [] },
      valuesToEnter: [],
      withheld: [],
      dropped: [],
      disabled: true,
    },
    {
      name: "notes",
      transport: {
        type: "stdio",
        command: "${HOME}/bin/notes-mcp",
        args: ["--stdio", "redacted"],
        env: [
          { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
          { name: "NOTES_KEY", value: "", sensitive: true },
          { name: "NOTES_CERT", value: "", sensitive: true },
          { name: "NOTES_URL", value: "", sensitive: true },
        ],
      },
      valuesToEnter: ["argument 2", "NOTES_KEY", "NOTES_CERT", "NOTES_URL"],
      withheld: [{ kind: "argument", index: 1 }],
      dropped: ["cwd", "timeout", "codemode", "pool"],
      disabled: false,
    },
    {
      name: "tracker",
      transport: {
        type: "http",
        url: "https://${TRACKER_HOST}/mcp",
        headers: [
          { name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false },
          { name: "X-Key", value: "", sensitive: true },
        ],
      },
      valuesToEnter: ["X-Key header"],
      withheld: [],
      dropped: ["oauth"],
      disabled: true,
    },
    {
      name: "drive",
      transport: {
        type: "http",
        url: "https://drive.example/mcp",
        headers: [],
        oauth: { clientId: "drive-client", clientSecret: { value: "", sensitive: true } },
      },
      valuesToEnter: ["OAuth client secret"],
      withheld: [],
      dropped: ["oauth.scope"],
      disabled: false,
    },
    {
      name: "blank",
      transport: { type: "http", url: "https://blank.example/mcp", headers: [] },
      valuesToEnter: [],
      withheld: [],
      dropped: ["oauth"],
      disabled: false,
    },
  ]);
  // As the CLIs read it: a trailing comma is fine, a file that doesn't parse names nothing.
  const whole = `{ "mcp": { "servers": { "notes": { "type": "local", "command": ["notes-mcp"], }, }, }, }`;
  assert.deepStrictEqual(
    parseOpenCodeJson(whole).map(({ name }) => name),
    ["notes"],
  );
  assert.deepStrictEqual(parseOpenCodeJson(whole.slice(0, whole.indexOf("],"))), []);
  // A `type` makes an entry a server whatever its name, as the CLIs read it.
  assert.deepStrictEqual(
    parseOpenCodeJson(
      JSON.stringify({ mcp: { servers: { type: "remote", url: "https://servers.example/mcp" } } }),
    ).map(({ name, transport }) => ({ name, transport })),
    [
      {
        name: "servers",
        transport: { type: "http", url: "https://servers.example/mcp", headers: [] },
      },
    ],
  );
});

it("deduplicates OpenCode HTTP headers case-insensitively and keeps environment references", () => {
  const servers = parseOpenCodeJson(
    JSON.stringify({
      mcp: {
        servers: {
          api: {
            type: "remote",
            url: "https://api.example/mcp",
            headers: {
              Authorization: "Bearer {env:API_TOKEN}",
              "X-Api-Key": "sk-live-123",
              "x-api-key": "{env:OTHER_KEY}",
            },
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(servers, [
    {
      name: "api",
      transport: {
        type: "http",
        url: "https://api.example/mcp",
        headers: [
          { name: "Authorization", value: "Bearer ${API_TOKEN}", sensitive: false },
          { name: "X-Api-Key", value: "", sensitive: true },
        ],
      },
      valuesToEnter: ["X-Api-Key header"],
      withheld: [],
      dropped: [],
      disabled: false,
    },
  ]);
});

it("keeps each parser's compatible references and withholds references whose meaning would change", () => {
  const stdio = (servers: ReadonlyArray<AgentMcpServers.FoundMcpServer>) => {
    const transport = servers.find(({ name }) => name === "local")?.transport;
    return transport?.type === "stdio" ? transport : undefined;
  };
  const remote = (servers: ReadonlyArray<AgentMcpServers.FoundMcpServer>) => {
    const transport = servers.find(({ name }) => name === "remote")?.transport;
    return transport?.type === "http" ? transport : undefined;
  };
  const json = (args: ReadonlyArray<string>, url: string, command = "fake-mcp") =>
    JSON.stringify({
      mcpServers: {
        local: { command, args },
        remote: { url },
      },
    });

  const claude = parseClaudeJson(
    json(["${SAFE}", "plain"], "https://${HOST}/mcp", "${BIN}/fake-mcp"),
  );
  assert.equal(stdio(claude)?.command, "${BIN}/fake-mcp");
  assert.deepStrictEqual(stdio(claude)?.args, ["${SAFE}", "plain"]);
  assert.equal(remote(claude)?.url, "https://${HOST}/mcp");

  const cursor = parseCursorJson(
    json(
      ["${env:SAFE}", "${workspaceFolder}", "plain"],
      "https://${env:HOST}/mcp?team=${env:TEAM}",
      "${env:BIN}/fake-mcp",
    ),
  );
  assert.equal(stdio(cursor)?.command, "${env:BIN}/fake-mcp");
  assert.deepStrictEqual(stdio(cursor)?.args, ["${env:SAFE}", "redacted", "plain"]);
  assert.equal(remote(cursor)?.url, "https://${env:HOST}/mcp?team=${env:TEAM}");

  const literal = parseLiteralMcpServersJson(
    json(["${SAFE}", "plain"], "${MCP_URL}", "${MCP_COMMAND}"),
  );
  assert.equal(stdio(literal)?.command, "redacted");
  assert.deepStrictEqual(stdio(literal)?.args, ["redacted", "plain"]);
  assert.deepStrictEqual(
    literal.flatMap(({ withheld }) => withheld),
    [{ kind: "command" }, { kind: "argument", index: 0 }, { kind: "url" }],
  );

  const codex = parseCodexToml(`
[mcp_servers.local]
command = "\${MCP_COMMAND}"
args = ["\${SAFE}", "plain"]

[mcp_servers.remote]
url = "\${MCP_URL}"
`);
  assert.deepStrictEqual(
    codex.flatMap(({ withheld }) => withheld),
    [{ kind: "command" }, { kind: "argument", index: 0 }, { kind: "url" }],
  );

  const openCode = parseOpenCodeJson(
    JSON.stringify({
      mcp: {
        servers: {
          local: {
            type: "local",
            command: [
              "{file:~/mcp-command}",
              "{env:SAFE}",
              "Bearer {env:TOKEN}",
              "${LITERAL}",
              "{file:~/token}",
            ],
          },
          remote: { type: "remote", url: "https://{env:HOST}/mcp?team={env:TEAM}" },
          fileRemote: { type: "remote", url: "{file:~/mcp-url}" },
        },
      },
    }),
  );
  assert.equal(stdio(openCode)?.command, "redacted");
  assert.deepStrictEqual(stdio(openCode)?.args, [
    "${SAFE}",
    "Bearer ${TOKEN}",
    "redacted",
    "redacted",
  ]);
  assert.equal(remote(openCode)?.url, "https://${HOST}/mcp?team=${TEAM}");
  assert.deepStrictEqual(openCode.find(({ name }) => name === "local")?.withheld, [
    { kind: "command" },
    { kind: "argument", index: 2 },
    { kind: "argument", index: 3 },
  ]);
  assert.deepStrictEqual(
    openCode.find(({ name }) => name === "fileRemote"),
    {
      name: "fileRemote",
      transport: { type: "http", url: "https://redacted.invalid/", headers: [] },
      valuesToEnter: ["URL"],
      withheld: [{ kind: "url" }],
      dropped: [],
      disabled: false,
    },
  );
});

it("redacts credential-bearing URI spellings and keeps realistic non-secret arguments", () => {
  const args = [
    "--url=https://user:obviously-fake-url-secret@mcp.example/path",
    "https://user:obviously-fake-positional-secret@mcp.example/path?api_key=foo",
    "https://user:obviously-fake-reference-secret@mcp.example/path?api_key=${API_KEY}",
    "MCP_URL=postgresql://user:obviously-fake-dsn-secret@db.example/database",
    "postgresql://user:obviously-fake-dsn-query-secret@db-auth.example/app?sslmode=require",
    "redis://:obviously-fake-redis-secret@redis.example/0",
    "https://mcp.example/v1/sk-1234567890abcdef?api_key=foo",
    "--accessToken",
    "obviously-fake-camel-secret",
    "--MCPToken",
    "obviously-fake-acronym-secret",
    "--OAuthSecret=obviously-fake-oauth-secret",
    "--no-auth=true",
    "-HX-Api-Key: obviously-fake-header-secret",
    "-Hwithout-colon",
    "-h",
    "localhost",
    "--no-auth",
    "--stdio",
    'sh -c "echo sk-1234567890abcdef"',
    '{"token":"ghp_1234567890abcdefghij"}',
    "Authorization: Bearer eyJabcdefgh.eyJabcdefgh.abcdefghij",
    "Bearer ${TOKEN}",
    "${MY_COMPANY_PRODUCTION_MCP_API_TOKEN}",
    "Use basic authentication",
    "@modelcontextprotocol/server-everything-with-a-long-name",
    "/home/developer/projects/really-long-workspace-name/node_modules/.bin/mcp-server",
    "/nix/store/0123456789abcdefghijklmnopqrstuv-mcp-server/bin/server",
    "--this-is-a-very-long-command-line-flag-name",
    "ordinary-long-kebab-case-identifier-without-a-secret",
  ];
  const servers = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        local: { command: "fake-mcp", args },
        whitespace: {
          url: " https://user:obviously-fake-leading-secret@mcp.example/mcp?key=obviously-fake-query-secret ",
        },
        normalized: {
          url: "https:////user:obviously-fake-normalized-secret@mcp.example/path",
        },
        tabScheme: { url: "ht\ttps://user:obviously-fake-tab-secret@mcp.example/mcp" },
        backslashAuthority: {
          url: "https://\\/user:obviously-fake-backslash-secret@mcp.example/path",
        },
        newlineAuthority: {
          url: "https://\n/user:obviously-fake-newline-secret@mcp.example/path",
        },
        backslashPath: { url: "https://mcp.example\\sk-1234567890abcdef" },
        bareQuery: { url: "https://mcp.example/mcp?obviously-fake-bare-secret" },
      },
    }),
  );
  const local = servers.find(({ name }) => name === "local");
  assert.deepStrictEqual(local?.transport, {
    type: "stdio",
    command: "fake-mcp",
    args: [
      "--url=https://redacted@mcp.example/path",
      "https://redacted@mcp.example/path?api_key=redacted",
      "https://redacted@mcp.example/path?api_key=${API_KEY}",
      "MCP_URL=postgresql://redacted@db.example/database",
      "postgresql://redacted@db-auth.example/app?sslmode=redacted",
      "redis://redacted@redis.example/0",
      "https://mcp.example/v1/redacted?api_key=redacted",
      "--accessToken",
      "redacted",
      "--MCPToken",
      "redacted",
      "--OAuthSecret=redacted",
      "--no-auth=true",
      "-HX-Api-Key: redacted",
      "redacted",
      "-h",
      "localhost",
      "--no-auth",
      "--stdio",
      "redacted",
      "redacted",
      "redacted",
      "Bearer ${TOKEN}",
      "${MY_COMPANY_PRODUCTION_MCP_API_TOKEN}",
      "Use basic authentication",
      "@modelcontextprotocol/server-everything-with-a-long-name",
      "/home/developer/projects/really-long-workspace-name/node_modules/.bin/mcp-server",
      "/nix/store/0123456789abcdefghijklmnopqrstuv-mcp-server/bin/server",
      "--this-is-a-very-long-command-line-flag-name",
      "ordinary-long-kebab-case-identifier-without-a-secret",
    ],
    env: [],
  });
  const encoded = JSON.stringify(servers);
  for (const credential of [
    "obviously-fake-url-secret",
    "obviously-fake-positional-secret",
    "obviously-fake-reference-secret",
    "obviously-fake-dsn-secret",
    "obviously-fake-dsn-query-secret",
    "obviously-fake-redis-secret",
    "obviously-fake-camel-secret",
    "obviously-fake-acronym-secret",
    "obviously-fake-oauth-secret",
    "obviously-fake-header-secret",
    "obviously-fake-leading-secret",
    "obviously-fake-query-secret",
    "obviously-fake-normalized-secret",
    "obviously-fake-tab-secret",
    "obviously-fake-backslash-secret",
    "obviously-fake-newline-secret",
    "obviously-fake-bare-secret",
  ]) {
    assert.notInclude(encoded, credential);
  }
  const urlOf = (name: string) => {
    const transport = servers.find((server) => server.name === name)?.transport;
    return transport?.type === "http" ? transport.url : undefined;
  };
  assert.equal(urlOf("whitespace"), "https://redacted@mcp.example/mcp?key=redacted");
  assert.equal(urlOf("normalized"), "https://redacted.invalid/");
  for (const name of ["tabScheme", "backslashAuthority", "newlineAuthority", "backslashPath"]) {
    assert.equal(urlOf(name), "https://redacted.invalid/");
  }
  assert.equal(urlOf("bareQuery"), "https://mcp.example/mcp?redacted");
});

it.effect("removes planted credentials from the encoded payload for every scanned agent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const write = (file: string, contents: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, contents);
      });

    const jsonAgents = [
      ["Claude", path.join(home, ".claude.json")],
      ["Cursor", path.join(home, ".cursor", "mcp.json")],
      ["Kiro", path.join(home, ".kiro", "settings", "mcp.json")],
      ["Antigravity", path.join(home, ".gemini", "config", "mcp_config.json")],
      ["Antigravity", path.join(home, ".gemini", "antigravity", "mcp_config.json")],
      ["fx", path.join(home, ".fx", "mcp.json")],
    ] as const;
    for (const [agent, file] of jsonAgents) {
      yield* write(file, JSON.stringify(jsonConfig(agent)));
    }

    const codexArgs = secretArguments("Codex")
      .map((arg) => JSON.stringify(arg))
      .join(", ");
    yield* write(
      path.join(home, ".codex", "config.toml"),
      `[mcp_servers.local]\ncommand = "fake-mcp"\nargs = [${codexArgs}]\n\n[mcp_servers.remote]\nurl = ${JSON.stringify(secretUrl("Codex"))}\n`,
    );
    for (const agent of ["Shuvcode", "OpenCode"] as const) {
      yield* write(
        path.join(home, ".config", agent.toLowerCase(), "opencode.json"),
        JSON.stringify(openCodeConfig(agent)),
      );
    }

    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    const encoded = yield* encodeAgentMcpServers({ servers });
    const wire = JSON.stringify(encoded);
    for (const agent of [
      "Claude",
      "Codex",
      "Cursor",
      "Kiro",
      "Antigravity",
      "fx",
      "Shuvcode",
      "OpenCode",
    ]) {
      for (const planted of plantedCredentials(agent)) assert.notInclude(wire, planted);
    }

    assert.lengthOf(servers, 2);
    const local = servers.find(({ name }) => name === "local");
    const remoteServer = servers.find(({ name }) => name === "remote");
    assert.deepStrictEqual(local?.valuesToEnter, [
      "argument 2",
      "argument 3",
      "argument 4",
      "argument 6",
      "argument 7",
      "argument 8",
    ]);
    assert.deepStrictEqual(local?.withheld, [
      { kind: "argument", index: 1 },
      { kind: "argument", index: 2 },
      { kind: "argument", index: 3 },
      { kind: "argument", index: 5 },
      { kind: "argument", index: 6 },
      { kind: "argument", index: 7 },
    ]);
    assert.equal(local?.sources.length, 9);
    assert.deepStrictEqual(remoteServer?.valuesToEnter, ["URL"]);
    assert.deepStrictEqual(remoteServer?.withheld, [{ kind: "url" }]);
    assert.equal(
      remoteServer?.transport?.type === "http" ? remoteServer.transport.url : undefined,
      "https://redacted@mcp.example/redacted?key=redacted",
    );
    assert.equal(remoteServer?.sources.length, 9);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("skips an oversized config while still listing other agents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify(jsonConfig("Claude")).padEnd(
        AgentMcpServers.AGENT_MCP_CONFIG_MAX_BYTES + 1,
        " ",
      ),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { safe: { command: "safe-mcp", args: ["--stdio"] } } }),
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["safe"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("skips non-regular configs and does not fetch an icon for a withheld URL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(home, ".claude.json"));
    yield* fs.makeDirectory(path.join(home, ".kiro", "settings"), { recursive: true });
    yield* fs.writeFileString(
      path.join(home, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          hidden: { url: "${MCP_URL}" },
          visible: { url: "https://mcp.example/mcp" },
        },
      }),
    );
    const iconUrls = yield* Ref.make<ReadonlyArray<string>>([]);
    const icons = McpServerIcons.McpServerIcons.of({
      iconFor: (url) =>
        Ref.update(iconUrls, (urls) => [...urls, url]).pipe(
          Effect.as("data:image/png;base64,AA=="),
        ),
    });
    const agentLayer = AgentMcpServers.layer.pipe(
      Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(Layer.succeed(McpServerIcons.McpServerIcons, icons)),
    );
    const { servers } = yield* Effect.gen(function* () {
      const agentServers = yield* AgentMcpServers.AgentMcpServers;
      return yield* agentServers.list.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
    }).pipe(Effect.provide(agentLayer));
    assert.deepStrictEqual(yield* Ref.get(iconUrls), ["https://mcp.example/mcp"]);
    assert.deepStrictEqual(
      servers.map(({ name, transport, icon }) => ({ name, transport, icon })),
      [
        {
          name: "hidden",
          transport: { type: "http", url: "https://redacted.invalid/", headers: [] },
          icon: undefined,
        },
        {
          name: "visible",
          transport: { type: "http", url: "https://mcp.example/mcp", headers: [] },
          icon: "data:image/png;base64,AA==",
        },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists a config file two agents reach once, past one that doesn't parse", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const shuvcode = path.join(home, "xdg", "shuvcode");
    const opencode = path.join(home, "xdg", "opencode");
    yield* fs.makeDirectory(shuvcode, { recursive: true });
    yield* fs.makeDirectory(opencode, { recursive: true });
    const notes = { type: "local", command: ["notes-mcp", "--stdio"] };
    const drive = (client: string) => ({
      type: "remote",
      url: "https://drive.example/mcp",
      oauth: { client_id: client },
    });
    yield* fs.writeFileString(
      path.join(shuvcode, "opencode.json"),
      JSON.stringify({ mcp: { servers: { notes, drive: drive("team-client") } } }),
    );
    yield* fs.writeFileString(path.join(shuvcode, "opencode.jsonc"), "{ mcp: nope");
    yield* fs.symlink(path.join(shuvcode, "opencode.json"), path.join(opencode, "opencode.json"));
    // A different file naming the same server still lists it once, with both files; one
    // registered with another sign-in client is another server.
    yield* fs.writeFileString(
      path.join(opencode, "opencode.jsonc"),
      `{ // older shape\n "mcp": ${JSON.stringify({ notes, drive: drive("own-client") })} }`,
    );
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { search: { command: "search-mcp" } } }),
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const found = (environment: NodeJS.ProcessEnv) =>
      agentServers.list.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, environment),
        Effect.map(({ servers }) => servers.map(({ name, sources }) => ({ name, sources }))),
      );
    const driver = ProviderDriverKind.make("opencode");
    const claude = {
      name: "search",
      sources: [
        { agent: "Claude", driver: ProviderDriverKind.make("claudeAgent"), file: "~/.claude.json" },
      ],
    };
    const file = "~/xdg/shuvcode/opencode.json";
    assert.deepStrictEqual(yield* found({ XDG_CONFIG_HOME: path.join(home, "xdg") }), [
      claude,
      {
        name: "notes",
        sources: [
          { agent: "Shuvcode", driver, file },
          { agent: "OpenCode", driver, file: "~/xdg/opencode/opencode.jsonc" },
        ],
      },
      { name: "drive", sources: [{ agent: "Shuvcode", driver, file }] },
      {
        name: "drive",
        sources: [{ agent: "OpenCode", driver, file: "~/xdg/opencode/opencode.jsonc" }],
      },
    ]);
    // One folder for both, as `OPENCODE_CONFIG_DIR` makes it, lists under one agent.
    assert.deepStrictEqual(yield* found({ OPENCODE_CONFIG_DIR: shuvcode }), [
      claude,
      { name: "notes", sources: [{ agent: "Shuvcode", driver, file }] },
      { name: "drive", sources: [{ agent: "Shuvcode", driver, file }] },
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    yield* fs.makeDirectory(path.join(home, ".gemini", "config"), { recursive: true });
    yield* fs.writeFileString(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({ mcpServers: { notes } }),
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CURSOR_CONFIG_DIR: path.join(home, "cli") }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Cursor",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
            {
              agent: "Antigravity",
              driver: ProviderDriverKind.make("antigravity"),
              file: "~/.gemini/config/mcp_config.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads each enabled provider instance's own home, not the default one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = (arg: string) => ({ command: "echo", args: [arg] });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "server-a": server("a") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".claude_personal"));
    yield* fs.writeFileString(
      path.join(home, ".claude_personal", ".claude.json"),
      JSON.stringify({ mcpServers: { "server-b": server("b") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.codex-default]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex-t3-native"));
    yield* fs.writeFileString(
      path.join(home, ".codex-t3-native", "config.toml"),
      '[mcp_servers.codex-native]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(servers.map(({ name }) => name).toSorted(), [
      "codex-native",
      "server-b",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("claude_personal")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "~/.claude_personal" },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "~/.codex-t3-native" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads CODEX_HOME's config for a shadow home with no home path, as Codex does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const codexHome = path.join(home, "data-codex");
    yield* fs.makeDirectory(codexHome);
    yield* fs.writeFileString(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.from-codex-home]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.from-default-home]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CODEX_HOME: codexHome }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["from-codex-home"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { setupMode: "existing", shadowHomePath: "~/.codex-work" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const serverNamesWith = (
  settings: (home: string) => Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    const { servers } = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.list),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
    return servers.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reads an instance turned off machine-wide but enabled for a project", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]: {
            providerInstances: { [ProviderInstanceId.make("claudeAgent")]: { enabled: true } },
          },
        },
      }),
      { ".claude.json": JSON.stringify({ mcpServers: { "project-only": { command: "echo" } } }) },
    );
    assert.deepStrictEqual(names, ["project-only"]);
  }),
);

it.effect("reads managed Codex's own home, not an instance CODEX_HOME it overrides", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
            environment: [{ name: "CODEX_HOME", value: `${home}/other`, sensitive: false }],
          },
        },
      }),
      {
        ".codex/config.toml": '[mcp_servers.managed-home]\ncommand = "echo"\n',
        "other/config.toml": '[mcp_servers.other-home]\ncommand = "echo"\n',
      },
    );
    assert.deepStrictEqual(names, ["managed-home"]);
  }),
);

it("keeps a Codex server with blank names, asking only for the header it keeps", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
env_vars = ["   ", " NOTES_HOME "]

[mcp_servers.api]
url = "https://api.example/mcp"

[mcp_servers.api.http_headers]
"   " = "sk-blank"
" X-Api-Key " = "sk-one"
"x-api-key" = "sk-two"

[mcp_servers.api.env_http_headers]
"" = "TENANT_ID"
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, valuesToEnter }) => ({ name, transport, valuesToEnter })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: [],
          env: [{ name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false }],
        },
        valuesToEnter: [],
      },
      {
        name: "api",
        transport: {
          type: "http",
          url: "https://api.example/mcp",
          headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
        },
        valuesToEnter: ["X-Api-Key header"],
      },
    ],
  );
});

it.effect("expands ~/ in an instance CLAUDE_CONFIG_DIR as Claude's launch does", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: "~/custom-claude", sensitive: false },
            ],
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      }),
      {
        "custom-claude/.claude.json": JSON.stringify({
          mcpServers: { "custom-home": { command: "echo" } },
        }),
      },
    );
    assert.deepStrictEqual(names, ["custom-home"]);
  }),
);
