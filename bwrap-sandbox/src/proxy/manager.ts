import type { StateStore } from "../state.js"
import type { Logger } from "../log.js"
import { SessionProxy, type ProxyDeps } from "./session.js"

export interface ProxyManagerDeps extends ProxyDeps {
  readonly state: StateStore
  readonly inheritSessionHosts: boolean
  readonly enabled: boolean
}

export class SessionProxyManager {
  private readonly proxies = new Map<string, SessionProxy>()
  private readonly creating = new Map<string, Promise<SessionProxy>>()
  private closed = false

  constructor(private readonly deps: ProxyManagerDeps) {}

  async ensure(sessionID: string): Promise<SessionProxy> {
    if (this.closed) throw new Error("sandbox proxy manager is closed")
    if (!this.deps.enabled) {
      throw new Error("sandbox proxy is disabled (socat missing or network.mode is off)")
    }
    const existing = this.proxies.get(sessionID)
    if (existing) return existing

    const creating = this.creating.get(sessionID)
    if (creating) return creating

    const promise = this.create(sessionID).finally(() => {
      this.creating.delete(sessionID)
    })
    this.creating.set(sessionID, promise)
    return promise
  }

  private async create(sessionID: string): Promise<SessionProxy> {
    const proxy = new SessionProxy(sessionID, this.deps)
    proxy.seedInitialHosts(this.deps.config.network.initialHosts)

    if (this.deps.inheritSessionHosts) {
      for (const other of this.proxies.values()) proxy.setHosts(other.hosts())
    }

    proxy.fullNetwork = await this.deps.state.isSessionFull(sessionID)

    try {
      await proxy.start()
    } catch (error) {
      await proxy.stop()
      this.deps.logger.error("cannot start session proxy; commands get no network", {
        sessionID,
        error: String(error),
      })
      throw error
    }

    if (this.closed) {
      await proxy.stop()
      throw new Error("sandbox proxy manager is closed")
    }

    this.proxies.set(sessionID, proxy)
    return proxy
  }

  get(sessionID: string): SessionProxy | undefined {
    return this.proxies.get(sessionID)
  }

  get logger(): Logger {
    return this.deps.logger
  }

  async dispose(sessionID: string): Promise<void> {
    const proxy = this.proxies.get(sessionID)
    this.proxies.delete(sessionID)
    const creating = this.creating.get(sessionID)
    this.creating.delete(sessionID)

    if (creating) {
      const pending = await creating.catch(() => undefined)
      this.proxies.delete(sessionID)
      await pending?.stop()
      return
    }

    if (proxy) await proxy.stop()
  }

  async disposeAll(): Promise<void> {
    this.closed = true
    const pending = [...this.creating.values()]
    this.creating.clear()
    const created = await Promise.allSettled(pending)
    for (const result of created) {
      if (result.status === "fulfilled") await result.value.stop()
    }

    const all = [...this.proxies.values()]
    this.proxies.clear()
    await Promise.all(all.map((proxy) => proxy.stop()))
  }
}
