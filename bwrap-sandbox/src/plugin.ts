import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { ApprovalClient } from "./approval.js"
import { loadConfig } from "./config.js"
import { registerShellHook } from "./hooks/shell.js"
import { registerToolHooks } from "./hooks/tool.js"
import { registerNetworkAskRule } from "./hooks/permission.js"
import { createLogger } from "./log.js"
import { buildCwdRoots, buildMountProfile, mountArgs, type CwdRoots } from "./mounts.js"
import { NetworkPolicy } from "./policy.js"
import { probe } from "./probe.js"
import { discoverProtectedPaths, type ProtectedPath } from "./protected.js"
import { SessionProxyManager } from "./proxy/manager.js"
import { ShimManager } from "./shim.js"
import { StateStore } from "./state.js"
import { createNetworkAllowTool } from "./tools/network-allow.js"
import { createNetworkSetTool } from "./tools/network-set.js"
import { createNetworkStatusTool } from "./tools/network-status.js"
import { createShellNetworkTool } from "./tools/shell-network.js"
import type { PluginContext, Registration } from "./types.js"

const STALE_GRANT_TTL_MS = 6 * 60 * 60 * 1000
const CLEANUP_INTERVAL_MS = 10 * 60 * 1000

const SHELL_DESCRIPTION_SUFFIX = `

[bwrap-sandbox] Shell commands run inside a bubblewrap sandbox with no direct network. HTTP(S) traffic uses a per-session proxy and unknown hosts require permission; pre-authorize with network_allow. For protocols other than HTTP(S)/SOCKS, use shell_network to run one command with full network access.`

async function registerTools(ctx: PluginContext, dependencies: {
  config: ReturnType<typeof loadConfig>
  logger: ReturnType<typeof createLogger>
  state: StateStore
  proxies: SessionProxyManager
  shims: ShimManager
  policy: NetworkPolicy
  networkEnabled: boolean
  cwdRoots: CwdRoots
}): Promise<void> {
  const tools = [
    createNetworkStatusTool({ config: dependencies.config, state: dependencies.state, proxies: dependencies.proxies }),
  ]
  if (dependencies.networkEnabled) {
    tools.push(
      createShellNetworkTool({
        ctx,
        config: dependencies.config,
        logger: dependencies.logger,
        shims: dependencies.shims,
        state: dependencies.state,
        cwdRoots: dependencies.cwdRoots,
      }),
      createNetworkAllowTool({ ctx, logger: dependencies.logger, policy: dependencies.policy, proxies: dependencies.proxies }),
      createNetworkSetTool({ ctx, logger: dependencies.logger, state: dependencies.state, proxies: dependencies.proxies }),
    )
  }

  await ctx.tool.transform((editor) => {
    for (const tool of tools) {
      // Dynamic JSON Schemas cannot be expressed through the editor's generic
      // input type; the runtime validates them from the JSON Schema itself.
      editor.add(tool as never)
    }

    if (!dependencies.networkEnabled) {
      dependencies.logger.warn("network tools disabled because approval is unavailable")
      return
    }

    const shell =
      editor.list().find((item) => item.name === "shell") ??
      editor.list().find((item) => item.name.endsWith("shell") || item.id.endsWith("shell"))
    if (!shell) {
      dependencies.logger.warn("built-in shell tool not found; description not updated")
      return
    }
    editor.update(shell.id, (item) => {
      if (!item.description.includes("[bwrap-sandbox]")) item.description += SHELL_DESCRIPTION_SUFFIX
    })
  })
}

function watchSessionDeletes(
  ctx: PluginContext,
  logger: ReturnType<typeof createLogger>,
  state: StateStore,
  proxies: SessionProxyManager,
  signal: AbortSignal,
): void {
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal })) {
        const sessionID = (event as unknown as { data?: { sessionID?: string } }).data?.sessionID
        if (!sessionID) continue
        await proxies.dispose(sessionID)
        await state.cleanupSession(sessionID)
        logger.debug("session cleaned up", { sessionID })
      }
    } catch (error) {
      if (!signal.aborted) logger.warn("session event subscription failed", { error: String(error) })
    }
  })()
}

