export type DenialKind =
  | "user"
  | "feedback"
  | "policy"
  | "unattended"
  | "invalid-host"
  | "port"
  | "private-address"
  | "dns"
  | "connect"
  | "timeout"

export interface Denial {
  kind: DenialKind
  message: string
}

export type HostDecision = { allowed: true } | { allowed: false; denial: Denial }

export interface HostRequest {
  /** Normalized host name or IP literal. */
  host: string
  port: number
  protocol: "http" | "https" | "socks"
}

export interface HostRule {
  /** `*`, an exact host, or `*.suffix`. */
  pattern: string
  ports?: ReadonlySet<number>
}

export interface ResolvedTarget {
  address: string
  family: 4 | 6
  port: number
}

export const ALLOW: HostDecision = { allowed: true }

export function deny(kind: DenialKind, message: string): HostDecision {
  return { allowed: false, denial: { kind, message } }
}
