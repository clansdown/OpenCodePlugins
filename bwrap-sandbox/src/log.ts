import { appendFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

export interface LogFields {
  [key: string]: unknown
}

export interface Logger {
  readonly file?: string
  debug(message: string, fields?: LogFields): void
  info(message: string, fields?: LogFields): void
  warn(message: string, fields?: LogFields): void
  error(message: string, fields?: LogFields): void
}

function text(fields?: LogFields) {
  if (!fields || Object.keys(fields).length === 0) return ""
  try {
    return ` ${JSON.stringify(fields)}`
  } catch {
    return " [unserializable fields]"
  }
}

/**
 * Writes to stderr (which OpenCode captures in its server log) and, when a
 * path is given, appends to a plugin-owned log file. File failures never
 * break the plugin.
 */
export function createLogger(file?: string): Logger {
  if (file) {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    } catch {
      file = undefined
    }
  }

  const write = (level: string, message: string, fields?: LogFields) => {
    const line = `[bwrap-sandbox] ${level} ${message}${text(fields)}`
    if (level === "debug") return
    if (level === "error" || level === "warn") console.error(line)
    else console.log(line)
    if (!file) return
    try {
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 })
    } catch {
      // Logging is best effort.
    }
  }

  return {
    file,
    debug(message, fields) {
      if (process.env.OPENCODE_BWRAP_DEBUG === "1") write("debug", message, fields)
    },
    info(message, fields) {
      write("info", message, fields)
    },
    warn(message, fields) {
      write("warn", message, fields)
    },
    error(message, fields) {
      write("error", message, fields)
    },
  }
}
