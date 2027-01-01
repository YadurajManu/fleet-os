import { Duplex } from 'node:stream'

/** Bytes either side may send before the other acknowledges them. Must match the agent. */
export const STREAM_WINDOW = 256 * 1024
const CHUNK = 32 * 1024

/**
 * One TCP connection to a port on a node, carried over its reverse tunnel.
 *
 * Carrying bytes rather than whole HTTP messages is the point. The older
 * request/response messages had to decide what a response was, and got it wrong
 * in ways only some applications notice: redirects were followed on the node, so
 * a login lost the cookie set beside its 302; only the first Set-Cookie
 * survived; an event stream never ended and so never arrived; and a WebSocket
 * could not be expressed at all. With a plain byte stream, Node's own HTTP
 * client handles every one of those.
 *
 * Each direction has a fixed window, so one slow reader holds back its own
 * stream instead of filling memory or the tunnel everybody shares.
 */
export class TunnelStream extends Duplex {
  private credit = STREAM_WINDOW
  private unblock: (() => void) | null = null
  private unacked = 0
  private hungUp = false

  constructor(
    private readonly send: (message: Record<string, unknown>) => boolean,
    private readonly forget: () => void
  ) {
    super({ allowHalfOpen: false })
  }

  /** Bytes from the node. Acknowledged only once whoever reads them keeps up. */
  receive(data: Buffer) {
    if (this.destroyed || this.readableEnded) return
    this.unacked += data.length
    if (this.push(data)) this.acknowledge()
  }

  /** The node has consumed some of what was sent. */
  grant(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return
    this.credit = Math.min(STREAM_WINDOW, this.credit + bytes)
    const unblock = this.unblock
    this.unblock = null
    unblock?.()
  }

  /** The node's end closed: cleanly, or because it could not connect. */
  remoteClose(error?: string) {
    this.hungUp = true
    if (error) this.destroy(new Error(error))
    else this.push(null)
  }

  override _read() {
    this.acknowledge()
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    let rest = chunk
    const flush = () => {
      while (rest.length) {
        if (this.credit <= 0) {
          this.unblock = flush
          return
        }
        const part = rest.subarray(0, Math.min(CHUNK, this.credit))
        if (!this.send({ type: 'stream_data', data: part.toString('base64') })) {
          done(new Error('The node disconnected'))
          return
        }
        this.credit -= part.length
        rest = rest.subarray(part.length)
      }
      done()
    }
    flush()
  }

  override _final(done: (error?: Error | null) => void) {
    this.close()
    done()
    // Nothing is left to say in either direction, and a detached HTTP parser
    // will not read the end that would otherwise trigger cleanup.
    setImmediate(() => this.destroy())
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    this.close()
    this.forget()
    done(error)
  }

  private acknowledge() {
    if (!this.unacked || this.hungUp) return
    this.send({ type: 'stream_ack', n: this.unacked })
    this.unacked = 0
  }

  private close() {
    if (this.hungUp) return
    this.hungUp = true
    this.send({ type: 'stream_close' })
  }
}
