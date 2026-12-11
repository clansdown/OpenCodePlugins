export type PermissionEffect = "allow" | "deny" | "ask"

export interface PermissionRule {
  action: string
  resource: string
  effect: PermissionEffect
}

/**
 * Matches every permission action the sandbox plugin defines:
 * `sandbox.network.host`, `.allow`, `.command`, and `.session`.
 */
export const NETWORK_ACTION_PATTERN = "sandbox.network.*"

export const NETWORK_ASK_RULE: Readonly<PermissionRule> = Object.freeze({
  action: NETWORK_ACTION_PATTERN,
  resource: "*",
  effect: "ask",
})

function isNetworkAskRule(rule: PermissionRule): boolean {
  return (
    rule.action === NETWORK_ASK_RULE.action &&
    rule.resource === NETWORK_ASK_RULE.resource &&
    rule.effect === NETWORK_ASK_RULE.effect
  )
}

export function hasNetworkAskRule(permissions: ReadonlyArray<PermissionRule>): boolean {
  return permissions.some(isNetworkAskRule)
}

/**
 * Installs the ask rule after the universal default allow rule. OpenCode's
 * shipped agents start with `{ "*", "*", "allow" }`, which would otherwise
 * make every custom permission action silently allowed.
 *
 * Inserting after the default — rather than appending — keeps later user or
 * agent rules authoritative: an explicit `sandbox.network.*: allow` still
 * auto-approves, and an explicit deny still wins.
 */
export function installNetworkAskRule(permissions: PermissionRule[]): boolean {
  if (!Array.isArray(permissions)) return false
  if (hasNetworkAskRule(permissions)) return false

  const base = permissions.findIndex(
    (rule) => rule.action === "*" && rule.resource === "*" && rule.effect === "allow",
  )
  const index = base >= 0 ? base + 1 : 0
  permissions.splice(index, 0, { ...NETWORK_ASK_RULE })
  return true
}
