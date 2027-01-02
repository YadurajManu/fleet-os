import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import {
  fleets, githubRepositories, services, deployments, studioDrafts, studioEnvironments, studioProjects,
} from '../db/schema.js'
import {
  authenticatedCloneUrl, branchHead, listBranches, listRepos,
} from '../github/app.js'
import { requireOrgInstallation } from '../github/installations.js'
import { inspectRepository } from '../studio/inspect.js'
import { parseManifest, ManifestError } from '../manifest/parse.js'
import { syncManifest } from '../manifest/sync.js'
import { deployRepository } from './repo-deploy.js'
import { deployFromPush } from './deploy.js'
import { repoCandidates } from '../github/repo-url.js'
import { recordAudit } from '../lib/audit.js'
import { ApiError } from './errors.js'
import { requireFleetPermission } from './guards.js'
import { loadService, requireServicePermission } from './services.routes.js'

const projectName = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$/)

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
    if (body.id) {
      const [updated] = await db.update(studioDrafts).set({ source: body.source, project: body.project, payload: body.payload, updatedAt: new Date() })
        .where(and(eq(studioDrafts.id, body.id), eq(studioDrafts.fleetId, fleetId))).returning()
      if (!updated) throw ApiError.notFound('Draft')
      return { draft: updated }
    }
    const [created] = await db.insert(studioDrafts).values({
      fleetId, createdByUserId: req.userId, source: body.source, project: body.project, payload: body.payload,
    }).returning()
    return { draft: created }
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
      }).optional(),
      deploy: z.boolean().default(true),
      confirmProduction: z.boolean().default(false),
    }).parse(req.body)

    if (body.deploy && !body.confirmProduction) {
      throw ApiError.unprocessable('confirm_production', 'Confirm this deploys to production before Fleet starts the release.')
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
        const sha = await branchHead(github, body.github.installationId, repo.full_name, body.github.branch)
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
