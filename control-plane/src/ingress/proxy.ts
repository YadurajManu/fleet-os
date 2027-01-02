import { recordTraffic } from './traffic.js'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { Socket } from 'node:net'
import { resolveRoute, type Route } from './routes.js'
import type { AppContext } from '../api/context.js'

export type IngressServer = { close: () => Promise<void>; port: number }

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
])

/**
 * The public edge (PRD 7.4).
 *
 * Resolves the Host header to whichever node currently runs the service and
 * streams the request there. Deliberately a separate listener from the API:
 * this port is exposed to the internet, and the control-plane API is not.
 *
 * Streaming rather than buffering matters — a file upload through a buffering
 * proxy is a memory limit waiting to be hit.
 */
export function startIngress(
  ctx: AppContext,
  opts: {
    port: number
    host?: string
    log?: { info: (o: unknown, m: string) => void; warn: (o: unknown, m: string) => void }
  }
): Promise<IngressServer> {
  const server = createServer((req, res) => {
    void handle(ctx, req, res, opts.log)
  })

  server.on('upgrade', (req, socket, head) => {
    void handleUpgrade(ctx, req, socket, head, opts.log)
  })

  // A hung upstream must not hold a socket open indefinitely.
  server.requestTimeout = 120_000
  server.headersTimeout = 30_000

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : opts.port
      resolve({
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      })
    })
  })
}

async function handle(
  ctx: AppContext,
  req: IncomingMessage,
  res: ServerResponse,
  log?: { info: (o: unknown, m: string) => void; warn: (o: unknown, m: string) => void }
) {
  const host = req.headers.host
  if (!host) return fail(res, 400, 'no_host', 'Request has no Host header')

  const startedAt = performance.now()
  const socket = res.socket
  const before = socket?.bytesWritten ?? 0
  let route
  try {
    route = await resolveRoute(ctx, host)
  } catch (err) {
    log?.warn({ err, host }, 'ingress route lookup failed')
    return fail(res, 503, 'lookup_failed', 'Could not resolve this hostname right now')
  }

  if (!route) {
    // Distinguishable from an upstream 404 on purpose: this means the fleet
    // has nothing serving that name, which is a different fix entirely.
    return fail(
      res,
      404,
      'no_route',
      `Nothing in this fleet is serving "${host}". Check \`fleet services\` for its hostname, ` +
        `and that a deployment is running.`
    )
  }

  const resolved = route
  res.once('finish', () => {
    const bytes = Math.max(0, (socket?.bytesWritten ?? before) - before)
    void recordTraffic(ctx, resolved, res.statusCode, performance.now() - startedAt, bytes,
      res.statusCode >= 500 && res.hasHeader('x-fleet-ingress')).catch(() => {})
  })

  if (route.redirect) {
    const path = req.url?.startsWith('/') ? req.url : '/'
    res.writeHead(route.redirect.code, { location: `https://${route.redirect.host}${path}`, 'cache-control': 'no-store' })
    res.end()
    return
  }

  const [upstreamHost, upstreamPort] = route.upstream.split(':')
  const targetPort = Number(upstreamPort)

  const headers = forwardedHeaders(req, host, route)

  // Agents from before raw streams carry one whole request and one whole
  // response per message. Kept so a fleet can be upgraded a node at a time.
  const tunnelled = Boolean(ctx.tunnels?.has(route.nodeId))
  if (tunnelled && !ctx.tunnels.supportsStreams(route.nodeId)) {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on('end', async () => {
      try {
        const bodyBuf = Buffer.concat(chunks)
        const tunnelRes = await ctx.tunnels.forwardHttpRequest(
          route.nodeId,
          targetPort,
          { method: req.method, url: req.url, headers },
          bodyBuf
        )

        const outHeaders: Record<string, string> = { ...(tunnelRes.headers || {}) }
        for (const key of Object.keys(outHeaders)) {
          if (HOP_BY_HOP.has(key.toLowerCase())) delete outHeaders[key]
        }
        outHeaders['x-fleet-node'] = route.nodeName
        outHeaders['x-fleet-tunnel'] = 'active'

        const respBody = tunnelRes.body ? Buffer.from(tunnelRes.body, 'base64') : Buffer.alloc(0)
        outHeaders['content-length'] = String(respBody.length)

        res.writeHead(tunnelRes.status || 200, outHeaders)
        res.end(respBody)
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        log?.warn({ err, host, nodeId: route.nodeId }, 'tunnel request failed')
        if (!res.headersSent) {
          fail(res, 502, 'tunnel_error', `Tunnel forwarding failed: ${message}`)
        }
      }
    })
    return
  }

  // Idle, not total: a long download is fine, a silent upstream is not. An
  // event stream is exempt, because being silent is most of what it does.
  let idle: NodeJS.Timeout | undefined
  let endless = false
  const touch = () => {
    clearTimeout(idle)
    if (endless) return
    idle = setTimeout(() => {
      if (!res.headersSent) fail(res, 504, 'upstream_timeout', `${route.nodeName} did not respond in time`)
      upstream.destroy()
    }, IDLE_MS)
  }

  const upstream = httpRequest(
    {
      host: upstreamHost,
      port: targetPort,
      method: req.method,
      path: req.url,
      headers,
      ...throughTunnel(ctx, route, targetPort),
    },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers }
      for (const key of Object.keys(outHeaders)) {
        if (HOP_BY_HOP.has(key.toLowerCase())) delete outHeaders[key]
      }
      // Useful when debugging why a request landed where it did, and honest
      // about the fact that placement moves.
      outHeaders['x-fleet-node'] = route.nodeName
      if (tunnelled) outHeaders['x-fleet-tunnel'] = 'active'
      endless = (upstreamRes.headers['content-type'] ?? '').startsWith('text/event-stream')
      touch()
      upstreamRes.on('data', touch)
      // The status line is already out, so a failure here can only be shown by
      // cutting the response short. Ending it normally would pass off half a
      // file as a whole one.
      upstreamRes.on('error', () => res.destroy())
      res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
      res.flushHeaders()
      upstreamRes.pipe(res)
    }
  )

  // A visitor who leaves must not keep a connection open on the node.
  res.on('close', () => {
    clearTimeout(idle)
    upstream.destroy()
  })

  upstream.on('error', (err) => {
    clearTimeout(idle)
    if (res.headersSent || res.destroyed) return
    log?.warn({ err, host, upstream: route.upstream }, 'ingress upstream failed')
    fail(
      res,
      502,
      'upstream_unreachable',
      `Could not reach ${route.serviceName} on ${route.nodeName}. ` +
        `If that node just went offline, the service is being rescheduled — retry shortly.`
    )
  })

  touch()
  req.on('data', touch)
  req.pipe(upstream)
}

