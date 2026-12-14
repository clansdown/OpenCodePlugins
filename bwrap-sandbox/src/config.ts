import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { discoverHomeReadOnlyPaths, normalizeHomeReadOnlyPaths } from "./home.js"
import type { Logger } from "./log.js"
import { canonicalPath, shortHash } from "./paths.js"

export const PROXY_TARGET = "/tmp/.opencode-proxy"

export interface NetworkConfig {
  mode: "proxy" | "off"
  initialHosts: string[]
  allowedPorts: number[]
}

export interface ProxyConfig {
  httpPort: number
  socksPort: number
  httpListener: "127.0.0.1"
}

export interface ProxyLimits {
  maxConnectionsPerSession: number
  maxHeaderBytes: number
  idleTimeoutMs: number
  dnsTimeoutMs: number
  connectTimeoutMs: number
  upstreamTimeoutMs: number
}

export type ProtectMissingPaths = "warn" | "create" | "fail"

export interface SandboxConfig {
  enabled: boolean
  workspace: string
  workspaceAlias: string
  locationDirectory: string
  home: string
  uid: number
  stateDir: string
  stateBase: string
  proxyRoot: string
  proxyDir: string
  shimDir: string
  emptyDir: string
  bwrapPath: string
  socatPath: string
  sha256sumPath: string
  readlinkPath: string
  tmpDir: string
  cacheDir: string
  systemReadOnlyPaths: string[]
  maskPaths: string[]
  homeReadOnlyPaths: string[]
  protectedPaths: string[]
  passEnv: string[]
  network: NetworkConfig
  proxy: ProxyConfig
  protectMissingPaths: ProtectMissingPaths
  inheritSessionHosts: boolean
  failClosed: boolean
  limits: ProxyLimits
}

export interface TrustedConfig {
  stateBase?: string
  bwrapPath?: string
  socatPath?: string
  readlinkPath?: string
  systemReadOnlyPaths?: string[]
  maskPaths?: string[]
  homeReadOnlyPaths?: string[]
  passEnv?: string[]
  network?: Partial<NetworkConfig>
  proxy?: Partial<ProxyConfig>
  limits?: Partial<ProxyLimits>
  protectMissingPaths?: ProtectMissingPaths
  inheritSessionHosts?: boolean
  failClosed?: boolean
}

export interface ConfigInput {
  projectDirectory: string
  projectCanonical: string
  locationDirectory?: string
  home?: string
  env?: NodeJS.ProcessEnv
  options?: Readonly<Record<string, unknown>>
  /** Test hook: overrides the shared host tmp directory. */
  tmpDir?: string
  /** Test hook: replaces trusted config discovery. */
  trusted?: TrustedConfig
}

const PROTECTED_NAMES = [".git", ".opencode", "opencode.json", "opencode.jsonc"] as const

const SYSTEM_READ_ONLY = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/etc",
  "/opt",
  "/usr/local",
  "/nix",
  "/snap",
  "/sys",
] as const

export const DEFAULT_LIMITS: ProxyLimits = {
  maxConnectionsPerSession: 64,
  maxHeaderBytes: 65_536,
  idleTimeoutMs: 300_000,
  dnsTimeoutMs: 5_000,
  connectTimeoutMs: 10_000,
  upstreamTimeoutMs: 300_000,
}

function xdgDir(env: NodeJS.ProcessEnv, name: "XDG_STATE_HOME" | "XDG_CONFIG_HOME", home: string, fallback: string) {
  const value = env[name]
  return value && isAbsolute(value) ? value : join(home, fallback)
}

function stateBaseFor(uid: number): string {
  const preferred = `/tmp/.oc-sbx-${uid}`
  if (preferred.length <= 40) return preferred
  return join(tmpdir(), `.oc-sbx-${uid}`)
}

