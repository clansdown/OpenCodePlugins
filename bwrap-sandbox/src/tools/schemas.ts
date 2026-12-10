import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { JsonSchema } from "effect"

export interface ToolResult {
  content?: string
  metadata?: Record<string, unknown>
}

export interface PluginTool {
  name: string
  description: string
  input: JsonSchema.JsonSchema
  options?: { codemode?: boolean }
  execute: (input: unknown, context: ToolContext) => Promise<ToolResult>
}

const EXPLANATION = {
  type: "string",
  minLength: 1,
  maxLength: 2000,
  description:
    "Why this network access is needed. Shown in the permission prompt and recorded with the grant.",
} as const

export const shellNetworkSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    command: {
      type: "string",
      minLength: 1,
      description: "Shell command to run with full host network access inside the sandbox.",
    },
    workdir: { type: "string", description: "Working directory for the command." },
    timeout: { type: "number", description: "Timeout in milliseconds." },
    background: { type: "boolean", description: "Run in the background." },
    explanation: EXPLANATION,
  },
  required: ["command", "explanation"],
} as const

export const networkAllowSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    hosts: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: { type: "string", minLength: 1, maxLength: 253 },
      description: "Hosts to pre-authorize: exact host, *.suffix for subdomains, or * for all hosts.",
    },
    explanation: EXPLANATION,
  },
  required: ["hosts", "explanation"],
} as const

export const networkSetSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    enabled: {
      type: "boolean",
      description: "Enable or disable full host network access for the rest of this session.",
    },
    explanation: EXPLANATION,
  },
  required: ["enabled"],
} as const

export const networkStatusSchema = {
  type: "object",
  additionalProperties: false,
  properties: {},
} as const

export function asSchema(value: unknown): JsonSchema.JsonSchema {
  return value as JsonSchema.JsonSchema
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("tool input must be an object")
  }
  return input as Record<string, unknown>
}

export function requiredString(input: unknown, name: string, max = 4096): string {
  const value = record(input)[name]
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} is required`)
  const trimmed = value.trim()
  if (trimmed.length > max) throw new Error(`${name} is too long`)
  return trimmed
}

/** Keeps the exact command text; the shim hashes the `-c` argument verbatim. */
export function requiredCommand(input: unknown, name: string, max = 100_000): string {
  const value = record(input)[name]
  if (typeof value !== "string" || value.trim().length === 0) throw new Error(`${name} is required`)
  if (value.length > max) throw new Error(`${name} is too long`)
  return value
}

export function optionalString(input: unknown, name: string): string | undefined {
  const value = record(input)[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string") throw new Error(`${name} must be a string`)
  return value
}

export function optionalNumber(input: unknown, name: string): number | undefined {
  const value = record(input)[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a number`)
  return value
}

export function optionalBoolean(input: unknown, name: string): boolean | undefined {
  const value = record(input)[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`)
  return value
}

export function requiredBoolean(input: unknown, name: string): boolean {
  const value = record(input)[name]
  if (typeof value !== "boolean") throw new Error(`${name} must be a boolean`)
  return value
}

export function requiredStringArray(input: unknown, name: string): string[] {
  const value = record(input)[name]
  if (!Array.isArray(value) || value.length === 0) throw new Error(`${name} must be a non-empty array`)
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.trim().length === 0) throw new Error(`${name} must contain strings`)
    return entry.trim()
  })
}

export function explanationOf(input: unknown, required = true): string | undefined {
  const value = record(input).explanation
  if (value === undefined || value === null) {
    if (required) throw new Error("explanation is required")
    return undefined
  }
  if (typeof value !== "string") throw new Error("explanation must be a string")
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    if (required) throw new Error("explanation is required")
    return undefined
  }
  if (trimmed.length > 2000) throw new Error("explanation is too long")
  return trimmed
}