const IDLE_MS = 60_000

/** Reach the node through its tunnel when it has one, directly when it does not. */
function throughTunnel(ctx: AppContext, route: Route, port: number) {
  if (!ctx.tunnels?.supportsStreams(route.nodeId)) return {}
  // Node accepts any Duplex here; only the type insists on a net.Socket.
  return { createConnection: () => ctx.tunnels.openStream(route.nodeId, port) as unknown as Socket }
}

/**
 * WebSockets: editors, live dashboards, chat.
 *
 * The handshake is an ordinary request, so it is routed and given the same
 * forwarded headers as any other. Once the service agrees, the two sockets are
 * joined and nothing here looks at the traffic again.
 */
async function handleUpgrade(
  ctx: AppContext,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  log?: { warn: (o: unknown, m: string) => void }
) {
  socket.on('error', () => socket.destroy())
  const refuse = (status: string) => {
    if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`)
  }

  const host = req.headers.host
  if (!host) return refuse('400 Bad Request')
  const route = await resolveRoute(ctx, host).catch(() => undefined)
  if (route === undefined) return refuse('503 Service Unavailable')
  if (!route) return refuse('404 Not Found')
  if (route.redirect) return refuse('400 Use primary hostname')
  if (ctx.tunnels?.has(route.nodeId) && !ctx.tunnels.supportsStreams(route.nodeId)) {
    log?.warn({ host, nodeId: route.nodeId }, 'WebSocket refused: this node needs a newer agent')
    return refuse('501 Not Implemented')
  }

  const [upstreamHost, upstreamPort] = route.upstream.split(':')
  const headers = forwardedHeaders(req, host, route)
  // Any other protocol, such as the h2c some clients offer, is declined by
  // leaving it out: the service then answers as it would a plain request.
  if (req.headers.upgrade?.toLowerCase() === 'websocket') {
    headers.connection = 'Upgrade'
    headers.upgrade = 'websocket'
  }

  const upstream = httpRequest({
    host: upstreamHost,
    port: Number(upstreamPort),
    method: req.method,
    path: req.url,
    headers,
    ...throughTunnel(ctx, route, Number(upstreamPort)),
  })
  const handshake = setTimeout(() => upstream.destroy(new Error('handshake timed out')), IDLE_MS)
  socket.on('close', () => {
    clearTimeout(handshake)
    upstream.destroy()
  })

  const statusLine = (res: IncomingMessage) => {
    const lines = [`HTTP/1.1 ${res.statusCode} ${res.statusMessage}`]
    for (let i = 0; i < res.rawHeaders.length; i += 2) {
      const name = res.rawHeaders[i]!
      const hop = HOP_BY_HOP.has(name.toLowerCase())
      if (!hop || res.statusCode === 101) lines.push(`${name}: ${res.rawHeaders[i + 1]}`)
    }
    if (res.statusCode !== 101) lines.push('connection: close')
    return lines.join('\r\n') + '\r\n\r\n'
  }

  upstream.on('upgrade', (res, peer, peerHead) => {
    clearTimeout(handshake)
    socket.write(statusLine(res))
    if (peerHead.length) socket.write(peerHead)
    if (head.length) peer.write(head)
    peer.on('error', () => socket.destroy())
    peer.on('close', () => socket.destroy())
    socket.on('close', () => peer.destroy())
    socket.pipe(peer).pipe(socket)
  })
  upstream.on('response', (res) => {
    clearTimeout(handshake)
    socket.write(statusLine(res))
    res.pipe(socket)
  })
  upstream.on('error', (err) => {
    clearTimeout(handshake)
    log?.warn({ err, host }, 'WebSocket upstream failed')
    refuse('502 Bad Gateway')
  })
  upstream.end()
}

/**
 * The headers to send upstream, for either route to the node.
 *
 * Shared by the direct and the tunnel branch deliberately. These used to be
 * built inline on the direct path only, so a service reached through a tunnel
 * saw the control plane as its client: no real IP to rate-limit or audit by, and
 * no forwarded host to build absolute URLs from. Which headers go upstream is a
 * policy question and belongs in one place; how the bytes reach the node is the
 * transport's problem.
 */
export function forwardedHeaders(
  req: Pick<IncomingMessage, 'headers'> & { socket: Pick<IncomingMessage['socket'], 'remoteAddress'> },
  host: string,
  route: { nodeName: string; serviceName: string }
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(key.toLowerCase())) continue
    headers[key] = value
  }

  // Append rather than replace: we are one hop in a chain that starts at
  // Cloudflare, and an app that wants the original client reads the first entry.
  const priorFor = req.headers['x-forwarded-for']
  const chain = Array.isArray(priorFor) ? priorFor.join(', ') : priorFor
  const clientIp = req.socket.remoteAddress ?? ''
  headers['x-forwarded-for'] = chain ? `${chain}, ${clientIp}` : clientIp

  headers['x-forwarded-host'] = host

  // Whatever is in front of us terminated TLS and said so. Overwriting that
  // with "http" is how an app ends up issuing http:// redirects for an https://
  // site, so an inbound value wins; "http" is only the direct-connection case.
  const proto = req.headers['x-forwarded-proto']
  headers['x-forwarded-proto'] = (Array.isArray(proto) ? proto[0] : proto) ?? 'http'

  headers['x-fleet-node'] = route.nodeName
  headers['x-fleet-service'] = route.serviceName
  return headers
}

function fail(res: ServerResponse, status: number, code: string, message: string) {
  const body = JSON.stringify({ error: { code, message } })
  res.setHeader('x-fleet-ingress', code)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}
