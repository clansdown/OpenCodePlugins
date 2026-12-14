import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig, loadConfig, trustedConfigPaths } from "../../src/config"

const created: string[] = []

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-cfg-"))
  created.push(dir)
  return dir
}

afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe("config", () => {
  it("uses the canonical workspace and short state base", () => {
    const dir = tempDir()
    const config = buildDefaultConfig({ projectDirectory: dir, projectCanonical: dir, home: dir })
    expect(config.workspace).toBe(dir)
    expect(config.locationDirectory).toBe(dir)
    expect(config.stateBase.startsWith("/tmp/.oc-sbx-")).toBe(true)
    expect(config.network.allowedPorts).toEqual([80, 443])
    expect(config.readlinkPath).toBe("/usr/bin/readlink")
    expect(config.protectMissingPaths).toBe("warn")
    expect(config.limits.maxHeaderBytes).toBeGreaterThan(0)
  })

  it("tracks an explicit location directory inside the workspace", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const location = join(workspace, "java")
    mkdirSync(location, { recursive: true })
    const config = buildDefaultConfig({
      projectDirectory: workspace,
      projectCanonical: workspace,
      locationDirectory: location,
      home: root,
    })
    expect(config.workspace).toBe(workspace)
    expect(config.locationDirectory).toBe(location)
  })

  it("applies trusted config and ignores project widening", () => {
    const dir = tempDir()
    const config = loadConfig({
      projectDirectory: dir,
      projectCanonical: dir,
      home: dir,
      tmpDir: join(dir, "tmp"),
      trusted: {
        network: { initialHosts: ["example.com"], allowedPorts: [443] },
        passEnv: ["SAFE_VALUE"],
        protectMissingPaths: "create",
        readlinkPath: "/opt/bin/readlink",
      },
      options: { enabled: true, network: { initialHosts: ["*"] }, protectMissingPaths: "warn" },
    })
    expect(config.network.initialHosts).toEqual(["example.com"])
    expect(config.network.allowedPorts).toEqual([443])
    expect(config.passEnv).toEqual(["SAFE_VALUE"])
    expect(config.protectMissingPaths).toBe("create")
    expect(config.readlinkPath).toBe("/opt/bin/readlink")
  })

  it("lets options disable the plugin", () => {
    const dir = tempDir()
    const config = loadConfig({
      projectDirectory: dir,
      projectCanonical: dir,
      home: dir,
      tmpDir: join(dir, "tmp"),
      options: { enabled: false },
    })
    expect(config.enabled).toBe(false)
  })

  it("lists trusted config paths in precedence order", () => {
    const paths = trustedConfigPaths({ OPENCODE_CONFIG_DIR: "/opt/oc", XDG_CONFIG_HOME: "/home/u/.config" }, "/home/u")
    expect(paths[0]).toBe("/home/u/.config/opencode/bwrap-sandbox.json")
    expect(paths.at(-1)).toBe("/etc/opencode/bwrap-sandbox.json")
  })

  it("filters excluded home paths from trusted config", () => {
    const home = tempDir()
    mkdirSync(join(home, ".ssh"), { recursive: true })
    writeFileSync(join(home, ".ssh/id_rsa"), "secret")
    const config = loadConfig({
      projectDirectory: home,
      projectCanonical: home,
      home,
      tmpDir: join(home, "tmp"),
      trusted: { homeReadOnlyPaths: [join(home, ".ssh"), join(home, ".ssh/id_rsa")] },
    })
    expect(config.homeReadOnlyPaths).toEqual([])
  })

  it("follows home path symlinks before applying the exclusion list", () => {
    const home = tempDir()
    mkdirSync(join(home, ".ssh"), { recursive: true })
    writeFileSync(join(home, ".ssh/id_rsa"), "secret")
    symlinkSync(join(home, ".ssh"), join(home, "innocent-link"))
    const config = loadConfig({
      projectDirectory: home,
      projectCanonical: home,
      home,
      tmpDir: join(home, "tmp"),
      trusted: { homeReadOnlyPaths: [join(home, "innocent-link")] },
    })
    expect(config.homeReadOnlyPaths).toEqual([])
  })
})
