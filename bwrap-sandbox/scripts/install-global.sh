#!/usr/bin/env bash
# Install opencode-bwrap-sandbox into the global V2 auto-discovery directory.
#
# V2 discovers plugin directories under <config-dir>/plugins/<id>/; this script
# builds the plugin, stages a self-contained copy, and swaps it into place
# atomically. It never edits opencode.json and never touches other plugins.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
SOURCE_DIR=$(cd -- "$SCRIPT_DIR/.." && pwd -P)
PLUGIN_NAME=bwrap-sandbox

CONFIG_DIR_OVERRIDE=""
DO_BUILD=1
DRY_RUN=0
UNINSTALL=0
FORCE=0

STAGE=""
OLD=""
DEST=""

usage() {
  cat <<'USAGE'
Usage: install-global.sh [options]

Installs the built plugin into the global V2 plugin directory:
  $OPENCODE_CONFIG_DIR/plugins/bwrap-sandbox
  $XDG_CONFIG_HOME/opencode/plugins/bwrap-sandbox
  ~/.config/opencode/plugins/bwrap-sandbox

Options:
  --config-dir DIR   Override the OpenCode config directory.
  --no-build         Install the existing dist/ without rebuilding.
  --dry-run          Print the planned paths and actions; write nothing.
  --uninstall        Remove the installed plugin directory.
  --force            Replace an unexpected non-directory destination.
  -h, --help         Show this help.

The installer needs node and npm for dependency resolution. The installed copy
does not need the source tree; it contains package.json, dist/, README.md, and
its own runtime node_modules.
USAGE
}

die() {
  printf 'install-global: error: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'install-global: warning: %s\n' "$*" >&2
}

info() {
  printf 'install-global: %s\n' "$*"
}

