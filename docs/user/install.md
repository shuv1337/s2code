# Install S2Code

S2Code runs coding agents on your computer and lets you control them from its
desktop, web, or mobile app. Set up the machine where the agents will work first.

## Requirements

You need an installed, authenticated provider before starting a thread. You can
launch S2Code and configure providers afterwards.

## Command line

The commands below require a release built for the S2Code name. Earlier releases
use `shuv2code`; existing installations can keep updating in place. For a fresh
installation, choose a release with `s2code` CLI archives. Do not substitute
upstream's `t3` package or installers.

```bash
curl -fsSL https://raw.githubusercontent.com/shuv1337/s2code/main/scripts/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://raw.githubusercontent.com/shuv1337/s2code/main/scripts/install.ps1 | iex
```

The fork publishes nightly builds only, so the installer follows the nightly train
and installs the `s2code-nightly` command to `~/.local/bin`. If your shell
reports `command not found` afterwards, that directory is not on your `PATH` yet;
the installer prints the line to add. Set `S2CODE_VERSION` to pin an exact version.

### Keep upstream and fork installations separate

A fresh default install follows the nightly train and uses
`~/.s2code-v2-nightly`. Existing verified `~/.shuv2code-v2-nightly` installations
continue using their current home. The same rule applies to stable and preview.
If both old and new homes contain state, select one explicitly; they are never merged.
Set `S2CODE_HOME` for a different
home, `S2CODE_PORT` for a server port, and `S2CODE_RELEASE_BASE_URL` for a
release-download mirror. Public settings use the `S2CODE_` prefix. Legacy
`SHUV2CODE_*` settings remain accepted; a nonempty `S2CODE_*` value wins.
Existing `shuv2code*` command aliases remain supported. Inherited
upstream `T3CODE_` settings are ignored, with a notice for `T3CODE_HOME`, even
when a service-launcher context is inherited. Older maintainer-local fork
services must be stopped and reinstalled with explicit `S2CODE_HOME` before
updating; their old `T3CODE_HOME` setting is not adopted.
If the binary was already updated, an old unit or unmarked active runtime pauses
without starting a server. Its log says **Service paused until reinstall** rather
than repeatedly restarting. Reinstall with `s2code-nightly service install`
using the same explicit, verified fork `S2CODE_HOME`; upstream homes are still refused.

An empty custom home is claimed automatically. Historical installations in the
exact legacy stable default home remain usable; other nonempty default homes must be
already fork-marked. Runtime caches without product metadata
are downloaded again, never reused based on their directory name.
An existing custom home without product metadata is refused: verify offline
that it belongs exclusively to this fork before adding `.product-identity`
containing `s2code`. Existing markers containing `shuv2code` remain valid and are
not rewritten. Do not use this to adopt upstream state.
Runtime installs write `.install-product` containing `s2code` and a separate
version-only `.install-complete`, compatible with retained service launchers.
Foreign-marked caches and paths outside the owned home are never replaced.

Upstream import is not supported. Never point `S2CODE_HOME` or `--base-dir` at
an upstream home, live database, or shared runtime cache; use a separate home.
Setting `S2CODE_IMPORT_UPSTREAM` reports this limitation rather than importing.

