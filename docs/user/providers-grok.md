# Grok Build

Run xAI's [Grok Build CLI](https://x.ai/cli) in S2Code using your xAI subscription or `XAI_API_KEY`.

## Prerequisites and sign-in

1. Install the Grok Build CLI (`@xai-official/grok`) on the machine running your S2Code server.
2. Authenticate on that machine:
   - Run `grok login` (or `grok login --device-auth` on a headless/remote host), **or**
   - Set `XAI_API_KEY` in the Grok instance's **Environment** settings.
3. Open **Settings → Providers**, enable **Grok Build**, and refresh. Set **Binary path** if `grok` isn't on the server's `PATH`.

Each Grok Build instance keeps its own login separate from the desktop app and CLI. A configured `CURSOR_API_KEY` overrides browser sign-in. **Change account** or **Sign out** stops running threads for that instance while keeping history (to revoke a key early, delete it in your account dashboard).

## Upgrading

Existing Cursor SDK threads, provider settings, and sign-in carry over. If you configure S2Code with provider IDs, Grok Build still uses `cursor`. The SDK still uses `CURSOR_API_KEY` and the CLI still accepts `agent` commands.

Threads from the retired Grok Build ACP integration remain readable in S2Code. To continue work, choose Grok Build or another provider. S2Code can carry conversation context forward, while the new provider starts its own session. Set up Grok Build sign-in if you previously used the Grok CLI or `XAI_API_KEY` with the ACP integration.

## Capabilities and limits

- Supports streaming text, reasoning, tool activity, plans, image attachments, mid-turn text steering (steers with attachments or mode changes restart the run), and **Edit from here** / checkpoint rewind (rewinding to the first message starts a fresh session).
- **Subagents**: `task` subagents appear as read-only child threads; message the parent thread to interact.
- **Forking**: Uses a [portable handoff](./portable-handoffs.md) into a fresh Grok Build session.
- **Cloud agents**: Not yet supported—runs operate locally in your S2Code workspace.
- **Permissions**: **Full access** disables the SDK's sandbox; restricted modes enable it. On Windows, the Cursor SDK has no filesystem sandbox, so **Auto** and **Supervised** run without filesystem isolation when the SDK's Auto-review is enabled, while **Auto-accept edits** cannot start on Windows.

## MCP servers and plugins

The SDK loads MCP servers and plugins from `~/.cursor/mcp.json`, `~/.cursor/plugins`, and (in **Full access** only) the project's `.cursor/mcp.json`.

Grok Build sign-in in S2Code does not need a CLI. Only an OAuth MCP server needs one extra step: install the [Cursor Agent CLI](https://cursor.com/install), add the server to an `mcp.json` above, then log in from the project root before starting a session. `<server>` is the server's name in `mcp.json`:

```bash
agent mcp login <server>
```

The Grok CLI also installs a command named `agent`, which has no `mcp login`. If both are installed, run `which -a agent` and call the Cursor Agent CLI by its full path (the installer puts it in `~/.local/bin`), for example `~/.local/bin/agent mcp login <server>`.

After adding or changing skills, plugins, or MCP logins, run **Restart agent session** from the command palette.
