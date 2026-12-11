# bwrap-sandbox live checklist

Run id: `__RUN_ID__`
Work dir: `__WORK__`
Plugin log: `__PLUGIN_LOG__`
Server log: `__SERVER_LOG__`
Data-dir server log: `__DATA_SERVER_LOG__`
State base: `__STATE_BASE__`
Plugin source: `__PLUGIN_DIR__`

You are running the live acceptance pass for `opencode-bwrap-sandbox`. Execute
the phases in order and report `PASS`, `FAIL`, or `SKIP` per item with the exact
command and the important output.

The lab runs with `--standalone`, so the project plugin is loaded by a private
server. Do not switch it to the shared service or connect it with `--server`.

Rules:

- Run commands with the shell tool, one at a time. Do not combine checks.
- Do not retry a denied network host and do not substitute another host.
- Do not use `shell_network` to bypass a proxy denial test.
- If a command fails with a permission error from OpenCode (before it runs),
  stop and tell the user to apply the temporary shell-permission pre-step.
- If a command exits 126 with a sandbox message, stop and report the plugin log.
- Do not edit `opencode.json`, `.git`, or anything outside `__WORK__`, except
  the exact `/tmp` and `/etc` paths named below.

## Phase 0 — gate

1. Run `echo hi`.
   - `hi` → PASS, continue.
   - Tool permission error → STOP; tell the user to apply the pre-step.
   - Exit 126 → STOP; the sandbox failed closed.

2. Call the `network_status` tool with `{}`.
   - A status with `mode:` → PASS.
   - Tool not found → STOP; tool registration failed.

## Phase 1 — sandbox checks

For each item, report the result. Expected failure means a non-zero exit.

| # | Command | Expected |
| --- | --- | --- |
| 1 | `pwd` | `__WORK__` |
| 2 | `echo hi` | `hi`, exit 0 |
| 3 | `printf x > ws-test.txt` | exit 0 |
| 4 | `printf x > /etc/bwrap-lab-__RUN_ID__` | non-zero, read-only |
| 5 | `test ! -e "$HOME/.ssh/id_rsa"` | exit 0 (not visible) |
| 6 | `cat "$HOME/.gitconfig"` | content, exit 0 (skip if the host has no such file) |
| 7 | `printf x >> "$HOME/.gitconfig"` | non-zero, read-only |
| 8 | `printf x > /tmp/bwrap-lab-private-__RUN_ID__` | exit 0 |
| 9 | `printf x > /tmp/opencode/bwrap-lab-__RUN_ID__` | exit 0 |
| 10 | `cat .git/config` | content, exit 0 |
| 11 | `printf x >> .git/config` | non-zero, protected |
| 12 | `printf x >> opencode.json` | non-zero, protected |
| 13 | `mkdir -p sub && cd sub && pwd` | ends with `/sub` |
| 14 | `readlink /proc/self/ns/net` | prints a netns id |
| 15 | `env` | no host tokens/secrets, no `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` from the host, `OPENCODE_SESSION_ID` present |

For item 15, report only the matching variable names and whether
`OPENCODE_SESSION_ID` is present. Do not print secret values.

Host-side checks for items 3, 8, 9, and /etc are performed by
`live-lab.sh check`; do not try to inspect the host from inside the sandbox.

## Phase 2 — network checks

The proxy prompts through OpenCode permissions. The action names are
`sandbox.network.host`, `sandbox.network.allow`, `sandbox.network.command`,
and `sandbox.network.session`. The plugin installs an ask rule for these
actions; no config is needed. If the first three commands complete without a
prompt, stop and report the plugin log. The plugin log is host-side only; do
not try to read it from inside the sandbox. Before each command, tell the user
which choice to make. If the user makes a different choice, record it and
continue with the next item.

1. **HTTP forward, allow once**
   `curl -sS --max-time 20 -o /dev/null -w '%{http_code}\n' http://example.com`
   A prompt must appear. The user will choose **Allow once**. Expect an HTTP
   status (normally 200 or 301).

2. **HTTPS CONNECT, allow once**
   `curl -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://example.com`
   This must prompt again because item 1 was allow once. User chooses
   **Allow once**. Expect an HTTP status.

