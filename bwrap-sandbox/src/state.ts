import { randomUUID } from "node:crypto"
import { mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import type { SandboxConfig } from "./config.js"
import { isValidSessionID, sha256 } from "./paths.js"

export interface CommandGrant {
  path: string
  hash: string
  command: string
}

/**
 * Owns the grant files read by the shim. Only the plugin writes them; the
 * shim consumes one-shot grants with the shell's own `sha256sum`.
 */
export class StateStore {
  readonly sessionRoot: string

  constructor(private readonly config: SandboxConfig) {
    this.sessionRoot = join(config.stateDir, "session")
  }

  async ensure(): Promise<void> {
    await this.privateDir(this.config.stateDir)
    await this.privateDir(this.config.stateBase)
    await this.privateDir(join(this.config.stateDir, "session"))
    await this.privateDir(this.config.shimDir)
    await this.privateDir(this.config.emptyDir)
    await this.privateDir(this.config.proxyRoot)
    await this.privateDir(this.config.cacheDir)
  }

  /**
   * Shared /tmp can be pre-populated by another user. Refuse a directory this
   * uid does not own or that is accessible to other users.
   */
  private async privateDir(path: string): Promise<void> {
    await mkdir(path, { recursive: true, mode: 0o700 })
    const info = lstatSync(path)
    if (!info.isDirectory()) throw new Error(`sandbox state path is not a directory: ${path}`)
    if (info.uid !== this.config.uid) throw new Error(`sandbox state path is not owned by this user: ${path}`)
    if ((info.mode & 0o077) !== 0) {
      throw new Error(`sandbox state path is accessible to other users: ${path} (mode ${(info.mode & 0o777).toString(8)})`)
    }
  }

  sessionDir(sessionID: string): string {
    if (!isValidSessionID(sessionID)) throw new Error(`invalid session id: ${sessionID}`)
    return join(this.sessionRoot, sessionID)
  }

  grantDir(sessionID: string): string {
    return join(this.sessionDir(sessionID), "full")
  }

  fullNetworkPath(sessionID: string): string {
    return join(this.sessionDir(sessionID), "full-network")
  }

  async ensureSession(sessionID: string): Promise<string> {
    const dir = this.sessionDir(sessionID)
    await mkdir(join(dir, "full"), { recursive: true, mode: 0o700 })
    return dir
  }

  async writeCommandGrant(sessionID: string, command: string, explanation: string): Promise<CommandGrant> {
    const dir = this.grantDir(sessionID)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const hash = sha256(command)
    const path = join(dir, `${hash}.${randomUUID()}`)
    await writeFile(
      path,
      JSON.stringify({ created: new Date().toISOString(), command, explanation }) + "\n",
      { mode: 0o600 },
    )
    return { path, hash, command }
  }

  async removeCommandGrants(sessionID: string, command?: string): Promise<void> {
    const dir = this.grantDir(sessionID)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    const prefix = command === undefined ? undefined : `${sha256(command)}.`
    for (const entry of entries) {
      if (prefix && !entry.startsWith(prefix)) continue
      await unlink(join(dir, entry)).catch(() => {})
    }
  }

  async hasCommandGrant(sessionID: string, command: string): Promise<boolean> {
    const dir = this.grantDir(sessionID)
    try {
      const entries = await readdir(dir)
      const prefix = `${sha256(command)}.`
      return entries.some((entry) => entry.startsWith(prefix))
    } catch {
      return false
    }
  }

  async setSessionFull(sessionID: string, enabled: boolean, explanation?: string): Promise<void> {
    const path = this.fullNetworkPath(sessionID)
    if (!enabled) {
      await rm(path, { force: true })
      return
    }
    await mkdir(this.sessionDir(sessionID), { recursive: true, mode: 0o700 })
    await writeFile(
      path,
      JSON.stringify({ created: new Date().toISOString(), explanation: explanation ?? "" }) + "\n",
      { mode: 0o600 },
    )
  }

  async isSessionFull(sessionID: string): Promise<boolean> {
    try {
      await stat(this.fullNetworkPath(sessionID))
      return true
    } catch {
      return false
    }
  }

  async cleanupSession(sessionID: string): Promise<void> {
    if (!isValidSessionID(sessionID)) return
    await rm(this.sessionDir(sessionID), { recursive: true, force: true })
  }

  async cleanupSessionGrants(sessionID: string, ttlMs: number, now = Date.now()): Promise<void> {
    if (!isValidSessionID(sessionID)) return
    const dir = this.grantDir(sessionID)
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry)
      try {
        const info = await stat(path)
        if (now - info.mtimeMs > ttlMs) await unlink(path)
      } catch {
        // Raced with the shim consuming the grant.
      }
    }
  }

  async cleanupStale(ttlMs: number, now = Date.now()): Promise<void> {
    let sessions: string[]
    try {
      sessions = await readdir(this.sessionRoot)
    } catch {
      return
    }

    for (const session of sessions) {
      if (!isValidSessionID(session)) continue
      const dir = join(this.sessionRoot, session)
      let remaining = 0

      const grants = join(dir, "full")
      let entries: string[] = []
      try {
        entries = await readdir(grants)
      } catch {
        entries = []
      }
      for (const entry of entries) {
        const path = join(grants, entry)
        try {
          const info = await stat(path)
          if (now - info.mtimeMs > ttlMs) {
            await unlink(path)
          } else {
            remaining += 1
          }
        } catch {
          // Raced with the shim consuming the grant.
        }
      }

      const hasFull = await this.isSessionFull(session)
      if (remaining === 0 && !hasFull) {
        try {
          const info = await stat(dir)
          if (now - info.mtimeMs > ttlMs) await rm(dir, { recursive: true, force: true })
        } catch {
          // Ignore.
        }
      }
    }
  }

  async cleanupAll(): Promise<void> {
    await rm(this.sessionRoot, { recursive: true, force: true })
  }
}
