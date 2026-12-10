import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { createLogger } from "../../src/log"
import { renderBootstrap, renderShim, ShimManager, shellQuote } from "../../src/shim"
import { mkdirSync } from "node:fs"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-shim-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

function config() {
  const root = tempDir()
  const workspace = join(root, "workspace")
  const home = join(root, "home")
  mkdirSync(workspace, { recursive: true })
  mkdirSync(home, { recursive: true })
  return buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
}

describe("shim rendering", () => {
  it("quotes shell arguments", () => {
    expect(shellQuote("plain")).toBe("'plain'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })

  it("contains all three network modes", () => {
    const shim = renderShim(config(), "/bin/bash", ["--ro-bind", "/usr", "/usr"])
    expect(shim.startsWith("#!/bin/sh")).toBe(true)
    expect(shim).toContain("--unshare-all --share-net")
    expect(shim).toContain("--ro-bind \"$PROXY_DIR\"")
    expect(shim).toContain("sha256sum")
    expect(shim).toContain("exec \"$BWRAP\"")
    expect(shim).toContain("'--ro-bind' \\")
    expect(shim).toContain("'/usr' \\")
    expect(shim).toContain("\"$REAL_SHELL\" \"$@\"")
    expect(shim).toContain("run_bwrap --chdir \"$CWD\"")
  })

  it("exports proxy variables inside the namespace", () => {
    const bootstrap = renderBootstrap(config())
    expect(bootstrap).toContain("TCP-LISTEN:3128")
    expect(bootstrap).toContain("TCP-LISTEN:1080")
    expect(bootstrap).toContain("HTTP_PROXY")
    expect(bootstrap).toContain("ALL_PROXY")
    expect(bootstrap).toContain("exec \"$@\"")
  })
})

describe("shim manager", () => {
  it("writes an executable shim and reuses it", () => {
    const cfg = config()
    const logger = createLogger()
    mkdirSync(cfg.shimDir, { recursive: true })
    const manager = new ShimManager(cfg, logger, true, ["--ro-bind", "/usr", "/usr"])
    const first = manager.ensureShim("/bin/sh")
    const second = manager.ensureShim("/bin/sh")
    expect(first).toBe(second)
    expect(statSync(first).mode & 0o777).toBe(0o700)
    expect(readFileSync(first, "utf8")).toContain("REAL_SHELL='/bin/sh'")
  })

  it("fails closed when the probe failed", () => {
    const cfg = config()
    mkdirSync(cfg.shimDir, { recursive: true })
    const manager = new ShimManager(cfg, createLogger(), false, [])
    const path = manager.ensureShim("/bin/sh")
    const script = readFileSync(path, "utf8")
    expect(script).toContain("refusing to run command")
    expect(script).toContain("exit 126")
  })

  it("fails closed for an unknown shell", () => {
    const cfg = config()
    mkdirSync(cfg.shimDir, { recursive: true })
    const manager = new ShimManager(cfg, createLogger(), true, [])
    const path = manager.ensureShim("definitely-not-a-shell")
    expect(readFileSync(path, "utf8")).toContain("exit 126")
  })
})
