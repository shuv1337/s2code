# OpenCode

Run OpenCode **1.14.19+** or **OpenCode 2.0.18+** in S2Code. Install and authenticate OpenCode on the server machine, then enable it in **Settings → Providers** (see [provider setup](./install.md#providers)).

## OpenCode 1.x vs. 2.x

S2Code detects your installed version automatically. OpenCode 1.x has **Limited support**.

- OpenCode 2 ships as a separate package (`@opencode/cli`, e.g. `npm install -g @opencode/cli`). S2Code's update button upgrades your installed package without switching 1.x to 2.x.
- When you steer an active turn in OpenCode 2, S2Code asks OpenCode to move blocking shell commands and eligible Code Mode scripts to the background. OpenCode can then read your message while the work continues. Queuing a message leaves the work in the foreground.
- Do not run 1.x and 2.x side by side on the same machine—OpenCode 2 converts the shared database on first run. Existing 1.x threads continue on 2.x.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), S2Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.
- **Server drops a prompt** (OpenCode 2): If the server drops or restarts while a prompt is being sent, S2Code waits for the reconnect and sends that prompt again, once. A turn OpenCode had already started ends the way OpenCode left it.
- **Busy external server** (OpenCode 2): If a server set by **Server URL** stops answering in time, S2Code keeps turns running and retries for about five minutes. If nothing is listening at that address, turns fail within seconds.

### S2Code orchestration tools

Managed OpenCode **1.x** and **2.x** servers automatically receive per-thread S2Code MCP tools (`t3-code`). External **2.x** servers receive them when the server runs in S2Code's network namespace and its URL uses a recognized local address: loopback or an IP assigned to one of the host's network interfaces. External **1.x** servers use global MCP configuration, so S2Code leaves their MCP setup alone. Remote external servers cannot reach S2Code's loopback MCP endpoint.

If you need S2Code's MCP orchestration tools, leave **Server URL** empty to let S2Code manage OpenCode, or use a recognized local address for your own **2.x** service.

## Compaction, approvals, and catalog refresh

- **Compaction**: Send `/compact` manually, or configure `compaction` (`auto`, `buffer`, `keep.tokens`) in `opencode.json` on OpenCode 2.
- **Idle compaction (Claude models)**: **Compact idle threads** works like [Claude's](./providers-claude.md#compact-long-conversations). **Before the cache expires** needs a known cache lifetime on OpenCode 2: set **Claude prompt cache lifetime** to the Anthropic prompt caching your server uses. **Auto** never guesses one, so until OpenCode reports it, those threads compact when you return instead.
- **Background compaction**: Turn on **Settings → Labs → Background compaction** to prepare a summary before the context fills up. Preparing a summary uses tokens even if you never need it.
  - On OpenCode 1.x, S2Code prepares the summary in a copy of the session.
  - On OpenCode 2.3.1+, OpenCode prepares the summary itself. The switch takes effect the next time S2Code starts the OpenCode server. It leaves running sessions alone and respects `compaction.background: false` and `compaction.auto: false`. If you set **Server URL**, configure background compaction on that server instead.
    - If S2Code can't parse `OPENCODE_CONFIG_CONTENT`, for example because it contains an unquoted `{env:CONFIG}` substitution, it passes the value to OpenCode unchanged. Background compaction can stay on even with Labs off. To disable it, set `compaction.background` to `false` in OpenCode's configuration.
  - On OpenCode 2.1.4 through 2.3.0, only OpenCode's experimental `background_compaction` flag controls this feature. Earlier 2.x versions lack it. Upgrade to 2.3.1 or later to use the Labs switch.
- **Approvals**: Follows [permission modes](./permission-modes.md); **Auto** behaves like **Supervised**. Reading `.env` / `.env.local` asks for approval in restricted modes (`.env.example` is allowed). **Allow for workspace** applies across all OpenCode sessions sharing that workspace—use **Allow once** on shared servers.
- **Refreshing provider status**: After upgrading OpenCode outside S2Code or changing credentials or config, select **Refresh provider status** (web/desktop) or **Refresh providers** (mobile). This lets S2Code detect the new version and settings. Local helper caches clear after 30 seconds of inactivity. External servers may need a restart. Project-specific models in `opencode.json` load when opening that project's model picker.
