import { and, eq, isNull, gt, inArray, ne, or } from 'drizzle-orm'
import { recordDeployStage, cleanReason } from './deploy-progress.js'
import { isEngineImage } from '../manifest/databases.js'
import { publishLog } from './log-stream.js'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { nodes, fleets, pairingTokens, deployments, services, databaseLinks, tenantDatabases } from '../db/schema.js'
import { hashToken, newAgentToken, isPairingToken } from '../lib/tokens.js'
import { recordAudit } from '../lib/audit.js'
import { ApiError } from './errors.js'
import { invalidateAgentAuth, requireAgent } from './guards.js'
import { pendingForNode, restoresForNode } from '../backup/store.js'
import { reclaimToNode } from '../scheduler/reclaim.js'
import { detectDrift } from '../heartbeat/drift.js'
import { dispatchEvent } from '../alerting/dispatch.js'
import { recordSamples } from '../heartbeat/samples.js'
import { buildEnv } from '../secrets/store.js'
import { invalidateRoutesForService } from '../ingress/routes.js'
import { recordCanaryHealthy, evaluateCanaryHealth } from '../heartbeat/watchdog.js'
import { crashReport, recordCrash } from '../heartbeat/crashes.js'
import { databaseCapabilities } from '../databases/capabilities.js'
import { connectorSpec } from '../databases/connector.js'
import { projectDatabaseNetwork } from '../databases/engines.js'

/** The capability report an agent sends at registration (tech doc §7). */
const engineCapability = {
  database_capabilities: databaseCapabilities,
  task_run: z.boolean().default(false),
  build_targets: z.boolean().default(false),
  build_cpu_millis: z.boolean().default(false),
  build_memory_bytes: z.number().int().min(268435456).max(Number.MAX_SAFE_INTEGER).default(2147483648),
  platform: z.string().regex(/^linux\/(amd64|arm64|arm\/v7)$/).optional(),
  variant: z.enum(['v7']).optional(),
  engine_kind: z.enum(['native', 'docker-desktop']).optional(),
  effective_cpu: z.number().int().min(1).max(1024).optional(),
  effective_mem_bytes: z.number().int().min(64 * 1024 * 1024).max(Number.MAX_SAFE_INTEGER).optional(),
  can_build: z.boolean().default(false),
  platforms: z.array(z.string().regex(/^linux\/(amd64|arm64|arm\/v7)$/)).max(3).default([]),
  max_concurrent_builds: z.number().int().min(1).max(16).default(1),
  build_disk_bytes: z.number().int().min(1073741824).max(Number.MAX_SAFE_INTEGER).default(21474836480),
  build_disk_reserve_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  build_cache_free_bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
}
const capability = z.object({
  ...engineCapability,
  arch: z.enum(['arm64', 'armv7', 'amd64']),
  os: z.string().max(32).default('linux'),
  cpu_cores: z.number().int().min(1).max(1024),
  ram_mb: z.number().int().min(64),
  disk_mb: z.number().int().min(0),
  gpu: z.boolean().default(false),
  connectivity: z.enum(['direct', 'nat', 'unknown']).default('unknown'),
  hostname: z.string().min(1).max(64).optional(),
  agent_version: z.string().max(32).optional(),
  /** Where ingress can reach this node. Becomes the mesh address in Phase 4b. */
  advertise_addr: z.string().max(255).optional(),
})

