import type { Logger } from "../log.js"
import { hasNetworkAskRule, installNetworkAskRule } from "../permission-rule.js"
import type { PluginContext, Registration } from "../types.js"

export interface NetworkAskInstall {
  registration: Registration
  installed: boolean
  agents: number
}

/**
 * Adds the network ask rule to every agent's resolved permission list.
 * Verification is mandatory: if any agent is missing the rule, the plugin
 * must not trust proxy approvals, so the caller fails closed.
 */
export async function registerNetworkAskRule(
  ctx: PluginContext,
  logger: Logger,
): Promise<NetworkAskInstall> {
  const registration = await ctx.agent.transform((editor) => {
    let changed = 0
    for (const agent of editor.list()) {
      if (installNetworkAskRule(agent.permissions)) changed += 1
    }
    logger.debug("applied network permission ask rule", { agents: changed })
  })

  const agents = (await ctx.agent.list()).data
  const missing = agents.filter((agent) => !hasNetworkAskRule(agent.permissions))
  if (agents.length === 0 || missing.length > 0) {
    logger.error("network permission ask rule is missing; failing closed", {
      agents: agents.length,
      missing: missing.map((agent) => agent.id),
    })
    return { registration, installed: false, agents: agents.length }
  }

  logger.info("network permission ask rule installed", { agents: agents.length })
  return { registration, installed: true, agents: agents.length }
}
