import { connect, type Socket } from "node:net"
import type { DenialKind, HostRequest } from "../denial.js"
import { ByteReader, pipeSockets, setIdleTimeout, writeSocket } from "./io.js"
import type { SessionProxy } from "./session.js"

const VERSION = 0x05

function replyCode(kind: DenialKind): number {
  switch (kind) {
    case "dns":
      return 0x04
    case "connect":
      return 0x05
    case "timeout":
      return 0x04
    case "invalid-host":
    case "port":
    case "private-address":
    case "user":
    case "feedback":
    case "policy":
    case "unattended":
      return 0x02
  }
}

function sendReply(client: Socket, code: number): void {
  const reply = Buffer.from([VERSION, code, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
  writeSocket(client, reply)
  client.end()
}

function ipv6ToString(buffer: Buffer): string {
  const parts: string[] = []
  for (let i = 0; i < 16; i += 2) parts.push(buffer.readUInt16BE(i).toString(16))
  return parts.join(":")
}

function readPort(buffer: Buffer): number {
  return buffer.readUInt16BE(0)
}

function connectTarget(proxy: SessionProxy, address: string, family: 4 | 6, port: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: address, port, family })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error("connect timed out"))
    }, proxy.config.limits.connectTimeoutMs)
    timer.unref?.()

    const onError = (error: Error) => {
      clearTimeout(timer)
      reject(error)
    }
    socket.once("error", onError)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.off("error", onError)
      socket.on("error", () => socket.destroy())
      resolve(socket)
    })
  })
}

export async function handleSocksConnection(client: Socket, proxy: SessionProxy): Promise<void> {
  client.setNoDelay(true)
  setIdleTimeout(client, proxy.config.limits.idleTimeoutMs)

  const reader = new ByteReader(client, Math.max(proxy.config.limits.maxHeaderBytes, 300))
  let rest: Buffer

  try {
    const greeting = await reader.readExact(2)
    if (greeting[0] !== VERSION) {
      client.destroy()
      return
    }
    const methodCount = greeting[1] ?? 0
    const methods = await reader.readExact(methodCount)
    if (!methods.includes(0x00)) {
      writeSocket(client, Buffer.from([VERSION, 0xff]))
      client.end()
      return
    }
    writeSocket(client, Buffer.from([VERSION, 0x00]))

    const head = await reader.readExact(4)
    if (head[0] !== VERSION) {
      sendReply(client, 0x08)
      return
    }
    const command = head[1]
    const addressType = head[3]
    if (command !== 0x01) {
      sendReply(client, 0x07)
      return
    }

    let host: string
    if (addressType === 0x01) {
      const address = await reader.readExact(4)
      host = [...address].join(".")
    } else if (addressType === 0x03) {
      const length = (await reader.readExact(1))[0] ?? 0
      if (length === 0) {
        sendReply(client, 0x08)
        return
      }
      host = (await reader.readExact(length)).toString("ascii")
    } else if (addressType === 0x04) {
      host = ipv6ToString(await reader.readExact(16))
    } else {
      sendReply(client, 0x08)
      return
    }

    const port = readPort(await reader.readExact(2))
    rest = reader.detach()

    let normalized: string
    try {
      normalized = proxy.policy.normalizeHost(host)
    } catch {
      sendReply(client, 0x08)
      return
    }

    const request: HostRequest = { host: normalized, port, protocol: "socks" }
    const decision = await proxy.requestHost(request)
    if (!decision.allowed) {
      proxy.logger.info("socks request denied", {
        sessionID: proxy.sessionID,
        host: normalized,
        port,
        kind: decision.denial.kind,
      })
      sendReply(client, replyCode(decision.denial.kind))
      return
    }
    if (client.destroyed) return

    let target
    try {
      target = await proxy.resolveTarget(normalized, port)
    } catch (error) {
      const denial = proxy.denial(error)
      sendReply(client, replyCode(denial.kind))
      return
    }

    let upstream: Socket
    try {
      upstream = await connectTarget(proxy, target.address, target.family, target.port)
    } catch (error) {
      const refused = /ECONNREFUSED/i.test(error instanceof Error ? error.message : String(error))
      sendReply(client, refused ? 0x05 : 0x04)
      return
    }

    if (client.destroyed) {
      upstream.destroy()
      return
    }

    upstream.setNoDelay(true)
    setIdleTimeout(upstream, proxy.config.limits.idleTimeoutMs)

    const success = Buffer.from([VERSION, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
    writeSocket(client, success)
    if (rest.length > 0) writeSocket(upstream, rest)

    client.resume()
    pipeSockets(client, upstream)
  } catch (error) {
    proxy.logger.debug("socks handshake failed", { error: String(error) })
    client.destroy()
  }
}
