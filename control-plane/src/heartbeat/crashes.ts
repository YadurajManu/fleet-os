import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { auditLog, deploymentCrashes, deployments, nodes, services } from '../db/schema.js'
import { referencedSecrets, resolveSecrets } from '../secrets/store.js'
import type { AppContext } from '../api/context.js'

/** Long enough to look into last week's incident, short enough not to become a log store. */
export const CRASH_RETENTION_MS = 30 * 24 * 60 * 60_000

/** Shorter values would blank out ordinary words and numbers in the output. */
const MIN_REDACTED_LENGTH = 4

export const crashReport = z.object({
  deployment_id: z.string().uuid(),
  container_id: z.string().min(1).max(128),
  state: z.string().max(32).optional(),
  exit_code: z.number().int().min(-2147483648).max(2147483647).optional(),
  oom_killed: z.boolean().default(false),
  restarts: z.number().int().min(0).max(1_000_000).default(0),
  health: z.string().max(32).optional(),
  error: z.string().max(1000).optional(),
  memory_limit_mb: z.number().int().min(0).max(2147483647).optional(),
  started_at: z.string().datetime({ offset: true }).optional(),
  finished_at: z.string().datetime({ offset: true }).optional(),
  logs: z.string().max(32_000).default(''),
})
export type CrashReport = z.infer<typeof crashReport>

// CSI sequences (colours, cursor moves) and OSC sequences (titles, links).
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g
// Everything else a terminal acts on. Postgres also refuses NUL in text.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g
// Catches a connection string whose password has since been rotated, which
// matching against the current secret values cannot.
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/@]+(?=@)/gi

/** Make application output safe to store and to print in someone's terminal. */
export function cleanOutput(text: string, secretValues: readonly string[] = []): string {
  let out = text.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '')
  // Longest first, so a secret containing another is not left half visible.
  const values = [...new Set(secretValues)]
    .filter((value) => value.length >= MIN_REDACTED_LENGTH)
    .sort((a, b) => b.length - a.length)
  for (const value of values) out = out.replaceAll(value, '[redacted]')
  return out.replace(URL_PASSWORD, '$1[redacted]')
}

/**
 * Store what an agent saw. False when the deployment is not on that node, which
 * covers a deleted service as well as a node asking about somebody else's.
 */
export async function recordCrash(ctx: AppContext, nodeId: string, report: CrashReport): Promise<boolean> {
  const [row] = await ctx.db
    .select({
      serviceId: services.id,
      fleetId: services.fleetId,
      env: services.env,
      secretRefs: services.secretRefs,
    })
    .from(deployments)
    .innerJoin(services, eq(services.id, deployments.serviceId))
    .where(and(eq(deployments.id, report.deployment_id), eq(deployments.nodeId, nodeId)))
    .limit(1)
  if (!row) return false

  // Redacted here rather than on the node: by the time a rolled-back container
  // is removed, the agent is no longer told which of its values were secret.
  const keys = [...new Set([...row.secretRefs, ...referencedSecrets(row.env)])]
  const { values } = await resolveSecrets(ctx, row.fleetId, row.serviceId, keys)
  const secretValues = Object.values(values)

  const evidence = {
    containerId: report.container_id,
    state: report.state ?? null,
    exitCode: report.exit_code ?? null,
    oomKilled: report.oom_killed,
    restarts: report.restarts,
    health: report.health ?? null,
    error: report.error ? cleanOutput(report.error, secretValues) : null,
    memoryLimitMb: report.memory_limit_mb || null,
    startedAt: report.started_at ? new Date(report.started_at) : null,
    finishedAt: report.finished_at ? new Date(report.finished_at) : null,
    logs: cleanOutput(report.logs, secretValues),
    capturedAt: new Date(),
  }

  await ctx.db
    .insert(deploymentCrashes)
    .values({ deploymentId: report.deployment_id, ...evidence })
    .onConflictDoUpdate({
      target: deploymentCrashes.deploymentId,
      set: {
        ...evidence,
        // The agent replaces a looping container, which resets Docker's count.
        // The same container again is a retried request, not another crash.
        restarts: sql`case when ${deploymentCrashes.containerId} = excluded.container_id
          then excluded.restarts
          else ${deploymentCrashes.restarts} + excluded.restarts + 1 end`,
      },
      // A container caught between two crashes has forgotten why the last one
      // happened. Do not let that replace a report that knew.
      setWhere: sql`excluded.exit_code is not null or ${deploymentCrashes.exitCode} is null`,
    })
  return true
}

