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
