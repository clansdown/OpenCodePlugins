#!/usr/bin/env bash
# Live lab for opencode-bwrap-sandbox.
#
# Creates a disposable workspace under /tmp, adds the built plugin to that
# workspace's project config, runs host preflight checks, and launches
# OpenCode. It never edits global configuration.
set -Eeuo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
PLUGIN_DIR=$(cd -- "$SCRIPT_DIR/.." && pwd -P)

ROOT=${BWRAP_LAB_ROOT:-/tmp/bwrap-live}
MODE=setup
NO_LAUNCH=0
DO_BUILD=0
PRINT_SNIPPET=0
BIN=${BWRAP_LAB_BIN:-opencode2}
STATE_BASE_OVERRIDE=${BWRAP_LAB_STATE_BASE:-}
SHOULD_LAUNCH=0
EXTRA=()

usage() {
  cat <<'USAGE'
Usage: live-lab.sh [setup|check|clean|reset] [options]

Modes:
  setup   Create the lab, run preflight, then launch OpenCode (default).
  check   Verify host-side artifacts after a session.
  clean   Remove the lab root.
  reset   clean + setup.

Options:
  --root DIR         Lab root (default /tmp/bwrap-live).
  --no-launch        Setup and print the launch command without running it.
  --build            Run npm run build before setup.
  --bin PATH         OpenCode binary (default opencode2).
  --print-permission-snippet
                     Print the temporary shell-permission pre-step and exit.
  -h, --help         Show this help.
  --                 Pass the remaining arguments to the OpenCode binary.

The lab always launches with --standalone. A private server keeps the
project plugin, XDG_STATE_HOME, and OPENCODE_BWRAP_DEBUG scoped to the lab
instead of the user's shared background service.
USAGE
}

die() {
  printf 'live-lab: error: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'live-lab: warning: %s\n' "$*" >&2
}

info() {
  printf 'live-lab: %s\n' "$*"
}

pass() {
  printf 'PASS  %s\n' "$*"
}

fail() {
  printf 'FAIL  %s\n' "$*" >&2
  CHECKS_FAILED=$((CHECKS_FAILED + 1))
}

skip() {
  printf 'SKIP  %s\n' "$*"
}

permission_snippet() {
  cat <<'SNIPPET'
Add this to the agent you will use for the lab, then reload OpenCode:

  "permission": {
    "bash": { "*": "allow" }
  }

For example, to add a temporary agent instead of changing an existing one:

  "agent": {
    "bwrap-lab": {
      "mode": "primary",
      "description": "Temporary agent for the bwrap sandbox lab",
      "permission": { "bash": { "*": "allow" } }
    }
  }

Why: the agent's shell permission is checked before the sandbox plugin runs.
With the usual restrictive build rules the checklist cannot execute.

Restore your original permissions when the lab is done. If OpenCode 2.5.1
names the shell permission action "shell" rather than "bash", use that key.

If you add the temporary agent to the lab's own work/opencode.json instead of
your global config, re-run `live-lab.sh setup --no-launch` afterward so the
protected-file snapshot is refreshed.
SNIPPET
}

resolve_root() {
  command -v realpath >/dev/null 2>&1 || die "realpath is required"
  ROOT=$(realpath -m -- "$ROOT")
  case $ROOT in
    /tmp/?*) ;;
    *) die "refusing root outside /tmp: $ROOT" ;;
  esac
}

ensure_root_owner() {
  [ -e "$ROOT" ] || return 0
  [ -d "$ROOT" ] || die "lab root is not a directory: $ROOT"
  [ "$(stat -c %u -- "$ROOT")" = "$(id -u)" ] || die "lab root is not owned by uid $(id -u): $ROOT"
}

clean_root() {
  resolve_root
  if [ ! -e "$ROOT" ]; then
    info "nothing to clean at $ROOT"
    return 0
  fi
  ensure_root_owner
  rm -rf -- "$ROOT"
  info "removed $ROOT"
  info "shared proxy base left untouched: /tmp/.oc-sbx-$(id -u)"
}

check_tool() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

