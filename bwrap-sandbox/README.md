# opencode-bwrap-sandbox

An OpenCode V2 plugin that runs every shell command inside
[bubblewrap](https://github.com/containers/bubblewrap). Linux only.

- Workspace is read-write; the rest of the system is a read-only allowlist.
- `$HOME` is a synthetic tmpfs with selected real home paths mounted read-only.
- No direct network. HTTP, HTTPS, and SOCKS traffic goes through a per-session
  proxy with permission prompts.
- Full network is available only through an explicit grant.
- Any setup failure is fail-closed: commands exit 126 instead of running on the
  host.

## Requirements

- OpenCode V2 `2.5.1` (`@opencode/plugin` `2.5.1`)
- Linux with working unprivileged user namespaces
- `bubblewrap` (`bwrap`) and `socat` on the host
- `sha256sum` for one-shot full-network grants
- Node 22+

`bwrap` and `socat` are runtime system dependencies of the host, not npm
dependencies of the plugin.

## Install

Build the package:

```sh
cd bwrap-sandbox
npm install
npm run build
```

Then add the built directory to the global OpenCode config:

```json
{
  "plugins": ["./bwrap-sandbox"]
}
```

The plugin is loaded by directory through its `package.json` `exports` map
(`.` -> `dist/index.js`). Use an absolute path or a path relative to the config
file.

## What runs where

Every `Shell.create` invocation -- agent shell tool, `!` commands, terminal,
API shell, automations -- gets `event.shell` replaced with a generated shim.

| Caller | Network |
| --- | --- |
| Agent shell tool | per-session HTTP/SOCKS proxy |
| Agent shell with `shell_network` | full host network, one exact command |
| Agent shell with `network(true)` | full host network until disabled |
| `!`, terminal, API shell, automation | none |

The shim reads `OPENCODE_SESSION_ID`, which OpenCode sets for agent shell
calls. Calls without it get no proxy and no network.

## Mounts

- Read-only: `/usr`, `/bin`, `/sbin`, `/lib`, `/lib64`, `/etc`, `/opt`,
  `/usr/local`, `/nix`, `/snap`, `/sys` where present.
- `/etc/opencode` is masked with an empty tmpfs.
- `/dev`, `/proc`.
- Private tmpfs `/tmp` and `/run`.
- Synthetic tmpfs `$HOME`, then discovered read-only home paths:
  `~/.gitconfig`, `~/.config/git`, `~/.config/gh`, `~/.local/bin`,
  `~/.local/lib`, toolchain directories (`~/.cargo/bin`, `~/.rustup`, `~/.nvm`,
  `~/.pyenv`, `~/.asdf`, `~/.mise`, `~/.volta`, `~/.bun`, `go/bin`, pip/uv
  config), and more. Credential paths such as `~/.ssh`, `~/.aws`, `~/.kube`,
  `~/.gnupg`, `~/.netrc`, and `~/.config/opencode` are always excluded.
- Workspace read-write.
- Protected workspace paths read-only after the workspace bind: `.git`,
  `.opencode`, `opencode.json`, `opencode.jsonc`.
- `/tmp/opencode` bind-mounted read-write from the host; plugin caches live in
  `/tmp/opencode/bwrap-cache/<workspace-hash>` (mode 0700).
- The session proxy directory is read-only bind-mounted at
  `/tmp/.opencode-proxy`.

Flags: `--unshare-all`, `--cap-drop ALL`, `--die-with-parent`,
`--new-session`. Full-network mode adds `--share-net`. No seccomp in v1.

## Tools

| Tool | Purpose | Permission action |
| --- | --- | --- |
| `shell_network` | Run one command with full host network | `sandbox.network.command` |
| `network_allow` | Pre-authorize hosts for the session proxy | `sandbox.network.allow` |
| `network` | Enable/disable full network for the session | `sandbox.network.session` |
| `network_status` | Report the current network state | none |

The proxy asks with action `sandbox.network.host` for hosts that were not
pre-authorized. Host rules are exact, `*.suffix` (subdomains only), or `*`.
Private, loopback, link-local, multicast, and metadata addresses are always
blocked, even with `*`.

Proxy ports default to 80 and 443. Other ports require full network.

## Configuration

The plugin never reads project config for security-widening fields. Trusted
config is read, in increasing precedence, from:

1. `~/.config/opencode/bwrap-sandbox.json`
2. `$XDG_CONFIG_HOME/opencode/bwrap-sandbox.json`
3. `$OPENCODE_CONFIG_DIR/bwrap-sandbox.json`
4. `/etc/opencode/bwrap-sandbox.json` (root-owned system cap)

Example:

```json
{
  "network": {
    "mode": "proxy",
    "initialHosts": ["registry.npmjs.org", "*.github.com"],
    "allowedPorts": [80, 443]
  },
  "homeReadOnlyPaths": ["/home/me/work/tools/bin"],
  "passEnv": ["EDITOR"],
  "protectMissingPaths": "warn",
  "proxy": { "httpPort": 3128, "socksPort": 1080 },
  "limits": {
    "maxConnectionsPerSession": 64,
    "maxHeaderBytes": 65536,
    "idleTimeoutMs": 300000,
    "dnsTimeoutMs": 5000,
    "connectTimeoutMs": 10000
  }
}
```

Plugin options may only tighten: paths, hosts, and ports cannot be widened
per project. `enabled: false` turns the plugin off; the only other
honored option is a stricter `protectMissingPaths`.

`protectMissingPaths`:

- `"warn"` (default): missing protected paths are skipped and logged.
- `"create"`: create empty markers so the sandbox cannot create them.
- `"fail"`: refuse to start, leaving commands fail-closed.

## Design notes and deviations from the plan

- **`shell_network` spawns the shim directly.** The plan called for
  `context.tool.call("shell", ...)`. Promise-plugin tool contexts expose the
  Effect-based nested-call API, whose effects need the host fiber context; a
  Promise plugin cannot run them without reaching into that runtime. The tool
  instead writes the same one-shot grant and spawns the sandbox shim with the
  session id, which selects the full-network path. Sandbox, grant, and
  permission semantics are unchanged; the command runs outside the shell tool's
  transcript entry.
- **Proxy host grants are session-scoped.** `permission.assert` saves
  `save: ["<sessionID>:<host>"]`; "always" relies on the saved rule. A plain
  "once" allow is not cached in the plugin's host set.
- **Host inheritance** copies only explicit pre-authorized hosts between live
  session proxies, never saved "always" rules.
- **Unverified runtime spikes:** proxy permission prompt/denial behavior in a
  real session, `gh` through the proxy with read-only config, and the effective
  built-in shell tool id used for description updates. These need a live
  OpenCode session.

## Failure behavior

- `bwrap` missing or unusable: shim exits 126.
- `socat` missing: proxy disabled; shell commands get no network, full grants
  still work.
- State directory unwritable: setup logs; shims fall back to a `/bin/false`
  fail-closed shell.
- Proxy permission denial: HTTP `403` with an explanation body and
  `X-OpenCode-Sandbox-Denied: 1`; SOCKS reply `0x02`.
- Proxy DNS/connect errors: HTTP `502`/`504`; SOCKS `0x04`/`0x05`.

## Testing

```sh
npm run type-check
npm run test
```

Integration tests run real `bwrap` sandboxes and are skipped when bubblewrap is
not usable. The suite covers workspace writes, `/etc` read-only, private home
hiding, read-only home files, private `/tmp`, shared `/tmp/opencode`, working
directory handling, protected paths, and the generated shim consuming a
one-shot grant.

## Live lab

`scripts/live-lab.sh` builds a disposable lab under `/tmp/bwrap-live` (or
`--root DIR`) and runs the parts of the live checklist that do not need a TUI
decision. It never edits global OpenCode config.

```sh
bash scripts/live-lab.sh setup          # create, preflight, launch
bash scripts/live-lab.sh setup --build  # build the plugin first
bash scripts/live-lab.sh setup --no-launch
bash scripts/live-lab.sh check          # verify host-side artifacts
bash scripts/live-lab.sh clean
bash scripts/live-lab.sh reset
```

Or through npm: `npm run lab -- setup`, `npm run lab:check -- --root DIR`.
Pass `--bin /absolute/path/to/opencode2` if the binary is not on `PATH`.
The lab always launches with `--standalone`.

What `setup` does:

1. Guard the root (must be under `/tmp`, owned by you).
2. Require `dist/index.js` or build with `--build`.
3. Create `work/` and an isolated `state/`.
4. Add the plugin by absolute path to `work/opencode.json`. This is a
   **project** config loaded by the lab's private server, so your global config,
   provider auth, and shared service are untouched.
5. `git init` the workdir if needed, then snapshot `opencode.json`,
   `.git/config`, and the checklist so `check` can prove they were not modified.
6. Preflight `bwrap` user namespaces, `socat`, `sha256sum`, `/tmp/opencode`,
   and the ownership/mode of `/tmp/.oc-sbx-$(id -u)`.
7. Write `work/LIVE-CHECKLIST.md` with the run id substituted.
8. Launch `opencode --standalone` with `OPENCODE_BWRAP_DEBUG=1` and
   `XDG_STATE_HOME=.../state`, then run `check` when it exits. A private
   standalone server keeps the project plugin, state directory, and debug
   logging out of your shared background service.

### Permission pre-step

Your agent's shell permission is checked **before** the plugin sees the
command. A restrictive `build` agent (`bash: { "*": "deny" }`) makes the
checklist unrunnable. Before Phase 1, temporarily allow shell commands on the
agent you will use:

```jsonc
"permission": {
  "bash": { "*": "allow" }
}
```

`bash scripts/live-lab.sh --print-permission-snippet` prints this block and a
temporary-agent variant. Restore your permissions afterwards. If OpenCode
2.5.1 names the action `shell` instead of `bash`, use that key.

### Running the checklist

In the lab instance, select an agent with shell permission and ask it to read
`work/LIVE-CHECKLIST.md` and run Phase 0. The checklist has three phases:

- **Phase 0**: gate on `echo hi` and `network_status`.
- **Phase 1**: non-interactive sandbox checks (workspace, `/etc`, private home,
  read-only home, private `/tmp`, shared `/tmp/opencode`, protected paths,
  environment, cwd).
- **Phase 2**: network checks where **you** choose Allow/Deny: HTTP forward,
  HTTPS CONNECT, denials, SOCKS, port and metadata blocks, no-direct-route,
  `network_allow`, `shell_network`, session `network` on/off, `!` commands.
- **Phase 3**: teardown, session deletion, and the host `check`.

`check` verifies the plugin log has `bubblewrap ready` and no probe/proxy/
fail-closed errors, protected-file hashes, the expected fixtures, and that the
private `/tmp` and `/etc` writes did not reach the host. It also reports
leftover proxy directories.

The lab cannot verify prompt attribution or your allow/deny choices; those are
the manual spikes. It also does not verify the `gh` proxy behavior unless you
run the optional `gh` steps yourself.

### Recovery

If every shell exits 126, the sandbox is failing closed. Remove the plugin entry
from `work/opencode.json` with the file tools (they are not sandboxed), reload,
and inspect:

- `state/opencode/bwrap-sandbox/bwrap-sandbox.log` (plugin log);
- `state/opencode/log/opencode.log` (standalone server log);
- `~/.local/share/opencode/log/opencode.log` (server log, if used);
- `/tmp/.oc-sbx-$(id -u)` ownership and mode (must be yours, `0700`).

## Limitations

- File tools, MCP, LSP, and formatters are not sandboxed.
- Missing protected paths can be created by the sandbox unless
  `protectMissingPaths` is `"create"` or `"fail"`.
- Hardlinks to protected files and nested repositories/submodules are not
  detected.
- `/tmp/opencode` is writable by the sandbox; symlinks there may be followed by
  host tools.
- The proxy is HTTP(S)/SOCKS only. SSH, raw TCP, and UDP need full network.
- Full network grants bypass all host filtering.
- Allowed hosts can still be used for exfiltration by design.
- A blanket permission `allow` (`sandbox.network.*`) auto-approves proxy
  prompts.
