import { replicationAlerts } from './replication.js'
import type { AppContext } from '../api/context.js'
import { ApiError } from '../api/errors.js'
import type { tenantDatabases } from '../db/schema.js'
import { databaseReplications } from '../db/schema.js'
import { eq } from 'drizzle-orm'
import { databaseEnginePlugin } from './engines.js'
import { storedCredentials } from './lifecycle.js'
import type { DatabaseTunnel } from './tunnel.js'

export function metricAlerts(metrics: Record<string, unknown>, diskMb: number) {
  const alerts = replicationAlerts(metrics.replication)
  const connections = metrics.connections as
    { active: number; idle: number; max: number } | undefined
  if (
    connections &&
    connections.max > 0 &&
    connections.active + connections.idle >= connections.max * 0.9
  )
    alerts.push('Connections have reached 90% of the server limit.')
  if (Number(metrics.blocked) > 0)
    alerts.push('PostgreSQL sessions are waiting on locks.')
  if (diskMb > 0 && Number(metrics.size_bytes) >= diskMb * 1048576 * 0.9)
    alerts.push('Database size has reached 90% of the disk allocation.')
  if (
    Number(metrics.maxmemory) > 0 &&
    Number(metrics.used_memory) >= Number(metrics.maxmemory) * 0.9
  )
    alerts.push('Redis memory usage has reached 90% of its limit.')
  if (
    metrics.aof_last_write_status === 'err' ||
    metrics.rdb_last_bgsave_status === 'err' ||
    metrics.aof_last_bgrewrite_status === 'err'
  )
    alerts.push('Redis reported a persistence failure.')
  const archive = metrics.archiver as
    | { last_failed_time: string | null; last_archived_time: string | null }
    | undefined
  if (
    archive?.last_failed_time &&
    (!archive.last_archived_time ||
      Date.parse(archive.last_failed_time) >
        Date.parse(archive.last_archived_time))
  )
    alerts.push('The latest PostgreSQL WAL archive attempt failed.')
  return alerts
}

export async function databaseMetrics(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  db: typeof tenantDatabases.$inferSelect,
) {
  const {
    id,
    nodeId,
    fleetId,
    project,
    generation,
    name,
    version,
    mode,
    memoryMb,
    diskMb,
    images,
  } = db
  if (
    !nodeId ||
    db.deletedAt ||
    db.status !== 'running' ||
    !ctx.tunnels.has(nodeId) ||
    !images.primary
  )
    throw ApiError.conflict(
      'database_unavailable',
      'Metrics require a running database on a connected node.',
    )
  const engine = databaseEnginePlugin(db.engine)
  const command = engine.metrics({
    id,
    fleetId,
    project,
    name,
    version,
    mode,
    allocation: { memoryMb, diskMb },
    credentials: await storedCredentials(ctx, db),
    ...(typeof db.config.databaseName === 'string'
      ? { databaseNameOverride: db.config.databaseName }
      : {}),
    images: {
      primary: images.primary,
      ...(images.pooler ? { pooler: images.pooler } : {}),
    },
  })
  try {
    const stream = tunnel.open(
      {
        identity: { id, nodeId, fleetId, project, generation },
        role: 'database',
        timeoutMs: 10000,
        command,
      },
      AbortSignal.timeout(12000),
    )
    let code = -1
    stream.once('exit', (status: number) => {
      code = status
    })
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of stream) {
      size += chunk.length
      if (size > 262144) throw new Error('metrics_size')
      chunks.push(Buffer.from(chunk))
    }
    if (code !== 0) throw new Error('metrics_exit')
    const metrics = engine.parseMetrics(Buffer.concat(chunks).toString('utf8'))
    const replication = metrics.replication as
      | { role: 'primary' | 'replica'; streaming: number }
      | undefined
    const [managed] = await ctx.db
      .select({ replicaId: databaseReplications.replicaId })
      .from(databaseReplications)
      .where(eq(databaseReplications.primaryId, db.id))
      .limit(1)
    const alerts = metricAlerts(metrics, diskMb)
    if (managed && replication?.role === 'primary' && replication.streaming < 1)
      alerts.push('The managed replica is not streaming from its primary.')
    return {
      sampledAt: new Date(),
      metrics,
      alerts,
    }
  } catch {
    throw ApiError.unavailable(
      'database_metrics_unavailable',
      'Could not read database metrics. Check the agent connection and database readiness.',
    )
  }
}
