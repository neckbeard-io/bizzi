#!/usr/bin/env bash
#
# bizzi installer for macOS and Linux
#
#   curl -fsSL https://raw.githubusercontent.com/neckbeard-io/bizzi/main/scripts/install.sh | bash
#
# Installs the desktop app as a standalone copy that updates itself (Settings › Updates):
#   macOS  bizzi.app in /Applications (or ~/Applications when /Applications isn't writable)
#   Linux  the AppImage in ~/.local/share/bizzi, `bizzi` in ~/.local/bin, and a launcher entry
#
# With --node (Linux), a host install instead: no app or window, agents run directly on this machine
# as you, with your files, tools, logins and Docker. The core and its Node runtime come out of the same
# AppImage into ~/.local/share/bizzi-node, `bizzi-node` goes in ~/.local/bin, and a systemd user
# service (bizzi-node.service) keeps it running. Re-run it to update.
#
# Options (after `bash -s --` when piped):
#   --version <v>   install this release, dev builds included (e.g. 0.1.0 or 0.1.1-dev.2)
#   --dev           install the newest dev pre-release (the app then follows the Dev channel)
#   --dir <path>    install somewhere else (macOS: the folder holding bizzi.app)
#   --no-launch     don't open bizzi afterwards
#   --uninstall     remove the app; your data in ~/.bizzi stays
#   --node          Linux: host install, agents run directly on this machine (no app)
#   --hub <url>     with --node: pair with this hub (https://bizzi.example.com)
#   --code <code>   with --node: the node pairing code (Settings → Devices & machines → Pair new machine, or `bizzi hub code --kind node`)
#   --name <name>   with --node: the machine name on the hub (default: hostname)
#   --no-start      with --node: install, but don't enable or start the service
#   -h, --help      show this help
#
# Windows: run bizzi-<version>-windows-x64-setup.exe from the releases page instead.

# Colors are fixed escape codes, so they go in printf formats.
# shellcheck disable=SC2059

set -euo pipefail

REPO="neckbeard-io/bizzi"
RELEASES="https://github.com/${REPO}/releases"

# ── Output ────────────────────────────────────────────────────────────

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; BLUE=$'\033[0;34m'; GREEN=$'\033[0;32m'
  YELLOW=$'\033[0;33m'; RED=$'\033[0;31m'; CYAN=$'\033[0;36m'; NC=$'\033[0m'
else
  BOLD=""; DIM=""; BLUE=""; GREEN=""; YELLOW=""; RED=""; CYAN=""; NC=""
fi

info()    { printf "${BLUE}${BOLD}==>${NC} %s\n" "$*"; }
step()    { printf "  ${CYAN}•${NC} %s\n" "$*"; }
success() { printf "${GREEN}${BOLD}✓${NC} %s\n" "$*"; }
warn()    { printf "${YELLOW}${BOLD}!${NC} %s\n" "$*"; }
die()     { printf "${RED}${BOLD}✗ Error:${NC} %s\n" "$*" >&2; exit 1; }

TMP_DIR=""
cleanup() {
  local code=$?
  [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ] && rm -rf "$TMP_DIR"
  exit "$code"
}
trap cleanup EXIT INT TERM

show_help() {
  cat <<EOF
${BOLD}bizzi installer${NC} for macOS and Linux: a standalone app that updates itself.

${BOLD}Usage${NC}
  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | bash -s -- [options]

${BOLD}Options${NC}
  --version <v>   install this release, dev builds included (e.g. 0.1.0 or 0.1.1-dev.2)
  --dev           install the newest dev pre-release (the app then follows the Dev channel)
  --dir <path>    install somewhere else (macOS: the folder holding bizzi.app)
  --no-launch     don't open bizzi afterwards
  --uninstall     remove the app; your data in ~/.bizzi stays
                  (with --node: remove the host install and its service)
  -h, --help      show this help

${BOLD}Host install${NC} (Linux, headless): agents run directly on this machine as you, not in a container
  --node          install the node and a systemd user service instead of the app
  --hub <url>     pair with this hub, e.g. https://bizzi.example.com
  --code <code>   the node pairing code
  --name <name>   machine name on the hub (default: hostname)
  --no-start      don't enable or start the service

Windows: run the setup .exe from ${RELEASES}/latest
EOF
  exit 0
}

