import { randomUUID } from 'node:crypto'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { AppContext } from '../api/context.js'
import { ApiError } from '../api/errors.js'
import {
  databaseLinks,
  databaseMaintenance,
  databaseOperations,
  databaseReplications,
  tenantDatabases,
} from '../db/schema.js'
import { recordAudit } from '../lib/audit.js'
import { databaseMetrics } from './metrics.js'
import { engineCheck } from './access.js'
import { runtimeIntent, storedCredentials } from './lifecycle.js'
import { connectorEnabled } from './connector.js'
import { replicationSample } from './replication.js'
import { enqueueDatabaseOperation } from './operations.js'
import type { DatabaseTunnel } from './tunnel.js'
import type { EngineCommand } from './engines.js'
import type { DatabaseCreateInput } from './lifecycle.js'

const maxPromotionLag = 16 * 1048576
const active = (db: typeof tenantDatabases.$inferSelect) =>
  !db.deletedAt && db.status === 'running' && Boolean(db.nodeId)

async function primaryReplicationAccess(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  database: typeof tenantDatabases.$inferSelect,
) {
  if (database.engine !== 'postgres') return
  const credentials = await storedCredentials(ctx, database)
  if (!database.images.primary)
    throw ApiError.conflict(
      'database_image_identity_missing',
      'The primary image identity is missing.',
    )
  const intent = await runtimeIntent(
    ctx,
    database,
    { primary: database.images.primary, pooler: database.images.pooler },
    credentials,
    false,
    true,
  )
  await tunnel.runOperation(
    { ...intent, id: randomUUID(), action: 'restart' },
    AbortSignal.timeout(600000),
  )
}

export async function createManagedReplica(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  primary: typeof tenantDatabases.$inferSelect,
  input: Omit<DatabaseCreateInput, 'engine' | 'version' | 'mode'>,
  key: string,
  actor: { orgId: string; userId: string },
) {
  if (!active(primary) || primary.replicaOfId)
    throw ApiError.conflict(
      'database_replica_primary_unavailable',
      'Choose a running primary database.',
    )
  const [priorOperation] = await ctx.db
    .select({ operation: databaseOperations, replicaOfId: tenantDatabases.replicaOfId })
    .from(databaseOperations)
    .innerJoin(tenantDatabases, eq(tenantDatabases.id, databaseOperations.databaseId))
    .where(
      and(
        eq(databaseOperations.idempotencyKey, key),
        eq(tenantDatabases.fleetId, primary.fleetId),
        eq(tenantDatabases.project, primary.project),
      ),
    )
    .limit(1)
  if (priorOperation) {
    const [priorDatabase] = await ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, priorOperation.operation.databaseId))
      .limit(1)
    if (
      priorOperation.operation.kind === 'create' &&
      priorOperation.replicaOfId === primary.id
    ) {
      const { publicOperation } = await import('./lifecycle.js')
      return publicOperation(ctx, priorDatabase!, priorOperation.operation.id)
    }
    throw ApiError.conflict('idempotency_conflict', 'This key belongs to a different database operation.')
  }
  if (!connectorEnabled(ctx.config))
    throw ApiError.unavailable(
      'database_replica_connector_unavailable',
      'Configure the maintained database connector image before creating replicas.',
    )
  const [existing] = await ctx.db
    .select({ replicaId: databaseReplications.replicaId })
    .from(databaseReplications)
    .where(eq(databaseReplications.primaryId, primary.id))
    .limit(1)
  if (existing)
    throw ApiError.conflict(
      'database_replica_exists',
      'This primary already has a managed replica.',
    )
  await primaryReplicationAccess(ctx, tunnel, primary)
  const { createDatabase } = await import('./lifecycle.js')
  const result = await createDatabase(
    ctx,
    primary.fleetId,
    primary.project,
    {
      ...input,
      engine: primary.engine,
      version: primary.version,
      mode: primary.mode,
    },
    key,
    actor,
    primary.id,
  )
  return result
}

