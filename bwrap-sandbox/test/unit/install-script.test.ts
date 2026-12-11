import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { afterEach, describe, expect, it } from "vitest"

const pluginDir = realpathSync(resolve(process.cwd()))
const script = join(pluginDir, "scripts/install-global.sh")
const hasBash = spawnSync("bash", ["--version"], { encoding: "utf8" }).status === 0
const hasDist = existsSync(join(pluginDir, "dist/index.js"))

const roots: string[] = []

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "bwrap-install-test-"))
  roots.push(root)
  return root
}

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, ...env },
  })
}

function writeFakeNpm(binDir: string, installBody: string) {
  mkdirSync(binDir, { recursive: true })
  writeFileSync(
    join(binDir, "npm"),
    `#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "install" ]; then
${installBody}
  exit 0
fi
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "build" ]; then
  exit 0
fi
echo "fake npm: unexpected args: $*" >&2
exit 1
`,
    { mode: 0o755 },
  )
}

const workingNpm = `  mkdir -p node_modules/@opencode/plugin
  printf '%s\\n' '{"name":"@opencode/plugin","version":"2.5.1","type":"module","exports":{".":"./index.js"}}' > node_modules/@opencode/plugin/package.json
  printf '%s\\n' 'export const Plugin = { define: (definition) => definition }' > node_modules/@opencode/plugin/index.js`

function installEnv(root: string, binDir: string): NodeJS.ProcessEnv {
  return {
    HOME: join(root, "home"),
    XDG_STATE_HOME: join(root, "state"),
    BWRAP_LAB_ROOT: join(root, "no-lab"),
    PATH: `${binDir}:${process.env.PATH ?? ""}`,
  }
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

describe.skipIf(!hasBash)("install-global.sh", () => {
  it("parses as valid bash", () => {
    const result = spawnSync("bash", ["-n", script], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
  })

  it("prints help", () => {
    const result = run(["--help"])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("--config-dir")
    expect(result.stdout).toContain("--uninstall")
  })

  it("refuses a destination inside the source tree", () => {
    const result = run(["--config-dir", pluginDir, "--no-build", "--dry-run"])
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain("inside the source tree")
  })

  it("prints a dry run without creating the config directory", () => {
    const root = tempRoot()
    const config = join(root, "config")
    const result = run(["--config-dir", config, "--no-build", "--dry-run"])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`destination: ${config}/plugins/bwrap-sandbox`)
    expect(result.stdout).toContain("would stage the plugin")
    expect(existsSync(config)).toBe(false)
  })

  it("honors OPENCODE_CONFIG_DIR", () => {
    const root = tempRoot()
    const config = join(root, "env-config")
    const result = run(["--no-build", "--dry-run"], { OPENCODE_CONFIG_DIR: config, HOME: root })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`destination: ${config}/plugins/bwrap-sandbox`)
    expect(existsSync(config)).toBe(false)
  })

  it.skipIf(!hasDist)("installs, reinstalls, and uninstalls a self-contained copy", () => {
    const root = tempRoot()
    const config = join(root, "config")
    const bin = join(root, "bin")
    writeFakeNpm(bin, workingNpm)
    const env = installEnv(root, bin)
    const dest = join(config, "plugins/bwrap-sandbox")

    const first = run(["--config-dir", config, "--no-build"], env)
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0)
    expect(existsSync(join(dest, "package.json"))).toBe(true)
    expect(existsSync(join(dest, "dist/index.js"))).toBe(true)
    expect(existsSync(join(dest, "node_modules/@opencode/plugin/index.js"))).toBe(true)
    expect(existsSync(join(dest, "src"))).toBe(false)
    expect(existsSync(join(dest, "test"))).toBe(false)
    expect(readdirSync(config).filter((entry) => entry.startsWith(".bwrap-sandbox-"))).toEqual([])

    writeFileSync(join(dest, "marker.txt"), "first")

    const second = run(["--config-dir", config, "--no-build"], env)
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0)
    expect(existsSync(join(dest, "marker.txt"))).toBe(false)
    expect(readdirSync(config).filter((entry) => entry.startsWith(".bwrap-sandbox-"))).toEqual([])

    const uninstall = run(["--config-dir", config, "--uninstall"], env)
    expect(uninstall.status, uninstall.stderr).toBe(0)
    expect(existsSync(dest)).toBe(false)
    expect(existsSync(config)).toBe(true)
  })

  it.skipIf(!hasDist)("replaces a symlink without touching its target", () => {
    const root = tempRoot()
    const config = join(root, "config")
    const bin = join(root, "bin")
    const target = join(root, "target")
    const plugins = join(config, "plugins")
    const dest = join(plugins, "bwrap-sandbox")
    writeFakeNpm(bin, workingNpm)
    mkdirSync(target, { recursive: true })
    writeFileSync(join(target, "marker.txt"), "target")
    mkdirSync(plugins, { recursive: true })
    symlinkSync(target, dest)

    const result = run(["--config-dir", config, "--no-build"], installEnv(root, bin))
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    expect(lstatSync(dest).isSymbolicLink()).toBe(false)
    expect(existsSync(join(dest, "marker.txt"))).toBe(false)
    expect(readFileSync(join(target, "marker.txt"), "utf8")).toBe("target")
  })

  it.skipIf(!hasDist)("refuses a non-directory destination unless forced", () => {
    const root = tempRoot()
    const config = join(root, "config")
    const bin = join(root, "bin")
    const plugins = join(config, "plugins")
    const dest = join(plugins, "bwrap-sandbox")
    writeFakeNpm(bin, workingNpm)
    mkdirSync(plugins, { recursive: true })
    writeFileSync(dest, "not a directory")
    const env = installEnv(root, bin)

    const refused = run(["--config-dir", config, "--no-build"], env)
    expect(refused.status).not.toBe(0)
    expect(`${refused.stdout}${refused.stderr}`).toContain("not a directory")

    const forced = run(["--config-dir", config, "--no-build", "--force"], env)
    expect(forced.status, `${forced.stdout}\n${forced.stderr}`).toBe(0)
    expect(existsSync(join(dest, "dist/index.js"))).toBe(true)
  })

  it.skipIf(!hasDist)("leaves the previous install intact when npm fails", () => {
    const root = tempRoot()
    const config = join(root, "config")
    const bin = join(root, "bin")
    const dest = join(config, "plugins/bwrap-sandbox")
    writeFakeNpm(bin, workingNpm)
    const env = installEnv(root, bin)

    const first = run(["--config-dir", config, "--no-build"], env)
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0)
    writeFileSync(join(dest, "marker.txt"), "keep")

    writeFakeNpm(bin, "  echo 'install failed' >&2\n  exit 1")
    const failed = run(["--config-dir", config, "--no-build"], env)
    expect(failed.status).not.toBe(0)
    expect(existsSync(join(dest, "marker.txt"))).toBe(true)
    expect(readdirSync(config).filter((entry) => entry.startsWith(".bwrap-sandbox-"))).toEqual([])
  })
})
