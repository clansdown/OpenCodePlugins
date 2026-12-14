import type { SandboxConfig } from "../config.js"
import { sanitizeEnv } from "../env.js"
import type { Logger } from "../log.js"
import { cwdIsVisible, type CwdRoots } from "../mounts.js"
import type { ShimManager } from "../shim.js"
import type { PluginContext, Registration } from "../types.js"

export interface ShellHookDeps {
  readonly config: SandboxConfig
  readonly logger: Logger
  readonly shims: ShimManager
  readonly cwdRoots: CwdRoots
}

export function registerShellHook(ctx: PluginContext, deps: ShellHookDeps): Promise<Registration> {
  return ctx.shell.hook("create.before", (event) => {
    try {
      const cwd = event.cwd || deps.config.workspace
      if (!cwdIsVisible(cwd, deps.cwdRoots)) {
        const reason = `working directory ${cwd} is outside the sandbox mounts (workspace ${deps.config.workspace})`
        deps.logger.error("shell working directory is outside sandbox mounts; failing closed", {
          cwd,
          workspace: deps.config.workspace,
          location: deps.config.locationDirectory,
        })
        event.shell = deps.shims.failClosedShim(reason)
      } else {
        const shim = deps.shims.ensureShim(event.shell)
        event.shell = shim
        deps.logger.debug("sandboxing shell", { shell: shim })
      }
    } catch (error) {
      deps.logger.error("cannot create sandbox shim; failing closed", { error: String(error) })
      event.shell = deps.shims.failClosedShim("shim setup failed")
    }

    try {
      event.env = sanitizeEnv(event.env, deps.config)
    } catch (error) {
      deps.logger.error("environment sanitization failed; running with minimal env", { error: String(error) })
      event.env = { HOME: deps.config.home, TMPDIR: deps.config.tmpDir, PATH: "/usr/local/bin:/usr/bin:/bin" }
    }
  })
}
