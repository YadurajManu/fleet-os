/**
 * Deploy progress.
 *
 * `deployment_status` has modelled `queued → building → pushing → scheduling →
 * deploying` since the schema was written, and nothing ever wrote the first
 * four: every insert jumped straight to `deploying`. Two consequences the CLI
 * could not work around. A four-minute multi-arch build was one opaque POST, so
 * the loading animation had nothing true to say. And a build that failed threw
 * before any row was inserted, so `fleet deployments web` showed nothing at all
 * about the failure that had just happened.
 *
 * Two stores, deliberately:
 *
 *   - Postgres holds the coarse phase. It is durable history, and it belongs on
 *     the row that a later rollback reads.
 *   - Redis holds the volatile line underneath — which layer, which platform —
 *     as a single last value with a short TTL. A build emits thousands of those
 *     and none of them are history.
 *
 * Rows in the pre-`deploying` phases are invisible to every consumer of
 * deployment status: agent desired state matches `deploying`, ingress routing
 * and the scheduler's RAM accounting match `['deploying','running']`. So a row
 * can exist, and be reported on, for the whole length of a build without any
 * node being told to pull an image that does not exist yet.
 */
import { and, desc, eq, inArray, isNotNull, ne } from 'drizzle-orm'
import { deployments, nodes } from '../db/schema.js'
import type { BuildProgress } from '../build/runner.js'
import type { AppContext } from './context.js'

/** The phases a deployment passes through on its way to a node. */
export type DeployPhase = 'queued' | 'building' | 'pushing' | 'scheduling' | 'deploying'

/** Phases only ever advance; an out-of-order write is dropped, not applied. */
const ORDER: DeployPhase[] = ['queued', 'building', 'pushing', 'scheduling', 'deploying']

/** Phases during which the volatile Redis line is meaningful. */
const BUILD_PHASES = new Set<string>(['queued', 'building', 'pushing', 'deploying'])

const lineKey = (deploymentId: string) => `deploy:progress:${deploymentId}`

/**
 * Long enough to survive a slow layer, short enough that an abandoned build's
 * last line does not outlive any interest in it.
 */
const LINE_TTL_SEC = 120

/** At most four writes a second. This is a progress line, not a log store. */
const LINE_MIN_INTERVAL_MS = 250

/** A build log tail is worth keeping on the row, but not without a bound. */
const MAX_REASON = 4000

/**
 * A failure reason is read back out through the CLI, which now redraws in
 * place — an escape sequence from a build log would corrupt the region. Newline
 * and tab survive because the reason is a log tail and its shape is the point.
 */
export const cleanReason = (text: string): string =>
  [...text]
    .map((ch) => {
      const code = ch.codePointAt(0)!
      if (ch === '\n' || ch === '\t') return ch
      return code < 0x20 || code === 0x7f ? ' ' : ch
    })
    .join('')
    .trim()
    .slice(0, MAX_REASON)

/**
 * Open the deployment row before the build starts, so the work is visible while
 * it is happening and survives as a `failed` row if it never finishes.
 *
 * `hostPort` stays null: a port is worth allocating once there is an image worth
 * publishing, and the column is nullable for exactly this reason.
 */
export async function openDeployment(
  ctx: AppContext,
  input: {
    serviceId: string
    nodeId: string | null
    gitSha: string | null
    warnings?: string[]
    /**
     * What the builder was given, when this deploy uploaded a context.
     *
     * Copied onto the row here because it is the last moment it exists: the
     * extracted context and its listing are both removed when the build ends,
     * and a build failure cannot be explained without knowing what went in.
     */
    buildContext?: { entries: string[]; total: number; bytes: number; snapshot?: { fingerprint: string; files: Record<string, string>; manifestHash?: string; note?: string; changes?: { added: number; modified: number; removed: number } } } | null
  }
): Promise<string> {
  const [row] = await ctx.db
    .insert(deployments)
    .values({
      serviceId: input.serviceId,
      nodeId: input.nodeId,
      gitSha: input.gitSha,
      warnings: input.warnings ?? [],
      buildContext: input.buildContext ?? null,
      status: 'queued',
    })
    .returning({ id: deployments.id })
  return row!.id
}

export type PhaseWriter = {
  readonly deploymentId: string
  /** Advance the row. A phase earlier than the current one is ignored. */
  set(phase: DeployPhase): Promise<void>
  /**
   * Pass as `BuildRequest.onProgress`. Called from the builder's stdout, so it
   * returns immediately and swallows its own storage failures — a Redis blip
   * must not fail a build that is otherwise going fine.
   */
  onBuildProgress(progress: BuildProgress): void
  /** Record the failure on the row instead of losing it with the exception. */
  fail(reason: string): Promise<void>
  /** Drop the volatile line once the deploy has left the build phases. */
  clear(): Promise<void>
}

