# Remote access

Connect a phone, browser, or another desktop app to S2Code running on a different
machine. That machine must stay running and reachable while you work.

## Hosted Connect (unavailable by default)

This fork has no configured hosted web or Connect service. Upstream T3 accounts
and hosted domains do not enable it. The app explains this state in Connections;
`s2code connect` remains unavailable until a fork-owned service is configured.
Use direct LAN or Tailscale pairing below. Local agents, SSH, CLI installation
and desktop releases do not require a hosted account.

The Connect instructions in this guide apply only after your operator supplies
a separately configured fork-owned deployment and its matching client build.

S2 Connect makes an environment available to your other devices without setting
up router forwarding. In the desktop app on the host, open **Settings →
Sharing & access**, sign in, and enable **S2 Connect** for that environment.

For a command-line host, run:

```bash
s2code up
```

It asks how your other devices reach the machine: S2 Connect, the local network,
or both. Choose S2 Connect and follow the sign-in instructions. On Linux and
macOS, it then runs S2Code as a [background service](./background-service.md).
`s2code connect` is the same as `s2code up --connect`. Run `s2code up` again to change your
choice, and `s2code status` to see it.

The background service is not available on Windows, so there `s2code up` prints the
`s2code serve` command to keep running in a terminal. You can also keep the desktop
app running with its local environment enabled. Closing the desktop app's last
window stops its local server unless you enable **Settings → Labs → Keep running in tray**
on Windows or Linux. That keeps the server and notifications running until you choose **Quit**
from the tray icon. Linux requires a desktop with a system tray. Saving your sign-in alone does not start a server
or make the machine reachable.

On your other device, sign in to the same S2 Connect account and choose the
environment. On a configured fork web host's home page with no computer added yet, signing
in adds compatible computers linked to your account. Over SSH, the CLI prints a
browser link and a short code. Open the link on any device, confirm the code
matches, and approve. The CLI continues on its own, so you do not need to forward
an OAuth callback port.

S2 Connect renews access credentials when needed without disconnecting a healthy
connection. Pull request diffs and provider settings keep working after the
previous credential expires. A failed renewal affects that request; it does not
disconnect an otherwise healthy conversation.

### Approve new devices

By default, any device signed in to your S2 Connect account can open a linked
machine. To require approval instead, turn on **Require approval for new
devices** with the S2 Connect settings in **Settings → Sharing & access** on the
host, or when you first set up S2 Connect. Then someone who takes over your S2
Connect account cannot reach the machine from a new device without your
approval. Review the devices that are already approved, described below.

A new device waits and shows a code such as `K7QM-2XFD`. Approve it from a
device that is already connected, using the prompt or **Settings → Sharing &
access**. Check that the code matches the one on the waiting device. On a
headless host, run `s2code auth connect-device list` and then
`s2code auth connect-device approve K7QM-2XFD`. A request expires after 10 minutes,
and the device asks again when it retries. Deny keeps that device out until its
request expires.

Each device is approved once. Revoke it from **S2 Connect devices** in the same
settings page, or with `s2code auth connect-device revoke <code>`. With approval on,
it has to ask again. With approval off, it can connect again on its own, so
revoking in the app offers to turn approval on first. Devices that connected through S2 Connect while approval was off stay
approved and appear in that list for you to review. A device that has not
connected since you updated S2Code asks for approval like a new one. Older apps
cannot show the code, so update them before you turn approval on.

### Scripts and agents

`s2code up` asks nothing when you name a choice: `--connect`, `--lan`, or their
`--no-` forms. Choices you do not name keep their settings, and `--yes` takes
the defaults. Without a terminal:

- S2 Connect sign-in prints a URL and a code. Approve it on any device.
- A needed restart runs without asking, and stops running agent turns.
- With nothing set up and no choice named, `s2code up` stops and names the flags.

`s2code status --json` prints the settings. `s2code up --help` lists every flag with
examples.

### Add a machine without signing in on it

On the machine you want to add, run this command with a verified email address on your S2 Connect account. Check the address carefully. Whoever owns it can approve the request and control this machine.

```sh
s2code connect --for you@example.com
```

Save the code the command prints. You can close the terminal. In the S2Code desktop app, click the S2 Connect notification to review the request. The machine supplies its own name. Only select **Add machine** if the code matches the one you saved. The background service connects it automatically.

Closing the notification, selecting **Not now**, or rejecting a request mutes join notifications for this account on this desktop for 24 hours. Requests made during that time stay silent. To turn off these notifications, go to **Settings → General → Notifications → S2 Connect join requests**.

To review pending requests on any signed-in device, open your account menu → **S2 Connect**. Requests last up to 7 days and can expire earlier if the list fills up. If your request disappears before you approve it, run the command again and compare the new code.

Run `s2code connect request status` to check progress or `s2code connect request cancel` to withdraw the request. If setup fails after the machine uses your approval, run the command again and approve the new code.

