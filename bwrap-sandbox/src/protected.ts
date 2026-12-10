import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { SandboxConfig } from "./config.js"
import type { Logger } from "./log.js"

export interface ProtectedPath {
  /** Path as seen inside the sandbox (the workspace path). */
  target: string
  /** Host path that is bind-mounted read-only. */
  source: string
}

const DIRECTORY_NAMES = new Set([".git", ".opencode"])

/**
 * Computes the workspace paths that are mounted read-only after the
 * workspace bind. Missing paths follow `config.protectMissingPaths`.
 */
export function discoverProtectedPaths(config: SandboxConfig, logger: Logger): ProtectedPath[] {
  const result: ProtectedPath[] = []

  for (const candidate of config.protectedPaths) {
    let exists = false
    try {
      lstatSync(candidate)
      exists = true
    } catch {
      exists = false
    }

    if (!exists) {
      if (config.protectMissingPaths === "warn") {
        logger.warn("protected path is missing", { path: candidate })
        continue
      }
      if (config.protectMissingPaths === "fail") {
        throw new Error(`required protected path is missing: ${candidate}`)
      }
      // "create": make an empty marker so the sandbox cannot create the path
      // itself with attacker-controlled content.
      try {
        if (DIRECTORY_NAMES.has(candidate.split("/").pop() ?? "")) {
          mkdirSync(candidate, { recursive: true, mode: 0o755 })
        } else {
          mkdirSync(dirname(candidate), { recursive: true })
          writeFileSync(candidate, "", { mode: 0o644 })
        }
        logger.info("created missing protected path", { path: candidate })
      } catch (error) {
        logger.error("cannot create protected path", { path: candidate, error: String(error) })
        throw error
      }
    }

    let source = candidate
    try {
      source = realpathSync.native(candidate)
    } catch {
      // Fall back to the workspace path.
    }
    if (!existsSync(source)) continue
    result.push({ target: candidate, source })
  }

  return result
}

export function defaultProtectedPaths(workspace: string): string[] {
  return [".git", ".opencode", "opencode.json", "opencode.jsonc"].map((name) => join(workspace, name))
}