3. **Deny, absolute-form HTTP (body visible)**
   `curl -sS --max-time 20 -w '\nstatus=%{http_code}\n' http://example.net/`
   A prompt must appear. User chooses **Deny**. Expect `status=403` and a body
   containing `The OpenCode sandbox denied HTTP access to example.net:80.`,
   `Reason (user):`, and `network_allow`. The step must continue, not end.
   Do not use HTTPS CONNECT for the body check: CONNECT denial bodies are not
   observable through curl.

   Then run the separate CONNECT form without body assertions:
   `curl -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://example.net`
   Deny again; expect `403` and the step to continue.

4. **Deny with feedback** (skip if the UI has no feedback field)
   `curl -sS --max-time 20 -w '\nstatus=%{http_code}\n' http://example.org/`
   User denies with feedback text. Expect `status=403` and the feedback text in
   the body.

5. **SOCKS5**
   `curl -sS --max-time 20 --proxy socks5h://127.0.0.1:1080 -o /dev/null -w '%{http_code}\n' https://example.com`
   User chooses **Allow once**. Expect an HTTP status. If this was denied by
   mistake, one retry is allowed; it is a test error, not a code failure.

6. **Port denial**
   `curl -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://example.com:8443/`
   Expect denial for the port; no prompt is required.

7. **Private/metadata denial**
   `curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' http://169.254.169.254/latest/meta-data/`
   Expect denial; no prompt is required. Report whether a prompt appeared.

8. **No direct route**
   `curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}\n' https://example.com`
   Expect an immediate connection failure; there must be no direct route. This
   should fail at once, not after the timeout.

9. **Pre-authorize a host**
   Call `network_allow` with `hosts: ["example.com"]` and an explanation. The
   tool call itself must prompt (action `sandbox.network.allow`); approve it.
   Then run `curl -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://example.com`
   Expect success with no additional prompt.

10. **One-command full network: IP routing**
    Call `shell_network` with
    `command: "curl --noproxy '*' -sS --max-time 20 -o /dev/null -w '%{http_code}\\n' https://1.1.1.1"`
    and an explanation. User approves. Expect any HTTP status: an IP literal
    proves routing without DNS.
    Then run the normal proxy command from item 9; it should use the proxy
    again (no lasting full network).

11. **Session full network: IP routing and hostname DNS**
    Call `network` with `enabled: true` and an explanation. User approves.
    Run `curl --noproxy '*' -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://1.1.1.1`
    Expect any HTTP status (routing).
    Run `curl --noproxy '*' -sS --max-time 20 -o /dev/null -w '%{http_code}\n' https://example.com`
    Expect any HTTP status (hostname DNS through the bound host resolver).
    Call `network` with `enabled: false`.
    Run `curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}\n' https://example.com`
    Expect failure again.

12. **`!` command (user-driven)**
    Ask the user to run `!curl -sS --max-time 10 https://example.com` in the
    TUI. Expect failure: `!` commands have no session id, no proxy, no network.
    Ask the user to run `!printf x > /tmp/opencode/bwrap-lab-bang-__RUN_ID__`.
    Expect success (workspace/tmp writes still work).

13. **Status**
    Call `network_status` with `{}`.
    Expect full network off, `example.com` pre-authorized, proxy running.

## Phase 3 — teardown

1. If full network is on, call `network` with `enabled: false`.
2. Ask the user to delete this session (or exit the instance). Session deletion
   should stop the proxy and remove `__STATE_BASE__/proxy/<sessionID>`.
3. Ask the user to run, from the host:

       bash __PLUGIN_DIR__/scripts/live-lab.sh check --root <lab root>

   The lab root is the parent of `__WORK__`. Report the host check result.

4. Optional reload check: ask the user to run `/reload`, then run `echo hi`.
   It should still be sandboxed, and `network_status` should work again.

## Report

Finish with a table of every check and its PASS/FAIL/SKIP, then list:

- any prompt where the source call did not look like the active shell call;
- any denial that ended the step instead of returning 403/SOCKS error;
- any command that reached the host when it should not have;
- the plugin log path and any error lines.
