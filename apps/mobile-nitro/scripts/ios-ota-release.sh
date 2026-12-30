#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd -P "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd -P "${APP_DIR}/../.." && pwd)"

MANIFEST="${APP_DIR}/ios/ota-manifest.json"
DISPLAY_NAME="S2Code Nitro"
PROFILES=""
DEVICES=""
PREVIOUS_BUILD=""
ARCHIVE=""
GIT_SHA=""
DRY_RUN=0
NO_BUILD_LOCK=0
R2_ENV=""
EXECUTOR_BIN=""
TMP_DIR=""

usage() {
  cat <<'EOF'
Usage: apps/mobile-nitro/scripts/ios-ota-release.sh --profiles <path> --devices <path> [options]

Private iOS OTA release helper for S2Code Nitro (dev.shuv.s2code.nitro).

Options:
  --profiles <path>         JSON mapping bundle IDs to manual provisioning profiles (required)
  --devices <path>          Private 0600 JSON list of ad-hoc device UDIDs (required)
  --previous-build <n>      Previous build number for monotonic bump check
  --archive <xcarchive>     Reuse an existing .xcarchive and skip building from source
  --git-sha <sha>           Git SHA to record (defaults to git rev-parse HEAD)
  --dry-run                 Validate and dry-run publish without uploading
  --no-build-lock           Skip requiring ~/.local/bin/shuvbot-build-lock when archiving
  --manifest <path>         OTA manifest path (default: apps/mobile-nitro/ios/ota-manifest.json)
  --display-name <name>     OTA display name (default: "S2Code Nitro")
  --r2-env <path>           Path to R2 credentials env file
  --executor-bin <bin>      Override executor binary passed to ios-ota-release publish
  -h, --help                Show this help
EOF
}

cleanup() {
  if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
    local canonical_tmp
    canonical_tmp="$(cd -P "${TMP_DIR}" && pwd)"
    case "${canonical_tmp}" in
      /tmp/s2code-nitro-ota.* | /private/tmp/s2code-nitro-ota.* | /var/folders/*/s2code-nitro-ota.* | /private/var/folders/*/s2code-nitro-ota.*)
        rm -rf "${canonical_tmp:?}"
        ;;
      *)
        printf 'Refusing to remove unexpected temp path: %s\n' "${canonical_tmp}" >&2
        ;;
    esac
  fi
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profiles)
      PROFILES="${2:?--profiles requires a path}"
      shift 2
      ;;
    --devices)
      DEVICES="${2:?--devices requires a path}"
      shift 2
      ;;
    --previous-build)
      PREVIOUS_BUILD="${2:?--previous-build requires a build number}"
      shift 2
      ;;
    --archive)
      ARCHIVE="${2:?--archive requires a path}"
      shift 2
      ;;
    --git-sha)
      GIT_SHA="${2:?--git-sha requires a value}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-build-lock)
      NO_BUILD_LOCK=1
      shift
      ;;
    --manifest)
      MANIFEST="${2:?--manifest requires a path}"
      shift 2
      ;;
    --display-name)
      DISPLAY_NAME="${2:?--display-name requires a value}"
      shift 2
      ;;
    --r2-env)
      R2_ENV="${2:?--r2-env requires a path}"
      shift 2
      ;;
    --executor-bin)
      EXECUTOR_BIN="${2:?--executor-bin requires a value}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "${PROFILES}" || -z "${DEVICES}" ]]; then
  printf 'Error: --profiles and --devices are required.\n' >&2
  usage >&2
  exit 2
fi

[[ -f "${MANIFEST}" ]] || { printf 'Error: manifest not found: %s\n' "${MANIFEST}" >&2; exit 1; }
[[ -f "${PROFILES}" ]] || { printf 'Error: profiles file not found: %s\n' "${PROFILES}" >&2; exit 1; }
[[ -f "${DEVICES}" ]] || { printf 'Error: devices file not found: %s\n' "${DEVICES}" >&2; exit 1; }

command -v ios-ota-release >/dev/null 2>&1 || {
  printf 'Error: ios-ota-release CLI not found in PATH.\n' >&2
  exit 1
}

node -e '
  const fs = require("node:fs");
  const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (manifest.slug !== "s2code-nitro" || manifest.bundleId !== "dev.shuv.s2code.nitro") {
    throw new Error(
      `Refusing non-Nitro manifest (expected slug=s2code-nitro, bundleId=dev.shuv.s2code.nitro; got slug=${manifest.slug}, bundleId=${manifest.bundleId})`,
    );
  }
' "${MANIFEST}"

ios-ota-release validate "${MANIFEST}"

if [[ -z "${GIT_SHA}" ]]; then
  GIT_SHA="$(git -C "${REPO_ROOT}" rev-parse HEAD)"
fi

