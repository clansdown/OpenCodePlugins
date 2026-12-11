import { describe, expect, it } from "vitest"
import type { Logger } from "../../src/log.js"
import { registerNetworkAskRule } from "../../src/hooks/permission.js"
import {
  hasNetworkAskRule,
  installNetworkAskRule,
  NETWORK_ASK_RULE,
  type PermissionRule,
} from "../../src/permission-rule"
import type { PluginContext } from "../../src/types"

const BASE_ALLOW: PermissionRule = { action: "*", resource: "*", effect: "allow" }

const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

describe("network ask rule installation", () => {
  it("inserts after the universal default allow", () => {
    const rules: PermissionRule[] = [
      BASE_ALLOW,
      { action: "shell", resource: "*", effect: "ask" },
    ]
    expect(installNetworkAskRule(rules)).toBe(true)
    expect(rules).toEqual([
      BASE_ALLOW,
      { action: "sandbox.network.*", resource: "*", effect: "ask" },
      { action: "shell", resource: "*", effect: "ask" },
    ])
  })

  it("leaves later user rules authoritative", () => {
    const rules: PermissionRule[] = [
      BASE_ALLOW,
      { action: "sandbox.network.host", resource: "*", effect: "allow" },
      { action: "sandbox.network.command", resource: "*", effect: "deny" },
    ]
    installNetworkAskRule(rules)
    expect(rules[1]).toEqual(NETWORK_ASK_RULE)
    expect(rules[2]).toMatchObject({ action: "sandbox.network.host", effect: "allow" })
    expect(rules[3]).toMatchObject({ action: "sandbox.network.command", effect: "deny" })
  })

  it("does not duplicate on replay", () => {
    const rules: PermissionRule[] = [BASE_ALLOW]
    expect(installNetworkAskRule(rules)).toBe(true)
    expect(installNetworkAskRule(rules)).toBe(false)
    expect(rules).toHaveLength(2)
  })

  it("inserts at the front when no universal allow exists", () => {
    const rules: PermissionRule[] = [{ action: "shell", resource: "*", effect: "ask" }]
    expect(installNetworkAskRule(rules)).toBe(true)
    expect(rules[0]).toEqual(NETWORK_ASK_RULE)
    expect(rules[1]).toMatchObject({ action: "shell" })
  })

  it("reports presence", () => {
    expect(hasNetworkAskRule([])).toBe(false)
    expect(hasNetworkAskRule([NETWORK_ASK_RULE as PermissionRule])).toBe(true)
  })
})

describe("network ask rule registration", () => {
  function context(agents: Array<{ id: string; permissions: PermissionRule[] }>, options: { apply?: boolean } = {}) {
    const apply = options.apply ?? true
    let disposed = false
    const ctx = {
      agent: {
        transform: async (callback: (editor: { list: () => typeof agents }) => void) => {
          if (apply) callback({ list: () => agents })
          return {
            dispose: async () => {
              disposed = true
            },
          }
        },
        list: async () => ({ data: agents }),
      },
    }
    return { ctx: ctx as unknown as PluginContext, disposed: () => disposed }
  }

  it("installs and verifies the rule on every agent", async () => {
    const agents = [
      { id: "build", permissions: [BASE_ALLOW] },
      { id: "plan", permissions: [BASE_ALLOW] },
    ]
    const { ctx } = context(agents)
    const result = await registerNetworkAskRule(ctx, silentLogger)
    expect(result.installed).toBe(true)
    expect(result.agents).toBe(2)
    for (const agent of agents) expect(hasNetworkAskRule(agent.permissions)).toBe(true)
  })

  it("fails verification when the transform did not apply", async () => {
    const agents = [{ id: "build", permissions: [BASE_ALLOW] }]
    const { ctx } = context(agents, { apply: false })
    const result = await registerNetworkAskRule(ctx, silentLogger)
    expect(result.installed).toBe(false)
  })

  it("fails verification when no agents are present", async () => {
    const { ctx } = context([])
    const result = await registerNetworkAskRule(ctx, silentLogger)
    expect(result.installed).toBe(false)
  })
})
