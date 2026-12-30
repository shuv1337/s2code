#!/bin/sh
# Installs the S2Code CLI from a GitHub Release archive. Needs only sh, tar,
# sha256sum or shasum, and curl or wget; no Node, npm, or compiler.
#
#   curl -fsSL https://raw.githubusercontent.com/shuv1337/s2code/main/scripts/install.sh | sh
#
# Environment:
#   S2CODE_CHANNEL           release train to follow: stable, nightly, or preview
#                            (default: nightly, the only train the fork publishes)
#   S2CODE_VERSION           exact version to install (overrides S2CODE_CHANNEL)
#   S2CODE_HOME              Server home directory (default: ~/.s2code-v2-<channel>,
#                            or ~/.s2code-v2 for stable)
#   S2CODE_INSTALL_BIN_DIR   where the `s2code` symlink goes (default: ~/.local/bin)
#   S2CODE_RELEASE_BASE_URL  mirror for releases/download (default: GitHub)
#
# The archive is unpacked into $S2CODE_HOME/runtime/versions/<version>, the
# same layout `s2code service install` uses, so the service reuses this download
# instead of fetching the release again.
set -eu

# New public names take precedence over deprecated unattended-install inputs.
product_setting() {
  canonical="$(printf '%s' "$1" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  if [ -n "$canonical" ]; then printf '%s' "$canonical"
  else printf '%s' "$2" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//'; fi
}
is_product_identity_prefix() {
  case s2code in "$1"*) return 0 ;; esac
  case shuv2code in "$1"*) return 0 ;; esac
  return 1
}
S2CODE_HOME="$(product_setting "${S2CODE_HOME:-}" "${SHUV2CODE_HOME:-}")"
S2CODE_CHANNEL="$(product_setting "${S2CODE_CHANNEL:-}" "${SHUV2CODE_CHANNEL:-}")"
S2CODE_VERSION="$(product_setting "${S2CODE_VERSION:-}" "${SHUV2CODE_VERSION:-}")"
S2CODE_INSTALL_BIN_DIR="$(product_setting "${S2CODE_INSTALL_BIN_DIR:-}" "${SHUV2CODE_INSTALL_BIN_DIR:-}")"
S2CODE_RELEASE_BASE_URL="$(product_setting "${S2CODE_RELEASE_BASE_URL:-}" "${SHUV2CODE_RELEASE_BASE_URL:-}")"
S2CODE_IMPORT_UPSTREAM="$(product_setting "${S2CODE_IMPORT_UPSTREAM:-}" "${SHUV2CODE_IMPORT_UPSTREAM:-}")"
# Existing update clients still use the repository's current published location.
repo="shuv1337/s2code"
base_url="${S2CODE_RELEASE_BASE_URL:-https://github.com/${repo}/releases/download}"
t3_home="${S2CODE_HOME:-$HOME/.s2code-v2}"
# A quoted value or a service file leaves `~` for us to expand, as the server does.
case "$t3_home" in "~" | "~/"*) t3_home="$HOME${t3_home#"~"}" ;; esac
case "$t3_home" in
  /*) ;;
  *)
    # Preserve cwd's trailing newlines; trim only pwd's newline and the sentinel.
    t3_cwd="$(pwd -P && printf .)"
    t3_home="${t3_cwd%??}/$t3_home"
    ;;
esac
bin_dir="${S2CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
# Trailing slashes would put `//` in the paths the t3 command guard compares.
while [ "${t3_home%/}" != "$t3_home" ] && [ "$t3_home" != / ]; do t3_home="${t3_home%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="${bin_dir%/}"; done
# Absolute, so the PATH hint never adds a folder that changes with the working directory.
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac

fail() {
  printf '\ns2code install: %s\n' "$1" >&2
  exit 1
}

[ -z "${S2CODE_IMPORT_UPSTREAM:-}" ] || fail "Upstream import is not supported; choose a separate S2CODE_HOME."
if [ -n "${T3CODE_HOME:-}" ] && [ -z "${S2CODE_HOME:-}" ]; then
  printf '%s\n' "s2code: ignoring T3CODE_HOME; use S2CODE_HOME to configure the fork's home." >&2
fi
# Command substitution would drop a component's trailing newline, so walk up with expansions.
canonical_dir() (
  path=$1 suffix=
  while case "$path" in ?*/) true ;; *) false ;; esac; do path="${path%/}"; done
  while [ ! -d "$path" ]; do
    case "${path##*/}" in ..) fail "Refusing an unresolved parent component in $1." ;; esac
    case "$path" in
      */*) suffix="/${path##*/}$suffix"; path="${path%/*}"; [ -n "$path" ] || path=/ ;;
      *) suffix="/$path$suffix"; path=. ;;
    esac
  done
  resolved="$(cd -P -- "$path" && pwd -P && printf .)"
  resolved="${resolved%??}"
  [ "$resolved" != / ] || [ -z "$suffix" ] || resolved=
  printf '%s%s\n' "$resolved" "$suffix"
)

if [ -n "${VITEST:-}" ]; then
  test_tmp="$(canonical_dir "${TMPDIR:-/tmp}")"
  case "$(canonical_dir "${HOME:-/}")" in
    "$test_tmp"/*) ;;
    *) fail "Tests must set HOME to an explicit temporary directory under TMPDIR." ;;
  esac
fi

# ANSI stays on stderr, so `curl ... | sh` still gets progress.
interactive=false
if [ -t 2 ] && [ "${TERM:-}" != dumb ]; then interactive=true; fi
reset= bold= muted= accent= green=
if "$interactive" && [ -z "${NO_COLOR:-}" ]; then
  reset="$(printf '\033[0m')"; bold="$(printf '\033[1m')"
  muted="$(printf '\033[2m')"; accent="$(printf '\033[94m')"; green="$(printf '\033[32m')"
fi
step() {
  if "$interactive"; then printf '\r\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else printf '  %s\n' "$1" >&2; fi
}
if "$interactive"; then
  printf '\n%s' "$bold" >&2
  printf '  %s\n' '██████████ ████████ ' >&2
  printf '  %s\n' '    ███       ▄██▀       s2code' >&2
  printf '  %s%s     %sCLI installer%s\n' '    ███       ████▄ ' "$reset" "$muted" "$reset$bold" >&2
  printf '  %s\n' '    ███    ▄     ███' >&2
  printf '  %s\n' '    ███    ███████▀ ' >&2
  printf '%s\n' "$reset" >&2
fi
step "Finding your release..."

# Sleeps 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error. Not curl
# --retry: older curl waits out any Retry-After, however long.
backoff() {
  case "$1" in 408 | 429) ;; 4??) return 1 ;; esac
  [ "$2" -lt 4 ] && sleep "$((1 << ($2 - 1)))"
}

# Exit 44 on a 404 so callers can tell "no such asset" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    attempt=1
    while :; do
      code=0; status="$(curl -sSL -H "Accept: ${3:-*/*}" -w '%{http_code}' "$1" -o "$2")" || code=$?
      case "$code:$status" in 0:2??) break ;; esac
      backoff "$status" "$attempt" || break
      attempt=$((attempt + 1))
    done
    [ "$code" -eq 0 ] || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\n' "$1" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q --server-response --header="Accept: ${3:-*/*}" "$1" -O "$2" 2>"$2.headers" && rm -f "$2.headers" && return 0
    if grep -q ' 404 ' "$2.headers" 2>/dev/null; then rm -f "$2.headers"; return 44; fi
    cat "$2.headers" >&2; rm -f "$2.headers"; return 1
  else
    fail "curl or wget is required"
  fi
}