# ── Versions ──────────────────────────────────────────────────────────

# The newest stable release. GitHub redirects /releases/latest to its tag page; this avoids
# api.github.com, whose 60 requests an hour per address are often spent on shared addresses
# (VPNs, offices, CGNAT).
resolve_latest_version() {
  local tag
  tag=$(curl -sSI "${RELEASES}/latest" 2>/dev/null \
    | grep -i '^location:' \
    | grep '/tag/' \
    | sed -E 's|.*/tag/([^/[:space:]]+).*|\1|' \
    | head -n 1 || true)
  if [ -z "$tag" ] || ! printf '%s' "$tag" | grep -qE '^v?[0-9]+\.[0-9]+\.[0-9]+'; then
    die "Could not find the latest bizzi release. Pass --version <v> (see ${RELEASES})."
  fi
  printf '%s\n' "${tag#v}"
}

# The newest release of any kind, pre-releases included (needs the API, so it can be rate limited).
resolve_dev_version() {
  local tag
  tag=$(curl -fsS -H 'Accept: application/vnd.github+json' "https://api.github.com/repos/${REPO}/releases?per_page=1" 2>/dev/null \
    | grep -m1 '"tag_name"' \
    | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true)
  if [ -z "$tag" ] || ! printf '%s' "$tag" | grep -qE '^v?[0-9]+\.[0-9]+\.[0-9]+'; then
    die "Could not find the newest dev build (GitHub may be rate limiting). Pass --version <v> (see ${RELEASES})."
  fi
  printf '%s\n' "${tag#v}"
}

# ── Platforms ─────────────────────────────────────────────────────────

# The release asset for this machine (release.yml names them).
asset_name() {
  local version="$1" os="$2" arch="$3"
  case "$os/$arch" in
    Darwin/arm64)          echo "bizzi-${version}-macos-arm64.zip" ;;
    Darwin/x86_64)         echo "bizzi-${version}-macos-x64.zip" ;;
    Linux/x86_64|Linux/amd64)  echo "bizzi-${version}-linux-x86_64.AppImage" ;;
    Linux/aarch64|Linux/arm64) echo "bizzi-${version}-linux-arm64.AppImage" ;;
    *) return 1 ;;
  esac
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# Checks a download against the release's SHA256SUMS.txt.
verify_checksum() {
  local file="$1" name="$2" sums="$3" expected actual
  expected=$(grep -E "[[:space:]]\*?${name}\$" "$sums" | head -n 1 | cut -d' ' -f1 || true)
  [ -n "$expected" ] || die "${name} is not listed in the release's SHA256SUMS.txt."
  actual=$(sha256_of "$file")
  [ "$expected" = "$actual" ] || die "Checksum mismatch for ${name}: got ${actual}, expected ${expected}."
}

download() {
  local url="$1" out="$2"
  local opts=(-fL --retry 2)
  if [ -t 2 ]; then opts+=(--progress-bar); else opts+=(-sS); fi
  curl "${opts[@]}" "$url" -o "$out" || die "Download failed: ${url}"
}

# ── macOS ─────────────────────────────────────────────────────────────

mac_target_dir() {
  local custom="$1"
  if [ -n "$custom" ]; then echo "$custom"
  elif [ -w /Applications ]; then echo /Applications
  else echo "${HOME}/Applications"; fi
}

# Quits a running copy of this app bundle (not other copies, e.g. a test build) and waits; its core
# finishes what it's doing first.
quit_running_mac() {
  local app="$1" pids
  pids=$(pgrep -f "${app}/Contents/MacOS/bizzi" || true)
  [ -n "$pids" ] || return 0
  step "Quitting the running bizzi..."
  # shellcheck disable=SC2086
  kill -TERM $pids 2>/dev/null || true
  for _ in $(seq 1 120); do
    pgrep -f "${app}/Contents/MacOS/bizzi" >/dev/null || return 0
    sleep 0.5
  done
  die "bizzi is still running. Quit it and run the installer again."
}

