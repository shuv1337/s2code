import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml, parseOpenCodeJson } from "./AgentMcpServers.ts";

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
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM"]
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
      dropped: [],
      disabled: true,
    },
    {
      name: "notes",
      transport: {
        type: "stdio",
        command: "${HOME}/bin/notes-mcp",
        args: ["--stdio", "{file:~/notes.args}"],
        env: [
          { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
          { name: "NOTES_KEY", value: "", sensitive: true },
          { name: "NOTES_CERT", value: "", sensitive: true },
          { name: "NOTES_URL", value: "", sensitive: true },
        ],
      },
      valuesToEnter: ["NOTES_KEY", "NOTES_CERT", "NOTES_URL"],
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
      dropped: ["oauth.scope"],
      disabled: false,
    },
    {
      name: "blank",
      transport: { type: "http", url: "https://blank.example/mcp", headers: [] },
      valuesToEnter: [],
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
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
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
      JSON.stringify({ mcpServers: { notes, old: { type: "sse", url: "https://old.example" } } }),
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
      Effect.provideService(HostProcess.Environment, {}),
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
    Effect.provide(AgentMcpServers.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  ),
);
