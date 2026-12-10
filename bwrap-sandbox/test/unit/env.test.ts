import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { sanitizeEnv } from "../../src/env"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-env-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe("environment", () => {
  it("drops credentials, proxy variables, and loader overrides", () => {
    const home = tempDir()
    const workspace = tempDir()
    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    const env = sanitizeEnv(
      {
        TERM: "xterm",
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
        PATH: "/usr/bin:/home/me/.cargo/bin:/workspace/node_modules/.bin",
        HOME: "/home/me",
        GITHUB_TOKEN: "secret",
        AWS_ACCESS_KEY_ID: "secret",
        HTTP_PROXY: "http://corp",
        LD_PRELOAD: "/evil.so",
        OPENCODE_SESSION_ID: "ses_123",
        SAFE_VALUE: "keep",
      },
      { ...config, passEnv: ["SAFE_VALUE"] },
    )

    expect(env.TERM).toBe("xterm")
    expect(env.LANG).toBe("en_US.UTF-8")
    expect(env.LC_ALL).toBe("en_US.UTF-8")
    expect(env.SAFE_VALUE).toBe("keep")
    expect(env.OPENCODE_SESSION_ID).toBe("ses_123")
    expect(env.GITHUB_TOKEN).toBeUndefined()
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined()
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(env.LD_PRELOAD).toBeUndefined()
    expect(env.HOME).toBe(home)
    expect(env.TMPDIR).toBe(config.tmpDir)
    expect(env.XDG_CACHE_HOME).toBe(config.cacheDir)
    expect(env.PATH).toContain("/usr/bin")
    expect(env.PATH).not.toContain("/home/me/.cargo/bin")
  })

  it("never passes reserved or sensitive names through passEnv", () => {
    const home = tempDir()
    const workspace = tempDir()
    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    const env = sanitizeEnv(
      {
        PATH: "/usr/bin",
        SAFE_KEY: "ok",
        API_KEY: "no",
        HTTPS_PROXY: "no",
      },
      { ...config, passEnv: ["SAFE_KEY", "API_KEY", "HTTPS_PROXY"] },
    )
    expect(env.SAFE_KEY).toBe("ok")
    expect(env.API_KEY).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()
  })

  it("points git and gh at read-only config when present", () => {
    const home = tempDir()
    const workspace = tempDir()
    mkdirSync(join(home, ".config/gh"), { recursive: true })
    writeFileSync(join(home, ".gitconfig"), "[user]\n")
    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    const env = sanitizeEnv({ PATH: "/usr/bin" }, config)
    expect(env.GH_CONFIG_DIR).toBe(join(home, ".config/gh"))
    expect(env.GIT_CONFIG_GLOBAL).toBe(join(home, ".gitconfig"))
  })
})
