import { mkdir, rm, unlink } from "node:fs/promises"
import { createServer, isIP, type Server, type Socket } from "node:net"
import { join } from "node:path"
import type { ApprovalClient } from "../approval.js"
import type { SandboxConfig } from "../config.js"
import { ALLOW, deny, type Denial, type HostDecision, type HostRequest, type ResolvedTarget } from "../denial.js"
import type { Logger } from "../log.js"
import { unixSocketPathFits } from "../paths.js"
import { isPrivateAddressLiteral, NetworkPolicy, PolicyError } from "../policy.js"
import type { ActiveCall } from "../types.js"
import { handleHttpConnection } from "./http.js"
import { handleSocksConnection } from "./socks.js"

export interface ProxyDeps {
  readonly config: SandboxConfig
  readonly logger: Logger
  readonly policy: NetworkPolicy
  readonly approval: ApprovalClient
}

export class SessionProxy {
  readonly dir: string
  readonly httpSocket: string
  readonly socksSocket: string

  private httpServer?: Server
  private socksServer?: Server
  private connections = 0
  private readonly sockets = new Set<Socket>()
  private pending = new Map<string, Promise<HostDecision>>()
  private preauthorized = new Set<string>()
  private active?: ActiveCall
  private agentID?: string
  private closed = false
  fullNetwork = false

  constructor(
    readonly sessionID: string,
    readonly deps: ProxyDeps,
  ) {
    this.dir = join(deps.config.proxyRoot, sessionID)
    this.httpSocket = join(this.dir, "http.sock")
    this.socksSocket = join(this.dir, "socks.sock")
  }

  get config(): SandboxConfig {
    return this.deps.config
  }

  get logger(): Logger {
    return this.deps.logger
  }

  get policy(): NetworkPolicy {
    return this.deps.policy
  }

  async start(): Promise<void> {
    if (this.httpServer || this.closed) return
    if (!unixSocketPathFits(this.httpSocket) || !unixSocketPathFits(this.socksSocket)) {
      throw new Error(`proxy socket path is too long: ${this.httpSocket}`)
    }

    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    await unlink(this.httpSocket).catch(() => {})
    await unlink(this.socksSocket).catch(() => {})

    this.httpServer = createServer((socket) => {
      if (!this.accept(socket)) return
      void handleHttpConnection(socket, this).catch((error) => {
        this.logger.debug("http proxy connection failed", { error: String(error) })
        socket.destroy()
      })
    })
    this.socksServer = createServer((socket) => {
      if (!this.accept(socket)) return
      void handleSocksConnection(socket, this).catch((error) => {
        this.logger.debug("socks proxy connection failed", { error: String(error) })
        socket.destroy()
      })
    })

    await Promise.all([this.listen(this.httpServer, this.httpSocket), this.listen(this.socksServer, this.socksSocket)])
    this.logger.info("session proxy listening", { sessionID: this.sessionID, dir: this.dir })
  }

  private listen(server: Server, path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off("listening", onListening)
        reject(error)
      }
      const onListening = () => {
        server.off("error", onError)
        resolve()
      }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(path)
    })
  }

  private accept(socket: Socket): boolean {
    if (this.closed) {
      socket.destroy()
      return false
    }
    // Always keep an error listener: a reset during DNS or a permission
    // prompt must not become an uncaught exception.
    socket.on("error", () => socket.destroy())
    if (this.connections >= this.config.limits.maxConnectionsPerSession) {
      this.logger.warn("proxy connection limit reached", { sessionID: this.sessionID })
      socket.destroy()
      return false
    }
    this.connections += 1
    this.sockets.add(socket)
    socket.once("close", () => {
      this.connections -= 1
      this.sockets.delete(socket)
    })
    return true
  }

  async stop(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    const close = (server?: Server) =>
      new Promise<void>((resolve) => {
        if (!server) return resolve()
        server.close(() => resolve())
      })
    await Promise.all([close(this.httpServer), close(this.socksServer)])
    await rm(this.dir, { recursive: true, force: true }).catch(() => {})
    this.httpServer = undefined
    this.socksServer = undefined
    this.pending.clear()
    this.logger.debug("session proxy stopped", { sessionID: this.sessionID })
  }

  setActiveCall(call: ActiveCall, agent?: string): void {
    this.active = call
    this.agentID = agent
  }

  clearActiveCall(id?: string): void {
    if (!id || this.active?.id === id) {
      this.active = undefined
      this.agentID = undefined
    }
  }

  get activeCall(): ActiveCall | undefined {
    return this.active
  }

  setHosts(patterns: ReadonlyArray<string>): void {
    for (const pattern of patterns) this.preauthorized.add(pattern)
  }

  hosts(): string[] {
    return [...this.preauthorized]
  }

  isPreauthorized(host: string): boolean {
    for (const pattern of this.preauthorized) {
      if (this.policy.matches(pattern, host)) return true
    }
    return false
  }

  /** Seeded from trusted `network.initialHosts`. */
  seedInitialHosts(hosts: ReadonlyArray<string>): void {
    for (const host of hosts) {
      try {
        this.preauthorized.add(this.policy.validatePattern(host))
      } catch (error) {
        this.logger.warn("ignoring invalid initial host", { host, error: String(error) })
      }
    }
  }

  async requestHost(request: HostRequest): Promise<HostDecision> {
    if (this.closed) return deny("policy", "sandbox proxy is closed")
    if (this.fullNetwork) return ALLOW

    let host: string
    try {
      host = this.policy.normalizeHost(request.host)
    } catch (error) {
      return this.denialFrom(error)
    }

    if (!this.policy.allowedPort(request.port)) {
      return deny(
        "port",
        `port ${request.port} is not allowed through the sandbox proxy (allowed: ${this.config.network.allowedPorts.join(", ")})`,
      )
    }

    const normalized: HostRequest = { ...request, host }
    if (isIP(host) && isPrivateAddressLiteral(host)) {
      return deny("private-address", `refusing to connect to non-public address ${host}`)
    }
    if (this.isPreauthorized(host)) return ALLOW

    const key = `${host}:${request.port}`
    const existing = this.pending.get(key)
    if (existing) return existing

    const pending = this.deps.approval
      .requestHost({ sessionID: this.sessionID, activeCall: this.active, agent: this.agentID }, normalized)
      .finally(() => {
        this.pending.delete(key)
      })
    this.pending.set(key, pending)
    return pending
  }

  async resolveTarget(host: string, port: number): Promise<ResolvedTarget> {
    return this.policy.resolveTarget(host, port, this.config.limits)
  }

  denialFrom(error: unknown): HostDecision {
    if (error instanceof PolicyError) return deny(error.kind, error.message)
    return deny("policy", error instanceof Error ? error.message : String(error))
  }

  denial(error: unknown): Denial {
    if (error instanceof PolicyError) return error.denial()
    return { kind: "connect", message: error instanceof Error ? error.message : String(error) }
  }
}
