import { connect, type Socket } from "node:net"
import { formatHttpDenial } from "../approval.js"
import type { Denial, HostRequest } from "../denial.js"
import { ByteReader, pipeSockets, setIdleTimeout, writeSocket } from "./io.js"
import type { SessionProxy } from "./session.js"

interface ParsedRequest {
  method: string
  target: string
  version: string
  headers: Record<string, string>
}

function sendError(client: Socket, status: number, reason: string, message: string): void {
  const body = `${message}\n`
  const head = [
    `HTTP/1.1 ${status} ${reason}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n")
  client.end(head)
}

function sendDenial(client: Socket, request: HostRequest, denial: Denial): void {
  const formatted = formatHttpDenial(request, denial)
  const head = [
    formatted.statusLine,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(formatted.body)}`,
    "Connection: close",
    "X-OpenCode-Sandbox-Denied: 1",
    "",
    formatted.body,
  ].join("\r\n")
  client.end(head)
}

function parseAuthority(value: string): { host: string; port: number } | undefined {
  let host: string
  let portText: string
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    if (end < 0) return undefined
    host = value.slice(1, end)
    const rest = value.slice(end + 1)
    if (!rest.startsWith(":")) return undefined
    portText = rest.slice(1)
  } else {
    const index = value.lastIndexOf(":")
    if (index <= 0) return undefined
    host = value.slice(0, index)
    portText = value.slice(index + 1)
  }
  if (!host || !/^[0-9]{1,5}$/.test(portText)) return undefined
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return undefined
  return { host, port }
}

function parseHead(raw: Buffer): ParsedRequest | undefined {
  const text = raw.toString("latin1")
  const lines = text.split("\r\n")
  const requestLine = lines.shift()
  if (!requestLine) return undefined
  const match = /^([A-Za-z]+) (\S+) HTTP\/(1\.[01])$/.exec(requestLine)
  if (!match) return undefined
  const headers: Record<string, string> = {}
  for (const line of lines) {
    if (!line) continue
    const colon = line.indexOf(":")
    if (colon <= 0) return undefined
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    headers[name] = headers[name] ? `${headers[name]}, ${value}` : value
  }
  return { method: match[1]!.toUpperCase(), target: match[2]!, version: match[3]!, headers }
}

function connectTarget(
  proxy: SessionProxy,
  address: string,
  family: 4 | 6,
  port: number,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: address, port, family })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("connect timed out"))
    }, proxy.config.limits.connectTimeoutMs)
    timer.unref?.()

    socket.once("connect", () => {
      clearTimeout(timer)
      socket.off("error", onError)
      socket.on("error", () => socket.destroy())
      resolve(socket)
    })
    const onError = (error: Error) => {
      clearTimeout(timer)
      reject(error)
    }
    socket.once("error", onError)
  })
}

function denialFor(error: unknown): Denial {
  const message = error instanceof Error ? error.message : String(error)
  if (/timed out|timeout/i.test(message)) return { kind: "timeout", message }
  return { kind: "connect", message }
}

export async function handleHttpConnection(client: Socket, proxy: SessionProxy): Promise<void> {
  client.setNoDelay(true)
  setIdleTimeout(client, proxy.config.limits.idleTimeoutMs)

  const reader = new ByteReader(client, proxy.config.limits.maxHeaderBytes)
  let raw: Buffer
  try {
    raw = await reader.readUntil(Buffer.from("\r\n\r\n"))
  } catch {
    sendError(client, 400, "Bad Request", "Malformed or oversized proxy request.")
    return
  }
  const rest = reader.detach()

  const parsed = parseHead(raw)
  if (!parsed) {
    sendError(client, 400, "Bad Request", "Malformed proxy request line or headers.")
    return
  }

  let host: string
  let port: number
  let protocol: HostRequest["protocol"]
  let path: string | undefined
  let url: URL | undefined

  if (parsed.method === "CONNECT") {
    const authority = parseAuthority(parsed.target)
    if (!authority) {
      sendError(client, 400, "Bad Request", "CONNECT requires host:port.")
      return
    }
    host = authority.host
    port = authority.port
    protocol = "https"
  } else {
    try {
      url = new URL(parsed.target)
    } catch {
      url = undefined
    }
    if (!url || url.protocol !== "http:") {
      sendError(client, 400, "Bad Request", "The sandbox proxy requires absolute-form http:// request targets.")
      return
    }
    if (url.username || url.password) {
      sendError(client, 400, "Bad Request", "Proxy targets cannot contain credentials.")
      return
    }
    host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname
    port = url.port ? Number(url.port) : 80
    protocol = "http"
    path = `${url.pathname}${url.search}`
  }

  const request: HostRequest = { host, port, protocol }
  const decision = await proxy.requestHost(request)
  if (!decision.allowed) {
    sendDenial(client, request, decision.denial)
    return
  }
  if (client.destroyed) return

  let target
  try {
    target = await proxy.resolveTarget(host, port)
  } catch (error) {
    sendDenial(client, request, proxy.denial(error))
    return
  }

  let upstream: Socket
  try {
    upstream = await connectTarget(proxy, target.address, target.family, target.port)
  } catch (error) {
    const denial = denialFor(error)
    if (denial.kind === "timeout") sendError(client, 504, "Gateway Timeout", denial.message)
    else sendError(client, 502, "Bad Gateway", denial.message)
    return
  }

  if (client.destroyed) {
    upstream.destroy()
    return
  }

  upstream.setNoDelay(true)
  setIdleTimeout(upstream, proxy.config.limits.idleTimeoutMs)

  if (parsed.method === "CONNECT") {
    writeSocket(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
  } else {
    const headers = Object.entries(parsed.headers)
      .filter(([name]) => !["proxy-connection", "proxy-authorization", "connection", "keep-alive"].includes(name))
      .map(([name, value]) => `${name}: ${value}`)
    headers.push("Connection: close")
    const head = [`${parsed.method} ${path} HTTP/1.1`, ...headers, "", ""].join("\r\n")
    writeSocket(upstream, head)
  }

  if (rest.length > 0) {
    if (parsed.method === "CONNECT") writeSocket(upstream, rest)
    else writeSocket(upstream, rest)
  }

  client.resume()
  pipeSockets(client, upstream)
}
