import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { createServer } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { buildDefaultConfig, type SandboxConfig } from "../../src/config"
import { createLogger } from "../../src/log"
import { buildMountProfile, mountArgs } from "../../src/mounts"
import { probeBwrap } from "../../src/probe"
import { ShimManager } from "../../src/shim"
import { StateStore } from "../../src/state"

const root = mkdtempSync(join(tmpdir(), "bwrap-it-"))
const workspace = join(root, "workspace")
const home = join(root, "home")
const sharedTmp = join(root, "opencode")
const stateDir = join(root, "state")

let config: SandboxConfig
let mounts: string[]
let available = false
let skipReason = ""

function build() {
  for (const dir of [
    workspace,
    join(workspace, "sub"),
    join(workspace, ".git"),
    join(home, ".config/git"),
    join(home, ".ssh"),
    sharedTmp,
  ]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(workspace, "opencode.json"), "{}")
  writeFileSync(join(workspace, ".git/config"), "[core]\n")
  writeFileSync(join(home, ".gitconfig"), "[user]\n")
  writeFileSync(join(home, ".ssh/id_rsa"), "SECRET")

  config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
  config.stateDir = stateDir
  config.shimDir = join(stateDir, "shims")
  config.stateBase = join(root, "base")
  config.proxyRoot = join(config.stateBase, "proxy")
  config.proxyDir = config.proxyRoot
  config.cacheDir = join(sharedTmp, "cache")
  config.tmpDir = sharedTmp
  config.systemReadOnlyPaths = ["/usr", "/bin", "/lib", "/lib64", "/etc", "/opt"].filter((path) => existsSync(path))
  config.homeReadOnlyPaths = [join(home, ".gitconfig"), join(home, ".config/git")]
  config.maskPaths = []
  config.protectedPaths = [join(workspace, ".git"), join(workspace, "opencode.json")]

  const profile = buildMountProfile(config, [
    { target: join(workspace, ".git"), source: join(workspace, ".git") },
    { target: join(workspace, "opencode.json"), source: join(workspace, "opencode.json") },
  ])
  mounts = mountArgs(profile)
}

function run(command: string, cwd = workspace) {
  return spawnSync(
    config.bwrapPath,
    [
      ...mounts,
      "--chdir",
      cwd,
      "--unshare-all",
      "--cap-drop",
      "ALL",
      "--die-with-parent",
      "--new-session",
      "--",
      "/bin/sh",
      "-c",
      command,
    ],
    {
      encoding: "utf8",
      timeout: 20_000,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C" },
    },
  )
}

