import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { PluginContext } from "../types.js"

export interface PermissionRequest {
  action: string
  resources: readonly string[]
  message: string
  metadata?: Record<string, unknown>
}

/**
 * Runs the host permission flow. Rejections are intentionally not caught:
 * a plain rejection must end the step, and a feedback rejection must reach
 * the model as the tool error.
 */
export async function assertPermission(
  ctx: PluginContext,
  context: ToolContext,
  request: PermissionRequest,
): Promise<void> {
  const input = {
    sessionID: context.sessionID,
    agent: context.agent,
    action: request.action,
    resources: [...request.resources],
    save: [...request.resources],
    message: request.message,
    metadata: request.metadata,
    source: { type: "tool" as const, messageID: context.messageID, id: context.id },
  }
  await ctx.permission.assert(input as never)
}
