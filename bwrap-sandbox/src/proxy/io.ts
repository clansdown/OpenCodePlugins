import type { Socket } from "node:net"

/** Buffered reader that preserves bytes after the last consumed frame. */
export class ByteReader {
  private buffer: Buffer = Buffer.alloc(0)
  private pending?: { resolve: () => void; reject: (error: Error) => void }
  private failure?: Error
  private detached = false

  private readonly onData = (chunk: Buffer) => {
    if (this.detached) return
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.wake()
  }

  private readonly onError = (error: Error) => {
    this.fail(error)
  }

  private readonly onEnd = () => {
    this.fail(new Error("connection closed"))
  }

  constructor(
    private readonly socket: Socket,
    private readonly maxBuffer: number,
  ) {
    socket.on("data", this.onData)
    socket.on("error", this.onError)
    socket.on("end", this.onEnd)
    socket.on("close", this.onEnd)
  }

  private wake() {
    const pending = this.pending
    this.pending = undefined
    pending?.resolve()
  }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    const pending = this.pending
    this.pending = undefined
    pending?.reject(error)
  }

  private more(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    return new Promise<void>((resolve, reject) => {
      this.pending = { resolve, reject }
    })
  }

  async readUntil(marker: Buffer): Promise<Buffer> {
    for (;;) {
      const index = this.buffer.indexOf(marker)
      if (index >= 0) {
        const end = index + marker.length
        const out = this.buffer.subarray(0, end)
        this.buffer = this.buffer.subarray(end)
        return Buffer.from(out)
      }
      if (this.buffer.length > this.maxBuffer) throw new Error("frame exceeds size limit")
      await this.more()
    }
  }

  async readExact(length: number): Promise<Buffer> {
    if (length > this.maxBuffer) throw new Error("frame exceeds size limit")
    while (this.buffer.length < length) await this.more()
    const out = this.buffer.subarray(0, length)
    this.buffer = this.buffer.subarray(length)
    return Buffer.from(out)
  }

  /** Stops reading and returns buffered bytes for raw piping. */
  detach(): Buffer {
    if (this.detached) return this.buffer
    this.detached = true
    this.socket.off("data", this.onData)
    this.socket.off("error", this.onError)
    this.socket.off("end", this.onEnd)
    this.socket.off("close", this.onEnd)
    this.socket.pause()
    const rest = this.buffer
    this.buffer = Buffer.alloc(0)
    return rest
  }
}

export function pipeSockets(a: Socket, b: Socket): void {
  const destroyBoth = () => {
    a.destroy()
    b.destroy()
  }
  a.on("error", destroyBoth)
  b.on("error", destroyBoth)
  a.pipe(b)
  b.pipe(a)
}

export function setIdleTimeout(socket: Socket, ms: number): void {
  if (ms <= 0) return
  socket.setTimeout(ms, () => socket.destroy())
}

export function writeSocket(socket: Socket, data: string | Buffer): void {
  try {
    socket.write(data)
  } catch {
    socket.destroy()
  }
}

export function closeSocket(socket: Socket): void {
  try {
    socket.end()
  } catch {
    socket.destroy()
  }
}
