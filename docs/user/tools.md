# MCP servers and skills

S2Code can add MCP servers to the agent sessions on an environment and hide skills from its
agents. Add, edit and remove servers in **Settings → Tools**, or ask an agent to add one: it asks you
for any key in a private card. Either way, a value marked **Secret** goes to S2Code's secret store,
never into settings.json. You can also edit the environment's `<s2code-home>/userdata/settings.json`
(`~/.s2code-v2/userdata/settings.json` by default) yourself. S2Code reads the file as soon as it's saved.
Agent sessions get the change when they next start.

The mobile app lists each server once for all your environments. Tap one to sign in, change it, or add
it to more environments. A server's saved secrets stay on the environment that has them, so adding it
to another one asks for them again.

**Found in your agents** lists the servers Claude, Codex, Cursor, GitHub Copilot, Kiro,
Antigravity, fx, Shuvcode and OpenCode load from their own config files on that environment. **Add**
copies one into S2Code's list, so every agent gets it. Claude's `${NAME}` and Cursor's
`${env:NAME}` references come along, and OpenCode's `{env:NAME}` becomes `${NAME}`. Reference
spellings whose meaning would change in S2Code are withheld. Values written into environment
variables, headers and an OAuth client secret don't come along either, so the form asks for them
again. It also withholds credentials in a command argument or URI: secret-looking flag and
assignment values, header arguments, URI user information and query values, token-shaped strings,
and token-shaped URI path segments. The Add form names each withheld argument or URL and won't save
the redacted placeholder. Ordinary path segments and arguments stay as written, so review them
before adding; a short or obfuscated credential may not look like one. S2Code never changes the
agent's files. A server that signs in with OAuth needs signing in again in S2Code.

Servers saved by an older S2Code's **MCP servers** settings move into this list on the first
start after updating, with their tokens and keys.
A server that reached only some projects becomes each of those projects' own server, and a
server whose name is already taken gets a free one, such as `executor-2`.

If the file isn't valid JSON or holds a value S2Code can't read, S2Code runs on default settings
until the file is fixed. The server log says what it couldn't read.

## MCP servers

Servers go under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written. Never put a key or token in this file. Name an environment variable instead, as
`${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

S2Code fills in variables when an agent session starts, from the environment S2Code runs in. On
macOS and Linux it also reads them from your login shell, so an `export` in your shell profile works
for the desktop app too. A server that names a variable that isn't set is left out of the session,
and the server log says which variable.

A key an agent saved shows in the file as an empty value with `"valueRedacted": true`. Leave that
line as it is to keep the key. Keys are stored under the server's name, so after renaming a server,
ask an agent to set its keys again. S2Code reads a value you write as written: a key typed into the
file reaches the server as written. Header values and OAuth client secrets show hidden in the app,
and the next settings save moves them to the secret store.

Most servers that sign in with OAuth need nothing more: the first agent session that uses one shows
a notice with a **Sign in** button. Some, such as Google's, only accept a client you registered with
them yourself. In Settings → Tools, edit the server and fill in **OAuth client**, or give that
client's ID and secret under `oauth` in the file, the secret as a `${NAME}` variable or saved by an
agent like any other key:

```json
{
  "mcpServers": {
    "gmail": {
      "url": "https://gmailmcp.googleapis.com/mcp/v1",
      "oauth": {
        "clientId": "1234-abc.apps.googleusercontent.com",
        "clientSecret": "${GMAIL_CLIENT_SECRET}"
      }
    }
  }
}
```

S2Code signs in to such servers itself through its MCP gateway, and every agent that gets your
servers reaches them through S2Code, which keeps the sign-in out of the agent's config. If an agent
was already signed in to a server you added here, sign in once more in S2Code. To leave sign-in to
an agent, keep the server in that agent's own config instead.

The gateway also starts your S2Code command servers on demand, for every agent that gets them. The
first session starts the server and saves the tool list the agent receives. Later sessions in the same project,
including other worktrees, see those tools immediately and start the server on first use.
Changing the server or its environment can require a new list. Servers that return a list
in multiple pages start with every session because the next page can depend on that process.

After 15 minutes, or longer if the server requests it, the next session that uses the server
refreshes the list in the background. If the tool list is empty, more than four hours old,
or the server reported a change and never sent a new list, the next session starts the server
to get a new list. Each session has its own process, so the server can ask for consent again
when it starts. If a connected server exits, the next call starts a new process. If startup
fails, open the command palette and select **Restart agent session**, or start a new thread.

A server stops soon after the agent that used it disconnects, or after about ten minutes if S2Code
can't tell, and starts again on the next call. Changing or switching off a server stops it in open sessions too;
restart the agent session to use a changed one.
An OpenCode 2 server set by URL starts command servers itself, with every session, and Codex starts
them itself when an administrator manages its settings.

Servers an agent loads from its own config start as that agent starts them; add one to S2Code to
start it on demand. Claude also handles startup for S2Code's servers if an administrator manages MCP servers,
your settings allow or deny specific servers, your project sets `env` in Claude settings, or launch
flags change which servers or settings Claude loads.

If a server must start right away, such as to watch files or open a port, edit it in Settings → Tools
and turn on **Start with every session**. A server only one project uses has its
own choice; select the project first.

Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and
`t3-code-direct` are taken by S2Code's own servers.

These servers come on top of the ones each agent loads from its own config, which S2Code never
edits. Claude, Codex, Cursor, OpenCode, GitHub Copilot, and ACP agents (such as Grok Build, Kiro, and Antigravity) get
them. An ACP agent that doesn't support URL servers gets the command ones, the servers S2Code
signed in to through the MCP gateway, and URL servers whose only header is `Authorization`.
On OpenCode 2, a command server is skipped where OpenCode already runs one written exactly the
same in its own config: the same command text, arguments and variables, and no working folder
set there. One written differently in the two places, such as `/usr/bin/crypt` and `crypt`, is
added twice; adding a server from **Found in your agents** copies its command and arguments as
written except for credentials the Add form asks you to enter again. URL servers are always added.
OpenCode 1.x gets
them only when S2Code starts the OpenCode server, not on one set by URL. Muse Code and Pi aren't
supported yet.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Only Claude, Codex, OpenCode and GitHub Copilot apply it; other agents have no way to hide one skill, so they
can still use it.

## Per project

Ask an agent to add a server for one project only, or to switch one off there. Select the project
in **Settings → Tools** to see the servers it adds, edit or remove one, or sign in to or out of it. In the
file, `projectSettingsOverrides`, keyed by project id, changes these for one project:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.
