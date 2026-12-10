import type { SandboxConfig } from "../config.js"
import type { SessionProxyManager } from "../proxy/manager.js"
import type { StateStore } from "../state.js"
import {
  asSchema,
  networkStatusSchema,
  type PluginTool,
  type ToolResult,
} from "./schemas.js"

export interface NetworkStatusDeps {
  readonly config: SandboxConfig
  readonly state: StateStore
  readonly proxies: SessionProxyManager
}

export function createNetworkStatusTool(deps: NetworkStatusDeps): PluginTool {
  return {
    name: "network_status",
    description: "Report the sandbox network mode for this session: full network, allowed proxy hosts, and ports.",
    input: asSchema(networkStatusSchema),
    options: { codemode: false },
    async execute(_input, context): Promise<ToolResult> {
      const sessionID = context.sessionID
      const full = await deps.state.isSessionFull(sessionID)
      const proxy = deps.proxies.get(sessionID)
      const hosts = proxy?.hosts() ?? []

      return {
        content: [
          `mode: ${full ? "full (proxy bypassed)" : deps.config.network.mode}`,
          `allowed proxy ports: ${deps.config.network.allowedPorts.join(", ")}`,
          `pre-authorized hosts: ${hosts.length > 0 ? hosts.join(", ") : "(none)"}`,
          `proxy: ${proxy ? "running" : "not started for this session"}`,
        ].join("\n"),
        metadata: {
          full,
          hosts,
          ports: deps.config.network.allowedPorts,
          proxyRunning: Boolean(proxy),
        },
      }
    },
  }
}
