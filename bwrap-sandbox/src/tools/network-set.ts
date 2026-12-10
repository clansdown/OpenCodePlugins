import type { Logger } from "../log.js"
import type { SessionProxyManager } from "../proxy/manager.js"
import type { StateStore } from "../state.js"
import type { PluginContext } from "../types.js"
import { assertPermission } from "./permission.js"
import {
  asSchema,
  explanationOf,
  networkSetSchema,
  requiredBoolean,
  type PluginTool,
  type ToolResult,
} from "./schemas.js"

export interface NetworkSetDeps {
  readonly ctx: PluginContext
  readonly logger: Logger
  readonly state: StateStore
  readonly proxies: SessionProxyManager
}

export function createNetworkSetTool(deps: NetworkSetDeps): PluginTool {
  return {
    name: "network",
    description:
      "Enable or disable full host network access for the rest of this session. While enabled, agent shell commands " +
      "bypass the sandbox proxy and can reach any host and port. Existing commands are unaffected.",
    input: asSchema(networkSetSchema),
    options: { codemode: false },
    async execute(input, context): Promise<ToolResult> {
      const enabled = requiredBoolean(input, "enabled")
      const explanation = explanationOf(input, enabled)
      const sessionID = context.sessionID

      if (!enabled) {
        await deps.state.setSessionFull(sessionID, false)
        const proxy = deps.proxies.get(sessionID)
        if (proxy) proxy.fullNetwork = false
        deps.logger.info("session full network disabled", { sessionID })
        return { content: "Full network access is disabled for this session. HTTP(S) must use the proxy again." }
      }

      await assertPermission(deps.ctx, context, {
        action: "sandbox.network.session",
        resources: [`${sessionID}:full`],
        message:
          "Enable FULL network access for the rest of this session? While enabled, every shell command can reach " +
          `any host and port without the sandbox proxy asking again.\nWhy: ${explanation}`,
        metadata: { explanation, scope: "session" },
      })

      await deps.state.setSessionFull(sessionID, true, explanation)
      const proxy = deps.proxies.get(sessionID)
      if (proxy) proxy.fullNetwork = true
      deps.logger.info("session full network enabled", { sessionID })
      return {
        content:
          "Full network access is enabled for the rest of this session. Commands started after this point bypass the proxy.",
      }
    },
  }
}