export const sandboxPlugin = Plugin.define({
  id: "bwrap.sandbox",
  async setup(ctx) {
    const project = ctx.location.project
    const config = loadConfig({
      projectDirectory: String(project.directory),
      projectCanonical: String(project.canonical),
      locationDirectory: String(ctx.location.directory),
      options: ctx.options,
    })
    const logger = createLogger(join(config.stateDir, "bwrap-sandbox.log"))
    logger.info("starting", {
      version: ctx.app.version,
      workspace: config.workspace,
      locationDirectory: config.locationDirectory,
      stateDir: config.stateDir,
      stateBase: config.stateBase,
    })

    if (!config.enabled) {
      logger.info("disabled by configuration")
      return
    }

    const state = new StateStore(config)
    let healthy = true
    try {
      await state.ensure()
    } catch (error) {
      healthy = false
      logger.error("cannot create sandbox state directories; failing closed", { error: String(error) })
    }

    const probeResult = probe(config, logger)

    let protectedPaths: ProtectedPath[] = []
    try {
      protectedPaths = discoverProtectedPaths(config, logger)
    } catch (error) {
      healthy = false
      logger.error("protected path setup failed; failing closed", { error: String(error) })
    }

    const profile = buildMountProfile(config, protectedPaths)
    const cwdRoots = buildCwdRoots(profile)
    const policy = new NetworkPolicy(config.network.allowedPorts)
    const approval = new ApprovalClient(ctx, config, logger)
    const registrations: Registration[] = []

    // OpenCode's shipped agents start with a universal allow rule, so a custom
    // permission action never asks by itself. Install an explicit ask rule
    // after that default before anything can use the proxy. If this fails, the
    // plugin must not run commands that could silently get network access.
    let approvalReady = false
    try {
      const install = await registerNetworkAskRule(ctx, logger)
      registrations.push(install.registration)
      approvalReady = install.installed
    } catch (error) {
      logger.error("cannot install network permission ask rule; failing closed", { error: String(error) })
    }
    if (!approvalReady) {
      logger.error("network approval is unavailable; shell commands will fail closed")
    }

    const sandboxHealthy = healthy && probeResult.bwrap && approvalReady
    const shims = new ShimManager(config, logger, sandboxHealthy, mountArgs(profile))
    const proxyEnabled = healthy && approvalReady && probeResult.socat && config.network.mode === "proxy"
    if (!proxyEnabled) {
      logger.warn("sandbox proxy disabled; shell commands get no network unless a full grant is present", {
        socat: probeResult.socat,
        mode: config.network.mode,
        approval: approvalReady,
      })
    }
    const proxies = new SessionProxyManager({
      config,
      logger,
      policy,
      approval,
      state,
      inheritSessionHosts: config.inheritSessionHosts,
      enabled: proxyEnabled,
    })

    // The shell hook is the security boundary: register it even when other
    // setup failed, so commands fail closed instead of running on the host.
    try {
      registrations.push(await registerShellHook(ctx, { config, logger, shims, cwdRoots }))
    } catch (error) {
      logger.error("cannot register shell hook", { error: String(error) })
    }

    try {
      registrations.push(...(await registerToolHooks(ctx, { logger, state, proxies })))
    } catch (error) {
      logger.error("cannot register tool hooks; proxy prompts lose call attribution", { error: String(error) })
    }

    try {
      await registerTools(ctx, {
        config,
        logger,
        state,
        proxies,
        shims,
        policy,
        networkEnabled: approvalReady,
        cwdRoots,
      })
    } catch (error) {
      logger.error("cannot register sandbox tools", { error: String(error) })
    }

    const controller = new AbortController()
    watchSessionDeletes(ctx, logger, state, proxies, controller.signal)

    const cleanupTimer = setInterval(() => {
      void state.cleanupStale(STALE_GRANT_TTL_MS).catch(() => {})
    }, CLEANUP_INTERVAL_MS)
    cleanupTimer.unref?.()
    void state.cleanupStale(STALE_GRANT_TTL_MS).catch(() => {})

    return async () => {
      controller.abort()
      clearInterval(cleanupTimer)
      await Promise.allSettled(registrations.map((registration) => registration.dispose()))
      await proxies.disposeAll().catch(() => {})
      logger.info("stopped")
    }
  },
})

export default sandboxPlugin