export async function replicationView(
  ctx: AppContext,
  database: typeof tenantDatabases.$inferSelect,
) {
  const [relation] = database.replicaOfId
    ? await ctx.db
        .select()
        .from(databaseReplications)
        .where(eq(databaseReplications.replicaId, database.id))
        .limit(1)
    : await ctx.db
        .select()
        .from(databaseReplications)
        .where(eq(databaseReplications.primaryId, database.id))
        .limit(1)
  if (!relation) return { role: 'primary' as const, replicas: [] }
  const replicaId = database.replicaOfId ? database.id : relation.replicaId
  const primaryId = database.replicaOfId ? database.replicaOfId : database.id
  const [primary, replica] = await Promise.all([
    ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, primaryId))
      .then((rows) => rows[0]),
    ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, replicaId))
      .then((rows) => rows[0]),
  ])
  if (!primary || !replica)
    throw ApiError.conflict(
      'database_replica_relation_missing',
      'Replica metadata is incomplete.',
    )
  return {
    role: database.replicaOfId ? ('replica' as const) : ('primary' as const),
    primary: { id: primary.id, name: primary.name },
    replicas: [
      {
        id: replica.id,
        name: replica.name,
        nodeId: replica.nodeId,
        status: replica.status,
        engine: replica.engine,
        readOnlyHost: primary.name.slice(0, 54) + '-readonly.fleet.internal',
        port: replica.engine === 'redis' ? 6379 : 5432,
        automaticFailover: relation.automaticFailover,
        lastHealthyAt: relation.lastHealthyAt,
        lastLagBytes: relation.lastLagBytes,
      },
    ],
  }
}

export async function setAutomaticFailover(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  database: typeof tenantDatabases.$inferSelect,
  enabled: boolean,
) {
  const [relation] = await ctx.db
    .select()
    .from(databaseReplications)
    .where(eq(databaseReplications.primaryId, database.id))
    .limit(1)
  if (!relation)
    throw ApiError.conflict(
      'database_replica_missing',
      'Create a replica before enabling failover.',
    )
  let lag: number | null = null
  if (enabled) {
    const [replica] = await ctx.db
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, relation.replicaId))
      .limit(1)
    if (!replica) throw ApiError.notFound('Replica')
    const primarySample = replicationSample.parse(
      (await databaseMetrics(ctx, tunnel, database)).metrics.replication,
    )
    const replicaSample = replicationSample.parse(
      (await databaseMetrics(ctx, tunnel, replica)).metrics.replication,
    )
    if (
      primarySample.streaming !== 1 ||
      primarySample.maxLagBytes === null ||
      primarySample.maxLagBytes > maxPromotionLag ||
      replicaSample.upstream !== 'streaming'
    )
      throw ApiError.conflict(
        'database_failover_preflight_failed',
        'Automatic failover needs a connected replica with known lag at or below 16 MiB.',
      )
    lag = primarySample.maxLagBytes
  }
  await ctx.db
    .update(databaseReplications)
    .set({
      automaticFailover: enabled,
      failureCount: 0,
      lastFailureAt: null,
      lastHealthyAt: enabled ? new Date() : null,
      lastLagBytes: lag,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(databaseReplications.primaryId, database.id),
        eq(databaseReplications.replicaId, relation.replicaId),
      ),
    )
  return {
    automaticFailover: enabled,
    fencing: 'agent-stop-receipt',
    graceSeconds: 15,
    maxKnownLagBytes: maxPromotionLag,
  }
}

