import type { Logger } from "../log.js"
import type { StateStore } from "../state.js"
import type { SessionProxyManager } from "../proxy/manager.js"
import type { PluginContext, Registration } from "../types.js"

const GRANT_TTL_MS = 10 * 60 * 1000

export interface ToolHookDeps {
  readonly logger: Logger
  readonly state: StateStore
  readonly proxies: SessionProxyManager
}

/**
 * Tracks the active shell tool call so proxy permission prompts can be
 * attributed to it, and keeps the per-session proxy warm before a shell
 * process starts.
 */
export async function registerToolHooks(ctx: PluginContext, deps: ToolHookDeps): Promise<Registration[]> {
  const calls = new Map<string, string>()

  const before = await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool !== "shell") return
    calls.set(event.id, event.sessionID)

    try {
      const proxy = await deps.proxies.ensure(event.sessionID)
      proxy.setActiveCall({ type: "tool", messageID: event.messageID, id: event.id }, event.agent)
    } catch (error) {
      // The shim finds no proxy directory and gives the command no network.
      deps.logger.debug("proxy unavailable for shell call", { sessionID: event.sessionID, error: String(error) })
    }
  })

  const after = await ctx.tool.hook("execute.after", async (event) => {
    const sessionID = calls.get(event.id) ?? event.sessionID
    calls.delete(event.id)
    if (event.tool !== "shell") return

    deps.proxies.get(sessionID)?.clearActiveCall(event.id)
    await deps.state.cleanupSessionGrants(sessionID, GRANT_TTL_MS).catch(() => {})
  })

  return [before, after]
}
