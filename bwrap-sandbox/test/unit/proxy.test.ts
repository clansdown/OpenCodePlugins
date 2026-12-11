import { createServer, connect, type Server, type Socket } from "node:net"
import { afterEach, describe, expect, it } from "vitest"
import { buildDefaultConfig } from "../../src/config"
import { ALLOW, deny, type HostDecision, type HostRequest, type ResolvedTarget } from "../../src/denial"
import { createLogger } from "../../src/log"
import { NetworkPolicy } from "../../src/policy"
import { handleHttpConnection } from "../../src/proxy/http"
import { SessionProxy } from "../../src/proxy/session"
import { handleSocksConnection } from "../../src/proxy/socks"

const config = buildDefaultConfig({ projectDirectory: "/tmp", projectCanonical: "/tmp", home: "/tmp" })
const logger = createLogger()

const servers: Server[] = []
const sockets: Socket[] = []

afterEach(async () => {
  for (const socket of sockets) socket.destroy()
  sockets.length = 0
  await Promise.all(
    servers.map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        }),
    ),
  )
  servers.length = 0
})

function listen(handler: (socket: Socket) => void): Promise<{ server: Server; port: number }> {
  const server = createServer((socket) => {
    sockets.push(socket)
    handler(socket)
  })
  servers.push(server)
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve({ server, port: typeof address === "object" && address ? address.port : 0 })
    })
  })
}

function connectTo(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port })
    sockets.push(socket)
    socket.once("connect", () => resolve(socket))
    socket.once("error", reject)
  })
}