async function fenceAndPromote(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  source: typeof tenantDatabases.$inferSelect,
  replica: typeof tenantDatabases.$inferSelect,
  knownLagBytes?: number,
) {
  if (!active(source) || !active(replica) || !source.nodeId || !replica.nodeId)
    throw ApiError.conflict(
      'database_replica_unavailable',
      'Both database nodes must be connected and running.',
    )
  if (!ctx.tunnels.has(source.nodeId) || !ctx.tunnels.has(replica.nodeId))
    throw ApiError.conflict(
      'database_replica_node_unreachable',
      'Fencing requires both database agents to be connected.',
    )
  let lag = knownLagBytes
  if (lag === undefined) {
    const primarySample = replicationSample.parse(
      (await databaseMetrics(ctx, tunnel, source)).metrics.replication,
    )
    if (
      primarySample.downstream !== 1 ||
      primarySample.streaming !== 1 ||
      primarySample.maxLagBytes === null ||
      primarySample.maxLagBytes > maxPromotionLag
    )
      throw ApiError.conflict(
        'database_replica_not_safe_to_promote',
        'Promotion requires one streaming replica with known lag at or below 16 MiB.',
      )
    lag = primarySample.maxLagBytes
  }
  if (lag > maxPromotionLag)
    throw ApiError.conflict(
      'database_replica_not_safe_to_promote',
      'The last known replication lag is above 16 MiB.',
    )
  const replicaSample = replicationSample.parse(
    (await databaseMetrics(ctx, tunnel, replica)).metrics.replication,
  )
  if (
    replicaSample.role !== 'replica' ||
    (knownLagBytes === undefined && replicaSample.upstream !== 'streaming')
  )
    throw ApiError.conflict(
      'database_replica_not_streaming',
      'The replica must be running and receiving changes before promotion.',
    )
  const sourceCredentials = await storedCredentials(ctx, source)
  const intent = await runtimeIntent(
    ctx,
    source,
    { primary: source.images.primary!, pooler: source.images.pooler },
    sourceCredentials,
    false,
    false,
  )
  await tunnel.runOperation(
    { ...intent, id: randomUUID(), action: 'stop' },
    AbortSignal.timeout(600000),
  )
  const credentials = await storedCredentials(ctx, replica)
  const promotion: EngineCommand =
    replica.engine === 'postgres'
      ? {
          command: [
            'psql',
            '-X',
            '-v',
            'ON_ERROR_STOP=1',
            '-Atc',
            'SELECT pg_promote(true, 60)',
          ],
          env: {
            PGHOST: '/var/run/postgresql',
            PGUSER: credentials.owner.username,
            PGPASSWORD: credentials.owner.password,
            PGDATABASE:
              typeof source.config.databaseName === 'string'
                ? source.config.databaseName
                : source.name.replaceAll('-', '_'),
          },
        }
      : {
          command: [
            'redis-cli',
            '--user',
            credentials.owner.username,
            '--raw',
            'REPLICAOF',
            'NO',
            'ONE',
          ],
          env: { REDISCLI_AUTH: credentials.owner.password },
        }
  await engineCheck(
    tunnel,
    replica,
    promotion,
    replica.engine === 'postgres' ? /t/ : /OK/,
  )
  return lag
}

