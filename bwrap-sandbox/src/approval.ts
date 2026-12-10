import type { SandboxConfig } from "./config.js"
import { deny, type Denial, type HostDecision, type HostRequest } from "./denial.js"
import type { Logger } from "./log.js"
import type { ActiveCall, PluginContext } from "./types.js"

export interface ApprovalSession {
  readonly sessionID: string
  readonly activeCall?: ActiveCall
  readonly agent?: string
}

function clean(text: string, max = 400): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max)
}

function classify(error: unknown): Denial {
  const message = error instanceof Error ? error.message : String(error)
  const cleaned = clean(message)
  if (/feedback|corrected/i.test(cleaned)) {
    return { kind: "feedback", message: cleaned || "request denied with feedback" }
  }
  if (/declin|denied|deny|reject|blocked|not allowed/i.test(cleaned)) {
    return { kind: "user", message: cleaned || "request denied" }
  }
  if (!cleaned) {
    return { kind: "unattended", message: "no permission response was available" }
  }
  return { kind: "policy", message: cleaned }
}

/**
 * Asks the host permission service about a proxy host. All failures are
 * converted to denials; nothing is rethrown into the proxy.
 */
export class ApprovalClient {
  constructor(
    private readonly ctx: PluginContext,
    private readonly config: SandboxConfig,
    private readonly logger: Logger,
  ) {}

  async requestHost(session: ApprovalSession, request: HostRequest): Promise<HostDecision> {
    const resource = `${session.sessionID}:${request.host}`
    const message = [
      `Sandbox network access to ${request.host}:${request.port} (${request.protocol.toUpperCase()}).`,
      "Allow once for this connection, always for this session, or deny.",
    ].join(" ")

    const input = {
      sessionID: session.sessionID,
      agent: session.agent,
      action: "sandbox.network.host",
      resources: [resource],
      save: [resource],
      message,
      metadata: {
        host: request.host,
        port: request.port,
        protocol: request.protocol,
        sandbox: "bwrap",
      },
      source: session.activeCall,
    }

    try {
      await this.ctx.permission.assert(input as never)
      return { allowed: true }
    } catch (error) {
      const denial = classify(error)
      this.logger.info("proxy host denied", {
        host: request.host,
        port: request.port,
        kind: denial.kind,
      })
      return deny(denial.kind, denial.message)
    }
  }
}

export function denialReasonPhrase(request: HostRequest, denial: Denial): string {
  const raw = `Network access to ${request.host}:${request.port} denied`
  const ascii = raw.replace(/[^\x20-\x7e]/g, "").slice(0, 80)
  return ascii || "Forbidden"
}

export function formatHttpDenial(request: HostRequest, denial: Denial): { statusLine: string; body: string } {
  const hint =
    "Use `network_allow` to pre-authorize a host for this session, or `shell_network` for commands that need full network access."
  const body = [
    `The OpenCode sandbox denied ${request.protocol.toUpperCase()} access to ${request.host}:${request.port}.`,
    `Reason (${denial.kind}): ${denial.message}`,
    "",
    hint,
    "",
  ].join("\n")
  return {
    statusLine: `HTTP/1.1 403 ${denialReasonPhrase(request, denial)}`,
    body,
  }
}