const heartbeat = z.object({
  capabilities: capability.optional(),
  cpu_pct: z.number().min(0).max(100),
  ram_used_mb: z.number().int().min(0),
  disk_used_mb: z.number().int().min(0),
  // Optional: agents older than this field simply do not send it, and a
  // required field here would reject every heartbeat from a node that has
  // not been updated yet.
  disk_total_mb: z.number().int().min(0).optional(),
  // All optional: a node running an older agent sends none of these, and a
  // required field would reject its heartbeats entirely. A platform that cannot
  // measure one omits it rather than sending a zero that reads as a real
  // reading of nothing.
  net_rx_kbps: z.number().int().min(0).optional(),
  net_tx_kbps: z.number().int().min(0).optional(),
  load1: z.number().min(0).optional(),
  temp_c: z.number().min(0).max(150).optional(),
  swap_used_mb: z.number().int().min(0).optional(),
  uptime_sec: z.number().int().min(0).optional(),
  mesh_connected: z.boolean().default(false),
  tunnel_rtt_ms: z.number().min(0).max(300000).optional(),
  agent_version: z.string().max(32).optional(),
  advertise_addr: z.string().max(255).optional(),
  /*
   * Where each in-flight deploy has got to on this node.
   *
   * The agent runs pull -> create -> start -> wait for health, and every one of
   * those was reported to the operator as the single line "waiting for the
   * container". A four-hundred-second pull and a failing health check looked
   * identical, so nobody could tell a slow uplink from a broken image.
   */
  deploys: z
    .array(
      z.object({
        deployment_id: z.string().uuid(),
        service: z.string().max(128),
        stage: z.enum(['pulling', 'creating', 'starting', 'waiting_health']),
        error: z.string().max(2000).optional(),
        layers: z.number().int().nonnegative().optional(),
        done: z.number().int().nonnegative().optional(),
        cached: z.number().int().nonnegative().optional(),
        current: z.number().nonnegative().optional(),
        total: z.number().nonnegative().optional(),
        pull_ms: z.number().int().nonnegative().optional(),
      })
    )
    .max(50)
    .default([]),
  containers: z
    .array(
      z.object({
        name: z.string().max(128),
        state: z.string().max(32),
        id: z.string().max(128).optional(),
        image: z.string().max(512).optional(),
        status: z.string().max(256).optional(),
        cpu_pct: z.number().min(0).optional(),
        restarts: z.number().int().min(0).optional(),
        external_reachability: z.boolean().optional(),
        cert_expires_at: z.string().datetime().optional(),
        health: z.string().max(32).optional(),
        /** Absent from agents older than the health-gated rollout. */
        deployment_id: z.string().max(64).optional(),
        /** Steady-state memory, cache excluded. Absent until the node samples. */
        memory_mb: z.number().int().min(0).max(4_194_304).optional(),
        /**
         * What the node found when it asked this container which paths it
         * answers. Only sent for a service with no health check configured,
         * and only once the sweep has settled.
         */
        health_candidates: z
          .array(
            z.object({
              path: z.string().max(128),
              status: z.number().int().min(0).max(599),
              bytes: z.number().int().min(0),
            })
          )
          .max(16)
          .optional(),
      })
    )
    .max(200)
    .default([]),
  runtime: z.object({
    docker_available: z.boolean(),
    docker_version: z.string().max(128).optional(),
    docker_api_version: z.string().max(64).optional(),
    docker_error: z.string().max(1000).optional(),
    registry_status: z.enum(['ok', 'failed', 'not_tested']).optional(),
    registry_error: z.string().max(1000).optional(),
    last_reconcile_error: z.string().max(2000).optional(),
  }).default({ docker_available: false, registry_status: 'not_tested' }),
  logs: z.array(z.object({ service: z.string().max(128), service_id: z.string().uuid().optional(), text: z.string().max(32_000) })).max(50).default([]),
})

/**
 * The credential a node needs to pull from the fleet registry.
 *
 * Docker's own X-Registry-Auth shape, which is what the agent base64-encodes
 * onto the pull. Returns null when the registry needs no credentials, so an
 * unauthenticated local registry keeps working with nothing configured.
 */
export function registryAuth(config: {
  REGISTRY_URL?: string
  REGISTRY_CREDENTIALS?: string
}): string | null {
  const { REGISTRY_URL, REGISTRY_CREDENTIALS } = config
  if (!REGISTRY_URL || !REGISTRY_CREDENTIALS) return null

  const separator = REGISTRY_CREDENTIALS.indexOf(':')
  if (separator < 1) return null

  return JSON.stringify({
    username: REGISTRY_CREDENTIALS.slice(0, separator),
    password: REGISTRY_CREDENTIALS.slice(separator + 1),
    serveraddress: REGISTRY_URL,
  })
}

/** Slug a hostname into something usable and stable as a node name. */
function slugify(input: string): string {
  return input.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'node'
}