export function buildDefaultConfig(input: ConfigInput): SandboxConfig {
  const env = input.env ?? process.env
  const home = canonicalPath(input.home ?? homedir())
  const uid = typeof process.getuid === "function" ? process.getuid() : 0
  const workspace = canonicalPath(input.projectCanonical || input.projectDirectory)
  const workspaceAlias = resolve(input.projectDirectory || workspace)
  const locationDirectory = canonicalPath(input.locationDirectory ?? input.projectDirectory ?? workspace)
  const stateHome = xdgDir(env, "XDG_STATE_HOME", home, ".local/state")
  const stateDir = join(stateHome, "opencode", "bwrap-sandbox")
  const stateBase = stateBaseFor(uid)
  const tmpDir = input.tmpDir ?? "/tmp/opencode"

  return {
    enabled: true,
    workspace,
    workspaceAlias,
    locationDirectory,
    home,
    uid,
    stateDir,
    stateBase,
    proxyRoot: join(stateBase, "proxy"),
    proxyDir: join(stateBase, "proxy"),
    shimDir: join(stateDir, "shims"),
    emptyDir: join(stateDir, "empty"),
    bwrapPath: "/usr/bin/bwrap",
    socatPath: "/usr/bin/socat",
    sha256sumPath: "/usr/bin/sha256sum",
    readlinkPath: "/usr/bin/readlink",
    tmpDir,
    cacheDir: join(tmpDir, "bwrap-cache", shortHash(workspace, 12)),
    systemReadOnlyPaths: [...SYSTEM_READ_ONLY],
    maskPaths: existsSync("/etc/opencode") ? ["/etc/opencode"] : [],
    homeReadOnlyPaths: discoverHomeReadOnlyPaths(home),
    protectedPaths: PROTECTED_NAMES.map((name) => join(workspace, name)),
    passEnv: [],
    network: {
      mode: "proxy",
      initialHosts: [],
      allowedPorts: [80, 443],
    },
    proxy: {
      httpPort: 3128,
      socksPort: 1080,
      httpListener: "127.0.0.1",
    },
    protectMissingPaths: "warn",
    inheritSessionHosts: true,
    failClosed: true,
    limits: { ...DEFAULT_LIMITS },
  }
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
  return out.length === value.length ? out : undefined
}

function portArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: number[] = []
  for (const entry of value) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1 || entry > 65_535) return undefined
    out.push(entry)
  }
  return out
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

function tcpPort(value: unknown): number | undefined {
  const port = positiveInt(value)
  return port !== undefined && port <= 65_535 ? port : undefined
}

function readTrusted(path: string): TrustedConfig | undefined {
  if (!existsSync(path)) return undefined
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
    const out: TrustedConfig = {}

    const stateBase = typeof raw.stateBase === "string" && isAbsolute(raw.stateBase) ? raw.stateBase : undefined
    if (stateBase) out.stateBase = stateBase
    if (typeof raw.bwrapPath === "string" && isAbsolute(raw.bwrapPath)) out.bwrapPath = raw.bwrapPath
    if (typeof raw.socatPath === "string" && isAbsolute(raw.socatPath)) out.socatPath = raw.socatPath
    if (typeof raw.readlinkPath === "string" && isAbsolute(raw.readlinkPath)) out.readlinkPath = raw.readlinkPath

    const system = stringArray(raw.systemReadOnlyPaths)
    if (system) out.systemReadOnlyPaths = system
    const mask = stringArray(raw.maskPaths)
    if (mask) out.maskPaths = mask
    const home = stringArray(raw.homeReadOnlyPaths)
    if (home) out.homeReadOnlyPaths = home
    const passEnv = stringArray(raw.passEnv)
    if (passEnv) out.passEnv = passEnv

    if (raw.network && typeof raw.network === "object") {
      const network = raw.network as Record<string, unknown>
      const parsed: Partial<NetworkConfig> = {}
      if (network.mode === "proxy" || network.mode === "off") parsed.mode = network.mode
      const initial = stringArray(network.initialHosts)
      if (initial) parsed.initialHosts = initial
      const ports = portArray(network.allowedPorts)
      if (ports) parsed.allowedPorts = ports
      out.network = parsed
    }

    if (raw.proxy && typeof raw.proxy === "object") {
      const proxy = raw.proxy as Record<string, unknown>
      const parsed: Partial<ProxyConfig> = {}
      const httpPort = tcpPort(proxy.httpPort)
      const socksPort = tcpPort(proxy.socksPort)
      if (httpPort) parsed.httpPort = httpPort
      if (socksPort) parsed.socksPort = socksPort
      out.proxy = parsed
    }

    if (raw.limits && typeof raw.limits === "object") {
      const limits = raw.limits as Record<string, unknown>
      const parsed: Partial<ProxyLimits> = {}
      for (const key of Object.keys(DEFAULT_LIMITS) as (keyof ProxyLimits)[]) {
        const value = positiveInt(limits[key])
        if (value) parsed[key] = value
      }
      out.limits = parsed
    }

    if (raw.protectMissingPaths === "warn" || raw.protectMissingPaths === "create" || raw.protectMissingPaths === "fail") {
      out.protectMissingPaths = raw.protectMissingPaths
    }
    if (typeof raw.inheritSessionHosts === "boolean") out.inheritSessionHosts = raw.inheritSessionHosts
    if (typeof raw.failClosed === "boolean") out.failClosed = raw.failClosed

    return out
  } catch {
    return undefined
  }
}

/** User files first, `/etc` last as the root-owned system cap. */
export function trustedConfigPaths(env: NodeJS.ProcessEnv, home: string): string[] {
  const configDir = env.OPENCODE_CONFIG_DIR
  const xdg = env.XDG_CONFIG_HOME
  return [
    join(home, ".config/opencode/bwrap-sandbox.json"),
    join(xdg && isAbsolute(xdg) ? xdg : join(home, ".config"), "opencode/bwrap-sandbox.json"),
    configDir && isAbsolute(configDir) ? join(configDir, "bwrap-sandbox.json") : "",
    // Applied last: root-owned system policy caps user configuration.
    "/etc/opencode/bwrap-sandbox.json",
  ].filter(Boolean)
}