const SIGNALS: Record<number, string> = {
  126: 'the start command is not executable',
  127: 'the start command was not found',
  134: 'aborted',
  137: 'killed',
  139: 'segmentation fault',
  143: 'asked to stop',
}

/** One line saying why it died, worded no more strongly than the evidence allows. */
export function describeCrash(crash: {
  oomKilled: boolean
  exitCode: number | null
  error: string | null
  health: string | null
}): string {
  if (crash.oomKilled) return `out of memory${crash.exitCode === null ? '' : ` (exit ${crash.exitCode})`}`
  if (crash.error) return `could not start: ${crash.error}`
  if (crash.exitCode !== null) {
    const meaning = SIGNALS[crash.exitCode]
    return meaning ? `${meaning} (exit ${crash.exitCode})` : `exited with code ${crash.exitCode}`
  }
  if (crash.health === 'unhealthy') return 'failed its health check'
  return 'kept restarting'
}

/** The crash for one deployment, or the service's most recent one. */
export async function readCrash(ctx: AppContext, serviceId: string, deploymentId?: string) {
  const [row] = await ctx.db
    .select({
      crash: deploymentCrashes,
      deploymentStatus: deployments.status,
      failureReason: deployments.failureReason,
      gitSha: deployments.gitSha,
      activatedAt: deployments.activatedAt,
      nodeName: nodes.name,
    })
    .from(deploymentCrashes)
    .innerJoin(deployments, eq(deployments.id, deploymentCrashes.deploymentId))
    .leftJoin(nodes, eq(nodes.id, deployments.nodeId))
    .where(
      and(
        eq(deployments.serviceId, serviceId),
        deploymentId ? eq(deploymentCrashes.deploymentId, deploymentId) : undefined
      )
    )
    .orderBy(desc(deploymentCrashes.capturedAt))
    .limit(1)
  if (!row) return null
  const { crash, ...deployment } = row
  return { ...crash, ...deployment, cause: describeCrash(crash) }
}

/** The release that replaced a crashed one, when a rollback did. */
export async function rollbackFrom(ctx: AppContext, orgId: string, serviceId: string, deploymentId: string) {
  const [entry] = await ctx.db
    .select({ action: auditLog.action, metadata: auditLog.metadata })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.orgId, orgId),
        eq(auditLog.targetId, serviceId),
        inArray(auditLog.action, ['service.auto_rolled_back', 'service.rolled_back']),
        sql`${auditLog.metadata}->>'fromDeployment' = ${deploymentId}`
      )
    )
    .orderBy(desc(auditLog.createdAt))
    .limit(1)
  const target = entry?.metadata?.targetDeployment
  if (!entry || typeof target !== 'string') return null
  const [release] = await ctx.db
    .select({ id: deployments.id, gitSha: deployments.gitSha })
    .from(deployments)
    .where(and(eq(deployments.id, target), eq(deployments.serviceId, serviceId)))
    .limit(1)
  return release ? { ...release, automatic: entry.action === 'service.auto_rolled_back' } : null
}

export async function pruneCrashes(ctx: AppContext): Promise<number> {
  const removed = await ctx.db
    .delete(deploymentCrashes)
    .where(lt(deploymentCrashes.capturedAt, new Date(Date.now() - CRASH_RETENTION_MS)))
    .returning({ id: deploymentCrashes.deploymentId })
  return removed.length
}