mb() {
  tenths=$((($1 * 10 + 524288) / 1048576))
  printf '%s.%s' "$((tenths / 10))" "$((tenths % 10))"
}
download_start() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -w '%{http_code}' -D "$2.headers" "$1" -o "$2" >"$2.status" 2>"$2.errors" &
  else
    wget -q --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
}
# Reaps the finished download, then restarts it if curl hit a transient error.
download_retry() {
  result=0; wait "$download_pid" || result=$?
  download_pid=
  [ "$result" -ne 0 ] && [ -f "$2.status" ] && backoff "$(cat "$2.status")" "$attempt" || return 1
  attempt=$((attempt + 1))
  download_start "$1" "$2"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  attempt=1
  download_start "$1" "$2"
  previous=-1
  cr="$(printf '\r')"
  while kill -0 "$download_pid" 2>/dev/null || download_retry "$1" "$2"; do
    bytes=0; total=0
    if [ -f "$2" ]; then bytes="$(wc -c < "$2")"; fi
    if [ -f "$2.headers" ]; then
      while read -r key value; do
        case "$key" in
          HTTP/*) total=0 ;;
          [Cc]ontent-[Ll]ength:) total="${value%"$cr"}" ;;
        esac
      done < "$2.headers"
    fi
    case "$total" in ''|*[!0-9]*) total=0 ;; esac
    if [ "$bytes" -ne "$previous" ]; then
      if [ "$total" -gt 0 ]; then
        percent=$((bytes * 100 / total)); [ "$percent" -le 100 ] || percent=100
        filled=$((percent * 32 / 100)); bar=; rest=; n=0
        while [ "$n" -lt 32 ]; do
          if [ "$n" -lt "$filled" ]; then bar="${bar}■"; else rest="${rest}·"; fi
          n=$((n + 1))
        done
        printf '\r\033[2K  %s%s%s%s%s %3d%%  %s%s / %s MB%s' "$accent" "$bar" "$reset$muted" "$rest" "$reset" "$percent" "$muted" "$(mb "$bytes")" "$(mb "$total")" "$reset" >&2
      else
        printf '\r\033[2K  %sDownloading%s  %s MB' "$muted" "$reset" "$(mb "$bytes")" >&2
      fi
      previous="$bytes"
    fi
    sleep 0.1
  done
  if [ "$result" -ne 0 ]; then
    printf '\n' >&2
    if [ -f "$2.errors" ]; then cat "$2.errors" >&2; else cat "$2.headers" >&2; fi
    return "$result"
  fi
  size="$(mb "$(wc -c < "$2")")"
  printf '\r\033[2K  %s■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■%s 100%%  %s%s / %s MB%s\n' "$accent" "$reset" "$muted" "$size" "$size" "$reset" >&2
  rm -f "$2.headers" "$2.errors" "$2.status"
}

case "$(uname -s)" in
  Darwin) platform="darwin" ;;
  Linux) platform="linux" ;;
  *) fail "unsupported operating system $(uname -s); use the desktop app or npm" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
if [ "${platform}-${arch}" = darwin-x64 ]; then
  fail "S2Code is no longer built for Intel Macs (macOS x64), so there is nothing to install. To run a server from source, see https://github.com/${repo}/blob/main/docs/user/install.md#intel-macs"
fi
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum < "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 < "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

channel="${S2CODE_CHANNEL:-nightly}"
version="${S2CODE_VERSION:-}"
if [ -z "$version" ]; then
  case "$channel" in
    stable) tag_pattern='v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)' ;;
    nightly | preview) tag_pattern="v\([0-9][^\"]*-${channel}\.[0-9]*\.[0-9]*\)" ;;
    *) fail "S2CODE_CHANNEL must be stable, nightly, or preview" ;;
  esac
  # GitHub can return an entire release page on one line. Match fields in API order.
  first_release_version() {
    LC_ALL=C tr '{},' '\n\n\n' < "$tmp_index" |
      LC_ALL=C sed -n "s/^[[:space:]]*\"tag_name\"[[:space:]]*:[[:space:]]*\"${tag_pattern}\"[[:space:]]*$/\1/p" |
      head -n 1
  }
  tmp_index="$(mktemp)"
  if [ "$channel" = stable ]; then
    # release.yml marks only plain stable releases latest. This is a github.com
    # page, so it is not cut off by a page of newer nightlies or the API quota.
    fetch "https://github.com/${repo}/releases/latest" "$tmp_index" application/json
    version="$(first_release_version)"
  else
    page=1
    while [ -z "$version" ] && [ "$page" -le 10 ]; do
      fetch "https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}" "$tmp_index"
      version="$(first_release_version)"
      grep -q '"tag_name"' "$tmp_index" || break
      page=$((page + 1))
    done
  fi
  rm -f "$tmp_index"
  [ -n "$version" ] || fail "could not find a ${channel} release; set S2CODE_VERSION"
fi
case "$version" in
  *-preview.*)
    printf '%s\n' \
      "s2code ${version} is a preview build." \
      "  Preview builds are cut by maintainers from unreleased branches to exercise the release" \
      "  pipeline. They can be broken, receive no fixes, and are never offered as updates." \
      "  Set S2CODE_CHANNEL=nightly (the default) for a supported build." >&2
    if [ "$channel" != "preview" ] && [ -z "${S2CODE_VERSION:-}" ]; then
      fail "refusing a preview build that was not explicitly requested"
    fi
    ;;
esac

stem="s2code-${version}-${platform}-${arch}"
archive="${stem}.tar.gz"
previous_archive="shuv2code-${version}-${platform}-${arch}.tar.gz"
legacy_stem="t3-${version}-${platform}-${arch}"
legacy_archive="${legacy_stem}.tar.gz"
command_name=s2code
prerelease="${version#*-}"
case "$prerelease" in
  nightly.*) command_name=s2code-nightly ;;
  preview.*|pr.*) command_name=s2code-preview ;;
esac
if [ -z "${S2CODE_HOME:-}" ]; then
  case "$prerelease" in
    nightly.*) t3_home="$HOME/.s2code-v2-nightly" ;;
    preview.*|pr.*) t3_home="$HOME/.s2code-v2-preview" ;;
  esac
  legacy_home="$HOME/.shuv2code-v2${command_name#s2code}"
  if [ -d "$legacy_home" ] && [ -n "$(ls -A "$legacy_home" | grep -v '^\.product-identity$')" ]; then
    if [ -d "$t3_home" ] && [ -n "$(ls -A "$t3_home" | grep -v '^\.product-identity$')" ] && [ "$(canonical_dir "$t3_home")" != "$(canonical_dir "$legacy_home")" ]; then
      fail "Both S2Code homes contain state. Choose S2CODE_HOME explicitly; they will not be merged."
    fi
    [ ! -L "$legacy_home/.product-identity" ] && [ -f "$legacy_home/.product-identity" ] || fail "Cannot establish product ownership of the legacy home. Verify it offline and choose S2CODE_HOME explicitly."
    case "$(tr -d '\r\n' < "$legacy_home/.product-identity")" in
      s2code|shuv2code) t3_home="$legacy_home" ;;
      *) fail "Cannot establish product ownership of the legacy home. Verify it offline and choose S2CODE_HOME explicitly." ;;
    esac
  fi
fi
t3_home="$(canonical_dir "$t3_home")"
user_home="$(canonical_dir "$HOME")"
refuse_upstream() { fail "Refusing an upstream .t3 home; choose a separate S2CODE_HOME."; }
upstream="$user_home/.t3"
resolved_upstream="$(canonical_dir "$upstream")"
compare_home_path() {
  if [ "$platform" = darwin ]; then printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; else printf '%s' "$1"; fi
}
checked_home="$(compare_home_path "$t3_home")"
checked_upstream="$(compare_home_path "$resolved_upstream")"
if [ "$checked_upstream" != "$(compare_home_path "$upstream")" ]; then
  case "$checked_home/" in "$checked_upstream/"*) refuse_upstream ;; esac
fi
for child in userdata dev runtime caches; do
  case "$checked_home/" in "$(compare_home_path "$(canonical_dir "$upstream/$child")")/"*) refuse_upstream ;; esac
done
ancestor="$t3_home"
while [ -n "$ancestor" ]; do
  leaf="${ancestor##*/}"
  if [ "$(printf '%s' "$leaf" | tr '[:upper:]' '[:lower:]')" = ".t3" ]; then
    suffix="${t3_home#"$ancestor"}"
    if [ "$platform" = darwin ]; then
      leaf="$(printf '%s' "$leaf" | tr '[:upper:]' '[:lower:]')"
      suffix="$(printf '%s' "$suffix" | tr '[:upper:]' '[:lower:]')"
    fi
    [ "$leaf" = ".t3" ] || refuse_upstream
    case "$suffix" in
      /worktrees/*/*) ;;
      /tmp/*)
        checkout="${ancestor%/*}"
        [ "$checkout" != "$user_home" ] && [ -e "$checkout/.git" ] || refuse_upstream
        ;;
      *) refuse_upstream ;;
    esac
  fi
  ancestor="${ancestor%/*}"
done
default_fork_home=false
case "$t3_home" in "$user_home/.shuv2code-v2") default_fork_home=true ;; esac
[ ! -L "$t3_home/.product-identity" ] || fail "Refusing linked product metadata."
[ ! -e "$t3_home/.product-identity" ] || [ -f "$t3_home/.product-identity" ] || fail "Product metadata must be a regular file."
if [ -f "$t3_home/.product-identity" ]; then
  home_product="$(tr -d '\r\n' < "$t3_home/.product-identity")"
  is_product_identity_prefix "$home_product" || fail "Home belongs to another product."
else home_product=
fi
if [ "$home_product" != s2code ] && [ "$home_product" != shuv2code ] && [ -d "$t3_home" ] && [ -n "$(ls -A "$t3_home" | grep -v '^\.product-identity$')" ] && ! "$default_fork_home"; then
  fail "Cannot establish product ownership. Choose an empty S2CODE_HOME; verify old custom fork homes offline before adding .product-identity containing s2code."
fi
for child in userdata dev runtime; do
  case "$(canonical_dir "$t3_home/$child")/" in "$t3_home/"*) ;; *) fail "Refusing foreign $child path." ;; esac
done
nl='
'
launcher_head="#!/bin/sh${nl}exec '"
launcher_tail="' \"\$@\"${nl}"
# The x keeps a trailing newline in the path through command substitution.
launcher_script() {
  quoted="$(printf '%sx' "$1" | sed "s/'/'\\\\''/g")"
  printf '%s%s%s' "$launcher_head" "${quoted%x}" "$launcher_tail"
}
# The executable an unedited launcher script at $1 runs; a user's own wrapper prints nothing.
script_t3() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(wc -c < "$1")" -le 4096 ] || return 0
  contents="$(cat "$1"; printf x)"
  contents="${contents%x}"
  case "$contents" in "$launcher_head"*"$launcher_tail") ;; *) return 0 ;; esac
  quoted="${contents#"$launcher_head"}"
  unquoted="$(printf '%sx' "${quoted%"$launcher_tail"}" | sed "s/'\\\\''/'/g")"
  unquoted="${unquoted%x}"
  [ -n "$unquoted" ] && [ "$(launcher_script "$unquoted"; printf x)" = "${contents}x" ] && printf '%s' "$unquoted"
  return 0
}
launcher_target() {
  if [ -L "$1" ]; then readlink "$1"; else script_t3 "$1"; fi
}
# A new alias must not replace another installation or an unrelated command.
bin_dir="$(canonical_dir "$bin_dir")"
legacy_command_name="shuv2code${command_name#s2code}"
for command in "$command_name" "$legacy_command_name"; do
  installed_command="$bin_dir/$command"
  if [ -e "$installed_command" ] || [ -L "$installed_command" ]; then
    link_target="$(launcher_target "$installed_command")"
    [ -n "$link_target" ] || fail "Refusing to replace an existing command: $installed_command"
    case "$link_target" in /*) ;; *) link_target="$bin_dir/$link_target" ;; esac
    if [ "$command" = "$command_name" ] && [ "$link_target" = "$bin_dir/$legacy_command_name" ]; then
      link_target="$(launcher_target "$link_target")"
      [ -n "$link_target" ] || fail "Refusing a canonical command without an owned legacy launcher: $installed_command"
      case "$link_target" in /*) ;; *) link_target="$bin_dir/$link_target" ;; esac
    fi
    case "$(canonical_dir "$(dirname "$link_target")")/$(basename "$link_target")" in
      "$t3_home"/runtime/versions/*/t3) ;;
      *) fail "Refusing to replace a command owned by another installation: $installed_command" ;;
    esac
  fi
