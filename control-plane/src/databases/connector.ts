import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'
import {
  databaseLinks,
  databaseReplications,
  deployments,
  services,
  tenantDatabases,
} from '../db/schema.js'
import { projectDatabaseNetwork } from './engines.js'

type Config = AppContext['config']
export function connectorEnabled(config: Config) {
  return Boolean(
    config?.DATABASE_CONNECTOR_DIGEST &&
    config.REGISTRY_URL &&
    config.PUBLIC_API_URL?.startsWith('https://'),
  )
}
export function connectorSpec(
  config: Config,
  deployment: string,
  node: string,
  link: string,
  db: typeof tenantDatabases.$inferSelect,
) {
  if (!connectorEnabled(config) || !db.nodeId || node === db.nodeId) return null
  const token = createHmac(
    'sha256',
    Buffer.from(config.SECRETS_MASTER_KEY, 'base64'),
  )
    .update(
      JSON.stringify([
        'database-connector-v1',
        deployment,
        node,
        link,
        db.id,
        db.fleetId,
        db.generation,
        db.nodeId,
      ]),
    )
    .digest('hex')
  const registry = config
    .REGISTRY_URL!.replace(/^https?:\/\//, '')
    .replace(/\/$/, '')
  return {
    id: link,
    fleet_id: db.fleetId,
    name: db.name,
    engine: db.engine,
    network: projectDatabaseNetwork(db.fleetId, 'connector:' + deployment),
    image:
      registry +
      '/fleet-databases/connector@' +
      config.DATABASE_CONNECTOR_DIGEST,
    url:
      config.PUBLIC_API_URL!.replace(/^https:/, 'wss:').replace(/\/$/, '') +
      '/database-links/' +
      deployment +
      '/' +
      link,
    token,
  }
}

export async function authorizeConnector(
  ctx: AppContext,
  deployment: string,
  link: string,
  port: number,
  token: string,
) {
  if (!/^[a-f0-9]{64}$/.test(token)) return null
  const [row] = await ctx.db
    .select({ node: deployments.nodeId, db: tenantDatabases })
    .from(deployments)
    .innerJoin(services, eq(services.id, deployments.serviceId))
    .innerJoin(databaseLinks, eq(databaseLinks.serviceId, services.id))
    .innerJoin(
      tenantDatabases,
      eq(tenantDatabases.id, databaseLinks.databaseId),
    )
    .where(
      and(
        eq(deployments.id, deployment),
        eq(databaseLinks.id, link),
        inArray(deployments.status, ['deploying', 'running']),
        eq(services.fleetId, tenantDatabases.fleetId),
        eq(services.project, tenantDatabases.project),
        eq(tenantDatabases.status, 'running'),
      ),
    )
  if (
    !row?.node ||
    row.db.deletedAt ||
    !(row.db.engine === 'redis' ? [6379] : [5432, 6432]).includes(port)
  )
    return null
  const spec = connectorSpec(ctx.config, deployment, row.node, link, row.db)
  return spec && timingSafeEqual(Buffer.from(spec.token), Buffer.from(token))
    ? row.db
    : null
}

export function replicationConnectorSpec(
  config: Config,
  source: typeof tenantDatabases.$inferSelect,
  replica: typeof tenantDatabases.$inferSelect,
) {
  if (
    !connectorEnabled(config) ||
    !source.nodeId ||
    !replica.nodeId ||
    source.id === replica.id ||
    source.engine !== replica.engine
  )
    return null
  const token = createHmac(
    'sha256',
    Buffer.from(config.SECRETS_MASTER_KEY, 'base64'),
  )
    .update(
      JSON.stringify([
        'database-replication-v1',
        source.id,
        replica.id,
        source.fleetId,
        source.generation,
        replica.generation,
        source.nodeId,
        replica.nodeId,
      ]),
    )
    .digest('hex')
  const registry = config
    .REGISTRY_URL!.replace(/^https?:\/\//, '')
    .replace(/\/$/, '')
  return {
    id: replica.id,
    fleet_id: source.fleetId,
    network: projectDatabaseNetwork(source.fleetId, source.project),
    name: source.name,
    engine: source.engine,
    image:
      registry +
      '/fleet-databases/connector@' +
      config.DATABASE_CONNECTOR_DIGEST,
    url:
      config.PUBLIC_API_URL!.replace(/^https:/, 'wss:').replace(/\/$/, '') +
      '/database-replication/' +
      source.id +
      '/' +
      replica.id,
    token,
    source_id: source.id,
    purpose: 'replication' as const,
  }
}

export async function authorizeReplicationConnector(
  ctx: AppContext,
  sourceId: string,
  replicaId: string,
  port: number,
  token: string,
) {
  if (!/^[a-f0-9]{64}$/.test(token)) return null
  const [replication] = await ctx.db
    .select({ primaryId: databaseReplications.primaryId })
    .from(databaseReplications)
    .where(
      and(
        eq(databaseReplications.primaryId, sourceId),
        eq(databaseReplications.replicaId, replicaId),
      ),
    )
  if (!replication) return null
  const [source, replica] = await Promise.all([
    ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, sourceId))
      .then((rows) => rows[0]),
    ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, replicaId))
      .then((rows) => rows[0]),
  ])
  if (
    !source ||
    !replica ||
    source.deletedAt ||
    replica.deletedAt ||
    source.status !== 'running' ||
    !source.nodeId ||
    !replica.nodeId ||
    !(source.engine === 'redis' ? [6379] : [5432]).includes(port)
  )
    return null
  const spec = replicationConnectorSpec(ctx.config, source, replica)
  if (!spec || !timingSafeEqual(Buffer.from(spec.token), Buffer.from(token)))
    return null
  return source
}