function readUntil(socket: Socket, marker: string, timeout = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${marker}`)), timeout)
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("latin1")
      if (buffer.includes(marker)) {
        clearTimeout(timer)
        socket.off("data", onData)
        resolve(buffer)
      }
    }
    socket.on("data", onData)
  })
}

function readToEnd(socket: Socket, timeout = 2_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    const timer = setTimeout(() => reject(new Error("timed out waiting for end")), timeout)
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1")
    })
    socket.once("end", () => {
      clearTimeout(timer)
      resolve(buffer)
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

function readBytes(socket: Socket, length: number, timeout = 2_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const timer = setTimeout(() => reject(new Error("timed out waiting for bytes")), timeout)
    const onData = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length >= length) {
        clearTimeout(timer)
        socket.off("data", onData)
        resolve(buffer)
      }
    }
    socket.on("data", onData)
  })
}

function fakeProxy(options: {
  decision?: HostDecision
  target?: ResolvedTarget
  onResolve?: () => void
}): SessionProxy {
  const decision = options.decision ?? ALLOW
  return {
    sessionID: "ses_test",
    config,
    logger,
    policy: new NetworkPolicy([80, 443]),
    requestHost: async (_request: HostRequest) => decision,
    resolveTarget: async () => {
      options.onResolve?.()
      return options.target ?? { address: "127.0.0.1", family: 4, port: 1 }
    },
    denial: () => ({ kind: "connect", message: "connect failed" }),
  } as unknown as SessionProxy
}

async function startProxyHandler(
  handler: (socket: Socket, proxy: SessionProxy) => Promise<void>,
  proxy: SessionProxy,
): Promise<number> {
  const { port } = await listen((socket) => {
    void handler(socket, proxy)
  })
  return port
}

describe("HTTP proxy", () => {
  it("denies CONNECT with a 403 and the marker header", async () => {
    const proxy = fakeProxy({ decision: deny("user", "denied by test") })
    const port = await startProxyHandler(handleHttpConnection, proxy)
    const client = await connectTo(port)
    client.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
    const response = await readUntil(client, "\r\n\r\n")
    expect(response).toContain("HTTP/1.1 403 Network access to example.com:443 denied")
    expect(response).toContain("X-OpenCode-Sandbox-Denied: 1")
  })

  it("denies absolute-form HTTP with a 403 body and does not contact upstream", async () => {
    let resolved = 0
    const proxy = fakeProxy({
      decision: deny("user", "denied by test"),
      onResolve: () => {
        resolved += 1
      },
    })
    const port = await startProxyHandler(handleHttpConnection, proxy)
    const client = await connectTo(port)
    client.write("GET http://example.com/path HTTP/1.1\r\nHost: example.com\r\n\r\n")
    const response = await readToEnd(client)
    expect(response).toContain("HTTP/1.1 403 Network access to example.com:80 denied")
    expect(response).toContain("X-OpenCode-Sandbox-Denied: 1")
    expect(response).toContain("The OpenCode sandbox denied HTTP access to example.com:80.")
    expect(response).toContain("Reason (user): denied by test")
    expect(response).toContain("shell_network")
    expect(resolved).toBe(0)
  })

  it("tunnels CONNECT to the resolved target", async () => {
    const { port: upstreamPort } = await listen((socket) => {
      socket.on("data", (chunk) => socket.write(chunk))
    })
    const proxy = fakeProxy({ target: { address: "127.0.0.1", family: 4, port: upstreamPort } })
    const port = await startProxyHandler(handleHttpConnection, proxy)
    const client = await connectTo(port)
    client.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
    const response = await readUntil(client, "\r\n\r\n")
    expect(response).toContain("200 Connection Established")

    client.write("ping")
    const echoed = await readBytes(client, 4)
    expect(echoed.toString()).toBe("ping")
  })

  it("forwards absolute-form requests as origin-form", async () => {
    let received = ""
    const { port: upstreamPort } = await listen((socket) => {
      socket.on("data", (chunk) => {
        received += chunk.toString("latin1")
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
      })
    })
    const proxy = fakeProxy({ target: { address: "127.0.0.1", family: 4, port: upstreamPort } })
    const port = await startProxyHandler(handleHttpConnection, proxy)
    const client = await connectTo(port)
    client.write("GET http://example.com/path?q=1 HTTP/1.1\r\nHost: example.com\r\nProxy-Connection: keep-alive\r\n\r\n")
    const response = await readUntil(client, "ok")
    expect(response).toContain("HTTP/1.1 200 OK")
    expect(received.startsWith("GET /path?q=1 HTTP/1.1\r\n")).toBe(true)
    expect(received.toLowerCase()).not.toContain("proxy-connection")
  })
})

describe("SOCKS proxy", () => {
  it("tunnels a CONNECT request", async () => {
    const { port: upstreamPort } = await listen((socket) => {
      socket.on("data", (chunk) => socket.write(chunk))
    })
    const proxy = fakeProxy({ target: { address: "127.0.0.1", family: 4, port: upstreamPort } })
    const port = await startProxyHandler(handleSocksConnection, proxy)
    const client = await connectTo(port)

    client.write(Buffer.from([0x05, 0x01, 0x00]))
    const greeting = await readBytes(client, 2)
    expect([...greeting]).toEqual([0x05, 0x00])

    const host = Buffer.from("example.com")
    client.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, Buffer.from([0x00, 0x50])]),
    )
    const reply = await readBytes(client, 10)
    expect([...reply.slice(0, 2)]).toEqual([0x05, 0x00])

    client.write("ping")
    expect((await readBytes(client, 4)).toString()).toBe("ping")
  })

  it("denies with reply code 0x02", async () => {
    const proxy = fakeProxy({ decision: deny("user", "denied by test") })
    const port = await startProxyHandler(handleSocksConnection, proxy)
    const client = await connectTo(port)

    client.write(Buffer.from([0x05, 0x01, 0x00]))
    await readBytes(client, 2)
    const host = Buffer.from("example.com")
    client.write(
      Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]), host, Buffer.from([0x00, 0x50])]),
    )
    const reply = await readBytes(client, 10)
    expect(reply[1]).toBe(0x02)
  })
})

describe("session proxy approval coalescing", () => {
  it("coalesces concurrent requests for the same host and port", async () => {
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const proxy = new SessionProxy("ses_approval", {
      config,
      logger,
      policy: new NetworkPolicy([80, 443]),
      approval: {
        requestHost: async () => {
          calls += 1
          await gate
          return ALLOW
        },
      } as never,
    })

    const first = proxy.requestHost({ host: "example.com", port: 443, protocol: "https" })
    const second = proxy.requestHost({ host: "example.com", port: 443, protocol: "socks" })
    release?.()

    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual({ allowed: true })
    expect(b).toEqual({ allowed: true })
    expect(calls).toBe(1)
  })
})
