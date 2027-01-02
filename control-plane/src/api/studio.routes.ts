import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import {
  fleets, githubRepositories, services, deployments, studioDrafts, studioEnvironments, studioProjects, nodes,
} from '../db/schema.js'
import {
  authenticatedCloneUrl, branchHead, listBranches, listRepos,
} from '../github/app.js'
import { requireOrgInstallation } from '../github/installations.js'
import { inspectRepository } from '../studio/inspect.js'
import { preflightPlan, renderManifest, sanitizeDraftPayload, type StudioPlan } from '../studio/plan.js'
import { parseManifest, ManifestError } from '../manifest/parse.js'
import { listSecrets } from '../secrets/store.js'
import { syncManifest } from '../manifest/sync.js'
import { fleetSnapshot } from '../scheduler/snapshot.js'
import { placeDatabase } from '../databases/placement.js'
import { inspectCheckout } from '../studio/inspect.js'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deployRepository } from './repo-deploy.js'
import { deployFromPush } from './deploy.js'
import { repoCandidates } from '../github/repo-url.js'
import { recordAudit } from '../lib/audit.js'
import { ApiError } from './errors.js'
import { requireFleetPermission } from './guards.js'
import { loadService, requireServicePermission } from './services.routes.js'

const projectName = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/)

async function placementForPlan(app: FastifyInstance, fleetId: string, plan: StudioPlan) {
  const snapshot = await fleetSnapshot(app.ctx, fleetId)
  return plan.databases.map((database) => {
    const decision = placeDatabase({
      id: database.name,
      name: database.name,
      memoryMb: database.ramMb,
      cpu: database.cpu,
      diskMb: database.diskMb,
    }, snapshot.nodes)
    return {
      database: database.name,
      engine: database.engine,
      recommendedNode: decision.outcome === 'placed' ? decision.nodeName : null,
      summary: decision.outcome === 'no_eligible_node' ? decision.summary : null,
      candidates: decision.candidates,
      rejected: decision.rejected,
      warnings: decision.warnings,
    }
  })
}

