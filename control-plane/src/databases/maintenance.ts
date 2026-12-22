import { randomUUID } from 'node:crypto'
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm'
import { z } from 'zod'
import type { AppContext } from '../api/context.js'
import { ApiError } from '../api/errors.js'
import {
  auditLog,
  databaseBackups,
  databaseMaintenance as maintenance,
  databaseOperations,
  fleets,
  nodes,
  taskReservations,
  tenantDatabases,
} from '../db/schema.js'
import { recordAudit } from '../lib/audit.js'
import { fleetSnapshot } from '../scheduler/snapshot.js'
import { reserveTask } from '../scheduler/tasks.js'
import { engineCheck, rotateAccess } from './access.js'
import { runDatabaseRestore } from './backups.js'
import { databaseEnginePlugin } from './engines.js'
import { runtimeIntent } from './lifecycle.js'
import { DatabaseTunnel } from './tunnel.js'

type Database = typeof tenantDatabases.$inferSelect
type State = typeof maintenance.$inferSelect
const pending = ['queued', 'preparing', 'rolling']
export const maintenanceInput = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('schedule'),
      days: z.number().int().min(1).max(90).nullable(),
    })
    .strict(),
  z.object({ action: z.literal('drill') }).strict(),
  z.object({ action: z.literal('rotate'), confirmation: z.string() }).strict(),
])

export async function maintenanceView(
  ctx: AppContext,
  db: Database,
  orgId: string,
) {
  const [row] = await ctx.db
    .select()
    .from(maintenance)
    .where(eq(maintenance.databaseId, db.id))
  const history = await ctx.db
    .select({
      id: auditLog.id,
      action: auditLog.action,
      at: auditLog.createdAt,
      metadata: auditLog.metadata,
    })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        eq(auditLog.targetId, db.id),
        eq(auditLog.targetType, 'database'),
        or(
          sql`${auditLog.action} like 'database.migration.%'`,
          sql`${auditLog.action} like 'database.maintenance.%'`,
        ),
      ),
    )
    .orderBy(desc(auditLog.createdAt))
    .limit(60)
  return {
    intervalDays: row?.intervalDays,
    nextDrillAt: row?.nextDrillAt,
    drillStatus: row?.drillStatus,
    drillAt: row?.drillAt,
    backupId: row?.backupId,
    rotationStatus: row?.rotationStatus,
    rotatedAt: row?.rotatedAt,
    history: history.map(({ metadata: m, ...event }) => ({
      ...event,
      tool: m?.tool,
      deployment: m?.deployment,
      point: m?.point,
      backupId: m?.backupId,
      elapsedMs: m?.elapsedMs,
      exitCode: m?.exitCode,
    })),
  }
}

