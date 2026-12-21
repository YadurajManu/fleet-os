import {runReleaseMigrations} from '../databases/migrations.js'
import { requireBuildSecrets } from '../secrets/store.js'
import { IMAGE_INSPECTION_WARNING, inspectImage, pinnedImage } from '../build/manifests.js'
import { isEngineImage } from '../manifest/databases.js'
import type { BuildRequest } from '../build/runner.js'
import { planPlatforms } from '../build/platforms.js'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { deployments, placementEvents, services, fleets } from '../db/schema.js'
import { fleetSnapshot, toServiceSpec } from '../scheduler/snapshot.js'
import { place } from '../scheduler/placement.js'
import { platformsFor } from '../build/runner.js'
import { allocateHostPort, invalidateRoutesForService } from '../ingress/routes.js'
import { recordAudit } from '../lib/audit.js'
import { dispatchEvent } from '../alerting/dispatch.js'
import { openDeployment, phaseWriter } from './deploy-progress.js'

/**
 * Build, place and roll out one service at a commit.
 *
 * Shared by the webhook and the deploy endpoint so a push and a manual deploy
 * cannot drift apart — the whole point of the webhook is that it does exactly
 * what `fleet deploy` does.
 */
export async function deployFromPush(
  app: FastifyInstance,
  service: typeof services.$inferSelect,
  gitSha: string,
  contextRoot: string,
  gitSource?: BuildRequest['gitSource']
): Promise<{ nodeId: string; nodeName: string; image: string }> {
  const ctx = app.ctx
  const fleetId = service.fleetId

  const [fleet] = await ctx.db.select().from(fleets).where(eq(fleets.id, fleetId)).limit(1)
  if (!fleet) throw new Error('fleet vanished mid-deploy')

  if (service.buildContext && !service.image) await requireBuildSecrets(ctx, service)
  let resolvedImage = service.image
  const inspectionWarnings: string[] = []
  if (ctx.config.BUILD_MODE === 'agent' && resolvedImage) {
    try {
      const metadata = await inspectImage(resolvedImage, ctx.config)
      service.imagePlatforms = metadata.platforms
      resolvedImage = isEngineImage(resolvedImage) ? resolvedImage : pinnedImage(resolvedImage, metadata.digest)
      await ctx.db.update(services).set({ imagePlatforms: metadata.platforms }).where(eq(services.id, service.id))
    } catch (err) {
      app.log.warn({ err, image: resolvedImage }, 'inspectImage failed in deployFromPush; proceeding with unpinned tag')
      inspectionWarnings.push(IMAGE_INSPECTION_WARNING)
      service.imagePlatforms = []
    }
  }

  if (!resolvedImage) service.imagePlatforms = []
  const { nodes: snapshot, placements, antiAffinityBy } = await fleetSnapshot(ctx, fleetId)
  const decision = place(toServiceSpec(service), snapshot, placements, antiAffinityBy)
  if (decision.outcome !== 'placed') throw new Error(decision.summary)

  // Opened before the build, and walked through the same phases as a manual
  // deploy, so a push shows the same progress and leaves the same trail when it
  // fails. See deploy-progress.ts for why the pre-deploy phases are invisible to
  // the agent, ingress and the scheduler.
  const deploymentId = await openDeployment(ctx, {
    warnings: inspectionWarnings,
    serviceId: service.id,
    nodeId: decision.nodeId,
    gitSha,
  })
  const phases = phaseWriter(ctx, deploymentId)

  try {
    let image = resolvedImage ?? ''
    if (!image) {
      // Target the scheduled node's architecture unless the service explicitly specifies
      // compatible architectures. Building for all cluster architectures under QEMU
      // emulation is fragile and fails with native dependencies.
      const targetNode = snapshot.find((n) => n.id === decision.nodeId)
      const arches = service.compatibleArches.length
        ? service.compatibleArches
        : targetNode
          ? [targetNode.arch]
          : ['amd64']
      await phases.set('building')
      const built = await ctx.builds.build({
        serviceName: service.name,
        dockerfile: service.buildDockerfile,
        target: service.buildTarget ?? undefined,
        buildArgs: service.buildArgs,
        buildContext: service.buildContext ?? '.',
        gitSha,
        platforms: ctx.config.BUILD_MODE === 'agent' ? planPlatforms(toServiceSpec(service), snapshot, placements, antiAffinityBy) : platformsFor(arches),
        deploymentId, serviceId: service.id, fleetId, gitSource,
        sourceKey: `${gitSha}:${service.buildContext ?? '.'}`,
        registry: ctx.config.REGISTRY_URL ?? '',
        contextRoot,
        onProgress: phases.onBuildProgress,
      })
      image = built.imageTags[0]!
    }

    if (ctx.config.BUILD_MODE === 'agent') {
      const fresh = await fleetSnapshot(ctx,fleetId)
      const [currentService] = await ctx.db.select().from(services).where(eq(services.id,service.id))
      const current = place(toServiceSpec(currentService!),fresh.nodes,fresh.placements,fresh.antiAffinityBy)
      if (current.outcome !== 'placed') throw new Error(current.summary)
      if (current.nodeId !== decision.nodeId) throw new Error('placement changed while building; retry the deployment against current capacity')
    }
    await runReleaseMigrations(ctx,service,deploymentId,image,fleet.orgId)
    await phases.set('scheduling')
    const hostPort = await allocateHostPort(ctx, decision.nodeId)

    await ctx.db.transaction(async (tx) => {
      const [pending] = await tx.select({status:deployments.status}).from(deployments).where(eq(deployments.id,deploymentId)).for('update')
      if (!pending || pending.status !== 'scheduling') throw new Error('deployment was cancelled or already finished')
      await tx
        .update(deployments)
        .set({ status: 'superseded', finishedAt: new Date() })
        .where(
          and(eq(deployments.serviceId, service.id), inArray(deployments.status, ['deploying', 'running']))
        )

      // Going live is this row's last phase, not a second insert.
      //
      // startedAt is reset here, at the transition into `deploying`, because
      // that is what the rollout window measures: "the window in which a
      // container has to be pulled, started, and report healthy". It defaults
      // to row creation, which is before the build -- so a build longer than
      // ROLLOUT_TIMEOUT_MS produced a row that entered `deploying` already
      // past its own deadline and was failed by the next sweep while its
      // container was still starting. Builds of forty minutes are expected
      // here, so that was every large project.
      await tx
        .update(deployments)
        .set({ status: 'deploying', imageTags: [image], hostPort, startedAt: new Date() })
        .where(eq(deployments.id, deploymentId))

      await tx.insert(placementEvents).values({
        serviceId: service.id,
        toNodeId: decision.nodeId,
        reason: 'redeploy',
        detail: { score: decision.candidates[0]?.score, gitSha: gitSha.slice(0, 12), via: 'git push' },
      })

      await recordAudit(tx, {
        orgId: fleet.orgId,
        actorKind: 'system',
        action: 'service.deployed',
        targetType: 'service',
        targetId: service.id,
        metadata: { gitSha: gitSha.slice(0, 12), node: decision.nodeId, via: 'webhook' },
      })
    })

    await phases.clear().catch(() => {})

    await invalidateRoutesForService(ctx, service.id)

    await dispatchEvent(ctx, {
      type: 'deploy.succeeded',
      fleetId,
      at: new Date().toISOString(),
      subject: service.name,
      detail: { node: decision.nodeName, sha: gitSha.slice(0, 12), url: service.domain ?? service.hostname },
    }, { email: ctx.email })

    return { nodeId: decision.nodeId, nodeName: decision.nodeName, image }
  } catch (err) {
    // A push that fails to build has nobody watching a terminal, so the row is
    // the only place the reason can live.
    await phases
      .fail(err instanceof Error ? err.message : 'deploy failed')
      .catch((writeErr) => app.log.error({ err: writeErr, deploymentId }, 'could not record deploy failure'))
    throw err
  }
}