export async function agentRoutes(app: FastifyInstance) {
  const { db, redis, heartbeats } = app.ctx

  /**
   * Pairing. The token is single-use and short-lived; consuming it is done
   * inside the same transaction that creates the node, so two agents racing
   * the same token cannot both register.
   */
  app.post('/agent/register', async (req, reply) => {
    const header = req.headers.authorization
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined
    if (!header || header === 'Bearer ') throw new ApiError(401, 'pairing_token_missing', 'Pairing token missing. Generate a command with fleet nodes pair.')
    if (!token || !isPairingToken(token)) throw new ApiError(401, 'pairing_token_malformed', 'Malformed pairing token. Copy the complete installation command from fleet nodes pair.')

    const parsed = capability.safeParse(req.body)
    if (!parsed.success) {
      throw ApiError.unprocessable('invalid_capability', 'Capability report rejected', parsed.error.issues)
    }
    const cap = parsed.data
    const agentToken = newAgentToken()

    const result = await db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: pairingTokens.id, fleetId: pairingTokens.fleetId, orgId: fleets.orgId, expiresAt: pairingTokens.expiresAt, consumedAt: pairingTokens.consumedAt, replacementNodeId: pairingTokens.replacementNodeId })
        .from(pairingTokens)
        .innerJoin(fleets, eq(fleets.id, pairingTokens.fleetId))
        .where(
          and(
            eq(pairingTokens.tokenHash, hashToken(token))
          )
        )
        .for('update')
        .limit(1)

      const pairing = rows[0]
      if (!pairing) {
        throw new ApiError(401, 'pairing_token_invalid', 'Unrecognised pairing token. Generate a new command with fleet nodes pair.')
      }

      if (pairing.consumedAt) throw new ApiError(401, 'pairing_token_used', 'This pairing token was already used. Restart the installed agent, or generate a new pairing command.')
      if (pairing.expiresAt <= new Date()) throw new ApiError(401, 'pairing_token_expired', 'Pairing token expired. Generate a fresh command with fleet nodes pair.')
      const [replacement] = pairing.replacementNodeId ? await tx.select().from(nodes).where(and(eq(nodes.id, pairing.replacementNodeId), eq(nodes.fleetId, pairing.fleetId))).for('update') : []
      if (pairing.replacementNodeId && !replacement) throw ApiError.notFound('Replacement node')
      if (replacement && app.ctx.tunnels.has(replacement.id)) throw ApiError.conflict('node_connected', 'Stop the existing agent before replacing it.')
      await tx.select({ id: fleets.id }).from(fleets).where(eq(fleets.id, pairing.fleetId)).for('update')
      // A hostname collision needs an explicit identity decision.
      const base = slugify(cap.hostname ?? `${cap.arch}-node`)
      let name = replacement?.name ?? base
      if (!replacement) {
        const [clash] = await tx.select({ id: nodes.id }).from(nodes).where(and(eq(nodes.fleetId, pairing.fleetId), eq(nodes.name, name))).limit(1)
        if (clash) throw ApiError.conflict('node_already_exists', `A node named ${name} already exists. Restart its installed agent, rename that node, or use fleet nodes pair --replace ${name} for a stopped replacement machine.`)
      }

      const values = {
          fleetId: pairing.fleetId,
          name,
          arch: cap.arch,
          os: cap.os,
          ...engineValues(cap),
          cpuCores: cap.cpu_cores,
          ramMb: cap.ram_mb,
          diskMb: cap.disk_mb,
          hasGpu: cap.gpu,
          connectivity: cap.connectivity,
          agentTokenHash: hashToken(agentToken),
          agentVersion: cap.agent_version,
          advertiseAddr: cap.advertise_addr ?? null,
          status: replacement?.status === 'cordoned' ? 'cordoned' as const : 'online' as const,
          lastHeartbeatAt: new Date(),
        }
      const [node] = replacement
        ? await tx.update(nodes).set(values).where(eq(nodes.id, replacement.id)).returning()
        : await tx.insert(nodes).values(values).returning()

      await tx
        .update(pairingTokens)
        .set({ consumedAt: new Date(), consumedByNodeId: node!.id })
        .where(eq(pairingTokens.id, pairing.id))

      await recordAudit(tx, {
        orgId: pairing.orgId,
        actorKind: 'agent',
        action: replacement ? 'node.replaced' : 'node.registered',
        targetType: 'node',
        targetId: node!.id,
        metadata: { name, arch: cap.arch, ramMb: cap.ram_mb, cpuCores: cap.cpu_cores },
      })

      return { ...node!, previousTokenHash: replacement?.agentTokenHash }
    })

    if (result.previousTokenHash) {
      await invalidateAgentAuth(redis, result.previousTokenHash)
      app.ctx.tunnels.close(result.id)
      await redis.del(`node:${result.id}:hb`)
    }
    // Enter the sweep window now, so an agent that registers and then never
    // beats is detected as down rather than looking healthy indefinitely.
    await heartbeats.markRegistered(result.fleetId, result.id)

    req.log.info({ nodeId: result.id, name: result.name, arch: result.arch }, 'node registered')

    return reply.code(201).send({
      node_id: result.id,
      fleet_id: result.fleetId,
      name: result.name,
      // Shown exactly once. The control plane keeps only its hash.
      agent_token: agentToken,
      heartbeat_interval_sec: app.ctx.config.HEARTBEAT_INTERVAL_SEC,
    })
  })

  /**
   * Heartbeat. Hot path — one write per node per interval — so it touches
   * Redis only. Postgres is updated by the sweeper on state transitions,
   * not on every beat.
   */
  app.post('/agent/heartbeat', { preHandler: requireAgent }, async (req) => {
    const parsed = heartbeat.safeParse(req.body)
    if (!parsed.success) {
      throw ApiError.unprocessable('invalid_heartbeat', 'Heartbeat rejected', parsed.error.issues)
    }
    const hb = parsed.data
    const nodeId = req.agentNodeId!
    if (hb.capabilities) {
      const cap = hb.capabilities
      await db.update(nodes).set({ ...engineValues(cap), arch: cap.arch, os: cap.os, cpuCores: cap.cpu_cores, ramMb: cap.ram_mb }).where(eq(nodes.id, nodeId))
    } else if (/^v?0\.[012]\./.test(hb.agent_version ?? '')) {
      // A rolled-back agent may inherit a node that previously opted in.
      // Old agents cannot handle build messages or explicit execution platforms.
      await db.update(nodes).set({databaseCapabilities:[],buildCpuMillis:false,buildTargets:false,taskRun:false,canBuild:false,platform:null,platforms:[],engineKind:null,variant:null,effectiveCpu:null,effectiveMemBytes:null,buildCacheFreeBytes:0}).where(eq(nodes.id,nodeId))
    } else {
      await db.update(nodes).set({ databaseCapabilities: [] }).where(eq(nodes.id, nodeId))
    }
    const fleetId = req.agentFleetId!
    const logServiceIds = hb.logs.flatMap((entry) => entry.service_id ? [entry.service_id] : [])
    const logServiceNames = hb.logs.map((entry) => entry.service)
    const logServices = (logServiceIds.length || logServiceNames.length)
      ? await db.select({ id: services.id, name: services.name }).from(services).where(and(
          eq(services.fleetId, fleetId),
          or(inArray(services.id, logServiceIds.length ? logServiceIds : ['00000000-0000-0000-0000-000000000000']), inArray(services.name, logServiceNames)),
        ))
      : []
    const serviceById = new Map(logServices.map((service) => [service.id, service]))
    const servicesByName = new Map<string, typeof logServices>()
    for (const service of logServices) servicesByName.set(service.name, [...(servicesByName.get(service.name) ?? []), service])
    // Accept a UUID only after proving it belongs to the authenticated node's
    // fleet. Name-only logs from older agents are retained solely when unique.
    const logs = hb.logs.flatMap((entry) => {
      const byId = entry.service_id ? serviceById.get(entry.service_id) : undefined
      const byName = servicesByName.get(entry.service) ?? []
      const service = byId ?? (byName.length === 1 ? byName[0] : undefined)
      return service ? [{ service: service.name, service_id: service.id, text: entry.text }] : []
    })

    await heartbeats.record({
      nodeId,
      fleetId,
      cpuPct: hb.cpu_pct,
      ramUsedMb: hb.ram_used_mb,
      diskUsedMb: hb.disk_used_mb,
      diskTotalMb: hb.disk_total_mb,
      containers: hb.containers,
      meshConnected: hb.mesh_connected,
      agentVersion: hb.agent_version,
      tunnelRttMs: hb.tunnel_rtt_ms,
      uptimeSec: hb.uptime_sec,
      runtime: {
        dockerAvailable: hb.runtime.docker_available,
        dockerVersion: hb.runtime.docker_version,
        dockerApiVersion: hb.runtime.docker_api_version,
        dockerError: hb.runtime.docker_error,
        registryStatus: hb.runtime.registry_status,
        registryError: hb.runtime.registry_error,
        lastReconcileError: hb.runtime.last_reconcile_error,
      },
      logs,
    })

    // Publish each log line to the service's Redis channel for
    // real-time streaming. Fire-and-forget: a Redis blip must not
    // fail the heartbeat that carries the node's liveness.
    for (const entry of logs) {
      void publishLog(app.ctx.redis, fleetId, entry.service_id, {
        service: entry.service,
        serviceId: entry.service_id,
        text: entry.text,
        nodeId,
      }).catch(() => {})
    }

    // Keep the stored version honest.
    //
    // heartbeats.record puts this in Redis; the nodes table was only ever
    // written at registration. An agent that upgrades itself keeps its
    // identity and never registers again, so the column kept reporting the
    // version the node first paired with -- indefinitely. The dashboard, the
    // CLI and `fleet status` all read it, so every one of them confidently
    // named the wrong build, which is worse than saying nothing: the whole
    // point of self-upgrade is knowing what is actually out there.
    //
    // Only on change. Heartbeats arrive every few seconds per node, and an
    // UPDATE per beat to keep a string identical is write traffic for nothing.
    if (hb.agent_version) {
      await db
        .update(nodes)
        .set({ agentVersion: hb.agent_version })
        .where(
          and(
            eq(nodes.id, nodeId),
            // A null has to match too: ne(null, x) is null in SQL, not true,
            // so a node that never reported a version would never get one.
            or(isNull(nodes.agentVersion), ne(nodes.agentVersion, hb.agent_version))
          )
        )
    }

    // History, alongside the Redis copy. Redis answers "is it alive right now"
    // and expires; this answers "what has it been doing" and does not. Failing
    // to write a sample must never fail the heartbeat: a node that cannot beat
    // is a node the sweeper will shortly declare down.
    void recordSamples(app.ctx, [
      {
        nodeId,
        at: new Date(),
        cpuPct: hb.cpu_pct,
        ramUsedMb: hb.ram_used_mb,
        diskUsedMb: hb.disk_used_mb,
        diskTotalMb: hb.disk_total_mb ?? null,
        containers: hb.containers.length,
        netRxKbps: hb.net_rx_kbps ?? null,
        netTxKbps: hb.net_tx_kbps ?? null,
        load1: hb.load1 ?? null,
        // Zero means "not measured" on platforms that decline, so it is stored
        // as null rather than as a reading of absolute zero.
        tempC: hb.temp_c ? hb.temp_c : null,
        swapUsedMb: hb.swap_used_mb ?? null,
        dockerOk: hb.runtime.docker_available,
      },
    ]).catch((err) => req.log.warn({ err, nodeId }, 'telemetry sample not stored'))

    // Raise the observed memory peak where this heartbeat beat it.
    //
    // Conditional on beating it, so the write decays to nothing: a service
    // settles into a steady state within minutes and never writes again. An
    // unconditional update would be a row per service rewritten every five
    // seconds to store a number that stopped changing.
    const measured = hb.containers.filter((c) => c.deployment_id && c.memory_mb)
    if (measured.length) {
      const rows = await db
        .select({
          serviceId: deployments.serviceId,
          deploymentId: deployments.id,
          peak: services.observedRamPeakMb,
        })
        .from(deployments)
        .innerJoin(services, eq(services.id, deployments.serviceId))
        .where(
          and(
            eq(deployments.nodeId, nodeId),
            inArray(
              deployments.id,
              measured.map((c) => c.deployment_id!)
            )
          )
        )

      for (const row of rows) {
        const mb = measured.find((c) => c.deployment_id === row.deploymentId)!.memory_mb!
        if (row.peak !== null && row.peak >= mb) continue
        await db
          .update(services)
          .set({ observedRamPeakMb: mb })
          .where(eq(services.id, row.serviceId))
      }
    }

    // Record what the node found when it asked a service which paths it
    // answers, for the services that declare no health check.
    //
    // The agent keeps reporting a settled sweep on every heartbeat, because it
    // has no way to know this arrived. So the write is conditional on the
    // value actually changing: one indexed read per heartbeat that carries
    // candidates, and no write at all once it is stored. An unconditional
    // update here would be a row rewritten every five seconds, for ever, for a
    // fact that does not change.
    const sweeps = hb.containers.filter((c) => c.deployment_id && c.health_candidates)
    if (sweeps.length) {
      const rows = await db
        .select({
          serviceId: deployments.serviceId,
          deploymentId: deployments.id,
          stored: services.discoveredHealth,
        })
        .from(deployments)
        .innerJoin(services, eq(services.id, deployments.serviceId))
        .where(
          and(
            eq(deployments.nodeId, nodeId),
            inArray(
              deployments.id,
              sweeps.map((c) => c.deployment_id!)
            )
          )
        )

      for (const row of rows) {
        const found = sweeps.find((c) => c.deployment_id === row.deploymentId)!.health_candidates!
        if (JSON.stringify(row.stored) === JSON.stringify(found)) continue
        await db
          .update(services)
          .set({ discoveredHealth: found, discoveredHealthAt: new Date() })
          .where(eq(services.id, row.serviceId))
      }
    }

    // Promote deployments the agent reports as actually serving. The control
    // plane schedules; only the node can say whether the container came up, so
    // this is the one place 'deploying' becomes 'running'.
    //
    // "Serving", not "started". A container whose process is up and failing
    // every request used to count as a successful deploy, which is how a broken
    // release replaced a working one and reported success. Where the service
    // has a health check, Docker's verdict is what decides.
    if (hb.containers.length) {
      const pending = await db
        .select({
          id: deployments.id,
          serviceId: deployments.serviceId,
          name: services.name,
          healthDisabled: services.healthDisabled,
        })
        .from(deployments)
        .innerJoin(services, eq(services.id, deployments.serviceId))
        .where(and(eq(deployments.nodeId, nodeId), eq(deployments.status, 'deploying')))

      if (pending.length) {
        // Prefer the deployment id. Agents older than this report only the
        // service name, and matching on that is still better than nothing.
        const byDeployment = new Map(
          hb.containers.filter((c) => c.deployment_id).map((c) => [c.deployment_id!, c])
        )
        const byName = new Map(hb.containers.map((c) => [c.name, c]))

        const promoted = pending.filter((p) => {
          const container = byDeployment.get(p.id) ?? byName.get(p.name)
          if (!container || container.state !== 'running') return false
          // No check configured means the state is the only evidence there is.
          if (p.healthDisabled || !container.health) return true
          return container.health === 'healthy'
        })

        for (const row of promoted) {
          // Promotion is the cutover. The previous release is superseded here
          // rather than when the new one was scheduled, so it keeps serving
          // for the whole time the replacement is starting and being checked.
          await db.transaction(async (tx) => {
            await tx
              .update(deployments)
              .set({ status: 'running', failureReason: null, activatedAt: new Date(), finishedAt: new Date() })
              .where(eq(deployments.id, row.id))

            // A new release is a new program, and its predecessor's appetite
            // says nothing about it. Clearing the peak here rather than
            // letting it carry over is what stops one memory-hungry release
            // inflating the reservation advice for every version after it.
            await tx
              .update(services)
              .set({ observedRamPeakMb: null, observedRamSince: new Date() })
              .where(eq(services.id, row.serviceId))

            const linkedDatabases = await tx
              .select({ id: databaseLinks.id, generation: tenantDatabases.generation })
              .from(databaseLinks)
              .innerJoin(tenantDatabases, eq(tenantDatabases.id, databaseLinks.databaseId))
              .where(eq(databaseLinks.serviceId, row.serviceId))
            for (const link of linkedDatabases) {
              await tx.update(databaseLinks)
                .set({ appliedGeneration: link.generation, restartRequired: false })
                .where(eq(databaseLinks.id, link.id))
            }

            await tx
              .update(deployments)
              .set({ status: 'superseded', finishedAt: new Date() })
              .where(
                and(
                  eq(deployments.serviceId, row.serviceId),
                  ne(deployments.id, row.id),
                  inArray(deployments.status, ['deploying', 'running'])
                )
              )
          })
          // The route must follow the new deployment's port immediately.
          await invalidateRoutesForService(app.ctx, row.serviceId)
        }

        if (promoted.length) {
          req.log.info({ nodeId, services: promoted.map((p) => p.name) }, 'deployments now running')
        }
      }
    }

    if (hb.advertise_addr) {
      // A node's address can change (DHCP, a new network). Keeping the stale
      // one would send ingress traffic into a black hole.
      await db
        .update(nodes)
        .set({ advertiseAddr: hb.advertise_addr })
        .where(and(eq(nodes.id, nodeId), ne(nodes.advertiseAddr, hb.advertise_addr)))
    }

    // Attribute errors by immutable deployment ID and authenticated node, never by name.
    // Pull failures arrive before a container exists, so this must be outside drift checks.
    for (const reported of hb.deploys) {
      const stage = { ...reported }
      const [dep] = await db.select({ id: deployments.id, serviceId: deployments.serviceId })
        .from(deployments)
        .where(and(eq(deployments.id, stage.deployment_id), eq(deployments.nodeId, nodeId), eq(deployments.status, 'deploying')))
        .limit(1)
      if (!dep) continue
      // Older agents only send a name-prefixed runtime error. Show it only
      // alongside an exact stage and an unambiguous service; never terminate on it.
      const legacy = !stage.error && hb.runtime.last_reconcile_error?.startsWith(stage.service + ': ')
      if (legacy) {
        const matches = await db.select({ id: services.id }).from(services)
          .where(and(eq(services.fleetId, fleetId), eq(services.name, stage.service))).limit(2)
        if (matches.length === 1 && matches[0]!.id === dep.serviceId) {
          stage.error = hb.runtime.last_reconcile_error!.slice(stage.service.length + 2)
        }
      }
      recordDeployStage(app.ctx, stage)
      const reason = stage.error ? cleanReason(stage.error) : null
      // Grace starts at the first observed error, not before a potentially long build.
      const errorKey = 'deploy:reconcile-error:' + dep.id
      let failingSince: number | null = null
      if (reason) {
        await redis.set(errorKey, String(Date.now()), 'EX', 600, 'NX').catch(() => null)
        const first = await redis.get(errorKey).catch(() => null)
        failingSince = first && Number.isFinite(Number(first)) ? Number(first) : null
      } else {
        await redis.del(errorKey).catch(() => {})
      }
      const terminal = !legacy && Boolean(reason) && (
        (failingSince !== null && Date.now() - failingSince >= 90_000) ||
        /invalid reference format|manifest unknown|no matching manifest|no image in desired state/i.test(reason!))
      await db.update(deployments).set({
        failureReason: reason,
        ...(terminal ? { status: 'failed' as const, finishedAt: new Date() } : {}),
      }).where(and(eq(deployments.id, dep.id), eq(deployments.nodeId, nodeId), eq(deployments.status, 'deploying')))
    }

    // Drift: what the node says is not running, that we believe is. Debounced
    // through Redis so a container restarting between two beats does not fire
    // an alert on every heartbeat.
    if (hb.containers.length) {
      const drifted = await detectDrift(app.ctx, nodeId, fleetId, hb.containers, {
        onEvent: async (e) => {
          const key = `drift:${nodeId}:${e.subject}`
          if (await redis.set(key, '1', 'EX', 300, 'NX')) {
            await dispatchEvent(app.ctx, e, { log: req.log, email: app.ctx.email })
            req.log.warn({ event: e }, 'drift detected')
          }
        },
      })
      if (drifted.length) {
        await db
          .update(deployments)
          .set({ failureReason: 'drift' })
          .where(inArray(deployments.id, drifted.map((d) => d.deploymentId)))
      }

      // Canary health monitoring for running containers:
      // Track consecutive healthy/unhealthy verdicts during the post-rollout window.
      for (const c of hb.containers) {
        if (c.deployment_id) {
          if (c.health === 'healthy') {
            await recordCanaryHealthy(app.ctx, c.deployment_id)
          } else if (c.health === 'unhealthy') {
            const [dep] = await db
              .select({ serviceId: deployments.serviceId })
              .from(deployments)
              .where(eq(deployments.id, c.deployment_id))
            if (dep) {
              await evaluateCanaryHealth(
                app.ctx,
                {
                  serviceId: dep.serviceId,
                  deploymentId: c.deployment_id,
                  nodeId,
                  trigger: 'unhealthy',
                },
                {
                  onEvent: async (e) => {
                    await dispatchEvent(app.ctx, e, { log: req.log, email: app.ctx.email })
                  },
                  log: req.log,
                }
              ).catch(() => {})
            }
          }
        }
      }
    }

    // A node that was marked down and is beating again comes back here immediately.
    const [recovered] = await db
      .update(nodes)
      .set({ status: 'online', lastHeartbeatAt: new Date() })
      .where(and(eq(nodes.id, nodeId), eq(nodes.status, 'offline')))
      .returning({ id: nodes.id, name: nodes.name })

    if (recovered) {
      await redis.del(`node:${nodeId}:down`)
      req.log.info({ nodeId }, 'node recovered')
      await dispatchEvent(app.ctx, {
        type: 'node.online', fleetId, at: new Date().toISOString(),
        subject: recovered.name, detail: { nodeId },
      }, { log: req.log, email: app.ctx.email }).catch((err) => {
        req.log.warn({ err, nodeId }, 'node recovery alert failed')
      })

      // FR-9: apply the reclaim policy now that it is back. Failures here
      // must not fail the heartbeat — the node is alive either way.
      try {
        const outcomes = await reclaimToNode(app.ctx, fleetId, nodeId, {
          onEvent: async (e) => { await dispatchEvent(app.ctx, e, { log: req.log, email: app.ctx.email }) },
        })
        if (outcomes.length) req.log.info({ nodeId, outcomes }, 'reclaim policy applied')
      } catch (err) {
        req.log.error({ err, nodeId }, 'reclaim failed after node returned')
      }
    } else {
      await db
        .update(nodes)
        .set({ lastHeartbeatAt: new Date() })
        .where(eq(nodes.id, nodeId))
    }

    return { ok: true, interval_sec: app.ctx.config.HEARTBEAT_INTERVAL_SEC }
  })

  /** What a failed container left behind, sent once by the node that removed it. */
  app.post('/agent/crashes', { preHandler: requireAgent }, async (req, reply) => {
    const parsed = crashReport.safeParse(req.body)
    if (!parsed.success) {
      throw ApiError.unprocessable('invalid_crash_report', 'Crash report rejected', parsed.error.issues)
    }
    if (!(await recordCrash(app.ctx, req.agentNodeId!, parsed.data))) {
      throw ApiError.notFound('Deployment on this node')
    }
    return reply.code(204).send()
  })

  /**
   * Desired state. The agent reconciles toward this; it never decides
   * placement itself (tech doc §7).
   */
  app.get('/agent/desired-state', { preHandler: requireAgent }, async (req) => {
    const nodeId = req.agentNodeId!
    const fleetId = req.agentFleetId!

    const [targetNode] = await db.select({platform:nodes.platform}).from(nodes).where(eq(nodes.id,nodeId)).limit(1)
    const rows = await db
      .select({
        serviceId: services.id,
        service: services.name,
        image: services.image,
        imageTags: deployments.imageTags,
        imagePlatforms: services.imagePlatforms,
        allowEmulation: services.allowEmulation,
        deploymentId: deployments.id,
        hostPort: deployments.hostPort,
        containerPort: services.containerPort,
        healthCheckPath: services.healthCheckPath,
        healthIntervalSec: services.healthIntervalSec,
        healthTimeoutSec: services.healthTimeoutSec,
        healthDisabled: services.healthDisabled,
        volumeName: services.volumeName,
        volumePath: services.volumePath,
        requestRamMb: services.requestRamMb,
        replicas: services.replicas,
        env: services.env,
        secretRefs: services.secretRefs,
      })
      .from(deployments)
      .innerJoin(services, eq(services.id, deployments.serviceId))
      // Both states: 'deploying' is what the agent is being asked to converge
      // *toward*, and 'running' is what it should keep running. Returning only
      // 'running' meant a fresh deployment was never handed to anyone, and
      // nothing ever promoted it.
      .where(
        and(
          eq(deployments.nodeId, nodeId),
          inArray(deployments.status, ['deploying', 'running'])
        )
      )

    const linked = rows.length
      ? await db
          .select({ serviceId: databaseLinks.serviceId, linkId: databaseLinks.id, database: tenantDatabases })
          .from(databaseLinks)
          .innerJoin(tenantDatabases, eq(tenantDatabases.id, databaseLinks.databaseId))
          .where(and(eq(tenantDatabases.fleetId, fleetId), inArray(databaseLinks.serviceId, rows.map((row) => row.serviceId))))
      : []
    const databaseNetworks = new Map<string, string[]>()
    for (const link of linked) {
      if (link.database.nodeId !== nodeId) continue
      const networks = databaseNetworks.get(link.serviceId) ?? []
      const network = projectDatabaseNetwork(fleetId, link.database.project)
      if (!networks.includes(network)) networks.push(network)
      databaseNetworks.set(link.serviceId, networks)
    }

    // This is the only place a secret is decrypted, and the only place one
    // leaves the control plane. It is safe here for two reasons that must both
    // stay true: the response is scoped to services already placed on the
    // calling node, and the caller proved it is that node with an agent token.
    // A secret that will not resolve is omitted rather than failing the whole
    // response — a container that is already running should not be torn down
    // because somebody deleted a key it was started with. The deploy path is
    // where a missing secret is refused.
    const withEnv = await Promise.all(
      rows.map(async (r) => {
        const { env, missing } = await buildEnv(app.ctx, fleetId, {
          id: r.serviceId,
          env: r.env,
          secretRefs: r.secretRefs,
        })
        if (missing.length) {
          req.log.warn(
            { nodeId, service: r.service, missing },
            'desired state omits secrets that are not set'
          )
        }
        const connectors = linked.flatMap(link => {
          if (link.serviceId !== r.serviceId || link.database.nodeId === nodeId) return []
          const spec = connectorSpec(app.ctx.config, r.deploymentId, nodeId, link.linkId, link.database)
          return spec ? [spec] : []
        })
        return { row: r, env, connectors, databaseNetworks: [...new Set([...(databaseNetworks.get(r.serviceId) ?? []), ...connectors.map(c => c.network)])] }
      })
    )

    // Whether this fleet's agents may replace themselves with the build we
    // serve. Sent every time rather than assumed, so turning it off takes
    // effect on the next poll instead of needing anything pushed to a node.
    const [[fleetRow], [nodeRow]] = await Promise.all([
      db.select({ autoUpgrade: fleets.agentAutoUpgrade }).from(fleets).where(eq(fleets.id, fleetId)).limit(1),
      db.select({ autoUpgrade: nodes.agentAutoUpgrade }).from(nodes).where(and(eq(nodes.id, nodeId), eq(nodes.fleetId, fleetId))).limit(1),
    ])

    return {
      node_id: nodeId,
      generated_at: new Date().toISOString(),
      agent_auto_upgrade: nodeRow?.autoUpgrade ?? fleetRow?.autoUpgrade ?? false,
      // Volume backups waiting on this node. A backup can only be taken where
      // the volume is, and the control plane never reaches into a node — so it
      // travels with the desired state and the node collects it.
      backups: (await pendingForNode(app.ctx, nodeId)).map((b) => ({
        id: b.id,
        volume: b.volume,
        service: b.serviceName,
      })),
      // At most one at a time, and only for a service that is stopped — the
      // API refuses to queue a restore while anything is still writing to the
      // volume.
      restores: await restoresForNode(app.ctx, nodeId),
      // A registry that nodes reach from outside the LAN has to require
      // credentials, and the node cannot pull without them. Sent on the same
      // terms as a secret: over TLS, to a caller that proved it is this node.
      registry_auth: registryAuth(app.ctx.config),
      services: withEnv.map(({ row: r, env, databaseNetworks, connectors }) => ({
        database_connectors: connectors,
        service_id: r.serviceId,
        name: r.service,
        deployment_id: r.deploymentId,
        image: (r.image && isEngineImage(r.image) && !r.image.includes('@'))
          ? r.image
          : (r.imageTags[0] ?? r.image ?? null),
        platform: targetNode?.platform && r.imagePlatforms.includes(targetNode.platform) ? targetNode.platform : r.allowEmulation ? r.imagePlatforms[0] : undefined,
        health_check_path: r.healthCheckPath,
        health_interval_sec: r.healthIntervalSec,
        health_timeout_sec: r.healthTimeoutSec,
        health_disabled: r.healthDisabled,
        host_port: r.hostPort,
        container_port: r.containerPort,
        volume: r.volumeName,
        volume_path: r.volumePath,
        // The RAM the scheduler reserved for this service, so the node can hold
        // it to that. Placement already weights headroom heavily precisely
        // because a node driven into swap takes its neighbours down with it —
        // and then nothing enforced the number it planned around.
        memory_mb: r.requestRamMb,
        replicas: r.replicas,
        env,
        database_networks: databaseNetworks,
      })),
    }
  })
}

function engineValues(cap: z.infer<typeof capability>) {
  return {
    databaseCapabilities: [...new Set(cap.database_capabilities)],
    platform: cap.platform, variant: cap.variant ?? null, engineKind: cap.engine_kind,
    taskRun: cap.task_run,
    buildTargets: cap.build_targets,
    buildCpuMillis: cap.build_cpu_millis,
    buildMemoryBytes: cap.build_memory_bytes,
    effectiveCpu: cap.effective_cpu, effectiveMemBytes: cap.effective_mem_bytes,
    canBuild: Boolean(cap.can_build && cap.platform && cap.effective_cpu && cap.effective_mem_bytes),
    platforms: cap.platforms, maxConcurrentBuilds: cap.max_concurrent_builds, buildCacheFreeBytes: cap.build_cache_free_bytes, buildDiskReserveBytes: cap.build_disk_reserve_bytes, buildDiskBytes: cap.build_disk_bytes,
  }
}
