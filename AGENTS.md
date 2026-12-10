# AGENTS.md

Repository of OpenCode plugins. One folder per plugin (e.g. `my-plugin/` with its own
`package.json`), V2 only, npm.

## Target V2, not V1

- Import from `@opencode/plugin` (currently `2.5.1`, matching the installed
  `opencode2` v2.5.1). **Do not use `@opencode-ai/plugin`** — that is the V1 package.
  V1 plugin functions do not run in V2, and renaming a config entry is not enough.
- The global `~/.config/opencode` still installs `@opencode-ai/plugin` (V1). Don't copy
  patterns from it.
- Pin `@opencode/plugin` to a version compatible with the OpenCode release you target.

## Entrypoint

V2 plugins default-export a definition; initialization and all registrations happen in
`setup`:

```ts
import { Plugin } from "@opencode/plugin"

export default Plugin.define({
  id: "vendor.name", // stable; also scopes ctx.storage
  async setup(ctx) {
    // register hooks/transforms/tools here
    return () => {} // optional cleanup
  },
})
```

- `setup` may return a cleanup function; use it for timers, sockets, subprocesses, and
  event subscriptions (`AbortController`).
- Hooks are per-domain, not a returned object: `ctx.tool.hook("execute.before", ...)`,
  `ctx.shell.hook("create.before", ...)`, `ctx.session.hook("prompt" | "context" | ...)`.
- Tools are registered with `ctx.tool.transform((editor) => editor.add({...}))` using JSON
  Schema input; the executor returns `{ content }`.
- Transforms are synchronous, cheap, replayable state edits. No one-time side effects;
  load external data before the transform and call `ctx.<domain>.reload()` when that data
  changes.
- Persistent state belongs in `ctx.storage` (JSON, scoped to the plugin `id`), not ad-hoc
  files.

## Package shape

- `"type": "module"`; `exports` maps parts: `.` (server), `./tui`, `./rpc`.
- A local plugin directory loads parts through `package.json` `exports`; without it,
  it falls back to root files `server|index`, `tui`, `rpc` (`.ts/.tsx/.js`).
- TUI-only plugins go in `cli.json`; server plugins go in `opencode.json` `plugins`.

## Local testing

- Plugins in `.opencode/plugins/<id>/` auto-load. Other locations must be added to
  `opencode.json` `plugins`; configured local paths must be **directories** (a
  `./plugin/local.ts` file is skipped).
- Use the object form to pass options: `{ "package": "./my-plugin", "options": {...} }`,
  read via `ctx.options` in `setup`.
- Config changes reload live; use `/reload` for a full reload. Verify the plugin id is
  active, exercise each hook/tool, and confirm cleanup runs on unload.
- Runtime errors land in `~/.local/share/opencode/log/opencode.log` (`role=server`).

## Environment

- Use `npm`. `bun` is not installed; the global `bun.lock` is not a signal to use bun.
