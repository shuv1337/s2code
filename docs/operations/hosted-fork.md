# Fork-owned Connect relay

This fork supports deploying its own hosted Connect relay (`infra/relay`) under
fork-owned accounts. The fork's primary deployment shape is **Cloudflare Workers
plus one self-hosted VM (such as an exe.dev box) running Postgres**, reached by
Cloudflare Hyperdrive through an outbound `cloudflared` Cloudflare Tunnel
protected by a Cloudflare Access service token (`AccessOrigin`), with **no
PlanetScale or Axiom accounts required**. Upstream's PlanetScale database path
remains selectable by config; Axiom observability and mobile telemetry
forwarding are disabled in this fork.

With no variables configured, behavior stays unchanged: Connect is disabled,
nightly builds ship cloudless, direct and Tailscale pairing stay untouched, and
push-triggered relay deploys skip without failing.

Direct and Tailscale pairing remain available independently of Connect. With no
hosted web origin configured, pairing uses the server's same-origin
`/pair#token=…` URL without a `host` query, and `s2code connect` uses Clerk's
device-authorization flow. Upstream hosted origins (`t3.codes`, `t3coderelay.com`,
`t3tools.com`, `ping.gg`) and upstream Clerk keys are always rejected.

## What stays off

- **Hosted web (`web-preview.yml`, Vercel):** Notice-only; no hosted static web
  app is deployed in this setup.
- **Relay PR previews (`relay-preview.yml`, `relay-preview-cleanup.yml`):** Every
  job is gated on `github.repository == 'shuv1337/s2code' && vars.RELAY_PREVIEWS_ENABLED == 'true'`.
  External Postgres mode only supports the `prod` stage (previews require PlanetScale branching).
- **Mobile push, mobile telemetry, and store builds:** `APNS_ENABLED` defaults
  to `false`; no APNs or FCM secrets are required. Axiom observability and
  mobile telemetry forwarding are disabled in this fork regardless of
  `AXIOM_TOKEN`: no Axiom datasets/tokens or R2 source-map buckets are created,
  `/v1/mobile/observe` always answers `503 mobile_telemetry_not_configured`, and
  relay deploys never publish client tracing tokens.
- **T3 Chat account linking and Axiom paging monitors:** Left unset (`T3CHAT_LINK_SECRET`,
  `RELAY_ALERT_NOTIFIER_ID`, `RELAY_WARNING_NOTIFIER_ID`); Axiom monitors are
  never provisioned.

## Deployment durability: mint key and Postgres backups

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` from
`shuv1337/s2code` `refs/heads/main` inside the protected `production` GitHub
environment. Before `Alchemy.Stack` constructs providers or state,
`infra/relay/src/forkOwnership.ts` validates `CLOUDFLARE_ACCOUNT_ID` (32-char
hex, pinned on `Cloudflare.state({ accountId })`), non-upstream/non-placeholder
relay zones/domain, a fork-owned `CLERK_PUBLISHABLE_KEY`, and that either
external Postgres (`RELAY_DB_HOST`) or PlanetScale (`PLANETSCALE_ORGANIZATION`)
is configured.

- **Mint key pair (`CloudMintKeyPair`):** Generated once by Alchemy and stored
  in Cloudflare Alchemy state. Released S2Code servers pin
  `T3CODE_CLOUD_MINT_PUBLIC_KEY` and refuse any relay link whose mint key does
  not match. **Do not destroy `T3CodeRelay/prod` state**: rotating
  `CloudMintKeyPair` breaks every already-shipped pinned client and existing
  environment link until a new release ships with the replacement
  `T3CODE_CLOUD_MINT_PUBLIC_KEY` and environments relink.
- **Self-hosted Postgres backups and loss impact:** Backups of the Postgres
  database on the self-hosted box are the operator's responsibility. If that
  database is lost, all persisted environment links, environment credentials,
  managed tunnel allocations, and DPoP/activity state are lost: every linked
  host must relink, and previously provisioned Cloudflare tunnels and DNS
  records become orphaned until swept (see `vp run --filter t3code-relay tunnels:census`).
- **First deploy on a new Cloudflare account:** The very first deploy on a fresh
  Cloudflare account can fail with a transient Alchemy
  `State store request failed (DecodeError, HTTP 404)` ~3 seconds after creating
  the state store Worker while its route finishes propagating. Re-running the
  deploy once resolves it.

### Alert on failed or missed backups

The database operator owns the daily systemd timer and the notification
destination. Make the backup service exit nonzero if either the dump or the
upload to private R2 fails. Add `OnFailure=` under `[Unit]` on the **service**
that the timer starts, pointing to the host's installed notification unit.
Send the unit name and failure time only. Keep credentials and logs on the host.

Test delivery with a disposable failing service using the same handler. A stopped
timer or offline host never triggers `OnFailure=`, so also check the age of the
newest successful upload from outside the host. Alert when it misses the daily
window plus the operator's grace period. After recovery, verify a fresh remote
dump restores into an isolated database.

## External Postgres migrations

In external mode (`RELAY_DB_HOST` set), `deploy-relay.yml` runs
`vp run --filter t3code-relay migrate:postgres` before deploying the Worker,
applying `infra/relay/migrations/postgres` and recording applied files in
`relay_migrations` using the same schema and SHA-256 bookkeeping as
`@alchemy.run/planetscale` (so a database can move cleanly between modes). When
`RELAY_DB_ACCESS_CLIENT_ID` and `RELAY_DB_ACCESS_CLIENT_SECRET` are set, the
workflow reaches the private Postgres box over `cloudflared access tcp` using
the same Access service token.

The same script can also be run directly on the database box:

```sh
RELAY_DATABASE_URL="postgresql://<user>:<password>@127.0.0.1:5432/<db>?sslmode=disable" \
  vp run --filter t3code-relay migrate:postgres