export function phaseWriter(ctx: AppContext, deploymentId: string): PhaseWriter {
  let phase: DeployPhase = 'queued'
  let settled = false
  let lastLineAt = 0

  const clear = async (): Promise<void> => {
    await ctx.redis.del(lineKey(deploymentId))
  }

  const set = async (next: DeployPhase): Promise<void> => {
    // The build reports `pushing` from a stdout handler while the caller may
    // already have moved on, and a late write would walk the row backwards.
    if (settled || ORDER.indexOf(next) <= ORDER.indexOf(phase)) return
    phase = next
    const changed = await ctx.db.update(deployments).set({ status: next }).where(and(eq(deployments.id, deploymentId), inArray(deployments.status, ORDER))).returning({id:deployments.id})
    if (!changed.length) throw new Error('deployment was cancelled or already finished')
  }

  return {
    deploymentId,
    set,
    clear,

    onBuildProgress(progress) {
      if (progress.phase === 'pushing') void set('pushing').catch(() => {})

      const now = Date.now()
      if (now - lastLineAt < LINE_MIN_INTERVAL_MS) return
      lastLineAt = now
      void ctx.redis
        .set(
          lineKey(deploymentId),
          JSON.stringify({ ...progress, at: new Date().toISOString() }),
          'EX',
          LINE_TTL_SEC
        )
        .catch(() => {})
    },

    async fail(reason) {
      settled = true
      await ctx.db
        .update(deployments)
        .set({ status: 'failed', failureReason: cleanReason(reason), finishedAt: new Date() })
        .where(eq(deployments.id, deploymentId))
      await clear().catch(() => {})
    },
  }
}

/**
 * What the agent says a deploy is doing, into the line the CLI already polls.
 *
 * Deliberately the same Redis key as the build progress rather than a second
 * channel. From the operator's side this is one continuous sequence — build,
 * push, pull, start, health — and splitting it across two stores would mean two
 * readers, two TTLs and two ways for the line to go stale.
 *
 * Fire-and-forget, like the build line: this is called from the heartbeat
 * handler, and a Redis blip must not fail the heartbeat that carries a node's
 * liveness.
 */
export function recordDeployStage(
  ctx: AppContext,
  stage: {
    deployment_id: string
    service: string
    stage: string
    layers?: number
    done?: number
    cached?: number
    current?: number
    total?: number
    pull_ms?: number
    error?: string
  }
): void {
  const detail = stage.error ? `reconciliation failed: ${cleanReason(stage.error)}; retrying` : describeStage(stage)
  void ctx.redis
    .set(
      lineKey(stage.deployment_id),
      JSON.stringify({ phase: stage.stage, detail, ...stage, at: new Date().toISOString() }),
      'EX',
      LINE_TTL_SEC
    )
    .catch(() => {})
}

/** Whether the node said, within its last few heartbeats, that it is downloading this image. */
export async function isPulling(ctx: AppContext, deploymentId: string): Promise<boolean> {
  const line = await ctx.redis.get(lineKey(deploymentId)).catch(() => null)
  if (!line) return false
  const { phase, error, at } = JSON.parse(line) as { phase?: string; error?: string; at?: string }
  return phase === 'pulling' && !error && Date.now() - Date.parse(at ?? '') < 60_000
}

/** One line a person can read, from the numbers Docker gives. */
function describeStage(s: {
  stage: string
  layers?: number
  done?: number
  cached?: number
  current?: number
  total?: number
}): string {
  if (s.stage !== 'pulling') {
    return { creating: 'creating the container', starting: 'starting the container', waiting_health: 'waiting for the health check' }[s.stage] ?? s.stage
  }
  // Every layer already on the node: nothing is being downloaded, and saying
  // "pulling" for a cache hit is how a two-second deploy looks stuck.
  if (s.layers && s.cached === s.layers) return `image already on the node · ${s.layers} layers cached`
  const parts = [`pulling ${s.done ?? 0}/${s.layers ?? 0} layers`]
  if (s.total) parts.push(`${mb(s.current ?? 0)} / ${mb(s.total)}`)
  if (s.cached) parts.push(`${s.cached} cached`)
  return parts.join(' · ')
}