export async function promoteReplica(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  primary: typeof tenantDatabases.$inferSelect,
  replicaId: string,
  actor?: { orgId: string; userId: string },
  automatic = false,
) {
  let lag = 0
  await ctx.db.transaction(async (tx) => {
    const lock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${primary.id},0)) as acquired`,
    )
    if (!lock[0]?.acquired)
      throw ApiError.conflict(
        'database_busy',
        'Another database operation is active.',
      )
    const [relation] = await tx
      .select()
      .from(databaseReplications)
      .where(eq(databaseReplications.primaryId, primary.id))
      .limit(1)
    if (
      !relation ||
      relation.replicaId !== replicaId ||
      (automatic && !relation.automaticFailover)
    )
      throw ApiError.notFound('Replica')
    const replicaLock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${replicaId},0)) as acquired`,
    )
    if (!replicaLock[0]?.acquired)
      throw ApiError.conflict(
        'database_busy',
        'The replica has another active operation.',
      )
    const [replica] = await tx
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, replicaId))
      .limit(1)
    if (!replica) throw ApiError.notFound('Replica')
    const [busy] = await tx
      .select({ id: databaseOperations.id })
      .from(databaseOperations)
      .where(
        and(
          inArray(databaseOperations.databaseId, [primary.id, replica.id]),
          inArray(databaseOperations.state, [
            'queued',
            'running',
            'reconciling',
          ]),
        ),
      )
      .limit(1)
    const [maintenance] = await tx
      .select({ databaseId: databaseMaintenance.databaseId })
      .from(databaseMaintenance)
      .where(
        and(
          inArray(databaseMaintenance.databaseId, [primary.id, replica.id]),
          sql`(${databaseMaintenance.drillId} is not null or ${databaseMaintenance.rotationStatus} = 'queued')`,
        ),
      )
      .limit(1)
    if (busy || maintenance)
      throw ApiError.conflict(
        'database_busy',
        'Finish active database operations and maintenance before promotion.',
      )
    const knownLag = automatic
      ? (relation.lastLagBytes ?? undefined)
      : undefined
    if (
      automatic &&
      (!relation.lastHealthyAt ||
        Date.now() - relation.lastHealthyAt.getTime() > 15000 ||
        knownLag === undefined)
    )
      throw ApiError.conflict(
        'database_failover_evidence_stale',
        'Automatic failover requires a recent low lag sample.',
      )
    lag = await fenceAndPromote(ctx, tunnel, primary, replica, knownLag)
    const links = await tx
      .select()
      .from(databaseLinks)
      .where(eq(databaseLinks.databaseId, primary.id))
    for (const link of links) {
      const [existing] = await tx
        .select({ id: databaseLinks.id })
        .from(databaseLinks)
        .where(
          and(
            eq(databaseLinks.databaseId, replica.id),
            eq(databaseLinks.serviceId, link.serviceId),
          ),
        )
        .limit(1)
      if (existing)
        await tx.delete(databaseLinks).where(eq(databaseLinks.id, link.id))
      else
        await tx
          .update(databaseLinks)
          .set({ databaseId: replica.id, restartRequired: true })
          .where(eq(databaseLinks.id, link.id))
    }
    await tx
      .delete(databaseReplications)
      .where(eq(databaseReplications.primaryId, primary.id))
    await tx
      .update(tenantDatabases)
      .set({
        replicaOfId: primary.id,
        status: 'running',
        desiredState: 'running',
        updatedAt: new Date(),
      })
      .where(eq(tenantDatabases.id, primary.id))
    await tx
      .update(tenantDatabases)
      .set({ replicaOfId: null, updatedAt: new Date() })
      .where(eq(tenantDatabases.id, replica.id))
    await tx.insert(databaseReplications).values({
      primaryId: replica.id,
      replicaId: primary.id,
      automaticFailover: relation.automaticFailover,
      lastLagBytes: lag,
      lastHealthyAt: new Date(),
    })
  })
  const [formerPrimary] = await ctx.db
    .select()
    .from(tenantDatabases)
    .where(eq(tenantDatabases.id, primary.id))
    .limit(1)
  let formerPrimaryRejoin: 'requested' | 'failed' = 'failed'
  const [promotedPrimary] = await ctx.db
    .select()
    .from(tenantDatabases)
    .where(eq(tenantDatabases.id, replicaId))
    .limit(1)
  let newPrimaryReady = false
  let formerPrimaryRejoinReady = true
  if (promotedPrimary?.images.primary) {
    try {
      const credentials = await storedCredentials(ctx, promotedPrimary)
      const intent = await runtimeIntent(
        ctx,
        promotedPrimary,
        {
          primary: promotedPrimary.images.primary,
          pooler: promotedPrimary.images.pooler,
        },
        credentials,
        false,
        true,
      )
      await tunnel.runOperation(
        {
          ...intent,
          id: randomUUID(),
          action: 'restart',
          connectorRemovals: [{ source_id: primary.id, id: replicaId }],
        },
        AbortSignal.timeout(600000),
      )
      newPrimaryReady = true
      if (promotedPrimary.engine === 'postgres') {
        const slot = 'fleet_' + promotedPrimary.id.replaceAll('-', '')
        await engineCheck(
          tunnel,
          promotedPrimary,
          {
            command: [
              'psql',
              '-X',
              '-v',
              'ON_ERROR_STOP=1',
              '-Atc',
              `DO $fleet$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${slot}') THEN PERFORM pg_create_physical_replication_slot('${slot}'); END IF; END $fleet$`,
            ],
            env: {
              PGHOST: '/var/run/postgresql',
              PGUSER: credentials.owner.username,
              PGPASSWORD: credentials.owner.password,
              PGDATABASE:
                typeof promotedPrimary.config.databaseName === 'string'
                  ? promotedPrimary.config.databaseName
                  : promotedPrimary.name.replaceAll('-', '_'),
            },
          },
        )
      }
    } catch {
      if (!newPrimaryReady) {
        await ctx.db
          .update(tenantDatabases)
          .set({ status: 'failed', updatedAt: new Date() })
          .where(eq(tenantDatabases.id, replicaId))
      } else formerPrimaryRejoinReady = false
      await ctx.db.update(tenantDatabases).set({ status: 'stopped', desiredState: 'stopped', updatedAt: new Date() }).where(eq(tenantDatabases.id, primary.id))
    }
  }
  if (newPrimaryReady && formerPrimaryRejoinReady && formerPrimary?.images.primary) {
    const oldCredentials = await storedCredentials(ctx, formerPrimary)
    const oldIntent = await runtimeIntent(
      ctx,
      formerPrimary,
      {
        primary: formerPrimary.images.primary,
        pooler: formerPrimary.images.pooler,
      },
      oldCredentials,
      false,
      true,
    )
    try {
      await tunnel.runOperation(
        { ...oldIntent, id: randomUUID(), action: 'restart' },
        AbortSignal.timeout(600000),
      )
      formerPrimaryRejoin = 'requested'
    } catch {
      await ctx.db
        .update(tenantDatabases)
        .set({
          status: 'failed',
          desiredState: 'stopped',
          updatedAt: new Date(),
        })
        .where(eq(tenantDatabases.id, primary.id))
    }
  }
  if (actor)
    await recordAudit(ctx.db, {
      orgId: actor.orgId,
      actorUserId: actor.userId,
      action: 'database.replica.promote',
      targetType: 'database',
      targetId: replicaId,
      metadata: { formerPrimary: primary.id, lagBytes: lag, automatic },
    })
  return {
    promoted: replicaId,
    fenced: primary.id,
    lagBytes: lag,
    newPrimaryReady,
    formerPrimaryRejoin,
  }
}