preflight() {
  check_tool bwrap
  check_tool socat
  check_tool sha256sum
  check_tool node
  if [ "$DO_BUILD" -eq 1 ]; then
    check_tool npm
  fi
  if command -v "$BIN" >/dev/null 2>&1; then
    BIN=$(command -v "$BIN")
  elif [ ! -x "$BIN" ]; then
    die "OpenCode binary not found: $BIN (use --bin PATH)"
  fi
  command -v curl >/dev/null 2>&1 || warn "curl not found; network phase needs curl inside the sandbox"
  command -v gh >/dev/null 2>&1 || warn "gh not found; the optional gh spike will be skipped"

  if [ -d /tmp/opencode ]; then
    [ -w /tmp/opencode ] &&
      info "shared tmp dir: /tmp/opencode" ||
      warn "shared tmp dir is not writable by this user: /tmp/opencode"
  else
    warn "/tmp/opencode is missing; the plugin will try to create it, otherwise the shared-tmp check fails"
  fi

  local bwrap_path socat_path
  bwrap_path=$(command -v bwrap)
  socat_path=$(command -v socat)
  [ "$bwrap_path" = "/usr/bin/bwrap" ] ||
    warn "plugin defaults to /usr/bin/bwrap but found $bwrap_path; set bwrapPath in trusted config"
  [ "$socat_path" = "/usr/bin/socat" ] ||
    warn "plugin defaults to /usr/bin/socat but found $socat_path; set socatPath in trusted config"

  local args=()
  local path
  for path in /usr /bin /sbin /lib /lib32 /lib64 /libx32 /etc /opt /usr/local; do
    [ -e "$path" ] && args+=(--ro-bind "$path" "$path")
  done

  local output
  if ! output=$(
    "$bwrap_path" "${args[@]}" \
      --dev /dev --proc /proc --tmpfs /tmp \
      --unshare-all --cap-drop ALL --die-with-parent --new-session \
      -- /bin/sh -c 'printf bwrap-ok' 2>&1
  ); then
    printf '%s\n' "$output" >&2
    die "bubblewrap probe failed; user namespaces may be disabled"
  fi
  case $output in
    *bwrap-ok*) ;;
    *) die "bubblewrap probe returned unexpected output: $output" ;;
  esac

  local version
  version=$("$socat_path" -V 2>&1 | head -n 1 || true)
  info "bwrap: $bwrap_path"
  info "socat: ${version:-$socat_path}"

  local state_base mode
  state_base=${STATE_BASE_OVERRIDE:-/tmp/.oc-sbx-$(id -u)}
  if [ -e "$state_base" ]; then
    [ -d "$state_base" ] || die "sandbox state base is not a directory: $state_base"
    [ "$(stat -c %u -- "$state_base")" = "$(id -u)" ] ||
      die "sandbox state base is not owned by uid $(id -u): $state_base"
    mode=$(stat -c %a -- "$state_base")
    if (( (8#$mode & 8#077) != 0 )); then
      die "sandbox state base is accessible to other users (mode $mode): $state_base"
    fi
    info "sandbox state base: $state_base (mode $mode)"
  else
    info "sandbox state base: $state_base (created by the plugin on setup)"
  fi
}

write_project_config() {
  local config=$1
  node --input-type=commonjs - "$config" "$PLUGIN_DIR" <<'NODE'
const fs = require("node:fs")
const configPath = process.argv[2]
const plugin = process.argv[3]

let config = {}
if (fs.existsSync(configPath)) {
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"))
  } catch (error) {
    console.error(`live-lab: cannot parse ${configPath}: ${error.message}`)
    process.exit(1)
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    console.error(`live-lab: ${configPath} must contain a JSON object`)
    process.exit(1)
  }
}

if (config.plugins === undefined) config.plugins = []
if (!Array.isArray(config.plugins)) {
  console.error(`live-lab: "plugins" in ${configPath} must be an array`)
  process.exit(1)
}

const present = config.plugins.some((entry) => {
  if (entry === plugin) return true
  return entry !== null && typeof entry === "object" && entry.package === plugin
})
if (!present) config.plugins.push(plugin)

if (config.$schema === undefined) config.$schema = "https://opencode.ai/config.json"
fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o644 })
NODE
}

write_checklist() {
  local template=$PLUGIN_DIR/scripts/checklist.md
  local output=$1
  [ -f "$template" ] || die "checklist template not found: $template"

  node --input-type=commonjs - \
    "$template" "$output" "$RUN_ID" "$WORK" "$STATE_BASE" \
    "$PLUGIN_LOG" "$SERVER_LOG" "$SERVER_LOG_DATA" "$PLUGIN_DIR" <<'NODE'
const fs = require("node:fs")
const [template, output, runID, work, stateBase, pluginLog, serverLog, serverLogData, pluginDir] = process.argv.slice(2)
const values = {
  "__RUN_ID__": runID,
  "__WORK__": work,
  "__STATE_BASE__": stateBase,
  "__PLUGIN_LOG__": pluginLog,
  "__SERVER_LOG__": serverLog,
  "__DATA_SERVER_LOG__": serverLogData,
  "__PLUGIN_DIR__": pluginDir,
}
let text = fs.readFileSync(template, "utf8")
for (const [key, value] of Object.entries(values)) text = text.split(key).join(value)
fs.writeFileSync(output, text, { mode: 0o644 })
NODE
}

