import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import type { SandboxConfig } from "./config.js"
import type { Logger } from "./log.js"

export interface ProbeResult {
  bwrap: boolean
  socat: boolean
  sha256sum: boolean
  readlink: boolean
  bwrapVersion?: string
  socatVersion?: string
  detail?: string
}

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  error?: string
}

function run(command: string, args: string[], timeout = 5_000): RunResult {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout,
    maxBuffer: 1024 * 1024,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LC_ALL: "C" },
  })
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error ? result.error.message : undefined,
  }
}

function versionLine(output: string): string | undefined {
  return output.split("\n").map((line) => line.trim()).find(Boolean)
}

/** Runs a tiny sandbox that exercises user namespaces, mounts, and exec. */
export function probeBwrap(config: SandboxConfig): { ok: boolean; version?: string; detail?: string } {
  if (!existsSync(config.bwrapPath)) {
    return { ok: false, detail: `bwrap not found at ${config.bwrapPath}` }
  }

  const version = run(config.bwrapPath, ["--version"])
  if (version.status !== 0) {
    return { ok: false, detail: `bwrap --version failed: ${version.stderr || version.error || "unknown error"}` }
  }

  const mounts: string[] = []
  for (const path of config.systemReadOnlyPaths) {
    if (existsSync(path)) mounts.push("--ro-bind", path, path)
  }

  const probe = run(config.bwrapPath, [
    ...mounts,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--unshare-all",
    "--cap-drop",
    "ALL",
    "--die-with-parent",
    "--new-session",
    "--",
    "/bin/sh",
    "-c",
    "printf bwrap-ok",
  ])

  if (probe.status !== 0 || !probe.stdout.includes("bwrap-ok")) {
    const detail = (probe.stderr || probe.error || "bwrap probe failed").trim().slice(0, 500)
    return { ok: false, version: versionLine(version.stdout), detail }
  }

  return { ok: true, version: versionLine(version.stdout) }
}

export function probe(config: SandboxConfig, logger: Logger): ProbeResult {
  const bwrap = probeBwrap(config)
  if (!bwrap.ok) logger.error("bubblewrap probe failed; shell execution will fail closed", { detail: bwrap.detail })
  else logger.info("bubblewrap ready", { version: bwrap.version, path: config.bwrapPath })

  const socat = run(config.socatPath, ["-V"])
  const socatOk = socat.status === 0
  if (!socatOk) logger.warn("socat unavailable; proxy mode disabled (no network, full grants still work)")
  else logger.info("socat ready", { version: versionLine(`${socat.stdout}\n${socat.stderr}`), path: config.socatPath })

  const sha = run(config.sha256sumPath, ["--version"])
  const shaOk = sha.status === 0
  if (!shaOk) logger.warn("sha256sum unavailable; one-shot full-network grants disabled")

  const readlinkOk = existsSync(config.readlinkPath)
  if (!readlinkOk) {
    logger.warn("readlink unavailable; full-network hostname DNS may fail", { path: config.readlinkPath })
  }

  return {
    bwrap: bwrap.ok,
    socat: socatOk,
    sha256sum: shaOk,
    readlink: readlinkOk,
    bwrapVersion: bwrap.version,
    socatVersion: versionLine(`${socat.stdout}\n${socat.stderr}`),
    detail: bwrap.detail,
  }
}