install_macos() {
  local version="$1" zip="$2" custom_dir="$3" no_launch="$4"
  local target_dir target_app
  target_dir=$(mac_target_dir "$custom_dir")
  target_app="${target_dir}/bizzi.app"
  mkdir -p "$target_dir"

  step "Unpacking..."
  ditto -x -k "$zip" "${TMP_DIR}/unpacked"
  [ -d "${TMP_DIR}/unpacked/bizzi.app" ] || die "bizzi.app not found in the download."
  xattr -dr com.apple.quarantine "${TMP_DIR}/unpacked/bizzi.app" 2>/dev/null || true
  codesign --verify --deep --strict "${TMP_DIR}/unpacked/bizzi.app" 2>/dev/null \
    || die "The downloaded app's signature doesn't verify; not installing it."

  quit_running_mac "$target_app"
  info "Installing to ${BOLD}${target_app}${NC}"
  rm -rf "$target_app"
  ditto "${TMP_DIR}/unpacked/bizzi.app" "$target_app"

  success "bizzi v${version} is installed in ${target_app}"
  printf "  ${DIM}It updates itself: Settings › Updates.${NC}\n"
  if [ "$no_launch" = 0 ] && [ -t 1 ]; then
    step "Opening bizzi..."
    open "$target_app"
  fi
}

# ── Linux ─────────────────────────────────────────────────────────────

LINUX_DIR="${HOME}/.local/share/bizzi"
LINUX_BIN="${HOME}/.local/bin"
LINUX_APPS="${HOME}/.local/share/applications"
LINUX_ICONS="${HOME}/.local/share/icons/hicolor/512x512/apps"

has_fuse2() {
  if command -v ldconfig >/dev/null 2>&1 && ldconfig -p 2>/dev/null | grep -q 'libfuse\.so\.2'; then return 0; fi
  for f in /usr/lib/libfuse.so.2* /usr/lib64/libfuse.so.2* /usr/lib/*-linux-gnu/libfuse.so.2* /lib/*-linux-gnu/libfuse.so.2*; do
    [ -e "$f" ] && return 0
  done
  return 1
}

install_linux() {
  local version="$1" appimage="$2" custom_dir="$3" no_launch="$4" icon_url="$5"
  local dir="${custom_dir:-$LINUX_DIR}"
  local target="${dir}/bizzi.AppImage"
  mkdir -p "$dir" "$LINUX_BIN" "$LINUX_APPS" "$LINUX_ICONS"

  info "Installing to ${BOLD}${target}${NC}"
  # Rename over the old file: a running copy keeps its inode.
  cp "$appimage" "${target}.new"
  chmod 755 "${target}.new"
  mv -f "${target}.new" "$target"
  ln -sf "$target" "${LINUX_BIN}/bizzi"

  curl -fsSL "$icon_url" -o "${LINUX_ICONS}/bizzi.png" 2>/dev/null || true
  cat > "${LINUX_APPS}/bizzi.desktop" <<EOF
[Desktop Entry]
Name=bizzi
Comment=Drive your coding agents on your own machines
Exec=${target} %U
Icon=bizzi
Terminal=false
Type=Application
Categories=Development;
MimeType=x-scheme-handler/bizzi;
StartupWMClass=bizzi
EOF
  command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$LINUX_APPS" >/dev/null 2>&1 || true

  success "bizzi v${version} is installed in ${dir}"
  printf "  ${DIM}Run it from your app launcher or with \`bizzi\`. It updates itself: Settings › Updates.${NC}\n"

  if ! has_fuse2; then
    warn "AppImages need FUSE 2 (libfuse2), which wasn't found."
    printf "  Debian/Ubuntu: ${BOLD}sudo apt install libfuse2t64${NC} (older releases: libfuse2)\n"
    printf "  Fedora: ${BOLD}sudo dnf install fuse-libs${NC} · Arch: ${BOLD}sudo pacman -S fuse2${NC}\n"
  fi
  case ":${PATH}:" in
    *":${LINUX_BIN}:"*) ;;
    *) warn "${LINUX_BIN} is not on your PATH; add it to use the \`bizzi\` command." ;;
  esac
  if [ "$no_launch" = 0 ] && [ -t 1 ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && has_fuse2; then
    step "Opening bizzi..."
    nohup "$target" >/dev/null 2>&1 &
  fi
}

# ── Host install (Linux, headless) ─────────────────────────────────────────────
#
# The node runs as you on the host, not in a container: agents see your files, your tools (whatever
# your PATH has now), your logins and your Docker. That's the point (manage the machine itself:
# compose stacks, logs, crashes); for an isolated node use the Docker image instead.

NODE_DIR="${HOME}/.local/share/bizzi-node"
NODE_UNIT_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"
NODE_UNIT="bizzi-node.service"

valid_node_name() {
  printf '%s' "$1" | grep -qE '^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$'
}

# Pull resources/core and resources/node out of the AppImage into $2 (no FUSE needed).
unpack_node() {
  local appimage="$1" dest="$2" work
  work=$(mktemp -d "${TMP_DIR:-/tmp}/bizzi-node.XXXXXX")
  chmod 755 "$appimage"
  (cd "$work" && "$appimage" --appimage-extract 'resources/*' >/dev/null 2>&1) \
    || (cd "$work" && "$appimage" --appimage-extract >/dev/null 2>&1) \
    || die "Couldn't unpack ${appimage##*/}."
  local res="${work}/squashfs-root/resources"
  [ -x "${res}/node/bin/node" ] && [ -f "${res}/core/apps/cli/src/main.ts" ] \
    || die "${appimage##*/} has no bundled core; it's older than the host install."
  rm -rf "$dest"
  mkdir -p "$dest"
  mv "${res}/core" "${res}/node" "$dest/"
  rm -rf "$work"
}

