import type { Plugin } from "@opencode/plugin"

type Definition = Parameters<typeof Plugin.define>[0]
export type PluginContext = Parameters<Definition["setup"]>[0]
export type Registration = Awaited<ReturnType<PluginContext["shell"]["hook"]>>

export interface ActiveCall {
  type: "tool"
  messageID: string
  id: string
}
