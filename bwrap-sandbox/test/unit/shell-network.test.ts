import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { createLogger } from "../../src/log"
import { createShellNetworkTool } from "../../src/tools/shell-network"

const created: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bwrap-net-"))
  created.push(dir)
  return dir
}
afterEach(() => {
  while (created.length) rmSync(created.pop()!, { recursive: true, force: true })
})

describe("shell_network cwd validation", () => {
  it("rejects an outside workdir before permission, grants, or spawn", async () => {
    const root = tempDir()
    const workspace = join(root, "workspace")
    const home = join(root, "home")
    const outside = join(root, "outside")
    for (const dir of [workspace, home, outside]) mkdirSync(dir, { recursive: true })

    const config = buildDefaultConfig({ projectDirectory: workspace, projectCanonical: workspace, home })
    let permissionCalled = false
    let grantCalled = false
    let shimCalled = false

    const tool = createShellNetworkTool({
      ctx: {
        permission: {
          assert: async () => {
            permissionCalled = true
            throw new Error("permission should not be requested")
          },
        },
      } as never,
      config,
      logger: createLogger(),
      shims: {
        ensureShim: () => {
          shimCalled = true
          throw new Error("shim should not be created")
        },
      } as never,
      state: {
        writeCommandGrant: async () => {
          grantCalled = true
          throw new Error("grant should not be written")
        },
      } as never,
      cwdRoots: { recursive: [workspace], exact: ["/"] },
    })

    const result = await tool.execute(
      { command: "echo hi", explanation: "test", workdir: outside },
      { sessionID: "ses_test", agent: "build", messageID: "msg", id: "call" } as never,
    )

    expect(result.metadata?.error).toBe("cwd-outside-sandbox")
    expect(result.content).toContain("outside the sandbox mounts")
    expect(permissionCalled).toBe(false)
    expect(grantCalled).toBe(false)
    expect(shimCalled).toBe(false)
  })
})