done
mkdir -p "$t3_home"
home_marker_tmp="$(mktemp "$t3_home/.product-identity.XXXXXX")"
if [ "$home_product" != shuv2code ] && [ "$home_product" != s2code ]; then
  if "$default_fork_home"; then home_product=shuv2code; else home_product=s2code; fi
fi
printf '%s\n' "$home_product" > "$home_marker_tmp"
mv "$home_marker_tmp" "$t3_home/.product-identity"

# The release records its own signing policy. A release without one, or an
# unreadable one, is not an installation failure; the warning is simply skipped.
release_metadata="$(mktemp)"
if fetch "${base_url}/v${version}/release.json" "$release_metadata" 2>/dev/null &&
  grep -q '"unsigned": *true' "$release_metadata"; then
  printf '%s\n' \
    "s2code ${version} is an UNSIGNED build." \
    "  At least one platform was built without signing credentials, so its code signature" \
    "  and notarization are absent and your system may refuse to run it without an override." >&2
fi
rm -f "$release_metadata"

versions_dir="${t3_home}/runtime/versions"
target_dir="${versions_dir}/${version}"
printf '%s\n' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$' || fail "Invalid release version."
case "$(canonical_dir "$target_dir")/" in "$t3_home/"*) ;; *) fail "Refusing foreign runtime cache path." ;; esac
[ ! -L "$target_dir/t3" ] || fail "Refusing a linked runtime executable."
[ ! -L "$target_dir/.install-complete" ] || fail "Refusing linked runtime metadata."
[ ! -L "$target_dir/.install-product" ] || fail "Refusing linked runtime product metadata."
product=
if [ -e "$target_dir/.install-product" ]; then
  product="$(tr -d '\r' < "$target_dir/.install-product")" || fail "Could not read runtime product metadata."
  is_product_identity_prefix "$product" || fail "Refusing to reuse or replace a foreign runtime cache."
