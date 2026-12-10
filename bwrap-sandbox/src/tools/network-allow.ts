import type { Logger } from "../log.js"
import type { NetworkPolicy } from "../policy.js"
import type { SessionProxyManager } from "../proxy/manager.js"
import type { PluginContext } from "../types.js"
import { assertPermission } from "./permission.js"
import {
  asSchema,
  explanationOf,
  networkAllowSchema,
  requiredStringArray,
  type PluginTool,
  type ToolResult,
} from "./schemas.js"

export interface NetworkAllowDeps {
  readonly ctx: PluginContext
  readonly logger: Logger
  readonly policy: NetworkPolicy
  readonly proxies: SessionProxyManager
}

export function createNetworkAllowTool(deps: NetworkAllowDeps): PluginTool {
  return {
    name: "network_allow",
    description:
      "Pre-authorize hosts for the sandbox proxy in this session. Accepts exact hosts, *.suffix for subdomains, " +
      "or * for every host. This only affects HTTP(S)/SOCKS through the proxy; ports are limited to the configured " +
      "allowed ports.",
    input: asSchema(networkAllowSchema),
    options: { codemode: false },
    async execute(input, context): Promise<ToolResult> {
      const explanation = explanationOf(input)!
      const raw = requiredStringArray(input, "hosts")
      if (raw.length > 64) throw new Error("too many hosts")

      const hosts: string[] = []
      for (const entry of raw) {
        try {
          hosts.push(deps.policy.validatePattern(entry))
        } catch (error) {
          throw new Error(`invalid host pattern ${entry}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      const sessionID = context.sessionID
      const proxy = await deps.proxies.ensure(sessionID)
      const summary =
        hosts.length > 8 ? `${hosts.slice(0, 8).join(", ")} (+${hosts.length - 8} more)` : hosts.join(", ")

      await assertPermission(deps.ctx, context, {
        action: "sandbox.network.allow",
        resources: hosts.map((host) => `${sessionID}:${host}`),
        message: `Allow the sandbox proxy to reach ${summary} in this session.\nWhy: ${explanation}`,
        metadata: { hosts, explanation },
      })

      proxy.setHosts(hosts)
      deps.logger.info("proxy hosts pre-authorized", { sessionID, hosts })
      return {
        content: `Pre-authorized for this session: ${hosts.join(", ")}`,
        metadata: { hosts },
      }
    },
  }
}
