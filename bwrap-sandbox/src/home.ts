import { existsSync, realpathSync } from "node:fs"
import { isAbsolute, join } from "node:path"

/** Host paths that are never exposed to the sandbox, even read-only. */
export const EXCLUDED_HOME_PATHS = [
  ".ssh",
  ".aws",
  ".kube",
  ".gnupg",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".config/opencode",
  ".config/sops",
  ".password-store",
] as const

const CANDIDATES = [
  ".gitconfig",
  ".config/git",
  ".config/gh",
  ".local/bin",
  ".local/lib",
  ".local/share/uv",
  ".local/share/pipx",
  ".local/share/pnpm",
  ".npm-global",
  ".nvm",
  ".bun",
  ".cargo/bin",
  ".rustup",
  ".pyenv",
  ".asdf",
  ".mise",
  ".volta",
  ".deno/bin",
  "go/bin",
  ".config/pip",
  ".config/uv",
  ".config/npm",
  ".cache/uv",
] as const

function isExcluded(home: string, path: string, excluded: ReadonlyArray<string>): boolean {
  for (const entry of excluded) {
    const full = join(home, entry)
    if (path === full || path.startsWith(`${full}/`) || full.startsWith(`${path}/`)) return true
  }
  return false
}

/**
 * Existing, canonical home paths that are mounted read-only into the
 * synthetic home. Deliberately excludes credentials and OpenCode's own
 * config directory.
 */
export function discoverHomeReadOnlyPaths(
  home: string,
  extra: ReadonlyArray<string> = [],
  excluded: ReadonlyArray<string> = EXCLUDED_HOME_PATHS,
): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  const candidates = [...CANDIDATES.map((entry) => join(home, entry)), ...extra]

  for (const candidate of candidates) {
    let canonical: string
    try {
      canonical = realpathSync.native(candidate)
    } catch {
      continue
    }
    if (!existsSync(canonical)) continue
    if (isExcluded(home, candidate, excluded) || isExcluded(home, canonical, excluded)) continue
    if (seen.has(canonical)) continue
    seen.add(canonical)
    // Keep the home-visible path as the mount target; the mount builder
    // resolves it to the canonical source. This preserves names like
    // ~/.config/gh when the directory behind them is a symlink.
    result.push(candidate)
  }
  return result
}

/** Canonicalizes trusted home mounts and drops anything that aliases a secret. */
export function normalizeHomeReadOnlyPaths(
  home: string,
  paths: ReadonlyArray<string>,
  excluded: ReadonlyArray<string> = EXCLUDED_HOME_PATHS,
): string[] {
  const result: string[] = []
  const seen = new Set<string>()

  for (const path of paths) {
    if (!isAbsolute(path)) continue
    let canonical = path
    try {
      canonical = realpathSync.native(path)
    } catch {
      canonical = path
    }
    if (isExcluded(home, path, excluded) || isExcluded(home, canonical, excluded)) continue
    if (seen.has(canonical)) continue
    seen.add(canonical)
    result.push(path)
  }
  return result
}
