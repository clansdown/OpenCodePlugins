import { describe, expect, it } from "vitest"
import plugin, { sandboxPlugin } from "../../src/index"

describe("plugin module", () => {
  it("exports a V2 plugin definition", () => {
    expect(plugin).toBe(sandboxPlugin)
    expect(plugin.id).toBe("bwrap.sandbox")
    expect(typeof plugin.setup).toBe("function")
  })
})
