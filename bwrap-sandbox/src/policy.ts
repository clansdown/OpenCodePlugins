import { promises as dns } from "node:dns"
import { isIPv4, isIPv6 } from "node:net"
import { domainToASCII } from "node:url"
import type { Denial, DenialKind, ResolvedTarget } from "./denial.js"
import type { ProxyLimits } from "./config.js"

export class PolicyError extends Error {
  constructor(
    readonly kind: DenialKind,
    message: string,
  ) {
    super(message)
    this.name = "PolicyError"
  }

  denial(): Denial {
    return { kind: this.kind, message: this.message }
  }
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split(".").map((part) => Number(part))
  return (((parts[0] ?? 0) << 24) | ((parts[1] ?? 0) << 16) | ((parts[2] ?? 0) << 8) | (parts[3] ?? 0)) >>> 0
}

const IPV4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]

const IPV4_BLOCKED_RANGES = IPV4_BLOCKED.map(([base, bits]) => {
  const size = 2 ** (32 - bits)
  const start = ipv4ToInt(base)
  return [start, start + size - 1] as const
})

function isBlockedIPv4(ip: string): boolean {
  const value = ipv4ToInt(ip)
  return IPV4_BLOCKED_RANGES.some(([start, end]) => value >= start && value <= end)
}

function parseIPv6(ip: string): number[] | undefined {
  let text = ip.toLowerCase()
  const zone = text.indexOf("%")
  if (zone >= 0) text = text.slice(0, zone)

  let tail: number[] = []
  const lastColon = text.lastIndexOf(":")
  if (lastColon >= 0) {
    const candidate = text.slice(lastColon + 1)
    if (candidate.includes(".")) {
      if (!isIPv4(candidate)) return undefined
      const n = ipv4ToInt(candidate)
      tail = [(n >>> 16) & 0xffff, n & 0xffff]
      text = text[lastColon - 1] === ":" ? text.slice(0, lastColon + 1) : text.slice(0, lastColon)
    }
  }

  const halves = text.split("::")
  if (halves.length > 2) return undefined

  const parse = (part: string): number[] | undefined => {
    if (part === "") return []
    const out: number[] = []
    for (const hex of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(hex)) return undefined
      out.push(Number.parseInt(hex, 16))
    }
    return out
  }

  const left = parse(halves[0] ?? "")
  const right = halves.length === 2 ? parse(halves[1] ?? "") : []
  if (!left || !right) return undefined

  const total = left.length + right.length + tail.length
  if (halves.length === 1) {
    if (total !== 8) return undefined
    return [...left, ...tail]
  }
  if (total > 8) return undefined
  const zeros = new Array<number>(8 - total).fill(0)
  return [...left, ...zeros, ...right, ...tail]
}

function embeddedIPv4(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`
}

function isBlockedIPv6(ip: string): boolean {
  const parts = parseIPv6(ip)
  if (!parts) return true
  const h = parts

  if (parts.every((part) => part === 0)) return true
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return true
  }
  if (((h[0] ?? 0) & 0xfe00) === 0xfc00) return true
  if (((h[0] ?? 0) & 0xffc0) === 0xfe80) return true
  if (((h[0] ?? 0) & 0xff00) === 0xff00) return true
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true
  if (h[0] === 0x2001 && h[1] === 0x0002) return true

  // IPv4-mapped, IPv4-compatible, NAT64, and 6to4 carry an IPv4 address.
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isBlockedIPv4(embeddedIPv4(h[6] ?? 0, h[7] ?? 0))
  }
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isBlockedIPv4(embeddedIPv4(h[6] ?? 0, h[7] ?? 0))
  }
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isBlockedIPv4(embeddedIPv4(h[6] ?? 0, h[7] ?? 0))
  }
  if (h[0] === 0x2002) {
    return isBlockedIPv4(embeddedIPv4(h[1] ?? 0, h[2] ?? 0))
  }

  return false
}

export function isPrivateAddressLiteral(ip: string): boolean {
  if (isIPv4(ip)) return isBlockedIPv4(ip)
  if (isIPv6(ip)) return isBlockedIPv6(ip)
  return true
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/

export class NetworkPolicy {
  private readonly ports: ReadonlySet<number>

  constructor(allowedPorts: ReadonlyArray<number>) {
    this.ports = new Set(allowedPorts)
  }

  allowedPort(port: number): boolean {
    return Number.isInteger(port) && this.ports.has(port)
  }

  normalizeHost(raw: string): string {
    const input = raw.trim()
    if (!input || input.length > 253) throw new PolicyError("invalid-host", "empty or overlong host")
    if (/[\s/\\@#\x00-\x1f\x7f]/.test(input)) throw new PolicyError("invalid-host", "host contains invalid characters")

    const withoutDot = input.endsWith(".") ? input.slice(0, -1) : input
    if (!withoutDot) throw new PolicyError("invalid-host", "empty host")

    const lower = withoutDot.toLowerCase()
    if (isIPv4(lower) || isIPv6(lower)) return lower

    if (lower.startsWith(".") || lower.startsWith("-")) throw new PolicyError("invalid-host", "invalid host")
    const ascii = domainToASCII(lower)
    if (!ascii || ascii.length > 253) throw new PolicyError("invalid-host", "invalid host")
    const labels = ascii.split(".")
    if (labels.some((label) => !LABEL.test(label))) throw new PolicyError("invalid-host", "invalid host label")
    return ascii
  }

  validatePattern(raw: string): string {
    const value = raw.trim().toLowerCase()
    if (!value) throw new PolicyError("invalid-host", "empty host pattern")
    if (value === "*") return value
    if (value.startsWith("*.")) {
      const suffix = this.normalizeHost(value.slice(2))
      return `*.${suffix}`
    }
    if (value.includes("*")) throw new PolicyError("invalid-host", `invalid host pattern: ${value}`)
    return this.normalizeHost(value)
  }

  matches(pattern: string, host: string): boolean {
    if (pattern === "*") return true
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2)
      return host.endsWith(`.${suffix}`) && host !== suffix
    }
    return pattern === host
  }

  async resolveTarget(host: string, port: number, limits: ProxyLimits): Promise<ResolvedTarget> {
    if (isIPv4(host)) {
      if (isBlockedIPv4(host)) throw new PolicyError("private-address", `refusing to connect to non-public address ${host}`)
      return { address: host, family: 4, port }
    }
    if (isIPv6(host)) {
      if (isBlockedIPv6(host)) throw new PolicyError("private-address", `refusing to connect to non-public address ${host}`)
      return { address: host, family: 6, port }
    }

    let addresses: Array<{ address: string; family: number }>
    try {
      addresses = await withTimeout(
        dns.lookup(host, { all: true, verbatim: true }),
        limits.dnsTimeoutMs,
        () => new PolicyError("dns", `DNS lookup for ${host} timed out`),
      )
    } catch (error) {
      if (error instanceof PolicyError) throw error
      throw new PolicyError("dns", `DNS lookup for ${host} failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (addresses.length === 0) throw new PolicyError("dns", `no addresses found for ${host}`)
    for (const entry of addresses) {
      if (isPrivateAddressLiteral(entry.address)) {
        throw new PolicyError("private-address", `${host} resolves to non-public address ${entry.address}`)
      }
    }

    const chosen = addresses[0]!
    return { address: chosen.address, family: chosen.family === 6 ? 6 : 4, port }
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  if (ms <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}