beforeAll(() => {
  build()
  const probe = probeBwrap(config)
  available = probe.ok
  skipReason = probe.detail ?? "bwrap unavailable"
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

describe.skipIf(!existsSync("/usr/bin/bwrap"))("sandbox integration", () => {
  it("has a working bwrap probe", () => {
    expect(available, skipReason).toBe(true)
  })

  it("runs a command and reports output", () => {
    const result = run("printf sandbox-ok")
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("sandbox-ok")
  })

  it("allows workspace writes and keeps them on the host", () => {
    const result = run("printf data > written.txt")
    expect(result.status).toBe(0)
    expect(readFileSync(join(workspace, "written.txt"), "utf8")).toBe("data")
  })

  it("makes /etc read-only", () => {
    const result = run("printf nope > /etc/bwrap-test-file")
    expect(result.status).not.toBe(0)
    expect(existsSync("/etc/bwrap-test-file")).toBe(false)
  })

  it("hides private home paths", () => {
    const result = run("test -e \"$HOME/.ssh/id_rsa\"")
    expect(result.status).not.toBe(0)
  })

  it("exposes read-only home paths", () => {
    const read = run("cat \"$HOME/.gitconfig\"")
    expect(read.status).toBe(0)
    expect(read.stdout).toContain("[user]")

    const write = run("printf nope >> \"$HOME/.gitconfig\"")
    expect(write.status).not.toBe(0)
  })

  it("keeps /tmp private", () => {
    const name = `bwrap-private-${process.pid}`
    const result = run(`printf x > /tmp/${name}`)
    expect(result.status).toBe(0)
    expect(existsSync(`/tmp/${name}`)).toBe(false)
  })

  it("shares the host opencode tmp directory", () => {
    const name = `shared-${process.pid}`
    const result = run(`printf x > ${sharedTmp}/${name}`)
    expect(result.status).toBe(0)
    expect(existsSync(join(sharedTmp, name))).toBe(true)
  })

  it("starts in the requested subdirectory", () => {
    const result = run("pwd", join(workspace, "sub"))
    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(join(workspace, "sub"))
  })

  it("protects .git and opencode.json", () => {
    expect(run("printf nope > .git/config").status).not.toBe(0)
    expect(readFileSync(join(workspace, ".git/config"), "utf8")).toBe("[core]\n")
    expect(run("printf nope > opencode.json").status).not.toBe(0)
    expect(readFileSync(join(workspace, "opencode.json"), "utf8")).toBe("{}")
  })
})

describe("shim integration", () => {
  it("runs through the generated shim and consumes a one-shot grant", async () => {
    if (!available) return
    const state = new StateStore(config)
    await state.ensure()
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")

    const sessionID = "ses_integration_shim"
    await state.ensureSession(sessionID)
    await state.writeCommandGrant(sessionID, "printf shim-ok", "integration")

    const result = spawnSync(shim, ["-c", "printf shim-ok"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: home,
        LC_ALL: "C",
        OPENCODE_SESSION_ID: sessionID,
      },
    })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("shim-ok")
    await expect(state.hasCommandGrant(sessionID, "printf shim-ok")).resolves.toBe(false)
  })

  it("runs with no network and no proxy when no session id is set", () => {
    if (!available) return
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")
    const result = spawnSync(shim, ["-c", "printf no-session"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C" },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("no-session")
  })

  it("uses host networking for a session full grant", async () => {
    if (!available) return
    const state = new StateStore(config)
    await state.ensure()
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")

    const sessionID = "ses_integration_full"
    await state.ensureSession(sessionID)
    await state.setSessionFull(sessionID, true, "integration")

    const result = spawnSync(shim, ["-c", "printf full-network-ok"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C", OPENCODE_SESSION_ID: sessionID },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("full-network-ok")
    await state.setSessionFull(sessionID, false)
  })

  it("binds the host resolver for a session full grant", async () => {
    if (!available || !existsSync("/etc/resolv.conf")) return
    const state = new StateStore(config)
    await state.ensure()
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")

    const sessionID = "ses_integration_resolver"
    await state.ensureSession(sessionID)
    await state.setSessionFull(sessionID, true, "integration")

    const result = spawnSync(shim, ["-c", "test -s /etc/resolv.conf"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C", OPENCODE_SESSION_ID: sessionID },
    })
    expect(result.status, result.stderr).toBe(0)
    await state.setSessionFull(sessionID, false)
  })

  it("does not expose a dangling resolver symlink without network", () => {
    if (!available || !existsSync("/etc/resolv.conf")) return
    // Only meaningful when the host resolver lives behind a symlinked path that
    // the private /run would otherwise hide. Regular-file hosts pass trivially.
    if (!lstatSync("/etc/resolv.conf").isSymbolicLink()) return
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")
    const result = spawnSync(shim, ["-c", "test -s /etc/resolv.conf"], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C" },
    })
    expect(result.status).not.toBe(0)
  })

  it("matches a one-shot grant for a command with quotes and newlines", async () => {
    if (!available) return
    const state = new StateStore(config)
    await state.ensure()
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")

    const sessionID = "ses_integration_quotes"
    const command = `printf '%s\\n' "a'b"\nprintf second`
    await state.ensureSession(sessionID)
    await state.writeCommandGrant(sessionID, command, "integration")

    const result = spawnSync(shim, ["-c", command], {
      encoding: "utf8",
      timeout: 20_000,
      cwd: workspace,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C", OPENCODE_SESSION_ID: sessionID },
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("a'b\nsecond")
    await expect(state.hasCommandGrant(sessionID, command)).resolves.toBe(false)
  })

  it("starts the proxy bootstrap and exports proxy variables", async () => {
    if (!available || !existsSync(config.socatPath)) return
    const state = new StateStore(config)
    await state.ensure()
    const manager = new ShimManager(config, createLogger(), true, mounts)
    const shim = manager.ensureShim("/bin/sh")

    const sessionID = "ses_integration_proxy"
    const proxyDir = join(config.proxyRoot, sessionID)
    mkdirSync(proxyDir, { recursive: true, mode: 0o700 })

    const http = createServer((socket) => socket.end())
    const socks = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => http.listen(join(proxyDir, "http.sock"), resolve))
    await new Promise<void>((resolve) => socks.listen(join(proxyDir, "socks.sock"), resolve))

    try {
      const result = spawnSync(shim, ["-c", "printf '%s' \"$HTTP_PROXY\""], {
        encoding: "utf8",
        timeout: 20_000,
        cwd: workspace,
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, LC_ALL: "C", OPENCODE_SESSION_ID: sessionID },
      })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toBe("http://127.0.0.1:3128")
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()))
      await new Promise<void>((resolve) => socks.close(() => resolve()))
      rmSync(proxyDir, { recursive: true, force: true })
    }
  })
})
