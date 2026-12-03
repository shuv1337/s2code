# MCP servers

Add a remote MCP server, such as Executor, to an environment once, and agents
in that environment's Full access threads can use its tools. You don't have to
configure it in each provider. Claude, Codex, Cursor, OpenCode, Pi, Muse, and
the ACP agents (Grok, Antigravity, fx, and Registry agents) all get it.

## Add a server

Open **Settings → MCP servers** and choose **Add server**. On mobile, open the
environment in **Settings** and choose **MCP servers**.

- **Name** identifies the server. Agents see it with a `shared-` prefix, for
  example `shared-executor`, so it doesn't clash with servers you configured in
  a provider yourself, unless you named one of those `shared-…` too. Use
  lowercase letters, digits, and dashes. Names starting with `t3` are reserved.
- **URL** is the server's streamable HTTP endpoint, such as
  `https://executor.example.com/mcp`. Anyone who can view this environment's
  settings sees it, so put credentials in the token, not the URL.
- **Bearer token** is optional. It is stored on the environment and never sent
  to agents or other devices. It is only ever sent to the URL it was saved
  with: changing the URL removes it, so enter it again for the new address.

**Test** connects the way an agent would and lists the server's tools. Adding,
changing, or removing servers through Settings or WebSocket clients needs permission
to manage providers. Full-access agents can also manage shared servers through the
`t3_mcp_server_*` tools.

## How agents use it

- Only threads with **Full access** get these tools. In other modes agents
  don't see them, because an agent that can run commands could otherwise call
  the server without asking you. After switching a thread to Full access, use
  **Restart agent**.
- Skills published by a shared server through the MCP Skills extension are available
  to agents whose providers support it, under the same Full access, project, and
  subagent rules.
- Added or re-enabled servers reach new agent sessions only; use **Restart
  agent** to pick them up. URL and token changes apply immediately.
- Agents connect through the environment, which adds the saved token. Turning a
  server off, removing it, or taking a thread out of Full access stops access
  immediately, even for running sessions.
- A server can be limited to certain projects, to top-level threads (not
  subagents), or both. Settings shows the limit under the server; agents set
  it with `t3_mcp_server_set` (`projectIds`, `excludeSubagents`). Threads
  outside the limit don't get the server, can't call it, and can't change,
  remove, or test it; they see only its name and limit. Changing the limit
  applies to running sessions on their next call.
- "Subagents" means threads S2Code delegated, including tasks handed over from
  another project or a linked environment and their forks. A fork of a subagent
  in its own project is a top-level thread. A provider's own
  built-in subagents (Claude's, Codex's, Cursor's, and OpenCode 1.x's) run
  inside their parent's session and use whatever it can use; OpenCode 2's are
  kept off shared servers.
- The limit decides which threads get the server. It doesn't stop a Full access
  agent elsewhere from starting or messaging a top-level thread in the allowed
  project and asking it to use the server. Keep agents you don't trust out of
  Full access.
- Changing the URL, allowed projects, or subagent access through a settings client
  removes the saved token unless you supply it again. The agent tool instead
  refuses the change unless the agent supplies a token or explicitly clears it.
- Once a server is added here, Codex through ACP asks before S2Code's own
  tools outside Full access, because it doesn't say which server a call is for.
- If the server is unreachable, takes more than 5 seconds to connect or list
  its tools, or rejects its token, its tools fail with a message saying so and
  the chat carries on. Failed calls are not retried, so a call that may have
  run is never repeated.

## Moving from per-provider setup

If you already added the same server to a provider, for example with
`claude mcp add` or in `~/.codex/config.toml`, remove that entry to avoid
duplicate tools.

OpenCode 2 and Shuvcode automatically prefer an equivalent, enabled native
Executor CLI entry. Both entries must run the same executable with the same
`mcp --host <origin>` in the same user environment, with no extra arguments,
working directory, or environment overrides except
`EXECUTOR_NO_UPDATE_CHECK` and color variables. Use an absolute executable path
in the native entry if Shuvcode runs as a separate daemon.

When the native entry is preferred, tool approvals follow Shuvcode's native
rules and Executor's own approval flow instead of S2Code's shared-MCP `ask` rule.

## Not supported

- Adding or editing local-command (stdio) servers in the Settings UI form. Stdio servers are supported via the host's `settings.json` or server settings; server-to-client streaming (such as sampling, elicitation, or roots) is not supported through the bridge.
- Servers that need an OAuth sign-in. Use a bearer token instead.