| Task                                             | Command                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Start the server and open the web app            | `s2code-nightly`                                                                    |
| Start the server without a browser               | `s2code-nightly serve`                                                              |
| Use it from your other devices                   | `s2code-nightly up` ([details](./remote-access.md))                                 |
| Keep it running in the background (macOS, Linux) | `s2code-nightly service install` ([details](./background-service.md))               |
| Move to the newest release                       | `s2code-nightly update`                                                             |
| Reclaim database space                           | `s2code-nightly doctor` ([details](./background-service.md#reclaim-database-space)) |
| Remove it again                                  | `s2code-nightly uninstall`                                                          |

These examples use `s2code-nightly`, the command a default install creates.
Stable (`s2code`) and preview (`s2code-preview`) are reached only by setting
`S2CODE_CHANNEL`, and neither train is published today. A published npm install uses
the fork package `shuv2code`; uninstall only that proven package/prefix, never `t3`.

Run `s2code-nightly help` or `s2code-nightly --help` for the full reference. To start in
a new working directory, use an explicit path such as `s2code-nightly ./my-project`. A bare
directory name is accepted only if it already exists.

If the command or its `start` subcommand reports an already running server, run the
`s2code-nightly pair` command it names and open the pairing URL to connect to that
server. Stop it before starting a replacement, or use a different `--base-dir` for an
independent server.

Do not use `npx t3` to try this fork: it downloads upstream. `npx shuv2code` runs the
newest nightly, because nightly is the only train this fork publishes. Install it with
`npm i -g shuv2code` for the `shuv2code`, `s2code` and `s2c` commands. The npm package
holds no executable: on first run it downloads the CLI archive for its version from the
GitHub Release, refuses it unless its SHA-256 matches the checksum shipped in the package,
and caches it (`~/.cache/s2code`, `~/Library/Caches/s2code` on macOS,
`%LOCALAPPDATA%\s2code` on Windows), keeping the current version and the one before it.
`npm uninstall -g shuv2code` leaves that cache behind; delete its `runtime` folder to free
the space. Other platforms get a "not supported" error. It needs Node.js 18 or newer. The
`@s2code/cli` and `@s2code/t3-<platform>` packages are retired; replace an `@s2code/cli`
install with `npm uninstall -g @s2code/cli && npm i -g shuv2code`.

### Intel Macs

S2Code is no longer built for Intel Macs: there is no desktop app and no standalone executable.
An Intel install you already have keeps working, but it never gets another update. It still
shows "Update available", the download fails with "Download failed ... Click to retry", and the
same update is offered again a few minutes later. There is nothing to fix on your side. To stop
the prompt, set `S2CODE_DISABLE_AUTO_UPDATE=1` before the app starts.
To run a server on an Intel Mac, build it from source with `vp`, which provides the Node version it needs
([Install vp](../operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/shuv1337/s2code s2code
cd s2code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

Release self-update does not apply to a server run from source;
update it with `git pull` and a rebuild.

### Windows on Arm

S2Code is no longer built for Windows on Arm, and `install.ps1` stops with a message there. A
Windows on Arm desktop app you already have will still be offered the next update, and that update is
the x64 build, which installs over it and runs under x64 emulation without asking. Expect two
problems: the WSL backend likely fails, because the x64 build carries an x64 Linux runtime and
an Arm distro cannot run it; and Windows 10 on Arm has no x64 emulation, so the app may not start.
To stay on the Arm version you have, set `S2CODE_DISABLE_AUTO_UPDATE=1` before the app starts.
To run a server on Windows on Arm, build it from source as described for Intel Macs.

## Desktop app

### Fork release channels

Only nightly is published. Fresh installations use `~/.s2code-v2-nightly`;
upgraded installations keep their existing `~/.shuv2code-v2-nightly` data.
The desktop app keeps its existing Electron profile name so saved connections
and credentials remain available. No directory migration is needed.

macOS and Windows desktop builds update automatically only when signed; Linux
updates use checksums. A release titled UNSIGNED identifies which platforms need
to be updated by downloading the new build.

Preview (including PR builds) is a third, independent installation using
`~/.s2code-v2-preview`. It does not update automatically; replace it manually.
Channel links use `s2code://`, `s2code-nightly://`, or
`s2code-preview://`, respectively. Development owns `s2code-dev://`. The corresponding `shuv2code*://`
schemes remain registered so existing automation and auth callbacks continue to work.
Stream Deck and other automation must use the intended channel's scheme, for
example `s2code-nightly://threads/<environment-id>/<thread-id>` for nightly.

Older local nightly builds used the shared stable home. A new nightly launch
leaves that data untouched and logs its location; open stable to access it.
Nothing is moved or copied automatically. To transfer data manually, stop both
apps and their services first, back up the source, then copy into the separate
nightly home while everything is offline. Do not share or link a live database.

When a verified fork release is published, download the intended channel from
[S2Code releases](https://github.com/shuv1337/s2code/releases). If it is not
available yet, build the fork from source rather than installing upstream as a
substitute. Artifacts keep the `S2Code-<version>-<arch>` file naming, but the
installed package identities, commands, icons and desktop entries are fork-owned
and channel-specific. Upstream Winget, Homebrew, Scoop and AUR packages do not
install these fork identities, and no fork Winget, Scoop or Homebrew registration
is configured here.

| Platform           | Install                                      |
| ------------------ | -------------------------------------------- |
| Windows, macOS     | Fork GitHub release installer                |
| Debian, Ubuntu     | `sudo apt install ./S2Code-VERSION-ARCH.deb` |
| Arch Linux stable  | `s2code-bin` recipe                          |
| Arch Linux nightly | `s2code-nightly-bin` recipe                  |

Stable and nightly Linux packages can be installed side by side with each other
and upstream. Their commands are `s2code` and `s2code-nightly`. Preview has
its own Debian identity, but no AUR package. The fork AUR recipes are implemented;
once published, install them with `yay -S s2code-bin` or
`yay -S s2code-nightly-bin`. Until then, use GitHub Releases or build the recipes
against an actual fork release.

`brew install --cask t3-code`, `scoop install extras/t3code`, and
`winget install T3Tools.T3Code` install **upstream T3 Code**, not this fork. No fork
Homebrew, Scoop or Winget package is available.

### Linux

AppImage and `.deb` downloads are available for x86_64 and ARM64. Check your
architecture with `uname -m`: for `x86_64`, choose a file ending in
`x86_64.AppImage` or `amd64.deb`; for `aarch64`, choose `arm64.AppImage` or
`arm64.deb`.

To launch an AppImage, open a terminal in its download folder. Replace
`S2Code.AppImage` below with the exact filename you downloaded:

```bash
chmod +x ./S2Code.AppImage
./S2Code.AppImage
```

The `.deb` updates itself like the other desktop builds. It asks for your
password to install each update. If your desktop has no password prompt, the
update fails. Download the new `.deb` and install it the same way.

Update AUR installs with your AUR helper, such as `yay -Syu`, instead of the in-app updater.

### The bundled command

The desktop app includes a fork command-line tool. To run it from any
terminal, open **Settings → About** and choose **Install** next to
the bundled command. On macOS and Linux it adds the installed channel's command to a folder on your
`PATH`; on Windows it adds the app's command folder to your `PATH`. Open a new
terminal afterwards. **Remove** takes only that fork command off again. Upstream
and other fork channels remain separate.

### Windows Subsystem for Linux

Choose a WSL distro in **Settings → Sharing & access** to run agents and projects
there. Install the provider CLIs inside that distro. S2Code installs its own
server runtime there automatically; the first launch after an app update can
take longer. With **WSL only** on, the `s2code` command installs inside that
distro, where it uses the same server and data as the app.

### Open a project from a terminal

With the desktop app already running on the same machine:

```bash
s2code-nightly app
```

This opens a new thread for the current directory, adding the project if needed.
Pass a path, such as `s2code-nightly app ../my-project`, to open another directory. It requires
the desktop app, so a standalone server or an SSH session is not enough. If the
command cannot reach the app, start or update the desktop app and try again.

### Drop a folder on the sidebar

Drag one or more folders from Finder, Explorer, or your file manager onto the
sidebar. Each one opens as a project on this computer, the same as `s2code-nightly app`.
Files dropped on a thread still attach to that thread. Browsers do not share
folder paths, so in the web app use **Add project** instead.

## Mobile app

The iOS app is in a public [TestFlight beta](https://testflight.apple.com/join/vhmETHSn).
Open that link on your iPhone or iPad and install from the TestFlight app.
Settings → About → Mobile app links to it too.
There is no fork App Store or Google Play listing, and upstream store/beta apps are
not a substitute for the fork; on Android, use the connected web client.

If the app crashes during launch, open Settings → Diagnostics on the next launch
that succeeds. It lists startup crashes from the last 7 days with the error and
component stack that store crash reports leave out. Copy the report and paste it
into a GitHub issue. Error messages can quote values from the app, so read it over
before sharing.

## Providers

Open **Settings → Providers**, select the environment, and enable the provider
you want. Installation, login, and configuration belong to that environment's
machine, even when you connect from a phone or another computer. The mobile app
lists each account once for all your environments: tap one, then an environment,
to turn it on, sign in, or change its settings and environment variables. **Add
provider** adds another account or provider to the environments you choose. If
Codex, Claude or Antigravity is missing on an environment, you can install it
there as you sign in. The same page updates a provider that is behind, or shows
the command to run when S2Code can't update that installation.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Cursor**         | Sign in in Settings or set `CURSOR_API_KEY`.                                                                                            | [Cursor](./cursor.md)                     |
| **Grok Build**     | Install [Grok Build CLI](https://x.ai/cli) and run `grok login`, or set `XAI_API_KEY`.                                                  | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                              | [ACP](./providers-acp.md)                 |

Provider CLIs must be on the server's `PATH`. If S2Code cannot find one, set its
**Command** in provider settings, especially when using a version manager.
Cursor's executable is `cursor-agent`, although its login command is
`agent login`. Codex connected through ChatGPT and Antigravity can use their
managed runtimes without a `PATH` entry.

S2Code warns when a provider version has known compatibility problems with your
release. Check **Settings → Providers** on that environment for the recommended
version or range. When its package manager supports installing a specific version,
you can install the recommendation there. Otherwise use the provider's installer
on the environment's machine. An unlisted version is unverified.

When a provider CLI is behind its latest release, selecting it shows the
available version. **Update** runs the installer that owns the CLI
(Homebrew, mise, or a global npm, pnpm, Yarn, Bun, Volta, or Vite+ install), or
the CLI's own update command when S2Code cannot tell. Claude, Codex, and
OpenCode installs S2Code cannot identify stay manual: update them through the
installer you used. S2Code runs `mise upgrade`
only for a tool your mise config requests as `latest` when the provider's binary
path is a mise shim or under the tool's `installs/<tool>/latest` link; update a
pinned version, or a path into one version's directory, through mise yourself.
Update a CLI installed with Nix through Nix.
Cursor and Antigravity update with S2Code. Homebrew and Chocolatey installs
compare against the version their package manager offers, which can trail the
npm release; update Claude installed with Chocolatey through Chocolatey.

The managed runtimes for Antigravity and for Codex connected through ChatGPT
first install the release S2Code tested. When S2Code finds a newer compatible
release, their setup in **Settings → Providers** offers an update.

Add another provider instance for a separate account or configuration. Each
instance can have its own environment variables, such as API keys or a custom
base URL. Mark secret values as sensitive; after saving, S2Code does not display
their original values.

For provider-specific setup and accounts, see [Codex](./providers-codex.md),
[Claude](./providers-claude.md), [OpenCode](./providers-opencode.md),
[Antigravity](./providers-antigravity.md), [Kiro](./providers-kiro.md),
[Pi](./providers-pi.md), [Muse Code](./providers-muse.md), [fx](./providers-fx.md), and
[ACP Registry agents](./providers-acp.md).

### Use a stored GitHub CLI login in agent shells

If `gh` starts returning `401 Bad credentials` during a long session, it may be
using an expired environment token. For github.com, `gh` tries `GH_TOKEN`, then
`GITHUB_TOKEN`, then its stored login. In the existing agent shell, check the
stored account for one command without changing the shell (macOS or Linux):

```sh
env -u GH_TOKEN -u GITHUB_TOKEN gh auth status --hostname github.com
```

Confirm the account is the one you intend to use. If needed, sign in with
`env -u GH_TOKEN -u GITHUB_TOKEN gh auth login` as the user running the provider.
Use the same `env -u GH_TOKEN -u GITHUB_TOKEN` prefix on any `gh` command to
use that login once.

To use the stored login for a locally launched provider:

1. In **Settings → Providers**, choose the environment and open the provider instance.
2. Under **Environment variables**, use **Add variable** for both `GH_TOKEN` and
   `GITHUB_TOKEN`. Leave both values empty. Keep the two named rows.
3. Start a fresh provider process and verify the account with `gh auth status`.
   Existing shells keep their environment. A new thread can reuse a running
   provider server, so restart that server after active work finishes if needed.

Remove both rows and relaunch to resume inheritance. Leave token-only setups
such as CI unchanged. For an external OpenCode server, configure the environment
where that server starts. If a launcher or shell startup file exports the stale
token, remove or refresh it there and restart affected processes. S2Code does
not renew tokens supplied by the host.

### Provider check timeouts

If a provider works in its CLI but S2Code reports a timeout while checking it,
allow more time in the S2Code server's environment. For example, give Codex and
Claude readiness checks 60 seconds:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 s2code-nightly serve
```

For a remote environment, set these on the machine running the S2Code server.
Keep them in your launcher or service configuration to retain them across
updates, then restart the server. For systemd, add
`Environment=T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` under `[Service]` in a service
override, reload systemd, and restart the service. Provider instances can also
set their own overrides in Settings → Providers.

Each variable extends that provider's readiness-probe deadlines; a phase whose
default is already longer keeps its default. Providers with several phases can
take longer than one deadline in total. Values must be whole milliseconds no
greater than 2147483647; unset or invalid values keep the defaults.

| Provider            | Environment variable                   |
| ------------------- | -------------------------------------- |
| Codex               | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude              | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Cursor              | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity         | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Grok                | `T3CODE_GROK_PROBE_TIMEOUT_MS`         |
| Kiro                | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx                  | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi                  | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code           | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode            | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| GitHub Copilot      | `T3CODE_COPILOT_PROBE_TIMEOUT_MS`      |
| ACP Registry agents | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

Longer deadlines also take longer to report a stalled check. These overrides
cover readiness and discovery, including OpenCode server startup. Usage and
config enrichment retain their own shorter limits. Turn execution, package
installation, update checks, and shutdown limits keep their existing behavior.

## Next steps

- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): choose when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Running in the background](./background-service.md): keep a Linux or macOS host available.
- [Updating S2Code](./updating.md): update the app and connected servers.
- [Managed policy](./managed-policy.md): configure S2Code for everyone on a machine.