```

### Postgres origin TLS

The tunnel encrypts traffic to `cloudflared`. The database operator decides
whether the final hop to Postgres also needs TLS. `RELAY_DB_MIGRATION_SSLMODE`
controls the migration client only. Through the Access tunnel, `require`
checks the certificate against `RELAY_DB_HOST` even though the client connects
to a loopback listener. The Worker uses [Hyperdrive](../../infra/relay/src/db.ts)
with a separate origin configuration. If enabling Postgres TLS, configure trust
for both paths and verify fresh connections from each in `pg_stat_ssl`.

## GitHub variables and secrets

### `production` environment (deploy-only)

Only `.github/workflows/deploy-relay.yml` enters `environment: production`.
Release workflows (`release.yml`, `release-desktop.yml`,
`encrypted-windows-build.yml`) never enter `production` and never see deploy
credentials.

Required core secrets in `production`:

- `CLOUDFLARE_API_TOKEN`
- `CLERK_SECRET_KEY` (relay Worker only; never exposed to clients or releases)

Required core variables in `production`:

- `CLOUDFLARE_ACCOUNT_ID` (32-character hex Cloudflare account ID)
- `RELAY_API_ZONE_NAME` (set at repository scope as well to enable automatic
  path-filtered `push` deploys on `main`; keeping it only in `production` limits
  deploys to `workflow_dispatch`)
- `RELAY_TUNNEL_ZONE_NAME`
- `RELAY_DOMAIN` _(optional override for `relay.<RELAY_API_ZONE_NAME>`)_
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_AUDIENCE` (`t3-code-relay`)
- `APNS_ENABLED` _(optional; defaults to `false`)_
- `RELAY_TUNNEL_CLEANUP_MODE` _(optional; start `off`, verify `dry-run`, then `enabled`)_
- `RELAY_LEGACY_TUNNEL_CLEANUP_MODE` _(optional; default `off`)_

### Unlimited managed tunnel accounts

The default managed tunnel cap is five. `RELAY_UNLIMITED_TUNNEL_USER_IDS` lets
the relay operator exempt specific authenticated Clerk accounts without a
database migration. The allowlist is checked only against the user ID in the
verified relay principal. Blank entries are ignored; an unset or empty value
exempts nobody. A wildcard or any value that is not a Clerk `user_...` ID makes
the whole setting invalid, logs a warning without the configured IDs, and
exempts nobody. An allowlist match takes precedence over the per-user cap in
`relay_managed_tunnel_limits`; removing the match restores that manual cap (or
the normal plan/default cap) for new tunnels.