async function writeRaunakFixture(root: string) {
  await writeFile(join(root, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app\nCOPY package.json ./\nRUN npm install --omit=dev\nCOPY . .\nEXPOSE 3000\nCMD ["npm", "start"]\n')
  await writeFile(join(root, 'package.json'), JSON.stringify({
    name: 'raunak',
    scripts: { start: 'node server.js' },
    dependencies: { express: '4.19.2', pg: '8.12.0', ioredis: '5.4.1' },
  }, null, 2))
  await writeFile(join(root, 'server.js'), 'require("http").createServer((_, res) => res.end("ok")).listen(process.env.PORT || 3000)\n')
  await writeFile(join(root, '.env.example'), [
    'PORT=3000',
    'DATABASE_URL=',
    'REDIS_URL=',
    'JWT_SECRET=',
    'STRIPE_SECRET_KEY=',
    'SMTP_URL=',
    'S3_BUCKET=',
    'NEXT_PUBLIC_APP_URL=',
  ].join('\n') + '\n')
}

function githubOrThrow(app: FastifyInstance) {
  if (!app.ctx.github) throw new ApiError(501, 'github_not_configured', 'No GitHub App is configured on this control plane.')
  return app.ctx.github
}

export async function studioRoutes(app: FastifyInstance) {
  const { db } = app.ctx

  app.get('/fleets/:fleetId/studio/projects', { preHandler: requireFleetPermission('service.read') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const [fleetServices, stored, environments, repos] = await Promise.all([
      db.select().from(services).where(eq(services.fleetId, fleetId)),
      db.select().from(studioProjects).where(eq(studioProjects.fleetId, fleetId)),
      db.select().from(studioEnvironments).where(eq(studioEnvironments.fleetId, fleetId)),
      db.select().from(githubRepositories).where(eq(githubRepositories.fleetId, fleetId)),
    ])
    const names = [...new Set([...fleetServices.map((service) => service.project), ...stored.map((project) => project.name)])]
    return {
      projects: names.sort().map((name) => {
        const members = fleetServices.filter((service) => service.project === name)
        const meta = stored.find((project) => project.name === name)
        return {
          name,
          source: meta?.source ?? (members.some((service) => service.repoUrl) ? 'github' : 'cli'),
          repo: meta?.repoFullName ?? repos.find((repo) => members.some((service) => service.repoUrl === repo.cloneUrl))?.fullName ?? null,
          branch: meta?.branch ?? null,
          services: members.map((service) => ({ id: service.id, name: service.name, hostname: service.hostname })),
          environments: environments.filter((environment) => environment.project === name),
        }
      }),
    }
  })

  app.get('/fleets/:fleetId/github/branches', { preHandler: requireFleetPermission('service.read') }, async (req) => {
    const github = githubOrThrow(app)
    const query = z.object({ installationId: z.coerce.number().int().positive(), fullName: z.string().min(3) }).parse(req.query)
    await requireOrgInstallation(app.ctx, req.orgId!, query.installationId)
    const repos = await listRepos(github, query.installationId)
    if (!repos.some((repo) => repo.full_name.toLowerCase() === query.fullName.toLowerCase())) {
      throw ApiError.forbidden('That repository is not available to this GitHub App installation')
    }
    return { branches: await listBranches(github, query.installationId, query.fullName) }
  })

  app.post('/fleets/:fleetId/studio/inspect', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const github = githubOrThrow(app)
    const { fleetId } = req.params as { fleetId: string }
    const body = z.object({
      installationId: z.number().int().positive(),
      fullName: z.string().min(3).max(256),
      branch: z.string().min(1).max(255).optional(),
      project: projectName.optional(),
    }).parse(req.body)
    await requireOrgInstallation(app.ctx, req.orgId!, body.installationId)
    const repos = await listRepos(github, body.installationId)
    const repo = repos.find((candidate) => candidate.full_name.toLowerCase() === body.fullName.toLowerCase())
    if (!repo) throw ApiError.forbidden('That repository is not available to this GitHub App installation')
    const [fleet] = await db.select().from(fleets).where(eq(fleets.id, fleetId)).limit(1)
    if (!fleet) throw ApiError.notFound('Fleet')
    const branch = body.branch ?? repo.default_branch
    const sha = await branchHead(github, body.installationId, repo.full_name, branch)
    const clone = await authenticatedCloneUrl(github, body.installationId, repo.clone_url)
    const project = body.project ?? repo.full_name.split('/')[1]!.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
    const inspected = await inspectRepository({
      repoUrl: clone, gitSha: sha, workdir: app.ctx.config.BUILD_WORKDIR, project, fleetName: fleet.name,
    })
    return {
      repository: { fullName: repo.full_name, private: repo.private, defaultBranch: repo.default_branch, branch, sha, language: repo.language ?? null },
      project,
      ...inspected,
      placement: await placementForPlan(app, fleetId, inspected.plan),
    }
  })

  app.post('/fleets/:fleetId/studio/inspect-fixture', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    if (process.env.NODE_ENV === 'production' && process.env.FLEET_STUDIO_FIXTURES !== '1') {
      throw ApiError.notFound('Fixture inspection')
    }
    const { fleetId } = req.params as { fleetId: string }
    const [fleet] = await db.select().from(fleets).where(eq(fleets.id, fleetId)).limit(1)
    if (!fleet) throw ApiError.notFound('Fleet')
    const parent = await mkdtemp(join(tmpdir(), 'fleet-studio-'))
    const root = join(parent, 'raunak')
    await mkdir(root, { recursive: true })
    await writeRaunakFixture(root)
    const inspected = await inspectCheckout(root, 'raunak', fleet.name)
    const plan = { ...inspected.plan, sha: 'fixture-raunak-v2' }
    return {
      repository: { fullName: 'YadurajManu/raunak', private: true, defaultBranch: 'main', branch: 'main', sha: 'fixture-raunak-v2', language: 'JavaScript' },
      project: 'raunak',
      ...inspected,
      plan,
      placement: await placementForPlan(app, fleetId, plan),
    }
  })

  app.post('/fleets/:fleetId/studio/compose', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const body = z.object({ source: z.string().min(1).max(200_000), project: projectName.optional() }).parse(req.body)
    const { composeToFleet } = await import('../studio/cli/compose.js')
    const [fleet] = await db.select().from(fleets).where(eq(fleets.id, (req.params as { fleetId: string }).fleetId)).limit(1)
    if (!fleet) throw ApiError.notFound('Fleet')
    return { project: body.project ?? 'compose', ...composeToFleet(body.source, { fleet: fleet.name }) }
  })

  app.get('/fleets/:fleetId/studio/drafts', { preHandler: requireFleetPermission('service.read') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const drafts = await db.select().from(studioDrafts).where(eq(studioDrafts.fleetId, fleetId)).orderBy(desc(studioDrafts.updatedAt))
    return { drafts }
  })

  app.put('/fleets/:fleetId/studio/drafts', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const body = z.object({
      id: z.string().uuid().optional(),
      source: z.string().min(1).max(40),
      project: projectName,
      payload: z.record(z.string(), z.unknown()),
    }).parse(req.body)
    const payload = sanitizeDraftPayload(body.payload)
    if (body.id) {
      const [updated] = await db.update(studioDrafts).set({ source: body.source, project: body.project, payload, updatedAt: new Date() })
        .where(and(eq(studioDrafts.id, body.id), eq(studioDrafts.fleetId, fleetId))).returning()
      if (!updated) throw ApiError.notFound('Draft')
      return { draft: updated }
    }
    const [created] = await db.insert(studioDrafts).values({
      fleetId, createdByUserId: req.userId, source: body.source, project: body.project, payload,
    }).returning()
    return { draft: created }
  })

  app.post('/fleets/:fleetId/studio/manifest', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const body = z.object({ plan: z.record(z.string(), z.unknown()) }).parse(req.body)
    return { manifest: renderManifest(body.plan as StudioPlan) }
  })

  app.post('/fleets/:fleetId/studio/preflight', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const body = z.object({
      plan: z.record(z.string(), z.unknown()),
      manifest: z.string().min(1),
      github: z.object({
        installationId: z.number().int().positive(),
        fullName: z.string().min(3),
        branch: z.string().min(1),
        sha: z.string().min(7),
      }).optional(),
    }).parse(req.body)

    const fleetNodes = await db.select({ name: nodes.name, id: nodes.id }).from(nodes).where(eq(nodes.fleetId, fleetId))
    const [fleet] = await db.select().from(fleets).where(eq(fleets.id, fleetId)).limit(1)
    if (!fleet) throw ApiError.notFound('Fleet')
    const liveIds = new Set(await app.ctx.heartbeats.liveNodes(fleetId, {
      intervalSec: fleet.heartbeatIntervalSec,
      threshold: fleet.heartbeatMissThreshold,
    }))
    const secrets = await listSecrets(app.ctx, fleetId)
    let currentSha: string | null = null
    if (body.github) {
      const github = githubOrThrow(app)
      await requireOrgInstallation(app.ctx, req.orgId!, body.github.installationId)
      currentSha = await branchHead(github, body.github.installationId, body.github.fullName, body.github.branch)
    }
    return preflightPlan({
      plan: body.plan as StudioPlan,
      manifest: body.manifest,
      configuredSecrets: secrets.map((secret) => secret.key),
      nodeNames: fleetNodes.map((node) => node.name),
      liveNodeNames: fleetNodes.filter((node) => liveIds.has(node.id)).map((node) => node.name),
      inspectedSha: body.github?.sha ?? (body.plan as StudioPlan).sha,
      currentSha,
    })
  })

  app.post('/fleets/:fleetId/studio/projects', { preHandler: requireFleetPermission('service.create') }, async (req, reply) => {
    const { fleetId } = req.params as { fleetId: string }
    const body = z.object({
      project: projectName,
      source: z.enum(['github', 'image', 'template', 'compose', 'empty', 'cli']),
      manifest: z.string().min(1),
      generatedFiles: z.array(z.object({ path: z.string().min(1).max(255), content: z.string().max(100_000) })).max(40).default([]),
      detection: z.record(z.string(), z.unknown()).optional(),
      github: z.object({
        installationId: z.number().int().positive(),
        fullName: z.string().min(3),
        branch: z.string().min(1),
        sha: z.string().min(7).optional(),
      }).optional(),
      plan: z.record(z.string(), z.unknown()).optional(),
      deploy: z.boolean().default(true),
      confirmProduction: z.boolean().default(false),
    }).parse(req.body)

    if (body.deploy && !body.confirmProduction) {
      throw ApiError.unprocessable('confirm_production', 'Confirm this deploys to production before Fleet starts the release.')
    }

    if (body.deploy && body.plan) {
      const fleetNodes = await db.select({ name: nodes.name, id: nodes.id }).from(nodes).where(eq(nodes.fleetId, fleetId))
      const [fleet] = await db.select().from(fleets).where(eq(fleets.id, fleetId)).limit(1)
      if (!fleet) throw ApiError.notFound('Fleet')
      const liveIds = new Set(await app.ctx.heartbeats.liveNodes(fleetId, {
        intervalSec: fleet.heartbeatIntervalSec,
        threshold: fleet.heartbeatMissThreshold,
      }))
      const secrets = await listSecrets(app.ctx, fleetId)
      let currentSha: string | null = null
      if (body.github) {
        const github = githubOrThrow(app)
        await requireOrgInstallation(app.ctx, req.orgId!, body.github.installationId)
        currentSha = await branchHead(github, body.github.installationId, body.github.fullName, body.github.branch)
      }
      const checked = preflightPlan({
        plan: body.plan as StudioPlan,
        manifest: body.manifest,
        configuredSecrets: secrets.map((secret) => secret.key),
        nodeNames: fleetNodes.map((node) => node.name),
        liveNodeNames: fleetNodes.filter((node) => liveIds.has(node.id)).map((node) => node.name),
        inspectedSha: body.github?.sha ?? (body.plan as StudioPlan).sha,
        currentSha,
      })
      if (!checked.ok) {
        throw ApiError.unprocessable('preflight_failed', 'Resolve the blocking configuration issues before deploying.', checked.issues)
      }
    }

    let parsed
    try { parsed = parseManifest(body.manifest, body.project) }
    catch (err) {
      if (err instanceof ManifestError) throw ApiError.unprocessable('invalid_manifest', 'fleet.yaml is not valid', err.issues)
      throw err
    }

    const synced = await syncManifest(app.ctx, fleetId, req.orgId!, parsed, req.userId, body.project)
    await db.insert(studioProjects).values({
      fleetId, name: body.project, source: body.source, repoFullName: body.github?.fullName ?? null,
      branch: body.github?.branch ?? null, manifest: body.manifest, generatedFiles: body.generatedFiles, detection: body.detection ?? null,
    }).onConflictDoUpdate({
      target: [studioProjects.fleetId, studioProjects.name],
      set: {
        source: body.source, repoFullName: body.github?.fullName ?? null, branch: body.github?.branch ?? null,
        manifest: body.manifest, generatedFiles: body.generatedFiles, detection: body.detection ?? null, updatedAt: new Date(),
      },
    })
    await db.insert(studioEnvironments).values({
      fleetId, project: body.project, name: 'production', kind: 'production', branch: body.github?.branch ?? null, isolated: true,
    }).onConflictDoNothing()

    let deploying: { sha: string } | undefined
    if (body.github) {
      const github = githubOrThrow(app)
      await requireOrgInstallation(app.ctx, req.orgId!, body.github.installationId)
      const repos = await listRepos(github, body.github.installationId)
      const repo = repos.find((candidate) => candidate.full_name.toLowerCase() === body.github!.fullName.toLowerCase())
      if (!repo) throw ApiError.forbidden('That repository is not available to this GitHub App installation')
      const [saved] = await db.insert(githubRepositories).values({
        fleetId, installationId: String(body.github.installationId), account: repo.full_name.split('/')[0] ?? repo.full_name,
        fullName: repo.full_name, cloneUrl: repo.clone_url, defaultBranch: repo.default_branch, branch: body.github.branch,
        manifestPath: 'fleet.yaml', isPrivate: repo.private, createdByUserId: req.userId,
      }).onConflictDoUpdate({
        target: [githubRepositories.fleetId, githubRepositories.fullName],
        set: { branch: body.github.branch, installationId: String(body.github.installationId), cloneUrl: repo.clone_url },
      }).returning()
      if (body.deploy) {
        const sha = body.github.sha ?? await branchHead(github, body.github.installationId, repo.full_name, body.github.branch)
        if (body.github.sha) {
          const current = await branchHead(github, body.github.installationId, repo.full_name, body.github.branch)
          if (current !== body.github.sha) {
            throw ApiError.unprocessable('source_revision_changed', 'The branch moved since inspection. Reinspect the repository before deploying.')
          }
        }
        deploying = { sha }
        setImmediate(() => {
          void deployRepository(app, {
            fleetId, orgId: req.orgId!, gitSha: sha, sourceUrl: repo.clone_url,
            candidates: repoCandidates({ full_name: repo.full_name, clone_url: repo.clone_url }),
            connected: saved, subject: repo.full_name,
          }, req.log)
        })
      }
    } else if (body.deploy) {
      const created = await db.select().from(services).where(and(eq(services.fleetId, fleetId), eq(services.project, synced.project)))
      for (const service of created) {
        if (!service.image) continue
        setImmediate(() => {
          void deployFromPush(app, service, '0000000', app.ctx.config.BUILD_WORKDIR).catch((err) => req.log.error({ err, service: service.name }, 'studio image deploy failed'))
        })
      }
    }

    await recordAudit(db, { orgId: req.orgId!, actorUserId: req.userId, action: 'studio.project_created', targetType: 'fleet', targetId: fleetId, metadata: { project: body.project, source: body.source } })
    const members = await db.select({ id: services.id, name: services.name }).from(services)
      .where(and(eq(services.fleetId, fleetId), eq(services.project, synced.project)))
    return reply.code(201).send({ ...synced, services: members, deploying })
  })

  app.get('/fleets/:fleetId/studio/environments', { preHandler: requireFleetPermission('service.read') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const project = z.string().optional().parse((req.query as { project?: string }).project)
    const rows = await db.select().from(studioEnvironments).where(eq(studioEnvironments.fleetId, fleetId))
    return { environments: project ? rows.filter((row) => row.project === project) : rows }
  })

  app.post('/fleets/:fleetId/studio/environments', { preHandler: requireFleetPermission('service.create') }, async (req) => {
    const { fleetId } = req.params as { fleetId: string }
    const body = z.object({
      project: projectName,
      name: projectName,
      kind: z.enum(['production', 'staging', 'development', 'preview', 'custom']),
      branch: z.string().min(1).max(255).optional(),
      cloneFrom: z.string().uuid().optional(),
    }).parse(req.body)
    if (body.kind === 'production' && body.name !== 'production') {
      throw ApiError.unprocessable('invalid_environment', 'The production environment must be named production.')
    }
    const [created] = await db.insert(studioEnvironments).values({
      fleetId, project: body.project, name: body.name, kind: body.kind, branch: body.branch ?? null,
      parentEnvironmentId: body.cloneFrom ?? null, isolated: body.kind !== 'production',
    }).returning()
    return { environment: created, secretsCopied: false, note: 'Production secrets are never copied into another environment.' }
  })

  app.post('/fleets/:fleetId/github/repositories/:repositoryId/previews', { preHandler: requireFleetPermission('service.update') }, async (req) => {
    const { fleetId, repositoryId } = req.params as { fleetId: string; repositoryId: string }
    const body = z.object({ enabled: z.boolean(), limit: z.number().int().min(1).max(10).optional() }).parse(req.body)
    const [updated] = await db.update(githubRepositories).set({
      previewEnabled: body.enabled, previewLimit: body.limit ?? 3,
    }).where(and(eq(githubRepositories.id, repositoryId), eq(githubRepositories.fleetId, fleetId))).returning()
    if (!updated) throw ApiError.notFound('GitHub repository connection')
    return { repository: updated }
  })

  app.get('/services/:serviceId/studio', { preHandler: requireServicePermission('service.read') }, async (req) => {
    const { service } = await loadService(app, req.params as { serviceId: string })
    const history = await db.select().from(deployments).where(eq(deployments.serviceId, service.id)).orderBy(desc(deployments.startedAt)).limit(20)
    return {
      service: { id: service.id, name: service.name, project: service.project, hostname: service.hostname, repoUrl: service.repoUrl },
      deployments: history,
    }
  })
}