## Pair over a LAN or private network

- **Plain HTTP on a LAN**: A link can use a machine's plain `http://` IP address in a private range (`10.x`, `172.16–31.x`, `192.168.x`) when it is the only kind of address offered. If you also offer an HTTPS, Tailscale, or S2 Connect address, as picking a machine from the list does when it has one, the link uses only that and never falls back to plain HTTP. Forget an existing encrypted link before switching to plain HTTP. Plain HTTP to any other address or hostname is refused, except loopback and Tailscale addresses. If the server sends its requests through a proxy, add the exact LAN address to `NO_PROXY` (ranges like `192.168.0.0/16` don't work). Otherwise the link's credentials pass through the proxy unencrypted.

Use direct pairing when the other device can reach the host's network address.

On a desktop host, open **Settings → Sharing & access**, enable **Network access**,
then create a pairing link using an address the other device can reach. Changing
network access restarts the desktop app. You can turn it off in the same place.

For a command-line host, choose the local network in `s2code up`, or run:

```bash
s2code up --lan
```

For a server in a terminal, run `s2code serve --lan`. Either way, S2Code then
accepts connections from your local network and tailnet, so a pairing code is
all that keeps other devices on them out.

If a server is already running, generate a fresh link without restarting it:

```bash
s2code pair
```

Scan the QR code on your phone or paste the pairing URL into **Add environment**
in the receiving app. Connection settings are under **Settings → Environments**
on web and desktop and **Settings → Environments** on mobile. A loopback address
such as `127.0.0.1` reaches only the device opening the link.

On a computer with the desktop app, you can open the printed `s2code://pair`
app link instead (`s2code-nightly://pair` or `s2code-preview://pair` on those
channels). The desktop app asks you to confirm the server address, then
adds it.

If your HTTPS endpoint uses a certificate from your own certificate authority,
install that CA on Android as a **CA certificate** in its security settings; the
Android app then trusts it.

Pairing authorizes that device for future connections. Use a fresh one-time link
for each new device; you do not need the original token to reconnect. A device
stays signed in while you keep using it, until you revoke it in **Settings →
Sharing & access** on the host. One unused for 30 days, or paired with a host
older than this release, has to pair again. Links
created in Settings can only be copied from the client that created them while
its Sharing & access page stays open. If you leave or reload that page, create
another link to share.

### Reach one machine several ways

A machine can have more than one route: LAN, Tailscale, another VPN, a public
URL, SSH, or S2 Connect. Tailscale shares its `100.64.0.0/10` address range with
other VPNs such as Cloudflare WARP, so an address in that range shows as VPN
unless the machine confirms it is on Tailscale. To add a route, choose **Add
route** in the machine's route list, or next to it in the S2 Connect list.
A pairing link for a saved machine is refused when it comes from an address
that machine does not have yet; add that address with **Add route** instead.
Pairing again over an address the machine already has still works. A new route
is placed by speed, in that order, and you can reorder routes at any time.