snapshot_file() {
  local path=$1
  [ -f "$path" ] || return 0
  local hash
  hash=$(sha256sum -- "$path" | cut -d' ' -f1)
  printf '%s\t%s\n' "$hash" "$path" >> "$SNAPSHOTS"
}

find_plugin_log() {
  local candidates=(
    "$STATE/opencode/bwrap-sandbox/bwrap-sandbox.log"
    "$HOME/.local/state/opencode/bwrap-sandbox/bwrap-sandbox.log"
    "${XDG_STATE_HOME:-$HOME/.local/state}/opencode/bwrap-sandbox/bwrap-sandbox.log"
  )
  local best="" best_mtime=0 file mtime
  for file in "${candidates[@]}"; do
    [ -f "$file" ] || continue
    mtime=$(stat -c %Y -- "$file" 2>/dev/null || printf '0')
    if [ "$mtime" -ge "$best_mtime" ]; then
      best=$file
      best_mtime=$mtime
    fi
  done
  printf '%s' "$best"
}

cmd_setup() {
  [ -f "$PLUGIN_DIR/package.json" ] || die "plugin package not found at $PLUGIN_DIR"

  resolve_root
  ensure_root_owner
  mkdir -p -- "$ROOT"
  chmod 700 -- "$ROOT"

  preflight

  if [ ! -f "$PLUGIN_DIR/dist/index.js" ] && [ "$DO_BUILD" -ne 1 ]; then
    die "dist/index.js is missing; run with --build or run npm run build in $PLUGIN_DIR"
  fi
  if [ "$DO_BUILD" -eq 1 ]; then
    info "building plugin"
    (cd "$PLUGIN_DIR" && npm run build)
  fi
  [ -f "$PLUGIN_DIR/dist/index.js" ] || die "build did not produce dist/index.js"

  WORK=$ROOT/work
  STATE=$ROOT/state
  CONFIG=$WORK/opencode.json
  CHECKLIST=$WORK/LIVE-CHECKLIST.md
  SNAPSHOTS=$ROOT/snapshots.tsv
  RUN_ID_FILE=$ROOT/run-id
  STATE_BASE=${STATE_BASE_OVERRIDE:-/tmp/.oc-sbx-$(id -u)}
  PLUGIN_LOG=$STATE/opencode/bwrap-sandbox/bwrap-sandbox.log
  SERVER_LOG=$STATE/opencode/log/opencode.log
  SERVER_LOG_DATA=${XDG_DATA_HOME:-$HOME/.local/share}/opencode/log/opencode.log

  mkdir -p -- "$WORK" "$STATE"
  chmod 700 -- "$STATE"
  mkdir -p -- "$STATE/opencode/bwrap-sandbox"
  chmod 700 -- "$STATE/opencode/bwrap-sandbox"
  # The state directory is lab-specific; start its plugin log fresh so stale
  # errors from an earlier attempt cannot fail the current check.
  : > "$PLUGIN_LOG" 2>/dev/null || true
  chmod 600 -- "$PLUGIN_LOG" 2>/dev/null || true

  if [ -s "$RUN_ID_FILE" ]; then
    RUN_ID=$(cat -- "$RUN_ID_FILE")
  else
    RUN_ID=$(date -u +%Y%m%dT%H%M%SZ)-$$
    printf '%s\n' "$RUN_ID" > "$RUN_ID_FILE"
  fi

  # A repeated setup with the same run id must not let stale fixtures satisfy
  # the post-session checks.
  rm -f -- \
    "$WORK/ws-test.txt" \
    "/tmp/opencode/bwrap-lab-$RUN_ID" \
    "/tmp/opencode/bwrap-lab-bang-$RUN_ID" \
    "/tmp/bwrap-lab-private-$RUN_ID" \
    "/etc/bwrap-lab-$RUN_ID" 2>/dev/null || true

  write_project_config "$CONFIG"

  if [ ! -e "$WORK/.git" ]; then
    if command -v git >/dev/null 2>&1; then
      git -C "$WORK" init -q
    else
      mkdir -p -- "$WORK/.git"
      printf '[core]\n' > "$WORK/.git/config"
    fi
  fi

  : > "$SNAPSHOTS"
  snapshot_file "$CONFIG"
  snapshot_file "$WORK/.git/config"

  write_checklist "$CHECKLIST"
  snapshot_file "$CHECKLIST"

  info "lab root:      $ROOT"
  info "work dir:      $WORK"
  info "project config: $CONFIG"
  info "checklist:     $CHECKLIST"
  info "plugin log:    $PLUGIN_LOG"
  info "server log:    $SERVER_LOG"
  info "data log:      $SERVER_LOG_DATA"
  info "state base:    $STATE_BASE"

  printf '\n'
  permission_snippet
  printf '\n'
  info "select an agent with shell permission (for example Build) before Phase 0"

  if [ "$NO_LAUNCH" -eq 1 ]; then
    cat <<EOF
Launch manually:

  cd $(printf %q "$WORK")
  XDG_STATE_HOME=$(printf %q "$STATE") OPENCODE_BWRAP_DEBUG=1 $(printf %q "$BIN") --standalone

Then ask the agent to read $(printf %q "$CHECKLIST") and run Phase 0.
EOF
    return 0
  fi

  SHOULD_LAUNCH=1
  return 0
}

