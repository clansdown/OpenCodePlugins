import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"

export function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

export function shortHash(value: string, length = 12): string {
  return sha256(value).slice(0, length)
}

/** True when `child` is `parent` or lives below it after path resolution. */
export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))
}

export function isValidSessionID(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value)
}

/** Linux sun_path is 108 bytes including the trailing NUL. */
export function unixSocketPathFits(path: string): boolean {
  return Buffer.byteLength(path, "utf8") < 108
}
