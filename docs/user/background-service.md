# Running S2Code in the background

On Linux and macOS, S2Code can run as a service for your user so you do not need
to keep a terminal open.

## Manage the service

Install the fork CLI first ([Install S2Code](./install.md#command-line)), then
run these commands on the machine that will host S2Code:

| Task                                  | Command                    |
| ------------------------------------- | -------------------------- |
| Set up access from your other devices | `s2code up`                |
| See how your other devices reach it   | `s2code status`            |
| Install and start                     | `s2code service install`   |
| Inspect status and log location       | `s2code service status`    |
| Move to a newer release               | `s2code update`            |
| Restart                               | `s2code service restart`   |
| Stop and remove from startup          | `s2code service uninstall` |

Examples use stable. Existing installations may retain the legacy service name;
use the service and log paths printed by `s2code service status`. Nightly uses `s2code-nightly`; preview uses
`s2code-preview`. For npm/runner/source installs, use the exact invocation
printed by the server, not an upstream `t3` command.

The desktop app uses a running service instead of starting its own server, and
quitting the app leaves the service running. When the app has updated past the
service, it moves the service to its own version on launch, interrupting work
running in it. The app's network access setting does not apply to the service;
see [Local network access](#local-network-access).

Uninstalling the service leaves your projects, threads, and settings intact.
Running `s2code service install` again repairs a service that `s2code service status`
reports as broken.

`s2code update` downloads the newest fork release on your channel and switches its launcher
and the service to it. Restarting interrupts running agent turns, terminals,
and remote clients, so it asks first; answer no and the service keeps running
the old version until you run `s2code service restart`. Pass `--yes` from a
script. A server you started by hand is left running; stop and start it again
to pick up the new version. Wait for any remote update already in progress
before updating; to match a remote client's version, follow
[Updating S2Code](./updating.md).

Pass an exact version on the installed channel to pin one, or
`--allow-downgrade` to move backwards within that channel. Stable, nightly and
preview are separate installations: CLI and remote server updates cannot switch
trains. Install the other channel separately with its own home and service.
Preview builds do not update automatically.

`s2code uninstall` removes only that channel's background service, launcher, and
downloaded versions after showing you the list and asking once. Your projects,
threads, and settings under the fork channel's home (stable: `~/.s2code-v2/userdata`) are kept,
along with `service.env` in that home, minus its `S2CODE_LAN` and `S2CODE_HOST` settings, so a
new install answers only on this machine. Pass `--yes` from a script.

## Use the desktop app on the same computer

Only one server can use an S2Code home at a time. The desktop app normally connects to a running service instead of starting its own server. If it cannot use that service, it offers **Turn off and open**. This turns off **Settings → Environments → Local environment** and leaves the service running.

If your projects don't appear, sign in to S2 Connect, or run `s2code pair` and add the link in **Settings → Environments**. To go back to the app's own server, run `s2code service uninstall`, then turn **Local environment** back on.

## Local network access

A new service answers only on this machine. Other devices reach it once you
choose the local network in `s2code up` (or run `s2code up --lan`, which sets
`S2CODE_LAN=true` in `service.env`). It then listens on your local network and
Tailscale addresses, so the desktop and mobile apps on the same network connect
directly. It still does not answer on public addresses. Anyone on the same
network can reach the port, so a pairing code is all that keeps them out.

A service installed before `S2CODE_LAN` existed keeps listening on the local
network. `s2code status` says so, and `s2code up --no-lan` turns it off. Any
`S2CODE_HOST` value replaces this setting.

## Configure the service environment

Put custom environment variables in `service.env` in the service channel's home
directory (stable: `~/.s2code-v2/service.env`). This file survives service
installation and updates. For example:

```dotenv
SHUV2CODE_PORT=3773
SHUV2CODE_HOST=127.0.0.1
```

Use `KEY=VALUE` entries, quoting values that contain spaces or `#`. Values are
literal: shell commands and variable expansion are not evaluated. Entries
override the inherited service environment, except for `PATH`, the home
directory variables, `T3_BOOT_SERVICE_UNIT`, and `T3_SERVICE_LAUNCHER_CONTEXT`
(including case variants).

Run `s2code service restart` after changing the file. Changes apply when the
service starts again; switching the server version alone keeps the current
values. For a service installed before env-file support, run
`s2code service install` once with an up-to-date CLI.
A missing file is ignored; other read failures stop service startup.
If the file contains credentials, restrict access to that file with `chmod 600`
(for the stable home, `chmod 600 ~/.s2code-v2/service.env`).

## Platform support

Linux needs systemd user services. Setup enables lingering so S2Code starts at
boot and keeps running after logout. If this needs administrator permission,
setup prints a recovery command before changing the service.

macOS starts the service when you log in and stops it when you log out. Keep the
Mac logged in and awake for unattended remote access. Installing over SSH while
nobody is logged in at the Mac's screen can fail at the final start step; the
service is still installed and will start at the next login.

Windows background services are not supported. To keep a Windows host available
through S2 Connect, leave the desktop app running with its local environment
enabled, or keep `s2code serve` running in a terminal. Minimize the desktop app rather
than closing its last window, which stops its local server. Linking S2 Connect
does not configure automatic startup at Windows sign-in.

`s2code up` installs the service when you set up S2 Connect, but the two are managed
separately. Signing out of S2 Connect does not stop or uninstall the service.

## Linux agent memory budget

With a systemd user manager, s2code agents and terminals share one memory
budget across all of your fork environments, development servers, and release
channels. Channels remain separate installations, but a runaway agent in one
can cause an agent in another to be killed.

This is not a host-wide memory reservation. Upstream T3 Code has an independent
budget: on a 16 GiB machine, each product can allow up to 12 GiB of agents, so
running both near their limits can exhaust the host before either reaches its
own cap. Limit simultaneous work across the two products, or ask your host
administrator to configure an aggregate memory limit. The fork does not change
upstream's limits or stop its agents.

Sessions already running when you upgrade from a fork build that used upstream's
slice stay there until they exit. Stop those sessions yourself and start new ones
to use the separate fork budget; the upgrade does not move or clean up upstream-
named scopes. Old runtime limits remain until the systemd user manager restarts.

## Keep the server responsive when agents use all memory

On Linux, agents already run with lower priority than the server. When they
fill the machine's memory, though, the kernel may still slow down or stop the
server, because only an administrator can reserve memory for it. Run, as your
normal user:

```sh
s2code service protect
```

It shows the system settings it will change, asks before applying them, and
then asks for your sudo password. If the machine runs Tailscale or SSH, it
also offers to protect them, so you can still reach the machine. Memory
protection takes effect at once. The server's protection from the kernel's
out-of-memory killer takes effect after `s2code service restart`. `s2code service status` reports whether
the protection is in place, and `s2code service protect --undo` removes it.

When the host is in trouble, the sidebar (or a pill at the bottom of the thread
list on mobile) says so: **Low on memory** (this can happen before
memory runs out), **Almost out of disk space** (where S2Code keeps its data and
worktrees), **Machine overloaded** (work waiting for a CPU), or **Disk I/O waits**
(some tasks are waiting for disk reads or writes).
A machine that is merely busy shows nothing. With several machines in trouble,
one notice covers them all. On Linux the warning names the agents using the most
memory or CPU, and you can force stop one there to free the machine for the
rest. Their threads also show a warning icon in the thread list.

You can hide the notice until the problem clears, for an hour, or until tomorrow
(on mobile, swipe the pill away to hide it until the problem clears). Hiding
lasts only on that device, and a different problem always shows. A notice hidden
until the problem clears also shows again if the problem comes back later, or if
no device was connected to that machine for a while. The thread warning icons
stay. A machine running an older S2Code
version can't tell when a problem clears, so there only the timed choices are
offered and a swipe hides the pill for an hour.

## Troubleshooting

Start with `s2code service status` on the host. It prints the log path and, on Linux,
checks whether the installed service is running, enabled, and allowed to survive
logout.

If it stops when your SSH session closes, check for `linger-disabled`. An
administrator can enable lingering with:

```sh
sudo loginctl enable-linger "$(id -un)"
```

Over SSH, allow sudo to prompt:

```sh
ssh -t your-server 'sudo loginctl enable-linger "$(id -un)"'
```

Then retry service setup as your normal user. Run only the `loginctl` command
with sudo; running S2Code as root creates a separate installation and Connect
identity. Without administrator access, run `s2code serve` in a terminal and keep
that session open.

| Status problem                          | Next step                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `linger-unavailable`                    | Run `loginctl show-user "$(id -un)" --property=Linger` and check that systemd-logind is available.                             |
| `user-manager-unavailable`              | Run `systemctl --user status` in a login session for the service user; check your distribution's systemd user-session support. |
| `service-disabled` or `service-stopped` | Read the log and the fork unit printed by service status (stable: `s2code-v2.service`), then use its repair command.           |
| `restart-pending`                       | A newer version is installed but the service still runs the previous one. Run the printed fork service restart command.        |

On macOS, check **System Settings → General → Login Items** if the service no
longer starts at login. If agent work cannot access Desktop, Documents, or
Downloads, it may need Full Disk Access for the runtime executable listed in
`ProgramArguments` in
the channel's launchd plist (stable: `~/Library/LaunchAgents/dev.shuv.s2code.v2.service.plist`).

For failures after signing in to S2 Connect, see
[connection troubleshooting](./t3-connect-troubleshooting.md).

## Reclaim database space

S2Code removes internal history older than a day on its own while it runs;
your conversations are kept. Databases created before this shrank automatically
still hold the freed space on disk until a one-time offline repair returns it
and turns on automatic shrinking. Settings > Maintenance (web and desktop) or
Settings > Maintenance (mobile) suggests the repair when at least 1 GiB can be
reclaimed.

When the desktop app or the background service runs S2Code on that machine,
select **Reclaim** in Settings on web or desktop. S2Code checks for free disk
space, then stops, repairs the database, and starts again. It is offline while
the repair runs, and running agents stop. If the repair fails, Settings shows
why.

In other cases, such as a server you started by hand, run `s2code doctor` on the
machine that hosts the environment. It reports the database size and the
space it can reclaim, then asks which repairs to run;
pass `--fix` to run the recommended ones without a prompt (for scripts), or
`--dry-run` to only report. An installed background service for the same data
directory is stopped for the repair and started again afterwards, also when
the repair fails. Quit a server you started by hand, or the desktop app, first:
the repair refuses to touch a database that is in use, and names the server
process that holds it when it can tell. While the repair runs, a server started
for the same data directory, for example by a desktop app connecting over SSH,
is refused until the repair ends. Use `--base-dir` for a different data
directory.

The repair's time grows with the size of the whole database, not only the
space it reclaims, and can exceed an hour on a large database or a slow disk;
`s2code doctor` shows each step as it runs. It rebuilds the database through a
temporary copy, so it needs free space of about twice the data still in use
(the database size minus the reclaimable space): once in the system temporary
directory (on Linux and macOS, `TMPDIR`, or `/var/tmp` when it is not set) and
once next to the database for its write-ahead log.

If you upgraded from a version before 0.1.0, its database (`state.sqlite`) is
still kept next to the current one so you can roll back. `s2code doctor` offers to
delete it, but never selects that repair for you and `--fix` skips it: once it
is gone, a version before 0.1.0 starts with no threads or settings. It does
not offer to delete it while any project or thread you have not deleted is
missing from the current database, so the old file stays available for
recovery.