resolve_config_dir() {
  local config
  if [ -n "$CONFIG_DIR_OVERRIDE" ]; then
    config=$CONFIG_DIR_OVERRIDE
  elif [ -n "${OPENCODE_CONFIG_DIR:-}" ] && [[ "$OPENCODE_CONFIG_DIR" = /* ]]; then
    config=$OPENCODE_CONFIG_DIR
  elif [ -n "${XDG_CONFIG_HOME:-}" ] && [[ "$XDG_CONFIG_HOME" = /* ]]; then
    config=$XDG_CONFIG_HOME/opencode
  else
    config=${HOME:?HOME is not set}/.config/opencode
  fi
  realpath -m -- "$config"
}

state_log_path() {
  local state_home=${XDG_STATE_HOME:-}
  if [ -z "$state_home" ] || [[ "$state_home" != /* ]]; then
    state_home=${HOME:?HOME is not set}/.local/state
  fi
  printf '%s/opencode/bwrap-sandbox/bwrap-sandbox.log' "$state_home"
}

print_reload_hint() {
  cat <<EOF

Restart OpenCode or run /reload.
Plugin log: $(state_log_path)
Expected log lines: "bubblewrap ready" and "network permission ask rule installed"
EOF
}

warn_host_tools() {
  local tool path
  for tool in bwrap socat sha256sum readlink; do
    if ! path=$(command -v "$tool" 2>/dev/null); then
      case $tool in
        bwrap) warn "bwrap not found; shell commands will fail closed" ;;
        socat) warn "socat not found; proxy mode will be disabled" ;;
        sha256sum) warn "sha256sum not found; one-shot full-network grants are disabled" ;;
        readlink) warn "readlink not found; full-network hostname DNS may fail" ;;
      esac
      continue
    fi
    if [ "$path" != "/usr/bin/$tool" ]; then
      warn "$tool is at $path but the plugin defaults to /usr/bin/$tool; set ${tool}Path in trusted config if needed"
    fi
  done
}

warn_lab_running() {
  local lab_root=${BWRAP_LAB_ROOT:-/tmp/bwrap-live}
  if [ -d "$lab_root" ] && command -v pgrep >/dev/null 2>&1 &&
    pgrep -f 'opencode.*--standalone' >/dev/null 2>&1; then
    warn "a live lab appears to be running ($lab_root); its project config also loads this plugin"
  fi
}

cleanup() {
  local status=$?
  set +e
  if [ -n "${STAGE:-}" ] && [ -e "$STAGE" ]; then
    rm -rf -- "$STAGE"
  fi
  if [ -n "${OLD:-}" ] && [ -e "$OLD" ]; then
    if [ ! -e "$DEST" ]; then
      mv -- "$OLD" "$DEST" 2>/dev/null && OLD=""
    fi
    if [ -n "${OLD:-}" ] && [ -e "$OLD" ]; then
      rm -rf -- "$OLD"
    fi
  fi
  exit "$status"
}

while [ $# -gt 0 ]; do
  case $1 in
    --config-dir)
      [ $# -ge 2 ] || die "--config-dir needs a directory"
      CONFIG_DIR_OVERRIDE=$2
      shift 2
      ;;
    --config-dir=*)
      CONFIG_DIR_OVERRIDE=${1#*=}
      shift
      ;;
    --no-build)
      DO_BUILD=0
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      [ $# -eq 0 ] || die "unexpected argument: $1"
      ;;
    -*)
      die "unknown option: $1 (try --help)"
      ;;
    *)
      die "unexpected argument: $1 (try --help)"
      ;;
  esac
done

CONFIG_DIR=$(resolve_config_dir)
PLUGINS_DIR="$CONFIG_DIR/plugins"
DEST="$PLUGINS_DIR/$PLUGIN_NAME"

case "$DEST" in
  "$SOURCE_DIR"|"$SOURCE_DIR"/*)
    die "destination is inside the source tree: $DEST"
    ;;
esac

if [ "$UNINSTALL" -eq 1 ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    info "would remove $DEST"
  elif [ -e "$DEST" ] || [ -L "$DEST" ]; then
    rm -rf -- "$DEST"
    info "removed $DEST"
  else
    info "not installed: $DEST"
  fi
  print_reload_hint
  exit 0
fi

[ -f "$SOURCE_DIR/package.json" ] || die "package.json not found at $SOURCE_DIR"
command -v node >/dev/null 2>&1 || die "node is required"
[ "$DRY_RUN" -eq 1 ] || command -v npm >/dev/null 2>&1 || die "npm is required"

PLUGIN_VERSION=$(node --input-type=commonjs -e '
const fs = require("node:fs")
const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
process.stdout.write(pkg.version ?? "unknown")
' "$SOURCE_DIR/package.json")

PLUGIN_PEER=$(node --input-type=commonjs -e '
const fs = require("node:fs")
const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
const version = pkg.peerDependencies?.["@opencode/plugin"]
if (!version) {
  console.error("package.json has no @opencode/plugin peer dependency")
  process.exit(1)
}
process.stdout.write(version)
' "$SOURCE_DIR/package.json")

if [ -L "$DEST" ]; then
  warn "destination is a symlink; it will be replaced with a real directory: $DEST"
elif [ -e "$DEST" ] && [ ! -d "$DEST" ]; then
  [ "$FORCE" -eq 1 ] || die "destination exists and is not a directory: $DEST (use --force)"
fi

if [ -n "$(pwd -P 2>/dev/null || true)" ]; then
  CWD=$(pwd -P)
  case "$CONFIG_DIR" in
    "$CWD"|"$CWD"/*)
      warn "config dir is inside the current directory; a sandbox using it as a workspace could modify the plugin copy"
      ;;
  esac
fi

warn_host_tools
warn_lab_running

info "plugin:      $SOURCE_DIR"
info "version:     $PLUGIN_VERSION"
info "config dir:  $CONFIG_DIR"
info "destination: $DEST"
info "runtime dep: @opencode/plugin@$PLUGIN_PEER"

if [ "$DRY_RUN" -eq 1 ]; then
  info "build:       $([ "$DO_BUILD" -eq 1 ] && printf 'yes (npm run build)' || printf 'no (--no-build)')"
  info "would stage the plugin, install its runtime dependency, verify it, and replace any existing install"
  print_reload_hint
  exit 0
fi

if [ "$DO_BUILD" -eq 1 ]; then
  if [ ! -d "$SOURCE_DIR/node_modules" ]; then
    if [ -f "$SOURCE_DIR/package-lock.json" ]; then
      info "installing build dependencies (npm ci)"
      (cd "$SOURCE_DIR" && npm ci)
    else
      info "installing build dependencies (npm install)"
      (cd "$SOURCE_DIR" && npm install)
    fi
  fi
  info "building plugin"
  (cd "$SOURCE_DIR" && npm run build)
fi

[ -f "$SOURCE_DIR/dist/index.js" ] || die "dist/index.js is missing; run npm run build or omit --no-build"

trap cleanup EXIT

mkdir -p -- "$CONFIG_DIR" "$PLUGINS_DIR"
STAGE=$(mktemp -d "$CONFIG_DIR/.${PLUGIN_NAME}-stage.XXXXXX")

info "staging files"
cp -a -- "$SOURCE_DIR/package.json" "$STAGE/package.json"
cp -a -- "$SOURCE_DIR/dist" "$STAGE/dist"
if [ -f "$SOURCE_DIR/README.md" ]; then
  cp -a -- "$SOURCE_DIR/README.md" "$STAGE/README.md"
fi

info "installing runtime dependency @opencode/plugin@$PLUGIN_PEER"
# Install from an explicit dependency manifest. The plugin package.json declares
# the host package as a peer, and npm treats an explicit --no-save peer install
# as already satisfied, leaving node_modules empty.
mv -- "$STAGE/package.json" "$STAGE/package.json.plugin"
cat > "$STAGE/package.json" <<EOF
{
  "name": "opencode-bwrap-sandbox-install",
  "private": true,
  "dependencies": {
    "@opencode/plugin": "$PLUGIN_PEER"
  }
}
EOF
(
  cd "$STAGE"
  npm install --omit=dev --ignore-scripts --no-audit --no-fund \
    --no-package-lock --legacy-peer-deps
)
mv -- "$STAGE/package.json.plugin" "$STAGE/package.json"
rm -f -- "$STAGE/package-lock.json"

info "verifying staged plugin"
(
  cd "$STAGE"
  cat > .verify.mjs <<'VERIFY'
import * as host from "@opencode/plugin"
import entry from "./dist/index.js"
if (!entry || typeof entry !== "object") {
  throw new Error("plugin entry has no default export")
}
if (!host || typeof host !== "object") {
  throw new Error("@opencode/plugin did not load")
}
VERIFY
  node .verify.mjs
  rm -f .verify.mjs
)

if [ -e "$DEST" ] || [ -L "$DEST" ]; then
  OLD=$(mktemp -d "$CONFIG_DIR/.${PLUGIN_NAME}-old.XXXXXX")
  rmdir -- "$OLD"
  mv -- "$DEST" "$OLD"
fi

mv -- "$STAGE" "$DEST"
STAGE=""

if [ -n "$OLD" ] && [ -e "$OLD" ]; then
  rm -rf -- "$OLD"
  OLD=""
fi

info "installed to $DEST"
print_reload_hint
