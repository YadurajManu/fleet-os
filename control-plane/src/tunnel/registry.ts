import { WebSocketServer, WebSocket } from 'ws'
import type { FastifyInstance } from 'fastify'
import type { AppContext } from '../api/context.js'
import { nodes } from '../db/schema.js'
import { eq } from 'drizzle-orm'
import { hashToken, isAgentToken } from '../lib/tokens.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { TunnelStream } from './streams.js'

export interface TunnelRequest {
  type:
    | 'http_request'
    | 'terminal_start'
    | 'terminal_data'
    | 'terminal_resize'
    | 'terminal_close'
    | 'terminal_ping'
  id: string
  port: number
  method: string
  path: string
  headers: Record<string, string>
  body?: string // base64
  // Terminal fields
  cols?: number
  rows?: number
  shell?: string
  data?: string // base64
  t?: number
}

export interface TunnelResponse {
  result?: TaskResult
  type:
    | 'http_response'
    | 'task_result'
    | 'terminal_data'
    | 'terminal_close'
    | 'terminal_pong'
    | 'hello'
    | 'stream_data'
    | 'stream_ack'
    | 'stream_close'
  id: string
  /** Sent once, by agents that can carry raw streams. */
  streams?: number
  /** Bytes acknowledged by a stream_ack. */
  n?: number
  status: number
  headers: Record<string, string>
  body?: string // base64
  error?: string
  data?: string // base64
  t?: number
}

export type TaskSpec = {
  database_network?: string
  service: string
  image: string
  platform: string
  command: string[]
  env: Record<string, string>
  registry_auth: string | null
  memory_bytes: number
  cpu_millis?: number
  timeout_ms: number
}
export type TaskResult = {
  exitCode: number
  output: string
  error?: string
  cleanupComplete?: boolean
}
const taskResult = z.object({
  exitCode: z.number().int().min(-1).max(255),
  output: z.string().max(262144),
  error: z.string().max(2000).optional(),
  cleanupComplete: z.boolean().optional(),
})

