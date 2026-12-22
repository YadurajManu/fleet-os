import { and, desc, eq, inArray, isNotNull } from 'drizzle-orm'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { AppContext } from '../api/context.js'
import { registryAuth } from '../api/agent.routes.js'
import { nodePlatform } from '../build/platforms.js'
import {
  databaseBackups,
  databaseCredentials,
  databaseLinks,
  deployments,
  nodes,
  services,
  taskReservations,
  tenantDatabases,
} from '../db/schema.js'
import { openSecret } from '../lib/crypto.js'
import { recordAudit } from '../lib/audit.js'
import { reserveTask } from '../scheduler/tasks.js'
import { buildEnv } from '../secrets/store.js'
import { storedCredentials } from './lifecycle.js'
import { getDatabaseWalCoverage } from './backups.js'
import { projectDatabaseNetwork } from './engines.js'
import { DatabaseTunnel } from './tunnel.js'

const timeoutMs = z.number().int().min(1000).max(600000).default(120000)
export const migrationInput = z
  .discriminatedUnion('tool', [
    z.object({ tool: z.literal('off') }).strict(),
    z.object({ tool: z.literal('prisma'), timeoutMs }).strict(),
    z.object({ tool: z.literal('drizzle'), timeoutMs }).strict(),
    z
      .object({
        tool: z.literal('custom'),
        timeoutMs,
        command: z
          .array(
            z
              .string()
              .max(8192)
              .refine((s) => !s.includes('\0')),
          )
          .min(1)
          .max(128)
          .refine(
            (a) => Boolean(a[0]) && Buffer.byteLength(a.join('')) <= 32768,
          ),
      })
      .strict(),
  ])
  .transform((input) => {
    if (input.tool === 'off') return null
    const command =
      input.tool === 'custom'
        ? input.command
        : input.tool === 'prisma'
          ? ['./node_modules/.bin/prisma', 'migrate', 'deploy']
          : ['./node_modules/.bin/drizzle-kit', 'migrate']
    return { tool: input.tool, command, timeoutMs: input.timeoutMs }
  })
type Database = typeof tenantDatabases.$inferSelect
async function migrationCheckpoint(
  ctx: AppContext,
  db: Database,
  point: string,
) {
  if (!/^fleet_[0-9a-f]{32}$/.test(point))
    throw new Error('Invalid restore point.')
  if (!db.backupTargetId)
    throw new Error('Configure a PostgreSQL backup target before migrating.')
  const [base] = await ctx.db
    .select()
    .from(databaseBackups)
    .where(
      and(
        eq(databaseBackups.databaseId, db.id),
        eq(databaseBackups.targetId, db.backupTargetId),
        eq(databaseBackups.generation, db.generation),
        eq(databaseBackups.kind, 'base'),
        eq(databaseBackups.state, 'complete'),
        isNotNull(databaseBackups.verifiedAt),
      ),
    )
    .orderBy(desc(databaseBackups.createdAt))
    .limit(1)
  if (!base)
    throw new Error(
      'Create a verified PostgreSQL base backup before migrating ' +
        db.name +
        '.',
    )
  const [owner] = await ctx.db
    .select()
    .from(databaseCredentials)
    .where(
      and(
        eq(databaseCredentials.databaseId, db.id),
        eq(databaseCredentials.generation, db.generation),
        eq(databaseCredentials.role, 'owner'),
      ),
    )
  if (!owner) throw new Error('Database owner unavailable.')
  const credentials = JSON.parse(
    openSecret(owner.encryptedValue, ctx.config.SECRETS_MASTER_KEY),
  )
  const tunnel = new DatabaseTunnel(ctx.tunnels)
  let output = '',
    exit = -1
  try {
    const stream = tunnel.open(
      {
        identity: {
          id: db.id,
          nodeId: db.nodeId!,
          fleetId: db.fleetId,
          project: db.project,
          generation: db.generation,
        },
        role: 'database',
        timeoutMs: 15000,
        command: {
          command: [
            'psql',
            '-XAt',
            '-v',
            'ON_ERROR_STOP=1',
            '-c',
            `SELECT pg_walfile_name(pg_create_restore_point('${point}')); SELECT pg_switch_wal()`,
          ],
          env: {
            PGHOST: '/var/run/postgresql',
            PGUSER: credentials.username,
            PGPASSWORD: credentials.password,
            PGDATABASE: db.name.replaceAll('-', '_'),
          },
        },
      },
      AbortSignal.timeout(16000),
    )
    stream.once('exit', (code: number) => {
      exit = code
    })
    stream.end()
    for await (const chunk of stream) output += chunk.toString()
  } finally {
    tunnel.close()
  }
  const segment = output.trim().split('\n')[0]!
  if (exit !== 0 || !/^[A-F0-9]{24}$/.test(segment))
    throw new Error('Failed to create the pre-migration restore point.')
  const signal = AbortSignal.timeout(60000)
  while (!signal.aborted) {
    const coverage = await getDatabaseWalCoverage(
      ctx,
      { fleetId: db.fleetId, project: db.project, databaseId: db.id },
      base.id,
      signal,
    )
    if (
      coverage.baseCovered &&
      coverage.timeline === segment.slice(0, 8) &&
      coverage.lastContiguousSegment &&
      coverage.lastContiguousSegment >= segment
    )
      return base.id
    await delay(1500)
  }
  throw new Error('WAL archive does not yet cover the migration restore point.')
}

