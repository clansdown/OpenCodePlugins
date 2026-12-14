import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { createLogger } from "../../src/log"
import { renderBootstrap, renderShim, ShimManager, shellQuote } from "../../src/shim"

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

  it("discovers the host resolver only in the full-network branch", () => {
    const shim = renderShim(config(), "/bin/bash", [])
    expect(shim).toContain("READLINK='/usr/bin/readlink'")
    expect(shim).toContain('RESOLV="$("$READLINK" -f /etc/resolv.conf')
    expect(shim).toContain('--ro-bind "$RESOLV" "$RESOLV"')

    // The resolver bind must not leak into the proxy or none branches.
    expect(shim.match(/--ro-bind "\$RESOLV"/g)).toHaveLength(1)
    const [, proxyAndNone] = shim.split('if [ "$PROXY" = 1 ]; then')
    expect(proxyAndNone).toBeDefined()
    expect(proxyAndNone).not.toContain("RESOLV")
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

  it("namespaces shims by workspace when locations share a state directory", () => {
    const root = tempDir()
    const stateDir = join(root, "state")
    const workspaceA = join(root, "workspace-a")
    const workspaceB = join(root, "workspace-b")
    const home = join(root, "home")
    for (const dir of [workspaceA, workspaceB, home]) mkdirSync(dir, { recursive: true })

    const cfgA = buildDefaultConfig({ projectDirectory: workspaceA, projectCanonical: workspaceA, home })
    const cfgB = buildDefaultConfig({ projectDirectory: workspaceB, projectCanonical: workspaceB, home })
    for (const cfg of [cfgA, cfgB]) {
      cfg.stateDir = stateDir
      cfg.shimDir = join(stateDir, "shims")
    }

    const mountsA = ["--bind", workspaceA, workspaceA]
    const mountsB = ["--bind", workspaceB, workspaceB]
    const managerA = new ShimManager(cfgA, createLogger(), true, mountsA)
    const managerB = new ShimManager(cfgB, createLogger(), true, mountsB)

    const pathA = managerA.ensureShim("/bin/sh")
    const pathB = managerB.ensureShim("/bin/sh")

    expect(pathA).not.toBe(pathB)
    expect(readFileSync(pathA, "utf8")).toContain(workspaceA)
    expect(readFileSync(pathA, "utf8")).not.toContain(workspaceB)
    expect(readFileSync(pathB, "utf8")).toContain(workspaceB)
    expect(readFileSync(pathB, "utf8")).not.toContain(workspaceA)
    expect(readdirSync(cfgA.shimDir).some((name) => name.includes(".tmp-"))).toBe(false)

    managerA.dispose()
    expect(existsSync(pathA)).toBe(false)
    expect(existsSync(pathB)).toBe(true)
    expect(existsSync(cfgA.shimDir)).toBe(true)

    // Re-disposing one manager must not affect the other manager's cached shim.
    expect(managerB.ensureShim("/bin/sh")).toBe(pathB)
    expect(existsSync(pathB)).toBe(true)
  })

  it("distinguishes locations in the same workspace", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const locationA = join(workspace, "java")
    const locationB = join(workspace)
    for (const dir of [workspace, home, locationA]) mkdirSync(dir, { recursive: true })

    const cfgA = buildDefaultConfig({
      projectDirectory: workspace,
      projectCanonical: workspace,
      locationDirectory: locationA,
      home,
    })
    const cfgB = buildDefaultConfig({
      projectDirectory: workspace,
      projectCanonical: workspace,
      locationDirectory: locationB,
      home,
    })
    cfgA.stateDir = cfgB.stateDir = join(root, "state")
    cfgA.shimDir = cfgB.shimDir = join(root, "state", "shims")

    const mounts = ["--bind", workspace, workspace]
    const managerA = new ShimManager(cfgA, createLogger(), true, mounts)
    const managerB = new ShimManager(cfgB, createLogger(), true, mounts)

    const pathA = managerA.ensureShim("/bin/sh")
    const pathB = managerB.ensureShim("/bin/sh")
    expect(pathA).not.toBe(pathB)

    managerA.dispose()
    expect(existsSync(pathB)).toBe(true)
  })

  it("keys fail-closed shims by reason and cleans only owned files", () => {
    const root = tempDir()
    const stateDir = join(root, "state")
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    for (const dir of [workspace, home]) mkdirSync(dir, { recursive: true })
    const cfg = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    cfg.stateDir = stateDir
    cfg.shimDir = join(stateDir, "shims")

    const manager = new ShimManager(cfg, createLogger(), false, [])
    const first = manager.failClosedShim("first reason")
    const second = manager.failClosedShim("second reason")
    expect(first).not.toBe(second)
    expect(readFileSync(first, "utf8")).toContain("first reason")
    expect(readFileSync(second, "utf8")).toContain("second reason")

    // Regenerate the same reason and reuse its file.
    expect(manager.failClosedShim("first reason")).toBe(first)

    // A foreign file in the shared shim directory survives disposal.
    const foreign = join(cfg.shimDir, "other-location.sh")
    writeFileSync(foreign, "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    manager.dispose()
    expect(existsSync(first)).toBe(false)
    expect(existsSync(second)).toBe(false)
    expect(existsSync(foreign)).toBe(true)
  })

  it("regenerates a deleted shim atomically", () => {
    const cfg = config()
    mkdirSync(cfg.shimDir, { recursive: true })
    const manager = new ShimManager(cfg, createLogger(), true, ["--ro-bind", "/usr", "/usr"])
    const path = manager.ensureShim("/bin/sh")
    rmSync(path, { force: true })
    const regenerated = manager.ensureShim("/bin/sh")
    expect(regenerated).toBe(path)
    expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(readFileSync(path, "utf8")).toContain("REAL_SHELL='/bin/sh'")
  })
})