export async function removeReplica(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  primary: typeof tenantDatabases.$inferSelect,
  replicaId: string,
  confirmation: string,
  key: string,
  actor: { orgId: string; userId: string },
) {
  const [replica] = await ctx.db
    .select()
    .from(tenantDatabases)
    .where(
      and(
        eq(tenantDatabases.id, replicaId),
        eq(tenantDatabases.replicaOfId, primary.id),
      ),
    )
    .limit(1)
  if (!replica) throw ApiError.notFound('Replica')
  if (confirmation !== replica.name)
    throw ApiError.badRequest(
      'database_name_confirmation',
      'Type the replica name to confirm removal.',
    )
  const [linked] = await ctx.db
    .select({ id: databaseLinks.id })
    .from(databaseLinks)
    .where(eq(databaseLinks.databaseId, replica.id))
    .limit(1)
  if (linked)
    throw ApiError.conflict(
      'database_replica_linked',
      'Unlink services from the replica before removing it.',
    )
  const credentials = await storedCredentials(ctx, replica)
  const intent = await runtimeIntent(
    ctx,
    replica,
    { primary: replica.images.primary!, pooler: replica.images.pooler },
    credentials,
    false,
    true,
  )
  await tunnel.runOperation(
    { ...intent, id: randomUUID(), action: 'stop' },
    AbortSignal.timeout(600000),
  )
  if (primary.engine === 'postgres') {
    const sourceCredentials = await storedCredentials(ctx, primary)
    const slot = 'fleet_' + primary.id.replaceAll('-', '')
    await engineCheck(tunnel, primary, {
      command: [
        'psql',
        '-X',
        '-v',
        'ON_ERROR_STOP=1',
        '-Atc',
        `SELECT pg_drop_replication_slot('${slot}') WHERE EXISTS (SELECT 1 FROM pg_replication_slots WHERE slot_name = '${slot}' AND NOT active)`,
      ],
      env: {
        PGHOST: '/var/run/postgresql',
        PGUSER: sourceCredentials.owner.username,
        PGPASSWORD: sourceCredentials.owner.password,
        PGDATABASE:
          typeof primary.config.databaseName === 'string'
            ? primary.config.databaseName
            : primary.name.replaceAll('-', '_'),
      },
    })
  }
  const operation = await enqueueDatabaseOperation(
    ctx,
    {
      fleetId: replica.fleetId,
      project: replica.project,
      databaseId: replica.id,
    },
    'delete',
    key,
    intent,
    'deleting',
  )
  await ctx.db
    .delete(databaseReplications)
    .where(eq(databaseReplications.replicaId, replica.id))
  await ctx.db
    .update(tenantDatabases)
    .set({ deletedAt: new Date(), replicaOfId: null, updatedAt: new Date() })
    .where(eq(tenantDatabases.id, replica.id))
  await recordAudit(ctx.db, {
    orgId: actor.orgId,
    actorUserId: actor.userId,
    action: 'database.replica.remove',
    targetType: 'database',
    targetId: replica.id,
    metadata: { primaryId: primary.id, operationId: operation.id },
  })
  return { operationId: operation.id, replicaId: replica.id }
}