if [[ -z "${ARCHIVE}" ]]; then
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/s2code-nitro-ota.XXXXXX")"
  ARCHIVE="${TMP_DIR}/S2CodeNitro.xcarchive"
  SIGNING_XCCONFIG="${TMP_DIR}/manual-signing.xcconfig"

  PINNED_PNPM_BIN="${HOME}/.local/share/vite-plus/package_manager/pnpm/12.14.0/pnpm/bin"
  if [[ -d "${PINNED_PNPM_BIN}" ]]; then
    export PATH="${PINNED_PNPM_BIN}:${PATH}"
  fi

  node -e '
    const fs = require("node:fs");
    const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const map = raw.profiles && typeof raw.profiles === "object" ? raw.profiles : raw;
    const targets = [
      ["ReactNitro", "dev.shuv.s2code.nitro"],
      ["ReactNitroWidgets", "dev.shuv.s2code.nitro.widget"],
      ["ReactNitroShare", "dev.shuv.s2code.nitro.share"],
    ];
    const lines = [
      "CODE_SIGN_STYLE = Manual",
      "CODE_SIGN_IDENTITY = Apple Distribution",
      "CODE_SIGN_IDENTITY[sdk=iphoneos*] = Apple Distribution",
      "DEVELOPMENT_TEAM = 7H54B326YZ",
      "PROVISIONING_PROFILE_SPECIFIER = $(PROVISIONING_PROFILE_SPECIFIER_$(TARGET_NAME))",
    ];
    for (const [target, bundleId] of targets) {
      const entry = map[bundleId];
      const spec = typeof entry === "string"
        ? entry
        : entry && (entry.specifier || entry.name || entry.uuid);
      if (!spec || typeof spec !== "string") {
        throw new Error(`Missing manual provisioning profile mapping for ${bundleId}`);
      }
      lines.push(`PROVISIONING_PROFILE_SPECIFIER_${target} = ${spec}`);
    }
    fs.writeFileSync(process.argv[2], `${lines.join("\n")}\n`, "utf8");
  ' "${PROFILES}" "${SIGNING_XCCONFIG}"

  BUILD_LOCK="${HOME}/.local/bin/shuvbot-build-lock"
  if [[ "${NO_BUILD_LOCK}" -eq 0 ]]; then
    if [[ ! -x "${BUILD_LOCK}" ]]; then
      printf 'Error: required build lock not found or not executable: %s (pass --no-build-lock to override)\n' "${BUILD_LOCK}" >&2
      exit 1
    fi
    "${BUILD_LOCK}" -- bash -c '
      set -euo pipefail
      export PATH="$1"
      cd "$2"
      pnpm run prepare:native
      pnpm run bundle:check
      PATH="/usr/bin:/bin:/usr/sbin:/sbin" xcodebuild archive \
        -project ios/ReactNitro.xcodeproj \
        -scheme ReactNitro \
        -configuration Release \
        -destination "generic/platform=iOS" \
        -archivePath "$3" \
        -xcconfig "$4" \
        CODE_SIGN_STYLE=Manual
    ' _ "${PATH}" "${APP_DIR}" "${ARCHIVE}" "${SIGNING_XCCONFIG}"
  else
    (
      cd "${APP_DIR}"
      pnpm run prepare:native
      pnpm run bundle:check
      # Guard against Homebrew rsync breaking xcodebuild (#307).
      PATH="/usr/bin:/bin:/usr/sbin:/sbin" xcodebuild archive \
        -project ios/ReactNitro.xcodeproj \
        -scheme ReactNitro \
        -configuration Release \
        -destination "generic/platform=iOS" \
        -archivePath "${ARCHIVE}" \
        -xcconfig "${SIGNING_XCCONFIG}" \
        CODE_SIGN_STYLE=Manual
    )
  fi
else
  [[ -d "${ARCHIVE}" ]] || { printf 'Error: archive not found: %s\n' "${ARCHIVE}" >&2; exit 1; }
fi

PUBLISH_ARGS=(
  publish
  --manifest "${MANIFEST}"
  --archive "${ARCHIVE}"
  --profiles "${PROFILES}"
  --devices "${DEVICES}"
  --git-sha "${GIT_SHA}"
  --display-name "${DISPLAY_NAME}"
  --filename "S2CodeNitro.ipa"
)

if [[ -n "${PREVIOUS_BUILD}" ]]; then
  PUBLISH_ARGS+=(--previous-build "${PREVIOUS_BUILD}")
fi
if [[ "${DRY_RUN}" -eq 1 ]]; then
  PUBLISH_ARGS+=(--dry-run)
fi
if [[ -n "${R2_ENV}" ]]; then
  PUBLISH_ARGS+=(--r2-env "${R2_ENV}")
fi
if [[ -n "${EXECUTOR_BIN}" ]]; then
  PUBLISH_ARGS+=(--executor-bin "${EXECUTOR_BIN}")
fi

ios-ota-release "${PUBLISH_ARGS[@]}"
