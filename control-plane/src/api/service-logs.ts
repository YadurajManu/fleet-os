import { and, count, desc, eq } from 'drizzle-orm'
import type { AppContext } from './context.js'
import { deployments, nodes, services } from '../db/schema.js'
import { ApiError } from './errors.js'
import { cleanReason } from './deploy-progress.js'
import { readCrash } from '../heartbeat/crashes.js'

export type StoredBuildLog = { serviceId?: string; service: string; deploymentId?: string; nodeId: string; text: string; at: number }

/** An exact deployment must never borrow another attempt's output. */
export async function retainedBuildLogs(ctx: AppContext, serviceId: string, deploymentId?: string): Promise<StoredBuildLog[]> {
  const raw = await ctx.redis.lrange(`build:logs:${serviceId}`, 0, 199).catch(() => [])
  const entries: StoredBuildLog[] = []
  for (const line of raw.reverse()) {
    try {
      const entry = JSON.parse(line) as StoredBuildLog
      if (!entry || typeof entry.text !== 'string' || typeof entry.at !== 'number' || !Number.isFinite(entry.at) || Math.abs(entry.at) > 8.64e15) continue
      if (entry.serviceId && entry.serviceId !== serviceId) continue
      if (deploymentId && entry.deploymentId !== deploymentId) continue
      entries.push({ ...entry, text: cleanReason(entry.text) })
    } catch { /* Ignore malformed retained entries. */ }
  }
  return entries
}

export type ServiceLogOptions = {
  deploymentId?: string
  previous?: boolean
}

export type ServiceLogDeployment = {
  id: string
  status: string
  nodeId: string | null
  nodeName: string | null
  failureReason: string | null
  finishedAt: Date | null
}

/**
 * Pick the deployment whose logs should be returned.
 * Pure helper so rollout selection logic is testable without a database.
 */
export function selectLogDeployment<T extends { id: string; status: string }>(
  history: T[],
  options: ServiceLogOptions = {}
): T | undefined {
  if (options.deploymentId) {
    return history.find((d) => d.id === options.deploymentId)
  }
  if (options.previous) {
    // Skip the active/in-flight row when looking for the previous rollout.
    const activeIndex = history.findIndex((d) =>
      ['queued', 'building', 'pushing', 'scheduling', 'deploying', 'running'].includes(d.status)
    )
    const candidates = activeIndex === 0 ? history.slice(1) : history
    return candidates.find((d) => d.status === 'failed' || d.status === 'superseded')
  }
  return history[0]
}

/** Called after service authorization, by both the API and diagnosis tools. */
export async function readServiceLogs(
  ctx: AppContext,
  service: { id: string; name: string; fleetId: string },
  nodeId?: string,
  options: ServiceLogOptions = {}
) {
  const history = await ctx.db
    .select({
      id: deployments.id,
      status: deployments.status,
      nodeId: deployments.nodeId,
      nodeName: nodes.name,
      failureReason: deployments.failureReason,
      finishedAt: deployments.finishedAt,
    })
    .from(deployments)
    .leftJoin(nodes, eq(nodes.id, deployments.nodeId))
    .where(eq(deployments.serviceId, service.id))
    .orderBy(desc(deployments.startedAt))
    .limit(options.deploymentId ? 50 : 20)

  const latest = selectLogDeployment(history, options)
  if (options.deploymentId && !latest) {
    throw ApiError.notFound('Deployment')
  }

  const target = nodeId
    ? (await ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes)
      .where(and(eq(nodes.id, nodeId), eq(nodes.fleetId, service.fleetId))).limit(1))[0]
    : latest?.nodeId ? { id: latest.nodeId, name: latest.nodeName ?? 'unknown' } : null
  if (nodeId && !target) throw ApiError.notFound('Node in this fleet')
  const retained = async () => {
    // What the container itself printed answers "why did it die" better than
    // the build that produced it, so it comes first when it was captured.
    const crash = latest ? await readCrash(ctx, service.id, latest.id) : null
    if (latest && crash?.logs) {
      const lines = crash.logs.split('\n').filter(Boolean)
      if (latest.failureReason) lines.push('Deployment failure: ' + cleanReason(latest.failureReason))
      return {
        service: service.name,
        node: target ?? null,
        deploymentId: latest.id,
        status: latest.status,
        capturedAt: crash.capturedAt.toISOString(),
        available: true,
        lines,
        source: 'crash',
        diagnostic: `Last output of deployment ${latest.id.slice(0, 8)} before its container was removed: ${crash.cause}. This is not a live container log.`,
      }
    }
    const build = latest ? await retainedBuildLogs(ctx, service.id, latest.id) : await retainedBuildLogs(ctx, service.id)
    const lines = build.flatMap(entry => entry.text.split(/\r?\n/).filter(Boolean))
    if (crash) lines.push('Container failure: ' + crash.cause)
    if (latest?.failureReason) lines.push('Deployment failure: ' + cleanReason(latest.failureReason))
    const label = options.previous ? 'previous deployment' : options.deploymentId ? `deployment ${options.deploymentId.slice(0, 8)}` : 'latest deployment'
    return {
      service: service.name,
      node: target ?? null,
      deploymentId: latest?.id ?? null,
      status: latest?.status ?? null,
      capturedAt: build.length ? new Date(build[build.length - 1]!.at).toISOString() : latest?.finishedAt?.toISOString() ?? null,
      available: lines.length > 0,
      lines,
      source: build.length ? 'build' : lines.length ? 'deployment' : 'none',
      diagnostic: lines.length
        ? `Retained output from the ${label}${latest?.status ? ` (${latest.status})` : ''}; this is not a live container log.`
        : !latest
          ? options.previous
            ? 'No previous or failed deployment exists for this service.'
            : 'This service has no live deployment or retained build logs.'
          : 'No retained logs or deployment failure are available. Build logs are retained for up to 24 hours.',
    }
  }
  // Explicit historical/previous queries and failed attempts must never borrow the live container's output.
  if (options.previous || options.deploymentId || (!nodeId && latest?.status === 'failed')) {
    return retained()
  }
  if (!target) return retained()
  const hb = await ctx.heartbeats.last(target.id)
  const [sameNamed] = await ctx.db.select({ count: count() }).from(services)
    .where(and(eq(services.fleetId, service.fleetId), eq(services.name, service.name)))
  const log = hb?.logs?.find(entry => entry.service_id === service.id ||
    (!entry.service_id && Number(sameNamed?.count ?? 0) === 1 && entry.service === service.name))
  if (!log) return retained()
  return {
    service: service.name,
    node: { id: target.id, name: target.name },
    deploymentId: latest?.id ?? null,
    status: latest?.status ?? null,
    capturedAt: hb ? new Date(hb.at).toISOString() : null,
    available: true,
    lines: log.text.split(/\r?\n/).filter(Boolean),
    source: 'container',
    diagnostic: null,
  }
}
