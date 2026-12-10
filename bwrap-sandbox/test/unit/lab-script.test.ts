import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { afterEach, describe, expect, it } from "vitest"

const pluginDir = realpathSync(resolve(process.cwd()))
const script = join(pluginDir, "scripts/live-lab.sh")
const hasBash = spawnSync("bash", ["--version"], { encoding: "utf8" }).status === 0
const hasBwrap = spawnSync("bwrap", ["--version"], { encoding: "utf8" }).status === 0
const hasDist = existsSync(join(pluginDir, "dist/index.js"))

const roots: string[] = []

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "bwrap-lab-test-"))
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

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

describe.skipIf(!hasBash)("live-lab.sh", () => {
  it("parses as valid bash", () => {
    const result = spawnSync("bash", ["-n", script], { encoding: "utf8" })
    expect(result.status, result.stderr).toBe(0)
  })

  it("prints the permission pre-step", () => {
    const result = run(["--print-permission-snippet"])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('"bash": { "*": "allow" }')
    expect(result.stdout).toContain("Restore your original permissions")
  })

  it("prints help", () => {
    const result = run(["--help"])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("setup|check|clean|reset")
  })

  it("refuses a lab root outside /tmp", () => {
    const result = run(["clean", "--root", "/var/tmp/bwrap-lab-not-allowed"])
    expect(result.status).not.toBe(0)
    expect(`${result.stdout}${result.stderr}`).toContain("outside /tmp")
  })

  it.skipIf(!hasBwrap || !hasDist)("sets up idempotently, checks, and cleans", () => {
    const root = tempRoot()
    const stateBase = join(root, "state-base")
    const home = join(root, "home")
    mkdirSync(stateBase, { mode: 0o700 })
    mkdirSync(home, { recursive: true })

    const env = {
      BWRAP_LAB_STATE_BASE: stateBase,
      HOME: home,
      XDG_STATE_HOME: stateBase,
      XDG_DATA_HOME: join(home, "data"),
    }
    const first = run(["setup", "--no-launch", "--root", root, "--bin", "/bin/true"], env)
    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0)

    const configPath = join(root, "work/opencode.json")
    const checklistPath = join(root, "work/LIVE-CHECKLIST.md")
    expect(existsSync(configPath)).toBe(true)
    expect(existsSync(checklistPath)).toBe(true)
    expect(readFileSync(checklistPath, "utf8")).not.toMatch(/__[A-Z_]+__/)

    const config = JSON.parse(readFileSync(configPath, "utf8"))
    expect(Array.isArray(config.plugins)).toBe(true)
    expect(config.plugins.filter((entry: unknown) => entry === pluginDir)).toHaveLength(1)

    const pluginState = join(root, "state/opencode/bwrap-sandbox")
    expect(statSync(pluginState).mode & 0o777).toBe(0o700)
    expect(statSync(join(pluginState, "bwrap-sandbox.log")).mode & 0o777).toBe(0o600)

    const second = run(["setup", "--no-launch", "--root", root, "--bin", "/bin/true"], env)
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0)
    const configAgain = JSON.parse(readFileSync(configPath, "utf8"))
    expect(configAgain.plugins.filter((entry: unknown) => entry === pluginDir)).toHaveLength(1)

    const check = run(["check", "--root", root], env)
    expect(check.status).not.toBe(0)
    const output = `${check.stdout}${check.stderr}`
    expect(output).toContain("plugin log is empty or missing")
    expect(output).toContain("workspace fixture missing")

    const clean = run(["clean", "--root", root], env)
    expect(clean.status, clean.stderr).toBe(0)
    expect(existsSync(root)).toBe(false)
  })

  it.skipIf(!hasBwrap || !hasDist)("launches with --standalone and checks on exit", () => {
    const root = tempRoot()
    const stateBase = join(root, "state-base")
    const home = join(root, "home")
    mkdirSync(stateBase, { mode: 0o700 })
    mkdirSync(home, { recursive: true })

    const result = run(["setup", "--root", root, "--bin", "/bin/true"], {
      BWRAP_LAB_STATE_BASE: stateBase,
      HOME: home,
      XDG_STATE_HOME: stateBase,
      XDG_DATA_HOME: join(home, "data"),
    })

    expect(result.status).not.toBe(0)
    const output = `${result.stdout}${result.stderr}`
    expect(output).toContain("launching /bin/true --standalone")
    expect(output).toContain("instance exited with status 0")
    expect(output).toContain("plugin log is empty or missing")
  })
})