While connected through S2 Connect or a paired address, S2Code also learns the
machine's current LAN and Tailscale addresses and adds them as routes, so
pairing once through S2 Connect is enough to use the LAN at home. When the
machine's LAN address changes, for example after it joins another Wi-Fi network,
the learned route follows it. The machine must allow network access for its LAN
address to be learned: **Network access** in the desktop app, or the
[local network](./background-service.md#local-network-access) choice in `s2code up`.
You can reorder a learned route, but not remove it; it
goes away with the route it was learned through, or when the machine stops
reporting that address.

S2Code connects over the first route that answers. Away from home, a LAN
address that does not answer is checked briefly and skipped. It is only tried
again, after the other routes, if none of them connect. While connected over a
later route, S2Code checks the earlier ones when your network changes, when you
return to the app, and every minute, and moves back as soon as one works. A
route whose machine refused this device's sign-in is marked **Sign-in
refused**; pair that address again with **Add route** to use it.

On web and desktop, select the route count under the machine's name in
**Settings → Environments** to see its routes. Drag a route to change the order,
or remove it. On mobile, open the machine under **Settings → Environments** and
choose **Edit**. Signing out of S2 Connect removes only that route; a machine
you can still reach another way stays saved.

Open **Permissions** next to **Routes** in web or desktop, or **Your permissions**
in the mobile route details, to see what your current connection can do on that
environment. For a remote environment, this is in its route details. Permissions
shown there apply only to the route marked **In use**; other routes are not
checked. Direct pairing and S2 Connect have separate sessions and may grant
different permissions.

Routes S2Code finds for a machine you added through S2 Connect still sign in through S2 Connect, so they stop working within an hour if S2 Connect is unreachable. To make one independent, choose **Pair directly** on that route while you are connected through S2 Connect. The button appears only when the machine runs a S2Code version that supports it; update the machine if you don't see it. The host then lists this device under **Sharing & access** like any paired device, and you can revoke it there. Signing out of S2 Connect, or switching accounts, removes these routes from the device.

### Balance new threads across machines

Auto balance is off by default. On web and desktop, enable it in
**Settings → Environments → Load balancing** to automatically choose a machine for
new threads in projects grouped across connected environments. The section
appears once two or more machines are switched on.
Each machine starts at **Normal**. Choose **Prefer** to favor it when it has CPU and
memory available, **Less often** to reduce its share, or **Manual only** to exclude
it from automatic selection. These are preferences, not fixed traffic percentages.
Preferences are saved separately in each client.

The composer checks eligible machines when choosing a draft's environment, then keeps
that choice stable. Choose **Auto balance** again to check current resources, or choose
a specific machine to override it. Choosing a branch or worktree also keeps the draft
on that machine. Existing threads stay where they started. If resource checks are
unavailable or all eligible machines are full, choose a machine manually to continue.
Mobile keeps its manual environment selection.

### Tailscale HTTPS

Join both devices to the same tailnet. In the desktop app, enable **Tailscale
HTTPS** in **Settings → Sharing & access**. Turn it off there to remove that route.

Your tailnet needs MagicDNS and HTTPS certificates enabled; see
[Tailscale's HTTPS setup](https://tailscale.com/docs/how-to/set-up-https-certificates).
On Linux, S2Code also needs permission to manage Tailscale; see
[operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)
for non-root users. If any of these is missing, S2Code still starts but can't
add the HTTPS route.

To start a command-line server with Tailscale HTTPS:

```bash
s2code serve --tailscale-serve
```

For an already-running server:

```bash
s2code pair --tailscale
```

The pairing link uses an address such as `https://machine.tailnet.ts.net/`.
The mapping created by `pair --tailscale` persists across restarts. Remove its
default-port mapping with:

```bash
tailscale serve --https=443 --set-path=/ off
```

If that port is already in use, choose another with
`--tailscale-serve-port`. See `s2code pair --help` for other pairing options.

### Hosted web app

A separately configured hosted web client needs an HTTPS endpoint. It connects directly
to your server; a hosted pairing link does not make an unreachable backend
reachable or convert HTTP to HTTPS. Opening a hosted pairing link shows the
server address and asks you to confirm before adding it.

For a plain HTTP LAN endpoint, use the direct pairing URL in a browser that can
open it, or pair from the desktop app. On mobile, an IP address entered without a
scheme uses HTTP, so include `https://` when your server uses HTTPS.

### Machines that are often offline

S2Code learns which machines stay online. A machine that is online less than 22 hours on most days, such as a laptop, counts as often offline after two days of use. While another machine is connected or connecting, mobile loads without waiting for it and does not report it as failing to connect. Load balancing picks it only when no other machine can take the thread, also while it is online. There is no setting.

## Desktop-managed SSH

In the desktop app, open **Settings → Environments → Add environment**, choose
**SSH**, and enter a host or SSH alias such as `user@example.com`. S2Code starts
or reuses a server there and opens the port forward for you. Projects, provider
credentials, and agent work stay on the remote machine.

The remote host must be Linux or an Apple Silicon Mac with `curl` or `wget`,
`tar`, `sha256sum` or `shasum`, and [provider setup](./install.md#providers).
The first launch downloads the fork server to its channel home (stable: `~/.s2code-v2/runtime`) on the host, so
it takes longer than later ones.
Provider CLIs must be on the `PATH` of a non-interactive login shell there;
check with:

```bash
ssh user@example.com 'sh -lc "command -v claude codex"'
```

S2Code cannot answer a second sign-in prompt such as a Duo code. On macOS and
Linux it can reuse a connection you signed in to in a terminal instead: turn on
connection sharing for the host in `~/.ssh/config`, run `ssh <alias>`, then
connect. When that connection closes, sign in again in a terminal and retry.

```sshconfig
Host <alias>
  ControlMaster auto
  ControlPath ~/.ssh/cm-%C
  ControlPersist 8h
```

If SSH reconnecting fails after an app update, retry the launch once. Removing
the connection stops a server that S2Code launched; a server that was already
running is left alone.

Each desktop app keeps one session on the host for its SSH connection and reuses
it when it reconnects. Revoke sessions you no longer use in **Settings →
Sharing & access** on the host, or on a headless host with `s2code auth session list` and
`s2code auth session revoke <id>`. A desktop that can still sign in over SSH pairs
again on its next connect.

If you open the S2Code app on the host itself while a server started over SSH
uses the host's default S2Code home, the app stops that server and uses the home,
and the SSH environment reconnects to the app's server. This interrupts work
running on that server. A server from a newer S2Code version is left running,
and the app explains how to stop it.

For Antigravity's Google callback on a remote host, see
[remote sign-in](./providers-antigravity.md#sign-in-from-a-remote-device).

## Browser on a remote environment

Browser tabs belong to the environment, so you and your agents see the same
tabs from any device. The desktop app shows its own environment's tabs
directly. Every other device, and the desktop app for other environments,
streams them from the host. Agents keep using them while no device is
connected, and `localhost` addresses reach servers on the host.

A tab you open yourself in the desktop app for another environment loads on
your computer instead, so the element picker, screenshots, and annotations work
as they do locally. Its `localhost` addresses still reach servers on the host,
over the connection the app already has, whichever way you connected. If the
host cannot be reached, the tab shows a connection error; a `localhost`,
`127.0.0.1`, or `[::1]` address never opens a server on your own computer.
Other names that point at your computer, such as `/etc/hosts` entries, still
do. These tabs ignore your system proxy settings, so they can't reach a host
you connect to only through a proxy or over HTTPS with a privately issued
certificate. The web app keeps streaming.

The desktop app can also forward a port on the host to your computer, so any
app there, such as your own browser, `curl`, or a database client, reaches it
at `localhost`. Use the forward button on a server in the thread's **Servers**
list, or **Forwarded ports** in the command palette, where you can also type
any port number and stop forwards. A forward keeps the host's port number
unless that port is taken on your computer, in which case it uses a free one
and shows it. Forwards end when you stop them or quit the app. ⌘-click
(Ctrl-click on Windows and Linux) on a remote server forwards it and opens it
in your browser.

A forwarded port behaves like a server running on your computer: anything on
your computer can reach it, including web pages open in your browser, so a
forwarded service is exposed the same way a local dev server is. Forwards
listen only on your computer's loopback, never on your network. On Linux they
accept only apps running as your user; on macOS and Windows, other users signed
in to the same computer can reach them too.

On iPhone, iPad, and Android, a tab showing one of the host's `localhost` pages
has **Open on this device** in its menu. So does a long press on a `localhost`
link in a chat. It opens the page in the phone's own browser view, at the same
`localhost` address, so it scrolls and responds to touch natively. Like the
desktop app, it never opens a server on the phone itself. The streamed tab
stays where it was, and agents keep using it. Each host keeps its own cookies
and site data on the phone. On iPhone and iPad the page runs under a stand-in
address while the address bar shows `localhost`, so browser features that need
a secure page, such as the clipboard or service workers, aren't available there.

All of this rides the host's preview tunnel. Turn off **Settings → Sharing &
access → Preview tunnel** on the host to stop other devices from loading its
`localhost` pages themselves: port forwarding and **Open on this device** go
away, and open tunnels close. Tabs keep working by streaming from the host, so
anyone who can use the host's browser tabs can still view its `localhost` pages
there. An administrator can also turn it off with a
[managed policy](./managed-policy.md#other-capabilities).

The first tab downloads a headless Chrome, about 120 MB, into the S2Code home. It
is the same browser [HTML renders](html-renders.md) use, so a host downloads it
only once. Some Linux hosts need [setup](#browser-host-setup) before it can
start.

Agent tabs have separate storage and share a Chromium process. Take control before
typing into an agent's tab, then release control when you want the agent to
continue. Read-only connections can watch without changing the page.

While you have control, the tab works with your device: text the page copies or
cuts goes to your clipboard, a file picker on the page opens your device's
picker, a dropdown on the page shows its options on your device, and a finished
download is offered for you to save. Popups such as sign-in windows open as
their own tabs. Downloads stay on the host until the tab closes. Audio does not play on your device.

On a phone, tap the floating preview's corner dot to show its controls, then
**Pop into separate window** to keep watching in picture-in-picture over other
apps.

### Local servers

The browser lists ports held by processes your terminals and agents started.
S2Code reads which process holds each port and never connects to it, so a
listed port opens as `http://localhost:<port>` and might not be a web page. For
an HTTPS server or a specific path, set the **Preview URL** on the project
script that starts it; S2Code checks that address and opens it as written.

To stop listing ports, set `S2CODE_PORT_DISCOVERY=0` in the environment that
starts the S2Code server, such as
[`service.env`](./background-service.md#configure-the-service-environment) for
the background service, and restart it. Script preview URLs still appear.

### Browser host setup

macOS, Windows, and Linux desktops run the browser as is. Some Linux hosts need
one-time setup: Ubuntu 23.10 and later block the sandbox the browser runs in,
and minimal images and containers lack libraries it loads. When that happens,
the server says so at startup, and browser tabs and HTML previews show the
command to run on the host:

```sh
sudo s2code browser setup
```

The server shows the exact line for how you started it, such as
the fork package runner or the exact Node/source invocation, and keeps your `PATH`
when Node is installed only for your user. With only the desktop app installed,
it names the full path of the app's own fork launcher. Use the command printed
by that server, including its channel; never replace it with an upstream `t3`
invocation. It allows Chrome's sandbox with an AppArmor profile and installs
any missing libraries and system fonts with apt; pages that load without text
can mean the host has no fonts. It is safe to run again, and each run reloads
the AppArmor profile: run it again if the browser reports a blocked sandbox on a
host restored from an image or snapshot, where the profile can be on disk
without being loaded. Without `sudo`, it only reports what it would change.

The browser runs in Chrome's sandbox by default. Chrome cannot start that sandbox
as root. If your S2Code server runs as root, run it as a nonroot user to keep
sandboxing enabled. `s2code browser setup` does not fix this root restriction.

If you need to run as root, or cannot enable the sandbox on your host, set
`S2CODE_SERVER_BROWSER_SANDBOX=0` in the **S2Code server's environment** and restart
the server. This disables Chrome's sandbox. For a manual launch:

```sh
S2CODE_SERVER_BROWSER_SANDBOX=0 s2code serve
```

For a systemd service, add `Environment=S2CODE_SERVER_BROWSER_SANDBOX=0` under
`[Service]` in its configuration, run `sudo systemctl daemon-reload`, then restart
your S2Code service. Setting the variable in an agent's terminal does not change the
environment of an already running S2Code server.

## Connect an outside agent

Claude Code, Codex, ChatGPT and other agents S2Code did not start can drive
threads on an environment through its MCP server. See
[outside agents](./outside-agents.md) for setup.

## Link another environment

Link two machines, such as your laptop and a VPS, and agents on one can work on
the other: launch, message, wait on and stop its threads, answer their
questions, and manage its queues, projects and scheduled tasks.

Update both machines before linking. Older versions require **Settings → Labs →
Linked environments** to be on, or `"linkedEnvironmentsEnabled": true` in
`userdata/settings.json`.

On the machine you will work from, open **Settings → Environments → Linked environments**,
choose **Link**, and pick the other machine or enter its address. The list
holds the machines this app knows. This fork has no hosted Connect service, so
machines that exist only on an upstream T3 Connect account are not listed. If this
app has an address for that machine and is connected to it with a session that
manages access there, it makes the pairing code itself; otherwise paste one
from that machine's **Settings → Sharing & access**. An address you type always
needs a pasted code. From a terminal, use
`s2code environment link <address> --pairing-code <code> --access <mode>`.

To link many machines at once, choose **Link several…** (it appears once this
app has two other machines saved). Tick the machines, pick one access level for
all of them, and confirm once. A machine can be ticked when this app is
connected to it with a session that manages access there and has an address
another machine can reach; the list says why when it cannot. Each machine
reports its own result, and the ones that failed stay ticked so you can try
only those again. Machines already linked are left as they are.

For machines no app is connected to, put one `<address> <pairing-code>` per
line in a file (make each code with `s2code pair` on that machine) and run
`s2code environment link --from <file> --access <mode>`, or `--from -` to read
standard input. It prints a result per line, leaves machines already linked as
they are, and exits non-zero if any line failed, so the same file can be run
again with fresh codes for the failures.

You can also ask an agent to link a machine by name, such as "delegate this to
my vps". It shows a card in the thread where you pick the machine the same way
and the access, then approve. An address the agent gives that this app does
not know for one of your machines also needs a pasted code. Paste one only for
an address you trust: the code is sent there.

- The access you pick is the most agents from this machine may do there. An
  agent also never gets more there than its own mode here.
- Threads a link starts are marked **From** and this machine's name there.
- A full-access link works there like that machine's own agents. Below full
  access, the link's agents can change only threads it started, not that
  machine's own threads, projects or settings, and they skip its project setup
  scripts.
- The link shows up in that machine's **Settings → Sharing & access** like any
  outside agent, and can be revoked there. **Forget** on this machine also ends
  it there when that machine confirms it. If it can't, such as when it is
  offline or on an older S2Code build, Forget says so; revoke it in that machine's
  Sharing & access.
- A link stays valid while agents use it. One unused for 30 days expires, as
  does one to a machine on an older S2Code after 30 days; link again with a
  new pairing code.

On web and desktop, **Settings → Environments** opens as a map of your machines:
this app, each environment with one line per route (the one in use is
highlighted), and the machines an environment links to. Select a machine to
manage it, or switch to **List** for the same controls as rows. To link from
the map, drag the plus on an environment onto another machine, or press it and
pick one. If this app is connected to both machines, knows an address the first
can reach the other at, and its session on the other one manages access there,
it needs no pairing code.

A machine this app is not connected to, shown only because another environment
links to it, can still be linked without a code when that link has full access:
drop the plus on it and the environment holding the link gets the pairing code
from it. Your session on that environment must manage access there and already
have the access you pick. The result
is a separate link with the access you pick, listed and revocable on the linked
machine like any other. Links still do not chain.

A link goes one way. To let the other machine's agents work back, tick **Also
link … back** when you create the link, or select a one-way link and use
**Link back…**. It is offered when this app is connected to both machines and
may manage access on each. Two machines linked to each other at the same access
are drawn as one line with an arrowhead at each end; they are still two links,
and each is forgotten on its own.

To link one environment to several machines at once, Shift-click the machines
(or Shift-drag a box around them, or press Space on a focused machine), then
drag the environment's plus onto any of them, or use **Link several…** above
the map. Dropping the plus on a stack offers the stack's machines. The dialog
ticks the machines it can link without a pairing code and says why for the
rest. When this app is connected to none of them, each needs a pairing code,
so the map says so and offers to link one at a time instead.

Large setups fold: machines known only through links that share the same
linking environments and access levels become one stack, and once this app
knows more than 12 environments, the ones that are not connected and have no
links fold by state. Select a stack to list and filter every machine in it.
Opening a stack on the map draws its first 24 below its card: the rest of the
map stays where it is and the map grows taller, so pan or press the fit button
to see all of it. **Find a machine** above the map searches by name, and Enter
goes to the first match. The **?** button above the map lists these gestures.

The map draws the links of the machines this app is connected to; a machine it
is not connected to may hold links the map cannot show. A link reaches one
machine and does not carry on through that machine's own links.

An agent can also hand a task to a linked machine with `delegate_task`: it runs
there as an ordinary thread, in the project with the same repository (or the
one `target.projectId` names), and this thread wakes with its result when it
ends, as for any delegated task. It keeps following the task across restarts.
If the other machine revokes the link, or the link is removed here, the task
fails with that reason.

### Read a linked machine's threads

You can read a thread on a linked machine without connecting this app to it. Open
a task that was delegated there from the thread's agents, or a thread link that
points there, and the thread opens read-only, streamed through the machine you
are connected to over its link. It follows the thread live. On web and desktop
it opens as a tab in the right panel, beside the thread you are in, or in the
main view with ⌘/Ctrl-click, like
[subagents and side chats](thread-sidebar.md#open-a-thread-beside-the-one-you-are-in).
On mobile it opens in the inspector on layouts that have one, where Maximize
fills the screen, and as its own screen elsewhere. It shows the same timeline as
any other thread on web and desktop, and a shorter read-only list on mobile.

- The view is marked **Read-only** with both machines' names. To reply, approve
  or stop the thread, choose **Connect to interact**. When the link has full
  access, this app pairs with that machine in one step and opens the thread
  there; you need permission to manage access on the machine you are connected
  to. Otherwise the add-environment form opens for that machine and asks for a
  pairing code you create on it.
- This app connects to that machine directly, so it must be able to reach one of
  the addresses the link uses. If it cannot, the view says so and stays
  read-only. The new connection appears in that machine's **Settings → Sharing &
  access**, named after this device and the machine it came through, and is
  revoked there like any other.
- Files, images and published visuals stay on that machine and do not load
  here. A command's output shows as of when you open its row.
- If this app is already connected to that machine, the thread opens there as
  usual instead.
- You need permission to read threads on the machine you are connected to, and
  Linked environments must be on there. Both machines need a version of S2Code
  that has this view.

### Continue a thread on another machine

A thread can move to a linked machine with its conversation and its code: commits you have not pushed, uncommitted edits and new files. Choose **Continue on another machine** from the thread's menu or the command palette (the thread's long-press menu on mobile), then pick the machine. The thread has to be idle.

You can also tell the agent to move it, for example "I need to wrap up, move this to my VPS". The agent can only ask: a card in the thread lets you pick the machine and confirm, or decline. Once you accept, the agent finishes its reply, then the thread moves and picks up where it said it would. Sending a message before then cancels the move.

If you choose a machine this app is connected to and it still needs a link, you can set up that link from the move card. If the project is missing, choose **Add project and move** to clone it on the destination as part of the move.

A **No project** thread continues in its own new folder under **No project** on the other machine. Update S2Code on both machines first. The folder can contain up to 10,000 files and folders and must fit in a 50 MiB transfer. Files excluded by `.gitignore`, `.env` files and their variants, and `node_modules` stay behind. The move stops if the folder contains links, special files, nested Git repositories, or names with colons or backslashes. If the other machine treats two names as the same file, the move also stops. In both cases the original thread stays active.

A Git checkout continues in a new worktree of the project with the same repository. After either kind of move, the copy here becomes read-only with a way to open it there.

If the thread's branch is already checked out on the other machine, that checkout is left alone and the new worktree starts without a branch, on the thread's commit. Scheduled tasks that send to the thread stay on this machine and turn off the next time they run, so create them again on the other machine. Ignored files such as `.env` stay behind, and a move larger than 50 MB asks you to push the branch first. A long conversation arrives with its most recent messages. Review comments, terminal excerpts and page annotations come along when S2Code is up to date on both machines. Submodules are checked out on the other machine from their remotes according to its worktree submodule setting (a move with uncommitted submodule or parent gitlink changes is refused if that setting is **Skip**—commit the parent gitlink change or choose another submodule setting on the other machine), so commit and push any changes inside a submodule first; run `git submodule init -- <path>` there if you later run Git submodule commands in the moved worktree.

If the other machine's branch is not checked out there and has commits this one lacks, the move is refused and nothing changes on either side. Outside **No project**, the thread's folder must be a Git repository with at least one commit.

Update S2Code on both machines before moving a thread with Git LFS files or subagent branches. Stage any renames, copies or deletions of LFS files before moving. Commit and push new or changed LFS content first. LFS files inside a submodule cannot move.

Git LFS files arrive as pointers. To download their contents, the other machine needs Git LFS installed and a trusted LFS endpoint. If the agent cannot verify the endpoint, it will ask you to confirm it before downloading.

Let subagents finish or stop them before moving. Their threads stay on the original machine. The conversation brings their tasks and last reports, with shorter summaries for older tasks when space is limited.

If a subagent’s separate checkout has only pushed commits that the thread’s branch lacks, the report gives the remote commit. Unpushed work travels as a branch named `t3code/moved/…`. Its last commit includes any uncommitted changes. If the staged version differed, the preceding commit preserves it. These branches travel with the thread on later moves. The report lists work left behind, for example when a checkout contains unpushed LFS files or the bundle would exceed 50 MB.

If the other machine has one of these subagent branches checked out at a different commit, the move is refused. Switch that worktree to another branch before you try again.

Over a link with less than full access, the thread arrives limited the way that link's delegated work is: it runs at most in the link's mode, and its agent cannot change your other threads there or use that machine's links. Moving it from an app that is also connected to the other machine lifts this. Otherwise open the thread there and choose **Make it a normal thread**.

## Manage or revoke access

On the host, **Settings → Sharing & access** lets authorized administrators create
pairing links and revoke client sessions. Revoking an unused link prevents new
pairings; revoke a device's session to remove its existing access. Command-line
management is available through `s2code auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one; on web and desktop this also shows what belongs to that computer, such as network access and its MCP address.

The switches below, such as **Require approval** and the managed tunnel, change every environment shown that allows it. A switch is off and says "Mixed" while environments differ; turning it on turns it on everywhere. Most phones can turn a tunnel off but not on again, so the app asks first.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one, ends unused pairing links, and breaks the links other machines have to these environments. The app names any environment where a client may still have access, so you can try again there. Clients that only look alike stay separate sessions, because S2Code can't tell whether they are the same device. If a device you revoke is also listed as a separate client, revoke that one too.

A desktop app with **Local environment** off can manage a background
service on the same machine this way, including its S2 Connect link.

A session with an open connection stays listed after its access credential
expires.

To choose a token's permissions, pass `--scope` once for each scope you want:

```sh
s2code pair --scope orchestration:read --scope relay:read
```

The selected scopes replace the default permissions. The same option works with
`s2code auth pairing create` and `s2code auth session issue`; each command's
`--help` lists the available scopes. Without `--scope`, pairing tokens and issued
bearer sessions get the standard client permissions, including managing access.
Setting up or replacing an S2 Connect link requires the separate `relay:configure` permission.
A terminal or a full-access agent on the host can reach those as well, so a
client that should not manage access also needs to go without `terminal:operate`
and `orchestration:operate`.

To change an existing client's permissions, create a fresh pairing link with the
scopes it needs. In a browser opened directly on the environment, open that link
to replace the browser's current grant. For mobile or a saved remote environment
in web or desktop, use **Add Environment** with the fresh link or code; pairing
the same environment replaces its saved grant. Reconnecting alone does not change
permissions.

Grouping checkouts does not combine their permissions. Shared project settings
require `orchestration:operate` on every member environment; actions on one
checkout use that checkout's permissions.

`source-control:write` covers direct Git and pull request changes made from the
client: pushing, switching or creating branches, cloning, and removing
worktrees. It does not restrict what a task does. Starting a task in a new
worktree still creates that branch and worktree with `orchestration:operate`,
and the agent it runs can use Git however the environment allows. A project
that [lays out its worktrees with its own command](multi-repo-projects.md#lay-the-folder-out-yourself)
runs that command on the host, so creating a worktree there from the client also
needs `orchestration:operate` or `terminal:operate`; without one of them,
removing a worktree skips the project's `remove` command. The command also has
to be [approved](multi-repo-projects.md#approve-the-commands) first, from a
client with `terminal:operate`.

Settings changes, provider management, environment maintenance, access
management, and S2 Connect preferences can each be granted separately. Setting
up or replacing an S2 Connect link requires the administrative
`relay:configure` permission. `relay:write` covers preferences and unlinking.
New pairings without `--scope` include the standard client permissions. Existing clients keep the
permissions they paired with and can stay connected after an update, but newly
separated features may require pairing again with the permissions they need.
Older clients may show controls that the server denies. Create a fresh pairing
link to change a client's permissions.

`filesystem:read` allows browsing host files, opening workspace files, and viewing
local changes. Add `filesystem:write` to allow editing files or saving plans to
the workspace. These scopes control direct file access from the client.

Some permissions also give a client indirect access. With `terminal:operate`,
a client can run commands that read or change any files the server’s OS account
can access, even when the pairing link omits file permissions. With
`relay:configure`, a client can replace the trusted issuer of pairing
credentials. Grant these permissions only to clients you trust with those
capabilities.

To remove an environment from S2 Connect, open your account menu's **S2 Connect**
page, or **Settings → S2 Connect** on mobile, and choose **Deregister**. This
revokes its cloud access and frees its host space even when the environment is
offline or has been wiped. Hosted relays allow five managed tunnels per account
by default; the account page shows current usage and any operator-configured
limit. When S2 Connect rejects a host's link, the host
shows that it was removed from S2 Connect. To link it again, turn on
**S2 Connect** in **Settings → Sharing & access** on web or desktop, or turn on
**Live Activity Updates** in **Settings → Notifications** on mobile; if it is
already on, turn it off and on again. Either needs a client paired with
`relay:read`, `relay:write`, and `relay:configure`. The desktop app's own session
and the startup pairing link include all three; a pairing link created in
**Settings → Sharing & access** needs `relay:configure` selected. You can also
run `s2code connect link` on the host and then restart S2Code there. A
command-line host that released its tunnel when it last stopped may link itself
again on its next start; run `s2code connect unlink` on that host to keep it off.
Removing an environment from a device's connection settings only forgets it on
that device and doesn't change your S2 Connect account. A device keeps a saved
environment after it's deregistered until you remove it from that device.

When idle tunnel cleanup is enabled, S2 Connect removes a linked environment's
tunnel after it stays offline for several minutes. The environment stays linked
and keeps the same address. When the host starts again or wakes, S2 Connect
creates a replacement tunnel on its own. You do not need to pair again. Cleanup
usually runs five to ten minutes after the tunnel goes down.

S2 Connect also removes the tunnel of an environment running an older version of
S2Code once it has been offline for seven days. That environment shows a message
asking you to update. Start S2Code on that computer and update it to the latest
version; it reconnects at the same address without pairing again.

On a command-line host, `s2code connect unlink` disables exposure while retaining
your login; `s2code connect logout` also clears that login. Background-service
[removal](./background-service.md#manage-the-service) is separate.

Treat pairing URLs and authorization codes as passwords. Do not include them in
screenshots, logs, or bug reports.

## S2 Connect troubleshooting

Run `s2code connect status` on the host to inspect saved authorization and link
configuration. It is not a live reachability check. If the environment appears
offline, run `s2code service status` and read the displayed log. If it disappears
when SSH closes, see [background-service troubleshooting](./background-service.md#troubleshooting).

| Error                                                     | Recovery                                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `environment_link_limit_exceeded` or managed tunnel limit | Deregister an unused environment, then restart S2Code on the host.                                                                                      |
| `auth_invalid` or `invalid_bearer`                        | Run `s2code connect login`. If credentials were revoked, run `s2code connect logout`, then `s2code connect` again. Restart the server after signing in. |
| Expired or invalid link proof                             | Check the host's date and time, update S2Code, then restart it.                                                                                         |
| HTTP 403 without a recognized error                       | Check relay access, proxies, and firewall rules. Keep any Cloudflare Ray ID for a bug report.                                                           |
| HTTP 408, 429, or 5xx                                     | Check network and relay availability. Startup retries temporary failures for up to ten minutes.                                                         |

After fixing a permanent rejection, restart the host's server. On Linux, use
the unit printed by `s2code-nightly service status` with `systemctl --user restart`;
upgraded installations may retain a `shuv2code` unit name. For a
foreground server, stop it and run `s2code serve` again with your usual options.
Include the diagnostic message and trace ID when reporting a persistent failure.

For a connection that still fails after linking, check the date and time on both
devices. For server version warnings, follow [Updating S2Code](./updating.md).

## Using the Desktop App as a Remote Only

If a computer should only drive work running elsewhere, turn off its local environment. In the
desktop app, open **Settings → Environments** and switch off **Local
environment**. S2Code restarts without a local server: no local agents or terminals run, WSL
backends stay off, and other devices can no longer connect to this computer. Your projects,
history, and saved connections are kept, and you keep working through pairing, S2 Connect, or SSH.
If a [background service](./background-service.md) on this computer uses the same S2Code home, the
app still treats it as this computer: **Open in** and file reveal for its projects run here,
whichever connection you reach it through.

Switch **Local environment** back on in the same place to restart with your previous local
settings.
