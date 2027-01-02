import type { AppContext } from '../api/context.js'
import type { Route } from './routes.js'

const HOUR = 3600000
const key = (service: string, host: string, hour: number) => `traffic:v1:${service}:${host}:${hour}`

// Use only hosts from resolved routes. Untrusted Host headers must not create keys.
export async function recordTraffic(ctx: AppContext, route: Route, status: number, ms: number, bytes: number, upstreamError: boolean) {
  if (ctx.redis.status !== 'ready') return
  const hour = Math.floor(Date.now() / HOUR)
  const pipeline = ctx.redis.pipeline()
  for (const host of ['*', route.hostname]) {
    const id = key(route.serviceId, host, hour)
    pipeline.hincrby(id, 'requests', 1).hincrby(id, String(status), 1)
      .hincrby(id, 'duration', Math.round(ms)).hincrby(id, 'bytes', bytes)
      .expire(id, 25 * 3600)
    if (upstreamError) pipeline.hincrby(id, 'upstreamErrors', 1)
  }
  await pipeline.exec()
}

export async function readTraffic(ctx: AppContext, service: string, host: string, hours: number) {
  const now = Math.floor(Date.now() / HOUR)
  const pipeline = ctx.redis.pipeline()
  const buckets = Array.from({ length: hours }, (_, index) => now - hours + 1 + index)
  for (const hour of buckets) pipeline.hgetall(key(service, host, hour))
  const rows = await pipeline.exec()
  if (!rows) throw new Error('Traffic data unavailable')
  return buckets.map((hour, index) => {
    const [error, data] = rows[index]!
    if (error) throw error
    const fields = data as Record<string, string>
    const requests = Number(fields.requests ?? 0)
    const status = Object.fromEntries(Object.entries(fields).filter(([k]) => /^\d{3}$/.test(k)).map(([k, v]) => [k, Number(v)]))
    return { start: new Date(hour * HOUR), requests, status,
      averageMs: requests ? Math.round(Number(fields.duration) / requests) : null,
      bytes: Number(fields.bytes ?? 0), upstreamErrors: Number(fields.upstreamErrors ?? 0) }
  })
}