const mb = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 / 1024)} MB`

/** What the CLI polls for while it draws the ladder. */
export type DeployProgress = {
  deploymentId: string
  /** Any `deployment_status`, terminal included — that is how a poller knows to stop. */
  status: string
  since: string
  gitSha: string | null
  nodeName: string | null
  failureReason: string | null
  /** The volatile line, present only while a build is in flight. */
  detail?: string
  step?: number
  ofSteps?: number
  platform?: string
  /**
   * Whether this platform is being built under emulation.
   *
   * The single most useful thing this payload can say. A build that takes
   * three minutes instead of twenty seconds is almost always an arm64 image
   * built on an amd64 control plane through QEMU, and without being told,
   * that reads as a hang. Only the control plane knows its own architecture,
   * so only the control plane can answer this.
   */
  emulated?: boolean
  /** Which buildx builder is running it, when more than one is configured. */
  builder?: string
  /**
   * How long this service's deploys usually take, in milliseconds.
   *
   * The median of its own recent successes — not an average, which one
   * pathological build skews, and not a guess. Absent when there is no
   * history, in which case the caller must say so rather than invent a bar.
   */
  typicalMs?: number
}

/**
 * The newest deployment for a service, with its live build line merged in.
 *
 * Deliberately not filtered to in-flight rows: a poller that gets null once the
 * deploy finishes cannot tell success from a service that never deployed, so the
 * terminal status is part of the answer. One indexed row plus one Redis GET,
 * which is what makes this cheap enough to poll every second.
 */
export async function readProgress(
  ctx: AppContext,
  serviceId: string,
  deploymentId?: string
): Promise<DeployProgress | null> {
  const [row] = await ctx.db
    .select({
      id: deployments.id,
      status: deployments.status,
      startedAt: deployments.startedAt,
      gitSha: deployments.gitSha,
      failureReason: deployments.failureReason,
      nodeName: nodes.name,
    })
    .from(deployments)
    .leftJoin(nodes, eq(nodes.id, deployments.nodeId))
    .where(and(eq(deployments.serviceId, serviceId), deploymentId ? eq(deployments.id, deploymentId) : undefined))
    .orderBy(desc(deployments.startedAt))
    .limit(1)

  if (!row) return null

  // What this service's deploys usually cost, from its own history.
  //
  // Median of the last five that actually reached `running`, so a single
  // twenty-minute emulated build does not move the estimate for everything
  // after it. Failures are excluded: they finish early and would make the
  // typical look faster than any real deploy.
  const past = await ctx.db
    .select({ startedAt: deployments.startedAt, finishedAt: deployments.finishedAt })
    .from(deployments)
    .where(
      and(
        eq(deployments.serviceId, serviceId),
        ne(deployments.id, row.id),
        inArray(deployments.status, ['running', 'superseded']),
        isNotNull(deployments.finishedAt)
      )
    )
    .orderBy(desc(deployments.startedAt))
    .limit(5)

  const durations = past
    .map((d) => d.finishedAt!.getTime() - d.startedAt.getTime())
    .filter((ms) => ms > 0)
    .sort((a, b) => a - b)
  const typicalMs = durations.length ? durations[Math.floor(durations.length / 2)] : undefined

  const progress: DeployProgress = {
    ...(typicalMs ? { typicalMs } : {}),
    deploymentId: row.id,
    status: row.status,
    since: row.startedAt.toISOString(),
    gitSha: row.gitSha,
    nodeName: row.nodeName ?? null,
    failureReason: row.failureReason,
  }

  if (row.status === 'deploying' && row.failureReason) {
    progress.detail = `reconciliation failed: ${row.failureReason}; retrying`
    return progress
  }
  if (!BUILD_PHASES.has(row.status)) return progress

  // A stale line must not decorate a row that has moved on, so it is only read
  // for the phases that produce one.
  const raw = await ctx.redis.get(lineKey(row.id)).catch(() => null)
  if (!raw) return progress
  try {
    const line = JSON.parse(raw) as BuildProgress
    if (typeof line.detail === 'string') progress.detail = line.detail
    if (typeof line.step === 'number') progress.step = line.step
    if (typeof line.ofSteps === 'number') progress.ofSteps = line.ofSteps
    if (typeof line.builder === 'string') progress.builder = line.builder
    if (typeof line.emulated === 'boolean') {
      // The builder's own answer, which is the only correct one. Comparing the
      // target platform with `process.arch` was right while every build ran on
      // the control plane's own daemon, and became wrong the moment a native
      // arm64 builder was added: it reports the fast path as emulated.
      progress.emulated = line.emulated
    } else if (typeof line.platform === 'string') {
      // No builder said. Fall back to the old comparison, which is still right
      // for a single-daemon control plane and is all the information there is.
      const target = line.platform.split('/')[1]
      const host = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : process.arch
      if (target && target !== host) progress.emulated = true
    }
    if (typeof line.platform === 'string') progress.platform = line.platform
  } catch {
    // A malformed value is not worth failing the request over.
  }
  return progress
}