export async function runReleaseMigrations(
  ctx: AppContext,
  service: typeof services.$inferSelect,
  deployment: string,
  image: string,
  orgId: string,
) {
  const links = await ctx.db
    .select({ link: databaseLinks, db: tenantDatabases })
    .from(databaseLinks)
    .innerJoin(
      tenantDatabases,
      eq(tenantDatabases.id, databaseLinks.databaseId),
    )
    .where(
      and(
        eq(databaseLinks.serviceId, service.id),
        isNotNull(databaseLinks.migration),
      ),
    )
    .orderBy(databaseLinks.databaseId)
  for (const { db, link } of links) {
    const plan = link.migration!
    const nodeId = db.nodeId
    if (
      !nodeId ||
      db.deletedAt ||
      db.status !== 'running' ||
      db.engine !== 'postgres' ||
      db.fleetId !== service.fleetId ||
      db.project !== service.project ||
      link.role !== 'app'
    )
      throw new Error('Migration database unavailable.')
    const [node] = await ctx.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), eq(nodes.fleetId, db.fleetId)))
    if (
      !node?.taskRun ||
      !node.databaseCapabilities.includes('database.migration.v1') ||
      !ctx.tunnels.has(nodeId)
    )
      throw new Error(
        'Connect and upgrade the database agent before migrating.',
      )
    const platform = nodePlatform(node)
    if (
      service.imagePlatforms.length &&
      !service.imagePlatforms.includes(platform)
    )
      throw new Error(
        'Migration image must support the database node platform.',
      )
    const [currentService] = await ctx.db
      .select()
      .from(services)
      .where(
        and(
          eq(services.id, service.id),
          eq(services.fleetId, db.fleetId),
          eq(services.project, db.project),
        ),
      )
    if (!currentService) throw new Error('Migration service unavailable.')
    const { env, missing } = await buildEnv(
      ctx,
      service.fleetId,
      currentService,
    )
    const credentials = await storedCredentials(ctx, db)
    const url = new URL(
      'postgresql://' +
        db.name +
        '.fleet.internal:5432/' +
        db.name.replaceAll('-', '_'),
    )
    url.username = credentials.owner.username
    url.password = credentials.owner.password
    const direct = url.toString()
    if (missing.length || !direct)
      throw new Error('Migration secrets unavailable.')
    const cpu = Math.max(10, Math.ceil(Number(service.requestCpu) * 1000))
    const memory = Math.max(service.requestRamMb, 6) * 1048576
    const registry = ctx.config.REGISTRY_URL?.replace(/^https?:\/\//, '').split(
      '/',
    )[0]
    const pending = async () => {
      const [row] = await ctx.db
        .select({ id: deployments.id })
        .from(deployments)
        .innerJoin(
          databaseLinks,
          eq(databaseLinks.serviceId, deployments.serviceId),
        )
        .innerJoin(
          tenantDatabases,
          eq(tenantDatabases.id, databaseLinks.databaseId),
        )
        .where(
          and(
            eq(deployments.id, deployment),
            inArray(deployments.status, ['queued', 'building', 'pushing']),
            eq(databaseLinks.id, link.id),
            eq(databaseLinks.migration, plan),
            eq(tenantDatabases.generation, db.generation),
            eq(tenantDatabases.status, 'running'),
          ),
        )
      return Boolean(row)
    }
    await ctx.sql.begin(async (tx) => {
      const [lock] =
        await tx`select pg_try_advisory_xact_lock(hashtextextended(${db.id},0)) as acquired`
      if (!lock?.acquired)
        throw new Error('Another migration is running for ' + db.name + '.')
      const point =
        'fleet_' + z.string().uuid().parse(deployment).replaceAll('-', '')
      const started = Date.now()
      let backupId: string | undefined
      let exitCode: number | undefined
      if (!(await pending()))
        throw new Error('Migration cancelled or link changed.')
      const audit = (action: string) =>
        recordAudit(ctx.db, {
          orgId,
          action,
          actorKind: 'system',
          targetType: 'database',
          targetId: db.id,
          metadata: {
            deployment,
            serviceId: service.id,
            backupId,
            point,
            tool: plan.tool,
            elapsedMs: Date.now() - started,
            exitCode,
          },
        })
      await audit('database.migration.checkpoint')
      try {
        backupId = await migrationCheckpoint(ctx, db, point)
        if (!(await pending()))
          throw new Error('Migration cancelled or link changed.')
      } catch (error) {
        await audit('database.migration.checkpoint_failed')
        throw error
      }
      await audit('database.migration.reserving')
      const reservation = await reserveTask(
        ctx,
        service.fleetId,
        nodeId,
        cpu / 1000,
        memory,
        plan.timeoutMs,
      ).catch(async (err) => {
        await audit('database.migration.capacity_failed')
        throw err
      })
      const abort = new AbortController()
      const timer = setInterval(() => {
        void pending()
          .then((ok) => {
            if (!ok) abort.abort()
          })
          .catch(() => abort.abort())
      }, 3000)
      try {
        await audit('database.migration.started')
        const result = await ctx.tunnels.runTask(
          nodeId,
          {
            service: service.name,
            image,
            platform,
            command: plan.command,
            env: { ...env, DIRECT_URL: direct, DATABASE_URL: direct },
            database_network: projectDatabaseNetwork(db.fleetId, db.project),
            registry_auth:
              registry && image.split('/')[0] === registry
                ? registryAuth(ctx.config)
                : null,
            memory_bytes: memory,
            cpu_millis: cpu,
            timeout_ms: plan.timeoutMs,
          },
          abort.signal,
        )
        exitCode = result.exitCode
        if (
          result.cleanupComplete === true ||
          (!result.error && result.cleanupComplete !== false)
        )
          await ctx.db
            .delete(taskReservations)
            .where(eq(taskReservations.id, reservation))
        if (
          result.exitCode !== 0 ||
          result.error ||
          result.cleanupComplete === false ||
          abort.signal.aborted
        )
          throw new Error('migration failed')
        await audit('database.migration.succeeded')
      } catch {
        await audit('database.migration.failed').catch(() => {})
        throw new Error(
          `Migration failed for ${db.name}. Inspect schema before retrying. Recovery base ${backupId}, restore point name:${point}.`,
        )
      } finally {
        clearInterval(timer)
      }
    })
  }
}
