import { and, desc, eq, inArray } from 'drizzle-orm'
import { DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { z } from 'zod'
import {
  databaseBackupSchedules,
  databaseBackups,
  databaseBackupTargets,
  databaseOperations,
  tenantDatabases,
  fleets,
} from '../db/schema.js'
import type { AppContext } from '../api/context.js'
import { ApiError } from '../api/errors.js'
import { recordAudit } from '../lib/audit.js'
import { openSecret } from '../lib/crypto.js'
import { databaseBackupPrefix } from './engines.js'

type Backup = typeof databaseBackups.$inferSelect
export const retentionInput = z
  .object({
    days: z.number().int().min(7).max(3650).nullable(),
    confirmation: z.string().min(1),
  })
  .strict()
export async function setRetention(
  ctx: AppContext,
  scope: { fleetId: string; project: string; databaseId: string },
  input: z.infer<typeof retentionInput>,
  actor: { orgId: string; userId: string },
) {
  return ctx.db.transaction(async (tx) => {
    const [db] = await tx
      .select()
      .from(tenantDatabases)
      .where(
        and(
          eq(tenantDatabases.id, scope.databaseId),
          eq(tenantDatabases.fleetId, scope.fleetId),
          eq(tenantDatabases.project, scope.project),
        ),
      )
      .for('update')
    if (!db || db.deletedAt) throw ApiError.notFound('Database')
    if (input.confirmation !== db.name)
      throw ApiError.badRequest(
        'confirmation_required',
        'Confirm retention with the exact database name.',
      )
    const [schedule] = await tx
      .update(databaseBackupSchedules)
      .set({ retentionDays: input.days })
      .where(
        and(
          eq(databaseBackupSchedules.databaseId, db.id),
          eq(databaseBackupSchedules.enabled, true),
        ),
      )
      .returning()
    if (!schedule)
      throw ApiError.conflict(
        'schedule_unavailable',
        'Configure scheduled backups first.',
      )
    await recordAudit(tx, {
      orgId: actor.orgId,
      actorUserId: actor.userId,
      action: 'database.retention.changed',
      targetType: 'database',
      targetId: db.id,
      metadata: { days: input.days },
    })
    return { retentionDays: schedule.retentionDays }
  })
}

// Only individually owned snapshot objects can expire. WAL is shared by recovery points.
export function snapshotKeys(row: Backup, prefix: string, fleetId: string) {
  if (!row.scheduled || !row.manifest.length) return []
  if (row.kind === 'rdb') {
    const key = [prefix, 'databases', row.databaseId, row.id, 'data.enc']
      .filter(Boolean)
      .join('/')
    return row.manifest.length === 1 && row.manifest[0]?.key === key
      ? [key]
      : []
  }
  const name = String(row.recoveryPoint.backupName)
  if (row.kind !== 'base' || !/^base_[0-9A-F]{24}(?:_[0-9A-F]+)?$/.test(name))
    return []
  const root = databaseBackupPrefix(
    prefix,
    fleetId,
    row.databaseId,
    row.generation,
  )
  const base = root + '/basebackups_005/' + name
  const sentinel = base + '_backup_stop_sentinel.json'
  const keys = row.manifest
    .map((item) => item.key)
    .filter((key) => key === sentinel || key.startsWith(base + '/'))
  if (
    !keys.includes(sentinel) ||
    !keys.some((key) => key.startsWith(base + '/tar_partitions/')) ||
    keys.some((key) =>
      key.split('/').some((part) => part === '..' || part === '.'),
    )
  )
    return []
  return [sentinel, ...keys.filter((key) => key !== sentinel)]
}

export function expirationCandidate(
  rows: Backup[],
  days: number,
  now = Date.now(),
) {
  if (!Number.isInteger(days) || days < 7 || days > 3650) return
  const verified = rows
    .filter((r) => r.scheduled && r.state === 'complete' && r.verifiedAt)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
  const newest = verified[0]
  if (!newest || now - newest.createdAt.getTime() > 26 * 3600000) return
  const chain = verified.filter(
    (r) =>
      r.kind === newest.kind &&
      r.targetId === newest.targetId &&
      r.databaseId === newest.databaseId &&
      r.generation === newest.generation &&
      (r.kind === 'rdb' ||
        (r.kind === 'base' &&
          /^[0-9A-F]{24}$/.test(String(r.recoveryPoint.walFirstSegment)) &&
          String(r.recoveryPoint.walFirstSegment).slice(0, 8) ===
            String(newest.recoveryPoint.walFirstSegment).slice(0, 8))),
  )
  return chain
    .slice(7)
    .reverse()
    .find((r) => r.createdAt.getTime() < now - days * 86400000)
}

export async function expireSnapshots(
  ctx: AppContext,
  databaseId: string,
  completedId: string,
  signal: AbortSignal,
) {
  for (let i = 0; i < 4; i++) {
    signal.throwIfAborted()
    const job = await ctx.db.transaction(async (tx) => {
      const [db] = await tx
        .select()
        .from(tenantDatabases)
        .where(eq(tenantDatabases.id, databaseId))
        .for('update')
      if (!db?.backupTargetId || db.deletedAt) return
      const [schedule] = await tx
        .select()
        .from(databaseBackupSchedules)
        .where(eq(databaseBackupSchedules.databaseId, databaseId))
      if (!schedule?.enabled || !schedule.retentionDays) return
      const [target] = await tx
        .select()
        .from(databaseBackupTargets)
        .where(
          and(
            eq(databaseBackupTargets.id, db.backupTargetId),
            eq(databaseBackupTargets.project, db.project),
            eq(databaseBackupTargets.fleetId, db.fleetId),
          ),
        )
      if (!target) return
      const [restoring] = await tx
        .select({ id: databaseOperations.id })
        .from(databaseOperations)
        .innerJoin(
          tenantDatabases,
          eq(databaseOperations.databaseId, tenantDatabases.id),
        )
        .where(
          and(
            eq(tenantDatabases.fleetId, db.fleetId),
            eq(databaseOperations.kind, 'restore'),
            inArray(databaseOperations.state, [
              'queued',
              'running',
              'reconciling',
            ]),
          ),
        )
        .limit(1)
      if (restoring) return
      const rows = await tx
        .select()
        .from(databaseBackups)
        .where(
          and(
            eq(databaseBackups.databaseId, db.id),
            eq(databaseBackups.targetId, target.id),
            eq(databaseBackups.generation, db.generation),
          ),
        )
        .orderBy(desc(databaseBackups.createdAt))
      if (
        !rows.some(
          (r) =>
            r.id === completedId &&
            r.scheduled &&
            r.state === 'complete' &&
            r.verifiedAt,
        )
      )
        return
      const candidate =
        rows.find(
          (r) => r.state === 'expired' && r.errorCode === 'cleanup_pending',
        ) ?? expirationCandidate(rows, schedule.retentionDays)
      if (!candidate) return
      const keys = snapshotKeys(candidate, target.prefix, db.fleetId)
      if (
        !keys.length ||
        rows.some(
          (r) =>
            r.id !== candidate.id &&
            r.kind === 'base' &&
            r.recoveryPoint.backupName === candidate.recoveryPoint.backupName,
        )
      )
        return
      if (candidate.state !== 'expired') {
        const [fleet] = await tx
          .select({ orgId: fleets.orgId })
          .from(fleets)
          .where(eq(fleets.id, db.fleetId))
        if (!fleet) return
        await tx
          .update(databaseBackups)
          .set({
            state: 'expired',
            verifiedAt: null,
            errorCode: 'cleanup_pending',
          })
          .where(eq(databaseBackups.id, candidate.id))
        await recordAudit(tx, {
          orgId: fleet.orgId,
          actorKind: 'system',
          action: 'database.backup.expired',
          targetType: 'database',
          targetId: db.id,
          metadata: { backupId: candidate.id, days: schedule.retentionDays },
        })
      }
      return { keys, target, id: candidate.id }
    })
    if (!job) return
    const credentials = z
      .object({
        accessKeyId: z.string().min(1),
        secretAccessKey: z.string().min(1),
        sessionToken: z.string().optional(),
      })
      .parse(
        JSON.parse(
          openSecret(
            job.target.encryptedCredentials,
            ctx.config.SECRETS_MASTER_KEY,
          ),
        ),
      )
    const client = new S3Client({
      endpoint: job.target.endpoint,
      region: job.target.region,
      forcePathStyle: true,
      credentials,
      maxAttempts: 2,
    })
    try {
      for (const Key of job.keys)
        await client.send(
          new DeleteObjectCommand({ Bucket: job.target.bucket, Key }),
          { abortSignal: signal },
        )
      await ctx.db
        .update(databaseBackups)
        .set({ errorCode: null })
        .where(
          and(
            eq(databaseBackups.id, job.id),
            eq(databaseBackups.state, 'expired'),
          ),
        )
    } finally {
      client.destroy()
    }
  }
}
