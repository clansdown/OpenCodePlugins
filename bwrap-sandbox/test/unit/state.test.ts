import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { sha256 } from "../../src/paths"
import { StateStore } from "../../src/state"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-state-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

function setup() {
  const root = tempDir()
  const workspace = join(root, "workspace")
  const home = join(root, "home")
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
  return new StateStore(config)
}

const SESSION = "ses_test_123"

describe("state store", () => {
  it("writes one-shot grants matched by command hash", async () => {
    const state = setup()
    await state.ensure()
    const command = "curl https://example.com"
    const grant = await state.writeCommandGrant(SESSION, command, "because")

    const entries = readdirSync(state.grantDir(SESSION))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.startsWith(`${sha256(command)}.`)).toBe(true)
    expect(grant.path.endsWith(entries[0]!)).toBe(true)
    await expect(state.hasCommandGrant(SESSION, command)).resolves.toBe(true)
  })

  it("removes grants for one command only", async () => {
    const state = setup()
    await state.ensure()
    await state.writeCommandGrant(SESSION, "one", "x")
    await state.writeCommandGrant(SESSION, "two", "x")
    await state.removeCommandGrants(SESSION, "one")

    expect(await state.hasCommandGrant(SESSION, "one")).toBe(false)
    expect(await state.hasCommandGrant(SESSION, "two")).toBe(true)
  })

  it("expires stale grants by TTL", async () => {
    const state = setup()
    await state.ensure()
    await state.writeCommandGrant(SESSION, "old", "x")
    const now = Date.now() + 60 * 60 * 1000
    await state.cleanupSessionGrants(SESSION, 1000, now)
    expect(await state.hasCommandGrant(SESSION, "old")).toBe(false)
  })

  it("round-trips the session full-network flag", async () => {
    const state = setup()
    await state.ensure()
    await expect(state.isSessionFull(SESSION)).resolves.toBe(false)
    await state.setSessionFull(SESSION, true, "testing")
    await expect(state.isSessionFull(SESSION)).resolves.toBe(true)
    await state.setSessionFull(SESSION, false)
    await expect(state.isSessionFull(SESSION)).resolves.toBe(false)
  })

  it("rejects invalid session ids", async () => {
    const state = setup()
    await expect(state.ensureSession("../escape")).rejects.toThrow()
    await expect(state.cleanupSession("../escape")).resolves.toBeUndefined()
  })
})