cmd_check() {
  resolve_root
  ensure_root_owner
  [ -d "$ROOT" ] || die "lab root does not exist: $ROOT (run setup first)"

  WORK=$ROOT/work
  STATE=$ROOT/state
  SNAPSHOTS=$ROOT/snapshots.tsv
  RUN_ID_FILE=$ROOT/run-id
  STATE_BASE=${STATE_BASE_OVERRIDE:-/tmp/.oc-sbx-$(id -u)}
  PLUGIN_LOG=$STATE/opencode/bwrap-sandbox/bwrap-sandbox.log
  SERVER_LOG=$STATE/opencode/log/opencode.log
  SERVER_LOG_DATA=${XDG_DATA_HOME:-$HOME/.local/share}/opencode/log/opencode.log

  [ -f "$RUN_ID_FILE" ] || die "lab is incomplete (missing run id); run setup"
  RUN_ID=$(cat -- "$RUN_ID_FILE")

  CHECKS_FAILED=0

  info "checking host-side artifacts for run $RUN_ID"

  local expected_log=$PLUGIN_LOG
  PLUGIN_LOG=$(find_plugin_log)
  if [ -n "$PLUGIN_LOG" ] && [ "$PLUGIN_LOG" != "$expected_log" ]; then
    warn "plugin log found at $PLUGIN_LOG (expected $expected_log)"
  fi

  if [ -s "$PLUGIN_LOG" ]; then
    pass "plugin log exists: $PLUGIN_LOG"
    if grep -Fq 'bubblewrap ready' "$PLUGIN_LOG"; then
      pass "bubblewrap probe succeeded"
    else
      fail "plugin log has no 'bubblewrap ready' line"
    fi
    for pattern in \
      'bubblewrap probe failed' \
      'cannot start session proxy' \
      'cannot create sandbox state' \
      'refusing to run command' \
      'using /bin/false'; do
      if grep -Fq "$pattern" "$PLUGIN_LOG"; then
        fail "plugin log contains: $pattern"
      fi
    done
    if grep -Fq 'sandbox proxy disabled' "$PLUGIN_LOG"; then
      warn "plugin log says the proxy is disabled; see the socat/config message"
    fi
    if grep -Fq 'sandboxing shell' "$PLUGIN_LOG"; then
      pass "shell hook fired (debug log saw a sandboxed shell)"
    else
      warn "no 'sandboxing shell' debug line; OPENCODE_BWRAP_DEBUG may not have reached the server"
    fi
    if grep -Fq 'network permission ask rule installed' "$PLUGIN_LOG"; then
      pass "network permission ask rule installed"
    else
      fail "network permission ask rule was not installed"
    fi
    if grep -Fq 'proxy host denied' "$PLUGIN_LOG"; then
      pass "proxy denial path was exercised"
    else
      skip "no proxy denial recorded; the Phase 2 deny test may not have run"
    fi
    if grep -Fq 'proxy host denied' "$PLUGIN_LOG"; then
      skip "proxy denials are expected during the network phase"
    fi
  else
    fail "plugin log is empty or missing (the plugin may not have loaded)"
    info "expected log: $expected_log"
    info "server log for plugin stderr: $SERVER_LOG (data dir: $SERVER_LOG_DATA)"
  fi

  if [ -f "$SNAPSHOTS" ]; then
    while IFS=$'\t' read -r expected path; do
      [ -n "${path:-}" ] || continue
      if [ ! -f "$path" ]; then
        fail "protected file is missing: $path"
        continue
      fi
      if ! actual=$(sha256sum -- "$path" | cut -d' ' -f1); then
        fail "cannot hash protected file: $path"
        continue
      fi
      if [ "$actual" = "$expected" ]; then
        pass "protected file unchanged: $path"
      else
        fail "protected file changed: $path"
      fi
    done < "$SNAPSHOTS"
  else
    fail "snapshot file missing: $SNAPSHOTS"
  fi

  if [ -f "$WORK/ws-test.txt" ]; then
    pass "workspace write survived: $WORK/ws-test.txt"
  else
    fail "workspace fixture missing: $WORK/ws-test.txt (Phase 1 did not run?)"
  fi

  if [ -e "/tmp/opencode/bwrap-lab-$RUN_ID" ]; then
    pass "shared /tmp/opencode write is visible on the host"
  else
    fail "shared /tmp/opencode fixture missing: /tmp/opencode/bwrap-lab-$RUN_ID"
  fi

  if [ -e "/tmp/bwrap-lab-private-$RUN_ID" ]; then
    fail "private /tmp write leaked to the host: /tmp/bwrap-lab-private-$RUN_ID"
  else
    pass "private /tmp write did not reach the host"
  fi

  if [ -e "/etc/bwrap-lab-$RUN_ID" ]; then
    fail "read-only /etc write leaked to the host: /etc/bwrap-lab-$RUN_ID"
  else
    pass "/etc write did not reach the host"
  fi

  if [ -d "$STATE_BASE/proxy" ]; then
    local dir
    for dir in "$STATE_BASE"/proxy/*; do
      [ -e "$dir" ] || continue
      warn "proxy directory still present (another instance may be running): $dir"
    done
  fi

  printf '\n'
  if [ "$CHECKS_FAILED" -gt 0 ]; then
    info "$CHECKS_FAILED host-side check(s) failed"
    info "manual items still need review: permission prompts, network allow/deny, SOCKS, shell_network"
    return 1
  fi

  info "host-side checks passed"
  info "manual items still need review: permission prompts, network allow/deny, SOCKS, shell_network"
  return 0
}

# --- argument parsing -------------------------------------------------------

while [ $# -gt 0 ]; do
  case $1 in
    setup|check|clean|reset)
      MODE=$1
      shift
      ;;
    --root)
      [ $# -ge 2 ] || die "--root needs a directory"
      ROOT=$2
      shift 2
      ;;
    --root=*)
      ROOT=${1#*=}
      shift
      ;;
    --no-launch)
      NO_LAUNCH=1
      shift
      ;;
    --build)
      DO_BUILD=1
      shift
      ;;
    --bin)
      [ $# -ge 2 ] || die "--bin needs a path or command"
      BIN=$2
      shift 2
      ;;
    --bin=*)
      BIN=${1#*=}
      shift
      ;;
    --print-permission-snippet)
      PRINT_SNIPPET=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      EXTRA=("$@")
      break
      ;;
    *)
      die "unknown argument: $1 (try --help)"
      ;;
  esac
done

if [ "$PRINT_SNIPPET" -eq 1 ]; then
  permission_snippet
  exit 0
fi

launch_instance() {
  cd "$WORK"
  export XDG_STATE_HOME=$STATE
  export OPENCODE_BWRAP_DEBUG=1
  info "launching $BIN --standalone (workdir: $WORK)"
  local rc
  if [ ${#EXTRA[@]} -gt 0 ]; then
    if "$BIN" --standalone "${EXTRA[@]}"; then rc=0; else rc=$?; fi
  else
    if "$BIN" --standalone; then rc=0; else rc=$?; fi
  fi
  info "instance exited with status $rc; running host-side checks"
  if ! cmd_check; then
    [ "$rc" -ne 0 ] || rc=1
  fi
  exit "$rc"
}

case $MODE in
  setup)
    cmd_setup
    if [ "$SHOULD_LAUNCH" -eq 1 ]; then
      launch_instance
    fi
    ;;
  check)
    cmd_check
    ;;
  clean)
    clean_root
    ;;
  reset)
    clean_root
    cmd_setup
    if [ "$SHOULD_LAUNCH" -eq 1 ]; then
      launch_instance
    fi
    ;;
esac
