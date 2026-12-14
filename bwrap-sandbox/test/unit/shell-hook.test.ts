import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { registerShellHook } from "../../src/hooks/shell"
import { createLogger } from "../../src/log"
import { buildCwdRoots, buildMountProfile, mountArgs } from "../../src/mounts"
import { ShimManager } from "../../src/shim"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-hook-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

type ShellEvent = {
  command: string
  cwd: string
  timeout: number
  shell: string
  env: Record<string, string | undefined>
}

describe("shell hook", () => {
  it("fails closed with a clear message when cwd is outside the sandbox", async () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const outside = join(root, "outside")
    const sharedTmp = join(root, "shared-tmp")
    for (const dir of [workspace, home, outside, sharedTmp]) mkdirSync(dir, { recursive: true })

    const config = buildDefaultConfig({
      projectDirectory: workspace,
      projectCanonical: workspace,
      home,
      tmpDir: sharedTmp,
    })
    config.cacheDir = join(sharedTmp, "cache")
    config.stateDir = join(root, "state")
    config.shimDir = join(config.stateDir, "shims")
    const profile = buildMountProfile(config, [])
    const cwdRoots = buildCwdRoots(profile)
    const shims = new ShimManager(config, createLogger(), true, mountArgs(profile))

    let callback: ((event: ShellEvent) => void) | undefined
    const ctx = {
      shell: {
        hook: async (_name: string, cb: (event: ShellEvent) => void) => {
          callback = cb
          return { dispose: async () => {} }
        },
      },
    } as never
    await registerShellHook(ctx, { config, logger: createLogger(), shims, cwdRoots })

    const inside: ShellEvent = { command: "true", cwd: workspace, timeout: 1000, shell: "/bin/sh", env: {} }
    callback!(inside)
    expect(readFileSync(inside.shell, "utf8")).toContain(`--bind`)

    const rejected: ShellEvent = { command: "true", cwd: outside, timeout: 1000, shell: "/bin/sh", env: {} }
    callback!(rejected)
    expect(readFileSync(rejected.shell, "utf8")).toContain("outside the sandbox mounts")
    expect(readFileSync(rejected.shell, "utf8")).toContain("exit 126")
    expect(rejected.env.HOME).toBe(config.home)
  })
})