# `bizzi-node`: the CLI (serve, pair, status) on the bundled Node, like the desktop app runs it. Fleet
# updates (docs/fleet-updates.md §6.2) point `current` at a core under core/<id>/; the wrapper falls back
# to `previous` when such a core fails to start twice. Keep it equal to HOST_WRAPPER in
# packages/core/src/fleet/installers.ts (a test checks), which the update writes over older copies.
write_node_wrapper() {
  cat > "${LINUX_BIN}/bizzi-node.new" <<'EOF'
#!/bin/sh
# bizzi host install (install.sh --node): serve, pair, status, version.
r="${HOME}/.local/share/bizzi-node"
# A fleet update pointed `current` at a new core (`trial`): after two starts that didn't confirm it, go back.
if [ "$1" = serve ] && [ -f "$r/trial" ]; then
  n=$(cat "$r/trial" 2>/dev/null)
  case "$n" in ''|*[!0-9]*) n=0 ;; esac
  if [ "$n" -ge 2 ] && [ -L "$r/previous" ]; then
    ln -sfn "$(readlink "$r/previous")" "$r/current"
    rm -f "$r/trial"
    echo "bizzi-node: the updated core did not start; went back to $(readlink "$r/current")" >&2
  else
    echo $((n + 1)) > "$r/trial"
  fi
fi
d="$r/current"
cli="$d/core/apps/cli/src"
if [ -f "$cli/workspaces-hook.ts" ] && [ ! -e "$d/core/node_modules/@bizzi" ]; then
  exec "$d/node/bin/node" --import "file://$cli/workspaces-hook.ts" "$cli/main.ts" "$@"
fi
exec "$d/node/bin/node" "$cli/main.ts" "$@"
EOF
  chmod 755 "${LINUX_BIN}/bizzi-node.new"
  mv -f "${LINUX_BIN}/bizzi-node.new" "${LINUX_BIN}/bizzi-node"
}

# The systemd user unit. PATH is the installer's, so agents find the same tools you do.
node_unit() {
  local name="$1" name_arg="" path="$PATH"
  [ -n "$name" ] && name_arg=" --name ${name}"
  # Agents installed per user (claude, agy, uv, ...) live here; a plain `ssh host cmd` PATH lacks it.
  case ":${path}:" in *":${LINUX_BIN}:"*) ;; *) path="${LINUX_BIN}:${path}" ;; esac
  cat <<EOF
[Unit]
Description=bizzi node: coding agents run directly on this machine as ${USER:-$(id -un)}
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
ExecStart=${LINUX_BIN}/bizzi-node serve${name_arg}
Environment="PATH=${path}"
Restart=on-failure
RestartSec=5
# SIGTERM to the node only: it drains (lets running turns finish), then its agents stop with it.
KillMode=mixed
TimeoutStopSec=120

[Install]
WantedBy=default.target
EOF
}

have_user_systemd() {
  command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1
}

