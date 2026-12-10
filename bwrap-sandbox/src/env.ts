import { existsSync } from "node:fs"
import { join } from "node:path"
import type { SandboxConfig } from "./config.js"
import { isWithin } from "./paths.js"

const KEEP = new Set(["TERM", "LANG", "TZ", "USER", "LOGNAME", "SHELL", "PWD", "OPENCODE_SESSION_ID"])

const RESERVED = new Set([
  "HOME",
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "NODE_OPTIONS",
  "PYTHONPATH",
])

const SENSITIVE = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL|CREDENTIALS|SESSION_KEY|ACCESS_KEY)($|_)|^AWS_|^GITHUB_|^GH_|^GITLAB_|^NPM_|^DOCKER_|^KUBECONFIG$|^GOOGLE_|^AZURE_/i

function cacheEnv(config: SandboxConfig): Record<string, string> {
  const cache = config.cacheDir
  return {
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: join(config.home, ".config"),
    XDG_DATA_HOME: join(config.home, ".local/share"),
    XDG_STATE_HOME: join(config.home, ".local/state"),
    npm_config_cache: join(cache, "npm"),
    NPM_CONFIG_PREFIX: join(config.home, ".local"),
    PIP_CACHE_DIR: join(cache, "pip"),
    PYTHONUSERBASE: join(config.home, ".local"),
    PIPX_HOME: join(config.home, ".local/pipx"),
    PIPX_BIN_DIR: join(config.home, ".local/bin"),
    UV_CACHE_DIR: join(cache, "uv"),
    UV_TOOL_DIR: join(config.home, ".local/share/uv/tools"),
    UV_PYTHON_INSTALL_DIR: join(config.home, ".local/share/uv/python"),
    CARGO_HOME: join(cache, "cargo"),
    RUSTUP_HOME: join(config.home, ".rustup"),
    GOMODCACHE: join(cache, "go/pkg/mod"),
    GOCACHE: join(cache, "go-build"),
    GOBIN: join(config.home, "go/bin"),
    PNPM_HOME: join(config.home, ".local/share/pnpm"),
  }
}

function buildPath(config: SandboxConfig, incoming: string | undefined): string {
  const allowed = config.systemReadOnlyPaths
  const entries: string[] = []

  const push = (value: string) => {
    if (!value || !value.startsWith("/")) return
    if (entries.includes(value)) return
    entries.push(value)
  }

  for (const entry of (incoming ?? "").split(":")) {
    if (!entry.startsWith("/")) continue
    const system = allowed.some((root) => isWithin(root, entry))
    const workspace = isWithin(config.workspace, entry) || isWithin(config.workspaceAlias, entry)
    if (system || workspace) push(entry)
  }

  for (const path of config.homeReadOnlyPaths) {
    if (path.endsWith("/bin") || path.endsWith("/sbin")) push(path)
  }
  push(join(config.workspace, "node_modules/.bin"))
  push(join(config.workspaceAlias, "node_modules/.bin"))

  for (const fallback of ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]) push(fallback)

  return entries.join(":")
}

/**
 * Builds the environment the sandboxed shell sees. Host credentials, proxy
 * variables, loader overrides, and OpenCode's own token environment are
 * dropped rather than filtered one by one.
 */
export function sanitizeEnv(
  incoming: Record<string, string | undefined>,
  config: SandboxConfig,
): Record<string, string> {
  const out: Record<string, string> = {}

  for (const [key, value] of Object.entries(incoming)) {
    if (!value) continue
    if (KEEP.has(key)) {
      out[key] = value
      continue
    }
    if (key.startsWith("LC_")) {
      out[key] = value
      continue
    }
    if (config.passEnv.includes(key) && !RESERVED.has(key) && !SENSITIVE.test(key)) {
      out[key] = value
    }
  }

  out.HOME = config.home
  out.TMPDIR = config.tmpDir
  out.TMP = config.tmpDir
  out.TEMP = config.tmpDir
  out.PATH = buildPath(config, incoming.PATH)
  Object.assign(out, cacheEnv(config))

  const ghConfig = join(config.home, ".config/gh")
  if (existsSync(ghConfig)) out.GH_CONFIG_DIR = ghConfig
  const gitConfig = join(config.home, ".gitconfig")
  if (existsSync(gitConfig)) out.GIT_CONFIG_GLOBAL = gitConfig

  return out
}
