# S2Code Nitro private iOS OTA runbook

S2Code Nitro (`dev.shuv.s2code.nitro`, `.widget`, `.share`) ships ad-hoc private builds through `https://ota.shuv.app` from `shuvbot` (`$0` NoMac — no paid macOS CI runners).

## Scope and hard exclusions

- **Nitro only:** `apps/mobile-nitro/ios/ota-manifest.json` governs `dev.shuv.s2code.nitro`, `dev.shuv.s2code.nitro.widget`, and `dev.shuv.s2code.nitro.share` (team `7H54B326YZ`, channel `adhoc`, `aps-environment = production`).
- **S2Code Nightly excluded:** `dev.shuv.shuv2code.nightly` (`apps/mobile/`) stays on TestFlight only. Never point `ios-ota-release` or `apps/mobile-nitro/scripts/ios-ota-release.sh` at Nightly.
- **No automatic provisioning updates:** Never pass `-allowProvisioningUpdates` to `xcodebuild` and never strip entitlements to force a build to sign.

## Prerequisites on `shuvbot`

1. Keep the ad-hoc device allowlist outside the repo with `0600` permissions (never commit UDIDs, profiles, or R2 env files):
   ```bash
   chmod 600 ~/.config/ios-ota/devices.json
   ```
2. Ensure `ios-ota-release` is on `PATH` and manual ad-hoc provisioning profiles are installed and mapped in a local profiles JSON file (outside the repo).
3. Keep `~/.local/bin/shuvbot-build-lock` executable so concurrent Xcode builds on `shuvbot` serialize cleanly.

## 1. Sync App Store Connect devices and profiles

Dry-run first, then apply once the planned changes look right:

```bash
ios-ota-release asc-ensure \
  --manifest apps/mobile-nitro/ios/ota-manifest.json \
  --devices ~/.config/ios-ota/devices.json

ios-ota-release asc-ensure \
  --manifest apps/mobile-nitro/ios/ota-manifest.json \
  --devices ~/.config/ios-ota/devices.json \
  --apply
```

## 2. Build, verify, and publish OTA

Run a dry-run first, then publish live:

```bash
apps/mobile-nitro/scripts/ios-ota-release.sh \
  --profiles ~/.config/ios-ota/s2code-nitro-profiles.json \
  --devices ~/.config/ios-ota/devices.json \
  --dry-run

apps/mobile-nitro/scripts/ios-ota-release.sh \
  --profiles ~/.config/ios-ota/s2code-nitro-profiles.json \
  --devices ~/.config/ios-ota/devices.json
```

Useful flags:

- `--archive <path.xcarchive>` skips building from source and republishes an existing archive.
- `--previous-build <n>` enforces monotonic build-number checks.
- `--r2-env <path>` and `--executor-bin <bin>` override publish environment or executor paths.

## Build guards

- `apps/mobile-nitro/scripts/ios-ota-release.sh` verifies the manifest targets `s2code-nitro` / `dev.shuv.s2code.nitro` and validates `ota-manifest.json` before building.
- When archiving from source, it requires `~/.local/bin/shuvbot-build-lock` by default (pass `--no-build-lock` to opt out) and forces `PATH="/usr/bin:/bin:/usr/sbin:/sbin"` for `xcodebuild` to avoid Homebrew `rsync` breakage (#307).
- Signing uses `CODE_SIGN_STYLE=Manual`, `CODE_SIGN_IDENTITY = Apple Distribution`, and explicit per-target profile mappings from `--profiles`.