fi
marker=
if [ -e "${target_dir}/.install-complete" ]; then
  marker="$(tr -d '\r' < "${target_dir}/.install-complete")" || fail "Could not read runtime metadata; refusing to replace the cache."
fi
if [ -f "${target_dir}/t3" ] && [ -x "${target_dir}/t3" ] && { [ "$product" = s2code ] || [ "$product" = shuv2code ]; } && [ "$marker" = "$version" ]; then
  step "Version ${version} is already downloaded."
else
  mkdir -p "$versions_dir"
  staging="$(mktemp -d "${versions_dir}/.staging-XXXXXX")"
  download_pid=
  previous_parent= previous= validated=false committed=false
  cleanup_runtime() {
    [ -z "$download_pid" ] || { kill "$download_pid" 2>/dev/null || true; wait "$download_pid" 2>/dev/null || true; }
    if [ "$committed" != true ] && [ -n "$previous" ] && [ -d "$previous" ]; then
      if [ -e "$target_dir" ] || ! mv "$previous" "$target_dir"; then
        printf 'Could not restore runtime. Previous copy: %s; validated replacement: %s\n' "$previous" "$staging" >&2
        return
      fi
    fi
    if [ "$validated" = true ] && [ ! -d "$target_dir" ]; then
      printf 'Validated runtime retained at %s; retry installation or recover it manually.\n' "$staging" >&2
      return
    fi
    rm -rf "$staging"
    [ -z "$previous_parent" ] || rm -rf "$previous_parent" || printf 'Could not remove previous backup: %s\n' "$previous_parent" >&2
  }
  trap cleanup_runtime EXIT
  trap 'printf "\n" >&2; exit 130' INT
  trap 'printf "\n" >&2; exit 143' TERM

  if "$interactive"; then printf '\r\033[2K' >&2; fi
  printf '  %sInstalling%s s2code %s%s%s\n\n' "$muted" "$reset" "$bold" "$version" "$reset" >&2
  step "Downloading..."
  fetch_status=0
  fetch "${base_url}/v${version}/SHA256SUMS" "${staging}/SHA256SUMS" || fetch_status=$?
  if [ "$fetch_status" -eq 44 ]; then
    fail "s2code ${version} has no release archive for ${platform}-${arch}"
  elif [ "$fetch_status" -ne 0 ]; then
    fail "could not download the release checksums"
  fi
  if ! grep -q " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS"; then
    [ "$home_product" = shuv2code ] || fail "This release predates the S2Code transition. A fresh S2Code home requires the first bridge release; existing verified shuv2code homes can still install it."
    archive="$previous_archive"
    if ! grep -q " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS"; then archive="$legacy_archive"; fi
  fi
  expected="$(grep " \*\{0,1\}${archive}\$" "${staging}/SHA256SUMS" | cut -d' ' -f1)"
  [ -n "$expected" ] || fail "no release archive for ${platform}-${arch} is listed in SHA256SUMS"
  download "${base_url}/v${version}/${archive}" "${staging}/${archive}" || fail "could not download ${archive}"

  step "Verifying the download..."
  actual="$(checksum "${staging}/${archive}")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for ${archive}"

  step "Extracting s2code..."
  tar -xzf "${staging}/${archive}" -C "$staging" --strip-components=1
  rm -f "${staging}/${archive}" "${staging}/SHA256SUMS"
  "${staging}/t3" --version >/dev/null || fail "the downloaded executable does not run"
  printf '%s\n' "$version" > "${staging}/.install-complete"
  printf '%s\n' "$home_product" > "${staging}/.install-product"
  validated=true
  if [ -e "$target_dir" ]; then
    previous_parent="$(mktemp -d "${versions_dir}/.previous-XXXXXX")"
    previous="$previous_parent/runtime"
    mv "$target_dir" "$previous"
  fi
  mv "$staging" "$target_dir" || fail "Could not publish the runtime; restoring the previous copy."
  # A concurrent publish can make mv put this staging directory inside the winner's runtime.
  rm -rf "${target_dir}/${staging##*/}"
  committed=true
  cleanup_runtime
  trap - EXIT