Find the account's ID in Clerk Dashboard under **Users**, then open the user and
copy **User ID** from the profile. Do not use an email address. Store the
comma-separated value as the optional `RELAY_UNLIMITED_TUNNEL_USER_IDS` secret
on the protected `production` GitHub environment. Run this command and enter
the value through its stdin prompt; do not pass the IDs in `--body` or any other
command argument:

```sh
gh secret set RELAY_UNLIMITED_TUNNEL_USER_IDS \
  --repo shuv1337/s2code --env production
```

The deploy preflight rejects a malformed nonblank value before Alchemy accesses
remote state. Runtime parsing remains fail-closed if a malformed value reaches
the Worker by another route.

After this change is on `main`, redeploy the relay without forcing unrelated
resources:

```sh
gh workflow run deploy-relay.yml \
  --repo shuv1337/s2code --ref main -f force=false
```

No relay database migration is required.

Self-hosted Postgres mode (recommended for this fork; selected whenever `RELAY_DB_HOST` is set):

- Variables: `RELAY_DB_HOST` (tunnel/Access hostname), `RELAY_DB_NAME`,
  `RELAY_DB_USER`, optional `RELAY_DB_PORT` (public origin only; default `5432`),
  optional `RELAY_DB_CONNECTION_LIMIT` (default `20`), optional
  `RELAY_DB_MIGRATION_SSLMODE` (`disable`, `allow`, `prefer`, `require`, `verify-ca`,
  or `verify-full`; `require` verifies server certificates and hostname to match
  `@effect/sql-pg`—set `NODE_EXTRA_CA_CERTS` for private or self-signed CAs; defaults
  to `disable` on the Access tunnel path and `require` on the public path)
- Secrets: `RELAY_DB_PASSWORD`, plus `RELAY_DB_ACCESS_CLIENT_ID` and
  `RELAY_DB_ACCESS_CLIENT_SECRET` (set both for Cloudflare Tunnel + Access
  `AccessOrigin`, or leave both unset for `PublicOrigin`; setting only one fails)

Optional self-hosted Worker OTLP traces:

- Variable: `RELAY_OTLP_TRACES_URL` (fork-owned HTTPS OTLP/HTTP traces endpoint)
- Secret: `RELAY_OTLP_TRACES_TOKEN` _(optional bearer token)_

Optional agent feedback GitHub issue creation (runs in the relay's 5-minute cron; full scrubbed
reports always persist in Postgres `agent_feedback`):

- Variables: `FEEDBACK_GITHUB_REPO` _(optional; defaults to `shuv1337/s2code`, validated at deploy
  preflight and Worker startup to reject upstream/placeholder owners)_,
  `FEEDBACK_GITHUB_AUTO_ISSUES` _(optional; defaults to `false` so only user-requested reports file
  GitHub issues)_
- Secret: `FEEDBACK_GITHUB_TOKEN` _(optional fine-grained GitHub PAT scoped strictly to `Issues:
  Read and write` on `FEEDBACK_GITHUB_REPO`; bound only in the `production` deploy step, never
  exposed to summaries or client builds)_

Optional upstream-compatible PlanetScale mode (leave unset on the self-hosted stack):

- PlanetScale variables: `PLANETSCALE_ORGANIZATION`, optional
  `RELAY_DB_CLUSTER_SIZE` (default `PS_5`), optional `RELAY_DB_REPLICAS` (default `0`),
  optional `RELAY_DB_CONNECTION_LIMIT` (default `40`)
- PlanetScale secrets: `PLANETSCALE_API_TOKEN_ID`, `PLANETSCALE_API_TOKEN`

### Repository variables (public release build config)

`release.yml` (preflight, `build_bundle`, and every `release-desktop.yml`
caller) and `encrypted-windows-build.yml` read these public non-secret
repository variables. The five required variables are validated all-or-nothing:
leaving all unset produces a cloudless build, while a partial set fails
preflight.

- `T3CODE_RELAY_URL` (from the `deploy-relay.yml` step summary)
- `T3CODE_CLOUD_MINT_PUBLIC_KEY` (single-line `\n`-escaped Ed25519 SPKI PEM from
  the `deploy-relay.yml` step summary)