install_node_linux() {
  local version="$1" appimage="$2" name="$3" hub="$4" code="$5" no_start="$6"
  local dest="${NODE_DIR}/versions/${version}"
  mkdir -p "$NODE_DIR/versions" "$LINUX_BIN"

  info "Installing bizzi (host install) to ${BOLD}${dest}${NC}"
  unpack_node "$appimage" "${dest}.new"
  rm -rf "$dest"
  mv "${dest}.new" "$dest"
  ln -sfn "$dest" "${NODE_DIR}/current"
  rm -f "${NODE_DIR}/trial"
  write_node_wrapper
  step "bizzi-node $("${LINUX_BIN}/bizzi-node" version 2>/dev/null || echo "v${version}")"
  # Keep the version before this one for a quick rollback; drop older ones.
  local keep_prev
  keep_prev=$(find "${NODE_DIR}/versions" -mindepth 1 -maxdepth 1 -type d ! -name "$version" -printf '%T@ %p\n' 2>/dev/null | sort -rn | sed -n '1p' | cut -d' ' -f2-)
  find "${NODE_DIR}/versions" -mindepth 1 -maxdepth 1 -type d ! -name "$version" 2>/dev/null | while read -r old; do
    [ "$old" = "$keep_prev" ] || rm -rf "$old"
  done

  if [ -n "$hub" ] && [ -n "$code" ]; then
    step "Pairing with ${hub}"
    if [ -n "$name" ]; then "${LINUX_BIN}/bizzi-node" pair "$hub" "$code" --name "$name"
    else "${LINUX_BIN}/bizzi-node" pair "$hub" "$code"; fi || die "Pairing failed; get a fresh code and re-run with --hub and --code."
  elif [ -n "$hub$code" ]; then
    die "--hub and --code go together."
  elif [ ! -f "${BIZZI_DATA_DIR:-${HOME}/.bizzi}/hub-credential.json" ]; then
    warn "Not paired with a hub yet. Pair with: ${BOLD}bizzi-node pair <hub-url> <code>${NC}, then restart the service."
  fi

  mkdir -p "$NODE_UNIT_DIR"
  node_unit "$name" > "${NODE_UNIT_DIR}/${NODE_UNIT}"
  step "Service ${NODE_UNIT_DIR}/${NODE_UNIT}"

  if [ "$no_start" = 1 ]; then
    success "bizzi node v${version} is installed (not started)"
    printf "  Start it with ${BOLD}systemctl --user enable --now bizzi-node${NC}\n"
    return
  fi
  if ! have_user_systemd; then
    success "bizzi node v${version} is installed"
    warn "No systemd user session here (common over a plain ssh command). Log in normally and run:"
    printf "  ${BOLD}systemctl --user daemon-reload && systemctl --user enable --now bizzi-node${NC}\n"
    printf "  ${BOLD}loginctl enable-linger${NC}   ${DIM}# keeps it running while you're logged out${NC}\n"
    return
  fi
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet bizzi-node; then
    step "Restarting the running node (it lets running turns finish first)"
    systemctl --user restart bizzi-node
  else
    systemctl --user enable --now bizzi-node >/dev/null 2>&1 || die "Couldn't start bizzi-node; see: journalctl --user -u bizzi-node"
  fi
  if [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != "yes" ]; then
    if loginctl enable-linger "$(id -un)" 2>/dev/null; then
      step "Lingering on: the node keeps running while you're logged out"
    else
      warn "Run ${BOLD}sudo loginctl enable-linger $(id -un)${NC} so the node keeps running while you're logged out."
    fi
  fi
  success "bizzi node v${version} is running"
  printf "  ${DIM}Logs: journalctl --user -u bizzi-node -f · status: bizzi-node status · update: re-run with --node${NC}\n"
  printf "  ${DIM}Agents run as $(id -un) with your files, tools and Docker; there is no container around them.${NC}\n"
}

uninstall_node() {
  info "Removing the bizzi host install"
  if have_user_systemd; then
    systemctl --user disable --now bizzi-node >/dev/null 2>&1 || true
  fi
  rm -f "${NODE_UNIT_DIR}/${NODE_UNIT}" "${LINUX_BIN}/bizzi-node"
  if have_user_systemd; then systemctl --user daemon-reload; fi
  rm -rf "$NODE_DIR"
  success "The node is removed. Its data in ~/.bizzi (sessions, hub credential) is still there."
  exit 0
}

# ── Uninstall ─────────────────────────────────────────────────────────

