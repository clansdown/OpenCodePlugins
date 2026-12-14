import { spawn } from "node:child_process"
import { resolve } from "node:path"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { SandboxConfig } from "../config.js"
import { sanitizeEnv } from "../env.js"
import type { Logger } from "../log.js"
import { cwdIsVisible, type CwdRoots } from "../mounts.js"
import { sha256 } from "../paths.js"
import type { ShimManager } from "../shim.js"
import type { StateStore } from "../state.js"
import type { PluginContext } from "../types.js"
import { assertPermission } from "./permission.js"
import {
  asSchema,
  explanationOf,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requiredCommand,
  shellNetworkSchema,
  type PluginTool,
  type ToolResult,
} from "./schemas.js"

const MAX_OUTPUT = 256 * 1024
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000

export interface ShellNetworkDeps {
  readonly ctx: PluginContext
  readonly config: SandboxConfig
  readonly logger: Logger
  readonly shims: ShimManager
  readonly state: StateStore
  readonly cwdRoots: CwdRoots
}

function append(current: Buffer[], chunk: Buffer, total: { value: number }): void {
  if (total.value >= MAX_OUTPUT) return
  const room = MAX_OUTPUT - total.value
  const slice = chunk.length > room ? chunk.subarray(0, room) : chunk
  current.push(slice)
  total.value += slice.length
}

/**
 * `shell_network` runs one command with full host networking. It writes a
 * one-shot grant the shim consumes, then spawns the sandbox shim directly with
 * the session id so the shim selects the full-network path.
 *
 * This deliberately does not use `context.tool.call`: Promise-plugin tool
 * contexts expose the Effect-based nested-call API, which needs the caller's
 * fiber context. Spawning the shim keeps the same sandbox, grant, and
 * permission semantics without reaching into the host runtime.
 */
export function createShellNetworkTool(deps: ShellNetworkDeps): PluginTool {
  return {
    name: "shell_network",
    description:
      "Run exactly one shell command with full network access (no proxy host filtering) inside the sandbox. " +
      "The grant applies only to this command. Prefer the normal shell tool with network_allow for HTTP(S).",
    input: asSchema(shellNetworkSchema),
    options: { codemode: false },
    async execute(input, context: ToolContext): Promise<ToolResult> {
      const command = requiredCommand(input, "command")
      const explanation = explanationOf(input)!
      const workdir = optionalString(input, "workdir")
      const timeout = optionalNumber(input, "timeout")
      const background = optionalBoolean(input, "background") ?? false
      const sessionID = context.sessionID
      const cwd = workdir === undefined || workdir.length === 0 ? deps.config.workspace : resolve(deps.config.workspace, workdir)

      if (!cwdIsVisible(cwd, deps.cwdRoots)) {
        const reason = `working directory ${cwd} is outside the sandbox mounts (workspace ${deps.config.workspace})`
        deps.logger.warn("shell_network working directory is outside sandbox mounts", {
          cwd,
          workspace: deps.config.workspace,
          location: deps.config.locationDirectory,
        })
        return {
          content: `Cannot run command: ${reason}`,
          metadata: { error: "cwd-outside-sandbox", cwd },
        }
      }

      const hash = sha256(command)
      await assertPermission(deps.ctx, context, {
        action: "sandbox.network.command",
        resources: [`${sessionID}:${hash}`],
        message: [
          `Run one shell command with full host network access in session ${sessionID}.`,
          `Command: ${command.length > 300 ? `${command.slice(0, 300)}…` : command}`,
          `Why: ${explanation}`,
        ].join("\n"),
        metadata: { commandHash: hash, explanation, background },
      })

      await deps.state.writeCommandGrant(sessionID, command, explanation)

      try {
        const shim = deps.shims.ensureShim("/bin/sh")
        const env = sanitizeEnv({ ...process.env, OPENCODE_SESSION_ID: sessionID }, deps.config)
        const timeoutMs = timeout && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS

        if (background) {
          const child = spawn(shim, ["-c", command], {
            cwd,
            env,
            detached: true,
            stdio: "ignore",
          })
          child.unref()
          // The shim consumes the grant as it starts. Give it a moment so the
          // finally block below does not delete the grant first.
          await waitForConsumption(deps.state, sessionID, command, 2_000)
          return {
            content: `Started shell command in the background with full network access (pid ${child.pid ?? "unknown"}).`,
            metadata: { commandHash: hash, background: true, pid: child.pid },
          }
        }

        return await runForeground(shim, command, cwd, env, timeoutMs, hash, deps.logger)
      } finally {
        await deps.state.removeCommandGrants(sessionID, command).catch(() => {})
      }
    },
  }
}

async function waitForConsumption(
  state: StateStore,
  sessionID: string,
  command: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await state.hasCommandGrant(sessionID, command))) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function runForeground(
  shim: string,
  command: string,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  hash: string,
  logger: Logger,
): Promise<ToolResult> {
  return new Promise<ToolResult>((resolve) => {
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    const outTotal = { value: 0 }
    const errTotal = { value: 0 }

    const child = spawn(shim, ["-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"] })
    let timedOut = false
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const settle = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)

      const out = Buffer.concat(stdout).toString("utf8")
      const err = Buffer.concat(stderr).toString("utf8")
      const truncated = outTotal.value >= MAX_OUTPUT || errTotal.value >= MAX_OUTPUT
      const header = timedOut
        ? `Command timed out after ${timeoutMs}ms (exit ${exitCode ?? "killed"}).\n`
        : `exit ${exitCode ?? "null"}${signal ? ` (signal ${signal})` : ""}\n`

      const body = [
        header.trimEnd(),
        out ? `stdout:\n${out}` : "",
        err ? `stderr:\n${err}` : "",
        truncated ? "(output truncated)" : "",
      ]
        .filter(Boolean)
        .join("\n\n")

      if (exitCode === 126 && !out && !err) {
        logger.error("sandbox shim failed closed", { commandHash: hash })
      }

      resolve({
        content: body || (exitCode === 0 ? "Command completed successfully." : "Command failed."),
        metadata: { exit: exitCode, signal, timedOut, commandHash: hash, truncated },
      })
    }

    const timerStart = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000)
      killTimer.unref?.()
    }, timeoutMs)
    timer = timerStart
    timer.unref?.()

    child.stdout?.on("data", (chunk: Buffer) => append(stdout, chunk, outTotal))
    child.stderr?.on("data", (chunk: Buffer) => append(stderr, chunk, errTotal))
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timerStart)
      if (killTimer) clearTimeout(killTimer)
      resolve({ content: `Cannot start sandboxed command: ${error.message}`, metadata: { commandHash: hash } })
    })
    child.on("close", (code, signal) => settle(code, signal))
  })
}