export async function requestMaintenance(
  ctx: AppContext,
  db: Database,
  input: z.infer<typeof maintenanceInput>,
  orgId: string,
  userId: string,
) {
  if (input.action === 'rotate' && input.confirmation !== db.name)
    throw ApiError.badRequest(
      'confirmation_required',
      'Confirm the exact database name.',
    )
  if (input.action !== 'rotate' && db.mode === 'cache')
    throw ApiError.badRequest(
      'cache_only',
      'Restore drills require durable storage.',
    )
  return ctx.db.transaction(async (tx) => {
    const lock = await tx.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${db.id},0)) as acquired`,
    )
    if (!lock[0]?.acquired)
      throw ApiError.conflict(
        'database_busy',
        'Wait for the active migration or maintenance task.',
      )
    const [current] = await tx
      .select()
      .from(tenantDatabases)
      .where(eq(tenantDatabases.id, db.id))
      .for('update')
    if (
      !current ||
      current.deletedAt ||
      current.generation !== db.generation ||
      current.status !== 'running'
    )
      throw ApiError.conflict(
        'database_unavailable',
        'Start the database and retry.',
      )
    const [active] = await tx
      .select({ id: databaseOperations.id })
      .from(databaseOperations)
      .where(
        and(
          eq(databaseOperations.databaseId, db.id),
          inArray(databaseOperations.state, [
            'queued',
            'running',
            'reconciling',
          ]),
        ),
      )
    if (active)
      throw ApiError.conflict(
        'database_busy',
        'Wait for the database operation to finish.',
      )
    const [row] = await tx
      .select()
      .from(maintenance)
      .where(eq(maintenance.databaseId, db.id))
      .for('update')
    if (
      row &&
      (row.drillId ||
        row.drillStatus === 'queued' ||
        pending.includes(row.rotationStatus ?? '') ||
        (row.rotation && input.action !== 'rotate'))
    )
      throw ApiError.conflict(
        'database_busy',
        'Wait for the active operation or retry the paused rotation.',
      )
    const changes =
      input.action === 'schedule'
        ? {
            intervalDays: input.days,
            nextDrillAt: input.days
              ? new Date(Date.now() + input.days * 86400000)
              : null,
          }
        : input.action === 'drill'
          ? { drillStatus: 'queued', nextDrillAt: new Date() }
          : { rotationStatus: 'queued' }
    await tx
      .insert(maintenance)
      .values({ databaseId: db.id, ...changes })
      .onConflictDoUpdate({ target: maintenance.databaseId, set: changes })
    await recordAudit(tx, {
      orgId,
      actorUserId: userId,
      action: 'database.maintenance.' + input.action,
      targetType: 'database',
      targetId: db.id,
      metadata: { ...changes },
    })
    return { accepted: true }
  })
}

async function drill(
  ctx: AppContext,
  tunnel: DatabaseTunnel,
  db: Database,
  row: State,
  orgId: string,
  signal: AbortSignal,
) {
  const id = row.drillId ?? randomUUID()
  const identity = {
    id,
    nodeId: db.nodeId!,
    fleetId: db.fleetId,
    project: db.project,
    generation: 1,
  }
  const update = (changes: Partial<State>) =>
    ctx.db
      .update(maintenance)
      .set(changes)
      .where(eq(maintenance.databaseId, db.id))
  const nextDrillAt = row.intervalDays
    ? new Date(Date.now() + row.intervalDays * 86400000)
    : null
  let passed = row.drillStatus === 'verified'
  let reservation: string | undefined
  let attempted = Boolean(row.drillId)
  try {
    if (!row.drillId) {
      const [backup] = await ctx.db
        .select()
        .from(databaseBackups)
        .where(
          and(
            eq(databaseBackups.databaseId, db.id),
            eq(databaseBackups.generation, db.generation),
            eq(databaseBackups.state, 'complete'),
            isNotNull(databaseBackups.verifiedAt),
            inArray(
              databaseBackups.kind,
              db.engine === 'postgres' ? ['base', 'logical'] : ['rdb'],
            ),
          ),
        )
        .orderBy(desc(databaseBackups.createdAt))
        .limit(1)
      if (!backup) throw new Error('no_verified_backup')
      const snapshot = await fleetSnapshot(ctx, db.fleetId)
      const node = snapshot.nodes.find((n) => n.id === db.nodeId)
      if (
        !node?.freeDiskMb ||
        node.freeDiskMb - (node.committedDiskMb ?? 0) < db.diskMb
      )
        throw new Error('insufficient_disk')
      reservation = await reserveTask(
        ctx,
        db.fleetId,
        db.nodeId!,
        db.cpu,
        db.memoryMb * 1048576,
        3600000,
      )
      const target: Database = {
        ...db,
        id,
        name: 'drill-' + id.replaceAll('-', ''),
        generation: 1,
        status: 'restoring',
        backupTargetId: null,
        volumeName: 'fleet-db-' + id + '-data',
      }
      const credentials = databaseEnginePlugin(db.engine).credentials()
      const runtime = await runtimeIntent(
        ctx,
        target,
        { ...db.images, primary: db.images.primary! },
        credentials,
        true,
      )
      await update({
        drillStatus: 'restoring',
        backupId: backup.id,
        drillId: id,
      })
      attempted = true
      await tunnel.runOperation(
        { ...runtime, id: randomUUID(), action: 'provision', disposable: true },
        signal,
      )
      await runDatabaseRestore(
        ctx,
        tunnel,
        db.id,
        backup.id,
        target,
        identity,
        undefined,
        { orgId },
        signal,
        async () => {},
        credentials,
      )
      await update({ drillStatus: 'checking' })
      if (db.engine === 'postgres') {
        await engineCheck(
          tunnel,
          target,
          {
            command: ['psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
            env: {
              PGHOST: '/var/run/postgresql',
              PGDATABASE: target.name.replaceAll('-', '_'),
              PGUSER: 'fleet_owner',
              PGPASSWORD: credentials.owner.password,
            },
            stdin:
              'SELECT NOT EXISTS (SELECT 1 FROM pg_index WHERE NOT indisvalid);\n',
          },
          /^t$/,
        )
      } else
        await engineCheck(
          tunnel,
          target,
          {
            command: ['redis-cli', '--raw', '--user', 'fleet_owner', 'DBSIZE'],
            env: { REDISCLI_AUTH: credentials.owner.password },
          },
          /^\d+$/,
        )
      passed = true
      await update({ drillStatus: 'verified' })
    }
  } finally {
    if (attempted)
      await tunnel.runOperation(
        { action: 'discard-drill', id: randomUUID(), identity },
        AbortSignal.timeout(60000),
      )
    if (reservation)
      await ctx.db
        .delete(taskReservations)
        .where(eq(taskReservations.id, reservation))
    await update({
      drillStatus: passed ? 'succeeded' : 'failed',
      drillId: null,
      drillAt: new Date(),
      nextDrillAt,
    })
  }
}

export async function maintenanceTick(ctx: AppContext, signal: AbortSignal) {
  const rows = await ctx.db
    .select({ id: maintenance.databaseId })
    .from(maintenance)
    .where(
      or(
        inArray(maintenance.rotationStatus, pending),
        isNotNull(maintenance.drillId),
        lte(maintenance.nextDrillAt, new Date()),
      ),
    )
    .orderBy(asc(maintenance.nextDrillAt))
  for (const { id } of rows) {
    if (signal.aborted) return
    await ctx.sql.begin(async (sqltx) => {
      const [lock] =
        await sqltx`select pg_try_advisory_xact_lock(hashtextextended(${id},0)) as ok`
      if (!lock?.ok) return
      const [item] = await ctx.db
        .select({
          row: maintenance,
          db: tenantDatabases,
          orgId: fleets.orgId,
          caps: nodes.databaseCapabilities,
        })
        .from(maintenance)
        .innerJoin(
          tenantDatabases,
          eq(maintenance.databaseId, tenantDatabases.id),
        )
        .innerJoin(nodes, eq(nodes.id, tenantDatabases.nodeId))
        .innerJoin(fleets, eq(fleets.id, tenantDatabases.fleetId))
        .where(
          and(
            eq(maintenance.databaseId, id),
            isNull(tenantDatabases.deletedAt),
            eq(tenantDatabases.status, 'running'),
          ),
        )
      if (!item || !item.db.nodeId || !ctx.tunnels.has(item.db.nodeId)) return
      const { db, row, orgId, caps } = item
      const rotating = pending.includes(row.rotationStatus ?? '')
      if (
        !rotating &&
        (row.rotation ||
          (!row.drillId && (!row.nextDrillAt || row.nextDrillAt > new Date())))
      )
        return
      const [busy] = await ctx.db
        .select({ id: databaseOperations.id })
        .from(databaseOperations)
        .where(
          and(
            eq(databaseOperations.databaseId, id),
            inArray(databaseOperations.state, [
              'queued',
              'running',
              'reconciling',
            ]),
          ),
        )
      if (busy) return
      const tunnel = new DatabaseTunnel(ctx.tunnels)
      try {
        if (!caps.includes('database.maintenance.v1'))
          throw new Error('upgrade_agent')
        if (rotating) await rotateAccess(ctx, tunnel, db, row)
        else await drill(ctx, tunnel, db, row, orgId, signal)
      } catch (error) {
        const reason =
          error instanceof ApiError && error.code === 'task_capacity'
            ? 'insufficient_capacity'
            : error instanceof Error &&
                [
                  'service_not_ready',
                  'no_verified_backup',
                  'insufficient_disk',
                  'upgrade_agent',
                ].includes(error.message)
              ? error.message
              : 'failed'
        if (rotating)
          await ctx.db
            .update(maintenance)
            .set({ rotationStatus: reason })
            .where(eq(maintenance.databaseId, id))
        else if (!row.drillId)
          await ctx.db
            .update(maintenance)
            .set({
              drillStatus: reason,
              nextDrillAt: row.intervalDays
                ? new Date(Date.now() + 86400000)
                : null,
            })
            .where(
              and(eq(maintenance.databaseId, id), isNull(maintenance.drillId)),
            )
      } finally {
        tunnel.close()
      }
      const [state] = await ctx.db
        .select()
        .from(maintenance)
        .where(eq(maintenance.databaseId, id))
      const status = rotating ? state?.rotationStatus : state?.drillStatus
      if (
        status &&
        status !== (rotating ? row.rotationStatus : row.drillStatus)
      )
        await recordAudit(ctx.db, {
          orgId,
          actorKind: 'system',
          action:
            'database.maintenance.' +
            (rotating ? 'rotation' : 'drill') +
            '.' +
            status,
          targetType: 'database',
          targetId: id,
          metadata: { backupId: state?.backupId },
        })
    })
  }
}