do_uninstall() {
  info "Removing bizzi"
  case "$(uname -s)" in
    Darwin)
      local found=0
      for app in /Applications/bizzi.app "${HOME}/Applications/bizzi.app"; do
        [ -d "$app" ] || continue
        quit_running_mac "$app"
        step "Removing ${app}"
        if [ -w "$(dirname "$app")" ]; then rm -rf "$app"; else sudo rm -rf "$app"; fi
        found=1
      done
      [ "$found" = 1 ] || warn "No bizzi.app in /Applications or ~/Applications."
      ;;
    Linux)
      rm -rf "$LINUX_DIR" "${LINUX_BIN}/bizzi" "${LINUX_APPS}/bizzi.desktop" "${LINUX_ICONS}/bizzi.png"
      command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$LINUX_APPS" >/dev/null 2>&1 || true
      ;;
    *) die "Unsupported system: $(uname -s)" ;;
  esac
  success "bizzi is removed. Your data in ~/.bizzi is still there; delete it yourself if you want it gone."
  exit 0
}

# ── Main ──────────────────────────────────────────────────────────────

main() {
  local version="" dev=0 custom_dir="" no_launch=0 node=0 uninstall=0 hub="" code="" node_name="" no_start=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --version) shift; version="${1:-}" ;;
      --dev) dev=1 ;;
      --dir) shift; custom_dir="${1:-}" ;;
      --no-launch) no_launch=1 ;;
      --uninstall) uninstall=1 ;;
      --node) node=1 ;;
      --hub) shift; hub="${1:-}" ;;
      --code) shift; code="${1:-}" ;;
      --name) shift; node_name="${1:-}" ;;
      --no-start) no_start=1 ;;
      -h|--help) show_help ;;
      *) warn "Ignoring unknown option: $1" ;;
    esac
    shift || true
  done

  if [ "$node" = 1 ] && [ "$(uname -s)" != Linux ]; then
    die "--node is for Linux. On a Mac, install the app: it is a node too (and can be paired with a hub)."
  fi
  if [ "$uninstall" = 1 ]; then
    if [ "$node" = 1 ]; then uninstall_node; else do_uninstall; fi
  fi
  if [ -n "$node_name" ] && ! valid_node_name "$node_name"; then
    die "--name: use letters, digits, '.', '_' or '-' (at most 63)."
  fi

  local os arch
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin|Linux) ;;
    CYGWIN*|MINGW*|MSYS*) die "On Windows, run the setup .exe from ${RELEASES}/latest" ;;
    *) die "Unsupported system: ${os}" ;;
  esac

  info "${BOLD}bizzi installer${NC}"
  if [ -z "$version" ]; then
    if [ "$dev" = 1 ]; then step "Finding the newest dev build..."; version=$(resolve_dev_version)
    else step "Finding the latest release..."; version=$(resolve_latest_version); fi
  fi
  version="${version#v}"

  local name
  name=$(asset_name "$version" "$os" "$arch") || die "No bizzi build for ${os} ${arch}."
  step "Version ${BOLD}v${version}${NC} (${os} ${arch})"

  TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/bizzi-install.XXXXXX")
  local base="${RELEASES}/download/v${version}"
  info "Downloading ${name}"
  download "${base}/${name}" "${TMP_DIR}/${name}"
  download "${base}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt" 2>/dev/null
  verify_checksum "${TMP_DIR}/${name}" "$name" "${TMP_DIR}/SHA256SUMS.txt"
  step "Checksum verified"

  if [ "$node" = 1 ]; then
    install_node_linux "$version" "${TMP_DIR}/${name}" "$node_name" "$hub" "$code" "$no_start"
  elif [ "$os" = Darwin ]; then
    install_macos "$version" "${TMP_DIR}/${name}" "$custom_dir" "$no_launch"
  else
    install_linux "$version" "${TMP_DIR}/${name}" "$custom_dir" "$no_launch" \
      "https://raw.githubusercontent.com/${REPO}/v${version}/apps/desktop/assets/icon.png"
  fi
  if [ "$node" = 0 ] && printf '%s' "$version" | grep -q -- '-'; then
    printf "  ${DIM}A dev build starts on the Dev update channel.${NC}\n"
  fi
}

if [ "${BIZZI_INSTALL_TEST:-0}" != "1" ]; then
  main "$@"
fi
