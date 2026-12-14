import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { buildCwdRoots, buildMountProfile, cwdIsVisible, mountArgs, proxyMountArgs, type Mount } from "../../src/mounts"
import type { ProtectedPath } from "../../src/protected"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-mnt-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

function indexOf(mounts: Mount[], predicate: (mount: Mount) => boolean): number {
  return mounts.findIndex(predicate)
}

describe("mount profile", () => {
  it("orders writable mounts after broader read-only mounts", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const system = join(root, "system")
    const tmpDir = join(root, "opencode")
    for (const dir of [workspace, home, system, tmpDir, join(workspace, ".git"), join(home, ".config/git")]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(workspace, "opencode.json"), "{}")

    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    config.tmpDir = tmpDir
    config.cacheDir = join(tmpDir, "cache")
    config.systemReadOnlyPaths = [system]
    config.homeReadOnlyPaths = [join(home, ".config/git")]

    const protectedPaths: ProtectedPath[] = [
      { target: join(workspace, ".git"), source: join(workspace, ".git") },
      { target: join(workspace, "opencode.json"), source: join(workspace, "opencode.json") },
    ]

    const profile = buildMountProfile(config, protectedPaths)
    const mounts = profile.mounts

    const systemIndex = indexOf(mounts, (m) => m.kind === "ro-bind" && m.target === system)
    const homeIndex = indexOf(mounts, (m) => m.kind === "tmpfs" && m.target === home)
    const workspaceIndex = indexOf(mounts, (m) => m.kind === "bind" && m.target === workspace)
    const gitIndex = indexOf(mounts, (m) => m.kind === "ro-bind" && m.target === join(workspace, ".git"))
    const tmpIndex = indexOf(mounts, (m) => m.kind === "tmpfs" && m.target === "/tmp")
    const sharedTmpIndex = indexOf(mounts, (m) => m.kind === "bind" && m.target === tmpDir)

    expect(systemIndex).toBeGreaterThanOrEqual(0)
    expect(homeIndex).toBeGreaterThan(systemIndex)
    expect(workspaceIndex).toBeGreaterThan(homeIndex)
    expect(gitIndex).toBeGreaterThan(workspaceIndex)
    expect(tmpIndex).toBeGreaterThan(systemIndex)
    expect(sharedTmpIndex).toBeGreaterThan(tmpIndex)
    expect(profile.proxyTarget).toBe("/tmp/.opencode-proxy")
  })

  it("renders bwrap arguments in order", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    mkdirSync(workspace, { recursive: true })
    mkdirSync(home, { recursive: true })
    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    config.systemReadOnlyPaths = []
    config.homeReadOnlyPaths = []
    config.maskPaths = []
    const args = mountArgs(buildMountProfile(config, []))

    expect(args).toContain("--dev")
    expect(args).toContain("--proc")
    expect(args).toContain("--tmpfs")
    expect(args).toContain(workspace)
    expect(proxyMountArgs("/tmp/sockets/ses_1")).toEqual([
      "--ro-bind",
      "/tmp/sockets/ses_1",
      "/tmp/.opencode-proxy",
    ])
  })

  it("mounts a symlinked home path at its home-visible target", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const real = join(home, "real-config")
    for (const dir of [workspace, home, real]) mkdirSync(dir, { recursive: true })
    const link = join(home, "visible-config")
    symlinkSync(real, link)

    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    config.systemReadOnlyPaths = []
    config.maskPaths = []
    config.homeReadOnlyPaths = [link]
    const mounts = buildMountProfile(config, []).mounts
    expect(mounts.find((m) => m.target === link)).toMatchObject({ kind: "ro-bind", source: real })
  })

  it("accepts visible CWD paths and rejects host-only paths", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const sub = join(workspace, "sub")
    const home = join(root, "home")
    const system = join(root, "system")
    const homeConfig = join(home, ".config/git")
    const homeFile = join(home, ".gitconfig")
    const tmpDir = join(root, "opencode")
    const outside = join(root, "outside")
    for (const dir of [workspace, sub, home, system, homeConfig, tmpDir, outside]) mkdirSync(dir, { recursive: true })
    writeFileSync(homeFile, "[user]\n")

    const linkInside = join(workspace, "link-inside")
    const linkOutside = join(workspace, "link-outside")
    symlinkSync(sub, linkInside)
    symlinkSync(outside, linkOutside)

    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    config.systemReadOnlyPaths = [system]
    config.homeReadOnlyPaths = [homeConfig, homeFile]
    config.maskPaths = []
    config.tmpDir = tmpDir
    config.cacheDir = join(tmpDir, "cache")
    const roots = buildCwdRoots(buildMountProfile(config, []))

    expect(cwdIsVisible(workspace, roots)).toBe(true)
    expect(cwdIsVisible(sub, roots)).toBe(true)
    expect(cwdIsVisible(linkInside, roots)).toBe(true)
    expect(cwdIsVisible(linkOutside, roots)).toBe(false)
    expect(cwdIsVisible(outside, roots)).toBe(false)
    expect(cwdIsVisible(system, roots)).toBe(true)
    expect(cwdIsVisible(homeConfig, roots)).toBe(true)
    expect(cwdIsVisible(homeFile, roots)).toBe(false)
    expect(cwdIsVisible(join(tmpDir, "child"), roots)).toBe(true)
    expect(cwdIsVisible("/", roots)).toBe(true)
    expect(cwdIsVisible("/tmp", roots)).toBe(true)
    expect(cwdIsVisible(`/tmp/bwrap-not-mounted-${process.pid}`, roots)).toBe(false)
    expect(cwdIsVisible(home, roots)).toBe(true)
    expect(cwdIsVisible(join(home, "other"), roots)).toBe(false)
  })

  it("masks a directory with tmpfs and a file with /dev/null", () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const maskDir = join(root, "secret-dir")
    const maskFile = join(root, "secret-file")
    for (const dir of [workspace, home, maskDir]) mkdirSync(dir, { recursive: true })
    writeFileSync(maskFile, "x")

    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    config.systemReadOnlyPaths = []
    config.homeReadOnlyPaths = []
    config.maskPaths = [maskDir, maskFile]
    const mounts = buildMountProfile(config, []).mounts

    expect(mounts.find((m) => m.target === maskDir)?.kind).toBe("tmpfs")
    expect(mounts.find((m) => m.target === maskFile)).toMatchObject({ kind: "ro-bind", source: "/dev/null" })
  })
})