fi

step "Setting up the s2code command..."
mkdir -p "$bin_dir"
# Exec the runtime by absolute path so SDK helpers resolve beside it.
launcher_tmp="$(mktemp "${bin_dir}/.s2code.XXXXXX")"
trap 'rm -f "$launcher_tmp"' EXIT
launcher_script "${target_dir}/t3" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
mv -f "$launcher_tmp" "${bin_dir}/$legacy_command_name"
trap - EXIT
ln -sfn "${bin_dir}/$legacy_command_name" "${bin_dir}/$command_name"
# Pruning keeps what this launcher points at; a background service cannot see bin_dir otherwise.
launcher="$(CDPATH='' cd -P -- "$bin_dir" && pwd)/$command_name"
launchers="${t3_home}/runtime/launchers"
grep -qxF "$launcher" "$launchers" 2>/dev/null || printf '%s\n' "$launcher" >> "$launchers"
if "$interactive"; then printf '\r\033[2K' >&2; fi
printf '  %sInstalled s2code %s%s\n\n' "$green" "$version" "$reset" >&2
first_command="$(command -v "$command_name" 2>/dev/null | tr -s / || true)"
if [ -n "$first_command" ] && [ "$first_command" != "$launcher" ]; then
  shown="$(printf '%sx' "$launcher" | sed "s/'/'\\\\''/g")"
  printf "  Another %s at %s runs first, so run %s'%s'%s to use this one.\n\n" "$command_name" "$first_command" "$bold" "${shown%x}" "$reset"
else
  case ":${PATH}:" in
    *":${bin_dir}:"*) printf '  Run %s%s%s to use S2Code here, or %s%s up%s to use it from your other devices.\n\n' "$bold" "$command_name" "$reset" "$bold" "$command_name" "$reset" ;;
    *) printf '  Add %s to your PATH, then run %s%s%s.\n\n' "$bin_dir" "$bold" "$command_name" "$reset" ;;
  esac
fi
