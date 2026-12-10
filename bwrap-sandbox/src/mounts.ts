import { existsSync, lstatSync } from "node:fs"
import { join } from "node:path"
import type { SandboxConfig } from "./config.js"
import { PROXY_TARGET } from "./config.js"
import { canonicalPath } from "./paths.js"
import type { ProtectedPath } from "./protected.js"

export type MountKind = "ro-bind" | "bind" | "tmpfs" | "dev" | "proc"

export interface Mount {
  kind: MountKind
  source?: string
  target: string
}

export interface MountProfile {
  mounts: Mount[]
  workspace: string
  workspaceAliases: string[]
  chdir: string
  home: string
  tmpDir: string
  proxyTarget: string
}

function exists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function isDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Builds the static mount list. The per-session proxy bind is added by the
 * shim at run time, after these mounts, because it depends on the session.
 */
export function buildMountProfile(config: SandboxConfig, protectedPaths: ReadonlyArray<ProtectedPath>): MountProfile {
  const mounts: Mount[] = []

  for (const path of config.systemReadOnlyPaths) {
    if (!exists(path)) continue
    mounts.push({ kind: "ro-bind", source: path, target: path })
  }

  for (const path of config.maskPaths) {
    if (!exists(path)) continue
    if (isDirectory(path)) mounts.push({ kind: "tmpfs", target: path })
    else mounts.push({ kind: "ro-bind", source: "/dev/null", target: path })
  }

  mounts.push({ kind: "dev", target: "/dev" })
  mounts.push({ kind: "proc", target: "/proc" })

  mounts.push({ kind: "tmpfs", target: "/tmp" })
  mounts.push({ kind: "tmpfs", target: "/run" })
  mounts.push({ kind: "tmpfs", target: config.home })

  mounts.push({ kind: "bind", source: config.workspace, target: config.workspace })

  const aliases: string[] = []
  if (config.workspaceAlias !== config.workspace) {
    aliases.push(config.workspaceAlias)
    mounts.push({ kind: "bind", source: config.workspace, target: config.workspaceAlias })
  }

  for (const entry of protectedPaths) {
    mounts.push({ kind: "ro-bind", source: entry.source, target: entry.target })
  }

  for (const path of config.homeReadOnlyPaths) {
    const source = canonicalPath(path)
    if (!exists(path) && !exists(source)) continue
    mounts.push({ kind: "ro-bind", source, target: path })
  }

  if (exists(config.tmpDir)) {
    mounts.push({ kind: "bind", source: config.tmpDir, target: config.tmpDir })
  }

  return {
    mounts,
    workspace: config.workspace,
    workspaceAliases: aliases,
    chdir: config.workspace,
    home: config.home,
    tmpDir: config.tmpDir,
    proxyTarget: PROXY_TARGET,
  }
}

export function mountArgs(profile: MountProfile): string[] {
  const args: string[] = []
  for (const mount of profile.mounts) {
    switch (mount.kind) {
      case "ro-bind":
        args.push("--ro-bind", mount.source ?? "", mount.target)
        break
      case "bind":
        args.push("--bind", mount.source ?? "", mount.target)
        break
      case "tmpfs":
        args.push("--tmpfs", mount.target)
        break
      case "dev":
        args.push("--dev", mount.target)
        break
      case "proc":
        args.push("--proc", mount.target)
        break
    }
  }
  return args
}

export function proxyMountArgs(proxyDir: string, target = PROXY_TARGET): string[] {
  return ["--ro-bind", proxyDir, target]
}

export function sessionProxyDir(config: SandboxConfig, sessionID: string): string {
  return join(config.proxyRoot, sessionID)
}
