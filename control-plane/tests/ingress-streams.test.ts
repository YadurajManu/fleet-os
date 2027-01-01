import { test, describe, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { connect, type Socket } from 'node:net'
import { createServer, request, type IncomingMessage, type Server } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'

import type { AppContext } from '../src/api/context.js'
import { startIngress, type IngressServer } from '../src/ingress/proxy.js'
import { TunnelRegistry } from '../src/tunnel/registry.js'

/** The agent's half of the protocol, as agent/internal/tunnel/stream.go speaks it. */
function fakeAgent(url: string) {
  const ws = new WebSocket(url)
  const open = new Map<string, Socket>()
  const send = (message: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(message))
  ws.on('open', () => send({ type: 'hello', streams: 1 }))
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString()) as { type: string; id: string; port: number; data: string }
    if (m.type === 'stream_open') {
      const socket = connect(m.port, '127.0.0.1')
      open.set(m.id, socket)
      socket.on('data', (d) => send({ type: 'stream_data', id: m.id, data: d.toString('base64') }))
      socket.on('error', (e) => send({ type: 'stream_close', id: m.id, error: e.message }))
      socket.on('close', () => {
        open.delete(m.id)
        send({ type: 'stream_close', id: m.id })
      })
    } else if (m.type === 'stream_data') {
      const data = Buffer.from(m.data, 'base64')
      open.get(m.id)?.write(data, () => send({ type: 'stream_ack', id: m.id, n: data.length }))
    } else if (m.type === 'stream_close') open.get(m.id)?.destroy()
  })
  return { ws, open }
}

describe('a service behind a tunnel behaves as it would directly', () => {
  let app: Server
  let edge: Server
  let ingress: IngressServer
  let agent: ReturnType<typeof fakeAgent>
  let port: number
  const big = Buffer.alloc(3 * 1024 * 1024, 'fleet')

  const get = (path: string, opts: { method?: string; body?: Buffer; headers?: Record<string, string> } = {}) =>
    new Promise<IncomingMessage>((resolve, reject) => {
      const req = request(
        { port: ingress.port, path, method: opts.method, headers: { host: 'app.test', ...opts.headers } },
        resolve
      )
      req.on('error', reject)
      req.end(opts.body)
    })
  const read = async (res: IncomingMessage) => {
    const chunks: Buffer[] = []
    for await (const c of res) chunks.push(c as Buffer)
    return Buffer.concat(chunks)
  }

  before(async () => {
    app = createServer((req, res) => {
      if (req.url === '/login') {
        res.writeHead(302, { location: '/home', 'set-cookie': ['session=abc', 'csrf=def'] }).end()
      } else if (req.url === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: hello\n\n') // and never ends
      } else if (req.url === '/big') {
        res.end(big)
      } else if (req.url === '/upload') {
        let size = 0
        req.on('data', (c: Buffer) => (size += c.length)).on('end', () => res.end(String(size)))
      } else res.end(JSON.stringify({ upgrade: req.headers.upgrade ?? null, host: req.headers.host }))
    })
    const sockets = new WebSocketServer({ server: app })
    sockets.on('connection', (ws, req) => ws.on('message', (d) => ws.send(`${req.headers['x-forwarded-host']}:${d}`)))
    await once(app.listen(0), 'listening')
    port = (app.address() as { port: number }).port

    const route = { hostname: 'app.test', nodeId: 'node-1', nodeName: 'pi', serviceName: 'web', upstream: `10.0.0.1:${port}` }
    const ctx = { redis: { get: async () => JSON.stringify([route]) } } as unknown as AppContext
    ctx.tunnels = new TunnelRegistry(ctx)

    edge = createServer()
    new WebSocketServer({ server: edge }).on('connection', (ws) => ctx.tunnels.register('node-1', ws))
    await once(edge.listen(0), 'listening')
    agent = fakeAgent(`ws://127.0.0.1:${(edge.address() as { port: number }).port}`)
    await once(agent.ws, 'open')
    while (!ctx.tunnels.supportsStreams('node-1')) await new Promise((r) => setTimeout(r, 5))
    ingress = await startIngress(ctx, { port: 0, host: '127.0.0.1' })
  })

  after(async () => {
    agent.ws.terminate()
    app.closeAllConnections()
    app.close()
    edge.close()
    await ingress.close()
  })

  test('a login keeps its redirect and every cookie', async () => {
    const res = await get('/login')
    assert.equal(res.statusCode, 302)
    assert.equal(res.headers.location, '/home')
    assert.deepEqual(res.headers['set-cookie'], ['session=abc', 'csrf=def'])
    res.resume()
  })

  test('an event stream arrives while it is still open, and leaving closes it', async () => {
    const res = await get('/events')
    const [first] = (await once(res, 'data')) as [Buffer]
    assert.equal(first.toString(), 'data: hello\n\n')
    res.destroy()
    for (let i = 0; i < 100 && agent.open.size; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(agent.open.size, 0)
  })

  test('bodies larger than the window survive in both directions', async () => {
    assert.ok((await read(await get('/big'))).equals(big))
    const uploaded = await read(
      await get('/upload', { method: 'POST', body: big, headers: { 'content-length': String(big.length) } })
    )
    assert.equal(uploaded.toString(), String(big.length))
  })

  test('a WebSocket connects and carries messages', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${ingress.port}/`, { headers: { host: 'app.test' } })
    await once(ws, 'open')
    ws.send('ping')
    const [reply] = (await once(ws, 'message')) as [Buffer]
    assert.equal(reply.toString(), 'app.test:ping')
    ws.close()
    await once(ws, 'close')
  })

  test('an offer of any other protocol is answered as a plain request', async () => {
    const res = await get('/', { headers: { connection: 'Upgrade, HTTP2-Settings', upgrade: 'h2c' } })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(JSON.parse((await read(res)).toString()), { upgrade: null, host: 'app.test' })
  })

  // Last: it takes the service away.
  test('a service that is not listening is a 502, not a hang', async () => {
    app.closeAllConnections()
    await new Promise((r) => app.close(r))
    const res = await get('/')
    assert.equal(res.statusCode, 502)
    res.resume()
  })
})