type PendingRequest = {
  /** Which node this request is waiting on, so a closing tunnel can fail only its own. */
  nodeId: string
  resolve: (res: TunnelResponse) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

/**
 * How often to ping an idle tunnel, and how long to wait for the pong.
 *
 * 25s is chosen to sit under the idle timeout of the NATs and load balancers
 * agents sit behind, which are commonly 30-60s — the ping is as much about
 * keeping the mapping alive as about detecting that it is gone.
 *
 * The agent's own read deadline must stay longer than this period, or a healthy
 * but idle tunnel tears itself down on schedule. See agent/internal/tunnel.
 */
const PING_PERIOD_MS = 25_000

/** Just enough of Fastify's logger to report a tunnel dying, passed in by the caller. */
type TunnelLogger = { warn: (obj: unknown, msg: string) => void }

export class TunnelRegistry {
  private sockets = new Map<string, WebSocket>()
  private pending = new Map<string, PendingRequest>()
  /** Maps terminal sessionId → the browser WebSocket that owns it. */
  private terminalSessions = new Map<string, WebSocket>()
  private tasks = new Map<
    string,
    { nodeId: string; finish: (result?: TaskResult, error?: Error) => void }
  >()
  /** Raw connections through a node, with the socket each one belongs to. */
  private streams = new Map<string, { ws: WebSocket; stream: TunnelStream }>()
  private streamCapable = new WeakSet<WebSocket>()
  private databaseListeners = new Set<
    (nodeId: string, message: unknown) => void
  >()

  public onDatabaseMessage(
    listener: (nodeId: string, message: unknown) => void,
  ): () => void {
    this.databaseListeners.add(listener)
    return () => {
      this.databaseListeners.delete(listener)
    }
  }

  private databaseDisconnected(nodeId: string): void {
    for (const listener of this.databaseListeners)
      listener(nodeId, { type: 'db.disconnected', version: 1 })
  }

  public runTask(
    nodeId: string,
    task: TaskSpec,
    signal: AbortSignal,
  ): Promise<TaskResult> {
    if (!this.has(nodeId))
      return Promise.reject(new Error('The task node is disconnected.'))
    if ([...this.tasks.values()].filter((t) => t.nodeId === nodeId).length >= 2)
      return Promise.reject(
        new Error('This node already has two one-off tasks running.'),
      )
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.sendBuild(nodeId, { type: 'task_cancel', id })
        finish(undefined, new Error('Task cancelled or its deadline elapsed.'))
      }
      const timer = setTimeout(cancel, task.timeout_ms + 35000)
      const finish = (result?: TaskResult, error?: Error) => {
        if (!this.tasks.delete(id)) return
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        if (error) reject(error)
        else if (result) resolve(result)
      }
      this.tasks.set(id, { nodeId, finish })
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) {
        cancel()
        return
      }
      if (!this.sendBuild(nodeId, { type: 'task_start', id, task }))
        finish(undefined, new Error('The task node disconnected.'))
    })
  }

  private failTasks(nodeId: string): void {
    for (const task of this.tasks.values()) {
      if (task.nodeId === nodeId)
        task.finish(
          undefined,
          new Error('The task node disconnected; task was not retried.'),
        )
    }
  }

  constructor(private ctx: AppContext) {}

  /**
   * Is this node reachable through a tunnel right now?
   *
   * `readyState` alone cannot answer that: a socket whose NAT mapping has expired
   * stays OPEN on both ends and simply never delivers anything, so ingress would
   * keep choosing a tunnel that swallows every request until the 30s timeout. The
   * keepalive below is what makes this answer trustworthy — it terminates a
   * socket that stops answering pings, which flips this to false and lets ingress
   * fall back to a direct connection.
   */
  public sendBuild(nodeId: string, message: unknown): boolean {
    const ws = this.sockets.get(nodeId)
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }
  public has(nodeId: string): boolean {
    const ws = this.sockets.get(nodeId)
    return Boolean(ws && ws.readyState === WebSocket.OPEN)
  }

  /** Whether this node's agent can carry raw streams. Older agents cannot. */
  public supportsStreams(nodeId: string): boolean {
    const ws = this.sockets.get(nodeId)
    return Boolean(ws && this.has(nodeId) && this.streamCapable.has(ws))
  }

  /** Connect to a port on the node itself, through its tunnel. */
  public openStream(nodeId: string, port: number): TunnelStream {
    const ws = this.sockets.get(nodeId)
    const id = randomUUID()
    const send = (message: Record<string, unknown>) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return false
      ws.send(JSON.stringify({ ...message, id }))
      return true
    }
    const stream = new TunnelStream(send, () => this.streams.delete(id))
    if (ws && send({ type: 'stream_open', port })) this.streams.set(id, { ws, stream })
    else stream.destroy(new Error(`Node ${nodeId} reverse tunnel is not connected`))
    return stream
  }

  private failStreams(ws: WebSocket): void {
    for (const entry of [...this.streams.values()])
      if (entry.ws === ws) entry.stream.destroy(new Error('The node disconnected'))
  }

  /**
   * Ping an idle tunnel and terminate it if it stops answering.
   *
   * Returns a stop function; the caller must call it on close, or the interval
   * outlives the socket it was watching.
   */
  private startKeepalive(
    nodeId: string,
    ws: WebSocket,
    log?: TunnelLogger,
  ): () => void {
    let awaitingPong = false

    const timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        clearInterval(timer)
        return
      }
      if (awaitingPong) {
        // A full period with no reply. As far as the OS is concerned this socket
        // is fine, which is precisely the failure readyState cannot see, so take
        // it down hard — `close()` waits for a peer that is not listening.
        clearInterval(timer)
        log?.warn(
          { nodeId },
          'reverse tunnel stopped answering pings, terminating',
        )
        ws.terminate()
        return
      }
      awaitingPong = true
      try {
        ws.ping()
      } catch {
        clearInterval(timer)
        ws.terminate()
      }
    }, PING_PERIOD_MS)

    ws.on('pong', () => {
      awaitingPong = false
    })

    return () => clearInterval(timer)
  }

  /**
   * Drop a node's tunnel.
   *
   * Revoking a node's credentials does not close a socket that is already
   * open (ADR 0001) — the tunnel was authenticated once at upgrade time and
   * never re-checked, so ingress could keep reaching a removed node until it
   * happened to disconnect. Called when a node is removed from a fleet.
   *
   * 1000 (normal closure) rather than an error code so the agent's reconnect
   * loop can tell "you are no longer part of this fleet" from a transient
   * network fault; its next connect attempt fails auth and stops for good.
   */
  public close(nodeId: string): boolean {
    const ws = this.sockets.get(nodeId)
    this.sockets.delete(nodeId)
    this.failTasks(nodeId)
    this.databaseDisconnected(nodeId)
    if (!ws) return false

    // Anything still waiting on this node will never be answered. Fail those
    // now rather than leaving the caller to the 30s timeout — but only this
    // node's, since the pending map is shared across every tunnel.
    for (const [id, handler] of this.pending) {
      if (handler.nodeId !== nodeId) continue
      clearTimeout(handler.timer)
      this.pending.delete(id)
      handler.reject(new Error(`Node ${nodeId} was removed from the fleet`))
    }

    try {
      ws.close(1000, 'node removed from fleet')
    } catch {
      ws.terminate()
    }
    return true
  }

  public register(nodeId: string, ws: WebSocket, log?: TunnelLogger) {
    // Close existing socket if any
    const existing = this.sockets.get(nodeId)
    if (existing && existing !== ws) {
      this.databaseDisconnected(nodeId)
      existing.close()
    }
    this.sockets.set(nodeId, ws)

    const stopKeepalive = this.startKeepalive(nodeId, ws, log)

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString()) as TunnelResponse
        if (
          typeof msg.type === 'string' &&
          msg.type.startsWith('db.') &&
          this.sockets.get(nodeId) === ws
        ) {
          for (const listener of this.databaseListeners) listener(nodeId, msg)
        } else if (
          typeof msg.type === 'string' &&
          msg.type.startsWith('build.') &&
          this.sockets.get(nodeId) === ws
        ) {
          void this.ctx.builds
            .handleMessage?.(nodeId, msg)
            .catch(() => log?.warn({ nodeId }, 'build message rejected'))
        } else if (
          msg.type === 'task_result' &&
          msg.id &&
          this.sockets.get(nodeId) === ws
        ) {
          const pending = this.tasks.get(msg.id)
          const parsed = taskResult.safeParse(msg.result)
          if (pending?.nodeId === nodeId && parsed.success)
            pending.finish(parsed.data)
        } else if (msg.type === 'hello') {
          if (msg.streams === 1) this.streamCapable.add(ws)
        } else if (
          msg.type === 'stream_data' ||
          msg.type === 'stream_ack' ||
          msg.type === 'stream_close'
        ) {
          const entry = this.streams.get(msg.id)
          // A node may only speak for streams opened on its own socket.
          if (entry?.ws !== ws) return
          if (msg.type === 'stream_data')
            entry.stream.receive(Buffer.from(msg.data ?? '', 'base64'))
          else if (msg.type === 'stream_ack') entry.stream.grant(msg.n ?? 0)
          else entry.stream.remoteClose(msg.error)
        } else if (msg.type === 'http_response' && msg.id) {
          const handler = this.pending.get(msg.id)
          if (handler) {
            clearTimeout(handler.timer)
            this.pending.delete(msg.id)
            handler.resolve(msg)
          }
        } else if (
          (msg.type === 'terminal_data' ||
            msg.type === 'terminal_close' ||
            msg.type === 'terminal_pong') &&
          msg.id
        ) {
          // Route terminal output / pong from agent back to the browser WS that started this session.
          const browserWs = this.terminalSessions.get(msg.id)
          if (browserWs && browserWs.readyState === WebSocket.OPEN) {
            browserWs.send(JSON.stringify(msg))
          }
          if (msg.type === 'terminal_close') {
            this.terminalSessions.delete(msg.id)
          }
        }
      } catch (err) {
        // ignore malformed message
      }
    })

    ws.on('close', () => {
      stopKeepalive()
      this.failStreams(ws)
      if (this.sockets.get(nodeId) === ws) {
        this.sockets.delete(nodeId)
        this.failTasks(nodeId)
        this.databaseDisconnected(nodeId)
      }
    })

    ws.on('error', () => {
      stopKeepalive()
      if (this.sockets.get(nodeId) === ws) {
        this.sockets.delete(nodeId)
        this.failTasks(nodeId)
        this.databaseDisconnected(nodeId)
      }
    })
  }

  /**
   * Send one HTTP request down a node's tunnel and wait for its response.
   *
   * Takes the headers already decided by the caller rather than reading them off
   * the raw request: the ingress proxy owns forwarding policy for both paths to a
   * node, and this only has to carry them. Multi-value headers are flattened
   * because the wire format is one string per name.
   */
  public async forwardHttpRequest(
    nodeId: string,
    port: number,
    req: {
      method?: string
      url?: string
      headers: Record<string, string | string[] | undefined>
    },
    bodyBuf?: Buffer,
  ): Promise<TunnelResponse> {
    const ws = this.sockets.get(nodeId)
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Node ${nodeId} reverse tunnel is not connected`)
    }

    const id = randomUUID()
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v) headers[k] = Array.isArray(v) ? v.join(', ') : v
    }

    const payload: TunnelRequest = {
      type: 'http_request',
      id,
      port,
      method: req.method || 'GET',
      path: req.url || '/',
      headers,
      body:
        bodyBuf && bodyBuf.length > 0 ? bodyBuf.toString('base64') : undefined,
    }

    return new Promise<TunnelResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Upstream request to node ${nodeId} timed out`))
      }, 30_000)

      this.pending.set(id, { nodeId, resolve, reject, timer })
      ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  // ─── Terminal session management ──────────────────────────────────────

  /**
   * Start a terminal session on a node. The browser WebSocket is tracked so
   * agent output can be routed back to it.
   */
  public startTerminal(
    nodeId: string,
    sessionId: string,
    browserWs: WebSocket,
    cols: number,
    rows: number,
    shell?: string,
  ): boolean {
    const agentWs = this.sockets.get(nodeId)
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return false

    this.terminalSessions.set(sessionId, browserWs)

    const payload: TunnelRequest = {
      type: 'terminal_start',
      id: sessionId,
      port: 0,
      method: '',
      path: '',
      headers: {},
      cols,
      rows,
      shell,
    }
    agentWs.send(JSON.stringify(payload))
    return true
  }

  /** Forward terminal stdin from browser to agent. */
  public sendTerminalData(
    nodeId: string,
    sessionId: string,
    data: string,
  ): boolean {
    const agentWs = this.sockets.get(nodeId)
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return false

    agentWs.send(
      JSON.stringify({
        type: 'terminal_data',
        id: sessionId,
        data,
      }),
    )
    return true
  }

  /** Forward terminal resize from browser to agent. */
  public resizeTerminal(
    nodeId: string,
    sessionId: string,
    cols: number,
    rows: number,
  ): boolean {
    const agentWs = this.sockets.get(nodeId)
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return false

    agentWs.send(
      JSON.stringify({
        type: 'terminal_resize',
        id: sessionId,
        cols,
        rows,
      }),
    )
    return true
  }

  /** Forward terminal latency ping to agent. */
  public pingTerminal(nodeId: string, sessionId: string, t: number): boolean {
    const agentWs = this.sockets.get(nodeId)
    if (!agentWs || agentWs.readyState !== WebSocket.OPEN) return false

    agentWs.send(
      JSON.stringify({
        type: 'terminal_ping',
        id: sessionId,
        t,
      }),
    )
    return true
  }

  /** Close a terminal session and clean up. */
  public closeTerminal(nodeId: string, sessionId: string): void {
    this.terminalSessions.delete(sessionId)

    const agentWs = this.sockets.get(nodeId)
    if (agentWs && agentWs.readyState === WebSocket.OPEN) {
      agentWs.send(
        JSON.stringify({
          type: 'terminal_close',
          id: sessionId,
          port: 0,
          method: '',
          path: '',
          headers: {},
        }),
      )
    }
  }

  /** Remove all terminal sessions that belong to a specific browser WS. */
  public closeTerminalSessionsForBrowser(browserWs: WebSocket): void {
    for (const [sessionId, ws] of this.terminalSessions) {
      if (ws === browserWs) {
        this.terminalSessions.delete(sessionId)
      }
    }
  }
}

/**
 * Attaches the WebSocket reverse-tunnel server to Fastify's raw http server.
 */
export function setupTunnelServer(
  app: FastifyInstance,
  ctx: AppContext,
  registry: TunnelRegistry,
) {
  const wss = new WebSocketServer({ noServer: true })

  app.server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url || '', `http://${req.headers.host}`)
    if (url.pathname !== '/agent/tunnel') {
      return // Not our path, ignore
    }

    const auth = req.headers.authorization || ''
    const token = auth.startsWith('Bearer ')
      ? auth.slice(7)
      : url.searchParams.get('token')
    if (!token || !isAgentToken(token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }

    // Authenticate agent token against nodes in DB
    try {
      const digest = hashToken(token)
      const rows = await ctx.db
        .select({ id: nodes.id, fleetId: nodes.fleetId })
        .from(nodes)
        .where(eq(nodes.agentTokenHash, digest))
        .limit(1)

      const node = rows[0]
      if (!node) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        app.log.info({ nodeId: node.id }, 'reverse tunnel connected')
        registry.register(node.id, ws, app.log)
      })
    } catch (err) {
      app.log.error({ err }, 'error authenticating tunnel upgrade')
      socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n')
      socket.destroy()
    }
  })
}
