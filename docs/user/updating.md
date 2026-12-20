# Updating S2Code

S2Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

The desktop app and servers running as an S2Code background service download updates for their current track in advance. Preparing an update leaves the app and server running. Choose when to install it, since restarting can interrupt work. Nightly builds can download several times a day.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Release channels

Stable, Nightly, and Preview are separate installations and cannot be switched in place. The fork publishes nightly builds at [shuv1337/s2code releases](https://github.com/shuv1337/s2code/releases). **Settings → About → Installed channel** names the desktop app's channel.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once S2Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older S2Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).                                |
| Installed `s2code` CLI              | Run `s2code-nightly update <version>` on the host (then `s2code-nightly service restart` if you declined the restart prompt). |
| `npx` server                        | Stop the server and relaunch with `npx shuv2code@<version>` and your usual flags.                                             |
| Package manager (Nix, AUR)          | Update via your package manager.                                                                                              |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.
- Update the fork's iPhone app via [TestFlight](https://testflight.apple.com/join/vhmETHSn).

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the S2Code home directory.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside S2Code, since stopping the service closes S2Code's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends. On Linux:
  1. Stop the service: `systemctl --user stop s2code-v2.service` (or the channel unit shown by `s2code service status`).
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default S2Code home (stable `~/.s2code-v2`; fresh nightly `~/.s2code-v2-nightly`; legacy `~/.shuv2code-v2-nightly`): `mkdir -m 700 ~/s2code-backup && cp ~/.s2code-v2/userdata/statev2.sqlite* ~/s2code-backup/`. Versions before 0.1.0 use `state.sqlite` instead of `statev2.sqlite`.
  3. Run the command from the message (for example `s2code-nightly update --yes --base-dir <S2Code home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that S2Code home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
