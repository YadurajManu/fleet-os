import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'
import {
  databaseLinks,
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