function mergeTrusted(config: SandboxConfig, trusted: TrustedConfig): void {
  if (trusted.stateBase) config.stateBase = trusted.stateBase
  if (trusted.bwrapPath) config.bwrapPath = trusted.bwrapPath
  if (trusted.socatPath) config.socatPath = trusted.socatPath
  if (trusted.readlinkPath) config.readlinkPath = trusted.readlinkPath
  if (trusted.systemReadOnlyPaths) config.systemReadOnlyPaths = [...trusted.systemReadOnlyPaths]
  if (trusted.maskPaths) {
    config.maskPaths = [...new Set([...config.maskPaths, ...trusted.maskPaths])]
  }
  if (trusted.homeReadOnlyPaths) {
    config.homeReadOnlyPaths = normalizeHomeReadOnlyPaths(config.home, [
      ...config.homeReadOnlyPaths,
      ...trusted.homeReadOnlyPaths,
    ])
  }
  if (trusted.passEnv) config.passEnv = [...trusted.passEnv]
  if (trusted.network) config.network = { ...config.network, ...trusted.network }
  if (trusted.proxy) config.proxy = { ...config.proxy, ...trusted.proxy }
  if (trusted.limits) config.limits = { ...config.limits, ...trusted.limits }
  if (trusted.protectMissingPaths) config.protectMissingPaths = trusted.protectMissingPaths
  if (trusted.inheritSessionHosts !== undefined) config.inheritSessionHosts = trusted.inheritSessionHosts
  if (trusted.failClosed !== undefined) config.failClosed = trusted.failClosed

  config.proxyRoot = join(config.stateBase, "proxy")
  config.proxyDir = config.proxyRoot
}

const STRICTNESS: Record<ProtectMissingPaths, number> = { warn: 0, create: 1, fail: 2 }

export function loadConfig(input: ConfigInput, logger?: Logger): SandboxConfig {
  const env = input.env ?? process.env
  const config = buildDefaultConfig(input)

  if (input.trusted) {
    mergeTrusted(config, input.trusted)
  } else {
    for (const path of trustedConfigPaths(env, config.home)) {
      if (!existsSync(path)) continue
      const trusted = readTrusted(path)
      if (!trusted) {
        logger?.warn("ignoring invalid trusted config", { path })
        continue
      }
      logger?.debug("loaded trusted config", { path })
      mergeTrusted(config, trusted)
    }
  }

  // Plugin (project) options may only tighten, never widen.
  const options = input.options ?? {}
  if (options.enabled === false) config.enabled = false
  const requested = options.protectMissingPaths
  if (
    (requested === "warn" || requested === "create" || requested === "fail") &&
    STRICTNESS[requested] > STRICTNESS[config.protectMissingPaths]
  ) {
    config.protectMissingPaths = requested
  }

  if (!existsSync(config.tmpDir)) {
    try {
      // 0775 matches the shared host directory convention. Never chmod an
      // existing directory.
      mkdirSync(config.tmpDir, { recursive: true, mode: 0o775 })
    } catch {
      logger?.warn("cannot create shared tmp dir; using private /tmp", { tmpDir: config.tmpDir })
      config.tmpDir = "/tmp"
      config.cacheDir = join(config.tmpDir, "bwrap-cache", shortHash(config.workspace, 12))
    }
  }

  ensurePrivateCache(config, logger)
  return config
}

/**
 * The cache lives under a shared host directory, so verify it is ours and
 * not group/world accessible before trusting it. Otherwise fall back to the
 * 0700 plugin state directory.
 */
function ensurePrivateCache(config: SandboxConfig, logger?: Logger): void {
  const fallback = join(config.stateDir, "cache", shortHash(config.workspace, 12))
  try {
    mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 })
    const info = lstatSync(config.cacheDir)
    const permissions = info.mode & 0o777
    const unsafe = info.uid !== config.uid || (permissions & 0o077) !== 0
    if (unsafe) {
      logger?.warn("shared cache directory is not private; using state directory", {
        cacheDir: config.cacheDir,
        uid: info.uid,
        mode: permissions.toString(8),
      })
      config.cacheDir = fallback
      mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 })
      return
    }
    if ((permissions & 0o700) !== 0o700) {
      logger?.warn("cache directory is not writable by its owner", { cacheDir: config.cacheDir })
    }
  } catch (error) {
    logger?.warn("cannot prepare shared cache directory; using state directory", {
      cacheDir: config.cacheDir,
      error: String(error),
    })
    config.cacheDir = fallback
    try {
      mkdirSync(config.cacheDir, { recursive: true, mode: 0o700 })
    } catch {
      // Environment still points at the fallback; commands fail closed on
      // sandbox setup if state is unwritable.
    }
  }
}