- `T3CODE_CLERK_PUBLISHABLE_KEY`
- `T3CODE_CLERK_JWT_TEMPLATE` (`t3-relay`)
- `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`
- `T3CODE_HOSTED_APP_URL` _(optional; omit when no hosted web app is deployed)_

Relay deployments inherit `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` from the matching
repository or `production` environment Actions variable so token verification
uses the same public OAuth client ID as release builds.

## Optional hosted web app

1. Choose a fork-owned HTTPS origin and configure its DNS and certificate.
   With a production Clerk key, use the Clerk application's domain or a
   subdomain on port 443. For example, `clerk.example.com` allows
   `https://app.example.com`. Private browser origins outside that domain
   retain direct pairing but cannot sign in to production Clerk.
2. Set `VITE_HOSTED_APP_URL` to that origin in the static build and supply the
   [web build inputs](#client-configuration-names) from the same Connect
   deployment. Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset. Run
   `vp run --filter @t3tools/web build` and serve `apps/web/dist` with an
   `index.html` fallback for client routes including `/pair` and `/connect`.
3. In a local terminal with a signed-out test profile, run
   `S2CODE_HOSTED_APP_URL=https://app.example.com s2code connect login`
   using your origin. Confirm the browser returns to the loopback callback.
   Check that a hosted pairing link keeps `host` in the query and the token
   in the fragment. Then set the repository variable `T3CODE_HOSTED_APP_URL`
   for future builds. SSH and `--headless` still need device authorization.

## Moving to a production Clerk instance

Coordinate the change with linked machine owners. Clerk identities are
instance-specific, so plan to sign in again and relink each machine.

1. Verify the production domain using Clerk's DNS records. Configure GitHub
   sign-in with a fork-owned GitHub OAuth app and the callback Clerk supplies.
   Separately, recreate the [public CLI OAuth app](./02_connect-setup.md#cli-oauth-application)
   with device authorization enabled and the [relay JWT template](./02_connect-setup.md#jwt-template).
2. Enable Clerk's Native API and allow the fork's redirects for the channels
   you ship. Nightly desktop uses `shuv2code-nightly://app/` for SSO and
   `shuv2code-nightly://app` as its allowed origin. Preserve existing entries.
3. Update `CLERK_PUBLISHABLE_KEY` and the `CLERK_SECRET_KEY` secret in
   `production`. Update the publishable key and JWT template in the repository's
   `T3CODE_CLERK_*` variables and any separate web builds. Set the CLI OAuth
   client ID for CLI, desktop and hosted web builds (mobile builds do not
   use it). For mobile releases with auth
   enabled, update `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY` and
   `EXPO_PUBLIC_CLERK_JWT_TEMPLATE`, and set `MOBILE_AUTH_DOMAIN` to the exact
   production Clerk hostname encoded in the publishable key.
   Keep the relay mint key unchanged. Coordinate the relay deployment
   and client rebuilds, then verify sign-in and a linked environment from
   another device.

## Inherited marketing references

The marketing source retains T3 Code's `/legal`, `/privacy-policy`,
`/terms-of-service`, and `/security-policy` pages as explicitly labeled upstream
references. Their company names, service descriptions, dates, and policy claims
describe T3 Tools and T3 Code; they are not S2Code policies. Do not turn them into
fork policies by replacing product names or configuration examples. Fork telemetry
controls are documented separately in the [product usage guide](../user/telemetry.md).

The `/95` page is an inherited upstream promotional demo. Its artwork, terminal
command, and developer-count claims describe T3 Code. It is labeled
as an upstream reference and its T3 Code download/source links stay upstream.
The main fork page likewise attributes inherited user counts and testimonials to
T3 Code; screenshot descriptions may name the upstream product shown. These
references do not establish fork service ownership or a published S2Code website.

## Client configuration names

Leave hosted settings unset for cloudless local builds. Use `S2CODE_*` for
CLI overrides, including `S2CODE_CLOUD_MINT_PUBLIC_KEY`, `S2CODE_RELAY_URL`,
`S2CODE_HOSTED_APP_URL` and `S2CODE_CLERK_*`. At startup the CLI discards
direct `T3CODE_*` overrides for those settings and maps the fork's values
to the internal names below. Vite and Expo use their own build inputs.

- Server runtime and bundled defaults: `T3CODE_RELAY_URL`,
  `T3CODE_CLOUD_MINT_PUBLIC_KEY`, `T3CODE_CLERK_PUBLISHABLE_KEY`,
  `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, and optional `T3CODE_HOSTED_APP_URL`.
  `T3CODE_CLOUD_MINT_PUBLIC_KEY` is the relay's Ed25519 credential-minting
  public key (PEM, single-line `\n`-escaped in `.env` and CI variables). An
  environment refuses a relay link for any other relay URL or mint key.
- Desktop build auth: `T3CODE_CLERK_PUBLISHABLE_KEY`,
  `T3CODE_CLERK_JWT_TEMPLATE`. Signed macOS builds only enable Associated Domains
  passkeys when `T3CODE_MACOS_PROVISIONING_PROFILE` or
  `T3CODE_CLERK_PASSKEY_RP_DOMAINS` is set.
- Web build: `VITE_T3CODE_RELAY_URL`, `VITE_CLERK_PUBLISHABLE_KEY`,
  `VITE_CLERK_JWT_TEMPLATE`, and `VITE_CLERK_CLI_OAUTH_CLIENT_ID` for hosted
  `/connect`. Set `VITE_HOSTED_APP_URL` for hosted builds. Leave
  `VITE_HOSTED_APP_CHANNEL` unset unless the host supports channel switching.
- Mobile build: `MOBILE_AUTH_ENABLED=1`, `MOBILE_RELAY_URL`,
  `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY` (or `T3CODE_CLERK_PUBLISHABLE_KEY`),
  `EXPO_PUBLIC_CLERK_JWT_TEMPLATE` (or `T3CODE_CLERK_JWT_TEMPLATE`). Add the
  app's custom-scheme callback (for example
  `dev.shuv.shuv2code.nightly://callback`) to the Clerk mobile SSO redirect
  allowlist. Mobile delivery/feature flags remain governed by the mobile release
  runbook.

No credentials belong in public configuration except service-scoped public
client keys/tokens intended for distribution.

## Local Connect and `cloudflared`

A `cloudflared` binary on `PATH` or an explicit `S2CODE_CLOUDFLARED_PATH` is the
user's choice and is never replaced by managed connector downloads.

For local source builds against a fork-owned relay, copy `.env.example` to `.env`
and set `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE=t3-relay`,
`T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, `T3CODE_RELAY_URL`, and
`T3CODE_CLOUD_MINT_PUBLIC_KEY`. When `T3CODE_HOSTED_APP_URL` is unset, `s2code connect`
uses Clerk's OAuth device-authorization grant (enable it on the Clerk public OAuth
application with redirect `http://127.0.0.1:34338/callback` and `openid`, `profile`,
`email`, `offline_access` scopes).

## Private-fork CI

Normal PRs and `main` pushes run **one validation job**, named `CI` on Ubuntu:
one pinned dependency install, formatting, lint, a small fork identity/release
invariant suite, and the usage-limit pool failover integration test. The Protect
`main` required status remains `CI`.

For the full checks, select **Actions → CI Full → Run workflow** or run
`gh workflow run ci-full.yml --ref <branch>`. Public-contribution size/vouch jobs
are skipped in this private fork. Mobile fingerprinting requires the
`ci:mobile-fingerprint` PR label. Web previews are disabled (notice-only). Relay
deploys run from `.github/workflows/deploy-relay.yml` in the `production`
environment when fork relay variables are configured (and skip cleanly when unset).
Mobile production delivery is manual-only (`workflow_dispatch`).

This fork's source of truth is GitHub (`shuv1337/s2code`), with no forge mirror.

## Fork release invariants

- Nightly and preview releases derive `patch + 1` from the checked-in workspace base
  version (`0.1.14` → `0.1.15-nightly.<YYYYMMDD>.<runNumber>`), tracking upstream's
  nightly version line while keeping the fork's UTC date and run number. `apps/server/package.json`
  must stay `"private": true` and all four release manifests must share one base version.
- A failed Windows x64 build does not block the release; macOS and Linux still do.
  Publication omits the Windows installer and CLI archive, publishes the `shuv2code`
  npm launcher without a Windows checksum, notes the omission, excludes the release
  from the rolling index, and fails the final `windows_missing` job. Before upload,
  Windows builds verify `resources/wsl-runtime.tar.gz` is present in the installer
  payload.
- CLI archives cover four targets (`darwin-arm64`, `linux-arm64`, `linux-x64`,
  `win32-x64`). Each target publishes one checksummed archive named
  `s2code-<version>-<platform>-<arch>` (`.zip` on Windows, `.tar.gz` elsewhere).
  The archive root directory retains `shuv2code-<version>-<platform>-<arch>` and
  the internal executable stays `t3`.
- When npm is enabled, the only published npm package is `shuv2code`
  (`scripts/build-npm-launcher.ts`). On first run `bin/shuv2code.mjs` downloads,
  SHA-256 verifies, and caches the release archive under `<cache>/s2code/runtime/<version>`.
  Use **Re-run failed jobs** (never **Re-run all jobs**) on a release run so signed
  desktop artifacts are not rebuilt with different bytes.
- `encrypted-windows-build.yml` is a manual, non-publishing validation build on
  `main` that encrypts the signed Windows installer, CLI zip, provenance, `SHA256SUMS`,
  and verification scripts (including the CLI smoke test's `install.ps1` helper)
  with a caller-supplied `age1...` public recipient into
  `s2code-windows-encrypted-<run-id>` (7-day retention).
  Before running `verify-windows.ps1`, install [7-Zip](https://www.7-zip.org/) on
  the Windows test machine. The account running verification needs access to
  `7z.exe` on `PATH` or at `%ProgramFiles%\7-Zip\7z.exe` to inspect the installer
  before installation. The optional `-RunRuntimeChecks` also requires Node.js
  24.2.0 or later on `PATH`.

## Fork Android notifications and package IDs

The product rename retains the registered `dev.shuv.shuv2code*` Android application
identifiers (`dev.shuv.shuv2code.dev`, `dev.shuv.shuv2code.nightly`,
`dev.shuv.shuv2code`) and their signing certificates. Register those identifiers in a
fork-owned Firebase project, pass `ANDROID_GOOGLE_SERVICES_FILE` and
`FIREBASE_PROJECT_ID` when building, and enable Android push explicitly with
`MOBILE_PUSH_ENABLED=1`.

## Fork-only server features

### Spent-quota account sync across linked environments

- Spent-quota account states sync in one exchange over the linking side's session,
  carrying both directions so the linked side never calls back. The tool is visible
  only to full-access peer-link sessions, and a peer is called only when its
  descriptor advertises `providerAccountSync`.
- States are last-writer-wins with canonical UTC ISO timestamps; local edits stamp
  just after the replaced state so a user re-enable beats any previously observed
  spent state regardless of clock skew. States more than 5 minutes ahead of the
  receiver's clock are refused, and local changes clamp to the same bound.
- States travel one link and no further: each side accepts only records originated
  by the peer and exports only its own (bounded to 1,000 per origin, 5,000 total).
  Account keys are unsalted hashes of driver, email, and workspace.

### Voice session logs

GPT Live calls and dictation append one JSON object per line under
`<stateDir>/logs/voice/<YYYYMMDD>-<sessionId>.jsonl` (default
`~/.s2code-v2/userdata/logs/voice/`). Transcripts are enabled by default
(`voiceLogTranscripts` in server settings); audio, SDP, API keys, and `sk-…` /
`Bearer …` strings are excluded or redacted. Files cap at 5 MB (ending with a
`truncated` line) and prune older logs on session start.

### Cross-project `delegate_task`

Passing a local `target.projectId` to `delegate_task` launches an ordinary child
thread in that project with `delegatedFrom` pointing back to the parent, reusing the
remote-delegation lifecycle locally (`delegated_task.remote.request` / `remoteChild`
with this environment's ID) without requiring linked environments. Shared isolation
uses the target project root; worktree isolation prepares a checkout from the target
repository's `HEAD`. MCP servers agents get are documented in
[MCP servers and skills](../user/tools.md).