export async function replicationTick(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  signal: AbortSignal,
) {
  if (signal.aborted) return
  const rows = await ctx.db
    .select()
    .from(databaseReplications)
    .where(eq(databaseReplications.automaticFailover, true))
    .limit(50)
  for (const relation of rows) {
    if (signal.aborted) return
    const [primary, replica] = await Promise.all([
      ctx.db
        .select()
        .from(tenantDatabases)
        .where(eq(tenantDatabases.id, relation.primaryId))
        .then((rows) => rows[0]),
      ctx.db
        .select()
        .from(tenantDatabases)
        .where(eq(tenantDatabases.id, relation.replicaId))
        .then((rows) => rows[0]),
    ])
    if (
      !primary ||
      !replica ||
      !primary.nodeId ||
      !replica.nodeId ||
      !ctx.tunnels.has(primary.nodeId) ||
      !ctx.tunnels.has(replica.nodeId)
    )
      continue
    let sample
    try {
      sample = replicationSample.parse(
        (await databaseMetrics(ctx, tunnel, primary)).metrics.replication,
      )
    } catch {
      const now = new Date()
      const lastHealthy = relation.lastHealthyAt?.getTime() ?? 0
      const failureCount = relation.failureCount + 1
      await ctx.db
        .update(databaseReplications)
        .set({ lastFailureAt: now, failureCount, updatedAt: now })
        .where(eq(databaseReplications.primaryId, relation.primaryId))
      if (
        failureCount >= 3 &&
        now.getTime() - lastHealthy <= 15000 &&
        relation.lastLagBytes !== null &&
        relation.lastLagBytes <= maxPromotionLag
      ) {
        try {
          await promoteReplica(
            ctx,
            tunnel,
            primary,
            replica.id,
            undefined,
            true,
          )
        } catch {}
      }
      continue
    }
    if (
      sample.streaming !== 1 ||
      sample.maxLagBytes === null ||
      sample.maxLagBytes > maxPromotionLag
    ) {
      await ctx.db
        .update(databaseReplications)
        .set({
          failureCount: 0,
          lastFailureAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(databaseReplications.primaryId, relation.primaryId))
      continue
    }
    try {
      const replicaSample = replicationSample.parse(
        (await databaseMetrics(ctx, tunnel, replica)).metrics.replication,
      )
      if (replicaSample.upstream !== 'streaming')
        throw new Error('replica_not_streaming')
      await ctx.db
        .update(databaseReplications)
        .set({
          lastHealthyAt: new Date(),
          lastLagBytes: sample.maxLagBytes,
          lastFailureAt: null,
          failureCount: 0,
          updatedAt: new Date(),
        })
        .where(eq(databaseReplications.primaryId, relation.primaryId))
    } catch {
      await ctx.db
        .update(databaseReplications)
        .set({
          failureCount: 0,
          lastFailureAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(databaseReplications.primaryId, relation.primaryId))
    }
  }
}
